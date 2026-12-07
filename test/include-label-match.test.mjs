/**
 * A BUNDLE PLUGIN IS STILL THE PLUGIN — the `include:` loader label.
 *
 * The host loads a plugin that comes from a profile bundle under the loader
 * label `include:<package>`. The package name itself never carries that
 * prefix. Two decisions in `lib/apply.js` compare a loader label with a
 * package name:
 *
 *   - `entryMatchesName(entry, name)` — "is this running plugin the one
 *     whose files changed?" It drives `stalePlugins`, which is what turns a
 *     reload that did not take effect into a queued restart.
 *   - `labelMatches(labels, name)` — "does the host say it loaded this
 *     package?" It drives `inspectPluginInstalls`, which is what notices that
 *     `package.json` was written under this process (so the change needs a
 *     NEW PROCESS, not a reload).
 *
 * Both only knew the scoped spelling (`@scope/name` arrives as `name`). So
 * for EVERY plugin the host loaded as part of a bundle, BOTH decisions were
 * permanently false: a changed manifest never asked for a new process, and a
 * stale instance was never queued for a restart. The plugin was invisible to
 * the routing, and the user was told "the change took effect" when it did
 * not.
 *
 * FOUR BEhaviours ARE PINNED HERE, for BOTH decisions:
 *
 *   1. `include:dsh-autorestart` names `dsh-autorestart`   — the bug.
 *   2. `dsh-autorestart` names `dsh-autorestart`           — the old
 *      behaviour must survive the fix.
 *   3. `include:dsh-autorestart` names `@scope/dsh-autorestart` — the scoped
 *      spelling must survive the fix as well.
 *   4. `include:foo` does NOT name `bar`                    — the fix must
 *      not turn into a wildcard.
 *
 * AND ONE BOUNDARY IS PINNED ON PURPOSE: `link:dsh-autorestart` does NOT
 * name `dsh-autorestart`. Only the `include:` prefix is unwrapped here -
 * every other prefix keeps its old meaning, so a change that unwrapped
 * prefixes in general would break this test and have to be a deliberate
 * decision.
 *
 * ESM only, Node builtins only. The fake file system below is a plain
 * object: nothing here touches a real machine.
 */

import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'

import {
  entryMatchesName,
  inspectPluginInstalls,
  stalePlugins,
} from '../lib/apply.js'

/** The profile directory the fake file system pretends to be. */
const PROFILE_DIR = '/profile'

/**
 * A FAKE FILE SYSTEM WITH ONE FILE IN IT: the profile's own package.json.
 *
 * That is all `readLocalPluginSources` needs to know which packages this
 * profile installed from a local directory - and it is all
 * `inspectPluginInstalls` needs before it decides WHICH of those packages
 * the host says it loaded. Everything else (the installed copy, the source
 * directory) is deliberately unreadable: the question under test is "does
 * this plugin appear in the answer at all", not "what does its evidence say".
 *
 * @param {object} dependencies the profile's dependencies
 * @returns {object} something `lib/apply.js` can read
 */
function fakeProfileFs(dependencies) {
  const manifestPath = path.join(PROFILE_DIR, 'package.json')
  const manifest = JSON.stringify({ dependencies })
  return {
    readFileSync(file) {
      if (file === manifestPath) return manifest
      throw new Error('ENOENT: ' + file)
    },
    statSync() {
      throw new Error('ENOENT')
    },
    readdirSync() {
      throw new Error('ENOENT')
    },
    realpathSync(target) {
      return target
    },
  }
}

/**
 * The plugins the host says it loaded, seen through `inspectPluginInstalls`.
 *
 * @param {string[]} labels the loader labels the host reported
 * @param {object} dependencies the profile's dependencies
 * @returns {string[]} the names of the packages the host was asked about
 */
function inspectedNames(labels, dependencies) {
  const result = inspectPluginInstalls({
    profileDir: PROFILE_DIR,
    labels,
    sinceMs: 0,
    fsLike: fakeProfileFs(dependencies),
  })
  assert.equal(result.ok, true, 'the inspection itself must work')
  return result.plugins.map((record) => record.name)
}

test('entryMatchesName: a bundle label names its package', () => {
  assert.equal(entryMatchesName({ label: 'include:dsh-autorestart' }, 'dsh-autorestart'), true)
})

test('entryMatchesName: the bare label still names its package', () => {
  assert.equal(entryMatchesName({ label: 'dsh-autorestart' }, 'dsh-autorestart'), true)
})

test('entryMatchesName: a bundle label names the scoped spelling', () => {
  assert.equal(entryMatchesName({ label: 'include:dsh-autorestart' }, '@scope/dsh-autorestart'), true)
})

test('entryMatchesName: a bundle label does not name another package', () => {
  assert.equal(entryMatchesName({ label: 'include:foo' }, 'bar'), false)
})

test('inspectPluginInstalls: a bundle label puts the package in the answer', () => {
  const names = inspectedNames(
    ['include:dsh-autorestart'],
    { 'dsh-autorestart': 'link:../src/dsh-autorestart' },
  )
  assert.deepEqual(names, ['dsh-autorestart'])
})

test('inspectPluginInstalls: the bare label still puts the package in the answer', () => {
  const names = inspectedNames(
    ['dsh-autorestart'],
    { 'dsh-autorestart': 'link:../src/dsh-autorestart' },
  )
  assert.deepEqual(names, ['dsh-autorestart'])
})

test('inspectPluginInstalls: a bundle label names the scoped package', () => {
  const names = inspectedNames(
    ['include:dsh-autorestart'],
    { '@scope/dsh-autorestart': 'link:../src/dsh-autorestart' },
  )
  assert.deepEqual(names, ['@scope/dsh-autorestart'])
})

test('inspectPluginInstalls: a bundle label does not pull in another package', () => {
  const names = inspectedNames(
    ['include:foo'],
    { bar: 'link:../src/bar' },
  )
  assert.deepEqual(names, [])
})

test('stalePlugins: a bundle plugin running the old code is queued for a restart', () => {
  const stale = stalePlugins({
    snapshot: new Map([
      ['plugin-1', { uid: 7, label: 'include:dsh-autorestart' }],
    ]),
    state: { 'plugin-1': { uid: 7, at: 1000 } },
    changed: new Map([['dsh-autorestart', 2000]]),
  })
  assert.deepEqual(stale, ['dsh-autorestart'])
})

test('stalePlugins: a bundle label does not queue another package', () => {
  const stale = stalePlugins({
    snapshot: new Map([
      ['plugin-1', { uid: 7, label: 'include:foo' }],
    ]),
    state: { 'plugin-1': { uid: 7, at: 1000 } },
    changed: new Map([['bar', 2000]]),
  })
  assert.deepEqual(stale, [])
})

test('only the include: prefix is unwrapped - link: keeps its old meaning', () => {
  assert.equal(entryMatchesName({ label: 'link:dsh-autorestart' }, 'dsh-autorestart'), false)
  const names = inspectedNames(
    ['link:dsh-autorestart'],
    { 'dsh-autorestart': 'link:../src/dsh-autorestart' },
  )
  assert.deepEqual(names, [])
})

test('a label that is nothing but the prefix names nothing', () => {
  assert.equal(entryMatchesName({ label: 'include:' }, 'dsh-autorestart'), false)
  assert.equal(entryMatchesName({ label: 'include:' }, ''), false)
})

test('an entry without a label names nothing', () => {
  assert.equal(entryMatchesName({}, 'dsh-autorestart'), false)
  assert.equal(entryMatchesName(null, 'dsh-autorestart'), false)
  assert.equal(entryMatchesName({ label: 42 }, 'dsh-autorestart'), false)
})

test('a name that is not a string names nothing', () => {
  assert.equal(entryMatchesName({ label: 'include:dsh-autorestart' }, ''), false)
  assert.equal(entryMatchesName({ label: 'include:dsh-autorestart' }, null), false)
  assert.equal(entryMatchesName({ label: 'include:dsh-autorestart' }, undefined), false)
})
