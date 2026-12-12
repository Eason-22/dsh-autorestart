/**
 * THE PLUGIN ON TWO HOST GENERATIONS (2026-12-12).
 *
 * The host changed under this plugin, and the two generations differ in WHO
 * admits a request and in WHO signs the access link:
 *
 *   - the NEW host (DSH 0.3.0-rc.1, the desktop app): its web server READS
 *     the `auth` field of a route and authenticates the caller ITSELF, before
 *     the handler runs. It has NO connection service, and it hands its signed
 *     entry URLs over through the `webserver/entry-url` event.
 *   - the OLD host (DSH 0.2.2-rc.2, the hosted `dsh web`): its web server
 *     IGNORES the `auth` field, so the plugin has to keep an admission of its
 *     own — the host's connection service decides. It HAS that service, so it
 *     can also sign the access link itself.
 *
 * WHAT THIS FILE PINS — the whole contract, route by route:
 *
 *   1. every route keeps its `auth` field (the new host reads it);
 *   2. on the NEW host nothing changes: a `required` route serves every
 *      caller (the host authenticated it), an `anonymous` route serves the
 *      loopback only;
 *   3. on the OLD host the plugin asks the host: a request from the loopback
 *      is served, a remote request is served only when the host admits it, and
 *      a remote request the host refuses is refused with 403 BEFORE the
 *      handler runs. THAT RULE IS THE SAME FOR THE `required` AND FOR THE
 *      `anonymous` ROUTES (2026-12-13): an anonymous route is served to a
 *      remote caller the host admitted, because the read-only routes of a
 *      hosted `dsh web` are read by a signed-in browser in the browser — the
 *      loopback is not the only way in, and the inner check of every one of
 *      those routes asks the same question (`routeAllowed`), so the two can
 *      never disagree;
 *   4. the ONE route the host must admit even for a local caller: the `POST`
 *      of /sleep (`strictAdmission`, the rule of 1.2.3) — "it came from
 *      127.0.0.1" proves nothing, because every process on this machine can
 *      reach the loopback address. Its `GET` only READS the state, so it is
 *      judged by the route's own policy, exactly as in 1.2.3;
 *   5. the instance record carries the signed link on both hosts: through the
 *      host's own signer on the old one, through the `webserver/entry-url`
 *      event on the new one — and a plain origin when neither can sign.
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

/** The origin of the fake web server of these tests. */
const ORIGIN = 'http://127.0.0.1:1234'

/** The port of the fake web server of these tests. */
const PORT = 1234

/**
 * The routes that CHANGE STATE: the host must authenticate them.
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
 * The routes that are read by LOCAL processes that carry no cookie: the host
 * does not authenticate them, so the plugin keeps its loopback rule.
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

/**
 * A fake host connection service — the OLD host.
 *
 * `requestRejection` is the host's answer to "who is talking": nothing at all
 * when the request may proceed, a refusal otherwise. `authenticatedUrl` signs
 * the access link of the running instance.
 *
 * @param {{ admit?: boolean, throws?: boolean }} [options]
 */
function fakeConnection({ admit = false, throws = false } = {}) {
  const state = { calls: 0, signs: 0 }
  return {
    state,
    requestRejection: () => {
      state.calls += 1
      return admit ? undefined : { statusCode: 403 }
    },
    authenticatedUrl: (base) => {
      state.signs += 1
      if (throws) throw new Error('this host cannot sign right now')
      return base + '/?token=abc'
    },
  }
}

/**
 * A Cordis context that records every route the plugin registers.
 *
 * `connection` is the host's connection service: pass one for the OLD host,
 * leave it out for the NEW one.
 *
 * @param {{ connection?: object|null }} [options]
 */
function createContext({ connection = null } = {}) {
  const routes = []
  const handlers = new Map()
  const webServer = {
    register: (route) => {
      routes.push(route)
      return () => {}
    },
    getOrigin: () => ORIGIN,
    port: PORT,
    tapIndex: () => () => {},
  }
  const ctx = {
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    fiber: { state: 2 },
    agents: { list: () => [], get: () => undefined },
    goals: { get: () => undefined, resume: () => undefined },
    tools: { register: () => () => {}, guard: () => {} },
    on: (name, handler) => {
      if (!handlers.has(name)) handlers.set(name, [])
      handlers.get(name).push(handler)
      return () => {}
    },
    effect: (fn) => { fn(); return () => {} },
    interval: () => () => {},
    timeout: () => () => {},
    get: (name) => {
      if (name === 'webServer') return webServer
      if (name === 'connection') return connection
      return undefined
    },
  }
  if (connection !== null) ctx.connection = connection
  return { ctx, routes, fire: (name, ...args) => {
    for (const handler of handlers.get(name) || []) handler(...args)
  } }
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

/**
 * Boot the plugin on a state file inside a temporary directory.
 *
 * @param {string} label
 * @param {{ connection?: object|null }} [options]
 */
function boot(label, { connection = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `dsa-dual-host-${label}-`))
  const stateFile = path.join(dir, 'state.json')
  const fake = createContext({ connection })
  apply(fake.ctx, {
    stateFile,
    restartMode: 'command',
    restartCommand: 'echo no-restart-in-this-test',
    recoveryDelayMs: 0,
    enabled: true,
    autoReloadPage: false,
  })
  return { dir, stateFile, routes: fake.routes, fire: fake.fire }
}

/**
 * The routes the HOST must admit on the old host — the loopback buys them
 * nothing, because every process on this machine can reach the loopback
 * address (the rule of 1.2.3, restored 2026-12-12).
 */
const STRICT_ROUTES = ['/sleep']

/** The answer a refused request gets on a route. */
function refusalOf(suffix) {
  return STRICT_ROUTES.includes(suffix) ? 'not-admitted' : 'loopback-only'
}

/** The route of a given path, or null. */
function routeAt(routes, suffix) {
  return routes.find((entry) => entry.path === PREFIX + suffix) ?? null
}

/** The instance record of a state directory, or null. */
function readAccess(dir) {
  const file = path.join(dir, 'access.json')
  if (!fs.existsSync(file)) return null
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

// ---------------------------------------------------------------------------
// 1. the `auth` field survives on both hosts
// ---------------------------------------------------------------------------

test('every route keeps the `auth` field — the new host reads it', () => {
  for (const connection of [null, fakeConnection()]) {
    const { routes } = boot('auth-field' + (connection === null ? '-new' : '-old'), { connection })
    for (const route of routes) {
      assert.ok(
        route.auth === 'required' || route.auth === 'anonymous',
        `${route.path} must declare what the host has to do about the authentication`,
      )
    }
    assert.equal(routes.length, 16, 'the plugin registers sixteen routes')
  }
})

// ---------------------------------------------------------------------------
// 2. the NEW host: nothing changes
// ---------------------------------------------------------------------------

test('the NEW host serves a remote caller on every required route — the host authenticated it', async () => {
  const { routes } = boot('new-required')
  for (const suffix of REQUIRED_ROUTES) {
    const route = routeAt(routes, suffix)
    assert.ok(route, `the ${suffix} route must be registered`)
    assert.equal(route.auth, 'required')
    const res = fakeResponse()
    route.handler(
      fakeRequest('POST', { sessionId: 'sess-x', action: 'arm' }, { remoteAddress: '203.0.113.7', url: route.path }),
      res,
    )
    await settle()
    assert.notEqual(res.statusCode, 403, `${suffix} must not refuse a remote caller on the new host`)
    assert.doesNotMatch(res.body, /loopback-only/, `${suffix} must not answer with the old loopback refusal`)
  }
})

test('the NEW host refuses a remote caller on every anonymous route — the host does not authenticate it', async () => {
  const { routes } = boot('new-anonymous')
  for (const suffix of ANONYMOUS_ROUTES) {
    const route = routeAt(routes, suffix)
    assert.ok(route, `the ${suffix} route must be registered`)
    assert.equal(route.auth, 'anonymous')
    const res = fakeResponse()
    route.handler(
      fakeRequest('POST', { action: 'status' }, { remoteAddress: '203.0.113.7', url: route.path }),
      res,
    )
    await settle()
    assert.equal(res.statusCode, 403, `${suffix} must refuse a remote caller with 403`)
    assert.match(res.body, /loopback-only/, `${suffix} must say what happened`)
  }
})

// ---------------------------------------------------------------------------
// 3. the OLD host: the plugin asks the host
// ---------------------------------------------------------------------------

test('the OLD host refuses a remote caller on every required route when the host does not admit it', async () => {
  const connection = fakeConnection({ admit: false })
  const { routes } = boot('old-required-refused', { connection })
  for (const suffix of REQUIRED_ROUTES) {
    const route = routeAt(routes, suffix)
    assert.ok(route, `the ${suffix} route must be registered`)
    const res = fakeResponse()
    route.handler(
      fakeRequest('POST', { sessionId: 'sess-x', action: 'arm' }, { remoteAddress: '203.0.113.7', url: route.path }),
      res,
    )
    await settle()
    assert.equal(res.statusCode, 403, `${suffix} must refuse a remote caller the host does not admit`)
    assert.match(res.body, new RegExp(refusalOf(suffix)), `${suffix} must say what happened`)
  }
  assert.ok(connection.state.calls > 0, 'the old host was asked who is talking')
})

test('the OLD host serves a remote caller on every required route when the host admits it', async () => {
  const connection = fakeConnection({ admit: true })
  const { routes } = boot('old-required-admitted', { connection })
  for (const suffix of REQUIRED_ROUTES) {
    const route = routeAt(routes, suffix)
    assert.ok(route, `the ${suffix} route must be registered`)
    const res = fakeResponse()
    route.handler(
      fakeRequest('POST', { sessionId: 'sess-x', action: 'arm' }, { remoteAddress: '203.0.113.7', url: route.path }),
      res,
    )
    await settle()
    assert.notEqual(res.statusCode, 403, `${suffix} must serve a caller the host admitted`)
    assert.doesNotMatch(res.body, /loopback-only/, `${suffix} must not answer with the loopback refusal`)
  }
})

test('the OLD host serves a caller from the loopback on every required route — EXCEPT the strict one', async () => {
  const connection = fakeConnection({ admit: false })
  const { routes } = boot('old-required-loopback', { connection })
  for (const suffix of REQUIRED_ROUTES) {
    const route = routeAt(routes, suffix)
    assert.ok(route, `the ${suffix} route must be registered`)
    const res = fakeResponse()
    route.handler(
      fakeRequest('POST', { sessionId: 'sess-x', action: 'arm' }, { remoteAddress: '127.0.0.1', url: route.path }),
      res,
    )
    await settle()
    if (STRICT_ROUTES.includes(suffix)) {
      // THE STRICT ROUTE: the host must admit the request, and the loopback
      // address is no credential at all — every process on this machine can
      // reach it (the rule of 1.2.3).
      assert.equal(res.statusCode, 403, `${suffix} must refuse a local caller the host does not admit`)
      assert.match(res.body, /not-admitted/, `${suffix} must say what happened`)
      continue
    }
    assert.notEqual(res.statusCode, 403, `${suffix} must serve a local caller`)
    assert.doesNotMatch(res.body, /loopback-only/, `${suffix} must not answer with the loopback refusal`)
  }
})

test('the OLD host serves the strict route when the host admits the request', async () => {
  const connection = fakeConnection({ admit: true })
  const { routes } = boot('old-strict-admitted', { connection })
  for (const suffix of STRICT_ROUTES) {
    const route = routeAt(routes, suffix)
    assert.ok(route, `the ${suffix} route must be registered`)
    const res = fakeResponse()
    route.handler(
      fakeRequest('POST', { sessionId: 'sess-x', action: 'arm' }, { remoteAddress: '127.0.0.1', url: route.path }),
      res,
    )
    await settle()
    assert.notEqual(res.statusCode, 403, `${suffix} must serve a caller the host admitted`)
    assert.doesNotMatch(res.body, /not-admitted/, `${suffix} must not answer with the refusal`)
  }
})

test('the OLD host refuses a remote caller on every anonymous route when the host does not admit it', async () => {
  const connection = fakeConnection({ admit: false })
  const { routes } = boot('old-anonymous-refused', { connection })
  for (const suffix of ANONYMOUS_ROUTES) {
    const route = routeAt(routes, suffix)
    assert.ok(route, `the ${suffix} route must be registered`)
    const res = fakeResponse()
    route.handler(
      fakeRequest('POST', { action: 'status' }, { remoteAddress: '203.0.113.7', url: route.path }),
      res,
    )
    await settle()
    assert.equal(res.statusCode, 403, `${suffix} must refuse a remote caller the host does not admit`)
    assert.match(res.body, /loopback-only/, `${suffix} must say what happened`)
  }
})

test('the OLD host serves a caller from the loopback on every anonymous route', async () => {
  const connection = fakeConnection({ admit: false })
  const { routes } = boot('old-anonymous-loopback', { connection })
  for (const suffix of ANONYMOUS_ROUTES) {
    const route = routeAt(routes, suffix)
    assert.ok(route, `the ${suffix} route must be registered`)
    const res = fakeResponse()
    route.handler(
      fakeRequest('POST', { action: 'status' }, { remoteAddress: '127.0.0.1', url: route.path }),
      res,
    )
    await settle()
    assert.notEqual(res.statusCode, 403, `${suffix} must serve a local caller`)
  }
})

// THE GRID THAT WAS MISSING (2026-12-13): a REMOTE caller on the old host,
// with the host's connection service admitting it. The read-only routes of a
// hosted `dsh web` are read by a signed-in browser — a REMOTE one — so they
// have to be served when the host admits the request (the rule of 1.2.3).
// Before this case existed, the plugin's own inline loopback check refused
// that browser a second time and the hosted interface went blind.
test('the OLD host serves a REMOTE caller on every anonymous route when the host admits it', async () => {
  const connection = fakeConnection({ admit: true })
  const { routes } = boot('old-anonymous-admitted', { connection })
  for (const suffix of ANONYMOUS_ROUTES) {
    const route = routeAt(routes, suffix)
    assert.ok(route, `the ${suffix} route must be registered`)
    const res = fakeResponse()
    route.handler(
      fakeRequest('POST', { action: 'status' }, { remoteAddress: '203.0.113.7', url: route.path }),
      res,
    )
    await settle()
    assert.notEqual(
      res.statusCode,
      403,
      `${suffix} must serve a remote caller the host admitted: the hosted interface reads this route from the browser`,
    )
    assert.doesNotMatch(res.body, /loopback-only/, `${suffix} must not answer with the loopback refusal`)
    assert.doesNotMatch(res.body, /"error":"not-allowed"/, `${suffix} must not answer with the refusal`)
  }
})

// THE COUNTERPART: the same remote caller, but the host refuses it.
test('the OLD host refuses a REMOTE caller on every anonymous route when the host does not admit it', async () => {
  const connection = fakeConnection({ admit: false })
  const { routes } = boot('old-anonymous-remote-refused', { connection })
  for (const suffix of ANONYMOUS_ROUTES) {
    const route = routeAt(routes, suffix)
    assert.ok(route, `the ${suffix} route must be registered`)
    const res = fakeResponse()
    route.handler(
      fakeRequest('POST', { action: 'status' }, { remoteAddress: '203.0.113.7', url: route.path }),
      res,
    )
    await settle()
    assert.equal(res.statusCode, 403, `${suffix} must refuse a remote caller the host does not admit`)
    assert.match(res.body, /loopback-only/, `${suffix} must say what happened`)
  }
})

// ---------------------------------------------------------------------------
// 4. the signed access link: one path per host
// ---------------------------------------------------------------------------

test('the OLD host signs the access link itself — the record carries the token', () => {
  const connection = fakeConnection()
  const { dir } = boot('old-signed', { connection })
  const record = readAccess(dir)
  assert.ok(record, 'the instance record is published at boot')
  assert.equal(record.url, `${ORIGIN}/?token=abc`, 'the record carries the signed link of the old host')
  assert.equal(record.token, 'abc', 'and its token')
  assert.ok(connection.state.signs > 0, 'the host was asked to sign')
})

test('a host that throws while signing keeps the plain origin — and does not crash', () => {
  const connection = fakeConnection({ throws: true })
  const { dir } = boot('old-sign-throws', { connection })
  const record = readAccess(dir)
  assert.ok(record, 'the instance record is published even when the host cannot sign')
  assert.equal(record.url, `${ORIGIN}/`, 'the record holds the plain origin')
  assert.equal(record.token, null, 'and no token')
  assert.equal(record.port, PORT, 'and it still carries the port of this instance')
})

test('the NEW host signs the access link through the entry-url event', () => {
  const { dir, fire } = boot('new-signed')
  assert.equal(readAccess(dir).token, null, 'the plain record is there first')

  fire('webserver/entry-url', ORIGIN, [{ url: `${ORIGIN}/?token=xyz` }])

  const record = readAccess(dir)
  assert.equal(record.url, `${ORIGIN}/?token=xyz`, 'the record now carries the signed link')
  assert.equal(record.token, 'xyz', 'and its token')
})

test('a host that can sign NEITHER way keeps the plain origin', () => {
  const { dir } = boot('new-plain')
  const record = readAccess(dir)
  assert.ok(record, 'the instance record is published at boot')
  assert.equal(record.url, `${ORIGIN}/`, 'the record holds the plain origin')
  assert.equal(record.token, null, 'and no token')
})
