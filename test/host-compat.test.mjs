/**
 * HOST COMPATIBILITY (C-HOST, 2026-12-26): ONE 1.2.7 FOR 0.3 AND 0.4.0-alpha.1/2.
 *
 * Three things had to move between the host generations:
 *
 *   1. TIMER: the host's timer service key moved from `'timer'` (0.3) to
 *      `'std:timer'` (0.4.0-alpha.2+). `inject` is a hard dependency, so the
 *      plugin injects NEITHER key and owns its timers (lib/plugin-timer.js):
 *      a host helper that is a function is used as before; a cordis accessor
 *      that throws ("without inject") falls back to plugin-local unref'ed
 *      timers owned by ONE ctx.effect; undefined/null fails loudly.
 *   2. WORKSPACE STORAGE: v2 rows carry `path`; v3 rows carry
 *      `defaultEnvironmentId` → `tables.environments[id].resources`, first
 *      `kind:'dir'` with a non-empty string path. Bad rows are skipped.
 *   3. ENGINES: the exact semver range accepts current 0.3 and the two
 *      validated 0.4.0 alphas, and nothing newer/unvalidated.
 *
 * Nothing here starts a host, spawns a process other than the node test runner
 * for the deliberate-break checks, executes a shutdown command or writes to
 * ~/.dsh production state. Scratch directories live under
 * ~/.dsh-scratch/test-runs/dsh-autorestart/hc-<pid>-* and are removed again.
 *
 * ENV OVERRIDES exist ONLY for the deliberate-break ("故意改坏必红") checks:
 * a mutated COPY of a module in a scratch directory is loaded by a child test
 * process; the working tree is never modified.
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const TEST_FILE = fileURLToPath(import.meta.url)
const PLUGIN_DIR = path.resolve(path.dirname(TEST_FILE), '..')
const INDEX_PATH = path.join(PLUGIN_DIR, 'index.js')
const PACKAGE_PATH = path.join(PLUGIN_DIR, 'package.json')
const REAL_PLUGIN_TIMER = path.join(PLUGIN_DIR, 'lib', 'plugin-timer.js')
const REAL_RECOVERY = path.join(PLUGIN_DIR, 'lib', 'agent-teams-recovery.js')

/** The module under test (the mutation check may point these at a scratch copy). */
const PLUGIN_TIMER_PATH = process.env.DSH_AUTORESTART_PLUGIN_TIMER
  ? path.resolve(process.env.DSH_AUTORESTART_PLUGIN_TIMER)
  : REAL_PLUGIN_TIMER
const RECOVERY_PATH = process.env.DSH_AUTORESTART_RECOVERY
  ? path.resolve(process.env.DSH_AUTORESTART_RECOVERY)
  : REAL_RECOVERY

assert.equal(path.basename(PLUGIN_TIMER_PATH), 'plugin-timer.js', 'the timer module must be lib/plugin-timer.js')
assert.equal(path.basename(RECOVERY_PATH), 'agent-teams-recovery.js')

const { createPluginTimer } = await import(pathToFileURL(PLUGIN_TIMER_PATH).href)
const { registeredWorkspaceDirs } = await import(pathToFileURL(RECOVERY_PATH).href)

/* ------------------------------------------------------------------ *
 * Scratch directories (AGENTS §15): only ~/.dsh-scratch, always removed.
 * ------------------------------------------------------------------ */

const RUN_PREFIX = `hc-${process.pid}-`
const scratchRoot = path.join(os.homedir(), '.dsh-scratch', 'test-runs', 'dsh-autorestart')

function scratchDir(t) {
  fs.mkdirSync(scratchRoot, { recursive: true })
  const dir = fs.mkdtempSync(path.join(scratchRoot, RUN_PREFIX))
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch { /* the leftover check below will report it */ }
  })
  return dir
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(check, timeoutMs = 1000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (check()) return true
    await delay(2)
  }
  return check()
}

/* ------------------------------------------------------------------ *
 * 1. TIMER ADAPTER — the three states and the cleanup.
 * ------------------------------------------------------------------ */

/** A cordis-like context that does NOT admit the timer service (reading throws). */
function cordisWithoutTimer() {
  const disposers = []
  let effectCalls = 0
  const ctx = {
    effect(fn) {
      effectCalls += 1
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
      return () => {
        if (typeof dispose === 'function') dispose()
      }
    },
  }
  Object.defineProperty(ctx, 'interval', {
    enumerable: true,
    get() {
      throw new Error('cannot get property interval without inject')
    },
  })
  Object.defineProperty(ctx, 'timeout', {
    enumerable: true,
    get() {
      throw new Error('cannot get property timeout without inject')
    },
  })
  return {
    ctx,
    get effectCalls() {
      return effectCalls
    },
    dispose() {
      for (const dispose of disposers.splice(0)) dispose()
    },
  }
}

test('timer host helpers: a function ctx.interval/ctx.timeout is used directly, as before', () => {
  const calls = []
  const ctx = {
    name: 'fake-host-ctx',
    interval(fn, ms) {
      calls.push({ kind: 'interval', self: this, fn, ms })
      return () => calls.push({ kind: 'dispose-interval' })
    },
    timeout(fn, ms) {
      calls.push({ kind: 'timeout', self: this, fn, ms })
      return () => calls.push({ kind: 'dispose-timeout' })
    },
    effect() {
      calls.push({ kind: 'effect' })
    },
  }
  const timer = createPluginTimer(ctx)
  const fn = () => {}
  const stopInterval = timer.interval(fn, 123)
  const stopTimeout = timer.timeout(fn, 456)

  assert.equal(calls.length, 2, 'both calls went to the host helpers')
  assert.deepEqual(
    { kind: calls[0].kind, self: calls[0].self, fn: calls[0].fn, ms: calls[0].ms },
    { kind: 'interval', self: ctx, fn, ms: 123 },
  )
  assert.deepEqual(
    { kind: calls[1].kind, self: calls[1].self, fn: calls[1].fn, ms: calls[1].ms },
    { kind: 'timeout', self: ctx, fn, ms: 456 },
  )
  assert.equal(calls.some((entry) => entry.kind === 'effect'), false, 'no local registry is installed when the host helper works')
  assert.equal(typeof stopInterval, 'function')
  assert.equal(typeof stopTimeout, 'function')
  stopInterval()
  stopTimeout()
  assert.deepEqual(calls.slice(2), [{ kind: 'dispose-interval' }, { kind: 'dispose-timeout' }])
})

test('timer local fallback: a throwing accessor uses plugin-local interval and timeout that really fire', async (t) => {
  const host = cordisWithoutTimer()
  const timer = createPluginTimer(host.ctx)

  let ticks = 0
  const stopInterval = timer.interval(() => {
    ticks += 1
  }, 5)
  t.after(() => stopInterval())
  assert.ok(await waitFor(() => ticks >= 3, 1000), `the local interval ticked (ticks=${ticks})`)

  const stop = stopInterval()
  void stop
  await delay(10)
  const frozen = ticks
  await delay(40)
  assert.equal(ticks, frozen, 'the dispose returned by interval stops further ticks')
  assert.equal(host.effectCalls, 1, 'all plugin-local timers are owned by ONE ctx.effect')

  let fired = 0
  timer.timeout(() => {
    fired += 1
  }, 10)
  assert.ok(await waitFor(() => fired >= 1, 1000), 'the local timeout fired')
  await delay(30)
  assert.equal(fired, 1, 'a timeout fires exactly once')
})

test('timer local handles: every one is unref\'ed, individually disposable, and cleared together on unload', () => {
  const saved = {
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
  }
  const made = []
  globalThis.setInterval = (fn, ms) => {
    const handle = { kind: 'interval', fn, ms, cleared: 0, unrefCalls: 0, unref() { this.unrefCalls += 1; return this } }
    made.push(handle)
    return handle
  }
  globalThis.clearInterval = (handle) => {
    if (handle && typeof handle === 'object') handle.cleared += 1
  }
  globalThis.setTimeout = (fn, ms) => {
    const handle = { kind: 'timeout', fn, ms, cleared: 0, unrefCalls: 0, unref() { this.unrefCalls += 1; return this } }
    made.push(handle)
    return handle
  }
  globalThis.clearTimeout = (handle) => {
    if (handle && typeof handle === 'object') handle.cleared += 1
  }
  try {
    const host = cordisWithoutTimer()
    const timer = createPluginTimer(host.ctx)
    const stopInterval = timer.interval(() => {}, 100)
    const stopTimeout = timer.timeout(() => {}, 50)

    assert.equal(made.length, 2, 'both local handles were created through the global timers')
    assert.deepEqual(made.map((handle) => handle.kind), ['interval', 'timeout'])
    assert.deepEqual(made.map((handle) => handle.unrefCalls), [1, 1], 'every local handle is unref\'ed (never blocks process exit)')
    assert.equal(host.effectCalls, 1, 'the first fallback timer installs ONE ctx.effect')

    stopInterval()
    assert.equal(made[0].cleared, 1)
    stopInterval()
    assert.equal(made[0].cleared, 1, 'the returned dispose is idempotent')
    assert.equal(made[1].cleared, 0, 'disposing one timer does not touch the other')

    stopTimeout()
    assert.equal(made[1].cleared, 1)

    // New timers reuse the SAME single effect, and unloading the plugin clears
    // every one of them — the deliberate-break check removes this cleanup.
    timer.interval(() => {}, 100)
    timer.timeout(() => {}, 50)
    assert.equal(made.length, 4)
    assert.equal(host.effectCalls, 1, 'still exactly one ctx.effect for the whole plugin instance')
    host.dispose()
    assert.equal(made[2].cleared, 1, 'unload cleared the pending interval')
    assert.equal(made[3].cleared, 1, 'unload cleared the pending timeout')

    // Once disposed, the adapter creates nothing new.
    timer.interval(() => {}, 100)
    timer.timeout(() => {}, 50)
    assert.equal(made.length, 4, 'no timer is created after the plugin was disposed')
  } finally {
    globalThis.setInterval = saved.setInterval
    globalThis.clearInterval = saved.clearInterval
    globalThis.setTimeout = saved.setTimeout
    globalThis.clearTimeout = saved.clearTimeout
  }
})

test('timer unload: the plugin effect disposer stops real local ticks and cancels a pending timeout', async () => {
  const host = cordisWithoutTimer()
  const timer = createPluginTimer(host.ctx)
  let ticks = 0
  let lateTimeout = 0
  timer.interval(() => {
    ticks += 1
  }, 4)
  timer.timeout(() => {
    lateTimeout += 1
  }, 200)
  assert.ok(await waitFor(() => ticks >= 2, 1000), `the interval ticked before unload (ticks=${ticks})`)
  const before = ticks
  host.dispose()
  await delay(260)
  assert.equal(ticks, before, 'no tick happens after the plugin was unloaded')
  assert.equal(lateTimeout, 0, 'a timeout still pending at unload never fires')
})

test('timer missing capability: undefined/null ctx.interval or ctx.timeout throws loudly, never silently degrades', () => {
  let effects = 0
  const ctx = {
    interval: undefined,
    timeout: undefined,
    effect() {
      effects += 1
    },
  }
  const timer = createPluginTimer(ctx)
  assert.throws(
    () => timer.interval(() => {}, 10),
    (error) => /ctx\.interval/.test(error.message)
      && /not available/.test(error.message)
      && /undefined/.test(error.message),
    'undefined ctx.interval produces a clear error naming the capability',
  )
  assert.throws(
    () => timer.timeout(() => {}, 10),
    (error) => /ctx\.timeout/.test(error.message)
      && /not available/.test(error.message)
      && /undefined/.test(error.message),
  )
  assert.equal(effects, 0, 'no local effect was installed for a missing capability')

  const nullCtx = {
    interval: null,
    timeout: null,
    effect() {
      effects += 1
    },
  }
  assert.throws(
    () => createPluginTimer(nullCtx).timeout(() => {}, 10),
    /ctx\.timeout.*not available.*null/,
  )
  assert.equal(effects, 0)

  const weird = {
    interval: 42,
    timeout: 42,
    effect() {
      effects += 1
    },
  }
  assert.throws(() => createPluginTimer(weird).interval(() => {}, 10), /ctx\.interval is not a function/)
  assert.equal(effects, 0)
})

test('timer mixed fake context: interval works as a host helper while an undefined timeout still fails loudly', () => {
  const calls = []
  const ctx = {
    interval(fn, ms) {
      calls.push(ms)
      return () => {}
    },
    timeout: undefined,
    effect() {
      throw new Error('the local registry must not be needed for the host helper')
    },
  }
  const timer = createPluginTimer(ctx)
  timer.interval(() => {}, 77)
  assert.deepEqual(calls, [77])
  assert.throws(() => timer.timeout(() => {}, 10), /ctx\.timeout.*not available/)
})

/* ------------------------------------------------------------------ *
 * 2. INDEX SOURCE LOCKS — no host timer key is injected, no direct ctx timer.
 * ------------------------------------------------------------------ */

const indexSource = fs.readFileSync(INDEX_PATH, 'utf8')

test('index inject: exactly agents/goals/tools/sessionController — neither timer key', () => {
  const match = /export const inject = (\[[^\]]*\])/.exec(indexSource)
  assert.ok(match, 'index.js declares `export const inject = [...]`')
  const injected = Function(`"use strict"; return (${match[1]})`)()
  assert.deepEqual(injected, ['agents', 'goals', 'tools', 'sessionController'])
  assert.equal(injected.includes('timer'), false, "the 0.3 key 'timer' must not be injected")
  assert.equal(injected.includes('std:timer'), false, "the alpha key 'std:timer' must not be injected")
})

test('index timers: no direct ctx.interval( / ctx.timeout( call remains; all six sites go through the adapter', () => {
  assert.equal(indexSource.includes('ctx.interval('), false, 'index.js must not call ctx.interval( directly')
  assert.equal(indexSource.includes('ctx.timeout('), false, 'index.js must not call ctx.timeout( directly')
  assert.equal(/ctx\.get\(\s*['"]std:timer['"]\s*\)/.test(indexSource), false, 'never reach into the host timer service via ctx.get(\'std:timer\')')
  assert.equal(/ctx\.get\(\s*['"]timer['"]\s*\)/.test(indexSource), false, 'never reach into the host timer service via ctx.get(\'timer\')')
  assert.ok(indexSource.includes("import { createPluginTimer } from './lib/plugin-timer.js'"), 'the plugin-owned adapter is imported')
  assert.ok(indexSource.includes('const timer = createPluginTimer(ctx)'), 'apply builds one adapter per plugin instance')
  // Six old call sites: pollTimer, gate recovery timeout, restart busy watch,
  // sleep controller interval, webserver retry interval, boot recovery timeout.
  assert.equal((indexSource.match(/timer\.interval\(/g) || []).length, 4, 'four interval sites use the adapter')
  assert.equal((indexSource.match(/timer\.timeout\(/g) || []).length, 2, 'two timeout sites use the adapter')
})

/* ------------------------------------------------------------------ *
 * 3. WORKSPACE STORAGE — v2 row.path and v3 defaultEnvironmentId → resources.
 * ------------------------------------------------------------------ */

function registryFile(t, value) {
  const dir = scratchDir(t)
  const file = path.join(dir, 'workspace.json')
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value), 'utf8')
  return file
}

test('workspace v2: the current object-map shape still reads row.path in its original order', (t) => {
  const unc = '\\\\wsl.localhost\\Ubuntu\\home\\me\\project'
  const file = registryFile(t, {
    version: 2,
    tables: {
      workspaces: {
        'ws-1': { title: 'project', path: unc, sessionIds: [], createdAt: 1, updatedAt: 2 },
        'ws-2': { title: 'local', path: '  C:\\nowhere\\local-proj  ' },
        'ws-3': { title: 'dup', path: unc },
        'ws-4': { title: 'no path' },
      },
      environments: {
        'env-1': { resources: [{ kind: 'dir', path: 'C:\\must-not-be-used' }] },
      },
    },
  })
  assert.deepEqual(registeredWorkspaceDirs(file), [unc, 'C:\\nowhere\\local-proj'])
})

test('workspace v3: defaultEnvironmentId resolves the first directory resource', (t) => {
  const file = registryFile(t, {
    tables: {
      workspaces: {
        'ws-v3': { title: 'alpha workspace', defaultEnvironmentId: 'env-1', sessionIds: [] },
      },
      environments: {
        'env-1': {
          id: 'env-1',
          resources: [
            { kind: 'file', path: 'C:\\not\\a\\directory.txt' },
            { kind: 'dir', path: '  C:\\projects\\alpha  ' },
            { kind: 'dir', path: 'C:\\projects\\second' },
          ],
        },
      },
    },
  })
  assert.deepEqual(registeredWorkspaceDirs(file), ['C:\\projects\\alpha'])
})

test('workspace v3 resource order: files and bad dir paths are skipped; the first valid dir wins', (t) => {
  const file = registryFile(t, {
    tables: {
      workspaces: [{ defaultEnvironmentId: 'env-1' }],
      environments: {
        'env-1': {
          resources: [
            { kind: 'file', path: 'C:\\projects\\file-first' },
            { kind: 'other', path: 'C:\\projects\\other-kind' },
            { kind: 'dir', path: 42 },
            { kind: 'dir', path: null },
            { kind: 'dir', path: '   ' },
            { kind: 'dir', path: '  C:\\projects\\chosen  ' },
            { kind: 'dir', path: 'C:\\projects\\later' },
          ],
        },
      },
    },
  })
  assert.deepEqual(registeredWorkspaceDirs(file), ['C:\\projects\\chosen'])
})

test('workspace v2 wins over v3 when a row carries both', (t) => {
  const file = registryFile(t, {
    tables: {
      workspaces: [{ path: '  C:\\projects\\v2-wins  ', defaultEnvironmentId: 'env-1' }],
      environments: {
        'env-1': { resources: [{ kind: 'dir', path: 'C:\\projects\\v3-loses' }] },
      },
    },
  })
  assert.deepEqual(registeredWorkspaceDirs(file), ['C:\\projects\\v2-wins'])
})

test('workspace mixed rows: v2 and v3 keep the original row order and are de-duplicated', (t) => {
  const file = registryFile(t, {
    tables: {
      workspaces: [
        { title: 'legacy first', path: 'C:\\projects\\legacy' },
        { defaultEnvironmentId: 'env-x' },
        { path: 'C:\\projects\\legacy' },
        { defaultEnvironmentId: 'env-y' },
      ],
      environments: {
        'env-x': { resources: [{ kind: 'file', path: 'ignored' }, { kind: 'dir', path: 'C:\\projects\\v3-x' }] },
        'env-y': { resources: [{ kind: 'dir', path: 'C:\\projects\\v3-y' }] },
      },
    },
  })
  assert.deepEqual(registeredWorkspaceDirs(file), ['C:\\projects\\legacy', 'C:\\projects\\v3-x', 'C:\\projects\\v3-y'])
})

test('workspace tables: workspaces and environments each read as an object map or an array', (t) => {
  // workspaces ARRAY + environments OBJECT MAP
  const arrayRows = registryFile(t, {
    tables: {
      workspaces: [
        { path: 'D:\\array\\legacy' },
        { defaultEnvironmentId: 'env-map' },
      ],
      environments: {
        'env-map': { resources: [{ kind: 'dir', path: 'D:\\array\\v3' }] },
      },
    },
  })
  assert.deepEqual(registeredWorkspaceDirs(arrayRows), ['D:\\array\\legacy', 'D:\\array\\v3'])

  // workspaces OBJECT MAP + environments ARRAY (matched by id)
  const arrayEnvironments = registryFile(t, {
    tables: {
      workspaces: {
        a: { path: 'E:\\map\\legacy' },
        b: { defaultEnvironmentId: 'env-array' },
      },
      environments: [
        { id: 'other', resources: [{ kind: 'dir', path: 'E:\\map\\wrong' }] },
        { id: 'env-array', resources: [{ kind: 'dir', path: 'E:\\map\\from-array' }] },
      ],
    },
  })
  assert.deepEqual(registeredWorkspaceDirs(arrayEnvironments), ['E:\\map\\legacy', 'E:\\map\\from-array'])

  // both ARRAYS
  const bothArrays = registryFile(t, {
    tables: {
      workspaces: [{ defaultEnvironmentId: 'env-both' }],
      environments: [{ id: 'env-both', resources: [{ kind: 'dir', path: 'F:\\both-arrays' }] }],
    },
  })
  assert.deepEqual(registeredWorkspaceDirs(bothArrays), ['F:\\both-arrays'])
})

test('workspace bad values: every malformed row is skipped without throwing and other rows survive', (t) => {
  // (1) tables.environments missing: the env row is skipped, the v2 row survives.
  const noEnvironments = registryFile(t, {
    tables: {
      workspaces: [
        { defaultEnvironmentId: 'env-1' },
        { path: '  C:\\projects\\good-v2-no-env  ' },
        { defaultEnvironmentId: 42 },
      ],
    },
  })
  assert.deepEqual(registeredWorkspaceDirs(noEnvironments), ['C:\\projects\\good-v2-no-env'])

  // (2) the id is not in the table; (3) resources is not an array;
  // (4) no kind:'dir' entry; (5) a dir with a non-string path;
  // (6) rows that are not objects at all.
  const malformed = registryFile(t, {
    tables: {
      workspaces: [
        null,
        'not-an-object',
        42,
        [1, 2, 3],
        { defaultEnvironmentId: 'missing-id' },
        { defaultEnvironmentId: 'empty-resources' },
        { defaultEnvironmentId: 'non-array-resources' },
        { defaultEnvironmentId: 'no-dir' },
        { defaultEnvironmentId: 'bad-path' },
        { defaultEnvironmentId: '' },
        { defaultEnvironmentId: '   ' },
        { defaultEnvironmentId: 'good-env' },
        { path: '  C:\\projects\\good-v2  ' },
        { path: 123 },
      ],
      environments: {
        'empty-resources': { resources: [] },
        'non-array-resources': { resources: { kind: 'dir', path: 'C:\\projects\\object-not-array' } },
        'no-dir': { resources: [{ kind: 'file', path: 'C:\\projects\\only-file' }, { kind: 'other', path: 'C:\\projects\\other' }] },
        'bad-path': { resources: [{ kind: 'dir', path: 7 }, { kind: 'dir', path: null }, { kind: 'dir' }] },
      },
    },
  })
  // The valid v3 environment is deliberately added as a separate table below;
  // here "good-env" is absent too, so only the v2 row survives.
  assert.deepEqual(registeredWorkspaceDirs(malformed), ['C:\\projects\\good-v2'])

  const withGoodV3 = registryFile(t, {
    tables: {
      workspaces: [
        null,
        { defaultEnvironmentId: 'non-array-resources' },
        { defaultEnvironmentId: 'no-dir' },
        { defaultEnvironmentId: 'bad-path' },
        { defaultEnvironmentId: 'good-env' },
      ],
      environments: {
        'non-array-resources': { resources: 'nope' },
        'no-dir': { resources: [{ kind: 'file', path: 'C:\\ignored' }] },
        'bad-path': { resources: [{ kind: 'dir', path: {} }] },
        'good-env': { resources: [{ kind: 'file', path: 'C:\\ignored-too' }, { kind: 'dir', path: '  C:\\projects\\good-v3  ' }] },
      },
    },
  })
  assert.deepEqual(registeredWorkspaceDirs(withGoodV3), ['C:\\projects\\good-v3'])

  // Bad JSON and empty/odd documents simply yield no directories.
  assert.deepEqual(registeredWorkspaceDirs(registryFile(t, '{"tables":')), [])
  assert.deepEqual(registeredWorkspaceDirs(registryFile(t, { tables: { workspaces: null } })), [])
  assert.deepEqual(registeredWorkspaceDirs(registryFile(t, { tables: { workspaces: [] } })), [])
})

/* ------------------------------------------------------------------ *
 * 4. ENGINES — the exact range, version 1.2.7 kept, semver matrix.
 * ------------------------------------------------------------------ */

const EXPECTED_ENGINE = '>=0.2.2-rc.2 <0.4.0-0 || >=0.4.0-alpha.1 <=0.4.0-alpha.2'

/** Parse one semver version (enough of semver 7 for the engine matrix). */
function parseSemver(text) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(String(text).trim())
  if (!match) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split('.') : [],
  }
}

function compareIdentifiers(a, b) {
  const aNumeric = /^\d+$/.test(a)
  const bNumeric = /^\d+$/.test(b)
  if (aNumeric && bNumeric) return Math.sign(Number(a) - Number(b))
  if (aNumeric) return -1
  if (bNumeric) return 1
  return a < b ? -1 : a > b ? 1 : 0
}

/** semver precedence (build metadata ignored). */
function compareSemver(a, b) {
  for (const key of ['major', 'minor', 'patch']) {
    if (a[key] !== b[key]) return Math.sign(a[key] - b[key])
  }
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0
  if (a.prerelease.length === 0) return 1
  if (b.prerelease.length === 0) return -1
  const shared = Math.min(a.prerelease.length, b.prerelease.length)
  for (let index = 0; index < shared; index += 1) {
    const order = compareIdentifiers(a.prerelease[index], b.prerelease[index])
    if (order !== 0) return order
  }
  return Math.sign(a.prerelease.length - b.prerelease.length)
}

/** Does `version` satisfy the engine range under plain semver 7 rules? */
function satisfiesEngines(versionText, rangeText) {
  const version = parseSemver(versionText)
  if (version === null) return false
  return rangeText.split('||').some((alternative) => {
    const comparators = alternative.trim().split(/\s+/).filter(Boolean).map((token) => {
      const match = /^(>=|<=|>|<|=)?(.+)$/.exec(token)
      assert.ok(match, `comparator ${token}`)
      const target = parseSemver(match[2])
      assert.ok(target, `semver in comparator ${token}`)
      return { op: match[1] || '=', target }
    })
    if (comparators.length === 0) return false
    const all = comparators.every(({ op, target }) => {
      const order = compareSemver(version, target)
      if (op === '>=') return order >= 0
      if (op === '<=') return order <= 0
      if (op === '>') return order > 0
      if (op === '<') return order < 0
      return order === 0
    })
    if (!all) return false
    // semver's prerelease rule: a prerelease version only matches a comparator
    // set that mentions a prerelease of the SAME major.minor.patch tuple.
    if (version.prerelease.length > 0) {
      return comparators.some(({ target }) => target.prerelease.length > 0
        && target.major === version.major
        && target.minor === version.minor
        && target.patch === version.patch)
    }
    return true
  })
}

test('engines: package.json declares the exact C-HOST-3 range and version stays 1.2.7', () => {
  const pkg = JSON.parse(fs.readFileSync(PACKAGE_PATH, 'utf8'))
  assert.equal(pkg.engines && pkg.engines.dsh, EXPECTED_ENGINE)
  assert.equal(pkg.version, '1.2.7', 'the version is NOT bumped a second time')
  assert.match(indexSource, /const PLUGIN_VERSION_FALLBACK = '1\.2\.7'/, 'the version fallback agrees with package.json')
})

test('engines matrix: current 0.3 and the validated alphas pass; unvalidated or newer versions are refused', () => {
  const range = JSON.parse(fs.readFileSync(PACKAGE_PATH, 'utf8')).engines.dsh
  const accepted = ['0.2.2-rc.2', '0.3.0', '0.3.9', '0.4.0-alpha.1', '0.4.0-alpha.2']
  const refused = ['0.4.0-alpha.3', '0.4.0', '0.5.0', '1.0.0']
  for (const version of accepted) {
    assert.equal(satisfiesEngines(version, range), true, `${version} must satisfy ${range}`)
  }
  for (const version of refused) {
    assert.equal(satisfiesEngines(version, range), false, `${version} must NOT satisfy ${range}`)
  }
  // The semver trap recorded in the contract: under PLAIN semver a 0.3.0-rc.x
  // prerelease does not satisfy the first alternative. The range was NOT
  // widened for it (the host does not use plain semver for this check), and the
  // second alternative does not accidentally accept it either.
  assert.equal(satisfiesEngines('0.3.0-rc.1', range), false)
  assert.equal(satisfiesEngines('0.3.0-rc.5', range), false)
})

/* ------------------------------------------------------------------ *
 * 5. DELIBERATE BREAKS (故意改坏必红) — scratch COPIES only.
 *
 * Each mutant breaks one load-bearing line in a scratch copy of the module and
 * runs ONLY the test that guards it in a child process. A non-zero exit with
 * the guarding test failing proves the test actually bites. The working tree is
 * never modified; the child never re-enters this section.
 * ------------------------------------------------------------------ */

function replaceOnce(source, needle, replacement) {
  const parts = source.split(needle)
  assert.equal(parts.length, 2, `the mutation needle must occur exactly once: ${JSON.stringify(needle.slice(0, 80))}`)
  return parts[0] + replacement + parts[1]
}

/**
 * Run one test of THIS file in a child process against a (possibly mutated)
 * module. Returns the spawned result.
 */
function runChildTest(namePattern, extraEnv) {
  const args = ['--test', `--test-name-pattern=${namePattern}`, TEST_FILE]
  // The child is a REAL standalone test run, not a nested run of this file:
  // drop the node:test runner's own worker markers, or it would refuse to run
  // ("node:test run() is being called recursively") and exit 0 without testing.
  const env = {
    ...process.env,
    DSH_AUTORESTART_HOST_COMPAT_CHILD: '1',
    ...extraEnv,
  }
  delete env.NODE_TEST_CONTEXT
  delete env.NODE_TEST_WORKER_ID
  return spawnSync(process.execPath, args, {
    encoding: 'utf8',
    cwd: PLUGIN_DIR,
    env,
    timeout: 30000,
    windowsHide: true,
  })
}

if (process.env.DSH_AUTORESTART_HOST_COMPAT_CHILD !== '1') {
  const recoverySource = fs.readFileSync(REAL_RECOVERY, 'utf8')
  const timerSource = fs.readFileSync(REAL_PLUGIN_TIMER, 'utf8')

  /** Write a mutated copy under the scratch dir and assert it really differs. */
  function mutantCopy(t, fileName, original, needle, replacement) {
    const dir = scratchDir(t)
    const target = path.join(dir, fileName)
    const mutated = replaceOnce(original, needle, replacement)
    fs.writeFileSync(target, mutated, 'utf8')
    return target
  }

  function assertMutantRed(t, { label, fileName, original, needle, replacement, pattern, envKey, expectedInOutput }) {
    const target = mutantCopy(t, fileName, original, needle, replacement)
    const result = runChildTest(pattern, { [envKey]: target })
    const output = `${result.stdout || ''}\n${result.stderr || ''}`
    assert.equal(result.error, undefined, `${label}: the child runner itself failed: ${result.error}`)
    assert.equal(result.status, 1, `${label}: the guarding test MUST fail (got status ${result.status})\n${output}`)
    assert.match(output, /✖|not ok|fail 1/, `${label}: the child must report a failing test\n${output}`)
    if (expectedInOutput) {
      assert.match(output, expectedInOutput, `${label}: the failure must be the behavioural assertion\n${output}`)
    }
  }

  test('deliberate break: deleting the v2 row.path branch turns the v2 workspace test red', (t) => {
    assertMutantRed(t, {
      label: 'delete-v2-branch',
      fileName: 'agent-teams-recovery.js',
      original: recoverySource,
      needle: "          let dir = typeof row.path === 'string' ? row.path.trim() : ''",
      replacement: "          let dir = '' // MUTANT: v2 row.path branch removed",
      pattern: 'workspace v2: the current object-map shape',
      envKey: 'DSH_AUTORESTART_RECOVERY',
      expectedInOutput: /workspace v2|wsl\.localhost|actual|expected/i,
    })
  })

  test('deliberate break: deleting the v3 environments branch turns the v3 workspace test red', (t) => {
    assertMutantRed(t, {
      label: 'delete-v3-branch',
      fileName: 'agent-teams-recovery.js',
      original: recoverySource,
      needle: "          if (dir === '') {\n            // ② v3 only when the row itself has no usable path.",
      replacement: "          if (false) {\n            // MUTANT: the v3 branch never runs",
      pattern: 'workspace v3: defaultEnvironmentId resolves',
      envKey: 'DSH_AUTORESTART_RECOVERY',
      expectedInOutput: /workspace v3|projects|actual|expected/i,
    })
  })

  test('deliberate break: taking the first resource instead of the first kind:dir turns the resource-order test red', (t) => {
    assertMutantRed(t, {
      label: 'first-resource-not-first-dir',
      fileName: 'agent-teams-recovery.js',
      original: recoverySource,
      needle: "              const found = resources.find((item) => item\n                && item.kind === 'dir'\n                && typeof item.path === 'string'\n                && item.path.trim() !== '')",
      replacement: "              const found = resources.find((item) => item\n                && true // MUTANT: kind is not checked; the first item with a string path wins\n                && typeof item.path === 'string'\n                && item.path.trim() !== '')",
      pattern: 'workspace v3 resource order:',
      envKey: 'DSH_AUTORESTART_RECOVERY',
      expectedInOutput: /resource order|file-first|chosen|actual|expected/i,
    })
  })

  test('deliberate break: removing the per-row try/catch turns the bad-values workspace test red', (t) => {
    assertMutantRed(t, {
      label: 'remove-row-try-catch',
      fileName: 'agent-teams-recovery.js',
      original: recoverySource,
      needle: "        } catch {\n          /* a workspace row we cannot understand is skipped: it never throws\n             and never hides the other rows */\n        }",
      replacement: "        } finally {\n          /* MUTANT: the per-row catch is gone; a bad row now aborts the read */\n        }",
      pattern: 'workspace bad values: every malformed row',
      envKey: 'DSH_AUTORESTART_RECOVERY',
      expectedInOutput: /bad values|good-v2|actual|expected/i,
    })
  })

  test('deliberate break: dropping the ctx.effect cleanup turns the timer-unload test red', (t) => {
    assertMutantRed(t, {
      label: 'timer-cleanup-removed',
      fileName: 'plugin-timer.js',
      original: timerSource,
      needle: "    ctx.effect(() => () => {\n      disposed = true\n      clearAll()\n    })",
      replacement: "    ctx.effect(() => () => {\n      disposed = true\n      /* MUTANT: clearAll() removed — local timers survive the unload */\n    })",
      pattern: 'timer unload: the plugin effect disposer stops real local ticks',
      envKey: 'DSH_AUTORESTART_PLUGIN_TIMER',
      expectedInOutput: /timer unload|no tick happens|ticks|actual|expected/i,
    })
  })
}

/* ------------------------------------------------------------------ *
 * 6. CLEANUP — this file's own scratch directories are gone.
 * ------------------------------------------------------------------ */

test('cleanup: every scratch directory this file created was removed', () => {
  if (!fs.existsSync(scratchRoot)) return
  const leftovers = fs.readdirSync(scratchRoot).filter((name) => name.startsWith(RUN_PREFIX))
  assert.deepEqual(leftovers, [], `leftover scratch directories: ${JSON.stringify(leftovers)}`)
})
