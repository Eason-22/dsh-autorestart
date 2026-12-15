/**
 * THE RECOVERY BUS (2026-12-13, restart cycle, step 5).
 *
 * WHAT THIS FILE DEFENDS:
 *
 *   1. THE BROADCAST HAPPENS EXACTLY ONCE - even when there was nothing to
 *      recover, and even when there is no participant at all. A listener that
 *      waits for `continuum/recovered` must not wait for ever.
 *   2. A PARTICIPANT THAT THROWS IS A WARNING. The recovery of the sessions
 *      already happened; a participant that cannot restore its own state does
 *      not unmake that. The failure is RECORDED (`last-recovery.json`).
 *   3. THE ORDER IS THE ORDER. The participants are called by `order`, lower
 *      first.
 *   4. THE SWITCH SAYS WHETHER THE PARTICIPANTS ARE CALLED - and nothing
 *      else: the service is registered and the broadcast happens either way.
 *
 * THE MUST-FAIL CASE (AGENTS.md §13): if the broadcast is removed, the first
 * test fails - there is no event any more.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  createRecoveryBus,
  isRecoveredAction,
  LAST_RECOVERY_FILE,
  participantsInOrder,
  RECOVERED_EVENT,
  recoveredSessionIdsOf,
  RECOVERY_SERVICE,
  recoveryPayload,
} from '../lib/recovery-bus.js'

/** A state directory that goes away with the test. */
function tempDir(t, label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-ar-bus-${label}-`))
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {}
  })
  return dir
}

/**
 * A fake context that captures the broadcasts.
 *
 * @returns {{ ctx: object, events: object[] }}
 */
function fakeCtx() {
  const events = []
  return {
    events,
    ctx: {
      emit(event, payload) {
        events.push({ event, payload })
      },
    },
  }
}

// ---------------------------------------------------------------------------
// ① THE BROADCAST HAPPENS EXACTLY ONCE
// ---------------------------------------------------------------------------

test('the recovery is announced once - even with no participant at all', async (t) => {
  const dir = tempDir(t, 'once')
  const host = fakeCtx()
  const bus = createRecoveryBus({ ctx: host.ctx, stateDir: dir })

  const result = await bus.broadcast(recoveryPayload({
    bootId: 'boot-1',
    generation: 3,
    at: 1_000,
    interruptedSessions: ['sess-a'],
    recoveredSessions: ['sess-a'],
  }))

  assert.equal(host.events.length, 1, 'the event was emitted exactly once')
  assert.equal(host.events[0].event, RECOVERED_EVENT)
  assert.equal(host.events[0].payload.bootId, 'boot-1')
  assert.equal(host.events[0].payload.generation, 3)
  assert.deepEqual(host.events[0].payload.interruptedSessions, ['sess-a'])
  assert.deepEqual(host.events[0].payload.recoveredSessions, ['sess-a'])
  assert.equal(result.emitted, true)
})

test('the announcement happens even when there was nothing to recover', async (t) => {
  const dir = tempDir(t, 'empty')
  const host = fakeCtx()
  const bus = createRecoveryBus({ ctx: host.ctx, stateDir: dir })

  await bus.broadcast(recoveryPayload({ bootId: 'boot-2', generation: 1, at: 2_000 }))

  assert.equal(host.events.length, 1, 'the event was emitted')
  assert.deepEqual(host.events[0].payload.interruptedSessions, [], 'with nothing interrupted')
  assert.deepEqual(host.events[0].payload.recoveredSessions, [], 'and nothing recovered')
})

test('the payload always has the five fields of the contract', () => {
  const payload = recoveryPayload({ bootId: 'b', generation: 2 })
  assert.deepEqual(Object.keys(payload).sort(), [
    'at',
    'bootId',
    'generation',
    'interruptedSessions',
    'recoveredSessions',
  ])
})

// ---------------------------------------------------------------------------
// ② A PARTICIPANT THAT THROWS IS A WARNING
// ---------------------------------------------------------------------------

test('a participant that throws does not break the recovery and is recorded', async (t) => {
  const dir = tempDir(t, 'throws')
  const host = fakeCtx()
  const warnings = []
  const bus = createRecoveryBus({
    ctx: host.ctx,
    stateDir: dir,
    // THE SWITCH IS ON: the participants are called.
    enabled: true,
    log: { info() {}, warn: (...args) => warnings.push(args.join(' ')) },
  })
  bus.service.registerParticipant({
    name: 'broken',
    order: 0,
    recover() {
      throw new Error('the participant could not restore its state')
    },
  })

  const result = await bus.broadcast(recoveryPayload({ bootId: 'boot-3', generation: 1, at: 3_000 }))

  assert.equal(host.events.length, 1, 'the broadcast still happened')
  assert.equal(result.failures.length, 1, 'the failure was recorded')
  assert.equal(result.failures[0].name, 'broken')
  assert.match(result.failures[0].error, /could not restore its state/)
  assert.ok(warnings.some((line) => /broken/.test(line)), 'and it was warned about')

  // THE RECORD ON THE DISK.
  const file = path.join(dir, LAST_RECOVERY_FILE)
  assert.ok(fs.existsSync(file), 'the record was written')
  const record = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(record.failures.length, 1, 'the record carries the failure')
  assert.equal(record.failures[0].name, 'broken')
  assert.equal(record.bootId, 'boot-3')
})

test('a participant that throws does not stop the other participants', async (t) => {
  const dir = tempDir(t, 'after-throw')
  const host = fakeCtx()
  const bus = createRecoveryBus({ ctx: host.ctx, stateDir: dir, enabled: true })
  const called = []
  bus.service.registerParticipant({
    name: 'broken',
    order: 0,
    recover() {
      called.push('broken')
      throw new Error('boom')
    },
  })
  bus.service.registerParticipant({
    name: 'good',
    order: 1,
    recover() {
      called.push('good')
    },
  })

  await bus.broadcast(recoveryPayload({ bootId: 'boot-4' }))

  assert.deepEqual(called, ['broken', 'good'], 'the good participant still ran')
})

test('a participant without a `recover` function is refused, not thrown at', (t) => {
  const dir = tempDir(t, 'refused')
  const host = fakeCtx()
  const warnings = []
  const bus = createRecoveryBus({
    ctx: host.ctx,
    stateDir: dir,
    log: { info() {}, warn: (...args) => warnings.push(args.join(' ')) },
  })
  const result = bus.service.registerParticipant({ name: 'broken' })
  assert.equal(result, null, 'the participant was refused')
  assert.equal(bus.participants().length, 0, 'and it is not in the list')
  assert.ok(warnings.length > 0, 'and it was warned about')
})

// ---------------------------------------------------------------------------
// ③ THE ORDER IS THE ORDER
// ---------------------------------------------------------------------------

test('the participants are called in their order - lower first', async (t) => {
  const dir = tempDir(t, 'order')
  const host = fakeCtx()
  const bus = createRecoveryBus({ ctx: host.ctx, stateDir: dir, enabled: true })
  const called = []
  const register = (name, order) => bus.service.registerParticipant({
    name,
    order,
    recover() {
      called.push(name)
    },
  })
  register('third', 20)
  register('first', 1)
  register('second', 10)

  await bus.broadcast(recoveryPayload({ bootId: 'boot-5' }))

  assert.deepEqual(called, ['first', 'second', 'third'], 'the order decided the call order')
})

test('two participants with the same order keep the order they registered in', () => {
  const ordered = participantsInOrder([
    { name: 'a', order: 0 },
    { name: 'b', order: 0 },
    { name: 'c', order: -1 },
  ])
  assert.deepEqual(ordered.map((entry) => entry.name), ['c', 'a', 'b'])
})

// ---------------------------------------------------------------------------
// ④ THE SWITCH SAYS WHETHER THE PARTICIPANTS ARE CALLED - AND NOTHING ELSE
// ---------------------------------------------------------------------------

test('the switch is off: the broadcast happens and the service exists, but nobody is called', async (t) => {
  const dir = tempDir(t, 'switch-off')
  const host = fakeCtx()
  const bus = createRecoveryBus({ ctx: host.ctx, stateDir: dir, enabled: false })
  let called = 0
  bus.service.registerParticipant({
    name: 'waiting',
    order: 0,
    recover() {
      called += 1
    },
  })

  const result = await bus.broadcast(recoveryPayload({ bootId: 'boot-6' }))

  assert.equal(host.events.length, 1, 'the broadcast still happened')
  assert.equal(called, 0, 'the participant was not called')
  assert.equal(bus.participants().length, 1, 'but it IS registered - it is ready for the switch')
  assert.equal(result.failures.length, 0)
  const record = JSON.parse(fs.readFileSync(path.join(dir, LAST_RECOVERY_FILE), 'utf8'))
  assert.equal(record.participantsEnabled, false, 'the record says the switch was off')
})

test('the switch is on: the participants are called', async (t) => {
  const dir = tempDir(t, 'switch-on')
  const host = fakeCtx()
  const bus = createRecoveryBus({ ctx: host.ctx, stateDir: dir, enabled: true })
  const called = []
  bus.service.registerParticipant({
    name: 'ready',
    order: 0,
    recover(payload) {
      called.push(payload.bootId)
    },
  })

  await bus.broadcast(recoveryPayload({ bootId: 'boot-7' }))

  assert.deepEqual(called, ['boot-7'], 'the participant was called with the payload')
})

test('the switch is read at broadcast time, not at registration time', async (t) => {
  const dir = tempDir(t, 'switch-late')
  const host = fakeCtx()
  let enabled = false
  const bus = createRecoveryBus({ ctx: host.ctx, stateDir: dir, enabled: () => enabled })
  let called = 0
  bus.service.registerParticipant({
    name: 'ready',
    order: 0,
    recover() {
      called += 1
    },
  })

  await bus.broadcast(recoveryPayload({ bootId: 'boot-8' }))
  assert.equal(called, 0, 'the switch was off')

  enabled = true
  await bus.broadcast(recoveryPayload({ bootId: 'boot-9' }))
  assert.equal(called, 1, 'and the switch was on for the next broadcast')
})

// ---------------------------------------------------------------------------
// ⑤ THE SERVICE
// ---------------------------------------------------------------------------

test('the service has exactly one method: `registerParticipant`', () => {
  const bus = createRecoveryBus({ ctx: fakeCtx().ctx, stateDir: '' })
  assert.deepEqual(Object.keys(bus.service), ['registerParticipant'])
  assert.equal(RECOVERY_SERVICE, 'continuumRecovery')
  assert.equal(RECOVERED_EVENT, 'continuum/recovered')
})

test('a listener that throws does not break the broadcast', async (t) => {
  const dir = tempDir(t, 'listener-throws')
  const events = []
  const ctx = {
    emit(event, payload) {
      events.push(payload)
      throw new Error('the listener exploded')
    },
  }
  const warnings = []
  const bus = createRecoveryBus({
    ctx,
    stateDir: dir,
    log: { info() {}, warn: (...args) => warnings.push(args.join(' ')) },
  })

  const result = await bus.broadcast(recoveryPayload({ bootId: 'boot-10' }))

  assert.equal(events.length, 1, 'the event was emitted')
  assert.equal(result.emitted, false, 'and the bus says the broadcast did not go through')
  assert.ok(warnings.some((line) => /listener/.test(line)), 'and it was warned about')
})

// ---------------------------------------------------------------------------
// ⑥ WHICH SESSIONS ARE "RECOVERED" (one rule, one place)
// ---------------------------------------------------------------------------

test('the recovered sessions are the ones that really came back', () => {
  const results = [
    { sessionId: 'a', action: 'resume-via-prompt' },
    { sessionId: 'b', action: 'goal-stopped' },
    { sessionId: 'c', action: 'resume-disarmed-goal' },
    { sessionId: 'd', action: 'prompt-failed' },
    { sessionId: 'e', action: 'rearm-goal' },
    { sessionId: 'f', action: 'nothing' },
  ]
  assert.deepEqual(recoveredSessionIdsOf(results), ['a', 'c', 'e'])
  assert.deepEqual(recoveredSessionIdsOf(null), [])
  assert.equal(isRecoveredAction('resume-via-prompt'), true)
  assert.equal(isRecoveredAction('goal-stopped'), false)
  assert.equal(isRecoveredAction(''), false)
  assert.equal(isRecoveredAction(null), false)
})

// ---------------------------------------------------------------------------
// ⑦ THROUGH THE REAL PLUGIN
// ---------------------------------------------------------------------------

/**
 * A fake Cordis context that keeps what the plugin publishes and what it
 * broadcasts.
 *
 * @returns {{ ctx: object, tools: object[], timeouts: object[], events: object[], provided: object }}
 */
function pluginContext() {
  const tools = []
  const timeouts = []
  const events = []
  const provided = {}
  const ctx = {
    logger: Object.assign(() => undefined, { info: () => undefined, warn: () => undefined, error: () => undefined }),
    fiber: { state: 2 },
    agents: {
      list: () => [],
      roots: () => [],
      get: () => undefined,
    },
    goals: { get: () => undefined, resume: () => undefined, pause: () => undefined, block: () => undefined },
    tools: {
      register: (definition) => {
        tools.push(definition)
        return () => {}
      },
      guard: () => () => {},
    },
    get: () => undefined,
    on: () => () => {},
    effect: (fn) => {
      const disposer = fn()
      return () => {
        if (typeof disposer === 'function') disposer()
      }
    },
    interval: () => () => {},
    timeout: (fn, ms) => {
      timeouts.push({ fn, ms })
      return () => {}
    },
    // THE SERVICE REGISTRATION: the plugin publishes `continuumRecovery` here.
    provide: (name, value) => {
      provided[name] = value
      return () => {}
    },
    emit: (event, payload) => {
      events.push({ event, payload })
    },
  }
  return { ctx, tools, timeouts, events, provided }
}

/** Let the pending promises settle. */
const settle = () => new Promise((resolve) => {
  setTimeout(resolve, 30)
})

test('the real plugin publishes the service and announces the recovery once', async (t) => {
  const dir = tempDir(t, 'plugin')
  const stateFile = path.join(dir, 'state.json')
  const profile = path.join(dir, 'profile')
  fs.mkdirSync(profile, { recursive: true })
  const previousProfile = process.env.DSH_PROFILE_DIR
  process.env.DSH_PROFILE_DIR = profile
  t.after(() => {
    if (previousProfile === undefined) delete process.env.DSH_PROFILE_DIR
    else process.env.DSH_PROFILE_DIR = previousProfile
  })

  const host = pluginContext()
  const { apply } = await import('../index.js')
  apply(host.ctx, {
    restartMode: 'command',
    restartCommand: 'echo restart',
    rollbackTimeoutMs: 1000,
    stateFile,
    recoveryDelayMs: 0,
    enabled: true,
    resumeOnBoot: true,
    maxSessions: 4,
  })

  // ① THE SERVICE IS PUBLISHED - the name and the shape are the contract.
  assert.ok(host.provided[RECOVERY_SERVICE], 'the recovery service is published')
  assert.deepEqual(Object.keys(host.provided[RECOVERY_SERVICE]), ['registerParticipant'])

  // ② THE BOOT RECOVERY PASS IS SCHEDULED - fire it.
  const boot = host.timeouts.find((entry) => typeof entry.fn === 'function')
  assert.ok(boot, 'the boot recovery pass must be scheduled')
  boot.fn()
  await settle()

  // ③ THE ANNOUNCEMENT HAPPENED - exactly once.
  const announcements = host.events.filter((entry) => entry.event === RECOVERED_EVENT)
  assert.equal(announcements.length, 1, 'the recovery was announced exactly once')
  assert.equal(announcements[0].payload.bootId !== '', true, 'the announcement names the boot')
  assert.deepEqual(announcements[0].payload.interruptedSessions, [], 'nothing was interrupted')
  assert.deepEqual(announcements[0].payload.recoveredSessions, [], 'and nothing was recovered')

  // ④ THE RECORD IS ON THE DISK.
  const recordFile = path.join(dir, LAST_RECOVERY_FILE)
  assert.ok(fs.existsSync(recordFile), 'the record of the recovery was written')
  const record = JSON.parse(fs.readFileSync(recordFile, 'utf8'))
  assert.equal(record.emitted, true)
  assert.deepEqual(record.failures, [])
})

test('a participant that throws leaves the boot verdict ok', async (t) => {
  const dir = tempDir(t, 'plugin-throws')
  const stateFile = path.join(dir, 'state.json')
  const profile = path.join(dir, 'profile')
  fs.mkdirSync(profile, { recursive: true })
  const previousProfile = process.env.DSH_PROFILE_DIR
  process.env.DSH_PROFILE_DIR = profile
  t.after(() => {
    if (previousProfile === undefined) delete process.env.DSH_PROFILE_DIR
    else process.env.DSH_PROFILE_DIR = previousProfile
  })

  const host = pluginContext()
  const { apply } = await import('../index.js')
  const runtime = apply(host.ctx, {
    restartMode: 'command',
    restartCommand: 'echo restart',
    rollbackTimeoutMs: 1000,
    stateFile,
    recoveryDelayMs: 0,
    enabled: true,
    resumeOnBoot: true,
    maxSessions: 4,
    // THE SWITCH IS ON: the participants are called.
    recoveryParticipants: { enabled: true },
  })

  // THE PARTICIPANT REGISTERS ITSELF - through the published service.
  const service = host.provided[RECOVERY_SERVICE]
  assert.ok(service, 'the service is published')
  service.registerParticipant({
    name: 'broken',
    order: 0,
    recover() {
      throw new Error('the participant could not restore its state')
    },
  })

  const boot = host.timeouts.find((entry) => typeof entry.fn === 'function')
  assert.ok(boot, 'the boot recovery pass must be scheduled')
  boot.fn()
  await settle()

  // ① THE BOOT VERDICT IS STILL OK.
  assert.equal(runtime.recovery.ran, true, 'the recovery ran')
  assert.equal(runtime.recovery.ok, true, 'and it is ok - a participant that throws does not change that')
  // ② THE FAILURE WAS RECORDED.
  const record = JSON.parse(fs.readFileSync(path.join(dir, LAST_RECOVERY_FILE), 'utf8'))
  assert.equal(record.failures.length, 1, 'the failure was recorded')
  assert.equal(record.failures[0].name, 'broken')
  // ③ THE ANNOUNCEMENT STILL HAPPENED.
  const announcements = host.events.filter((entry) => entry.event === RECOVERED_EVENT)
  assert.equal(announcements.length, 1, 'the recovery was announced')
})
