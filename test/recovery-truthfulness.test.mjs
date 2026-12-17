/**
 * WHAT THE SECOND REAL BOOT TAUGHT US (2026-12-13, t26).
 *
 * THREE GAPS, all of the shape "the mechanism exists and the record does not
 * show it".
 *
 *   F1 `participants.registered: []` on a real boot — the built-in participant
 *      was not in the roster, and the placeholder that was supposed to appear on
 *      a failed registration was not there either. Whatever the order of "the
 *      plugin finished loading" and "the first announcement happened" was, the
 *      roster must be complete BY THE TIME anybody reads it.
 *   F2 `restartHandover: null` at the boot, so the guard protecting the entries
 *      of the sessions the restart had woken was disarmed, and they were deleted
 *      again. The boot must decide with the record AS IT WAS WHEN IT STARTED.
 *   F3 the continuation message went out and `recoveredSessions: []` said
 *      nothing happened: the ordinary success action is `prompt-continuation`,
 *      which the old rule did not count as "recovered".
 *
 * ESM only, Node builtins only.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  createRecoveryBus,
  isRecoveredAction,
  recoveredSessionIdsOf,
} from '../lib/recovery-bus.js'
import {
  createEmptyState,
  markIdle,
  markRunning,
  rememberRestartHandover,
  requestRestart,
  snapshotBootHandover,
} from '../lib/checkpoint.js'

const payload = { bootId: 'boot-1', generation: 1, at: Date.now(), interruptedSessions: [], recoveredSessions: [] }

function tempBus(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ar-t26-'))
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {}
  })
  const bus = createRecoveryBus({ ctx: null, log: { info() {}, warn() {} }, stateDir: dir, ...options })
  const record = () => JSON.parse(fs.readFileSync(path.join(dir, 'last-recovery.json'), 'utf8'))
  return { bus, record }
}

// ---------------------------------------------------------------------------
// F1 — THE ROSTER IS COMPLETE WHEN IT IS READ
// ---------------------------------------------------------------------------

test('F1: a registration made only through the prepare hook still lands', async (t) => {
  let calls = 0
  // THE FIELD SHAPE: nothing was registered when `apply()` returned; the roster
  // is completed by the bus's own prepare hook, right before it is read.
  const { bus, record } = tempBus(t, {
    enabled: false,
    prepare: ({ register }) => {
      register({ name: 'agent-teams', order: 1000, always: true, recover: async () => { calls += 1 } }, 'lazy')
    },
  })

  await bus.broadcast(payload)

  assert.equal(calls, 1, 'the participant registered by the hook is called')
  const written = record()
  assert.deepEqual(written.called.map((entry) => entry.name), ['agent-teams'])
  // AND THE RECORD SAYS WHICH PATH REGISTERED IT.
  assert.equal(written.participants.registered.length, 1)
  assert.equal(written.participants.registered[0].via, 'lazy')
})

test('F1: registering the same name twice is idempotent, not two calls', async (t) => {
  let calls = 0
  const spec = { name: 'agent-teams', order: 1000, always: true, recover: async () => { calls += 1 } }
  const { bus, record } = tempBus(t, { enabled: false, prepare: ({ register }) => register(spec, 'lazy') })
  bus.service.registerParticipant(spec, 'boot')

  await bus.broadcast(payload)

  assert.equal(calls, 1, 'one participant, one call')
  assert.equal(record().participants.registered.length, 1, 'and one line in the roster')
  assert.equal(record().participants.registered[0].via, 'boot', 'the first path is the one recorded')
})

test('F1: a prepare hook that throws is on the record and does not stop the broadcast', async (t) => {
  const { bus, record } = tempBus(t, {
    enabled: true,
    prepare: () => {
      throw new Error('the plugin is not ready')
    },
  })
  await bus.broadcast(payload)
  const written = record()
  assert.ok(written.participants, 'the record is still written')
  assert.ok(
    written.participants.registered.some((row) => row.via === 'prepare-threw' && /not ready/.test(row.error)),
    `the failure is explained: ${JSON.stringify(written.participants.registered)}`,
  )
})

// ---------------------------------------------------------------------------
// F2 — THE BOOT DECIDES WITH THE RECORD IT STARTED WITH
// ---------------------------------------------------------------------------

test('F2: clearing the live handover mid-boot cannot disarm the guard', () => {
  const now = Date.now()
  const state = createEmptyState(now)
  requestRestart(state, { reason: 'I asked for this', bySessionId: 'session-requester', now })
  rememberRestartHandover(state, now)

  // THE BOOT STARTS: the snapshot is taken.
  snapshotBootHandover(state, now)
  // ...AND THEN THE BOOT SETTLES THE REQUEST, which clears the live record —
  // exactly the order that deleted the entry on the real machine.
  state.restart = null
  delete state.restartHandover

  markRunning(state, { sessionId: 'session-requester', reason: 'turn', now: now + 10 })
  const entry = state.sessions['session-requester']
  entry.pendingResume = false
  entry.interrupted = false
  markIdle(state, 'session-requester', { now: now + 20 })

  assert.ok(state.sessions['session-requester'], 'the entry of the session the restart woke is still there')
})

test('F2: with no snapshot the live record is still the answer (a plugin without a boot pass)', () => {
  const now = Date.now()
  const state = createEmptyState(now)
  requestRestart(state, { reason: 'I asked for this', bySessionId: 'session-requester', now })
  rememberRestartHandover(state, now)
  state.restart = null
  markRunning(state, { sessionId: 'session-requester', reason: 'turn', now: now + 10 })
  state.sessions['session-requester'].pendingResume = false
  markIdle(state, 'session-requester', { now: now + 20 })
  assert.ok(state.sessions['session-requester'])
})

// ---------------------------------------------------------------------------
// F3 — A MESSAGE SENT IS A RECOVERY RECORDED
// ---------------------------------------------------------------------------

test('F3: the ordinary success action counts as recovered', () => {
  assert.equal(isRecoveredAction('prompt-continuation'), true, 'the continuation message went out')
  assert.equal(isRecoveredAction('already-live'), true, 'the host had already woken it')
  assert.equal(isRecoveredAction('rearm-goal'), true)
  assert.equal(isRecoveredAction('resume-via-prompt'), true)
  // THE MESSAGE WENT OUT, ONLY goals.get() DID NOT ANSWER (t58, F10): the followup
  // was accepted; the action name must not hide that from recoveredSessions.
  assert.equal(isRecoveredAction('goal-lookup-failed'), true, 'the continuation message was sent even though the goal lookup failed')
  // AND THE ONES THAT MEAN "NOTHING HAPPENED" STILL DO NOT.
  assert.equal(isRecoveredAction('nothing'), false)
  assert.equal(isRecoveredAction('goal-stopped'), false)
  assert.equal(isRecoveredAction('agent-not-live'), false)
  assert.equal(isRecoveredAction('not-attempted'), false)
  assert.equal(isRecoveredAction('prompt-failed'), false, 'the message was NOT accepted')
  assert.equal(isRecoveredAction('goal-rearm-failed'), false)

  const ids = recoveredSessionIdsOf([
    { sessionId: 'session-a', action: 'prompt-continuation' },
    { sessionId: 'session-b', action: 'already-live' },
    { sessionId: 'session-c', action: 'nothing' },
  ])
  assert.deepEqual(ids, ['session-a', 'session-b'], 'exactly the sessions that were woken')
})


test('F10 t58: recoveredSessionIdsOf counts a goal-lookup-failed session (message sent) and still drops a prompt-failed one', () => {
  const ids = recoveredSessionIdsOf([
    { sessionId: 'session-g', action: 'goal-lookup-failed' },
    { sessionId: 'session-f', action: 'prompt-failed' },
    { sessionId: 'session-h', action: 'already-live' },
  ])
  assert.deepEqual(ids, ['session-g', 'session-h'])
})
