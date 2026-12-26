/**
 * t8 — end-to-end fault-injection regression tests for the ONE-SHOT shutdown
 * intent (C-SLEEP-2): a shutdown command that has started spends the ticket for
 * good; killing the plugin process right after the command started must never
 * let a later mount shut the machine down again.
 *
 * Every test here mounts the REAL plugin through `apply()` with an injected
 * fake spawner (`options.sleepSpawn`). Nothing in this file can start a real
 * shutdown command: the spawner only ever returns plain EventEmitter doubles
 * or throws. No real `shutdown.exe`, `systemctl` or `osascript` is invoked.
 *
 * The child-host mode of this same file is how the core case is reproduced:
 * the parent waits for the fake spawner to announce `SPAWNED`, waits 72 ms and
 * SIGKILLs the child. On the old code (f2eecb, 1.2.6) the checkpoint on disk
 * still says armed at that moment, so remounting on the SAME state file spawns
 * the shutdown command again. On the fixed code the ticket was already spent
 * and strictly written before the spawn, so the remount stays silent.
 *
 * Isolation (F1): every path the mounted plugin may write points into this
 * run's scratch root — TEMP/TMP, DSH_PROFILE_DIR and DSH_HOME. The plugin
 * remembers the profile directory in `<DSH_HOME>/storages/dsh-autorestart/
 * profile-dir.json`; without the DSH_HOME redirection those writes landed in
 * the real `~/.dsh` of the machine running the tests. The original DSH_HOME is
 * restored when the run ends.
 *
 * Temporary files: only `~/.dsh-scratch/test-runs/dsh-autorestart/sleep-one-shot-*`
 * (the process TEMP/TMP, DSH_PROFILE_DIR and DSH_HOME are pointed there as
 * well) and the whole run root is removed at the end, red or green.
 */

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test, { after } from 'node:test'

import { apply } from '../index.js'

const IS_CHILD_HOST = process.argv.includes('--t8-child-host')
const SLEEP_PATH = '/__dsh_autorestart/sleep'
const HOST_SESSION = 'bootid:t8-same-boot-session'
/** One fixed `armedAt` used by the restore/stale cases: time alone must not decide. */
const FIXED_ARMED_AT = Date.now() - 5000
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
/** The caller's harness home, captured BEFORE this file points DSH_HOME at the sandbox. */
const ORIGINAL_DSH_HOME = process.env.DSH_HOME

/* ------------------------------------------------------------------ *
 * Scratch area (only ~/.dsh-scratch/test-runs/dsh-autorestart/...).
 * ------------------------------------------------------------------ */

let RUN_ROOT = null
let runRootCleaned = false

function cleanupRunRoot() {
  if (IS_CHILD_HOST || RUN_ROOT === null) return
  // Always hand the caller its own DSH_HOME back (idempotent; also on the
  // exit fallback). The sandbox is useless to the machine once the run is over.
  if (ORIGINAL_DSH_HOME === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = ORIGINAL_DSH_HOME
  if (runRootCleaned) return
  try {
    fs.rmSync(RUN_ROOT, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 })
    runRootCleaned = true
  } catch (error) {
    // Never swallow a cleanup failure silently.
    process.stderr.write(`[sleep-one-shot-intent] cleanup-failed: ${RUN_ROOT}: ${String(error)}\n`)
  }
}

function tempStateFile(label) {
  const dir = fs.mkdtempSync(path.join(RUN_ROOT, `case-${label}-`))
  return path.join(dir, 'state.json')
}

/* ------------------------------------------------------------------ *
 * Isolation: a sandbox profile and an idle, stubbed plugin-market probe.
 * ------------------------------------------------------------------ */

let marketStubbed = false
function installMarketStub() {
  if (marketStubbed) return
  marketStubbed = true
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    const text = typeof url === 'string' ? url : (url && typeof url.url === 'string' ? url.url : String(url))
    let pathname = ''
    try { pathname = new URL(text).pathname } catch { /* not a URL we stub */ }
    if (pathname === '/dsh-market/status' || pathname.endsWith('/dsh-market/status')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ busy: false, active: false, currentPackage: null, phase: null }),
      }
    }
    if (typeof realFetch === 'function') return realFetch(url, init)
    throw new Error(`unexpected network request in sleep-one-shot-intent: ${text}`)
  }
}

/* ------------------------------------------------------------------ *
 * The fake Host: routes, fake timers, fake logger, fake agents/goals.
 * ------------------------------------------------------------------ */

function createContext({ agents = [] } = {}) {
  const routes = []
  const timers = []
  const logs = []
  const record = (level) => (...parts) => {
    logs.push({ level, message: parts.map((part) => (typeof part === 'string' ? part : JSON.stringify(part))).join(' ') })
  }
  const webServer = {
    register: (route) => { routes.push(route); return () => {} },
    getOrigin: () => 'http://127.0.0.1:1234',
    tapIndex: () => () => {},
  }
  const ctx = {
    logger: { info: record('info'), warn: record('warn'), error: record('error'), debug: record('debug') },
    fiber: { state: 2 },
    agents: { list: () => agents, roots: () => agents, get: () => undefined },
    goals: { get: () => undefined, resume: () => undefined },
    tools: {
      register: () => () => {},
      guard: () => () => {},
    },
    on: () => () => {},
    effect: (fn) => { fn(); return () => {} },
    // Fake timers: the 1 s sleep ticks never fire on their own here. The tests
    // drive the controller synchronously by arming with a 0 s countdown.
    interval: (fn, ms) => {
      const timer = { fn, ms, disposed: false }
      timers.push(timer)
      return () => { timer.disposed = true }
    },
    timeout: (fn) => { fn(); return () => {} },
    get: (name) => (name === 'webServer' ? webServer : undefined),
  }
  return { ctx, routes, timers, logs }
}

function fakeResponse() {
  return {
    statusCode: 0,
    headers: {},
    body: '',
    setHeader(name, value) { this.headers[String(name).toLowerCase()] = value },
    end(chunk) { this.body = chunk === undefined ? '' : String(chunk) },
  }
}

function fakeRequest(method, body, url) {
  const payload = body === undefined ? '' : JSON.stringify(body)
  return {
    method,
    url: url || SLEEP_PATH,
    headers: { 'content-type': 'application/json' },
    socket: { remoteAddress: '127.0.0.1' },
    on(event, handler) {
      if (event === 'data') handler(payload)
      else if (event === 'end') handler()
      return this
    },
  }
}

async function callSleep(routes, method, body) {
  const route = routes.find((entry) => entry.path === SLEEP_PATH)
  assert.ok(route, `the sleep route ${SLEEP_PATH} must be registered`)
  const res = fakeResponse()
  route.handler(fakeRequest(method, body), res)
  await sleep(10)
  return JSON.parse(res.body)
}

/* ------------------------------------------------------------------ *
 * Fake children: every spawner below is a pure test double.
 * ------------------------------------------------------------------ */

/** A fake child that starts, then exits with `code`. Never executes anything. */
function exitedChild(code) {
  return () => {
    const child = new EventEmitter()
    child.pid = 4242
    child.unref = () => {}
    setTimeout(() => {
      child.emit('spawn')
      child.emit('exit', code, null)
    }, 5)
    return child
  }
}

/** A fake child that starts and never answers: exercises the 1500 ms window. */
function hangingChild() {
  return () => {
    const child = new EventEmitter()
    child.pid = 4242
    child.unref = () => {}
    setTimeout(() => { child.emit('spawn') }, 5)
    return child
  }
}

/** A fake child that starts and is then killed by a signal. */
function signalledChild(signal = 'SIGTERM') {
  return () => {
    const child = new EventEmitter()
    child.pid = 4242
    child.unref = () => {}
    setTimeout(() => {
      child.emit('spawn')
      child.emit('exit', null, signal)
    }, 5)
    return child
  }
}

/** A fake child that reports an error event: the command never started. */
function neverStartedChild() {
  return () => {
    const child = new EventEmitter()
    child.pid = 4242
    child.unref = () => {}
    setTimeout(() => {
      const error = new Error('fake ENOENT: the command could not be started')
      error.code = 'ENOENT'
      child.emit('error', error)
    }, 5)
    return child
  }
}

/* ------------------------------------------------------------------ *
 * Mounting the real plugin and reading its files.
 * ------------------------------------------------------------------ */

function pluginConfig(stateFile, extra = {}) {
  return {
    restartMode: 'command',
    restartCommand: 'echo restart',
    rollbackTimeoutMs: 1000,
    stateFile,
    recoveryDelayMs: 0,
    enabled: true,
    restartGraceMs: 0,
    sleepCountdownSeconds: 0,
    ...extra,
  }
}

function mountPlugin(host, stateFile, {
  sleepCountdownSeconds = 0,
  spawnBehavior = exitedChild(0),
  hostSession = HOST_SESSION,
  config = {},
} = {}) {
  const powerOffs = []
  apply(host.ctx, pluginConfig(stateFile, { sleepCountdownSeconds, ...config }), {
    sleepSpawn: (command, args) => {
      powerOffs.push({ command, args: Array.isArray(args) ? [...args] : args })
      return spawnBehavior(command, args)
    },
    sleepHostSession: () => hostSession,
  })
  return { powerOffs, host }
}

function readState(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

function traceOf(file) {
  try {
    return JSON.parse(fs.readFileSync(path.join(path.dirname(file), 'last-sleep.json'), 'utf8'))
  } catch {
    return null
  }
}

function writeIntentCheckpoint(file, intent) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify({
    version: 1,
    bootId: 'boot-t8',
    bootPid: 1,
    bootStartedAt: Date.now(),
    generation: 1,
    phase: 'idle',
    restart: null,
    sessions: {},
    seenFeatureVersions: {},
    sleep: intent,
    updatedAt: Date.now(),
  }, null, 2), 'utf8')
}

async function waitFor(check, timeoutMs = 3000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (check()) return true
    await sleep(10)
  }
  return check()
}

/* ------------------------------------------------------------------ *
 * Child-host mode: the plugin runs in a real child process with the same
 * state file; its fake spawner announces SPAWNED and never exits.
 * ------------------------------------------------------------------ */

async function runChildHost() {
  const stateFile = process.env.T8_CHILD_STATE_FILE
  const hostSession = process.env.T8_CHILD_HOST_SESSION
  if (!stateFile || !hostSession) throw new Error('child host needs T8_CHILD_STATE_FILE and T8_CHILD_HOST_SESSION')
  // The child must run against the SAME sandbox harness home as its parent,
  // never against the machine's real ~/.dsh.
  const childHome = process.env.DSH_HOME
  const expectedHome = process.env.T8_CHILD_EXPECTED_DSH_HOME
  if (typeof childHome !== 'string' || childHome.trim() === ''
    || typeof expectedHome !== 'string' || expectedHome.trim() === ''
    || path.resolve(childHome) !== path.resolve(expectedHome)) {
    throw new Error(`child host DSH_HOME is not the sandbox: DSH_HOME=${JSON.stringify(childHome)} expected=${JSON.stringify(expectedHome)}`)
  }
  const host = createContext()
  mountPlugin(host, stateFile, {
    sleepCountdownSeconds: 0,
    hostSession,
    spawnBehavior: () => {
      // THE ONLY SIDE EFFECT of the fake command: tell the parent it "started".
      process.stdout.write('SPAWNED\n')
      const child = new EventEmitter()
      child.pid = 4242
      child.unref = () => {}
      setImmediate(() => { child.emit('spawn') })
      // Never emits exit/close/error: the result has not arrived.
      return child
    },
  })
  const route = host.routes.find((entry) => entry.path === SLEEP_PATH)
  if (!route) throw new Error('the sleep route was not registered in the child host')
  route.handler(fakeRequest('POST', { action: 'arm' }), fakeResponse())
  // Stay alive until the parent SIGKILLs this process: a ref'd interval plus
  // this pending promise keeps the fake "still waiting for the result" host up.
  setInterval(() => {}, 1000)
  await new Promise(() => {})
}

function runChildHostUntilKilled({ stateFile, hostSession = HOST_SESSION, killDelayMs = 72 }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--t8-child-host'], {
      env: {
        ...process.env,
        // Explicitly hand the sandbox harness home to the child host as well.
        DSH_HOME: process.env.DSH_HOME,
        T8_CHILD_EXPECTED_DSH_HOME: process.env.DSH_HOME,
        T8_CHILD_STATE_FILE: stateFile,
        T8_CHILD_HOST_SESSION: hostSession,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let stdout = ''
    let stderr = ''
    let sawSpawned = false
    let killedByTest = false
    let settled = false
    let killTimer = null
    let deadline = null
    const clearTimers = () => {
      if (killTimer !== null) { clearTimeout(killTimer); killTimer = null }
      if (deadline !== null) { clearTimeout(deadline); deadline = null }
    }
    const fail = (error) => {
      if (settled) return
      settled = true
      clearTimers()
      try { child.kill('SIGKILL') } catch { /* already gone */ }
      reject(error)
    }
    deadline = setTimeout(() => {
      fail(new Error(`child host did not report SPAWNED within 10 s; stdout=${JSON.stringify(stdout)} stderr=${JSON.stringify(stderr)}`))
    }, 10000)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      stdout += chunk
      if (!sawSpawned && stdout.includes('SPAWNED')) {
        sawSpawned = true
        // The fake command has already started. Let the plugin live a little
        // while the result is still pending, then kill it without warning.
        killTimer = setTimeout(() => {
          killedByTest = true
          try { child.kill('SIGKILL') } catch (error) { fail(error) }
        }, killDelayMs)
      }
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('error', (error) => {
      fail(new Error(`could not start the child host: ${String(error)}`))
    })
    child.on('exit', (code, signal) => {
      if (settled) return
      settled = true
      clearTimers()
      if (!sawSpawned) {
        reject(new Error(`child host exited before the fake command started (code=${code}, signal=${signal}); stdout=${JSON.stringify(stdout)} stderr=${JSON.stringify(stderr)}`))
        return
      }
      resolve({ code, signal, stdout, stderr, killedByTest })
    })
  })
}

/* ------------------------------------------------------------------ *
 * Tests.
 * ------------------------------------------------------------------ */

if (IS_CHILD_HOST) {
  installMarketStub()
  try {
    await runChildHost()
  } catch (error) {
    process.stderr.write(`[t8-child-host] ${error && error.stack ? error.stack : String(error)}\n`)
    process.exit(1)
  }
} else {
  const SCRATCH_BASE = path.join(process.env.USERPROFILE || os.homedir(), '.dsh-scratch', 'test-runs', 'dsh-autorestart')
  fs.mkdirSync(SCRATCH_BASE, { recursive: true })
  RUN_ROOT = fs.mkdtempSync(path.join(SCRATCH_BASE, 'sleep-one-shot-'))
  // Everything below — this process and its child host — uses this run's root
  // as TEMP/TMP and as the harness home (DSH_HOME). Nothing is written to the
  // machine's shared temp directory or its real ~/.dsh.
  process.env.TEMP = RUN_ROOT
  process.env.TMP = RUN_ROOT
  const SANDBOX_DSH_HOME = path.join(RUN_ROOT, 'dsh-home')
  fs.mkdirSync(SANDBOX_DSH_HOME, { recursive: true })
  process.env.DSH_HOME = SANDBOX_DSH_HOME
  const SANDBOX_PROFILE = path.join(RUN_ROOT, 'profile')
  fs.mkdirSync(SANDBOX_PROFILE, { recursive: true })
  process.env.DSH_PROFILE_DIR = SANDBOX_PROFILE
  installMarketStub()
  process.on('exit', cleanupRunRoot)
  after(() => { cleanupRunRoot() })

  test('SIGKILL right after the fake shutdown command starts: remounting on the same state file never spawns again', async () => {
    const file = tempStateFile('sigkill')

    // First boot: a real plugin process, armed through its own POST /sleep with
    // a 0 s countdown. Its fake command starts and never exits.
    const killed = await runChildHostUntilKilled({ stateFile: file, hostSession: HOST_SESSION, killDelayMs: 72 })
    assert.match(killed.stdout, /SPAWNED/, `the child host must have started the fake command; stderr=${killed.stderr}`)
    assert.equal(killed.killedByTest, true, 'the parent must have killed the plugin process with SIGKILL')

    // F1 isolation: both the parent and the child host wrote their profile memo
    // into the scratch harness home, never into the machine's real ~/.dsh.
    assert.equal(process.env.DSH_HOME, SANDBOX_DSH_HOME, 'the parent test process points DSH_HOME at the scratch sandbox')
    const sandboxMemoFile = path.join(SANDBOX_DSH_HOME, 'storages', 'dsh-autorestart', 'profile-dir.json')
    assert.equal(fs.existsSync(sandboxMemoFile), true, 'the plugin memo was written inside the sandbox DSH_HOME')
    assert.equal(JSON.parse(fs.readFileSync(sandboxMemoFile, 'utf8')).dir, SANDBOX_PROFILE)

    // What the disk said at the moment of the kill.
    const stateAtKill = readState(file)
    const traceAtKill = traceOf(file)

    // === THE REGRESSION ASSERTION (this is the one that turns red on f2eecb) ===
    // Second boot: same state file, same system-boot session, NO POST /sleep.
    const second = createContext()
    const remount = mountPlugin(second, file, {
      sleepCountdownSeconds: 0,
      spawnBehavior: exitedChild(0),
      hostSession: HOST_SESSION,
    })
    await sleep(450)
    assert.equal(
      remount.powerOffs.length,
      0,
      'BUG REPRODUCED: the plugin process was SIGKILLed right after the fake shutdown command started, and remounting on the same state file spawned the shutdown command AGAIN',
    )

    // The fix: the ticket was already spent durably BEFORE the fake spawn.
    assert.equal(stateAtKill.sleep, null, 'state.json must already say sleep:null when the command starts')
    assert.ok(traceAtKill, 'last-sleep.json must already hold a record when the command starts')
    assert.equal(traceAtKill.phase, 'submitted', 'the record at spawn time is "submitted, result not confirmed"')
    assert.equal(traceAtKill.reason, 'shutdown-submitted')
    assert.equal(traceAtKill.confirmed, false)
    assert.equal(traceAtKill.verdict, null)
    assert.ok(Number.isFinite(traceAtKill.armedAt), 'the submitted record keeps the armed moment')
    assert.equal(traceAtKill.countdownSeconds, 0)
    assert.equal(traceAtKill.hostSession, HOST_SESSION)
    assert.equal(typeof traceAtKill.command, 'string')
    assert.ok(traceAtKill.command.length > 0, 'the submitted record names the command about to be issued')
    assert.ok(Array.isArray(traceAtKill.args))

    // The second boot neither armed nor rewrote the pending record.
    assert.equal(readState(file).sleep, null, 'the same state file still has no armed ticket after the remount')
    assert.equal(traceOf(file).phase, 'submitted', 'the remount must not rewrite the submitted record as completed')
    assert.equal(traceOf(file).verdict, null)
    const status = await callSleep(second.routes, 'GET')
    assert.equal(status.armed, false, 'the remounted plugin is not armed')
    assert.equal(status.phase, 'idle')
  })

  test('still running past the 1500 ms wait window is an UNKNOWN outcome, not a failure: remount never spawns', async () => {
    const file = tempStateFile('still-running')
    const first = createContext()
    const mounted = mountPlugin(first, file, { sleepCountdownSeconds: 0, spawnBehavior: hangingChild() })

    const startedAt = Date.now()
    await callSleep(first.routes, 'POST', { action: 'arm' })
    assert.equal(mounted.powerOffs.length, 1, 'the fake shutdown command was started once')

    assert.ok(
      await waitFor(() => traceOf(file)?.phase === 'final', 4000),
      'after the exit window the plugin must settle the run into a final record',
    )
    const elapsed = Date.now() - startedAt
    assert.ok(elapsed >= 1400, `the 1500 ms wait window must really have been waited out (elapsed ${elapsed} ms)`)
    assert.equal(mounted.powerOffs.length, 1, 'the still-running command is never sent a second time')

    const final = traceOf(file)
    assert.equal(final.phase, 'final')
    assert.equal(final.reason, 'shutdown-unknown')
    assert.equal(final.verdict, 'unknown')
    assert.equal(final.confirmed, false)
    assert.equal(final.exitCode, null)
    assert.equal(final.error, null, 'an unknown outcome is not recorded as a failure')
    assert.equal(final.stillRunning, true)
    assert.equal(readState(file).sleep, null, 'the ticket is spent')

    const status = await callSleep(first.routes, 'GET')
    assert.equal(status.armed, false)
    assert.equal(status.phase, 'idle')
    assert.match(status.message, /结果未知；不会自动再关/)
    assert.doesNotMatch(status.message, /再点一次月亮按钮/, 'unknown must not tell the user to press the button again')

    const second = createContext()
    const remount = mountPlugin(second, file, { sleepCountdownSeconds: 0, spawnBehavior: exitedChild(0) })
    await sleep(350)
    assert.equal(remount.powerOffs.length, 0, 'a remount after a still-running outcome never spawns again')
    assert.equal((await callSleep(second.routes, 'GET')).armed, false)
    assert.equal(traceOf(file).reason, 'shutdown-unknown', 'the remount does not rewrite the final record')
  })

  test('exit code 0 is executed: recorded as completed and spent, and a remount never spawns', async () => {
    const file = tempStateFile('exit-zero')
    const first = createContext()
    const mounted = mountPlugin(first, file, { sleepCountdownSeconds: 0, spawnBehavior: exitedChild(0) })

    await callSleep(first.routes, 'POST', { action: 'arm' })
    assert.ok(await waitFor(() => traceOf(file)?.phase === 'final'), 'the final record is written for exit code 0')
    assert.equal(mounted.powerOffs.length, 1, 'exactly one fake command was started')

    const final = traceOf(file)
    assert.equal(final.phase, 'final')
    assert.equal(final.reason, 'shutdown-completed')
    assert.equal(final.verdict, 'executed')
    assert.equal(final.confirmed, true)
    assert.equal(final.exitCode, 0)
    assert.equal(final.error, null)
    assert.equal(typeof final.finishedAt, 'number')
    assert.equal(readState(file).sleep, null, 'the ticket is spent after exit code 0')

    const second = createContext()
    const remount = mountPlugin(second, file, { sleepCountdownSeconds: 0, spawnBehavior: exitedChild(0) })
    await sleep(350)
    assert.equal(remount.powerOffs.length, 0, 'a remount after a completed shutdown never spawns again')
    assert.equal(traceOf(file).reason, 'shutdown-completed')
  })

  test('a command that clearly never starts is a not-started failure: recorded, spent, and never retried on remount', async () => {
    const file = tempStateFile('not-started')
    const first = createContext()
    const mounted = mountPlugin(first, file, { sleepCountdownSeconds: 0, spawnBehavior: neverStartedChild() })

    await callSleep(first.routes, 'POST', { action: 'arm' })
    assert.ok(await waitFor(() => traceOf(file)?.phase === 'final'), 'the final record is written for a not-started failure')
    assert.ok(mounted.powerOffs.length >= 1, 'the fake spawner was attempted at least once')

    const final = traceOf(file)
    assert.equal(final.phase, 'final')
    assert.equal(final.reason, 'shutdown-failed')
    assert.equal(final.verdict, 'not-started')
    assert.equal(final.confirmed, false)
    assert.equal(final.exitCode, null)
    assert.match(String(final.error), /spawn-failed/, 'the error says the command never started')
    assert.equal(readState(file).sleep, null, 'even a failure spends the ticket: no automatic retry')

    const status = await callSleep(first.routes, 'GET')
    assert.equal(status.armed, false)
    assert.equal(status.phase, 'idle')
    assert.match(status.message, /没跑起来/)
    assert.match(status.message, /可以再点一次月亮按钮/)

    const second = createContext()
    const remount = mountPlugin(second, file, { sleepCountdownSeconds: 0, spawnBehavior: exitedChild(0) })
    await sleep(350)
    assert.equal(remount.powerOffs.length, 0, 'a remount after a not-started failure must not retry automatically')
    assert.equal(traceOf(file).reason, 'shutdown-failed', 'the remount does not overwrite the failure record')
    assert.equal(traceOf(file).verdict, 'not-started')
  })

  test('a non-zero exit is a refusal: recorded as failed, stops the chain, and a remount never retries', async () => {
    const file = tempStateFile('refused')
    const first = createContext()
    const mounted = mountPlugin(first, file, { sleepCountdownSeconds: 0, spawnBehavior: exitedChild(1) })

    await callSleep(first.routes, 'POST', { action: 'arm' })
    assert.ok(await waitFor(() => traceOf(file)?.phase === 'final'), 'the final record is written for a refusal')
    assert.equal(mounted.powerOffs.length, 1, 'a refusal stops the chain: no fallback command is tried')

    const final = traceOf(file)
    assert.equal(final.phase, 'final')
    assert.equal(final.reason, 'shutdown-failed')
    assert.equal(final.verdict, 'refused')
    assert.equal(final.confirmed, false)
    assert.equal(final.exitCode, 1)
    assert.match(String(final.error), /shutdown-refused/)
    assert.equal(readState(file).sleep, null, 'the ticket is spent after a refusal')

    const status = await callSleep(first.routes, 'GET')
    assert.equal(status.armed, false)
    assert.match(status.message, /关机被系统拒绝/)
    assert.match(status.message, /可以再点一次月亮按钮/)

    const second = createContext()
    const remount = mountPlugin(second, file, { sleepCountdownSeconds: 0, spawnBehavior: exitedChild(0) })
    await sleep(350)
    assert.equal(remount.powerOffs.length, 0, 'a remount after a refusal must not retry automatically')
    assert.equal(traceOf(file).reason, 'shutdown-failed')
    assert.equal(traceOf(file).verdict, 'refused')
  })

  test('a command killed by a signal is an UNKNOWN outcome, not a refusal, and never falls back', async () => {
    const file = tempStateFile('signal-killed')
    const first = createContext()
    const mounted = mountPlugin(first, file, { sleepCountdownSeconds: 0, spawnBehavior: signalledChild('SIGTERM') })

    await callSleep(first.routes, 'POST', { action: 'arm' })
    assert.ok(await waitFor(() => traceOf(file)?.phase === 'final'), 'the final record is written for a signalled command')
    assert.equal(mounted.powerOffs.length, 1, 'a started-then-signalled command must not trigger a fallback shutdown command')

    const final = traceOf(file)
    assert.equal(final.phase, 'final')
    assert.equal(final.reason, 'shutdown-unknown')
    assert.equal(final.verdict, 'unknown')
    assert.equal(final.confirmed, false)
    assert.equal(final.exitCode, null)
    assert.equal(final.error, null, 'a signalled command is not recorded as refused / failed')
    assert.equal(readState(file).sleep, null, 'the ticket is spent')

    const status = await callSleep(first.routes, 'GET')
    assert.equal(status.armed, false)
    assert.match(status.message, /结果未知；不会自动再关/)
    assert.doesNotMatch(status.message, /被系统拒绝/)

    const second = createContext()
    const remount = mountPlugin(second, file, { sleepCountdownSeconds: 0, spawnBehavior: exitedChild(0) })
    await sleep(350)
    assert.equal(remount.powerOffs.length, 0, 'a remount after a signalled command never spawns again')
    assert.equal(traceOf(file).reason, 'shutdown-unknown')
  })

  test('dry-run sends no command, spends the ticket through the controller and leaves a dry-run record: a remount is silent', async () => {
    const file = tempStateFile('dry-run')
    const first = createContext()
    const mounted = mountPlugin(first, file, { sleepCountdownSeconds: 0, spawnBehavior: exitedChild(0) })
    const previous = process.env.DSH_AUTORESTART_SLEEP_DRYRUN
    try {
      process.env.DSH_AUTORESTART_SLEEP_DRYRUN = '1'
      await callSleep(first.routes, 'POST', { action: 'arm' })
      assert.ok(await waitFor(() => traceOf(file)?.phase === 'final'), 'the dry-run record is written')
    } finally {
      if (previous === undefined) delete process.env.DSH_AUTORESTART_SLEEP_DRYRUN
      else process.env.DSH_AUTORESTART_SLEEP_DRYRUN = previous
    }

    assert.equal(mounted.powerOffs.length, 0, 'a dry run never starts a shutdown command')
    const final = traceOf(file)
    assert.equal(final.phase, 'final')
    assert.equal(final.reason, 'dry-run')
    assert.equal(final.verdict, 'dry-run')
    assert.equal(final.confirmed, false)
    assert.equal(final.command, null)
    assert.deepEqual(final.args, [])
    assert.equal(readState(file).sleep, null, 'the dry-run ticket was spent by the controller')

    const status = await callSleep(first.routes, 'GET')
    assert.equal(status.phase, 'idle')
    assert.equal(status.armed, false)
    assert.match(status.message, /试运行/)

    const second = createContext()
    const remount = mountPlugin(second, file, { sleepCountdownSeconds: 0, spawnBehavior: exitedChild(0) })
    await sleep(350)
    assert.equal(remount.powerOffs.length, 0, 'a remount after a dry run never spawns')
    assert.equal(traceOf(file).reason, 'dry-run')
  })

  test('a v2 intent from the SAME system boot is restored after a DSH restart and spawns exactly once', async () => {
    const file = tempStateFile('same-boot')
    writeIntentCheckpoint(file, {
      version: 2,
      armed: true,
      armedAt: FIXED_ARMED_AT,
      countdownSeconds: 0,
      hostSession: HOST_SESSION,
    })
    const first = createContext()
    const mounted = mountPlugin(first, file, { sleepCountdownSeconds: 0, spawnBehavior: exitedChild(0) })

    assert.ok(await waitFor(() => traceOf(file)?.phase === 'final'), 'the restored ticket runs and settles')
    assert.equal(mounted.powerOffs.length, 1, 'the same-boot intent is restored and spawns exactly once')

    const final = traceOf(file)
    assert.equal(final.phase, 'final')
    assert.equal(final.reason, 'shutdown-completed')
    assert.equal(final.verdict, 'executed')
    assert.equal(final.exitCode, 0)
    assert.equal(final.armedAt, FIXED_ARMED_AT)
    assert.equal(final.countdownSeconds, 0)
    assert.equal(final.hostSession, HOST_SESSION)
    assert.equal(readState(file).sleep, null, 'the restored ticket is spent after it ran')

    const second = createContext()
    const remount = mountPlugin(second, file, { sleepCountdownSeconds: 0, spawnBehavior: exitedChild(0) })
    await sleep(350)
    assert.equal(remount.powerOffs.length, 0, 'the later remount does not run the spent ticket again')
  })

  test('a v2 intent from ANOTHER system boot is stale and never spawns, even with the very same armedAt', async () => {
    const file = tempStateFile('other-boot')
    writeIntentCheckpoint(file, {
      version: 2,
      armed: true,
      armedAt: FIXED_ARMED_AT,
      countdownSeconds: 0,
      hostSession: 'bootid:t8-previous-boot-session',
    })
    const host = createContext()
    const mounted = mountPlugin(host, file, { sleepCountdownSeconds: 0, spawnBehavior: exitedChild(0), hostSession: HOST_SESSION })

    assert.ok(await waitFor(() => traceOf(file)?.phase === 'stale'), 'the cross-boot record is cleared with a stale trace')
    await sleep(300)
    assert.equal(mounted.powerOffs.length, 0, 'an intent from another system boot must never spawn a shutdown command')
    const stale = traceOf(file)
    assert.equal(stale.phase, 'stale')
    assert.equal(stale.reason, 'expired-host-session')
    assert.equal(stale.cause, 'host-session-changed')
    assert.equal(stale.armedAt, FIXED_ARMED_AT, 'armedAt alone is not evidence of the same boot')
    assert.equal(stale.countdownSeconds, 0)
    assert.equal(stale.hostSession, 'bootid:t8-previous-boot-session')
    assert.equal(readState(file).sleep, null, 'the cross-boot record is cleared from the checkpoint')
    const status = await callSleep(host.routes, 'GET')
    assert.equal(status.armed, false)
    assert.equal(status.phase, 'idle')
  })

  test('an old armed intent WITHOUT a version is cleared as legacy and never spawns, even with the very same armedAt', async () => {
    const file = tempStateFile('legacy')
    writeIntentCheckpoint(file, {
      armed: true,
      armedAt: FIXED_ARMED_AT,
      countdownSeconds: 0,
    })
    const host = createContext()
    const mounted = mountPlugin(host, file, { sleepCountdownSeconds: 0, spawnBehavior: exitedChild(0), hostSession: HOST_SESSION })

    assert.ok(await waitFor(() => traceOf(file)?.phase === 'stale'), 'the legacy record is cleared with a stale trace')
    await sleep(300)
    assert.equal(mounted.powerOffs.length, 0, 'a legacy unversioned armed record must never spawn a shutdown command')
    const stale = traceOf(file)
    assert.equal(stale.phase, 'stale')
    assert.equal(stale.reason, 'legacy-version')
    assert.equal(stale.cause, 'legacy-version')
    assert.equal(stale.armedAt, FIXED_ARMED_AT)
    assert.equal(readState(file).sleep, null, 'the legacy record is cleared from the checkpoint')
    const status = await callSleep(host.routes, 'GET')
    assert.equal(status.armed, false)
    assert.equal(status.phase, 'idle')
  })

  test('a v2 intent with a bad host session fails closed: stale, cleared, never spawns', async () => {
    const file = tempStateFile('bad-host-session')
    writeIntentCheckpoint(file, {
      version: 2,
      armed: true,
      armedAt: FIXED_ARMED_AT,
      countdownSeconds: 0,
      hostSession: 12345,
    })
    const host = createContext()
    const mounted = mountPlugin(host, file, { sleepCountdownSeconds: 0, spawnBehavior: exitedChild(0), hostSession: HOST_SESSION })

    assert.ok(await waitFor(() => traceOf(file)?.phase === 'stale'), 'the bad record is cleared with a stale trace')
    await sleep(300)
    assert.equal(mounted.powerOffs.length, 0, 'a bad host session must never spawn a shutdown command')
    const stale = traceOf(file)
    assert.equal(stale.phase, 'stale')
    assert.equal(stale.reason, 'host-session-unknown')
    assert.equal(stale.cause, 'missing-host-session')
    assert.equal(stale.armedAt, FIXED_ARMED_AT)
    assert.equal(readState(file).sleep, null, 'the bad record is cleared from the checkpoint')
    assert.equal((await callSleep(host.routes, 'GET')).armed, false)
  })

  test('an armed record with an invalid armedAt is discarded on load: never restored, never spawns', async () => {
    const file = tempStateFile('bad-armed-at')
    writeIntentCheckpoint(file, {
      version: 2,
      armed: true,
      armedAt: 'not-a-number',
      countdownSeconds: 0,
      hostSession: HOST_SESSION,
    })
    const host = createContext()
    const mounted = mountPlugin(host, file, { sleepCountdownSeconds: 0, spawnBehavior: exitedChild(0), hostSession: HOST_SESSION })

    await sleep(350)
    assert.equal(mounted.powerOffs.length, 0, 'an armed record with an invalid armedAt must never spawn a shutdown command')
    assert.equal(readState(file).sleep, null, 'the invalid record is discarded from the checkpoint')
    assert.equal(traceOf(file), null, 'a discarded bad value is not reported as a cleared/completed shutdown')
    const status = await callSleep(host.routes, 'GET')
    assert.equal(status.armed, false)
    assert.equal(status.phase, 'idle')
  })

  test('test harness isolation: DSH_HOME stays inside the scratch root and is restored when the run ends', () => {
    // Parent process env was pointed at the sandbox from the first mount on.
    assert.equal(process.env.DSH_HOME, SANDBOX_DSH_HOME)
    assert.ok(
      path.resolve(SANDBOX_DSH_HOME).startsWith(path.resolve(RUN_ROOT) + path.sep),
      'DSH_HOME lives under this run scratch root',
    )
    // The plugin's own profile memo from the mounts above is under the sandbox.
    const memoFile = path.join(SANDBOX_DSH_HOME, 'storages', 'dsh-autorestart', 'profile-dir.json')
    assert.equal(fs.existsSync(memoFile), true, 'the plugin memo was written inside the sandbox DSH_HOME')
    assert.equal(JSON.parse(fs.readFileSync(memoFile, 'utf8')).dir, SANDBOX_PROFILE)

    // Ending the run removes the scratch root and gives the caller its own
    // DSH_HOME back (or removes it again when it was undefined before).
    cleanupRunRoot()
    assert.equal(fs.existsSync(RUN_ROOT), false, 'the scratch run root is gone after cleanup')
    if (ORIGINAL_DSH_HOME === undefined) assert.equal(process.env.DSH_HOME, undefined)
    else assert.equal(process.env.DSH_HOME, ORIGINAL_DSH_HOME, 'the caller DSH_HOME is restored at the end')
  })
}
