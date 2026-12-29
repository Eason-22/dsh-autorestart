/**
 * A SCHEDULING TIMEOUT IS NOT A WITHDRAWAL (2026-12-15, t44).
 *
 * THE REAL MACHINE, same generation, two records:
 *   last-restart-request.json  08:19:52  result: "cancelled"
 *       reason: "the restart could not be scheduled twice: … ETIMEDOUT; … ETIMEDOUT"
 *   last-restart-verdict.json  08:21:50  result: "ok", new bootId, every check passed
 *
 * The scheduling command that had "timed out" fired the restart two minutes later.
 * The withdrawal now WAITS for a confirmation window: the request is kept, nothing
 * is scheduled again, and a boot inside the window records `succeeded`.
 *
 * ESM only, Node builtins only.
 */

import './_tmp-guard.mjs'
import { isolateMarketState } from './_market-isolation.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { createRuntime, normalizeConfig, takePreRestartSnapshot, RESTART_REQUEST_STATES, RESTART_SCHEDULE_CONFIRM_WINDOW_MS } from '../index.js'
import { requestRestart } from '../lib/checkpoint.js'
import { readRestartRequestRecord, RESTART_REQUEST_FILE } from '../index.js'

isolateMarketState()

const APP_EXE = 'C:\\Program Files\\DeepSeek Harness\\DeepSeek Harness.exe'

/** A fake Cordis context: enough for the runtime to exist. */
function fakeContext() {
  const logs = []
  const record = (level) => (...parts) => {
    logs.push({ level, text: parts.map((p) => (typeof p === 'string' ? p : JSON.stringify(p))).join(' ') })
  }
  const ctx = {
    logger: { info: record('info'), warn: record('warn'), error: record('error') },
    agents: { list: () => [], roots: () => [], get: () => undefined },
    goals: { get: () => undefined, disarm: () => undefined, pause: () => undefined, resume: () => undefined },
    tools: { register: () => () => {}, guard: () => () => {} },
    get: () => undefined,
    on: () => () => {},
    effect: (fn) => { try { const d = fn(); return () => { if (typeof d === 'function') d() } } catch { return () => {} } },
    interval: () => () => {},
    timeout: () => () => {},
    provide: () => {},
    emit: () => {},
  }
  return { ctx, logs }
}

/** A state directory plus a profile-looking tree. */
function fixture(t, label) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-ar-t44-${label}-`))
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  const profile = path.join(base, 'profile')
  fs.mkdirSync(path.join(profile, 'node_modules', 'demo-plugin'), { recursive: true })
  fs.writeFileSync(path.join(profile, 'cordis.patch.yml'), 'rows:\n  - id: demo\n', 'utf8')
  fs.writeFileSync(path.join(profile, 'package.json'), '{"name":"demo-profile"}\n', 'utf8')
  fs.writeFileSync(path.join(profile, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n', 'utf8')
  fs.writeFileSync(path.join(profile, 'node_modules', 'demo-plugin', 'package.json'), '{"name":"demo-plugin"}\n', 'utf8')
  const previous = process.env.DSH_PROFILE_DIR
  process.env.DSH_PROFILE_DIR = profile
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_PROFILE_DIR
    else process.env.DSH_PROFILE_DIR = previous
  })
  const dir = path.join(base, 'state')
  fs.mkdirSync(dir, { recursive: true })
  return { base, profile, dir, file: path.join(dir, 'state.json') }
}

/** A runtime whose detached helper times out on every call. */
function runtimeWithFailingSchedule(t, label, { fail = true } = {}) {
  const { dir, file } = fixture(t, label)
  const fake = fakeContext()
  const scheduled = []
  const runtime = createRuntime(fake.ctx, normalizeConfig({
    stateFile: file,
    restartMode: 'app',
    settleMs: 0,
    restartGraceMs: 0,
    backupOnRestart: false,
    backupIncludePlugins: false,
  }), {
    env: { isDesktopApp: true, appExePath: APP_EXE },
    snapshot: (options) => takePreRestartSnapshot(options),
    scheduleDetached: (options) => {
      scheduled.push(options)
      return fail
        ? { ok: false, method: 'test', error: 'spawnSync powershell.exe ETIMEDOUT' }
        : { ok: true, method: 'test', error: null }
    },
  })
  requestRestart(runtime.state, { reason: 'test', bySessionId: 'sess-requester' })
  return { runtime, dir, file, fake, scheduled }
}

/** What `last-restart-request.json` on disk says right now. */
function requestRecord(dir) {
  const file = path.join(dir, RESTART_REQUEST_FILE)
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

// ---------------------------------------------------------------------------
// ① TWO FAILED SCHEDULES ⇒ NOT CANCELLED, THE REQUEST IS KEPT
// ---------------------------------------------------------------------------

test('① after two failed scheduling attempts the request is deferred, not cancelled', async (t) => {
  const { runtime, dir, scheduled } = runtimeWithFailingSchedule(t, 'twice')

  await runtime.executeRestart() // attempt 1 → rollback (failedAttempts 1)
  await runtime.executeRestart() // attempt 2 → rollback (failedAttempts 2) → confirm window

  const record = requestRecord(dir)
  assert.notEqual(record.result, RESTART_REQUEST_STATES.CANCELLED, `not cancelled: ${JSON.stringify(record)}`)
  assert.equal(record.result, RESTART_REQUEST_STATES.DEFERRED, 'it waits for the late helper to confirm')
  assert.match(String(record.reason), /waiting for the late restart helper to confirm/)

  assert.ok(runtime.state.restart, 'state.restart is STILL there')
  assert.ok(Number.isFinite(Number(runtime.state.restart.scheduleConfirmUntil)), 'the window is on record')
  assert.ok(
    Number(runtime.state.restart.scheduleConfirmUntil) > Date.now(),
    'the window is in the future',
  )
  assert.ok(Number(runtime.state.restart.scheduleConfirmUntil) - Date.now() <= RESTART_SCHEDULE_CONFIRM_WINDOW_MS + 1000)
  assert.equal(scheduled.length, 2, 'two scheduling attempts, no more')
})

// ---------------------------------------------------------------------------
// ④ NOTHING IS SCHEDULED AGAIN WHILE THE WINDOW IS OPEN
// ---------------------------------------------------------------------------

test('④ while the window is open the tick does not schedule again', async (t) => {
  const { runtime, scheduled } = runtimeWithFailingSchedule(t, 'no-repeat')

  await runtime.executeRestart()
  await runtime.executeRestart()
  assert.equal(scheduled.length, 2)

  // tick is the poller's function; call it a few times while the window is open.
  const tick = runtime.tick
  assert.equal(typeof tick, 'function', 'the runtime exposes tick')
  for (let round = 0; round < 5; round += 1) await tick()

  assert.equal(scheduled.length, 2, `no extra scheduling while confirming: ${scheduled.length}`)
  assert.ok(runtime.state.restart, 'the request is still kept')
})

// ---------------------------------------------------------------------------
// ② AFTER THE WINDOW, STILL ALIVE ⇒ IT IS WITHDRAWN, WITH THE ORIGINAL REASON
// ---------------------------------------------------------------------------

test('② when the window passes and this process is still alive the request is withdrawn', async (t) => {
  const { runtime, dir } = runtimeWithFailingSchedule(t, 'expired')

  await runtime.executeRestart()
  await runtime.executeRestart()

  // Move the clock to the end of the window (what the 90 s wait would do).
  runtime.state.restart.scheduleConfirmUntil = Date.now() - 1
  await runtime.tick()

  const record = requestRecord(dir)
  assert.equal(record.result, RESTART_REQUEST_STATES.CANCELLED, 'now it is withdrawn')
  assert.match(String(record.reason), /the restart could not be scheduled twice/)
  assert.match(String(record.reason), /ETIMEDOUT/, 'the original failure text is still in the reason')
  assert.ok(!runtime.state.restart, 'the request is gone at last')
})

// ---------------------------------------------------------------------------
// ③ THE BOOT INSIDE THE WINDOW RECORDS SUCCESS, NOT CANCELLED
// ---------------------------------------------------------------------------

test('③ a verified boot writes the request record as succeeded', async (t) => {
  const { runtime, dir } = runtimeWithFailingSchedule(t, 'boot-ok', { fail: false })

  // The state as the NEW process sees it: a request that was waiting for
  // confirmation, then a verdict that says the restart really happened.
  runtime.state.restart = { generation: 11, requestedAt: Date.now() - 5000, requesters: [{ sessionId: 'sess-requester' }] }
  // BOOT-4: an ok verdict must prove the process changed — the new instance's
  // own boot id differs from the old runtime's boot id.
  runtime.recordRestartVerdict({
    result: 'ok',
    reason: 'the new instance came up and every check passed',
    bootId: 'boot-new-instance',
    previousBootId: runtime.bootId,
  })

  const record = requestRecord(dir)
  assert.equal(record.result, RESTART_REQUEST_STATES.SUCCEEDED, `the request record says the restart SUCCEEDED: ${JSON.stringify(record)}`)
  assert.notEqual(record.result, RESTART_REQUEST_STATES.CANCELLED, 'cancelled and ok never coexist')
})

test('③ a cancelled record is superseded by a later verified boot', async (t) => {
  const { runtime, dir } = runtimeWithFailingSchedule(t, 'boot-supersedes', { fail: false })
  // The field shape: the record says cancelled (written by the timeout) …
  runtime.state.restart = { generation: 11, requestedAt: Date.now() - 5000, requesters: [{ sessionId: 'sess-requester' }] }
  runtime.dropRestartRequest({ reason: 'the restart could not be scheduled twice: … ETIMEDOUT', by: 'rollback' })
  assert.equal(requestRecord(dir).result, RESTART_REQUEST_STATES.CANCELLED)

  // … and then the new instance verifies itself: ok.
  runtime.recordRestartVerdict({
    result: 'ok',
    reason: 'the new instance came up and every check passed',
    bootId: 'boot-new-instance',
    previousBootId: runtime.bootId,
  })
  assert.equal(requestRecord(dir).result, RESTART_REQUEST_STATES.SUCCEEDED, 'the verdict wins: succeeded, not cancelled')
})
