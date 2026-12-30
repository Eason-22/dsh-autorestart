/**
 * WHOEVER STOPPED IT GIVES IT BACK (2026-12-15, t46 — user boundary 2).
 *
 * THE FIELD READING (gen 1265):
 *   19:51:54  this plugin disarmed goal-b43e414c… for the restart (restart-blocking,
 *             resumedAt: null — never given back)
 *   21:26:54  this plugin paused the team `goal-confirm-gate`
 *   21:26:55  the host flipped that goal's phase to `paused` (AgentTeams' soft
 *             pause cancels the captain's turn AS THE USER — 0.56 s after us)
 *   21:27:49  boot: "the recorded goal phase says this goal must stay quiet" →
 *             the goal was never given back.
 *
 * THE RULE, ONE SENTENCE: a goal that is quiet is OURS only when we disarmed it
 * for a restart AND the quiet arrived with our own team pause (the captain is in
 * the pause ledger and the goal's timestamp sits at/just after that pause);
 * every other quiet goal — and every paused team the ledger does not name — is
 * the user's and stays quiet.
 *
 * ESM only, Node builtins only.
 */

import './_tmp-guard.mjs'
import { isolateMarketState } from './_market-isolation.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { adoptDisarmedGoals, OWN_TEAM_PAUSE_WINDOW_MS, OWN_TEAM_PAUSE_MAX_LAG_MS, normalizeState, pauseClaimOf, pauseClaimStillValid, setBootWake, readState, writeState, beginBoot, recordAdoptionSkipped, STATE_VERSION, snapshotBootHandover, rememberRestartHandover, requestRestart, markIdle, markRunning, bootInvolvedOf } from '../lib/checkpoint.js'
import { selectTeams, TEAM_DIR_NAME } from '../lib/agent-teams-recovery.js'
import { apply } from '../index.js'
import { PAUSE_STATES, stampPausedTeam, ourPauseIntents, pausedByThisRestart, convergePauseLedger, readPauseLedger } from '../lib/pause-ledger.js'

isolateMarketState()

const T0 = 1_800_000_000_000
const PAUSE_AT = T0 + 60_000
const BOOT_AT = T0 + 120_000

/** The smallest state the adoption reads: a session whose goal we disarmed. */
function stateWith({ reason = 'restart-blocking', recordedGoal = { phase: 'paused', updatedAt: PAUSE_AT + 560 } } = {}) {
  return {
    generation: 1265,
    restart: { requestedAt: T0, generation: 1265 },
    sessions: {
      'session-c': { sessionId: 'session-c', running: false, updatedAt: T0, ...(recordedGoal ? { goal: recordedGoal } : {}) },
    },
    disarmedGoals: {
      'session-c': { goalId: 'goal-b', disarmedAt: T0 + 1000, resumedAt: null, reason, cycle: 1265 },
    },
    adoptionSkipped: [],
  }
}

const livePausedGoal = (updatedAt) => ({ goalId: 'goal-b', phase: 'paused', updatedAt })
const OUR_PAUSE = [{ teamId: 'goal-confirm-gate', sessionId: 'session-c', at: PAUSE_AT, generation: 1265 }]

// ---------------------------------------------------------------------------
// ① OUR DISARM + OUR TEAM PAUSE ⇒ THE GOAL COMES BACK
// ---------------------------------------------------------------------------

test('① a goal paused by OUR team pause is given back at the boot', () => {
  const state = stateWith()
  adoptDisarmedGoals(state, { now: BOOT_AT, getGoal: () => livePausedGoal(PAUSE_AT + 560), pausedTeams: OUR_PAUSE })
  assert.equal(state.sessions['session-c'].pendingResume, true, 'the session is queued for its goal to be re-armed')
  assert.equal(state.adoptionSkipped.length, 0, `nothing was skipped: ${JSON.stringify(state.adoptionSkipped)}`)
})

test('① without the "our team pause" attribution the same state is skipped (must-fail)', () => {
  const state = stateWith()
  adoptDisarmedGoals(state, { now: BOOT_AT, getGoal: () => livePausedGoal(PAUSE_AT + 560) })
  assert.notEqual(state.sessions['session-c'].pendingResume, true, 'no attribution → stays quiet')
  assert.match(String(state.adoptionSkipped[0]?.reason ?? ''), /not resumable|stay quiet/)
})

// ---------------------------------------------------------------------------
// ② THE USER'S PAUSE IS NEVER TOUCHED
// ---------------------------------------------------------------------------

test('② the user\'s own pause is not given back, even with our pause ledger around', () => {
  // The goal was paused a full hour BEFORE our team pause — a different actor.
  const state = stateWith({})
  adoptDisarmedGoals(state, {
    now: BOOT_AT,
    getGoal: () => livePausedGoal(PAUSE_AT - 3_600_000),
    pausedTeams: OUR_PAUSE,
  })
  assert.notEqual(state.sessions['session-c'].pendingResume, true, 'paused long before our pause → the user\'s')
  assert.match(String(state.adoptionSkipped[0]?.reason ?? ''), /not resumable|stay quiet/)
})

test('② a paused goal with no restart disarm record is never ours', () => {
  const state = stateWith({ reason: null })
  adoptDisarmedGoals(state, { now: BOOT_AT, getGoal: () => livePausedGoal(PAUSE_AT + 560), pausedTeams: OUR_PAUSE })
  assert.notEqual(state.sessions['session-c'].pendingResume, true, 'no restart disarm record → not ours to give back')
})

test('② a pause ledger entry of ANOTHER session does not claim this goal', () => {
  const state = stateWith()
  adoptDisarmedGoals(state, {
    now: BOOT_AT,
    getGoal: () => livePausedGoal(PAUSE_AT + 560),
    pausedTeams: [{ teamId: 'other-team', sessionId: 'session-other', at: PAUSE_AT, generation: 1265 }],
  })
  assert.notEqual(state.sessions['session-c'].pendingResume, true, 'the ledger names another captain')
})

test('H8① t55: a quiet timestamp ONE HOUR after our pause — no snapshot — is NOT ours: the legacy fallback is bounded', () => {
  // Our unconfirmed attempt was at PAUSE_AT; the goal was paused one hour later.
  // Without a snapshot the old rule-c gave it back (the user's pause was revoked).
  const state = stateWith()
  adoptDisarmedGoals(state, { now: BOOT_AT + 4_000_000, getGoal: () => livePausedGoal(PAUSE_AT + 3_600_000), pausedTeams: OUR_PAUSE })
  assert.notEqual(state.sessions['session-c'].pendingResume, true, 'one hour later: the user paused it, not us')
  assert.match(String(state.adoptionSkipped[0]?.reason ?? ''), /not resumable|stay quiet/)
  // within the bound (ten seconds after our pause) the same shape IS ours.
  const near = stateWith()
  adoptDisarmedGoals(near, { now: BOOT_AT + 20_000, getGoal: () => livePausedGoal(PAUSE_AT + 10_000), pausedTeams: OUR_PAUSE })
  assert.equal(near.sessions['session-c'].pendingResume, true, 'ten seconds after our pause is our flip')
  assert.equal(OWN_TEAM_PAUSE_MAX_LAG_MS, 15 * 60 * 1000, 'the bound is the documented fifteen minutes')
})

test('② a far-later quiet goal that is blocked or complete is still NOT ours', () => {
  for (const phase of ['blocked', 'complete']) {
    const state = stateWith({ recordedGoal: { goalId: 'goal-b', phase, updatedAt: PAUSE_AT + 2_000_000 } })
    adoptDisarmedGoals(state, { now: BOOT_AT, getGoal: () => undefined, pausedTeams: OUR_PAUSE })
    assert.notEqual(state.sessions['session-c'].pendingResume, true, `phase=${phase} stays quiet`)
  }
})

// ---------------------------------------------------------------------------
// ③ / ④ / ⑤ TEAM OWNERSHIP IN selectTeams
// ---------------------------------------------------------------------------

const pausedTeam = (overrides = {}) => ({
  teamId: 'goal-confirm-gate',
  captainSessionId: 'session-c',
  status: 'paused',
  halted: false,
  phase: null,
  unfinished: 2,
  updatedAt: T0,
  ...overrides,
})

test('④ a team THIS plugin paused (ledger names it) is given back even though ITS CAPTAIN IS NOT in the interrupted list (t52 H2)', () => {
  // Field: interruptedSessions held only eb08a318/mnemon-run; the captain WE had
  // soft-paused (5e257200) was not in it, so the ledger was ignored.
  const out = selectTeams({ teams: [pausedTeam()], mode: 'interrupted-only', interruptedSessions: [], bootAt: BOOT_AT, pausedTeamIds: ['goal-confirm-gate'] })
  assert.deepEqual(out.chosen.map((team) => team.teamId), ['goal-confirm-gate'], 'our own pause is exempt from the interrupted list')
  // and a team that is NOT ours still needs its captain in the list:
  const other = selectTeams({ teams: [pausedTeam({ teamId: 'not-ours', status: 'running' })], mode: 'interrupted-only', interruptedSessions: [], bootAt: BOOT_AT, pausedTeamIds: ['goal-confirm-gate'] })
  assert.equal(other.chosen.length, 0)
  assert.equal(other.skipped[0].reason, 'not-interrupted')
})

test('③ a stored-paused team the ledger does NOT name is the user\'s pause and stays paused', () => {
  const out = selectTeams({ teams: [pausedTeam()], mode: 'always', bootAt: BOOT_AT })
  assert.equal(out.chosen.length, 0, 'never auto-resumed')
  assert.equal(out.skipped[0].reason, 'paused-by-user')
})

test('③ a halted team is never touched, even if the ledger names it', () => {
  const out = selectTeams({ teams: [pausedTeam({ halted: true })], mode: 'always', bootAt: BOOT_AT, pausedTeamIds: ['goal-confirm-gate'] })
  assert.equal(out.chosen.length, 0)
  assert.equal(out.skipped[0].reason, 'halted')
})

test('⑤ a staged team still stays staged', () => {
  const out = selectTeams({ teams: [pausedTeam({ phase: 'staged', status: 'running' })], mode: 'always', bootAt: BOOT_AT, pausedTeamIds: ['goal-confirm-gate'] })
  assert.equal(out.chosen.length, 0)
  assert.equal(out.skipped[0].reason, 'staged')
})

test('a running team cut off mid-flight is still resumed (the old path is kept)', () => {
  const out = selectTeams({ teams: [pausedTeam({ status: 'running', updatedAt: BOOT_AT - 1000 })], mode: 'interrupted-only', interruptedSessions: ['session-c'], bootAt: BOOT_AT })
  assert.deepEqual(out.chosen.map((team) => team.teamId), ['goal-confirm-gate'])
})

// ---------------------------------------------------------------------------
// THE LEDGER CARRIES THE CAPTAIN (what makes the goal attribution possible)
// ---------------------------------------------------------------------------

test('the pause ledger keeps the captain across stamps', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ar-t46-'))
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }) } catch {} })
  const file = path.join(dir, 'state.json')
  stampPausedTeam(file, 'goal-confirm-gate', { generation: 1265, at: PAUSE_AT, status: PAUSE_STATES.PAUSING, sessionId: 'session-c' })
  stampPausedTeam(file, 'goal-confirm-gate', { generation: 1265, at: PAUSE_AT, status: PAUSE_STATES.PAUSED })
  const owned = ourPauseIntents(file)
  assert.equal(owned.length, 1)
  assert.equal(owned[0].sessionId, 'session-c', 'the later stamp did not lose who the captain was')
  assert.equal(owned[0].at, PAUSE_AT)
})

// ---------------------------------------------------------------------------
// t51 — THE TWO FRAGILE POINTS: LEDGER STATES + REFRESHED TIMESTAMPS
// ---------------------------------------------------------------------------

test('① t51: a pause that ended failed/stale-pausing (the host never confirmed) is still OUR pause', () => {
  const state = stateWith()
  adoptDisarmedGoals(state, {
    now: BOOT_AT,
    getGoal: () => livePausedGoal(PAUSE_AT + 560),
    pausedTeams: [{ teamId: 'goal-confirm-gate', sessionId: 'session-c', at: PAUSE_AT, generation: 1265, status: 'failed', reason: 'stale-pausing' }],
  })
  assert.equal(state.sessions['session-c'].pendingResume, true, 'the pause landed even though its confirmation was lost')
})

test('① t51: a pause still in pausing is OUR pause', () => {
  const state = stateWith()
  adoptDisarmedGoals(state, {
    now: BOOT_AT,
    getGoal: () => livePausedGoal(PAUSE_AT + 560),
    pausedTeams: [{ teamId: 'goal-confirm-gate', sessionId: 'session-c', at: PAUSE_AT, generation: 1265, status: 'pausing' }],
  })
  assert.equal(state.sessions['session-c'].pendingResume, true)
})

test('① t51: a pause that failed for another reason (never landed) is not ours — the ledger reader drops it', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ar-t51b-'))
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }) } catch {} })
  const file = path.join(dir, 'state.json')
  stampPausedTeam(file, 'goal-confirm-gate', { generation: 1265, at: PAUSE_AT, status: PAUSE_STATES.FAILED, reason: 'http-500', sessionId: 'session-c' })
  const intents = ourPauseIntents(file, { generation: 1265 })
  assert.deepEqual(intents, [], 'a failed pause with a real failure reason never landed')
  const state = stateWith()
  adoptDisarmedGoals(state, { now: BOOT_AT, getGoal: () => livePausedGoal(PAUSE_AT + 560), pausedTeams: intents })
  assert.notEqual(state.sessions['session-c'].pendingResume, true)
})

test('① t51/t53/t54: the ledger path — captain kept across stamps and convergence; GOAL intents are three states, TEAM ids are confirmed only', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ar-t51-'))
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }) } catch {} })
  const file = path.join(dir, 'state.json')
  stampPausedTeam(file, 'goal-confirm-gate', { generation: 1265, at: PAUSE_AT, status: PAUSE_STATES.PAUSING, sessionId: 'session-c' })
  stampPausedTeam(file, 'mini-hr-stage2-3', { generation: 1264, at: PAUSE_AT - 3_600_000, status: PAUSE_STATES.PAUSED })
  convergePauseLedger(file, { now: () => PAUSE_AT + 180_000 })
  // BOOT 1266: it performs the restart that cycle 1265 asked for → intents of 1266 and 1265.
  const intents = ourPauseIntents(file, { generation: 1266 })
  assert.deepEqual(intents.map((item) => item.teamId), ['goal-confirm-gate'], 'goal side: only the previous cycle; the gen-1264 paused entry is not this boot\'s intent')
  assert.equal(intents[0].status, 'failed')
  assert.equal(intents[0].reason, 'stale-pausing')
  assert.equal(intents[0].sessionId, 'session-c', 'the captain was written on the first stamp and inherited by the failed one')
  // TEAM side (t54, H7): only a CONFIRMED pause may be undone; the lost-confirmation
  // intent of goal-confirm-gate is not one — its team comes back only through its
  // interrupted captain.
  assert.deepEqual(pausedByThisRestart(file, { generation: 1266 }), [])
  assert.deepEqual(pausedByThisRestart(file, { generation: 1265 }), [], 'strict round scope: the confirmed gen-1264 pause is NOT in scope for the boot of 1265')
  assert.deepEqual(pausedByThisRestart(file, { generation: 1264 }), ['mini-hr-stage2-3'], 'the confirmed gen-1264 pause speaks only for generation 1264')
  // Two boots later the intent no longer speaks.
  assert.deepEqual(ourPauseIntents(file, { generation: 1267 }), [])
  assert.deepEqual(pausedByThisRestart(file, { generation: 1267 }), [])
})

test('② t51: drifted updatedAt but a stable pausedAt at pause+0.56s still attributes the goal to us', () => {
  const state = stateWith()
  const drifted = { ...livePausedGoal(PAUSE_AT + 2_000_000), pausedAt: PAUSE_AT + 560 }
  adoptDisarmedGoals(state, { now: BOOT_AT + 2_000_000, getGoal: () => drifted, pausedTeams: OUR_PAUSE })
  assert.equal(state.sessions['session-c'].pendingResume, true)
})

test('H8① t55: live goal unavailable and the recorded goal one hour after our pause (no snapshot) ⇒ NOT ours', () => {
  const state = stateWith({ recordedGoal: { goalId: 'goal-b', phase: 'paused', updatedAt: PAUSE_AT + 3_600_000 } })
  adoptDisarmedGoals(state, { now: BOOT_AT + 4_000_000, getGoal: () => undefined, pausedTeams: OUR_PAUSE })
  assert.notEqual(state.sessions['session-c'].pendingResume, true, 'the recorded timestamp is as far as the live one: refuse')
})

test('② t51: another goal of the same captain, paused by the user, is not covered by our disarm record', () => {
  const state = stateWith()
  adoptDisarmedGoals(state, { now: BOOT_AT, getGoal: () => ({ goalId: 'goal-other', phase: 'paused', updatedAt: PAUSE_AT + 560 }), pausedTeams: OUR_PAUSE })
  assert.notEqual(state.sessions['session-c'].pendingResume, true, 'goalId mismatch → the user\'s')
})

// ---------------------------------------------------------------------------
// t53 — AN OUTSTANDING DEBT SURVIVES THE NEXT CYCLE STARTING
// ---------------------------------------------------------------------------

test('⑥ t53: a goal disarmed in cycle 1265 and never returned is still ours at the boot of generation 1266 (quiet within the bound)', () => {
  const state = stateWith({ recordedGoal: { goalId: 'goal-b', phase: 'paused', updatedAt: PAUSE_AT + 560 } })
  state.generation = 1266
  state.restart.generation = 1266
  adoptDisarmedGoals(state, {
    now: BOOT_AT + 2_000_000,
    getGoal: () => undefined,
    pausedTeams: [{ teamId: 'goal-confirm-gate', sessionId: 'session-c', at: PAUSE_AT, generation: 1265, status: 'failed', reason: 'stale-pausing' }],
  })
  assert.equal(state.sessions['session-c'].pendingResume, true, 'the debt of the previous cycle is not forgotten when the next one starts')
  // the claim travels as EVIDENCE, not as a boolean (t55, H8)
  assert.deepEqual(state.sessions['session-c'].goalPausedByUs, { teamId: 'goal-confirm-gate', generation: 1265, at: PAUSE_AT, goalId: 'goal-b', goalRevision: null })
})

test('⑥ t53: a pause intent of an unrelated cycle does not claim this disarm', () => {
  const state = stateWith({ recordedGoal: { goalId: 'goal-b', phase: 'paused', updatedAt: PAUSE_AT + 2_000_000 } })
  state.generation = 1266
  state.restart.generation = 1266
  adoptDisarmedGoals(state, {
    now: BOOT_AT + 2_000_000,
    getGoal: () => undefined,
    pausedTeams: [{ teamId: 'goal-confirm-gate', sessionId: 'session-c', at: PAUSE_AT, generation: 1264, status: 'paused' }],
  })
  assert.notEqual(state.sessions['session-c'].pendingResume, true, 'a pause of cycle 1264 is not the pause for the cycle-1265 disarm')
})

// ---------------------------------------------------------------------------
// t53 — M6 / t54 — H7: ONE LEDGER, TWO QUESTIONS (goal intents vs confirmed team pauses)
// ---------------------------------------------------------------------------

/** A fresh state file whose ledger is written by `write`; returns its path. */
function ledgerFile(t, label, write) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ar-t53-' + label + '-'))
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }) } catch {} })
  const file = path.join(dir, 'state.json')
  write(file)
  return file
}

test('H7① t54: real-machine shape — the only intent is gen 1265 failed/stale-pausing (never confirmed), boot gen 1266, captain NOT interrupted ⇒ the team is NOT ours: skipped not-interrupted', (t) => {
  const file = ledgerFile(t, 'h7a', (f) => {
    stampPausedTeam(f, 'goal-confirm-gate', { generation: 1265, at: PAUSE_AT, status: PAUSE_STATES.PAUSING, sessionId: 'session-c' })
    convergePauseLedger(f, { now: () => PAUSE_AT + 180_000 })
  })
  // The GOAL side still sees the intent (three states).
  assert.deepEqual(ourPauseIntents(file, { generation: 1266 }).map((i) => i.teamId), ['goal-confirm-gate'])
  // The TEAM side does not: the confirmation was lost, so the pause may never have landed.
  const pausedTeamIds = pausedByThisRestart(file, { generation: 1266 })
  assert.deepEqual(pausedTeamIds, [], 'an unconfirmed pause is not a stop we may undo')
  const team = pausedTeam({ teamId: 'goal-confirm-gate', captainSessionId: 'session-c', status: 'running', updatedAt: BOOT_AT - 1000 })
  const out = selectTeams({ teams: [team], mode: 'interrupted-only', interruptedSessions: [], bootAt: BOOT_AT, pausedTeamIds })
  assert.equal(out.chosen.length, 0, 'nobody was cut off and our pause was never confirmed')
  assert.equal(out.skipped[0].reason, 'not-interrupted')
  // AND the same team with the user's own pause on it stays the user's.
  const userPaused = pausedTeam({ teamId: 'goal-confirm-gate', captainSessionId: 'session-c', status: 'paused', updatedAt: BOOT_AT - 1000 })
  const out2 = selectTeams({ teams: [userPaused], mode: 'interrupted-only', interruptedSessions: [], bootAt: BOOT_AT, pausedTeamIds })
  assert.equal(out2.chosen.length, 0, 'the user\'s pause is not revoked by an unconfirmed attempt of ours')
  assert.equal(out2.skipped[0].reason, 'paused-by-user')
})

test('H7② t54: the team comes back through the POSITIVE path — its captain was interrupted (goal given back) — not through an unconfirmed exemption', (t) => {
  const file = ledgerFile(t, 'h7b', (f) => {
    stampPausedTeam(f, 'goal-confirm-gate', { generation: 1265, at: PAUSE_AT, status: PAUSE_STATES.PAUSING, sessionId: 'session-c' })
    convergePauseLedger(f, { now: () => PAUSE_AT + 180_000 })
  })
  const pausedTeamIds = pausedByThisRestart(file, { generation: 1266 })
  const team = pausedTeam({ teamId: 'goal-confirm-gate', captainSessionId: 'session-c', status: 'running', updatedAt: BOOT_AT - 1000 })
  // the goal adoption gave the captain's goal back → the captain is one of the interrupted sessions
  const out = selectTeams({ teams: [team], mode: 'interrupted-only', interruptedSessions: ['session-c'], bootAt: BOOT_AT, pausedTeamIds })
  assert.deepEqual(out.chosen.map((item) => item.teamId), ['goal-confirm-gate'])
})

test('H7③ t54: a CONFIRMED pause of ours (status paused, or lastConfirmed in scope) IS exempt from the interrupted list', (t) => {
  const file = ledgerFile(t, 'h7c', (f) => {
    stampPausedTeam(f, 'goal-confirm-gate', { generation: 1265, at: PAUSE_AT, status: PAUSE_STATES.PAUSED, sessionId: 'session-c' })
  })
  assert.deepEqual(pausedByThisRestart(file, { generation: 1266 }), [], 'strict round scope: the previous generation (g-1) is not this round')
  const pausedTeamIds = pausedByThisRestart(file, { generation: 1265 })
  assert.deepEqual(pausedTeamIds, ['goal-confirm-gate'])
  const team = pausedTeam({ teamId: 'goal-confirm-gate', captainSessionId: 'session-c', status: 'running', updatedAt: BOOT_AT - 1000 })
  const out = selectTeams({ teams: [team], mode: 'interrupted-only', interruptedSessions: [], bootAt: BOOT_AT, pausedTeamIds })
  assert.deepEqual(out.chosen.map((item) => item.teamId), ['goal-confirm-gate'], 'a stop the host confirmed is one we undo')
})

test('M6② t54: an old gen-1264 confirmed pause is NOT this boot\'s pause at gen 1266', (t) => {
  const file = ledgerFile(t, 'm6b', (f) => {
    stampPausedTeam(f, 'goal-confirm-gate', { generation: 1265, at: PAUSE_AT, status: PAUSE_STATES.PAUSED, sessionId: 'session-c' })
    stampPausedTeam(f, 'mini-hr-stage2-3', { generation: 1264, at: PAUSE_AT - 3_600_000, status: PAUSE_STATES.PAUSED, sessionId: 'session-old' })
  })
  assert.deepEqual(pausedByThisRestart(file, { generation: 1266 }), [], 'strict round scope: the gen-1265 pause is not this round (g-1 no longer counts)')
  const pausedTeamIds = pausedByThisRestart(file, { generation: 1265 })
  assert.deepEqual(pausedTeamIds, ['goal-confirm-gate'])
  const out = selectTeams({
    teams: [
      pausedTeam({ teamId: 'mini-hr-stage2-3', captainSessionId: 'session-old', status: 'paused', updatedAt: PAUSE_AT - 3_600_000 }),
      pausedTeam({ teamId: 'goal-confirm-gate', captainSessionId: 'session-c', status: 'running', updatedAt: BOOT_AT - 1000 }),
    ],
    mode: 'interrupted-only',
    interruptedSessions: ['session-old'],
    bootAt: BOOT_AT,
    pausedTeamIds,
  })
  assert.deepEqual(out.chosen.map((item) => item.teamId), ['goal-confirm-gate'])
  assert.deepEqual(out.skipped.find((item) => item.teamId === 'mini-hr-stage2-3'), { teamId: 'mini-hr-stage2-3', reason: 'paused-by-user' }, 'even its captain being interrupted does not make it ours')
})

test('M6③ t54: the goal side and the team side agree on a CONFIRMED pause and on a never-landed failure; only the goal side may still claim a lost-confirmation intent', (t) => {
  // CONFIRMED of gen 1265 (boot 1266): both sides say ours.
  const confirmed = ledgerFile(t, 'm6c', (f) => {
    stampPausedTeam(f, 'goal-confirm-gate', { generation: 1265, at: PAUSE_AT, status: PAUSE_STATES.PAUSED, sessionId: 'session-c' })
  })
  assert.equal(pausedByThisRestart(confirmed, { generation: 1265 }).includes('goal-confirm-gate'), true)
  assert.equal(pausedByThisRestart(confirmed, { generation: 1266 }).includes('goal-confirm-gate'), false, 'strict round scope: the gen-1265 pause is not claimed by gen 1266')
  const state = stateWith()
  state.generation = 1266
  adoptDisarmedGoals(state, { now: BOOT_AT + 2_000_000, getGoal: () => undefined, pausedTeams: ourPauseIntents(confirmed, { generation: 1266 }) })
  assert.equal(state.sessions['session-c'].pendingResume, true)
  // FAILED for a real reason (http-500): never landed — neither side claims it.
  const failed = ledgerFile(t, 'm6d', (f) => {
    stampPausedTeam(f, 'goal-confirm-gate', { generation: 1265, at: PAUSE_AT, status: PAUSE_STATES.FAILED, reason: 'http-500', sessionId: 'session-c' })
  })
  assert.deepEqual(ourPauseIntents(failed, { generation: 1266 }), [])
  assert.deepEqual(pausedByThisRestart(failed, { generation: 1266 }), [])
  // LOST CONFIRMATION (stale-pausing intent) — the two sides answer DIFFERENT questions:
  // the goal side may claim it with the facts (phase paused + unreturned disarm record);
  // the team side never treats it as a stop it may undo.
  const stale = ledgerFile(t, 'm6e', (f) => {
    stampPausedTeam(f, 'goal-confirm-gate', { generation: 1265, at: PAUSE_AT, status: PAUSE_STATES.PAUSING, sessionId: 'session-c' })
    convergePauseLedger(f, { now: () => PAUSE_AT + 180_000 })
  })
  const state2 = stateWith({ recordedGoal: { goalId: 'goal-b', phase: 'paused', updatedAt: PAUSE_AT + 560 } })
  state2.generation = 1266
  adoptDisarmedGoals(state2, { now: BOOT_AT + 2_000_000, getGoal: () => undefined, pausedTeams: ourPauseIntents(stale, { generation: 1266 }) })
  assert.equal(state2.sessions['session-c'].pendingResume, true, 'goal side: the facts give the goal back')
  assert.deepEqual(pausedByThisRestart(stale, { generation: 1266 }), [], 'team side: no exemption from an unconfirmed attempt')
})

// ---------------------------------------------------------------------------
// t54 — M8′: THE LAST CONFIRMED PAUSE SURVIVES A LATER ATTEMPT THAT DID NOT LAND
// ---------------------------------------------------------------------------

test('M8′ t54: a failed attempt does not erase the confirmed pause (its time, captain, snapshot and generation are kept)', (t) => {
  const file = ledgerFile(t, 'm8p', () => {})
  const snap = { goalId: 'goal-b', phase: 'paused', revision: 4, updatedAt: PAUSE_AT + 560, at: PAUSE_AT + 600 }
  // 21:26 — confirmed: the pause that really flipped the goal.
  stampPausedTeam(file, 'goal-confirm-gate', { generation: 1265, at: PAUSE_AT, status: PAUSE_STATES.PAUSED, sessionId: 'session-c', goalSnapshot: snap })
  // 23:33 — a new attempt (next cycle) that never gets confirmed.
  stampPausedTeam(file, 'goal-confirm-gate', { generation: 1266, at: PAUSE_AT + 7_200_000, status: PAUSE_STATES.PAUSING, sessionId: 'session-c' })
  convergePauseLedger(file, { now: () => PAUSE_AT + 7_400_000 })
  const ledger = readPauseLedger(file)
  assert.equal(ledger['goal-confirm-gate'].status, 'failed')
  assert.deepEqual(ledger['goal-confirm-gate'].lastConfirmed, { generation: 1265, at: PAUSE_AT, sessionId: 'session-c', goalSnapshot: snap }, 'the confirmed pause is history now, not overwritten')
  // the TEAM side only counts a confirmation of ITS OWN round: gen 1265 yes, gen 1266/1267 no
  assert.deepEqual(pausedByThisRestart(file, { generation: 1266 }), [], 'strict round scope: the confirmed gen-1265 pause is not claimed by gen 1266')
  assert.deepEqual(pausedByThisRestart(file, { generation: 1265 }), ['goal-confirm-gate'])
  assert.deepEqual(pausedByThisRestart(file, { generation: 1267 }), [], 'two generations later the confirmed pause no longer speaks')
  // the GOAL side prefers the confirmed record: its snapshot still recognises the pause
  const intents = ourPauseIntents(file, { generation: 1266 })
  const state = stateWith({ recordedGoal: { goalId: 'goal-b', phase: 'paused', updatedAt: PAUSE_AT + 9_000_000 } })
  state.generation = 1266
  adoptDisarmedGoals(state, { now: BOOT_AT + 9_000_000, getGoal: () => undefined, pausedTeams: intents })
  assert.equal(state.sessions['session-c'].pendingResume, true, 'the confirmed snapshot attributes the pause even though the last attempt was 2h later')
})

test('M8′ t54: a SECOND confirmed pause replaces the history (the newest confirmation wins)', (t) => {
  const file = ledgerFile(t, 'm8q', () => {})
  stampPausedTeam(file, 'goal-confirm-gate', { generation: 1265, at: PAUSE_AT, status: PAUSE_STATES.PAUSED, sessionId: 'session-c' })
  stampPausedTeam(file, 'goal-confirm-gate', { generation: 1266, at: PAUSE_AT + 7_200_000, status: PAUSE_STATES.PAUSED, sessionId: 'session-c' })
  const ledger = readPauseLedger(file)
  assert.equal(ledger['goal-confirm-gate'].lastConfirmed.generation, 1266)
  assert.equal(ledger['goal-confirm-gate'].lastConfirmed.at, PAUSE_AT + 7_200_000)
})

// t53 — M8: A SNAPSHOT AT PAUSE TIME TELLS "THE USER PAUSED IT AGAIN" APART
// ---------------------------------------------------------------------------

const SNAP_BEFORE = { goalId: 'goal-b', phase: 'active', revision: 3, updatedAt: PAUSE_AT - 500, at: PAUSE_AT }

test('M8① t53: our pause → the host flips the goal to paused (revision R+1) → later ONLY updatedAt drifts ⇒ still ours', () => {
  // the live goal was observed paused right after our pause: snapshot at revision 4.
  const snapAfter = { goalId: 'goal-b', phase: 'paused', revision: 4, updatedAt: PAUSE_AT + 560, at: PAUSE_AT + 600 }
  for (const snap of [SNAP_BEFORE, snapAfter]) {
    const state = stateWith({ recordedGoal: { goalId: 'goal-b', phase: 'paused', revision: 4, updatedAt: PAUSE_AT + 2_000_000 } })
    adoptDisarmedGoals(state, { now: BOOT_AT + 2_000_000, getGoal: () => undefined, pausedTeams: [{ teamId: 'goal-confirm-gate', sessionId: 'session-c', at: PAUSE_AT, generation: 1265, goalSnapshot: snap }] })
    assert.equal(state.sessions['session-c'].pendingResume, true, 'drift with no new revision is still our pause')
  }
  // and the live goal (authoritative) at revision 4 is ours too.
  const state = stateWith({ recordedGoal: { goalId: 'goal-b', phase: 'paused', revision: 4, updatedAt: PAUSE_AT + 560 } })
  adoptDisarmedGoals(state, { now: BOOT_AT + 2_000_000, getGoal: () => ({ goalId: 'goal-b', phase: 'paused', revision: 4, updatedAt: PAUSE_AT + 2_000_000 }), pausedTeams: [{ teamId: 'goal-confirm-gate', sessionId: 'session-c', at: PAUSE_AT, generation: 1265, goalSnapshot: SNAP_BEFORE }] })
  assert.equal(state.sessions['session-c'].pendingResume, true)
})

test('M8② t53: the goal was mutated again after our pause (resumed and paused by the user — a revision we cannot explain) ⇒ NOT ours', () => {
  // Our pause explains at most one transition (R=3 → 4). The goal is paused at revision 6:
  // something resumed it (5) and paused it again (6) — the user.
  const snap = { goalId: 'goal-b', phase: 'paused', revision: 4, updatedAt: PAUSE_AT + 560, at: PAUSE_AT + 600 }
  const recorded = stateWith({ recordedGoal: { goalId: 'goal-b', phase: 'paused', revision: 6, updatedAt: PAUSE_AT + 7_200_000 } })
  adoptDisarmedGoals(recorded, { now: BOOT_AT + 7_200_000, getGoal: () => undefined, pausedTeams: [{ teamId: 'goal-confirm-gate', sessionId: 'session-c', at: PAUSE_AT, generation: 1265, goalSnapshot: snap }] })
  assert.notEqual(recorded.sessions['session-c'].pendingResume, true, 'recorded revision 6 > allowed 4')
  assert.match(String(recorded.adoptionSkipped[0]?.reason ?? ''), /not resumable|stay quiet/)
  // Same verdict from the live goal (authoritative when present).
  const live = stateWith({ recordedGoal: { goalId: 'goal-b', phase: 'paused', revision: 4, updatedAt: PAUSE_AT + 560 } })
  adoptDisarmedGoals(live, { now: BOOT_AT + 7_200_000, getGoal: () => ({ goalId: 'goal-b', phase: 'paused', revision: 6, updatedAt: PAUSE_AT + 7_200_000 }), pausedTeams: [{ teamId: 'goal-confirm-gate', sessionId: 'session-c', at: PAUSE_AT, generation: 1265, goalSnapshot: SNAP_BEFORE }] })
  assert.notEqual(live.sessions['session-c'].pendingResume, true, 'live revision 6 > allowed 4')
})

test('M8③ t53: a goal the user paused an hour BEFORE our pause is still not ours (snapshot or not)', () => {
  const snap = { goalId: 'goal-b', phase: 'paused', revision: 2, updatedAt: PAUSE_AT - 3_600_000, at: PAUSE_AT }
  const state = stateWith({ recordedGoal: { goalId: 'goal-b', phase: 'paused', revision: 2, updatedAt: PAUSE_AT - 3_600_000 } })
  adoptDisarmedGoals(state, { now: BOOT_AT, getGoal: () => ({ goalId: 'goal-b', phase: 'paused', revision: 2, updatedAt: PAUSE_AT - 3_600_000 }), pausedTeams: [{ teamId: 'goal-confirm-gate', sessionId: 'session-c', at: PAUSE_AT, generation: 1265, goalSnapshot: snap }] })
  assert.notEqual(state.sessions['session-c'].pendingResume, true)
})

test('M8④ t53: no restart disarm record ⇒ a paused goal is never ours, snapshot or not', () => {
  const snap = { goalId: 'goal-b', phase: 'paused', revision: 4, updatedAt: PAUSE_AT + 560, at: PAUSE_AT + 600 }
  const state = stateWith({ reason: null, recordedGoal: { goalId: 'goal-b', phase: 'paused', revision: 4, updatedAt: PAUSE_AT + 560 } })
  adoptDisarmedGoals(state, { now: BOOT_AT, getGoal: () => ({ goalId: 'goal-b', phase: 'paused', revision: 4, updatedAt: PAUSE_AT + 560 }), pausedTeams: [{ teamId: 'goal-confirm-gate', sessionId: 'session-c', at: PAUSE_AT, generation: 1265, goalSnapshot: snap }] })
  assert.notEqual(state.sessions['session-c'].pendingResume, true)
})

test('M8⑤ t53: the snapshot survives a pausing → paused stamp that does not repeat it, and a fresh observation replaces it', (t) => {
  const file = ledgerFile(t, 'm8', () => {})
  const first = { goalId: 'goal-b', phase: 'active', revision: 3, updatedAt: PAUSE_AT - 500, at: PAUSE_AT }
  stampPausedTeam(file, 'goal-confirm-gate', { generation: 1265, at: PAUSE_AT, status: PAUSE_STATES.PAUSING, sessionId: 'session-c', goalSnapshot: first })
  stampPausedTeam(file, 'goal-confirm-gate', { generation: 1265, at: PAUSE_AT + 400, status: PAUSE_STATES.PAUSED })
  let owned = ourPauseIntents(file, { generation: 1266 })
  assert.deepEqual(owned[0].goalSnapshot, first, 'the later stamp without a snapshot keeps the first one')
  const observed = { goalId: 'goal-b', phase: 'paused', revision: 4, updatedAt: PAUSE_AT + 560, at: PAUSE_AT + 900 }
  stampPausedTeam(file, 'goal-confirm-gate', { generation: 1265, at: PAUSE_AT + 400, status: PAUSE_STATES.PAUSED, goalSnapshot: observed })
  owned = ourPauseIntents(file, { generation: 1266 })
  assert.deepEqual(owned[0].goalSnapshot, observed, 'a fresh observation replaces it')
})


// ---------------------------------------------------------------------------
// t55 — H8: THE CLAIM IS EVIDENCE (RE-CHECKED) AND THE NO-SNAPSHOT BOUND
// ---------------------------------------------------------------------------

const CLAIM = { teamId: 'goal-confirm-gate', generation: 1265, at: PAUSE_AT, goalId: 'goal-b', goalRevision: 3 }

test('H8② t55: a leftover claim from an earlier boot is RE-CHECKED against the live ledger before anything happens', () => {
  const live = { goalId: 'goal-b', phase: 'paused', updatedAt: PAUSE_AT + 5_000 }
  // ledger has the intent of this boot in scope, the same team, the same goal ⇒ valid
  assert.equal(pauseClaimStillValid(CLAIM, [{ teamId: 'goal-confirm-gate', sessionId: 'session-c', at: PAUSE_AT, generation: 1265 }], 'session-c', live, live, { currentGeneration: 1266 }), true)
  // ledger is EMPTY (the pause intent is gone / out of scope) ⇒ invalid
  assert.equal(pauseClaimStillValid(CLAIM, [], 'session-c', live, live, { currentGeneration: 1266 }), false)
  // the ledger names ANOTHER team only ⇒ invalid
  assert.equal(pauseClaimStillValid(CLAIM, [{ teamId: 'other-team', sessionId: 'session-c', at: PAUSE_AT, generation: 1265 }], 'session-c', live, live, { currentGeneration: 1266 }), false)
  // the intent is OUT OF SCOPE (two generations later) ⇒ invalid
  assert.equal(pauseClaimStillValid(CLAIM, [{ teamId: 'goal-confirm-gate', sessionId: 'session-c', at: PAUSE_AT, generation: 1265 }], 'session-c', live, live, { currentGeneration: 1267 }), false)
  // a bare true is not evidence
  assert.equal(pauseClaimStillValid(true, [{ teamId: 'goal-confirm-gate', sessionId: 'session-c', at: PAUSE_AT, generation: 1265 }], 'session-c', live, live, { currentGeneration: 1266 }), false)
  assert.equal(pauseClaimOf({ goalPausedByUs: true }), null)
  assert.deepEqual(pauseClaimOf({ goalPausedByUs: CLAIM }), CLAIM)
})

test('H8② t55: the evidence object survives a checkpoint round-trip; a legacy boolean is dropped', () => {
  const state = { bootId: 'b1', sessions: { 'session-c': { sessionId: 'session-c', goalPausedByUs: CLAIM } } }
  const round = normalizeState(JSON.parse(JSON.stringify(state)), PAUSE_AT).state
  assert.deepEqual(round.sessions['session-c'].goalPausedByUs, CLAIM)
  const legacy = normalizeState(JSON.parse(JSON.stringify({ bootId: 'b1', sessions: { 'session-c': { sessionId: 'session-c', goalPausedByUs: true } } })), PAUSE_AT).state
  assert.equal(pauseClaimOf(legacy.sessions['session-c']), null, 'a boolean claim is not evidence')
})

// ---------------------------------------------------------------------------
// t55 — LA: bootWake / bootHygiene are top-level fields of the checkpoint
// ---------------------------------------------------------------------------

test('LA t55: bootWake and bootHygiene survive a checkpoint round-trip with NO repair flag and no warning', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ar-t55-la-'))
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }) } catch {} })
  const file = path.join(dir, 'state.json')
  const now = PAUSE_AT
  let empty = null
  {
    // the canonical empty state, written once and read back, is the base
    const written = normalizeState(undefined, now).state
    writeState(file, written, now)
    empty = written
  }
  setBootWake(empty, { rule: 'cycle', requestersAdded: ['session-c'], candidates: ['session-c', 'session-d'], now })
  empty.bootHygiene = { removed: [], bytes: 0 }
  writeState(file, empty, now)
  const back = readState(file)
  assert.deepEqual(back.state.bootWake, empty.bootWake, 'bootWake is read back exactly')
  assert.deepEqual(back.state.bootHygiene, { removed: [], bytes: 0 }, 'bootHygiene is read back')
  assert.notEqual(back.repaired, true, 'no repair is flagged for either key')
  // normalizeState directly: neither key counts as unknown
  const again = normalizeState(JSON.parse(JSON.stringify(empty)), now)
  assert.equal(again.repaired, false)
})


// ---------------------------------------------------------------------------
// t56 — F1/F2/F3/F4: checkpoint fields that were written but never read back
// ---------------------------------------------------------------------------

test('F1 t56: resumeGoneAttempts survives a checkpoint read (a number is kept, null is kept)', () => {
  const raw = { version: STATE_VERSION, bootId: 'b', sessions: {
    a: { sessionId: 'a', resumeGoneAttempts: 2 },
    b: { sessionId: 'b', resumeGoneAttempts: null },
    c: { sessionId: 'c' },
  } }
  const { state, repaired } = normalizeState(raw, 5)
  assert.equal(state.sessions.a.resumeGoneAttempts, 2, 'the zombie counter is read back (it used to be dropped every read)')
  assert.equal(state.sessions.b.resumeGoneAttempts, null)
  assert.equal(state.sessions.c.resumeGoneAttempts, undefined)
  assert.equal(repaired, false)
  // and it is written through a state file round trip
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ar-t56-f1-'))
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(raw), 'utf8')
  const back = readState(path.join(dir, 'state.json'))
  assert.equal(back.state.sessions.a.resumeGoneAttempts, 2)
})

test('F2 t56: bootHandover is read back from the checkpoint (writeState → readState, repaired false)', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ar-t56-f2-'))
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }) } catch {} })
  const file = path.join(dir, 'state.json')
  const now = PAUSE_AT
  const state = normalizeState(undefined, now).state
  state.bootHandover = { requestedAt: PAUSE_AT, requesters: ['session-c', 'session-d'], bySessionId: 'session-c', at: PAUSE_AT + 5, bootId: state.bootId }
  writeState(file, state, now)
  const back = readState(file)
  assert.deepEqual(back.state.bootHandover, state.bootHandover, 'bootHandover survives the round trip')
  assert.notEqual(back.repaired, true, 'no repair flagged for bootHandover')
})

test('F3 t56: adoptionSkipped keeps ONE row per refusal even when two sessions alternate; an old duplicate file is collapsed on read', () => {
  const state = {}
  for (let i = 0; i < 3; i += 1) {
    recordAdoptionSkipped(state, { sessionId: 's-a', goalId: 'g-a', reason: 'the recorded goal phase says this goal must stay quiet', now: 100 + i })
    recordAdoptionSkipped(state, { sessionId: 's-b', goalId: 'g-b', reason: 'the recorded goal phase says this goal must stay quiet', now: 200 + i })
  }
  assert.equal(state.adoptionSkipped.length, 2, 'A, B, A, B, A, B → two rows')
  assert.deepEqual(state.adoptionSkipped.map((row) => row.sessionId).sort(), ['s-a', 's-b'])
  assert.equal(state.adoptionSkipped.find((row) => row.sessionId === 's-a').at, 102, 'the repeat refreshed the timestamp')
  const raw = { version: STATE_VERSION, bootId: 'b', adoptionSkipped: [
    { sessionId: 's-a', goalId: 'g', reason: 'x', at: 1 },
    { sessionId: 's-b', goalId: 'g', reason: 'x', at: 2 },
    { sessionId: 's-a', goalId: 'g', reason: 'x', at: 3 },
    { sessionId: 's-b', goalId: 'g', reason: 'x', at: 4 },
  ] }
  const { state: norm } = normalizeState(raw, 10)
  assert.equal(norm.adoptionSkipped.length, 2, 'a file written by the old dedupe is collapsed on read')
  assert.equal(norm.adoptionSkipped.find((row) => row.sessionId === 's-a').at, 3)
  assert.equal(norm.adoptionSkipped.find((row) => row.sessionId === 's-b').at, 4)
})

test('F4 t56: beginBoot clears pending AND interrupted on subagent-owned leftovers (the ones that sat interrupted for ever)', () => {
  const state = normalizeState(undefined, 1000).state
  const marker = 'session/agent-busy: session "x" is owned by subagent routing'
  state.sessions.c1 = { sessionId: 'c1', pendingResume: true, pendingSince: 5, interrupted: true, interruptedAt: 5, lastResumeError: marker, reasons: ['turn'] }
  state.sessions.c2 = { sessionId: 'c2', pendingResume: false, interrupted: true, interruptedAt: 5, lastResumeError: marker, reasons: ['turn'] }
  const out = beginBoot(state, { pid: 9999, now: 2000 })
  assert.equal(out.isNewBoot, true)
  for (const id of ['c1', 'c2']) {
    assert.equal(state.sessions[id].pendingResume, false, id + ': not pending')
    assert.equal(state.sessions[id].interrupted, false, id + ': no longer marked interrupted')
    assert.equal(state.sessions[id].interruptedAt, null)
    assert.ok(state.sessions[id].reasons.includes('subagent-owner'))
  }
})


// ---------------------------------------------------------------------------
// t57 — F5: bootHandover COUNTS ONLY IN THE BOOT THAT TOOK IT
// ---------------------------------------------------------------------------

/** A state in boot A with a request, its handover remembered and snapshotted. */
function bootWithSnapshot(bootId, now) {
  const state = normalizeState(undefined, now).state
  state.bootId = bootId
  state.bootPid = 111
  requestRestart(state, { reason: 'I asked for this', bySessionId: 'session-r', now })
  rememberRestartHandover(state, now)
  snapshotBootHandover(state, now)
  return state
}

/** The requester's turn ended after the request was settled: does its entry survive markIdle? */
function settledThenIdle(state, now) {
  markRunning(state, { sessionId: 'session-r', reason: 'turn', now: now + 10 })
  const entry = state.sessions['session-r']
  if (entry) { entry.pendingResume = false; entry.interrupted = false; entry.running = true }
  markIdle(state, 'session-r', { now: now + 20 })
  return state.sessions['session-r'] !== undefined
}

test('F5 t57: the snapshot protects the requester in the boot that took it, and NOT in the next boot (different bootId)', () => {
  const now = PAUSE_AT
  const state = bootWithSnapshot('boot-A', now)
  assert.equal(state.bootHandover.bootId, 'boot-A', 'the snapshot names the boot that took it')
  // the boot settles the request: restart is gone, the snapshot stays (t26 / F2)
  state.restart = null
  delete state.restartHandover
  assert.equal(settledThenIdle(state, now), true, 'same boot: the settled request still protects the entry')
  // NEXT BOOT: beginBoot gives the state a new bootId. The old snapshot must not count.
  const next = JSON.parse(JSON.stringify(state))
  next.bootId = 'boot-B'
  const kept = settledThenIdle(next, now + 30_000)
  assert.equal(kept, false, 'next boot: the previous boot\'s snapshot no longer keeps the requester entry')
  assert.equal(next.sessions['session-r'], undefined)
})

test('F5 t57: a CANCELLED request does not protect the requester in the next boot either', () => {
  const now = PAUSE_AT
  const state = bootWithSnapshot('boot-A', now)
  // cancelRestart removes the LIVE record; the snapshot of this boot remains (same-boot settlement needs it)
  state.restart = null
  delete state.restartHandover
  assert.equal(settledThenIdle(state, now), true, 'within the same boot the snapshot still counts')
  const next = JSON.parse(JSON.stringify(state))
  next.bootId = 'boot-B'
  assert.equal(settledThenIdle(next, now + 30_000), false, 'one boot later a cancelled request keeps nothing alive')
})

// ---------------------------------------------------------------------------
// t57 — L-B / L-D: the no-snapshot fallback, refined
// ---------------------------------------------------------------------------

const CONFIRMED_NO_SNAPSHOT = [{ teamId: 'goal-confirm-gate', sessionId: 'session-c', at: PAUSE_AT, generation: 1265, status: 'paused', lastConfirmed: { generation: 1265, at: PAUSE_AT, sessionId: 'session-c' } }]

test('F8 t58: the one-hour relaxation is WITHDRAWN — every record without a snapshot gets the same 15 minutes, confirmed by the host or not', () => {
  const MIN = 60 * 1000
  const recorded = (dt) => stateWith({ recordedGoal: { goalId: 'goal-b', phase: 'paused', updatedAt: PAUSE_AT + dt } })
  // 20 minutes after the pause, CONFIRMED but without a snapshot: the user may
  // have paused the same goal — NOT claimed (this is the case L-B got wrong).
  const confirmed20 = recorded(20 * MIN)
  adoptDisarmedGoals(confirmed20, { now: BOOT_AT + 20 * MIN + 1000, getGoal: () => undefined, pausedTeams: CONFIRMED_NO_SNAPSHOT })
  assert.notEqual(confirmed20.sessions['session-c'].pendingResume, true, '20 minutes later even a confirmed record without a snapshot is NOT ours: the user\'s pause is not revoked')
  assert.match(String(confirmed20.adoptionSkipped[0]?.reason ?? ''), /not resumable|stay quiet/)
  // an unconfirmed intent at the same 20 minutes → also not ours
  const unconfirmed20 = recorded(20 * MIN)
  adoptDisarmedGoals(unconfirmed20, { now: BOOT_AT + 20 * MIN + 1000, getGoal: () => undefined, pausedTeams: OUR_PAUSE })
  assert.notEqual(unconfirmed20.sessions['session-c'].pendingResume, true)
  // within fifteen minutes BOTH are still ours: the bound is the same rule
  for (const [label, pausedTeams] of [['confirmed', CONFIRMED_NO_SNAPSHOT], ['unconfirmed', OUR_PAUSE]]) {
    const near = recorded(10 * MIN)
    adoptDisarmedGoals(near, { now: BOOT_AT + 10 * MIN + 1000, getGoal: () => undefined, pausedTeams })
    assert.equal(near.sessions['session-c'].pendingResume, true, label + ': ten minutes after our pause is our flip')
  }
  // the constant for the confirmed relaxation is gone: one bound for everything
  assert.equal(OWN_TEAM_PAUSE_MAX_LAG_MS, 15 * MIN)
})

test('L-D t57: a paused goal with NO timestamp at all is never claimed — neither an unconfirmed intent nor a confirmed one', () => {
  for (const [label, pausedTeams] of [['unconfirmed intent', OUR_PAUSE], ['confirmed without snapshot', CONFIRMED_NO_SNAPSHOT]]) {
    const state = stateWith({ recordedGoal: { goalId: 'goal-b', phase: 'paused' } }) // no updatedAt / pausedAt
    adoptDisarmedGoals(state, { now: BOOT_AT, getGoal: () => undefined, pausedTeams })
    assert.notEqual(state.sessions['session-c'].pendingResume, true, label + ': an undated quiet is not ours')
    assert.match(String(state.adoptionSkipped[0]?.reason ?? ''), /not resumable|stay quiet/)
  }
})


// ---------------------------------------------------------------------------
// t58 — F9①: WHO THIS BOOT IS ABOUT — a snapshot of an earlier boot names nobody
// ---------------------------------------------------------------------------

test('F9① t58: bootInvolvedOf includes the plan candidates and live requesters, and the handover snapshot ONLY of THIS boot', () => {
  const base = { bootId: 'boot-B', restartHandover: { requestedAt: PAUSE_AT, requesters: ['live-requester'] } }
  // the snapshot of an EARLIER boot is ignored
  const previous = bootInvolvedOf({ ...base, bootHandover: { requestedAt: PAUSE_AT, requesters: ['old-boot-session'], bootId: 'boot-A' } }, ['candidate-1'])
  assert.deepEqual([...previous].sort(), ['candidate-1', 'live-requester'], 'the previous boot snapshot requesters are NOT merged into this boot')
  assert.equal(previous.has('old-boot-session'), false)
  // the snapshot taken by THIS boot is included (same bootId)
  const same = bootInvolvedOf({ ...base, bootHandover: { requestedAt: PAUSE_AT, requesters: ['same-boot-session'], bootId: 'boot-B' } }, ['candidate-1'])
  assert.deepEqual([...same].sort(), ['candidate-1', 'live-requester', 'same-boot-session'])
  // with no snapshot at all only candidates + live requesters
  assert.deepEqual([...bootInvolvedOf(base, [])].sort(), ['live-requester'])
})


// ---------------------------------------------------------------------------
// t59 — A: THE NEW PROCESS MUST NOT RUN THE OLD RESTART'S POLLER WHILE THE
// BOOT RECOVERY IS STILL BRINGING THINGS BACK. (gen 1272 field: the poller
// disarmed the captain's goal and paused the team again 11 s after
// bootStartedAt, on top of the recovery pass that was resuming them.)
// ---------------------------------------------------------------------------

const sleepA = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** A Cordis-shaped fake for one new-process boot: records every timer. */
function bootContext({ agents = [], goal = undefined, onDisarm = () => {}, onResume = () => {}, onGoalGet = null } = {}) {
  const intervals = []
  const timeouts = []
  const ctx = {
    logger: Object.assign(() => undefined, { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined }),
    fiber: { state: 2 },
    agents: {
      list: () => agents,
      roots: () => agents,
      get: (id) => agents.find((agent) => agent.id === String(id)),
    },
    goals: {
      get: (target) => {
        if (typeof onGoalGet === 'function') onGoalGet(target)
        return goal && target && target.id === goal.owner ? goal.goal : undefined
      },
      disarm: (target) => { onDisarm(target && target.id); return undefined },
      resume: (target, revision) => { onResume(target && target.id, revision); return undefined },
      pause: () => undefined,
      block: () => undefined,
    },
    tools: { register: () => () => {}, guard: () => () => {} },
    get: () => undefined,
    on: () => () => {},
    effect: (fn) => { try { const d = fn(); return () => { if (typeof d === 'function') d() } } catch { return () => {} } },
    interval: (fn, ms) => { const timer = { fn, ms, disposed: false }; intervals.push(timer); return () => { timer.disposed = true } },
    timeout: (fn, ms) => { const timer = { fn, ms, disposed: false }; timeouts.push(timer); return () => { timer.disposed = true } },
    provide: () => undefined,
    emit: () => undefined,
  }
  return { ctx, intervals, timeouts }
}

/** A checkpoint of an earlier boot (bootPid 1 ≠ this process) with a restart that was queued. */
function newBootStateFile(t, label, { restartRequestedAt = Date.now() - 1000, sessions = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ar-t59-' + label + '-'))
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }) } catch {} })
  const file = path.join(dir, 'state.json')
  const state = {
    version: 1,
    bootId: 'boot-old',
    bootPid: 1,
    bootStartedAt: Date.now() - 60000,
    generation: 10,
    phase: 'deferred',
    restart: {
      generation: 11,
      requestedAt: restartRequestedAt,
      reason: 'queued before the restart, never executed',
      bySessionId: 'session-requester',
      resume: true,
      attempt: 0,
      failedAttempts: 0,
      notBefore: 0,
      requesters: [{ sessionId: 'session-requester', requestedAt: restartRequestedAt, reason: 'queued before the restart, never executed', resume: true }],
      parkGoals: true,
      skipBackup: false,
    },
    restartCycleStartedAt: restartRequestedAt,
    sessions,
  }
  fs.writeFileSync(file, JSON.stringify(state), 'utf8')
  return { dir, file }
}

test('A t59: at activation of a NEW boot rearmPendingRestart does not start the poller — the boot recovery owns the inherited request', (t) => {
  const { file } = newBootStateFile(t, 'rearm')
  const made = bootContext({
    agents: [{ id: 'session-other', status: 'running', cwd: os.tmpdir() }],
    goal: { owner: 'session-other', goal: { id: 'goal-1', revision: 2, phase: 'active', activation: 'armed', roundsStarted: 0, maxGoalRounds: 10 } },
  })
  const runtime = apply(made.ctx, {
    stateFile: file, recoveryDelayMs: 0, enabled: true, resumeOnBoot: true, maxSessions: 4,
    deferPollMs: 250, settleMs: 10000, forceRestartWhenBusy: false,
  })
  assert.ok(made.timeouts.some((entry) => entry.ms === 0), 'the boot recovery pass of the new process is scheduled')
  assert.equal(made.intervals.filter((entry) => entry.ms === 250 && entry.disposed === false).length, 0, 'no poller runs before the recovery has settled the request')
  assert.deepEqual(runtime.rearmPendingRestart(), { armed: false, why: 'boot-recovery-takes-over' }, 'the inherited request is the recovery\'s, not the poller\'s')
  assert.equal(made.intervals.filter((entry) => entry.ms === 250).length, 0, 'and calling rearm again still starts nothing')
  assert.ok(runtime.state.restart, 'the request itself is still on record for the recovery to settle')
})

test('A t59: while the boot recovery pass is running, tick does not disarm the armed goal, does not stamp PAUSING and does not pause the team again', (t) => {
  // A workspace with one paused team whose captain is the running armed-goal session.
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ar-t59-ws-'))
  t.after(() => { try { fs.rmSync(ws, { recursive: true, force: true }) } catch {} })
  const teamDir = path.join(ws, TEAM_DIR_NAME, 'alpha')
  fs.mkdirSync(teamDir, { recursive: true })
  fs.writeFileSync(path.join(teamDir, 'team.json'), JSON.stringify({
    id: 'alpha', name: 'alpha', captainSessionId: 'session-other', halted: false, phase: null,
    runtimeControl: { status: 'paused', revision: 3, updatedAt: Date.now() - 5000 },
    tasks: [{ id: 't1', status: 'in_progress' }],
  }), 'utf8')
  const { file } = newBootStateFile(t, 'tick', {
    sessions: { 'session-requester': { sessionId: 'session-requester', running: false, pendingResume: false, reasons: ['restart-requested'], updatedAt: Date.now() - 1000 } },
  })
  const disarmed = []
  const made = bootContext({
    agents: [
      { id: 'session-other', status: 'running', cwd: ws },
      { id: 'session-requester', status: 'idle', cwd: ws },
    ],
    goal: { owner: 'session-other', goal: { id: 'goal-1', revision: 2, phase: 'active', activation: 'armed', roundsStarted: 0, maxGoalRounds: 10 } },
    onDisarm: (id) => disarmed.push(id),
  })
  const runtime = apply(made.ctx, {
    stateFile: file, recoveryDelayMs: 0, enabled: true, resumeOnBoot: true, maxSessions: 4,
    deferPollMs: 250, settleMs: 10000, forceRestartWhenBusy: false,
  })
  // What recoverAfterRestart sets from its first step until it settles the inherited request.
  runtime.state.phase = 'recovering'
  for (let round = 0; round < 3; round += 1) {
    const outcome = runtime.tick()
    assert.equal(outcome && outcome.skipped, 'boot-recovery-running', 'the idle gate stands back while the recovery pass runs')
  }
  assert.deepEqual(disarmed, [], 'no goal was disarmed by a tick during the recovery')
  const ledger = readPauseLedger(file)
  assert.equal(Object.prototype.hasOwnProperty.call(ledger, 'alpha'), false, 'no PAUSING stamp was written for the team the recovery is resuming')
  // Once the recovery pass is over and the phase is no longer 'recovering', the gate runs again.
  runtime.state.phase = 'running'
  const after = runtime.tick()
  assert.notEqual(after && after.skipped, 'boot-recovery-running', 'the gate resumes when the recovery is not running')
})

test('A t59: a request queued and never executed is still carried out after the new boot — the recovery\'s keep branch starts the poller', async (t) => {
  const { file } = newBootStateFile(t, 'keep', { restartRequestedAt: Date.now() - 1000 })
  const made = bootContext({ agents: [] })
  const runtime = apply(made.ctx, {
    stateFile: file, recoveryDelayMs: 0, enabled: true, resumeOnBoot: true, maxSessions: 4,
    deferPollMs: 250, settleMs: 0, restartGraceMs: 0, forceRestartWhenBusy: false,
    restartMode: 'command', restartCommand: 'echo restart', rollbackTimeoutMs: 1000,
    backupOnRestart: false, backupIncludePlugins: false,
  })
  assert.equal(made.intervals.filter((entry) => entry.ms === 250).length, 0, 'nothing polls before the recovery pass')
  const boot = made.timeouts.find((entry) => entry.ms === 0)
  assert.ok(boot, 'the recovery pass is scheduled')
  boot.fn()
  await sleepA(150)
  assert.ok(runtime.state.restart, 'the never-executed fresh request is kept, not dropped')
  assert.ok(made.intervals.some((entry) => entry.ms === 250 && entry.disposed === false), 'and polling is re-armed so this boot carries it out')
})


test('A t61: tick is held back from the first moment of the recovery pass — while the plan is still being computed and phase is not yet recovering', async (t) => {
  // The t60 review gap: t59's guard read state.phase === 'recovering', which is
  // set only AFTER bootRecoveryPlan. Here the plan itself calls goals.get for a
  // candidate and a tick lands right there: the pass has begun, the phase is
  // still the persisted one, and the gate must ALREADY stand back.
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ar-t61-ws-'))
  t.after(() => { try { fs.rmSync(ws, { recursive: true, force: true }) } catch {} })
  const requestedAt = Date.now() - 10000
  const { file } = newBootStateFile(t, 'window', {
    restartRequestedAt: requestedAt,
    sessions: {
      'session-cand': { sessionId: 'session-cand', running: false, pendingResume: false, reasons: ['restart-blocking'], updatedAt: Date.now() - 2000 },
    },
  })
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'))
  doc.disarmedGoals = {
    'session-cand': { goalId: 'goal-cand', disarmedAt: requestedAt + 5000, resumedAt: null, reason: 'restart-blocking', cycle: doc.restart.generation, goalRevision: 2 },
  }
  fs.writeFileSync(file, JSON.stringify(doc), 'utf8')

  let runtime
  let triggered = false
  let phaseSeen = null
  let observed = null
  const disarmed = []
  const made = bootContext({
    agents: [
      { id: 'session-other', status: 'running', cwd: ws },
      { id: 'session-cand', status: 'idle', cwd: ws },
    ],
    goal: { owner: 'session-other', goal: { id: 'goal-1', revision: 2, phase: 'active', activation: 'armed', roundsStarted: 0, maxGoalRounds: 10 } },
    onDisarm: (id) => disarmed.push(id),
    onGoalGet: (target) => {
      if (triggered || !target || target.id !== 'session-cand' || !runtime) return
      triggered = true
      phaseSeen = runtime.state.phase
      observed = runtime.tick()
    },
  })
  runtime = apply(made.ctx, {
    stateFile: file, recoveryDelayMs: 0, enabled: true, resumeOnBoot: true, maxSessions: 4,
    deferPollMs: 250, settleMs: 10000, forceRestartWhenBusy: false,
  })
  const boot = made.timeouts.find((entry) => entry.ms === 0)
  assert.ok(boot, 'the recovery pass is scheduled')
  boot.fn()
  await sleepA(120)
  assert.equal(triggered, true, 'the plan asked goals.get about the candidate while it was computing')
  assert.notEqual(phaseSeen, 'recovering', 'the tick landed BEFORE setPhase(recovering) — the window t59 did not cover')
  assert.equal(observed && observed.skipped, 'boot-recovery-running', 'and it was still skipped: the pass owns the gate from its first instant')
  assert.deepEqual(disarmed, [], 'no goal was disarmed during the plan')
  assert.equal(runtime.recoveryInFlight, false, 'the pass cleared its flag when it was over')
  const after = runtime.tick()
  assert.notEqual(after && after.skipped, 'boot-recovery-running', 'after the pass the gate decides again')
})
