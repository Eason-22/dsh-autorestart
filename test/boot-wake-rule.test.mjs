/**
 * WHO THE BOOT WAKES (2026-12-13, t17 — review T11-F1).
 *
 * THE FIELD REPORT THIS PINS. After the t11 restart `recoveredSessions: []`:
 * two conversations had been waiting for exactly that restart, and neither came
 * back. The checkpoint showed their entries without `pendingResume`, without a
 * resume attempt and without any recovery action - they had been marked as
 * bystanders of a cycle that had NOBODY on it.
 *
 * THE BUG. "Who is on the pending cycle?" and "who was working when the host
 * went away?" were answered by ONE expression, and the second lost:
 *
 *   - no restart record          → everybody (correct, old default);
 *   - a restart record with an EMPTY participant list → **nobody** (wrong).
 *
 * An emptied cycle is still an OBJECT, so "is there a cycle?" said yes while
 * "who is on it?" said nobody - and the boot turned every running session into
 * a bystander.
 *
 * ESM only, Node builtins only.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import {
  beginBoot,
  createEmptyState,
  cycleParticipants,
  markRunning,
  requestRestart,
  RESTART_BYSTANDER_REASON,
} from '../lib/checkpoint.js'

/** A state with one conversation that was working when the host went away. */
function withRunningSession(now = 1_000) {
  const state = createEmptyState(now)
  markRunning(state, { sessionId: 'session-a', reason: 'turn', now: now + 1 })
  return state
}

// ---------------------------------------------------------------------------
// ① NO CYCLE AT ALL (a crash / a plain restart): EVERYBODY COMES BACK
// ---------------------------------------------------------------------------

test('with no restart record at all, a running session is woken', () => {
  const state = withRunningSession()
  const boot = beginBoot(state, { pid: 4242, now: 2_000 })

  assert.equal(boot.isNewBoot, true)
  assert.equal(boot.bootWakeRule, 'no-cycle', 'the boot says which rule it used')
  assert.equal(state.sessions['session-a'].pendingResume, true, 'the session is queued for recovery')
  assert.equal(state.sessions['session-a'].interrupted, true, 'and recorded as interrupted')
})

// ---------------------------------------------------------------------------
// ② A CYCLE WITH NOBODY ON IT: THE SAME ANSWER (THIS IS THE REGRESSION)
// ---------------------------------------------------------------------------

test('an EMPTIED cycle does not turn the running sessions into bystanders', () => {
  // THE EXACT SHAPE OF THE FAILURE: the host was asked to restart, the cycle was
  // emptied (its requesters dropped), and then the host went away. The boot used
  // to answer "nobody is on the list, so nobody comes back".
  const state = withRunningSession()
  state.restart = {
    generation: 7,
    requestedAt: 1_500,
    reason: 'a restart was asked for',
    bySessionId: null,
    resume: true,
    attempt: 0,
    softWarned: false,
    failedAttempts: 0,
    notBefore: 0,
    // NOBODY: every requester was dropped (a child session, or a consumed list).
    requesters: [],
    parkGoals: true,
    skipBackup: false,
  }
  assert.deepEqual(cycleParticipants(state), [], 'the cycle really has nobody on it')

  const boot = beginBoot(state, { pid: 4242, now: 2_000 })

  assert.equal(boot.bootWakeRule, 'empty-cycle', 'the boot names the rule it used')
  assert.equal(
    state.sessions['session-a'].pendingResume,
    true,
    'the running session is still woken - "the list is empty" is not "you are a bystander"',
  )
})

// ---------------------------------------------------------------------------
// ③ A CYCLE WITH SOMEBODY ELSE ON IT: THE BYSTANDER RULE STILL BITES
// ---------------------------------------------------------------------------

test('a cycle that names another session leaves this one quiet, with a reason', () => {
  const state = withRunningSession()
  requestRestart(state, { reason: 'somebody else asked', bySessionId: 'session-other', now: 1_500 })

  const boot = beginBoot(state, { pid: 4242, now: 2_000 })

  assert.equal(boot.bootWakeRule, 'cycle')
  const entry = state.sessions['session-a']
  assert.equal(entry.pendingResume, false, 'it did not ask for this restart, so it is not woken')
  assert.equal(entry.interrupted, true, 'but it is recorded as interrupted')
  assert.ok(
    entry.reasons.includes(RESTART_BYSTANDER_REASON),
    `and the reason says why: ${JSON.stringify(entry.reasons)}`,
  )
  // THE REQUESTER ITSELF IS WOKEN.
  assert.equal(state.sessions['session-other'].pendingResume, true, 'the session that asked comes back')
})

test('the requester is woken even when its own turn was already over', () => {
  // ITS `running` FLAG IS NOT THE QUESTION: it asked for the restart, so the
  // cycle's list is what decides.
  const state = createEmptyState(1_000)
  requestRestart(state, { reason: 'I need a restart', bySessionId: 'session-a', now: 1_500 })
  state.sessions['session-a'].running = false

  beginBoot(state, { pid: 4242, now: 2_000 })

  assert.equal(state.sessions['session-a'].pendingResume, true, 'the registered requester is woken')
})

// ---------------------------------------------------------------------------
// ④ A CHILD SESSION IS STILL NEVER WOKEN
// ---------------------------------------------------------------------------

test('a delegated child is not woken, whatever the cycle says', () => {
  const state = withRunningSession()
  state.restart = {
    generation: 1,
    requestedAt: 1_500,
    reason: 'a child asked',
    bySessionId: 'session-child',
    resume: true,
    attempt: 0,
    softWarned: false,
    failedAttempts: 0,
    notBefore: 0,
    requesters: [{ sessionId: 'session-child', requestedAt: 1_500, reason: 'a child asked', resume: true }],
    parkGoals: true,
    skipBackup: false,
  }

  beginBoot(state, {
    pid: 4242,
    now: 2_000,
    // THE HOST SAYS WHO IT IS: a delegated child.
    resolveSession: (id) => (id === 'session-child' ? { origin: 'subagent', parentSession: 'session-a' } : null),
  })

  assert.ok(
    !state.sessions['session-child'] || state.sessions['session-child'].pendingResume !== true,
    'a child session is never queued for a resume the host would refuse',
  )
})
