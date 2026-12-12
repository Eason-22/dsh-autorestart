/**
 * THE INSTANCE RECORD AND THE SIGNED ACCESS LINK (2026-12-12).
 *
 * The boot token of `dsh web` is created PER PROCESS. After a restart the old
 * access link answers 401, so the user is locked out of their own interface
 * until somebody hands them the new link. The new instance knows its own link
 * — the host signs it and hands it over through the `webserver/entry-url`
 * event — so the new instance writes it down, into a file only the user can
 * read.
 *
 * WHY THERE ARE TWO PATHS: the two host generations differ. The hosted
 * `dsh web` of DSH v0.2.2-rc.2 STILL HAS `ctx.connection.authenticatedUrl`, so
 * there the host signs the link and the plugin asks it directly. That API is
 * gone from DSH v0.3.0-rc.1 (the desktop app), where the host contributes its
 * signed entry URLs through the `webserver/entry-url` event instead, and the
 * plugin only PARSES what it was handed. A host with neither keeps the plain
 * origin.
 *
 * THE TWO WRITES (this is the whole contract):
 *   1. at boot the record is written with the PLAIN ORIGIN, so the record
 *      ALWAYS exists (the port and the boot id are known right now);
 *   2. when the host hands over a signed entry URL that belongs to THIS
 *      instance, the record is rewritten with that URL and its token.
 *
 * NOTHING HERE THROWS: a host without that event, an empty entry list, an
 * entry of another address or an entry that is not a URL simply leaves the
 * plain-origin record in place. A missing token is not worth an error.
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

/** The name of the instance record inside the state directory. */
const ACCESS_FILE = 'access.json'

/** The origin of the fake web server of these tests. */
const ORIGIN = 'http://127.0.0.1:1234'

/** The port of the fake web server of these tests. */
const PORT = 1234

/**
 * A Cordis context whose `webServer` looks like the shipped one and whose
 * `on` REMEMBERS the event handlers, so the test can fire
 * `webserver/entry-url` the way the host does.
 */
function fakeContext({ origin = ORIGIN } = {}) {
  const routes = []
  const handlers = new Map()
  const webServer = {
    register: (route) => {
      routes.push(route)
      return () => {}
    },
    getOrigin: () => origin,
    port: PORT,
    tapIndex: () => () => {},
  }
  const ctx = {
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    fiber: { state: 2 },
    agents: { list: () => [], get: () => undefined },
    goals: { get: () => undefined, resume: () => undefined },
    tools: { register: () => () => {}, guard: () => () => {} },
    on: (name, handler) => {
      if (!handlers.has(name)) handlers.set(name, [])
      handlers.get(name).push(handler)
      return () => {}
    },
    effect: (fn) => {
      fn()
      return () => {}
    },
    interval: () => () => {},
    timeout: () => () => {},
    get: (name) => (name === 'webServer' ? webServer : undefined),
  }
  const fire = (name, ...args) => {
    for (const handler of handlers.get(name) || []) handler(...args)
  }
  return { ctx, routes, fire }
}

/** Boot the plugin on a state file inside a temporary directory. */
function boot(t, label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `dsa-signed-${label}-`))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const stateFile = path.join(dir, 'state.json')
  const fake = fakeContext()
  apply(fake.ctx, {
    stateFile,
    restartMode: 'command',
    restartCommand: 'echo no-restart-in-this-test',
    autoReloadPage: false,
  })
  return { dir, stateFile, fake }
}

/** Read the instance record, or null when it is not there. */
function readAccess(dir) {
  const file = path.join(dir, ACCESS_FILE)
  if (!fs.existsSync(file)) return null
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

test('the record is written with the PLAIN origin at boot — no token', (t) => {
  const { dir } = boot(t, 'plain')
  const record = readAccess(dir)
  assert.ok(record, 'the instance record is published at boot')
  assert.equal(record.url, `${ORIGIN}/`, 'the plain origin is published')
  assert.equal(record.token, null, 'there is no token before the host signs one')
  assert.equal(record.port, PORT, 'the record carries the port of this instance')
})

test('the signed entry URL of THIS instance rewrites the record with the token', (t) => {
  const { dir, fake } = boot(t, 'signed')
  assert.equal(readAccess(dir).token, null, 'the plain record is there first')

  fake.fire('webserver/entry-url', ORIGIN, [
    { url: 'http://127.0.0.1:9999/?token=other-instance' },
    { url: `${ORIGIN}/?token=abc` },
  ])

  const record = readAccess(dir)
  assert.equal(record.url, `${ORIGIN}/?token=abc`, 'the record now carries the signed link')
  assert.equal(record.token, 'abc', 'and the token of that link')
})

test('an entry of ANOTHER address leaves the plain record in place', (t) => {
  const { dir, fake } = boot(t, 'other-address')
  fake.fire('webserver/entry-url', ORIGIN, [{ url: 'http://127.0.0.1:9999/?token=someone-else' }])

  const record = readAccess(dir)
  assert.equal(record.url, `${ORIGIN}/`, 'the record still holds the plain origin')
  assert.equal(record.token, null, 'and no token')
})

test('an entry of THIS PORT but another address is this instance too', (t) => {
  // A hosted `dsh web` advertises `http://192.168.x.x:<port>` while the
  // instance knows itself as `http://127.0.0.1:<port>` — the PORT is what
  // tells the two apart, so an entry of that port IS the link of this
  // instance.
  const { dir, fake } = boot(t, 'same-port')
  fake.fire('webserver/entry-url', ORIGIN, [{ url: `http://192.168.1.5:${PORT}/?token=abc` }])

  const record = readAccess(dir)
  assert.equal(record.url, `http://192.168.1.5:${PORT}/?token=abc`, 'the record carries the signed link')
  assert.equal(record.token, 'abc', 'and its token')
})

test('an entry of ANOTHER PORT is another instance, even on the same host', (t) => {
  const { dir, fake } = boot(t, 'other-port')
  fake.fire('webserver/entry-url', ORIGIN, [{ url: 'http://127.0.0.1:9999/?token=someone-else' }])

  const record = readAccess(dir)
  assert.equal(record.url, `${ORIGIN}/`, 'the record still holds the plain origin')
  assert.equal(record.token, null, 'and no token')
})

test('an empty entry list leaves the plain record in place', (t) => {
  const { dir, fake } = boot(t, 'empty-entries')
  fake.fire('webserver/entry-url', ORIGIN, [])

  const record = readAccess(dir)
  assert.equal(record.url, `${ORIGIN}/`)
  assert.equal(record.token, null)
})

test('an entry that is NOT a URL leaves the plain record in place', (t) => {
  const { dir, fake } = boot(t, 'not-a-url')
  fake.fire('webserver/entry-url', ORIGIN, [
    { url: 'not a url at all' },
    { url: '' },
    { nothing: true },
    null,
  ])

  const record = readAccess(dir)
  assert.equal(record.url, `${ORIGIN}/`)
  assert.equal(record.token, null)
})

test('a signed link without a token is not published as one', (t) => {
  const { dir, fake } = boot(t, 'no-token')
  fake.fire('webserver/entry-url', ORIGIN, [{ url: `${ORIGIN}/` }])

  const record = readAccess(dir)
  assert.equal(record.token, null, 'a link without a token carries no token')
  assert.equal(record.url, `${ORIGIN}/`, 'and the plain origin stays the published link')
})

test('a signed link of THIS PORT without a token is not published either', (t) => {
  // The port fallback finds the entry, but an entry without a token carries no
  // token — so the record keeps the plain origin instead of publishing a link
  // that answers 401.
  const { dir, fake } = boot(t, 'same-port-no-token')
  fake.fire('webserver/entry-url', ORIGIN, [{ url: `http://192.168.1.5:${PORT}/` }])

  const record = readAccess(dir)
  assert.equal(record.token, null, 'no token')
  assert.equal(record.url, `${ORIGIN}/`, 'and the plain origin stays the published link')
})
