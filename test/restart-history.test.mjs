/**
 * THE HISTORY OF THE RESTART VERDICTS (2026-12-07, task t41).
 *
 * THE DEFECT THIS PINS DOWN: the verdict of a restart lived in ONE file that
 * was overwritten in place (`last-restart-verdict.json`). So the disk held
 * exactly one record — the most recent one — and the question the user kept
 * asking ("did it really restart last time?") was STRUCTURALLY unanswerable:
 * the past was not on the disk, it could not be read back at all.
 *
 * WHAT THE HISTORY IS:
 *
 *   1. A SECOND FILE (`restart-history.jsonl`), one JSON object per line,
 *      APPENDED on every write of the verdict. The verdict file keeps its
 *      name, its place and its shape — nothing outside this plugin may break.
 *
 *   2. ONE FIELD THAT ANSWERS THE QUESTION: `processChanged` — did the
 *      PROCESS really change (`bootId !== previousBootId`)? A record that
 *      says `result: 'ok'` while the process did NOT change is a FALSE
 *      SUCCESS, and the history makes it findable with one filter instead of
 *      unfalsifiable. Since issue #12 the WRITER also refuses to produce a new
 *      ok-without-new-process record (it is downgraded to failed); old lines
 *      already on disk stay readable with `falseSuccess: true` as a legacy
 *      diagnostic.
 *
 *   3. A BOUND: the history keeps the last N records and never grows past a
 *      byte limit, so it cannot fill the disk by itself.
 *
 * 中文口径（用户已拍板）：判定结果要留历史，能翻出「说成功但进程没换」的记录。
 * `last-restart-verdict.json` 的位置与形状一律不动；历史是另一个文件、一行一条、
 * 只追加、有上限。
 *
 * ESM only, Node builtins only.
 */

import './_tmp-guard.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  appendRestartHistory,
  buildRestartHistoryRecord,
  buildRestartVerdict,
  compareRestartRequests,
  findRestartHistoryForRequest,
  isSameRestartRequest,
  judgeProcessChange,
  readRestartHistory,
  readRestartRequestRecord,
  RESTART_HISTORY_FILE,
  RESTART_HISTORY_MAX_ENTRIES,
  RESTART_REQUEST_FILE,
  RESTART_RESULTS,
  RESTART_VERDICT_FILE,
  restartRequestKey,
  writeRestartVerdict,
} from '../lib/restart-verdict.js'

/** A state directory that disappears with the run. */
function stateDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ar-history-'))
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }) } catch {} })
  return dir
}

/** The four boot checks, all green. */
function fourChecks() {
  return [
    { name: 'listener', ok: true, detail: 'the port is listening' },
    { name: 'routes', ok: true, detail: 'the routes are registered' },
    { name: 'plugin', ok: true, detail: 'the plugin is loaded' },
    { name: 'recovery', ok: true, detail: 'the recovery finished' },
  ]
}

/** The record the old instance leaves behind before it dies. */
function pendingVerdict(patch = {}) {
  return {
    result: RESTART_RESULTS.PENDING,
    mode: 'command',
    generation: 41,
    requestedAt: 1_700_000_000_000,
    startedAt: 1_700_000_001_000,
    previousBootId: 'boot-before',
    bootId: null,
    ...patch,
  }
}

/** The verdict the new instance writes after it verified itself. */
function okVerdict(patch = {}) {
  return {
    result: RESTART_RESULTS.OK,
    mode: 'command',
    generation: 41,
    requestedAt: 1_700_000_000_000,
    startedAt: 1_700_000_001_000,
    verifiedAt: 1_700_000_009_000,
    previousBootId: 'boot-before',
    bootId: 'boot-after',
    checks: fourChecks(),
    ...patch,
  }
}

/* ------------------------------------------------------------------ *
 * ① THE HISTORY APPENDS — TWO WRITES ARE TWO RECORDS.
 * ------------------------------------------------------------------ */

test('two verdicts leave TWO lines in the history — it appends, it does not overwrite', (t) => {
  const dir = stateDir(t)

  const first = writeRestartVerdict(dir, pendingVerdict())
  const second = writeRestartVerdict(dir, okVerdict())
  assert.equal(first.ok, true, 'the first verdict was written')
  assert.equal(second.ok, true, 'the second verdict was written')

  const history = readRestartHistory(dir)
  assert.equal(history.length, 2, 'the history keeps BOTH records — it appends')
  assert.equal(history[0].result, RESTART_RESULTS.PENDING, 'the first line is the pending half')
  assert.equal(history[1].result, RESTART_RESULTS.OK, 'the second line is the final verdict')

  // THE FILE ON DISK SAYS SO TOO (not only the reader's answer).
  const raw = fs.readFileSync(path.join(dir, RESTART_HISTORY_FILE), 'utf8')
  const lines = raw.split('\n').filter((line) => line.trim() !== '')
  assert.equal(lines.length, 2, 'the history file has two lines')
  assert.ok(raw.endsWith('\n'), 'every line is terminated')

  // AND THE VERDICT FILE IS STILL ONE RECORD (its behaviour did not change).
  const last = JSON.parse(fs.readFileSync(path.join(dir, RESTART_VERDICT_FILE), 'utf8'))
  assert.equal(last.result, RESTART_RESULTS.OK, 'the last verdict file holds the newest record')
})

/* ------------------------------------------------------------------ *
 * ② THE CORE FIELD — "did the process REALLY change?".
 * ------------------------------------------------------------------ */

test('a NEW record cannot say "ok" without a new process — the write guard downgrades it to failed', (t) => {
  const dir = stateDir(t)

  writeRestartVerdict(dir, okVerdict({
    bootId: 'boot-the-same',
    previousBootId: 'boot-the-same',
    reason: 'the new instance came up and every check passed',
  }))

  const history = readRestartHistory(dir)
  assert.equal(history.length, 1)
  const entry = history[0]
  assert.equal(entry.result, RESTART_RESULTS.FAILED, 'the same-process "ok" is not written as success')
  assert.equal(entry.processChanged, false, 'the process did NOT change — that is the tell')
  assert.equal(entry.falseSuccess, false, 'a failed record is not a false SUCCESS anymore')
  assert.match(entry.reason, /the restart did not replace the process/, 'the reason names the identity failure')

  // THE VERDICT FILE ITSELF IS ALSO FAILED, not only the history line.
  const verdict = JSON.parse(fs.readFileSync(path.join(dir, RESTART_VERDICT_FILE), 'utf8'))
  assert.equal(verdict.result, RESTART_RESULTS.FAILED)
  assert.match(verdict.reason, /the restart did not replace the process/)

  // No newly written record is an ok-without-new-process: the old false-success
  // signature cannot be produced by the writer any more.
  const falseOnes = history.filter((line) => line.result === RESTART_RESULTS.OK && line.processChanged === false)
  assert.equal(falseOnes.length, 0, 'a new false success cannot be written')
})

test('an OLD "ok without a new process" line on disk stays readable as a false-success diagnostic', (t) => {
  const dir = stateDir(t)

  // A legacy history line written by a version before the write guard existed:
  // seeded raw on disk on purpose, because the new writer refuses to produce it.
  const legacy = {
    recordedAt: 1_700_000_010_000,
    result: RESTART_RESULTS.OK,
    mode: 'command',
    generation: 41,
    requestedAt: 1_700_000_000_000,
    startedAt: 1_700_000_001_000,
    verifiedAt: 1_700_000_009_000,
    durationMs: 8000,
    bootId: 'boot-the-same',
    previousBootId: 'boot-the-same',
    processChanged: false,
    falseSuccess: true,
    requestKey: 'g41@1700000000000',
    requestMatched: false,
    requesters: [],
    checks: fourChecks(),
    checksOk: true,
    failedChecks: [],
    settledBy: 'boot-recovery',
  }
  fs.writeFileSync(path.join(dir, RESTART_HISTORY_FILE), `${JSON.stringify(legacy)}\n`, 'utf8')

  const history = readRestartHistory(dir)
  assert.equal(history.length, 1)
  const entry = history[0]
  assert.equal(entry.result, RESTART_RESULTS.OK, 'the old line is still readable as what was recorded')
  assert.equal(entry.processChanged, false, 'and still shows the process did NOT change')
  assert.equal(entry.falseSuccess, true, 'the historical diagnostic field survives for old lines')

  // THE POINT OF THE FIELD: old false successes can still be filtered out.
  const falseOnes = history
    .filter((line) => line.result === RESTART_RESULTS.OK && line.processChanged === false && line.falseSuccess === true)
  assert.equal(falseOnes.length, 1, 'a legacy false success can be found directly')
})

test('a real restart says the process changed', (t) => {
  const dir = stateDir(t)

  writeRestartVerdict(dir, okVerdict({ bootId: 'boot-after', previousBootId: 'boot-before' }))

  const [entry] = readRestartHistory(dir)
  assert.equal(entry.processChanged, true, 'the process WAS replaced')
  assert.equal(entry.falseSuccess, false, 'so it is not a false success')
})

test('the pending half does NOT claim that the process changed', (t) => {
  const dir = stateDir(t)

  // The pending half is written by the instance that is ABOUT TO DIE: the new
  // boot is not known yet. Claiming "the process changed" here would be a lie
  // of exactly the kind this history exists to end.
  writeRestartVerdict(dir, pendingVerdict({ bootId: null, previousBootId: 'boot-before' }))

  const [entry] = readRestartHistory(dir)
  assert.equal(entry.processChanged, null, 'the pending half cannot tell — and says so')
  assert.notEqual(entry.processChanged, true, 'it must never claim a restart that has not happened')
  assert.equal(entry.falseSuccess, false, 'an unknown is not a false success')
})

test('the process field has exactly three answers, and they are decided in one place', () => {
  assert.equal(judgeProcessChange('b2', 'b1'), true, 'two different boots: the process changed')
  assert.equal(judgeProcessChange('b1', 'b1'), false, 'the same boot: the process did not change')
  assert.equal(judgeProcessChange(null, 'b1'), null, 'the new boot is unknown: cannot tell')
  assert.equal(judgeProcessChange('b2', null), null, 'there was no previous boot: cannot tell')
  assert.equal(judgeProcessChange('', ''), null, 'empty ids are no ids')
  assert.equal(judgeProcessChange(undefined, undefined), null, 'nothing at all is nothing')
})

/* ------------------------------------------------------------------ *
 * ③ THE RECORD CARRIES WHAT "FLIPPING THE BOOKS" NEEDS.
 * ------------------------------------------------------------------ */

test('a history line carries everything that is needed to judge that restart', (t) => {
  const dir = stateDir(t)

  writeRestartVerdict(dir, okVerdict({
    checks: [
      { name: 'listener', ok: true, detail: 'the port is listening' },
      { name: 'routes', ok: false, detail: 'the routes are missing' },
      { name: 'plugin', ok: true, detail: 'the plugin is loaded' },
      { name: 'recovery', ok: true, detail: 'the recovery finished' },
    ],
  }))

  const [entry] = readRestartHistory(dir)
  for (const field of [
    'result', 'generation', 'requestedAt', 'startedAt', 'verifiedAt',
    'bootId', 'previousBootId', 'mode', 'processChanged',
  ]) {
    assert.ok(field in entry, 'the line carries ' + field)
  }
  assert.equal(entry.generation, 41)
  assert.equal(entry.requestedAt, 1_700_000_000_000)
  assert.equal(entry.startedAt, 1_700_000_001_000)
  assert.equal(entry.verifiedAt, 1_700_000_009_000)
  assert.equal(entry.mode, 'command')
  assert.equal(entry.bootId, 'boot-after')
  assert.equal(entry.previousBootId, 'boot-before')

  // THE FOUR CHECKS AND WHAT THEY CONCLUDED.
  assert.equal(entry.checks.length, 4, 'the four checks are in the line')
  assert.deepEqual(
    entry.checks.map((check) => check.name).sort(),
    ['listener', 'plugin', 'recovery', 'routes'],
  )
  assert.equal(entry.checksOk, false, 'one check failed, so the four did not all pass')
  assert.deepEqual(entry.failedChecks, ['routes'], 'the failed check is named')
  assert.equal(entry.checks.find((check) => check.name === 'routes').detail, 'the routes are missing')
})

/* ------------------------------------------------------------------ *
 * ④ THE HISTORY DOES NOT GROW WITHOUT BOUND.
 * ------------------------------------------------------------------ */

test('the history is capped: it keeps the last N records and drops the oldest', (t) => {
  const dir = stateDir(t)

  const total = RESTART_HISTORY_MAX_ENTRIES + 5
  for (let i = 0; i < total; i += 1) {
    writeRestartVerdict(dir, pendingVerdict({ generation: i }))
  }

  const history = readRestartHistory(dir)
  assert.equal(history.length, RESTART_HISTORY_MAX_ENTRIES, 'the history does not grow past its bound')
  assert.equal(history[0].generation, 5, 'the OLDEST records are the ones that went')
  assert.equal(
    history[history.length - 1].generation,
    total - 1,
    'the NEWEST record is still there — a history that lost it would be worse than none',
  )
})

/* ------------------------------------------------------------------ *
 * ⑤ THE VERDICT FILE KEEPS ITS NAME, ITS PLACE AND ITS SHAPE.
 * ------------------------------------------------------------------ */

test('the verdict file is untouched: same name, same place, same shape', (t) => {
  const dir = stateDir(t)

  assert.notEqual(RESTART_HISTORY_FILE, RESTART_VERDICT_FILE, 'the history is ANOTHER file')
  assert.equal(RESTART_VERDICT_FILE, 'last-restart-verdict.json', 'the name other readers know')

  writeRestartVerdict(dir, okVerdict())

  // THE VERDICT FILE IS STILL THERE, IN THE SAME PLACE.
  const verdictPath = path.join(dir, RESTART_VERDICT_FILE)
  assert.ok(fs.existsSync(verdictPath), 'the verdict file is where it always was')
  assert.ok(fs.existsSync(path.join(dir, RESTART_HISTORY_FILE)), 'the history is beside it')

  // AND ITS SHAPE IS THE VERDICT'S SHAPE — not the history's.
  const written = JSON.parse(fs.readFileSync(verdictPath, 'utf8'))
  assert.deepEqual(
    Object.keys(written).sort(),
    Object.keys(buildRestartVerdict({})).sort(),
    'the verdict file has exactly the shape the verdict has always had',
  )
  for (const field of ['processChanged', 'falseSuccess', 'recordedAt', 'failedChecks']) {
    assert.equal(field in written, false, 'the history-only field ' + field + ' is NOT in the verdict file')
  }
})

/* ------------------------------------------------------------------ *
 * ⑥ A BROKEN HISTORY MUST NOT TAKE ANYTHING ELSE DOWN.
 * ------------------------------------------------------------------ */

test('a torn line does not take the history down', (t) => {
  const dir = stateDir(t)

  writeRestartVerdict(dir, pendingVerdict({ generation: 1 }))
  writeRestartVerdict(dir, okVerdict({ generation: 2 }))

  // A line that was cut in half by a crash.
  fs.appendFileSync(path.join(dir, RESTART_HISTORY_FILE), '{"result":"ok","bootId":"b', 'utf8')

  const history = readRestartHistory(dir)
  assert.equal(history.length, 2, 'the good lines survive a torn one')
  assert.equal(history[0].generation, 1)
  assert.equal(history[1].generation, 2)
})

test('a history that cannot be written does not cost the restart its verdict', (t) => {
  const dir = stateDir(t)

  // Something that is a DIRECTORY where the history file should be: the
  // append cannot succeed — and that must not cost the verdict.
  fs.mkdirSync(path.join(dir, RESTART_HISTORY_FILE), { recursive: true })

  const written = writeRestartVerdict(dir, okVerdict())
  assert.equal(written.ok, true, 'the verdict was still written')
  assert.equal(written.history.ok, false, 'and the history says it could not be written')
  assert.ok(written.history.error, 'the history says WHY')

  const verdictPath = path.join(dir, RESTART_VERDICT_FILE)
  assert.ok(fs.existsSync(verdictPath), 'the verdict file is on disk')
  assert.equal(JSON.parse(fs.readFileSync(verdictPath, 'utf8')).result, RESTART_RESULTS.OK)
})

test('reading a history that was never written is an empty history, not a crash', (t) => {
  const dir = stateDir(t)
  assert.deepEqual(readRestartHistory(dir), [], 'no history, no records')
  assert.deepEqual(readRestartHistory(''), [], 'no state directory, no records')
})

/* ------------------------------------------------------------------ *
 * ⑦ THE BUILDERS THEMSELVES.
 * ------------------------------------------------------------------ */

test('the history record can be built without touching the disk', () => {
  const entry = buildRestartHistoryRecord(okVerdict(), { now: 123 })
  assert.equal(entry.recordedAt, 123, 'the time of the line can be pinned')
  assert.equal(entry.result, RESTART_RESULTS.OK)
  assert.equal(entry.processChanged, true)
  assert.equal(entry.falseSuccess, false)
  assert.equal(entry.checks.length, 4)
})

test('appending to the history reports where it wrote and how many records there are', (t) => {
  const dir = stateDir(t)
  const answer = appendRestartHistory(dir, okVerdict())
  assert.equal(answer.ok, true)
  assert.equal(answer.path, path.join(dir, RESTART_HISTORY_FILE))
  assert.equal(answer.entries, 1)
  assert.equal(answer.error, null)
})

/* ------------------------------------------------------------------ *
 * ⑧ WHICH REQUEST DOES EACH LINE SETTLE?
 *    (the question the operator actually asks: "was it THIS one?")
 * ------------------------------------------------------------------ */

/** The request record the plugin keeps in the state directory. */
function writeRequestRecord(dir, record) {
  fs.writeFileSync(path.join(dir, RESTART_REQUEST_FILE), `${JSON.stringify(record)}\n`, 'utf8')
}

const OLD_REQUESTED_AT = 1_700_000_000_000
const NEW_REQUESTED_AT = 1_700_000_600_000

test('two requests are told apart by a DETERMINISTIC criterion — not by "the newest line"', (t) => {
  const dir = stateDir(t)

  // ── the earlier request ───────────────────────────────────────────
  writeRequestRecord(dir, {
    version: 1,
    generation: 41,
    result: 'queued',
    by: 'tool',
    at: OLD_REQUESTED_AT,
    requestedAt: OLD_REQUESTED_AT,
    requesters: ['session-old'],
    bySessionId: 'session-old',
  })
  writeRestartVerdict(dir, pendingVerdict({ generation: 41, requestedAt: OLD_REQUESTED_AT }))

  // ── the later request ─────────────────────────────────────────────
  writeRequestRecord(dir, {
    version: 1,
    generation: 42,
    result: 'queued',
    by: 'tool',
    at: NEW_REQUESTED_AT,
    requestedAt: NEW_REQUESTED_AT,
    requesters: ['session-new'],
    bySessionId: 'session-new',
  })
  writeRestartVerdict(dir, okVerdict({
    generation: 42,
    requestedAt: NEW_REQUESTED_AT,
    startedAt: NEW_REQUESTED_AT + 1000,
    verifiedAt: NEW_REQUESTED_AT + 9000,
  }))

  const history = readRestartHistory(dir)
  assert.equal(history.length, 2, 'both lines are on disk')

  // THE CRITERION (deterministic, and written down): the request time plus
  // the generation. Not "the newest line on disk".
  const oldLines = findRestartHistoryForRequest(history, { requestedAt: OLD_REQUESTED_AT, generation: 41 })
  assert.equal(oldLines.length, 1, 'exactly one line settles the earlier request')
  assert.equal(oldLines[0].result, RESTART_RESULTS.PENDING, 'and it is the OLD line — not the newest success')
  assert.deepEqual(oldLines[0].requesters, ['session-old'], 'the old line names the old requester')
  assert.equal(oldLines[0].requestMatched, true, 'and it says so')

  const newLines = findRestartHistoryForRequest(history, { requestedAt: NEW_REQUESTED_AT, generation: 42 })
  assert.equal(newLines.length, 1, 'exactly one line settles the later request')
  assert.equal(newLines[0].result, RESTART_RESULTS.OK)
  assert.deepEqual(newLines[0].requesters, ['session-new'], 'the new line names the new requester')

  // THE ORDER: the earlier request sorts first (requestedAt, then generation).
  assert.ok(compareRestartRequests(history[0], history[1]) < 0, 'the earlier request comes first')
  assert.ok(compareRestartRequests(history[1], history[0]) > 0, 'and the later one comes last')
  assert.equal(compareRestartRequests(history[0], history[0]), 0, 'a request equals itself')

  // THE KEYS: two different requests, two different keys.
  assert.equal(restartRequestKey(history[0]), 'g41@1700000000000')
  assert.equal(restartRequestKey(history[1]), 'g42@1700000600000')
  assert.equal(isSameRestartRequest(history[0], history[1]), false, 'two requests are not the same request')
  assert.equal(
    isSameRestartRequest(history[0], { requestedAt: OLD_REQUESTED_AT, generation: 41 }),
    true,
    'the old line IS the request the operator asked about',
  )

  // THE POINT OF ALL OF IT: the newest success is NOT the answer for the
  // earlier request — that substitution is what made the question unanswerable.
  assert.notEqual(
    oldLines[0].result,
    history[history.length - 1].result,
    'the answer for the earlier request is not the newest line',
  )
})

test('the requesters of ANOTHER request are never glued onto this line', (t) => {
  const dir = stateDir(t)

  // The request record on disk belongs to a DIFFERENT request (a later one).
  writeRequestRecord(dir, {
    generation: 99,
    requestedAt: 1_700_000_900_000,
    requesters: ['session-somebody-else'],
    by: 'tool',
  })
  writeRestartVerdict(dir, okVerdict({ generation: 41, requestedAt: OLD_REQUESTED_AT }))

  const [entry] = readRestartHistory(dir)
  assert.equal(entry.requestMatched, false, 'the request on disk is not this line’s request')
  assert.deepEqual(entry.requesters, [], 'so the line names NO requester — not somebody else’s')
  assert.equal(entry.requestKey, 'g41@1700000000000', 'but the line still says which request it settles')
})

test('a request that cannot be identified gets NO line — never "the newest one"', (t) => {
  const dir = stateDir(t)
  writeRestartVerdict(dir, okVerdict())
  const history = readRestartHistory(dir)
  assert.equal(history.length, 1)

  assert.deepEqual(findRestartHistoryForRequest(history, {}), [], 'without an identifier there is no answer')
  assert.deepEqual(
    findRestartHistoryForRequest(history, { requestedAt: 123 }),
    [],
    'a request nobody made has no line',
  )
  assert.deepEqual(
    findRestartHistoryForRequest(history, { generation: 999 }),
    [],
    'a generation that never happened has no line',
  )
})

test('the request record is read from the file the plugin already keeps', (t) => {
  const dir = stateDir(t)
  assert.equal(RESTART_REQUEST_FILE, 'last-restart-request.json', 'the same file index.js writes')

  writeRequestRecord(dir, {
    generation: 41,
    requestedAt: 1000,
    requesters: ['session-a', 'session-b'],
    by: 'tool',
    bySessionId: 'session-a',
  })
  const record = readRestartRequestRecord(dir)
  assert.equal(record.generation, 41)
  assert.equal(record.requestedAt, 1000)
  assert.deepEqual(record.requesters, ['session-a', 'session-b'])
  assert.equal(record.by, 'tool')
  assert.equal(record.bySessionId, 'session-a')

  assert.equal(readRestartRequestRecord(path.join(dir, 'nowhere')), null, 'no record, no crash')
})
