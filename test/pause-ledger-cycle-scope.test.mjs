/**
 * THE PAUSE BELONGS TO ONE RESTART ROUND — AND IS GIVEN BACK ONCE (2026-12-30).
 *
 * THE RULE (approved by the user):
 *   - The TEAM side only undoes a stop THIS round confirmed: the ledger row is a
 *     CONFIRMED pause whose confirmed.generation is STRICTLY the generation the
 *     caller asks about. The previous generation (g-1) is no longer "this round".
 *   - A round gives a paused team back ONCE. The round that resumed the team
 *     marks the row returned (returnedAt / returnedBootId / returnedReason).
 *     Every later read of the same round — and the diagnostic read with
 *     generation === null — skips a returned row.
 *   - A NEW pause attempt / confirmation is a fresh row: it never inherits the
 *     old returned marks, so the team can be woken (and returned) again.
 *   - The GOAL side is UNTOUCHED: pauseIntentInScope keeps its g / g-1 window,
 *     and ourPauseIntents keeps reading every intent of that window.
 *
 * ESM only, Node builtins only.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'

import {
  PAUSE_STATES,
  confirmedOf,
  confirmedPausedTeamCaptains,
  convergePauseLedger,
  isConfirmedPause,
  isPauseIntentEntry,
  markPausedTeamsReturned,
  ourPauseIntents,
  pauseIntentInScope,
  pauseLedgerPath,
  pausedByThisRestart,
  readPauseLedger,
  stampPausedTeam,
  writePauseLedger,
} from '../lib/pause-ledger.js'

const T0 = 1_800_000_000_000

// Fixture roots live under ~/.dsh-scratch only (AGENTS §15); the whole run root
// is removed when the file finishes and each test removes its own directory.
const SCRATCH_ROOT = path.join(os.homedir(), '.dsh-scratch', 'test-runs', 'dsh-autorestart')
const RUN_ROOT = path.join(SCRATCH_ROOT, `pause-ledger-cycle-scope-${process.pid}-${Date.now().toString(36)}`)
fs.mkdirSync(RUN_ROOT, { recursive: true })
after(() => {
  fs.rmSync(RUN_ROOT, { recursive: true, force: true })
  assert.equal(fs.existsSync(RUN_ROOT), false, 'the run root under ~/.dsh-scratch is removed as a whole')
})

/** A fresh state path inside this run's scratch root; label keeps failures readable. */
function statePath(t, label) {
  fs.mkdirSync(RUN_ROOT, { recursive: true })
  const dir = fs.mkdtempSync(path.join(RUN_ROOT, `${label}-`))
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })
  return path.join(dir, 'state.json')
}

/** Stamp a CONFIRMED pause of `generation` at `at`. */
function stampConfirmed(file, teamId, generation, { at = T0, sessionId = 'session-c', goalSnapshot = null } = {}) {
  stampPausedTeam(file, teamId, {
    generation,
    at,
    status: PAUSE_STATES.PAUSED,
    ...(sessionId !== null ? { sessionId } : {}),
    ...(goalSnapshot !== null ? { goalSnapshot } : {}),
  })
}

/** Raw ledger file text — lets us prove that a no-op call did not rewrite the file. */
function rawLedger(file) {
  return fs.readFileSync(pauseLedgerPath(file), 'utf8')
}

const ids = (rows) => rows.map((row) => row.teamId)

// ---------------------------------------------------------------------------
// ① STRICT ROUND: ONLY confirmed.generation === generation COUNTS FOR THE TEAM
// ---------------------------------------------------------------------------

test('① strict round: a confirmed pause of generation g counts for g, NOT for g+1 (the old g-1 window is gone) and NOT for g-1', (t) => {
  const file = statePath(t, 'strict')
  stampConfirmed(file, 'team-g', 1265)

  // Its own round: included, with the full captain shape.
  assert.deepEqual(ids(confirmedPausedTeamCaptains(file, { generation: 1265 })), ['team-g'])
  assert.deepEqual(pausedByThisRestart(file, { generation: 1265 }), ['team-g'])

  // The next round used to accept g-1; now it must NOT.
  assert.deepEqual(confirmedPausedTeamCaptains(file, { generation: 1266 }), [], 'g-1 confirmation is not this round')
  assert.deepEqual(pausedByThisRestart(file, { generation: 1266 }), [], 'the boot after the pause no longer inherits it')

  // Any other generation is excluded too.
  assert.deepEqual(confirmedPausedTeamCaptains(file, { generation: 1264 }), [])
  assert.deepEqual(pausedByThisRestart(file, { generation: 1264 }), [])
  assert.deepEqual(pausedByThisRestart(file, { generation: 1267 }), [])
})

test('① strict round: a numeric generation argument is compared as a number', (t) => {
  const file = statePath(t, 'numeric')
  stampConfirmed(file, 'team-g', 1265)
  assert.deepEqual(pausedByThisRestart(file, { generation: '1265' }), ['team-g'])
  assert.deepEqual(pausedByThisRestart(file, { generation: '1266' }), [])
})

test('① confirmedPausedTeamCaptains shape is unchanged: {teamId, sessionId, generation, at, goalSnapshot}', (t) => {
  const file = statePath(t, 'shape')
  const snap = { goalId: 'goal-b', phase: 'paused', revision: 4, updatedAt: T0 + 560, at: T0 + 600 }
  stampConfirmed(file, 'team-shape', 1265, { at: T0 + 10, sessionId: 'session-c', goalSnapshot: snap })
  assert.deepEqual(confirmedPausedTeamCaptains(file, { generation: 1265 }), [
    { teamId: 'team-shape', sessionId: 'session-c', generation: 1265, at: T0 + 10, goalSnapshot: snap },
  ])
})

// ---------------------------------------------------------------------------
// ② ONLY A CONFIRMED PAUSE: PAUSING / FAILED / USER PAUSE / OLD FORMAT EXCLUDED
// ---------------------------------------------------------------------------

test('② unconfirmed attempts are excluded from both team readers (pausing, failed+stale-pausing, failed http-500)', (t) => {
  // pausing only
  const pausing = statePath(t, 'pausing')
  stampPausedTeam(pausing, 'team-pausing', { generation: 1265, at: T0, status: PAUSE_STATES.PAUSING, sessionId: 'session-c' })
  assert.deepEqual(confirmedPausedTeamCaptains(pausing, { generation: 1265 }), [])
  assert.deepEqual(pausedByThisRestart(pausing, { generation: 1265 }), [])

  // failed + stale-pausing (confirmation lost, never confirmed)
  const stale = statePath(t, 'stale')
  stampPausedTeam(stale, 'team-stale', { generation: 1265, at: T0, status: PAUSE_STATES.PAUSING, sessionId: 'session-c' })
  stampPausedTeam(stale, 'team-stale', { generation: 1265, at: T0 + 1, status: PAUSE_STATES.FAILED, reason: 'stale-pausing' })
  assert.equal(isConfirmedPause(readPauseLedger(stale)['team-stale']), false)
  assert.deepEqual(confirmedPausedTeamCaptains(stale, { generation: 1265 }), [])
  assert.deepEqual(pausedByThisRestart(stale, { generation: 1265 }), [])
  assert.deepEqual(pausedByThisRestart(stale), [])

  // failed for a real reason: never landed
  const failed = statePath(t, 'failed')
  stampPausedTeam(failed, 'team-failed', { generation: 1265, at: T0, status: PAUSE_STATES.FAILED, reason: 'http-500', sessionId: 'session-c' })
  assert.deepEqual(confirmedPausedTeamCaptains(failed, { generation: 1265 }), [])
  assert.deepEqual(pausedByThisRestart(failed, { generation: 1265 }), [])
})

test('② a team the user paused never appears in the ledger, so neither reader returns it', (t) => {
  const file = statePath(t, 'user')
  // The plugin only records pauses it started; the user's pause lives elsewhere.
  stampConfirmed(file, 'team-ours', 1265)
  assert.deepEqual(pausedByThisRestart(file, { generation: 1265 }), ['team-ours'])
  assert.equal(readPauseLedger(file)['team-user'], undefined)
})

test('② old-format rows: a legacy paused row without generation is excluded for a concrete round; a legacy row with generation counts for that generation only', (t) => {
  const file = statePath(t, 'legacy')
  writePauseLedger(file, {
    'legacy-no-gen': { at: T0, status: 'paused', sessionId: 'session-old' },
    'legacy-gen': { generation: 1265, at: T0, status: 'paused', sessionId: 'session-c' },
    'legacy-pausing': { generation: 1265, at: T0, status: 'pausing', sessionId: 'session-c' },
    // A lastConfirmed that never carried a generation: confirmedOf reports null.
    'legacy-null-confirmed': { status: 'paused', at: T0, lastConfirmed: { at: T0, sessionId: 'session-old' } },
  }, { now: () => T0 })

  // Legacy rows still read back (confirmedOf falls back to the top-level paused row).
  // confirmedOf is NOT changed: a legacy row with no generation normalises to 0
  // (Number(null)); a lastConfirmed without a generation is null.
  const ledger = readPauseLedger(file)
  assert.equal(isConfirmedPause(ledger['legacy-no-gen']), true)
  assert.equal(confirmedOf(ledger['legacy-no-gen']).generation, 0, 'confirmedOf legacy normalisation is left untouched')
  assert.equal(confirmedOf(ledger['legacy-null-confirmed']).generation, null)

  // A legacy confirmation with generation null / 0 is NOT this round (or any other concrete round).
  assert.deepEqual(pausedByThisRestart(file, { generation: 1265 }), ['legacy-gen'])
  assert.deepEqual(ids(confirmedPausedTeamCaptains(file, { generation: 1265 })), ['legacy-gen'])
  assert.deepEqual(pausedByThisRestart(file, { generation: 1266 }), [])
  assert.deepEqual(confirmedPausedTeamCaptains(file, { generation: 1266 }), [])
  // legacy pausing is not confirmed.
  assert.equal(isConfirmedPause(ledger['legacy-pausing']), false)
  // The diagnostic read (generation null) has no round filter: the legacy confirmations show up.
  assert.deepEqual(pausedByThisRestart(file), ['legacy-no-gen', 'legacy-gen', 'legacy-null-confirmed'])
  // mark with a concrete generation never touches them; only the matching legacy row is marked.
  assert.deepEqual(markPausedTeamsReturned(file, { generation: 1265, bootId: 'b', reason: 'r', now: T0 + 5 }), { changed: true, teams: ['legacy-gen'] })
  assert.deepEqual(pausedByThisRestart(file), ['legacy-no-gen', 'legacy-null-confirmed'])
})

// ---------------------------------------------------------------------------
// ③ returnedAt FILTER: A RETURNED ROW IS NEVER READ AGAIN BY THE TEAM SIDE
// ---------------------------------------------------------------------------

test('③ after the round marks a team returned, the SAME generation no longer sees it (both readers)', (t) => {
  const file = statePath(t, 'returned-same')
  stampConfirmed(file, 'team-a', 1265)
  stampConfirmed(file, 'team-b', 1265)
  assert.deepEqual(pausedByThisRestart(file, { generation: 1265 }), ['team-a', 'team-b'])

  const result = markPausedTeamsReturned(file, { generation: 1265, bootId: 'boot-1', reason: 'team-return', teamIds: ['team-a'], now: T0 + 100 })
  assert.deepEqual(result, { changed: true, teams: ['team-a'] })

  // Only team-a is returned; team-b is still this round's open pause.
  assert.deepEqual(pausedByThisRestart(file, { generation: 1265 }), ['team-b'])
  assert.deepEqual(ids(confirmedPausedTeamCaptains(file, { generation: 1265 })), ['team-b'])

  // Returning the rest empties both readers for this round.
  assert.deepEqual(markPausedTeamsReturned(file, { generation: 1265, bootId: 'boot-1', reason: 'team-return', now: T0 + 200 }), { changed: true, teams: ['team-b'] })
  assert.deepEqual(pausedByThisRestart(file, { generation: 1265 }), [])
  assert.deepEqual(confirmedPausedTeamCaptains(file, { generation: 1265 }), [])
})

test('③ returned rows are skipped by the diagnostic read too (generation null / omitted), while unreturned other-round rows stay visible', (t) => {
  const file = statePath(t, 'returned-diag')
  stampConfirmed(file, 'team-old', 1264)
  stampConfirmed(file, 'team-now', 1265)
  markPausedTeamsReturned(file, { generation: 1264, bootId: 'boot-old', reason: 'team-return', now: T0 + 50 })
  assert.deepEqual(pausedByThisRestart(file), ['team-now'], 'diagnostic read excludes returned team-old')
  assert.deepEqual(pausedByThisRestart(file, { generation: null }), ['team-now'])
  assert.deepEqual(ids(confirmedPausedTeamCaptains(file)), ['team-now'])
  assert.deepEqual(ids(confirmedPausedTeamCaptains(file, { generation: null })), ['team-now'])
})

test('③ generation=null is a diagnostic read: no round filter, but still confirmed-only and returned rows excluded', (t) => {
  const file = statePath(t, 'diag')
  stampConfirmed(file, 'team-1264', 1264)
  stampConfirmed(file, 'team-1265', 1265)
  // Unconfirmed attempts of any generation never show up.
  stampPausedTeam(file, 'team-pausing', { generation: 1265, at: T0, status: PAUSE_STATES.PAUSING, sessionId: 'session-c' })
  stampPausedTeam(file, 'team-stale', { generation: 1265, at: T0, status: PAUSE_STATES.FAILED, reason: 'stale-pausing', sessionId: 'session-c' })
  stampPausedTeam(file, 'team-failed', { generation: 1265, at: T0, status: PAUSE_STATES.FAILED, reason: 'http-500', sessionId: 'session-c' })
  assert.deepEqual(pausedByThisRestart(file), ['team-1264', 'team-1265'])
  assert.deepEqual(ids(confirmedPausedTeamCaptains(file)), ['team-1264', 'team-1265'])
  // Return one of them: the diagnostic read hides it, the other stays.
  markPausedTeamsReturned(file, { generation: 1265, bootId: 'boot-1265', reason: 'team-return', now: T0 + 10 })
  assert.deepEqual(pausedByThisRestart(file), ['team-1264'])
  assert.deepEqual(ids(confirmedPausedTeamCaptains(file)), ['team-1264'])
  assert.deepEqual(pausedByThisRestart(file, { generation: 1265 }), [])
})

// ---------------------------------------------------------------------------
// ④ markPausedTeamsReturned: FIELDS, ROUND FILTER, teamIds FILTER, IDEMPOTENCE
// ---------------------------------------------------------------------------

test('④ mark writes top-level returnedAt / returnedBootId / returnedReason and readPauseLedger round-trips them', (t) => {
  const file = statePath(t, 'mark-fields')
  stampConfirmed(file, 'team-a', 1265, { at: T0 })
  stampPausedTeam(file, 'team-b', { generation: 1265, at: T0, status: PAUSE_STATES.PAUSING, sessionId: 'session-c' })

  const result = markPausedTeamsReturned(file, { generation: 1265, bootId: 'boot-1265', reason: 'team-return', now: T0 + 500 })
  assert.deepEqual(result, { changed: true, teams: ['team-a'] })

  const entry = readPauseLedger(file)['team-a']
  assert.equal(entry.returnedAt, T0 + 500, 'returnedAt is kept on read')
  assert.equal(entry.returnedBootId, 'boot-1265', 'returnedBootId is kept on read')
  assert.equal(entry.returnedReason, 'team-return', 'returnedReason is kept on read')
  // The confirmation itself is untouched.
  assert.equal(entry.status, PAUSE_STATES.PAUSED)
  assert.equal(entry.lastConfirmed.generation, 1265)
  assert.equal(entry.lastConfirmed.at, T0)
  // The unconfirmed row was not touched at all.
  const other = readPauseLedger(file)['team-b']
  assert.equal(other.returnedAt, undefined)
  assert.equal(other.returnedBootId, undefined)
  assert.equal(other.returnedReason, undefined)

  // On disk the marks are top-level fields of the entry, written atomically.
  const onDisk = JSON.parse(rawLedger(file))
  assert.equal(onDisk.teams['team-a'].returnedAt, T0 + 500)
  assert.equal(onDisk.teams['team-a'].returnedBootId, 'boot-1265')
  assert.equal(onDisk.teams['team-a'].returnedReason, 'team-return')
  assert.equal(onDisk.updatedAt, T0 + 500, 'the ledger updatedAt uses the given now')
  const leftovers = fs.readdirSync(path.dirname(pauseLedgerPath(file))).filter((name) => name.includes('.tmp-') || name.endsWith('.lock'))
  assert.deepEqual(leftovers, [], 'the atomic rename left no temp file and the ledger lock was released')
})

test('④ mark defaults: empty bootId / reason are OMITTED on disk (never null), returnedAt still recorded; empty strings are omitted too', (t) => {
  const file = statePath(t, 'mark-defaults')
  stampConfirmed(file, 'team-a', 1265)
  stampConfirmed(file, 'team-b', 1265)
  const result = markPausedTeamsReturned(file, { generation: 1265, teamIds: ['team-a'], now: T0 + 7 })
  assert.deepEqual(result, { changed: true, teams: ['team-a'] })
  const onDisk = JSON.parse(rawLedger(file)).teams['team-a']
  assert.equal(onDisk.returnedAt, T0 + 7)
  assert.equal('returnedBootId' in onDisk, false, 'a null bootId is not written as null — the key is omitted')
  assert.equal('returnedReason' in onDisk, false, 'a null reason is not written as null — the key is omitted')
  const entry = readPauseLedger(file)['team-a']
  assert.equal(entry.returnedAt, T0 + 7)
  assert.equal('returnedBootId' in entry, false, 'the omitted bootId stays absent on read')
  assert.equal('returnedReason' in entry, false, 'the omitted reason stays absent on read')

  // Empty strings are empty values too: omitted on disk and on read.
  const result2 = markPausedTeamsReturned(file, { generation: 1265, bootId: '', reason: '', now: T0 + 8 })
  assert.deepEqual(result2, { changed: true, teams: ['team-b'] })
  const onDiskB = JSON.parse(rawLedger(file)).teams['team-b']
  assert.equal(onDiskB.returnedAt, T0 + 8)
  assert.equal('returnedBootId' in onDiskB, false, 'an empty bootId is omitted on disk')
  assert.equal('returnedReason' in onDiskB, false, 'an empty reason is omitted on disk')
  const entryB = readPauseLedger(file)['team-b']
  assert.equal(entryB.returnedAt, T0 + 8)
  assert.equal('returnedBootId' in entryB, false)
  assert.equal('returnedReason' in entryB, false)

  // Still excluded by the team readers.
  assert.deepEqual(pausedByThisRestart(file, { generation: 1265 }), [])
})

test('④ mark is idempotent: the second call reports changed:false, returns no teams and does NOT rewrite the file', (t) => {
  const file = statePath(t, 'mark-idempotent')
  stampConfirmed(file, 'team-a', 1265)
  const first = markPausedTeamsReturned(file, { generation: 1265, bootId: 'boot-1', reason: 'team-return', now: T0 + 100 })
  assert.deepEqual(first, { changed: true, teams: ['team-a'] })
  const before = rawLedger(file)

  const second = markPausedTeamsReturned(file, { generation: 1265, bootId: 'boot-2', reason: 'again', now: T0 + 999 })
  assert.deepEqual(second, { changed: false, teams: [] }, 'already returned -> nothing to do')
  const after = rawLedger(file)
  assert.equal(after, before, 'the no-op call did not touch the ledger file')
  // The original marks survive the second call.
  const entry = readPauseLedger(file)['team-a']
  assert.equal(entry.returnedAt, T0 + 100)
  assert.equal(entry.returnedBootId, 'boot-1')
  assert.equal(entry.returnedReason, 'team-return')
})

test('④ mark only touches confirmed pauses whose confirmed.generation === generation', (t) => {
  const file = statePath(t, 'mark-round')
  stampConfirmed(file, 'team-1264', 1264)
  stampConfirmed(file, 'team-1265', 1265)
  stampConfirmed(file, 'team-1266', 1266)
  // Unconfirmed attempts of the SAME generation must never be marked.
  stampPausedTeam(file, 'team-pausing', { generation: 1265, at: T0, status: PAUSE_STATES.PAUSING, sessionId: 'session-c' })
  stampPausedTeam(file, 'team-stale', { generation: 1265, at: T0, status: PAUSE_STATES.PAUSING, sessionId: 'session-c' })
  stampPausedTeam(file, 'team-stale', { generation: 1265, at: T0 + 1, status: PAUSE_STATES.FAILED, reason: 'stale-pausing' })
  // Legacy confirmations without a generation are not this round.
  writePauseLedger(file, { ...readPauseLedger(file), 'legacy-no-gen': { at: T0, status: 'paused', sessionId: 'session-old' } }, { now: () => T0 })

  const result = markPausedTeamsReturned(file, { generation: 1265, bootId: 'b', reason: 'r', now: T0 + 10 })
  assert.deepEqual(result, { changed: true, teams: ['team-1265'] })
  const ledger = readPauseLedger(file)
  assert.equal(ledger['team-1265'].returnedAt, T0 + 10)
  for (const untouched of ['team-1264', 'team-1266', 'team-pausing', 'team-stale', 'legacy-no-gen']) {
    assert.equal(ledger[untouched].returnedAt, undefined, `${untouched} must not be marked returned by generation 1265`)
  }
  // The other rounds are still readable by their own generation.
  assert.deepEqual(pausedByThisRestart(file, { generation: 1264 }), ['team-1264'])
  assert.deepEqual(pausedByThisRestart(file, { generation: 1266 }), ['team-1266'])
})

test('④ mark teamIds filter: only listed teams of this round are returned; an empty list changes nothing; a non-array means all', (t) => {
  const file = statePath(t, 'mark-teamids')
  stampConfirmed(file, 'team-a', 1265)
  stampConfirmed(file, 'team-b', 1265)
  stampConfirmed(file, 'team-c', 1264)
  const before = rawLedger(file)

  // A team of another round is not touched even if listed.
  assert.deepEqual(markPausedTeamsReturned(file, { generation: 1265, teamIds: ['team-c'], now: T0 + 1 }), { changed: false, teams: [] })
  assert.equal(rawLedger(file), before, 'no match -> no write')
  // An empty list matches nothing.
  assert.deepEqual(markPausedTeamsReturned(file, { generation: 1265, teamIds: [], now: T0 + 2 }), { changed: false, teams: [] })
  assert.equal(rawLedger(file), before)
  // Only team-b is listed and matches.
  assert.deepEqual(markPausedTeamsReturned(file, { generation: 1265, teamIds: ['team-b', 'team-c'], bootId: 'b', reason: 'r', now: T0 + 3 }), { changed: true, teams: ['team-b'] })
  assert.deepEqual(pausedByThisRestart(file, { generation: 1265 }), ['team-a'])
  // teamIds null / omitted means every unreturned confirmed team of the round.
  assert.deepEqual(markPausedTeamsReturned(file, { generation: 1265, teamIds: null, bootId: 'b', reason: 'r', now: T0 + 4 }), { changed: true, teams: ['team-a'] })
  assert.deepEqual(pausedByThisRestart(file, { generation: 1265 }), [])
  // Another round stayed open.
  assert.deepEqual(pausedByThisRestart(file, { generation: 1264 }), ['team-c'])
})

test('④ mark with a non-finite generation writes nothing and returns {changed:false, teams:[]}', (t) => {
  const file = statePath(t, 'mark-bad-gen')
  stampConfirmed(file, 'team-a', 1265)
  const before = rawLedger(file)
  for (const generation of [undefined, null, NaN, Infinity, -Infinity, '1265', {}]) {
    assert.deepEqual(markPausedTeamsReturned(file, { generation, now: T0 + 9 }), { changed: false, teams: [] }, `generation=${String(generation)}`)
    assert.equal(rawLedger(file), before, `generation=${String(generation)} did not rewrite the ledger`)
  }
  assert.deepEqual(pausedByThisRestart(file, { generation: 1265 }), ['team-a'], 'the confirmed pause is still open')

  // No ledger on disk yet -> nothing is created.
  const empty = path.join(path.dirname(file), 'no-ledger-here', 'state.json')
  fs.mkdirSync(path.dirname(empty), { recursive: true })
  assert.deepEqual(markPausedTeamsReturned(empty, { generation: 1265, now: T0 + 9 }), { changed: false, teams: [] })
  assert.equal(fs.existsSync(pauseLedgerPath(empty)), false, 'no-op mark does not create a ledger file')
})

// ---------------------------------------------------------------------------
// ⑤ A NEW PAUSE IS A FRESH ROW: NO INHERITED returned* MARKS, CAN WAKE AGAIN
// ---------------------------------------------------------------------------

test('⑤ after a returned row, a new PAUSED confirmation of the next round has no returned* fields, updates lastConfirmed/generation and can be returned again', (t) => {
  const file = statePath(t, 'fresh-next')
  stampConfirmed(file, 'team-a', 1265, { at: T0, sessionId: 'session-c' })
  markPausedTeamsReturned(file, { generation: 1265, bootId: 'boot-1265', reason: 'team-return', now: T0 + 100 })
  assert.deepEqual(pausedByThisRestart(file, { generation: 1265 }), [])
  assert.equal(readPauseLedger(file)['team-a'].returnedAt, T0 + 100)

  // The next round pauses the same team and the host confirms it.
  stampConfirmed(file, 'team-a', 1266, { at: T0 + 5000, sessionId: 'session-c' })
  const entry = readPauseLedger(file)['team-a']
  assert.equal('returnedAt' in entry, false, 'the new confirmation does not inherit returnedAt')
  assert.equal('returnedBootId' in entry, false, 'the new confirmation does not inherit returnedBootId')
  assert.equal('returnedReason' in entry, false, 'the new confirmation does not inherit returnedReason')
  assert.equal(entry.generation, 1266, 'top-level generation moved to the new round')
  assert.equal(entry.lastConfirmed.generation, 1266, 'lastConfirmed moved to the new round')
  assert.equal(entry.lastConfirmed.at, T0 + 5000, 'lastConfirmed carries the new confirmation time')

  // It can be woken and returned by its own round.
  assert.deepEqual(pausedByThisRestart(file, { generation: 1266 }), ['team-a'])
  assert.deepEqual(ids(confirmedPausedTeamCaptains(file, { generation: 1266 })), ['team-a'])
  assert.deepEqual(markPausedTeamsReturned(file, { generation: 1266, bootId: 'boot-1266', reason: 'team-return', now: T0 + 5100 }), { changed: true, teams: ['team-a'] })
  assert.equal(readPauseLedger(file)['team-a'].returnedAt, T0 + 5100)
  assert.deepEqual(pausedByThisRestart(file, { generation: 1266 }), [])
})

test('⑤ after a returned row, another confirmation of the SAME generation is also a fresh row and can be returned once more', (t) => {
  const file = statePath(t, 'fresh-same')
  stampConfirmed(file, 'team-a', 1265, { at: T0 })
  markPausedTeamsReturned(file, { generation: 1265, bootId: 'boot-1', reason: 'team-return', now: T0 + 100 })
  assert.deepEqual(pausedByThisRestart(file, { generation: 1265 }), [])

  // A new PAUSED stamp is a new confirmation: returned marks are dropped, lastConfirmed updated.
  stampConfirmed(file, 'team-a', 1265, { at: T0 + 900, sessionId: 'session-c' })
  const entry = readPauseLedger(file)['team-a']
  assert.equal(entry.returnedAt, undefined)
  assert.equal(entry.returnedBootId, undefined)
  assert.equal(entry.returnedReason, undefined)
  assert.equal(entry.lastConfirmed.at, T0 + 900, 'lastConfirmed took the new confirmation')
  assert.equal(entry.lastConfirmed.generation, 1265)
  assert.deepEqual(pausedByThisRestart(file, { generation: 1265 }), ['team-a'], 'the re-confirmed pause is wakeable again')
  assert.deepEqual(markPausedTeamsReturned(file, { generation: 1265, bootId: 'boot-2', reason: 'team-return', now: T0 + 1000 }), { changed: true, teams: ['team-a'] })
  assert.equal(readPauseLedger(file)['team-a'].returnedAt, T0 + 1000)
  assert.deepEqual(pausedByThisRestart(file, { generation: 1265 }), [])
})

test('⑤ after a returned row, a new round starting with PAUSING writes a fresh row (no returned*), while lastConfirmed history is kept', (t) => {
  const file = statePath(t, 'fresh-pausing')
  stampConfirmed(file, 'team-a', 1265, { at: T0 })
  markPausedTeamsReturned(file, { generation: 1265, bootId: 'boot-1', reason: 'team-return', now: T0 + 100 })

  stampPausedTeam(file, 'team-a', { generation: 1266, at: T0 + 5000, status: PAUSE_STATES.PAUSING, sessionId: 'session-c' })
  const entry = readPauseLedger(file)['team-a']
  assert.equal(entry.status, PAUSE_STATES.PAUSING)
  assert.equal(entry.generation, 1266)
  assert.equal(entry.returnedAt, undefined, 'a new attempt is not already returned')
  assert.equal(entry.lastConfirmed.generation, 1265, 'the history keeps the old confirmation until the new round confirms')
  // Not confirmed for 1266 yet, and the old generation is not this round.
  assert.deepEqual(pausedByThisRestart(file, { generation: 1266 }), [])
  assert.deepEqual(confirmedPausedTeamCaptains(file, { generation: 1266 }), [])
})

// ---------------------------------------------------------------------------
// ⑥ THE GOAL SIDE IS UNTOUCHED: g / g-1 WINDOW AND INTENT SETS STAY AS THEY WERE
// ---------------------------------------------------------------------------

test('⑥ goal side: ourPauseIntents still sees the previous generation (g-1) and the same generation, even after the team row is returned', (t) => {
  const file = statePath(t, 'goal-side')
  stampConfirmed(file, 'team-a', 1265, { at: T0, sessionId: 'session-c' })

  // Old window intact for the goal side.
  assert.equal(pauseIntentInScope(1265, 1266), true, 'g-1 stays in scope for pauseIntentInScope')
  assert.equal(pauseIntentInScope(1266, 1266), true)
  assert.equal(pauseIntentInScope(1264, 1266), false)
  assert.equal(pauseIntentInScope(1265, null), true)

  const atBoot = ourPauseIntents(file, { generation: 1266 })
  assert.deepEqual(ids(atBoot), ['team-a'], 'goal side still reads the gen-1265 confirmed pause at gen 1266')
  assert.equal(atBoot[0].confirmed, true)
  assert.equal(atBoot[0].sessionId, 'session-c')
  assert.equal(atBoot[0].lastConfirmed.generation, 1265)
  assert.deepEqual(ids(ourPauseIntents(file, { generation: 1265 })), ['team-a'])
  assert.deepEqual(ourPauseIntents(file, { generation: 1267 }), [], 'two generations later it no longer speaks')

  // The team side of the very same row is strict.
  assert.deepEqual(pausedByThisRestart(file, { generation: 1266 }), [])
  assert.deepEqual(pausedByThisRestart(file, { generation: 1265 }), ['team-a'])

  // Marking the team returned changes NOTHING on the goal side.
  markPausedTeamsReturned(file, { generation: 1265, bootId: 'b', reason: 'team-return', now: T0 + 100 })
  assert.deepEqual(ids(ourPauseIntents(file, { generation: 1266 })), ['team-a'], 'returned only affects the team side')
  assert.deepEqual(ids(ourPauseIntents(file, { generation: 1265 })), ['team-a'])
  assert.deepEqual(pausedByThisRestart(file, { generation: 1265 }), [])
})

test('⑥ goal side: three intent states unchanged — pausing and failed/stale-pausing are visible as unconfirmed, failed http-500 is not an intent', (t) => {
  const file = statePath(t, 'goal-intents')
  stampPausedTeam(file, 'team-pausing', { generation: 1265, at: T0, status: PAUSE_STATES.PAUSING, sessionId: 'session-c' })
  stampPausedTeam(file, 'team-stale', { generation: 1265, at: T0, status: PAUSE_STATES.PAUSING, sessionId: 'session-c' })
  stampPausedTeam(file, 'team-stale', { generation: 1265, at: T0 + 1, status: PAUSE_STATES.FAILED, reason: 'stale-pausing' })
  stampPausedTeam(file, 'team-failed', { generation: 1265, at: T0, status: PAUSE_STATES.FAILED, reason: 'http-500', sessionId: 'session-c' })

  assert.equal(isPauseIntentEntry(readPauseLedger(file)['team-pausing']), true)
  assert.equal(isPauseIntentEntry(readPauseLedger(file)['team-stale']), true)
  assert.equal(isPauseIntentEntry(readPauseLedger(file)['team-failed']), false)

  const intents = ourPauseIntents(file, { generation: 1266 })
  assert.deepEqual(ids(intents), ['team-pausing', 'team-stale'], 'goal side keeps its wider intent set')
  assert.deepEqual(intents.map((i) => i.confirmed), [false, false])
  // The team side still refuses every unconfirmed attempt.
  assert.deepEqual(pausedByThisRestart(file, { generation: 1266 }), [])
  assert.deepEqual(pausedByThisRestart(file, { generation: 1265 }), [])
  assert.deepEqual(confirmedPausedTeamCaptains(file, { generation: 1265 }), [])
})

// ---------------------------------------------------------------------------
// ⑦ INTERLEAVED WRITERS (t11/F3): THE LEDGER LOCK + RE-READ KEEPS BOTH WRITES
// ---------------------------------------------------------------------------

test('⑦ mark and stamp interleaved: a mark that lands inside the stamp call is not lost (fresh read under the ledger lock)', (t) => {
  const file = statePath(t, 'interleave-mark-stamp')
  stampConfirmed(file, 'team-a', 1265, { at: T0, sessionId: 'session-c' })

  // The stamp's clock is a caller callback sampled BEFORE the lock. Have it
  // perform the mark right there: the mark commits `returnedAt` on team-a while
  // the outer stampPausedTeam call is still in flight for team-b. A writer that
  // had already read the table before this point would write team-a back stale
  // and lose the returned mark; the locked fresh read keeps both.
  let clockCalls = 0
  let nestedResult = null
  const returned = stampPausedTeam(file, 'team-b', {
    generation: 1266,
    at: T0 + 50,
    status: PAUSE_STATES.PAUSED,
    sessionId: 'session-b',
  }, {
    now: () => {
      clockCalls += 1
      if (clockCalls === 1) {
        nestedResult = markPausedTeamsReturned(file, { generation: 1265, bootId: 'boot-1265', reason: 'boot-returned', now: T0 + 100 })
      }
      return T0 + 100
    },
  })
  assert.equal(clockCalls, 1, 'the clock was sampled once, before the lock')
  assert.deepEqual(nestedResult, { changed: true, teams: ['team-a'] }, 'the nested mark committed first')

  const ledger = readPauseLedger(file)
  // BOTH writes are on disk: the mark of team-a and the stamp of team-b.
  assert.equal(ledger['team-a'].returnedAt, T0 + 100, 'the mark was not clobbered by the outer stamp write')
  assert.equal(ledger['team-a'].returnedBootId, 'boot-1265')
  assert.equal(ledger['team-a'].returnedReason, 'boot-returned')
  assert.equal(ledger['team-a'].status, PAUSE_STATES.PAUSED)
  assert.equal(ledger['team-b'].status, PAUSE_STATES.PAUSED, 'the outer stamp landed')
  assert.equal(ledger['team-b'].generation, 1266)
  assert.equal(ledger['team-b'].at, T0 + 50)
  assert.equal(ledger['team-b'].lastConfirmed.generation, 1266)
  assert.equal(returned['team-b'].lastConfirmed.at, T0 + 50, 'stampPausedTeam returns the committed table')

  // The team readers agree: team-a is returned and out of generation 1265;
  // team-b is this round's (1266) open, wakeable pause.
  assert.deepEqual(pausedByThisRestart(file, { generation: 1265 }), [])
  assert.deepEqual(pausedByThisRestart(file, { generation: 1266 }), ['team-b'])
  assert.deepEqual(ids(confirmedPausedTeamCaptains(file, { generation: 1266 })), ['team-b'])
  // No lock or temp file leaked.
  const leftovers = fs.readdirSync(path.dirname(pauseLedgerPath(file))).filter((name) => name.includes('.tmp-') || name.endsWith('.lock'))
  assert.deepEqual(leftovers, [], 'the ledger lock and the temp write were cleaned up')
})

test('⑦ stamp and stamp interleaved: a nested stamp committed while the outer stamp is in flight survives too', (t) => {
  const file = statePath(t, 'interleave-stamp-stamp')
  stampConfirmed(file, 'team-a', 1265, { at: T0, sessionId: 'session-c' })
  let clockCalls = 0
  stampPausedTeam(file, 'team-b', { generation: 1266, at: T0 + 50, status: PAUSE_STATES.PAUSED, sessionId: 'session-b' }, {
    now: () => {
      clockCalls += 1
      if (clockCalls === 1) {
        stampConfirmed(file, 'team-c', 1266, { at: T0 + 60, sessionId: 'session-d' })
      }
      return T0 + 100
    },
  })
  assert.equal(clockCalls, 1)
  assert.deepEqual(pausedByThisRestart(file, { generation: 1266 }).sort(), ['team-b', 'team-c'], 'both stamps of this round survived the interleaving')
  assert.equal(readPauseLedger(file)['team-c'].lastConfirmed.at, T0 + 60)
})

// ---------------------------------------------------------------------------
// ⑧ CONVERGENCE AND THE SAME-ROUND SECOND PAUSE (t11/F4)
// ---------------------------------------------------------------------------

test('⑧ convergePauseLedger on a returned, previously confirmed row keeps returnedAt / returnedBootId / returnedReason and lastConfirmed; only status/reason/detail become failed+stale-pausing', (t) => {
  const file = statePath(t, 'converge-returned')
  const lastConfirmed = { generation: 1265, at: T0, sessionId: 'session-c' }
  // A row that carries a confirmation behind a top-level 'pausing' status, and
  // was already settled (returned) by its round.
  writePauseLedger(file, {
    'team-a': { lastConfirmed, generation: 1265, at: T0, status: PAUSE_STATES.PAUSING, sessionId: 'session-c' },
  }, { now: () => T0 })
  assert.deepEqual(
    markPausedTeamsReturned(file, { generation: 1265, bootId: 'boot-1265', reason: 'boot-returned', now: T0 + 50 }),
    { changed: true, teams: ['team-a'] },
  )
  assert.equal(readPauseLedger(file)['team-a'].returnedAt, T0 + 50)

  // Past the pausing limit the ledger converges it to failed+stale-pausing.
  const result = convergePauseLedger(file, { now: () => T0 + 180_000 })
  assert.deepEqual(result.converged, [{ teamId: 'team-a', ageMs: 180_000 }])
  const entry = readPauseLedger(file)['team-a']
  assert.equal(entry.status, PAUSE_STATES.FAILED, 'the pausing state is closed')
  assert.equal(entry.reason, 'stale-pausing')
  assert.match(String(entry.detail), /never confirmed/)
  // Everything the round settlement and the history wrote is still there.
  assert.equal(entry.returnedAt, T0 + 50, 'returnedAt survives convergence')
  assert.equal(entry.returnedBootId, 'boot-1265', 'returnedBootId survives convergence')
  assert.equal(entry.returnedReason, 'boot-returned', 'returnedReason survives convergence')
  assert.deepEqual(entry.lastConfirmed, lastConfirmed, 'lastConfirmed survives convergence')
  assert.equal(entry.generation, 1265)
  assert.equal(entry.sessionId, 'session-c')

  // Team side: still returned, so nothing to wake (same round and diagnostic).
  assert.deepEqual(pausedByThisRestart(file, { generation: 1265 }), [])
  assert.deepEqual(pausedByThisRestart(file), [])
  assert.deepEqual(confirmedPausedTeamCaptains(file, { generation: 1265 }), [])
  // Goal side: the failed+stale-pausing intent is still visible with its history.
  const intents = ourPauseIntents(file, { generation: 1265 })
  assert.deepEqual(ids(intents), ['team-a'])
  assert.equal(intents[0].status, 'failed')
  assert.equal(intents[0].reason, 'stale-pausing')
  assert.equal(intents[0].confirmed, true)
  assert.equal(intents[0].lastConfirmed.at, T0)
})

test('⑧ same-round second pause: the PAUSING tick early-returns without touching the returned row; a landed PAUSED confirmation clears returned* and the team is readable by its round again', (t) => {
  const file = statePath(t, 'second-pause-same-round')
  stampConfirmed(file, 'team-a', 1265, { at: T0 + 100, sessionId: 'session-c' })
  assert.deepEqual(
    markPausedTeamsReturned(file, { generation: 1265, bootId: 'boot-1', reason: 'team-return', now: T0 + 200 }),
    { changed: true, teams: ['team-a'] },
  )
  assert.deepEqual(pausedByThisRestart(file, { generation: 1265 }), [])
  const beforeTick = rawLedger(file)

  // ① A later PAUSING tick of the same round is a no-op (t59): the file is not
  // rewritten and the returned marks / confirmation stay exactly as they were.
  stampPausedTeam(file, 'team-a', { generation: 1265, at: T0 + 300, status: PAUSE_STATES.PAUSING, sessionId: 'session-c' })
  assert.equal(rawLedger(file), beforeTick, 'the early-return branch did not rewrite the returned row')
  let entry = readPauseLedger(file)['team-a']
  assert.equal(entry.status, PAUSE_STATES.PAUSED, 'status stays the confirmation')
  assert.equal(entry.at, T0 + 100, 'the confirmation time is not moved by the tick')
  assert.equal(entry.returnedAt, T0 + 200, 'returnedAt is not erased by the PAUSING tick')
  assert.equal(entry.returnedBootId, 'boot-1')
  assert.equal(entry.returnedReason, 'team-return')
  assert.equal(entry.lastConfirmed.at, T0 + 100)
  assert.equal(entry.lastConfirmed.generation, 1265)
  assert.deepEqual(pausedByThisRestart(file, { generation: 1265 }), [], 'still returned after the tick')

  // ② The host confirms a new pause of the same team in the same round: the
  // PAUSED stamp lands on a fresh row, clearing returned* and updating lastConfirmed.
  stampPausedTeam(file, 'team-a', { generation: 1265, at: T0 + 400, status: PAUSE_STATES.PAUSED, sessionId: 'session-c' })
  entry = readPauseLedger(file)['team-a']
  assert.equal(entry.status, PAUSE_STATES.PAUSED)
  assert.equal(entry.at, T0 + 400)
  assert.equal(entry.lastConfirmed.at, T0 + 400, 'lastConfirmed takes the new confirmation')
  assert.equal(entry.lastConfirmed.generation, 1265)
  assert.equal('returnedAt' in entry, false, 'the new PAUSED row does not inherit returnedAt')
  assert.equal('returnedBootId' in entry, false)
  assert.equal('returnedReason' in entry, false)
  // The team is readable by its round again, and can be returned once more.
  assert.deepEqual(pausedByThisRestart(file, { generation: 1265 }), ['team-a'], 'the re-confirmed pause is wakeable again')
  assert.deepEqual(ids(confirmedPausedTeamCaptains(file, { generation: 1265 })), ['team-a'])
  assert.deepEqual(
    markPausedTeamsReturned(file, { generation: 1265, bootId: 'boot-2', reason: 'team-return', now: T0 + 500 }),
    { changed: true, teams: ['team-a'] },
  )
  assert.equal(readPauseLedger(file)['team-a'].returnedAt, T0 + 500)
  assert.deepEqual(pausedByThisRestart(file, { generation: 1265 }), [])
})
