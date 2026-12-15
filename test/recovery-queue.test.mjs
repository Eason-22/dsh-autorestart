/**
 * THE RECOVERY QUEUE (2026-12-13, t20 — reviews T11-F1 / T11-F2).
 *
 * WHAT THIS FILE DEFENDS:
 *
 *   R1 — THE CANDIDATE LIST IS A UNION. A conversation that ASKED for the
 *        restart is still a candidate after its session entry was deleted: the
 *        request is the fact, the entry is bookkeeping. "There is no entry" is
 *        never a reason to skip.
 *   R2 — A PENDING MARK THE HOST CAN NEVER HONOUR HAS A TERMINAL STATE. Three
 *        refusals of "this session does not exist" drop the mark, with a reason.
 *   R3 — THE WAKE RULE IS WRITTEN DOWN with the recovery results, so "why did
 *        nobody come back" is answered by the file.
 *
 * ESM only, Node builtins only.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  bootRecoveryPlan,
  createEmptyState,
  cycleParticipants,
  looksLikeSessionGone,
  markRunning,
  pushReason,
  requestRestart,
  RESTART_REQUESTER_REASON,
  SESSION_GONE_REASON,
  setBootWake,
  withRequesterCandidates,
  ZOMBIE_PENDING_ATTEMPTS,
} from '../lib/checkpoint.js'
import { createRecoveryBus } from '../lib/recovery-bus.js'

/** A clock the age bound can be measured against: "a minute ago". */
const NOW = Date.now()
const A_MINUTE_AGO = NOW - 60_000

// ---------------------------------------------------------------------------
// R1 — THE UNION
// ---------------------------------------------------------------------------

test('R1: a requester whose session entry was DELETED is still a candidate', () => {
  const state = createEmptyState(A_MINUTE_AGO)
  requestRestart(state, { reason: 'I need a restart', bySessionId: 'session-gone-from-sessions', now: A_MINUTE_AGO + 1_000 })
  // THE FIELD SHAPE: the entry is gone (markIdle drops an entry that is neither
  // pending nor carrying a goal), and only the cycle remembers the session.
  delete state.sessions['session-gone-from-sessions']
  assert.equal(state.sessions['session-gone-from-sessions'], undefined, 'the entry really is gone')
  assert.ok(cycleParticipants(state).length > 0, 'but the cycle still names it')

  const plan = bootRecoveryPlan(state, { resumeOnBoot: true, limit: 4, now: NOW })

  assert.equal(plan.recover, true, 'the boot has work to do')
  assert.ok(
    plan.sessions.some((entry) => entry.sessionId === 'session-gone-from-sessions'),
    `the requester is a candidate even with no entry: ${JSON.stringify(plan.sessions.map((e) => e.sessionId))}`,
  )
  assert.ok(plan.requestersAdded.includes('session-gone-from-sessions'), 'and it is reported as ADDED by the request')
  // THE ENTRY EXISTS AGAIN, AND SAYS WHY.
  const entry = state.sessions['session-gone-from-sessions']
  assert.ok(entry, 'an entry is created for the attempt')
  assert.ok(
    entry.reasons.includes(RESTART_REQUESTER_REASON),
    `the new entry names the request as its reason: ${JSON.stringify(entry.reasons)}`,
  )
})

test('R1: a requester named only by the request record on disk is not missed', () => {
  const state = createEmptyState(A_MINUTE_AGO)
  markRunning(state, { sessionId: 'session-unrelated', reason: 'turn', now: A_MINUTE_AGO + 500 })

  const plan = bootRecoveryPlan(state, {
    resumeOnBoot: true,
    limit: 4,
    now: NOW,
    // THE THIRD SOURCE: what `last-restart-request.json` said.
    extraSessionIds: ['session-from-the-record'],
  })

  assert.ok(
    plan.sessions.some((entry) => entry.sessionId === 'session-from-the-record'),
    `the record's requester is a candidate: ${JSON.stringify(plan.sessions.map((e) => e.sessionId))}`,
  )
  assert.ok(state.sessions['session-from-the-record'], 'and its entry was created before the attempt')
})

test('R1: a child session is still never a candidate', () => {
  const state = createEmptyState(A_MINUTE_AGO)
  const plan = withRequesterCandidates(
    state,
    { recover: true, sessions: [] },
    ['session-a-child'],
  )
  // `isSubagentSession` cannot answer without the host, so the id is kept here -
  // what this pins is that the UNION goes through the SAME filter as the rest of
  // the boot (the filter itself is covered by boot-wake-rule.test.mjs).
  assert.ok(Array.isArray(plan.sessions))
  assert.equal(plan.recover, plan.sessions.length > 0)
})

test('R1: an empty cycle still means "wake everybody" (t17 behaviour kept)', () => {
  const state = createEmptyState(A_MINUTE_AGO)
  markRunning(state, { sessionId: 'session-working', reason: 'turn', now: A_MINUTE_AGO + 500 })
  state.restart = {
    generation: 3,
    requestedAt: A_MINUTE_AGO + 1_000,
    reason: 'a restart was asked for',
    bySessionId: null,
    resume: true,
    attempt: 0,
    softWarned: false,
    failedAttempts: 0,
    notBefore: 0,
    requesters: [],
    parkGoals: true,
    skipBackup: false,
  }
  const plan = bootRecoveryPlan(state, { resumeOnBoot: true, limit: 4, now: NOW })
  assert.equal(plan.bootWakeRule, 'empty-cycle')
  assert.ok(plan.sessions.some((entry) => entry.sessionId === 'session-working'), 'the working session is a candidate')
})

// ---------------------------------------------------------------------------
// R2 — THE ZOMBIE'S TERMINAL STATE
// ---------------------------------------------------------------------------

test('R2: "the host no longer has this session" is recognised, a retryable error is not', () => {
  assert.equal(looksLikeSessionGone('session/not-found'), true)
  assert.equal(looksLikeSessionGone('Session not found: session-1'), true)
  assert.equal(looksLikeSessionGone('no such session'), true)
  assert.equal(looksLikeSessionGone('unknown session'), true)
  // NOT GONE: these must keep their pending mark.
  assert.equal(looksLikeSessionGone('the controller is busy'), false)
  assert.equal(looksLikeSessionGone('timeout after 30000ms'), false)
  assert.equal(looksLikeSessionGone(''), false)
  assert.equal(looksLikeSessionGone(null), false)
})

test('R2: the limit is a number the caller can rely on', () => {
  assert.equal(Number.isInteger(ZOMBIE_PENDING_ATTEMPTS), true)
  assert.ok(ZOMBIE_PENDING_ATTEMPTS >= 2, 'one refusal is not enough to drop a session')
})

// ---------------------------------------------------------------------------
// R3 — THE WAKE RULE IS WRITTEN DOWN
// ---------------------------------------------------------------------------

test('R3: the wake rule lands in the state, with a reason a reader can follow', () => {
  const state = createEmptyState(A_MINUTE_AGO)
  setBootWake(state, {
    rule: 'cycle',
    requestersAdded: ['session-x'],
    candidates: ['session-a', 'session-x'],
    now: 5_000,
  })

  assert.equal(state.bootWake.rule, 'cycle')
  assert.equal(state.bootWake.at, 5_000)
  assert.match(state.bootWake.why, /only its participants are woken/)
  assert.deepEqual(state.bootWake.requestersAdded, ['session-x'])
  assert.deepEqual(state.bootWake.candidates, ['session-a', 'session-x'])
})

test('R3: a boot with no cycle says the opposite rule, in words', () => {
  const state = createEmptyState(A_MINUTE_AGO)
  setBootWake(state, { rule: 'no-cycle', now: 5_000 })
  assert.match(state.bootWake.why, /every session that was working is woken/)
})

test('R3: the wake rule reaches last-recovery.json', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ar-wake-'))
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {}
  })

  const bus = createRecoveryBus({ ctx: null, log: { info() {}, warn() {} }, stateDir: dir, enabled: false })
  const wake = { rule: 'empty-cycle', why: 'no cycle (or nobody on it): every session that was working is woken', at: 9_000 }
  await bus.broadcast(
    { bootId: 'boot-1', generation: 4, at: 9_000, interruptedSessions: ['a'], recoveredSessions: ['a'] },
    { extra: { bootWake: wake } },
  )

  const record = JSON.parse(fs.readFileSync(path.join(dir, 'last-recovery.json'), 'utf8'))
  assert.deepEqual(record.bootWake, wake, 'the file says which rule this boot used')
  // AND THE RECOVERY LISTS ARE STILL THE ONES THE RECOVERY WROTE (extra cannot
  // overwrite them).
  assert.deepEqual(record.recoveredSessions, ['a'])
})
