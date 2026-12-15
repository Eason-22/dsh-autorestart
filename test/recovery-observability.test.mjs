/**
 * WHAT THE REAL RESTART TAUGHT US (2026-12-13, t24).
 *
 * TWO GAPS, both of the same shape: the mechanism existed and nothing said
 * whether it ran.
 *
 *   A. `last-recovery.json` said `participantsEnabled: false, called: []` — and
 *      the built-in AgentTeams participant, which carries `always: true` and is
 *      therefore NOT subject to that switch, was nowhere in the record. Was it
 *      never registered, or did the switch hide it? The file could not say.
 *   B. The requester `session-89e492c7…` was woken (its continuation message
 *      carried this plugin's wording) but it was not in `recoveredSessions`, had
 *      no `lastRecoveryAction`, and its entry was GONE from `state.sessions`
 *      afterwards. A session can be woken by somebody else; it cannot simply
 *      disappear from the accounting.
 *
 * ESM only, Node builtins only.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { createRecoveryBus } from '../lib/recovery-bus.js'
import {
  createEmptyState,
  markIdle,
  markRunning,
  rememberRestartHandover,
  requestRestart,
  RESTART_REQUESTER_KEEP_MS,
} from '../lib/checkpoint.js'

/** A bus in a temporary state directory. */
function tempBus(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ar-t24-'))
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {}
  })
  const bus = createRecoveryBus({
    ctx: null,
    log: { info() {}, warn() {} },
    stateDir: dir,
    ...options,
  })
  const record = () => JSON.parse(fs.readFileSync(path.join(dir, 'last-recovery.json'), 'utf8'))
  return { bus, dir, record }
}

const payload = { bootId: 'boot-1', generation: 9, at: Date.now(), interruptedSessions: [], recoveredSessions: [] }

// ---------------------------------------------------------------------------
// ③ A PARTICIPANT THAT CARRIES `always` IS CALLED WITH THE SWITCH OFF
// ---------------------------------------------------------------------------

test('③ an `always` participant is called even when participantsEnabled is false', async (t) => {
  const { bus, record } = tempBus(t, { enabled: false })
  let calls = 0
  bus.service.registerParticipant({
    name: 'agent-teams',
    order: 1000,
    always: true,
    recover: async () => {
      calls += 1
      return { teamsConsidered: 2, resumed: 1, skipped: 1, excludedHalted: 0, excludedStaged: 0 }
    },
  })

  await bus.broadcast(payload)

  assert.equal(calls, 1, 'the built-in participant runs on its own condition')
  const written = record()
  assert.equal(written.participantsEnabled, false, 'the switch really is off')
  assert.deepEqual(written.called.map((entry) => entry.name), ['agent-teams'], 'and the record says it ran')
  assert.equal(written.called[0].ok, true)
  assert.equal(written.called[0].detail.teamsConsidered, 2, 'with the真 numbers')
})

test('③ a participant WITHOUT `always` is still gated by the switch', async (t) => {
  const { bus } = tempBus(t, { enabled: false })
  let calls = 0
  bus.service.registerParticipant({ name: 'stranger', order: 1, recover: async () => { calls += 1 } })
  await bus.broadcast(payload)
  assert.equal(calls, 0, 'a third-party participant is not called behind the switch')
})

// ---------------------------------------------------------------------------
// ④ AN EMPTY / FAILED ROSTER IS NOT SILENT
// ---------------------------------------------------------------------------

test('④ a broadcast with NO participant writes a readable warning', async (t) => {
  const { bus, record } = tempBus(t, { enabled: true })
  await bus.broadcast(payload)
  const written = record()
  assert.deepEqual(written.participants.registered, [], 'the roster is in the record')
  assert.equal(written.participants.calledCount, 0)
  assert.match(written.participants.warning, /no recovery participant was registered/)
})

test('④ a refused registration is on the record', async (t) => {
  const { bus, record } = tempBus(t, { enabled: true })
  const refused = bus.service.registerParticipant({ name: 'broken' })
  assert.equal(refused, null, 'a participant without recover is refused')
  await bus.broadcast(payload)
  const written = record()
  assert.equal(written.participants.registered.length, 1)
  assert.match(written.participants.registered[0].error, /no recover function/)
})

test('④ a switch that hides a registered participant says so', async (t) => {
  const { bus, record } = tempBus(t, { enabled: false })
  bus.service.registerParticipant({ name: 'stranger', order: 1, recover: async () => {} })
  await bus.broadcast(payload)
  const written = record()
  assert.equal(written.participants.calledCount, 0)
  assert.match(written.participants.warning, /none was called/)
})

// ---------------------------------------------------------------------------
// ② A WOKEN REQUESTER KEEPS ITS ENTRY
// ---------------------------------------------------------------------------

test('② the entry of a requester is not deleted by the housekeeping in the same boot', () => {
  const now = Date.now()
  const state = createEmptyState(now)
  requestRestart(state, { reason: 'I asked for this', bySessionId: 'session-requester', now })
  rememberRestartHandover(state, now)
  // THE BOOT CONSUMED THE CYCLE (that is the field shape): only the handover
  // is left, so the keep can only come from it.
  state.restart = null
  // THE RECOVERY WOKE IT: pending is cleared, the turn is running then idle.
  const entry = state.sessions['session-requester']
  entry.pendingResume = false
  entry.interrupted = false
  markRunning(state, { sessionId: 'session-requester', reason: 'turn', now: now + 10 })
  markIdle(state, 'session-requester', { now: now + 20 })

  assert.ok(state.sessions['session-requester'], 'the requester is still in the state after the boot')
})

test('② but an OLD request does not keep an entry for ever', () => {
  const now = Date.now()
  const state = createEmptyState(now)
  // A handover from LONG ago: the bound in `markIdle` must still let housekeeping run.
  state.restartHandover = { requestedAt: now - RESTART_REQUESTER_KEEP_MS - 60_000, requesters: ['session-old'], bySessionId: 'session-old', at: now }
  state.sessions['session-old'] = {
    sessionId: 'session-old', running: false, pendingResume: false, reasons: [], updatedAt: now,
    lastResumeAt: null, lastResumeError: null, interrupted: false, interruptedAt: null,
  }
  markIdle(state, 'session-old', { now })

  assert.equal(state.sessions['session-old'], undefined, 'an expired request no longer protects the entry')
})
