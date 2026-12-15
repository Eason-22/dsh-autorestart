/**
 * THE ROSTER, THROUGH THE DOORS THE USER ACTUALLY USES (2026-12-13, t23 — the
 * two route-level "must go red" cases t21 could not provide).
 *
 * WHY THIS FILE EXISTS. t21 fixed two readings (the `waiters` of the `?state=1`
 * route and the `remainingRequesters` of `continuum_cancel_restart`) and then
 * could not prove it: its tests asserted on `cycleParticipants` /
 * `willBeResumed` directly, so putting `resumedSessionIds` back left them green.
 * A test that passes with the bug present is not a test.
 *
 * THESE TWO GO THROUGH THE REAL DOORS: the registered HTTP route (with a fake
 * request/response, the same shape `pill-cancel-panel.test.mjs` uses) and the
 * registered tool. Reverting either reading turns them red.
 *
 * THE FIXTURE IS THE WHOLE POINT: a session that asked for the restart with
 * `resume: false`. It is ON the roster and NOT in the wake-up list, so the two
 * readings disagree - which is exactly the case the old code got wrong.
 *
 * ESM only, Node builtins only.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { apply } from '../index.js'

/** A state file holding a cycle with ONE requester that asked to stay asleep. */
function stateWithOptedOutRequester(now) {
  return {
    version: 1,
    bootId: 'boot-old',
    bootPid: 1,
    bootStartedAt: now - 5_000,
    generation: 40,
    phase: 'deferred',
    restart: {
      generation: 41,
      requestedAt: now - 1_000,
      reason: 'I want the restart, but do not wake me',
      bySessionId: 'session-opted-out',
      resume: false,
      attempt: 0,
      softWarned: false,
      failedAttempts: 0,
      notBefore: 0,
      requesters: [
        { sessionId: 'session-opted-out', requestedAt: now - 1_000, reason: 'I want the restart', resume: false },
      ],
      parkGoals: true,
      skipBackup: false,
    },
    restartCycleStartedAt: now - 1_000,
    sessions: {
      'session-opted-out': {
        sessionId: 'session-opted-out',
        running: false,
        pendingResume: false,
        reasons: [],
        updatedAt: now - 1_000,
        lastResumeAt: null,
        lastResumeError: null,
        interrupted: false,
        interruptedAt: null,
      },
    },
  }
}

/** The plugin, with a web server that keeps its routes and its tools. */
function mountPlugin(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-autorestart-roster-${label}-`))
  const file = path.join(dir, 'state.json')
  const now = Date.now()
  fs.writeFileSync(file, JSON.stringify(stateWithOptedOutRequester(now)), 'utf8')

  const routes = []
  const tools = []
  const ctx = {
    logger: Object.assign(() => undefined, { info: () => undefined, warn: () => undefined, error: () => undefined }),
    fiber: { state: 2 },
    agents: { list: () => [], roots: () => [], get: () => undefined },
    goals: { get: () => undefined, resume: () => undefined, pause: () => undefined, block: () => undefined },
    tools: { register: (definition) => { tools.push(definition); return () => {} }, guard: () => () => {} },
    get: (name) => (name === 'webServer'
      ? {
          register: (route) => { routes.push(route) },
          getOrigin: () => 'http://127.0.0.1:1234',
          tapIndex: () => {},
        }
      : undefined),
    on: () => () => {},
    effect: (fn) => { const disposer = fn(); return () => { if (typeof disposer === 'function') disposer() } },
    interval: () => () => {},
    timeout: () => () => {},
    provide: () => undefined,
    emit: () => undefined,
  }
  apply(ctx, {
    restartMode: 'command',
    restartCommand: 'echo restart',
    rollbackTimeoutMs: 1000,
    stateFile: file,
    recoveryDelayMs: 0,
    enabled: true,
  })

  const stateRoute = routes.find((route) => typeof route.path === 'string' && route.path !== '')
  assert.ok(stateRoute, `the plugin must register its route: ${routes.map((r) => r.path).join(', ')}`)
  const cancelTool = tools.find((tool) => tool.name === 'continuum_cancel_restart')
  assert.ok(cancelTool, 'continuum_cancel_restart must be registered')

  return { ctx, stateRoute, cancelTool, routes, tools }
}

/** Call one route with `?state=1`, the way the client does. */
async function callStateRoute(route) {
  let payload = ''
  const req = {
    method: 'GET',
    url: '/__dsh_autorestart/health?state=1',
    headers: { host: '127.0.0.1:1234' },
    socket: { remoteAddress: '127.0.0.1' },
    on: () => {},
  }
  const res = {
    statusCode: 0,
    headers: {},
    setHeader: (key, value) => { res.headers[key] = value },
    end: (text) => { payload = text },
  }
  await route.handler(req, res)
  await new Promise((resolve) => setTimeout(resolve, 20))
  let body = null
  try {
    body = JSON.parse(payload)
  } catch {
    body = null
  }
  return { statusCode: res.statusCode, body }
}

// ---------------------------------------------------------------------------
// R1 — THE `?state=1` ROUTE
// ---------------------------------------------------------------------------

test('R1 (route): `waiters` names a requester that asked not to be woken', async () => {
  const { stateRoute } = mountPlugin('waiters')
  const answer = await callStateRoute(stateRoute)

  assert.ok(answer.body, 'the route must answer JSON')
  assert.equal(answer.body.pendingRestart, true, 'the cycle is still pending')
  assert.deepEqual(
    answer.body.waiters,
    ['session-opted-out'],
    'the REQUEST is still there, so the pill and the cancel must still see it',
  )
})

// ---------------------------------------------------------------------------
// R2 — `continuum_cancel_restart`
// ---------------------------------------------------------------------------

test('R2 (tool): the refusal counts the roster, not the wake-up list', async () => {
  const { cancelTool } = mountPlugin('cancel')
  // A SESSION THAT IS NOT THE REQUESTER: the tool refuses, and the refusal has to
  // say how many requests are still standing - one, not zero.
  // THE CALLING SESSION IS UNKNOWN: that is the branch that reports how many
  // requests are still standing instead of guessing whose they are.
  const answer = await cancelTool.execute(
    { scope: 'mine', reason: 'who am I' },
    { agent: { session: { header: {} } } },
  )

  assert.equal(answer.ok, false, 'an unknown caller cannot withdraw a request')
  assert.equal(answer.remainingRequesters, 1, 'one request is still standing')
})
