/**
 * dsh-autorestart — THE LEDGER OF WHAT THE APPLY TOOL DID (2026-12-13, step 4).
 *
 * WHY A LEDGER
 *
 * The answer of one call says what THAT call did. The questions that come
 * afterwards are different ones:
 *
 *   - "what did the last apply do?"      → `last-apply.json`
 *   - "what did the applies of this day do?" → `apply-history.jsonl`
 *   - "is this record still about the running instance?" → `bootId` + `pluginUid`
 *
 * The last one is the reason the record carries TWO generations: the boot id
 * says WHICH PROCESS wrote it, and the plugin uid says WHICH INSTANCE of this
 * plugin wrote it. A record whose uid does not match the running instance
 * describes an instance that is gone - it is a STALE SNAPSHOT, and a reader
 * that does not notice will read somebody else's conclusion as its own.
 *
 * THE TWO FILES
 *
 *   - `last-apply.json`  - THE LAST CONCLUSION, written atomically (a
 *     temporary file and a rename), so a reader never sees half of it.
 *   - `apply-history.jsonl` - ONE LINE PER CALL, appended. The file is capped:
 *     when it grows past the limit it is rewritten with its last lines, so it
 *     cannot eat the disk of a long-running host.
 *
 * ESM only, Node builtins only. No DSH / npm imports.
 */

import fs from 'node:fs';
import path from 'node:path';

/** THE LAST CONCLUSION, inside the state directory. */
export const LAST_APPLY_FILE = 'last-apply.json';

/** THE HISTORY, inside the state directory. */
export const APPLY_HISTORY_FILE = 'apply-history.jsonl';

/** HOW BIG THE HISTORY MAY GET before it is trimmed. */
export const HISTORY_MAX_BYTES = 512 * 1024;

/** HOW MANY LINES THE HISTORY KEEPS when it is trimmed. */
export const HISTORY_KEEP_LINES = 200;

/**
 * @param {unknown} value
 * @returns {string}
 */
function errorText(value) {
  if (value && typeof value.message === 'string' && value.message) return value.message;
  return String(value);
}

/**
 * THE UID OF A RECORD - OR NULL, WHEN THERE IS NONE.
 *
 * `Number(null)` is 0, and 0 is a perfectly good uid - so a record that does
 * NOT carry a uid must not be read as "the uid is 0". A missing uid is null.
 *
 * @param {unknown} value
 * @returns {number|null}
 */
function uidOf(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

/**
 * THE PATH OF THE LAST CONCLUSION.
 *
 * @param {string} stateDir
 * @returns {string}
 */
export function lastApplyPath(stateDir) {
  return path.join(String(stateDir ?? ''), LAST_APPLY_FILE);
}

/**
 * THE PATH OF THE HISTORY.
 *
 * @param {string} stateDir
 * @returns {string}
 */
export function applyHistoryPath(stateDir) {
  return path.join(String(stateDir ?? ''), APPLY_HISTORY_FILE);
}

/**
 * THE SHAPE OF A LEDGER RECORD.
 *
 * The fields are the ones the contract names (`at`, `action`, `did`, `reason`,
 * `target`, `replaced`, `pending`, `manifestChanged`, `kind`, `bootId`,
 * `pluginUid`, `loaderEntries`) plus `status`, which says whether the call
 * ended the way it usually does (`ok`) or whether the QUEUE gave up
 * (`nested-timeout`) - the difference between "the reload failed" and "the
 * reload never got its turn".
 *
 * @param {object} input
 * @returns {object}
 */
export function normalizeLedgerRecord(input = {}) {
  const record = input !== null && typeof input === 'object' ? input : {};
  const list = (value) => (Array.isArray(value) ? value.filter((item) => item !== undefined && item !== null) : []);
  return {
    at: Number.isFinite(Number(record.at)) ? Number(record.at) : Date.now(),
    action: typeof record.action === 'string' ? record.action : '',
    did: typeof record.did === 'string' ? record.did : '',
    reason: typeof record.reason === 'string' ? record.reason : '',
    target: typeof record.target === 'string' ? record.target : '',
    replaced: list(record.replaced),
    pending: list(record.pending),
    manifestChanged: list(record.manifestChanged),
    kind: typeof record.kind === 'string' && record.kind !== '' ? record.kind : 'code',
    bootId: typeof record.bootId === 'string' ? record.bootId : '',
    pluginUid: uidOf(record.pluginUid),
    loaderEntries: list(record.loaderEntries),
    status: typeof record.status === 'string' && record.status !== '' ? record.status : 'ok',
    // WHY THE CALL DIED, IN THE PLUGIN'S OWN WORDS (2026-12-13, t15 — review
    // t14 F-A). A call that answers "failed" because something THREW has an
    // error text that is the whole diagnosis; keeping it only in the answer
    // means the record of the next call overwrites it and the case can never be
    // looked at again. Empty for every call that did not throw - the field is
    // there for the exception, not for a general log.
    error: typeof record.error === 'string' ? record.error : '',
  };
}

/**
 * WRITE THE LEDGER.
 *
 * The last conclusion is written atomically; the history is appended. A ledger
 * that cannot be written is NOT a reason to fail the call that was made - the
 * call already happened, so the answer is the answer. The failure is reported
 * instead of being swallowed.
 *
 * @param {{ stateDir?: string, record?: object, now?: number }} [input]
 * @returns {{ ok: boolean, lastPath: string|null, historyPath: string|null, error: string|null }}
 */
export function writeApplyLedger(input = {}) {
  const stateDir = typeof input.stateDir === 'string' ? input.stateDir.trim() : '';
  if (stateDir === '') {
    return { ok: false, lastPath: null, historyPath: null, error: 'the apply ledger needs a state directory' };
  }
  const record = normalizeLedgerRecord(input.record);
  const lastPath = lastApplyPath(stateDir);
  const historyPath = applyHistoryPath(stateDir);
  try {
    fs.mkdirSync(stateDir, { recursive: true });
    // THE LAST CONCLUSION: a temporary file and a rename, so a reader never
    // sees half a record.
    const temporary = lastPath + '.tmp';
    fs.writeFileSync(temporary, JSON.stringify(record, null, 2) + '\n', 'utf8');
    fs.renameSync(temporary, lastPath);
    // THE HISTORY: one line per call.
    fs.appendFileSync(historyPath, JSON.stringify(record) + '\n', 'utf8');
    trimHistory(historyPath);
    return { ok: true, lastPath, historyPath, error: null };
  } catch (error) {
    return { ok: false, lastPath, historyPath, error: 'could not write the apply ledger: ' + errorText(error) };
  }
}

/**
 * THE HISTORY DOES NOT GROW FOR EVER.
 *
 * @param {string} file
 * @returns {void}
 */
function trimHistory(file) {
  try {
    const stat = fs.statSync(file);
    if (!stat || stat.size <= HISTORY_MAX_BYTES) return;
    const raw = fs.readFileSync(file, 'utf8');
    const lines = raw.split('\n').filter((line) => line.trim() !== '');
    const kept = lines.slice(Math.max(0, lines.length - HISTORY_KEEP_LINES));
    const temporary = file + '.tmp';
    fs.writeFileSync(temporary, kept.join('\n') + '\n', 'utf8');
    fs.renameSync(temporary, file);
  } catch {
    // A history that cannot be trimmed is still a history: it is written, and
    // the next call tries again.
  }
}

/**
 * READ THE LAST CONCLUSION.
 *
 * @param {string} stateDir
 * @returns {{ ok: boolean, record: object|null, error: string|null }}
 */
export function readLastApply(stateDir) {
  const file = lastApplyPath(stateDir);
  try {
    if (!fs.existsSync(file)) return { ok: true, record: null, error: null };
    const raw = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object') {
      return { ok: false, record: null, error: 'the last conclusion is not an object' };
    }
    return { ok: true, record: normalizeLedgerRecord(parsed), error: null };
  } catch (error) {
    return { ok: false, record: null, error: errorText(error) };
  }
}

/**
 * READ THE HISTORY.
 *
 * @param {string} stateDir
 * @returns {{ ok: boolean, records: object[], error: string|null }}
 */
export function readApplyHistory(stateDir) {
  const file = applyHistoryPath(stateDir);
  try {
    if (!fs.existsSync(file)) return { ok: true, records: [], error: null };
    const raw = fs.readFileSync(file, 'utf8');
    const records = [];
    for (const line of raw.split('\n')) {
      if (line.trim() === '') continue;
      try {
        const parsed = JSON.parse(line);
        if (parsed !== null && typeof parsed === 'object') records.push(normalizeLedgerRecord(parsed));
      } catch {
        // A half-written line is skipped: the history is a convenience, and one
        // broken line must not hide the others.
      }
    }
    return { ok: true, records, error: null };
  } catch (error) {
    return { ok: false, records: [], error: errorText(error) };
  }
}

/**
 * IS THE RECORD ABOUT THE RUNNING INSTANCE?
 *
 * A record whose plugin uid is not the running instance's uid was written by
 * an instance that is gone: it is a STALE SNAPSHOT. The boot id is the second
 * half of the answer - a record of another boot is stale as well.
 *
 * @param {object|null} record the record that was read
 * @param {{ pluginUid?: number|null, bootId?: string|null }} current the running instance
 * @returns {{ stale: boolean, reason: string }}
 */
export function staleSnapshotOf(record, current = {}) {
  if (record === null || record === undefined || typeof record !== 'object') {
    return { stale: false, reason: 'no-record' };
  }
  const currentUid = uidOf(current.pluginUid);
  const recordUid = uidOf(record.pluginUid);
  if (currentUid !== null && recordUid !== null && currentUid !== recordUid) {
    return { stale: true, reason: 'plugin-uid' };
  }
  const currentBoot = typeof current.bootId === 'string' ? current.bootId : '';
  const recordBoot = typeof record.bootId === 'string' ? record.bootId : '';
  if (currentBoot !== '' && recordBoot !== '' && currentBoot !== recordBoot) {
    return { stale: true, reason: 'boot-id' };
  }
  return { stale: false, reason: '' };
}
