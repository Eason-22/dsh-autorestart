import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  DEFAULT_EXE_NAME,
  DEFAULT_INTERVAL_MS,
  DEFAULT_MISS_LIMIT,
  DEFAULT_TITLE_HINT,
  EARLY_WINDOW_STATE,
  HELPER_GAVE_UP_EXIT_CODE,
  HELPER_SCRIPT,
  LEGACY_MIGRATED_SUFFIX,
  LEGACY_STATE_FILE,
  MIN_HEIGHT,
  MIN_WIDTH,
  RESTORE_PENDING_MAX_AGE_MS,
  WINDOW_HELPER_FILE,
  WINDOW_STATE_FILE,
  bootstrapEarlyWindowState,
  decideWindowSearch,
  describeHelperExit,
  detectWindowStateSupport,
  hostIsGone,
  isProcessAlive,
  markerAnnouncesRestore,
  materializeHelper,
  migrateLegacyWindowState,
  normalizeRect,
  normalizeWindowState,
  parseWindowState,
  readRestoreMarker,
  readWindowState,
  resolveHarnessHome,
  resolvePowerShell,
  restoreMarkerPath,
  startWindowState,
  windowHelperPath,
  windowStatePath,
} from '../lib/window-state.js'
import { apply, registerWindowState } from '../index.js'
import { isolateMarketState } from './_market-isolation.mjs'

// The market of this machine must not reach these tests: the plugin reads
// its queue log and its status route while it boots.
isolateMarketState()

/**
 * A state directory that is thrown away after the test.
 * @returns {{ dir: string, cleanup: () => void }}
 */
function tempStateDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-window-state-'))
  return {
    dir,
    cleanup() {
      try {
        fs.rmSync(dir, { recursive: true, force: true })
      } catch {
        // A leftover temporary directory must never fail a test.
      }
    },
  }
}

/**
 * A harness home that is thrown away after the test.
 *
 * The takeover reads the user's own harness home (`$DSH_HOME` or `~/.dsh`)
 * when it is not given one. A test must never do that, so every test that
 * lets `startWindowState` reach the takeover names this home instead.
 * @returns {{ dir: string, cleanup: () => void }}
 */
function tempHarnessHome() {
  return tempStateDir()
}

/**
 * A child process that remembers whether it was killed and can end early.
 */
function fakeChild() {
  const handlers = new Map()
  const child = {
    killed: false,
    handlers,
    stderr: {
      setEncoding() {},
      on() {},
    },
    on(event, handler) {
      handlers.set(event, handler)
      return child
    },
    emit(event, ...args) {
      const handler = handlers.get(event)
      if (typeof handler === 'function') handler(...args)
    },
    kill() {
      child.killed = true
      return true
    },
  }
  return child
}

/**
 * A context that remembers the effect and can dispose it.
 *
 * Cordis calls the setup function and registers what it returns, so the fake
 * does the same: the disposer is what the setup handed back.
 */
function fakeCtx() {
  const effects = []
  return {
    effects,
    effect(setup, label) {
      const disposer = setup()
      effects.push({ disposer, label })
      return () => {}
    },
  }
}

/**
 * A spawn that remembers how it was called.
 */
function fakeSpawn(child) {
  const calls = []
  const spawnFn = (file, args, options) => {
    calls.push({ file, args, options })
    return child
  }
  spawnFn.calls = calls
  return spawnFn
}

test('the desktop client is recognised by the IPC channel the shell gives it', () => {
  const supported = detectWindowStateSupport({ platform: 'win32', hasIpcChannel: true })
  assert.equal(supported.supported, true)
  assert.equal(supported.reason, 'desktop-client')
})

test('a hosted web instance has no IPC channel and is not the desktop client', () => {
  const hosted = detectWindowStateSupport({ platform: 'win32', hasIpcChannel: false })
  assert.equal(hosted.supported, false)
  assert.equal(hosted.reason, 'not-desktop-client')
})

test('another platform is out of scope, whatever the channel says', () => {
  for (const platform of ['linux', 'darwin']) {
    const answer = detectWindowStateSupport({ platform, hasIpcChannel: true })
    assert.equal(answer.supported, false, `${platform} is not supported`)
    assert.equal(answer.reason, 'not-windows')
  }
})

test('nothing is written and nothing is started in a hosted web instance', () => {
  const state = tempStateDir()
  const home = tempHarnessHome()
  try {
    const ctx = fakeCtx()
    const spawnFn = fakeSpawn(fakeChild())
    const answer = startWindowState(ctx, {
      stateDir: state.dir,
      harnessHome: home.dir,
      platform: 'win32',
      hasIpcChannel: false,
      spawn: spawnFn,
    })

    assert.equal(answer.started, false, 'the feature is not registered')
    assert.equal(answer.reason, 'not-desktop-client')
    assert.equal(spawnFn.calls.length, 0, 'no helper was started')
    assert.equal(ctx.effects.length, 0, 'no effect was registered')
    assert.equal(fs.existsSync(path.join(state.dir, WINDOW_HELPER_FILE)), false, 'no helper file')
    assert.equal(fs.existsSync(path.join(state.dir, WINDOW_STATE_FILE)), false, 'no state file')
  } finally {
    state.cleanup()
    home.cleanup()
  }
})

test('the desktop client remembers the window without any configuration', () => {
  const state = tempStateDir()
  const home = tempHarnessHome()
  try {
    const ctx = fakeCtx()
    const child = fakeChild()
    const spawnFn = fakeSpawn(child)
    const answer = startWindowState(ctx, {
      stateDir: state.dir,
      harnessHome: home.dir,
      platform: 'win32',
      hasIpcChannel: true,
      parentPid: 4321,
      spawn: spawnFn,
    })

    assert.equal(answer.started, true, 'the feature is on by default')
    assert.equal(answer.stateFile, path.join(state.dir, WINDOW_STATE_FILE))
    assert.equal(answer.helperFile, path.join(state.dir, WINDOW_HELPER_FILE))
    assert.equal(spawnFn.calls.length, 1, 'exactly one helper was started')

    const call = spawnFn.calls[0]
    assert.ok(call.args.includes('-File'), 'the helper script is run')
    assert.ok(call.args.includes(answer.helperFile), 'the helper in the state directory')
    assert.ok(call.args.includes('-StateFile'), 'the state file is handed over')
    assert.ok(call.args.includes(answer.stateFile), 'the state file inside the state directory')
    assert.ok(call.args.includes('-ParentPid'), 'the shell that owns the window is named')
    assert.ok(call.args.includes('4321'), 'the parent pid of the host')
    assert.ok(call.args.includes(DEFAULT_INTERVAL_MS + ''), 'the default interval')
    assert.ok(call.args.includes(DEFAULT_EXE_NAME), 'the default image name')
    assert.ok(call.args.includes(DEFAULT_TITLE_HINT), 'the default title hint')

    // The helper lives in the state directory of the plugin, not anywhere else.
    assert.equal(fs.existsSync(answer.helperFile), true, 'the helper was written')
    assert.equal(fs.readFileSync(answer.helperFile, 'utf8'), HELPER_SCRIPT, 'the helper is the shipped one')

    // The disposer belongs to the plugin: the helper must not outlive it.
    assert.equal(ctx.effects.length, 1, 'one effect was registered')
    ctx.effects[0].disposer()
    assert.equal(child.killed, true, 'the helper was stopped with the plugin')
  } finally {
    state.cleanup()
    home.cleanup()
  }
})

test('the geometry is remembered in the state directory of the plugin', () => {
  const state = tempStateDir()
  try {
    assert.equal(windowStatePath(state.dir), path.join(state.dir, WINDOW_STATE_FILE))
    assert.equal(windowHelperPath(state.dir), path.join(state.dir, WINDOW_HELPER_FILE))
    assert.equal(windowStatePath(''), null, 'without a state directory there is no file')
    assert.equal(windowHelperPath(''), null)
  } finally {
    state.cleanup()
  }
})

test('the state file of the previous run is read back', () => {
  const state = tempStateDir()
  try {
    const file = path.join(state.dir, WINDOW_STATE_FILE)
    fs.writeFileSync(file, JSON.stringify({
      rect: { x: 120, y: 80, width: 1600, height: 1000 },
      maximized: false,
      dpi: 96,
      savedAt: '2026-12-09T02:00:00.000Z',
    }), 'utf8')

    const remembered = readWindowState(state.dir)
    assert.ok(remembered, 'the geometry was found')
    assert.deepEqual(remembered.rect, { x: 120, y: 80, width: 1600, height: 1000 })
    assert.equal(remembered.maximized, false)
    assert.equal(remembered.dpi, 96)
    assert.equal(remembered.savedAt, '2026-12-09T02:00:00.000Z')
  } finally {
    state.cleanup()
  }
})

test('a maximized window is remembered even without a rectangle', () => {
  const remembered = parseWindowState(JSON.stringify({ maximized: true, dpi: 120 }))
  assert.ok(remembered, 'the maximized state is worth keeping')
  assert.equal(remembered.rect, null)
  assert.equal(remembered.maximized, true)
  assert.equal(remembered.dpi, 120)
})

test('a broken state file is treated as "nothing remembered", never as an error', () => {
  assert.equal(parseWindowState('not json at all'), null)
  assert.equal(parseWindowState(''), null)
  assert.equal(parseWindowState('null'), null)
  assert.equal(parseWindowState('{}'), null)
  assert.equal(parseWindowState(JSON.stringify({ rect: null, maximized: false })), null)
})

test('a rectangle the user could not work in is refused', () => {
  assert.equal(normalizeRect({ x: 0, y: 0, width: MIN_WIDTH - 1, height: MIN_HEIGHT }), null)
  assert.equal(normalizeRect({ x: 0, y: 0, width: MIN_WIDTH, height: MIN_HEIGHT - 1 }), null)
  assert.equal(normalizeRect({ x: 0, y: 0, width: 'wide', height: 900 }), null)
  assert.equal(normalizeRect(null), null)
  assert.deepEqual(
    normalizeRect({ x: 10, y: 20, width: MIN_WIDTH, height: MIN_HEIGHT }),
    { x: 10, y: 20, width: MIN_WIDTH, height: MIN_HEIGHT },
  )
})

test('a state file that is not there is not an error', () => {
  const state = tempStateDir()
  try {
    assert.equal(readWindowState(state.dir), null)
    assert.equal(readWindowState(''), null)
  } finally {
    state.cleanup()
  }
})

test('the helper is only written when it is missing or outdated', () => {
  const state = tempStateDir()
  try {
    const file = materializeHelper(state.dir)
    assert.equal(file, path.join(state.dir, WINDOW_HELPER_FILE))
    const first = fs.statSync(file).mtimeMs
    materializeHelper(state.dir)
    assert.equal(fs.statSync(file).mtimeMs, first, 'an unchanged helper is not written again')

    fs.writeFileSync(file, 'an old helper', 'utf8')
    materializeHelper(state.dir)
    assert.equal(fs.readFileSync(file, 'utf8'), HELPER_SCRIPT, 'an outdated helper is replaced')
  } finally {
    state.cleanup()
  }
})

test('a machine without a state directory does not break the plugin', () => {
  const ctx = fakeCtx()
  const spawnFn = fakeSpawn(fakeChild())
  const answer = startWindowState(ctx, {
    stateDir: '',
    platform: 'win32',
    hasIpcChannel: true,
    spawn: spawnFn,
  })

  assert.equal(answer.started, false)
  assert.equal(answer.reason, 'no-state-dir')
  assert.equal(spawnFn.calls.length, 0, 'nothing was started')
  assert.equal(ctx.effects.length, 0, 'nothing was registered')
})

test('a helper that cannot be written is reported, and the plugin still loads', () => {
  const home = tempHarnessHome()
  try {
    const ctx = fakeCtx()
    const spawnFn = fakeSpawn(fakeChild())
    const answer = startWindowState(ctx, {
      stateDir: 'C:/nowhere/that/cannot/be/written',
      harnessHome: home.dir,
      platform: 'win32',
      hasIpcChannel: true,
      spawn: spawnFn,
      fs: {
        readFileSync() {
          throw new Error('no file')
        },
        mkdirSync() {
          throw new Error('the disk says no')
        },
        writeFileSync() {
          throw new Error('the disk says no')
        },
      },
    })

    assert.equal(answer.started, false)
    assert.equal(answer.reason, 'helper-not-written')
    assert.equal(spawnFn.calls.length, 0)
    assert.equal(ctx.effects.length, 0)
  } finally {
    home.cleanup()
  }
})

test('a helper that cannot be started is reported, and the plugin still loads', () => {
  const home = tempHarnessHome()
  try {
    const ctx = fakeCtx()
    const answer = startWindowState(ctx, {
      stateDir: 'C:/state',
      harnessHome: home.dir,
      platform: 'win32',
      hasIpcChannel: true,
      spawn() {
        throw new Error('powershell is not here')
      },
      fs: {
        readFileSync() {
          throw new Error('no file')
        },
        mkdirSync() {},
        writeFileSync() {},
      },
    })

    assert.equal(answer.started, false)
    assert.equal(answer.reason, 'helper-not-started')
    assert.equal(ctx.effects.length, 0)
  } finally {
    home.cleanup()
  }
})

test('without a window service the call is a no-op and never throws', () => {
  // A host that offers no window at all: no effect, no spawn, no state
  // directory. The call has to answer "not started" and return.
  const emptyCtx = {}
  let answer = null

  assert.doesNotThrow(() => {
    answer = registerWindowState(emptyCtx, { env: {} }, { platform: 'linux', hasIpcChannel: true })
  }, 'a host without a desktop client does not throw')
  assert.equal(answer.started, false, 'nothing was started')
  assert.equal(answer.reason, 'not-windows', 'the host is not a desktop client')

  assert.doesNotThrow(() => {
    answer = startWindowState(emptyCtx, { platform: 'win32', hasIpcChannel: false })
  }, 'a host without the shell does not throw')
  assert.equal(answer.started, false, 'nothing was started')
  assert.equal(answer.reason, 'not-desktop-client', 'the host was not started by the desktop shell')
  assert.equal(answer.stateFile, null, 'no state file is named')
  assert.equal(answer.helperFile, null, 'no helper is named')
})

test('the plugin registers the window memory in the desktop client', () => {
  // The registration the plugin really does, read through the seam that
  // index.js uses: a desktop client gets the helper, a hosted web instance
  // gets nothing at all.
  const state = tempStateDir()
  const home = tempHarnessHome()
  try {
    const ctx = fakeCtx()
    const child = fakeChild()
    const spawnFn = fakeSpawn(child)
    const runtime = {
      stateDir: state.dir,
      env: { platform: 'win32', ppid: 4321 },
      log: { info() {}, warn() {} },
    }

    const desktop = registerWindowState(
      ctx,
      runtime,
      { hasIpcChannel: true, spawn: spawnFn, harnessHome: home.dir },
    )
    assert.equal(desktop.started, true, 'the desktop client registers the window memory')
    assert.equal(spawnFn.calls.length, 1, 'exactly one helper was started')
    assert.equal(ctx.effects.length, 1, 'the helper is registered for cleanup')
    assert.equal(ctx.effects[0].label, 'dsh-autorestart: window geometry')
    assert.ok(
      spawnFn.calls[0].args.includes(desktop.stateFile),
      'the helper watches the state file of the plugin',
    )
    assert.ok(spawnFn.calls[0].args.includes('4321'), 'the shell that owns the window is named')

    // The same registration in a hosted web instance: nothing at all.
    const webCtx = fakeCtx()
    const webSpawn = fakeSpawn(fakeChild())
    const web = registerWindowState(
      webCtx,
      runtime,
      { hasIpcChannel: false, spawn: webSpawn },
    )
    assert.equal(web.started, false, 'a hosted web instance registers nothing')
    assert.equal(webSpawn.calls.length, 0, 'no helper was started')
    assert.equal(webCtx.effects.length, 0, 'no effect was registered')
  } finally {
    state.cleanup()
    home.cleanup()
  }
})

test('the geometry of the standalone plugin is taken over once', () => {
  // The old plugin kept the window in the harness home. The user had a size
  // before this plugin existed, and the merge must not throw it away once.
  const state = tempStateDir()
  const home = tempStateDir()
  try {
    const legacyFile = path.join(home.dir, LEGACY_STATE_FILE)
    fs.writeFileSync(legacyFile, JSON.stringify({
      rect: { x: 513, y: 182, width: 1296, height: 828 },
      maximized: true,
      dpi: 96,
      savedAt: '2026-12-08T23:44:17.7756051Z',
    }), 'utf8')

    const first = migrateLegacyWindowState({ stateDir: state.dir, harnessHome: home.dir })
    assert.equal(first.migrated, true, 'the old geometry was taken over')
    assert.equal(first.from, legacyFile, 'it came from the harness home')
    assert.equal(first.to, path.join(state.dir, WINDOW_STATE_FILE), 'it went into the state directory')
    assert.equal(first.renamedTo, legacyFile + LEGACY_MIGRATED_SUFFIX, 'the old file was renamed')
    assert.equal(fs.existsSync(legacyFile), false, 'the old name is free')
    assert.equal(fs.existsSync(first.renamedTo), true, 'the old file is still there (the user may want it back)')

    const taken = JSON.parse(fs.readFileSync(path.join(state.dir, WINDOW_STATE_FILE), 'utf8'))
    assert.deepEqual(taken.rect, { x: 513, y: 182, width: 1296, height: 828 }, 'the geometry came over')
    assert.equal(taken.maximized, true, 'the maximized state came over')
    assert.equal(taken.dpi, 96, 'the scale came over')
    assert.equal(taken.savedAt, '2026-12-08T23:44:17.7756051Z', 'the moment it was measured came over')

    // A SECOND START MUST NOT MIGRATE AGAIN.
    const second = migrateLegacyWindowState({ stateDir: state.dir, harnessHome: home.dir })
    assert.equal(second.migrated, false, 'the second start migrates nothing')
    assert.equal(second.reason, 'own-file-exists', 'the plugin has a file of its own')
  } finally {
    state.cleanup()
    home.cleanup()
  }
})

test('a maximized window survives the takeover even without a rectangle', () => {
  // The window was only ever seen maximized, so the old file has no
  // rectangle. The maximized state has to travel on its own.
  const state = tempStateDir()
  const home = tempStateDir()
  try {
    fs.writeFileSync(path.join(home.dir, LEGACY_STATE_FILE), JSON.stringify({
      rect: null,
      maximized: true,
      dpi: 96,
      savedAt: '2026-12-08T23:44:17.7756051Z',
    }), 'utf8')

    const answer = migrateLegacyWindowState({ stateDir: state.dir, harnessHome: home.dir })
    assert.equal(answer.migrated, true)

    const taken = JSON.parse(fs.readFileSync(path.join(state.dir, WINDOW_STATE_FILE), 'utf8'))
    assert.equal(taken.maximized, true, 'the maximized state came over')
    assert.equal(taken.rect, null, 'there is no rectangle to come over')

    const remembered = readWindowState(state.dir)
    assert.ok(remembered, 'the state is worth remembering')
    assert.equal(remembered.maximized, true, 'and it still says maximized')
    assert.equal(remembered.rect, null)
  } finally {
    state.cleanup()
    home.cleanup()
  }
})

test('the takeover also finds the old file under its .migrated name', () => {
  // Whoever retired the old plugin may have put its file aside under that
  // name already. The geometry is still in it, so it is taken over from there.
  const state = tempStateDir()
  const home = tempStateDir()
  try {
    const alreadyRenamed = path.join(home.dir, LEGACY_STATE_FILE + LEGACY_MIGRATED_SUFFIX)
    fs.writeFileSync(alreadyRenamed, JSON.stringify({
      rect: { x: 513, y: 182, width: 1296, height: 828 },
      maximized: true,
      dpi: 96,
      savedAt: '2026-12-08T23:44:17.7756051Z',
    }), 'utf8')

    const answer = migrateLegacyWindowState({ stateDir: state.dir, harnessHome: home.dir })
    assert.equal(answer.migrated, true, 'the geometry was taken over')
    assert.equal(answer.from, alreadyRenamed, 'it came from the file that was already renamed')
    assert.equal(fs.existsSync(alreadyRenamed), true, 'the old file stays where it is')

    const taken = JSON.parse(fs.readFileSync(path.join(state.dir, WINDOW_STATE_FILE), 'utf8'))
    assert.deepEqual(taken.rect, { x: 513, y: 182, width: 1296, height: 828 })
    assert.equal(taken.maximized, true)
  } finally {
    state.cleanup()
    home.cleanup()
  }
})

test('there is nothing to take over when the old file is not there', () => {
  const state = tempStateDir()
  const home = tempStateDir()
  try {
    const answer = migrateLegacyWindowState({ stateDir: state.dir, harnessHome: home.dir })
    assert.equal(answer.migrated, false)
    assert.equal(answer.reason, 'no-legacy-file')
    assert.equal(fs.existsSync(path.join(state.dir, WINDOW_STATE_FILE)), false, 'nothing was written')

    // A file that cannot be read is not a reason to fail.
    fs.writeFileSync(path.join(home.dir, LEGACY_STATE_FILE), 'not json at all', 'utf8')
    const broken = migrateLegacyWindowState({ stateDir: state.dir, harnessHome: home.dir })
    assert.equal(broken.migrated, false)
    assert.equal(broken.reason, 'legacy-unreadable')
  } finally {
    state.cleanup()
    home.cleanup()
  }
})

test('the harness home is the one the runtime uses', () => {
  assert.equal(
    resolveHarnessHome({ env: { DSH_HOME: 'C:/harness' } }),
    'C:/harness',
    'DSH_HOME wins',
  )
  assert.equal(
    resolveHarnessHome({ env: {}, homedir: () => '/home/somebody' }),
    path.join('/home/somebody', '.dsh'),
    'without it the home of the user',
  )
})

test('a test run never touches the harness home it did not name', () => {
  // THE GUARD: under NODE_TEST_CONTEXT and without an injected harness home,
  // the takeover must not even READ the user's own home. Otherwise a test run
  // would rename the window file the user has.
  const state = tempStateDir()
  const home = tempHarnessHome()
  try {
    const legacyFile = path.join(home.dir, LEGACY_STATE_FILE)
    fs.writeFileSync(legacyFile, JSON.stringify({
      rect: { x: 100, y: 100, width: 700, height: 608 },
      maximized: false,
      dpi: 96,
      savedAt: '2026-12-09T02:00:00.000Z',
    }), 'utf8')
    const before = fs.readdirSync(home.dir).sort()
    const env = { NODE_TEST_CONTEXT: '1', DSH_HOME: home.dir }

    const answer = migrateLegacyWindowState({ stateDir: state.dir, env })
    assert.equal(answer.migrated, false, 'nothing was taken over')
    assert.equal(answer.reason, 'under-test', 'the test guard answered')
    assert.deepEqual(fs.readdirSync(home.dir).sort(), before, 'the harness home was not touched')
    assert.equal(fs.existsSync(legacyFile), true, 'the old file is still exactly where it was')
    assert.equal(
      fs.existsSync(legacyFile + LEGACY_MIGRATED_SUFFIX),
      false,
      'and it was not put aside under the migrated name',
    )
    assert.equal(
      fs.existsSync(path.join(state.dir, WINDOW_STATE_FILE)),
      false,
      'nothing was written to the state directory either',
    )

    // The whole start follows the same rule: it loads, it just leaves the
    // home alone. The helper still goes into the state directory it was given.
    const ctx = fakeCtx()
    const warnings = []
    const spawnFn = fakeSpawn(fakeChild())
    const started = startWindowState(ctx, {
      stateDir: state.dir,
      platform: 'win32',
      hasIpcChannel: true,
      env,
      spawn: spawnFn,
      log: { info() {}, warn: (message) => warnings.push(String(message)) },
    })
    assert.equal(started.started, true, 'the plugin still loads')
    assert.equal(started.migration.reason, 'under-test', 'and the takeover was skipped')
    assert.equal(warnings.length, 0, 'skipping the takeover is not a warning')
    assert.deepEqual(fs.readdirSync(home.dir).sort(), before, 'the harness home is still untouched')
  } finally {
    state.cleanup()
    home.cleanup()
  }
})

test('the test guard reads process.env even when the caller passes an env object', () => {
  // THE F8 HOLE: the guard used to look only at `options.env`. A caller that
  // passed an env object (to simulate `$DSH_HOME`, say) and no harness home
  // slipped past it, and the home fell back to the real one. The marker on
  // THIS PROCESS has to be enough on its own.
  const state = tempStateDir()
  const profile = tempHarnessHome()
  const harnessHome = path.join(profile.dir, '.dsh')
  const previous = process.env.NODE_TEST_CONTEXT
  process.env.NODE_TEST_CONTEXT = '1'
  try {
    fs.mkdirSync(harnessHome)
    const legacyFile = path.join(harnessHome, LEGACY_STATE_FILE)
    fs.writeFileSync(legacyFile, JSON.stringify({
      rect: { x: 12, y: 34, width: 800, height: 600 },
      maximized: false,
      dpi: 96,
      savedAt: '2026-12-09T03:00:00.000Z',
    }), 'utf8')
    const beforeHome = fs.readdirSync(harnessHome).sort()

    // The real harness home, only ever read here: its record must not change.
    const realHome = resolveHarnessHome({})
    const realLegacy = path.join(realHome, LEGACY_STATE_FILE)
    const realMigrated = realLegacy + LEGACY_MIGRATED_SUFFIX
    const stamp = (file) => {
      try {
        const stat = fs.statSync(file)
        return `${stat.mtimeMs}:${stat.size}`
      } catch {
        return 'missing'
      }
    }
    const realBefore = [stamp(realLegacy), stamp(realMigrated)]

    // THE EXACT SHAPE THAT USED TO GET THROUGH: an empty env object and no
    // harness home. The fallback home is the temporary profile (homedir is
    // overridden, so even a regression can never reach the user's real home).
    const answer = migrateLegacyWindowState({
      stateDir: state.dir,
      env: {},
      homedir: () => profile.dir,
    })

    assert.equal(answer.migrated, false, 'nothing was taken over')
    assert.equal(answer.reason, 'under-test', 'the marker on the process is enough')
    assert.deepEqual(fs.readdirSync(harnessHome).sort(), beforeHome, 'the fallback home was not touched')
    assert.equal(fs.existsSync(legacyFile), true, 'the old file is still where it was')
    assert.equal(
      fs.existsSync(legacyFile + LEGACY_MIGRATED_SUFFIX),
      false,
      'and it was not put aside under the migrated name',
    )
    assert.equal(
      fs.existsSync(path.join(state.dir, WINDOW_STATE_FILE)),
      false,
      'nothing was written to the state directory either',
    )
    assert.deepEqual(
      [stamp(realLegacy), stamp(realMigrated)],
      realBefore,
      'the real harness home is untouched too',
    )
  } finally {
    if (previous === undefined) delete process.env.NODE_TEST_CONTEXT
    else process.env.NODE_TEST_CONTEXT = previous
    state.cleanup()
    profile.cleanup()
  }
})

test('the helper keeps looking until it missed the window too often', () => {
  assert.equal(decideWindowSearch({ misses: 0 }).keepLooking, true, 'a window that is not there yet')
  assert.equal(decideWindowSearch({ misses: 1 }).keepLooking, true)
  assert.equal(decideWindowSearch({ misses: DEFAULT_MISS_LIMIT - 1 }).keepLooking, true, 'the last try')
  assert.equal(decideWindowSearch({ misses: DEFAULT_MISS_LIMIT }).keepLooking, false, 'enough is enough')
  assert.equal(decideWindowSearch({ misses: DEFAULT_MISS_LIMIT + 1 }).keepLooking, false)
  assert.equal(decideWindowSearch({ misses: 4, limit: 5 }).keepLooking, true, 'the limit can be another one')
  assert.equal(decideWindowSearch({ misses: 5, limit: 5 }).keepLooking, false)
  assert.equal(decideWindowSearch({ misses: -3 }).keepLooking, true, 'nonsense is not a reason to stop')
  assert.equal(decideWindowSearch({ misses: 3 }).limit, DEFAULT_MISS_LIMIT, 'the default limit')
})

test('a helper that ends badly is worth a warning, one that ends well is not', () => {
  const bad = describeHelperExit({ code: 3, signal: null, stderr: 'boom' })
  assert.equal(bad.level, 'warn')
  assert.ok(bad.message.includes('3'), 'the exit code is in the warning')
  assert.ok(bad.message.includes('boom'), 'the diagnostic is in the warning')
  assert.equal(describeHelperExit({ code: 0 }), null, 'a clean end is nothing to report')
  assert.equal(describeHelperExit({ code: 3, stopping: true }), null, 'an end we asked for is nothing to report')
  assert.ok(describeHelperExit({ code: 3, stderr: '' }).message.includes('no diagnostic output'))
})

test('a helper that gives up on the window ends with a code of its own', () => {
  // Giving up is a degradation, not a clean end: the plugin warns on a
  // non-zero code, so the helper exits with this one instead of 0.
  assert.equal(HELPER_GAVE_UP_EXIT_CODE, 3, 'a code of its own')
  assert.ok(
    HELPER_SCRIPT.includes(`exit ${HELPER_GAVE_UP_EXIT_CODE}`),
    'the script ends with that code',
  )

  // The code is tied to the decision to give up, not to any other way out.
  const limit = HELPER_SCRIPT.indexOf('$missingTicks -ge $MissLimit')
  const gaveUp = HELPER_SCRIPT.indexOf('$gaveUp = $true')
  const exit = HELPER_SCRIPT.indexOf(`exit ${HELPER_GAVE_UP_EXIT_CODE}`)
  assert.ok(limit > 0 && gaveUp > limit, 'the miss limit is what decides to give up')
  assert.ok(exit > gaveUp, 'and that decision ends the script with the code')

  // A host that is gone is a NORMAL end: that branch only breaks the loop,
  // so the script reaches its end with exit code 0.
  assert.ok(
    !/Test-HostAlive[^\n]*\{ exit/.test(HELPER_SCRIPT),
    'the host being gone does not end with a code of its own',
  )
})

test('a helper that ends early does not take the plugin down', () => {
  const state = tempStateDir()
  const home = tempHarnessHome()
  try {
    const ctx = fakeCtx()
    const child = fakeChild()
    const warnings = []
    const spawnFn = fakeSpawn(child)
    const answer = startWindowState(ctx, {
      stateDir: state.dir,
      harnessHome: home.dir,
      platform: 'win32',
      hasIpcChannel: true,
      spawn: spawnFn,
      log: { info() {}, warn: (message) => warnings.push(String(message)) },
    })

    assert.equal(answer.started, true, 'the helper was started')
    assert.equal(ctx.effects.length, 1, 'the plugin registered the helper for cleanup')

    // The helper ends on its own, with a code of its own.
    child.emit('exit', HELPER_GAVE_UP_EXIT_CODE, null)

    assert.equal(warnings.length, 1, 'exactly one warning')
    assert.ok(
      warnings[0].includes(String(HELPER_GAVE_UP_EXIT_CODE)),
      'the warning carries the exit code: ' + warnings[0],
    )
    assert.equal(ctx.effects.length, 1, 'the plugin is still loaded')
  } finally {
    state.cleanup()
    home.cleanup()
  }
})

test('the helper is told which host it belongs to, and looks for it', () => {
  const state = tempStateDir()
  const home = tempHarnessHome()
  try {
    const ctx = fakeCtx()
    const spawnFn = fakeSpawn(fakeChild())
    const answer = startWindowState(ctx, {
      stateDir: state.dir,
      harnessHome: home.dir,
      platform: 'win32',
      hasIpcChannel: true,
      hostPid: 4242,
      isAlive: () => true,
      spawn: spawnFn,
    })

    assert.equal(answer.started, true)
    const args = spawnFn.calls[0].args
    assert.ok(args.includes('-HostPid'), 'the host is named')
    assert.ok(args.includes('4242'), 'the host is named by its pid')
    assert.ok(args.includes('-MissLimit'), 'the miss limit is named')
    assert.ok(args.includes(String(DEFAULT_MISS_LIMIT)), 'the miss limit is the one the plugin decided')

    // The script itself asks whether the host is still there.
    assert.ok(HELPER_SCRIPT.includes('Test-HostAlive'), 'the script checks the host')
    assert.ok(HELPER_SCRIPT.includes('$HostPid'), 'the script knows the host')
    assert.ok(HELPER_SCRIPT.includes('$MissLimit'), 'the script uses the limit the plugin decided')
    assert.ok(
      !HELPER_SCRIPT.includes('$missingTicks -ge 120'),
      'the number is not hardcoded in the script any more',
    )
  } finally {
    state.cleanup()
    home.cleanup()
  }
})

test('a host that is gone is not watched', () => {
  const state = tempStateDir()
  const home = tempHarnessHome()
  try {
    assert.equal(hostIsGone({ hostPid: 0 }), false, 'without a host pid there is nothing to miss')
    assert.equal(hostIsGone({ hostPid: 4242, isAlive: () => true }), false, 'the host is there')
    assert.equal(hostIsGone({ hostPid: 4242, isAlive: () => false }), true, 'the host is gone')
    assert.equal(hostIsGone({ hostPid: 4242, isAlive: () => { throw new Error('no answer') } }), false, 'a probe that cannot answer is not a reason to stop')

    const ctx = fakeCtx()
    const spawnFn = fakeSpawn(fakeChild())
    const answer = startWindowState(ctx, {
      stateDir: state.dir,
      harnessHome: home.dir,
      platform: 'win32',
      hasIpcChannel: true,
      hostPid: 4242,
      isAlive: () => false,
      spawn: spawnFn,
    })
    assert.equal(answer.started, false, 'no helper is started for a host that is gone')
    assert.equal(answer.reason, 'host-gone')
    assert.equal(spawnFn.calls.length, 0, 'nothing was started')
    assert.equal(ctx.effects.length, 0, 'nothing was registered')
  } finally {
    state.cleanup()
    home.cleanup()
  }
})

test('a process that is really there is found', () => {
  assert.equal(isProcessAlive(process.pid), true, 'this process is alive')
  assert.equal(isProcessAlive(0), false, 'pid 0 is nobody')
  assert.equal(isProcessAlive(-1), false)
})

test('the plugin wires the window memory and still loads', () => {
  // The whole plugin, with a fake host: it has to come up, and the window
  // memory has to be decided (a test process is not the desktop client, so
  // the answer is "not here" - and the plugin loads all the same).
  const state = tempStateDir()
  try {
    const warnings = []
    const ctx = {
      logger: {
        info: () => undefined,
        warn: (...parts) => warnings.push(parts.map((part) => (typeof part === 'string' ? part : JSON.stringify(part))).join(' ')),
        error: () => undefined,
      },
      fiber: { state: 2 },
      agents: { list: () => [], roots: () => [], get: () => undefined },
      goals: { get: () => undefined, resume: () => undefined },
      tools: { register: () => () => {}, guard: () => () => {} },
      on: () => () => {},
      effect: (fn) => {
        fn()
        return () => {}
      },
      interval: () => () => {},
      timeout: () => () => {},
      get: () => undefined,
    }

    const runtime = apply(ctx, {
      stateFile: path.join(state.dir, 'state.json'),
      recoveryDelayMs: 0,
      enabled: true,
    })

    assert.ok(runtime.windowState, 'the plugin decided about the window memory')
    assert.equal(runtime.windowState.started, false, 'a host without the desktop shell does not watch a window')
    // THE REFUSAL IS NAMED BY WHAT COMES FIRST. On Linux the platform check
    // answers before the channel is looked at ('not-windows'); only on Windows
    // without the shell's IPC channel does the answer become
    // 'not-desktop-client'. Both mean the same thing to a reader - this host
    // does not get the feature - so the test accepts either and never depends
    // on which platform the suite happens to run on.
    assert.ok(
      ['not-windows', 'not-desktop-client'].includes(runtime.windowState.reason),
      `the host is refused for a platform reason (got ${runtime.windowState.reason})`,
    )
  } finally {
    state.cleanup()
  }
})

test('the helper looks at the window and writes the geometry back', () => {
  // The helper is what actually watches the window; these are the three
  // moments that matter: it restores the old geometry, it maximizes the
  // window, and it writes the state file.
  assert.ok(HELPER_SCRIPT.includes('Restore-Bounds'), 'the old geometry is applied')
  assert.ok(HELPER_SCRIPT.includes('ShowWindow'), 'the maximized state is applied')
  assert.ok(HELPER_SCRIPT.includes('Save-Bounds'), 'the new geometry is written back')
  assert.ok(HELPER_SCRIPT.includes('Write-State'), 'the state file is written')
  assert.ok(HELPER_SCRIPT.includes('SetWindowPos'), 'the window is moved and sized')
  assert.ok(HELPER_SCRIPT.includes('$ParentPid'), 'the window of the shell is picked by its process id')
  assert.ok(!HELPER_SCRIPT.includes('${'), 'the script survives the template it is written in')
})

test('a state without a rectangle keeps the maximized flag', () => {
  // FOUND ON THE REAL MACHINE: a window that was only ever seen maximized has
  // no rectangle in the file. Throwing that state away took the maximized flag
  // with it, so the window came back in the default size instead of maximized.
  assert.ok(
    !HELPER_SCRIPT.includes('$null -eq $state -or $null -eq $state.rect'),
    'a state without a rectangle is not thrown away',
  )
  // The maximized state is restored on its own, not only together with a
  // rectangle: the two are scheduled apart.
  const maximize = HELPER_SCRIPT.indexOf('if ([bool]$state.maximized) { $maximizePending = $true }')
  const restore = HELPER_SCRIPT.indexOf('Restore-Bounds -handle $handle -state $state')
  assert.ok(maximize > 0 && restore > 0, 'both are in the script')
  assert.ok(maximize > restore, 'the maximized state is scheduled after the rectangle')
  assert.ok(
    !/if \(\$null -ne \$state\.rect\) \{[^}]*maximizePending/s.test(HELPER_SCRIPT),
    'the maximized state does not wait for a rectangle',
  )
})

test('Windows PowerShell is looked up where Windows keeps it', () => {
  const seen = []
  const found = resolvePowerShell({
    env: { SystemRoot: 'C:/Windows' },
    exists(file) {
      seen.push(file)
      return file.includes('WindowsPowerShell')
    },
  })
  assert.ok(found.includes('powershell.exe'), 'a real path, not the bare name')
  assert.ok(seen.length === 1, 'the standard location was probed')

  const fallback = resolvePowerShell({
    env: {},
    exists() {
      return false
    },
  })
  assert.equal(fallback, 'powershell.exe', 'without the standard location the bare name is used')
})

test('a remembered state is normalized, whatever the file holds', () => {
  const state = normalizeWindowState({ rect: { x: 1, y: 2, width: 800, height: 600 }, maximized: 'yes' })
  assert.ok(state, 'the rectangle was good enough')
  assert.equal(state.maximized, false, 'only a real boolean counts')
  assert.equal(state.dpi, 96, 'an impossible dpi falls back to 96')
})

test('the early restore starts a one-shot helper in the default directory', () => {
  // THE EARLY RESTORE runs from the module import, ~45 s before `apply`. It
  // must start exactly one helper, in one-shot mode, and never write back.
  const state = tempStateDir()
  const home = tempHarnessHome()
  try {
    fs.writeFileSync(path.join(state.dir, WINDOW_STATE_FILE), JSON.stringify({
      rect: { x: 120, y: 140, width: 880, height: 660 },
      maximized: false,
      dpi: 96,
      savedAt: '2026-12-09T03:00:00.000Z',
    }), 'utf8')
    const child = fakeChild()
    const calls = []
    let markerAtSpawn = null
    const spawnFn = (file, args, options) => {
      calls.push({ file, args, options })
      // THE PENDING MARKER MUST ALREADY BE THERE WHEN THE HELPER STARTS.
      markerAtSpawn = readRestoreMarker(state.dir)
      return child
    }
    spawnFn.calls = calls
    const answer = bootstrapEarlyWindowState({
      stateDir: state.dir,
      harnessHome: home.dir,
      platform: 'win32',
      hasIpcChannel: true,
      underTest: false,
      hostPid: process.pid,
      parentPid: 0,
      spawn: spawnFn,
    })

    assert.equal(answer.started, true)
    assert.equal(answer.reason, 'early-restore')
    assert.equal(spawnFn.calls.length, 1, 'exactly one helper is started')
    const call = spawnFn.calls[0]
    assert.ok(call.args.includes('-RestoreOnly'), 'it is a one-shot restore')
    assert.ok(!call.args.includes('-SkipRestore'), 'it does not skip its own restore')
    assert.equal(answer.helperFile, path.join(state.dir, WINDOW_HELPER_FILE), 'the helper in the state directory')

    const markerFlag = call.args.indexOf('-RestoreMarker')
    assert.ok(markerFlag > 0, 'it can leave the marker that tells `apply` not to replay')
    assert.equal(call.args[markerFlag + 1], restoreMarkerPath(state.dir), 'the marker in the state directory')
    const stateFlag = call.args.indexOf('-StateFile')
    assert.equal(call.args[stateFlag + 1], path.join(state.dir, WINDOW_STATE_FILE))
    const missFlag = call.args.indexOf('-MissLimit')
    assert.equal(call.args[missFlag + 1], '30', 'the early restore waits a bounded time')
    assert.ok(call.args.includes('-HostPid'), 'the host is named')
    assert.deepEqual(call.options.stdio, ['ignore', 'ignore', 'ignore'], 'nothing holds the host open')

    // THE PENDING MARKER GOES OUT BEFORE THE HELPER STARTS: a hot reload's
    // `apply` runs in the gap, and it has to see that the restore was started.
    assert.ok(markerAtSpawn, 'the marker exists before the helper is started')
    assert.equal(markerAtSpawn.state, 'pending', 'it says the restore was STARTED')
    assert.equal(markerAtSpawn.pid, process.pid, 'it carries the host pid')
    assert.equal(typeof markerAtSpawn.at, 'number', 'and the moment it was started')

    // The one-shot helper never writes: the state file is exactly as seeded.
    const onDisk = JSON.parse(fs.readFileSync(path.join(state.dir, WINDOW_STATE_FILE), 'utf8'))
    assert.deepEqual(onDisk.rect, { x: 120, y: 140, width: 880, height: 660 })
    assert.equal(onDisk.savedAt, '2026-12-09T03:00:00.000Z')
  } finally {
    state.cleanup()
    home.cleanup()
  }
})

test('the early restore is a no-op where it must be', () => {
  const state = tempStateDir()
  const home = tempHarnessHome()
  try {
    const spawnFn = fakeSpawn(fakeChild())
    const common = {
      stateDir: state.dir,
      harnessHome: home.dir,
      spawn: spawnFn,
    }

    const notWindows = bootstrapEarlyWindowState({
      ...common,
      underTest: false,
      platform: 'linux',
      hasIpcChannel: true,
    })
    assert.equal(notWindows.started, false)
    assert.equal(notWindows.reason, 'not-windows')

    const notDesktop = bootstrapEarlyWindowState({
      ...common,
      underTest: false,
      platform: 'win32',
      hasIpcChannel: false,
    })
    assert.equal(notDesktop.reason, 'not-desktop-client')

    const testRun = bootstrapEarlyWindowState({ ...common, platform: 'win32', hasIpcChannel: true })
    assert.equal(testRun.reason, 'under-test', 'a test run never starts a helper')

    const forcedTest = bootstrapEarlyWindowState({
      ...common,
      platform: 'win32',
      hasIpcChannel: true,
      underTest: true,
    })
    assert.equal(forcedTest.reason, 'under-test')

    const nothing = bootstrapEarlyWindowState({
      ...common,
      platform: 'win32',
      hasIpcChannel: true,
      underTest: false,
    })
    assert.equal(nothing.reason, 'nothing-remembered', 'nothing remembered, nothing started')

    const noHome = bootstrapEarlyWindowState({
      stateDir: '',
      env: {},
      homedir() {
        throw new Error('no home')
      },
      platform: 'win32',
      hasIpcChannel: true,
      underTest: false,
      spawn: spawnFn,
    })
    assert.equal(noHome.reason, 'early-restore-failed', 'a home that cannot be resolved is reported, not thrown')

    assert.equal(spawnFn.calls.length, 0, 'nothing was started')
    assert.equal(fs.existsSync(path.join(state.dir, WINDOW_HELPER_FILE)), false, 'no helper file either')
  } finally {
    state.cleanup()
    home.cleanup()
  }
})

test('the early restore is not started for a host that is gone', () => {
  const state = tempStateDir()
  const home = tempHarnessHome()
  try {
    fs.writeFileSync(path.join(state.dir, WINDOW_STATE_FILE), JSON.stringify({
      rect: { x: 10, y: 20, width: 900, height: 700 },
      maximized: false,
    }), 'utf8')
    const spawnFn = fakeSpawn(fakeChild())
    const answer = bootstrapEarlyWindowState({
      stateDir: state.dir,
      harnessHome: home.dir,
      platform: 'win32',
      hasIpcChannel: true,
      underTest: false,
      hostPid: 4242,
      isAlive: () => false,
      spawn: spawnFn,
    })
    assert.equal(answer.started, false)
    assert.equal(answer.reason, 'host-gone')
    assert.equal(spawnFn.calls.length, 0, 'nothing to restore an already-gone host')
  } finally {
    state.cleanup()
    home.cleanup()
  }
})

test('a fresh early-restore marker makes the long-lived helper skip the restore', () => {
  const state = tempStateDir()
  const home = tempHarnessHome()
  try {
    fs.writeFileSync(
      restoreMarkerPath(state.dir),
      JSON.stringify({ pid: process.pid, at: Date.now() }),
      'utf8',
    )
    const ctx = fakeCtx()
    const spawnFn = fakeSpawn(fakeChild())
    const answer = startWindowState(ctx, {
      stateDir: state.dir,
      harnessHome: home.dir,
      platform: 'win32',
      hasIpcChannel: true,
      hostPid: process.pid,
      spawn: spawnFn,
      log: { info() {}, warn() {} },
    })

    assert.equal(answer.started, true)
    assert.equal(answer.restoredEarly, true, 'the early restore of this boot is recognised')
    const args = spawnFn.calls[0].args
    assert.ok(args.includes('-SkipRestore'), 'the long-lived helper must not apply again')
    assert.ok(!args.includes('-RestoreOnly'), 'the long-lived helper is not a one-shot')
  } finally {
    state.cleanup()
    home.cleanup()
  }
})

test('a marker from before this boot or from another process does not skip the restore', () => {
  // SAME PID, BUT WRITTEN BEFORE THIS PROCESS STARTED: a recycled pid must not
  // make the helper skip the restore and leave the window at the default size.
  const state = tempStateDir()
  const home = tempHarnessHome()
  const other = tempStateDir()
  const otherHome = tempHarnessHome()
  try {
    const beforeBoot = Date.now() - Math.floor(process.uptime() * 1000) - 60_000
    fs.writeFileSync(
      restoreMarkerPath(state.dir),
      JSON.stringify({ pid: process.pid, at: beforeBoot }),
      'utf8',
    )
    const firstCtx = fakeCtx()
    const firstSpawn = fakeSpawn(fakeChild())
    const first = startWindowState(firstCtx, {
      stateDir: state.dir,
      harnessHome: home.dir,
      platform: 'win32',
      hasIpcChannel: true,
      hostPid: process.pid,
      spawn: firstSpawn,
      log: { info() {}, warn() {} },
    })
    assert.equal(first.restoredEarly, false, 'a marker from before this boot is stale')
    assert.ok(!firstSpawn.calls[0].args.includes('-SkipRestore'))

    // ANOTHER PROCESS'S MARKER is not this boot's restore either.
    fs.writeFileSync(
      restoreMarkerPath(other.dir),
      JSON.stringify({ pid: 999999, at: Date.now() }),
      'utf8',
    )
    const secondCtx = fakeCtx()
    const secondSpawn = fakeSpawn(fakeChild())
    const second = startWindowState(secondCtx, {
      stateDir: other.dir,
      harnessHome: otherHome.dir,
      platform: 'win32',
      hasIpcChannel: true,
      hostPid: process.pid,
      spawn: secondSpawn,
      log: { info() {}, warn() {} },
    })
    assert.equal(second.restoredEarly, false, 'another process did not restore for this host')
    assert.ok(!secondSpawn.calls[0].args.includes('-SkipRestore'))
  } finally {
    state.cleanup()
    home.cleanup()
    other.cleanup()
    otherHome.cleanup()
  }
})

test('a one-shot that gives up takes its pending marker back', () => {
  // A pending marker left after a TIMEOUT would tell `apply` "the restore was
  // started" and the window would stay at its default size for the run.
  const timeoutExit = HELPER_SCRIPT.indexOf('exit 0')
  const markerWrite = HELPER_SCRIPT.indexOf('$RestoreMarker -ne')
  assert.ok(timeoutExit > 0 && markerWrite > 0, 'both branches are in the script')
  assert.ok(timeoutExit < markerWrite, 'the bounded wait exits before the done marker')
  assert.ok(HELPER_SCRIPT.includes('$restoreWaits -lt 20'), 'the wait is bounded')
  assert.ok(
    HELPER_SCRIPT.includes('Remove-RestoreMarker\n      exit 0'),
    'the timeout takes the pending marker back before it exits',
  )
  assert.ok(
    HELPER_SCRIPT.includes('if ($RestoreOnly) { Remove-RestoreMarker }'),
    'leaving the loop without a done marker (host gone / window never found) does too',
  )
  assert.ok(
    HELPER_SCRIPT.includes("state = 'done'"),
    'the successful marker says the restore FINISHED',
  )
})

test('a hot reload cannot apply the geometry twice: the pending marker is enough', () => {
  // THE REAL RACE (2026-12-09 13:57): the long-lived helper started WITHOUT
  // `-SkipRestore` while the one-shot helper was still compiling, so the
  // geometry was applied twice. The import must make "the restore was
  // STARTED" visible before that gap.
  const state = tempStateDir()
  const home = tempHarnessHome()
  try {
    fs.writeFileSync(path.join(state.dir, WINDOW_STATE_FILE), JSON.stringify({
      rect: { x: 60, y: 70, width: 900, height: 700 },
      maximized: false,
      dpi: 96,
      savedAt: '2026-12-09T03:00:00.000Z',
    }), 'utf8')

    const earlySpawn = fakeSpawn(fakeChild())
    const early = bootstrapEarlyWindowState({
      stateDir: state.dir,
      harnessHome: home.dir,
      platform: 'win32',
      hasIpcChannel: true,
      underTest: false,
      hostPid: process.pid,
      parentPid: 0,
      spawn: earlySpawn,
    })
    assert.equal(early.started, true)

    // HOT RELOAD: `apply` runs milliseconds later, before the one-shot helper
    // could have written its `done` marker.
    const applySpawn = fakeSpawn(fakeChild())
    const applied = startWindowState(fakeCtx(), {
      stateDir: state.dir,
      harnessHome: home.dir,
      platform: 'win32',
      hasIpcChannel: true,
      hostPid: process.pid,
      spawn: applySpawn,
      log: { info() {}, warn() {} },
    })

    assert.equal(applied.restoredEarly, true, 'a STARTED restore is enough for `apply`')
    assert.ok(
      applySpawn.calls[0].args.includes('-SkipRestore'),
      'the long-lived helper must not apply the geometry a second time',
    )
    const marker = readRestoreMarker(state.dir)
    assert.equal(marker.state, 'pending', 'the one-shot has not finished yet')
  } finally {
    state.cleanup()
    home.cleanup()
  }
})

test('a pending marker counts only while the one-shot can still be working', () => {
  const now = Date.now()
  const hostStart = now - 60_000
  const options = { hostPid: process.pid, now, hostStart }

  assert.equal(
    markerAnnouncesRestore({ pid: process.pid, at: now - 5_000, state: 'pending' }, options),
    true,
    'a fresh pending marker is a restore that was started',
  )
  assert.equal(
    markerAnnouncesRestore(
      { pid: process.pid, at: now - RESTORE_PENDING_MAX_AGE_MS - 1_000, state: 'pending' },
      options,
    ),
    false,
    'a pending marker that died is not trusted -- `apply` replays the geometry',
  )
  assert.equal(
    markerAnnouncesRestore(
      { pid: process.pid, at: now - RESTORE_PENDING_MAX_AGE_MS - 1_000, state: 'done' },
      options,
    ),
    true,
    'a finished restore stays valid for the whole boot',
  )
  assert.equal(
    markerAnnouncesRestore({ pid: 999999, at: now - 5_000, state: 'done' }, options),
    false,
    'another process did not restore for this host',
  )
  assert.equal(
    markerAnnouncesRestore({ pid: process.pid, at: hostStart - 6_000, state: 'done' }, options),
    false,
    'a marker cannot predate the boot (a recycled pid must not suppress it)',
  )
  assert.equal(markerAnnouncesRestore(null, options), false)
})

test('a one-shot that cannot start takes its pending marker back', () => {
  const state = tempStateDir()
  const home = tempHarnessHome()
  try {
    fs.writeFileSync(path.join(state.dir, WINDOW_STATE_FILE), JSON.stringify({
      rect: { x: 10, y: 20, width: 900, height: 700 },
      maximized: false,
    }), 'utf8')
    const answer = bootstrapEarlyWindowState({
      stateDir: state.dir,
      harnessHome: home.dir,
      platform: 'win32',
      hasIpcChannel: true,
      underTest: false,
      hostPid: process.pid,
      spawn() {
        throw new Error('powershell is not here')
      },
    })

    assert.equal(answer.started, false)
    assert.equal(answer.reason, 'helper-not-started')
    assert.equal(
      fs.existsSync(restoreMarkerPath(state.dir)),
      false,
      'the pending marker is taken back so `apply` replays the geometry',
    )
  } finally {
    state.cleanup()
    home.cleanup()
  }
})

test('the module import itself never restores during a test run', () => {
  // The side effect at import time must be a no-op here. (When this file is
  // run through `node --test` the guard answers `under-test`; a bare Node
  // process has no IPC channel and answers `not-desktop-client`.)
  assert.equal(EARLY_WINDOW_STATE.started, false)
  assert.ok(
    ['under-test', 'not-desktop-client'].includes(EARLY_WINDOW_STATE.reason),
    'the import-time restore is guarded: ' + EARLY_WINDOW_STATE.reason,
  )
})
