/**
 * THE PAUSE IS ON DISK BEFORE THE RESTART (2026-12-14, t41).
 *
 * t40 left a hole and left it open on purpose: the pause was fire-and-forget, so
 * a restart in the same instant lost the record and the team came back paused
 * for ever. This file pins the two answers — write it at once (B) and wait for
 * it before killing the process (A) — plus the asymmetry: a FAILED pause is not
 * an interruption.
 *
 * ESM only, Node builtins only.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  PAUSE_STATES,
  pauseLedgerPath,
  pausedByThisRestart,
  readPauseLedger,
  stampPausedTeam,
  waitForPauseWork,
} from '../lib/pause-ledger.js'
import { selectTeams } from '../lib/agent-teams-recovery.js'

const BOOT_AT = 1_800_000_000_000

/** A state path inside a fresh directory (only its folder matters here). */
function statePath(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ar-t41-'))
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {}
  })
  return path.join(dir, 'state.json')
}

// ---------------------------------------------------------------------------
// ① THE RECORD IS ON DISK, WITH THE TEAM AND THE GENERATION
// ---------------------------------------------------------------------------

test('① what is on disk before the restart names the team and its generation', (t) => {
  const stateFile = statePath(t)

  // B: stamped the moment the pause STARTS.
  stampPausedTeam(stateFile, 'alpha', { generation: 11, at: BOOT_AT, status: PAUSE_STATES.PAUSING })

  const printed = fs.readFileSync(pauseLedgerPath(stateFile), 'utf8')
  assert.match(printed, /"alpha"/, 'the team is named on disk')
  assert.match(printed, /"generation": 11/)

  // ... and updated when it lands.
  stampPausedTeam(stateFile, 'alpha', { generation: 11, at: BOOT_AT + 10, status: PAUSE_STATES.PAUSED })
  assert.deepEqual(pausedByThisRestart(stateFile), ['alpha'])
})

// ---------------------------------------------------------------------------
// ② THE WAIT NEVER HOLDS THE RESTART FOR MORE THAN ITS BUDGET
// ---------------------------------------------------------------------------

test('② a pause that never answers times out and the restart goes on', async () => {
  const never = new Promise(() => {})
  const started = Date.now()
  const result = await waitForPauseWork(never, { timeoutMs: 120 })
  const elapsed = Date.now() - started

  assert.equal(result.timedOut, true)
  assert.equal(result.completed, false)
  assert.match(result.detail, /did not finish within 120ms/)
  assert.ok(elapsed < 2000, `it did not hold the caller: ${elapsed}ms`)
})

test('② a pause that answers is reported as finished', async () => {
  const result = await waitForPauseWork(Promise.resolve({ paused: [] }), { timeoutMs: 500 })
  assert.equal(result.completed, true)
  assert.equal(result.timedOut, false)
})

test('② no pause in flight is not a wait at all', async () => {
  const result = await waitForPauseWork(null, { timeoutMs: 500 })
  assert.equal(result.completed, true)
})

// ---------------------------------------------------------------------------
// ③ A FAILED PAUSE IS NOT AN INTERRUPTION
// ---------------------------------------------------------------------------

test('③ a failed pause is on disk, but the boot does not treat it as interrupted', (t) => {
  const stateFile = statePath(t)

  stampPausedTeam(stateFile, 'beta', { generation: 11, at: BOOT_AT, status: PAUSE_STATES.PAUSING })
  stampPausedTeam(stateFile, 'beta', {
    generation: 11,
    at: BOOT_AT + 5,
    status: PAUSE_STATES.FAILED,
    reason: 'http-409',
    detail: '{"error":"team is staged"}',
  })

  // It IS recorded (the operator can read why) …
  const ledger = readPauseLedger(stateFile)
  assert.equal(ledger.beta.status, 'failed')
  assert.equal(ledger.beta.reason, 'http-409')
  assert.match(ledger.beta.detail, /staged/)

  // … and it is NOT handed to the recovery as "we paused this one".
  assert.deepEqual(pausedByThisRestart(stateFile), [])

  // WHICH IS WHAT KEEPS THE TIME RULE IN CHARGE for that team: it was never
  // stopped, so a record it wrote afterwards is not an interruption.
  const team = {
    teamId: 'beta',
    captainSessionId: 'session-captain',
    halted: false,
    phase: null,
    status: 'running',
    unfinished: 2,
    updatedAt: BOOT_AT + 5_000,
  }
  const chosen = selectTeams({
    teams: [team],
    mode: 'interrupted-only',
    interruptedSessions: ['session-captain'],
    bootAt: BOOT_AT,
    pausedTeamIds: pausedByThisRestart(stateFile),
  })
  assert.equal(chosen.chosen.length, 0, 'not interrupted, because it was never paused')
})

// ---------------------------------------------------------------------------
// ④ PAUSED ⇒ ON DISK ⇒ THE BOOT RECOVERY PICKS IT UP (ties to t40's ⑦)
// ---------------------------------------------------------------------------

test('④ a team paused before the restart is recovered after it', (t) => {
  const stateFile = statePath(t)
  stampPausedTeam(stateFile, 'alpha', { generation: 11, at: BOOT_AT, status: PAUSE_STATES.PAUSING })
  stampPausedTeam(stateFile, 'alpha', { generation: 11, at: BOOT_AT + 20, status: PAUSE_STATES.PAUSED })

  // THE SAME INSTANT AS t40's ⑦: the pause refreshed the team record, so
  // `updatedAt` is AFTER the boot that paused it.
  const team = {
    teamId: 'alpha',
    captainSessionId: 'session-captain',
    halted: false,
    phase: null,
    status: 'running',
    unfinished: 2,
    updatedAt: BOOT_AT + 5_000,
  }

  const clockOnly = selectTeams({
    teams: [team],
    mode: 'interrupted-only',
    interruptedSessions: ['session-captain'],
    bootAt: BOOT_AT,
  })
  assert.equal(clockOnly.chosen.length, 0, 'the clock alone says no')

  const withLedger = selectTeams({
    teams: [team],
    mode: 'interrupted-only',
    interruptedSessions: ['session-captain'],
    bootAt: BOOT_AT,
    pausedTeamIds: pausedByThisRestart(stateFile),
  })
  assert.deepEqual(withLedger.chosen.map((entry) => entry.teamId), ['alpha'], 'the ledger says yes')
})

// ---------------------------------------------------------------------------
// THE LEDGER IS WRITTEN ATOMICALLY, NOT IN PLACE
// ---------------------------------------------------------------------------

test('the ledger is replaced atomically (no .tmp left behind)', (t) => {
  const stateFile = statePath(t)
  stampPausedTeam(stateFile, 'alpha', { generation: 1, status: PAUSE_STATES.PAUSED })
  const dir = path.dirname(pauseLedgerPath(stateFile))
  const leftovers = fs.readdirSync(dir).filter((name) => name.includes('.tmp-'))
  assert.deepEqual(leftovers, [], 'the rename cleaned up after itself')
})
