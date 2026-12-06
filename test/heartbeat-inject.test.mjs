/**
 * THE HEARTBEAT THAT IS INJECTED INTO THE PAGE — every branch, pinned.
 *
 * `injectPageHeartbeat(html, bootId, routePath, reloadToken)` does not return
 * a function: it returns a STRING OF JAVASCRIPT, glued together piece by piece
 * and pushed into the served page. That makes it the quietest piece of code in
 * this plugin and the most dangerous one: when the glued script is broken the
 * page does not shout, it simply stops refreshing — the user sees a feature
 * that "does not work", and nothing anywhere says why.
 *
 * So this file drives the REAL exported function (the script is never written
 * out by hand here: a hand-written copy of the script would pass while the
 * glued one is broken), takes the script it produced, PARSES it (a glued
 * script with an unbalanced bracket must not reach a page), and then runs it
 * inside a sandbox with a fake `window`, `fetch`, `setInterval` and
 * `location.reload` - the four things the script is allowed to touch.
 *
 * WHAT IS PINNED DOWN (eleven things):
 *
 *   1. the injected script parses as valid JavaScript (quotes included);
 *   2. nothing changed -> the page does not refresh;
 *   3. the boot id changed (the host restarted) -> EXACTLY ONE refresh, the
 *      reason is `host-restart`, and the timer is cleared;
 *   4. the reload token changed -> EXACTLY ONE refresh, the reason is
 *      `host-reload-token`;
 *   5. both changed -> ONE refresh only, and the reason is `host-restart`
 *      (the token branch is not even reached);
 *   6. an old host that does not answer with a `reloadToken` field -> no
 *      refresh, no error;
 *   7. a page that was served with an EMPTY token claims the current token on
 *      its first heartbeat instead of refreshing; only a later change
 *      refreshes;
 *   8. the page that comes back after the refresh carries the new token -> no
 *      refresh loop;
 *   9. the host is gone (the fetch rejects) -> no error, no refresh, and the
 *      polling continues;
 *  10. the counter survives a NEW MODULE INSTANCE in the same process (the
 *      host reloads the plugin without restarting);
 *  11. a NEW PROCESS starts at the initial value (the token is never written
 *      to disk).
 *
 * THE CLOCK IS FAKE HERE. The real heartbeat fires every four seconds; the
 * sandbox's `setInterval` only RECORDS the callback and this file decides
 * when a heartbeat happens.
 *
 * ESM only, Node builtins only. Nothing here touches a real machine.
 *
 * `DSH_AUTORESTART_INDEX` points these tests at another copy of `index.js`.
 * It exists for the mutation check: a deliberately broken copy in a temp
 * directory must make THESE tests go red - a test that cannot tell a broken
 * script from a working one pins nothing.
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import vm from 'node:vm'

/** The module under test (the mutation check may point it somewhere else). */
const INDEX_PATH = process.env.DSH_AUTORESTART_INDEX
  ? path.resolve(process.env.DSH_AUTORESTART_INDEX)
  : fileURLToPath(new URL('../index.js', import.meta.url))

/** The plugin itself: the REAL `injectPageHeartbeat`, never a copy of it. */
const plugin = await import(pathToFileURL(INDEX_PATH).href)

/** The page the host serves; the heartbeat is injected into its head. */
const PAGE_HTML = '<html><head><title>DSH</title></head><body>page</body></html>'

/** The route the heartbeat polls. */
const ROUTE = '/__dsh_autorestart/health?state=1'

/* ------------------------------------------------------------------ *
 * The sandbox: a browser with only the four doors the script may use.
 * ------------------------------------------------------------------ */

/**
 * Let every pending promise callback run.
 *
 * The heartbeat chain is `fetch().then().then().catch()` - three promise
 * steps. A macrotask tick (`setImmediate`) runs after the microtask queue has
 * drained, so a few of them are enough for the whole chain to settle.
 *
 * @returns {Promise<void>}
 */
async function flush() {
  for (let i = 0; i < 4; i += 1) {
    await new Promise((resolve) => setImmediate(resolve))
  }
}

/**
 * The fake browser.
 *
 * @returns {object} the sandbox pieces and the record of what happened
 */
function createBrowser() {
  const timers = new Map()
  const cleared = []
  const reloads = []
  const requests = []
  const answers = []
  let nextTimerId = 1
  let fallback = { bootId: 'boot-1', reloadToken: 'r1' }

  /** The `window` the script reads and writes. */
  const sandboxWindow = {}

  /** The `location` the script reloads. */
  const location = {
    reload() {
      reloads.push(sandboxWindow.__DSH_AUTORESTART_RELOAD_REASON__ ?? null)
    },
  }

  /** The timer: it is RECORDED, never fired on its own. */
  function setInterval(callback, delay) {
    const id = nextTimerId
    nextTimerId += 1
    timers.set(id, { callback, delay })
    return id
  }

  /** The timer being cleared is recorded too: "the timer is gone" is a fact. */
  function clearInterval(id) {
    cleared.push(id)
    timers.delete(id)
  }

  /** The poll: answered by the test, one answer per call. */
  function fetch(url, options) {
    requests.push({ url, options })
    const answer = answers.length > 0 ? answers.shift() : fallback
    if (answer instanceof Error) return Promise.reject(answer)
    if (answer && typeof answer.httpStatus === 'number' && answer.httpStatus >= 400) {
      return Promise.resolve({
        ok: false,
        status: answer.httpStatus,
        json: () => Promise.resolve(null),
      })
    }
    return Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve(answer),
    })
  }

  return {
    window: sandboxWindow,
    location,
    setInterval,
    clearInterval,
    fetch,
    requests,
    reloads,
    cleared,
    /** The alive timers (the heartbeat stops polling once one is cleared). */
    get timerCount() {
      return timers.size
    },
    /** The reason the script wrote down before it reloaded. */
    get reason() {
      return sandboxWindow.__DSH_AUTORESTART_RELOAD_REASON__ ?? null
    },
    /** What the host answers on the next poll. */
    answer(body) {
      answers.push(body)
      return this
    },
    /** What the host answers from now on (when the queue is empty). */
    answerAlways(body) {
      fallback = body
      return this
    },
    /** The host is gone: the fetch rejects. */
    fail(error) {
      answers.push(error instanceof Error ? error : new Error(String(error)))
      return this
    },
    /** One heartbeat: the timer fires, then the promises settle. */
    async beat() {
      const pending = [...timers.values()]
      for (const entry of pending) entry.callback()
      await flush()
      return this
    },
  }
}

/**
 * Take the injected script out of the page.
 *
 * @param {string} html the page the host served
 * @returns {string} the JavaScript the heartbeat glued together
 */
function extractHeartbeatScript(html) {
  const marker = '<script data-dsh-autorestart-heartbeat>'
  const start = html.indexOf(marker)
  assert.notEqual(start, -1, 'the heartbeat script was not injected at all')
  const open = html.indexOf('>', start)
  const end = html.indexOf('</script>', open)
  assert.notEqual(end, -1, 'the heartbeat script was never closed')
  return html.slice(open + 1, end)
}

/**
 * Build a page: inject the REAL heartbeat into it and prepare the sandbox.
 *
 * @param {object} options the page's own facts
 * @param {string} options.bootId the boot id this page was served with
 * @param {string} [options.token] the reload token this page was served with
 * @param {string} [options.route] the route the heartbeat polls
 * @returns {object} the page, its script and its browser
 */
function createPage({ bootId, token = '', route = ROUTE }) {
  const browser = createBrowser()
  const html = plugin.injectPageHeartbeat(PAGE_HTML, bootId, route, token)
  const script = extractHeartbeatScript(html)
  const context = vm.createContext({
    window: browser.window,
    location: browser.location,
    fetch: browser.fetch,
    setInterval: browser.setInterval,
    clearInterval: browser.clearInterval,
  })
  return {
    browser,
    html,
    script,
    /** Put the script on the page (the browser starts polling from here). */
    run() {
      new vm.Script(script).runInContext(context)
      return this
    },
  }
}

/* ------------------------------------------------------------------ *
 * 1. the glued script is valid JavaScript.
 * ------------------------------------------------------------------ */

test('the injected script is valid JavaScript, quotes included', async () => {
  const page = createPage({ bootId: 'boot-1', token: 'r1' })

  // A glued script with an unbalanced bracket or a broken quote must not
  // reach a page: it would fail silently, in the browser, forever.
  assert.doesNotThrow(() => new vm.Script(page.script), 'the heartbeat script does not parse')

  // The same, with quotes and apostrophes inside every value that is glued
  // into the script: a boot id, a token and a route.
  const quoted = createPage({
    bootId: 'bo"ot\'1',
    token: 'r"1\'',
    route: '/health?a="b\'c',
  })
  assert.doesNotThrow(() => new vm.Script(quoted.script), 'the heartbeat script does not parse')
  quoted.run()
  assert.equal(quoted.browser.window.__DSH_AUTORESTART_BOOT__, 'bo"ot\'1')
  assert.equal(quoted.browser.window.__DSH_AUTORESTART_RELOAD_TOKEN__, 'r"1\'')
  await quoted.browser.beat()
  assert.equal(quoted.browser.requests[0].url, '/health?a="b\'c')

  // Injecting twice must not inject twice (the page would then hold two
  // heartbeats, and the second one would reload behind the first one's back).
  const twice = plugin.injectPageHeartbeat(page.html, 'boot-1', ROUTE, 'r1')
  assert.equal(twice, page.html, 'the heartbeat was injected a second time')
})

/* ------------------------------------------------------------------ *
 * 2. nothing changed -> no refresh.
 * ------------------------------------------------------------------ */

test('nothing changed: the page does not refresh', async () => {
  const page = createPage({ bootId: 'boot-1', token: 'r1' }).run()
  page.browser.answerAlways({ bootId: 'boot-1', reloadToken: 'r1' })

  await page.browser.beat()
  await page.browser.beat()
  await page.browser.beat()

  assert.equal(page.browser.reloads.length, 0, 'the page refreshed although nothing changed')
  assert.equal(page.browser.reason, null, 'a refresh reason was written although nothing changed')
  assert.equal(page.browser.timerCount, 1, 'the heartbeat stopped polling')
})

/* ------------------------------------------------------------------ *
 * 3. the boot id changed -> exactly one refresh, `host-restart`.
 * ------------------------------------------------------------------ */

test('the host restarted: exactly one refresh, marked host-restart, timer cleared', async () => {
  const page = createPage({ bootId: 'boot-1', token: 'r1' }).run()
  page.browser.answerAlways({ bootId: 'boot-2', reloadToken: 'r1' })

  await page.browser.beat()

  assert.equal(page.browser.reloads.length, 1, 'the page did not refresh exactly once')
  assert.equal(page.browser.reason, 'host-restart', 'the refresh was not marked as a host restart')
  assert.equal(page.browser.timerCount, 0, 'the heartbeat kept polling after the restart')
  assert.deepEqual(page.browser.cleared, [1], 'the timer was not cleared')

  // A second heartbeat must not reload again (the timer is gone).
  await page.browser.beat()
  assert.equal(page.browser.reloads.length, 1, 'the page refreshed twice')
})

/* ------------------------------------------------------------------ *
 * 4. the reload token changed -> exactly one refresh, `host-reload-token`.
 * ------------------------------------------------------------------ */

test('the host asked for a refresh: exactly one refresh, marked host-reload-token', async () => {
  const page = createPage({ bootId: 'boot-1', token: 'r1' }).run()
  page.browser.answerAlways({ bootId: 'boot-1', reloadToken: 'r2' })

  await page.browser.beat()

  assert.equal(page.browser.reloads.length, 1, 'the page did not refresh exactly once')
  assert.equal(page.browser.reason, 'host-reload-token', 'the refresh was not marked as a token change')
  assert.equal(page.browser.timerCount, 0, 'the heartbeat kept polling after the refresh')

  // A second heartbeat must not reload again (the timer is gone).
  await page.browser.beat()
  assert.equal(page.browser.reloads.length, 1, 'the page refreshed twice')
})

/* ------------------------------------------------------------------ *
 * 5. both changed -> one refresh, `host-restart`.
 * ------------------------------------------------------------------ */

test('both changed at once: one refresh only, marked host-restart', async () => {
  const page = createPage({ bootId: 'boot-1', token: 'r1' }).run()
  page.browser.answerAlways({ bootId: 'boot-2', reloadToken: 'r2' })

  await page.browser.beat()

  assert.equal(page.browser.reloads.length, 1, 'the page did not refresh exactly once')
  // The boot branch comes first and returns: the token branch never runs, so
  // the reason cannot be overwritten by `host-reload-token`.
  assert.equal(page.browser.reason, 'host-restart', 'the token branch ran although the host had restarted')
  assert.equal(page.browser.timerCount, 0, 'the heartbeat kept polling after the restart')

  await page.browser.beat()
  assert.equal(page.browser.reloads.length, 1, 'the page refreshed twice')
})

/* ------------------------------------------------------------------ *
 * 6. an old host that does not know the token.
 * ------------------------------------------------------------------ */

test('an old host without a reloadToken field: no refresh, no error', async () => {
  const page = createPage({ bootId: 'boot-1', token: 'r1' }).run()
  // No `reloadToken` field at all - this is what an old host answers.
  page.browser.answerAlways({ bootId: 'boot-1' })

  await page.browser.beat()
  await page.browser.beat()

  assert.equal(page.browser.reloads.length, 0, 'the page refreshed although the host said nothing')
  assert.equal(page.browser.reason, null, 'a refresh reason was written although the host said nothing')
  assert.equal(page.browser.requests.length, 2, 'the heartbeat stopped polling')
  assert.equal(page.browser.timerCount, 1, 'the heartbeat stopped polling')

  // A token that is not a string is treated like no token at all.
  const other = createPage({ bootId: 'boot-1', token: 'r1' }).run()
  other.browser.answerAlways({ bootId: 'boot-1', reloadToken: 42 })
  await other.browser.beat()
  assert.equal(other.browser.reloads.length, 0, 'the page refreshed for a token that is not a string')
})

/* ------------------------------------------------------------------ *
 * 7. a page served with an empty token claims it first.
 * ------------------------------------------------------------------ */

test('a page served with an empty token claims the current token instead of refreshing', async () => {
  const page = createPage({ bootId: 'boot-1', token: '' }).run()
  page.browser.answerAlways({ bootId: 'boot-1', reloadToken: 'r5' })

  // The first heartbeat only learns what the token is.
  await page.browser.beat()
  assert.equal(page.browser.reloads.length, 0, 'the page refreshed although it had no token yet')
  assert.equal(page.browser.window.__DSH_AUTORESTART_RELOAD_TOKEN__, 'r5', 'the token was not claimed')

  // The same token again: still nothing.
  await page.browser.beat()
  assert.equal(page.browser.reloads.length, 0, 'the page refreshed although the token was unchanged')

  // A later change is a change.
  page.browser.answerAlways({ bootId: 'boot-1', reloadToken: 'r6' })
  await page.browser.beat()
  assert.equal(page.browser.reloads.length, 1, 'the page did not refresh after the token changed')
  assert.equal(page.browser.reason, 'host-reload-token', 'the refresh was not marked as a token change')
})

/* ------------------------------------------------------------------ *
 * 8. the page that comes back does not loop.
 * ------------------------------------------------------------------ */

test('the page that comes back after the refresh does not loop', async () => {
  // The first page holds the old token; the host asks for a refresh.
  const first = createPage({ bootId: 'boot-1', token: 'r1' }).run()
  first.browser.answerAlways({ bootId: 'boot-1', reloadToken: 'r2' })
  await first.browser.beat()
  assert.equal(first.browser.reloads.length, 1, 'the page did not refresh when the token changed')

  // The page comes back and is served with the NEW token.
  const second = createPage({ bootId: 'boot-1', token: 'r2' }).run()
  second.browser.answerAlways({ bootId: 'boot-1', reloadToken: 'r2' })

  await second.browser.beat()
  await second.browser.beat()
  await second.browser.beat()

  assert.equal(second.browser.reloads.length, 0, 'the page kept refreshing itself in a loop')
  assert.equal(second.browser.reason, null, 'a refresh reason was written although nothing changed')
})

/* ------------------------------------------------------------------ *
 * 9. the host is gone.
 * ------------------------------------------------------------------ */

test('the host is gone: no error, no refresh, the polling continues', async () => {
  const page = createPage({ bootId: 'boot-1', token: 'r1' }).run()
  page.browser.fail(new Error('ECONNREFUSED'))

  // The rejection must not escape the script.
  await page.browser.beat()
  await page.browser.beat()

  assert.equal(page.browser.reloads.length, 0, 'the page refreshed although the host was gone')
  assert.equal(page.browser.reason, null, 'a refresh reason was written although the host was gone')
  assert.equal(page.browser.requests.length, 2, 'the heartbeat stopped polling after the host died')
  assert.equal(page.browser.timerCount, 1, 'the heartbeat stopped polling after the host died')

  // The host comes back: the polling picks up where it left off.
  page.browser.answerAlways({ bootId: 'boot-1', reloadToken: 'r1' })
  await page.browser.beat()
  assert.equal(page.browser.requests.length, 3, 'the heartbeat did not poll again')
  assert.equal(page.browser.reloads.length, 0, 'the page refreshed although nothing changed')
})

/* ------------------------------------------------------------------ *
 * 10. the counter survives a new module instance.
 * ------------------------------------------------------------------ */

test('the counter survives a new module instance in the same process', async () => {
  const before = plugin.currentReloadToken()
  const bumped = plugin.bumpReloadToken()
  assert.notEqual(bumped, before, 'the token did not change when it was bumped')

  // The host reloads the plugin: the module is evaluated again, in the SAME
  // process. The counter must not start over - the bump would be lost exactly
  // when it is needed.
  const again = await import(`${pathToFileURL(INDEX_PATH).href}?fresh=${Date.now()}-${Math.random()}`)
  assert.notEqual(again, plugin, 'the module was not re-evaluated')
  assert.equal(again.currentReloadToken(), bumped, 'the counter started over in the new module instance')
  assert.equal(plugin.currentReloadToken(), bumped, 'the two module instances disagree')
})

/* ------------------------------------------------------------------ *
 * 11. a new process starts at the initial value.
 * ------------------------------------------------------------------ */

test('a new process starts at the initial value: the token is never written to disk', () => {
  // This process has a token of its own.
  plugin.bumpReloadToken()
  const mine = plugin.currentReloadToken()
  assert.notEqual(mine, 'r0', 'this process did not move its own token')

  // A brand new process reads the token from the module and nothing else:
  // there is no file it could have read it from.
  const url = pathToFileURL(INDEX_PATH).href
  const code =
    `import(${JSON.stringify(url)}).then((m) => { process.stdout.write('TOKEN=' + m.currentReloadToken()) }, ` +
    `(e) => { process.stderr.write(String(e && e.stack ? e.stack : e)); process.exit(1) })`
  const output = execFileSync(process.execPath, ['-e', code], {
    encoding: 'utf8',
    cwd: path.dirname(INDEX_PATH),
  })

  assert.match(output, /TOKEN=r0/, 'the new process did not start at the initial value')
})
