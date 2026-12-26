/**
 * Contract C-SLEEP-2 — the shutdown executor's pre-spawn gate and the sleep
 * controller's re-entrancy / failed-persistence behaviour.
 *
 * Everything here is a PURE UNIT test: the spawner, the clock and the timers
 * are injected. The commands handed to the fake spawner are made-up names
 * (`fake-main-command`, `fake-fallback-one`, …); the real shutdown binaries are
 * never named to a spawner and the default spawner is never used. No file is
 * written and no temporary directory is created.
 */

import { EventEmitter } from 'node:events'
import test from 'node:test'
import assert from 'node:assert/strict'

import { createSleepController, runShutdown } from '../lib/sleep.js'

/** The logger the controller and the executor get: quiet, collected warnings. */
function makeLog() {
  const warnings = []
  return {
    warnings,
    warn: (...parts) => { warnings.push(parts.map((part) => String(part)).join(' ')) },
    info: () => {},
  }
}

/** A plan that only names fake commands; nothing here can reach the system. */
function fakePlan(extra = {}) {
  return {
    kind: 'fake',
    label: 'fake plan for unit tests',
    source: 'test',
    command: 'fake-main-command',
    args: ['--main'],
    fallbacks: [
      { command: 'fake-fallback-one', args: ['--first'] },
      { command: 'fake-fallback-two', args: ['--second'] },
    ],
    platform: 'fake',
    ...extra,
  }
}

/** A fake child process: an EventEmitter plus the fields startCommand() uses. */
function fakeChild(pid) {
  const child = new EventEmitter()
  child.pid = pid
  child.unref = () => {}
  return child
}

/** Let every already-scheduled promise callback run. */
const flush = () => new Promise((resolve) => setImmediate(resolve))

/**
 * A fake spawner whose behaviour is chosen per command name. Every call is
 * recorded before the behaviour runs.
 */
function makeSpawner(behaviours = {}) {
  const calls = []
  const spawn = (command, args, options) => {
    calls.push({ command, args, options })
    const behaviour = behaviours[command]
    if (typeof behaviour !== 'function') throw new Error(`unexpected fake command: ${command}`)
    return behaviour(command, args, options, calls.length)
  }
  return { spawn, calls }
}

/** The child starts and exits with `code` (and `signal`) right after spawn. */
function exitWith(code, signal = null, { pid = 4242 } = {}) {
  return () => {
    const child = fakeChild(pid)
    queueMicrotask(() => {
      child.emit('spawn')
      child.emit('exit', code, signal)
    })
    return child
  }
}

/** The child starts and never exits within the bounded wait. */
function neverExits(pid = 5151) {
  return () => {
    const child = fakeChild(pid)
    queueMicrotask(() => { child.emit('spawn') })
    return child
  }
}

/** The child reports an ENOENT-style `error` event: the command never started. */
function failToStart(command, { pid = null } = {}) {
  return () => {
    const child = fakeChild(pid)
    queueMicrotask(() => { child.emit('error', new Error(`spawn ${command} ENOENT`)) })
    return child
  }
}

/** The child emits nothing at all: spawn never answers, so spawn-timeout hits. */
function neverAnswers() {
  return () => fakeChild(null)
}

/** A spawner WITHOUT events (an old-style test double): started, unobserved. */
function noEvents(pid = 6161) {
  return () => ({ pid, unref() {} })
}

/* ------------------------------------------------------------------ *
 * A. runShutdown: command → gate → dryRun → beforeSpawn → attempts.
 * ------------------------------------------------------------------ */

test('beforeSpawn runs synchronously after the gate and before the very first spawn, exactly once', async () => {
  const events = []
  const log = makeLog()
  const spawner = makeSpawner({
    'fake-main-command': () => {
      events.push('spawn:fake-main-command')
      const child = fakeChild(101)
      queueMicrotask(() => {
        child.emit('spawn')
        child.emit('exit', 0, null)
      })
      return child
    },
  })
  let returned = false
  let hookSawReturned = null
  const pending = runShutdown(fakePlan(), {
    spawn: spawner.spawn,
    log,
    timeoutMs: 200,
    exitTimeoutMs: 100,
    gate: () => {
      events.push('gate')
      return { allow: true }
    },
    beforeSpawn: () => {
      events.push('beforeSpawn')
      hookSawReturned = returned
      return { ok: true }
    },
  })
  returned = true
  assert.equal(hookSawReturned, false, 'beforeSpawn must be called synchronously, before runShutdown returns')
  const result = await pending
  assert.deepEqual(events, ['gate', 'beforeSpawn', 'spawn:fake-main-command'])
  assert.equal(spawner.calls.length, 1)
  assert.equal(result.ok, true)
  assert.equal(result.verdict, 'executed')
  assert.equal(result.confirmed, true)
  assert.equal(result.executed, true)
  assert.equal(result.command, 'fake-main-command')
  assert.deepEqual(result.args, ['--main'])
  assert.equal(result.pid, 101)
  assert.equal(result.exitCode, 0)
  assert.equal(result.exited, true)
  assert.equal(result.error, null)
  assert.deepEqual(log.warnings, [])
})

test('a throwing beforeSpawn spawns nothing at all — main command and fallbacks are never attempted', async () => {
  const log = makeLog()
  const spawner = makeSpawner({})
  let hookCalls = 0
  const result = await runShutdown(fakePlan(), {
    spawn: spawner.spawn,
    log,
    gate: () => ({ allow: true }),
    beforeSpawn: () => {
      hookCalls += 1
      throw new Error('disk full while clearing the intent')
    },
  })
  assert.equal(hookCalls, 1, 'beforeSpawn is called exactly once')
  assert.equal(spawner.calls.length, 0, 'not even the main command or a fallback may be spawned')
  assert.equal(result.ok, false)
  assert.equal(result.executed, false)
  assert.equal(result.pid, null)
  assert.equal(result.exitCode, null)
  assert.equal(result.exited, null)
  assert.equal(result.confirmed, false)
  assert.equal(result.verdict, 'intent-not-persisted')
  assert.ok(result.error.startsWith('intent-not-persisted: '), `unexpected error: ${result.error}`)
  assert.match(result.error, /disk full while clearing the intent/)
  assert.equal(result.command, 'fake-main-command')
  assert.equal(log.warnings.length, 1, 'the refusal to spawn is logged')
})

test('a beforeSpawn that reports { ok: false } fails closed: zero spawns and the intent-not-persisted prefix', async () => {
  const log = makeLog()
  const spawner = makeSpawner({})
  let hookCalls = 0
  const result = await runShutdown(fakePlan(), {
    spawn: spawner.spawn,
    log,
    gate: () => ({ allow: true }),
    beforeSpawn: () => {
      hookCalls += 1
      return { ok: false, error: 'EACCES: the state directory is read-only' }
    },
  })
  assert.equal(hookCalls, 1)
  assert.equal(spawner.calls.length, 0)
  assert.equal(result.ok, false)
  assert.equal(result.executed, false)
  assert.equal(result.pid, null)
  assert.equal(result.exitCode, null)
  assert.equal(result.exited, null)
  assert.equal(result.verdict, 'intent-not-persisted')
  assert.equal(result.error, 'intent-not-persisted: EACCES: the state directory is read-only')
})

test('beforeSpawn must explicitly confirm with { ok: true }: anything else fails closed', async () => {
  for (const answer of [undefined, null, {}, { ok: 'yes' }, { ok: 1 }, { ok: false }]) {
    const log = makeLog()
    const spawner = makeSpawner({})
    const result = await runShutdown(fakePlan(), {
      spawn: spawner.spawn,
      log,
      gate: () => ({ allow: true }),
      beforeSpawn: () => answer,
    })
    assert.equal(spawner.calls.length, 0, `answer ${JSON.stringify(answer)} must not spawn`)
    assert.equal(result.ok, false)
    assert.equal(result.executed, false)
    assert.equal(result.pid, null)
    assert.equal(result.verdict, 'intent-not-persisted')
    assert.ok(result.error.startsWith('intent-not-persisted: '))
  }
})

test('gate-blocked never calls beforeSpawn and never spawns', async () => {
  for (const gate of [
    () => ({ allow: false, reason: 'conversation-active' }),
    () => { throw new Error('the gate exploded') },
    () => null,
  ]) {
    const log = makeLog()
    const spawner = makeSpawner({})
    let hookCalls = 0
    const result = await runShutdown(fakePlan(), {
      spawn: spawner.spawn,
      log,
      gate,
      beforeSpawn: () => {
        hookCalls += 1
        return { ok: true }
      },
    })
    assert.equal(hookCalls, 0, 'a denied gate must not consume or persist anything')
    assert.equal(spawner.calls.length, 0)
    assert.equal(result.ok, false)
    assert.equal(result.executed, false)
    assert.equal(result.pid, null)
    assert.equal(result.error, 'gate-blocked')
    assert.equal(result.verdict, 'gate-blocked')
  }
})

test('a dry run never calls beforeSpawn, never spawns and reports the plan', async () => {
  const log = makeLog()
  const spawner = makeSpawner({})
  let hookCalls = 0
  let gateCalls = 0
  const result = await runShutdown(fakePlan(), {
    spawn: spawner.spawn,
    dryRun: true,
    log,
    gate: () => {
      gateCalls += 1
      return { allow: true }
    },
    beforeSpawn: () => {
      hookCalls += 1
      return { ok: true }
    },
  })
  assert.equal(gateCalls, 1, 'the gate is still asked for a dry run')
  assert.equal(hookCalls, 0, 'a dry run does not consume the intent')
  assert.equal(spawner.calls.length, 0)
  assert.equal(result.ok, true)
  assert.equal(result.verdict, 'dry-run')
  assert.equal(result.dryRun, true)
  assert.equal(result.executed, false)
  assert.equal(result.command, 'fake-main-command')
  assert.deepEqual(result.args, ['--main'])
  assert.equal(result.error, null)
})

test('a plan without a command never calls beforeSpawn and never spawns', async () => {
  const spawner = makeSpawner({})
  let hookCalls = 0
  const result = await runShutdown(fakePlan({ command: '', args: [], fallbacks: [] }), {
    spawn: spawner.spawn,
    log: makeLog(),
    beforeSpawn: () => {
      hookCalls += 1
      return { ok: true }
    },
  })
  assert.equal(hookCalls, 0)
  assert.equal(spawner.calls.length, 0)
  assert.equal(result.ok, false)
  assert.equal(result.executed, false)
  assert.equal(result.error, 'no-shutdown-command')
  assert.equal(result.verdict, 'not-started')
})

test('beforeSpawn succeeds once; a main command that does not start falls back, and the hook is not called again', async () => {
  const log = makeLog()
  const events = []
  let hookCalls = 0
  const spawner = makeSpawner({
    'fake-main-command': (command) => {
      events.push(`attempt:${command}`)
      const child = fakeChild(null)
      queueMicrotask(() => { child.emit('error', new Error(`spawn ${command} ENOENT`)) })
      return child
    },
    'fake-fallback-one': (command) => {
      events.push(`attempt:${command}`)
      const child = fakeChild(202)
      queueMicrotask(() => {
        child.emit('spawn')
        child.emit('exit', 0, null)
      })
      return child
    },
  })
  const result = await runShutdown(fakePlan(), {
    spawn: spawner.spawn,
    log,
    timeoutMs: 200,
    exitTimeoutMs: 100,
    gate: () => ({ allow: true }),
    beforeSpawn: () => {
      hookCalls += 1
      events.push('beforeSpawn')
      return { ok: true }
    },
  })
  assert.equal(hookCalls, 1, 'the one-shot hook is called exactly once for the whole chain')
  assert.deepEqual(spawner.calls.map((call) => call.command), ['fake-main-command', 'fake-fallback-one'])
  assert.deepEqual(events, ['beforeSpawn', 'attempt:fake-main-command', 'attempt:fake-fallback-one'])
  assert.equal(result.ok, true)
  assert.equal(result.verdict, 'executed')
  assert.equal(result.confirmed, true)
  assert.equal(result.executed, true)
  assert.equal(result.command, 'fake-fallback-one')
  assert.deepEqual(result.args, ['--first'])
  assert.equal(result.pid, 202)
  assert.equal(result.exitCode, 0)
  assert.equal(result.exited, true)
  assert.equal(result.error, null)
  assert.ok(log.warnings.some((line) => /fake-main-command/.test(line)), 'the failed main command is reported')
})

/* ------------------------------------------------------------------ *
 * B. Result classification (H1 / H7): unknown stops the chain; only
 *    not-started may try the next fallback; refused wins over not-started.
 * ------------------------------------------------------------------ */

test('a signal-killed main command is UNKNOWN, not refused: the fallback is never attempted', async () => {
  const log = makeLog()
  const spawner = makeSpawner({ 'fake-main-command': exitWith(null, 'SIGTERM', { pid: 303 }) })
  const result = await runShutdown(fakePlan(), {
    spawn: spawner.spawn,
    log,
    timeoutMs: 200,
    exitTimeoutMs: 100,
  })
  assert.deepEqual(spawner.calls.map((call) => call.command), ['fake-main-command'])
  assert.equal(result.verdict, 'unknown')
  assert.equal(result.ok, true, 'an unknown outcome is not a failure')
  assert.equal(result.executed, true, 'the command did start')
  assert.equal(result.confirmed, false)
  assert.equal(result.error, null, 'it must not be reported as shutdown-refused or any other error')
  assert.equal(result.exitCode, null)
  assert.equal(result.exited, true)
  assert.equal(result.pid, 303)
  assert.equal(result.command, 'fake-main-command')
  assert.equal(result.stillRunning, undefined)
  assert.equal(result.observed, undefined)
  assert.deepEqual(log.warnings, [], 'a signal-killed command is not logged as a failed command')
})

test('a command still running when the wait runs out is UNKNOWN (stillRunning): the fallback is never attempted', async () => {
  const log = makeLog()
  const spawner = makeSpawner({ 'fake-main-command': neverExits(404) })
  const result = await runShutdown(fakePlan(), {
    spawn: spawner.spawn,
    log,
    timeoutMs: 200,
    exitTimeoutMs: 15,
  })
  assert.deepEqual(spawner.calls.map((call) => call.command), ['fake-main-command'])
  assert.equal(result.verdict, 'unknown')
  assert.equal(result.ok, true)
  assert.equal(result.executed, true)
  assert.equal(result.confirmed, false)
  assert.equal(result.stillRunning, true)
  assert.equal(result.exitCode, null)
  assert.equal(result.exited, false)
  assert.equal(result.error, null)
  assert.equal(result.pid, 404)
  assert.deepEqual(log.warnings, [])
})

test('a spawner without events is UNKNOWN (observed: false) and never falls back', async () => {
  const log = makeLog()
  const spawner = makeSpawner({ 'fake-main-command': noEvents(505) })
  const result = await runShutdown(fakePlan(), {
    spawn: spawner.spawn,
    log,
    timeoutMs: 200,
    exitTimeoutMs: 100,
  })
  assert.deepEqual(spawner.calls.map((call) => call.command), ['fake-main-command'])
  assert.equal(result.verdict, 'unknown')
  assert.equal(result.ok, true)
  assert.equal(result.executed, true)
  assert.equal(result.confirmed, false)
  assert.equal(result.observed, false)
  assert.equal(result.exitCode, null)
  assert.equal(result.exited, null)
  assert.equal(result.error, null)
  assert.equal(result.pid, 505)
  assert.deepEqual(log.warnings, [])
})

test('only definitely not-started attempts move on to the next fallback; all not-started ends as not-started', async () => {
  const log = makeLog()
  let hookCalls = 0
  const spawner = makeSpawner({
    // spawn() throwing synchronously: never started.
    'fake-main-command': () => { throw new Error('spawn fake-main-command ENOENT') },
    // an `error` event: never started.
    'fake-fallback-one': failToStart('fake-fallback-one'),
    // no event at all: the spawn timeout fires, never started.
    'fake-fallback-two': neverAnswers(),
  })
  const result = await runShutdown(fakePlan(), {
    spawn: spawner.spawn,
    log,
    timeoutMs: 15,
    exitTimeoutMs: 20,
    beforeSpawn: () => {
      hookCalls += 1
      return { ok: true }
    },
  })
  assert.equal(hookCalls, 1)
  assert.deepEqual(
    spawner.calls.map((call) => call.command),
    ['fake-main-command', 'fake-fallback-one', 'fake-fallback-two'],
    'every not-started attempt may try the next fallback',
  )
  assert.equal(result.ok, false)
  assert.equal(result.verdict, 'not-started')
  assert.equal(result.executed, false)
  assert.equal(result.confirmed, false)
  assert.equal(result.pid, null)
  assert.match(result.error, /^spawn-timeout: fake-fallback-two did not start within 15ms$/, 'the LAST reason is reported')
  assert.equal(result.exitCode, null)
  assert.equal(result.exited, null)
  assert.equal(result.command, 'fake-main-command')
  assert.equal(result.args.length, 1)
})

test('a refused (non-zero exit) main command stops the chain: verdict refused, no fallback is attempted', async () => {
  const log = makeLog()
  const spawner = makeSpawner({ 'fake-main-command': exitWith(1, null, { pid: 606 }) })
  const result = await runShutdown(fakePlan(), {
    spawn: spawner.spawn,
    log,
    timeoutMs: 200,
    exitTimeoutMs: 100,
  })
  assert.deepEqual(spawner.calls.map((call) => call.command), ['fake-main-command'])
  assert.equal(result.ok, false)
  assert.equal(result.verdict, 'refused')
  assert.equal(result.executed, false)
  assert.equal(result.confirmed, false)
  assert.equal(result.pid, null)
  assert.equal(result.error, 'shutdown-refused: the command exited with code 1')
  assert.equal(result.exitCode, 1)
  assert.equal(result.exited, true)
  assert.equal(result.command, 'fake-main-command')
})

test('H7: when a not-started attempt is followed by a refused fallback, refused wins and the rest is not attempted', async () => {
  const log = makeLog()
  const spawner = makeSpawner({
    'fake-main-command': () => { throw new Error('spawn fake-main-command ENOENT') },
    'fake-fallback-one': exitWith(2, null, { pid: 707 }),
    'fake-fallback-two': exitWith(0, null, { pid: 708 }),
  })
  const result = await runShutdown(fakePlan(), {
    spawn: spawner.spawn,
    log,
    timeoutMs: 200,
    exitTimeoutMs: 100,
  })
  assert.deepEqual(
    spawner.calls.map((call) => call.command),
    ['fake-main-command', 'fake-fallback-one'],
    'the refused fallback stops the chain; the second fallback is never tried',
  )
  assert.equal(result.ok, false)
  assert.equal(result.verdict, 'refused', 'a refusal anywhere in the chain wins over not-started')
  assert.equal(result.executed, false)
  assert.equal(result.confirmed, false)
  assert.equal(result.pid, null)
  assert.equal(result.error, 'shutdown-refused: the command exited with code 2', 'the last reason is kept')
  assert.equal(result.exitCode, 2)
  assert.equal(result.exited, true)
})

/* ------------------------------------------------------------------ *
 * C. createSleepController: mappings, persistence failure, re-entrancy.
 * ------------------------------------------------------------------ */

/** A controller with a fake clock, fake timers, and collected disarms/gates. */
function makeHarness({ shutdown, countdownSeconds = 1, allow = true } = {}) {
  let clock = 1_000
  const timers = []
  const disarms = []
  const gates = []
  let allowed = allow
  const log = makeLog()
  const controller = createSleepController({
    now: () => clock,
    busyAgents: () => [],
    gate: () => {
      gates.push(clock)
      return { allow: allowed, blockedBy: [] }
    },
    countdownSeconds,
    shutdown,
    onDisarm: (reason) => { disarms.push(reason) },
    setInterval: (fn, ms) => {
      const timer = { fn, ms, disposed: false }
      timers.push(timer)
      return timer
    },
    clearInterval: (handle) => { if (handle) handle.disposed = true },
    log,
  })
  return {
    controller,
    timers,
    disarms,
    gates,
    log,
    liveTimers: () => timers.filter((timer) => !timer.disposed),
    advance: (ms) => { clock += ms },
    setAllowed: (value) => { allowed = value },
  }
}

/** What runShutdown returns after a confirmed exit-code-0 run. */
function executedResult(extra = {}) {
  return {
    ok: true,
    verdict: 'executed',
    confirmed: true,
    at: '2026-12-26T00:00:00.000Z',
    command: 'fake-main-command',
    args: ['--main'],
    executed: true,
    pid: 900,
    error: null,
    exitCode: 0,
    exited: true,
    ...extra,
  }
}

/** What runShutdown returns when the intent could not be persisted. */
function persistFailedResult(detail = 'EACCES: state directory is read-only') {
  return {
    ok: false,
    verdict: 'intent-not-persisted',
    confirmed: false,
    at: '2026-12-26T00:00:00.000Z',
    command: 'fake-main-command',
    args: ['--main'],
    executed: false,
    pid: null,
    error: `intent-not-persisted: ${detail}`,
    exitCode: null,
    exited: null,
  }
}

test('intent-not-persisted: the controller does not disarm, stays armed, waits again, restores the timer and retries next round', async () => {
  let calls = 0
  const harness = makeHarness({
    countdownSeconds: 1,
    shutdown: () => {
      calls += 1
      return Promise.resolve(calls === 1 ? persistFailedResult() : executedResult())
    },
  })
  harness.controller.arm()
  assert.equal(calls, 0, 'a one-second countdown does not run the handler before it ends')
  assert.equal(harness.timers.length, 1)
  assert.equal(harness.timers[0].disposed, false)

  // First round: the countdown ends and the handler reports the persistence failure.
  harness.advance(1_000)
  harness.timers[0].fn()
  assert.equal(calls, 1)
  await flush()

  let status = harness.controller.status()
  assert.deepEqual(harness.disarms, [], 'a persistence failure must never disarm or consume the intent')
  assert.equal(status.armed, true, 'the intent stays armed in memory')
  assert.equal(status.phase, 'waiting', 'the controller goes back to waiting')
  assert.deepEqual(status.blockers, [])
  assert.equal(status.remainingMs, 1_000, 'the countdown is restored in full')
  assert.match(status.message, /没能把关机意愿落盘/)
  assert.match(status.message, /未执行关机命令/)
  assert.match(status.message, /EACCES: state directory is read-only/)
  assert.match(status.message, /等落盘恢复后会继续/)
  assert.doesNotMatch(status.message, /已发出/, 'the message must not claim that a command was issued')
  assert.doesNotMatch(status.message, /再点一次/, 'nothing was sent, so no retry button wording either')
  assert.ok(status.lastRun, 'lastRun still records the normalized result')
  assert.equal(status.lastRun.executed, false)
  assert.equal(status.lastRun.verdict, 'intent-not-persisted')
  assert.match(status.lastRun.error, /^intent-not-persisted: /)
  assert.equal(status.lastRun.error, 'intent-not-persisted: EACCES: state directory is read-only')
  assert.equal(harness.timers.length, 2, 'a fresh timer is running again')
  assert.equal(harness.timers[0].disposed, true, 'the old timer is gone')
  assert.equal(harness.timers[1].disposed, false)
  assert.equal(harness.timers[1].ms, 1_000)
  assert.equal(harness.liveTimers().length, 1)

  // Second round, driven only by the restored timer: the shutdown is retried.
  const restored = harness.timers[1]
  harness.advance(1_000)
  restored.fn()
  assert.equal(calls, 1, 'the first tick after waiting only starts the countdown again')
  status = harness.controller.status()
  assert.equal(status.phase, 'countdown')
  assert.equal(status.remainingMs, 1_000)

  harness.advance(1_000)
  restored.fn()
  await flush()
  assert.equal(calls, 2, 'the next round really retries the shutdown')
  status = harness.controller.status()
  assert.deepEqual(harness.disarms, ['shutdown-completed'], 'only the successful retry disarms')
  assert.equal(status.phase, 'shutting-down')
  assert.equal(status.lastRun.executed, true)
  assert.equal(status.lastRun.verdict, 'executed')
  assert.equal(status.lastRun.confirmed, true)
  assert.equal(restored.disposed, true)
  assert.equal(harness.liveTimers().length, 0)
})

test('intent-not-persisted is recognised by its error prefix even when the handler reports no verdict field', async () => {
  let calls = 0
  const harness = makeHarness({
    countdownSeconds: 0,
    shutdown: () => {
      calls += 1
      return calls === 1
        ? Promise.resolve({ ok: false, executed: false, error: 'intent-not-persisted: EIO: disk went away' })
        : Promise.resolve(executedResult())
    },
  })
  harness.controller.arm()
  await flush()
  let status = harness.controller.status()
  assert.equal(calls, 1)
  assert.deepEqual(harness.disarms, [])
  assert.equal(status.armed, true)
  assert.equal(status.phase, 'waiting')
  assert.equal(status.remainingMs, 0)
  assert.match(status.message, /没能把关机意愿落盘/)
  assert.match(status.message, /EIO: disk went away/)
  assert.equal(harness.timers.length, 2)
  assert.equal(harness.timers[1].disposed, false)

  // The restored timer fires immediately (zero countdown): the retry runs.
  harness.timers[1].fn()
  await flush()
  status = harness.controller.status()
  assert.equal(calls, 2)
  assert.deepEqual(harness.disarms, ['shutdown-completed'])
  assert.equal(status.lastRun.executed, true)
})

test('a signal-killed shutdown run is consumed as unknown: idle, unarmed, disarm shutdown-unknown, no retry wording, no automatic second spawn', async () => {
  const log = makeLog()
  const spawner = makeSpawner({ 'fake-main-command': exitWith(null, 'SIGTERM', { pid: 801 }) })
  const harness = makeHarness({
    countdownSeconds: 0,
    shutdown: () => runShutdown(fakePlan(), {
      spawn: spawner.spawn,
      log,
      timeoutMs: 200,
      exitTimeoutMs: 100,
    }),
  })
  harness.controller.arm()
  assert.equal(spawner.calls.length, 1, 'the zero-countdown arm starts the main command exactly once')
  await flush()

  const status = harness.controller.status()
  assert.deepEqual(harness.disarms, ['shutdown-unknown'], 'the spent ticket is disarmed as unknown')
  assert.equal(status.phase, 'idle')
  assert.equal(status.armed, false, 'the controller does not stay armed after an unknown outcome')
  assert.equal(status.remainingMs, 0)
  assert.deepEqual(status.blockers, [])
  assert.equal(status.message, '已发出关机命令，结果未知；不会自动再关。')
  assert.doesNotMatch(status.message, /再点一次|重试|没跑起来|被系统拒绝/, 'unknown is neither a failure nor a retry prompt')
  assert.equal(status.lastRun.verdict, 'unknown')
  assert.equal(status.lastRun.executed, true)
  assert.equal(status.lastRun.confirmed, false)
  assert.equal(status.lastRun.error, null)
  assert.equal(harness.liveTimers().length, 0, 'no timer keeps running after the ticket was consumed')
  assert.ok(log.warnings.length === 0)

  // Nothing automatic may run again: ticking (or time passing) does nothing.
  harness.advance(60_000)
  harness.controller.tick()
  await flush()
  assert.equal(spawner.calls.length, 1, 'the shutdown command is never spawned a second time')
  assert.deepEqual(harness.disarms, ['shutdown-unknown'])
  assert.equal(harness.controller.status().armed, false)
})

test('a still-running command (exit window elapsed) is consumed as unknown end-to-end and never retried automatically', async () => {
  const log = makeLog()
  const spawner = makeSpawner({ 'fake-main-command': neverExits(802) })
  const harness = makeHarness({
    countdownSeconds: 0,
    shutdown: () => runShutdown(fakePlan(), {
      spawn: spawner.spawn,
      log,
      timeoutMs: 200,
      exitTimeoutMs: 15,
    }),
  })
  harness.controller.arm()
  assert.equal(spawner.calls.length, 1)
  await new Promise((resolve) => setTimeout(resolve, 50))
  await flush()

  const status = harness.controller.status()
  assert.deepEqual(harness.disarms, ['shutdown-unknown'])
  assert.equal(status.phase, 'idle')
  assert.equal(status.armed, false)
  assert.equal(status.message, '已发出关机命令，结果未知；不会自动再关。')
  assert.equal(status.lastRun.verdict, 'unknown')
  assert.equal(status.lastRun.stillRunning, true)
  assert.equal(status.lastRun.executed, true)
  assert.equal(status.lastRun.confirmed, false)
  assert.equal(spawner.calls.length, 1)

  harness.advance(60_000)
  harness.controller.tick()
  await flush()
  assert.equal(spawner.calls.length, 1, 'no fallback and no second attempt after stillRunning')
  assert.deepEqual(harness.disarms, ['shutdown-unknown'])
})

test('a spawner without events is consumed as unknown (observed: false) end-to-end', async () => {
  const spawner = makeSpawner({ 'fake-main-command': noEvents(803) })
  const harness = makeHarness({
    countdownSeconds: 0,
    shutdown: () => runShutdown(fakePlan(), { spawn: spawner.spawn, log: makeLog() }),
  })
  harness.controller.arm()
  await flush()

  const status = harness.controller.status()
  assert.deepEqual(harness.disarms, ['shutdown-unknown'])
  assert.equal(status.phase, 'idle')
  assert.equal(status.armed, false)
  assert.equal(status.message, '已发出关机命令，结果未知；不会自动再关。')
  assert.equal(status.lastRun.verdict, 'unknown')
  assert.equal(status.lastRun.observed, false)
  assert.equal(status.lastRun.executed, true)
  assert.equal(spawner.calls.length, 1, 'a no-event spawner is not retried and does not fall back')
})

test('refused and not-started runs keep their distinct failure messages and disarm as shutdown-failed', async () => {
  // Refused: the system said no (non-zero exit code). No fallback is tried.
  {
    const spawner = makeSpawner({ 'fake-main-command': exitWith(1, null, { pid: 811 }) })
    const harness = makeHarness({
      countdownSeconds: 0,
      shutdown: () => runShutdown(fakePlan(), {
        spawn: spawner.spawn,
        log: makeLog(),
        timeoutMs: 200,
        exitTimeoutMs: 100,
      }),
    })
    harness.controller.arm()
    await flush()
    const status = harness.controller.status()
    assert.deepEqual(spawner.calls.map((call) => call.command), ['fake-main-command'])
    assert.deepEqual(harness.disarms, ['shutdown-failed'])
    assert.equal(status.phase, 'idle')
    assert.equal(status.armed, false)
    assert.equal(status.message, '关机被系统拒绝（the command exited with code 1），电脑还开着，可以再点一次月亮按钮。')
    assert.equal(status.lastRun.verdict, 'refused')
    assert.equal(status.lastRun.executed, false)
    assert.equal(status.lastRun.exitCode, 1)
  }
  // Not started: every command (main and fallbacks) definitely did not start.
  {
    const spawner = makeSpawner({
      'fake-main-command': () => { throw new Error('spawn fake-main-command ENOENT') },
      'fake-fallback-one': failToStart('fake-fallback-one'),
      'fake-fallback-two': failToStart('fake-fallback-two'),
    })
    const harness = makeHarness({
      countdownSeconds: 0,
      shutdown: () => runShutdown(fakePlan(), {
        spawn: spawner.spawn,
        log: makeLog(),
        timeoutMs: 200,
        exitTimeoutMs: 100,
      }),
    })
    harness.controller.arm()
    await flush()
    const status = harness.controller.status()
    assert.deepEqual(
      spawner.calls.map((call) => call.command),
      ['fake-main-command', 'fake-fallback-one', 'fake-fallback-two'],
    )
    assert.deepEqual(harness.disarms, ['shutdown-failed'])
    assert.equal(status.phase, 'idle')
    assert.equal(status.armed, false)
    assert.match(status.message, /^关机命令没跑起来（spawn-failed: /)
    assert.match(status.message, /），电脑还开着，可以再点一次月亮按钮。$/)
    assert.equal(status.lastRun.verdict, 'not-started')
    assert.equal(status.lastRun.executed, false)
    assert.equal(status.lastRun.error, 'spawn-failed: spawn fake-fallback-two ENOENT')
  }
})

test('RE-ENTRANCY: arming again while shutting-down changes nothing — no new timer, no reset countdown, no second shutdown', async () => {
  // Deliberately break the guard in arm() → this test goes red: the second arm()
  // re-arms, creates another timer, resets the countdown/message and calls
  // shutdown() a second time (calls becomes 2, timers.length becomes 2).
  let release = null
  const pendingRun = new Promise((resolve) => { release = resolve })
  let shutdownCalls = 0
  const harness = makeHarness({
    countdownSeconds: 0,
    shutdown: () => {
      shutdownCalls += 1
      return pendingRun
    },
  })
  const first = harness.controller.arm()
  assert.equal(shutdownCalls, 1, 'the first arm issues the command once')
  assert.equal(first.phase, 'shutting-down')
  assert.equal(first.armed, true)
  assert.equal(first.remainingMs, 0)
  assert.equal(first.lastRun, null)
  const messageWhileShuttingDown = first.message
  assert.match(messageWhileShuttingDown, /已发出/)
  assert.equal(harness.timers.length, 1)
  assert.equal(harness.timers[0].disposed, true, 'the countdown timer is released when shutting down')

  // The run is still pending: arm() twice more and tick(): nothing may change.
  const second = harness.controller.arm()
  const third = harness.controller.arm()
  harness.advance(5_000)
  harness.controller.tick()
  assert.equal(shutdownCalls, 1, 'no second shutdown may be called while the first is pending')
  assert.equal(harness.timers.length, 1, 'no new timer may be created')
  assert.equal(harness.timers[0].disposed, true)
  assert.equal(harness.liveTimers().length, 0)
  for (const status of [second, third]) {
    assert.equal(status.phase, 'shutting-down')
    assert.equal(status.armed, true)
    assert.equal(status.remainingMs, 0)
    assert.equal(status.message, messageWhileShuttingDown, 'the countdown/message is not reset')
    assert.equal(status.lastRun, null)
  }
  assert.deepEqual(harness.disarms, [], 'a repeated arm must not disarm or consume anything')

  // The pending run settles as executed.
  release(executedResult())
  await flush()
  assert.deepEqual(harness.disarms, ['shutdown-completed'], 'exactly one completion disarm')
  assert.equal(shutdownCalls, 1)
  assert.equal(harness.controller.status().phase, 'shutting-down')

  // Even after it settled, arming again must not start a second command.
  const afterSettle = harness.controller.arm()
  assert.equal(shutdownCalls, 1, 'a spent shutdown cannot be triggered again by arm()')
  assert.equal(harness.timers.length, 1)
  assert.equal(harness.timers[0].disposed, true)
  assert.equal(harness.liveTimers().length, 0)
  assert.equal(afterSettle.phase, 'shutting-down')
  assert.equal(afterSettle.armed, true)
  assert.equal(afterSettle.message, messageWhileShuttingDown)
  assert.deepEqual(harness.disarms, ['shutdown-completed'])
  await flush()
  assert.equal(shutdownCalls, 1)
})

test('RE-ENTRANCY with a countdown: repeated arm() while the first command is pending neither restarts the countdown nor runs shutdown again', async () => {
  // Deliberately break the guard in arm() → this test goes red: the second
  // arm() sets phase back to waiting/countdown, makes a new timer and the
  // countdown ends in a second shutdown() call.
  let release = null
  const pendingRun = new Promise((resolve) => { release = resolve })
  let shutdownCalls = 0
  const harness = makeHarness({
    countdownSeconds: 1,
    shutdown: () => {
      shutdownCalls += 1
      return pendingRun
    },
  })
  harness.controller.arm()
  harness.advance(1_000)
  harness.timers[0].fn()
  assert.equal(shutdownCalls, 1)
  assert.equal(harness.controller.status().phase, 'shutting-down')
  assert.equal(harness.controller.status().remainingMs, 0)

  const again = harness.controller.arm()
  assert.equal(shutdownCalls, 1)
  assert.equal(harness.timers.length, 1, 'no fresh countdown timer')
  assert.equal(harness.timers[0].disposed, true)
  assert.equal(again.phase, 'shutting-down')
  assert.equal(again.remainingMs, 0)
  assert.equal(again.armed, true)
  assert.match(again.message, /已发出/)

  // Time passes, but no timer exists any more: nothing can fire a second run.
  harness.advance(10_000)
  harness.controller.tick()
  assert.equal(shutdownCalls, 1)
  assert.equal(harness.timers.length, 1)

  release(executedResult())
  await flush()
  assert.deepEqual(harness.disarms, ['shutdown-completed'])
  assert.equal(harness.controller.arm().phase, 'shutting-down')
  assert.equal(shutdownCalls, 1)
})
