import './_tmp-guard.mjs'
/**
 * 「DSH 这次启动有没有走完」的记录（task T1）。
 *
 * 这份测试盯住的是**三件不能错的事**：
 *
 *   ① 读永远不抛。读不到就是 null / crashed:false——启动流程最脆弱的时候
 *      （正在起不来），本插件恰恰是最不该再抛一个异常的时候。
 *   ② 写是原子的。目录里只许剩下 boot-state.json，半截的临时文件不许有：
 *      一次半截的写会让人误判「上次崩了」，然后白回滚一次好配置。
 *   ③ 分类不猜。认不出来就是 'unknown'——猜出来的分类会把人引到错的文件上。
 *
 * 临时目录一律用 os.tmpdir() + mkdtempSync（绝不去碰用户正在用的真实 profile）。
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  BOOT_STATE_FILE,
  BOOT_STATES,
  STARTUP_CLASSIFICATIONS,
  STARTUP_OK_DELAY_MS,
  bootStatePath,
  classifyStartupFailure,
  detectPreviousCrash,
  isStartupOverdue,
  normalizeClassification,
  readBootState,
  summaryOf,
  writeBootOk,
  writeBootStarting,
} from '../lib/boot-state.js'

/** 一个空的临时状态目录（跑完自动删）。 */
function makeStateDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ar-boot-state-'))
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }) } catch {} })
  return dir
}

/** 把一段坏内容写进状态文件（模拟磁盘上留下的半截记录）。 */
function writeRaw(stateDir, text) {
  fs.writeFileSync(path.join(stateDir, BOOT_STATE_FILE), text, 'utf8')
}

/* ------------------------------------------------------------------ *
 * ① 读不到就是读不到——永远不抛。
 * ------------------------------------------------------------------ */

test('① an empty directory reads back as null (no throw)', (t) => {
  const stateDir = makeStateDir(t)
  assert.equal(readBootState(stateDir), null, 'nothing was written yet, so there is nothing to report')
  assert.equal(detectPreviousCrash(stateDir).crashed, false, 'no record is no evidence, not a crash')
})

test('② a broken JSON file reads back as null instead of throwing', (t) => {
  const stateDir = makeStateDir(t)
  writeRaw(stateDir, '{ this is not json ')
  assert.doesNotThrow(() => readBootState(stateDir), 'a broken record must not take the caller down')
  assert.equal(readBootState(stateDir), null, 'and it is reported as "no record"')
  assert.equal(detectPreviousCrash(stateDir).crashed, false, 'a broken record is not a crash either')
})

test('③ a JSON file that is not an object reads back as null', (t) => {
  const stateDir = makeStateDir(t)
  writeRaw(stateDir, '[]')
  assert.equal(readBootState(stateDir), null, 'an array is not a boot record')
  writeRaw(stateDir, '"[]"')
  assert.equal(readBootState(stateDir), null, 'a JSON string is not a boot record either')
  writeRaw(stateDir, '42')
  assert.equal(readBootState(stateDir), null, 'a number is not a boot record')
})

test('④ a missing or nonsensical stateDir reads back as null', () => {
  assert.equal(readBootState(''), null)
  assert.equal(readBootState(null), null)
  assert.equal(readBootState(undefined), null)
  assert.equal(readBootState(123), null)
  assert.equal(bootStatePath(''), '', 'no directory means no path')
})

/* ------------------------------------------------------------------ *
 * ② 崩溃的判据只有一条：磁盘上留着 'starting'。
 * ------------------------------------------------------------------ */

test('⑤ a "starting" record that never became "ok" means the previous boot crashed', (t) => {
  const stateDir = makeStateDir(t)
  const at = Date.now() - 5000
  const written = writeBootStarting(stateDir, { at, bootId: 'boot-42', pid: 4242 })
  assert.equal(written.ok, true, 'the write succeeded: ' + String(written.error))

  const crash = detectPreviousCrash(stateDir)
  assert.equal(crash.crashed, true, 'the previous boot never finished')
  assert.equal(crash.since, at, 'and we know when it started')
  assert.equal(crash.bootId, 'boot-42', 'and which boot it was')
})

test('⑥ a "starting" record followed by "ok" means the previous boot finished', (t) => {
  const stateDir = makeStateDir(t)
  const at = Date.now() - 5000
  writeBootStarting(stateDir, { at, bootId: 'boot-42', pid: 4242 })
  const ok = writeBootOk(stateDir, { at: Date.now(), bootId: 'boot-42' })
  assert.equal(ok.ok, true, 'the write succeeded: ' + String(ok.error))

  const crash = detectPreviousCrash(stateDir)
  assert.equal(crash.crashed, false, 'the boot finished, so it did not crash')

  const record = readBootState(stateDir)
  assert.equal(record.state, BOOT_STATES.OK, 'the record says "ok"')
  assert.equal(record.at, at, 'and it keeps the moment the boot started')
  assert.equal(record.pid, 4242, 'and the pid of that boot')
  assert.equal(record.bootId, 'boot-42', 'and its boot id')
  assert.ok(Number.isFinite(record.okAt), 'and it says when the boot finished')
})

/* ------------------------------------------------------------------ *
 * ③ 写是原子的：目录里只许剩下 boot-state.json。
 * ------------------------------------------------------------------ */

test('⑦ the write leaves no .tmp- leftovers behind', (t) => {
  const stateDir = makeStateDir(t)
  writeBootStarting(stateDir, { at: Date.now(), bootId: 'boot-7', pid: 7 })
  writeBootOk(stateDir, { at: Date.now(), bootId: 'boot-7' })

  const entries = fs.readdirSync(stateDir)
  assert.deepEqual(entries, [BOOT_STATE_FILE], 'the directory holds the record and nothing else: ' + JSON.stringify(entries))
  assert.equal(
    entries.filter((name) => name.includes('.tmp-')).length,
    0,
    'a half-written temporary file would read back as "the boot crashed"',
  )
})

test('⑧ a failed write reports { ok: false, error } instead of throwing', (t) => {
  const stateDir = makeStateDir(t)
  const blocker = path.join(stateDir, 'blocker')
  fs.writeFileSync(blocker, 'i am a file, not a directory', 'utf8')

  const result = writeBootStarting(path.join(blocker, 'nested'), { at: Date.now() })
  assert.equal(result.ok, false, 'the write could not succeed')
  assert.equal(typeof result.error, 'string', 'and it says why: ' + String(result.error))
  assert.ok(result.error.length > 0, 'the reason is not empty')

  const empty = writeBootStarting('', { at: Date.now() })
  assert.equal(empty.ok, false, 'no directory means no write')
  assert.equal(typeof empty.error, 'string', 'and it says why')
})

/* ------------------------------------------------------------------ *
 * ④ 分类：认得出来就说，认不出来就说不知道。
 * ------------------------------------------------------------------ */

test('⑨ the four known startup failures each get their own classification', () => {
  assert.equal(
    classifyStartupFailure('ERROR failed to parse session log: C:/Users/x/.dsh/sessions/s-42.jsonl'),
    'session-log-corrupt',
    'a session log that cannot be parsed is a corrupt session log',
  )
  assert.equal(
    classifyStartupFailure('ERROR failed to load bundle @deepseek-ai/dsh-bundle: Cannot find module'),
    'bundle-parse-failed',
    'a bundle that cannot be loaded is a bundle parse failure',
  )
  assert.equal(
    classifyStartupFailure('ERROR EEXIST: file already exists, patch tree conflict at C:/profiles/desktop/patches'),
    'patch-tree-conflict',
    'a patch tree that clashes is a patch tree conflict',
  )
  assert.equal(
    classifyStartupFailure('INFO dsh web is listening on http://127.0.0.1:54008'),
    'unknown',
    'text that names no known failure is honestly "unknown"',
  )
})

test('⑩ text that names no known failure is never guessed into one', () => {
  assert.equal(classifyStartupFailure(''), 'unknown', 'no text is no classification')
  assert.equal(classifyStartupFailure(null), 'unknown')
  assert.equal(classifyStartupFailure(undefined), 'unknown')
  assert.equal(classifyStartupFailure('everything is fine'), 'unknown')
  assert.equal(classifyStartupFailure('the session started and the bundle loaded'), 'unknown')
})

test('⑪ the classification set is the single source of truth', () => {
  assert.ok(Object.isFrozen(STARTUP_CLASSIFICATIONS), 'the set is frozen')
  assert.ok(STARTUP_CLASSIFICATIONS.includes('unknown'), 'and "unknown" is part of it')
  assert.equal(normalizeClassification('session-log-corrupt'), 'session-log-corrupt', 'a known value survives')
  assert.equal(normalizeClassification('made-up'), 'unknown', 'a value nobody declared is dropped')
  assert.equal(normalizeClassification(null), 'unknown')
  assert.equal(
    classifyStartupFailure('ERROR failed to parse session log'),
    'session-log-corrupt',
    'and a classification that came out of the rules is inside the set too',
  )
})

/* ------------------------------------------------------------------ *
 * ⑤ 摘要、超时判定、路径。
 * ------------------------------------------------------------------ */

test('⑫ the summary says what the record says — and nothing more', () => {
  assert.equal(summaryOf(null), '没有启动记录', 'no record says so')
  assert.match(summaryOf({ state: BOOT_STATES.OK, at: 1, okAt: 2 }), /正常完成/)
  assert.match(summaryOf({ state: BOOT_STATES.STARTING, at: 2 }), /没有走完/)
  assert.match(summaryOf({ state: 'weird' }), /未知/)
})

test('⑬ a boot that stays "starting" past STARTUP_OK_DELAY_MS is overdue', () => {
  const at = Date.now()
  assert.equal(isStartupOverdue({ state: BOOT_STATES.STARTING, at }, at), false, 'just started is not overdue')
  assert.equal(
    isStartupOverdue({ state: BOOT_STATES.STARTING, at }, at + STARTUP_OK_DELAY_MS),
    true,
    'one window later it is',
  )
  assert.equal(isStartupOverdue({ state: BOOT_STATES.OK, at }, at + STARTUP_OK_DELAY_MS), false, 'a finished boot is never overdue')
  assert.equal(isStartupOverdue(null), false, 'no record is no overdue')
})

test('⑭ the record lives where the caller expects it', (t) => {
  const stateDir = makeStateDir(t)
  assert.equal(bootStatePath(stateDir), path.join(stateDir, BOOT_STATE_FILE))
  assert.equal(BOOT_STATE_FILE, 'boot-state.json')
  assert.equal(STARTUP_OK_DELAY_MS, 30_000)
})

test('⑮ this module may not depend on DSH — the out-of-band page loads it', () => {
  const here = path.dirname(fileURLToPath(import.meta.url))
  const source = fs.readFileSync(path.join(here, '..', 'lib', 'boot-state.js'), 'utf8')
  // 只查**真的依赖**（import / require / 动态 import），注释里提到 DSH 不算。
  const dependency = /(?:from|import|require)\s*\(?\s*['"](@deepseek[^'"]*)['"]/g
  const found = [...source.matchAll(dependency)].map((match) => match[1])
  assert.deepEqual(found, [], 'one DSH dependency and the whole plan is void: ' + JSON.stringify(found))
  // 只许 node 内置模块。
  const imports = [...source.matchAll(/from\s+'([^']+)'/g)].map((match) => match[1])
  for (const specifier of imports) {
    assert.ok(
      specifier.startsWith('node:'),
      'a non-builtin import would drag DSH in with it: ' + specifier,
    )
  }
})
