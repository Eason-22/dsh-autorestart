/**
 * THE RECOVERY'S EVIDENCE MUST OUTLIVE THE SESSION ENTRY (2026-12-15, t47).
 *
 * THE FIELD READING (gen 1265): the requester `session-eb08a318…` was running
 * again, but its entry was a blank sheet — `lastRecoveryAction: null`,
 * `lastResumeAt: null`, `resumeAttempts: 0`, `reasons: ["turn"]` — and
 * `recoveredSessions: []`. The session entry had been rebuilt from scratch by a
 * later turn, and the boot's own record went with it.
 *
 * TWO PLACES NOW HOLD THE TRUTH, and neither depends on the entry's life:
 *   - `last-recovery.json.results` — one line per candidate the recovery touched;
 *   - `state.recoveryLedger[sessionId]` — mirrored by `setRecoveryOutcome`; a
 *     rebuilt entry gets `lastRecoveryAction` / `lastRecoveryDetail` back in
 *     `markRunning`.
 *
 * ESM only, Node builtins only.
 */

import './_tmp-guard.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { apply } from '../index.js'
import { RECOVERY_LEDGER_LIMIT, RECOVERY_LEDGER_MAX_AGE_MS, markIdle, markRunning, normalizeState, setRecoveryOutcome } from '../lib/checkpoint.js'
import { PAUSE_STATES, stampPausedTeam } from '../lib/pause-ledger.js'
import { rememberTeamWorkspaces } from '../lib/agent-teams-recovery.js'

const NOW = Date.now()
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** A state file: one requester, one pending restart. */
function stateFile(t, label, { sessionId = 'session-requester', withEntry = true, running = false, pending = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-ar-t47-${label}-`))
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }) } catch {} })
  const file = path.join(dir, 'state.json')
  const state = {
    version: 1,
    bootId: 'boot-old',
    bootPid: 1,
    bootStartedAt: NOW - 60_000,
    generation: 10,
    phase: 'deferred',
    restart: {
      generation: 11,
      requestedAt: NOW - 50_000,
      reason: 'the user asked for this restart',
      bySessionId: sessionId,
      resume: true,
      attempt: 0,
      softWarned: false,
      failedAttempts: 0,
      notBefore: 0,
      requesters: [{ sessionId, requestedAt: NOW - 50_000, reason: 'the user asked for this restart', resume: true }],
      parkGoals: true,
      skipBackup: false,
    },
    restartCycleStartedAt: NOW - 50_000,
    sessions: withEntry
      ? {
          [sessionId]: {
            sessionId,
            running,
            pendingResume: pending,
            reasons: ['restart-requested'],
            updatedAt: NOW - 50_000,
            lastResumeAt: null,
            lastResumeError: null,
            interrupted: false,
            interruptedAt: null,
          },
        }
      : {},
  }
  fs.writeFileSync(file, JSON.stringify(state), 'utf8')
  return { dir, file, sessionId }
}

function mount(file, { liveIds = [], throwOnFinished = false, sessionController = undefined, config = {}, goals = undefined } = {}) {
  const timeouts = []
  const agents = {
    list: () => liveIds.map((id) => ({ id, status: 'idle' })),
    roots: () => liveIds.map((id) => ({ id, status: 'idle' })),
    get: (id) => (liveIds.includes(String(id)) ? { id, status: 'idle' } : undefined),
  }
  const ctx = {
    logger: Object.assign(() => undefined, {
      info: (...args) => {
        if (throwOnFinished && String(args[0]).includes('recovery finished')) throw new Error('injected: the recovery pass failed at its last step')
      },
      warn: () => undefined,
      error: () => undefined,
    }),
    fiber: { state: 2 },
    agents,
    goals: goals !== undefined ? goals : { get: () => undefined, resume: () => undefined, pause: () => undefined, block: () => undefined },
    ...(sessionController !== undefined ? { sessionController } : {}),
    tools: { register: () => () => {}, guard: () => () => {} },
    get: () => undefined,
    on: () => () => {},
    effect: (fn) => { const d = fn(); return () => { if (typeof d === 'function') d() } },
    interval: (fn, ms) => { timeouts.push({ fn, ms }); return () => {} },
    timeout: (fn, ms) => { timeouts.push({ fn, ms }); return () => {} },
    provide: () => undefined,
    emit: () => undefined,
  }
  const runtime = apply(ctx, { stateFile: file, recoveryDelayMs: 0, enabled: true, resumeOnBoot: true, maxSessions: 4, ...config })
  return { runtime, timeouts }
}

async function runBoot(timeouts, waitMs = 150) {
  const boot = timeouts.find((entry) => entry.ms === 0) ?? timeouts[0]
  assert.ok(boot, 'the boot pass is scheduled')
  boot.fn()
  await sleep(waitMs)
}

const readRecord = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'last-recovery.json'), 'utf8'))

// ---------------------------------------------------------------------------
// ① ALREADY LIVE, THEN THE ENTRY IS REBUILT BY THE NEXT TURN
// ---------------------------------------------------------------------------

test('① an already-live requester keeps its evidence after markIdle + markRunning rebuild the entry', async (t) => {
  const { dir, file, sessionId } = stateFile(t, 'live', { withEntry: true, running: false, pending: false })
  const { runtime, timeouts } = mount(file, { liveIds: [sessionId] })
  await runBoot(timeouts)

  // The boot saw it alive and said so.
  assert.equal(runtime.state.sessions[sessionId].lastRecoveryAction, 'already-live', 'the entry said already-live')
  const record = readRecord(dir)
  assert.ok(Array.isArray(record.results), 'the recovery record carries a per-candidate results list')
  const line = record.results.find((item) => item.sessionId === sessionId)
  assert.ok(line, `the requester is in results: ${JSON.stringify(record.results)}`)
  assert.equal(line.action, 'already-live')

  // THE NEXT TURN: the host starts running this session — idle then running.
  markIdle(runtime.state, sessionId, { now: Date.now() })
  markRunning(runtime.state, { sessionId, reason: 'turn', now: Date.now() })
  const entry = runtime.state.sessions[sessionId]
  assert.ok(entry, 'the entry exists (rebuilt if it was deleted)')
  assert.equal(entry.lastRecoveryAction, 'already-live', 'the rebuilt entry carries the recovery evidence')
  assert.ok(Number(entry.resumeAttempts) >= 1, `resumeAttempts survived: ${entry.resumeAttempts}`)
})

// ---------------------------------------------------------------------------
// ② A PROMPT-CONTINUATION WAKE, THEN A NEW TURN
// ---------------------------------------------------------------------------

test('② prompt-continuation evidence survives a new turn and a state round-trip', () => {
  const state = { sessions: {} }
  setRecoveryOutcome(state, 'session-c', { action: 'prompt-continuation', detail: 'the continuation prompt was injected', now: NOW })
  assert.equal(state.sessions['session-c'].lastRecoveryAction, 'prompt-continuation')
  // the ledger is a top-level key, kept apart from the entry
  assert.equal(state.recoveryLedger['session-c'].action, 'prompt-continuation')

  // THE ENTRY DIES AND COMES BACK: a plain delete, then a new turn.
  delete state.sessions['session-c']
  markRunning(state, { sessionId: 'session-c', reason: 'turn', now: NOW + 1000 })
  assert.equal(state.sessions['session-c'].lastRecoveryAction, 'prompt-continuation', 'restored onto the rebuilt entry')

  // AND THROUGH A PERSIST/RELOAD: normalizeState keeps the ledger.
  const reloaded = normalizeState(JSON.parse(JSON.stringify(state)), NOW + 2000).state
  assert.ok(reloaded.recoveryLedger && reloaded.recoveryLedger['session-c'], 'the ledger is in the checkpoint format')
  assert.equal(reloaded.recoveryLedger['session-c'].action, 'prompt-continuation')
})

// ---------------------------------------------------------------------------
// ③ A REQUESTER WITH NO ENTRY AT BOOT GETS ONE, AND AN ACTION
// ---------------------------------------------------------------------------

test('③ a requester with no entry at boot is created and gets an action (or at least not-attempted)', async (t) => {
  const { dir, file, sessionId } = stateFile(t, 'noentry', { withEntry: false })
  const { runtime, timeouts } = mount(file, { liveIds: [] })
  await runBoot(timeouts)

  const entry = runtime.state.sessions[sessionId]
  assert.ok(entry, 'the boot created an entry for the requester')
  assert.ok(typeof entry.lastRecoveryAction === 'string' && entry.lastRecoveryAction !== '', `an action is recorded: ${JSON.stringify(entry)}`)
  const record = readRecord(dir)
  assert.ok(record.results.some((item) => item.sessionId === sessionId && typeof item.action === 'string'), `results names it: ${JSON.stringify(record.results)}`)
})

// ---------------------------------------------------------------------------
// t52 — M5: the request waited 2 HOURS; the entry still survives the housekeeping
// ---------------------------------------------------------------------------

test('t52 M5 / t53 M7: a request that waited two hours — after a recovery of THIS boot the entry survives markIdle with its evidence', () => {
  const TWO_HOURS = 2 * 60 * 60 * 1000
  const state = {
    restart: null,
    bootId: 'boot-current',
    restartHandover: { requestedAt: NOW - TWO_HOURS, requesters: ['session-r'], bySessionId: 'session-r' },
    bootHandover: { requestedAt: NOW - TWO_HOURS, requesters: ['session-r'], bySessionId: 'session-r', at: NOW },
    recoveryLedger: { 'session-r': { action: 'already-live', detail: 'the host had already revived this session', at: NOW, bootId: 'boot-current' } },
    sessions: {
      'session-r': { sessionId: 'session-r', running: true, pendingResume: false, pendingSince: null, updatedAt: NOW, lastResumeAt: NOW, resumeAttempts: 1, lastRecoveryAction: 'already-live', lastRecoveryDetail: 'the host had already revived this session' },
    },
  }
  // the request is 2 h old: the 60-minute requester cap has expired long ago
  markIdle(state, 'session-r', { now: NOW + 1000 })
  assert.ok(state.sessions['session-r'], 'the entry the recovery just handled is still there')
  assert.equal(state.sessions['session-r'].lastRecoveryAction, 'already-live', 'with its recovery evidence')
})

test('t52 M5: a session with NO recent recovery is still housekept (the protection is not a blanket keep)', () => {
  const state = {
    restart: null,
    sessions: { 'session-old': { sessionId: 'session-old', running: true, pendingResume: false, updatedAt: NOW, goal: null } },
  }
  markIdle(state, 'session-old', { now: NOW + 1000 })
  assert.equal(state.sessions['session-old'], undefined)
})

// ---------------------------------------------------------------------------
// t52 — M3: the pass THROWS after handling sessions; the results are not empty
// ---------------------------------------------------------------------------

test('t52 M3: when recoverSession throws for a session, last-recovery.json records that session as threw', async (t) => {
  const { dir, file, sessionId } = stateFile(t, 'threw', { withEntry: true, running: false, pending: true })
  // A session controller whose resolveAgent access throws: recoverSession cannot
  // finish for this session. The per-session catch must leave a trace in results.
  const throwing = { get resolveAgent() { throw new Error('injected: session controller broke') } }
  const { timeouts } = mount(file, { liveIds: [], sessionController: throwing })
  await runBoot(timeouts)
  const record = readRecord(dir)
  assert.ok(Array.isArray(record.results), 'results present on the failure path')
  const line = record.results.find((item) => item.sessionId === sessionId)
  assert.ok(line, `the failing session is listed: ${JSON.stringify(record.results)}`)
  assert.equal(typeof line.action, 'string')
  assert.equal(line.action, 'threw', `the failure of this session is recorded as threw: ${JSON.stringify(record.results)}`)
})

// ---------------------------------------------------------------------------
// t53 — M7: THE RECOVERY LEDGER HAS A CEILING, AND ONLY THIS BOOT'S RECOVERY PROTECTS
// ---------------------------------------------------------------------------

test('M7① t53: 300 recovery notes are trimmed to RECOVERY_LEDGER_LIMIT — the newest survive', () => {
  const state = { bootId: 'boot-1', sessions: {} }
  for (let i = 0; i < 300; i += 1) setRecoveryOutcome(state, `session-${i}`, { action: 'already-live', detail: 'x', now: NOW + i })
  const ids = Object.keys(state.recoveryLedger)
  assert.equal(ids.length, RECOVERY_LEDGER_LIMIT)
  assert.ok(ids.includes('session-299'), 'the newest is kept')
  assert.ok(!ids.includes('session-0'), 'the oldest is dropped')
  assert.ok(ids.includes(`session-${300 - RECOVERY_LEDGER_LIMIT}`))
  assert.ok(!ids.includes(`session-${300 - RECOVERY_LEDGER_LIMIT - 1}`))
})

test('M7② t53: a recovery of the PREVIOUS boot does not protect the entry in this boot — markIdle cleans it', () => {
  const state = {
    restart: null,
    bootId: 'boot-new',
    recoveryLedger: { 'session-prev': { action: 'already-live', detail: 'x', at: NOW, bootId: 'boot-old' } },
    sessions: { 'session-prev': { sessionId: 'session-prev', running: true, pendingResume: false, updatedAt: NOW } },
  }
  markIdle(state, 'session-prev', { now: NOW + 1000 })
  assert.equal(state.sessions['session-prev'], undefined, 'the previous boot\'s protection is not inherited')
  assert.ok(state.recoveryLedger['session-prev'], 'the history record itself stays readable')
})

test('M7③ t53: a recovery written under THIS boot protects the entry; the boot mark survives a state round-trip', () => {
  const state = { bootId: 'boot-1', restart: null, sessions: { 'session-x': { sessionId: 'session-x', running: true, pendingResume: false, updatedAt: NOW } } }
  setRecoveryOutcome(state, 'session-x', { action: 'already-live', detail: 'x', now: NOW })
  assert.equal(state.recoveryLedger['session-x'].bootId, 'boot-1')
  const reloaded = normalizeState(JSON.parse(JSON.stringify(state)), NOW + 1).state
  assert.equal(reloaded.recoveryLedger['session-x'].bootId, 'boot-1', 'the boot mark survives the checkpoint format')
  markIdle(reloaded, 'session-x', { now: NOW + 1000 })
  assert.ok(reloaded.sessions['session-x'], 'still protected within 24h in the same boot')
})

// ---------------------------------------------------------------------------
// t53 — M10: results[].at IS THE ACTION TIME; THE OUTER CATCH IS EXERCISED
// ---------------------------------------------------------------------------

test('M10① t53: results[].at is the time of the action, not the announcement (two batches, first action earlier)', async (t) => {
  const { dir, file, sessionId } = stateFile(t, 'attimes', { withEntry: true, running: false, pending: true })
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  raw.sessions['session-second'] = { ...raw.sessions[sessionId], sessionId: 'session-second' }
  fs.writeFileSync(file, JSON.stringify(raw), 'utf8')
  const { timeouts } = mount(file, { liveIds: [sessionId, 'session-second'], config: { maxSessions: 1, recoveryBatchDelayMs: 120 } })
  await runBoot(timeouts, 600)
  const record = readRecord(dir)
  assert.equal(record.results.length, 2, `both sessions handled: ${JSON.stringify(record.results)}`)
  const times = record.results.map((item) => item.at).sort((a, b) => a - b)
  assert.ok(times[1] - times[0] >= 80, `the first action happened one batch delay before the second: ${JSON.stringify(record.results)}`)
})

test('M10② t53: the chain AFTER recoverAfterRestart throws — last-recovery.json still lists what was handled plus a threw entry', async (t) => {
  const { dir, file, sessionId } = stateFile(t, 'outer-throw', { withEntry: true, running: false, pending: false })
  const { runtime, timeouts } = mount(file, { liveIds: [sessionId] })
  // The recovery pass finishes (recoveryProgress filled). Then the chain that
  // announces it reads the recorded sleep intent — make that read throw.
  // It throws ONCE: the success path dies there, the failure handler's own
  // restoreSleepIntent() call then reads `undefined` and goes on to announce.
  let thrownOnce = false
  Object.defineProperty(runtime.state, 'sleep', {
    configurable: true,
    enumerable: false,
    get() {
      if (!thrownOnce) { thrownOnce = true; throw new Error('injected: sleep state unavailable') }
      return undefined
    },
  })
  await runBoot(timeouts, 250)
  const record = readRecord(dir)
  assert.ok(Array.isArray(record.results), 'results present on the outer failure path')
  const handled = record.results.find((item) => item.sessionId === sessionId)
  assert.ok(handled, `the session that WAS handled is listed: ${JSON.stringify(record.results)}`)
  assert.equal(typeof handled.action, 'string')
  const threw = record.results.find((item) => item.action === 'threw')
  assert.ok(threw, `the failure itself is a result: ${JSON.stringify(record.results)}`)
  assert.match(String(threw.detail || ''), /injected|sleep state/)
})



test('M7′ t54: recovery records are ALSO trimmed by age — an old record is dropped on write and on read', () => {
  const state = { bootId: 'b1', sessions: {} }
  setRecoveryOutcome(state, 'old-session', { action: 'already-live', detail: 'x', now: NOW - RECOVERY_LEDGER_MAX_AGE_MS - 1000 })
  setRecoveryOutcome(state, 'fresh-session', { action: 'already-live', detail: 'y', now: NOW })
  assert.equal(state.recoveryLedger['old-session'], undefined, 'older than RECOVERY_LEDGER_MAX_AGE_MS → dropped on write')
  assert.ok(state.recoveryLedger['fresh-session'])
  const raw = { bootId: 'b1', recoveryLedger: { ancient: { action: 'x', at: NOW - RECOVERY_LEDGER_MAX_AGE_MS - 5000, bootId: 'b1' }, ok: { action: 'y', at: NOW, bootId: 'b1' } } }
  const reloaded = normalizeState(raw, NOW).state
  assert.equal(reloaded.recoveryLedger.ancient, undefined, 'dropped on read as well')
  assert.ok(reloaded.recoveryLedger.ok)
})

// ---------------------------------------------------------------------------
// t54 — H4/H5: THE WIRING (apply() boots from a real-shaped ledger)
// ---------------------------------------------------------------------------

test('H4/H5 t54 wiring: a real-shaped ledger is read through apply() — the goal side still sees the g-1 intents, the team side counts only confirmed pauses of THIS round', async (t) => {
  const { dir, file, sessionId } = stateFile(t, 'wiring', { withEntry: true, running: false, pending: false })
  // The ledger as the field has it: one CONFIRMED pause of the previous cycle
  // (it really stopped the team) and one attempt whose confirmation was lost.
  // Written with the real writer, so the real shape (generation, at, status, sessionId).
  // Active generation here is 10, so generation 9 is the PREVIOUS generation.
  stampPausedTeam(file, 'goal-confirm-gate', { generation: 9, at: NOW - 30_000, status: PAUSE_STATES.PAUSED, sessionId })
  stampPausedTeam(file, 'not-landed', { generation: 9, at: NOW - 25_000, status: PAUSE_STATES.PAUSING, sessionId: 'session-other' })
  const { runtime, timeouts } = mount(file, { liveIds: [] })

  // H4: the GOAL side getter must return our pause intents. The bug called an
  // undefined isFiniteNumber inside the try/catch: always [].
  // GOAL SIDE UNCHANGED (g / g-1 window): at generation 10 the gen-9 pause is
  // still an intent, with its captain; an unconfirmed gen-9 attempt is too.
  const intents = runtime.pausedTeamsForOwnership()
  assert.ok(Array.isArray(intents) && intents.length >= 1, `goal-side intents are non-empty: ${JSON.stringify(intents)}`)
  assert.ok(intents.some((item) => item.teamId === 'goal-confirm-gate' && item.sessionId === sessionId), 'the confirmed g-1 pause is one goal-side intent, with its captain')
  assert.ok(intents.some((item) => item.teamId === 'not-landed'), 'an unconfirmed intent is still a GOAL-side intent')

  await runBoot(timeouts, 400)
  const record = readRecord(dir)
  const called = Array.isArray(record.called) ? record.called.find((entry) => entry.name === 'agent-teams') : null
  assert.ok(called, `the AgentTeams participant was called: ${JSON.stringify(record.called && record.called.map((c) => c.name))}`)
  const detail = called.detail || {}
  // H5: the participant's pausedTeams closure must read the ledger (the bug
  // referenced stateFile, a createRuntime local, and the participant swallowed it).
  assert.ok(Array.isArray(detail.pausedTeamsConsidered), 'the participant reports what it considered paused by us')
  // STRICTLY THIS ROUND (2026-12-30): the team side accepts only a CONFIRMED
  // pause whose generation equals this round (10). The gen-9 confirmation and
  // the gen-9 unconfirmed attempt are the previous generation — not ours now.
  assert.deepEqual(detail.pausedTeamsConsidered, [], `team side = confirmed pauses of THIS round only; the gen-9 confirmation is not ours: ${JSON.stringify(detail.pausedTeamsConsidered)}`)
  assert.ok(!detail.pausedTeamsConsidered.includes('goal-confirm-gate'), 'the previous-generation pause is not reported as paused by this round')
})

// ---------------------------------------------------------------------------
// t54 — H6: THE ADOPTION'S VERDICT TRAVELS INTO recoverSession AND THE PAUSED GOAL IS RESUMED
// ---------------------------------------------------------------------------

/** A state with an unreturned restart disarm + the captain's goal recorded as paused. */
function addDisarmedPausedGoal(file, sessionId) {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  raw.disarmedGoals = { [sessionId]: { goalId: 'goal-b', disarmedAt: NOW - 40_000, resumedAt: null, reason: 'restart-blocking', cycle: 10 } }
  raw.sessions[sessionId].goal = { goalId: 'goal-b', goalRevision: 4, phase: 'paused', updatedAt: NOW - 20_000 }
  raw.sessions[sessionId].pendingResume = false
  fs.writeFileSync(file, JSON.stringify(raw), 'utf8')
}

function pausedGoalHost() {
  const state = { id: 'goal-b', revision: 4, phase: 'paused', updatedAt: NOW - 20_000, activation: 'disarmed', roundsStarted: 0, maxGoalRounds: 10 }
  const resumeCalls = []
  return {
    resumeCalls,
    goals: {
      get: () => ({ ...state }),
      resume: (agent, ref) => {
        resumeCalls.push({ agent, ref })
        state.revision += 1
        state.phase = 'active'
        state.activation = 'armed'
        return { ...state }
      },
      pause: () => undefined,
      block: () => undefined,
    },
  }
}

const idleController = (agentId) => ({ resolveAgent: async (id) => ({ agent: { id, status: 'idle', idle: true, followup: () => {} } }) })

test('H6 t54 ⑧: our disarm → our team pause → the host marked the goal paused → boot resumes the goal through ctx.goals.resume, once', async (t) => {
  const { dir, file, sessionId } = stateFile(t, 'h6-ours', { withEntry: true, running: false, pending: false })
  addDisarmedPausedGoal(file, sessionId)
  // OUR confirmed pause of the captain's team (previous cycle), with the snapshot:
  // the goal was observed paused right after our pause (revision 4).
  stampPausedTeam(file, 'goal-confirm-gate', { generation: 9, at: NOW - 30_000, status: PAUSE_STATES.PAUSED, sessionId, goalSnapshot: { goalId: 'goal-b', phase: 'paused', revision: 4, updatedAt: NOW - 20_000, at: NOW - 20_000 } })
  const host = pausedGoalHost()
  const { runtime, timeouts } = mount(file, { liveIds: [], sessionController: idleController(sessionId), goals: host.goals })
  await runBoot(timeouts, 400)

  assert.equal(host.resumeCalls.length, 1, 'ctx.goals.resume was called exactly once')
  assert.deepEqual(host.resumeCalls[0].ref, { id: 'goal-b', revision: 4 }, 'resume with the goal\'s current ref')
  const record = readRecord(dir)
  const mine = record.results.find((item) => item.sessionId === sessionId)
  assert.ok(mine, `the requester is in results: ${JSON.stringify(record.results)}`)
  assert.equal(mine.action, 'resume-paused-by-us-goal', 'recovered as a resumed class of action')
  assert.match(String(mine.detail || ''), /armed again/)
  const entry = runtime.state.sessions[sessionId]
  assert.equal(entry.goal.phase, 'active', 'the goal is back to active')
  assert.equal(entry.pendingResume, false, 'pending cleared')
  assert.equal(entry.goalPausedByUs, false, 'the claim is consumed')
  assert.ok(Number.isFinite(runtime.state.disarmedGoals[sessionId].resumedAt), 'the disarm record is closed as given back')
})

test('H6 t54 ⑧ (negative): a goal the USER paused (no pause intent of ours) is never resumed, and the session stays quiet', async (t) => {
  const { dir, file, sessionId } = stateFile(t, 'h6-user', { withEntry: true, running: false, pending: false })
  addDisarmedPausedGoal(file, sessionId)
  const host = pausedGoalHost()
  const { runtime, timeouts } = mount(file, { liveIds: [], sessionController: idleController(sessionId), goals: host.goals })
  await runBoot(timeouts, 400)
  assert.equal(host.resumeCalls.length, 0, 'the user\'s paused goal is not resumed')
  const entry = runtime.state.sessions[sessionId]
  assert.notEqual(entry.pendingResume, true, 'the adoption did not claim it')
  const record = readRecord(dir)
  const mine = record.results.find((item) => item.sessionId === sessionId)
  if (mine) assert.ok(!/^resume-/.test(String(mine.action || '')), `no resume action for the user's goal: ${JSON.stringify(mine)}`)
})

test('H6 t54 ⑧ (host refuses): goals.resume throws ⇒ a readable goal-rearm-failed, nothing silent', async (t) => {
  const { dir, file, sessionId } = stateFile(t, 'h6-refuse', { withEntry: true, running: false, pending: false })
  addDisarmedPausedGoal(file, sessionId)
  stampPausedTeam(file, 'goal-confirm-gate', { generation: 9, at: NOW - 30_000, status: PAUSE_STATES.PAUSED, sessionId, goalSnapshot: { goalId: 'goal-b', phase: 'paused', revision: 4, updatedAt: NOW - 20_000, at: NOW - 20_000 } })
  const host = pausedGoalHost()
  host.goals.resume = () => { throw new Error('stale goal ref "goal-b" revision 3; current is "goal-b" revision 4') }
  const { runtime, timeouts } = mount(file, { liveIds: [], sessionController: idleController(sessionId), goals: host.goals })
  await runBoot(timeouts, 400)
  const record = readRecord(dir)
  const mine = record.results.find((item) => item.sessionId === sessionId)
  assert.ok(mine, `the failure is recorded: ${JSON.stringify(record.results)}`)
  assert.equal(mine.action, 'goal-rearm-failed')
  assert.match(String(mine.detail || ''), /could not be given back/)
  const entry = runtime.state.sessions[sessionId]
  assert.notEqual(entry.pendingResume, false, 'still pending so a later boot may retry')
  assert.deepEqual(entry.goalPausedByUs, { teamId: 'goal-confirm-gate', generation: 9, at: NOW - 30_000, goalId: 'goal-b', goalRevision: null }, 'the EVIDENCE is kept for the retry (t55: an object, not a boolean)')
})


// ---------------------------------------------------------------------------
// t55 — H8: THE CLAIM IS RE-CHECKED BEFORE RESUMING; NO-SNAPSHOT FALLBACK BOUNDED
// ---------------------------------------------------------------------------

test('H8① t55: our unconfirmed attempt two hours ago + the user paused the same goal an hour ago ⇒ NOT resumed (resume calls 0)', async (t) => {
  const { dir, file, sessionId } = stateFile(t, 'h8-user-late', { withEntry: true, running: false, pending: false })
  addDisarmedPausedGoal(file, sessionId)
  // the LIVE goal is paused because the USER paused it an hour ago (armed? the host
  // pauses as the user); no snapshot exists for our attempt two hours ago.
  const recorded = JSON.parse(fs.readFileSync(file, 'utf8'))
  recorded.sessions[sessionId].goal.updatedAt = NOW - 3_600_000
  fs.writeFileSync(file, JSON.stringify(recorded), 'utf8')
  // our intent: an UNCONFIRMED attempt (stale-pausing) two hours ago, no snapshot.
  stampPausedTeam(file, 'goal-confirm-gate', { generation: 9, at: NOW - 7_200_000, status: PAUSE_STATES.PAUSING, sessionId })
  const host = pausedGoalHost()
  host.goals.get = () => ({ id: 'goal-b', revision: 4, phase: 'paused', updatedAt: NOW - 3_600_000, activation: 'armed', roundsStarted: 0, maxGoalRounds: 10 })
  const { runtime, timeouts } = mount(file, { liveIds: [], sessionController: idleController(sessionId), goals: host.goals })
  await runBoot(timeouts, 400)
  assert.equal(host.resumeCalls.length, 0, 'the user\'s pause (an hour after our attempt) is not revoked')
  const entry = runtime.state.sessions[sessionId]
  assert.notEqual(entry.pendingResume, true, 'no claim was made')
  const record = readRecord(dir)
  const mine = record.results.find((item) => item.sessionId === sessionId)
  if (mine) assert.ok(!/^resume-/.test(String(mine.action || '')), `no resume action: ${JSON.stringify(mine)}`)
})

test('H8② t55: a claim left over from an earlier boot (ledger empty, disarm record expired) is RE-CHECKED and refused — not resumed, pending cleared, readable reason', async (t) => {
  const { dir, file, sessionId } = stateFile(t, 'h8-stale-claim', { withEntry: true, running: false, pending: true })
  addDisarmedPausedGoal(file, sessionId)
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  raw.disarmedGoals[sessionId].disarmedAt = NOW - 30 * 60 * 60 * 1000 // 30h old ⇒ the adoption ignores the record
  raw.sessions[sessionId].goalPausedByUs = { teamId: 'goal-confirm-gate', generation: 9, at: NOW - 30_000, goalId: 'goal-b', goalRevision: 4 }
  raw.sessions[sessionId].pendingResume = true
  fs.writeFileSync(file, JSON.stringify(raw), 'utf8')
  // NO paused-teams.json at all: the ledger is empty.
  const host = pausedGoalHost()
  const { runtime, timeouts } = mount(file, { liveIds: [], sessionController: idleController(sessionId), goals: host.goals })
  await runBoot(timeouts, 400)
  assert.equal(host.resumeCalls.length, 0, 'a stale claim without a live ledger intent never resumes the goal')
  const entry = runtime.state.sessions[sessionId]
  assert.equal(entry.pendingResume, false, 'pending is cleared — not pending for ever')
  assert.equal(entry.goalPausedByUs, false, 'the stale claim is dropped')
  const record = readRecord(dir)
  const mine = record.results.find((item) => item.sessionId === sessionId)
  assert.ok(mine, `a result is recorded: ${JSON.stringify(record.results)}`)
  assert.equal(mine.action, 'pause-claim-expired')
  assert.match(String(mine.detail || ''), /evidence is no longer/)
})

// ---------------------------------------------------------------------------
// t55 — M11: team-workspaces.json (the persistent memory) is wired into the participant
// ---------------------------------------------------------------------------

test('M11 t55 wiring: a workspace known ONLY from team-workspaces.json is scanned by the boot participant', async (t) => {
  const { dir, file } = stateFile(t, 'm11', { withEntry: true, running: false, pending: false })
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ar-t55-ws-'))
  t.after(() => { try { fs.rmSync(ws, { recursive: true, force: true }) } catch {} })
  fs.mkdirSync(path.join(ws, '.agent-teams', 'remembered-team'), { recursive: true })
  fs.writeFileSync(path.join(ws, '.agent-teams', 'remembered-team', 'team.json'), JSON.stringify({
    id: 'remembered-team', captainSessionId: 'session-nobody',
    runtimeControl: { status: 'running', updatedAt: NOW - 1000 },
    tasks: [{ id: 't1', status: 'in_progress' }],
  }), 'utf8')
  // ONLY the memory names this workspace: no live conversation, no workspace service, not the cwd, not a registered desktop workspace.
  rememberTeamWorkspaces(path.join(dir, 'team-workspaces.json'), [ws])
  const { timeouts } = mount(file, { liveIds: [] })
  await runBoot(timeouts, 400)
  const record = readRecord(dir)
  const called = Array.isArray(record.called) ? record.called.find((entry) => entry.name === 'agent-teams') : null
  assert.ok(called, 'the AgentTeams participant was called')
  const dirs = (called.detail && called.detail.scannedDirs) || []
  const wanted = path.join(ws, '.agent-teams').toLowerCase()
  assert.ok(dirs.some((d) => String(d).toLowerCase() === wanted), `the remembered workspace was scanned: ${JSON.stringify(dirs.slice(0, 8))}`)
})


// ---------------------------------------------------------------------------
// t56 — F1: THE ZOMBIE COUNTER SURVIVES THE BOOTS ⇒ THE THIRD REFUSAL DROPS IT
// ---------------------------------------------------------------------------

test('F1 t56: three boots refused as session/not-found ⇒ after the third the zombie is gone; a fourth boot does not try it again', async (t) => {
  const { dir, file } = stateFile(t, 'f1-zombie', { withEntry: false })
  const zombie = 'session-zombie'
  const seed = JSON.parse(fs.readFileSync(file, 'utf8'))
  seed.restart.requesters = []
  seed.restart.bySessionId = null
  seed.sessions[zombie] = { sessionId: zombie, running: false, pendingResume: true, pendingSince: NOW - 1000, reasons: ['turn'], updatedAt: NOW - 1000, resumeAttempts: 0 }
  fs.writeFileSync(file, JSON.stringify(seed), 'utf8')
  const calls = {}
  const controller = { resolveAgent: async (id) => { calls[id] = (calls[id] || 0) + 1; return { error: `session/not-found: session "${id}" not found` } } }
  for (let boot = 1; boot <= 3; boot += 1) {
    // a new process each time: beginBoot decides "new boot" by the recorded pid
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    raw.bootPid = 900000 + boot
    fs.writeFileSync(file, JSON.stringify(raw), 'utf8')
    const { runtime, timeouts } = mount(file, { liveIds: [], sessionController: controller })
    await runBoot(timeouts, 350)
    const e = runtime.state.sessions[zombie]
    assert.ok(e, `boot ${boot}: the entry is still there`)
    if (boot < 3) {
      assert.equal(e.pendingResume, true, `boot ${boot}: still pending`)
      assert.equal(e.resumeGoneAttempts, boot, `boot ${boot}: the refusal counter is kept across boots (got ${e.resumeGoneAttempts})`)
      assert.equal(e.lastRecoveryAction, 'gone-pending')
    } else {
      assert.equal(e.pendingResume, false, 'after the third refusal: no longer pending')
      assert.equal(e.resumeGoneAttempts, null, 'the counter is closed')
      assert.equal(e.lastRecoveryAction, 'gone', 'the terminal record says gone')
      assert.equal(e.interrupted, false)
      assert.equal(e.interruptedAt, null)
      assert.match(String(e.lastResumeError), /not-found/, 'the refusal reason stays readable')
    }
  }
  assert.equal(calls[zombie], 3, 'one refusal per boot — the third reached the limit')
  // a FOURTH boot does not try it again
  const raw4 = JSON.parse(fs.readFileSync(file, 'utf8'))
  raw4.bootPid = 900004
  fs.writeFileSync(file, JSON.stringify(raw4), 'utf8')
  const { runtime: r4, timeouts: t4 } = mount(file, { liveIds: [], sessionController: controller })
  await runBoot(t4, 350)
  assert.equal(calls[zombie], 3, 'the dropped zombie is not attempted again')
  const rec = readRecord(dir)
  assert.equal((rec.results || []).some((item) => item.sessionId === zombie), false, `no result for the dropped zombie: ${JSON.stringify(rec.results)}`)
  assert.equal(r4.state.sessions[zombie].pendingResume, false)
})

// ---------------------------------------------------------------------------
// t56 — F4: THE agent-not-live ABANDON PATH CLEARS interrupted TOO
// ---------------------------------------------------------------------------

test('F4 t56: a session owned by subagent routing (agent-busy refusal) is abandoned: pending and interrupted cleared, the reason kept', async (t) => {
  const { file } = stateFile(t, 'f4-child', { withEntry: false })
  const child = 'session-child'
  const seed = JSON.parse(fs.readFileSync(file, 'utf8'))
  seed.restart.requesters = []
  seed.restart.bySessionId = null
  seed.sessions[child] = { sessionId: child, running: false, pendingResume: true, pendingSince: NOW - 1000, interrupted: true, interruptedAt: NOW - 1000, reasons: ['turn'], updatedAt: NOW - 1000, resumeAttempts: 0 }
  fs.writeFileSync(file, JSON.stringify(seed), 'utf8')
  const controller = { resolveAgent: async (id) => ({ error: `session/agent-busy: session "${id}" is owned by subagent routing` }) }
  const { runtime, timeouts } = mount(file, { liveIds: [], sessionController: controller })
  await runBoot(timeouts, 350)
  const e = runtime.state.sessions[child]
  assert.equal(e.lastRecoveryAction, 'agent-not-live', 'the readable action stays')
  assert.match(String(e.lastResumeError), /owned by subagent routing/)
  assert.equal(e.pendingResume, false, 'abandoned: not pending')
  assert.equal(e.interrupted, false, 'abandoned: no longer marked interrupted')
  assert.equal(e.interruptedAt, null, 'and its timestamp is cleared')
  assert.ok(Array.isArray(e.reasons) && e.reasons.includes('subagent-owner'), 'the permanent reason is recorded')
})

test('F4 t56: a stale subagent-owned leftover (interrupted=true, pending=false, from the old build) is cleaned by the next boot', async (t) => {
  const { file } = stateFile(t, 'f4-leftover', { withEntry: false })
  const child = 'session-leftover'
  const seed = JSON.parse(fs.readFileSync(file, 'utf8'))
  seed.restart.requesters = []
  seed.restart.bySessionId = null
  seed.sessions[child] = { sessionId: child, running: false, pendingResume: false, interrupted: true, interruptedAt: NOW - 5000, reasons: ['turn'], updatedAt: NOW - 5000, lastRecoveryAction: 'agent-not-live', lastResumeError: `session/agent-busy: session "${child}" is owned by subagent routing` }
  fs.writeFileSync(file, JSON.stringify(seed), 'utf8')
  const { runtime, timeouts } = mount(file, { liveIds: [] })
  await runBoot(timeouts, 250)
  const e = runtime.state.sessions[child]
  assert.ok(e, 'the entry is still there (reason readable)')
  assert.equal(e.interrupted, false, 'the leftover interrupted mark is cleared at boot')
  assert.equal(e.interruptedAt, null)
  assert.ok(Array.isArray(e.reasons) && e.reasons.includes('subagent-owner'))
})


// ---------------------------------------------------------------------------
// t57 — F6: THE ZOMBIE COUNTER COUNTS *CONSECUTIVE* REFUSALS
// ---------------------------------------------------------------------------

test('F6 t57: two refusals → one success → two more refusals still stay pending (the success reset the run)', async (t) => {
  const { file } = stateFile(t, 'f6-reset', { withEntry: false })
  const zombie = 'session-zombie'
  const seed = JSON.parse(fs.readFileSync(file, 'utf8'))
  seed.restart.requesters = []
  seed.restart.bySessionId = null
  seed.sessions[zombie] = { sessionId: zombie, running: false, pendingResume: true, pendingSince: NOW - 1000, reasons: ['turn'], updatedAt: NOW - 1000, resumeAttempts: 0 }
  fs.writeFileSync(file, JSON.stringify(seed), 'utf8')

  const failing = { resolveAgent: async (id) => ({ error: `session/not-found: session "${id}" not found` }) }
  const successes = []
  const healthy = { resolveAgent: async (id) => ({ agent: { id, status: 'idle', idle: true, followup: () => { successes.push(id) } } }) }
  const goals = { get: () => ({ id: 'goal-x', phase: 'active', activation: 'armed', roundsStarted: 0, maxGoalRounds: 10 }), resume: () => undefined, pause: () => undefined, block: () => undefined }

  const boot = async (n, { controller, withGoals = false, pendingBefore = null } = {}) => {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    raw.bootPid = 910000 + n
    if (pendingBefore !== null) {
      raw.sessions[zombie].pendingResume = pendingBefore
      raw.sessions[zombie].running = false
      raw.sessions[zombie].lastResumeError = null
    }
    fs.writeFileSync(file, JSON.stringify(raw), 'utf8')
    const { runtime, timeouts } = mount(file, { liveIds: [], sessionController: controller, ...(withGoals ? { goals } : {}) })
    await runBoot(timeouts, 350)
    return runtime.state.sessions[zombie]
  }

  let e = await boot(1, { controller: failing })
  assert.equal(e.resumeGoneAttempts, 1, 'first refusal')
  assert.equal(e.pendingResume, true)
  assert.equal(e.lastRecoveryAction, 'gone-pending')
  e = await boot(2, { controller: failing })
  assert.equal(e.resumeGoneAttempts, 2, 'second refusal')
  assert.equal(e.pendingResume, true)

  // SUCCESS: the host has the session again — the continuation message goes out
  e = await boot(3, { controller: healthy, withGoals: true })
  assert.equal(successes.length, 1, 'the continuation message went out')
  assert.equal(e.pendingResume, false, 'the session is recovered')
  assert.equal(e.lastRecoveryAction, 'prompt-continuation')
  assert.equal(e.resumeGoneAttempts, null, 'the run of refusals is RESET by the success')

  // the session is interrupted / pending again later and the host refuses it twice
  e = await boot(4, { controller: failing, pendingBefore: true })
  assert.equal(e.resumeGoneAttempts, 1, 'the count restarts at 1 — not 3')
  assert.equal(e.pendingResume, true, 'one refusal in the new run does not drop it')
  assert.equal(e.lastRecoveryAction, 'gone-pending')
  e = await boot(5, { controller: failing })
  assert.equal(e.resumeGoneAttempts, 2, 'second refusal of the new run')
  assert.equal(e.pendingResume, true, 'two in a row is still below the limit of three')
  // a third CONSECUTIVE refusal drops it
  e = await boot(6, { controller: failing })
  assert.equal(e.resumeGoneAttempts, null)
  assert.equal(e.pendingResume, false)
  assert.equal(e.lastRecoveryAction, 'gone')
})


// ---------------------------------------------------------------------------
// t58 — F9②: EVERY SUCCESS EXIT RESETS THE ZOMBIE COUNTER (one assertion per exit)
// ---------------------------------------------------------------------------

/** Seed one session with the zombie counter at 2, as if two boots had refused it. */
function seedCounter2(file, sessionId, { requester = false, extraEntry = {}, extraState = {} } = {}) {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (!requester) {
    raw.restart.requesters = []
    raw.restart.bySessionId = null
  }
  raw.sessions[sessionId] = {
    sessionId, running: false, pendingResume: true, pendingSince: NOW - 1000, reasons: ['turn'], updatedAt: NOW - 1000,
    resumeAttempts: 0, resumeGoneAttempts: 2, lastResumeError: 'session/not-found: session "x" not found', ...extraEntry,
  }
  Object.assign(raw, extraState)
  fs.writeFileSync(file, JSON.stringify(raw), 'utf8')
}

const counterCleared = (value) => value === null || value === undefined

test('F9② t58 exit 1: resume-via-prompt (controller.prompt) resets the zombie counter', async (t) => {
  const { file } = stateFile(t, 'f9-prompt', { withEntry: false })
  const id = 'session-p'
  seedCounter2(file, id)
  const prompts = []
  const controller = { prompt: async (request) => { prompts.push(request) } } // no resolveAgent → the prompt fallback
  const { runtime, timeouts } = mount(file, { liveIds: [], sessionController: controller })
  await runBoot(timeouts, 350)
  const e = runtime.state.sessions[id]
  assert.equal(e.lastRecoveryAction, 'resume-via-prompt')
  assert.equal(prompts.length, 1, 'the continuation message was admitted through controller.prompt')
  assert.ok(counterCleared(e.resumeGoneAttempts), `counter cleared after resume-via-prompt (got ${JSON.stringify(e.resumeGoneAttempts)})`)
  assert.equal(e.pendingResume, false)
})

test('F9② t58 exit 2: controller-side already-live (resolveAgent returned a running agent) resets the zombie counter', async (t) => {
  const { file } = stateFile(t, 'f9-live2', { withEntry: false })
  const id = 'session-l2'
  seedCounter2(file, id)
  const controller = { resolveAgent: async (sid) => ({ agent: { id: sid, status: 'running', idle: false } }) }
  const { runtime, timeouts } = mount(file, { liveIds: [], sessionController: controller })
  await runBoot(timeouts, 350)
  const e = runtime.state.sessions[id]
  assert.equal(e.lastRecoveryAction, 'already-live')
  assert.ok(counterCleared(e.resumeGoneAttempts), `counter cleared after controller already-live (got ${JSON.stringify(e.resumeGoneAttempts)})`)
})

test('F9② t58 exit 3: a disarmed goal that is re-armed successfully (goals.resume) resets the zombie counter', async (t) => {
  const { file } = stateFile(t, 'f9-rearm', { withEntry: false })
  const id = 'session-r3'
  seedCounter2(file, id, {
    extraEntry: { goal: { goalId: 'goal-x', goalRevision: 4, phase: 'active', updatedAt: NOW - 1000 } },
    extraState: { disarmedGoals: { [id]: { goalId: 'goal-x', disarmedAt: NOW - 40_000, resumedAt: null, reason: 'restart-blocking', cycle: 10 } } },
  })
  const resumed = []
  const goals = {
    get: () => ({ id: 'goal-x', revision: 4, phase: 'active', activation: 'disarmed', roundsStarted: 0, maxGoalRounds: 10 }),
    resume: (agent, ref) => { resumed.push(ref); return { id: 'goal-x', revision: 5, phase: 'active', activation: 'armed' } },
    pause: () => undefined, block: () => undefined,
  }
  const controller = { resolveAgent: async (sid) => ({ agent: { id: sid, status: 'idle', idle: true, followup: () => {} } }) }
  const { runtime, timeouts } = mount(file, { liveIds: [], sessionController: controller, goals })
  await runBoot(timeouts, 350)
  const e = runtime.state.sessions[id]
  assert.equal(resumed.length, 1, 'ctx.goals.resume was called once')
  assert.equal(e.lastRecoveryAction, 'resume-disarmed-goal')
  assert.equal(e.goal.phase, 'active')
  assert.ok(counterCleared(e.resumeGoneAttempts), `counter cleared after a successful re-arm (got ${JSON.stringify(e.resumeGoneAttempts)})`)
  assert.equal(e.pendingResume, false)
})

test('F9② t58 exit 4: final already-live (a boot-involved session the host had already revived) resets the zombie counter', async (t) => {
  const id = 'session-l4'
  const { file } = stateFile(t, 'f9-live4', { withEntry: false, sessionId: id })
  // a REQUESTER of this restart that is not pending any more: it is in bootInvolved,
  // the host has it live → the final already-live branch.
  seedCounter2(file, id, { requester: true, extraEntry: { pendingResume: false, interrupted: false } })
  const { runtime, timeouts } = mount(file, { liveIds: [id] })
  await runBoot(timeouts, 350)
  const e = runtime.state.sessions[id]
  assert.equal(e.lastRecoveryAction, 'already-live')
  assert.ok(counterCleared(e.resumeGoneAttempts), `counter cleared after final already-live (got ${JSON.stringify(e.resumeGoneAttempts)})`)
})

test('F10 t58: a continuation message sent while goals.get was unavailable (goal-lookup-failed) counts as recovered', async (t) => {
  const { dir, file } = stateFile(t, 'f10-glf', { withEntry: false })
  const id = 'session-g'
  seedCounter2(file, id, { extraEntry: { resumeGoneAttempts: null } })
  const followups = []
  // default goals: get() → undefined ⇒ the goal lookup fails, the followup still goes out
  const controller = { resolveAgent: async (sid) => ({ agent: { id: sid, status: 'idle', idle: true, followup: (msg) => followups.push(msg) } }) }
  const { timeouts } = mount(file, { liveIds: [], sessionController: controller })
  await runBoot(timeouts, 350)
  const record = readRecord(dir)
  const mine = (record.results || []).find((item) => item.sessionId === id)
  assert.ok(mine, `result present: ${JSON.stringify(record.results)}`)
  assert.equal(mine.action, 'goal-lookup-failed')
  assert.equal(followups.length, 1, 'the continuation message WAS sent (followup called once)')
  assert.ok(Array.isArray(record.recoveredSessions) && record.recoveredSessions.includes(id), `recoveredSessions names it: ${JSON.stringify(record.recoveredSessions)}`)
})
