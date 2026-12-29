/**
 * ISSUE #12 — ONE ISSUED RESTART, NEVER A LOOP (acceptance contract, written red first).
 *
 * What happened in the field: one approved restart replaced the host six times in
 * eight minutes. The old process wrote a pending verdict and issued its restart
 * command; the next boot treated the request as "never executed", ran it again, and
 * the plugin's own kill was classified as a crash, so the automatic rollback fired
 * four times. The last verdict said ok with `processChanged: false` although the
 * process had never changed.
 *
 * This file is BLACK BOX and deterministic: every restart command, detached
 * helper and health probe is an injected function, every state directory and
 * profile is temporary, and no real process is ever killed.
 *
 * It pins five groups:
 *
 *   A  once a restart command has really been handed out, a hot-reload re-mount,
 *      the recovery-pass error fallback, and the new-boot settle path must never
 *      execute it a second time — the request ends in a terminal state;
 *   B  the command ran but the old process survived / the probe timed out: the
 *      request ends as `failed`, and nothing sends a second command;
 *   C  an exit intent written for the dying boot spares that boot's automatic
 *      rollback, exactly once; real crashes (no intent, wrong boot id, expired,
 *      wrong profile, prepared, void) still roll back;
 *   D  boot self-verification only trusts the pending record captured when the
 *      boot started: a same-process / unknown identity fails, a record written
 *      by this very boot is never settled by it, and a normal new process with
 *      all four checks passing is still ok and may certify its snapshot;
 *   E  the retry paths that must stay alive: scheduling retries once, a helper
 *      refused by the idle gate is voided and retried, a snapshot followed by a
 *      busy conversation defers without a command, and a requester's own running
 *      turn still blocks the gate (the gate is NOT relaxed).
 *
 * ESM only, Node builtins only.
 */

// Every temporary directory this file creates is removed when the run ends.
import './_tmp-guard.mjs'
import { isolateMarketState } from './_market-isolation.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  apply,
  AUTO_ROLLBACK_RECORD_FILE,
  createRuntime,
  normalizeConfig,
  profileBindingOf,
  readRestartRequestRecord,
  runBootStateWiring,
  takePreRestartSnapshot,
  verifyRestartBoot,
  writeRestartRequestRecord,
} from '../index.js'
import { createEmptyState, requestRestart, writeState } from '../lib/checkpoint.js'
import { RESTART_RESULTS, readRestartHistory, readRestartVerdict, writeRestartVerdict } from '../lib/restart-verdict.js'
import { createBackup, KIND_SNAPSHOT, readBackupMeta } from '../lib/backup.js'
import { writeBootStarting } from '../lib/boot-state.js'

// THE MARKET OF THIS MACHINE MUST NOT REACH THESE TESTS.
isolateMarketState()

const APP_EXE = 'C:\\Program Files\\DeepSeek Harness\\DeepSeek Harness.exe'
const EXIT_INTENT_FILE = 'last-exit-intent.json'
const BROKEN_CONFIG = 'rows:\n  - id: broken\n'
const GOOD_CONFIG = 'rows:\n  - id: good\n'

// Terminal request states after a restart was really handed out. `queued`,
// `deferred`, `executing` and `pending` are NOT terminal for this purpose.
const TERMINAL = new Set(['issued', 'succeeded', 'failed', 'cancelled'])

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(predicate, timeoutMs = 1500, stepMs = 15) {
  const started = Date.now()
  for (;;) {
    if (await predicate()) return true
    if (Date.now() - started >= timeoutMs) return false
    await sleep(stepMs)
  }
}

/** A temporary state directory plus a profile-looking tree (never the real profile). */
function fixture(t, label) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-ar-loop-${label}-`))
  t.after(() => { try { fs.rmSync(base, { recursive: true, force: true }) } catch {} })
  const profile = path.join(base, 'profile')
  fs.mkdirSync(path.join(profile, 'node_modules', 'demo-plugin'), { recursive: true })
  fs.writeFileSync(path.join(profile, 'cordis.patch.yml'), 'rows:\n  - id: demo\n', 'utf8')
  fs.writeFileSync(path.join(profile, 'package.json'), '{"name":"demo-profile"}\n', 'utf8')
  fs.writeFileSync(path.join(profile, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n', 'utf8')
  fs.writeFileSync(path.join(profile, 'node_modules', 'demo-plugin', 'package.json'), '{"name":"demo-plugin"}\n', 'utf8')
  const previous = process.env.DSH_PROFILE_DIR
  process.env.DSH_PROFILE_DIR = profile
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_PROFILE_DIR
    else process.env.DSH_PROFILE_DIR = previous
  })
  const dir = path.join(base, 'state')
  fs.mkdirSync(dir, { recursive: true })
  return { base, profile, dir, file: path.join(dir, 'state.json'), backups: path.join(dir, 'backups') }
}

/** A profile that holds a broken configuration, with a separate state and backups root. */
function crashFixture(t, label, content = BROKEN_CONFIG) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-ar-loop-crash-${label}-`))
  t.after(() => { try { fs.rmSync(base, { recursive: true, force: true }) } catch {} })
  const profile = path.join(base, 'profile')
  const stateDir = path.join(base, 'state')
  const backupsDir = path.join(base, 'backups')
  fs.mkdirSync(profile, { recursive: true })
  fs.mkdirSync(stateDir, { recursive: true })
  fs.mkdirSync(backupsDir, { recursive: true })
  fs.writeFileSync(path.join(profile, 'cordis.patch.yml'), content, 'utf8')
  fs.writeFileSync(path.join(profile, 'package.json'), '{"name":"crash-profile"}\n', 'utf8')
  return { base, profile, stateDir, backupsDir }
}

/**
 * A fake Cordis context that keeps EVERY timer and tool the plugin registers.
 * `info` may throw to simulate a recovery pass that fails at its last step.
 */
function bootContext({ agents = [], info } = {}) {
  const tools = new Map()
  const routes = []
  const handlers = new Map()
  const intervals = []
  const timeouts = []
  const webServer = {
    register: (route) => { routes.push(route); return () => {} },
    getOrigin: () => 'http://127.0.0.1:5601',
    port: 5601,
    tapIndex: () => () => {},
  }
  const ctx = {
    logger: Object.assign(() => undefined, {
      info: info ?? (() => {}),
      warn: () => {},
      error: () => {},
    }),
    fiber: { state: 2 },
    agents: {
      list: () => agents,
      roots: () => agents,
      get: (id) => agents.find((agent) => String(agent.id) === String(id)),
    },
    goals: {
      get: () => undefined,
      resume: () => undefined,
      pause: () => undefined,
      disarm: () => undefined,
      block: () => undefined,
    },
    tools: {
      register: (definition) => {
        if (definition && definition.name) tools.set(definition.name, definition)
        return () => {}
      },
      guard: () => () => {},
    },
    get: (name) => (name === 'webServer' ? webServer : undefined),
    on: (event, handler) => {
      const list = handlers.get(event) || []
      list.push(handler)
      handlers.set(event, list)
      return () => {}
    },
    effect: (fn) => {
      const disposer = fn()
      return () => { if (typeof disposer === 'function') disposer() }
    },
    interval: (fn, ms) => {
      const timer = { fn, ms, disposed: false }
      intervals.push(timer)
      return () => { timer.disposed = true }
    },
    timeout: (fn, ms) => {
      const timer = { fn, ms, disposed: false }
      timeouts.push(timer)
      return () => { timer.disposed = true }
    },
    provide: () => {},
    emit: (event, payload) => {
      for (const handler of handlers.get(event) || []) handler(payload)
    },
  }
  return { ctx, tools, routes, intervals, timeouts, webServer, agents }
}

/** A manual clock/timer kit: nothing fires by itself. */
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
  return {
    timer,
    intervals,
    timeouts,
    liveIntervals: () => intervals.filter((entry) => entry.disposed === false),
  }
}

/** A real runtime on a temporary state file, with every side effect injected. */
function buildRuntime(fx, {
  runCommand,
  probeInstance,
  scheduleDetached,
  snapshot,
  agents = [],
  env,
  config = {},
  timers,
  info,
} = {}) {
  const fake = bootContext({ agents, info })
  const timerKit = timers ?? manualTimers()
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
    ...config,
  })
  const runtime = createRuntime(fake.ctx, normalized, {
    timer: timerKit.timer,
    env: { platform: 'win32', isDesktopApp: false, appExePath: null, ...(env ?? {}) },
    snapshot: snapshot ?? ((options) => takePreRestartSnapshot(options)),
    runCommand: runCommand ?? (async ({ command }) => ({ ok: true, command, exitCode: 0, timedOut: false })),
    scheduleDetached: scheduleDetached ?? (() => ({ ok: true, method: 'test', error: null })),
    launchWatcher: () => ({ ok: true, method: 'test', error: null }),
    probeInstance: probeInstance ?? (async () => ({ ok: false, reason: 'no new instance in this test' })),
  })
  return { runtime, fake, timerKit }
}

/** Mount the real plugin on a temporary state file through `apply`. */
function bootWithApply(fx, { info, config = {} } = {}) {
  const fake = bootContext({ info })
  const runtime = apply(fake.ctx, {
    stateFile: fx.file,
    recoveryDelayMs: 0,
    enabled: true,
    resumeOnBoot: true,
    maxSessions: 4,
    settleMs: 0,
    restartGraceMs: 0,
    restartMode: 'command',
    restartCommand: 'echo never',
    rollbackTimeoutMs: 1000,
    backupOnRestart: false,
    backupIncludePlugins: false,
    deferPollMs: 250,
    ...config,
  })
  const bootTimer = fake.timeouts.find((entry) => entry.ms === 0) ?? fake.timeouts[0]
  return { runtime, fake, bootTimer }
}

/** One complete snapshot copy of the live profile in the temp backups root. */
async function makeSnapshot(t, fx) {
  const snapshot = await createBackup({
    slimBackup: false,
    profileDir: fx.profile,
    backupsDir: fx.backups,
    includePlugins: false,
    now: Date.now(),
    kind: KIND_SNAPSHOT,
  })
  assert.equal(snapshot.ok, true, 'the fixture snapshot must be written: ' + JSON.stringify(snapshot))
  return snapshot
}

function rawIssuedRecord({ generation, requestedAt, now, attempts = 1 }) {
  return {
    version: 1,
    generation,
    result: 'issued',
    reason: null,
    by: 'execute-restart',
    at: now,
    atLocal: new Date(now).toISOString(),
    requestedAt,
    requestedAtLocal: new Date(requestedAt).toISOString(),
    waitedMs: Math.max(0, now - requestedAt),
    attempts,
    snapshotTaken: false,
    snapshotDir: null,
    requesters: [],
    bySessionId: null,
    waitsForever: true,
    forceRestartWhenBusy: false,
  }
}

/** The disk shape of a restart that was already handed to the OS by the old boot. */
function writeIssuedEvidence(fx, { oldRuntimeBootId, oldPid, generation = 5, now = Date.now() }) {
  const binding = profileBindingOf(fx.profile)
  const fullBootId = oldRuntimeBootId + '@' + binding
  fs.writeFileSync(path.join(fx.dir, EXIT_INTENT_FILE), JSON.stringify({
    version: 1,
    state: 'issued',
    kind: 'command',
    requestKey: 'g' + generation + '@' + (now - 2000),
    generation,
    requestedAt: now - 2000,
    bootId: fullBootId,
    pid: oldPid,
    profileBinding: binding,
    preparedAt: now - 2500,
    issuedAt: now - 1500,
    voidedAt: null,
    consumedAt: null,
    expiresAt: now + 600_000,
    reason: 'restart issued by the old boot',
    note: null,
  }, null, 2), 'utf8')
  writeRestartRequestRecord(fx.dir, rawIssuedRecord({ generation, requestedAt: now - 2000, now: now - 1500 }))
  writeRestartVerdict(fx.dir, {
    result: RESTART_RESULTS.PENDING,
    mode: 'command',
    generation,
    requestedAt: now - 2000,
    startedAt: now - 1500,
    previousBootId: oldRuntimeBootId,
    executionEntered: true,
    settledBy: 'main-flow',
    snapshot: { requested: false, taken: false, dir: null, stamp: null, at: null },
    checks: [],
  })
}

/** A checkpoint left behind by the old process after it handed out the restart. */
function seedIssuedCheckpoint(fx, { oldRuntimeBootId, oldPid, generation = 5, now = Date.now() }) {
  const state = createEmptyState(now)
  state.bootPid = oldPid
  state.bootId = oldRuntimeBootId
  state.generation = generation
  state.restart = {
    generation,
    requestedAt: now - 2000,
    reason: 'restart issued by the old boot',
    resume: true,
    attempt: 0,
    softWarned: false,
    failedAttempts: 0,
    notBefore: 0,
    requesters: [],
    parkGoals: true,
    skipBackup: false,
  }
  writeState(fx.file, state, now)
}

function canaryLines(file) {
  try {
    return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter((line) => line.trim() !== '').length
  } catch {
    return 0
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// A. ISSUED ONCE ⇒ NEVER EXECUTED AGAIN
// ═══════════════════════════════════════════════════════════════════════════

test('A1: after the command is issued, a hot-reload re-mount (second runtime on the same checkpoint) does not execute it again', async (t) => {
  const fx = fixture(t, 'a1-hot-reload')
  const commands = []
  // The real restart command kills the host, so the old process never resumes
  // from `runCommandFn`: model that with a promise that never settles.
  const runCommand = async ({ command }) => {
    commands.push(command)
    return new Promise(() => {})
  }

  const first = buildRuntime(fx, { runCommand })
  requestRestart(first.runtime.state, { reason: 'issued once', bySessionId: 'sess-self' })
  const oldExecution = first.runtime.executeRestart() // stays pending: the old process dies here
  assert.equal(await waitFor(() => commands.length === 1), true, 'the first dispatch reaches the restart command')
  void oldExecution

  // A hot reload replaces the plugin instance in the SAME process: a new
  // runtime reads the same checkpoint and re-arms whatever it thinks is pending.
  const second = buildRuntime(fx, { runCommand })
  second.runtime.rearmPendingRestart()
  for (const entry of second.timerKit.liveIntervals()) entry.fn()
  second.runtime.tick()
  await sleep(60)
  assert.equal(commands.length, 1, 'the re-mounted instance must not execute the issued command again')

  const reentry = second.runtime.executeRestart()
  await waitFor(() => commands.length > 1, 300)
  assert.equal(commands.length, 1, 'even an explicit executeRestart on the re-mounted instance is a no-op')
  void reentry

  const record = readRestartRequestRecord(fx.dir)
  assert.ok(record, 'the request record exists')
  assert.ok(TERMINAL.has(record.result), `the issued request must hold a terminal state, got ${record.result}`)
  assert.notEqual(record.result, 'executing', 'it must not stay in the transient executing state')
})

test('A2: when the recovery pass throws, its polling fallback does not execute an already-issued command again', async (t) => {
  const fx = fixture(t, 'a2-recovery-throw')
  const canary = path.join(fx.base, 'command-runs.txt')
  fs.writeFileSync(canary, 'issued\n', 'utf8') // the first (old-process) dispatch
  const now = Date.now()
  const oldRuntimeBootId = 'old-issued-runtime-a2'
  const oldPid = process.pid + 7001
  seedIssuedCheckpoint(fx, { oldRuntimeBootId, oldPid, now })
  writeIssuedEvidence(fx, { oldRuntimeBootId, oldPid, now })

  const { runtime, bootTimer } = bootWithApply(fx, {
    config: { restartCommand: `echo issued >> "${canary}"` },
  })
  assert.ok(bootTimer, 'the boot recovery pass is scheduled')
  // Force the recovery pass to throw on its first real call. The real boot
  // catches that rejection and used to re-arm polling for every pending request.
  const realPausedTeamsForOwnership = runtime.pausedTeamsForOwnership
  let injected = false
  runtime.pausedTeamsForOwnership = function injectedRecoveryFailure() {
    if (injected) return realPausedTeamsForOwnership.call(runtime)
    injected = true
    throw new Error('injected: the recovery pass failed')
  }
  bootTimer.fn()
  assert.equal(await waitFor(() => runtime.recovery && runtime.recovery.ran === true, 1500), true, 'the recovery pass ran')
  assert.equal(injected, true, 'the injected failure was reached inside the recovery pass')
  assert.equal(runtime.recovery.ok, false, 'the injected failure really reached the recovery fallback')

  await waitFor(() => readRestartVerdict(fx.dir).result !== RESTART_RESULTS.PENDING, 800)
  runtime.tick()
  const ranAgain = await waitFor(() => canaryLines(canary) > 1, 600)
  if (ranAgain) await sleep(1300) // let the buggy attempt's probe time out; keeps the run clean

  assert.equal(canaryLines(canary), 1, 'the recovery-failure fallback must not send a second restart command')
  const record = readRestartRequestRecord(fx.dir)
  assert.ok(record, 'the request record exists')
  assert.ok(TERMINAL.has(record.result), `the request must end in a terminal state, got ${record.result}`)
})

test('A3: a new boot that settles a fresh-looking checkpoint with durable issued evidence does not carry the request out again', async (t) => {
  const fx = fixture(t, 'a3-new-boot')
  const canary = path.join(fx.base, 'command-runs.txt')
  fs.writeFileSync(canary, 'issued\n', 'utf8')
  const now = Date.now()
  const oldRuntimeBootId = 'old-issued-runtime-a3'
  const oldPid = process.pid + 7002
  // The checkpoint looks "never executed" to the old rule: attempt 0, no snapshot,
  // fresh requestedAt. The durable evidence is what proves it WAS issued.
  seedIssuedCheckpoint(fx, { oldRuntimeBootId, oldPid, now })
  writeIssuedEvidence(fx, { oldRuntimeBootId, oldPid, now })

  const { runtime, bootTimer } = bootWithApply(fx, {
    config: { restartCommand: `echo issued >> "${canary}"` },
  })
  assert.ok(bootTimer, 'the boot recovery pass is scheduled')
  bootTimer.fn()
  assert.equal(await waitFor(() => runtime.recovery && runtime.recovery.ran === true, 1500), true, 'the recovery pass ran')
  await waitFor(() => readRestartVerdict(fx.dir).result !== RESTART_RESULTS.PENDING, 800)

  runtime.tick()
  const ranAgain = await waitFor(() => canaryLines(canary) > 1, 600)
  if (ranAgain) await sleep(1300)

  assert.equal(canaryLines(canary), 1, 'a new boot must not execute a restart that was already issued')
  const record = readRestartRequestRecord(fx.dir)
  assert.ok(record, 'the request record exists')
  assert.ok(TERMINAL.has(record.result), `the request must end in a terminal state, got ${record.result}`)
  assert.notEqual(record.result, 'executing', 'the new boot must not overwrite the issued fate with executing')
})

// ═══════════════════════════════════════════════════════════════════════════
// B. ISSUED BUT THE OLD PROCESS SURVIVED / THE PROBE TIMED OUT
// ═══════════════════════════════════════════════════════════════════════════

for (const variant of [
  { label: 'B1: the command returns ok but the old process stays alive and the probe fails', outcome: { ok: true, exitCode: 0, timedOut: false }, reason: 'timed out waiting for the new instance to answer' },
  { label: 'B2: the command outlives its window and the probe times out', outcome: { ok: true, exitCode: null, timedOut: true }, reason: 'the new instance never answered (timeout)' },
]) {
  test(variant.label, async (t) => {
    const fx = fixture(t, 'b-survivor')
    const commands = []
    const { runtime, timerKit } = buildRuntime(fx, {
      runCommand: async ({ command }) => {
        commands.push(command)
        return { ...variant.outcome, command, error: null }
      },
      probeInstance: async () => ({ ok: false, reason: variant.reason }),
      config: { rollbackTimeoutMs: 1000 },
    })
    requestRestart(runtime.state, { reason: 'the old process should have died', bySessionId: 'sess-self' })
    await runtime.executeRestart()
    assert.equal(commands.length, 1, 'the restart command was sent exactly once')

    const verdict = readRestartVerdict(fx.dir)
    assert.equal(verdict.result, 'failed', 'a command that did not replace the process is a failed restart')
    const record = readRestartRequestRecord(fx.dir)
    assert.equal(record.result, 'failed', `the request must end as failed, got ${record.result}`)
    assert.equal(runtime.state.restart ?? null, null, 'the failed request must not stay pending in memory')

    // Nothing may schedule a second command automatically…
    for (const entry of timerKit.liveIntervals()) entry.fn()
    await runtime.tick()
    await waitFor(() => commands.length > 1, 500)
    assert.equal(commands.length, 1, 'no automatic second command after the issued one failed to take effect')

    // …and an explicit re-entry is refused for the same issue.
    await runtime.executeRestart()
    await sleep(30)
    assert.equal(commands.length, 1, 'the issued request cannot be re-entered after it failed')
  })
}

// ═══════════════════════════════════════════════════════════════════════════
// C. EXPECTED EXIT vs REAL CRASH (automatic rollback control)
// ═══════════════════════════════════════════════════════════════════════════

function inertTimer() {
  return { unref() {} }
}

/** One backup copy that a real rollback can restore. */
function seedGoodCopy(backupsDir, name = '2026-01-02T00-00-00-000Z') {
  const dir = path.join(backupsDir, name)
  fs.mkdirSync(path.join(dir, 'config'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'config', 'cordis.patch.yml'), GOOD_CONFIG, 'utf8')
  fs.writeFileSync(path.join(dir, 'config', 'package.json'), '{"name":"good-profile"}\n', 'utf8')
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({
    at: 1_700_000_000_000,
    atLocal: null,
    bytes: 10,
    files: ['cordis.patch.yml', 'package.json'],
    includePlugins: false,
  }), 'utf8')
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({
    kind: 'known-good',
    at: 1_700_000_000_000,
    trigger: 'first-install',
    boot: { started: true, contentMatched: true },
    intervention: false,
  }), 'utf8')
  return dir
}

function readRollbackRecord(stateDir) {
  const file = path.join(stateDir, AUTO_ROLLBACK_RECORD_FILE)
  if (!fs.existsSync(file)) return null
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

function writeExitIntent(stateDir, record) {
  fs.writeFileSync(path.join(stateDir, EXIT_INTENT_FILE), JSON.stringify(record, null, 2), 'utf8')
}

/** Every field of a well-formed issued credential for the dying boot. */
function issuedIntent({ binding, bootId, pid, requestKey, generation = 7, requestedAt, now, expiresAt }) {
  return {
    version: 1,
    state: 'issued',
    kind: 'command',
    requestKey: requestKey ?? ('g' + generation + '@' + requestedAt),
    generation,
    requestedAt,
    bootId,
    pid,
    profileBinding: binding,
    preparedAt: now - 1000,
    issuedAt: now - 500,
    voidedAt: null,
    consumedAt: null,
    expiresAt: expiresAt ?? now + 600_000,
    reason: 'plugin-arranged restart',
    note: null,
  }
}

/**
 * Boot a new instance over a crashed marker of the previous one.
 * Returns the wiring outcome plus the paths the assertions inspect.
 */
function runCrashBoot(t, {
  label,
  intent, // (context) => record | null  (null: no intent file at all)
  bootPidOffset = 4000,
  newRuntimeBootId = 'new-runtime-boot',
}) {
  const fx = crashFixture(t, label)
  seedGoodCopy(fx.backupsDir)
  const now = Date.now()
  const binding = profileBindingOf(fx.profile)
  const oldRuntime = 'old-runtime-boot-' + label
  const oldFullBootId = oldRuntime + '@' + binding
  const oldPid = process.pid + bootPidOffset
  writeBootStarting(fx.stateDir, { at: now - 60_000, bootId: oldFullBootId, pid: oldPid })
  const context = { fx, now, binding, oldRuntime, oldFullBootId, oldPid, requestKey: 'g7@' + (now - 5000) }
  const record = typeof intent === 'function' ? intent(context) : intent
  if (record !== null && record !== undefined) writeExitIntent(fx.stateDir, record)

  const outcome = runBootStateWiring({
    stateDir: fx.stateDir,
    profileDir: fx.profile,
    backupsDir: fx.backupsDir,
    bootId: newRuntimeBootId,
    now: () => now,
    setTimeout: () => inertTimer(),
  })
  const profileNow = fs.readFileSync(path.join(fx.profile, 'cordis.patch.yml'), 'utf8')
  const rollbackRecord = readRollbackRecord(fx.stateDir)
  const intentAfter = (() => {
    const file = path.join(fx.stateDir, EXIT_INTENT_FILE)
    if (!fs.existsSync(file)) return null
    try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
  })()
  return { ...context, outcome, profileNow, rollbackRecord, intentAfter }
}

test('C1: an issued exit intent that matches the dying boot spares the auto-rollback, and is consumed exactly once', (t) => {
  const first = runCrashBoot(t, {
    label: 'expected-exit',
    intent: ({ binding, oldFullBootId, oldPid, requestKey, now }) => issuedIntent({
      binding, bootId: oldFullBootId, pid: oldPid, requestKey, generation: 7, requestedAt: now - 5000, now,
    }),
  })

  assert.equal(first.outcome.rolledBack, false, 'a self-arranged exit must not trigger the automatic rollback')
  assert.equal(first.outcome.classification, 'expected-exit', 'the outcome names the expected exit')
  assert.equal(first.profileNow, BROKEN_CONFIG, 'the profile is left EXACTLY as it was on disk')
  assert.ok(first.rollbackRecord, 'the decision is on record')
  assert.equal(first.rollbackRecord.classification, 'expected-exit')
  assert.equal(first.rollbackRecord.rolledBack, false)
  assert.equal(first.rollbackRecord.expectedExit, true)
  assert.deepEqual(first.rollbackRecord.restored ?? [], [], 'nothing was restored')
  assert.ok(
    first.intentAfter === null || first.intentAfter.state === 'consumed',
    'the credential is consumed (or removed) after the new boot used it: ' + JSON.stringify(first.intentAfter),
  )

  // THE CREDENTIAL IS ONE-SHOT. The new boot now crashes for real (its own
  // starting marker, no fresh intent); the boot after it must roll back.
  const secondBootId = 'new-runtime-boot@' + first.binding
  const secondPid = process.pid + 5001
  const later = first.now + 2000
  writeBootStarting(first.fx.stateDir, { at: later, bootId: secondBootId, pid: secondPid })
  const second = runBootStateWiring({
    stateDir: first.fx.stateDir,
    profileDir: first.fx.profile,
    backupsDir: first.fx.backupsDir,
    bootId: 'third-runtime-boot',
    now: () => later,
    setTimeout: () => inertTimer(),
  })
  assert.equal(second.crashed, true, 'the second death is a real crash')
  assert.equal(second.rolledBack, true, 'the consumed credential cannot excuse a second crash')
  assert.equal(
    fs.readFileSync(path.join(first.fx.profile, 'cordis.patch.yml'), 'utf8'),
    GOOD_CONFIG,
    'the good configuration was restored',
  )
})

test('C2: a crash with NO exit intent still rolls back', (t) => {
  const run = runCrashBoot(t, { label: 'no-intent', intent: null })
  assert.equal(run.outcome.crashed, true)
  assert.equal(run.outcome.rolledBack, true, 'a real crash must still be rolled back')
  assert.equal(run.profileNow, GOOD_CONFIG, 'the good copy is live again')
  assert.ok(run.rollbackRecord && run.rollbackRecord.restored.length > 0, 'the rollback restored files')
  assert.notEqual(run.rollbackRecord.classification, 'expected-exit')
})

test('C3: an exit intent for a DIFFERENT bootId (even with the same pid) does not excuse the crash', (t) => {
  const run = runCrashBoot(t, {
    label: 'wrong-boot',
    intent: ({ binding, oldPid, requestKey, now }) => issuedIntent({
      binding,
      bootId: 'stranger-runtime@' + binding,
      pid: oldPid,
      requestKey,
      requestedAt: now - 5000,
      now,
    }),
  })
  assert.equal(run.outcome.rolledBack, true, 'wrong boot identity is a real crash')
  assert.equal(run.profileNow, GOOD_CONFIG)
})

test('C4: an EXPIRED exit intent does not excuse the crash', (t) => {
  const run = runCrashBoot(t, {
    label: 'expired',
    intent: ({ binding, oldFullBootId, oldPid, requestKey, now }) => issuedIntent({
      binding,
      bootId: oldFullBootId,
      pid: oldPid,
      requestKey,
      requestedAt: now - 5000,
      now,
      expiresAt: now - 1,
    }),
  })
  assert.equal(run.outcome.rolledBack, true, 'an expired credential is a real crash')
  assert.equal(run.profileNow, GOOD_CONFIG)
})

test('C5: an exit intent bound to a DIFFERENT profile does not excuse the crash', (t) => {
  const run = runCrashBoot(t, {
    label: 'wrong-profile',
    intent: ({ fx, oldFullBootId, oldPid, requestKey, now }) => {
      const other = path.join(fx.base, 'other-profile')
      fs.mkdirSync(other, { recursive: true })
      const foreignBinding = profileBindingOf(other)
      assert.notEqual(foreignBinding, profileBindingOf(fx.profile), 'the fixture needs two different profile bindings')
      return issuedIntent({
        binding: foreignBinding,
        bootId: oldFullBootId,
        pid: oldPid,
        requestKey,
        requestedAt: now - 5000,
        now,
      })
    },
  })
  assert.equal(run.outcome.rolledBack, true, 'a credential from another profile is a real crash')
  assert.equal(run.profileNow, GOOD_CONFIG)
})

test('C6: a prepared (not issued) exit intent is still a crash and rolls back', (t) => {
  const run = runCrashBoot(t, {
    label: 'prepared',
    intent: ({ binding, oldFullBootId, oldPid, requestKey, now }) => ({
      ...issuedIntent({ binding, bootId: oldFullBootId, pid: oldPid, requestKey, requestedAt: now - 5000, now }),
      state: 'prepared',
      issuedAt: null,
    }),
  })
  assert.equal(run.outcome.rolledBack, true, 'dying while only prepared is a real crash')
  assert.equal(run.profileNow, GOOD_CONFIG)
})

test('C7: a VOID exit intent is still a crash and rolls back', (t) => {
  const run = runCrashBoot(t, {
    label: 'void',
    intent: ({ binding, oldFullBootId, oldPid, requestKey, now }) => ({
      ...issuedIntent({ binding, bootId: oldFullBootId, pid: oldPid, requestKey, requestedAt: now - 5000, now }),
      state: 'void',
      voidedAt: now - 100,
    }),
  })
  assert.equal(run.outcome.rolledBack, true, 'a voided credential is a real crash')
  assert.equal(run.profileNow, GOOD_CONFIG)
})

// ═══════════════════════════════════════════════════════════════════════════
// D. BOOT SELF-VERIFICATION: PROCESS IDENTITY + BOOT-TIME SNAPSHOT
// ═══════════════════════════════════════════════════════════════════════════

test('D1: a pending record written AFTER this boot started is not settled by this boot (not ok, not succeeded, not certified)', async (t) => {
  const fx = fixture(t, 'd1-self-written')
  const snapshot = await makeSnapshot(t, fx)
  const { runtime, bootTimer } = bootWithApply(fx)
  assert.ok(bootTimer, 'the boot verification pass is scheduled')
  assert.equal(runtime.isNewBoot, true, 'this is a fresh boot')

  const now = Date.now()
  // THIS boot now writes a pending verdict (as the old instance did at the
  // start of its restart flow), naming ITSELF as the process being replaced.
  writeRestartRequestRecord(fx.dir, rawIssuedRecord({ generation: 7, requestedAt: now - 1000, now: now - 500 }))
  writeRestartVerdict(fx.dir, {
    result: RESTART_RESULTS.PENDING,
    mode: 'command',
    generation: 7,
    requestedAt: now - 1000,
    startedAt: now - 500,
    previousBootId: runtime.bootId,
    executionEntered: true,
    settledBy: 'main-flow',
    snapshot: { requested: true, taken: true, dir: snapshot.dir, stamp: snapshot.stamp, at: now - 500 },
    checks: [],
  })

  bootTimer.fn()
  await waitFor(() => {
    const verdict = readRestartVerdict(fx.dir)
    const request = readRestartRequestRecord(fx.dir)
    return verdict.result !== RESTART_RESULTS.PENDING || request.result === 'succeeded'
  }, 400)

  const verdict = readRestartVerdict(fx.dir)
  assert.notEqual(verdict.result, RESTART_RESULTS.OK, 'a record written by this boot itself must never be verified as ok')
  assert.notEqual(verdict.processChanged, true, 'the process did not change')
  assert.equal(verdict.result, RESTART_RESULTS.PENDING, 'the record did not exist when this boot started, so this boot must leave it untouched')

  const request = readRestartRequestRecord(fx.dir)
  assert.notEqual(request.result, 'succeeded', 'the request must not be marked succeeded by its own writer')
  assert.ok(['issued', 'pending', 'failed', 'cancelled'].includes(request.result), `unexpected request fate ${request.result}`)

  const meta = readBackupMeta(snapshot.dir)
  assert.notEqual(meta.certifiedBy, 'full-checks', 'the snapshot must not be stamped as verified-bootable')
  assert.notEqual(meta.boot && meta.boot.started, true, 'no boot record may be written on the snapshot')
})

test('D2: a pending record with previousBootId === this bootId (same process) fails, does not mark the request succeeded, and does not certify the snapshot', async (t) => {
  const fx = fixture(t, 'd2-same-process')
  const SAME_BOOT = 'same-process-boot-d2'
  const now = Date.now()
  // The checkpoint says THIS pid already booted with SAME_BOOT: a reload of the
  // same process, so the runtime keeps that boot id.
  const state = createEmptyState(now)
  state.bootPid = process.pid
  state.bootId = SAME_BOOT
  state.generation = 7
  writeState(fx.file, state, now)
  const snapshot = await makeSnapshot(t, fx)
  writeRestartRequestRecord(fx.dir, rawIssuedRecord({ generation: 7, requestedAt: now - 2000, now: now - 1000 }))
  writeRestartVerdict(fx.dir, {
    result: RESTART_RESULTS.PENDING,
    mode: 'command',
    generation: 7,
    requestedAt: now - 2000,
    startedAt: now - 1000,
    previousBootId: SAME_BOOT,
    executionEntered: true,
    settledBy: 'main-flow',
    snapshot: { requested: true, taken: true, dir: snapshot.dir, stamp: snapshot.stamp, at: now - 1000 },
    checks: [],
  })
  const metaFile = path.join(snapshot.dir, 'meta.json')
  const metaBefore = fs.readFileSync(metaFile, 'utf8')

  const { runtime } = bootWithApply(fx)
  assert.equal(runtime.bootId, SAME_BOOT, 'the runtime kept the checkpoint boot id (same process)')
  assert.equal(runtime.isNewBoot, false, 'a reload in the same process is not a new boot')
  runtime.webPort = 5601
  runtime.recovery = { ran: true, ok: true, detail: 'the boot recovery finished' }

  const record = await verifyRestartBoot(runtime, { timeoutMs: 50 })
  assert.ok(record, 'verifyRestartBoot returned the verdict it wrote')
  assert.equal(record.result, RESTART_RESULTS.FAILED, 'the process was not replaced: the verdict must be failed')
  assert.notEqual(record.processChanged, true, 'processChanged must not be true for the same process')
  assert.match(String(record.reason), /did not replace the process|does not replace the process/i)

  const request = readRestartRequestRecord(fx.dir)
  assert.equal(request.result, 'failed', `the request must be recorded as failed, got ${request.result}`)

  assert.equal(fs.readFileSync(metaFile, 'utf8'), metaBefore, 'the snapshot meta.json is byte-for-byte untouched')
  const meta = readBackupMeta(snapshot.dir)
  assert.notEqual(meta.certifiedBy, 'full-checks', 'a same-process verdict must not certify the snapshot')
})

test('D3: a pending record with an UNKNOWN previousBootId (legacy / missing) fails and records the request as failed', async (t) => {
  const fx = fixture(t, 'd3-unknown-identity')
  const now = Date.now()
  const snapshot = await makeSnapshot(t, fx)
  writeRestartRequestRecord(fx.dir, rawIssuedRecord({ generation: 8, requestedAt: now - 2000, now: now - 1000 }))
  writeRestartVerdict(fx.dir, {
    result: RESTART_RESULTS.PENDING,
    mode: 'command',
    generation: 8,
    requestedAt: now - 2000,
    startedAt: now - 1000,
    // previousBootId is missing (written by an old build).
    executionEntered: true,
    settledBy: 'main-flow',
    snapshot: { requested: true, taken: true, dir: snapshot.dir, stamp: snapshot.stamp, at: now - 1000 },
    checks: [],
  })
  const metaBefore = fs.readFileSync(path.join(snapshot.dir, 'meta.json'), 'utf8')

  const { runtime, bootTimer } = bootWithApply(fx)
  assert.equal(runtime.isNewBoot, true)
  bootTimer.fn()
  const settled = await waitFor(() => {
    const verdict = readRestartVerdict(fx.dir)
    return verdict.result === 'failed' || verdict.result === 'ok'
  }, 800)
  assert.equal(settled, true, 'the pending verdict was evaluated')
  const verdict = readRestartVerdict(fx.dir)
  assert.equal(verdict.result, 'failed', 'without a known previous boot id the restart cannot be proven')
  assert.match(String(verdict.reason), /cannot tell whether the restart replaced the process|previousBootId/i)

  const request = readRestartRequestRecord(fx.dir)
  assert.equal(request.result, 'failed', `the request must be recorded as failed, got ${request.result}`)
  assert.equal(fs.readFileSync(path.join(snapshot.dir, 'meta.json'), 'utf8'), metaBefore, 'meta.json untouched')
  const meta = readBackupMeta(snapshot.dir)
  assert.notEqual(meta.certifiedBy, 'full-checks', 'an unknown identity must not certify the snapshot')
})

test('D4: a normal new process, with all four checks passing, is still ok + processChanged and certifies its snapshot', async (t) => {
  const fx = fixture(t, 'd4-new-process')
  const now = Date.now()
  const snapshot = await makeSnapshot(t, fx)
  writeRestartRequestRecord(fx.dir, rawIssuedRecord({ generation: 9, requestedAt: now - 3000, now: now - 1500 }))
  writeRestartVerdict(fx.dir, {
    result: RESTART_RESULTS.PENDING,
    mode: 'command',
    generation: 9,
    requestedAt: now - 3000,
    startedAt: now - 1500,
    previousBootId: 'old-process-boot-d4',
    executionEntered: true,
    settledBy: 'main-flow',
    snapshot: { requested: true, taken: true, dir: snapshot.dir, stamp: snapshot.stamp, at: now - 1500 },
    checks: [],
  })

  const { runtime, bootTimer } = bootWithApply(fx)
  assert.equal(runtime.isNewBoot, true)
  bootTimer.fn()
  const settled = await waitFor(() => ['ok', 'failed'].includes(readRestartVerdict(fx.dir).result), 1500)
  assert.equal(settled, true, 'the boot verification reached a verdict')

  const verdict = readRestartVerdict(fx.dir)
  assert.equal(verdict.result, RESTART_RESULTS.OK, 'a real new process with four passing checks is still ok')
  assert.equal(verdict.bootId, runtime.bootId, 'the verdict names the verifying boot')
  assert.equal(verdict.previousBootId, 'old-process-boot-d4')
  assert.equal(verdict.checks.length, 4, 'all four startup checks ran')
  assert.equal(verdict.checks.every((check) => check.ok === true), true, 'and every one passed')

  // The verdict file keeps its historical shape; processChanged / falseSuccess
  // live in the history line appended for this very write.
  const line = readRestartHistory(fx.dir).filter((entry) => entry.bootId === runtime.bootId).pop()
  assert.ok(line, 'the history has the line of this verdict')
  assert.equal(line.result, 'ok')
  assert.equal(line.processChanged, true, 'the history proves the process changed')
  assert.equal(line.falseSuccess, false, 'an ok verdict can no longer be a false success')
  assert.equal(line.checksOk, true, 'all four checks passed in the history too')

  const request = readRestartRequestRecord(fx.dir)
  assert.equal(request.result, 'succeeded', 'a verified new-process boot marks the request succeeded')

  const meta = readBackupMeta(snapshot.dir)
  assert.equal(meta.certifiedBy, 'full-checks', 'the boot may certify the snapshot it proved')
  assert.equal(meta.boot && meta.boot.started, true)
})

// ═══════════════════════════════════════════════════════════════════════════
// E. RETRY PATHS THAT MUST STAY ALIVE (green controls, not regressions)
// ═══════════════════════════════════════════════════════════════════════════

test('E1: a failed schedule is retried once; the second failure keeps the request in the late-helper confirmation window', async (t) => {
  const fx = fixture(t, 'e1-schedule-retry')
  const scheduled = []
  const { runtime } = buildRuntime(fx, {
    env: { isDesktopApp: true, appExePath: APP_EXE },
    config: { restartMode: 'app', restartCommand: '', relaunchDelaySeconds: 0 },
    scheduleDetached: (options) => {
      scheduled.push(options)
      return { ok: false, method: 'test', error: 'spawnSync powershell.exe ETIMEDOUT' }
    },
  })
  requestRestart(runtime.state, { reason: 'retry once', bySessionId: 'sess-self' })

  await runtime.executeRestart() // attempt 1: scheduling failed → backoff, request still alive
  assert.equal(scheduled.length, 1)
  assert.equal(runtime.state.restart.failedAttempts, 1, 'the first failure is recorded')
  assert.ok(runtime.state.restart.notBefore > Date.now(), 'a backoff is set before the retry')
  let record = readRestartRequestRecord(fx.dir)
  assert.equal(record.result, 'deferred', 'the failed schedule postpones the request, it does not cancel it')

  // The backoff passes and the poller tries once more.
  runtime.state.restart.notBefore = 0
  runtime.tick()
  assert.equal(await waitFor(() => scheduled.length === 2, 1500), true, 'the poller retries the schedule once')
  await waitFor(() => Number(runtime.state.restart && runtime.state.restart.scheduleConfirmUntil) > 0, 500)

  record = readRestartRequestRecord(fx.dir)
  assert.equal(record.result, 'deferred', 'the second failure keeps the request waiting for the late helper')
  assert.match(String(record.reason), /waiting for the late restart helper to confirm/)
  assert.ok(runtime.state.restart, 'the request is still kept')
  assert.ok(runtime.state.restart.scheduleConfirmUntil > Date.now(), 'the 90s confirmation window is open')

  for (let round = 0; round < 3; round += 1) await runtime.tick()
  assert.equal(scheduled.length, 2, 'nothing is scheduled again while the confirmation window is open')
})

test('E2: a desktop helper refused by the idle gate is voided and retried (KEEP-3), not treated as a final issue', async (t) => {
  const fx = fixture(t, 'e2-helper-retry')
  const scheduled = []
  const timerKit = manualTimers()
  const { runtime } = buildRuntime(fx, {
    timers: timerKit,
    env: { isDesktopApp: true, appExePath: APP_EXE },
    config: { restartMode: 'app', restartCommand: '', relaunchDelaySeconds: 0 },
    scheduleDetached: (options) => {
      scheduled.push(options)
      return { ok: true, method: 'test', error: null }
    },
  })
  requestRestart(runtime.state, { reason: 'helper may be refused by the gate', bySessionId: 'sess-self' })
  await runtime.executeRestart()
  assert.equal(scheduled.length, 1, 'the detached helper was scheduled once')
  assert.equal(runtime.state.phase, 'restarting')

  // The helper did NOT kill this process (the gate refused it): the recovery
  // timer fires while we are still alive.
  const gateRecovery = timerKit.timeouts.filter((entry) => entry.ms >= 1000 && entry.disposed === false).pop()
  assert.ok(gateRecovery, 'the gate-recovery timer was armed after scheduling the helper')
  gateRecovery.fn()

  assert.equal(runtime.state.restart.gateAborts, 1, 'the refusal is counted as a gate abort')
  assert.ok(runtime.state.restart, 'the request is kept after the refusal')
  const intentFile = path.join(fx.dir, EXIT_INTENT_FILE)
  if (fs.existsSync(intentFile)) {
    const intent = JSON.parse(fs.readFileSync(intentFile, 'utf8'))
    assert.notEqual(intent.state, 'issued', 'a refused helper must not leave a live issued exit intent')
  }

  // The next quiet window lets the request be carried out again: the voided
  // credential does not lock the retry out.
  await runtime.tick()
  assert.equal(await waitFor(() => scheduled.length === 2, 1500), true, 'the refused helper is retried after the next tick')
  const record = readRestartRequestRecord(fx.dir)
  assert.notEqual(record.result, 'cancelled', 'the refusal never cancels the request')
})

test('E3: a conversation that becomes busy right after the snapshot defers the restart with no command issued', async (t) => {
  const fx = fixture(t, 'e3-snapshot-then-busy')
  const agents = []
  const commands = []
  const fake = bootContext({ agents })
  const timerKit = manualTimers()
  const snapshotResult = {
    backup: { ok: true, dir: path.join(fx.backups, 'fake-snapshot'), bytes: 0, totalBytes: 0, fileCount: 0 },
    profileDir: fx.profile,
    requested: true,
    durationMs: 0,
    error: null,
  }
  const runtime = createRuntime(fake.ctx, normalizeConfig({
    stateFile: fx.file,
    restartMode: 'command',
    restartCommand: 'echo never',
    settleMs: 0,
    restartGraceMs: 0,
    backupOnRestart: true,
    backupIncludePlugins: false,
    deferPollMs: 250,
  }), {
    timer: timerKit.timer,
    env: { platform: 'win32', isDesktopApp: false, appExePath: null },
    snapshot: async () => {
      // The copy takes a moment, and during it a conversation starts.
      agents.push({ id: 'sess-late', status: 'running' })
      return snapshotResult
    },
    runCommand: async ({ command }) => {
      commands.push(command)
      return { ok: true, command, exitCode: 0, timedOut: false }
    },
    launchWatcher: () => ({ ok: true, method: 'test', error: null }),
    probeInstance: async () => ({ ok: true, reason: 'the new instance answered' }),
  })

  requestRestart(runtime.state, { reason: 'snapshot then busy', bySessionId: 'sess-self' })
  await runtime.executeRestart()

  assert.equal(commands.length, 0, 'no restart command may be issued while the gate is closed')
  assert.ok(runtime.state.restart, 'the request is kept (deferred, not dropped)')
  assert.equal(runtime.state.phase, 'deferred')
  const record = readRestartRequestRecord(fx.dir)
  assert.equal(record.result, 'deferred')
  assert.match(String(record.reason), /after the snapshot/)
  assert.ok(timerKit.liveIntervals().length > 0, 'the poller is re-armed to try again later')
})

test('E4: a requester whose own turn is still running STILL blocks the restart gate (the gate is not relaxed)', async (t) => {
  const fx = fixture(t, 'e4-requester-still-blocks')
  const commands = []
  const running = { id: 'sess-self', status: 'running' }
  const { runtime } = buildRuntime(fx, {
    agents: [running],
    runCommand: async ({ command }) => {
      commands.push(command)
      return { ok: true, command, exitCode: 0, timedOut: false }
    },
  })
  requestRestart(runtime.state, { reason: 'my own turn is still running', bySessionId: 'sess-self' })

  runtime.tick()
  await sleep(50)

  const busy = runtime.busyAgents()
  assert.equal(busy.some((entry) => String(entry.sessionId) === 'sess-self'), true, 'busyAgents still reports the running requester')
  assert.equal(commands.length, 0, 'the restart must wait for the running turn to finish naturally')
  assert.ok(runtime.state.restart, 'the request is preserved while waiting')

  const gate = JSON.parse(fs.readFileSync(path.join(fx.dir, 'restart-gate.json'), 'utf8'))
  assert.equal(gate.action, 'wait', 'the gate decided to wait')
  assert.equal(gate.blockedBy.some((entry) => String(entry.sessionId) === 'sess-self'), true, 'and names the running requester as a blocker')

  for (let round = 0; round < 3; round += 1) runtime.tick()
  await sleep(40)
  assert.equal(commands.length, 0, 'repeated ticks do not bypass the running requester')
  assert.ok(runtime.state.restart, 'the request is still preserved')
})
