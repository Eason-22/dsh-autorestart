/**
 * Tests for the shutdown intent that survives a restart.
 *
 * The race the user reported: "I pressed the shutdown button, and all I got
 * was a restart — the machine is still on." The shutdown gate only looked at
 * the DSH agents, so a pending restart and the shutdown raced each other.
 *
 * The rule now: **a pending restart goes first.** The shutdown waits for it —
 * and for the sessions that resume with it — and the intent itself is written
 * into the checkpoint file, so it survives the restart.
 */

// Every temporary directory this file creates is removed when the run ends.
import './_tmp-guard.mjs'
import { isolateMarketState } from './_market-isolation.mjs'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import vm from 'node:vm'

import { apply, readSleepTraceRecord, SLEEP_TRACE_FILE } from '../index.js'

// THE MARKET OF THIS MACHINE MUST NOT REACH THESE TESTS (2026-12-07). The gate
// reads the plugin market's queue log and its status route, and both live on
// the machine the suite runs on — so the colour of a test would depend on
// whether THIS machine happened to have an update queued. See
// test/_market-isolation.mjs.
isolateMarketState()

const SLEEP_PATH = '/__dsh_autorestart/sleep'

/* ------------------------------------------------------------------ *
 * The Host half.
 * ------------------------------------------------------------------ */

/** A temporary state file for the plugin. */
function tempStateFile(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-autorestart-intent-${label}-`))
  return path.join(dir, 'state.json')
}

/**
 * A fake Cordis context: the routes, the timers and the tools.
 */
function createContext({ agents = [] } = {}) {
  const routes = []
  const timers = []
  const tools = []
  const logs = []
  const record = (level) => (...parts) => {
    logs.push({
      level,
      message: parts
        .map((part) => (typeof part === 'string' ? part : JSON.stringify(part)))
        .join(' '),
    })
  }
  const webServer = {
    register: (route) => {
      routes.push(route)
      return () => {}
    },
    getOrigin: () => 'http://127.0.0.1:1234',
    tapIndex: () => () => {},
  }
  const ctx = {
    logger: { info: record('info'), warn: record('warn'), error: record('error') },
    fiber: { state: 2 },
    agents: { list: () => agents, roots: () => agents, get: () => undefined },
    goals: { get: () => undefined, resume: () => undefined },
    tools: {
      register: (definition) => {
        tools.push(definition)
        return () => {}
      },
      guard: () => () => {},
    },
    on: () => () => {},
    effect: (fn) => { fn(); return () => {} },
    interval: (fn, ms) => {
      const timer = { fn, ms, disposed: false }
      timers.push(timer)
      return () => { timer.disposed = true }
    },
    timeout: (fn) => { fn(); return () => {} },
    get: (name) => (name === 'webServer' ? webServer : undefined),
  }
  return { ctx, routes, timers, tools, logs }
}

/** A minimal Node response stand-in. */
function fakeResponse() {
  return {
    statusCode: 0,
    headers: {},
    body: '',
    setHeader(name, value) { this.headers[String(name).toLowerCase()] = value },
    end(chunk) { this.body = chunk === undefined ? '' : String(chunk) },
  }
}

/** A request with a JSON body, good enough for `readJsonBody`. */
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

/** Let the route's promise chain settle. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 10))

/** Call the sleep route and return the parsed answer. */
async function callSleep(routes, method, body) {
  const route = routes.find((entry) => entry.path === SLEEP_PATH)
  assert.ok(route, `the sleep route ${SLEEP_PATH} must be registered`)
  const res = fakeResponse()
  route.handler(fakeRequest(method, body), res)
  await settle()
  return JSON.parse(res.body)
}

/** Fire every 1s timer of the plugin (the sleep controller ticks on them). */
function fireTicks(timers) {
  for (const timer of timers) {
    if (!timer.disposed && timer.ms === 1000) timer.fn()
  }
}

/** The checkpoint file, as it is on disk. */
function readState(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

/** The system-boot identity this test file pretends to run in. */
const HOST_SESSION = 'bootid:test-host-session-0001'

/**
 * A fake child process that answers with an exit code. Nothing is executed.
 */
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

/**
 * Apply the plugin with a shutdown that is intercepted (the real command
 * would switch the test machine off).
 *
 * `sleepOptions` injects the rest of the sleep primitives (`sleepSpawn`,
 * `sleepNow`, `sleepHostSession`); by default the clock is real, the spawner
 * is a fake child without events and the host session is HOST_SESSION.
 */
function applyPlugin(ctx, file, overrides = {}, sleepOptions = {}) {
  const powerOffs = []
  apply(ctx, { restartMode: 'command', restartCommand: 'echo restart', rollbackTimeoutMs: 1000,
    stateFile: file,
    recoveryDelayMs: 0,
    enabled: true,
    // No reserve window here: these tests are about the restart, not the wait.
    restartGraceMs: 0,
    sleepCountdownSeconds: 20,
    ...overrides,
  }, {
    sleepSpawn: (command, args) => {
      powerOffs.push({ command, args })
      return { pid: 4242, unref() {} }
    },
    sleepHostSession: () => HOST_SESSION,
    ...sleepOptions,
  })
  return { powerOffs }
}

/** The trace file of a state file's directory. */
function traceOf(file) {
  return readSleepTraceRecord(path.dirname(file))
}

/** A checkpoint carrying the shutdown intent, written straight to disk. */
function writeIntentCheckpoint(file, sleep) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify({
    version: 1,
    bootId: 'boot-1',
    bootPid: 1,
    bootStartedAt: Date.now(),
    generation: 1,
    phase: 'idle',
    restart: null,
    sessions: {},
    seenFeatureVersions: {},
    sleep,
    updatedAt: Date.now(),
  }), 'utf8')
}

/** Wait until `check` is true (or the timeout runs out). */
async function waitFor(check, timeoutMs = 2000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (check()) return true
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  return check()
}

/** Ask for a restart, exactly like the model does: `continuum_apply`, mode=restart. */
function requestRestart(availableTools) {
  const tool = availableTools.find((entry) => entry.name === 'continuum_apply')
  assert.ok(tool, 'the continuum_apply tool must be registered')
  return tool.execute({ mode: 'restart' })
}

test('a pending restart keeps the shutdown from counting down', async () => {
  const file = tempStateFile('pending')
  const { ctx, routes, tools } = createContext()
  applyPlugin(ctx, file)
  await requestRestart(tools)

  const armed = await callSleep(routes, 'POST', { action: 'arm' })
  assert.equal(armed.armed, true, 'the shutdown is armed')
  assert.equal(armed.phase, 'waiting', 'the countdown must not start')
  assert.equal(armed.remainingMs, 20000, 'the countdown is untouched')
  assert.match(armed.message, /等这次重启完成后再关机/, `the card says why: ${armed.message}`)

  // The blocker says WHAT it is: a pending restart, not a running task.
  assert.equal(armed.blockers.length, 1)
  assert.equal(armed.blockers[0].kind, 'restart-pending')
  assert.equal(armed.blockers[0].label, '待执行的重启')
  assert.equal(armed.blockers[0].name, '待执行的重启')

  // And the countdown really does not start: ticking changes nothing.
  fireTicks([])
  const still = await callSleep(routes, 'GET')
  assert.equal(still.phase, 'waiting')
  assert.equal(still.remainingMs, 20000)
})

test('the shutdown intent is written to the checkpoint and survives the restart', async () => {
  const file = tempStateFile('intent')
  const { ctx, routes, tools } = createContext()
  applyPlugin(ctx, file)
  await requestRestart(tools)

  await callSleep(routes, 'POST', { action: 'arm' })
  const recorded = readState(file)
  assert.ok(recorded.sleep, 'the intent must be in the checkpoint file')
  assert.equal(recorded.sleep.armed, true)
  assert.equal(typeof recorded.sleep.armedAt, 'number')
  assert.equal(recorded.sleep.countdownSeconds, 20)
  // The ticket is version 2 and bound to the system boot it was armed in.
  assert.equal(recorded.sleep.version, 2)
  assert.equal(recorded.sleep.hostSession, HOST_SESSION)

  // The restart happens: the pending restart is consumed (the boot recovery
  // clears it) — the INTENT must survive that.
  const cancel = tools.find((entry) => entry.name === 'continuum_cancel_restart')
  cancel.execute({ scope: 'all' })
  assert.equal(readState(file).restart, null, 'the pending restart is gone')

  // The intent is still there: the user did not press the button twice.
  const afterRestart = readState(file)
  assert.ok(afterRestart.sleep, 'the intent must survive the restart')
  assert.equal(afterRestart.sleep.armed, true)
})

test('once the restart is done the shutdown counts down', async () => {
  const file = tempStateFile('countdown')
  const { ctx, routes, timers, tools } = createContext()
  applyPlugin(ctx, file)
  await requestRestart(tools)

  await callSleep(routes, 'POST', { action: 'arm' })
  assert.equal((await callSleep(routes, 'GET')).phase, 'waiting')

  // The restart is done (the boot recovery consumed it).
  tools.find((entry) => entry.name === 'continuum_cancel_restart').execute({ scope: 'all' })
  fireTicks(timers)

  const counting = await callSleep(routes, 'GET')
  assert.equal(counting.phase, 'countdown', 'the countdown starts once the restart is done')
  assert.equal(counting.remainingMs, 20000)
  assert.deepEqual(counting.blockers, [])
})

test('the intent is cleared once the machine went off', async () => {
  const file = tempStateFile('done')
  const { ctx, routes } = createContext()
  // A countdown of zero seconds: the machine goes off right away.
  const { powerOffs } = applyPlugin(ctx, file, { sleepCountdownSeconds: 0 })

  await callSleep(routes, 'POST', { action: 'arm' })
  assert.equal(powerOffs.length, 1, 'the shutdown command ran')
  assert.equal(readState(file).sleep, null, 'the intent must not survive the shutdown')
})

test('the intent is cleared when the user cancels', async () => {
  const file = tempStateFile('cancel')
  const { ctx, routes } = createContext()
  applyPlugin(ctx, file)

  await callSleep(routes, 'POST', { action: 'arm' })
  assert.ok(readState(file).sleep, 'the intent was recorded')

  const cancelled = await callSleep(routes, 'POST', { action: 'cancel' })
  assert.equal(cancelled.phase, 'cancelled')
  assert.equal(readState(file).sleep, null, 'the intent must be gone after the cancel')
})

test('the intent is restored after a DSH restart within the same system boot', async () => {
  const file = tempStateFile('restore')
  const armedAt = Date.now() - 5000
  // A v2 ticket bound to THIS boot: a DSH restart in the same boot may resume it.
  writeIntentCheckpoint(file, {
    version: 2,
    armed: true,
    armedAt,
    countdownSeconds: 20,
    hostSession: HOST_SESSION,
  })

  const { ctx, routes } = createContext()
  const { powerOffs } = applyPlugin(ctx, file)

  // The restore runs after the boot recovery (an async pass).
  await settle()
  const status = await callSleep(routes, 'GET')
  assert.equal(status.armed, true, 'the intent is restored')
  assert.equal(status.phase, 'countdown', 'it waits for the work, it does not switch off at once')
  assert.equal(status.armedAt, armedAt, 'the time the intent was armed is reported')
  assert.equal(readState(file).sleep.version, 2, 'the restored record keeps its version')
  assert.equal(readState(file).sleep.hostSession, HOST_SESSION, 'and its host session')
  assert.equal(powerOffs.length, 0, 'restoring does not spawn anything before the countdown')
})

test('an old armed intent without a version is never restored', async () => {
  const file = tempStateFile('legacy')
  const armedAt = Date.now() - 5000
  // The 1.2.6 shape: armed, but no version and no host session.
  writeIntentCheckpoint(file, { armed: true, armedAt, countdownSeconds: 0 })

  const { ctx, routes, logs } = createContext()
  const { powerOffs } = applyPlugin(ctx, file, { sleepCountdownSeconds: 0 })

  assert.ok(await waitFor(() => traceOf(file) !== null), 'the stale trace is written')
  await settle()
  const status = await callSleep(routes, 'GET')
  assert.equal(status.armed, false, 'a legacy intent must never arm the machine')
  assert.equal(powerOffs.length, 0, 'a legacy intent must never spawn a shutdown command')
  assert.equal(readState(file).sleep, null, 'the legacy record is cleared from the checkpoint')
  const trace = traceOf(file)
  assert.equal(trace.phase, 'stale')
  assert.equal(trace.reason, 'legacy-version')
  assert.equal(trace.cause, 'legacy-version')
  assert.equal(trace.armedAt, armedAt, 'the stale trace remembers when the old intent was armed')
  assert.ok(
    logs.some((entry) => entry.level === 'warn' && entry.message.includes('legacy-version')),
    `the log says why it was not restored, got ${JSON.stringify(logs.map((entry) => entry.message))}`,
  )
})

test('an intent armed in another system boot is not restored: the trace says it expired', async () => {
  const file = tempStateFile('other-boot')
  const armedAt = Date.now() - 5000
  writeIntentCheckpoint(file, {
    version: 2,
    armed: true,
    armedAt,
    countdownSeconds: 0,
    hostSession: 'bootid:the-previous-boot',
  })

  const { ctx, routes, logs } = createContext()
  const { powerOffs } = applyPlugin(ctx, file, { sleepCountdownSeconds: 0 })

  assert.ok(await waitFor(() => traceOf(file) !== null), 'the stale trace is written')
  await settle()
  const trace = traceOf(file)
  assert.equal(trace.phase, 'stale')
  assert.equal(trace.reason, 'expired-host-session')
  assert.equal(trace.cause, 'host-session-changed')
  assert.equal(trace.armedAt, armedAt)
  assert.equal(trace.countdownSeconds, 0)
  assert.equal(trace.hostSession, 'bootid:the-previous-boot')
  assert.equal(readState(file).sleep, null, 'the cross-boot record is cleared')
  assert.equal(powerOffs.length, 0, 'a cross-boot intent never spawns')
  assert.equal((await callSleep(routes, 'GET')).armed, false)
  assert.ok(logs.some((entry) => entry.level === 'warn' && entry.message.includes('host-session-changed')))
})

test('an unidentifiable host session fails closed: no restore, stale trace, no spawn', async () => {
  const file = tempStateFile('unknown-session')
  const armedAt = Date.now() - 5000
  writeIntentCheckpoint(file, {
    version: 2,
    armed: true,
    armedAt,
    countdownSeconds: 0,
    hostSession: HOST_SESSION,
  })

  const { ctx, routes } = createContext()
  // The injected probe says the boot identity cannot be established right now.
  const { powerOffs } = applyPlugin(ctx, file, { sleepCountdownSeconds: 0 }, { sleepHostSession: () => null })

  assert.ok(await waitFor(() => traceOf(file) !== null), 'the stale trace is written')
  await settle()
  const trace = traceOf(file)
  assert.equal(trace.phase, 'stale')
  assert.equal(trace.reason, 'host-session-unknown')
  assert.equal(trace.cause, 'host-session-unknown')
  assert.equal(trace.armedAt, armedAt)
  assert.equal(readState(file).sleep, null)
  assert.equal(powerOffs.length, 0, 'unknown identity must never arm or spawn')
  assert.equal((await callSleep(routes, 'GET')).armed, false)
})

test('a v2 intent missing its host session is never restored', async () => {
  const file = tempStateFile('missing-session')
  const armedAt = Date.now() - 5000
  writeIntentCheckpoint(file, { version: 2, armed: true, armedAt, countdownSeconds: 0, hostSession: null })

  const { ctx, routes } = createContext()
  const { powerOffs } = applyPlugin(ctx, file, { sleepCountdownSeconds: 0 })

  assert.ok(await waitFor(() => traceOf(file) !== null), 'the stale trace is written')
  await settle()
  const trace = traceOf(file)
  assert.equal(trace.phase, 'stale')
  assert.equal(trace.reason, 'host-session-unknown')
  assert.equal(trace.cause, 'missing-host-session')
  assert.equal(trace.armedAt, armedAt)
  assert.equal(readState(file).sleep, null)
  assert.equal(powerOffs.length, 0)
  assert.equal((await callSleep(routes, 'GET')).armed, false)
})

test('a broken intent record never hangs the machine for ever', async () => {
  const file = tempStateFile('broken')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify({
    version: 1,
    bootId: 'boot-1',
    bootPid: 1,
    bootStartedAt: Date.now(),
    generation: 1,
    phase: 'idle',
    restart: null,
    sessions: {},
    seenFeatureVersions: {},
    sleep: { armed: 'yes', armedAt: 'nonsense' },
    updatedAt: Date.now(),
  }), 'utf8')

  const { ctx, routes } = createContext()
  applyPlugin(ctx, file)

  const status = await callSleep(routes, 'GET')
  assert.equal(status.armed, false, 'a broken record must not arm the machine')
  assert.equal(readState(file).sleep, null, 'the broken record is dropped')
})

/* ------------------------------------------------------------------ *
 * The one-shot ticket: consumed durably BEFORE the spawn.
 * ------------------------------------------------------------------ */

test('the ticket is durably cleared on disk BEFORE the shutdown command is spawned', async () => {
  const file = tempStateFile('consume-first')
  const armedAt = Date.now() - 5000
  writeIntentCheckpoint(file, {
    version: 2,
    armed: true,
    armedAt,
    countdownSeconds: 20,
    hostSession: HOST_SESSION,
  })
  const seen = []
  const { ctx, routes } = createContext()
  applyPlugin(ctx, file, { sleepCountdownSeconds: 0 }, {
    sleepSpawn: (command, args) => {
      // Read the disk AT THE MOMENT of the spawn: the one-shot rule is a
      // property of what is on disk right now, not of what is written later.
      seen.push({
        command,
        args,
        sleepAtSpawn: readState(file).sleep,
        traceAtSpawn: traceOf(file),
      })
      const child = new EventEmitter()
      child.pid = 4242
      child.unref = () => {}
      setTimeout(() => {
        child.emit('spawn')
        child.emit('exit', 0, null)
      }, 5)
      return child
    },
  })

  assert.ok(await waitFor(() => traceOf(file)?.phase === 'final'), 'the final trace is written')
  assert.equal(seen.length, 1, 'exactly one command was spawned')
  assert.equal(seen[0].sleepAtSpawn, null, 'state.json already says sleep:null when the spawn happens')
  const submitted = seen[0].traceAtSpawn
  assert.ok(submitted, 'the submitted trace exists before the spawn')
  assert.equal(submitted.phase, 'submitted')
  assert.equal(submitted.reason, 'shutdown-submitted')
  assert.equal(submitted.confirmed, false)
  assert.equal(submitted.verdict, null)
  assert.equal(submitted.armedAt, armedAt)
  assert.equal(submitted.countdownSeconds, 20)
  assert.equal(submitted.hostSession, HOST_SESSION)
  assert.equal(submitted.command, seen[0].command)
  assert.deepEqual(submitted.args, seen[0].args)

  // The result only fills in the final record; metadata of the spent ticket
  // is NOT lost even though state.sleep was already cleared before the spawn.
  const final = traceOf(file)
  assert.equal(final.phase, 'final')
  assert.equal(final.reason, 'shutdown-completed')
  assert.equal(final.verdict, 'executed')
  assert.equal(final.confirmed, true)
  assert.equal(final.exitCode, 0)
  assert.equal(final.error, null)
  assert.equal(final.armedAt, armedAt)
  assert.equal(final.countdownSeconds, 20)
  assert.equal(final.hostSession, HOST_SESSION)
  assert.equal(typeof final.finishedAt, 'number')
  assert.equal(readState(file).sleep, null)
  const status = await callSleep(routes, 'GET')
  assert.equal(status.lastRun.verdict, 'executed')
})

test('an unknown shutdown outcome spends the ticket for good: a remount never spawns again', async () => {
  const file = tempStateFile('unknown-remount')
  const armedAt = Date.now() - 5000
  writeIntentCheckpoint(file, {
    version: 2,
    armed: true,
    armedAt,
    countdownSeconds: 0,
    hostSession: HOST_SESSION,
  })
  const spawned = []
  const { ctx, routes } = createContext()
  applyPlugin(ctx, file, { sleepCountdownSeconds: 0 }, {
    // A spawner that reports no events: the command may have run, its answer
    // is unknown. Nothing is executed — it is a plain object double.
    sleepSpawn: (command, args) => {
      spawned.push({ command, args })
      return { pid: 4242, unref() {} }
    },
  })

  assert.ok(await waitFor(() => traceOf(file)?.phase === 'final'), 'the final trace is written')
  const finished = traceOf(file)
  assert.equal(finished.verdict, 'unknown')
  assert.equal(finished.reason, 'shutdown-unknown')
  assert.equal(finished.confirmed, false)
  assert.equal(finished.error, null, 'unknown is not recorded as a failure')
  assert.equal(finished.observed, false)
  assert.equal(finished.armedAt, armedAt, 'the snapshot keeps the armed moment in the final record')
  assert.equal(spawned.length, 1)
  const first = await callSleep(routes, 'GET')
  assert.equal(first.phase, 'idle')
  assert.equal(first.armed, false)
  assert.match(first.message, /结果未知；不会自动再关/)
  assert.equal(readState(file).sleep, null, 'the spent ticket is gone from the checkpoint')

  // Remount on the VERY SAME state file in the same system boot.
  const second = createContext()
  const again = applyPlugin(second.ctx, file, { sleepCountdownSeconds: 0 })
  await settle()
  await settle()
  assert.equal(spawned.length, 1, 'a remount after an unknown outcome never spawns again')
  assert.equal(again.powerOffs.length, 0)
  assert.equal((await callSleep(second.routes, 'GET')).armed, false)
  assert.equal(traceOf(file).phase, 'final', 'the stale-remount did not rewrite the record as a completed run')
})

test('a strict write failure spawns nothing, keeps the armed ticket on disk and waits', async () => {
  const file = tempStateFile('strict-failure')
  const { ctx, routes, timers } = createContext()
  const clock = { now: Date.now() }
  // Real clock replaced by an injectable one; the fake spawner records calls.
  // (10 s is a real countdown choice; smaller values snap to an immediate 0.)
  const { powerOffs } = applyPlugin(ctx, file, { sleepCountdownSeconds: 10 }, {
    sleepNow: () => clock.now,
  })

  const armed = await callSleep(routes, 'POST', { action: 'arm' })
  assert.equal(armed.armed, true)
  assert.equal(powerOffs.length, 0, 'arming does not spawn anything')
  const before = readState(file)
  assert.equal(before.sleep.armed, true)
  assert.equal(before.sleep.version, 2)
  assert.equal(before.sleep.hostSession, HOST_SESSION)

  // Make ONLY the atomic rename onto this state file fail — the strict write
  // cannot be confirmed, exactly like an EIO at the wrong moment.
  const originalRename = fs.renameSync
  let failThisFile = true
  fs.renameSync = function patchedRename(from, to) {
    if (failThisFile && path.resolve(String(to)) === path.resolve(file)) {
      throw new Error('simulated EIO on rename')
    }
    return originalRename.apply(this, arguments)
  }
  try {
    clock.now += 20000
    fireTicks(timers)
    await settle()
    await new Promise((resolve) => setTimeout(resolve, 20))
  } finally {
    failThisFile = false
    fs.renameSync = originalRename
  }

  assert.equal(powerOffs.length, 0, 'no shutdown command is spawned when the ticket could not be durably cleared')
  const onDisk = readState(file)
  assert.equal(onDisk.sleep.armed, true, 'the armed ticket is still on disk')
  assert.equal(onDisk.sleep.armedAt, before.sleep.armedAt)
  assert.equal(onDisk.sleep.hostSession, HOST_SESSION)
  assert.equal(traceOf(file), null, 'no cleared/completed trace is written for a failed strict write')
  const status = await callSleep(routes, 'GET')
  assert.equal(status.armed, true, 'the intent stays armed in memory')
  assert.equal(status.phase, 'waiting', 'the controller goes back to waiting and keeps the ticket')
  assert.equal(status.armedAt, before.sleep.armedAt)
  assert.match(status.message, /没能把关机意愿落盘，未执行关机命令/)
  assert.equal(status.lastRun.verdict, 'intent-not-persisted')
})

/* ------------------------------------------------------------------ *
 * The client half.
 * ------------------------------------------------------------------ */

/** A fake browser localStorage. */
function createStorage(initial = {}) {
  const map = new Map(Object.entries(initial))
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)) },
    removeItem: (key) => { map.delete(key) },
    clear: () => { map.clear() },
    has: (key) => map.has(key),
  }
}

/** Compare two dependency lists the way React does. */
function sameDeps(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b)) return false
  if (a.length !== b.length) return false
  return a.every((value, index) => Object.is(value, b[index]))
}

/** A tiny React stand-in: enough for the classic client script. */
function createReactHarness() {
  const hooks = []
  let cursor = 0
  let pendingEffects = []

  const slotAt = (index) => {
    while (hooks.length <= index) {
      hooks.push({ value: undefined, deps: undefined, cleanup: undefined, initialized: false, effectInit: false })
    }
    return hooks[index]
  }

  const React = {
    createElement(type, props, ...children) {
      const flat = []
      const push = (child) => {
        if (Array.isArray(child)) child.forEach(push)
        else if (child !== null && child !== undefined && child !== false && child !== true) flat.push(child)
      }
      children.forEach(push)
      return { type, props: props || {}, children: flat }
    },
    useState(initial) {
      const index = cursor
      cursor += 1
      const slot = slotAt(index)
      if (!slot.initialized) {
        slot.initialized = true
        slot.value = typeof initial === 'function' ? initial() : initial
      }
      const setState = (next) => {
        const value = typeof next === 'function' ? next(slot.value) : next
        if (Object.is(value, slot.value)) return
        slot.value = value
      }
      return [slot.value, setState]
    },
    useRef(initial) {
      const index = cursor
      cursor += 1
      const slot = slotAt(index)
      if (!slot.initialized) {
        slot.initialized = true
        slot.value = { current: initial }
      }
      return slot.value
    },
    useEffect(fn, deps) {
      const index = cursor
      cursor += 1
      const slot = slotAt(index)
      const changed = !slot.effectInit || !sameDeps(slot.deps, deps)
      slot.deps = deps
      slot.effectInit = true
      if (changed) pendingEffects.push({ slot, fn })
    },
  }

  const render = (Component, props) => {
    cursor = 0
    pendingEffects = []
    const tree = Component(props)
    const effects = pendingEffects
    pendingEffects = []
    for (const { slot, fn } of effects) {
      if (typeof slot.cleanup === 'function') slot.cleanup()
      slot.cleanup = fn()
    }
    return tree
  }

  return { React, render }
}

/** Every node of a rendered tree, depth first. */
function walk(node, out = []) {
  if (!node || typeof node !== 'object') return out
  out.push(node)
  for (const child of node.children || []) walk(child, out)
  return out
}

/** The concatenated text of a rendered subtree. */
function textOf(node) {
  if (node === null || node === undefined) return ''
  if (typeof node === 'string') return node
  if (Array.isArray(node)) return node.map(textOf).join('')
  return (node.children || []).map(textOf).join('')
}

/**
 * Load the classic client script in a sandbox and mount the waiting card.
 *
 * @param {{ status: object }} options
 */
function mountWaitingCard({ status }) {
  const source = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  let definition = null
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load: (value) => {
          definition = value
        },
      },
      localStorage: createStorage(),
      sessionStorage: createStorage(),
      matchMedia: () => ({ matches: false }),
      addEventListener: () => {},
      removeEventListener: () => {},
      location: { reload: () => {} },
    },
    document: {
      getElementById: () => null,
      createElement: (tag) => ({ tag, id: '', textContent: '', parentNode: null, setAttribute: () => {}, appendChild: () => {} }),
      head: { appendChild: (node) => node, removeChild: () => {} },
      querySelector: () => null,
    },
    fetch: (url) => Promise.resolve({
      ok: true,
      status: 200,
      json: async () => (String(url).includes('/sleep') ? status : { ok: true, pendingRestart: false }),
    }),
    console,
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
    AbortController,
  }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox, { filename: 'client.js' })
  assert.ok(definition, 'the client script must register itself with the module loader')

  const harness = createReactHarness()
  const module = definition.factory(() => harness.React)

  const dictionaries = {}
  const slots = new Map()
  const ctx = {
    effect: (fn) => { fn(); return () => {} },
    locale: {
      register: (namespace, value) => { dictionaries[namespace] = value },
      bind: (namespace) => (key) => {
        const table = (dictionaries[namespace] || {}).zh || {}
        return Object.prototype.hasOwnProperty.call(table, key) ? table[key] : key
      },
    },
    slots: {
      inject: (name, thunk) => {
        const list = slots.get(name) || []
        list.push(thunk)
        slots.set(name, list)
      },
      entries: () => [],
      register: (registration, Component) => ({ registration, Component }),
    },
  }
  module.apply(ctx)

  const componentOf = (id) => {
    for (const list of slots.values()) {
      for (const thunk of list) {
        const produced = thunk()
        const entry = (produced && typeof produced.next === 'function')
          ? produced.next().value
          : produced
        if (entry && entry.registration && entry.registration.id === id) return entry.Component
      }
    }
    assert.fail(`the component ${id} must be registered`)
  }

  return {
    dictionaries,
    settled: async (id) => {
      const Component = componentOf(id)
      harness.render(Component, {})
      await new Promise((resolve) => setTimeout(resolve, 5))
      return harness.render(Component, {})
    },
  }
}

test('the waiting card says that the restart comes first', async () => {
  const mounted = mountWaitingCard({
    status: {
      ok: true,
      phase: 'waiting',
      showSleepButton: true,
      message: '等这次重启完成后再关机……',
      blockers: [{
        sessionId: 'restart-pending',
        kind: 'restart-pending',
        label: '待执行的重启',
        name: '待执行的重启',
      }],
    },
  })

  const card = await mounted.settled('autorestart-sleep-overlay')
  assert.ok(card, 'the waiting card must be shown')
  const text = textOf(card)
  assert.match(text, /等这次重启完成后再关机/, `the card says what it waits for: ${text}`)
  // A pending restart is not a task: it is never counted as one.
  assert.doesNotMatch(text, /个任务在干活/, 'the restart is not a running task')
})

test('the waiting card counts the tasks, not the pending restart', async () => {
  const mounted = mountWaitingCard({
    status: {
      ok: true,
      phase: 'waiting',
      showSleepButton: true,
      message: '等这次重启完成后再关机……',
      blockers: [
        {
          sessionId: 'restart-pending',
          kind: 'restart-pending',
          label: '待执行的重启',
          name: '待执行的重启',
        },
        { sessionId: 'sess-a', kind: 'session', label: '写代码', name: '写代码' },
      ],
    },
  })

  const card = await mounted.settled('autorestart-sleep-overlay')
  const text = textOf(card)
  assert.match(text, /还有 1 个任务在干活/, `only the task is counted: ${text}`)
  assert.match(text, /会话「写代码」正在运行/, `the task is still listed: ${text}`)
})
