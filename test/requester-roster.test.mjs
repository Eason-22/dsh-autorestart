/**
 * THE ROSTER AND THE WAKE-UP LIST ARE TWO QUESTIONS (2026-12-13, t21).
 *
 * THE FIELD REPORT (t18 audit, old tree vs new tree, same probe):
 *
 *   R1 — a session that asked for the restart with `resume: false` disappeared
 *        from `?state=1`'s `waiters` (old `["sess-a"]`, new `[]`), so it could
 *        not see the pill and could not click cancel.
 *   R2 — the same narrowing in `continuum_cancel_restart`'s refusal branch
 *        (`remainingRequesters` old 1, new 0).
 *   R3 — a cycle adopted from the hand-over record carried neither `requesters`
 *        nor `bySessionId`, which the new boot reads as "a cycle with an empty
 *        list" and therefore wakes NOBODY.
 *
 * WHAT THIS FILE PINS: "who registered for this restart" is a question about the
 * REQUEST (the roster), and "who will be woken" is a question about the BOOT
 * (`willBeResumed`). They are answered by different functions, and a fixture
 * where the two disagree is the whole point.
 *
 * ESM only, Node builtins only.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import {
  createEmptyState,
  cycleParticipants,
  requestRestart,
  willBeResumed,
} from '../lib/checkpoint.js'

/**
 * A cycle with ONE requester that explicitly asked NOT to be resumed.
 *
 * This is the fixture that separates the two readings: the roster has one entry,
 * and the wake-up list has none.
 */
function stateWithAnOptedOutRequester(now = Date.now()) {
  const state = createEmptyState(now)
  requestRestart(state, {
    reason: 'I want a restart, but do not bring me back',
    bySessionId: 'session-opted-out',
    resume: false,
    now,
  })
  return state
}

// ---------------------------------------------------------------------------
// R1 / R2 — THE ROSTER KEEPS THE OPTED-OUT REQUESTER
// ---------------------------------------------------------------------------

test('R1: the roster still names a requester that asked not to be woken', () => {
  const state = stateWithAnOptedOutRequester()

  const roster = cycleParticipants(state).map((item) => String(item.sessionId))
  assert.deepEqual(roster, ['session-opted-out'], 'the REQUEST is still there')

  // AND THE WAKE-UP LIST IS EMPTY - the two answers really do differ here.
  assert.equal(willBeResumed(state, 'session-opted-out'), false, 'it asked not to be woken')
})

test('R2: "how many requests are still standing" counts the roster', () => {
  const state = stateWithAnOptedOutRequester()
  // The number the tool reports is the roster's length - one, not zero.
  assert.equal(cycleParticipants(state).length, 1)
})

test('R1/R2: a whole cycle with two requesters counts two, opted out or not', () => {
  const now = Date.now()
  const state = createEmptyState(now)
  requestRestart(state, { reason: 'first', bySessionId: 'session-a', now })
  requestRestart(state, { reason: 'second', bySessionId: 'session-b', resume: false, now: now + 1 })

  const roster = cycleParticipants(state).map((item) => String(item.sessionId)).sort()
  assert.deepEqual(roster, ['session-a', 'session-b'], 'both requests are on the roster')
})

// ---------------------------------------------------------------------------
// R3 — AN ADOPTED CYCLE NAMES SOMEBODY
// ---------------------------------------------------------------------------

test('R3: a cycle adopted from the hand-over record names the session that asked', () => {
  // The shape `adoptQueuedRestart` now writes: `bySessionId` restored from the
  // record, so the boot reads it like any other single-requester cycle.
  const now = Date.now()
  const state = createEmptyState(now)
  state.restart = {
    requestedAt: now,
    attempt: 0,
    notBefore: 0,
    adopted: true,
    bySessionId: 'session-from-the-record',
  }

  const roster = cycleParticipants(state).map((item) => String(item.sessionId))
  assert.deepEqual(roster, ['session-from-the-record'], 'the adopted cycle is READABLE')
  assert.equal(willBeResumed(state, 'session-from-the-record'), true, 'and its requester is woken')
})

test('R3: an adopted cycle WITHOUT an identity is the bug this fixes', () => {
  // THE OLD SHAPE: no requesters, no bySessionId. This is what a boot cannot
  // read - kept here as the negative case so the fix cannot silently regress.
  const now = Date.now()
  const state = createEmptyState(now)
  state.restart = { requestedAt: now, attempt: 0, notBefore: 0, adopted: true }

  assert.deepEqual(cycleParticipants(state), [], 'an anonymous cycle names nobody')
  assert.equal(willBeResumed(state, 'session-anyone'), false, 'which is exactly why nobody was woken')
})
