/**
 * dsh-autorestart — the durable record of ONE restart.
 *
 * A restart has TWO halves that live in two different processes:
 *
 *   - the instance that is being replaced takes the pre-restart snapshot and
 *     then dies (the restart command kills it — that IS what restarting the
 *     host means);
 *   - the instance that replaces it has to prove that it really came up.
 *
 * Neither half can write the whole truth on its own, so the record lives in a
 * FILE that both halves touch:
 *
 *   1. the OLD instance writes `result: 'pending'` BEFORE it runs the restart
 *      command — together with the snapshot it took (directory name, how long
 *      it took, which older snapshots were pruned);
 *   2. the NEW instance reads that record on boot, runs the four boot checks
 *      (listener / routes / plugin / recovery) and rewrites it as `ok` or
 *      `failed`, with the time it verified itself and how long the whole
 *      restart took.
 *
 * If the new instance never comes up, the file stays `pending` — which is
 * exactly what the operator has to see: a restart that was started and never
 * finished. A record that says nothing is worse than no record at all, so the
 * verdict is ALSO exposed by `/__dsh_autorestart/health?state=1` and by the
 * `continuum_status` tool.
 *
 * AND A HISTORY BESIDE IT (2026-12-07, task t41). That file holds ONE record,
 * overwritten in place — so the past is simply not on the disk, and the
 * question "did it really restart?" could not be answered afterwards. The
 * history is a SECOND file (`restart-history.jsonl`), one JSON line per write,
 * appended, and it carries the one fact that answers the question: did the
 * PROCESS change (`processChanged`, from `bootId !== previousBootId`)? A
 * record that says `ok` while the process did not change is a false success,
 * and the history makes it findable instead of unfalsifiable.
 *
 * The time is reported in BOTH zones: the snapshot directory is named in UTC
 * (`2026-10-29T00-25-20-779Z`), while the operator reads the wall clock of
 * the machine (`08:25`). Comparing the two without a conversion is how a
 * perfectly fresh snapshot looks like an eight-hour-old leftover — so the
 * record carries the local time of the snapshot as well.
 *
 * ESM only, Node builtins only. No DSH / npm imports.
 */

import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

/** The file the verdict lives in (inside the state directory). */
export const RESTART_VERDICT_FILE = 'last-restart-verdict.json';

/**
 * THE HISTORY FILE (2026-12-07, task t41): one JSON object per line, APPENDED.
 *
 * WHY A SECOND FILE AND NOT A CHANGE OF THE FIRST ONE: `last-restart-verdict.json`
 * is overwritten in place on every write, and something outside this plugin may
 * depend on its name, its place and its shape. So neither its name nor its shape
 * changes — the history lives in its OWN file, next to it, in the same state
 * directory.
 *
 * WHY IT MATTERS (the user's own complaint): "the model said the restart
 * succeeded and nothing had been restarted". With ONE overwritten file that
 * question is structurally unanswerable — the disk holds a single record, the
 * most recent one, so the past is simply not there. With the history every
 * write is a line, and every line says whether the process really changed
 * (`processChanged`). A record that says `result: 'ok'` while the process did
 * NOT change is a FALSE SUCCESS, and it can now be found with one filter.
 *
 * 中文口径（用户已拍板）：判定结果要留历史。`last-restart-verdict.json` 的位置与形状
 * 一律不动（外部可能依赖），历史另起一个文件、一行一条、只追加。
 */
export const RESTART_HISTORY_FILE = 'restart-history.jsonl';

/**
 * HOW MANY RECORDS THE HISTORY KEEPS.
 *
 * WHY 200: one restart is one line of roughly one kilobyte, so 200 lines are
 * about 200 KB — small enough to sit in the state directory unnoticed, big
 * enough to answer "when did this machine last really restart?" for months.
 * A restart is a rare event (a handful a week at most on a machine that is
 * being worked on), so 200 lines cover many months of history; older than that
 * nobody asks a question about a restart verdict any more.
 */
export const RESTART_HISTORY_MAX_ENTRIES = 200;

/**
 * AND HOW MANY BYTES THE HISTORY MAY TAKE — a second, independent bound.
 *
 * WHY: the length of a line is not fixed (the snapshot part names directories
 * and files), so a bound on the number of lines alone does not bound the size
 * of the file. One megabyte is generous for 200 lines and still tiny on disk.
 */
export const RESTART_HISTORY_MAX_BYTES = 1024 * 1024;

/** The three results a restart can have. */
export const RESTART_RESULTS = Object.freeze({
  /** The restart was started; nobody confirmed it yet. */
  PENDING: 'pending',
  /** The new instance came up and every check passed. */
  OK: 'ok',
  /** The new instance came up but something did not work. */
  FAILED: 'failed',
});

/** The four checks the new instance runs on itself. */
export const RESTART_CHECK_NAMES = Object.freeze(['listener', 'routes', 'plugin', 'recovery']);

/** @param {unknown} value */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** @param {unknown} value */
function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

/** @param {unknown} value @param {string|null} fallback */
function nullableString(value, fallback = null) {
  return typeof value === 'string' && value !== '' ? value : fallback;
}

/** @param {unknown} value */
function nullableNumber(value) {
  return isFiniteNumber(value) ? value : null;
}

/**
 * THE KINDS OF DIFFERENCE the pre-restart comparison can name.
 *
 * @type {readonly string[]}
 */
// `content` joined in 2026-11-07 (task t44): t34/t36 made the comparison report a
// REAL difference as `kind: 'content'` with both fingerprints, but this whitelist
// still only knew added/removed/size/mtime — so every content difference was
// silently dropped on the way to the record, which is how the real machine ended up
// with an empty `compareDifferences` and a vague `plugin-tree-differs` reason.
const DIFFERENCE_KINDS = Object.freeze(['added', 'removed', 'size', 'mtime', 'content']);

/**
 * Up to five concrete differences, each `{ path, kind }` (plus the sizes/mtimes
 * that made it one). Anything else is dropped, not guessed: a record that
 * invents a difference is worse than a record that names none.
 *
 * @param {unknown} value
 * @returns {Array<{ path: string, kind: string, live: object|null, copy: object|null }>}
 */
function differenceList(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const entry of value) {
    if (out.length >= 5) break;
    if (!isObject(entry)) continue;
    const path = nullableString(entry.path);
    const kind = nullableString(entry.kind);
    if (path === null || kind === null || DIFFERENCE_KINDS.includes(kind) !== true) continue;
    out.push({
      path,
      kind,
      live: isObject(entry.live) ? entry.live : null,
      copy: isObject(entry.copy) ? entry.copy : null,
    });
  }
  return out;
}

/**
 * The local time of an epoch, with the UTC offset — the time the operator
 * sees on the machine (`2026-10-29T08:25:20+08:00`).
 *
 * @param {number|null|undefined} at
 * @returns {string|null}
 */
export function localIsoTime(at) {
  if (!isFiniteNumber(at)) return null;
  const date = new Date(Number(at));
  if (Number.isNaN(date.getTime())) return null;
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const absolute = Math.abs(offsetMinutes);
  const hours = String(Math.floor(absolute / 60)).padStart(2, '0');
  const minutes = String(absolute % 60).padStart(2, '0');
  const local = new Date(Number(at) + offsetMinutes * 60000).toISOString();
  return `${local.slice(0, 19)}${sign}${hours}:${minutes}`;
}

/**
 * The snapshot part of the verdict: WHICH snapshot was taken, how long it
 * took and which older snapshots were pruned.
 *
 * @param {{
 *   requested?: boolean,
 *   backup?: object|null,
 *   profileDir?: string|null,
 *   durationMs?: number|null,
 *   error?: string|null,
 * }} [input]
 * @returns {object}
 */
export function buildSnapshotRecord({
  requested = false,
  backup = null,
  profileDir = null,
  durationMs = null,
  error = null,
} = {}) {
  const taken = isObject(backup) && backup.ok === true;
  const stamp = taken ? nullableString(backup.stamp) : null;
  const at = taken ? nullableNumber(backup.at) : null;
  return {
    requested: requested === true,
    taken,
    dir: taken ? nullableString(backup.dir) : null,
    stamp,
    at,
    // The human-readable time of the snapshot: the directory name is UTC.
    atLocal: at === null ? null : localIsoTime(at),
    durationMs: isFiniteNumber(durationMs) ? Math.trunc(durationMs) : null,
    bytes: taken ? nullableNumber(backup.bytes) : null,
    files: taken && Array.isArray(backup.files) ? backup.files.map(String) : [],
    pruned: taken && Array.isArray(backup.pruned) ? backup.pruned.map(String) : [],
    profileDir: nullableString(profileDir),
    error: nullableString(error) ?? (taken ? null : (nullableString(isObject(backup) ? backup.error : null) ?? 'the snapshot was not taken')),
  };
}

/**
 * Normalize one boot check.
 *
 * @param {unknown} raw
 * @returns {{ name: string, ok: boolean, detail: string|null }}
 */
function normalizeCheck(raw) {
  if (!isObject(raw)) return { name: 'unknown', ok: false, detail: null };
  return {
    name: typeof raw.name === 'string' && raw.name !== '' ? raw.name : 'unknown',
    ok: raw.ok === true,
    detail: nullableString(raw.detail),
  };
}

/**
 * Normalize a verdict record WITHOUT changing the result it carries.
 *
 * This is the reader's path: an old record on disk that says `ok` while its
 * boot ids show the same process has to stay readable as what was recorded —
 * `readRestartVerdict` uses this function so history is not rewritten on read.
 * New records go through `buildRestartVerdict`, which applies the write guard.
 *
 * @param {{
 *   result?: string,
 *   mode?: string|null,
 *   generation?: number|null,
 *   requestedAt?: number|null,
 *   startedAt?: number|null,
 *   verifiedAt?: number|null,
 *   durationMs?: number|null,
 *   bootId?: string|null,
 *   previousBootId?: string|null,
 *   snapshot?: object|null,
 *   checks?: any[],
 *   reason?: string|null,
 *   now?: number,
 * }} [input]
 * @returns {object}
 */
function normalizeRestartVerdict(input = {}) {
  const now = isFiniteNumber(input.now) ? Number(input.now) : Date.now();
  const result = input.result === RESTART_RESULTS.OK
    ? RESTART_RESULTS.OK
    : input.result === RESTART_RESULTS.FAILED
      ? RESTART_RESULTS.FAILED
      : RESTART_RESULTS.PENDING;
  const startedAt = nullableNumber(input.startedAt);
  const verifiedAt = nullableNumber(input.verifiedAt);
  const durationMs = isFiniteNumber(input.durationMs)
    ? Math.trunc(Number(input.durationMs))
    : (startedAt !== null && verifiedAt !== null ? Math.max(0, verifiedAt - startedAt) : null);
  const snapshot = isObject(input.snapshot) ? input.snapshot : buildSnapshotRecord({ requested: false });
  return {
    result,
    mode: nullableString(input.mode),
    generation: nullableNumber(input.generation),
    requestedAt: nullableNumber(input.requestedAt),
    startedAt,
    verifiedAt,
    durationMs,
    bootId: nullableString(input.bootId),
    previousBootId: nullableString(input.previousBootId),
    snapshot: {
      requested: snapshot.requested === true,
      taken: snapshot.taken === true,
      dir: nullableString(snapshot.dir),
      stamp: nullableString(snapshot.stamp),
      at: nullableNumber(snapshot.at),
      atLocal: nullableString(snapshot.atLocal),
      durationMs: nullableNumber(snapshot.durationMs),
      bytes: nullableNumber(snapshot.bytes),
      files: Array.isArray(snapshot.files) ? snapshot.files.map(String) : [],
      pruned: Array.isArray(snapshot.pruned) ? snapshot.pruned.map(String) : [],
      profileDir: nullableString(snapshot.profileDir),
      error: nullableString(snapshot.error),
    },
    checks: Array.isArray(input.checks) ? input.checks.map(normalizeCheck) : [],
    reason: nullableString(input.reason),
    // WHY THE RESTART WROTE NO NEW COPY (user decision, 2026-11-07). The
    // comparison before a restart either writes a copy or skips it because the
    // newest one already holds what the profile holds — and "no new backup"
    // has to be answerable from the record: `skipped: 'unchanged'` plus the
    // directory that was reused. Both stay null for every restart that really
    // copied (or never asked), which is what an older reader sees anyway.
    skipped: nullableString(input.skipped),
    backupDir: nullableString(input.backupDir),
    // WHY THE COPY WAS TAKEN (2026-11-07): `config-differs` /
    // `plugin-tree-differs` / `no-same-scope-copy`, and for the plugin half up to
    // five `{ path, kind }` entries. A comparison that says "changed" without
    // saying what changed cannot be diagnosed on a real machine — the same
    // whitelist mistake as `skipped` itself would have been.
    compareReason: nullableString(input.compareReason),
    compareDifferences: differenceList(input.compareDifferences),
    // WHICH BRANCH THE RESTART TOOK, WRITTEN AS IT HAPPENS (2026-11-07, task t39).
    // gen 537 on the real machine left NOTHING: no backup, and the verdict file
    // still holding the previous generation — so "which of the ways did it go"
    // could only be guessed at. `branch` names the way, `branchReason` says why,
    // `branchGeneration` ties it to the generation, `branchTrail` keeps the last
    // few steps (comparing → changed → …) and `branchWarning` flags a contradiction
    // (a "changed" that produced no new backup directory).
    branch: nullableString(input.branch),
    branchReason: nullableString(input.branchReason),
    branchGeneration: Number.isFinite(Number(input.branchGeneration)) && Number(input.branchGeneration) > 0
      ? Number(input.branchGeneration)
      : null,
    branchTrail: Array.isArray(input.branchTrail)
      ? input.branchTrail.slice(-8).map((entry) => ({
        branch: nullableString(isObject(entry) ? entry.branch : null),
        reason: nullableString(isObject(entry) ? entry.reason : null),
        generation: isObject(entry) && Number.isFinite(Number(entry.generation)) ? Number(entry.generation) : null,
        at: nullableString(isObject(entry) ? entry.at : null),
      }))
      : [],
    branchWarning: nullableString(input.branchWarning),
    // DID THE MAIN FLOW RUN AT ALL? (2026-11-07, task t42) `attempts` alone forced
    // the gen 537 diagnosis to be an exclusion argument ("attempts:0 therefore not
    // the main flow"). This field says it outright.
    executionEntered: input.executionEntered === true,
    // WHO WROTE THIS RECORD LAST (2026-11-07, task t44): the instance that carried
    // out the restart ('main-flow'), or the one that came up and settled it
    // ('boot-recovery'). Without this the reader cannot tell "the main flow never
    // ran" from "the main flow ran and its record was overwritten afterwards" —
    // which is exactly how a 320 MB backup ended up looking like no backup at all.
    settledBy: nullableString(input.settledBy),
    updatedAt: now,
  };
}

/**
 * THE WRITE GUARD FOR THE VERDICT (issue #12): a NEW record may never say
 * `result: 'ok'` unless its own boot ids PROVE the process was replaced —
 * `bootId` and `previousBootId` both non-empty and different.
 *
 * WHY THE GUARD LIVES HERE AND NOT ONLY IN `verifyRestartBoot`: the writer is
 * the last place every path passes through (`index.js` builds the merged record
 * and calls `writeRestartVerdict`, and the history is appended from the same
 * object). If the guard were only a check the boot flow remembered to make, a
 * later caller could still write the false success that issue #12 reported.
 *
 * An `ok` record whose identity is not proven is downgraded to `failed` and
 * its reason names WHY (same process / previous boot id missing / current boot
 * id missing). A non-`ok` record is left untouched, so `pending` still means
 * "nobody verified yet" and `failed` stays `failed`.
 *
 * @param {object} record a normalized verdict
 * @returns {object}
 */
function guardRestartVerdictForWrite(record) {
  if (record.result !== RESTART_RESULTS.OK) return record
  const identity = judgeStartupProcessIdentity(record.bootId, record.previousBootId)
  if (identity.proven === true) return record
  return { ...record, result: RESTART_RESULTS.FAILED, reason: identity.reason }
}

/**
 * Build a verdict record from a loose input — WITH THE WRITE GUARD.
 *
 * Reading an old record uses `normalizeRestartVerdict` instead (`readRestartVerdict`),
 * so the diagnostic fields of the past stay intact. Every NEW record built here
 * is safe to persist: no `ok` without a proven process replacement.
 *
 * @param {{
 *   result?: string,
 *   mode?: string|null,
 *   generation?: number|null,
 *   requestedAt?: number|null,
 *   startedAt?: number|null,
 *   verifiedAt?: number|null,
 *   durationMs?: number|null,
 *   bootId?: string|null,
 *   previousBootId?: string|null,
 *   snapshot?: object|null,
 *   checks?: any[],
 *   reason?: string|null,
 *   now?: number,
 * }} [input]
 * @returns {object}
 */
export function buildRestartVerdict(input = {}) {
  return guardRestartVerdictForWrite(normalizeRestartVerdict(input))
}

/**
 * The verdict of a set of checks: `ok` only when EVERY check passed.
 *
 * @param {any[]} checks
 * @returns {{ ok: boolean, failed: string[], passed: string[] }}
 */
export function evaluateRestartChecks(checks) {
  const list = Array.isArray(checks) ? checks : [];
  const failed = []
  const passed = []
  for (const check of list) {
    const normalized = normalizeCheck(check)
    if (normalized.ok) passed.push(normalized.name)
    else failed.push(normalized.name)
  }
  return { ok: failed.length === 0 && list.length > 0, failed, passed }
}

/**
 * THE STRICT STARTUP-CHECK EVALUATION used by the certification decision and by
 * the unified boot verification: all four named checks must have RUN and passed,
 * and no other reported check may have failed.
 *
 * WHY NOT `evaluateRestartChecks`: that one says `ok` for any non-empty list of
 * passing checks. It is right for "this restart worked" as a record, and wrong
 * for "the four startup checks were verified" — a boot that ran only one check
 * (or skipped some) has not proven the others.
 *
 * @param {any[]} checks
 * @returns {{
 *   ok: boolean,
 *   passed: string[],
 *   failed: string[],
 *   missing: string[],
 *   extraFailed: string[],
 *   details: Array<{ name: string, ok: boolean, detail: string|null }>,
 * }}
 */
function evaluateBootChecksStrict(checks) {
  const list = Array.isArray(checks) ? checks : []
  // One entry per NAME: if the same check is reported twice and one of the two
  // failed, the failure wins — a report that disagrees with itself is not a pass.
  const byName = new Map()
  for (const raw of list) {
    const check = normalizeCheck(raw)
    if (check.name === 'unknown') continue
    const previous = byName.get(check.name)
    if (previous === undefined) {
      byName.set(check.name, check)
      continue
    }
    byName.set(check.name, {
      name: check.name,
      ok: previous.ok === true && check.ok === true,
      detail: check.ok === true ? previous.detail : check.detail,
    })
  }
  const passed = []
  const failed = []
  const missing = []
  const details = []
  for (const name of RESTART_CHECK_NAMES) {
    const found = byName.get(name)
    if (found === undefined) {
      missing.push(name)
      details.push({ name, ok: false, detail: 'this check did not run' })
      continue
    }
    if (found.ok === true) {
      passed.push(name)
      details.push({ name, ok: true, detail: found.detail })
      continue
    }
    failed.push(name)
    details.push({ name, ok: false, detail: found.detail })
  }
  const extraFailed = []
  for (const [name, check] of byName) {
    if (RESTART_CHECK_NAMES.includes(name)) continue
    if (check.ok === true) continue
    extraFailed.push(name)
    details.push({ name, ok: false, detail: check.detail })
  }
  return {
    ok: missing.length === 0 && failed.length === 0 && extraFailed.length === 0,
    passed,
    failed,
    missing,
    extraFailed,
    details,
  }
}

/** The source that certifies a backup copy when the four checks all ran and passed. */
export const BOOT_CHECK_SOURCE = 'full-checks'

/**
 * THE CRITERION THAT PROVED THE COPY — the second half of the certification.
 *
 * WHY IT LIVES IN THIS MODULE AND NOT ONLY IN `lib/backup.js`: both deciding
 * functions here already answer "may this boot certify the copy it came from",
 * and they answer it with ONE criterion — the configuration fingerprints were
 * compared and matched. That answer is now part of the result, so a caller
 * cannot record "certified by full-checks" while forgetting WHAT was checked:
 * the label alone is exactly what made the two broken 71B/70B configurations on
 * the hosted instance indistinguishable from a proven copy (see
 * `CERTIFICATION_EVIDENCE` in lib/backup.js, which is where the field is stored).
 *
 * THE VALUE IS PINNED TO `backup.js` BY A TEST (test/certification-evidence.test.mjs):
 * this module deliberately imports no local module (it is the dependency-free
 * record layer), so the two spellings are kept identical by a drift guard rather
 * than by an import.
 */
export const FINGERPRINT_MATCH_EVIDENCE = 'fingerprint-match'

/**
 * The source that certifies a copy in **command mode** (the health probe answered).
 *
 * WHY IT IS NAMED HERE, next to the other source: the two certification paths
 * (app mode -> four checks, command mode -> health probe) ask the SAME content
 * question, so both answers belong in one module. Keeping the label next to the
 * rule is what stops a future caller from inventing a third, laxer rule.
 */
export const PROBE_CHECK_SOURCE = 'command-probe'

/** How many characters of a fingerprint a log line may show. */
export const FINGERPRINT_LOG_CHARS = 12

/**
 * The first characters of a fingerprint, for a log line or a reason.
 *
 * WHY SHORT: the point of logging both values is "which one differs from which",
 * and twelve characters answer that. The whole 64-character digest in every log
 * line makes the news unreadable and floods the log of every boot.
 *
 * `(none)` (not an empty string) when there is nothing to show: "this side has
 * no fingerprint" is exactly the fact the operator has to see.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function shortFingerprint(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text === '') return '(none)'
  return text.slice(0, FINGERPRINT_LOG_CHARS)
}

/** The five outcomes of comparing the two configuration fingerprints. */
export const FINGERPRINT_STATES = Object.freeze({
  /** Both sides name the same content: this boot ran on the snapshot content. */
  EQUAL: 'equal',
  /** Both exist and differ: the configuration was changed between the two boots. */
  MISMATCH: 'mismatch',
  /** The snapshot has no fingerprint (taken before fingerprints existed). */
  SNAPSHOT_MISSING: 'snapshot-missing',
  /** This boot could not fingerprint its own configuration. */
  CURRENT_MISSING: 'current-missing',
  /** Neither side has one: nothing to compare at all. */
  BOTH_MISSING: 'both-missing',
})

/** A fingerprint is a non-empty string; everything else is "not recorded". */
function normalizeFingerprint(raw) {
  const text = typeof raw === 'string' ? raw.trim() : ''
  return text === '' ? null : text
}

/**
 * COMPARE the two configuration fingerprints — the hard physical fact.
 *
 * WHY A COMPARISON AND NOT A FLAG: `snapshotFingerprint` is the content the
 * snapshot holds; `currentFingerprint` is the content the host is running NOW.
 * If they differ, the configuration was written to between the two boots — by a
 * restore, by a hand edit, or by anything else on the machine — and a boot that
 * succeeded on THAT content says nothing about the content in the snapshot.
 * Nothing about "who touched what" is needed for this answer, which is the whole
 * reason it is trustworthy.
 *
 * @param {{ snapshotFingerprint?: unknown, currentFingerprint?: unknown }} [input]
 * @returns {{
 *   state: string,
 *   equal: boolean,
 *   snapshotFingerprint: string|null,
 *   currentFingerprint: string|null,
 *   snapshotShort: string,
 *   currentShort: string,
 *   reason: string|null,
 * }}
 */
export function compareConfigurationFingerprints({ snapshotFingerprint = null, currentFingerprint = null } = {}) {
  const snapshot = normalizeFingerprint(snapshotFingerprint)
  const current = normalizeFingerprint(currentFingerprint)
  let state = FINGERPRINT_STATES.EQUAL
  if (snapshot === null && current === null) state = FINGERPRINT_STATES.BOTH_MISSING
  else if (snapshot === null) state = FINGERPRINT_STATES.SNAPSHOT_MISSING
  else if (current === null) state = FINGERPRINT_STATES.CURRENT_MISSING
  else if (snapshot !== current) state = FINGERPRINT_STATES.MISMATCH
  const snapshotShort = shortFingerprint(snapshot)
  const currentShort = shortFingerprint(current)
  let reason = null
  if (state === FINGERPRINT_STATES.MISMATCH) {
    // THIS SENTENCE IS THE WHOLE POINT OF THE RULE, so it names the possible
    // causes instead of saying "did not pass": the reader has to be able to tell
    // "the configuration moved under us" apart from "a check went wrong".
    reason = 'the configuration was changed between the two boots (a restore, a manual edit or another writer): '
      + 'this copy was never proven (the snapshot holds ' + snapshotShort + ', this boot runs ' + currentShort + ')'
  } else if (state === FINGERPRINT_STATES.SNAPSHOT_MISSING) {
    reason = 'the snapshot has no contentFingerprint (it was taken before fingerprints existed), '
      + 'so nothing shows that this boot ran on the content it holds (this boot runs ' + currentShort + ')'
  } else if (state === FINGERPRINT_STATES.CURRENT_MISSING) {
    reason = 'this boot could not fingerprint its own configuration (the profile directory is unknown or unreadable), '
      + 'so it cannot be shown to be the content of the snapshot (' + snapshotShort + ')'
  } else if (state === FINGERPRINT_STATES.BOTH_MISSING) {
    reason = 'neither side has a configuration fingerprint: the snapshot was taken before fingerprints existed '
      + 'and this boot could not fingerprint its configuration'
  }
  return {
    state,
    equal: state === FINGERPRINT_STATES.EQUAL,
    snapshotFingerprint: snapshot,
    currentFingerprint: current,
    snapshotShort,
    currentShort,
    reason,
  }
}

/**
 * CAN THIS BOOT CERTIFY THE COPY IT CAME FROM? — the decision, not the label.
 *
 * WHY THIS LIVES HERE, next to the checks themselves: until now the four checks
 * only decided the verdict of "this restart" (`ok` / `failed`); the question
 * "may the copy that produced this boot now be called safe?" was answered
 * somewhere else — and the answer used to be "yes, unconditionally". The two
 * questions are not the same one, so the rule is spelled out here and the caller
 * cannot answer it by accident.
 *
 * THE RULE (2026-11-01, strict mode phase 3 — fingerprint first):
 *
 *   ① THE HARD GATE: the snapshot's `contentFingerprint` and the fingerprint of
 *      the configuration that is running NOW must BOTH exist and be EQUAL.
 *      A mismatch means the configuration was written to between the two boots
 *      (restore, hand edit, another writer), so this boot proved the OTHER
 *      content and the snapshot stays unproven. A missing fingerprint on either
 *      side is not a "probably fine": it is no proof at all, so it refuses too.
 *   ② then, and only then, ALL FOUR checks (`listener` / `routes` / `plugin` /
 *      `recovery`) must have RUN and passed. A check that did not run is NOT a
 *      pass: a boot that skipped them (`resumeOnBoot` off, a probe that never
 *      reached the checks) proves nothing about the configuration.
 *   ③ a check that ran and FAILED blocks the certification, and so does any
 *      OTHER check that failed — "the boot is clean" is not a subset test.
 *   ④ THE PROCESS GATE (issue #12): the boot must PROVE it is a new process —
 *      `bootId` and `previousBootId` both non-empty and different. The same
 *      process (or a missing id) proves nothing about "this copy boots", so it
 *      gets `certified: false`, `certifiedBy: 'none'`, no evidence, and a reason
 *      naming the identity failure. The health-probe path is separate and keeps
 *      its own rule in `decideProbeCertification`.
 *
 * WHY THE ORDER IS FINGERPRINT-FIRST: "the boot came up" and "the snapshot holds
 * good content" have NO causal link. If the snapshot held a broken configuration,
 * a successful boot is evidence that the configuration was RESTORED — the exact
 * opposite of evidence that the broken copy is safe. The only thing that ties this
 * boot to that copy is content identity, so that is what gets checked first.
 *
 * 为什么这条判据用「内容指纹」而不是 `intervention`（真机证据，2026-11-01）：
 * 托管实例备份 `2026-11-01T12-04-33-777Z` 被认证成 `certifiedBy=full-checks`、
 * 而它手里的 `config/cordis.patch.yml` 只有 70 字节（正常 691 字节，坏配置）；
 * 那份 meta 里的 `intervention` 记的是 `false` —— 可那次宿主其实是先被还原过才起来的。
 * 也就是说「谁介入过」这件事**测不准**（检测不到不等于没发生），抱着它盖章正是
 * 坏配置被认证的根因；而「这次启动跑的配置与快照里那份是不是同一份」是当场能算、
 * 不依赖任何检测的硬事实。所以 `intervention` 继续写进 meta 供事后排查，但**不再
 * 参与这里的判定**：不一致就是不一致，不许退化成「可以盖章，只标一下」。
 *
 * `evaluateRestartChecks` is deliberately NOT reused as the gate: it says `ok`
 * for any non-empty list of passing checks, which is right for the record
 * ("this restart worked") and wrong for certification ("these four things were
 * verified").
 *
 * The failure is never summarised away: `failed` / `missing` / `details` name
 * which of the four did not pass, and `fingerprintState` names which side of the
 * fingerprint comparison was missing or different, so the report can say it.
 *
 * @param {any[]} checks the checks the new instance ran on itself
 * @param {{
 *   snapshotFingerprint?: unknown,
 *   currentFingerprint?: unknown,
 *   bootId?: unknown,
 *   previousBootId?: unknown,
 * }} [options]
 *   `snapshotFingerprint`: the `contentFingerprint` stored in the snapshot's meta.
 *   `currentFingerprint`: the fingerprint of the configuration on disk NOW.
 *   `bootId`: the boot that verified itself (BARE runtime.bootId — never the
 *   composite `bootId@profileBinding` from boot-state / exit-intent; see
 *   "ID SPACES" on `judgeProcessChange`).
 *   `previousBootId`: the boot that was replaced (BARE runtime.bootId from the
 *   pending record).
 * @returns {{
 *   certified: boolean,
 *   certifiedBy: string,
 *   passed: string[],
 *   failed: string[],
 *   missing: string[],
 *   extraFailed: string[],
 *   details: Array<{ name: string, ok: boolean, detail: string|null }>,
 *   snapshotFingerprint: string|null,
 *   currentFingerprint: string|null,
 *   fingerprintState: string,
 *   fingerprintsEqual: boolean,
 *   processChanged: boolean|null,
 *   processReplaced: boolean,
 *   identityState: string,
 *   identityReason: string,
 *   identityReasonCode: string,
 *   currentBootId: string|null,
 *   previousBootId: string|null,
 *   reason: string,
 * }}
 */
export function decideBootCertification(checks, {
  snapshotFingerprint = null,
  currentFingerprint = null,
  bootId = null,
  previousBootId = null,
} = {}) {
  const evaluated = evaluateBootChecksStrict(checks)
  const { passed, failed, missing, extraFailed, details } = evaluated
  // THE HARD GATE: a boot that ran on a DIFFERENT configuration than the
  // snapshot holds proves nothing about the snapshot, whatever the checks said.
  const fingerprints = compareConfigurationFingerprints({ snapshotFingerprint, currentFingerprint })
  // THE PROCESS GATE (issue #12): a boot that is the SAME process (or cannot
  // prove it is a new one) has not booted anything — the copy written before
  // that "restart" was never shown to boot. Missing ids are an unknown, and an
  // unknown refuses exactly like a same-process answer does.
  const identity = judgeStartupProcessIdentity(bootId, previousBootId)
  const certified = identity.proven === true
    && fingerprints.equal === true
    && evaluated.ok === true
  const checkProblems = []
  if (failed.length > 0) checkProblems.push('failed: ' + failed.join(', '))
  if (missing.length > 0) checkProblems.push('did not run: ' + missing.join(', '))
  if (extraFailed.length > 0) checkProblems.push('other check(s) failed: ' + extraFailed.join(', '))
  const identityProblems = identity.proven === true ? [] : [identity.reason]
  let reason
  if (certified) {
    reason = 'all four startup checks passed (' + RESTART_CHECK_NAMES.join(', ') + ')'
      + ', and this boot runs exactly the configuration the snapshot holds (' + fingerprints.snapshotShort + ')'
      + ', and it is a new process (boot ' + identity.currentBootId + ' replaced ' + identity.previousBootId + ')'
  } else if (fingerprints.state === FINGERPRINT_STATES.MISMATCH) {
    // The mismatch sentence already ends with "this copy was never proven", so
    // it stands on its own instead of being prefixed a second time. Any check
    // or process problem is appended: every half of the news is true.
    reason = [fingerprints.reason, ...checkProblems, ...identityProblems].join('; ')
  } else {
    const parts = [fingerprints.reason, ...checkProblems, ...identityProblems]
      .filter((part) => typeof part === 'string' && part !== '')
    reason = 'the copy stays unproven: ' + (parts.length > 0 ? parts.join('; ') : 'no proof was produced')
  }
  return {
    certified,
    // The only source this module may ever certify with. A failed boot cannot
    // hand out `manual-rollback` or a seed: those come from elsewhere.
    certifiedBy: certified ? BOOT_CHECK_SOURCE : 'none',
    // AND THE CRITERION: the fingerprints were compared and matched — this is the
    // ONLY way a boot may certify, so it is the only evidence this path returns.
    // `null` on a refusal, so a caller that ignored `certified` cannot store a
    // stamp that a later reader would trust.
    certificationEvidence: certified ? FINGERPRINT_MATCH_EVIDENCE : null,
    passed,
    failed,
    missing,
    extraFailed,
    details,
    // The comparison travels with the decision so the caller can log WHICH two
    // values were compared (short values) without recomputing anything.
    snapshotFingerprint: fingerprints.snapshotFingerprint,
    currentFingerprint: fingerprints.currentFingerprint,
    fingerprintState: fingerprints.state,
    fingerprintsEqual: fingerprints.equal,
    // THE PROCESS IDENTITY, for the caller that records or logs why a copy was
    // refused or accepted. `processReplaced` is true only when both boot ids
    // were present and different — never on a same-process or unknown answer.
    processChanged: identity.changed,
    processReplaced: identity.proven,
    identityState: identity.state,
    identityReason: identity.reason,
    identityReasonCode: identity.reasonCode,
    currentBootId: identity.currentBootId,
    previousBootId: identity.previousBootId,
    reason,
  }
}

/**
 * MAY THE **HEALTH PROBE** OF A COMMAND-MODE RESTART CERTIFY THE COPY? — the
 * second path of the same rule.
 *
 * WHY THIS EXISTS (2026-11-01, the second path of the same defect): `c419846`
 * replaced the old criterion ("this restart came up") with "the snapshot's
 * fingerprint EQUALS the fingerprint of the configuration running now" — but only
 * on the app-mode path (`verifyRestartBoot` -> `decideBootCertification`). The
 * command-mode path kept the old shape: as soon as the health probe answered it
 * called `markKnownGood` with `contentFingerprint: contentFingerprintOf(copy)` —
 * a fingerprint of the COPY, never compared with anything. That is the same
 * mistake that produced the copy `2026-11-01T12-04-33-777Z`: a probe answering
 * proves that SOME instance answered a route, and it does NOT prove that the
 * configuration inside the snapshot can boot. The probe may have hit the old
 * instance, and the configuration may have been swapped in between.
 *
 * 中文口径（用户已拍板，2026-11-02 重申）：宁可没有可回退的那一份，也不许写错记录。
 * 探活成功 ≠ 重启前那份配置能起来；而「那次启动跑的配置，与副本里那份指纹相等」才是
 * 当场能算、能复查的事实——记录里写的就是这条事实，不再写「已认证 / 可用于回退」。
 *
 * THE RULE — identical in wording to `decideBootCertification`, because the two
 * paths must not be able to disagree:
 *
 *   ① both fingerprints exist and are EQUAL -> certify with `command-probe`;
 *   ② they differ -> no certification, and the reason says the configuration was
 *      changed between the two boots;
 *   ③ either side missing -> no certification. No proof beats a guessed one:
 *      "we could not compare" is an answer, and it is the refusing one.
 *
 * The caller has ALREADY established that the probe answered; this function only
 * answers the content question, so a future change to the probe cannot quietly
 * loosen the gate.
 *
 * PRECONDITION — THIS IS NOT AN INDEPENDENT PROCESS-IDENTITY GATE (issue #12,
 * review F1): the function answers ONLY "are the two content fingerprints
 * equal?". It takes no boot ids and cannot tell whether the responder was a new
 * process. Before calling it, the caller MUST already have proven that the
 * health probe hit ANOTHER NEW PROCESS: the new instance bootId returned by the
 * probe must be non-empty and different from the old instance's expectedBootId
 * (`newBootId !== expectedBootId`), and a response carrying the SAME boot id
 * must never reach this function. Any new caller must perform that
 * process-identity proof first (see `judgeProcessChange` /
 * `judgeStartupProcessIdentity` / `decideBootVerification`); only after the
 * process is proven new may this content comparison certify with
 * `command-probe`. Treating `certified: true` from here as evidence that the
 * restart replaced the process would recreate issue #12's false success.
 *
 * @param {{ snapshotFingerprint?: unknown, currentFingerprint?: unknown }} [input]
 *   `snapshotFingerprint`: the `contentFingerprint` recorded in the snapshot's
 *   meta.json when the copy was taken (NOT recomputed from the copy later: a copy
 *   edited after the fact must not be able to certify itself).
 *   `currentFingerprint`: the fingerprint of the profile configuration on disk now.
 * @returns {{
 *   certified: boolean,
 *   certifiedBy: string,
 *   snapshotFingerprint: string|null,
 *   currentFingerprint: string|null,
 *   fingerprintState: string,
 *   fingerprintsEqual: boolean,
 *   reason: string,
 * }}
 */
export function decideProbeCertification({ snapshotFingerprint = null, currentFingerprint = null } = {}) {
  const fingerprints = compareConfigurationFingerprints({ snapshotFingerprint, currentFingerprint })
  const certified = fingerprints.equal === true
  let reason
  if (certified) {
    reason = 'the health probe answered and this boot runs exactly the configuration the snapshot holds ('
      + fingerprints.snapshotShort + ')'
  } else if (fingerprints.state === FINGERPRINT_STATES.MISMATCH) {
    // The mismatch sentence already ends with "this copy was never proven", so it
    // stands on its own — the same shape `decideBootCertification` produces.
    reason = fingerprints.reason
  } else {
    // "The probe answered" is deliberately NOT repeated here as a consolation: the
    // operator has to see why that fact does not help.
    reason = 'the copy stays unproven: ' + fingerprints.reason
  }
  return {
    certified,
    // The only source this path may ever certify with. A failed comparison cannot
    // hand out `full-checks`: the four checks do not run in command mode.
    certifiedBy: certified ? PROBE_CHECK_SOURCE : 'none',
    // The criterion, exactly as in `decideBootCertification`: the two fingerprints
    // were compared and matched. `null` when the comparison refused, so no caller
    // can turn a refusal into a criterion-free (and therefore untrustworthy) stamp.
    certificationEvidence: certified ? FINGERPRINT_MATCH_EVIDENCE : null,
    snapshotFingerprint: fingerprints.snapshotFingerprint,
    currentFingerprint: fingerprints.currentFingerprint,
    fingerprintState: fingerprints.state,
    fingerprintsEqual: fingerprints.equal,
    reason,
  }
}

/**
 * DID THE PROCESS REALLY CHANGE? — the one fact the history has to carry.
 *
 * WHY IT IS COMPUTED IN ONE PLACE: the question "was this really a restart?"
 * must have exactly ONE answer, otherwise the record and the history can
 * disagree about the same restart. Every reader uses this function.
 *
 * THE THREE ANSWERS:
 *   - `true`  — the boot that wrote this record is NOT the boot that was
 *     running before: the process was replaced. THIS IS A RESTART.
 *   - `false` — both ids are known and they are the SAME: the process was NOT
 *     replaced. A record that says `result: 'ok'` here is a FALSE SUCCESS.
 *   - `null`  — the question cannot be answered from this record: the new boot
 *     is not known yet (the `pending` half is written by the instance that is
 *     about to die) or there was no previous boot to compare with.
 *     `null` is NOT `false`: "we cannot tell" is not "it did not happen", and
 *     a record that claims a restart that has not happened yet is exactly the
 *     kind of lie this history exists to end.
 *
 * ID SPACES — NEVER COMPARE THE TWO SPELLINGS DIRECTLY (issue #12, review F5):
 *   - The verdict / history / identity-judgment layer (this function,
 *     `judgeStartupProcessIdentity`, `decideBootVerification`,
 *     `decideBootCertification`, verdict `bootId` / `previousBootId`, access
 *     records, probe `expectedBootId`) uses the BARE `runtime.bootId`.
 *   - The boot-state.json / exit-intent credential layer uses the COMPOSITE
 *     `runtime.bootId + '@' + profileBinding` (the same spelling
 *     `boot-state.json` stores and `lib/exit-intent.js` / `index.js`'s
 *     `bindingOfBootId` read).
 *   A bare id and a composite id are NOT the same string even for the same
 *   process, so they must NEVER be compared directly across layers. When a
 *   match spans the two layers, normalize each side in its own spelling first
 *   (strip the `@profileBinding` suffix to the base boot id, or add the binding
 *   to the bare value) and compare the normalized values. Do NOT feed a
 *   composite id into `judgeProcessChange` / `judgeStartupProcessIdentity` /
 *   `decideBootVerification` as if it were a bare runtime boot id.
 *
 * @param {unknown} bootId the boot that wrote the record (BARE runtime.bootId)
 * @param {unknown} previousBootId the boot that was replaced (BARE runtime.bootId)
 * @returns {boolean|null}
 */
export function judgeProcessChange(bootId, previousBootId) {
  const current = typeof bootId === 'string' ? bootId.trim() : ''
  const previous = typeof previousBootId === 'string' ? previousBootId.trim() : ''
  if (current === '' || previous === '') return null
  return current !== previous
}

/** The three answers of the startup identity judgment. */
export const PROCESS_IDENTITY_STATES = Object.freeze({
  /** Both boot ids exist and differ: the process really was replaced. */
  REPLACED: 'replaced',
  /** Both boot ids exist and are equal: this is still the same process. */
  SAME_PROCESS: 'same-process',
  /** At least one boot id is missing: whether the process changed cannot be told. */
  UNKNOWN: 'unknown',
})

/** Why the startup identity judgment answered the way it did. */
export const PROCESS_IDENTITY_REASONS = Object.freeze({
  REPLACED: 'process-replaced',
  SAME_PROCESS: 'same-process',
  CURRENT_MISSING: 'current-boot-id-missing',
  PREVIOUS_MISSING: 'previous-boot-id-missing',
  BOTH_MISSING: 'both-boot-ids-missing',
})

/**
 * THE STARTUP PROCESS-IDENTITY JUDGMENT (issue #12) — `judgeProcessChange`
 * plus the explicit reason, in the one shape both the verdict and the
 * certification guard consume.
 *
 * THE RULE IS THE SAME ONE THE HISTORY HAS ALWAYS USED, only now it is also a
 * requirement instead of a diagnostic:
 *   - `proven: true` ONLY when `currentBootId` and `previousBootId` are both
 *     non-empty and DIFFERENT. A proven replacement is a real new process.
 *   - same boot id → `state: 'same-process'`, `proven: false`. The "restart"
 *     never replaced the process; it must not be recorded as success and must
 *     not certify the snapshot as "booted".
 *   - either id missing/empty → `state: 'unknown'`, `proven: false`. "Cannot
 *     tell" is NOT a pass: no proof beats a guessed success.
 *
 * The reasons are explicit so the verdict / refusal can name WHICH proof was
 * missing: same process, previous id missing (e.g. a record written by an old
 * version), or the current id missing.
 *
 * Both ids are BARE `runtime.bootId` values (see "ID SPACES" on
 * `judgeProcessChange`): never pass the composite `bootId@profileBinding` from
 * boot-state / exit-intent here; normalize it to its base first.
 *
 * @param {unknown} bootId the boot that is verifying itself now (BARE runtime.bootId)
 * @param {unknown} previousBootId the boot that was replaced (BARE runtime.bootId from the pending record)
 * @returns {{
 *   changed: boolean|null,
 *   proven: boolean,
 *   state: string,
 *   reasonCode: string,
 *   reason: string,
 *   currentBootId: string|null,
 *   previousBootId: string|null,
 * }}
 */
export function judgeStartupProcessIdentity(bootId, previousBootId) {
  const changed = judgeProcessChange(bootId, previousBootId)
  const current = typeof bootId === 'string' ? bootId.trim() : ''
  const previous = typeof previousBootId === 'string' ? previousBootId.trim() : ''
  const currentBootId = current === '' ? null : current
  const normalizedPrevious = previous === '' ? null : previous
  if (changed === true) {
    return {
      changed: true,
      proven: true,
      state: PROCESS_IDENTITY_STATES.REPLACED,
      reasonCode: PROCESS_IDENTITY_REASONS.REPLACED,
      reason: 'the restart replaced the process',
      currentBootId,
      previousBootId: normalizedPrevious,
    }
  }
  if (changed === false) {
    return {
      changed: false,
      proven: false,
      state: PROCESS_IDENTITY_STATES.SAME_PROCESS,
      reasonCode: PROCESS_IDENTITY_REASONS.SAME_PROCESS,
      reason: 'the restart did not replace the process',
      currentBootId,
      previousBootId: normalizedPrevious,
    }
  }
  const bothMissing = currentBootId === null && normalizedPrevious === null
  const currentMissing = currentBootId === null
  const reasonCode = bothMissing
    ? PROCESS_IDENTITY_REASONS.BOTH_MISSING
    : currentMissing
      ? PROCESS_IDENTITY_REASONS.CURRENT_MISSING
      : PROCESS_IDENTITY_REASONS.PREVIOUS_MISSING
  const missing = bothMissing
    ? 'both bootId and previousBootId are missing or empty'
    : currentMissing
      ? 'the current bootId is missing or empty'
      : 'previousBootId is missing or empty'
  return {
    changed: null,
    proven: false,
    state: PROCESS_IDENTITY_STATES.UNKNOWN,
    reasonCode,
    reason: 'cannot tell whether the restart replaced the process: ' + missing,
    currentBootId,
    previousBootId: normalizedPrevious,
  }
}

/**
 * THE UNIFIED BOOT-VERIFICATION DECISION (issue #12) — what the new instance
 * may write into the verdict after checking itself, and whether that boot may
 * certify a backup at all.
 *
 * `verifyRestartBoot` calls this with its own boot id, the `previousBootId`
 * from the pending record captured at startup, and the checks it collected:
 *
 *   - process identity not proven (same boot id, or either id missing) →
 *     `result: 'failed'` with the explicit identity reason, `ok: false`,
 *     `certificationAllowed: false`. Checks NEVER turn this into a success.
 *   - identity proven but the four startup checks did not all run and pass →
 *     `result: 'failed'`, `certificationAllowed: false`, reason names the
 *     failed / missing checks.
 *   - identity proven AND all four checks passed → `result: 'ok'`,
 *     `certificationAllowed: true`. (The actual stamp still has to pass
 *     `decideBootCertification`, which also requires the content fingerprints
 *     to be equal.)
 *
 * `bootId` / `previousBootId` are BARE `runtime.bootId` values (see "ID SPACES"
 * on `judgeProcessChange`); the composite `runtime.bootId@profileBinding` used
 * by boot-state / exit-intent is a different spelling and must be normalized
 * to its base before it is compared or passed here.
 *
 * @param {{ bootId?: unknown, previousBootId?: unknown, checks?: any[] }} [input]
 * @returns {{
 *   ok: boolean,
 *   result: string,
 *   reason: string,
 *   reasonCode: string,
 *   processChanged: boolean|null,
 *   processReplaced: boolean,
 *   identityState: string,
 *   identityReason: string,
 *   identityReasonCode: string,
 *   currentBootId: string|null,
 *   previousBootId: string|null,
 *   certificationAllowed: boolean,
 *   checksOk: boolean,
 *   passed: string[],
 *   failed: string[],
 *   missing: string[],
 *   extraFailed: string[],
 *   details: Array<{ name: string, ok: boolean, detail: string|null }>,
 * }}
 */
export function decideBootVerification({ bootId = null, previousBootId = null, checks = [] } = {}) {
  const identity = judgeStartupProcessIdentity(bootId, previousBootId)
  const evaluated = evaluateBootChecksStrict(checks)
  let result
  let reason
  let reasonCode
  if (identity.proven !== true) {
    result = RESTART_RESULTS.FAILED
    reason = identity.reason
    reasonCode = identity.reasonCode
  } else if (evaluated.ok !== true) {
    result = RESTART_RESULTS.FAILED
    reasonCode = 'startup-checks-failed'
    const problems = []
    if (evaluated.failed.length > 0) problems.push(evaluated.failed.join(', ') + ' failed')
    if (evaluated.missing.length > 0) problems.push('did not run: ' + evaluated.missing.join(', '))
    if (evaluated.extraFailed.length > 0) problems.push('other check(s) failed: ' + evaluated.extraFailed.join(', '))
    reason = 'the new instance came up, but ' + (problems.length > 0 ? problems.join('; ') : 'no startup check passed')
  } else {
    result = RESTART_RESULTS.OK
    reason = 'the new instance came up and every check passed'
    reasonCode = 'verified'
  }
  const ok = result === RESTART_RESULTS.OK
  return {
    ok,
    result,
    reason,
    reasonCode,
    processChanged: identity.changed,
    processReplaced: identity.proven,
    identityState: identity.state,
    identityReason: identity.reason,
    identityReasonCode: identity.reasonCode,
    currentBootId: identity.currentBootId,
    previousBootId: identity.previousBootId,
    certificationAllowed: ok,
    checksOk: evaluated.ok,
    passed: evaluated.passed,
    failed: evaluated.failed,
    missing: evaluated.missing,
    extraFailed: evaluated.extraFailed,
    details: evaluated.details,
  }
}

/**
 * The file the restart REQUEST record lives in (same state directory).
 *
 * WHY IT IS A LITERAL HERE AND NOT AN IMPORT: this module deliberately imports
 * nothing (`lib/restart-verdict.js` is the dependency-free record layer), and
 * `index.js` — which exports the same name (`RESTART_REQUEST_FILE`) — imports
 * THIS module, so importing it back would be a cycle. The value is the same
 * string in both places; `test/restart-history.test.mjs` pins it.
 */
export const RESTART_REQUEST_FILE = 'last-restart-request.json';

/**
 * Read the record of the restart REQUEST — WHO asked, WHEN, and WHICH
 * generation — so that a history line can say WHICH request it settles.
 *
 * WHY THIS IS READ HERE AND NOT HANDED IN: the request record is the plugin's
 * own file, next to the verdict, and the only place that says "who asked".
 * The caller of `writeRestartVerdict` does not carry it, and the verdict file
 * must not grow a new field (other things read it).
 *
 * NEVER THROWS: no request record means "no request is known", not a failure.
 *
 * @param {string} stateDir
 * @returns {{ generation: number|null, requestedAt: number|null, requesters: string[], by: string|null, bySessionId: string|null, at: number|null, result: string|null }|null}
 */
export function readRestartRequestRecord(stateDir) {
  const dir = typeof stateDir === 'string' ? stateDir.trim() : ''
  if (dir === '') return null
  let text = ''
  try {
    text = fs.readFileSync(path.join(dir, RESTART_REQUEST_FILE), 'utf8')
  } catch {
    return null
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
  let parsed = null
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  if (!isObject(parsed)) return null
  return {
    generation: nullableNumber(parsed.generation),
    requestedAt: nullableNumber(parsed.requestedAt),
    requesters: Array.isArray(parsed.requesters)
      ? parsed.requesters.filter((id) => typeof id === 'string' && id !== '')
      : [],
    by: nullableString(parsed.by),
    bySessionId: nullableString(parsed.bySessionId),
    at: nullableNumber(parsed.at),
    result: nullableString(parsed.result),
  }
}

/**
 * THE KEY OF A RESTART REQUEST — the deterministic handle of "which request is
 * this?".
 *
 * WHY IT IS BUILT FROM THE GENERATION AND THE REQUEST TIME: those two are the
 * only facts that are (a) written into the verdict itself and (b) different
 * for two different requests. A key built from "the newest line on disk"
 * cannot answer the question — that is the mistake this whole history exists
 * to end.
 *
 * @param {unknown} record a verdict, a history line or a request descriptor
 * @returns {string|null} e.g. `g41@1700000000000`, or null when nothing is known
 */
export function restartRequestKey(record) {
  if (!isObject(record)) return null
  const generation = nullableNumber(record.generation)
  const requestedAt = nullableNumber(record.requestedAt)
  if (generation === null && requestedAt === null) return null
  return `g${generation === null ? '?' : generation}@${requestedAt === null ? '?' : requestedAt}`
}

/**
 * ARE THESE TWO THE SAME REQUEST? — the yes/no the reader needs.
 *
 * @param {unknown} a
 * @param {unknown} b
 * @returns {boolean}
 */
export function isSameRestartRequest(a, b) {
  const keyA = restartRequestKey(a)
  const keyB = restartRequestKey(b)
  return keyA !== null && keyA === keyB
}

/**
 * THE ORDER OF TWO REQUESTS — the deterministic criterion that says which one
 * is the earlier request.
 *
 * THE ORDER (and nothing else): the REQUEST TIME first, then the generation,
 * then the time the line was written. A field that is not known sorts LAST —
 * "we cannot tell" is never "the earliest", and that is what keeps a line
 * without a request time from being mistaken for the oldest one.
 *
 * @param {unknown} a
 * @param {unknown} b
 * @returns {number} negative when `a` is the earlier request
 */
export function compareRestartRequests(a, b) {
  const at = isObject(a) ? nullableNumber(a.requestedAt) : null
  const bt = isObject(b) ? nullableNumber(b.requestedAt) : null
  if (at !== bt) {
    if (at === null) return 1
    if (bt === null) return -1
    return at < bt ? -1 : 1
  }
  const ag = isObject(a) ? nullableNumber(a.generation) : null
  const bg = isObject(b) ? nullableNumber(b.generation) : null
  if (ag !== bg) {
    if (ag === null) return 1
    if (bg === null) return -1
    return ag < bg ? -1 : 1
  }
  const ar = isObject(a) ? nullableNumber(a.recordedAt) : null
  const br = isObject(b) ? nullableNumber(b.recordedAt) : null
  if (ar !== br) {
    if (ar === null) return 1
    if (br === null) return -1
    return ar < br ? -1 : 1
  }
  return 0
}

/**
 * THE LINES THAT SETTLE THIS REQUEST — the answer to "was it THIS one?".
 *
 * THE MATCHING RULE (in this order, and the first that fits wins):
 *
 *   1. the same request time AND the same generation;
 *   2. the same request time (the generation of the request is unknown);
 *   3. the same generation (the request time of the request is unknown).
 *
 * And NOTHING ELSE: a request that cannot be identified gets NO line back.
 * Returning "the newest line" would be exactly the substitution that made
 * "the model said it restarted" unfalsifiable.
 *
 * @param {object[]} history the lines (oldest first)
 * @param {{ requestedAt?: number|null, generation?: number|null }} request
 * @returns {object[]} the matching lines, oldest first
 */
export function findRestartHistoryForRequest(history, request) {
  const lines = Array.isArray(history) ? history.filter((line) => isObject(line)) : []
  const wanted = isObject(request) ? request : {}
  const requestedAt = nullableNumber(wanted.requestedAt)
  const generation = nullableNumber(wanted.generation)
  const sameTime = (line) => requestedAt !== null && nullableNumber(line.requestedAt) === requestedAt
  const sameGeneration = (line) => generation !== null && nullableNumber(line.generation) === generation
  let matched = []
  if (requestedAt !== null && generation !== null) {
    matched = lines.filter((line) => sameTime(line) && sameGeneration(line))
  } else if (requestedAt !== null) {
    matched = lines.filter((line) => sameTime(line))
  } else if (generation !== null) {
    matched = lines.filter((line) => sameGeneration(line))
  }
  return [...matched].sort(compareRestartRequests)
}

/**
 * Build the line the history keeps for one write of the verdict.
 *
 * WHY IT IS NOT THE VERDICT ITSELF: the verdict file has a shape other things
 * may depend on, so this is a separate, flatter record that carries what is
 * needed to ANSWER "was this really a restart?" — the result, the times, the
 * two boot ids, the four checks and their conclusions, the mode — plus the two
 * facts that make the record checkable: whether the PROCESS changed, and WHICH
 * REQUEST it settles.
 *
 * @param {object} verdict the record that was written
 * @param {{ now?: number, request?: object|null }} [options]
 *   `now` pins the time of the line (tests); `request` is the record of the
 *   restart request (read from the state directory when it is not given).
 * @returns {object}
 */
export function buildRestartHistoryRecord(verdict, options = {}) {
  const record = buildRestartVerdict(verdict)
  const now = isFiniteNumber(options.now) ? Number(options.now) : Date.now()
  const processChanged = judgeProcessChange(record.bootId, record.previousBootId)
  const failedChecks = record.checks.filter((check) => check.ok !== true).map((check) => check.name)
  // THE REQUEST THIS LINE SETTLES. The requesters are attached ONLY when the
  // request record on disk is provably the request this line belongs to — the
  // same request time. A request record that belongs to ANOTHER request must
  // not be glued onto this line: that is the wrong correspondence, and it is
  // the very thing that made "which one was it?" unanswerable.
  const request = isObject(options.request) ? options.request : null
  const requestTime = request === null ? null : nullableNumber(request.requestedAt)
  const requestMatches = request !== null
    && requestTime !== null
    && record.requestedAt !== null
    && requestTime === record.requestedAt
  return {
    // WHEN THIS LINE WAS WRITTEN. The record's own `updatedAt` cannot be used:
    // it is refreshed on every read.
    recordedAt: now,
    result: record.result,
    mode: record.mode,
    generation: record.generation,
    requestedAt: record.requestedAt,
    startedAt: record.startedAt,
    verifiedAt: record.verifiedAt,
    durationMs: record.durationMs,
    bootId: record.bootId,
    previousBootId: record.previousBootId,
    // THE CORE FIELD (2026-12-07, task t41): did the process really change?
    processChanged,
    // THE FALSE SUCCESS, in one field: the record says "ok" and the process did
    // NOT change. One filter finds every one of them.
    // (`processChanged === null` is NOT a false success: that is "cannot tell".)
    falseSuccess: record.result === RESTART_RESULTS.OK && processChanged === false,
    // WHICH REQUEST THIS LINE SETTLES (2026-12-07, the request the operator
    // asked about). The key is computed from the line itself, so it can be
    // compared with any other line or with a request descriptor.
    requestKey: restartRequestKey(record),
    requestGeneration: requestMatches ? nullableNumber(request.generation) : null,
    requesters: requestMatches ? request.requesters.map(String) : [],
    requestedBy: requestMatches ? nullableString(request.by) : null,
    requestedBySessionId: requestMatches ? nullableString(request.bySessionId) : null,
    // DID THE REQUEST RECORD ON DISK REALLY BELONG TO THIS LINE? When it did
    // not, the requesters above are empty ON PURPOSE — better no requesters
    // than the requesters of somebody else's request.
    requestMatched: requestMatches,
    // THE FOUR CHECKS AND WHAT THEY CONCLUDED.
    checks: record.checks.map((check) => ({ name: check.name, ok: check.ok, detail: check.detail })),
    checksOk: record.checks.length > 0 && failedChecks.length === 0,
    failedChecks,
    // WHO SETTLED THIS RECORD, and why it ended the way it did.
    settledBy: record.settledBy,
    reason: record.reason,
    branch: record.branch,
    branchReason: record.branchReason,
    // THE COPY: taken or not, which directory, and why it was skipped.
    skipped: record.skipped,
    backupDir: record.backupDir,
    compareReason: record.compareReason,
    executionEntered: record.executionEntered === true,
    snapshot: {
      requested: record.snapshot.requested === true,
      taken: record.snapshot.taken === true,
      dir: record.snapshot.dir,
      stamp: record.snapshot.stamp,
      at: record.snapshot.at,
      atLocal: record.snapshot.atLocal,
      durationMs: record.snapshot.durationMs,
      bytes: record.snapshot.bytes,
    },
  }
}

/**
 * Keep the history inside its bounds: the last N lines, and never more than
 * the byte limit.
 *
 * WHY THE NEWEST LINE IS NEVER DROPPED: `kept.length > 1` in the byte loop and
 * the `slice(-N)` above mean that the record that was just written always
 * stays on disk — a history that lost its newest line would be worse than no
 * history at all.
 *
 * WHY THE REWRITE IS ATOMIC: a temporary file plus a rename, so a crash in the
 * middle of the trim cannot leave a half-written history behind.
 *
 * @param {string} target the history file
 * @returns {{ entries: number, dropped: number }}
 */
function trimRestartHistory(target) {
  let text = ''
  try {
    text = fs.readFileSync(target, 'utf8')
  } catch {
    return { entries: 0, dropped: 0 }
  }
  const lines = text.split('\n').map((line) => line.trim()).filter((line) => line !== '')
  let kept = lines.slice(-RESTART_HISTORY_MAX_ENTRIES)
  while (kept.length > 1 && Buffer.byteLength(`${kept.join('\n')}\n`, 'utf8') > RESTART_HISTORY_MAX_BYTES) {
    kept.shift()
  }
  const dropped = lines.length - kept.length
  if (dropped > 0) {
    const temporary = `${target}.tmp-${randomBytes(6).toString('hex')}`
    fs.writeFileSync(temporary, kept.length === 0 ? '' : `${kept.join('\n')}\n`, 'utf8')
    fs.renameSync(temporary, target)
  }
  return { entries: kept.length, dropped }
}

/**
 * Append ONE record to the history (one line, JSON).
 *
 * WHY IT NEVER THROWS: a history that cannot be written must not cost the
 * restart its verdict — the verdict is the primary artifact, the history is
 * the evidence beside it. The failure is reported, not raised.
 *
 * @param {string} stateDir
 * @param {object} verdict the record that was written
 * @param {{ now?: number, request?: object|null }} [options]
 *   `request` is the record of the restart request; when it is not given it is
 *   read from the state directory (the file the plugin keeps there).
 * @returns {{ ok: boolean, path: string, error: string|null, entries: number, dropped: number }}
 */
export function appendRestartHistory(stateDir, verdict, options = {}) {
  const dir = typeof stateDir === 'string' ? stateDir.trim() : ''
  if (dir === '') {
    return { ok: false, path: '', error: 'appendRestartHistory requires stateDir', entries: 0, dropped: 0 }
  }
  const target = path.join(dir, RESTART_HISTORY_FILE)
  try {
    // THE REQUEST THIS LINE SETTLES: read from the state directory unless the
    // caller knows better. A line without a request is still a valid line —
    // it just cannot answer "which request was this?".
    const request = isObject(options.request)
      ? options.request
      : readRestartRequestRecord(dir)
    const line = JSON.stringify(buildRestartHistoryRecord(verdict, { ...options, request }))
    fs.mkdirSync(dir, { recursive: true })
    fs.appendFileSync(target, `${line}\n`, 'utf8')
    const trimmed = trimRestartHistory(target)
    return { ok: true, path: target, error: null, entries: trimmed.entries, dropped: trimmed.dropped }
  } catch (error) {
    return {
      ok: false,
      path: target,
      error: String(error && error.message ? error.message : error),
      entries: 0,
      dropped: 0,
    }
  }
}

/**
 * Read the history (oldest line first).
 *
 * NEVER THROWS: an unreadable history is an empty history. A HALF-WRITTEN LINE
 * IS NOT FATAL: it is skipped and the rest is kept — a history that throws
 * everything away because of one torn line would be worse than one line lost.
 *
 * @param {string} stateDir
 * @returns {object[]}
 */
export function readRestartHistory(stateDir) {
  const dir = typeof stateDir === 'string' ? stateDir.trim() : ''
  if (dir === '') return []
  let text = ''
  try {
    text = fs.readFileSync(path.join(dir, RESTART_HISTORY_FILE), 'utf8')
  } catch {
    return []
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
  const out = []
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    try {
      const parsed = JSON.parse(trimmed)
      if (isObject(parsed)) out.push(parsed)
    } catch {
      // a torn line: skipped, the rest of the history survives
    }
  }
  return out
}

/**
 * Write the verdict into the state directory (atomically: a temporary file
 * plus a rename, so a half-written record can never be read).
 *
 * AND LEAVE A HISTORY (2026-12-07, task t41): every write appends ONE line to
 * `restart-history.jsonl`. The verdict file keeps its name, its place and its
 * shape — it is still one record, overwritten in place — and the history is
 * the second file that makes "was this really a restart?" answerable later.
 *
 * WHY THE HISTORY IS APPENDED EVEN WHEN THE VERDICT ITSELF FAILED: "we tried
 * to write this verdict and it failed" is exactly the kind of thing a history
 * has to keep. The verdict's own fate is decided before, and is returned
 * unchanged.
 *
 * @param {string} stateDir
 * @param {object} verdict
 * @returns {{ ok: boolean, path: string, error: string|null, history: object }}
 */
export function writeRestartVerdict(stateDir, verdict) {
  const dir = typeof stateDir === 'string' ? stateDir.trim() : '';
  if (dir === '') {
    const error = 'writeRestartVerdict requires stateDir'
    return { ok: false, path: '', error, history: { ok: false, path: '', error, entries: 0, dropped: 0 } };
  }
  const target = path.join(dir, RESTART_VERDICT_FILE);
  const record = buildRestartVerdict(verdict)
  let written = { ok: false, path: target, error: null };
  try {
    fs.mkdirSync(dir, { recursive: true })
    const temporary = `${target}.tmp-${randomBytes(6).toString('hex')}`
    fs.writeFileSync(temporary, `${JSON.stringify(record, null, 2)}\n`, 'utf8')
    fs.renameSync(temporary, target)
    written = { ok: true, path: target, error: null }
  } catch (error) {
    written = {
      ok: false,
      path: target,
      error: String(error && error.message ? error.message : error),
    }
  }
  const history = appendRestartHistory(dir, record)
  return { ...written, history }
}

/**
 * Read the verdict of the last restart. Never throws: an unreadable or
 * corrupt record is reported as `null` (there is nothing to show).
 *
 * @param {string} stateDir
 * @returns {object|null}
 */
export function readRestartVerdict(stateDir) {
  const dir = typeof stateDir === 'string' ? stateDir.trim() : '';
  if (dir === '') return null;
  try {
    let text = fs.readFileSync(path.join(dir, RESTART_VERDICT_FILE), 'utf8')
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
    const parsed = JSON.parse(text)
    if (!isObject(parsed)) return null
    // READ PATH: keep the recorded result, even for an OLD false-success
    // record. Rewriting history on read would erase the diagnostic the history
    // exists to keep; only NEW writes go through the guard.
    return normalizeRestartVerdict(parsed)
  } catch {
    return null
  }
}

/**
 * Remove the verdict (used when a fresh restart cycle starts).
 *
 * @param {string} stateDir
 * @returns {boolean} whether a record was removed
 */
export function clearRestartVerdict(stateDir) {
  const dir = typeof stateDir === 'string' ? stateDir.trim() : '';
  if (dir === '') return false;
  try {
    fs.rmSync(path.join(dir, RESTART_VERDICT_FILE), { force: true })
    return true
  } catch {
    return false
  }
}

/**
 * The compact shape of the verdict that the health route and the status tool
 * report. It is deliberately flat: a UI (or a human with `curl`) has to read
 * it without knowing the internals.
 *
 * @param {object|null} verdict
 * @returns {object|null}
 */
export function summarizeRestartVerdict(verdict) {
  if (!isObject(verdict)) return null
  // Report what the record says — reading an old record must not rewrite its
  // result (the write guard belongs to the write path, not to the reader).
  const record = normalizeRestartVerdict(verdict)
  const failed = record.checks.filter((check) => !check.ok).map((check) => check.name)
  return {
    result: record.result,
    mode: record.mode,
    generation: record.generation,
    requestedAt: record.requestedAt,
    startedAt: record.startedAt,
    verifiedAt: record.verifiedAt,
    durationMs: record.durationMs,
    bootId: record.bootId,
    previousBootId: record.previousBootId,
    snapshot: record.snapshot,
    checks: record.checks,
    failedChecks: failed,
    reason: record.reason,
    // THE COMPARISON'S OUTCOME travels with the verdict (2026-11-07): a restart
    // that found the profile already copied records `skipped: 'unchanged'` and
    // the directory it reused, so the settings page can say so instead of
    // leaving "why is there no new backup?" unanswered.
    skipped: record.skipped,
    backupDir: record.backupDir,
    // THE REASON THE COPY WAS TAKEN (2026-11-07), read back with the rest.
    compareReason: record.compareReason,
    compareDifferences: Array.isArray(record.compareDifferences) ? record.compareDifferences : [],
    // THE BRANCH TRAIL, handed on unchanged (task t39): a reader that got the
    // verdict must be able to answer "which way did this restart go".
    branch: record.branch ?? null,
    branchReason: record.branchReason ?? null,
    branchGeneration: record.branchGeneration ?? null,
    branchTrail: Array.isArray(record.branchTrail) ? record.branchTrail : [],
    branchWarning: record.branchWarning ?? null,
    executionEntered: record.executionEntered === true,
    settledBy: record.settledBy ?? null,
    updatedAt: record.updatedAt,
  }
}
