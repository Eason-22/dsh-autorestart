/**
 * THE CYCLE SURVIVES THE HANDOVER (2026-12-13, t23 — review t19-F1, option ①).
 *
 * THE FIELD REPORT. After a restart nobody's goals came back, and the adoption
 * code was NOT the reason: t19 proved that `adoptDisarmedGoals` is identical in
 * the old and the new tree, including the early return
 *
 *     if (requestAt === null) return state
 *
 * What changed is that the boot no longer FINDS a cycle. The cycle is consumed
 * (by the boot's own settle, by a withdrawal, or because the restart really was
 * carried out), `restart` becomes null, and a boot with no cycle has nothing to
 * attribute the disarmed goals to.
 *
 * THE FIX IS THE HANDOVER, NOT THE EARLY RETURN. `restart = null` is the right
 * thing to persist — a second boot must not restart again — so the REQUEST is
 * written down under a name nothing clears: `state.restartHandover`, captured
 * on every persist that still sees a cycle.
 *
 * ESM only, Node builtins only.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  adoptDisarmedGoals,
  ADOPTION_SKIPPED_LIMIT,
  createEmptyState,
  readState,
  recordAdoptionSkipped,
  rememberRestartHandover,
  requestRestart,
  writeState,
} from '../lib/checkpoint.js'

const DISARM_REASON = 'restart-blocking'

/** A state where the plugin disarmed one session's goal for a restart. */
function stateWithADisarmedGoal(now) {
  const state = createEmptyState(now)
  state.sessions['session-a'] = {
    sessionId: 'session-a',
    running: false,
    pendingResume: false,
    reasons: [],
    goal: { goalId: 'goal-1', goalRevision: 3, phase: 'active', updatedAt: now },
    updatedAt: now,
    lastResumeAt: null,
    lastResumeError: null,
    interrupted: false,
    interruptedAt: null,
  }
  state.disarmedGoals = {
    'session-a': { goalId: 'goal-1', disarmedAt: now - 60_000, reason: DISARM_REASON },
  }
  return state
}

// ---------------------------------------------------------------------------
// ① THE HANDOVER: SHUT DOWN WITH A CYCLE, BOOT WITH IT STILL READABLE
// ---------------------------------------------------------------------------

test('the handover records the request while the cycle is still there', () => {
  const now = Date.now()
  const state = createEmptyState(now)
  requestRestart(state, { reason: 'I need a restart', bySessionId: 'session-a', now })

  rememberRestartHandover(state, now + 1)

  assert.equal(state.restartHandover.requestedAt, state.restart.requestedAt, 'the request time survives')
  assert.deepEqual(state.restartHandover.requesters, ['session-a'])
  assert.equal(state.restartHandover.bySessionId, 'session-a')
})

test('① a shutdown→boot handover still lets the boot re-arm the disarmed goal', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ar-handover-'))
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {}
  })
  const file = path.join(dir, 'state.json')
  const now = Date.now()
  const state = stateWithADisarmedGoal(now)
  requestRestart(state, { reason: 'I need a restart', bySessionId: 'session-a', now })

  // THE OLD INSTANCE PERSISTS WHILE THE CYCLE IS STILL ALIVE.
  writeState(file, state, now)
  // ...AND THEN THE CYCLE IS CONSUMED. This is the field shape: the boot reads a
  // file whose `restart` is null.
  const before = readState(file, now + 1)
  before.state.restart = null
  writeState(file, before.state, now + 1)
  const reloaded = readState(file, now + 2)

  assert.equal(reloaded.state.restart, null, 'the cycle itself is gone - a second boot must not restart again')
  assert.ok(reloaded.state.restartHandover, 'but the request is still readable')
  assert.equal(reloaded.state.restartHandover.requestedAt, now, 'with its original request time')

  // THE BOOT: the adoption names the request from the handover.
  adoptDisarmedGoals(reloaded.state, { now: now + 3 })

  assert.equal(
    reloaded.state.sessions['session-a'].pendingResume,
    true,
    'the goal disarmed by that restart is queued for recovery again',
  )
  // THE HANDOVER IS THE EVIDENCE THAT MATTERED: with it the goal comes back,
  // without it the boot has nothing to attribute the disarm to.
  assert.ok(reloaded.state.restartHandover.requestedAt, 'the request that did it is on the record')
})

test('② a boot with NO request still resurrects nothing (the pinned contract)', () => {
  const now = Date.now()
  const state = stateWithADisarmedGoal(now)
  // NO cycle, and NO handover: a plain crash. The old contract stays.
  adoptDisarmedGoals(state, { now: now + 1 })
  assert.notEqual(state.sessions['session-a'].pendingResume, true, 'nothing is attributed to a request that never existed')
})

// ---------------------------------------------------------------------------
// ③ THE REFUSAL IS ON THE RECORD (t19-F2)
// ---------------------------------------------------------------------------

test('③ an adoption refused because the goal is not resumable leaves a record', () => {
  const now = Date.now()
  const state = stateWithADisarmedGoal(now)
  // SOMEBODY ELSE ASKED, so the disarmed session is not already queued as the
  // requester and the refusal really goes through the adoption.
  requestRestart(state, { reason: 'I need a restart', bySessionId: 'session-other', now })
  // THE USER STOPPED THE GOAL: the phase says it must stay quiet.
  adoptDisarmedGoals(state, { now: now + 1, getGoal: () => ({ phase: 'paused', goalId: 'goal-1' }) })

  assert.notEqual(state.sessions['session-a'].pendingResume, true, 'a stopped goal is not given back')
  assert.equal(Array.isArray(state.adoptionSkipped), true, 'and the refusal is written down')
  assert.equal(state.adoptionSkipped.length, 1)
  assert.equal(state.adoptionSkipped[0].sessionId, 'session-a')
  assert.equal(state.adoptionSkipped[0].goalId, 'goal-1')
  assert.match(state.adoptionSkipped[0].reason, /not resumable|stay quiet/)
})

test('③ the record is bounded so a long-lived state cannot grow on it', () => {
  const state = createEmptyState(Date.now())
  for (let i = 0; i < ADOPTION_SKIPPED_LIMIT + 5; i += 1) {
    recordAdoptionSkipped(state, { sessionId: `session-${i}`, goalId: 'g', reason: 'r', now: 1_000 + i })
  }
  assert.equal(state.adoptionSkipped.length, ADOPTION_SKIPPED_LIMIT)
  assert.equal(state.adoptionSkipped[state.adoptionSkipped.length - 1].sessionId, `session-${ADOPTION_SKIPPED_LIMIT + 4}`,
    'the newest ones are the ones kept')
})
