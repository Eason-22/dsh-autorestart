/**
 * SCHEMASTERY RESOLUTION (t27 / t24-F1): the plugin must get its config schema
 * on a 0.4.0-alpha.2 npm-installed host as well as on the 0.3 desktop bundle.
 *
 * Measured alpha.2 layout (real `npm install @deepseek-ai/dsh@0.4.0-alpha.2`):
 *
 *   <prefix>/node_modules/@deepseek-ai/dsh/lib/bin.js        (argv[1], the CLI main)
 *   <prefix>/node_modules/@deepseek-ai/schemastery/package.json
 *     { "type": "module", "main": "lib/index.cjs", "module": "lib/index.mjs",
 *       "exports": { ".": { "types": "...", "import": "./lib/index.mjs", "require": "./lib/index.cjs" } } }
 *   <prefix>/node_modules/@deepseek-ai/schemastery/lib/index.mjs   (real entry)
 *
 * The linked worktree has no node_modules of its own, so the bare import fails;
 * the old asar candidates only exist in the desktop bundle. These tests build
 * fake layouts in isolated scratch directories and load the REAL index.js in a
 * child process, where process.argv[1] is the fake host main script. The fake
 * schemastery is a callable chainable sentinel that marks the Config it builds,
 * so "Config is defined AND marked" proves the schema really came from it.
 *
 * No real host is started, nothing in ~/.dsh production is read or written,
 * and every scratch directory is removed again (TEMP/TMP of the test command
 * point at ~/.dsh-scratch/test-runs/dsh-autorestart/...; the layout trees live
 * under ~/.dsh-scratch/test-runs/dsh-autorestart/sr-<pid>-*).
 */

import './_tmp-guard.mjs'
import { isolateMarketState } from './_market-isolation.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

isolateMarketState()

const TEST_FILE = fileURLToPath(import.meta.url)
const PLUGIN_DIR = path.resolve(path.dirname(TEST_FILE), '..')
const INDEX_PATH = path.join(PLUGIN_DIR, 'index.js')

// Importing the real module here is safe: under the plain test runner the bare
// specifier does not resolve and no host layout is present, so it only degrades
// (Config undefined) exactly as designed. The helper is exported for the pure
// candidate checks below.
const { schemasteryCandidates } = await import(pathToFileURL(INDEX_PATH).href)

/* ------------------------------------------------------------------ *
 * Scratch directories (AGENTS §15): only ~/.dsh-scratch, always removed.
 * ------------------------------------------------------------------ */

const RUN_PREFIX = `sr-${process.pid}-`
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

/* ------------------------------------------------------------------ *
 * Fake packages and child probes.
 * ------------------------------------------------------------------ */

/**
 * A callable, infinitely chainable sentinel schema. `schemastery.boolean()`,
 * `.default()`, `.description()`, `.min()`, `schemastery.object({...})`, … all
 * return the same proxy, and the proxy answers `__fakeSchemastery === true`.
 */
function fakeSchemaSource(label) {
  return [
    `// ${label}: chainable sentinel schema; only used to prove which package loaded`,
    'const schema = new Proxy(function schema() {}, {',
    '  get(_target, key) {',
    "    if (key === '__fakeSchemastery') return true",
    "    if (key === 'then') return undefined",
    '    return (..._args) => schema',
    '  },',
    '  apply() { return schema },',
    '})',
    'export default schema',
    '',
  ].join('\n')
}

/** The real alpha.2 schemastery package.json shape, with a fake entry file. */
function alpha2PackageJson(overrides = {}) {
  return {
    name: '@deepseek-ai/schemastery',
    version: '3.20.2-alpha.4',
    type: 'module',
    main: 'lib/index.cjs',
    module: 'lib/index.mjs',
    exports: {
      '.': {
        types: './lib/types/index.d.ts',
        import: './lib/index.mjs',
        require: './lib/index.cjs',
      },
      './src/*': './src/*',
      './package.json': './package.json',
    },
    ...overrides,
  }
}

/**
 * Write a schemastery package directory. `entryRel` is the file the package's
 * own fields point at; returns the absolute entry file.
 */
function writeSchemasteryPackage(packageDir, { pkg = alpha2PackageJson(), entryRel = 'lib/index.mjs', label = 'fake' } = {}) {
  fs.mkdirSync(packageDir, { recursive: true })
  const entry = path.join(packageDir, ...entryRel.split('/'))
  fs.mkdirSync(path.dirname(entry), { recursive: true })
  fs.writeFileSync(entry, fakeSchemaSource(label), 'utf8')
  fs.writeFileSync(path.join(packageDir, 'package.json'), JSON.stringify(pkg, null, 2), 'utf8')
  return entry
}

/**
 * Write a fake host package inside `modulesDir` (the directory that plays the
 * role of `node_modules`): `<modulesDir>/@deepseek-ai/dsh/lib/bin.js` and the
 * sibling package location. The bin file stays a stub until a test writes a
 * probe into it.
 */
function writeHostIn(modulesDir, { version = '0.4.0-alpha.2' } = {}) {
  const hostDir = path.join(modulesDir, '@deepseek-ai', 'dsh')
  fs.mkdirSync(path.join(hostDir, 'lib'), { recursive: true })
  fs.writeFileSync(path.join(hostDir, 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh',
    version,
    type: 'module',
    bin: { dsh: 'lib/bin.js' },
  }, null, 2), 'utf8')
  const bin = path.join(hostDir, 'lib', 'bin.js')
  return {
    hostDir,
    bin,
    siblingDir: path.join(modulesDir, '@deepseek-ai', 'schemastery'),
    nestedDir: path.join(hostDir, 'node_modules', '@deepseek-ai', 'schemastery'),
  }
}

/** A probe script (run as the child's MAIN module) that imports index and reports Config. */
function probeSource(indexFile, prelude = '') {
  return [
    "import { pathToFileURL } from 'node:url'",
    prelude,
    `const mod = await import(pathToFileURL(${JSON.stringify(indexFile)}).href)`,
    'const config = mod.Config',
    'const candidates = typeof mod.schemasteryCandidates === \'function\' ? mod.schemasteryCandidates() : []',
    "console.log('T27_PROBE ' + JSON.stringify({",
    '  argv1: process.argv[1],',
    '  resourcesPath: process.resourcesPath ?? null,',
    '  configDefined: config !== undefined,',
    '  fakeMarker: config !== undefined && config.__fakeSchemastery === true,',
    '  candidateCount: candidates.length,',
    '  candidates,',
    '}))',
    '',
  ].join('\n')
}

/** Run one probe in a child node process with isolated DSH_HOME/profile env. */
function runProbe(dir, probePath) {
  const home = path.join(dir, 'child-env', 'dsh-home')
  const profile = path.join(dir, 'child-env', 'profile')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(profile, { recursive: true })
  const res = spawnSync(process.execPath, [probePath], {
    cwd: PLUGIN_DIR,
    env: {
      ...process.env,
      DSH_HOME: home,
      DSH_PROFILE_DIR: profile,
      DSH_AUTORESTART_DISABLE_LIVE_RESTORE: '1',
    },
    encoding: 'utf8',
    timeout: 60000,
  })
  const stdout = res.stdout || ''
  const line = stdout.split(/\r?\n/).find((one) => one.startsWith('T27_PROBE '))
  assert.ok(
    line,
    `the probe printed no T27_PROBE line (exit ${res.status})\nstdout:\n${stdout}\nstderr:\n${res.stderr || ''}`,
  )
  return { status: res.status, stderr: res.stderr || '', result: JSON.parse(line.slice('T27_PROBE '.length)) }
}

/* ------------------------------------------------------------------ *
 * 1. Pure candidate derivation.
 * ------------------------------------------------------------------ */

test('alpha.2 npm layout: the schemastery entry is derived from the host main script and its exports', async (t) => {
  const dir = scratchDir(t)
  const modulesDir = path.join(dir, 'alpha2', 'node_modules')
  const host = writeHostIn(modulesDir)
  const entry = writeSchemasteryPackage(host.siblingDir, { label: 'alpha2-sibling' })

  const candidates = schemasteryCandidates({
    resourcesPath: undefined,
    argv: ['C:\\fake\\node.exe', host.bin],
    execPath: 'C:\\fake\\node.exe',
  })

  assert.deepEqual(candidates, [pathToFileURL(entry).href])
  assert.match(candidates[0], /\/node_modules\/@deepseek-ai\/schemastery\/lib\/index\.mjs$/)
  const loaded = await import(candidates[0])
  assert.equal(loaded.default.__fakeSchemastery, true, 'the derived file URL is a real importable module')
})

test('entry selection: exports import condition first, then direct conditions / string, then module, then main', (t) => {
  const dir = scratchDir(t)
  const cases = [
    {
      name: 'exports-dot-import-condition',
      entryRel: 'lib/index.mjs',
      pkg: alpha2PackageJson(),
    },
    {
      name: 'exports-direct-conditions',
      entryRel: 'esm/entry.mjs',
      pkg: { name: '@deepseek-ai/schemastery', version: 'x', type: 'module', exports: { import: './esm/entry.mjs', default: './fallback.mjs', require: './cjs.cjs' } },
    },
    {
      name: 'exports-string',
      entryRel: 'plain.mjs',
      pkg: { name: '@deepseek-ai/schemastery', version: 'x', type: 'module', exports: './plain.mjs' },
    },
    {
      name: 'nested-node-condition',
      entryRel: 'node/index.mjs',
      pkg: { name: '@deepseek-ai/schemastery', version: 'x', type: 'module', exports: { '.': { node: { import: './node/index.mjs', require: './node/index.cjs' }, default: './other.mjs' } } },
    },
    {
      name: 'module-field',
      entryRel: 'mod/index.mjs',
      pkg: { name: '@deepseek-ai/schemastery', version: 'x', type: 'module', module: './mod/index.mjs', main: './lib/index.cjs' },
    },
    {
      name: 'main-field',
      entryRel: 'lib/index.cjs',
      pkg: { name: '@deepseek-ai/schemastery', version: 'x', type: 'commonjs', main: './lib/index.cjs' },
    },
  ]
  for (const one of cases) {
    const modulesDir = path.join(dir, one.name, 'node_modules')
    const host = writeHostIn(modulesDir)
    const entry = writeSchemasteryPackage(host.siblingDir, { pkg: one.pkg, entryRel: one.entryRel })
    const got = schemasteryCandidates({ resourcesPath: undefined, argv: ['node', host.bin], execPath: 'node' })
    assert.deepEqual(got, [pathToFileURL(entry).href], one.name)
  }
})

test('nested host node_modules is tried before the hoisted sibling; pnpm-style nested store paths are understood', (t) => {
  const dir = scratchDir(t)

  // Both dependency locations exist: nested first, then hoisted.
  const modulesDir = path.join(dir, 'both', 'node_modules')
  const host = writeHostIn(modulesDir)
  const nested = writeSchemasteryPackage(host.nestedDir, { label: 'nested' })
  const sibling = writeSchemasteryPackage(host.siblingDir, { label: 'sibling' })
  assert.deepEqual(
    schemasteryCandidates({ resourcesPath: undefined, argv: ['node', host.bin], execPath: 'node' }),
    [pathToFileURL(nested).href, pathToFileURL(sibling).href],
  )

  // pnpm virtual store: <prefix>/node_modules/.pnpm/<pkg>/node_modules/@deepseek-ai/dsh/lib/bin.js
  const virtualModules = path.join(dir, 'pnpm', 'node_modules', '.pnpm', '@deepseek-ai+dsh@0.4.0-alpha.2', 'node_modules')
  const pnpmHost = writeHostIn(virtualModules)
  const pnpmEntry = writeSchemasteryPackage(pnpmHost.siblingDir, { label: 'pnpm' })
  assert.deepEqual(
    schemasteryCandidates({ resourcesPath: undefined, argv: ['node', pnpmHost.bin], execPath: 'node' }),
    [pathToFileURL(pnpmEntry).href],
  )
})

test('desktop asar and asar.unpacked candidates are preserved and come before npm candidates', (t) => {
  const dir = scratchDir(t)
  const resources = path.join(dir, 'resources')
  const host = writeHostIn(path.join(dir, 'npm', 'node_modules'))
  const npmEntry = writeSchemasteryPackage(host.siblingDir)
  const rel = ['dsh', 'node_modules', '@deepseek-ai', 'schemastery', 'lib', 'index.mjs']
  const asar = pathToFileURL(path.join(resources, 'app.asar', ...rel)).href
  const unpacked = pathToFileURL(path.join(resources, 'app.asar.unpacked', ...rel)).href

  assert.deepEqual(
    schemasteryCandidates({ resourcesPath: resources, argv: ['electron.exe', host.bin], execPath: 'node' }),
    [asar, unpacked, pathToFileURL(npmEntry).href],
    'resources asar → unpacked first, then the npm layout derived from argv[1]',
  )
  assert.deepEqual(
    schemasteryCandidates({
      resourcesPath: undefined,
      argv: ['electron.exe', path.join(resources, 'app.asar', 'main.js')],
      execPath: 'node',
    }),
    [asar],
    'an app.asar segment in argv still yields the old asar candidate',
  )
})

test('unrelated entries, missing packages and malformed package.json never throw', (t) => {
  const dir = scratchDir(t)
  assert.deepEqual(
    schemasteryCandidates({ resourcesPath: undefined, argv: ['node', 'C:\\some\\unrelated\\script.mjs'], execPath: 'node' }),
    [],
    'a plain script is not a host entry',
  )
  assert.deepEqual(schemasteryCandidates({ resourcesPath: '', argv: ['node'], execPath: '' }), [])
  assert.deepEqual(schemasteryCandidates({ resourcesPath: undefined, argv: [], execPath: '' }), [])

  // Host package present, schemastery not installed at either location: no candidate, no throw.
  const missing = writeHostIn(path.join(dir, 'missing', 'node_modules'))
  assert.deepEqual(
    schemasteryCandidates({ resourcesPath: undefined, argv: ['node', missing.bin], execPath: 'node' }),
    [],
  )

  // package.json malformed: the conventional lib/index.mjs inside the trusted sibling is still offered.
  const broken = writeHostIn(path.join(dir, 'broken', 'node_modules'))
  const brokenDir = broken.siblingDir
  fs.mkdirSync(path.join(brokenDir, 'lib'), { recursive: true })
  fs.writeFileSync(path.join(brokenDir, 'package.json'), '{ this is not json', 'utf8')
  fs.writeFileSync(path.join(brokenDir, 'lib', 'index.mjs'), fakeSchemaSource('broken-json'), 'utf8')
  assert.deepEqual(
    schemasteryCandidates({ resourcesPath: undefined, argv: ['node', broken.bin], execPath: 'node' }),
    [pathToFileURL(path.join(brokenDir, 'lib', 'index.mjs')).href],
  )
})

/* ------------------------------------------------------------------ *
 * 2. Real loading of index.js in a child process whose argv[1] is the
 *    fake host main script. The bare import cannot resolve from the
 *    linked worktree, so these prove the fallback chain actually works.
 * ------------------------------------------------------------------ */

test('loading alpha.2 npm layout: a child whose argv[1] is node_modules/@deepseek-ai/dsh/lib/bin.js gets a real Config', (t) => {
  const dir = scratchDir(t)
  const modulesDir = path.join(dir, 'alpha2', 'node_modules')
  const host = writeHostIn(modulesDir)
  const entry = writeSchemasteryPackage(host.siblingDir, { label: 'alpha2-loaded' })
  fs.writeFileSync(host.bin, probeSource(INDEX_PATH), 'utf8')

  const { status, stderr, result } = runProbe(dir, host.bin)
  assert.equal(status, 0, stderr)
  assert.equal(result.argv1, host.bin)
  assert.equal(result.configDefined, true, 'Config must be defined on the alpha.2 npm layout')
  assert.equal(result.fakeMarker, true, 'Config was built by the sibling package discovered from argv[1]')
  assert.deepEqual(result.candidates, [pathToFileURL(entry).href])
  assert.equal(result.resourcesPath, null, 'plain node has no resourcesPath: the npm path is what carried it')
})

test('loading desktop asar layouts: app.asar and app.asar.unpacked still supply Config', (t) => {
  for (const layoutDir of ['app.asar', 'app.asar.unpacked']) {
    const dir = scratchDir(t)
    const resources = path.join(dir, 'resources')
    const packageDir = path.join(resources, layoutDir, 'dsh', 'node_modules', '@deepseek-ai', 'schemastery')
    writeSchemasteryPackage(packageDir, { label: `desktop-${layoutDir}` })
    const probeDir = path.join(dir, 'probe')
    fs.mkdirSync(probeDir, { recursive: true })
    const probe = path.join(probeDir, 'probe.mjs')
    fs.writeFileSync(
      probe,
      probeSource(INDEX_PATH, `process.resourcesPath = ${JSON.stringify(resources)}`),
      'utf8',
    )

    const { status, stderr, result } = runProbe(dir, probe)
    assert.equal(status, 0, `${layoutDir}: ${stderr}`)
    assert.equal(result.resourcesPath, resources)
    assert.equal(result.configDefined, true, `${layoutDir}: Config must still be defined`)
    assert.equal(result.fakeMarker, true, `${layoutDir}: the desktop bundle package is the one that supplied it`)
    assert.equal(result.candidates.length, 2, 'app.asar and app.asar.unpacked stay on the candidate list')
    assert.ok(result.candidates[0].includes('/app.asar/dsh/node_modules/@deepseek-ai/schemastery/lib/index.mjs'))
    assert.ok(result.candidates[1].includes('/app.asar.unpacked/dsh/node_modules/@deepseek-ai/schemastery/lib/index.mjs'))
  }
})

test('loading desktop via argv app.asar: no resourcesPath needed, the argv-derived candidate still works', (t) => {
  const dir = scratchDir(t)
  const desktop = path.join(dir, 'desktop')
  const packageDir = path.join(desktop, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'schemastery')
  writeSchemasteryPackage(packageDir, { label: 'desktop-argv' })
  // The probe itself lives below the app.asar segment, so process.argv[1] carries it.
  const probe = path.join(desktop, 'app.asar', 'probe.mjs')
  fs.writeFileSync(probe, probeSource(INDEX_PATH), 'utf8')

  const { status, stderr, result } = runProbe(dir, probe)
  assert.equal(status, 0, stderr)
  assert.equal(result.resourcesPath, null)
  assert.equal(result.configDefined, true)
  assert.equal(result.fakeMarker, true)
  assert.deepEqual(result.candidates, [pathToFileURL(path.join(packageDir, 'lib', 'index.mjs')).href])
})

test('loading bare specifier: when schemastery resolves next to the plugin, the unchanged bare-import path still supplies Config', (t) => {
  const dir = scratchDir(t)
  const pluginCopy = path.join(dir, 'plugin-copy')
  fs.mkdirSync(pluginCopy, { recursive: true })
  fs.copyFileSync(INDEX_PATH, path.join(pluginCopy, 'index.js'))
  fs.copyFileSync(path.join(PLUGIN_DIR, 'package.json'), path.join(pluginCopy, 'package.json'))
  fs.cpSync(path.join(PLUGIN_DIR, 'lib'), path.join(pluginCopy, 'lib'), { recursive: true })
  const entry = writeSchemasteryPackage(path.join(pluginCopy, 'node_modules', '@deepseek-ai', 'schemastery'), { label: 'bare-resolved' })
  const probe = path.join(dir, 'bare-probe.mjs')
  fs.writeFileSync(probe, probeSource(path.join(pluginCopy, 'index.js')), 'utf8')

  const { status, stderr, result } = runProbe(dir, probe)
  assert.equal(status, 0, stderr)
  assert.equal(result.configDefined, true, 'bare import success must not regress')
  assert.equal(result.fakeMarker, true)
  assert.deepEqual(result.candidates, [], 'no fallback candidate exists here: the bare specifier alone carried it')
  assert.ok(fs.existsSync(entry))
})

/* ------------------------------------------------------------------ *
 * 3. Missing/broken layouts degrade only (Config undefined, no boot failure).
 * ------------------------------------------------------------------ */

test('degradation: a missing sibling package does not throw and leaves Config undefined', (t) => {
  const dir = scratchDir(t)
  const host = writeHostIn(path.join(dir, 'alpha2-no-schemastery', 'node_modules'))
  fs.writeFileSync(host.bin, probeSource(INDEX_PATH), 'utf8')

  const { status, stderr, result } = runProbe(dir, host.bin)
  assert.equal(status, 0, stderr)
  assert.equal(result.configDefined, false)
  assert.equal(result.fakeMarker, false)
  assert.deepEqual(result.candidates, [])
})

test('degradation: an exports target that does not exist is caught and Config stays undefined', (t) => {
  const dir = scratchDir(t)
  const host = writeHostIn(path.join(dir, 'alpha2-broken-exports', 'node_modules'))
  fs.mkdirSync(host.siblingDir, { recursive: true })
  fs.writeFileSync(path.join(host.siblingDir, 'package.json'), JSON.stringify({
    name: '@deepseek-ai/schemastery',
    version: '3.20.2-alpha.4',
    type: 'module',
    exports: { '.': { import: './lib/does-not-exist.mjs', default: './lib/does-not-exist.mjs' } },
  }), 'utf8')
  fs.writeFileSync(host.bin, probeSource(INDEX_PATH), 'utf8')

  const { status, stderr, result } = runProbe(dir, host.bin)
  assert.equal(status, 0, stderr)
  assert.equal(result.configDefined, false)
  assert.equal(result.fakeMarker, false)
  assert.deepEqual(result.candidates, [pathToFileURL(path.join(host.siblingDir, 'lib', 'does-not-exist.mjs')).href])
})

test('degradation: malformed package.json without a conventional entry is caught; with lib/index.mjs present it still resolves', (t) => {
  // (a) broken package.json, no lib/index.mjs → nothing importable, no throw.
  {
    const dir = scratchDir(t)
    const host = writeHostIn(path.join(dir, 'alpha2-malformed', 'node_modules'))
    fs.mkdirSync(host.siblingDir, { recursive: true })
    fs.writeFileSync(path.join(host.siblingDir, 'package.json'), '{ not json at all', 'utf8')
    fs.writeFileSync(host.bin, probeSource(INDEX_PATH), 'utf8')
    const { status, stderr, result } = runProbe(dir, host.bin)
    assert.equal(status, 0, stderr)
    assert.equal(result.configDefined, false)
    assert.deepEqual(result.candidates, [pathToFileURL(path.join(host.siblingDir, 'lib', 'index.mjs')).href])
  }
  // (b) broken package.json but the conventional lib/index.mjs exists → still restored.
  {
    const dir = scratchDir(t)
    const host = writeHostIn(path.join(dir, 'alpha2-malformed-with-entry', 'node_modules'))
    fs.mkdirSync(path.join(host.siblingDir, 'lib'), { recursive: true })
    fs.writeFileSync(path.join(host.siblingDir, 'package.json'), '{ not json at all', 'utf8')
    fs.writeFileSync(path.join(host.siblingDir, 'lib', 'index.mjs'), fakeSchemaSource('broken-json-child'), 'utf8')
    fs.writeFileSync(host.bin, probeSource(INDEX_PATH), 'utf8')
    const { status, stderr, result } = runProbe(dir, host.bin)
    assert.equal(status, 0, stderr)
    assert.equal(result.configDefined, true)
    assert.equal(result.fakeMarker, true)
  }
})

/* ------------------------------------------------------------------ *
 * 4. Cleanup — this file's own scratch directories are gone.
 * ------------------------------------------------------------------ */

test('cleanup: every scratch directory this file created was removed', () => {
  if (!fs.existsSync(scratchRoot)) return
  const leftovers = fs.readdirSync(scratchRoot).filter((name) => name.startsWith(RUN_PREFIX))
  assert.deepEqual(leftovers, [], `leftover scratch directories: ${JSON.stringify(leftovers)}`)
})
