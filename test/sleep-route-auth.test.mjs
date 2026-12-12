/**
 * THE GATE OF THE SLEEP ROUTE — AND WHERE IT LIVES NOW (2026-12-12).
 *
 * WHY THIS FILE CHANGED:
 *
 * "The request came from 127.0.0.1" proves nothing: every process on this
 * machine can reach the loopback address, so the old rule let ANY local
 * program arm or cancel the shutdown without a single credential. The plugin
 * therefore used to ask the host's CONNECTION SERVICE whether the request was
 * an authenticated DSH interface request, and refused it with 403 when the
 * service did not admit it.
 *
 * THE HOSTS CHANGED UNDER THE PLUGIN, AND THEY DIFFER IN THE GATE:
 *
 *   - the NEW host (DSH 0.3.0-rc.1) has NO connection service, and it
 *     authenticates the request ITSELF: the route object carries an `auth`
 *     field, and the host refuses an unauthenticated request before the
 *     handler is reached.
 *       - `auth: 'required'` — the host authenticates the caller. A remote
 *         browser that is signed in may use the route; one that is not, never
 *         reaches the handler.
 *       - `auth: 'anonymous'` — the host does not authenticate (local
 *         processes that carry no cookie poll those routes), so the plugin
 *         keeps a loopback check of its own as the second line of defence.
 *   - the OLD host (DSH 0.2.2-rc.2) HAS the connection service, and its web
 *     server IGNORES the `auth` field — so the plugin asks the host who is
 *     talking, and refuses the request when the host does not admit it.
 *
 * The cases covered here:
 *   - the sleep route is registered as `required` on both hosts, and it is
 *     marked `strictAdmission` (the rule of 1.2.3);
 *   - a host WITHOUT the connection service is served (the gate is the
 *     host's) and the plugin does not complain about the missing service;
 *   - a host WITH the connection service IS asked for a verdict, and its
 *     refusal is honoured with 403 `not-admitted` — EVEN FOR A REQUEST FROM
 *     THE LOOPBACK ADDRESS, because "it came from 127.0.0.1" proves nothing:
 *     every process on this machine can reach the loopback address;
 *   - the `GET` branch is NOT behind that strict gate (2026-12-13): it only
 *     READS the state, and 1.2.3 answered it before the admission question was
 *     asked — the client polls it for the pending-shutdown state, and that poll
 *     has to keep working when the host refuses a caller without credentials;
 *   - the GET branch is untouched: it still answers with the status.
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

// THE MARKET OF THIS MACHINE MUST NOT REACH THESE TESTS (2026-12-07). The gate
// reads the plugin market's queue log and its status route, and both live on
// the machine the suite runs on — so the colour of a test would depend on
// whether THIS machine happened to have an update queued. See
// test/_market-isolation.mjs.
isolateMarketState()

/** The route that serves the graceful sleep. */
const SLEEP_PATH = '/__dsh_autorestart/sleep'

/**
 * A fake Cordis context that records the routes, the warnings and the timers.
 *
 * `connection` is the host's connection service. It is GONE in DSH
 * v0.2.2-rc.2 — but it is still offered here ON PURPOSE: this file proves
 * that the plugin never asks for it, so the fake records every lookup.
 */
function createContext({ connection } = {}) {
  const routes = []
  const warnings = []
  const timers = []
  const taps = []
  const serviceLookups = []
  const webServer = {
    register: (route) => {
      routes.push(route)
      return () => {}
    },
    getOrigin: () => 'http://127.0.0.1:1234',
    tapIndex: (fn) => {
      taps.push(fn)
      return () => {}
    },
  }
  const ctx = {
    logger: {
      info: () => undefined,
      warn: (...parts) => { warnings.push(parts.join(' ')) },
      error: () => undefined,
    },
    fiber: { state: 2 },
    agents: { list: () => [], get: () => undefined },
    goals: { get: () => undefined, resume: () => undefined },
    tools: { register: () => () => {}, guard: () => () => {} },
    on: () => () => {},
    effect: (fn) => { fn(); return () => {} },
    interval: (fn, ms) => {
      const timer = { fn, ms, disposed: false }
      timers.push(timer)
      return () => { timer.disposed = true }
    },
    timeout: () => () => {},
    get: (name) => {
      serviceLookups.push(name)
      if (name === 'webServer') return webServer
      if (name === 'connection') return connection
      return undefined
    },
  }
  return { ctx, routes, warnings, timers, taps, serviceLookups }
}

/**
 * A fake host connection service.
 *
 * It stands for the OLD host (DSH 0.2.2-rc.2), whose web server ignores the
 * `auth` field of a route: there the plugin has to ask the host who is
 * talking. `state.calls` counts the verdicts the plugin asked for.
 */
function fakeConnection() {
  const state = { admit: false, calls: 0 }
  return {
    state,
    requestRejection: () => {
      state.calls += 1
      // THE REAL HOST ANSWERS 401 FOR A REQUEST WITHOUT CREDENTIALS — even one
      // from the loopback address (dsh-client-connection/lib/index.js:737 of
      // DSH 0.2.2-rc.2). A fake that answers `undefined` for every request
      // would make every case look "the host admitted it", and the case that
      // matters most (the host REFUSES a local caller) would never be
      // exercised at all.
      return state.admit ? undefined : { statusCode: 401 }
    },
    authenticatedUrl: (base) => base + '/?token=abc',
  }
}

/** A temporary state file for the plugin. */
function tempStateFile(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-autorestart-sleep-auth-${label}-`))
  return { dir, file: path.join(dir, 'state.json') }
}

/** A minimal Node response stand-in. */
function fakeResponse() {
  return {
    statusCode: 0,
    headers: {},
    body: '',
    setHeader(name, value) { this.headers[String(name).toLowerCase()] = value },
    end(chunk) { this.body = chunk === undefined ? '' : String(chunk) },
  }
}

/**
 * A request from the loopback address, good enough for `readJsonBody`.
 *
 * `remoteAddress` says where the request comes from: the loopback by default,
 * a remote address when the test needs a caller that is not local.
 */
function fakeRequest(method, body, headers = { 'content-type': 'application/json' }, remoteAddress = '127.0.0.1') {
  const payload = body === undefined ? '' : JSON.stringify(body)
  return {
    method,
    url: SLEEP_PATH,
    headers,
    socket: { remoteAddress },
    on(event, handler) {
      if (event === 'data') handler(payload)
      else if (event === 'end') handler()
      return this
    },
  }
}

/** Let the route's promise chain settle. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 10))

/** The sleep route of a freshly applied plugin. */
function sleepRoute(routes) {
  const route = routes.find((entry) => entry.path === SLEEP_PATH)
  assert.ok(route, `the sleep route ${SLEEP_PATH} must be registered`)
  return route
}

/** The status the route reports (the GET branch). */
function getStatus(routes) {
  const res = fakeResponse()
  sleepRoute(routes).handler(fakeRequest('GET'), res)
  assert.equal(res.statusCode, 200)
  return JSON.parse(res.body)
}

/** The shutdown intent as it is written on disk, when it is there at all. */
function storedIntent(file) {
  let raw = null
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
  if (!raw || typeof raw !== 'object') return null
  const state = raw.state && typeof raw.state === 'object' ? raw.state : raw
  const intent = state.sleep
  return intent && typeof intent === 'object' ? intent : null
}

test('the sleep route asks the host for the authentication it needs', () => {
  const { file } = tempStateFile('auth-required')
  const { ctx, routes } = createContext()
  apply(ctx, { stateFile: file, recoveryDelayMs: 0, enabled: true })

  const route = sleepRoute(routes)
  assert.equal(
    route.auth,
    'required',
    'the sleep route arms or cancels the shutdown: the host must authenticate it (DSH 0.3.0-rc.1 removed the connection service that used to do this here)',
  )
  assert.equal(
    route.strictAdmission,
    true,
    'on the old host this route must be admitted BY THE HOST: the loopback address alone proves nothing, because every process on this machine can reach it',
  )
})

test('a host WITHOUT the connection service is served — the gate is the host\'s there', async () => {
  const { file } = tempStateFile('no-connection-service')
  const { ctx, routes, warnings } = createContext()
  apply(ctx, { stateFile: file, recoveryDelayMs: 0, enabled: true })

  const res = fakeResponse()
  sleepRoute(routes).handler(fakeRequest('POST', { action: 'arm' }), res)
  await settle()

  assert.equal(
    res.statusCode,
    200,
    'the host of DSH 0.3.0-rc.1 has no connection service and authenticates the route itself: the plugin must serve the request',
  )
  assert.equal(
    warnings.filter((line) => /connection/i.test(line)).length,
    0,
    'a host without that service is not a problem to complain about: the gate is the host\'s, and the plugin never had one of its own to lose',
  )
})

test('a POST that arms the shutdown is refused when the connection service refuses it', async () => {
  // THE RULE OF 1.2.3, restored (2026-12-12): on a host that HAS the
  // connection service, the request must be ADMITTED BY THE HOST. The
  // loopback address buys it nothing — every process on this machine can
  // reach it — so a local program could arm or cancel the shutdown without a
  // single credential.
  const { file } = tempStateFile('old-host-refuses')
  const connection = fakeConnection()
  connection.state.admit = false
  const { ctx, routes } = createContext({ connection })
  apply(ctx, { stateFile: file, recoveryDelayMs: 0, enabled: true })

  // THE REQUEST COMES FROM THIS MACHINE — and it is still refused.
  const res = fakeResponse()
  sleepRoute(routes).handler(fakeRequest('POST', { action: 'arm' }), res)
  await settle()

  assert.equal(
    connection.state.calls,
    1,
    'the old host (0.2.2-rc.2) ignores the `auth` field of a route, so the plugin has to ask the host for a verdict',
  )
  assert.equal(
    res.statusCode,
    403,
    'the host refused the request: the plugin must refuse it as well, even when it comes from the loopback',
  )
  assert.match(res.body, /not-admitted/, 'and it says what happened')
  assert.equal(
    storedIntent(file),
    null,
    'NOTHING MAY BE ARMED: the machine is still awake',
  )
})

test('a host WITH the connection service is asked — that is the gate of the OLD host', async () => {
  const { file } = tempStateFile('old-host')
  const connection = fakeConnection()
  const { ctx, routes } = createContext({ connection })
  apply(ctx, { stateFile: file, recoveryDelayMs: 0, enabled: true })

  // A REMOTE request: the loopback rule does not apply, so the plugin has to
  // ask the host who is talking — and the host refuses it.
  const refused = fakeResponse()
  sleepRoute(routes).handler(
    fakeRequest('POST', { action: 'arm' }, { 'content-type': 'application/json' }, '203.0.113.7'),
    refused,
  )
  await settle()

  assert.equal(
    connection.state.calls,
    1,
    'the old host (0.2.2-rc.2) ignores the `auth` field of a route, so the plugin has to ask the host for a verdict',
  )
  assert.equal(
    refused.statusCode,
    403,
    'the host refused the request: the plugin must refuse it as well, before the handler runs',
  )
  assert.match(refused.body, /not-admitted/, 'and it says what happened')

  // And a host that ADMITS the request lets it through.
  connection.state.admit = true
  const admitted = fakeResponse()
  sleepRoute(routes).handler(
    fakeRequest('POST', { action: 'arm' }, { 'content-type': 'application/json' }, '203.0.113.7'),
    admitted,
  )
  await settle()
  assert.equal(admitted.statusCode, 200, 'an authenticated browser may use the route on the old host as well')
  assert.equal(JSON.parse(admitted.body).armed, true, 'and it arms the machine')
})

test('a POST that reaches the handler arms the machine — the host admitted it', async () => {
  const { file } = tempStateFile('host-admitted')
  const connection = fakeConnection()
  connection.state.admit = true
  const { ctx, routes } = createContext({ connection })
  apply(ctx, { stateFile: file, recoveryDelayMs: 0, enabled: true })

  const res = fakeResponse()
  sleepRoute(routes).handler(fakeRequest('POST', { action: 'arm' }), res)
  await settle()

  assert.equal(
    res.statusCode,
    200,
    'the host admitted the request: the handler must not refuse it a second time',
  )
  assert.equal(JSON.parse(res.body).armed, true, 'the machine is armed')

  // THE INTENT IS ON DISK.
  assert.ok(storedIntent(file), 'the intent is written')
})

test('a cancel that reaches the handler takes the shutdown back', async () => {
  const { file } = tempStateFile('host-admitted-cancel')
  const { ctx, routes } = createContext()
  apply(ctx, { stateFile: file, recoveryDelayMs: 0, enabled: true })

  // The interface arms the machine.
  const armed = fakeResponse()
  sleepRoute(routes).handler(fakeRequest('POST', { action: 'arm' }), armed)
  await settle()
  assert.equal(armed.statusCode, 200)
  const before = getStatus(routes)
  assert.equal(before.armed, true, 'an admitted request still arms the machine')
  assert.ok(storedIntent(file), 'the intent is on disk (the control of this test)')

  // And the cancel takes it back.
  const cancelled = fakeResponse()
  sleepRoute(routes).handler(fakeRequest('POST', { action: 'cancel' }), cancelled)
  await settle()
  assert.equal(cancelled.statusCode, 200)
  assert.equal(JSON.parse(cancelled.body).armed, false, 'the machine is not armed any more')
})

test('the GET branch is unchanged: it answers with the status', () => {
  const { file } = tempStateFile('get-branch')
  const { ctx, routes, warnings } = createContext()
  apply(ctx, { stateFile: file, recoveryDelayMs: 0, enabled: true })
  const before = warnings.length

  const status = getStatus(routes)

  assert.equal(status.ok, true)
  assert.equal(status.armed, false)
  assert.equal(status.phase, 'idle')
  assert.equal(typeof status.countdownSeconds, 'number')
  assert.equal(
    warnings.slice(before).filter((line) => /connection/i.test(line)).length,
    0,
    'the GET branch never asks the removed connection service anything',
  )
})

test('the GET branch answers even when the connection service refuses — it only READS the state', async () => {
  // THE RULE OF 1.2.3, kept (2026-12-13): the GET branch only READS the state
  // of the pending shutdown, and it answered before the admission question was
  // ever asked. The client polls it (client.js:9051) to show the pending
  // restart — a local process carries no cookie, so the connection service of
  // the old host refuses it, and the poll still has to answer.
  const { file } = tempStateFile('get-branch-old-host')
  const connection = fakeConnection()
  connection.state.admit = false
  const { ctx, routes } = createContext({ connection })
  apply(ctx, { stateFile: file, recoveryDelayMs: 0, enabled: true })

  const res = fakeResponse()
  sleepRoute(routes).handler(fakeRequest('GET'), res)
  await settle()

  assert.equal(
    res.statusCode,
    200,
    'the GET branch must answer even when the host refuses the caller: it only reads the state',
  )
  assert.equal(JSON.parse(res.body).ok, true, 'and it answers with the status')
  assert.doesNotMatch(res.body, /not-admitted/, 'the strict rule covers the POST that changes something')
})
