/**
 * THE DISARM DEADLOCK, THE REQUESTER GATE AND ONE DISARM PER CYCLE
 * (2026-12-14, t38).
 *
 * THE FIELD REPORT: a restart sat in the queue for an hour. The tick built its
 * disarm list as "the running sessions WITHOUT a goal" whenever there were any —
 * and there always are some — so the sessions that really blocked it (running,
 * with an armed goal) were never disarmed and never stopped.
 *
 * AND THE USER'S RULE, which the three-second tick broke: one session must be
 * disarmed ONCE per cycle, not once per poll.
 *
 * ESM only, Node builtins only.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { apply } from '../index.js'

const NOW = Date.now()

/**
 * Mount the plugin with a restart already queued and a table of "busy" sessions.
 *
 * @param {object} options
 * @param {string[]} options.running        sessions that are running right now
 * @param {Record<string, object|null>} options.goals  the goal of each session
 * @param {string} options.requester        the session that asked for the restart
 */
function mount(t, { running = [], goals = {}, requester = 'session-requester' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ar-t38-'))
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {}
  })
  const file = path.join(dir, 'state.json')
  fs.writeFileSync(file, JSON.stringify({
    version: 1,
    bootId: 'boot-old',
    bootPid: 1,
    bootStartedAt: NOW - 60_000,
    generation: 10,
    phase: 'deferred',
    restart: {
      generation: 11,
      requestedAt: NOW - 1_000,
      reason: 'the user asked for this restart',
      bySessionId: requester,
      resume: true,
      attempt: 0,
      softWarned: false,
      failedAttempts: 0,
      notBefore: 0,
      requesters: [{ sessionId: requester, requestedAt: NOW - 1_000, reason: 'asked', resume: true }],
      parkGoals: true,
      skipBackup: false,
    },
    restartCycleStartedAt: NOW - 1_000,
    sessions: {},
  }), 'utf8')

  const disarms = []
  const resumes = []
  const timeouts = []
  const agents = running.map((id) => ({ id, status: 'running' }))
  const ctx = {
    logger: Object.assign(() => undefined, { info: () => undefined, warn: () => undefined, error: () => undefined }),
    fiber: { state: 2 },
    agents: {
      list: () => agents,
      roots: () => agents,
      get: (id) => agents.find((agent) => String(agent.id) === String(id)),
    },
    goals: {
      get: (agent) => (agent && goals[String(agent.id)] !== undefined ? goals[String(agent.id)] : null),
      resume: (agent) => { resumes.push(String(agent && agent.id)) },
      // THE REAL ENTRY (learned from restart-disarm-ownership.test.mjs): disarming
      // goes through `goals.disarm`, NOT `pause`. Using `pause` was why the first
      // version of this file saw an empty `disarms`.
      disarm: (agent) => { disarms.push(String(agent && agent.id)); return undefined },
      block: () => undefined,
    },
    tools: { register: () => () => {}, guard: () => () => {} },
    get: () => undefined,
    on: () => () => {},
    effect: (fn) => { const d = fn(); return () => { if (typeof d === 'function') d() } },
    interval: (fn, ms) => { timeouts.push({ fn, ms }); return () => {} },
    timeout: (fn, ms) => { timeouts.push({ fn, ms }); return () => {} },
    provide: () => undefined,
    emit: () => undefined,
  }
  const runtime = apply(ctx, { stateFile: file, recoveryDelayMs: 0, enabled: true, resumeOnBoot: false })
  return { runtime, disarms, resumes, timeouts }
}

/** Run the poller's tick once. */
async function tick(timeouts) {
  const poll = timeouts.filter((entry) => entry.ms === 3000).pop() ?? timeouts[0]
  assert.ok(poll, 'the poller must be scheduled')
  await poll.fn()
  await new Promise((resolve) => setTimeout(resolve, 30))
}

// ---------------------------------------------------------------------------
// ① THE FIELD CASE: AN UNRELATED GOAL-LESS SESSION MUST NOT SPARE THE BLOCKER
// ---------------------------------------------------------------------------

test('① a goal-carrying blocker IS disarmed while a goal-less session also runs', async (t) => {
  const { disarms, timeouts } = mount(t, {
    // THE SCREENSHOT: one conversation with no goal, one with a goal.
    running: ['session-no-goal', 'session-with-goal'],
    goals: {
      'session-no-goal': null,
      'session-with-goal': { id: 'goal-blocker', revision: 3, phase: 'active', activation: 'armed' },
    },
  })

  await tick(timeouts)

  assert.deepEqual(disarms, ['session-with-goal'], `the blocker is disarmed, the goal-less one is not: ${JSON.stringify(disarms)}`)
})

// ---------------------------------------------------------------------------
// ② THE REQUESTER GATE STAYS
// ---------------------------------------------------------------------------

test('② while a requester is still running nothing else is disarmed', async (t) => {
  const { disarms, timeouts } = mount(t, {
    running: ['session-requester', 'session-with-goal'],
    goals: {
      'session-requester': { id: 'goal-requester', revision: 1, phase: 'active', activation: 'armed' },
      'session-with-goal': { id: 'goal-blocker', revision: 3, phase: 'active', activation: 'armed' },
    },
  })

  await tick(timeouts)

  assert.deepEqual(disarms, [], `nothing is touched while the requester runs: ${JSON.stringify(disarms)}`)
})

// ---------------------------------------------------------------------------
// ③ JOIN: each blocker disarmed EXACTLY once
// ---------------------------------------------------------------------------

test('③ two requesters and three blockers: exactly three disarms, not three per poll', async (t) => {
  const { runtime, disarms, timeouts } = mount(t, {
    running: ['session-b1', 'session-b2', 'session-b3'],
    goals: {
      'session-b1': { id: 'g1', revision: 1, phase: 'active', activation: 'armed' },
      'session-b2': { id: 'g2', revision: 1, phase: 'active', activation: 'armed' },
      'session-b3': { id: 'g3', revision: 1, phase: 'active', activation: 'armed' },
    },
  })
  // A SECOND requester joins the same cycle.
  runtime.state.restart.requesters.push({ sessionId: 'session-second', requestedAt: NOW, reason: 'join', resume: true })

  await tick(timeouts)

  assert.equal(disarms.length, 3, `three disarms, once each: ${JSON.stringify(disarms)}`)
  assert.deepEqual([...disarms].sort(), ['session-b1', 'session-b2', 'session-b3'])
})

// ---------------------------------------------------------------------------
// ④ POLLING DOES NOT DISARM AGAIN
// ---------------------------------------------------------------------------

test('④ five ticks disarm once, not five times', async (t) => {
  const { disarms, timeouts } = mount(t, {
    running: ['session-b1'],
    goals: { 'session-b1': { id: 'g1', revision: 1, phase: 'active', activation: 'armed' } },
  })

  for (let round = 0; round < 5; round += 1) await tick(timeouts)

  assert.equal(disarms.length, 1, `one disarm for the whole cycle: ${JSON.stringify(disarms)}`)
})

// ---------------------------------------------------------------------------
// ⑤ A SUPERSEDED CYCLE GIVES ITS DISARMS BACK
// ---------------------------------------------------------------------------

test('⑤ a disarm taken by a cycle that is gone comes back', async (t) => {
  const { runtime, disarms, resumes, timeouts } = mount(t, {
    running: ['session-b1'],
    goals: { 'session-b1': { id: 'g1', revision: 1, phase: 'active', activation: 'armed' } },
  })

  await tick(timeouts)
  assert.equal(disarms.length, 1, 'the blocker was disarmed by cycle 11')

  // THE CYCLE IS SUPERSEDED: a new request opens generation 12.
  runtime.state.restart.generation = 12
  await tick(timeouts)

  assert.ok(resumes.includes('session-b1'), `the goal comes back: ${JSON.stringify(resumes)}`)
})
