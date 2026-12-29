/**
 * R3-02: THE DESKTOP HELPER'S TWO WINDOWS (kill-imminent vs slow next boot).
 *
 * A helper credential is written in the last instant before taskkill with a
 * SHORT kill-imminent TTL (60 s). Only when taskkill SUCCEEDS does the helper
 * stamp `killConfirmedAt` and extend `expiresAt` to
 * `killConfirmedAt + KILL_CONFIRMED_EXIT_INTENT_TTL_MS` (10 min), because then
 * the old process is known to have been killed by our own restart and the
 * relaunched host may load the plugin slowly (minutes) and still be the planned
 * exit.
 *
 * Negative: taskkill never ran → no killConfirmedAt → after 60 s the credential
 * is expired, so a later real crash of the still-alive old process rolls back.
 * Positive: kill confirmed → a boot that evaluates 90 s / 3 min after the write
 * still sees expected-exit; identity (bootId / pid / profileBinding) is still
 * required and a wrong identity is never expected.
 *
 * Real cmd.exe + PowerShell lines are executed where powershell.exe exists;
 * the static shape is asserted everywhere.
 */
import './_tmp-guard.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

import {
  EXIT_INTENT_FILE,
  EXIT_INTENT_KINDS,
  KILL_CONFIRMED_EXIT_INTENT_TTL_MS,
  buildExitIntent,
  consumeExitIntent,
  issueExitIntent,
  judgeExpectedExit,
  readExitIntent,
} from '../lib/exit-intent.js'
import { DESKTOP_HELPER_EXIT_INTENT_TTL_MS, buildGateScript } from '../lib/restart.js'

const BOOT_ID = 'boot-7f3a@0123456789abcdef'
const PROFILE = '0123456789abcdef'
const PID = 4242
const GENERATION = 7
const REQUESTED_AT = 1797673099322
const REQUEST_KEY = `g${GENERATION}@${REQUESTED_AT}`
const GATE_URL = 'http://127.0.0.1:51004/__dsh_autorestart/health?gate=1'
const APP_EXE = 'C:\\Program Files\\DeepSeek Harness\\DeepSeek Harness.exe'

function tempStateDir(label = 'dsh-exit-intent-ttl-') {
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

function helperSpec(stateDir, overrides = {}) {
  return {
    stateDir,
    bootId: BOOT_ID,
    pid: PID,
    profileBinding: PROFILE,
    generation: GENERATION,
    requestedAt: REQUESTED_AT,
    requestKey: REQUEST_KEY,
    ...overrides,
  }
}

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

function batchRunner() {
  const probeDir = tempStateDir('dsh exit intent ttlcmd ')
  let count = 0
  return (line) => {
    count += 1
    const probe = path.join(probeDir, 'line-' + count + '.cmd')
    fs.writeFileSync(probe, '@echo off\r\n' + line + '\r\n', 'utf8')
    return execFileSync('cmd.exe', ['/d', '/c', probe], {
      encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'],
    })
  }
}

test('helper script carries a confirm line after the taskkill success branch; the write template starts unconfirmed', () => {
  assert.ok(DESKTOP_HELPER_EXIT_INTENT_TTL_MS <= 60_000)
  assert.equal(KILL_CONFIRMED_EXIT_INTENT_TTL_MS, 600_000)
  const dir = path.join(os.tmpdir(), 'dsh-exit-intent-ttl-static')
  const script = buildGateScript({ appExePath: APP_EXE, gateUrl: GATE_URL, exitIntent: helperSpec(dir) })
  const lines = helperLines(script)
  const killIndex = lines.findIndex((line) => line.startsWith('taskkill /IM'))
  const writeIndex = lines.findIndex((line) => line.includes('__ISSUED_AT__'))
  const confirmIndex = lines.findIndex((line) => line.includes('killConfirmedAt'))
  assert.ok(writeIndex > 0 && writeIndex === killIndex - 1)
  assert.equal(lines[killIndex + 1], 'if errorlevel 1 goto dsh_autorestart_kill_failed')
  assert.equal(confirmIndex, killIndex + 2, 'confirm runs ONLY on the success branch')
  assert.ok(lines[confirmIndex].includes('$n+' + KILL_CONFIRMED_EXIT_INTENT_TTL_MS), 'the confirm line embeds the 10-minute next-boot window')
  assert.equal(lines[confirmIndex + 1], 'goto dsh_autorestart_after_kill')
  assert.equal(lines[confirmIndex + 2], ':dsh_autorestart_kill_failed')
  assert.ok(lines[confirmIndex + 3].includes('Remove-Item'), 'the failure branch clears instead of confirming')
  assert.equal(lines[confirmIndex + 4], ':dsh_autorestart_after_kill')

  const [decodedPath, decodedJson] = decodeBase64Args(lines[writeIndex])
  assert.equal(decodedPath, path.join(dir, EXIT_INTENT_FILE))
  const template = JSON.parse(decodedJson
    .replaceAll('__ISSUED_AT__', '1000000')
    .replaceAll('__EXPIRES_AT__', String(1000000 + DESKTOP_HELPER_EXIT_INTENT_TTL_MS)))
  assert.equal(template.killConfirmedAt, null, 'the pre-kill record is NOT kill-confirmed')
  assert.equal(template.expiresAt - template.issuedAt, DESKTOP_HELPER_EXIT_INTENT_TTL_MS, 'short kill-imminent window')

  const [confirmPath, confirmKey] = decodeBase64Args(lines[confirmIndex])
  assert.equal(confirmPath, path.join(dir, EXIT_INTENT_FILE))
  assert.equal(confirmKey, REQUEST_KEY)
})

test('judge uses expiresAt: unconfirmed credential dies after 60s; confirmed credential survives a slow (minutes) next boot', () => {
  const issuedAt = 1_000_000
  const unconfirmed = buildExitIntent({
    ...identity(),
    state: 'issued',
    preparedAt: issuedAt,
    issuedAt,
    expiresAt: issuedAt + 60_000,
    killConfirmedAt: null,
  })
  // Negative ①: taskkill never ran — after the short window a later crash is NOT excused.
  assert.equal(judgeExpectedExit(unconfirmed, judgeOptions({ now: issuedAt + 59_999 })).expected, true)
  const expired = judgeExpectedExit(unconfirmed, judgeOptions({ now: issuedAt + 60_000 }))
  assert.equal(expired.expected, false)
  assert.equal(expired.why, 'expired')
  assert.equal(judgeExpectedExit(unconfirmed, judgeOptions({ now: issuedAt + 5 * 60_000 })).expected, false)

  const confirmedAt = issuedAt + 50
  const confirmed = buildExitIntent({
    ...identity(),
    state: 'issued',
    preparedAt: issuedAt,
    issuedAt,
    killConfirmedAt: confirmedAt,
    expiresAt: confirmedAt + KILL_CONFIRMED_EXIT_INTENT_TTL_MS,
  })
  // Positive ②: taskkill succeeded — a slow new boot evaluating minutes later is still expected.
  for (const elapsed of [90_000, 3 * 60_000, 9 * 60_000]) {
    const judged = judgeExpectedExit(confirmed, judgeOptions({ now: issuedAt + elapsed }))
    assert.equal(judged.expected, true, `${elapsed} ms after the write the slow boot must still be expected`)
    assert.equal(judged.why, 'ok')
  }
  // Identity is NOT relaxed: wrong boot / pid / profile are rejected even while confirmed.
  assert.equal(judgeExpectedExit(confirmed, judgeOptions({ now: issuedAt + 90_000, bootId: 'other@' + PROFILE })).expected, false)
  assert.equal(judgeExpectedExit(confirmed, judgeOptions({ now: issuedAt + 90_000, pid: PID + 1 })).expected, false)
  assert.equal(judgeExpectedExit(confirmed, judgeOptions({ now: issuedAt + 90_000, profileBinding: 'ffffffffffffffff' })).expected, false)
  // The confirmed window is finite too.
  const afterConfirmed = judgeExpectedExit(confirmed, judgeOptions({ now: confirmedAt + KILL_CONFIRMED_EXIT_INTENT_TTL_MS }))
  assert.equal(afterConfirmed.expected, false)
  assert.equal(afterConfirmed.why, 'expired')
})

test('REAL cmd.exe+PowerShell: write → unconfirmed expires for a late crash; confirm → slow boot expected; confirm is scoped', (t) => {
  if (!powershellAvailable()) {
    t.skip('powershell.exe is not available on this machine')
    return
  }
  const dir = tempStateDir('dsh exit intent windows ')
  const spec = helperSpec(dir) // default short TTL
  const script = buildGateScript({ appExePath: APP_EXE, relaunchDelaySeconds: 1, gateUrl: GATE_URL, exitIntent: spec })
  const lines = helperLines(script)
  const writeIndex = lines.findIndex((line) => line.includes('__ISSUED_AT__'))
  const confirmIndex = lines.findIndex((line) => line.includes('killConfirmedAt'))
  assert.ok(writeIndex > 0 && confirmIndex > writeIndex)
  const runBatch = batchRunner()

  // 1) The helper wrote issued but taskkill NEVER ran (no confirm line executed).
  runBatch(lines[writeIndex])
  const unconfirmed = readExitIntent(dir)
  assert.notEqual(unconfirmed, null)
  assert.equal(unconfirmed.state, 'issued')
  assert.equal(unconfirmed.killConfirmedAt, null)
  assert.equal(unconfirmed.expiresAt - unconfirmed.issuedAt, DESKTOP_HELPER_EXIT_INTENT_TTL_MS)
  // The old process is still alive; 60s later it truly crashes → new boot evaluates → expired → rollback.
  const lateCrash = judgeExpectedExit(unconfirmed, judgeOptions({ now: unconfirmed.issuedAt + 90_000 }))
  assert.equal(lateCrash.expected, false)
  assert.equal(lateCrash.why, 'expired')
  assert.equal(consumeExitIntent(dir, { at: unconfirmed.issuedAt + 90_000 }), null, 'an expired credential cannot be consumed')

  // 2) The helper's confirm line runs after a SUCCESSFUL taskkill (here milliseconds later).
  const beforeConfirm = Date.now() - 2000
  runBatch(lines[confirmIndex])
  const confirmed = readExitIntent(dir)
  assert.notEqual(confirmed, null)
  assert.equal(confirmed.state, 'issued')
  assert.equal(confirmed.kind, 'desktop-helper')
  assert.equal(confirmed.requestKey, REQUEST_KEY)
  assert.equal(confirmed.bootId, BOOT_ID, 'identity: bootId unchanged')
  assert.equal(confirmed.pid, PID, 'identity: pid unchanged')
  assert.equal(confirmed.profileBinding, PROFILE, 'identity: profileBinding unchanged')
  assert.equal(confirmed.issuedAt, unconfirmed.issuedAt, 'issuedAt is not rewritten')
  assert.ok(confirmed.killConfirmedAt >= beforeConfirm && confirmed.killConfirmedAt <= Date.now() + 2000)
  assert.equal(confirmed.expiresAt - confirmed.killConfirmedAt, KILL_CONFIRMED_EXIT_INTENT_TTL_MS)
  assert.ok(confirmed.expiresAt > unconfirmed.expiresAt)
  assert.deepEqual(fs.readdirSync(dir), [EXIT_INTENT_FILE], 'atomic confirm leaves no tmp file')

  // 3) Positive ②: a slow boot that evaluates 90 s / 3 min after the WRITE (past the old 60 s TTL) is still expected.
  assert.equal(judgeExpectedExit(confirmed, judgeOptions({ now: unconfirmed.issuedAt + 90_000 })).expected, true)
  assert.equal(judgeExpectedExit(confirmed, judgeOptions({ now: unconfirmed.issuedAt + 3 * 60_000 })).expected, true)
  // Wrong identity is still rejected at the late (slow-boot) evaluation time.
  assert.equal(judgeExpectedExit(confirmed, judgeOptions({ now: unconfirmed.issuedAt + 90_000, bootId: 'other@' + PROFILE })).expected, false)
  assert.equal(judgeExpectedExit(confirmed, judgeOptions({ now: unconfirmed.issuedAt + 90_000, pid: PID + 1 })).expected, false)
  assert.equal(judgeExpectedExit(confirmed, judgeOptions({ now: unconfirmed.issuedAt + 90_000, profileBinding: 'ffffffffffffffff' })).expected, false)
  // The confirmed window still expires (finite).
  assert.equal(judgeExpectedExit(confirmed, judgeOptions({ now: confirmed.killConfirmedAt + KILL_CONFIRMED_EXIT_INTENT_TTL_MS })).why, 'expired')
  // consume at the slow-boot time works exactly once.
  const consumed = consumeExitIntent(dir, { at: unconfirmed.issuedAt + 90_000 })
  assert.notEqual(consumed, null)
  assert.equal(consumed.state, 'consumed')
  assert.equal(consumeExitIntent(dir, { at: unconfirmed.issuedAt + 90_001 }), null)

  // 4) Confirm is scoped to OUR desktop-helper credential of THIS requestKey.
  const otherDir = tempStateDir('dsh exit intent scoped ')
  const otherSpec = helperSpec(otherDir)
  const otherScript = buildGateScript({ appExePath: APP_EXE, gateUrl: GATE_URL, exitIntent: otherSpec })
  const otherConfirm = helperLines(otherScript).find((line) => line.includes('killConfirmedAt'))
  const now = Date.now()
  assert.equal(issueExitIntent(otherDir, identity({ kind: EXIT_INTENT_KINDS.COMMAND }), { now }).ok, true)
  const commandBefore = readExitIntent(otherDir)
  runBatch(otherConfirm)
  const commandAfter = readExitIntent(otherDir)
  assert.equal(commandAfter.kind, 'command', 'a command-kind credential is not confirmed by the helper')
  assert.equal(commandAfter.killConfirmedAt, null)
  assert.equal(commandAfter.expiresAt, commandBefore.expiresAt)
  // Another requestKey of the helper kind is not touched either.
  const freshDir = tempStateDir('dsh exit intent otherkey ')
  fs.mkdirSync(freshDir, { recursive: true })
  assert.equal(issueExitIntent(freshDir, identity({
    kind: EXIT_INTENT_KINDS.DESKTOP_HELPER,
    requestKey: 'g8@2000000000000', generation: 8, requestedAt: 2000000000000,
  }), { now }).ok, true)
  const otherKeyBefore = readExitIntent(freshDir)
  const freshConfirmScript = buildGateScript({ appExePath: APP_EXE, gateUrl: GATE_URL, exitIntent: helperSpec(freshDir) })
  runBatch(helperLines(freshConfirmScript).find((line) => line.includes('killConfirmedAt')))
  const otherKeyAfter = readExitIntent(freshDir)
  assert.equal(otherKeyAfter.killConfirmedAt, null, 'a credential of another requestKey is not confirmed')
  assert.equal(otherKeyAfter.expiresAt, otherKeyBefore.expiresAt)
})
