/**
 * THE AUTHENTICATION CONTRACT OF EVERY ROUTE (2026-12-12).
 *
 * THE TWO HOST GENERATIONS, AND WHAT EACH OF THEM DOES WITH `auth`:
 *
 *   - DSH 0.3.0-rc.1 (the desktop app): the connection service is GONE
 *     (`ctx.connection.requestRejection` and `ctx.connection.authenticatedUrl`
 *     do not exist), and the host authenticates the request BEFORE the
 *     handler runs. The plugin only DECLARES what each route needs through
 *     the `auth` field of the route object.
 *   - DSH 0.2.2-rc.2 (the hosted `dsh web`): the connection service is STILL
 *     THERE, but its web server IGNORES the `auth` field of a route. So the
 *     plugin keeps an admission of its own on that host (the loopback, or a
 *     request the host's connection service admits) — and the one route that
 *     arms or cancels the shutdown (`strictAdmission`) needs the host's
 *     admission even for a local caller.
 *
 * WHAT THE HOST OF DSH 0.3.0-rc.1 DOES: the host authenticates the request
 * BEFORE the handler runs, and the plugin only DECLARES what each route needs
 * through the `auth` field of the route object:
 *
 *   - `auth: 'required'` — the host authenticates the caller. A remote
 *     browser that is signed in may use the route; one that is not never
 *     reaches the handler. The plugin does NOT do a loopback gate of its own
 *     on such a route: that would refuse a signed-in remote browser, which is
 *     exactly the caller the host admitted.
 *
 *   - `auth: 'anonymous'` — the host does NOT authenticate (the callers are
 *     local processes that carry no cookie: `waitForHealthyInstance`, the
 *     restart script, the supervisor's `healthUrl`). So the plugin keeps a
 *     LOOPBACK check of its own as the second line of defence.
 *
 * The host does not hand a `peer` to an anonymous route (its
 * `webserver/authorize` listener returns `{ kind: 'allow' }` for the
 * `anonymous` policy without authenticating anything), so "loopback" is the
 * whole rule on those routes. These tests describe exactly that.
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

/** The prefix every route of this plugin lives under. */
const PREFIX = '/__dsh_autorestart'

/**
 * The routes the host must authenticate before the plugin sees the request.
 *
 * Every one of them CHANGES STATE, so every one of them is `required`.
 */
const REQUIRED_ROUTES = [
  '/sleep',
  '/cancel',
  '/choice',
  '/backup-limit',
  '/park',
  '/handoff',
  '/recover',
  '/plugin-restore',
  '/rollback-to',
]

/**
 * The routes the host does not authenticate.
 *
 * Every one of them is read by a LOCAL process that carries no cookie, so the
 * plugin keeps the loopback check as its own second line of defence.
 */
const ANONYMOUS_ROUTES = [
  '/health',
  '/announcements',
  '/supervisor',
  '/plugin-inventory',
  '/plugin-watch',
  '/shell-backups',
  '/rescue-icon',
]

/** A temporary state file for the plugin. */
function tempStateFile(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-autorestart-route-auth-${label}-`))
  return { dir, file: path.join(dir, 'state.json') }
}

/**
 * A fake Cordis context that records every route the plugin registers.
 *
 * @param {object} [options]
 * @returns {object}
 */
function createContext() {
  const routes = []
  const webServer = {
    register: (route) => {
      routes.push(route)
      return () => {}
    },
    getOrigin: () => 'http://127.0.0.1:1234',
    tapIndex: () => () => {},
  }
  const ctx = {
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    fiber: { state: 2 },
    agents: { list: () => [], get: () => undefined },
    goals: { get: () => undefined, resume: () => undefined },
    tools: { register: () => () => {}, guard: () => () => {} },
    on: () => () => {},
    effect: (fn) => { fn(); return () => {} },
    interval: () => () => {},
    timeout: () => () => {},
    get: (name) => (name === 'webServer' ? webServer : undefined),
  }
  return { ctx, routes }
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

/** A request stand-in for a route call. */
function fakeRequest(method, body, {
  remoteAddress = '127.0.0.1',
  contentType = 'application/json',
  url = '/',
} = {}) {
  const payload = body === undefined ? '' : JSON.stringify(body)
  const handlers = {}
  return {
    method,
    url,
    headers: contentType === null ? {} : { 'content-type': contentType },
    socket: { remoteAddress },
    on(event, handler) {
      handlers[event] = handler
      if (event === 'data') {
        setTimeout(() => {
          handler(payload)
          if (handlers.end) handlers.end()
        }, 0)
      }
      return this
    },
  }
}

/** Let the route's promise chain settle. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 30))

/** The routes of a freshly applied plugin. */
function routesOf(label) {
  const { file } = tempStateFile(label)
  const { ctx, routes } = createContext()
  apply(ctx, { stateFile: file, recoveryDelayMs: 0, enabled: true })
  return routes
}

/** The route of a given path, or null. */
function routeAt(routes, suffix) {
  return routes.find((entry) => entry.path === PREFIX + suffix) ?? null
}

test('every route declares what the host has to do about the authentication', () => {
  const routes = routesOf('declare')
  assert.ok(routes.length > 0, 'the plugin registers routes')

  const withoutAuth = routes.filter((route) => !('auth' in route))
  assert.deepEqual(
    withoutAuth.map((route) => route.path),
    [],
    'every route must declare `auth` — the host reads it to decide whether the caller is authenticated',
  )

  const strange = routes
    .filter((route) => route.auth !== 'required' && route.auth !== 'anonymous')
    .map((route) => `${route.path}=${JSON.stringify(route.auth)}`)
  assert.deepEqual(
    strange,
    [],
    '`auth` is either `required` (the host authenticates) or `anonymous` (it does not)',
  )
})

for (const suffix of REQUIRED_ROUTES) {
  test(`the ${suffix} route is required: the host authenticates it`, () => {
    const routes = routesOf('required' + suffix.replace(/\//g, '-'))
    const route = routeAt(routes, suffix)
    assert.ok(route, `the ${suffix} route must be registered`)
    assert.equal(
      route.auth,
      'required',
      `${suffix} changes state: the host must authenticate the caller before the handler runs`,
    )
  })
}

for (const suffix of ANONYMOUS_ROUTES) {
  test(`the ${suffix} route is anonymous: the host does not authenticate it`, () => {
    const routes = routesOf('anonymous' + suffix.replace(/\//g, '-'))
    const route = routeAt(routes, suffix)
    assert.ok(route, `the ${suffix} route must be registered`)
    assert.equal(
      route.auth,
      'anonymous',
      `${suffix} is read by a local process that carries no cookie: the host must not demand a login`,
    )
  })
}

test('an anonymous route refuses a request that does not come from the loopback', async () => {
  const routes = routesOf('anonymous-refusal')
  for (const suffix of ANONYMOUS_ROUTES) {
    const route = routeAt(routes, suffix)
    assert.ok(route, `the ${suffix} route must be registered`)
    const res = fakeResponse()
    route.handler(
      fakeRequest('POST', { action: 'status' }, { remoteAddress: '203.0.113.7', url: route.path }),
      res,
    )
    await settle()
    assert.equal(res.statusCode, 403, `${suffix} must refuse a remote caller with 403`)
  }
})

test('an anonymous route answers a request from the loopback', async () => {
  const routes = routesOf('anonymous-accept')
  for (const suffix of ANONYMOUS_ROUTES) {
    const route = routeAt(routes, suffix)
    assert.ok(route, `the ${suffix} route must be registered`)
    const res = fakeResponse()
    route.handler(
      fakeRequest('POST', { action: 'status' }, { remoteAddress: '127.0.0.1', url: route.path }),
      res,
    )
    await settle()
    assert.notEqual(res.statusCode, 403, `${suffix} must answer a local caller`)
  }
})

test('a required route does NOT refuse a remote caller — the host did that job', async () => {
  const routes = routesOf('required-no-loopback')
  for (const suffix of REQUIRED_ROUTES) {
    const route = routeAt(routes, suffix)
    assert.ok(route, `the ${suffix} route must be registered`)
    const res = fakeResponse()
    route.handler(
      fakeRequest('POST', { sessionId: 'sess-x', action: 'arm' }, { remoteAddress: '203.0.113.7', url: route.path }),
      res,
    )
    await settle()
    assert.notEqual(
      res.statusCode,
      403,
      `${suffix} must not do a loopback gate of its own: the host already authenticated the request`,
    )
    assert.doesNotMatch(
      res.body,
      /loopback-only/,
      `${suffix} must not answer with the old loopback refusal`,
    )
  }
})

test('a required route still refuses a cross-site simple request with 415', async () => {
  const routes = routesOf('required-415')
  for (const suffix of REQUIRED_ROUTES) {
    const route = routeAt(routes, suffix)
    assert.ok(route, `the ${suffix} route must be registered`)
    const res = fakeResponse()
    route.handler(
      fakeRequest('POST', { sessionId: 'sess-x' }, { contentType: 'text/plain', url: route.path }),
      res,
    )
    await settle()
    assert.equal(
      res.statusCode,
      415,
      `${suffix} changes state, so a cross-site simple request must not reach it`,
    )
  }
})

test('a required route refuses a wrong method with 405', async () => {
  const routes = routesOf('required-405')
  for (const suffix of REQUIRED_ROUTES) {
    // The sleep route answers a GET with the status on purpose.
    if (suffix === '/sleep') continue
    const route = routeAt(routes, suffix)
    assert.ok(route, `the ${suffix} route must be registered`)
    const res = fakeResponse()
    route.handler(fakeRequest('GET', undefined, { url: route.path }), res)
    await settle()
    assert.equal(res.statusCode, 405, `${suffix} only accepts POST`)
  }
})
