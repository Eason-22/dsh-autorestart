/**
 * THE STATIC GUARD AGAINST THE HOST APIS THAT ARE GONE (2026-12-12).
 *
 * Three host interfaces are gone from the host of DSH 0.3.0-rc.1:
 *
 *   - `ctx.agents.roots()` — REMOVED in DSH v0.2.1-rc.3. The plugin called it
 *     to decide "is this the root session"; the call threw every time, so the
 *     decision never produced an answer and EVERY agent was treated as a root
 *     session. The plugin reads the session header instead now.
 *   - `ctx.connection.requestRejection` — REMOVED in DSH v0.3.0-rc.1 (the
 *     desktop host). The plugin probed it to decide whether a request was
 *     authenticated.
 *   - `ctx.connection.authenticatedUrl` — REMOVED in DSH v0.3.0-rc.1. The
 *     plugin called it to sign the access link; the host hands the signed
 *     entry URLs over through the `webserver/entry-url` event now.
 *
 * WHY A STATIC GUARD AND NOT A BEHAVIOURAL ONE: a call to a removed API does
 * not fail loudly in the plugin — it fails SILENTLY. `ctx.agents.roots()`
 * threw inside a `try`, and the catch answered "root", so every subagent was
 * resumed on the next boot. A behavioural test would have seen a green suite
 * and a broken plugin. The only thing that catches this class of regression is
 * a grep over the source.
 *
 * ---------------------------------------------------------------------------
 * WHY THE LAST TWO ARE NOT "ZERO HITS" ANY MORE (2026-12-12, two generations)
 * ---------------------------------------------------------------------------
 *
 * The plugin runs on TWO host generations now, and they differ in exactly the
 * two interfaces above:
 *
 *   - the OLD host (DSH 0.2.2-rc.2, the hosted `dsh web`) STILL HAS the
 *     connection service — `requestRejection` and `authenticatedUrl` are both
 *     there — but its web server IGNORES the `auth` field of a route. So the
 *     plugin has to ask the host itself who is talking, and it has to sign its
 *     own access link through the host;
 *   - the NEW host (DSH 0.3.0-rc.1, the desktop app) has NO connection
 *     service, and its web server READS the `auth` field — so the plugin must
 *     not call anything that is not there.
 *
 * A rule of "the name must not appear at all" would forbid the plugin from
 * working on the old host, and a rule of "the name may appear anywhere" would
 * not catch anything. So the rule for those two is:
 *
 *   1. THE NAME MAY ONLY BE PROBED, NEVER CALLED BLINDLY. A blind call —
 *      `connection.requestRejection(...)`, `service['requestRejection'](...)`
 *      or a bare `requestRejection(...)` — is what breaks the new host: the
 *      method is not there, so the call throws. The plugin takes the method
 *      off the service and calls it with an explicit receiver instead — that is
 *      a call of a PROBED method, and the guard can tell the two apart.
 *   2. THE NAME MAY NOT APPEAR MANY TIMES IN THE CODE: at most 4. A fifth hit
 *      in the CODE means the plugin started to use the host API somewhere
 *      else, which is exactly the regression this guard exists to catch.
 *      COMMENTS ARE NOT COUNTED (2026-12-12): a comment that names the API to
 *      explain it is documentation, not a call, and counting it would make
 *      "one more sentence of explanation" turn the whole suite red.
 *
 * `ctx.agents.roots()` keeps the strict rule: nothing replaced it, so it must
 * not appear at all.
 */

// Every temporary directory this file creates is removed when the run ends.
import './_tmp-guard.mjs'
import { isolateMarketState } from './_market-isolation.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

// THE MARKET OF THIS MACHINE MUST NOT REACH THESE TESTS (2026-12-07). The gate
// reads the plugin market's queue log and its status route, and both live on
// the machine the suite runs on — so the colour of a test would depend on
// whether THIS machine happened to have an update queued. See
// test/_market-isolation.mjs.
isolateMarketState()

/** The directory of the plugin (the parent of this test directory). */
const PLUGIN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/** The explanation every failure carries. */
const EXPLAINED =
  '宿主 v0.2.1-rc.3 移除了 agents.roots()；v0.3.0-rc.1 移除了 requestRejection / authenticatedUrl（v0.2.2-rc.2 的托管 dsh web 仍有这两个接口），见 docs/upgrade-guide'

/**
 * The host interfaces this plugin must not mention any more.
 *
 * `needle` is the literal text that must not appear in the source, and
 * `limit` is how often it MAY appear in the CODE: 0 for an interface that
 * nothing replaced, 4 for the two that the old host still has (see the
 * header).
 */
const REMOVED_HOST_APIS = [
  {
    needle: 'agents.roots(',
    api: 'ctx.agents.roots()',
    removedIn: 'DSH v0.2.1-rc.3',
    limit: 0,
  },
  {
    needle: 'requestRejection',
    api: 'ctx.connection.requestRejection',
    removedIn: 'DSH v0.3.0-rc.1',
    limit: 4,
  },
  {
    needle: 'authenticatedUrl',
    api: 'ctx.connection.authenticatedUrl',
    removedIn: 'DSH v0.3.0-rc.1',
    limit: 4,
  },
]

/**
 * Every source file of the plugin that this guard scans.
 *
 * `index.js` and `client.js` are the plugin itself, `lib/*.js` are its
 * modules. The TEST directory is NOT scanned on purpose: the tests of this
 * plugin name the removed interfaces on purpose (that is what documents them),
 * and the CHANGELOG names them too.
 *
 * @returns {string[]} the paths, relative to the plugin directory
 */
function guardedFiles() {
  const files = ['index.js', 'client.js']
  const libDir = path.join(PLUGIN_DIR, 'lib')
  for (const name of fs.readdirSync(libDir).sort()) {
    if (!name.endsWith('.js')) continue
    files.push(path.join('lib', name))
  }
  return files
}

/**
 * The CODE lines of a text — the lines that are not a comment.
 *
 * A comment that NAMES a removed interface is documentation ("the host removed
 * this in 0.3.0-rc.1"), not a call, and it must not count towards the limit:
 * counting it would turn "one more sentence of explanation" into a red suite
 * (2026-12-12).
 *
 * @param {string} text
 * @returns {string[]} the code lines
 */
function codeLinesOf(text) {
  return text
    .split(/\r?\n/)
    .filter((line) => {
      const trimmed = line.trim()
      if (trimmed === '') return false
      if (trimmed.startsWith('//')) return false
      if (trimmed.startsWith('/*') || trimmed.startsWith('*')) return false
      return true
    })
}

/**
 * The lines of a text that carry a needle.
 *
 * @param {string} text
 * @param {string} needle
 * @param {{ codeOnly?: boolean }} [options] count the CODE lines only
 * @returns {number[]} the 1-based line numbers
 */
function linesWith(text, needle, { codeOnly = false } = {}) {
  const numbers = []
  const lines = text.split(/\r?\n/)
  for (let index = 0; index < lines.length; index += 1) {
    if (codeOnly && codeLinesOf(lines[index]).length === 0) continue
    if (lines[index].includes(needle)) numbers.push(index + 1)
  }
  return numbers
}

/**
 * The lines of a text that CALL a method by name — the blind call.
 *
 * THREE SHAPES, and all three break the new host (the method is not there, so
 * the call throws):
 *
 *   1. `x.requestRejection(...)` — the member call;
 *   2. `x['requestRejection'](...)` — the computed member call;
 *   3. `requestRejection(...)` — the bare call (a destructured method:
 *      `const { requestRejection } = service`).
 *
 * A line that only READS the method (`typeof x.requestRejection === 'function'`
 * or `const probe = x.requestRejection`) is a capability probe, not a call, and
 * is allowed.
 *
 * @param {string} text
 * @param {string} needle the method name
 * @returns {number[]} the 1-based line numbers
 */
function blindCallLines(text, needle) {
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const patterns = [
    new RegExp('\\.\\s*' + escaped + '\\s*\\('),
    new RegExp('\\[\\s*[\'"]' + escaped + '[\'"]\\s*\\]\\s*\\('),
    new RegExp('(^|[^\\w.$])' + escaped + '\\s*\\('),
  ]
  const numbers = []
  const lines = text.split(/\r?\n/)
  for (let index = 0; index < lines.length; index += 1) {
    if (codeLinesOf(lines[index]).length === 0) continue
    if (patterns.some((pattern) => pattern.test(lines[index]))) numbers.push(index + 1)
  }
  return numbers
}

/**
 * The lines of a file that carry a needle.
 *
 * @param {string} relative the path, relative to the plugin directory
 * @param {string} needle
 * @returns {number[]} the 1-based line numbers
 */
function hitsOf(relative, needle, options = {}) {
  const text = fs.readFileSync(path.join(PLUGIN_DIR, relative), 'utf8')
  return linesWith(text, needle, options)
}

/**
 * The lines of a file that call a method by name.
 *
 * @param {string} relative the path, relative to the plugin directory
 * @param {string} needle
 * @returns {number[]} the 1-based line numbers
 */
function blindCallsOf(relative, needle) {
  const text = fs.readFileSync(path.join(PLUGIN_DIR, relative), 'utf8')
  return blindCallLines(text, needle)
}

test('the guard really scans the source of the plugin (and not the tests)', () => {
  const files = guardedFiles()
  assert.ok(files.includes('index.js'), 'index.js is scanned')
  assert.ok(files.includes('client.js'), 'client.js is scanned')
  assert.ok(files.length > 2, 'the modules of lib/ are scanned')
  assert.ok(
    files.some((file) => file.startsWith('lib' + path.sep)),
    'lib/*.js is scanned',
  )
  assert.equal(
    files.some((file) => file.includes('test')),
    false,
    'the test directory is not scanned: the tests name the removed interfaces on purpose',
  )
})

for (const removed of REMOVED_HOST_APIS) {
  test(`the source does not mention ${removed.api} more than ${removed.limit} time(s) in the CODE`, () => {
    const offenders = []
    let total = 0
    for (const relative of guardedFiles()) {
      // THE COMMENTS ARE NOT COUNTED (2026-12-12): a comment that names the
      // interface is documentation, and counting it would make "one more
      // sentence of explanation" turn the whole suite red.
      const hits = hitsOf(relative, removed.needle, { codeOnly: true })
      total += hits.length
      for (const line of hits) offenders.push(`${relative}:${line}`)
    }
    assert.ok(
      total <= removed.limit,
      `${removed.api} was REMOVED from the host in ${removed.removedIn}. `
        + `${EXPLAINED}. `
        + `The plugin may PROBE it (the old host still has it) and call the probed `
        + `method, but it must not use it anywhere else: at most ${removed.limit} `
        + `mentions in the code, and only inside a capability probe. `
        + `Found ${removed.needle} ${total} time(s) in: ${offenders.join(', ')}`,
    )
  })
}

// THE RULE THAT CATCHES THE REGRESSION: a blind call of a method that the
// newer host does not have. The plugin takes the method off the service and
// calls it with an explicit receiver, so a call of that shape in the source is
// a call of an UNPROBED method.
for (const removed of REMOVED_HOST_APIS.filter((entry) => entry.limit > 0)) {
  test(`the source never calls ${removed.api} blindly`, () => {
    const offenders = []
    for (const relative of guardedFiles()) {
      for (const line of blindCallsOf(relative, removed.needle)) {
        offenders.push(`${relative}:${line}`)
      }
    }
    assert.deepEqual(
      offenders,
      [],
      `${removed.api} does not exist on the host of DSH ${removed.removedIn} and later, `
        + `so a blind call of it throws and the plugin silently degrades. `
        + `The plugin must PROBE the method first and call the probed method. `
        + `Found a blind call in: ${offenders.join(', ')}`,
    )
  })
}

// THE GUARD ITSELF MUST BE ABLE TO FAIL. A rule that always passes is not a
// rule, so the two detectors are checked against source that really breaks.
test('the guard really detects a blind call — and really lets a probe pass', () => {
  const blind = [
    'const rejection = connection.requestRejection(req)',
    'const signed = connection.authenticatedUrl(base)',
    'const alsoBlind = ctx.connection.requestRejection(req)',
  ].join('\n')
  assert.deepEqual(
    blindCallLines(blind, 'requestRejection'),
    [1, 3],
    'a blind member call of the refusal probe must be detected',
  )
  assert.deepEqual(
    blindCallLines(blind, 'authenticatedUrl'),
    [2],
    'a blind member call of the link signer must be detected',
  )

  const probed = [
    'const probe = service.requestRejection',
    "if (typeof probe !== 'function') return false",
    'const rejection = probe.call(service, req)',
  ].join('\n')
  assert.deepEqual(
    blindCallLines(probed, 'requestRejection'),
    [],
    'the probe of a method and the call of the probed method are NOT a blind call',
  )
})

// THE TWO SHAPES THAT USED TO SLIP THROUGH (2026-12-12): the computed member
// call and the bare call of a destructured method.
test('the guard detects the computed member call and the bare call too', () => {
  const computed = [
    "const rejection = service['requestRejection'](req)",
    'const signed = service["authenticatedUrl"](base)',
  ].join('\n')
  assert.deepEqual(
    blindCallLines(computed, 'requestRejection'),
    [1],
    'a computed member call of the refusal probe must be detected',
  )
  assert.deepEqual(
    blindCallLines(computed, 'authenticatedUrl'),
    [2],
    'a computed member call of the link signer must be detected',
  )

  const bare = [
    'const { requestRejection } = service',
    'const rejection = requestRejection(req)',
  ].join('\n')
  assert.deepEqual(
    blindCallLines(bare, 'requestRejection'),
    [2],
    'a bare call of a destructured method must be detected',
  )
})

// A COMMENT THAT NAMES THE INTERFACE IS DOCUMENTATION, NOT A CALL (2026-12-12).
test('the guard does not count a comment, and does not call a comment a call', () => {
  const comment = [
    '// the old host has requestRejection: it answers 401 for a local caller',
    '// never write connection.requestRejection(req) — that is a blind call',
    '/* requestRejection and authenticatedUrl are gone in 0.3.0-rc.1 */',
  ].join('\n')
  assert.deepEqual(
    blindCallLines(comment, 'requestRejection'),
    [],
    'a comment is not a call',
  )
  assert.deepEqual(
    linesWith(comment, 'requestRejection', { codeOnly: true }),
    [],
    'a comment does not count towards the limit',
  )
  assert.deepEqual(
    linesWith(comment, 'requestRejection'),
    [1, 2, 3],
    'without the code-only rule the comments would still be visible',
  )
})
