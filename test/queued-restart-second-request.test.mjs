/**
 * THE SECOND REQUEST OF THE SAME SESSION TAKES THE GOAL AWAY AGAIN
 * (bug, 2026-12-07 — the 0.9.6 semantics, restored).
 *
 * THE REAL MISS (session `e1bce9a6`, 2026-12-07): the session asked for a
 * restart at 13:05:07 — the goal was disarmed and a record was written (cycle
 * 1184). The same session asked again at 15:19:01, and NOTHING was written:
 * the goal was still running (the user saw the goal banner say so), so the
 * restart waited for a goal that nobody took away.
 *
 * WHY IT HAPPENED: the queued restart kept a record of the goals IT disarmed
 * in memory, and that record answered the question "has this session been
 * disarmed before?" — with YES, for ever. So the second request of the same
 * session could never disarm anything again, even when the goal had been
 * armed again in between. The record was a VETO, and the rule of the whole
 * feature is the opposite: the record is REPORTING MATERIAL ONLY, it must
 * never decide what happens next (the same rule `selectGoalDisarms` already
 * follows for the checkpoint records).
 *
 * WHAT IS PINNED HERE:
 *   1. the goal was armed again in between ⇒ the second request disarms it
 *      again and writes a FRESH record (a new `disarmedAt`, the new cycle);
 *   2. the goal was NOT armed again ⇒ the second request does NOT disarm it a
 *      second time (no new record, nothing reported, no noise);
 *   3. the goal was stopped by the USER (`manual-park`) ⇒ the restart path
 *      does not take the ownership of that goal away from the user.
 *
 * These tests pin the behaviour, not the implementation.
 */

// Every temporary directory this file creates is removed when the run ends.
import './_tmp-guard.mjs'
import { isolateMarketState } from './_market-isolation.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { apply } from '../index.js'
import { createEmptyState, requestRestart } from '../lib/checkpoint.js'

// THE MARKET OF THIS MACHINE MUST NOT REACH THESE TESTS (2026-12-07). See
// test/_market-isolation.mjs.
isolateMarketState()

const SESSION_ID = 'session-a'

/** A temporary checkpoint file for the plugin. */
function tempStateFile(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-ar-queued2-${label}-`))
  const file = path.join(dir, 'state.json')
  fs.writeFileSync(file, JSON.stringify(createEmptyState()), 'utf8')
  return file
}

/** Replace `Date.now` with a clock the test drives (no real waiting). */
function patchNow(clock, t) {
  const real = Date.now
  Date.now = () => clock.value
  t.after(() => { Date.now = real })
  return clock
}

/**
 * A fake Cordis context whose goals service behaves like the host's one:
 *
 *   - `disarm` takes the continuation authority away, and the goal reads
 *     `activation: 'disarmed'` afterwards (that is the signal the plugin reads
 *     everywhere — see `lib/lifecycle.js` and the re-arm audit of 2026-11-25);
 *   - `resume` arms the goal again (`activation: 'armed'`).
 *
 * The live goal is a plain object the test can move: arming it again is
 * exactly what the host (or the user) does between the two requests.
 */
function createContext({ goal = null } = {}) {
  const timers = []
  const timeouts = []
  const handlers = new Map()
  const routes = []
  const calls = { disarm: [], resume: [] }
  const webServer = {
    register: (route) => { routes.push(route); return () => {} },
    getOrigin: () => 'http://127.0.0.1:1234',
    tapIndex: () => () => {},
  }
  const agent = { id: SESSION_ID, status: 'idle' }
  const ctx = {
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    fiber: { state: 2 },
    agents: {
      list: () => [agent],
      roots: () => [agent],
      get: (id) => (id === SESSION_ID ? agent : undefined),
    },
    goals: {
      get: (target) => (target && goal ? goal : undefined),
      disarm: (target) => {
        calls.disarm.push(target && target.id)
        if (goal) goal.activation = 'disarmed'
        return undefined
      },
      resume: (target, revision) => {
        calls.resume.push({ id: target && target.id, revision })
        if (goal) goal.activation = 'armed'
      },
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
  return { ctx, timers, timeouts, calls, routes, handlers }
}

/** A goal that is running: `active`, `armed`, and it has rounds left. */
function runningGoal() {
  return {
    id: 'goal-1',
    revision: 7,
    phase: 'active',
    activation: 'armed',
    roundsStarted: 3,
    maxGoalRounds: 100,
  }
}

/**
 * The plugin, with a live session whose goal is `goal`.
 *
 * @param {object} goal the live goal of the session
 * @param {string} label the name of the temporary state file
 * @returns {{ runtime: object, calls: object }}
 */
function bootPlugin(goal, label) {
  const { ctx, calls } = createContext({ goal })
  const runtime = apply(ctx, {
    stateFile: tempStateFile(label),
    recoveryDelayMs: 0,
    enabled: true,
    resumeOnBoot: false,
    maxSessions: 4,
  })
  return { runtime, calls }
}

/** Ask for a restart the way the tool does, and disarm the goal with it. */
function requestAndDisarm(runtime, reason) {
  requestRestart(runtime.state, { reason, bySessionId: SESSION_ID })
  return runtime.disarmQueuedRestartGoals([SESSION_ID], { reason: 'restart-queued' })
}

/* ------------------------------------------------------------------ *
 * ① THE FIX: the goal was armed again ⇒ it is taken away again.
 * ------------------------------------------------------------------ */

test('the second request of the same session takes the goal away again when it was armed again', (t) => {
  const clock = patchNow({ value: 1_700_000_000_000 }, t)
  const goal = runningGoal()
  const { runtime, calls } = bootPlugin(goal, 're-armed')

  // ① the first request: the goal is disarmed and the record is written.
  const first = requestAndDisarm(runtime, 'the first restart')
  assert.equal(first.disarmed.length, 1, 'the goal is taken away for the first request')
  assert.equal(calls.disarm.length, 1, 'the host was asked once')
  const firstRecord = runtime.state.disarmedGoals[SESSION_ID]
  assert.ok(firstRecord, 'the disarm left a record')
  assert.equal(firstRecord.reason, 'restart-queued', 'the record says who took the goal away')
  const firstCycle = firstRecord.cycle
  const firstAt = firstRecord.disarmedAt

  // ② the goal is armed again (the host's round driver, or the user).
  goal.activation = 'armed'
  goal.revision = 9
  clock.value += 60_000

  // ③ the same session asks for a restart a second time.
  const second = requestAndDisarm(runtime, 'the second restart')
  assert.equal(second.disarmed.length, 1, 'the goal is taken away AGAIN — the record is not a veto')
  assert.equal(calls.disarm.length, 2, 'the host was asked twice')

  const secondRecord = runtime.state.disarmedGoals[SESSION_ID]
  assert.ok(secondRecord.disarmedAt > firstAt, 'the record says WHEN the goal was taken away this time')
  assert.notEqual(secondRecord.cycle, firstCycle, 'and the record belongs to the NEW cycle')
  assert.equal(secondRecord.cycle, runtime.state.restart.generation, 'the new cycle is the one that is pending')
  assert.equal(secondRecord.reason, 'restart-queued', 'the restart owns the goal now')
  assert.equal(goal.activation, 'disarmed', 'and the goal really has no continuation authority any more')
})

/* ------------------------------------------------------------------ *
 * ② THE BOUNDARY: the goal was NOT armed again ⇒ nothing happens.
 * ------------------------------------------------------------------ */

test('the second request does not take the goal away twice when it was not armed again', (t) => {
  const clock = patchNow({ value: 1_700_000_000_000 }, t)
  const goal = runningGoal()
  const { runtime, calls } = bootPlugin(goal, 'not-re-armed')

  const first = requestAndDisarm(runtime, 'the first restart')
  assert.equal(first.disarmed.length, 1, 'the goal is taken away for the first request')
  const firstRecord = runtime.state.disarmedGoals[SESSION_ID]
  const firstAt = firstRecord.disarmedAt
  const firstCycle = firstRecord.cycle

  // The goal stays disarmed: nobody armed it again.
  assert.equal(goal.activation, 'disarmed', 'the goal is still disarmed')
  clock.value += 60_000

  const second = requestAndDisarm(runtime, 'the second restart')
  assert.equal(second.disarmed.length, 0, 'the goal is NOT taken away a second time')
  assert.equal(second.reported.length, 0, 'and nothing is reported either — there is nothing to say')
  assert.equal(calls.disarm.length, 1, 'the host was asked once, not twice')

  const secondRecord = runtime.state.disarmedGoals[SESSION_ID]
  assert.equal(secondRecord.disarmedAt, firstAt, 'the record is untouched')
  assert.equal(secondRecord.cycle, firstCycle, 'it still belongs to the cycle that took the goal away')
})

/* ------------------------------------------------------------------ *
 * ③ THE BOUNDARY: the USER stopped the goal ⇒ the restart does not
 *    take the ownership away from the user.
 * ------------------------------------------------------------------ */

test('the restart path does not take a goal the user stopped by hand', (t) => {
  patchNow({ value: 1_700_000_000_000 }, t)
  const goal = runningGoal()
  const { runtime, calls } = bootPlugin(goal, 'manual-park')

  // ① the user stops the goal by hand.
  const parked = runtime.disarmGoal(SESSION_ID, undefined, { reason: 'manual-park' })
  assert.equal(parked.disarmed, true, 'the goal is stopped')
  assert.equal(runtime.state.disarmedGoals[SESSION_ID].reason, 'manual-park', 'the record says the user stopped it')
  assert.equal(goal.activation, 'disarmed', 'the goal has no continuation authority any more')

  // ② the session asks for a restart: the goal is NOT running, so the
  //    restart path must not take it away — and must not claim it either.
  const queued = requestAndDisarm(runtime, 'the restart')
  assert.equal(queued.disarmed.length, 0, 'the goal of the user is not taken away')
  assert.equal(calls.disarm.length, 1, 'the host was asked once — only for the manual stop')
  assert.equal(
    runtime.state.disarmedGoals[SESSION_ID].reason,
    'manual-park',
    'the ownership stays with the user: the restart did not claim the goal',
  )
})

test('the restart path does not take a goal the user stopped by hand, even when the session asked before', (t) => {
  const clock = patchNow({ value: 1_700_000_000_000 }, t)
  const goal = runningGoal()
  const { runtime, calls } = bootPlugin(goal, 'manual-park-after-queued')

  // ① the session asks for a restart: the goal is taken away.
  const first = requestAndDisarm(runtime, 'the first restart')
  assert.equal(first.disarmed.length, 1, 'the goal is taken away for the first request')
  assert.equal(runtime.state.disarmedGoals[SESSION_ID].reason, 'restart-queued', 'the restart owns it now')

  // ② the goal is armed again…
  goal.activation = 'armed'
  goal.revision = 9

  // ③ …and the user stops it BY HAND: the ownership moves to the user.
  const parked = runtime.disarmGoal(SESSION_ID, undefined, { reason: 'manual-park' })
  assert.equal(parked.disarmed, true, 'the goal is stopped by the user')
  assert.equal(runtime.state.disarmedGoals[SESSION_ID].reason, 'manual-park', 'the record says the user stopped it')
  clock.value += 60_000

  // ④ the session asks for a restart a second time: the goal is NOT armed,
  //    so the restart path may not claim it.
  const second = requestAndDisarm(runtime, 'the second restart')
  assert.equal(second.disarmed.length, 0, 'the goal of the user is not taken away')
  assert.equal(calls.disarm.length, 2, 'the host was asked twice — for the queued disarm and for the manual stop')
  assert.equal(
    runtime.state.disarmedGoals[SESSION_ID].reason,
    'manual-park',
    'the ownership stays with the user: the restart did not claim the goal',
  )
})
