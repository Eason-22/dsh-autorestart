// Every temporary directory this file creates is removed when the run ends.
import './_tmp-guard.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { execFileSync } from 'node:child_process'

import {
  EXIT_INTENT_FILE,
  EXIT_INTENT_KINDS,
  EXIT_INTENT_STATES,
  EXIT_INTENT_TTL_MS,
  bindingOfBootId,
  buildExitIntent,
  clearExitIntent,
  consumeExitIntent,
  exitIntentPath,
  isExitIntentLive,
  issueExitIntent,
  judgeExpectedExit,
  prepareExitIntent,
  readExitIntent,
  voidExitIntent,
  writeExitIntent,
} from '../lib/exit-intent.js'
import { DESKTOP_HELPER_EXIT_INTENT_TTL_MS, buildGateScript, scheduleDetachedRestart } from '../lib/restart.js'
import {
  EXIT_INTENT_FILE_NAME,
  SUPERVISOR_REPORT_MERGE_DELAY_MS,
  SUPERVISOR_RESTART_REPORT_FILE,
  clearSupervisorExitIntent,
  runChild,
  runSupervisor,
  writeSupervisorExitIntent,
} from '../supervisor/supervisor.js'
import { acknowledgeSupervisorRestart, requestSupervisorAction } from '../lib/supervisor.js'
import { readRestartRequestRecord } from '../index.js'

const BOOT_ID = 'boot-7f3a@0123456789abcdef'
const PROFILE = '0123456789abcdef'
const PID = 4242
const GENERATION = 7
const REQUESTED_AT = 1797673099322
const REQUEST_KEY = `g${GENERATION}@${REQUESTED_AT}`

function tempStateDir(label = 'dsh-exit-intent-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), label))
}

function identity(overrides = {}) {
  return {
    requestKey: REQUEST_KEY,
    generation: GENERATION,
    requestedAt: REQUESTED_AT,
    kind: EXIT_INTENT_KINDS.DESKTOP_HELPER,
    bootId: BOOT_ID,
    pid: PID,
    profileBinding: PROFILE,
    ...overrides,
  }
}

function judgeOptions(overrides = {}) {
  return { bootId: BOOT_ID, pid: PID, profileBinding: PROFILE, ...overrides }
}

// ---------------------------------------------------------------------------
// 1. THE MODULE: atomic write, tolerant read, clear, prepare/issue/void/consume
// ---------------------------------------------------------------------------

test('buildExitIntent normalizes the record: unknown fields dropped, missing fields null', () => {
  const normalized = buildExitIntent({
    state: 'nonsense',
    kind: 'not-a-kind',
    bootId: '  ',
    pid: -1,
    profileBinding: '',
    preparedAt: '1234',
    extra: 'must be dropped',
    gated: true,
  })
  assert.equal(normalized.version, 1)
  assert.equal(normalized.state, EXIT_INTENT_STATES.PREPARED, 'an unknown state falls back to the safest state')
  assert.equal(normalized.kind, null)
  assert.equal(normalized.bootId, null)
  assert.equal(normalized.pid, null)
  assert.equal(normalized.profileBinding, null)
  assert.equal(normalized.preparedAt, 1234)
  assert.equal(normalized.issuedAt, null)
  assert.equal(normalized.expiresAt, null)
  assert.equal(normalized.gated, true)
  assert.equal('extra' in normalized, false)
  assert.equal(EXIT_INTENT_TTL_MS, 600000)
  assert.equal(bindingOfBootId('boot@abc'), 'abc')
  assert.equal(bindingOfBootId('no-at-sign'), '')
})

test('prepare -> issue writes issued with issuedAt/expiresAt and keeps preparedAt', () => {
  const dir = tempStateDir()
  const prepared = prepareExitIntent(dir, identity({ reason: 'restart requested' }), { now: 1000, ttlMs: 5000 })
  assert.equal(prepared.ok, true)
  assert.equal(prepared.record.state, 'prepared')
  assert.equal(prepared.record.preparedAt, 1000)
  assert.equal(prepared.record.issuedAt, null)
  assert.equal(prepared.record.expiresAt, 6000)

  const issued = issueExitIntent(dir, identity(), { now: 1200, ttlMs: 5000 })
  assert.equal(issued.ok, true)
  assert.equal(issued.record.state, 'issued')
  assert.equal(issued.record.preparedAt, 1000, 'the preparedAt of the prepared record is kept')
  assert.equal(issued.record.issuedAt, 1200)
  assert.equal(issued.record.expiresAt, 6200)

  const onDisk = readExitIntent(dir)
  assert.equal(onDisk.state, 'issued')
  assert.equal(onDisk.kind, 'desktop-helper')
  assert.equal(onDisk.requestKey, REQUEST_KEY)
  assert.equal(onDisk.generation, GENERATION)
  assert.equal(onDisk.requestedAt, REQUESTED_AT)
  assert.equal(onDisk.bootId, BOOT_ID)
  assert.equal(onDisk.pid, PID)
  assert.equal(onDisk.profileBinding, PROFILE)
  assert.equal(onDisk.issuedAt, 1200)
  assert.equal(onDisk.expiresAt, 6200)
  assert.equal(onDisk.preparedAt, 1000)
  assert.equal(onDisk.reason, 'restart requested')
  assert.equal(exitIntentPath(dir), path.join(dir, EXIT_INTENT_FILE))
})

test('the same requestKey cannot be issued twice; disk keeps the FIRST issuedAt', () => {
  const dir = tempStateDir()
  assert.equal(issueExitIntent(dir, identity(), { now: 1000 }).ok, true)
  const again = issueExitIntent(dir, identity(), { now: 999999 })
  assert.equal(again.ok, false)
  assert.equal(again.error, 'already-issued')
  const onDisk = readExitIntent(dir)
  assert.equal(onDisk.state, 'issued')
  assert.equal(onDisk.issuedAt, 1000, 'the first issuedAt is untouched')
  assert.equal(onDisk.expiresAt, 1000 + EXIT_INTENT_TTL_MS)

  // Even after expiry the issued record is not re-issuable: it must be voided first.
  const expiredAgain = issueExitIntent(dir, identity(), { now: 1000 + EXIT_INTENT_TTL_MS + 1 })
  assert.equal(expiredAgain.ok, false)
  assert.equal(expiredAgain.error, 'already-issued')

  // prepare also refuses to overwrite an issued credential of the same request.
  const prep = prepareExitIntent(dir, identity(), { now: 2000 })
  assert.equal(prep.ok, false)
  assert.equal(prep.error, 'already-issued')
  assert.equal(readExitIntent(dir).state, 'issued')
})

test('void releases the requestKey for a new cycle (KEEP-3 retry), other keys start a new cycle', () => {
  const dir = tempStateDir()
  assert.equal(issueExitIntent(dir, identity(), { now: 1000 }).ok, true)
  assert.equal(voidExitIntent(dir, { reason: 'taskkill failed', at: 1100 }), true)
  const voided = readExitIntent(dir)
  assert.equal(voided.state, 'void')
  assert.equal(voided.voidedAt, 1100)
  assert.equal(voided.reason, 'taskkill failed')
  assert.equal(voidExitIntent(dir, { reason: 'again' }), false, 'a void record is not voided twice')

  const retried = prepareExitIntent(dir, identity(), { now: 2000, ttlMs: 5000 })
  assert.equal(retried.ok, true)
  assert.equal(retried.record.state, 'prepared')
  assert.equal(retried.record.preparedAt, 2000)
  const reissued = issueExitIntent(dir, identity(), { now: 2100, ttlMs: 5000 })
  assert.equal(reissued.ok, true)
  assert.equal(reissued.record.state, 'issued')
  assert.equal(reissued.record.issuedAt, 2100)
  assert.equal(reissued.record.expiresAt, 7100)

  // A different requestKey is a new cycle even while the previous one is issued.
  const next = issueExitIntent(dir, identity({
    requestKey: 'g8@2000000000000', generation: 8, requestedAt: 2000000000000,
  }), { now: 3000 })
  assert.equal(next.ok, true)
  assert.equal(next.record.requestKey, 'g8@2000000000000')
  assert.equal(next.record.issuedAt, 3000)
})

test('judgeExpectedExit: every negative case is NOT an expected exit (never excuses a real crash)', () => {
  const base = buildExitIntent({
    ...identity(),
    state: 'issued',
    preparedAt: 1000,
    issuedAt: 1000,
    expiresAt: 1000 + EXIT_INTENT_TTL_MS,
  })
  const at = 2000
  assert.deepEqual(judgeExpectedExit(base, judgeOptions({ now: at })), { expected: true, why: 'ok', state: 'issued' })

  // No credential at all.
  assert.deepEqual(judgeExpectedExit(null, judgeOptions({ now: at })), { expected: false, why: 'no-intent', state: 'none' })

  // State not issued.
  for (const state of ['prepared', 'void', 'consumed']) {
    const result = judgeExpectedExit({ ...base, state }, judgeOptions({ now: at }))
    assert.equal(result.expected, false, state + ' must never be expected')
    assert.equal(result.why, 'not-issued')
  }

  // Expired (at/after expiresAt) and missing expiry.
  assert.equal(judgeExpectedExit(base, judgeOptions({ now: base.expiresAt })).expected, false)
  assert.equal(judgeExpectedExit(base, judgeOptions({ now: base.expiresAt })).why, 'expired')
  assert.equal(judgeExpectedExit(base, judgeOptions({ now: base.expiresAt + 1 })).why, 'expired')
  assert.equal(judgeExpectedExit({ ...base, expiresAt: null }, judgeOptions({ now: at })).expected, false)
  // Caller's tighter ttlMs.
  assert.equal(judgeExpectedExit(base, judgeOptions({ now: 1000 + 500, ttlMs: 400 })).why, 'expired')
  assert.equal(judgeExpectedExit(base, judgeOptions({ now: 1000 + 399, ttlMs: 400 })).expected, true)

  // Wrong bootId — EVEN WITH the same pid.
  const wrongBoot = judgeExpectedExit(base, { bootId: 'boot-other@' + PROFILE, pid: PID, profileBinding: PROFILE, now: at })
  assert.equal(wrongBoot.expected, false)
  assert.equal(wrongBoot.why, 'identity-mismatch')
  // A bare runtime.bootId is not the full boot-state id.
  assert.equal(judgeExpectedExit(base, { bootId: 'boot-7f3a', pid: PID, profileBinding: PROFILE, now: at }).expected, false)

  // Wrong pid — even with the right bootId.
  const wrongPid = judgeExpectedExit(base, judgeOptions({ pid: PID + 1, now: at }))
  assert.equal(wrongPid.expected, false)
  assert.equal(wrongPid.why, 'identity-mismatch')

  // Wrong profile, with and without the profile option.
  const wrongProfile = judgeExpectedExit(base, judgeOptions({ profileBinding: 'ffffffffffffffff', now: at }))
  assert.equal(wrongProfile.expected, false)
  assert.equal(wrongProfile.why, 'profile-mismatch')
  assert.equal(judgeExpectedExit({ ...base, profileBinding: 'otherprofile' }, judgeOptions({ now: at })).expected, false)

  // No identity checked at all never grants expected.
  assert.equal(judgeExpectedExit(base, { now: at }).why, 'identity-unchecked')
  assert.equal(judgeExpectedExit(base, { now: at }).expected, false)

  // Incomplete / malformed records.
  assert.equal(judgeExpectedExit({ ...base, kind: null }, judgeOptions({ now: at })).why, 'invalid-intent')
  assert.equal(judgeExpectedExit({ ...base, requestKey: null, generation: null, requestedAt: null }, judgeOptions({ now: at })).why, 'invalid-intent')
  assert.equal(judgeExpectedExit({ ...base, profileBinding: null }, judgeOptions({ now: at })).why, 'invalid-intent')
  assert.equal(judgeExpectedExit({ ...base, bootId: null, pid: null }, judgeOptions({ now: at })).why, 'invalid-intent')
  // pid-only identity is accepted when the caller only knows the pid.
  assert.equal(judgeExpectedExit(base, { pid: PID, now: at }).expected, true)
  // A pid-only record matches on pid.
  assert.equal(judgeExpectedExit({ ...base, bootId: null }, { pid: PID, now: at }).expected, true)
  assert.equal(judgeExpectedExit({ ...base, bootId: null }, { bootId: BOOT_ID, now: at }).expected, false)
})

test('readExitIntent never throws: missing, bad JSON, non-object, BOM; partial records stay non-expected', () => {
  const dir = tempStateDir()
  assert.equal(readExitIntent(dir), null, 'no file -> null')
  assert.equal(readExitIntent(''), null)
  assert.equal(readExitIntent(null), null)

  const file = path.join(dir, EXIT_INTENT_FILE)
  fs.writeFileSync(file, '{not json', 'utf8')
  assert.equal(readExitIntent(dir), null)
  fs.writeFileSync(file, '[]', 'utf8')
  assert.equal(readExitIntent(dir), null)
  fs.writeFileSync(file, '"just a string"', 'utf8')
  assert.equal(readExitIntent(dir), null)
  fs.writeFileSync(file, 'null', 'utf8')
  assert.equal(readExitIntent(dir), null)

  // A valid record WITH a BOM is still readable.
  fs.writeFileSync(file, '\ufeff' + JSON.stringify({
    version: 1, state: 'issued', kind: 'command', requestKey: REQUEST_KEY,
    generation: GENERATION, requestedAt: REQUESTED_AT, bootId: BOOT_ID, pid: PID,
    profileBinding: PROFILE, preparedAt: 1000, issuedAt: 1000, expiresAt: 1000 + EXIT_INTENT_TTL_MS,
  }), 'utf8')
  const parsed = readExitIntent(dir)
  assert.equal(parsed.state, 'issued')
  assert.equal(parsed.bootId, BOOT_ID)

  // A half-written old record (missing profileBinding / expiresAt) is never expected.
  fs.writeFileSync(file, JSON.stringify({ version: 1, state: 'issued', kind: 'command', requestKey: REQUEST_KEY, bootId: BOOT_ID, pid: PID }), 'utf8')
  const partial = readExitIntent(dir)
  assert.notEqual(partial, null)
  const judged = judgeExpectedExit(partial, judgeOptions({ now: Date.now() }))
  assert.equal(judged.expected, false)
})

test('clearExitIntent removes the file and reports whether anything was removed', () => {
  const dir = tempStateDir()
  assert.equal(clearExitIntent(dir), false, 'nothing to clear')
  assert.equal(issueExitIntent(dir, identity(), { now: 1000 }).ok, true)
  assert.equal(fs.existsSync(path.join(dir, EXIT_INTENT_FILE)), true)
  assert.equal(clearExitIntent(dir), true)
  assert.equal(fs.existsSync(path.join(dir, EXIT_INTENT_FILE)), false)
  assert.equal(readExitIntent(dir), null)
  assert.equal(clearExitIntent(dir), false)
})

test('consumeExitIntent is one-shot and refuses expired / mismatched records without touching disk', () => {
  const dir = tempStateDir()
  assert.equal(consumeExitIntent(dir, { at: 1000 }), null, 'nothing to consume')
  assert.equal(issueExitIntent(dir, identity(), { now: 1000, ttlMs: 5000 }).ok, true)

  // Filter mismatches leave the issued record untouched.
  assert.equal(consumeExitIntent(dir, { at: 1500, requestKey: 'g9@1' }), null)
  assert.equal(consumeExitIntent(dir, { at: 1500, bootId: 'other@' + PROFILE }), null)
  assert.equal(consumeExitIntent(dir, { at: 1500, pid: PID + 1 }), null)
  assert.equal(consumeExitIntent(dir, { at: 1500, profileBinding: 'other' }), null)
  assert.equal(readExitIntent(dir).state, 'issued')

  // Expired: not consumed, not expected.
  assert.equal(consumeExitIntent(dir, { at: 6000 }), null)
  assert.equal(readExitIntent(dir).state, 'issued')

  const consumed = consumeExitIntent(dir, { at: 2000, requestKey: REQUEST_KEY, bootId: BOOT_ID, pid: PID, profileBinding: PROFILE })
  assert.notEqual(consumed, null)
  assert.equal(consumed.state, 'consumed')
  assert.equal(consumed.consumedAt, 2000)
  assert.equal(consumed.issuedAt, 1000)
  assert.equal(readExitIntent(dir).state, 'consumed')
  assert.equal(consumeExitIntent(dir, { at: 2100 }), null, 'a consumed credential cannot be used twice')
  assert.equal(judgeExpectedExit(readExitIntent(dir), judgeOptions({ now: 2100 })).expected, false)

  // A consumed requestKey is spent: neither prepare nor issue may revive it.
  const revive = issueExitIntent(dir, identity(), { now: 2200 })
  assert.equal(revive.ok, false)
  assert.equal(revive.error, 'already-consumed')
  assert.equal(prepareExitIntent(dir, identity(), { now: 2200 }).error, 'already-consumed')
  assert.equal(readExitIntent(dir).state, 'consumed')
  // A NEW requestKey starts a new cycle.
  const fresh = issueExitIntent(dir, identity({
    requestKey: 'g8@2000000000000', generation: 8, requestedAt: 2000000000000,
  }), { now: 2300 })
  assert.equal(fresh.ok, true)
  assert.equal(fresh.record.state, 'issued')
  assert.equal(fresh.record.requestKey, 'g8@2000000000000')
})

test('isExitIntentLive: issued/prepared occupy the requestKey until void/consume/expiry', () => {
  const issued = buildExitIntent({ ...identity(), state: 'issued', preparedAt: 1000, issuedAt: 1000, expiresAt: 6000 })
  assert.equal(isExitIntentLive(issued, { requestKey: REQUEST_KEY, now: 2000 }), true)
  assert.equal(isExitIntentLive(issued, { requestKey: 'g8@1', now: 2000 }), false)
  assert.equal(isExitIntentLive(issued, { now: 6000 }), false)
  assert.equal(isExitIntentLive(issued, { now: 1000 + 500, ttlMs: 400 }), false)
  assert.equal(isExitIntentLive({ ...issued, state: 'prepared' }, { requestKey: REQUEST_KEY, now: 2000 }), true)
  assert.equal(isExitIntentLive({ ...issued, state: 'prepared' }, { now: 6000 }), false)
  for (const state of ['void', 'consumed']) {
    assert.equal(isExitIntentLive({ ...issued, state }, { requestKey: REQUEST_KEY, now: 2000 }), false)
  }
  assert.equal(isExitIntentLive(null, { now: 2000 }), false)
})

test('writeExitIntent is atomic (tmp + rename), injectable fs/clock, and cleans its tmp on failure', () => {
  const files = new Map()
  const calls = []
  const fakeFs = {
    mkdirSync(target) { calls.push(['mkdir', target]) },
    readFileSync(file) {
      const key = path.resolve(String(file))
      if (!files.has(key)) {
        const error = new Error('ENOENT')
        error.code = 'ENOENT'
        throw error
      }
      return files.get(key)
    },
    writeFileSync(file, data) {
      calls.push(['write', String(file)])
      files.set(path.resolve(String(file)), String(data))
    },
    renameSync(from, to) {
      calls.push(['rename', String(from), String(to)])
      const keyFrom = path.resolve(String(from))
      const keyTo = path.resolve(String(to))
      files.set(keyTo, files.get(keyFrom))
      files.delete(keyFrom)
    },
    rmSync(file) {
      calls.push(['rm', String(file)])
      files.delete(path.resolve(String(file)))
    },
    existsSync(file) { return files.has(path.resolve(String(file))) },
    unlinkSync(file) {
      const key = path.resolve(String(file))
      if (!files.has(key)) {
        const error = new Error('ENOENT')
        error.code = 'ENOENT'
        throw error
      }
      files.delete(key)
    },
  }
  const dir = path.join(os.tmpdir(), 'dsh-exit-intent-fake-fs')
  const deps = { fs: fakeFs, now: 50000, ttlMs: 4000 }

  const prepared = prepareExitIntent(dir, identity(), deps)
  assert.equal(prepared.ok, true)
  assert.equal(prepared.record.preparedAt, 50000)
  assert.equal(prepared.record.expiresAt, 54000)
  const writes = calls.filter((entry) => entry[0] === 'write')
  assert.equal(writes.length, 1)
  assert.match(writes[0][1], /last-exit-intent\.json\.tmp-[0-9a-f]+$/, 'the write goes to a temp file, never straight to the target')
  const renames = calls.filter((entry) => entry[0] === 'rename')
  assert.equal(renames.length, 1)
  assert.equal(renames[0][2], path.join(dir, EXIT_INTENT_FILE))
  assert.equal(renames[0][1], writes[0][1])
  assert.equal(files.has(path.join(dir, EXIT_INTENT_FILE)), true)
  assert.equal(JSON.parse(files.get(path.join(dir, EXIT_INTENT_FILE))).state, 'prepared')

  // Injected clock + ttl decide expiry through the same fake fs.
  const issued = issueExitIntent(dir, identity(), { fs: fakeFs, now: () => 51000, ttlMs: 4000 })
  assert.equal(issued.ok, true)
  assert.equal(issued.record.issuedAt, 51000)
  assert.equal(issued.record.expiresAt, 55000)
  const onDisk = readExitIntent(dir, { fs: fakeFs })
  assert.equal(judgeExpectedExit(onDisk, judgeOptions({ now: 54999 })).expected, true)
  assert.equal(judgeExpectedExit(onDisk, judgeOptions({ now: 55000 })).why, 'expired')

  // A failing rename returns ok:false and removes the temp file (no half record left).
  const before = calls.length
  fakeFs.renameSync = (from, to) => {
    calls.push(['rename-fail', String(from), String(to)])
    throw new Error('EPERM: rename refused')
  }
  const failed = writeExitIntent(dir, buildExitIntent({ ...identity(), state: 'issued' }), { fs: fakeFs })
  assert.equal(failed.ok, false)
  assert.match(String(failed.error), /rename refused/)
  const tmpWrite = calls.slice(before).find((entry) => entry[0] === 'write')
  assert.ok(tmpWrite, 'it wrote the temp file first')
  const removed = calls.slice(before).filter((entry) => entry[0] === 'rm').map((entry) => entry[1])
  assert.ok(removed.includes(tmpWrite[1]), 'the temp file was cleaned up after the failed rename')
  assert.equal(files.has(tmpWrite[1]), false)
})

// ---------------------------------------------------------------------------
// 2. THE DESKTOP HELPER SCRIPT: issued right before taskkill, cleared on failure
// ---------------------------------------------------------------------------

const GATE_URL = 'http://127.0.0.1:51004/__dsh_autorestart/health?gate=1'
const APP_EXE = 'C:\\Program Files\\DeepSeek Harness\\DeepSeek Harness.exe'

function helperLines(script) {
  return script.split('\r\n')
}

function decodeBase64Args(line) {
  const found = []
  const pattern = /FromBase64String\('([A-Za-z0-9+/=]+)'\)/g
  let match = pattern.exec(line)
  while (match !== null) {
    found.push(Buffer.from(match[1], 'base64').toString('utf8'))
    match = pattern.exec(line)
  }
  return found
}

function extractPowerShellCommand(line) {
  const marker = '-Command "'
  const start = line.indexOf(marker)
  assert.ok(start >= 0, 'the line is a powershell -Command call: ' + line.slice(0, 80))
  return line.slice(start + marker.length, line.lastIndexOf('"'))
}

function helperSpec(stateDir, overrides = {}) {
  return {
    stateDir,
    bootId: BOOT_ID,
    pid: PID,
    profileBinding: PROFILE,
    generation: GENERATION,
    requestedAt: REQUESTED_AT,
    requestKey: REQUEST_KEY,
    ttlMs: 5000,
    reason: 'idle-gate restart',
    ...overrides,
  }
}

test('gated helper: credential write sits in the last instant before taskkill and is removed if taskkill fails', () => {
  const dir = path.join(os.tmpdir(), 'dsh-exit-intent-helper-static')
  const script = buildGateScript({
    appExePath: APP_EXE,
    relaunchDelaySeconds: 2,
    gateUrl: GATE_URL,
    exitIntent: helperSpec(dir),
  })
  const lines = helperLines(script)
  const gateIndex = lines.findIndex((line) => line.includes('Invoke-RestMethod'))
  const deniedJumpIndex = lines.findIndex((line) => line.includes('if errorlevel 1 goto dsh_autorestart_gate_denied'))
  const killIndex = lines.findIndex((line) => line.startsWith('taskkill /IM "DeepSeek Harness.exe" /T /F'))
  const writeIndex = lines.findIndex((line) => line.includes('[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()'))
  assert.ok(gateIndex > 0 && gateIndex < deniedJumpIndex, 'the gate check comes first')
  assert.ok(deniedJumpIndex < writeIndex, 'the write is after the gate decision')
  assert.equal(writeIndex, killIndex - 1, 'the write is the line immediately before taskkill (only a rem above it)')
  assert.match(lines[writeIndex - 1], /^rem dsh-autorestart: exit intent/)
  assert.equal(lines[killIndex + 1], 'if errorlevel 1 goto dsh_autorestart_kill_failed', 'taskkill failure is checked immediately')
  assert.ok(lines[killIndex + 2].includes('killConfirmedAt'), 'taskkill SUCCESS stamps killConfirmedAt and extends only the next-boot window')
  assert.equal(lines[killIndex + 3], 'goto dsh_autorestart_after_kill')
  assert.equal(lines[killIndex + 4], ':dsh_autorestart_kill_failed')
  assert.ok(lines[killIndex + 5].includes('Remove-Item'), 'taskkill failure removes the credential')
  assert.equal(lines[killIndex + 6], ':dsh_autorestart_after_kill')

  // The write line carries base64(path) + base64(JSON template); nothing is shell-expanded.
  const [decodedPath, decodedJson] = decodeBase64Args(lines[writeIndex])
  assert.equal(decodedPath, path.join(dir, EXIT_INTENT_FILE))
  const templateText = decodedJson
    .replaceAll('__ISSUED_AT__', '111111')
    .replaceAll('__EXPIRES_AT__', '116111')
  const template = JSON.parse(templateText)
  assert.deepEqual(template, {
    version: 1,
    state: 'issued',
    kind: 'desktop-helper',
    gated: true,
    requestKey: REQUEST_KEY,
    generation: GENERATION,
    requestedAt: REQUESTED_AT,
    bootId: BOOT_ID,
    pid: PID,
    profileBinding: PROFILE,
    preparedAt: 111111,
    issuedAt: 111111,
    voidedAt: null,
    consumedAt: null,
    killConfirmedAt: null,
    expiresAt: 116111,
    reason: 'idle-gate restart',
    note: null,
  })
  assert.ok(lines[writeIndex].includes('$n+5000'), 'the configured TTL is embedded')

  // Gate denied: it JUMPS past the write and taskkill to a denial block that clears
  // a leftover credential of this request and exits 0 before any kill.
  const deniedIndex = lines.findIndex((line) => line === ':dsh_autorestart_gate_denied')
  assert.ok(deniedIndex > killIndex, 'the denial block sits after the normal flow')
  assert.equal(lines[lines.indexOf('goto :eof') + 1], ':dsh_autorestart_gate_denied')
  assert.ok(lines[deniedIndex + 1].includes('Remove-Item'))
  assert.equal(lines[deniedIndex + 2], 'exit /b 0')
  assert.equal(lines.slice(0, deniedIndex).some((line) => line === 'if errorlevel 1 exit /b 0'), false,
    'with an exit intent the gate uses the jump so the denial can clean up first')

  // No exitIntent: the script is the old one and writes no credential at all.
  const legacy = buildGateScript({ appExePath: APP_EXE, gateUrl: GATE_URL })
  assert.equal(legacy.includes('FromBase64String'), false)
  assert.equal(legacy.includes('exit intent'), false)
  assert.ok(legacy.includes('if errorlevel 1 exit /b 0'))
})

test('ungated helper (with exitIntent) writes gated:false and has NO gate check; no exitIntent stays inline', () => {
  const dir = path.join(os.tmpdir(), 'dsh-exit-intent-ungated')
  const planned = scheduleDetachedRestart({
    appExePath: APP_EXE,
    dryRun: true,
    exitIntent: helperSpec(dir),
  })
  assert.equal(planned.ok, true)
  assert.equal(planned.gated, false)
  assert.equal(planned.scriptPath, path.join(dir, 'restart-7.cmd'))
  assert.equal(planned.command, 'cmd.exe /c "' + planned.scriptPath + '"')
  assert.equal(typeof planned.script, 'string')
  assert.equal(planned.script.includes('Invoke-RestMethod'), false, 'the ungated helper has no gate check')
  assert.equal(planned.script.includes('dsh_autorestart_gate_denied'), false)
  const lines = helperLines(planned.script)
  const killIndex = lines.findIndex((line) => line.startsWith('taskkill'))
  const writeIndex = lines.findIndex((line) => line.includes('[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()'))
  assert.equal(writeIndex, killIndex - 1)
  const [, decodedJson] = decodeBase64Args(lines[writeIndex])
  const template = JSON.parse(decodedJson.replaceAll('__ISSUED_AT__', '1').replaceAll('__EXPIRES_AT__', '5001'))
  assert.equal(template.gated, false)
  assert.equal(template.state, 'issued')
  assert.equal(template.bootId, BOOT_ID)
  assert.equal(fs.existsSync(dir), false, 'dry run writes nothing')

  // Without exitIntent the ungated path is still the exact inline command.
  const legacy = scheduleDetachedRestart({ appExePath: APP_EXE, dryRun: true })
  assert.equal(legacy.ok, true)
  assert.equal(legacy.script, null)
  assert.equal(legacy.scriptPath, null)
  assert.ok(legacy.command.includes('taskkill /IM "DeepSeek Harness.exe" /T /F'))
})

test('scheduleDetachedRestart refuses a malformed exitIntent and plans a gated helper with one', () => {
  const dir = path.join(os.tmpdir(), 'dsh-exit-intent-schedule')
  const bad = scheduleDetachedRestart({
    appExePath: APP_EXE,
    gateUrl: GATE_URL,
    scriptPath: path.join(dir, 'restart-1.cmd'),
    dryRun: true,
    exitIntent: { stateDir: dir, bootId: BOOT_ID, pid: PID },
  })
  assert.equal(bad.ok, false)
  assert.match(String(bad.error), /valid exitIntent/)
  assert.equal(fs.existsSync(dir), false)

  const scriptPath = path.join(dir, 'restart-7.cmd')
  const planned = scheduleDetachedRestart({
    appExePath: APP_EXE,
    gateUrl: GATE_URL,
    scriptPath,
    dryRun: true,
    exitIntent: helperSpec(dir),
  })
  assert.equal(planned.ok, true)
  assert.equal(planned.gated, true)
  assert.equal(planned.scriptPath, scriptPath)
  assert.equal(planned.exitIntent.file, path.join(dir, EXIT_INTENT_FILE))
  assert.equal(planned.exitIntent.bootId, BOOT_ID)
  assert.equal(planned.exitIntent.pid, PID)
  assert.equal(planned.exitIntent.profileBinding, PROFILE)
  assert.ok(planned.script.includes('Invoke-RestMethod'))
  assert.ok(planned.script.includes('FromBase64String'))
  assert.equal(fs.existsSync(dir), false, 'a dry run still writes nothing')
})

// --- REAL POWERSHELL EXECUTION of the generated write/clear commands ---------

function powershellAvailable() {
  if (process.platform !== 'win32') return false
  try {
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '$PSVersionTable.PSVersion.Major'], {
      encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'],
    })
    return true
  } catch {
    return false
  }
}

test('REAL PowerShell: the generated write command lands an issued credential and the clear command removes it', (t) => {
  if (!powershellAvailable()) {
    t.skip('powershell.exe is not available on this machine')
    return
  }
  // A directory WITH SPACES: the base64 transport must survive spaces and punctuation.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh exit intent real '))
  const spec = helperSpec(dir, { ttlMs: 5000 })
  const script = buildGateScript({
    appExePath: APP_EXE,
    relaunchDelaySeconds: 1,
    gateUrl: GATE_URL,
    exitIntent: spec,
  })
  const lines = helperLines(script)
  const writeIndex = lines.findIndex((line) => line.includes('[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()'))
  const killIndex = lines.findIndex((line) => line.startsWith('taskkill'))
  assert.ok(lines[killIndex + 2].includes('killConfirmedAt'), 'the confirm line follows the success branch')
  assert.ok(lines[killIndex + 5].includes('Remove-Item'), 'the clear line follows the failure branch')
  const clearLine = lines[killIndex + 5]
  const clearCommand = clearLine
  // Run the generated line as a REAL batch line (a .cmd file read by cmd.exe):
  // only that exercises cmd.exe quoting of the embedded PowerShell (spaces,
  // parentheses, pipes and base64 all travel inside double quotes).
  const probeDir = tempStateDir('dsh exit intent probe ')
  let probeCount = 0
  const runPs = (line) => {
    probeCount += 1
    const probe = path.join(probeDir, 'probe-' + probeCount + '.cmd')
    fs.writeFileSync(probe, '@echo off\r\n' + line + '\r\n', 'utf8')
    return execFileSync('cmd.exe', ['/d', '/c', probe], {
      encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'],
    })
  }

  // Before the write: NO credential — a crash now would (rightly) roll back.
  assert.equal(readExitIntent(dir), null)
  const before = Date.now()
  runPs(lines[writeIndex])
  const after = Date.now()
  const written = readExitIntent(dir)
  assert.notEqual(written, null, 'the generated command wrote the credential')
  assert.equal(written.version, 1)
  assert.equal(written.state, 'issued')
  assert.equal(written.kind, 'desktop-helper')
  assert.equal(written.gated, true)
  assert.equal(written.requestKey, REQUEST_KEY)
  assert.equal(written.generation, GENERATION)
  assert.equal(written.requestedAt, REQUESTED_AT)
  assert.equal(written.bootId, BOOT_ID)
  assert.equal(written.pid, PID)
  assert.equal(written.profileBinding, PROFILE)
  assert.ok(written.issuedAt >= before - 2000 && written.issuedAt <= after + 2000, 'issuedAt comes from the wall clock at execution time')
  assert.equal(written.preparedAt, written.issuedAt)
  assert.equal(written.expiresAt - written.issuedAt, 5000, 'the TTL starts at the moment of the write')
  assert.equal(written.reason, 'idle-gate restart')
  // No temp file left behind.
  assert.deepEqual(fs.readdirSync(dir), [EXIT_INTENT_FILE])
  // It judges as expected for the dying boot, and NOT for a wrong boot/profile.
  assert.equal(judgeExpectedExit(written, judgeOptions({ now: written.issuedAt + 1 })).expected, true)
  assert.equal(judgeExpectedExit(written, judgeOptions({ bootId: 'other@' + PROFILE, now: written.issuedAt + 1 })).expected, false)
  assert.equal(judgeExpectedExit(written, judgeOptions({ profileBinding: '0000000000000000', now: written.issuedAt + 1 })).expected, false)
  assert.equal(judgeExpectedExit(written, judgeOptions({ now: written.expiresAt })).why, 'expired')

  // The generated clear command removes our credential.
  runPs(clearLine)
  assert.equal(readExitIntent(dir), null, 'taskkill failure cleanup removed the credential')

  // Taskkill failure cleanup is scoped: another request / another kind is NOT removed.
  issueExitIntent(dir, identity({ requestKey: 'g8@2000000000000', generation: 8, requestedAt: 2000000000000 }), { now: Date.now() })
  runPs(clearCommand)
  assert.notEqual(readExitIntent(dir), null, 'a credential of another request is untouched')
  assert.equal(readExitIntent(dir).requestKey, 'g8@2000000000000')
  clearExitIntent(dir, { fs: fs })
  fs.rmSync(path.join(dir, EXIT_INTENT_FILE), { force: true })
  issueExitIntent(dir, identity({ kind: EXIT_INTENT_KINDS.COMMAND }), { now: Date.now() })
  runPs(clearCommand)
  assert.notEqual(readExitIntent(dir), null, 'a command-kind credential is untouched by the helper cleanup')

  // Gate denial path: a PREPARED desktop-helper credential of this request is removed too.
  fs.rmSync(path.join(dir, EXIT_INTENT_FILE), { force: true })
  prepareExitIntent(dir, identity(), { now: Date.now() })
  assert.equal(readExitIntent(dir).state, 'prepared')
  const deniedClear = lines[lines.findIndex((line) => line === ':dsh_autorestart_gate_denied') + 1]
  runPs(deniedClear)
  assert.equal(readExitIntent(dir), null, 'the gate-denied branch cleared the leftover credential')
})

test('desktop helper credential TTL is capped at 60s: a write without a following taskkill expires and cannot excuse a later crash', (t) => {
  assert.equal(DESKTOP_HELPER_EXIT_INTENT_TTL_MS, 60000)
  assert.ok(DESKTOP_HELPER_EXIT_INTENT_TTL_MS <= 60000, 'the helper credential lifetime is at most 60 seconds')
  const dir = tempStateDir('dsh exit intent short ttl ')
  const baseSpec = {
    stateDir: dir,
    bootId: BOOT_ID,
    pid: PID,
    profileBinding: PROFILE,
    generation: GENERATION,
    requestedAt: REQUESTED_AT,
    requestKey: REQUEST_KEY,
  }
  const script = buildGateScript({ appExePath: APP_EXE, relaunchDelaySeconds: 1, gateUrl: GATE_URL, exitIntent: baseSpec })
  const lines = helperLines(script)
  const writeIndex = lines.findIndex((line) => line.includes('[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()'))
  assert.ok(writeIndex > 0)
  assert.ok(lines[writeIndex].includes('$n+' + DESKTOP_HELPER_EXIT_INTENT_TTL_MS), 'the helper embeds the short TTL')
  const [, decodedJson] = decodeBase64Args(lines[writeIndex])
  const template = JSON.parse(decodedJson
    .replaceAll('__ISSUED_AT__', '1000000')
    .replaceAll('__EXPIRES_AT__', String(1000000 + DESKTOP_HELPER_EXIT_INTENT_TTL_MS)))
  assert.equal(template.expiresAt - template.issuedAt, 60000, 'expiresAt is issuedAt + 60s at execution time')

  // An explicit LONGER ttlMs from a caller is capped too.
  const capped = buildGateScript({ appExePath: APP_EXE, gateUrl: GATE_URL, exitIntent: { ...baseSpec, ttlMs: 600000 } })
  const cappedLine = helperLines(capped).find((line) => line.includes('[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()'))
  assert.ok(String(cappedLine).includes('$n+' + DESKTOP_HELPER_EXIT_INTENT_TTL_MS), 'a 10-minute request is capped to the short TTL')
  const planned = scheduleDetachedRestart({ appExePath: APP_EXE, dryRun: true, exitIntent: baseSpec })
  assert.equal(planned.ok, true)
  assert.equal(planned.exitIntent.ttlMs, DESKTOP_HELPER_EXIT_INTENT_TTL_MS)

  if (!powershellAvailable()) {
    t.skip('powershell.exe is not available (the static TTL assertions above ran)')
    return
  }
  // Execute ONLY the generated write line (taskkill is NOT executed and the
  // cleanup never runs): this is the "wrote the credential but never killed"
  // situation the short TTL defends against.
  const probeDir = tempStateDir('dsh exit intent ttl probe ')
  const probe = path.join(probeDir, 'write-only.cmd')
  fs.writeFileSync(probe, '@echo off\r\n' + lines[writeIndex] + '\r\n', 'utf8')
  execFileSync('cmd.exe', ['/d', '/c', probe], { encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'] })
  const written = readExitIntent(dir)
  assert.notEqual(written, null, 'the generated write command wrote the credential')
  assert.equal(written.state, 'issued')
  assert.equal(written.expiresAt - written.issuedAt, DESKTOP_HELPER_EXIT_INTENT_TTL_MS)
  assert.equal(judgeExpectedExit(written, judgeOptions({ now: written.issuedAt + DESKTOP_HELPER_EXIT_INTENT_TTL_MS - 1 })).expected, true)
  const afterTtl = judgeExpectedExit(written, judgeOptions({ now: written.issuedAt + DESKTOP_HELPER_EXIT_INTENT_TTL_MS }))
  assert.equal(afterTtl.expected, false, 'after the short TTL the leftover credential is not valid')
  assert.equal(afterTtl.why, 'expired')
  assert.equal(judgeExpectedExit(written, judgeOptions({ now: written.issuedAt + 120000 })).expected, false)
})

// ---------------------------------------------------------------------------
// 3. THE SUPERVISOR: write before kill, clear when the kill did not happen
// ---------------------------------------------------------------------------

function seedSupervisorState(dir, {
  bootId = BOOT_ID, pid = PID, generation = GENERATION, requestedAt = REQUESTED_AT, state = 'starting',
} = {}) {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'boot-state.json'), JSON.stringify({ state, at: 1000, bootId, pid }), 'utf8')
  fs.writeFileSync(path.join(dir, 'last-restart-request.json'), JSON.stringify({
    version: 1, generation, requestedAt, result: 'executing',
  }), 'utf8')
}

function fakeChild({ pid = PID, killResult = true, onKill = null } = {}) {
  const child = new EventEmitter()
  child.pid = pid
  child.stdout = { on() {} }
  child.stderr = { on() {} }
  const kills = []
  child.kill = (signal) => {
    kills.push(signal)
    if (typeof onKill === 'function') onKill(signal)
    if (typeof killResult === 'function') return killResult(signal, kills.length)
    if (killResult instanceof Error) throw killResult
    return killResult
  }
  child.kills = kills
  return child
}

test('supervisor credential binds the child pid + full boot id + profile + request from the state files', () => {
  const dir = tempStateDir()
  seedSupervisorState(dir)
  const result = writeSupervisorExitIntent(dir, PID, { now: 50000, ttlMs: 7000 })
  assert.equal(result.ok, true, String(result.error))
  assert.equal(result.requestKey, REQUEST_KEY)
  assert.equal(result.path, path.join(dir, EXIT_INTENT_FILE_NAME))
  assert.deepEqual(fs.readdirSync(dir).sort(), ['boot-state.json', EXIT_INTENT_FILE, 'last-restart-request.json'].sort())
  const record = readExitIntent(dir)
  assert.deepEqual(record, {
    version: 1,
    state: 'issued',
    kind: 'supervisor',
    gated: null,
    requestKey: REQUEST_KEY,
    generation: GENERATION,
    requestedAt: REQUESTED_AT,
    bootId: BOOT_ID,
    pid: PID,
    profileBinding: PROFILE,
    preparedAt: 50000,
    issuedAt: 50000,
    voidedAt: null,
    consumedAt: null,
    killConfirmedAt: null,
    expiresAt: 57000,
    reason: null,
    note: null,
  })
  assert.equal(judgeExpectedExit(record, judgeOptions({ now: 50001 })).expected, true)
  assert.equal(judgeExpectedExit(record, judgeOptions({ pid: PID + 1, now: 50001 })).expected, false)
  assert.equal(judgeExpectedExit(record, judgeOptions({ bootId: 'old@' + PROFILE, now: 50001 })).expected, false)
  assert.equal(judgeExpectedExit(record, judgeOptions({ profileBinding: 'ffffffffffffffff', now: 50001 })).expected, false)
  assert.equal(judgeExpectedExit(record, judgeOptions({ now: 57000 })).why, 'expired')
})

test('supervisor refuses to bind a stale boot marker (pid mismatch) or a missing one — nothing is written', () => {
  const dir = tempStateDir()
  seedSupervisorState(dir, { pid: PID + 100 })
  const mismatch = writeSupervisorExitIntent(dir, PID, { now: 50000 })
  assert.equal(mismatch.ok, false)
  assert.match(String(mismatch.error), /belongs to pid/)
  assert.equal(readExitIntent(dir), null, 'a real crash of the child must still roll back')
  assert.equal(judgeExpectedExit(readExitIntent(dir), judgeOptions({ now: 50001 })).expected, false)

  const emptyDir = tempStateDir()
  const missing = writeSupervisorExitIntent(emptyDir, PID, { now: 50000 })
  assert.equal(missing.ok, false)
  assert.match(String(missing.error), /boot-state\.json/)
  assert.equal(readExitIntent(emptyDir), null)

  // boot-state without profile binding in the boot id is refused too.
  const noBinding = tempStateDir()
  seedSupervisorState(noBinding, { bootId: 'bare-boot-id' })
  assert.equal(writeSupervisorExitIntent(noBinding, PID, { now: 50000 }).ok, false)
  assert.equal(readExitIntent(noBinding), null)
})

test('writeSupervisorExitIntent never overwrites an issued credential of the same requestKey (already-issued)', () => {
  const dir = tempStateDir()
  seedSupervisorState(dir)
  const first = writeSupervisorExitIntent(dir, PID, { now: 50000 })
  assert.equal(first.ok, true)
  assert.equal(first.wrote, true)
  const firstRecord = readExitIntent(dir)
  assert.equal(firstRecord.issuedAt, 50000)

  const second = writeSupervisorExitIntent(dir, PID, { now: 60000 })
  assert.equal(second.ok, false)
  assert.equal(second.error, 'already-issued')
  assert.equal(second.wrote, false)
  assert.equal(second.issuedAt, 50000)
  assert.equal(second.record.issuedAt, 50000, 'the existing record is returned untouched')
  const onDisk = readExitIntent(dir)
  assert.equal(onDisk.issuedAt, 50000, 'the first issuedAt is NOT overwritten by a second call')
  assert.equal(onDisk.expiresAt, 50000 + 600000)

  // Same semantics as issueExitIntent: void releases the key for a retry.
  assert.equal(voidExitIntent(dir, { reason: 'kill failed', at: 55000 }), true)
  const retried = writeSupervisorExitIntent(dir, PID, { now: 61000 })
  assert.equal(retried.ok, true)
  assert.equal(retried.wrote, true)
  assert.equal(readExitIntent(dir).issuedAt, 61000)
})

test('supervisor without a request record still writes a usable credential (requestKey g?@?)', () => {
  const dir = tempStateDir()
  fs.writeFileSync(path.join(dir, 'boot-state.json'), JSON.stringify({ state: 'starting', at: 1, bootId: BOOT_ID, pid: PID }), 'utf8')
  const result = writeSupervisorExitIntent(dir, PID, { now: 50000 })
  assert.equal(result.ok, true)
  const record = readExitIntent(dir)
  assert.equal(record.requestKey, 'g?@?')
  assert.equal(record.generation, null)
  assert.equal(record.requestedAt, null)
  assert.equal(record.bootId, BOOT_ID)
  assert.equal(record.profileBinding, PROFILE)
  assert.equal(judgeExpectedExit(record, judgeOptions({ now: 50001 })).expected, true)
})

test('clearSupervisorExitIntent removes only the supervisor record of that request/pid', () => {
  const dir = tempStateDir()
  seedSupervisorState(dir)
  assert.equal(writeSupervisorExitIntent(dir, PID, { now: 50000 }).ok, true)
  assert.equal(clearSupervisorExitIntent(dir, { requestKey: 'g8@1' }), false, 'another requestKey is not touched')
  assert.equal(clearSupervisorExitIntent(dir, { pid: PID + 1 }), false, 'another pid is not touched')
  assert.notEqual(readExitIntent(dir), null)
  assert.equal(clearSupervisorExitIntent(dir, { requestKey: REQUEST_KEY, pid: PID }), true)
  assert.equal(readExitIntent(dir), null)
  assert.equal(clearSupervisorExitIntent(dir, { requestKey: REQUEST_KEY }), true, 'nothing left to clear is success')

  // A desktop-helper credential is never deleted by the supervisor cleanup.
  issueExitIntent(dir, identity({ kind: EXIT_INTENT_KINDS.DESKTOP_HELPER }), { now: Date.now() })
  assert.equal(clearSupervisorExitIntent(dir, { requestKey: REQUEST_KEY, pid: PID }), false)
  assert.notEqual(readExitIntent(dir), null)
})

test('runChild writes the issued supervisor credential BEFORE child.kill(SIGTERM)', async () => {
  const dir = tempStateDir()
  seedSupervisorState(dir)
  let existsAtKill = false
  let stateAtKill = null
  const child = fakeChild({
    onKill: () => {
      existsAtKill = fs.existsSync(path.join(dir, EXIT_INTENT_FILE_NAME))
      stateAtKill = existsAtKill ? readExitIntent(dir) : null
    },
  })
  let control = null
  const running = runChild({
    config: { execPath: 'node', argv: ['host.js'] },
    spawnFn: () => child,
    onControl: (fn) => { control = fn },
    stateDir: dir,
    exitIntent: { now: 60000 },
  })
  assert.equal(typeof control, 'function')
  const outcome = control('restart')
  assert.equal(outcome.ok, true)
  assert.equal(typeof outcome.execute, 'function', 'R4-01: the pre-check returns the kill as execute(); it does not kill yet')
  assert.equal(readExitIntent(dir).state, 'issued', 'the pre-check has already written the credential')
  assert.deepEqual(child.kills, [], 'the pre-check alone must not signal the host — the channel answers first')
  outcome.execute()
  assert.deepEqual(child.kills, ['SIGTERM'])
  assert.equal(existsAtKill, true, 'the credential was already on disk when the kill signal was sent')
  assert.equal(stateAtKill.state, 'issued')
  assert.equal(stateAtKill.kind, 'supervisor')
  assert.equal(stateAtKill.bootId, BOOT_ID)
  assert.equal(stateAtKill.pid, PID)
  assert.equal(stateAtKill.profileBinding, PROFILE)
  assert.equal(stateAtKill.requestKey, REQUEST_KEY)
  const after = readExitIntent(dir)
  assert.equal(after.state, 'issued', 'a successful kill leaves the credential for the next boot')
  assert.equal(after.issuedAt, 60000)
  child.emit('exit', 0, null)
  const done = await running
  assert.equal(done.code, 0)
})

test('runChild clears the credential when the kill returns false or throws', async () => {
  for (const killResult of [false, new Error('EPERM: kill refused')]) {
    const dir = tempStateDir()
    seedSupervisorState(dir)
    const child = fakeChild({ killResult })
    let control = null
    const running = runChild({
      config: { execPath: 'node', argv: ['host.js'] },
      spawnFn: () => child,
      onControl: (fn) => { control = fn },
      stateDir: dir,
      exitIntent: { now: 60000 },
    })
    const outcome = control('restart')
    assert.equal(typeof outcome.execute, 'function')
    outcome.execute()
    assert.equal(child.kills.length, 1)
    assert.equal(fs.existsSync(path.join(dir, EXIT_INTENT_FILE_NAME)), false,
      'a kill that did not happen must not leave a credential behind')
    assert.equal(readExitIntent(dir), null)
    // The host is still alive: its later real death must classify as a crash.
    assert.equal(judgeExpectedExit(readExitIntent(dir), judgeOptions({ now: 60001 })).expected, false)
    child.emit('exit', 1, null)
    await running
  }
})

test('runChild: when the exit-intent credential cannot be written the host is NOT killed and the failure is recorded visibly', async () => {
  const dir = tempStateDir()
  seedSupervisorState(dir, { pid: PID + 500 }) // the boot marker belongs to another process: identity cannot be bound
  const child = fakeChild()
  let control = null
  const running = runChild({
    config: { execPath: 'node', argv: ['host.js'] },
    spawnFn: () => child,
    onControl: (fn) => { control = fn },
    stateDir: dir,
    exitIntent: { now: 60000 },
  })
  const refused = control('restart')
  assert.equal(refused.ok, false, 'R3-01: the pre-check refuses when no credential can be written')
  assert.equal(refused.refused, true)
  assert.equal('execute' in refused, false, 'a refusal carries no kill to run')
  assert.equal(child.kills.length, 0, 'no credential → no kill (killing now would silently roll the configuration back)')
  assert.equal(readExitIntent(dir), null, 'with a mismatched boot marker no credential is written')
  // Attribution: without a credential this boot is NOT an expected exit; a
  // later real crash is still a crash. No rollback ran because the host lives.
  const judged = judgeExpectedExit(readExitIntent(dir), judgeOptions({ now: 60001 }))
  assert.equal(judged.expected, false)
  assert.equal(judged.why, 'no-intent')
  assert.equal(fs.existsSync(path.join(dir, 'last-auto-rollback.json')), false, 'nothing was rolled back')
  assert.equal(fs.existsSync(path.join(dir, 'last-rollback.json')), false)

  // Visible supervisor report file (not just a log line).
  const reportPath = path.join(dir, 'supervisor', SUPERVISOR_RESTART_REPORT_FILE)
  const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'))
  assert.equal(report.kind, 'supervisor-restart-report')
  assert.equal(report.action, 'restart')
  assert.equal(report.pid, PID)
  assert.equal(report.killed, false)
  assert.equal(report.restartPerformed, false)
  assert.equal(report.exitIntent.ok, false)
  assert.equal(report.exitIntent.wrote, false)
  assert.match(String(report.exitIntent.error), /belongs to pid/)
  assert.equal(report.exitIntentFailure.code, 'supervisor-exit-intent-unavailable')
  assert.match(String(report.message), /did not stop the host/)
  assert.match(String(report.message), /configuration was left untouched/)
  assert.match(String(report.message), /treated as a crash and rolled back/)

  // Merged into last-restart-request.json WITHOUT touching the plugin's fields.
  const merged = readRestartRequestRecord(dir)
  assert.equal(merged.result, 'executing', 'the plugin-owned fields are preserved')
  assert.equal(merged.generation, GENERATION)
  assert.equal(merged.requestedAt, REQUESTED_AT)
  assert.equal(merged.supervisorExitIntent.ok, false)
  assert.equal(merged.supervisorExitIntent.code, 'supervisor-exit-intent-unavailable')
  assert.equal(merged.supervisorExitIntent.credentialWritten, false)
  assert.equal(merged.supervisorExitIntent.killed, false)
  assert.equal(merged.supervisorExitIntent.restartPerformed, false)
  assert.equal(merged.supervisorExitIntent.rolledBack, false)
  assert.equal(merged.supervisorExitIntent.message, report.message)
  assert.match(String(merged.supervisorExitIntent.message), /did not stop the host/)

  // The plugin writes its own `issued` request record right after the control
  // response. The delayed re-merge puts the failure back so it is not lost.
  fs.writeFileSync(path.join(dir, 'last-restart-request.json'), JSON.stringify({
    version: 1, generation: GENERATION, requestedAt: REQUESTED_AT, result: 'issued',
    by: 'supervisor', at: 12345, requesters: [],
  }), 'utf8')
  assert.equal(readRestartRequestRecord(dir).supervisorExitIntent, undefined)
  await new Promise((resolve) => setTimeout(resolve, SUPERVISOR_REPORT_MERGE_DELAY_MS + 150))
  const afterPluginWrite = readRestartRequestRecord(dir)
  assert.equal(afterPluginWrite.result, 'issued', 'the plugin fields are still intact after the re-merge')
  assert.equal(afterPluginWrite.supervisorExitIntent.ok, false)
  assert.match(String(afterPluginWrite.supervisorExitIntent.message), /did not stop the host/)

  child.emit('exit', 0, null)
  await running
})

test('runChild handler handles ONLY restart: the legacy stop-kill branch is gone (stop never signals the child)', async () => {
  const stopDir = tempStateDir()
  seedSupervisorState(stopDir)
  const stopChild = fakeChild()
  let stopControl = null
  const stopping = runChild({
    config: { execPath: 'node', argv: ['host.js'] },
    spawnFn: () => stopChild,
    onControl: (fn) => { stopControl = fn },
    stateDir: stopDir,
    exitIntent: { now: 60000 },
  })
  const outcome = stopControl('stop')
  assert.equal(outcome, undefined, 'non-restart actions return nothing — there is no deferred kill either')
  assert.deepEqual(stopChild.kills, [], 'R5-01: the old stop->SIGTERM branch was deleted; stop never signals the supervised host')
  assert.equal(readExitIntent(stopDir), null, 'stop is not a restart and writes no restart credential')
  stopChild.emit('exit', 0, null)
  const done = await stopping
  assert.equal(done.code, 0)
  assert.equal('stopped' in done, false, 'the obsolete stopped field was removed with the stop-kill branch')
})

test('two control restarts: a failed second kill never clears the first issued credential', async () => {
  const dir = tempStateDir()
  seedSupervisorState(dir)
  const child = fakeChild({ killResult: (signal, call) => call === 1 })
  let control = null
  const running = runChild({
    config: { execPath: 'node', argv: ['host.js'] },
    spawnFn: () => child,
    onControl: (fn) => { control = fn },
    stateDir: dir,
    exitIntent: { now: 60000 },
  })
  const firstOutcome = control('restart')
  assert.equal(typeof firstOutcome.execute, 'function')
  firstOutcome.execute()
  const first = readExitIntent(dir)
  assert.equal(first.state, 'issued')
  assert.equal(first.issuedAt, 60000)
  assert.deepEqual(child.kills, ['SIGTERM'])

  const secondOutcome = control('restart')
  assert.equal(secondOutcome.ok, true, 'already-issued is still accepted for the kill attempt')
  assert.equal(typeof secondOutcome.execute, 'function')
  secondOutcome.execute()
  assert.deepEqual(child.kills, ['SIGTERM', 'SIGTERM'], 'the second control restart still attempts the kill')
  const after = readExitIntent(dir)
  assert.notEqual(after, null, 'the failed second kill must NOT clear the first credential')
  assert.equal(after.state, 'issued')
  assert.equal(after.issuedAt, 60000, 'the already-issued credential was not overwritten')
  assert.equal(judgeExpectedExit(after, judgeOptions({ now: 60001 })).expected, true)

  child.emit('exit', 0, null)
  await running
})

test('runSupervisor control channel: restart writes the credential before it kills; stop does NOT signal the supervised host', async () => {
  const dir = tempStateDir()
  seedSupervisorState(dir)
  const waitFor = async (predicate, timeoutMs = 5000) => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (predicate()) return true
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    return predicate()
  }
  let spawnCount = 0
  let intentAtKill = null
  let settled = false
  const children = []
  const spawnFn = () => {
    const index = spawnCount
    spawnCount += 1
    const child = new EventEmitter()
    child.pid = PID
    child.stdout = { on() {} }
    child.stderr = { on() {} }
    child.kills = []
    child.kill = (signal) => {
      child.kills.push(signal)
      if (index === 0) intentAtKill = readExitIntent(dir)
      setImmediate(() => child.emit('exit', 0, signal === 'SIGTERM' ? 'SIGTERM' : null))
      return true
    }
    children.push(child)
    return child
  }
  const controller = new AbortController()
  const running = runSupervisor({
    config: {
      execPath: 'node',
      argv: ['host.js'],
      stateDir: dir,
      control: { host: '127.0.0.1', port: 0 },
      timings: { restartDelayMs: 10, restartDelayMaxMs: 20, startTimeoutMs: 50, killGraceMs: 50, portFreeTimeoutMs: 50 },
    },
    stateDir: dir,
    spawnFn,
    signal: controller.signal,
    probe: async () => false,
    sleep: async (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 10))),
    log: () => {},
  })
  running.then(() => { settled = true }, () => { settled = true })
  try {
    assert.equal(await waitFor(() => spawnCount >= 1 && fs.existsSync(path.join(dir, 'supervisor', 'control.json'))), true,
      'the supervisor started its first child and published its control channel')
    // 1) control 'stop' keeps the release semantics: it only records
    // pendingAction; it must NOT send SIGTERM to the supervised host (uninstall
    // uses this action and must not close the user's running App).
    const stop = await requestSupervisorAction({ stateDir: dir, action: 'stop', timeoutMs: 3000 })
    assert.equal(stop.ok, true, String(stop.error))
    await new Promise((resolve) => setTimeout(resolve, 60))
    assert.deepEqual(children[0].kills, [], "control 'stop' must not SIGTERM the supervised host")
    assert.equal(spawnCount, 1, 'the host was not killed and not restarted by stop')
    assert.equal(settled, false, 'the supervisor loop is still running after stop')
    assert.equal(readExitIntent(dir), null, 'stop wrote no credential')

    // 2) control 'restart' is routed to the current child's handler: write the
    // issued credential, then kill.
    const restart = await requestSupervisorAction({ stateDir: dir, action: 'restart', timeoutMs: 3000 })
    assert.equal(restart.ok, true, String(restart.error))
    // R5-02: the pre-check wrote the credential and answered, but did NOT kill yet.
    assert.equal(readExitIntent(dir).state, 'issued')
    assert.deepEqual(children[0].kills, [], 'no kill before the requester acknowledges that issued was persisted')
    // The requester persists `issued` (simulated here by the test) and acks.
    const acked = await acknowledgeSupervisorRestart({ stateDir: dir })
    assert.equal(acked.ok, true, String(acked.error))
    assert.equal(await waitFor(() => intentAtKill !== null), true, 'the control restart reached the running child after ack')
    assert.equal(intentAtKill.state, 'issued')
    assert.equal(intentAtKill.kind, 'supervisor')
    assert.equal(intentAtKill.bootId, BOOT_ID)
    assert.equal(intentAtKill.profileBinding, PROFILE)
    assert.equal(intentAtKill.pid, PID)
    assert.equal(intentAtKill.requestKey, REQUEST_KEY)
    assert.equal(judgeExpectedExit(intentAtKill, judgeOptions({ now: intentAtKill.issuedAt + 1 })).expected, true)
    assert.deepEqual(children[0].kills, ['SIGTERM'])
    assert.equal(await waitFor(() => spawnCount >= 2), true, 'the host was restarted after the intentional kill')

    // 3) End the supervisor WITHOUT the 'stop' action: the second child exits
    // on its own and the optional signal ends the loop at that child boundary.
    children[1].emit('exit', 0, null)
    controller.abort()
    const outcome = await Promise.race([
      running,
      new Promise((resolve) => setTimeout(() => resolve({ ok: false, reason: 'test timeout' }), 5000)),
    ])
    assert.equal(outcome.ok, true)
    assert.equal(outcome.reason, 'the supervisor stopped')
    assert.deepEqual(children[1].kills, [], 'ending the supervisor signalled no supervised host')
  } finally {
    // Cleanup never relies on the control 'stop' action: abort the loop and
    // end any fake child still running so runChild's promise can settle.
    controller.abort()
    for (const child of children) {
      try { child.emit('exit', 1, null) } catch { /* already ended */ }
    }
    await Promise.race([running.catch(() => null), new Promise((resolve) => setTimeout(resolve, 1000))])
  }
})

// R4-03: the optional `ttlMs` is an EXPLICIT caller tightening measured from
// `issuedAt`; it overrides the helper's kill-confirmed window. The plugin
// (index.js runBootStateWiring) intentionally passes NO ttlMs so the stored
// `expiresAt` (extended to killConfirmedAt + 10min after a successful taskkill)
// stays authoritative. This test pins that contract so a future caller cannot
// silently reintroduce the slow-boot misclassification by passing ttlMs.
test('R4-03: ttlMs is an explicit override measured from issuedAt; without it the confirmed window (expiresAt) is authoritative', () => {
  const dir = tempStateDir()
  const record = buildExitIntent({
    ...identity(),
    state: 'issued',
    preparedAt: 1000,
    issuedAt: 1000,
    killConfirmedAt: 2000,
    expiresAt: 2000 + 600000,
  })
  // No ttlMs (what index.js does): a slow boot evaluating 90 s after issuedAt is expected.
  assert.equal(judgeExpectedExit(record, judgeOptions({ now: 1000 + 90_000 })).expected, true)
  // Explicit ttlMs=60s is measured from issuedAt (1000), NOT from killConfirmedAt:
  assert.equal(judgeExpectedExit(record, judgeOptions({ now: 1000 + 59_999, ttlMs: 60_000 })).expected, true)
  const tightened = judgeExpectedExit(record, judgeOptions({ now: 1000 + 90_000, ttlMs: 60_000 }))
  assert.equal(tightened.expected, false, 'a caller-supplied ttlMs overrides the confirm window by design')
  assert.equal(tightened.why, 'expired')
  // consumeExitIntent follows the same contract.
  assert.equal(writeExitIntent(dir, record).ok, true)
  assert.equal(consumeExitIntent(dir, { at: 1000 + 90_000, ttlMs: 60_000 }), null, 'ttlMs override refuses the late consume')
  assert.equal(readExitIntent(dir).state, 'issued', 'the refused consume did not change the record')
  const consumed = consumeExitIntent(dir, { at: 1000 + 90_000 })
  assert.notEqual(consumed, null, 'without ttlMs the confirmed window allows the slow consume')
  assert.equal(consumed.state, 'consumed')
})
