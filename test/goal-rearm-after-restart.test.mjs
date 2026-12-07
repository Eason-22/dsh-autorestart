/**
 * A GOAL A RESTART DISARMED MUST BE GIVEN BACK (bug, 2026-11-11).
 *
 * User, verbatim: "刚刚重启的时候，这个目标没有被触发继续". The boot pass only
 * looks at sessions that already carry `pendingResume`; disarming a goal for the
 * restart never set one, so the session sat idle with its goal disarmed and
 * `recover_now` answered `no-pending-recovery`.
 *
 * The disarmed/parked records are written BEFORE the restart and survive it, so
 * `recoverableSessions` now adopts the ones from THIS restart before it looks
 * for pending work. These tests pin that, without a host and without a restart.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { isolateMarketState } from './_market-isolation.mjs'
import { apply } from '../index.js'
import { recoverableSessions } from '../lib/checkpoint.js'

// THE MARKET OF THIS MACHINE MUST NOT REACH THESE TESTS (2026-12-07). The gate
// reads the plugin market's queue log and its status route, and both live on
// the machine the suite runs on — so the colour of a test would depend on
// whether THIS machine happened to have an update queued. See
// test/_market-isolation.mjs.
isolateMarketState()

/** The smallest state the selector reads. */
function stateWith(overrides = {}) {
  return {
    sessions: {},
    ...overrides,
  }
}

test('a goal disarmed by THIS restart becomes pending work again', () => {
  const state = stateWith({
    restart: { requestedAt: 1000 },
    // The session existed (it was idle when the host went down): a record
    // WITHOUT a session is an orphan and is dropped.
    sessions: {
      'session-a': { sessionId: 'session-a', running: false, updatedAt: 1500 },
    },
    disarmedGoals: {
      // WHY the goal was taken away: the pending restart did it. The ownership
      // of a disarm is read from this field and from NOTHING else (the boot
      // does not guess it from the timestamps), so a record that does not
      // carry it is not ours to give back.
      'session-a': { goalId: 'goal-1', disarmedAt: 1500, resumedAt: null, reason: 'restart-queued' },
    },
  })
  const pending = recoverableSessions(state, { now: 2000 })
  assert.equal(pending.length, 1)
  assert.equal(pending[0].sessionId, 'session-a')
  assert.equal(pending[0].pendingResume, true)
  assert.equal(pending[0].goal.goalId, 'goal-1')
})

test('the legacy parked-goals map is NOT adopted any more (it has no reason to prove the plugin did it)', () => {
  // WHY THIS CASE IS THE OTHER WAY ROUND NOW: a parked record is the shape of
  // the PREVIOUS (pause-based) build — `normalizeParkedGoals` keeps `goalId`,
  // `parkedAt` and `resumedAt` and nothing else, so there is no `reason` in
  // it. The ownership of a disarm is read from the reason and from NOTHING
  // else, so nothing in this record says that the PLUGIN took the goal away:
  // it is not ours to give back and the boot leaves it exactly where it is.
  const state = stateWith({
    restart: { requestedAt: 1000 },
    sessions: {
      'session-b': { sessionId: 'session-b', running: false, updatedAt: 1500 },
    },
    parkedGoals: {
      'session-b': { goalId: 'goal-2', parkedAt: 1200, resumedAt: null },
    },
  })
  const pending = recoverableSessions(state, { now: 2000 })
  assert.deepEqual(pending.map((entry) => entry.sessionId), [], 'a parked record is not adopted')
  assert.deepEqual(
    state.parkedGoals['session-b'],
    { goalId: 'goal-2', parkedAt: 1200, resumedAt: null },
    'and the record is left exactly as it was',
  )
})

test('a record without a session is an orphan: it is dropped, not adopted', () => {
  // The session is gone, so the record can never be given back: adopting it
  // would only create a GHOST entry — a session that never existed, woken up
  // by a record of a goal nobody can resume.
  const state = stateWith({
    restart: { requestedAt: 1000 },
    disarmedGoals: {
      'session-gone': { goalId: 'goal-9', disarmedAt: 1500, resumedAt: null },
    },
  })
  assert.deepEqual(recoverableSessions(state, { now: 2000 }), [], 'an orphan record must not create a ghost session')
  assert.equal(state.disarmedGoals['session-gone'], undefined, 'the orphan record is dropped with the session')
})

test('a goal disarmed BEFORE this restart is history, not pending work (a record with no reason is never claimed)', () => {
  // Otherwise every boot would resurrect sessions from days ago. The record has
  // no `reason`: nothing in it says that the PLUGIN took this goal away, and
  // the ownership of a disarm is read from the reason and from nothing else —
  // so the record is not ours to give back, whatever the clock says.
  const state = stateWith({
    restart: { requestedAt: 1000 },
    disarmedGoals: {
      'session-old': { goalId: 'goal-old', disarmedAt: 999, resumedAt: null },
    },
  })
  assert.deepEqual(recoverableSessions(state, { now: 2000 }), [])
})

test('a goal that was already given back is not adopted twice', () => {
  const state = stateWith({
    restart: { requestedAt: 1000 },
    disarmedGoals: {
      'session-c': { goalId: 'goal-3', disarmedAt: 1500, resumedAt: 1800 },
    },
  })
  assert.deepEqual(recoverableSessions(state, { now: 2000 }), [])
})

test('without a restart request the adoption is skipped (nothing to attribute)', () => {
  const state = stateWith({
    disarmedGoals: {
      'session-d': { goalId: 'goal-4', disarmedAt: 1500, resumedAt: null },
    },
  })
  assert.deepEqual(recoverableSessions(state, { now: 2000 }), [])
})

test('an already running session is left alone: it needs no recovery nudge', () => {
  const state = stateWith({
    restart: { requestedAt: 1000 },
    sessions: {
      'session-e': { sessionId: 'session-e', running: true, updatedAt: 1500 },
    },
    disarmedGoals: {
      // The plugin's own disarm: the record names the reason, so the guard
      // that is really tested here is the RUNNING one and not the ownership
      // one.
      'session-e': { goalId: 'goal-5', disarmedAt: 1500, resumedAt: null, reason: 'restart-blocking' },
    },
  })
  const pending = recoverableSessions(state, { now: 2000 })
  assert.equal(pending.length, 1)
  // Adopted or not, the session is recovered exactly once and keeps running.
  assert.equal(pending[0].sessionId, 'session-e')
  assert.equal(pending[0].running, true)
  assert.notEqual(pending[0].pendingResume, true, 'a running session needs no recovery nudge')
})

test('the prototype keys the session maps guard against are never adopted', () => {
  const state = stateWith({
    restart: { requestedAt: 1000 },
    disarmedGoals: {
      __proto__: { goalId: 'goal-evil', disarmedAt: 1500, resumedAt: null },
    },
  })
  assert.deepEqual(recoverableSessions(state, { now: 2000 }), [])
})

test('a session that is over the model context window is never adopted', () => {
  // The over-limit marker is an OBJECT (`{ over: true, ... }`), not a boolean.
  // The old check (`entry.contextOverflow === true`) never matched it, so an
  // over-limit session was adopted and re-armed on every single boot.
  const state = stateWith({
    restart: { requestedAt: 1000 },
    sessions: {
      'session-big': {
        sessionId: 'session-big',
        updatedAt: 1500,
        contextOverflow: { over: true, inputTokens: 200000, contextWindow: 128000 },
      },
    },
    disarmedGoals: {
      // The plugin's own disarm: the record names the reason, so the guard
      // that is really tested here is the OVER-LIMIT one and not the
      // ownership one.
      'session-big': { goalId: 'goal-1', disarmedAt: 1500, resumedAt: null, reason: 'restart-blocking' },
    },
  })
  assert.deepEqual(recoverableSessions(state, { now: 2000 }), [], 'an over-limit session must never be resurrected')
})

// ---------------------------------------------------------------------------
// THE BOOT ITSELF MUST GIVE THE GOAL BACK (bug, 2026-11-11).
//
// The boot pass computed its plan FIRST and returned early when the plan said
// "nothing to recover". But the plan only looks at sessions that ALREADY carry
// `pendingResume`, and the adoption — the thing that writes that mark for a
// goal the restart disarmed and never gave back — ran later. So the boot ended
// before the adoption could ever happen, and a session whose only pending work
// was a disarmed goal sat idle until somebody typed `recover_now`.
//
// THIS TEST GOES THROUGH THE REAL PLUGIN: the boot recovery pass of a host
// that just restarted, with the checkpoint of the previous boot on disk.
// ---------------------------------------------------------------------------

/**
 * A temporary checkpoint file that holds the state of the previous boot.
 *
 * @param {string} label
 * @param {object} state the state of the previous boot
 * @returns {string} the path of the checkpoint file
 */
function tempStateFile(label, state) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-autorestart-boot-${label}-`))
  const file = path.join(dir, 'state.json')
  fs.writeFileSync(file, JSON.stringify(state), 'utf8')
  return file
}

/**
 * A fake Cordis context that remembers the boot timer, so the test can fire it.
 *
 * With `agent` + `goal` it also models a LIVE session: the goal can be read,
 * the goal can be re-armed (`resumed`), and a continuation message would be
 * recorded in `injected` instead of being sent.
 */
function createContext({ agent = null, goal = null, resumed = [], injected = [], warnings = [] } = {}) {
  const routes = []
  const timers = []
  const handlers = new Map()
  const timeouts = []
  const webServer = {
    register: (route) => {
      routes.push(route)
      return () => {}
    },
    getOrigin: () => 'http://127.0.0.1:1234',
    tapIndex: () => () => {},
  }
  const live = agent === null ? undefined : agent
  if (live && typeof live.followup !== 'function') {
    live.followup = (message) => { injected.push(message) }
  }
  const agents = live === undefined ? [] : [live]
  const ctx = {
    logger: {
      info: () => undefined,
      warn: (...parts) => { warnings.push(parts.map((part) => (typeof part === 'string' ? part : JSON.stringify(part))).join(' ')) },
      error: () => undefined,
    },
    fiber: { state: 2 },
    agents: {
      list: () => agents,
      roots: () => agents,
      get: (id) => agents.find((entry) => entry.id === id),
    },
    goals: {
      get: (target) => (target && goal ? goal : undefined),
      resume: (target, revision) => { resumed.push({ id: target && target.id, revision }) },
    },
    tools: { register: () => () => {}, guard: () => () => {} },
    on: (event, handler) => {
      const list = handlers.get(event) || []
      list.push(handler)
      handlers.set(event, list)
      return () => {}
    },
    effect: (fn) => { fn(); return () => {} },
    interval: (fn, ms) => {
      const timer = { fn, ms, disposed: false }
      timers.push(timer)
      return () => { timer.disposed = true }
    },
    timeout: (fn, ms) => {
      timeouts.push({ fn, ms })
      return () => {}
    },
    get: (name) => (name === 'webServer' ? webServer : undefined),
  }
  return { ctx, routes, timers, timeouts, resumed, injected, warnings }
}

/** Let the boot recovery promise chain settle. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 30))

test('the boot gives back a goal the restart disarmed, with nothing else pending', async () => {
  const now = Date.now()
  const stateFile = tempStateFile('adopt', {
    version: 1,
    // A DIFFERENT pid: the host really restarted.
    bootPid: 1,
    generation: 3,
    phase: 'running',
    // The restart that took the goal away is still on the record.
    restart: { requestedAt: now - 5000, attempt: 0, notBefore: 0 },
    // NOTHING is running and NOTHING is queued: the only pending work in the
    // whole profile is the goal this restart disarmed. The session itself
    // exists (it was idle when the host went down) — a record WITHOUT a
    // session is an orphan and is dropped.
    sessions: {
      'session-x': { sessionId: 'session-x', running: false, updatedAt: now },
    },
    disarmedGoals: {
      // WHY the goal was taken away: the pending restart did it. The ownership
      // of a disarm is read from this field and from NOTHING else, so a record
      // without it would not be given back.
      'session-x': { goalId: 'goal-1', disarmedAt: now - 4000, resumedAt: null, reason: 'restart-queued' },
    },
  })

  const { ctx, timeouts } = createContext()
  const runtime = apply(ctx, {
    stateFile,
    recoveryDelayMs: 0,
    enabled: true,
    resumeOnBoot: true,
    maxSessions: 4,
  })

  // The boot recovery pass is the first thing the plugin schedules on a new
  // boot: fire it.
  const boot = timeouts[0]
  assert.ok(boot, 'the boot recovery pass must be scheduled')
  boot.fn()
  await settle()

  const entry = runtime.state.sessions['session-x']
  assert.ok(entry, 'the session of the disarmed goal must be in the checkpoint after the boot')
  assert.equal(entry.pendingResume, true, 'the goal must be given back: the session is pending work again')
  assert.equal(entry.goal.goalId, 'goal-1', 'and it is the goal the restart disarmed')
})

// ---------------------------------------------------------------------------
// A GOAL THE USER STOPPED MUST NOT BE WOKEN UP (bug, 2026-11-11).
//
// `continuum_park_goal` leaves a disarm record; if the user PAUSES that goal
// afterwards, the record is stale: adopting it queues a continuation message
// and WAKES the session the user deliberately silenced. There are two guards,
// and BOTH of them are needed:
//
//   1. the ADOPTION does not queue a stopped goal at all, and
//   2. the CONTINUATION is not injected into a stopped goal either (the session
//      may have been queued before the goal was paused).
// ---------------------------------------------------------------------------

/** The checkpoint of a host that restarted with a disarmed goal behind. */
function bootStateWith(now, { sessions = idleSession(now) } = {}) {
  return {
    version: 1,
    // A DIFFERENT pid: the host really restarted.
    bootPid: 1,
    generation: 3,
    phase: 'running',
    // The restart that took the goal away is still on the record.
    restart: { requestedAt: now - 5000, attempt: 0, notBefore: 0 },
    sessions,
    disarmedGoals: {
      // WHY the goal was taken away: the PLUGIN disarmed it for the restart.
      // The ownership of a disarm is read from this field and from NOTHING
      // else, so a record without it would not be given back.
      'session-x': { goalId: 'goal-1', disarmedAt: now - 4000, resumedAt: null, reason: 'restart-blocking' },
    },
  }
}

/**
 * The session of the disarmed goal: it existed, it was idle when the host went
 * down, and it is neither running nor queued. A record WITHOUT a session is an
 * orphan and is dropped — so the fixture has to carry the session.
 */
function idleSession(now) {
  return { 'session-x': { sessionId: 'session-x', running: false, updatedAt: now } }
}

/** Fire the boot recovery pass and let it settle. */
async function runBoot(runtime, timeouts) {
  const boot = timeouts[0]
  assert.ok(boot, 'the boot recovery pass must be scheduled')
  boot.fn()
  await settle()
  return runtime
}

test('a goal the user PAUSED is neither adopted nor woken up', async () => {
  const now = Date.now()
  const stateFile = tempStateFile('paused', bootStateWith(now))
  const resumed = []
  const injected = []
  const { ctx, timeouts } = createContext({
    agent: { id: 'session-x', status: 'idle' },
    // The user stopped this goal after the plugin disarmed it.
    goal: { id: 'goal-1', revision: 1, phase: 'paused', activation: 'armed', roundsStarted: 1, maxGoalRounds: 10 },
    resumed,
    injected,
  })
  const runtime = apply(ctx, {
    stateFile,
    recoveryDelayMs: 0,
    enabled: true,
    resumeOnBoot: true,
    maxSessions: 4,
  })

  await runBoot(runtime, timeouts)

  const entry = runtime.state.sessions['session-x']
  assert.equal(entry === undefined || entry.pendingResume !== true, true,
    'a paused goal must not become pending work again')
  assert.deepEqual(resumed, [], 'a paused goal must not be re-armed')
  assert.deepEqual(injected, [], 'a paused goal must not get a continuation message')
})

test('the CONTROL: the goal the plugin disarmed is given back', async () => {
  const now = Date.now()
  const stateFile = tempStateFile('armed', bootStateWith(now))
  const resumed = []
  const injected = []
  const { ctx, timeouts } = createContext({
    agent: { id: 'session-x', status: 'idle' },
    // The plugin's own disarm: the goal is still `active`, it only lost its
    // continuation authority. This is the goal the boot has to GIVE BACK.
    goal: { id: 'goal-1', revision: 1, phase: 'active', activation: 'disarmed', roundsStarted: 1, maxGoalRounds: 10 },
    resumed,
    injected,
  })
  const runtime = apply(ctx, {
    stateFile,
    recoveryDelayMs: 0,
    enabled: true,
    resumeOnBoot: true,
    maxSessions: 4,
  })

  await runBoot(runtime, timeouts)

  assert.equal(resumed.length, 1, 'the goal of a disarmed session is given back')
  assert.deepEqual(injected, [], 'the re-armed goal continues on its own: no continuation message needed')
})

test('the CONTROL: a session whose goal is still armed is recovered as before', async () => {
  const now = Date.now()
  const stateFile = tempStateFile('still-armed', bootStateWith(now))
  const resumed = []
  const injected = []
  const warnings = []
  const { ctx, timeouts } = createContext({
    agent: { id: 'session-x', status: 'idle' },
    // WHY THE LIVE GOAL IS NOT THE ONE IN THE RECORD: the goal this session
    // holds NOW is still armed, and an armed goal is not the plugin's to
    // re-arm. The record is the plugin's own disarm of the PREVIOUS goal of
    // this session (that is why the session is pending work), so the plugin
    // gives THAT goal back — not this one — and the session is continued the
    // ordinary way, with a message.
    goal: { id: 'goal-2', revision: 1, phase: 'active', activation: 'armed', roundsStarted: 1, maxGoalRounds: 10 },
    resumed,
    injected,
    warnings,
  })
  const runtime = apply(ctx, {
    stateFile,
    recoveryDelayMs: 0,
    enabled: true,
    resumeOnBoot: true,
    maxSessions: 4,
  })

  await runBoot(runtime, timeouts)

  const entry = runtime.state.sessions['session-x']
  assert.ok(entry, 'the session was adopted by the boot')
  assert.equal(injected.length >= 1, true,
    'the work continues: the session got its continuation message — ' + JSON.stringify({ entry, warnings }))
  assert.deepEqual(resumed, [], 'an armed goal needs no re-arming')
})

test('a session the user paused keeps quiet even when the restart interrupted it', async () => {  // The session was RUNNING when the host went down: the boot marks it as
  // pending work, and the recovery would inject a continuation. The goal is
  // paused now — the user stopped it — so the session must stay quiet.
  const now = Date.now()
  const stateFile = tempStateFile('paused-running', bootStateWith(now, {
    sessions: {
      'session-x': { sessionId: 'session-x', running: true, updatedAt: now - 6000 },
    },
  }))
  const resumed = []
  const injected = []
  const { ctx, timeouts } = createContext({
    agent: { id: 'session-x', status: 'idle' },
    goal: { id: 'goal-1', revision: 1, phase: 'paused', activation: 'armed', roundsStarted: 1, maxGoalRounds: 10 },
    resumed,
    injected,
  })
  const runtime = apply(ctx, {
    stateFile,
    recoveryDelayMs: 0,
    enabled: true,
    resumeOnBoot: true,
    maxSessions: 4,
  })

  await runBoot(runtime, timeouts)

  assert.deepEqual(injected, [], 'no continuation message may wake a session the user paused')
  assert.deepEqual(resumed, [], 'and its goal must not be re-armed either')
})

test('a record without a session is an orphan: it is dropped, not adopted', async () => {
  // The session is gone, so the record can never be given back: adopting it
  // would only create a GHOST entry — a session that never existed, woken up
  // by a record of a goal nobody can resume. The record is dropped with the
  // session, so it does not come back on every boot.
  const now = Date.now()
  const stateFile = tempStateFile('orphan', bootStateWith(now, { sessions: {} }))
  const resumed = []
  const injected = []
  const { ctx, timeouts } = createContext({
    agent: { id: 'session-x', status: 'idle' },
    goal: { id: 'goal-1', revision: 1, phase: 'active', activation: 'armed', roundsStarted: 1, maxGoalRounds: 10 },
    resumed,
    injected,
  })
  const runtime = apply(ctx, {
    stateFile,
    recoveryDelayMs: 0,
    enabled: true,
    resumeOnBoot: true,
    maxSessions: 4,
  })

  await runBoot(runtime, timeouts)

  assert.equal(runtime.state.sessions['session-x'], undefined, 'an orphan record must not create a ghost session')
  assert.equal(runtime.state.disarmedGoals['session-x'], undefined, 'the orphan record is dropped with the session')
  assert.deepEqual(resumed, [], 'and nothing is re-armed')
  assert.deepEqual(injected, [], 'and no continuation message is injected')
})

// ---------------------------------------------------------------------------
// THE DISARM BELONGS TO THE WHOLE CYCLE, NOT TO ONE REQUEST (bug, 2026-11-12).
//
// The boot adopted a disarm only when its timestamp was not older than
// `restart.requestedAt` — and that field is rewritten by every requester that
// comes later (and pushed into the future by `defer_seconds`). So the disarm
// that happened FIRST looked like history: the boot had nothing to adopt and
// the goal stayed disarmed for ever.
//
// The record now carries the OWNERSHIP of the disarm (why it happened, which
// cycle, which revision of the goal), and the boot reads that instead of a
// timestamp that moves.
// ---------------------------------------------------------------------------

/**
 * The checkpoint of a host that restarted with a disarm of THIS cycle behind —
 * the disarm happened BEFORE the requester that the request record names.
 *
 * @param {number} now
 * @returns {object} the state of the previous boot
 */
function bootStateOfTheCycle(now) {
  return {
    version: 1,
    // A DIFFERENT pid: the host really restarted.
    bootPid: 1,
    generation: 4,
    phase: 'running',
    // The cycle started before the disarm, and the request record names a
    // requester that asked LATER than the disarm. The cycle start is a fact
    // about the state — that is where `requestRestart` writes it.
    restart: {
      generation: 4,
      requestedAt: now - 5000,
      attempt: 0,
      notBefore: 0,
      parkGoals: true,
    },
    restartCycleStartedAt: now - 9000,
    sessions: {
      'session-x': { sessionId: 'session-x', running: false, updatedAt: now },
    },
    disarmedGoals: {
      'session-x': {
        goalId: 'goal-1',
        disarmedAt: now - 8000,
        resumedAt: null,
        reason: 'restart-blocking',
        cycle: 3,
        goalRevision: 2,
      },
    },
  }
}

test('the boot gives back the goal a later requester took with it', async () => {
  const now = Date.now()
  const stateFile = tempStateFile('cycle-own', bootStateOfTheCycle(now))
  const resumed = []
  const injected = []
  const { ctx, timeouts } = createContext({
    agent: { id: 'session-x', status: 'idle' },
    // The goal the plugin disarmed before the restart: it is still durably
    // active, it only lost its activation.
    goal: { id: 'goal-1', revision: 3, phase: 'active', activation: 'disarmed', roundsStarted: 1, maxGoalRounds: 10 },
    resumed,
    injected,
  })
  const runtime = apply(ctx, {
    stateFile,
    recoveryDelayMs: 0,
    enabled: true,
    resumeOnBoot: true,
    maxSessions: 4,
  })

  await runBoot(runtime, timeouts)

  const entry = runtime.state.sessions['session-x']
  assert.ok(entry, 'the session of the disarmed goal is in the checkpoint after the boot')
  assert.equal(resumed.length, 1, 'the goal is given back: the disarm belonged to this cycle')
  assert.equal(entry.lastRecoveryAction, 'resume-disarmed-goal', 'and the recovery says what it did')
  assert.notEqual(runtime.state.disarmedGoals['session-x'].resumedAt, null, 'the record says the goal came back')
  assert.ok(
    Array.isArray(entry.reasons) && entry.reasons.some((reason) => /disarmed this goal/.test(String(reason))),
    'the session was pending work: the boot adopted the disarm of the cycle',
  )
})

test('a goal the user PAUSED is not woken up by the boot (a record of this cycle)', async () => {
  const now = Date.now()
  const stateFile = tempStateFile('cycle-paused', bootStateOfTheCycle(now))
  const resumed = []
  const injected = []
  const { ctx, timeouts } = createContext({
    agent: { id: 'session-x', status: 'idle' },
    // The user stopped this goal after the plugin disarmed it.
    goal: { id: 'goal-1', revision: 3, phase: 'paused', activation: 'armed', roundsStarted: 1, maxGoalRounds: 10 },
    resumed,
    injected,
  })
  const runtime = apply(ctx, {
    stateFile,
    recoveryDelayMs: 0,
    enabled: true,
    resumeOnBoot: true,
    maxSessions: 4,
  })

  await runBoot(runtime, timeouts)

  const entry = runtime.state.sessions['session-x']
  assert.equal(entry === undefined || entry.pendingResume !== true, true, 'a paused goal must not become pending work')
  assert.deepEqual(resumed, [], 'and it is not re-armed')
})
