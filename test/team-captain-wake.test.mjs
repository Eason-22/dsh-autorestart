/**
 * THE CAPTAINS OF THE TEAMS THIS RESTART PAUSED WAKE UP AFTER IT (2026-12-30).
 *
 * THE FIELD FAILURE THIS FILE DEFENDS AGAINST:
 *   Two AgentTeams teams were holding a restart up. The plugin paused both
 *   (confirmed in the pause ledger). AgentTeams ended each captain's turn as a
 *   user cancel; neither captain was the requester, neither had a host goal, and
 *   going idle cleaned their checkpoint entries away. After the restart the
 *   recovery only knew the requester -> both captains never came back, and the
 *   team-return participant saw `captain-not-live`.
 *
 * THE RULE:
 *   The pause ledger names the captain of every team this boot CONFIRMED-paused
 *   (confirmed + in scope for this boot's generation). Those captains are boot
 *   recovery candidates even when no checkpoint entry, no host goal and no
 *   requester slot names them. Unconfirmed attempts (pausing / stale-pausing
 *   with nothing confirmed behind them), old generations and teams the user
 *   paused themselves stay out and untouched.
 *
 * ESM only, Node builtins only.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'

import { apply } from '../index.js'
import {
  bootRecoveryPlan,
  createEmptyState,
  markIdle,
  markRunning,
  normalizeState,
  pausedTeamWakeHandled,
  recordPausedTeamWake,
  requestRestart,
  RESTART_PAUSED_TEAM_REASON,
  setBootWake,
  withPausedTeamCandidates,
} from '../lib/checkpoint.js'
import {
  PAUSE_STATES,
  confirmedPausedTeamCaptains,
  readPauseLedger,
  stampPausedTeam,
  writePauseLedger,
} from '../lib/pause-ledger.js'
import { rememberTeamWorkspaces, TEAM_DIR_NAME } from '../lib/agent-teams-recovery.js'

const NOW = Date.now()
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const CAP_A = 'session-cap-alpha'
const CAP_B = 'session-cap-beta'
const REQUESTER = 'session-requester'

// FIXTURE ROOTS LIVE UNDER ~/.dsh-scratch ONLY (AGENTS §15; review T4-F5): never
// in the system TEMP. One run root for this process; the whole root is removed
// when the file finishes, and each test removes its own directory when done.
// T4R-F4 (repair round 3): kept as is on purpose. This checkout has no vendored
// test/support/dsh-test-sandbox copy, and adding one is outside this task's
// scope; when a vendored copy is committed the fixture should move to
// createSandbox + whole-root disposal and drop the mkdir/rmSync below.
const SCRATCH_ROOT = path.join(os.homedir(), '.dsh-scratch', 'test-runs', 'dsh-autorestart')
const RUN_ROOT = path.join(SCRATCH_ROOT, `team-captain-wake-${process.pid}-${Date.now().toString(36)}`)
fs.mkdirSync(RUN_ROOT, { recursive: true })
after(() => {
  fs.rmSync(RUN_ROOT, { recursive: true, force: true })
  assert.equal(fs.existsSync(RUN_ROOT), false, 'the run root under ~/.dsh-scratch is removed as a whole')
})

/** A state directory inside this run's scratch root, removed when the test ends. */
function tempDir(t, label) {
  fs.mkdirSync(RUN_ROOT, { recursive: true })
  const dir = fs.mkdtempSync(path.join(RUN_ROOT, `${label}-`))
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })
  return dir
}

/**
 * The FIELD SHAPE before a restart:
 *   - generation 1266 opened by the requester's restart request;
 *   - two team captains were working, then the pause ended their turn and an
 *     idle transition deleted their entries (neither has a goal or pending mark);
 *   - one user-paused session with a paused goal is present and must stay quiet.
 */
function fieldStateFile(t, label, { generation = 1266 } = {}) {
  const dir = tempDir(t, label)
  const file = path.join(dir, 'state.json')
  const state = createEmptyState(NOW - 120_000)
  state.generation = generation - 1
  requestRestart(state, {
    reason: 'the user asked for this restart',
    bySessionId: REQUESTER,
    now: NOW - 50_000,
  })
  assert.equal(state.generation, generation, 'the request opened this generation')
  assert.equal(state.restart.generation, generation, 'the cycle and the state agree on the generation')

  // THE PAUSE CANCELLED THEIR TURNS; GOING IDLE CLEANED THE ENTRIES AWAY.
  for (const captain of [CAP_A, CAP_B]) {
    markRunning(state, { sessionId: captain, reason: 'turn', now: NOW - 45_000 })
    markIdle(state, captain, { now: NOW - 40_000 })
    assert.equal(state.sessions[captain], undefined, `the field shape: ${captain} has no checkpoint entry any more`)
  }

  // A TEAM THE USER PAUSED THEMSELVES: an entry with a paused goal and no pending mark.
  markRunning(state, { sessionId: 'session-user-paused', reason: 'turn', now: NOW - 45_000 })
  state.sessions['session-user-paused'].goal = {
    goalId: 'goal-user',
    goalRevision: 3,
    phase: 'paused',
    updatedAt: NOW - 44_000,
  }
  markIdle(state, 'session-user-paused', { now: NOW - 40_000 })
  assert.ok(state.sessions['session-user-paused'], 'the user-paused entry still carries its goal')

  fs.writeFileSync(file, JSON.stringify(state), 'utf8')
  return { dir, file }
}

function stampConfirmed(file, teamId, sessionId, { generation = 1266, at = NOW - 30_000, status = PAUSE_STATES.PAUSED, goalSnapshot = undefined } = {}) {
  stampPausedTeam(file, teamId, { generation, at, status, sessionId, ...(goalSnapshot !== undefined ? { goalSnapshot } : {}) })
}

/**
 * A live host whose goals can be read and resumed. `goals` maps a session id
 * to a goal object (or a function of the agent). Only the sessions named there
 * have a goal; ctx.goals.get answers undefined for the rest (a goal-less
 * conversation, the shape of the original t1 field fixture).
 */
function liveGoalHost(goalsBySession = {}) {
  const resumeCalls = []
  const stateful = {}
  for (const [id, value] of Object.entries(goalsBySession)) {
    if (typeof value !== 'function') stateful[id] = { ...value }
  }
  const goalOf = (id) => {
    const key = String(id)
    if (stateful[key] !== undefined) return stateful[key]
    const value = goalsBySession[key]
    return typeof value === 'function' ? value() : value
  }
  const goals = {
    get: (agent) => {
      const id = agent && agent.id !== undefined ? String(agent.id) : ''
      const goal = goalOf(id)
      return goal && typeof goal === 'object' ? { ...goal } : undefined
    },
    resume: (agent, ref) => {
      const id = agent && agent.id !== undefined ? String(agent.id) : ''
      resumeCalls.push({ sessionId: id, ref, goal: goalOf(id) })
      const live = stateful[id]
      if (!live) throw new Error(`no durable goal for ${id}`)
      live.revision += 1
      live.phase = 'active'
      live.activation = 'armed'
      return { ...live }
    },
    pause: () => undefined,
    block: () => undefined,
  }
  return { goals, resumeCalls }
}

function mount(file, { liveIds = [], config = {}, prompts = [], goals = null, onlineOnFollowup = false, hostPost = null } = {}) {
  const timeouts = []
  // A captain woken by the boot recovery comes online (for the participant's
  // bounded wait) only in the tests that ask for it.
  const online = new Set()
  const isLive = (id) => liveIds.map(String).includes(String(id)) || online.has(String(id))
  const agents = {
    list: () => [...new Set([...liveIds.map(String), ...online])].map((id) => ({ id, status: 'idle' })),
    roots: () => [...new Set([...liveIds.map(String), ...online])].map((id) => ({ id, status: 'idle' })),
    get: (id) => (isLive(id) ? { id: String(id), status: 'idle' } : undefined),
  }
  const controller = {
    resolveAgent: async (id) => ({
      agent: {
        id,
        status: 'idle',
        idle: true,
        followup: (message) => {
          prompts.push({ id: String(id), text: JSON.stringify(message) })
          if (onlineOnFollowup) online.add(String(id))
        },
      },
    }),
  }
  const ctx = {
    logger: Object.assign(() => undefined, { info: () => {}, warn: () => {}, error: () => {} }),
    fiber: { state: 2 },
    agents,
    goals: goals !== null ? goals : { get: () => undefined, resume: () => undefined, pause: () => undefined, block: () => undefined },
    sessionController: controller,
    tools: { register: () => () => {}, guard: () => () => {} },
    get: () => undefined,
    on: () => () => {},
    effect: (fn) => {
      const d = fn()
      return () => {
        if (typeof d === 'function') d()
      }
    },
    interval: (fn, ms) => {
      timeouts.push({ fn, ms })
      return () => {}
    },
    timeout: (fn, ms) => {
      timeouts.push({ fn, ms })
      return () => {}
    },
    provide: () => undefined,
    emit: () => undefined,
  }
  const runtime = apply(ctx, {
    stateFile: file,
    recoveryDelayMs: 0,
    recoveryBatchDelayMs: 0,
    enabled: true,
    resumeOnBoot: true,
    maxSessions: 4,
    ...config,
  })
  if (typeof hostPost === 'function') runtime.hostPost = hostPost
  return { runtime, timeouts, prompts }
}

async function runBoot(timeouts, waitMs = 400) {
  const boot = timeouts.find((entry) => entry.ms === 0) ?? timeouts[0]
  assert.ok(boot, 'the boot pass is scheduled')
  boot.fn()
  await sleep(waitMs)
}

const readRecord = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'last-recovery.json'), 'utf8'))

// ---------------------------------------------------------------------------
// ① THE LEDGER READER: CONFIRMED + IN SCOPE ONLY, AND IT KEEPS THE CAPTAIN
// ---------------------------------------------------------------------------

test('① confirmedPausedTeamCaptains: only confirmed pauses of THIS generation name their captain; previous generations, unconfirmed attempts and returned rows do not', (t) => {
  const dir = tempDir(t, 'reader')
  const file = path.join(dir, 'state.json')

  // STRICTLY THIS ROUND (2026-12-30): generation 11 counts; generation 10 is
  // the previous cycle and no longer speaks for boot 11.
  stampConfirmed(file, 'alpha', 'session-cap-alpha', { generation: 11, at: 1000 })
  stampConfirmed(file, 'legacy-prev', 'session-cap-prev', { generation: 10, at: 900 })
  // A pause that was confirmed, then a later stale-pausing attempt on the same
  // round: the confirmation is history and still counts.
  stampPausedTeam(file, 'epsilon', { generation: 11, at: 1100, status: PAUSE_STATES.PAUSING, sessionId: 'session-cap-epsilon' })
  stampPausedTeam(file, 'epsilon', { generation: 11, at: 1200, status: PAUSE_STATES.PAUSED, sessionId: 'session-cap-epsilon' })
  stampPausedTeam(file, 'epsilon', { generation: 11, at: 1300, status: PAUSE_STATES.FAILED, reason: 'stale-pausing', detail: 'answer lost' })
  // Unconfirmed attempts: never a confirmed pause.
  stampPausedTeam(file, 'beta', { generation: 11, at: 1400, status: PAUSE_STATES.PAUSING, sessionId: 'session-cap-beta' })
  stampPausedTeam(file, 'gamma', { generation: 11, at: 1500, status: PAUSE_STATES.FAILED, reason: 'stale-pausing', detail: 'never confirmed' })
  stampPausedTeam(file, 'delta', { generation: 11, at: 1600, status: PAUSE_STATES.FAILED, reason: 'http-500', detail: 'host refused' })
  // An old confirmed pause (two generations back) is history.
  stampConfirmed(file, 'old', 'session-cap-old', { generation: 9, at: 800 })

  const idsFor11 = confirmedPausedTeamCaptains(file, { generation: 11 }).map((item) => item.sessionId).sort()
  assert.deepEqual(idsFor11, ['session-cap-alpha', 'session-cap-epsilon'],
    `only confirmed pauses of generation 11 speak for boot 11 (prev/old excluded): ${JSON.stringify(idsFor11)}`)

  // THE OWNERSHIP EVIDENCE TRAVELS WITH THE CAPTAIN (T4-F1): the confirmed goal
  // snapshot is what lets the boot claim the paused goal for our own pause.
  const snapA = { goalId: 'goal-alpha', phase: 'paused', revision: 4, updatedAt: 950, at: 960 }
  stampConfirmed(file, 'with-snapshot', 'session-cap-snapshot', { generation: 11, at: 1700, goalSnapshot: snapA })
  const withSnapshot = confirmedPausedTeamCaptains(file, { generation: 11 }).find((item) => item.sessionId === 'session-cap-snapshot')
  assert.deepEqual(withSnapshot.goalSnapshot, snapA, 'the confirmed goal snapshot is part of the ledger record')
  assert.equal(withSnapshot.teamId, 'with-snapshot')
  assert.equal(withSnapshot.generation, 11)
  assert.equal(withSnapshot.at, 1700)
  const alphaRecord = confirmedPausedTeamCaptains(file, { generation: 11 }).find((item) => item.sessionId === 'session-cap-alpha')
  assert.equal(alphaRecord.goalSnapshot, null, 'a pause recorded without a snapshot carries null, never an invented goal')

  const idsFor10 = confirmedPausedTeamCaptains(file, { generation: 10 }).map((item) => item.sessionId).sort()
  assert.deepEqual(idsFor10, ['session-cap-prev'], 'boot 10 sees generation 10 only; generation 9 is the generation before it and no longer counts')

  assert.equal(confirmedPausedTeamCaptains(file, { generation: 13 }).length, 0, 'two generations later nothing speaks')

  // A legacy row (status paused, no lastConfirmed) is the confirmation itself.
  const legacyFile = path.join(dir, 'legacy-state.json')
  writePauseLedger(legacyFile, {
    legacy: { generation: 11, at: 4321, status: PAUSE_STATES.PAUSED, sessionId: 'session-cap-legacy' },
  })
  assert.deepEqual(
    confirmedPausedTeamCaptains(legacyFile, { generation: 11 }).map((item) => item.sessionId),
    ['session-cap-legacy'],
    'a legacy confirmed row still names its captain',
  )
})

// ---------------------------------------------------------------------------
// ② THE PLAN: CAPTAINS BECOME CANDIDATES EVEN WITH NO ENTRY / EXISTING GOAL
// ---------------------------------------------------------------------------

test('② bootRecoveryPlan: paused-team captains are added as candidates, with a readable reason', () => {
  const state = createEmptyState(NOW - 120_000)
  state.generation = 1265
  requestRestart(state, { reason: 'restart', bySessionId: REQUESTER, now: NOW - 50_000 })

  // A captain that still carries a goal entry (the requester rule would veto it)
  // and one that has no entry at all.
  markRunning(state, { sessionId: 'session-cap-goal', reason: 'turn', goalId: 'goal-1', goalRevision: 2, now: NOW - 45_000 })
  markIdle(state, 'session-cap-goal', { now: NOW - 40_000 })
  assert.ok(state.sessions['session-cap-goal'], 'entry kept because it carries a goal')
  assert.equal(state.sessions['session-cap-none'], undefined, 'no entry for the other captain')

  const plan = bootRecoveryPlan(state, {
    resumeOnBoot: true,
    limit: 4,
    now: NOW,
    pausedTeamCaptains: ['session-cap-none', 'session-cap-goal'],
  })

  const ids = plan.sessions.map((entry) => String(entry.sessionId))
  assert.equal(plan.recover, true)
  assert.ok(ids.includes(REQUESTER), `requester still a candidate: ${JSON.stringify(ids)}`)
  assert.ok(ids.includes('session-cap-none'), `captain with no entry is a candidate: ${JSON.stringify(ids)}`)
  assert.ok(ids.includes('session-cap-goal'), `captain with an existing goal entry is a candidate too: ${JSON.stringify(ids)}`)
  assert.deepEqual(plan.pausedTeamCaptainsAdded, ['session-cap-none', 'session-cap-goal'])

  for (const id of ['session-cap-none', 'session-cap-goal']) {
    const entry = state.sessions[id]
    assert.ok(entry, `entry exists for ${id}`)
    assert.equal(entry.pendingResume, true, `${id} is pending a resume`)
    assert.ok(entry.reasons.includes(RESTART_PAUSED_TEAM_REASON), `${id} carries the paused-team reason: ${JSON.stringify(entry.reasons)}`)
  }
})

test('② withPausedTeamCandidates: a handed-off / over-limit session is never resurrected', () => {
  const state = createEmptyState(NOW)
  state.sessions['session-handoff'] = { sessionId: 'session-handoff', running: false, pendingResume: false, handoff: { handedOffTo: 'session-new', handoffAt: NOW - 1000 }, updatedAt: NOW - 1000 }
  state.sessions['session-over'] = { sessionId: 'session-over', running: false, pendingResume: false, contextOverflow: { over: true, at: NOW - 1000 }, updatedAt: NOW - 1000 }
  const plan = withPausedTeamCandidates(state, { recover: false, sessions: [] }, ['session-handoff', 'session-over', 'session-ok'], { now: NOW })
  assert.deepEqual(plan.sessions.map((entry) => entry.sessionId), ['session-ok'])
  assert.deepEqual(plan.pausedTeamCaptainsAdded, ['session-ok'])
  assert.equal(state.sessions['session-handoff'].pendingResume, false)
  assert.equal(state.sessions['session-over'].pendingResume, false)
})

// ---------------------------------------------------------------------------
// ③ THE FIELD SHAPE: TWO PAUSED TEAMS, TWO CAPTAINS, NO ENTRY, NO GOAL, NOT REQUESTERS
// ---------------------------------------------------------------------------

test('③ field fidelity: two confirmed-paused captains with cleaned entries enter candidates and are woken alongside the requester', async (t) => {
  const { dir, file } = fieldStateFile(t, 'field')
  stampConfirmed(file, 'alpha', CAP_A, { generation: 1266, at: NOW - 30_000 })
  stampConfirmed(file, 'beta', CAP_B, { generation: 1266, at: NOW - 29_000 })

  const prompts = []
  const { runtime, timeouts } = mount(file, { prompts })
  await runBoot(timeouts)

  const record = readRecord(dir)
  const candidates = runtime.state.bootWake.candidates
  assert.ok(Array.isArray(candidates), 'the bootWake record is written')
  for (const id of [REQUESTER, CAP_A, CAP_B]) {
    assert.ok(candidates.includes(id), `${id} is in the boot wake candidates: ${JSON.stringify(candidates)}`)
    assert.ok(record.interruptedSessions.includes(id), `${id} is in last-recovery.interruptedSessions: ${JSON.stringify(record.interruptedSessions)}`)
    const line = record.results.find((item) => item && item.sessionId === id)
    assert.ok(line, `${id} has a result line: ${JSON.stringify(record.results)}`)
    assert.notEqual(line.action, 'nothing', `${id} was actually handled: ${JSON.stringify(line)}`)
    assert.ok(prompts.some((item) => item.id === id), `${id} was woken with a continuation message: ${JSON.stringify(prompts.map((p) => p.id))}`)
    assert.ok(runtime.state.sessions[id], `${id} has a checkpoint entry after the boot`)
    assert.ok(typeof runtime.state.sessions[id].lastRecoveryAction === 'string' && runtime.state.sessions[id].lastRecoveryAction !== '',
      `${id} carries its recovery action: ${JSON.stringify(runtime.state.sessions[id])}`)
  }
  // T4-F3: the captains have their own record field; they are NOT requesters.
  assert.deepEqual(runtime.state.bootWake.pausedTeamCaptainsAdded.slice().sort(), [CAP_A, CAP_B].sort(),
    `the wake record names the added captains in their own field: ${JSON.stringify(runtime.state.bootWake)}`)
  assert.ok(Array.isArray(runtime.state.bootWake.requestersAdded), 'the requester record is still a list')
  assert.ok(!runtime.state.bootWake.requestersAdded.includes(CAP_A), 'a paused-team captain is not recorded as a requester')
  assert.ok(!runtime.state.bootWake.requestersAdded.includes(CAP_B), 'a paused-team captain is not recorded as a requester')
  assert.match(runtime.state.bootWake.why, /captains of the teams this restart soft-paused/, 'the why copy names the paused-team captains')
  // THE RECORD SURVIVES A CHECKPOINT ROUND-TRIP (T4-F3): the read/write key set includes it.
  const reread = normalizeState(JSON.parse(JSON.stringify(runtime.state)), Date.now())
  assert.deepEqual(reread.state.bootWake.pausedTeamCaptainsAdded.slice().sort(), [CAP_A, CAP_B].sort(),
    'pausedTeamCaptainsAdded survives normalizeState')
  assert.equal(reread.state.bootWake.requestersAdded.includes(CAP_A), false)

  // THE USER-PAUSED TEAM WAS NOT TOUCHED.
  assert.ok(!candidates.includes('session-user-paused'), 'the user-paused session is not a candidate')
  assert.ok(!record.results.some((item) => item && item.sessionId === 'session-user-paused'), 'the user-paused session has no recovery result')
  assert.ok(!prompts.some((item) => item.id === 'session-user-paused'), 'the user-paused session is not woken')
  const userEntry = runtime.state.sessions['session-user-paused']
  assert.ok(userEntry, 'the user-paused entry is still there')
  assert.equal(userEntry.goal.phase, 'paused', 'the user-paused goal stays paused')
  assert.notEqual(userEntry.pendingResume, true, 'the user-paused session is not made pending')
})

// ---------------------------------------------------------------------------
// ④ OWNERSHIP BOUNDARY: OLD GENERATION / UNCONFIRMED / USER-PAUSED STAY OUT
// ---------------------------------------------------------------------------

test('④ a confirmed pause of the previous generation is NOT woken: only this round counts; older generations, unconfirmed attempts and user-paused teams stay out too', async (t) => {
  const { dir, file } = fieldStateFile(t, 'boundary', { generation: 1266 })
  const excluded = ['session-prev', 'session-old', 'session-pausing', 'session-lost', 'session-failed']
  // OUT: confirmed pause of generation 1265 (the previous cycle) — no longer woken.
  stampConfirmed(file, 'team-prev', 'session-prev', { generation: 1265, at: NOW - 35_000 })
  // OUT: confirmed pause two generations old.
  stampConfirmed(file, 'team-old', 'session-old', { generation: 1264, at: NOW - 3_600_000 })
  // OUT: never confirmed.
  stampPausedTeam(file, 'team-pausing', { generation: 1266, at: NOW - 20_000, status: PAUSE_STATES.PAUSING, sessionId: 'session-pausing' })
  stampPausedTeam(file, 'team-lost', { generation: 1266, at: NOW - 19_000, status: PAUSE_STATES.FAILED, reason: 'stale-pausing', detail: 'answer lost', sessionId: 'session-lost' })
  stampPausedTeam(file, 'team-failed', { generation: 1266, at: NOW - 18_000, status: PAUSE_STATES.FAILED, reason: 'http-500', detail: 'host refused', sessionId: 'session-failed' })

  const prompts = []
  const { runtime, timeouts } = mount(file, { prompts })
  await runBoot(timeouts)

  const record = readRecord(dir)
  const candidates = runtime.state.bootWake.candidates
  for (const id of excluded) {
    assert.ok(!candidates.includes(id), `${id} must NOT be a candidate: ${JSON.stringify(candidates)}`)
    assert.ok(!record.results.some((item) => item && item.sessionId === id), `${id} must NOT have a recovery result`)
    assert.ok(!prompts.some((item) => item.id === id), `${id} must NOT be woken`)
    assert.equal(runtime.state.sessions[id], undefined, `${id} must NOT get a checkpoint entry from the recovery`)
  }
  assert.ok(!candidates.includes('session-user-paused'), 'the user-paused session stays out')
  assert.ok(!prompts.some((item) => item.id === 'session-user-paused'), 'the user-paused session stays quiet')
  const ledgerAfter = readPauseLedger(file)
  assert.equal(ledgerAfter['team-prev'].returnedAt, undefined, 'the previous generation record is not settled by this round')
  assert.equal(ledgerAfter['team-old'].returnedAt, undefined, 'an older generation record is not settled by this round')
})

// ---------------------------------------------------------------------------
// ⑤ BATCHES: REQUESTER + TWO CAPTAINS EXCEED ONE SMALL BATCH AND ALL COME BACK
// ---------------------------------------------------------------------------

test('⑤ requester + two captains are all recovered across batches when maxSessions is 2', async (t) => {
  const { dir, file } = fieldStateFile(t, 'batches', { generation: 1266 })
  stampConfirmed(file, 'alpha', CAP_A, { generation: 1266, at: NOW - 30_000 })
  stampConfirmed(file, 'beta', CAP_B, { generation: 1266, at: NOW - 29_000 })

  const prompts = []
  const { runtime, timeouts } = mount(file, { prompts, config: { maxSessions: 2, recoveryBatchDelayMs: 0 } })
  await runBoot(timeouts, 700)

  const record = readRecord(dir)
  for (const id of [REQUESTER, CAP_A, CAP_B]) {
    assert.ok(record.interruptedSessions.includes(id), `${id} is in interruptedSessions: ${JSON.stringify(record.interruptedSessions)}`)
    const line = record.results.find((item) => item && item.sessionId === id)
    assert.ok(line, `${id} is in results: ${JSON.stringify(record.results)}`)
    assert.notEqual(line.action, 'not-attempted', `${id} was reached by a batch: ${JSON.stringify(line)}`)
    assert.ok(prompts.some((item) => item.id === id), `${id} was woken: ${JSON.stringify(prompts.map((p) => p.id))}`)
  }
  assert.ok(runtime.state.bootWake.candidates.includes(CAP_A))
  assert.ok(runtime.state.bootWake.candidates.includes(CAP_B))
})

// ---------------------------------------------------------------------------
// ⑥ THE REAL FIELD SHAPE (T4-F1 / T4-F4): THE CAPTAIN'S GOAL WAS FLIPPED TO
// `paused` BY OUR OWN CONFIRMED PAUSE, AND ITS ENTRY WAS CLEANED BY IDLE
// ---------------------------------------------------------------------------

test('⑥ field E2E: cleaned captain entry + our confirmed pause flipped its goal paused (ledger goalSnapshot) -> the goal is given back, never goal-stopped', async (t) => {
  const { dir, file } = fieldStateFile(t, 'flip')
  // Our confirmed pause (previous generation) with the snapshot taken around the
  // pause: the goal was observed `paused` at revision 4, as the host reports it.
  const snap = { goalId: 'goal-alpha', phase: 'paused', revision: 4, updatedAt: NOW - 29_500, at: NOW - 29_400 }
  stampConfirmed(file, 'alpha', CAP_A, { generation: 1266, at: NOW - 30_000, goalSnapshot: snap })
  // The plugin had disarmed that goal for this restart. The captain's entry is
  // GONE (cleaned when the pause ended its turn), so adoptDisarmedGoals' orphan
  // GC drops the disarm record before the ownership check can ever see it — the
  // exact T4-F1 field shape. The pause ledger is the only ownership fact left.
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  raw.disarmedGoals = {
    [CAP_A]: { goalId: 'goal-alpha', disarmedAt: NOW - 40_000, resumedAt: null, reason: 'restart-blocking', cycle: 1266, goalRevision: 3 },
  }
  fs.writeFileSync(file, JSON.stringify(raw), 'utf8')

  const host = liveGoalHost({
    [CAP_A]: { id: 'goal-alpha', revision: 4, phase: 'paused', updatedAt: NOW - 29_500, activation: 'disarmed', roundsStarted: 1, maxGoalRounds: 10 },
    'session-user-paused': { id: 'goal-user', revision: 3, phase: 'paused', updatedAt: NOW - 44_000, activation: 'armed', roundsStarted: 0, maxGoalRounds: 10 },
  })
  const prompts = []
  const { runtime, timeouts } = mount(file, { prompts, goals: host.goals })
  await runBoot(timeouts, 700)

  const record = readRecord(dir)
  const line = record.results.find((item) => item && item.sessionId === CAP_A)
  assert.ok(line, `the captain has a recovery result: ${JSON.stringify(record.results)}`)
  assert.equal(line.action, 'resume-paused-by-us-goal', `our paused goal is given back, not read as the user's stop: ${JSON.stringify(line)}`)
  assert.notEqual(line.action, 'goal-stopped')
  assert.notEqual(line.action, 'pause-claim-expired')
  const resumed = host.resumeCalls.filter((call) => call.sessionId === CAP_A)
  assert.equal(resumed.length, 1, `ctx.goals.resume was called exactly once for the captain: ${JSON.stringify(host.resumeCalls)}`)
  assert.deepEqual(resumed[0].ref, { id: 'goal-alpha', revision: 4 }, 'resumed with the goal\'s current ref')
  const entry = runtime.state.sessions[CAP_A]
  assert.equal(entry.lastRecoveryAction, 'resume-paused-by-us-goal', 'the captain carries the recovery action')
  assert.equal(entry.goal.phase, 'active', 'the paused goal is back to active')
  assert.equal(entry.goalPausedByUs, false, 'the claim is consumed once the goal is armed again')
  assert.notEqual(entry.pendingResume, true, 'the captain is not left pending')
  // The goal was NOT woken via a duplicate/foreign route.
  assert.ok(runtime.state.bootWake.pausedTeamCaptainsAdded.includes(CAP_A), 'the wake record names the captain')

  // THE USER'S OWN PAUSED TEAM / SESSION: not woken, not resumed, still paused.
  assert.ok(!runtime.state.bootWake.candidates.includes('session-user-paused'), 'the user-paused session is not a candidate')
  assert.ok(!record.results.some((item) => item && item.sessionId === 'session-user-paused'), 'no recovery result for the user-paused session')
  assert.ok(!prompts.some((item) => item.id === 'session-user-paused'), 'no continuation message for the user-paused session')
  assert.ok(!host.resumeCalls.some((call) => call.sessionId === 'session-user-paused'), 'the user-paused goal is never resumed')
  const userEntry = runtime.state.sessions['session-user-paused']
  assert.equal(userEntry.goal.phase, 'paused', 'the user-paused goal stays paused')
  assert.equal(userEntry.pendingResume, false, 'the user-paused session is not made pending')

  // A PROVEN RETURN IS SETTLED ACROSS BOOTS (T4R-F2): the goal was handed back
  // (resume-paused-by-us-goal), so the same pause does not wake the captain a
  // second time on the next boot.
  nextBootFile(file)
  const secondPrompts = []
  const second = mount(file, { prompts: secondPrompts, goals: host.goals })
  await runBoot(second.timeouts, 700)
  assert.ok(!second.runtime.state.bootWake.candidates.includes(CAP_A),
    `a proven return is not re-queued on the next boot: ${JSON.stringify(second.runtime.state.bootWake)}`)
  assert.ok(!secondPrompts.some((item) => item.id === CAP_A), 'the captain is not woken again after its goal was returned')
})

test('⑥ (goal unreadable at boot): the captain still receives its continuation message, not goal-stopped', async (t) => {
  const { dir, file } = fieldStateFile(t, 'flip-unreadable')
  const snap = { goalId: 'goal-alpha', phase: 'paused', revision: 4, updatedAt: NOW - 29_500, at: NOW - 29_400 }
  stampConfirmed(file, 'alpha', CAP_A, { generation: 1266, at: NOW - 30_000, goalSnapshot: snap })

  // The host cannot read the goal at this instant (goals.get answers nothing):
  // the claim is dropped, but the captain is still a live candidate and is woken
  // with the continuation message rather than being left quiet.
  const prompts = []
  const { runtime, timeouts } = mount(file, { prompts })
  await runBoot(timeouts, 700)

  const record = readRecord(dir)
  const line = record.results.find((item) => item && item.sessionId === CAP_A)
  assert.ok(line, `the captain has a recovery result: ${JSON.stringify(record.results)}`)
  assert.notEqual(line.action, 'goal-stopped')
  assert.notEqual(line.action, 'pause-claim-expired')
  assert.ok(prompts.some((item) => item.id === CAP_A), `the captain received the continuation message: ${JSON.stringify(prompts.map((p) => p.id))}`)
  assert.equal(runtime.state.sessions[CAP_A].lastRecoveryAction, line.action)
  assert.equal(runtime.state.sessions[CAP_A].lastRecoveryDetail, line.detail)
})

// ---------------------------------------------------------------------------
// ⑦ REFUSALS ARE FINAL (T4-F2): NOTHING RE-QUEUES A REFUSED CAPTAIN — NEITHER
// THE NEXT BATCH OF THIS BOOT NOR A LATER BOOT OF THE SAME PAUSE
// ---------------------------------------------------------------------------

/** Pretend a new host process boots from the state file the previous boot wrote. */
function nextBootFile(file) {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  raw.bootPid = Number.isFinite(Number(raw.bootPid)) ? Number(raw.bootPid) + 100_003 : 900_001
  fs.writeFileSync(file, JSON.stringify(raw), 'utf8')
}

test('⑦ pause-claim-expired is final: a goal paused again after our pause is NOT ours; one result line, pending cleared, not queued on the next boot', async (t) => {
  const { dir, file } = fieldStateFile(t, 'expired')
  // Our pause saw the goal paused at revision 4; the live goal is paused at
  // revision 6 — mutated again afterwards (the user paused it again). The claim
  // must NOT survive the re-check: the goal stays quiet.
  const snap = { goalId: 'goal-alpha', phase: 'paused', revision: 4, updatedAt: NOW - 29_500, at: NOW - 29_400 }
  stampConfirmed(file, 'alpha', CAP_A, { generation: 1266, at: NOW - 30_000, goalSnapshot: snap })
  const host = liveGoalHost({
    [CAP_A]: { id: 'goal-alpha', revision: 6, phase: 'paused', updatedAt: NOW - 10_000, activation: 'armed', roundsStarted: 1, maxGoalRounds: 10 },
  })
  const prompts = []
  // maxSessions 1 forces several batches, so a re-queued captain would be seen.
  const { runtime, timeouts } = mount(file, { prompts, goals: host.goals, config: { maxSessions: 1, recoveryBatchDelayMs: 0 } })
  await runBoot(timeouts, 900)

  const record = readRecord(dir)
  const mine = record.results.filter((item) => item && item.sessionId === CAP_A)
  assert.equal(mine.length, 1, `the refused captain is attempted exactly once in this boot: ${JSON.stringify(record.results)}`)
  assert.equal(mine[0].action, 'pause-claim-expired', JSON.stringify(mine[0]))
  const entry = runtime.state.sessions[CAP_A]
  assert.equal(entry.lastRecoveryAction, 'pause-claim-expired', 'the refusal reason is kept on the entry')
  assert.match(String(entry.lastRecoveryDetail || ''), /evidence is no longer/, 'the detail says why')
  assert.notEqual(entry.pendingResume, true, 'the refusal is not undone by a later batch: pendingResume stays false')
  assert.equal(host.resumeCalls.length, 0, 'the user\'s later pause is never revoked')
  assert.ok(!prompts.some((item) => item.id === CAP_A), 'the captain is not woken')
  assert.ok(pausedTeamWakeHandled(runtime.state, { sessionId: CAP_A, teamId: 'alpha', generation: 1266, at: NOW - 30_000 }), 'the pause is recorded as settled')

  // THE NEXT BOOT of the same generation: the same pause no longer queues the captain.
  nextBootFile(file)
  const secondPrompts = []
  const second = mount(file, { prompts: secondPrompts, goals: host.goals, config: { maxSessions: 1, recoveryBatchDelayMs: 0 } })
  await runBoot(second.timeouts, 900)
  const secondRecord = readRecord(dir)
  assert.ok(!second.runtime.state.bootWake.candidates.includes(CAP_A), `the refused captain is not a candidate on the next boot: ${JSON.stringify(second.runtime.state.bootWake)}`)
  assert.ok(!secondRecord.results.some((item) => item && item.sessionId === CAP_A), 'the refused captain has no result on the next boot')
  assert.ok(!secondPrompts.some((item) => item.id === CAP_A), 'the refused captain is not woken on the next boot')
  assert.notEqual(second.runtime.state.sessions[CAP_A].pendingResume, true, 'the refused captain is not back in the pending queue')
})

test('⑦ goal-stopped is final: a paused-team captain whose pause has no goal snapshot stays quiet once and is not re-queued', async (t) => {
  const { dir, file } = fieldStateFile(t, 'goal-stopped')
  // A confirmed pause recorded WITHOUT a goal snapshot (a legacy row): no claim
  // can be written, and the live goal is paused → the existing "user stopped it"
  // rule keeps the captain quiet. That refusal must be final for this pause.
  stampConfirmed(file, 'legacy-team', CAP_B, { generation: 1266, at: NOW - 30_000 })
  const host = liveGoalHost({
    [CAP_B]: { id: 'goal-legacy', revision: 2, phase: 'paused', updatedAt: NOW - 20_000, activation: 'armed', roundsStarted: 0, maxGoalRounds: 10 },
  })
  const prompts = []
  const { runtime, timeouts } = mount(file, { prompts, goals: host.goals, config: { maxSessions: 1, recoveryBatchDelayMs: 0 } })
  await runBoot(timeouts, 900)

  const record = readRecord(dir)
  const mine = record.results.filter((item) => item && item.sessionId === CAP_B)
  assert.equal(mine.length, 1, `the refused captain is attempted exactly once in this boot: ${JSON.stringify(record.results)}`)
  assert.equal(mine[0].action, 'goal-stopped', JSON.stringify(mine[0]))
  const entry = runtime.state.sessions[CAP_B]
  assert.equal(entry.lastRecoveryAction, 'goal-stopped', 'the refusal reason is kept on the entry')
  assert.match(String(entry.lastRecoveryDetail || ''), /stopped this goal|the goal is paused/, 'the detail says why')
  assert.notEqual(entry.pendingResume, true, 'pendingResume is not re-set after the refusal')
  assert.equal(host.resumeCalls.length, 0, 'a goal with no ownership evidence is never resumed')
  assert.ok(!prompts.some((item) => item.id === CAP_B), 'the captain is not woken')
  assert.ok(pausedTeamWakeHandled(runtime.state, { sessionId: CAP_B, teamId: 'legacy-team', generation: 1266, at: NOW - 30_000 }))

  nextBootFile(file)
  const second = mount(file, { prompts: [], goals: host.goals, config: { maxSessions: 1, recoveryBatchDelayMs: 0 } })
  await runBoot(second.timeouts, 900)
  const secondRecord = readRecord(dir)
  assert.ok(!second.runtime.state.bootWake.candidates.includes(CAP_B), `not a candidate on the next boot: ${JSON.stringify(second.runtime.state.bootWake)}`)
  assert.ok(!secondRecord.results.some((item) => item && item.sessionId === CAP_B), 'no result on the next boot')
  assert.notEqual(second.runtime.state.sessions[CAP_B].pendingResume, true, 'not left in the pending queue')
})

// ---------------------------------------------------------------------------
// ⑧ THE SETTLED-PAUSE RECORD: ROUND-TRIP, NEW PAUSE WAKES AGAIN, OLD ONE DOES NOT
// ---------------------------------------------------------------------------

test('⑧ a settled pause survives a checkpoint round-trip; the same pause stays settled and a new confirmed pause wakes the captain again', () => {
  const state = createEmptyState(NOW)
  state.bootId = 'boot-1'
  const oldPause = { sessionId: CAP_A, teamId: 'alpha', generation: 1266, at: NOW - 30_000, goalSnapshot: { goalId: 'goal-alpha', phase: 'paused', revision: 4 } }
  recordPausedTeamWake(state, oldPause, { action: 'resume-paused-by-us-goal', now: NOW })
  assert.equal(pausedTeamWakeHandled(state, oldPause), true)

  const reloaded = normalizeState(JSON.parse(JSON.stringify(state)), NOW + 1000)
  assert.equal(reloaded.repaired, false, 'the new top-level key is in the allowlist and the read shape')
  assert.equal(pausedTeamWakeHandled(reloaded.state, oldPause), true, 'settled survives a read/write round-trip')
  assert.equal(reloaded.state.pausedTeamWakes[CAP_A].alpha.action, 'resume-paused-by-us-goal', 'keyed by (sessionId, teamId)')
  assert.equal(reloaded.state.pausedTeamWakes[CAP_A].alpha.pausedAt, NOW - 30_000)

  // A NEW confirmed pause of the same team (new time) is a new fact: the captain is a candidate again.
  const newPause = { ...oldPause, at: NOW - 1_000 }
  assert.equal(pausedTeamWakeHandled(state, newPause), false, 'a new pause is not suppressed by the old settlement')
  const plan = withPausedTeamCandidates(state, { recover: false, sessions: [] }, [newPause], { now: NOW })
  assert.deepEqual(plan.pausedTeamCaptainsAdded, [CAP_A], 'the new pause wakes the captain again')

  // The old pause is still suppressed, even with an exclude set that does not name it.
  const again = withPausedTeamCandidates(state, { recover: false, sessions: [] }, [oldPause], { now: NOW })
  assert.deepEqual(again.pausedTeamCaptainsAdded, [], 'the settled pause does not queue the captain again')
})

test('⑧ withPausedTeamCandidates writes the ledger claim in the adoptDisarmedGoals shape and honours exclude before writing', () => {
  const state = createEmptyState(NOW)
  state.bootId = 'boot-1'
  const snap = { goalId: 'goal-alpha', phase: 'paused', revision: 4, updatedAt: NOW - 29_500, at: NOW - 29_400 }
  const item = { sessionId: CAP_A, teamId: 'alpha', generation: 1266, at: NOW - 30_000, goalSnapshot: snap }

  // An excluded session (already attempted by this boot) gets NOTHING written.
  const excludedPlan = withPausedTeamCandidates(state, { recover: false, sessions: [] }, [item], { now: NOW, exclude: new Set([CAP_A]) })
  assert.deepEqual(excludedPlan.pausedTeamCaptainsAdded, [])
  assert.equal(excludedPlan.recover, false)
  assert.equal(state.sessions[CAP_A], undefined, 'no entry is created for an already-attempted captain')

  const plan = withPausedTeamCandidates(state, { recover: false, sessions: [] }, [item], { now: NOW })
  assert.deepEqual(plan.pausedTeamCaptainsAdded, [CAP_A])
  const entry = state.sessions[CAP_A]
  assert.equal(entry.pendingResume, true)
  assert.deepEqual(entry.goalPausedByUs, { teamId: 'alpha', generation: 1266, at: NOW - 30_000, goalId: 'goal-alpha', goalRevision: 4 },
    'the claim has the same shape adoptDisarmedGoals writes')
  assert.equal(entry.goal.goalId, 'goal-alpha')
  assert.equal(entry.goal.goalRevision, 4)
  assert.equal(entry.goal.phase, null, 'the recorded phase is not invented from the snapshot; only the live goal decides')

  // The clamp: setBootWake carries its own pausedTeamCaptainsAdded field and the new why copy.
  setBootWake(state, { rule: 'cycle', requestersAdded: [REQUESTER], pausedTeamCaptainsAdded: [CAP_A], candidates: [REQUESTER, CAP_A], now: NOW })
  assert.deepEqual(state.bootWake.pausedTeamCaptainsAdded, [CAP_A])
  assert.deepEqual(state.bootWake.requestersAdded, [REQUESTER])
  assert.match(state.bootWake.why, /captains of the teams this restart soft-paused/)
  const back = normalizeState(JSON.parse(JSON.stringify(state)), NOW).state.bootWake
  assert.deepEqual(back.pausedTeamCaptainsAdded, [CAP_A])
  assert.deepEqual(back.requestersAdded, [REQUESTER])
})

// ---------------------------------------------------------------------------
// ⑨ T4R-F1: THE SESSION'S OWN GOAL RECORD IS NEVER OVERWRITTEN
// ---------------------------------------------------------------------------

test('⑨ T4R-F1 claimed layer: a ledger snapshot naming a DIFFERENT goal than the session carries writes no claim and leaves entry.goal alone', () => {
  const state = createEmptyState(NOW)
  const ownGoal = { goalId: 'goal-user-new', goalRevision: 7, phase: 'paused', updatedAt: NOW - 20_000 }
  state.sessions['session-own-goal'] = {
    sessionId: 'session-own-goal',
    running: false,
    pendingResume: false,
    pendingSince: null,
    reasons: ['turn'],
    updatedAt: NOW - 40_000,
    goal: { ...ownGoal },
  }
  const item = {
    sessionId: 'session-own-goal',
    teamId: 'mismatch-team',
    generation: 1266,
    at: NOW - 30_000,
    goalSnapshot: { goalId: 'goal-1', phase: 'paused', revision: 2, updatedAt: NOW - 35_000, at: NOW - 34_000 },
  }
  const plan = withPausedTeamCandidates(state, { recover: false, sessions: [] }, [item], { now: NOW })
  assert.deepEqual(plan.pausedTeamCaptainsAdded, ['session-own-goal'], 'the candidate stays: the pause ledger names the captain')
  const entry = state.sessions['session-own-goal']
  assert.deepEqual(entry.goal, ownGoal, 'entry.goal is byte for byte the session\'s own record (id, revision, paused phase)')
  assert.equal(entry.goalPausedByUs, false, 'no ownership claim is written for a goal the snapshot does not name')
  assert.equal(entry.pendingResume, true, 'the candidate itself is still queued')

  // Same goalId as the session already carries: the claim may be written, the record STILL stays untouched.
  const state2 = createEmptyState(NOW)
  const ownGoal2 = { goalId: 'goal-1', goalRevision: 2, phase: 'paused', updatedAt: NOW - 36_000 }
  state2.sessions['session-same-goal'] = { sessionId: 'session-same-goal', running: false, pendingResume: false, updatedAt: NOW - 40_000, goal: { ...ownGoal2 } }
  withPausedTeamCandidates(state2, { recover: false, sessions: [] }, [{ ...item, sessionId: 'session-same-goal' }], { now: NOW })
  const entry2 = state2.sessions['session-same-goal']
  assert.deepEqual(entry2.goal, ownGoal2, 'an existing goal record with the same id is not rewritten')
  assert.equal(entry2.goalPausedByUs.goalId, 'goal-1', 'the matching goal can claim the pause')
})

test('⑨ T4R-F1 field E2E: the session\'s own goal is user-paused and the ledger snapshot names an earlier goal -> not woken, not resumed, entry.goal unchanged', async (t) => {
  const { dir, file } = fieldStateFile(t, 'goal-mismatch')
  const ownGoal = { goalId: 'goal-user-new', goalRevision: 7, phase: 'paused', updatedAt: NOW - 20_000 }
  // The session carries its OWN goal record: a goal the user stopped.
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  raw.sessions['session-own-goal'] = {
    sessionId: 'session-own-goal',
    running: false,
    pendingResume: false,
    pendingSince: null,
    reasons: ['turn'],
    updatedAt: NOW - 40_000,
    goal: { ...ownGoal },
  }
  fs.writeFileSync(file, JSON.stringify(raw), 'utf8')
  // The confirmed pause ledger names an EARLIER goal of the team (goal-1).
  stampConfirmed(file, 'mismatch-team', 'session-own-goal', {
    generation: 1266,
    at: NOW - 30_000,
    goalSnapshot: { goalId: 'goal-1', phase: 'paused', revision: 2, updatedAt: NOW - 35_000, at: NOW - 34_000 },
  })

  // The host cannot read that goal at this instant (the reviewer's probe shape):
  // the only evidence of "the user stopped it" is the session's own record.
  const host = liveGoalHost({})
  const prompts = []
  const { runtime, timeouts } = mount(file, { prompts, goals: host.goals })
  await runBoot(timeouts, 700)

  const record = readRecord(dir)
  const entry = runtime.state.sessions['session-own-goal']
  assert.ok(entry, 'the entry still exists')
  assert.deepEqual(entry.goal, ownGoal, 'entry.goal is exactly the record the session had: goalId, revision and paused phase untouched')
  assert.equal(entry.goalPausedByUs, false, 'no claim was written from the mismatching snapshot')
  assert.ok(runtime.state.bootWake.candidates.includes('session-own-goal'), 'it is still a candidate because the pause ledger names its team')
  const line = record.results.find((item) => item && item.sessionId === 'session-own-goal')
  assert.ok(line, `the candidate was handled: ${JSON.stringify(record.results)}`)
  assert.equal(line.action, 'goal-stopped', `the user's paused goal stays quiet: ${JSON.stringify(line)}`)
  assert.notEqual(line.action, 'resume-paused-by-us-goal')
  assert.notEqual(line.action, 'resume-via-prompt')
  assert.ok(!prompts.some((item) => item.id === 'session-own-goal'), 'the session is NOT woken with a continuation message')
  assert.equal(host.resumeCalls.length, 0, 'no goal is resumed for the mismatching snapshot')
  assert.notEqual(entry.pendingResume, true, 'the refused session is not left pending')
  // The other user-paused session of the fixture stays quiet too.
  assert.ok(!prompts.some((item) => item.id === 'session-user-paused'))
})

// ---------------------------------------------------------------------------
// ⑩ T4R-F2: A MERELY QUEUED CONTINUATION IS NOT A SETTLEMENT
// ---------------------------------------------------------------------------

test('⑩ the round is settled after its first boot: a queued continuation (goal-lookup-failed) is not proven in pausedTeamWakes, yet the next boot of the same generation wakes nobody and sends no prompt', async (t) => {
  const { dir, file } = fieldStateFile(t, 'queued-prompt')
  const snap = { goalId: 'goal-alpha', phase: 'paused', revision: 4, updatedAt: NOW - 29_500, at: NOW - 29_400 }
  stampConfirmed(file, 'alpha', CAP_A, { generation: 1266, at: NOW - 30_000, goalSnapshot: snap })
  const pause = { sessionId: CAP_A, teamId: 'alpha', generation: 1266, at: NOW - 30_000 }
  // A real paused team record exists in a remembered workspace, so the
  // announcement's agent-teams participant really attempts its return (t15/F3:
  // only attempted teams are settled on the ledger).
  const ws = tempDir(t, 'queued-prompt-workspace')
  const teamDir = path.join(ws, TEAM_DIR_NAME, 'alpha')
  fs.mkdirSync(teamDir, { recursive: true })
  fs.writeFileSync(path.join(teamDir, 'team.json'), JSON.stringify({
    id: 'alpha',
    name: 'alpha',
    captainSessionId: CAP_A,
    members: [],
    halted: false,
    phase: null,
    runtimeControl: { status: 'paused', revision: 7, updatedAt: NOW - 1_000 },
    tasks: [{ id: 't1', status: 'completed' }, { id: 't2', status: 'in_progress' }],
  }), 'utf8')
  rememberTeamWorkspaces(path.join(dir, 'team-workspaces.json'), [ws])
  const posted = []
  const hostPost = async (routePath, body, options) => {
    posted.push({ routePath, body, options })
    return { ok: true }
  }

  // No host goal can be read: the recovery only QUEUES a continuation message.
  const prompts = []
  const first = mount(file, { prompts, onlineOnFollowup: true, hostPost })
  await runBoot(first.timeouts, 700)
  assert.equal(posted.length, 1, `the participant returned the paused team once: ${JSON.stringify(posted)}`)
  assert.equal(posted[0].routePath, '/plugins/dsh-agent-teams/resume')
  assert.deepEqual({ sessionId: posted[0].body.sessionId, teamId: posted[0].body.teamId }, { sessionId: CAP_A, teamId: 'alpha' })
  const record1 = readRecord(dir)
  const teamCalled1 = Array.isArray(record1.called) ? record1.called.find((entry) => entry.name === 'agent-teams') : null
  assert.ok(teamCalled1 && teamCalled1.detail, `the participant ran: ${JSON.stringify(record1.called)}`)
  assert.deepEqual(teamCalled1.detail.resumedTeams.map((entry) => entry.teamId), ['alpha'])
  assert.equal(teamCalled1.detail.resumed, 1)
  const line1 = record1.results.find((item) => item && item.sessionId === CAP_A)
  assert.ok(line1, `the captain has a result: ${JSON.stringify(record1.results)}`)
  assert.equal(line1.action, 'goal-lookup-failed', `the message was queued after the goal lookup failed: ${JSON.stringify(line1)}`)
  assert.ok(prompts.some((item) => item.id === CAP_A), 'the continuation message was queued for the captain')
  assert.equal(pausedTeamWakeHandled(first.runtime.state, pause), false, 'the pausedTeamWakes record itself still treats a queued prompt as unproven')
  const entryAfterFirst = first.runtime.state.sessions[CAP_A]
  assert.ok(entryAfterFirst, 'the captain entry exists after the first boot')
  assert.notEqual(entryAfterFirst.pendingResume, true, 'the recovery cleared pending after queuing')

  // THE ROUND IS SETTLED ON THE LEDGER (2026-12-30): the first boot finished its
  // recovery and announcement, so this round's confirmed pause is marked returned.
  const ledgerAfterFirst = readPauseLedger(file)
  assert.equal(typeof ledgerAfterFirst.alpha.returnedAt, 'number', `returnedAt is written after the boot: ${JSON.stringify(ledgerAfterFirst.alpha)}`)
  assert.ok(Number.isFinite(ledgerAfterFirst.alpha.returnedAt))
  assert.equal(ledgerAfterFirst.alpha.returnedBootId, first.runtime.state.bootId, 'returnedBootId is the boot that gave the team back')
  assert.equal(ledgerAfterFirst.alpha.returnedReason, 'boot-returned')
  const returnedAt = ledgerAfterFirst.alpha.returnedAt

  // THE NEXT BOOT of the same generation: the ledger row is already returned, so
  // the captain is no longer a candidate and receives no prompt. (The
  // pausedTeamWakes record-level utility is still covered by tests ⑧ and ⑪.)
  nextBootFile(file)
  const prompts2 = []
  const second = mount(file, { prompts: prompts2, hostPost })
  await runBoot(second.timeouts, 700)
  assert.equal(posted.length, 1, 'no second resume POST on the same-generation next boot')
  const record2 = readRecord(dir)
  assert.ok(!second.runtime.state.bootWake.candidates.includes(CAP_A),
    `the settled round is not a candidate again on the next boot: ${JSON.stringify(second.runtime.state.bootWake)}`)
  assert.ok(!prompts2.some((item) => item.id === CAP_A), `the captain is not woken again on the next boot: ${JSON.stringify(prompts2.map((p) => p.id))}`)
  assert.ok(!record2.results.some((item) => item && item.sessionId === CAP_A), `second boot has no result line for the captain: ${JSON.stringify(record2.results)}`)
  assert.equal(pausedTeamWakeHandled(second.runtime.state, pause), false, 'the pausedTeamWakes record was not what suppressed it')
  assert.equal(readPauseLedger(file).alpha.returnedAt, returnedAt, 'a second settlement is idempotent: returnedAt does not move')
})

// ---------------------------------------------------------------------------
// ⑪ T4R-F3: ONE RECORD PER (sessionId, teamId) PAUSE
// ---------------------------------------------------------------------------

test('⑪ T4R-F3: one session captaining two paused teams keeps one record per (sessionId, teamId); one settlement never hides or overwrites the other', () => {
  const state = createEmptyState(NOW)
  state.bootId = 'boot-1'
  const pauseA = { sessionId: CAP_A, teamId: 'alpha', generation: 1266, at: NOW - 30_000 }
  const pauseB = { sessionId: CAP_A, teamId: 'beta', generation: 1266, at: NOW - 29_000 }

  recordPausedTeamWake(state, pauseA, { action: 'already-live', now: NOW })
  assert.equal(pausedTeamWakeHandled(state, pauseA), true)
  assert.equal(pausedTeamWakeHandled(state, pauseB), false, 'settling alpha does not settle beta')
  assert.equal(state.pausedTeamWakes[CAP_A].alpha.action, 'already-live')

  // A second record for the SAME session must sit beside the first, not replace it.
  recordPausedTeamWake(state, pauseB, { action: 'resume-paused-by-us-goal', now: NOW + 1 })
  assert.deepEqual(Object.keys(state.pausedTeamWakes[CAP_A]).sort(), ['alpha', 'beta'], 'one record per pause × captain')
  assert.equal(pausedTeamWakeHandled(state, pauseA), true, 'alpha survives the later beta record')
  assert.equal(pausedTeamWakeHandled(state, pauseB), true)
  assert.equal(state.pausedTeamWakes[CAP_A].alpha.pausedAt, NOW - 30_000)
  assert.equal(state.pausedTeamWakes[CAP_A].beta.pausedAt, NOW - 29_000)

  // Round-trip: the (sessionId, teamId) shape is read back intact.
  const reread = normalizeState(JSON.parse(JSON.stringify(state)), NOW + 10)
  assert.equal(reread.repaired, false)
  assert.equal(pausedTeamWakeHandled(reread.state, pauseA), true)
  assert.equal(pausedTeamWakeHandled(reread.state, pauseB), true)
  assert.equal(reread.state.pausedTeamWakes[CAP_A].alpha.action, 'already-live')
  assert.equal(reread.state.pausedTeamWakes[CAP_A].beta.action, 'resume-paused-by-us-goal')

  // Candidates: a settled team is skipped, while the other paused team of the same session still wakes it.
  const state2 = createEmptyState(NOW)
  state2.bootId = 'boot-2'
  recordPausedTeamWake(state2, pauseA, { action: 'already-live', now: NOW })
  const plan = withPausedTeamCandidates(state2, { recover: false, sessions: [] }, [
    { ...pauseA, goalSnapshot: null },
    { ...pauseB, goalSnapshot: null },
  ], { now: NOW })
  assert.deepEqual(plan.pausedTeamCaptainsAdded, [CAP_A], 'the unsettled beta pause still names the captain as a candidate')
  assert.equal(pausedTeamWakeHandled(state2, pauseA), true, 'alpha stays settled')
  assert.equal(pausedTeamWakeHandled(state2, pauseB), false, 'beta is not marked settled by being a candidate')

  // Same session, same team, a NEW pause time: a new pause × captain record that wakes it again.
  const pauseANew = { ...pauseA, at: NOW - 1_000 }
  assert.equal(pausedTeamWakeHandled(state, pauseANew), false, 'a new pause of the same team does not match the old record')
})
