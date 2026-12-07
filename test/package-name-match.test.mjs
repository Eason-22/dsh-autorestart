/**
 * THE PACKAGE, NOT THE LABEL — the host says which package it loaded.
 *
 * THE HOST NAMES A PLUGIN IT LOADED FROM A PROFILE BUNDLE `include:<line id>`,
 * and that line id is whatever the bundle author wrote in the configuration:
 *
 *     - id: dsh-autorestart   name: dsh-autorestart   -> the id IS the package
 *     - id: agent-teams       name: dsh-agent-teams   -> the id is NOT
 *
 * So a label can never be compared against a package name: `include:agent-teams`
 * says nothing about `dsh-agent-teams`, and a plugin that was really loaded
 * stays invisible - silently, without an error. TWO DECISIONS IN
 * `lib/apply.js` depend on that comparison:
 *
 *   - `entryMatchesName(entry, name)` — "is this running plugin the one whose
 *     files changed?" It drives `stalePlugins`, which is what turns a reload
 *     that did not take effect into a queued restart.
 *   - `labelMatches(known, name)` — "does the host say it loaded this package?"
 *     It drives `inspectPluginInstalls`, which notices that `package.json` was
 *     written under this process (so the change needs a NEW PROCESS).
 *
 * THE FACTS THEY USE NOW, IN THE ORDER THEY ARE BELIEVED:
 *
 *   1. THE DISK - the `name` in the package's own `package.json`.
 *   2. THE HOST'S OWN WORD - the module the host loaded (`dsh-agent-teams`).
 *   3. THE LABEL - the degraded way, kept for a host that said nothing else.
 *
 * FOUR BEHAVIOURS ARE PINNED HERE:
 *
 *   1. THE LINE ID EQUALS THE PACKAGE NAME   - `include:dsh-autorestart`
 *      names `dsh-autorestart`.
 *   2. THE LINE ID IS NOT THE PACKAGE NAME  - `include:agent-teams` names
 *      `dsh-agent-teams`. THIS IS THE BUG.
 *   3. A package.json THAT CANNOT BE READ    - the decision degrades to the
 *      host's own word; it never throws.
 *   4. `include:foo` NAMES `bar`             - the fix is not a wildcard.
 *
 * ESM only, Node builtins only. The fake file system below is a plain object:
 * nothing here touches a real machine.
 */

import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'

import {
  entryMatchesName,
  inspectPluginInstalls,
  packageNameOfEntry,
  stalePlugins,
} from '../lib/apply.js'

/** The profile directory the fake file system pretends to be. */
const PROFILE_DIR = '/profile'

/** Where a local plugin lives on disk in the fake file system. */
const PLUGIN_DIR = '/plugins/dsh-agent-teams'

/**
 * A FAKE FILE SYSTEM WITH THE FACTS A PROFILE HAS.
 *
 * `reads` counts the reads of every file, so the test can prove that one
 * package is read ONCE and not once per question.
 *
 * @param {{ dependencies?: object, withPluginManifest?: boolean }} [options]
 * @returns {object} something `lib/apply.js` can read
 */
function fakeFs(options = {}) {
  const dependencies = options.dependencies === undefined ? {} : options.dependencies
  const files = new Map()
  files.set(path.join(PROFILE_DIR, 'package.json'), JSON.stringify({ dependencies }))
  if (options.withPluginManifest !== false) {
    files.set(path.join(PLUGIN_DIR, 'package.json'), JSON.stringify({ name: 'dsh-agent-teams' }))
  }
  const fsLike = {
    reads: 0,
    readFileSync(file) {
      fsLike.reads += 1
      const text = files.get(file)
      if (text === undefined) throw new Error('ENOENT: ' + file)
      return text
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
  return fsLike
}

/** A loader entry the way the real host spells it. */
function entryOf(lineId, packageName) {
  return { uid: 7, label: `include:${lineId}`, spec: packageName }
}

test('the line id equals the package name: the plugin is recognized', () => {
  const entry = entryOf('dsh-autorestart', 'dsh-autorestart')
  assert.equal(entryMatchesName(entry, 'dsh-autorestart'), true)
})

test('the line id is NOT the package name: the plugin is still recognized', () => {
  const entry = entryOf('agent-teams', 'dsh-agent-teams')
  assert.equal(entryMatchesName(entry, 'dsh-agent-teams'), true)
})

test('the package name comes from the disk when the host gave a file', () => {
  const fsLike = fakeFs()
  const entry = { label: 'include:agent-teams', file: path.join(PLUGIN_DIR, 'index.js') }
  assert.equal(packageNameOfEntry(entry, { fsLike }), 'dsh-agent-teams')
  assert.equal(entryMatchesName(entry, 'dsh-agent-teams', { fsLike }), true)
})

test('a package.json that cannot be read degrades to the host word', () => {
  const fsLike = fakeFs({ withPluginManifest: false })
  const entry = { label: 'include:agent-teams', spec: 'dsh-agent-teams', file: path.join(PLUGIN_DIR, 'index.js') }
  assert.equal(packageNameOfEntry(entry, { profileDir: PROFILE_DIR, fsLike }), 'dsh-agent-teams')
  assert.equal(entryMatchesName(entry, 'dsh-agent-teams', { profileDir: PROFILE_DIR, fsLike }), true)
})

test('an entry the host said nothing about names nothing', () => {
  const fsLike = fakeFs({ withPluginManifest: false })
  const entry = { label: 'include:agent-teams', file: path.join(PLUGIN_DIR, 'index.js') }
  assert.equal(packageNameOfEntry(entry, { profileDir: PROFILE_DIR, fsLike }), '')
  assert.equal(entryMatchesName(entry, 'dsh-agent-teams', { profileDir: PROFILE_DIR, fsLike }), false)
})

test('a bundle label does not name another package', () => {
  const entry = entryOf('foo', 'foo')
  assert.equal(entryMatchesName(entry, 'bar'), false)
})

test('a scoped package is named by both of its spellings', () => {
  const entry = { label: 'include:team', spec: '@scope/dsh-agent-team' }
  assert.equal(entryMatchesName(entry, '@scope/dsh-agent-team'), true)
  assert.equal(entryMatchesName(entry, 'dsh-agent-team'), true)
  assert.equal(entryMatchesName(entry, 'dsh-agent-teams'), false)
})

test('one package is read from the disk once, not once per question', () => {
  const fsLike = fakeFs()
  const entry = { label: 'include:agent-teams', file: path.join(PLUGIN_DIR, 'index.js') }
  assert.equal(packageNameOfEntry(entry, { fsLike }), 'dsh-agent-teams')
  const after = fsLike.reads
  assert.equal(packageNameOfEntry(entry, { fsLike }), 'dsh-agent-teams')
  assert.equal(fsLike.reads, after, 'the second question must not read the disk again')
})

test('inspectPluginInstalls: the package is in the answer even when the line id differs', () => {
  const result = inspectPluginInstalls({
    profileDir: PROFILE_DIR,
    entries: new Map([['include:agent-teams', entryOf('agent-teams', 'dsh-agent-teams')]]),
    sinceMs: 0,
    fsLike: fakeFs({ dependencies: { 'dsh-agent-teams': 'link:/plugins/dsh-agent-teams' } }),
  })
  assert.equal(result.ok, true)
  assert.deepEqual(result.plugins.map((record) => record.name), ['dsh-agent-teams'])
})

test('inspectPluginInstalls: the line id equals the package name - still in the answer', () => {
  const result = inspectPluginInstalls({
    profileDir: PROFILE_DIR,
    entries: new Map([['include:dsh-autorestart', entryOf('dsh-autorestart', 'dsh-autorestart')]]),
    sinceMs: 0,
    fsLike: fakeFs({ dependencies: { 'dsh-autorestart': 'link:/plugins/dsh-autorestart' } }),
  })
  assert.deepEqual(result.plugins.map((record) => record.name), ['dsh-autorestart'])
})

test('inspectPluginInstalls: a bundle label does not pull in another package', () => {
  const result = inspectPluginInstalls({
    profileDir: PROFILE_DIR,
    entries: new Map([['include:foo', entryOf('foo', 'foo')]]),
    sinceMs: 0,
    fsLike: fakeFs({ dependencies: { bar: 'link:/plugins/bar' } }),
  })
  assert.deepEqual(result.plugins.map((record) => record.name), [])
})

test('stalePlugins: a plugin whose line id differs is queued for a restart', () => {
  const stale = stalePlugins({
    snapshot: new Map([
      ['include:agent-teams', entryOf('agent-teams', 'dsh-agent-teams')],
    ]),
    state: { 'include:agent-teams': { uid: 7, at: 1000 } },
    changed: new Map([['dsh-agent-teams', 2000]]),
  })
  assert.deepEqual(stale, ['dsh-agent-teams'])
})

test('stalePlugins: a bundle label does not queue another package', () => {
  const stale = stalePlugins({
    snapshot: new Map([
      ['include:foo', entryOf('foo', 'foo')],
    ]),
    state: { 'include:foo': { uid: 7, at: 1000 } },
    changed: new Map([['bar', 2000]]),
  })
  assert.deepEqual(stale, [])
})

/**
 * A fake file system whose ONLY manifest is the one in the directory the
 * process runs in (`package.json` with nothing in front of it) - the package
 * that runs the suite. Walking up from a path that is not absolute on this
 * platform used to end exactly here, and named THAT package.
 */
function fakeFsWithOnlyTheSuiteItself() {
  const files = new Map([['package.json', JSON.stringify({ name: 'the-suite-itself' })]])
  const fsLike = {
    reads: 0,
    readFileSync(file) {
      fsLike.reads += 1
      const text = files.get(file)
      if (text === undefined) throw new Error('ENOENT: ' + file)
      return text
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
  return fsLike
}

/**
 * THE BOUNDARY (2026-12-07). `C:/plugins/dsh-alpha/index.js` is absolute on
 * Windows and NOT absolute on POSIX. On POSIX the walk used to go
 * `C:/plugins/dsh-alpha` -> `C:/plugins` -> `C:` -> `.` and read the manifest
 * of whatever directory the process runs in: the suite named ITSELF as the
 * plugin that was swapped. Five tests were red on Linux and green on Windows
 * because of it. A path that is not absolute on this platform reads nothing
 * from the disk; the host's own word is the answer.
 */
test('a file path that is not absolute on this platform never names the package that runs the suite', () => {
  const fsLike = fakeFsWithOnlyTheSuiteItself()
  const entry = { label: 'include:alpha', spec: 'dsh-alpha', file: 'C:/plugins/dsh-alpha/index.js' }

  assert.equal(packageNameOfEntry(entry, { fsLike }), 'dsh-alpha', 'the host word is the answer')
  assert.equal(entryMatchesName(entry, 'dsh-alpha', { fsLike }), true)
  assert.equal(
    entryMatchesName(entry, 'the-suite-itself', { fsLike }),
    false,
    'the package that runs the suite is never named by another plugin',
  )
  if (!path.isAbsolute(entry.file)) {
    assert.equal(fsLike.reads, 0, 'a path that is not absolute must not read the disk at all')
  }
})
