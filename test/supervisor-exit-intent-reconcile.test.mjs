/**
 * R3-01: A SUPERVISOR REFUSAL MUST NOT LOOK LIKE AN ISSUED RESTART.
 *
 * When the supervisor cannot write the exit-intent credential for the child it
 * refuses to kill the host (R2-03/R3-01) and returns `{ ok:false, error, code }`
 * on the real control channel. This file pins:
 *
 *   1. the real TCP control channel: `requestSupervisorAction({action:'restart'})`
 *      returns non-ok with the readable refusal; the supervised host is not
 *      signalled; no credential is written; control 'stop' still does not kill;
 *   2. the plugin runtime end to end: `executeRestart()` reaches the plugin's
 *      existing "supervisor did not accept → void + fallback command" branch.
 *      The request is never left as `issued` by the refusal; inside the fallback
 *      the command credential IS issued for THIS boot (kind 'command', correct
 *      full bootId/pid/profileBinding) and is judged as an expected exit; when
 *      the command fails to prove a new instance the request ends `failed` with
 *      a readable reason, no second command is sent, and the credential is
 *      voided so a later real crash still rolls back.
 *
 * Nothing here kills a real process or touches a real profile/state.
 */
import './_tmp-guard.mjs'
import { isolateMarketState } from './_market-isolation.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { EventEmitter } from 'node:events'
import { spawn as nodeSpawn } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

import {
  createRuntime,
  normalizeConfig,
  profileBindingOf,
  readRestartRequestRecord,
  takePreRestartSnapshot,
} from '../index.js'
import { requestRestart } from '../lib/checkpoint.js'
import { runSupervisor } from '../supervisor/supervisor.js'
import { requestSupervisorAction } from '../lib/supervisor.js'
import { judgeExpectedExit, readExitIntent } from '../lib/exit-intent.js'

isolateMarketState()

const SUPERVISED_ENV = 'DSH_AUTORESTART_SUPERVISED'
const EXIT_INTENT_FILE = 'last-exit-intent.json'

/** A temporary state dir + profile, never the real profile. */
function fixture(t, label) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-ar-reconcile-${label}-`))
  t.after(() => { try { fs.rmSync(base, { recursive: true, force: true }) } catch {} })
  const profile = path.join(base, 'profile')
  fs.mkdirSync(path.join(profile, 'node_modules', 'demo-plugin'), { recursive: true })
  fs.writeFileSync(path.join(profile, 'cordis.patch.yml'), 'rows:\n  - id: demo\n', 'utf8')
  fs.writeFileSync(path.join(profile, 'package.json'), '{"name":"demo-profile"}\n', 'utf8')
  fs.writeFileSync(path.join(profile, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n', 'utf8')
  fs.writeFileSync(path.join(profile, 'node_modules', 'demo-plugin', 'package.json'), '{"name":"demo-plugin"}\n', 'utf8')
  const previousProfileDir = process.env.DSH_PROFILE_DIR
  process.env.DSH_PROFILE_DIR = profile
  t.after(() => {
    if (previousProfileDir === undefined) delete process.env.DSH_PROFILE_DIR
    else process.env.DSH_PROFILE_DIR = previousProfileDir
  })
  const dir = path.join(base, 'state')
  fs.mkdirSync(dir, { recursive: true })
  return { base, profile, dir, file: path.join(dir, 'state.json') }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(predicate, timeoutMs = 4000, stepMs = 10) {
  const started = Date.now()
  for (;;) {
    if (await predicate()) return true
    if (Date.now() - started >= timeoutMs) return false
    await sleep(stepMs)
  }
}

/** A fake supervised host child: records kill signals, never exits on its own. */
function fakeHostChild(pid, kills) {
  const child = new EventEmitter()
  child.pid = pid
  child.stdout = { on() {} }
  child.stderr = { on() {} }
  child.kill = (signal) => {
    kills.push(signal)
    return true
  }
  return child
}

/**
 * Start the REAL supervisor loop on a temporary state dir with a fake child.
 * The boot-state marker belongs to another pid so the supervisor cannot bind
 * the credential and must REFUSE (R3-01/R2-03).
 */
async function startRefusingSupervisor(t, fx, { childPid = 4242 } = {}) {
  const kills = []
  const children = []
  let spawnCount = 0
  fs.writeFileSync(path.join(fx.dir, 'boot-state.json'), JSON.stringify({
    state: 'starting', at: 1, bootId: 'old-boot@0123456789abcdef', pid: 999999,
  }), 'utf8')
  fs.writeFileSync(path.join(fx.dir, 'last-restart-request.json'), JSON.stringify({
    version: 1, generation: 1, requestedAt: 1, result: 'executing',
  }), 'utf8')
  const controller = new AbortController()
  const running = runSupervisor({
    config: {
      execPath: 'node',
      argv: ['host.js'],
      stateDir: fx.dir,
      control: { host: '127.0.0.1', port: 0 },
      timings: { restartDelayMs: 10, restartDelayMaxMs: 20, startTimeoutMs: 50, killGraceMs: 50, portFreeTimeoutMs: 50 },
    },
    stateDir: fx.dir,
    spawnFn: () => {
      spawnCount += 1
      const child = fakeHostChild(childPid, kills)
      children.push(child)
      return child
    },
    signal: controller.signal,
    probe: async () => false,
    sleep: async (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 10))),
    log: () => {},
  })
  let settled = false
  running.then(() => { settled = true }, () => { settled = true })
  const ready = await waitFor(() => spawnCount >= 1 && fs.existsSync(path.join(fx.dir, 'supervisor', 'control.json')))
  assert.equal(ready, true, 'the supervisor spawned its fake child and published control.json')
  t.after(async () => {
    controller.abort()
    for (const child of children) {
      try { child.emit('exit', 1, null) } catch { /* already ended */ }
    }
    await Promise.race([running.catch(() => null), sleep(1000)])
  })
  return { kills, children, controller, running, isSettled: () => settled, getSpawnCount: () => spawnCount }
}

/** Manual timers: nothing fires by itself. */
function manualTimers() {
  const intervals = []
  const timeouts = []
  const timer = {
    interval(fn, ms) {
      const entry = { fn, ms, disposed: false }
      intervals.push(entry)
      return () => { entry.disposed = true }
    },
    timeout(fn, ms) {
      const entry = { fn, ms, disposed: false }
      timeouts.push(entry)
      return () => { entry.disposed = true }
    },
  }
  return { timer, intervals, timeouts }
}

/** Minimal Cordis-like context for createRuntime (same shape as the other runtime tests). */
function fakeContext() {
  const tools = new Map()
  const routes = []
  const handlers = new Map()
  const webServer = {
    register: (route) => { routes.push(route); return () => {} },
    getOrigin: () => 'http://127.0.0.1:5601',
    port: 5601,
    tapIndex: () => () => {},
  }
  const ctx = {
    logger: Object.assign(() => undefined, { info: () => {}, warn: () => {}, error: () => {} }),
    fiber: { state: 2 },
    agents: { list: () => [], roots: () => [], get: () => undefined },
    goals: { get: () => undefined, resume: () => undefined, pause: () => undefined, disarm: () => undefined, block: () => undefined },
    tools: { register: (definition) => { if (definition && definition.name) tools.set(definition.name, definition); return () => {} }, guard: () => () => {} },
    get: (name) => (name === 'webServer' ? webServer : undefined),
    on: (event, handler) => {
      const list = handlers.get(event) || []
      list.push(handler)
      handlers.set(event, list)
      return () => {}
    },
    effect: (fn) => { const disposer = fn(); return () => { if (typeof disposer === 'function') disposer() } },
    interval: () => () => {},
    timeout: () => () => {},
    provide: () => {},
    emit: (event, payload) => { for (const handler of handlers.get(event) || []) handler(payload) },
  }
  return { ctx, tools, routes, webServer }
}

test('real control channel: supervisor refusal returns ok:false with a readable error; host not signalled; stop still does not kill', async (t) => {
  const fx = fixture(t, 'channel')
  const supervisor = await startRefusingSupervisor(t, fx)

  // control 'stop' keeps release semantics (no SIGTERM to the supervised host).
  const stop = await requestSupervisorAction({ stateDir: fx.dir, action: 'stop', timeoutMs: 3000 })
  assert.equal(stop.ok, true, String(stop.error))
  await sleep(40)
  assert.deepEqual(supervisor.kills, [], "control 'stop' must not signal the supervised host")
  assert.equal(supervisor.getSpawnCount(), 1)
  assert.equal(supervisor.isSettled(), false)

  // control 'restart' → the handler refuses (no credential): response is non-ok.
  const refused = await requestSupervisorAction({ stateDir: fx.dir, action: 'restart', timeoutMs: 3000 })
  assert.equal(refused.ok, false, 'a refused restart is NOT an accepted action')
  assert.equal(refused.response.ok, false)
  assert.equal(refused.response.action, 'restart')
  assert.equal(refused.response.code, 'supervisor-exit-intent-unavailable')
  assert.equal(refused.response.scriptVersion, 2, 'R4-02: a current supervisor identifies its script version')
  assert.ok(refused.response.capabilities.includes('restart-exit-intent'))
  assert.match(String(refused.response.error), /could not write the exit-intent credential/)
  assert.equal(refused.error, refused.response.error, 'requestSupervisorAction surfaces the readable refusal as error')
  assert.deepEqual(supervisor.kills, [], 'the refused restart did not kill the host')
  assert.equal(fs.existsSync(path.join(fx.dir, EXIT_INTENT_FILE)), false, 'no credential was written')
  const report = JSON.parse(fs.readFileSync(path.join(fx.dir, 'supervisor', 'last-restart-report.json'), 'utf8'))
  assert.equal(report.killed, false)
  assert.equal(report.exitIntent.ok, false)
  assert.match(String(report.message), /did not stop the host/)
  // No credential means a later real crash is still a crash (rollback), not expected.
  assert.equal(judgeExpectedExit(readExitIntent(fx.dir), { now: Date.now() }).expected, false)
})

test('plugin runtime end to end: supervisor refusal does not stay issued; fallback command gets the right credential; final request is failed with a readable reason', async (t) => {
  const fx = fixture(t, 'runtime')
  const previousSupervised = process.env[SUPERVISED_ENV]
  process.env[SUPERVISED_ENV] = '1'
  t.after(() => {
    if (previousSupervised === undefined) delete process.env[SUPERVISED_ENV]
    else process.env[SUPERVISED_ENV] = previousSupervised
  })

  const supervisor = await startRefusingSupervisor(t, fx)
  const commands = []
  let requestDuringFallback = null
  let intentAtProbe = null
  let requestAtProbe = null
  let fallbackAtProbe = 0

  const fake = fakeContext()
  const timers = manualTimers()
  const normalized = normalizeConfig({
    stateFile: fx.file,
    restartMode: 'command',
    restartCommand: 'test-restart-command',
    settleMs: 0,
    restartGraceMs: 0,
    backupOnRestart: false,
    backupIncludePlugins: false,
    rollbackTimeoutMs: 1000,
    deferPollMs: 250,
  })
  const runtime = createRuntime(fake.ctx, normalized, {
    timer: timers.timer,
    env: { platform: 'win32', isDesktopApp: false, appExePath: null },
    snapshot: (options) => takePreRestartSnapshot(options),
    runCommand: async ({ command }) => {
      commands.push(command)
      if (commands.length === 1) requestDuringFallback = readRestartRequestRecord(fx.dir)
      return { ok: true, command, pid: 5555, exitCode: 0, signal: null, timedOut: false, error: null, output: '', onSpawnError: null }
    },
    scheduleDetached: () => ({ ok: true, method: 'test', error: null }),
    launchWatcher: () => ({ ok: true, method: 'test', error: null }),
    probeInstance: async () => {
      fallbackAtProbe += 1
      intentAtProbe = readExitIntent(fx.dir)
      requestAtProbe = readRestartRequestRecord(fx.dir)
      return { ok: false, reason: 'new instance never answered' }
    },
  })

  requestRestart(runtime.state, { reason: 'supervisor refuses this restart', bySessionId: 'sess-self' })
  await runtime.executeRestart()

  const binding = profileBindingOf(fx.profile)
  const expectedBootId = String(runtime.state.bootId) + '@' + binding

  // 1) The supervisor refused and did NOT kill; the plugin did NOT stop at "issued".
  assert.deepEqual(supervisor.kills, [], 'the supervisor did not signal the fake host')
  assert.equal(commands.length, 1, 'the fallback command ran exactly once')
  assert.equal(commands[0], 'test-restart-command')
  assert.equal(fallbackAtProbe, 1)
  // Inside the fallback command (before the command result is recorded as issued)
  // the request record is NOT the supervisor's accepted/issued state.
  assert.ok(requestDuringFallback === null || requestDuringFallback.result !== 'issued',
    'the supervisor refusal must not mark the request issued; got ' + JSON.stringify(requestDuringFallback && requestDuringFallback.result))

  // 2) The fallback command itself carries a correct issued credential for THIS boot.
  assert.notEqual(intentAtProbe, null, 'the fallback command issued an exit-intent credential')
  assert.equal(intentAtProbe.state, 'issued')
  assert.equal(intentAtProbe.kind, 'command', 'the credential belongs to the command fallback, not to a refused supervisor kill')
  assert.equal(intentAtProbe.bootId, expectedBootId, 'bound to this boot full boot-state id (runtime.bootId@profileBinding)')
  assert.ok(String(intentAtProbe.bootId).endsWith('@' + binding))
  assert.equal(intentAtProbe.pid, process.pid, 'bound to the host pid that will be replaced')
  assert.equal(intentAtProbe.profileBinding, binding)
  assert.equal(requestAtProbe.result, 'issued', 'the command fallback is what records the request as issued')
  assert.equal(intentAtProbe.requestKey, `g${requestAtProbe.generation}@${requestAtProbe.requestedAt}`)
  const judgedAtProbe = judgeExpectedExit(intentAtProbe, {
    bootId: expectedBootId,
    pid: process.pid,
    profileBinding: binding,
    now: intentAtProbe.issuedAt + 1,
  })
  assert.equal(judgedAtProbe.expected, true, 'the command credential explains the planned exit of this boot')
  assert.equal(judgeExpectedExit(intentAtProbe, {
    bootId: expectedBootId, pid: process.pid + 1, profileBinding: binding, now: intentAtProbe.issuedAt + 1,
  }).expected, false, 'identity is still required')

  // 3) The old process survived the command (probe failed): request is terminal
  // failed with a readable reason — never permanently issued — and the command
  // credential is voided so a later real crash rolls back.
  const finalRecord = readRestartRequestRecord(fx.dir)
  assert.notEqual(finalRecord, null)
  assert.equal(finalRecord.result, 'failed', 'the request ends failed, not issued')
  assert.match(String(finalRecord.reason), /new instance never answered/)
  assert.equal(runtime.state.restart ?? null, null, 'no pending request is left in memory')
  assert.equal(commands.length, 1, 'no second command was sent')
  const finalIntent = readExitIntent(fx.dir)
  assert.ok(finalIntent === null || finalIntent.state === 'void', 'the command credential was voided after the failure')
  assert.equal(judgeExpectedExit(finalIntent, {
    bootId: expectedBootId, pid: process.pid, profileBinding: binding, now: Date.now(),
  }).expected, false, 'after the void a later real crash is not an expected exit')

  // 4) The refusal is visible in the supervisor report; control 'stop' was not used.
  const report = JSON.parse(fs.readFileSync(path.join(fx.dir, 'supervisor', 'last-restart-report.json'), 'utf8'))
  assert.equal(report.killed, false)
  assert.equal(report.exitIntent.ok, false)
  assert.match(String(report.message), /could not write the exit-intent credential/)
  assert.equal(supervisor.isSettled(), false, 'the supervisor loop is still running (stopped only by the test abort in cleanup)')
})

test('R4-01 end to end: the requester IS the supervised real child process — it receives {ok:true} and persists issued BEFORE the supervisor SIGTERMs it', async (t) => {
  const fx = fixture(t, 'realchild')
  const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const indexUrl = pathToFileURL(path.join(pluginRoot, 'index.js')).href
  const checkpointUrl = pathToFileURL(path.join(pluginRoot, 'lib', 'checkpoint.js')).href
  const childScript = path.join(fx.base, 'supervised-child.mjs')
  const resultMarker = path.join(fx.base, 'child-result.json')
  const scriptLines = [
    "import fs from 'node:fs'",
    "import path from 'node:path'",
    `const indexUrl = ${JSON.stringify(indexUrl)}`,
    `const checkpointUrl = ${JSON.stringify(checkpointUrl)}`,
    'const fakeCtx = {',
    '  logger: Object.assign(() => undefined, { info() {}, warn() {}, error() {} }),',
    '  fiber: { state: 2 },',
    '  agents: { list: () => [], roots: () => [], get: () => undefined },',
    '  goals: { get: () => undefined, resume() {}, pause() {}, disarm() {}, block() {} },',
    '  tools: { register: () => () => {}, guard: () => () => {} },',
    "  get: (name) => (name === 'webServer' ? { register: () => () => {}, getOrigin: () => 'http://127.0.0.1:5601', port: 5601, tapIndex: () => () => {} } : undefined),",
    '  on: () => () => {},',
    '  effect: (fn) => { try { fn() } catch {} return () => {} },',
    '  interval: () => () => {},',
    '  timeout: () => () => {},',
    '  provide() {},',
    '  emit() {},',
    '}',
    'const { createRuntime, normalizeConfig, profileBindingOf, readRestartRequestRecord } = await import(indexUrl)',
    'const { requestRestart } = await import(checkpointUrl)',
    'const [stateDir] = process.argv.slice(2)',
    'const flag = process.env.CHILD_RESULT_MARKER',
    'if (!fs.existsSync(flag)) {',
    // Flag before asking: the restarted child sees it and stays idle instead of
    // sending a second restart request.
    '  fs.writeFileSync(flag, String(process.pid), "utf8")',
    '  const profileDir = process.env.DSH_PROFILE_DIR || ""',
    '  const binding = profileBindingOf(profileDir)',
    '  const noopTimer = { interval: () => () => {}, timeout: () => () => {} }',
    '  const runtime = createRuntime(fakeCtx, normalizeConfig({',
    '    stateFile: path.join(stateDir, "state.json"),',
    '    restartMode: "command", restartCommand: "never-fallback", settleMs: 0, restartGraceMs: 0,',
    '    backupOnRestart: false, backupIncludePlugins: false, rollbackTimeoutMs: 1000, deferPollMs: 250,',
    '  }), {',
    '    timer: noopTimer,',
    '    env: { platform: "win32", isDesktopApp: false, appExePath: null },',
    '    snapshot: async () => ({ ok: false, error: "no snapshot in this test" }),',
    '    runCommand: async () => ({ ok: false, error: "the supervisor restart must not fall back to a command" }),',
    '    scheduleDetached: () => ({ ok: false, error: "unused" }),',
    '    launchWatcher: () => ({ ok: false, error: "unused" }),',
    '    probeInstance: async () => ({ ok: false, reason: "unused" }),',
    '  })',
    '  runtime.state.bootId = "child-boot-1"',
    '  runtime.state.bootPid = process.pid',
    '  runtime.state.bootStartedAt = Date.now()',
    '  fs.mkdirSync(stateDir, { recursive: true })',
    '  fs.writeFileSync(path.join(stateDir, "boot-state.json"), JSON.stringify({ state: "starting", at: Date.now(), bootId: "child-boot-1@" + binding, pid: process.pid }), "utf8")',
    '  requestRestart(runtime.state, { reason: "real supervised child restart", bySessionId: "sess-self" })',
    // Real plugin path: request -> receive {ok:true} -> markRestartIssued
    // (persists issued) -> acknowledgeSupervisorRestart. The supervisor kills
    // only after that ack, so everything on disk at exit is written BEFORE it.
    '  try { await runtime.executeRestart() } catch {}',
    '}',
    'setInterval(() => {}, 1000)',
  ]
  fs.writeFileSync(childScript, scriptLines.join('\n'), 'utf8')

  const spawned = []
  const killEvents = []
  const exits = []
  let spawnCount = 0
  const spawnFn = (execPath, args, options) => {
    const child = nodeSpawn(execPath, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] })
    spawnCount += 1
    spawned.push(child)
    const originalKill = child.kill.bind(child)
    child.kill = (signal) => {
      killEvents.push({ pid: child.pid, signal })
      return originalKill(signal)
    }
    child.on('exit', (code, signal) => exits.push({ pid: child.pid, code, signal, at: Date.now() }))
    return child
  }
  const controller = new AbortController()
  const running = runSupervisor({
    config: {
      execPath: process.execPath,
      execArgv: [],
      argv: [childScript, fx.dir],
      cwd: fx.base,
      profileEnv: { CHILD_RESULT_MARKER: resultMarker, DSH_PROFILE_DIR: fx.profile },
      stateDir: fx.dir,
      port: 0,
      control: { host: '127.0.0.1', port: 0 },
      timings: { restartDelayMs: 20, restartDelayMaxMs: 40, startTimeoutMs: 300, killGraceMs: 100, portFreeTimeoutMs: 50 },
    },
    stateDir: fx.dir,
    spawnFn,
    signal: controller.signal,
    probe: async () => false,
    sleep: async (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 15))),
    log: () => {},
  })
  try {
    assert.equal(await waitFor(() => exits.some((entry) => entry.pid === spawned[0].pid), 5000), true,
      'the supervisor killed the requester (its own supervised child) only after the ack')
    const exitEntry = exits.find((entry) => entry.pid === spawned[0].pid)
    assert.equal(fs.readFileSync(resultMarker, 'utf8'), String(spawned[0].pid),
      'the requester is the real supervised child process that sent the restart')
    // R5-02: by protocol the child acked only AFTER index persisted `issued`;
    // its exit therefore proves the record was `issued` before the kill.
    const finalRecord = readRestartRequestRecord(fx.dir)
    assert.equal(finalRecord.result, 'issued', 'R5-02: result:issued was persisted BEFORE the supervisor SIGTERMed the child')
    assert.equal(finalRecord.by, 'supervisor')
    assert.ok(finalRecord.at <= exitEntry.at, 'the issued record was written before the process exited')
    const requestKey = `g${finalRecord.generation}@${finalRecord.requestedAt}`
    assert.equal(await waitFor(() => spawnCount >= 2, 5000), true, 'the supervisor restarted the host')
    await sleep(150)
    assert.equal(spawnCount, 2, 'exactly one restart happened — no double spawn / no fallback command')
    assert.equal(killEvents.filter((entry) => entry.pid === spawned[0].pid).length, 1, 'exactly one SIGTERM to the first child')
    assert.equal(killEvents.find((entry) => entry.pid === spawned[0].pid).signal, 'SIGTERM')

    // The durable credential was also on disk before the kill.
    const binding = profileBindingOf(fx.profile)
    const intent = readExitIntent(fx.dir)
    assert.notEqual(intent, null, 'the supervisor wrote the exit-intent credential')
    assert.equal(intent.state, 'issued')
    assert.equal(intent.kind, 'supervisor')
    assert.equal(intent.bootId, `child-boot-1@${binding}`)
    assert.equal(intent.pid, spawned[0].pid)
    assert.equal(intent.profileBinding, binding)
    assert.equal(intent.requestKey, requestKey)
    assert.ok(intent.issuedAt <= exitEntry.at, 'the credential was written before the child exited')
    assert.equal(judgeExpectedExit(intent, {
      bootId: `child-boot-1@${binding}`, pid: spawned[0].pid, profileBinding: binding, now: intent.issuedAt + 1,
    }).expected, true)

    // The freshly spawned second child is the NEW host and was not signalled.
    assert.ok(spawned[1].exitCode === null && spawned[1].signalCode === null, 'the replacement child is alive')
  } finally {
    controller.abort()
    for (const child of spawned) {
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGKILL') } catch { /* already gone */ }
      }
    }
    await Promise.race([running.catch(() => null), sleep(2000)])
  }
})
