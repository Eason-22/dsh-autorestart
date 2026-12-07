import './_tmp-guard.mjs'
import { isolateMarketState } from './_market-isolation.mjs'
/**
 * THE BOOT MARKER AND THE AUTOMATIC ROLLBACK (task T3).
 *
 * 这份测试盯住的是**六件不能错的事**：
 *
 *   ① 第一次启动（磁盘上没有 boot-state.json）**不是**崩溃，什么都不回滚。
 *   ② 上次崩了会自动回滚——但**回滚前坏配置已经另存**，误判了还能还原。
 *   ③ 另存失败时**不许**回滚：没有退路就不许动。
 *   ④ 回滚目标有优先级：proven copy 优先，没有才用时间倒序第一份并标
 *      `verified: false`。
 *   ⑤ 三十秒那个定时器**必须 unref**，否则它会把进程拖住不放。
 *   ⑥ 写 boot-state 抛错时**插件仍能加载**——救援时崩溃比不救更糟。
 *
 * 另外两条是「防误伤」：
 *
 *   ⑦ 崩溃记录**必须绑住是哪个 profile**：A 实例的崩溃不许让 B 实例回滚。
 *   ⑧ 测试跑的时候**绝不许**往临时目录以外写（用户正在用的真实 profile）。
 *
 * 临时目录一律用 os.tmpdir() + mkdtempSync（绝不去碰用户正在用的真实 profile）。
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  apply,
  AUTO_ROLLBACK_RECORD_FILE,
  PRE_AUTO_ROLLBACK_DIR,
  profileBindingOf,
  runBootStateWiring,
} from '../index.js'
import {
  BOOT_STATES,
  STARTUP_OK_DELAY_MS,
  readBootState,
  writeBootStarting,
} from '../lib/boot-state.js'

// THE MARKET OF THIS MACHINE MUST NOT REACH THESE TESTS (2026-12-07). The gate
// reads the plugin market's queue log and its status route, and both live on
// the machine the suite runs on — so the colour of a test would depend on
// whether THIS machine happened to have an update queued. See
// test/_market-isolation.mjs.
isolateMarketState()

// THE TEST SIGNAL. Node sets it for every test file; it is set here as well so
// the guard that keeps a test run out of the real profile is always on.
const savedTestContext = process.env.NODE_TEST_CONTEXT
process.env.NODE_TEST_CONTEXT = savedTestContext || 'child-v8'

const BROKEN_CONFIG = 'rows:\n  - id: broken\n'
const GOOD_CONFIG = 'rows:\n  - id: good\n'

/** A fresh temporary directory (never the machine's real profile). */
function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }) } catch {} })
  return dir
}

/** A state directory with nothing in it. */
function makeStateDir(t) {
  return makeTempDir(t, 'dsh-ar-boot-wiring-')
}

/** A profile directory that holds a broken configuration. */
function makeProfile(t, content = BROKEN_CONFIG) {
  const dir = makeTempDir(t, 'dsh-ar-boot-profile-')
  fs.writeFileSync(path.join(dir, 'cordis.patch.yml'), content, 'utf8')
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'broken' }), 'utf8')
  return dir
}

/**
 * One copy on disk: the manifest that makes it a copy, the meta that says
 * whether a boot has proven it, and the configuration itself.
 */
function seedCopy(backups, name, { content = GOOD_CONFIG, proven = true } = {}) {
  const dir = path.join(backups, name)
  fs.mkdirSync(path.join(dir, 'config'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'config', 'cordis.patch.yml'), content, 'utf8')
  fs.writeFileSync(path.join(dir, 'config', 'package.json'), JSON.stringify({ name: name }), 'utf8')
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({
    at: 1_700_000_000_000,
    atLocal: null,
    bytes: 10,
    files: ['cordis.patch.yml'],
    includePlugins: false,
  }), 'utf8')
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({
    kind: 'known-good',
    at: 1_700_000_000_000,
    trigger: proven ? 'first-install' : 'pre-restart',
    boot: proven
      ? { started: true, contentMatched: true }
      : { started: false, contentMatched: false },
    intervention: proven ? false : null,
  }), 'utf8')
  return dir
}

/**
 * THE MARKER A CRASHED BOOT LEAVES BEHIND.
 *
 * The boot id carries the fingerprint of the profile it belongs to, so the
 * next boot can tell "this crash is mine" from "this crash is another
 * profile's".
 */
function seedCrashedBoot(stateDir, profileDir, { sameProcess = false } = {}) {
  writeBootStarting(stateDir, {
    at: Date.now() - 60_000,
    bootId: 'previous-boot@' + profileBindingOf(profileDir),
    pid: sameProcess ? process.pid : process.pid + 1,
  })
}

/** A timer that never fires and never holds anything. */
function inertTimer() {
  return { unref() {} }
}

/** The record the automatic rollback leaves behind. */
function readRollbackRecord(stateDir) {
  const file = path.join(stateDir, AUTO_ROLLBACK_RECORD_FILE)
  if (!fs.existsSync(file)) return null
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

/* ------------------------------------------------------------------ *
 * ① 第一次启动不是崩溃。
 * ------------------------------------------------------------------ */

test('① a first boot (no boot-state.json) never rolls anything back', (t) => {
  const stateDir = makeStateDir(t)
  const profile = makeProfile(t)
  const backups = makeTempDir(t, 'dsh-ar-boot-backups-')

  const outcome = runBootStateWiring({
    stateDir,
    profileDir: profile,
    backupsDir: backups,
    setTimeout: () => inertTimer(),
  })

  assert.equal(outcome.crashed, false, 'no record is no evidence, not a crash')
  assert.equal(outcome.rolledBack, false)
  assert.equal(outcome.savedBrokenTo, null)
  assert.equal(
    fs.existsSync(path.join(stateDir, AUTO_ROLLBACK_RECORD_FILE)),
    false,
    'a boot that did not crash leaves no rollback record',
  )
  assert.equal(
    fs.existsSync(path.join(stateDir, PRE_AUTO_ROLLBACK_DIR)),
    false,
    'and it saves nothing',
  )
  assert.equal(
    fs.readFileSync(path.join(profile, 'cordis.patch.yml'), 'utf8'),
    BROKEN_CONFIG,
    'the profile is left exactly as it was',
  )
  const marker = readBootState(stateDir)
  assert.equal(marker.state, BOOT_STATES.STARTING, 'but the boot itself is recorded')
})

/* ------------------------------------------------------------------ *
 * ② 上次崩了 → 自动回滚；坏配置先另存。
 * ------------------------------------------------------------------ */

test('② a crashed previous boot is rolled back, and the broken configuration was saved first', (t) => {
  const stateDir = makeStateDir(t)
  const profile = makeProfile(t)
  const backups = makeTempDir(t, 'dsh-ar-boot-backups-')
  seedCopy(backups, '2026-01-02T00-00-00-000Z', { content: GOOD_CONFIG })
  seedCrashedBoot(stateDir, profile)

  const outcome = runBootStateWiring({
    stateDir,
    profileDir: profile,
    backupsDir: backups,
    setTimeout: () => inertTimer(),
  })

  assert.equal(outcome.crashed, true, 'the crash was found')
  assert.equal(outcome.rolledBack, true, 'and the profile was rolled back')

  // THE WAY BACK EXISTS.
  assert.ok(outcome.savedBrokenTo, 'the broken configuration was saved before the rollback')
  assert.equal(
    fs.readFileSync(path.join(outcome.savedBrokenTo, 'cordis.patch.yml'), 'utf8'),
    BROKEN_CONFIG,
    'and the saved copy really holds what was there',
  )

  // AND THE PROFILE NOW HOLDS THE GOOD COPY.
  assert.equal(fs.readFileSync(path.join(profile, 'cordis.patch.yml'), 'utf8'), GOOD_CONFIG)

  // AND THE RECORD SAYS WHAT HAPPENED.
  const record = readRollbackRecord(stateDir)
  assert.equal(record.ok, true)
  assert.equal(record.savedBrokenTo, outcome.savedBrokenTo)
  assert.ok(record.target, 'the record names the copy it used')
  assert.ok(Number.isFinite(record.crashedSince), 'and when the crash happened')
  assert.deepEqual(
    Object.keys(record).sort(),
    ['at', 'classification', 'crashedSince', 'error', 'ok', 'restored', 'savedBrokenTo', 'target', 'verified'],
    'the record carries exactly the agreed keys',
  )
})

/* ------------------------------------------------------------------ *
 * ③ 另存失败 → 不回滚。
 * ------------------------------------------------------------------ */

test('③ when the broken configuration cannot be saved, nothing is rolled back', (t) => {
  const stateDir = makeStateDir(t)
  const profile = makeProfile(t)
  const backups = makeTempDir(t, 'dsh-ar-boot-backups-')
  seedCopy(backups, '2026-01-02T00-00-00-000Z', { content: GOOD_CONFIG })
  seedCrashedBoot(stateDir, profile)

  const brokenFs = {
    ...fs,
    mkdirSync: (target, options) => {
      if (String(target).includes(PRE_AUTO_ROLLBACK_DIR)) throw new Error('the disk said no')
      return fs.mkdirSync(target, options)
    },
  }

  const outcome = runBootStateWiring({
    stateDir,
    profileDir: profile,
    backupsDir: backups,
    fs: brokenFs,
    setTimeout: () => inertTimer(),
  })

  assert.equal(outcome.rolledBack, false, 'without a way back, nothing is rolled back')
  assert.match(outcome.error, /could not be saved/)
  assert.equal(
    fs.readFileSync(path.join(profile, 'cordis.patch.yml'), 'utf8'),
    BROKEN_CONFIG,
    'the profile is untouched',
  )
  const record = readRollbackRecord(stateDir)
  assert.equal(record.ok, false, 'and the record says it did not happen')
  assert.match(record.error, /could not be saved/)
})

/* ------------------------------------------------------------------ *
 * ④ 回滚目标的优先级。
 * ------------------------------------------------------------------ */

test('④ a proven copy comes first; without one the newest copy is used and is marked unproven', (t) => {
  // (a) A PROVEN COPY EXISTS — it wins, even though it is not the newest.
  {
    const stateDir = makeStateDir(t)
    const profile = makeProfile(t)
    const backups = makeTempDir(t, 'dsh-ar-boot-backups-')
    const proven = seedCopy(backups, '2026-01-01T00-00-00-000Z', { content: 'rows:\n  - id: proven\n', proven: true })
    seedCopy(backups, '2026-01-02T00-00-00-000Z', { content: 'rows:\n  - id: newer\n', proven: false })
    seedCrashedBoot(stateDir, profile)

    const outcome = runBootStateWiring({
      stateDir,
      profileDir: profile,
      backupsDir: backups,
      setTimeout: () => inertTimer(),
    })

    assert.equal(outcome.verified, true, 'the copy a boot has proven is used')
    assert.equal(outcome.target, proven)
    assert.equal(fs.readFileSync(path.join(profile, 'cordis.patch.yml'), 'utf8'), 'rows:\n  - id: proven\n')
    assert.equal(readRollbackRecord(stateDir).verified, true)
  }

  // (b) NO PROVEN COPY — the newest one is used, and the record says so.
  {
    const stateDir = makeStateDir(t)
    const profile = makeProfile(t)
    const backups = makeTempDir(t, 'dsh-ar-boot-backups-')
    seedCopy(backups, '2026-01-01T00-00-00-000Z', { content: 'rows:\n  - id: older\n', proven: false })
    const newest = seedCopy(backups, '2026-01-02T00-00-00-000Z', { content: 'rows:\n  - id: newer\n', proven: false })
    seedCrashedBoot(stateDir, profile)

    const outcome = runBootStateWiring({
      stateDir,
      profileDir: profile,
      backupsDir: backups,
      setTimeout: () => inertTimer(),
    })

    assert.equal(outcome.verified, false, '"newest" is not "good", and the record says so')
    assert.equal(outcome.target, newest)
    assert.equal(fs.readFileSync(path.join(profile, 'cordis.patch.yml'), 'utf8'), 'rows:\n  - id: newer\n')
    assert.equal(readRollbackRecord(stateDir).verified, false)
  }
})

/* ------------------------------------------------------------------ *
 * ⑤ 定时器必须 unref。
 * ------------------------------------------------------------------ */

test('⑤ the boot timer is unref-ed, and it writes "ok" when it fires', (t) => {
  const stateDir = makeStateDir(t)
  const profile = makeProfile(t)
  const backups = makeTempDir(t, 'dsh-ar-boot-backups-')

  let unrefCalls = 0
  let scheduled = null
  let scheduledDelay = null
  const fakeSetTimeout = (fn, delay) => {
    scheduled = fn
    scheduledDelay = delay
    return { unref: () => { unrefCalls += 1 } }
  }

  runBootStateWiring({
    stateDir,
    profileDir: profile,
    backupsDir: backups,
    setTimeout: fakeSetTimeout,
  })

  assert.equal(unrefCalls, 1, 'the timer was unref-ed, so it cannot hold the process')
  assert.equal(scheduledDelay, STARTUP_OK_DELAY_MS, 'and it waits exactly as long as agreed')
  assert.equal(readBootState(stateDir).state, BOOT_STATES.STARTING)

  scheduled()
  const after = readBootState(stateDir)
  assert.equal(after.state, BOOT_STATES.OK, 'once the startup really finished, the boot is "ok"')
  assert.ok(Number.isFinite(after.okAt))
})

/* ------------------------------------------------------------------ *
 * ⑥ 写 boot-state 抛错时，插件仍能加载。
 * ------------------------------------------------------------------ */

test('⑥ a failure while writing the boot marker never stops the plugin from loading', (t) => {
  const stateDir = makeStateDir(t)
  const stateFile = path.join(stateDir, 'state.json')

  // The wiring itself: the failure is reported, never thrown.
  const outcome = runBootStateWiring({
    stateDir,
    profileDir: makeProfile(t),
    backupsDir: makeTempDir(t, 'dsh-ar-boot-backups-'),
    bootState: {
      writeBootStarting() { throw new Error('the disk said no') },
    },
    setTimeout: () => inertTimer(),
  })
  assert.equal(outcome.error.includes('the disk said no'), true)

  // And the plugin: it loads anyway.
  const runtime = apply(fakeContext(), { stateFile, enabled: true, recoveryDelayMs: 0 }, {
    bootState: {
      writeBootStarting() { throw new Error('the disk said no') },
    },
  })
  assert.ok(runtime, 'the plugin loaded')
  assert.equal(runtime.stateFile, stateFile)
})

/* ------------------------------------------------------------------ *
 * ⑦ 崩溃记录必须绑住是哪个 profile。
 * ------------------------------------------------------------------ */

test('⑦ the crash of another profile never rolls this one back', (t) => {
  const stateDir = makeStateDir(t)
  const profile = makeProfile(t)
  const otherProfile = makeTempDir(t, 'dsh-ar-boot-other-profile-')
  const backups = makeTempDir(t, 'dsh-ar-boot-backups-')
  seedCopy(backups, '2026-01-02T00-00-00-000Z', { content: GOOD_CONFIG })
  // The crash on disk belongs to ANOTHER profile.
  seedCrashedBoot(stateDir, otherProfile)

  const outcome = runBootStateWiring({
    stateDir,
    profileDir: profile,
    backupsDir: backups,
    setTimeout: () => inertTimer(),
  })

  assert.equal(outcome.crashed, false, "another profile's crash is not this one's crash")
  assert.equal(outcome.rolledBack, false)
  assert.equal(
    fs.readFileSync(path.join(profile, 'cordis.patch.yml'), 'utf8'),
    BROKEN_CONFIG,
    'the profile is untouched',
  )
})

test('⑧ the marker of this very process is not read as a crash', (t) => {
  const stateDir = makeStateDir(t)
  const profile = makeProfile(t)
  const backups = makeTempDir(t, 'dsh-ar-boot-backups-')
  seedCopy(backups, '2026-01-02T00-00-00-000Z', { content: GOOD_CONFIG })
  // A reload in a running host leaves the marker of THIS process on the disk.
  seedCrashedBoot(stateDir, profile, { sameProcess: true })

  const outcome = runBootStateWiring({
    stateDir,
    profileDir: profile,
    backupsDir: backups,
    setTimeout: () => inertTimer(),
  })

  assert.equal(outcome.crashed, false)
  assert.equal(outcome.rolledBack, false)
  assert.equal(
    fs.readFileSync(path.join(profile, 'cordis.patch.yml'), 'utf8'),
    BROKEN_CONFIG,
    'the profile is untouched',
  )
})

/* ------------------------------------------------------------------ *
 * ⑧ 测试跑的时候绝不许往临时目录以外写。
 * ------------------------------------------------------------------ */

test('⑨ a test run never rolls back into a directory outside the temporary directory', (t) => {
  const stateDir = makeStateDir(t)
  const backups = makeTempDir(t, 'dsh-ar-boot-backups-')
  seedCopy(backups, '2026-01-02T00-00-00-000Z', { content: GOOD_CONFIG })
  // A profile that is NOT inside the temporary directory.
  const outside = path.join(os.homedir(), 'dsh-ar-boot-wiring-never-touched')
  // The crash on disk belongs to THAT profile — so the rollback really wants to
  // run, and only the guard of the test run stops it.
  writeBootStarting(stateDir, {
    at: Date.now() - 60_000,
    bootId: 'previous-boot@' + profileBindingOf(outside),
    pid: process.pid + 1,
  })

  const outcome = runBootStateWiring({
    stateDir,
    profileDir: outside,
    backupsDir: backups,
    setTimeout: () => inertTimer(),
  })

  assert.equal(outcome.crashed, true, 'the crash really is this profile\'s crash')
  assert.equal(outcome.rolledBack, false, 'the rollback is refused')
  assert.match(outcome.error, /outside the temporary directory/)
  assert.equal(fs.existsSync(outside), false, 'and nothing was created there either')
})

/* ------------------------------------------------------------------ *
 * ⑩ 插件加载时确实写下了启动标记。
 * ------------------------------------------------------------------ */

test('⑩ loading the plugin writes the boot marker', (t) => {
  const stateDir = makeStateDir(t)
  const stateFile = path.join(stateDir, 'state.json')

  apply(fakeContext(), { stateFile, enabled: true, recoveryDelayMs: 0 })

  const marker = readBootState(stateDir)
  assert.equal(marker.state, BOOT_STATES.STARTING)
  assert.equal(marker.pid, process.pid)
})

/* ------------------------------------------------------------------ *
 * The host context the plugin is loaded into (the same shape the rest
 * of the suite uses).
 * ------------------------------------------------------------------ */

function fakeContext() {
  return {
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    fiber: { state: 2 },
    agents: { list: () => [], roots: () => [], get: () => undefined },
    goals: { get: () => undefined, resume: () => undefined },
    tools: { register: () => () => {}, guard: () => () => {} },
    on: () => () => {},
    effect: (fn) => { fn(); return () => {} },
    interval: () => () => {},
    timeout: () => () => {},
    get: () => undefined,
  }
}
