/**
 * A TAKEOVER BELONGS TO THE RESTART THAT SAW IT (bug, 2026-12-03).
 *
 * Real incident: a goal record carried a takeover of cycle 1095; a later
 * request (cycle 1104) found the goal's revision grown by a normal
 * `goal_lifecycle` auto-sync — not by a human. The stale takeover made every
 * poll skip the disarm, and the restart waited for the goal for hours.
 *
 * Also pinned here: a goal whose `activation` is MISSING counts as armed when
 * deciding to disarm (the same rule `isGoalRunning` follows), because a
 * projection that omits the field must not disable the disarm path silently.
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { isGoalTakenBackByUser, markGoalTookBack, markIdle, markRunning, recoverableSessions } from '../lib/checkpoint.js'
import { GOAL_BLOCK_REASONS, selectGoalDisarms } from '../lib/lifecycle.js'

/** A disarm record with the facts that decide a takeover. */
const record = (over = {}) => ({
  goalId: 'goal-1',
  disarmedAt: 100,
  resumedAt: null,
  reason: 'restart-blocking',
  cycle: 1095,
  goalRevision: 18,
  tookBackAt: null,
  ...over,
})

/** An armed goal with budget left, as the live service reports it. */
const armed = (over = {}) => ({
  id: 'goal-1',
  revision: 28,
  phase: 'active',
  activation: 'armed',
  roundsStarted: 65,
  maxGoalRounds: 256,
  ...over,
})

test('a takeover of an OLD cycle no longer silences the disarms of the next cycle', () => {
  const old = record({ tookBackAt: 500, tookBackCycle: 1095 })
  assert.equal(isGoalTakenBackByUser(old, armed(), { cycle: 1104 }), false)
})

test('a takeover of the CURRENT cycle still belongs to the user', () => {
  const current = record({ tookBackAt: 500, tookBackCycle: 1104 })
  assert.equal(isGoalTakenBackByUser(current, armed(), { cycle: 1104 }), true)
})

test('a legacy record without tookBackCycle falls back to the disarm cycle', () => {
  const legacy = record({ tookBackAt: 500 })
  assert.equal(isGoalTakenBackByUser(legacy, armed(), { cycle: 1104 }), false)
})

test('a newer revision inside the same cycle still looks like a takeover', () => {
  const sameCycle = record({ cycle: 1104 })
  assert.equal(isGoalTakenBackByUser(sameCycle, armed(), { cycle: 1104 }), true)
})

test('a goal the plugin gave back itself is not a takeover', () => {
  const resumed = record({ cycle: 1104, resumedAt: 400 })
  assert.equal(isGoalTakenBackByUser(resumed, armed(), { cycle: 1104 }), false)
})

test('without a cycle argument the old behaviour is kept', () => {
  const old = record({ tookBackAt: 500, tookBackCycle: 1095 })
  assert.equal(isGoalTakenBackByUser(old, armed()), true)
})

test('a goal whose activation is missing counts as armed when disarming', () => {
  const goals = { s1: armed({ activation: undefined }) }
  const { disarms, reported } = selectGoalDisarms([{ sessionId: 's1' }], { getGoal: (id) => goals[id] })
  assert.equal(disarms.length, 1)
  assert.equal(disarms[0].sessionId, 's1')
  assert.deepEqual(reported, [])
})

test('an explicitly disarmed goal is still reported, never disarmed', () => {
  const goals = { s1: armed({ activation: 'disarmed' }) }
  const { disarms, reported } = selectGoalDisarms([{ sessionId: 's1' }], { getGoal: (id) => goals[id] })
  assert.equal(disarms.length, 0)
  assert.equal(reported[0].reason, GOAL_BLOCK_REASONS.DISARMED)
})

test('markGoalTookBack records the cycle of the takeover', () => {
  const state = {
    disarmedGoals: {
      'session-a': record({ cycle: 1104, goalRevision: 28 }),
    },
    updatedAt: 0,
  }
  markGoalTookBack(state, 'session-a', { at: 900, cycle: 1104 })
  assert.equal(state.disarmedGoals['session-a'].tookBackAt, 900)
  assert.equal(state.disarmedGoals['session-a'].tookBackCycle, 1104)
})

test('markGoalTookBack leaves the takeover scope untouched when no cycle is given', () => {
  const state = {
    disarmedGoals: {
      'session-a': record({ cycle: 1104, tookBackAt: 700, tookBackCycle: 1104 }),
    },
    updatedAt: 0,
  }
  markGoalTookBack(state, 'session-a', { at: 900 })
  assert.equal(state.disarmedGoals['session-a'].tookBackCycle, 1104)
})

/* ------------------------------------------------------------------ *
 * THE FOUR CASES OF THE RESTART POLICY (user decision, 2026-12-03).
 * ------------------------------------------------------------------ */

test('case 1: a requester without a goal keeps its record and is recovered', () => {
  const state = {
    sessions: {},
    restart: { generation: 7, requestedAt: 1000, requesters: [{ sessionId: 'session-a' }] },
    updatedAt: 0,
  }
  markRunning(state, { sessionId: 'session-a', now: 2000 })
  markIdle(state, 'session-a', { now: 3000 })
  assert.equal(state.sessions['session-a'].pendingResume, true, 'the requester stays marked for recovery')
  const recoverable = recoverableSessions(state, { now: 3000 })
  assert.equal(recoverable.length, 1)
  assert.equal(recoverable[0].sessionId, 'session-a')
})

test('case 4: a bystander without a goal is dropped when its turn ends', () => {
  const state = {
    sessions: {},
    restart: { generation: 7, requestedAt: 1000, requesters: [{ sessionId: 'session-a' }] },
    updatedAt: 0,
  }
  markRunning(state, { sessionId: 'session-b', now: 2000 })
  markIdle(state, 'session-b', { now: 3000 })
  assert.equal(state.sessions['session-b'], undefined, 'nothing to continue: the record is gone')
  assert.equal(recoverableSessions(state, { now: 3000 }).length, 0)
})

test('an OLD request does not keep its requester pending (age bound, locked goals stay locked)', () => {
  const state = {
    sessions: {},
    restart: { generation: 7, requestedAt: 1000, requesters: [{ sessionId: 'session-a' }] },
    updatedAt: 0,
  }
  markRunning(state, { sessionId: 'session-a', now: 2000 })
  markIdle(state, 'session-a', { now: 1000 + 9 * 24 * 60 * 60 * 1000 })
  assert.equal(state.sessions['session-a'], undefined, 'a request of nine days ago keeps nobody')
})
