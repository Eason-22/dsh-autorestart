/**
 * dsh-autorestart — durable checkpoint store.
 *
 * Keeps one small JSON document in the DSH home directory that describes what
 * the host was doing when it stopped: the current boot identity, the restart
 * generation, and one entry per agent session that may need to be resumed.
 *
 * Design rules:
 *  - never throw while *reading*: a missing, unreadable or corrupt state file
 *    is reported and replaced by `createEmptyState()`.
 *  - never leave a half-written file: writes go to `<file>.tmp-<rand>` in the
 *    same directory and are then atomically renamed over the target.
 *  - every mutating helper below mutates `state` in place **and** returns it,
 *    so callers may treat the helpers as expressions.
 *
 * Goal records come in TWO shapes on purpose:
 *  - `state.disarmedGoals[sessionId] = { goalId, disarmedAt, resumedAt }` is the
 *    current shape: this plugin called `ctx.goals.disarm(agent)` before a
 *    restart, which keeps the durable goal `active` and can be re-armed with
 *    `ctx.goals.resume(...)` after the boot.
 *  - `state.parkedGoals[sessionId] = { goalId, parkedAt, resumedAt }` is the
 *    LEGACY shape written by the previous pause-based build. It is still read
 *    (and can still be cleared) so a goal that build paused is resumed once
 *    instead of being stranded in `paused` where only a human could undo it.
 *
 * ESM only, Node builtins only. No DSH / npm imports (profile-installed
 * bundles may not resolve them).
 */
/**
 * Coerce a recorded fact into the documented shape, or null when it is not one.
 *
 * @param {unknown} raw
 * @returns {{ dir: string, at: number, source: string }|null}
 */
function normalizeProfileDirFact(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const dir = typeof raw.dir === 'string' ? raw.dir.trim() : '';
  if (dir === '') return null;
  const at = Number.isFinite(raw.at) ? Math.trunc(raw.at) : 0;
  const source = typeof raw.source === 'string' && raw.source.trim() !== '' ? raw.source.trim() : 'unknown';
  return { dir, at, source };
}

/**
 * The fact about the profile directory this host booted with.
 *
 * @param {{ dir?: string, source?: string }|null} resolved
 * @param {number} [now]
 * @returns {{ dir: string, at: number, source: string }|null}
 */
function profileDirFact(resolved, now = Date.now()) {
  if (!resolved || typeof resolved !== 'object') return null;
  const dir = typeof resolved.dir === 'string' ? resolved.dir.trim() : '';
  if (dir === '') return null;
  const source = typeof resolved.source === 'string' && resolved.source.trim() !== '' ? resolved.source.trim() : 'unknown';
  return { dir, at: now, source };
}
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { PHASES, PENDING_SOURCES, bootPlan, selectRecoverableSessions, shouldStayQuiet } from './lifecycle.js';
import { RESTART_PHASES } from './restart-phase.js';
import { rootSessionIdOf, SUBAGENT_ORIGIN } from './identity.js';
import { pauseIntentInScope } from './pause-ledger.js'
// The shutdown intent's "may this be restored in this boot?" rule lives with the
// host-session identity it depends on; re-exported here so callers of the
// checkpoint module find it next to armSleep/clearSleep.
export { isRestorableSleepIntent } from './host-session.js'

/** Current on-disk schema version. */
export const STATE_VERSION = 1;

/**
 * Schema version of a RESTORABLE shutdown intent (`state.sleep`).
 *
 *   version 2  current shape, written by `armSleep`:
 *              `{ version: 2, armed: true, armedAt, countdownSeconds, hostSession }`.
 *              It is bound to the system boot it was armed in and is the ONLY
 *              version `isRestorableSleepIntent` can ever accept.
 *   version 1  the ISOLATED shape of an old, unversioned record (1.2.6 and
 *              earlier): `{ version: 1, armed: true, armedAt, countdownSeconds,
 *              hostSession: null }`. Kept readable only so the boot can
 *              recognise it, report `legacy-version` and clear it — never armed.
 */
export const SLEEP_INTENT_VERSION = 2;

/** The fields a persisted sleep intent may carry; anything else is dropped. */
const SLEEP_INTENT_KEYS = new Set(['version', 'armed', 'armedAt', 'countdownSeconds', 'hostSession']);

/**
 * A non-empty string (trimmed) or null: the one way a host session id is
 * stored. Anything that is not a string, or is blank, is "unknown" — never a
 * made-up value.
 *
 * @param {unknown} value
 * @returns {string|null}
 */
function nonEmptyTrimmedString(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

/** Hard cap on `entry.reasons` so the checkpoint cannot grow without bound. */
export const ENTRY_REASONS_LIMIT = 16;

/** Hard cap on `restart.requesters` (one entry per requesting session). */
export const REQUESTERS_LIMIT = 16;

/** Hard cap on the disarmed-goal records kept in the checkpoint. */
export const DISARMED_GOALS_LIMIT = 64;

/** Hard cap on the legacy (pause-based) parked-goal records. */
export const PARKED_GOALS_LIMIT = 64;

/**
 * HOW LONG A BLOCKING SESSION MAY BE SILENT BEFORE IT IS CALLED STALLED.
 *
 * FIFTEEN MINUTES, and not less, for three reasons:
 *
 *  1. A turn is not instantaneous. A long tool call (a build, a test run, a
 *     network fetch) can take minutes without producing a session event, so a
 *     shorter threshold would call a WORKING session stuck.
 *  2. The host pulses `agent/status` every few seconds per session. That
 *     heartbeat is NOT work: if it counted as activity, a session that hung
 *     would look fresh for ever and the marker would never appear.
 *  3. Below a quarter of an hour nobody acts on it anyway. The marker is
 *     there to tell "it has been quiet for a long time" apart from "it is
 *     working", so that a human can decide whether to stop it.
 *
 * It is a CONSTANT and not a configuration: it says what the word
 * "stalled" means, and a word whose meaning changes with a setting is not a
 * word.
 */
export const STALLED_THRESHOLD_MS = 900000

/**
 * THE REASONS A GOAL WAS DISARMED FOR A RESTART.
 *
 * A record that carries one of them says WHO took the goal away. That is an
 * OWNERSHIP fact, and it does not move: the timestamp of the record says WHEN
 * the disarm happened, and the timestamp of the restart request says when the
 * LAST requester asked for it — a field that is rewritten by every requester
 * that comes later and by `defer_seconds` (which pushes it into the future).
 *
 * So a record that belongs to a restart is recognised by its reason, never by
 * its timestamp: the disarm that happened FIRST must not be thrown away as
 * "history" because a second requester moved the request forward (bug,
 * 2026-11-12: the goal was never given back after the restart).
 */
export const RESTART_DISARM_REASONS = new Set(['restart-queued', 'restart-blocking']);

/**
 * HOW LONG AN OLD RECORD MAY STILL BE CLAIMED.
 *
 * The upper bound applies to EVERY record — a record that names a restart is
 * bound by it too (bug, 2026-11-12: a record from nine days ago was adopted
 * at a boot and woke a session that had been asleep for a week). It asks HOW
 * LONG AGO the disarm happened, not WHICH restart it was: the ownership
 * decides that, the age only says that the disarm is history now.
 *
 * The bound also keeps a never-resumed record from being adopted for ever: the
 * records that were never resumed are never pruned, so without it a record
 * from years ago would come back on every single boot.
 */
export const DISARMED_RECORD_MAX_AGE_MS = 24 * 60 * 60 * 1000;

const RESTART_KEYS = new Set([
  'generation',
  'requestedAt',
  'reason',
  'bySessionId',
  'resume',
  'attempt',
  'softWarned',
  'failedAttempts',
  'notBefore',
  'requesters',
  'parkGoals',
  // THIS RESTART MUST NOT TAKE A SNAPSHOT (user decision, 2026-11-02).
  // The request that follows a manual rollback is exactly a restart of a state
  // that was JUST restored from a copy: snapshotting it again would push an
  // identical duplicate into the list (and squeeze the older, still useful
  // copies out of it). The undo copy of the rollback is the rollback point
  // already, so this restart carries the fact "no copy for me" on the request
  // itself — a flag, not an inference from the reason text.
  'skipBackup',
  // THE SNAPSHOT THIS REQUEST ALREADY TOOK. It lives on the request, so it is
  // dropped by itself when the request is withdrawn or carried out (the request
  // object is replaced / removed), and it survives a deferral — which is the whole
  // point: a 205 MB copy must not be repeated because a conversation interrupted
  // the restart (user report, 2026-10-30).
  'snapshot',
]);

const ENTRY_KEYS = new Set([
  'sessionId',
  'updatedAt',
  'running',
  'runningSince',
  // WHEN THIS SESSION DID SOMETHING LAST (see STALLED_THRESHOLD_MS): the
  // durable record of the last WORK event observed for this session. It is
  // null when no such event was ever seen -- never a made-up time.
  'lastEventAt',
  'interrupted',
  'interruptedAt',
  'pendingResume',
  'pendingSince',
  'pendingSource',
  'reasons',
  'goal',
  'resumeAttempts',
  // THE ZOMBIE COUNTER (t56, F1): how many boots the host has refused this
  // session as "not found". Without it in the whitelist every read threw the
  // counter away and the third refusal (ZOMBIE_PENDING_ATTEMPTS) never came.
  'resumeGoneAttempts',
  'lastResumeAt',
  'lastResumeError',
  'lastRecoveryAction',
  'lastRecoveryDetail',
  // THE GOAL ADOPTION GAVE BACK IS PAUSED BECAUSE OF *OUR* TEAM PAUSE (t54, H6):
  // written by adoptDisarmedGoals; recoverSession reads it so its own quiet gate
  // does not undo the adoption, and resumes the paused goal through the host.
  'goalPausedByUs',
  'handoff',
  'contextOverflow',
]);

const GOAL_KEYS = new Set(['goalId', 'goalRevision', 'phase', 'updatedAt']);

/** Record written when a session was handed off to a fresh session. */
const HANDOFF_KEYS = new Set(['handedOffTo', 'handoffAt', 'carriedChars']);

/** Record written when the context-overflow guard decided a session is over the limit. */
const CONTEXT_OVERFLOW_KEYS = new Set(['over', 'inputTokens', 'contextWindow', 'detail', 'detectedAt']);

/** LEGACY record shape written by the pause-based build. */
const PARKED_GOAL_KEYS = new Set(['goalId', 'parkedAt', 'resumedAt']);

/**
 * Current record shape: written after a successful `ctx.goals.disarm()`.
 *
 * `reason` says WHY the goal was taken away ("restart-queued" when the pending
 * restart did it). The write side has been writing it since 2026-11-02, and a
 * whitelist that refused it silently threw the answer away on the next boot —
 * the record existed but could not be read. A field the plugin really writes
 * belongs in the shape it is normalized against.
 *
 * `cycle` and `goalRevision` say WHICH restart cycle took the goal away and
 * WHICH revision of the goal it was at that moment (bug, 2026-11-12). They are
 * what makes the record an OWNERSHIP record instead of a timestamp: `reason` is
 * what tells the boot "this goal was taken by the restart that is now pending"
 * (the timestamps only decide for the records of the previous build, which have
 * no reason at all), and `goalRevision` is what tells it that the goal was
 * armed again afterwards.
 *
 * `tookBackAt` says that the USER armed the goal again while the restart was
 * waiting. It is the one fact that separates "the plugin gave this goal back"
 * (`resumedAt`) from "the user took it back" (`tookBackAt`) — and only the
 * second one means the goal must not be disarmed again.
 */
const DISARMED_GOAL_KEYS = new Set([
  'goalId',
  'disarmedAt',
  'resumedAt',
  'reason',
  'cycle',
  'goalRevision',
  'tookBackAt',
  'tookBackCycle',
]);

/** How long a restart request may still claim its requesters (same scale as the recovery age bound). */
export const RESTART_REQUESTER_KEEP_MS = 60 * 60 * 1000;

/** HOW LONG A RECOVERED SESSION'S ENTRY IS PROTECTED FROM HOUSEKEEPING (t52, M5). */
export const RECOVERY_ENTRY_KEEP_MS = 24 * 60 * 60 * 1000;

/**
 * THE EVIDENCE THAT OUR OWN TEAM PAUSE PAUSED A GOAL (t55, H8).
 *
 * Written by the adoption of THIS boot and re-checked right before the recovery
 * resumes the paused goal: { teamId, generation, at, goalId, goalRevision }.
 * `null` when the shape is not evidence.
 */
export function normalizePauseClaim(raw) {
  if (!isObject(raw)) return null
  if (typeof raw.teamId !== 'string' || raw.teamId === '') return null
  if (typeof raw.goalId !== 'string' || raw.goalId === '') return null
  if (!isFiniteNumber(raw.at)) return null
  return {
    teamId: raw.teamId,
    generation: isFiniteNumber(raw.generation) ? raw.generation : null,
    at: raw.at,
    goalId: raw.goalId,
    goalRevision: isFiniteNumber(raw.goalRevision) ? raw.goalRevision : null,
  }
}

/** The pause claim an entry carries, or null. A bare `true` is not evidence. */
export function pauseClaimOf(entry) {
  if (!isObject(entry)) return null
  return normalizePauseClaim(entry.goalPausedByUs)
}

/**
 * IS THE CLAIM STILL TRUE RIGHT NOW? (t55, H8)
 *
 * Re-asks the ledger — as this boot reads it (ourPauseIntents of the current
 * generation) — whether the same team is still one of OUR pause intents in scope
 * and still attributes the same goal. A claim left over from an earlier boot,
 * whose ledger entry is gone or out of scope, fails here.
 */
export function pauseClaimStillValid(claim, pausedTeams, sessionId, liveGoal, recordedGoal, { currentGeneration = null } = {}) {
  const evidence = normalizePauseClaim(claim)
  if (evidence === null) return false
  try {
    const own = ownTeamPauseOf(pausedTeams, sessionId, liveGoal, recordedGoal, evidence.goalId, { currentGeneration })
    return own !== null && String(own.teamId) === String(evidence.teamId)
  } catch {
    return false
  }
}

/**
 * HOW MANY SESSION RECORDS THE RECOVERY LEDGER KEEPS (t53, M7).
 *
 * The ledger is written on every recovery note and used to grow without bound.
 * It is housekeeping, not history: the newest records win (by `at`), the rest
 * are dropped. 200 is far more than one boot ever notes (the batch cap is a
 * handful of sessions) and small enough to stay a small object.
 */
export const RECOVERY_LEDGER_LIMIT = 200;

/**
 * HOW LONG A RECOVERY RECORD IS KEPT (t54, M7′): the ledger is also trimmed by
 * AGE, not only by count — a quiet week must not leave a hundred stale lines,
 * and an entry recovered days ago no longer keeps a session entry alive.
 */
export const RECOVERY_LEDGER_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

const TOP_LEVEL_KEYS = new Set([
  'version',
  'bootId',
  'bootPid',
  'bootStartedAt',
  'generation',
  'phase',
  'restartPhase',
  'restart',
  // WHEN THE PENDING RESTART CYCLE STARTED (bug, 2026-11-12).
  //
  // It is a fact about the STATE, not about the request record: the request
  // record is replaced by every requester that comes later, and its shape is
  // asserted field by field. The cycle start is the moment the FIRST requester
  // of this cycle asked for it, and the requesters that follow inherit it.
  'restartCycleStartedAt',
  // THE CYCLE THAT THE LAST PERSISTED STATE STILL CARRIED (2026-12-13, t23 /
  // review t19-F1). See `rememberRestartHandover`: it is the only thing that
  // lets the boot name the request after the cycle itself is gone.
  'restartHandover',
  // THE HANDOVER AS IT WAS WHEN THIS BOOT STARTED (2026-12-13, t26 / F2).
  //
  // The guard in `markIdle` may not depend on a record that the SAME boot is
  // allowed to clear: the first run of it did, the boot's own settle cleared the
  // handover, and the entries of the very sessions the restart had woken were
  // deleted again. This is the snapshot, taken before anything can settle.
  'bootHandover',
  // THE BOOT-TIME REPORTS (t55, LA): written every boot; a whitelist that lacks
  // them threw them away on read and flagged a repair. bootWake = which sessions
  // the boot chose to wake (the rule + candidates); bootHygiene = the backup
  // sweep that ran at boot.
  'bootWake',
  'bootHygiene',
  // THE ADOPTIONS THAT WERE REFUSED, and why (t19-F2). A silent refusal is a
  // goal nobody can explain six hours later.
  'adoptionSkipped',
  'sessions',
  'parkedGoals',
  'disarmedGoals',
  // THE RECOVERY LEDGER (t47): what the recovery did for each session, kept
  // OUTSIDE the session entries so a delete/recreate cannot erase the evidence.
  'recoveryLedger',
  // WHICH PAUSED-TEAM CAPTAINS THIS BOOT ALREADY SETTLED (2026-12-30, T4-F2):
  // keyed by sessionId, with the signature of the pause (teamId + pausedAt +
  // generation) and the terminal recovery action. Kept OUTSIDE the entry so a
  // rejection / a later idle cleanup cannot put the same pause back in the
  // queue on every boot. A new confirmed pause of the same team has a new
  // signature and wakes the captain again.
  'pausedTeamWakes',
  'seenFeatureVersions',
  // WHAT THE PROCESS STILL OWES (2026-12-13, restart cycle, step 3; moved to
  // the top level by review F2): the ledger of the things that need a NEW
  // PROCESS.
  //
  // IT IS NOT ON THE CYCLE. The old place was `state.restart.needsProcess`,
  // and a cycle that had not been opened yet had nowhere to write the debt -
  // so a DRIFT (which by design never queues a restart) could never be
  // recorded, and `continuum_status.processNeeds` was empty for ever. The
  // debt belongs to the PROCESS, and the process exists with or without a
  // cycle.
  'needsProcess',
  'onboarding',
  'sleep',
  // The seed of the FIRST safe copy: what happened when a new host process
  // looked for a known-good backup and found none (user decision, 2026-10-30).
  'firstInstallBackup',
  // THE BOOT-TIME REPORTS (user decision, 2026-11-02). The Host writes both and
  // the next boot has to be able to read them back: the sweep of leftover
  // watcher scripts, and the state of the restart gate. A whitelist that refused
  // them threw the answer away on the very next boot — the record existed, but
  // could not be read.
  'watcherHygiene',
  'restartGate',
  'updatedAt',
  'profileDir',
]);

/** @param {unknown} value */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * The session ids that must never become a key of a session-keyed map.
 *
 * `__proto__` is the dangerous one: `Object.prototype` carries an ACCESSOR
 * under that name, so a bare read of `sessions['__proto__']` hands out
 * `Object.prototype` ITSELF (and every field written on it would land in the
 * prototype of the whole process), and a plain assignment to that key runs
 * the inherited setter, which rewrites the prototype of the map instead of
 * storing the entry. `constructor` and `prototype` are inherited data
 * properties, so a bare read of them hands out the `Object` constructor.
 */
const FORBIDDEN_SESSION_IDS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Is this session id one that must never touch a session-keyed map?
 *
 * @param {unknown} sessionId
 * @returns {boolean}
 */
export function isForbiddenSessionId(sessionId) {
  return typeof sessionId === 'string' && FORBIDDEN_SESSION_IDS.has(sessionId);
}

/**
 * The OWN entry of a session, or undefined.
 *
 * ONLY own properties are read. A bare `sessions[id]` would hand out the
 * inherited `Object.prototype` for the id `__proto__`, and the caller would
 * then write its fields onto the prototype of the whole process.
 *
 * @param {unknown} sessions
 * @param {unknown} sessionId
 * @returns {object|undefined}
 */
function ownSessionEntry(sessions, sessionId) {
  if (!isObject(sessions)) return undefined;
  const key = String(sessionId);
  if (!Object.prototype.hasOwnProperty.call(sessions, key)) return undefined;
  const entry = sessions[key];
  return isObject(entry) ? entry : undefined;
}

/**
 * Store an entry as an OWN property of a session-keyed map.
 *
 * `Object.defineProperty` is used on purpose: a plain assignment to the key
 * `__proto__` runs the inherited setter and rewrites the prototype of the map
 * instead of storing the entry.
 *
 * @param {object} sessions
 * @param {unknown} sessionId
 * @param {object} entry
 * @returns {object} the entry
 */
function setSessionEntry(sessions, sessionId, entry) {
  Object.defineProperty(sessions, String(sessionId), {
    value: entry,
    writable: true,
    enumerable: true,
    configurable: true,
  });
  return entry;
}

/**
 * Make a session-keyed map safe against a BARE read of `__proto__`.
 *
 * The map keeps its own prototype (`Object.getPrototypeOf(map)` stays
 * `Object.prototype`), but the inherited accessor is shadowed by an own,
 * NON-ENUMERABLE property: a bare `map['__proto__']` answers `undefined`
 * instead of `Object.prototype`. The shadow is invisible to `Object.keys`,
 * to `JSON.stringify` and to the deep comparison of a state document, so the
 * shape of the state file does not change.
 *
 * @param {object} sessions
 * @returns {object} the same map
 */
function hardenSessionMap(sessions) {
  if (!isObject(sessions)) return sessions;
  for (const key of FORBIDDEN_SESSION_IDS) {
    if (Object.prototype.hasOwnProperty.call(sessions, key)) continue;
    Object.defineProperty(sessions, key, {
      value: undefined,
      writable: true,
      enumerable: false,
      configurable: true,
    });
  }
  return sessions;
}

/**
 * The OWN entry of a session in the state, or null.
 *
 * The one place the rest of the plugin asks the state for a session: it never
 * reads an inherited property, so a session id can never reach the prototype
 * of the map (and with it the prototype of the whole process).
 *
 * @param {unknown} state
 * @param {unknown} sessionId
 * @returns {object|null}
 */
export function sessionEntry(state, sessionId) {
  if (!isObject(state) || !isObject(state.sessions)) return null;
  const entry = ownSessionEntry(state.sessions, String(sessionId));
  return entry === undefined ? null : entry;
}

/** @param {unknown} value */
function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

/** @param {unknown} value @param {string} fallback */
function strOr(value, fallback = null) {
  return typeof value === 'string' ? value : fallback;
}

/** @param {unknown} value */
function nullableString(value) {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/** @param {unknown} value */
function nullableNumber(value) {
  return isFiniteNumber(value) ? value : null;
}

/**
 * @param {string} sessionId
 * @param {number} now
 * @returns {object} a fresh entry with the documented default shape
 */
function defaultEntry(sessionId, now = Date.now()) {
  // NOTE: there is NO `lastEventAt` here on purpose. The entry shape is a
  // CONTRACT (a test pins its key set), and a session that never did anything
  // has no activity to report. The field is created by the first real work
  // event (see `noteSessionEvent` and the mark* helpers), and a reader that
  // does not find it treats it as UNKNOWN -- not as a made-up time.
  return {
    sessionId,
    updatedAt: now,
    running: false,
    runningSince: null,
    interrupted: false,
    interruptedAt: null,
    pendingResume: false,
    pendingSince: null,
    reasons: [],
    goal: null,
    resumeAttempts: 0,
    lastResumeAt: null,
    lastResumeError: null,
    lastRecoveryAction: null,
    lastRecoveryDetail: null,
  };
}

/**
 * @param {number} [now]
 * @returns {object} an empty, valid state document
 */
export function createEmptyState(now = Date.now()) {
  return {
    version: STATE_VERSION,
    bootId: null,
    bootPid: null,
    bootStartedAt: null,
    generation: 0,
    phase: 'idle',
    // WHICH STAGE THE RESTART IS IN (see lib/restart-phase.js): null when no
    // restart is under way, otherwise `{ phase, startedAt, at, progress }`.
    // It lives in the checkpoint (not in memory) so the interface can read it
    // out of the state route from the very first moment after the click.
    restartPhase: null,
    restart: null,
    sessions: hardenSessionMap({}),
    seenFeatureVersions: {},
    onboarding: null,
    sleep: null,
    // THE PROFILE DIRECTORY THIS HOST BOOTED WITH (2026-11-03, t72): the
    // arming reads it back when the manifest cannot be parsed any more.
    profileDir: null,
    updatedAt: now,
  };
}

/**
 * Coerce the recorded restart stage into the documented shape.
 *
 * A record that does not describe one of the four stages is dropped: a broken
 * stage must never leave a spinner on screen for ever.
 *
 * @param {unknown} raw
 * @param {number} now
 * @returns {{ record: object|null, changed: boolean }}
 */
function normalizeRestartPhase(raw, now) {
  if (raw == null) return { record: null, changed: false };
  if (!isObject(raw)) return { record: null, changed: true };
  if (!RESTART_PHASES.includes(raw.phase)) return { record: null, changed: true };
  const startedAt = isFiniteNumber(raw.startedAt) ? raw.startedAt : now;
  const at = isFiniteNumber(raw.at) ? raw.at : startedAt;
  let progress = null;
  let changed = !isFiniteNumber(raw.startedAt) || !isFiniteNumber(raw.at);
  if (isObject(raw.progress)) {
    progress = {
      files: isFiniteNumber(raw.progress.files) ? Math.max(0, Math.trunc(raw.progress.files)) : 0,
      bytes: isFiniteNumber(raw.progress.bytes) ? Math.max(0, Math.trunc(raw.progress.bytes)) : 0,
      total: isFiniteNumber(raw.progress.total) ? Math.max(0, Math.trunc(raw.progress.total)) : 0,
      filesTotal: isFiniteNumber(raw.progress.filesTotal) ? Math.max(0, Math.trunc(raw.progress.filesTotal)) : 0,
      at: isFiniteNumber(raw.progress.at) ? raw.progress.at : at,
    };
  } else if (raw.progress != null) {
    changed = true;
  }
  const record = {
    phase: raw.phase,
    startedAt,
    at,
    progress,
    // HOW BIG THE PRE-RESTART BACKUP WAS. It is kept across the stage change on
    // purpose: a hosted profile can be 92 KB and the copy takes ~5 ms, so a page
    // that polls every 2 s would otherwise never learn that a backup happened
    // (user report, 2026-10-29). null = nothing was measured.
    snapshotBytes: isFiniteNumber(raw.snapshotBytes) ? Math.max(0, Math.trunc(raw.snapshotBytes)) : null,
    // WHY the stage is what it is ("deferred: conversation-active", "snapshot
    // done", …). A stage without a reason cannot be diagnosed after the fact —
    // and the hang this fixes was exactly an unexplained leftover stage.
    reason: typeof raw.reason === 'string' && raw.reason !== '' ? raw.reason : null,
    blocked: isFiniteNumber(raw.blocked) ? Math.max(0, Math.trunc(raw.blocked)) : 0,
    // WHAT THIS BACKUP COVERS (2026-11-09). A stage restored from disk must keep
    // it: the overlay reads the scope from here, and a lost field is exactly the
    // bug that made it say 「配置」 while the plugins were in the copy. An older
    // state file has no such key — that is `null` (nobody said), never an error.
    includePlugins: typeof raw.includePlugins === 'boolean' ? raw.includePlugins : null,
  };
  if (raw.includePlugins != null && typeof raw.includePlugins !== 'boolean') changed = true;
  return { record, changed };
}

/**
 * Record the stage the restart is in — the ONE thing the interface reads.
 *
 * Writing it is deliberately cheap and synchronous: it is called the moment the
 * user clicks, before any backup starts, so the first stage is on disk in
 * milliseconds rather than after ten seconds of copying.
 *
 * @param {object} state the checkpoint state (mutated in place)
 * @param {{ phase: string, now?: number, blocked?: number, restartStage?: boolean }} options
 * @returns {object|null} the recorded stage
 */
export function setRestartPhase(state, {
  phase,
  now = Date.now(),
  blocked = 0,
  restartStage = true,
  reason = null,
  // undefined = carry what the record already measured, null = forget it, a
  // number = this is the size of the snapshot this restart already paid for.
  snapshotBytes,
  // WHAT THIS BACKUP COVERS (2026-11-09). undefined = carry what the previous
  // record said; true/false = state it now; null = nobody said anything.
  includePlugins,
} = {}) {
  if (!isObject(state)) return null;
  if (!RESTART_PHASES.includes(phase)) return state.restartPhase ?? null;
  const moment = isFiniteNumber(now) ? now : Date.now();
  const previous = isObject(state.restartPhase) ? state.restartPhase : null;
  // A new restart starts its own clock; a stage change inside the same restart
  // keeps the start time, so "elapsed" is the whole restart and not one stage.
  const sameRestart = restartStage && previous !== null && RESTART_PHASES.includes(previous.phase)
    && !(phase === 'waiting' && previous.phase !== 'waiting');
  const startedAt = sameRestart ? previous.startedAt : moment;
  // THE SIZE OF THE SNAPSHOT, measured once and then CARRIED: the live byte
  // counter while the copy runs, the final size afterwards. A 92 KB profile is
  // copied in ~5 ms, so this number is the only thing a polling interface can
  // still say about a backup that really happened (user report, 2026-10-29).
  const measuredBytes = previous !== null && isFiniteNumber(previous.snapshotBytes)
    ? Math.max(0, Math.trunc(previous.snapshotBytes))
    : (previous !== null && isObject(previous.progress) && isFiniteNumber(previous.progress.bytes)
      ? Math.max(0, Math.trunc(previous.progress.bytes))
      : null);
  const record = {
    phase,
    startedAt,
    at: moment,
    // The progress of a previous stage is meaningless in the next one: the
    // snapshot numbers must not be shown while the host is restarting.
    progress: phase === 'snapshotting' && previous !== null && previous.phase === 'snapshotting'
      ? previous.progress
      : null,
    // A NEW restart starts with nothing measured; a stage change inside one
    // restart keeps the size it already has — and a caller that knows the size
    // (the request's own snapshot) may state it explicitly.
    snapshotBytes: snapshotBytes === null
      ? null
      : (isFiniteNumber(snapshotBytes) ? Math.max(0, Math.trunc(snapshotBytes)) : (sameRestart ? measuredBytes : null)),
    // WHY this stage (see normalizeRestartPhase): "deferred: <reason>" is what
    // tells a reader that the restart went back to waiting on purpose.
    reason: typeof reason === 'string' && reason !== '' ? reason : null,
    blocked: isFiniteNumber(blocked) ? Math.max(0, Math.trunc(blocked)) : 0,
    // WHAT THIS BACKUP COVERS (2026-11-09, user report — THIRD and real root
    // cause): this white list is where `includePlugins` used to be dropped, so
    // the overlay fell back to the `+plugins` string suffix and said 「配置」 while
    // the plugins were in the copy. A caller states it, or it is carried across a
    // stage change inside the same restart; null = nobody said anything.
    includePlugins: typeof includePlugins === 'boolean'
      ? includePlugins
      : (includePlugins === null
        ? null
        : (sameRestart && previous !== null && typeof previous.includePlugins === 'boolean'
          ? previous.includePlugins
          : null)),
  };
  state.restartPhase = record;
  state.updatedAt = moment;
  return record;
}

/**
 * Update the REAL snapshot progress (files and bytes that were copied).
 *
 * @param {object} state the checkpoint state (mutated in place)
 * @param {{ files?: number, bytes?: number, total?: number, filesTotal?: number, now?: number }} progress
 * @returns {object|null} the recorded stage
 */
export function setRestartProgress(state, { files = 0, bytes = 0, total = 0, filesTotal = 0, now = Date.now() } = {}) {
  if (!isObject(state)) return null;
  const moment = isFiniteNumber(now) ? now : Date.now();
  const previous = isObject(state.restartPhase) ? state.restartPhase : null;
  const number = (value) => (isFiniteNumber(value) ? Math.max(0, Math.trunc(value)) : 0);
  state.restartPhase = {
    phase: 'snapshotting',
    startedAt: previous !== null && isFiniteNumber(previous.startedAt) ? previous.startedAt : moment,
    at: moment,
    progress: {
      files: number(files),
      bytes: number(bytes),
      total: number(total),
      filesTotal: number(filesTotal),
      at: moment,
    },
    // The live byte counter IS the size of the snapshot so far: keeping it here
    // means the number survives the moment the copy ends.
    snapshotBytes: number(bytes),
    reason: previous !== null && typeof previous.reason === 'string' ? previous.reason : null,
    blocked: previous !== null && isFiniteNumber(previous.blocked) ? previous.blocked : 0,
    // THE SCOPE SURVIVES EVERY PROGRESS TICK (2026-11-09): this function REPLACES
    // the record, so a field it does not restate is gone — and the copy stage is
    // exactly the one the user stares at for seconds. Carried verbatim; null when
    // the previous record did not know.
    includePlugins: previous !== null && typeof previous.includePlugins === 'boolean'
      ? previous.includePlugins
      : null,
  };
  state.updatedAt = moment;
  return state.restartPhase;
}

/**
 * Forget the stage (the restart was cancelled, or it failed before exiting).
 *
 * @param {object} state
 * @param {{ now?: number }} [options]
 * @returns {boolean} whether a stage was cleared
 */
export function clearRestartPhase(state, { now = Date.now() } = {}) {
  if (!isObject(state)) return false;
  if (state.restartPhase == null) return false;
  state.restartPhase = null;
  state.updatedAt = isFiniteNumber(now) ? now : Date.now();
  return true;
}

/**
 * Normalize the record of the one-time questions.
 *
 * The record is `{ feature, version, answeredAt, choice }`: WHICH question was
 * answered (the id of the feature), the version of the question, when it was
 * answered, and WHAT the user chose.
 *
 * A broken record is DROPPED: a question whose answer cannot be read is
 * asked again — that is much better than a card that never comes back
 * because of a half-written file.
 *
 * @param {unknown} raw
 * @returns {{ onboarding: object|null, changed: boolean }}
 */
function normalizeOnboarding(raw) {
  if (raw == null) return { onboarding: null, changed: false };
  if (!isObject(raw)) return { onboarding: null, changed: true };
  const feature = nullableString(raw.feature);
  const version = nullableString(raw.version);
  const choice = nullableString(raw.choice);
  const answeredAt = nullableNumber(raw.answeredAt);
  if (feature === null || version === null || choice === null || answeredAt === null) {
    return { onboarding: null, changed: true };
  }
  // The values that were in effect BEFORE the answer: they are what the undo
  // puts back.
  const previous = isObject(raw.previous)
    ? {
      restartMode: nullableString(raw.previous.restartMode),
      restartCommand: nullableString(raw.previous.restartCommand),
    }
    : null;
  return { onboarding: { feature, version, choice, answeredAt, previous }, changed: false };
}

/**
 * Record the answer of a one-time question.
 *
 * @param {object} state the checkpoint state (mutated in place)
 * @param {{
 *   feature?: string,
 *   version?: string,
 *   choice?: string,
 *   previous?: { restartMode?: string, restartCommand?: string }|null,
 *   now?: number,
 * }} answer
 * @returns {object} the recorded answer
 */
export function recordOnboarding(state, {
  feature = '',
  version = '',
  choice = '',
  previous = null,
  now = Date.now(),
} = {}) {
  const record = {
    feature: String(feature ?? ''),
    version: String(version ?? ''),
    choice: String(choice ?? ''),
    answeredAt: Number.isFinite(Number(now)) ? Number(now) : Date.now(),
    previous: previous && typeof previous === 'object'
      ? {
        restartMode: typeof previous.restartMode === 'string' ? previous.restartMode : null,
        restartCommand: typeof previous.restartCommand === 'string' ? previous.restartCommand : null,
      }
      : null,
  };
  if (!state || typeof state !== 'object') return record;
  state.onboarding = record;
  return record;
}

/**
 * Normalize one persisted goal record. Unknown or wrong-typed fields are
 * dropped; `{ goal: null }` means "no goal recorded".
 * @param {unknown} raw
 * @returns {{ goal: object|null, changed: boolean }}
 */
function normalizeGoal(raw) {
  if (!isObject(raw)) {
    return { goal: null, changed: raw !== null && raw !== undefined };
  }
  let changed = false;
  for (const key of Object.keys(raw)) if (!GOAL_KEYS.has(key)) changed = true;

  const goal = {
    goalId: nullableString(raw.goalId),
    goalRevision: nullableNumber(raw.goalRevision),
    phase: nullableString(raw.phase),
    updatedAt: nullableNumber(raw.updatedAt),
  };
  if (!isFiniteNumber(raw.goalRevision) && raw.goalRevision != null) changed = true;
  if (typeof raw.phase !== 'string' && raw.phase != null) changed = true;
  if (typeof raw.goalId !== 'string' && raw.goalId != null) changed = true;
  if (goal.goalId === null && goal.goalRevision === null && goal.phase === null) {
    return { goal: null, changed: true };
  }
  return { goal, changed };
}

/**
 * Normalize the LEGACY parked-goal records written by the pause-based build:
 * one entry per session whose goal that build paused. A corrupt record is
 * dropped, never thrown on.
 *
 * @param {unknown} raw
 * @returns {{ parkedGoals: object|null, changed: boolean }}
 */
function normalizeParkedGoals(raw) {
  if (!isObject(raw)) {
    return { parkedGoals: null, changed: raw !== null && raw !== undefined };
  }
  const parkedGoals = {};
  let changed = false;
  for (const [sessionId, value] of Object.entries(raw)) {
    if (isForbiddenSessionId(sessionId)) {
      changed = true;
      continue;
    }
    if (!isObject(value)) {
      changed = true;
      continue;
    }
    for (const key of Object.keys(value)) if (!PARKED_GOAL_KEYS.has(key)) changed = true;
    const record = {
      goalId: nullableString(value.goalId),
      parkedAt: nullableNumber(value.parkedAt),
      resumedAt: nullableNumber(value.resumedAt),
    };
    if (typeof value.goalId !== 'string' && value.goalId != null) changed = true;
    if (value.parkedAt != null && !isFiniteNumber(value.parkedAt)) changed = true;
    if (value.resumedAt != null && !isFiniteNumber(value.resumedAt)) changed = true;
    if (record.goalId === null && record.parkedAt === null && record.resumedAt === null) {
      changed = true;
      continue;
    }
    setSessionEntry(parkedGoals, sessionId, record);
  }
  return { parkedGoals: hardenSessionMap(parkedGoals), changed };
}

/**
 * Normalize the disarmed-goal records: one entry per session whose goal this
 * plugin disarmed (and has not resumed yet). A corrupt record is dropped.
 *
 * @param {unknown} raw
 * @returns {{ disarmedGoals: object|null, changed: boolean }}
 */
function normalizeDisarmedGoals(raw) {
  if (!isObject(raw)) {
    return { disarmedGoals: null, changed: raw !== null && raw !== undefined };
  }
  const disarmedGoals = {};
  let changed = false;
  for (const [sessionId, value] of Object.entries(raw)) {
    if (isForbiddenSessionId(sessionId)) {
      changed = true;
      continue;
    }
    if (!isObject(value)) {
      changed = true;
      continue;
    }
    for (const key of Object.keys(value)) if (!DISARMED_GOAL_KEYS.has(key)) changed = true;
    const record = {
      goalId: nullableString(value.goalId),
      disarmedAt: nullableNumber(value.disarmedAt),
      resumedAt: nullableNumber(value.resumedAt),
      // WHY the goal was taken away. Kept like the timestamps: a record whose
      // reason survives is the difference between "it was disarmed" and "it was
      // disarmed because a restart was queued".
      reason: nullableString(value.reason),
      // WHICH restart cycle took it away (the generation of that request), and
      // WHICH revision of the goal it was at that moment. Both are ownership
      // facts: they do not move when a later requester rewrites the request.
      cycle: nullableNumber(value.cycle),
      goalRevision: nullableNumber(value.goalRevision),
      // The USER armed this goal again while the restart was waiting.
      tookBackAt: nullableNumber(value.tookBackAt),
      // WHICH restart cycle saw that takeover (bug, 2026-12-03). A takeover
      // belongs to the request it interrupted: it must not silence the disarms
      // of the NEXT request.
      tookBackCycle: nullableNumber(value.tookBackCycle),
    };
    if (typeof value.goalId !== 'string' && value.goalId != null) changed = true;
    if (value.disarmedAt != null && !isFiniteNumber(value.disarmedAt)) changed = true;
    if (value.resumedAt != null && !isFiniteNumber(value.resumedAt)) changed = true;
    // A reason that is not a string is not a readable reason: drop the value
    // (the field itself is known, so this is not "an unknown key").
    if (typeof value.reason !== 'string' && value.reason != null) {
      record.reason = null;
      changed = true;
    }
    if (value.cycle != null && !isFiniteNumber(value.cycle)) changed = true;
    if (value.goalRevision != null && !isFiniteNumber(value.goalRevision)) changed = true;
    if (value.tookBackAt != null && !isFiniteNumber(value.tookBackAt)) changed = true;
    if (value.tookBackCycle != null && !isFiniteNumber(value.tookBackCycle)) changed = true;
    if (record.goalId === null && record.disarmedAt === null && record.resumedAt === null) {
      changed = true;
      continue;
    }
    setSessionEntry(disarmedGoals, sessionId, record);
  }
  return { disarmedGoals: hardenSessionMap(disarmedGoals), changed };
}

/**
 * Normalize the record of the feature announcements the user has already seen.
 *
 * The shape is `{ [feature]: version }`: the id of the feature and the version
 * of the plugin that announced it. A record whose version is not a string is
 * dropped — an unreadable record must never hide an announcement for ever,
 * so a broken entry makes the announcement show up again instead.
 *
 * @param {unknown} raw
 * @returns {{ seenFeatureVersions: Record<string, string>, changed: boolean }}
 */
function normalizeSeenFeatureVersions(raw) {
  if (!isObject(raw)) {
    return { seenFeatureVersions: {}, changed: raw !== null && raw !== undefined };
  }
  const seenFeatureVersions = {};
  let changed = false;
  for (const [feature, version] of Object.entries(raw)) {
    if (typeof version !== 'string' || version === '') {
      changed = true;
      continue;
    }
    seenFeatureVersions[feature] = version;
  }
  return { seenFeatureVersions, changed };
}

/**
 * Normalize the recorded shutdown intent (the one-time "收工关机" ticket).
 *
 * The intent is the user's "shut the machine down when the work is done" — it
 * has to survive a DSH restart, so it lives in the checkpoint file. It is a
 * ONE-TIME ticket bound to the system boot it was armed in, and the record has
 * a VERSION for exactly that reason:
 *
 *   - version 2 (SLEEP_INTENT_VERSION): the current, restorable shape. `version`
 *     and `hostSession` MUST survive a read — a reader that rebuilt the record
 *     from the three old fields dropped them, and the next boot mistook a
 *     current ticket for a legacy one (or, worse, the reverse).
 *   - version 1: an UNVERSIONED armed record written by 1.2.6 and earlier. It
 *     is not thrown away silently: it is returned in the isolated shape
 *     `{ version: 1, armed: true, armedAt, countdownSeconds, hostSession: null }`
 *     and flagged as repaired, so the boot path can recognise it, write the
 *     stale trace (`legacy-version`) and clear it. It is never restorable.
 *     An already-isolated version 1 record reads back unchanged.
 *   - anything else is a BAD VALUE and the whole record is dropped (sleep:null):
 *     a non-object, armed !== true, armedAt not a finite number, a countdown
 *     that is neither absent, null nor a finite number >= 0, or a version that
 *     is neither 1 nor 2. A broken record must never arm the machine.
 *
 * A bad `hostSession` inside a version 2 record does not arm anything either:
 * it is coerced to null (like an arm with an unknown identity) and the record
 * then fails the restore rule with `missing-host-session`.
 *
 * @param {unknown} raw
 * @returns {{ sleep: { version: 1|2, armed: true, armedAt: number, countdownSeconds: number|null, hostSession: string|null }|null, changed: boolean }}
 */
function normalizeSleep(raw) {
  if (raw == null) return { sleep: null, changed: false };
  if (!isObject(raw)) return { sleep: null, changed: true };
  if (raw.armed !== true) return { sleep: null, changed: true };
  const armedAt = isFiniteNumber(raw.armedAt) ? raw.armedAt : null;
  if (armedAt === null) return { sleep: null, changed: true };

  // countdownSeconds: absent/null is "the default", a finite number >= 0 is the
  // length; ANYTHING ELSE is an illegal value and drops the whole record (it is
  // never quietly turned into "no countdown at all").
  let countdownSeconds = null;
  if (raw.countdownSeconds != null) {
    if (!isFiniteNumber(raw.countdownSeconds) || raw.countdownSeconds < 0) {
      return { sleep: null, changed: true };
    }
    countdownSeconds = Math.trunc(raw.countdownSeconds);
  }

  let changed = countdownSeconds !== raw.countdownSeconds && raw.countdownSeconds != null;
  for (const key of Object.keys(raw)) if (!SLEEP_INTENT_KEYS.has(key)) changed = true;

  // THE LEGACY RECORD (1.2.6 and earlier): armed, with a valid armedAt, and no
  // version at all. It is isolated — never guessed into the current shape, and
  // never restorable — and the repair flag tells the boot it was rewritten.
  if (raw.version === undefined || raw.version === null) {
    return {
      sleep: { version: 1, armed: true, armedAt, countdownSeconds, hostSession: null },
      changed: true,
    };
  }

  if (raw.version === 1) {
    // Already isolated. Version 1 never carries a host session: a value there
    // is dropped (and reported), so a hand-edited v1 record can never become a
    // candidate for restoring.
    if (raw.hostSession != null) changed = true;
    return {
      sleep: { version: 1, armed: true, armedAt, countdownSeconds, hostSession: null },
      changed,
    };
  }

  if (raw.version === SLEEP_INTENT_VERSION) {
    const hostSession = nonEmptyTrimmedString(raw.hostSession);
    if (hostSession !== (raw.hostSession == null ? null : raw.hostSession)) changed = true;
    return {
      sleep: { version: SLEEP_INTENT_VERSION, armed: true, armedAt, countdownSeconds, hostSession },
      changed,
    };
  }

  // An unknown version (including a string "2", 0, 3, ...) is not a ticket.
  return { sleep: null, changed: true };
}

/**
 * Normalize the handoff record of a session: `{ handedOffTo, handoffAt, carriedChars }`.
 * A missing record stays `null`; a corrupt one is dropped instead of being thrown on.
 *
 * @param {unknown} raw
 * @returns {{ handoff: object|null, changed: boolean }}
 */
function normalizeHandoff(raw) {
  if (raw == null) return { handoff: null, changed: false };
  if (!isObject(raw)) return { handoff: null, changed: true };
  let changed = false;
  for (const key of Object.keys(raw)) if (!HANDOFF_KEYS.has(key)) changed = true;
  const handoff = {
    handedOffTo: nullableString(raw.handedOffTo),
    handoffAt: nullableNumber(raw.handoffAt),
    carriedChars: isFiniteNumber(raw.carriedChars) ? Math.trunc(raw.carriedChars) : null,
  };
  if (raw.carriedChars != null && !isFiniteNumber(raw.carriedChars)) changed = true;
  if (handoff.handedOffTo === null && handoff.handoffAt === null) return { handoff: null, changed: true };
  return { handoff, changed };
}

/**
 * Normalize the recorded context-overflow verdict of a session.
 *
 * @param {unknown} raw
 * @returns {{ contextOverflow: object|null, changed: boolean }}
 */
function normalizeContextOverflow(raw) {
  if (raw == null) return { contextOverflow: null, changed: false };
  if (!isObject(raw)) return { contextOverflow: null, changed: true };
  let changed = false;
  for (const key of Object.keys(raw)) if (!CONTEXT_OVERFLOW_KEYS.has(key)) changed = true;
  if (raw.over !== true) return { contextOverflow: null, changed: true };
  const contextOverflow = {
    over: true,
    inputTokens: nullableNumber(raw.inputTokens),
    contextWindow: nullableNumber(raw.contextWindow),
    detail: nullableString(raw.detail),
    detectedAt: nullableNumber(raw.detectedAt),
  };
  return { contextOverflow, changed };
}

/**
 * Normalize one persisted session entry.
 * @param {unknown} raw
 * @param {string} sessionId
 * @param {number} now
 * @returns {{ entry: object, changed: boolean }}
 */
function normalizeEntry(raw, sessionId, now) {
  const entry = defaultEntry(sessionId, now);
  if (!isObject(raw)) return { entry, changed: raw !== undefined };
  let changed = false;
  for (const key of Object.keys(raw)) if (!ENTRY_KEYS.has(key)) changed = true;

  if (typeof raw.sessionId === 'string' && raw.sessionId) entry.sessionId = raw.sessionId;
  else if (raw.sessionId != null) changed = true;

  if (isFiniteNumber(raw.updatedAt)) entry.updatedAt = raw.updatedAt;
  else if (raw.updatedAt != null) changed = true;

  for (const key of ['running', 'interrupted', 'pendingResume']) {
    if (typeof raw[key] === 'boolean') entry[key] = raw[key];
    else if (raw[key] != null) changed = true;
  }

  // THE PAUSE CLAIM IS EVIDENCE, NOT A BOOLEAN (t55, H8): what the adoption
  // decided at THIS boot (which team of ours paused the goal, when, which goal).
  // A boolean from an older build is dropped — a claim without evidence may not
  // be acted on.
  if (isObject(raw.goalPausedByUs)) entry.goalPausedByUs = normalizePauseClaim(raw.goalPausedByUs)
  else if (raw.goalPausedByUs === false) entry.goalPausedByUs = false
  else if (raw.goalPausedByUs != null) changed = true; // a bare `true` is not evidence: dropped and flagged

  for (const key of ['runningSince', 'interruptedAt', 'pendingSince', 'lastResumeAt', 'lastEventAt']) {
    const value = nullableNumber(raw[key]);
    if (value !== null) entry[key] = value;
    else if (raw[key] != null) changed = true;
  }

  // WHERE THE PENDING WORK COMES FROM (bug, 2026-11-12). The marker is a plain
  // word; a state file that does not have one (an older build) keeps it null and
  // the reader derives the source from the record it has.
  if (typeof raw.pendingSource === 'string' && raw.pendingSource.trim()) {
    entry.pendingSource = raw.pendingSource.trim();
  } else if (raw.pendingSource != null) changed = true;

  if (isFiniteNumber(raw.resumeAttempts) && raw.resumeAttempts >= 0) {
    entry.resumeAttempts = Math.trunc(raw.resumeAttempts);
  } else if (raw.resumeAttempts != null) {
    changed = true;
  }

  // THE ZOMBIE COUNTER SURVIVES A READ (t56, F1): a number while the host keeps
  // refusing the session; null once the session was dropped as gone.
  if (isFiniteNumber(raw.resumeGoneAttempts) && raw.resumeGoneAttempts >= 0) {
    entry.resumeGoneAttempts = Math.trunc(raw.resumeGoneAttempts);
  } else if (raw.resumeGoneAttempts === null) {
    entry.resumeGoneAttempts = null;
  } else if (raw.resumeGoneAttempts != null) {
    changed = true;
  }

  if (typeof raw.lastResumeError === 'string' && raw.lastResumeError.length > 0) {
    entry.lastResumeError = raw.lastResumeError;
  } else if (raw.lastResumeError != null) {
    changed = true;
  }

  for (const key of ['lastRecoveryAction', 'lastRecoveryDetail']) {
    if (typeof raw[key] === 'string' && raw[key].length > 0) entry[key] = raw[key];
    else if (raw[key] != null) changed = true;
  }

  if (Array.isArray(raw.reasons)) {
    const reasons = raw.reasons.filter((r) => typeof r === 'string' && r.length > 0);
    if (reasons.length !== raw.reasons.length) changed = true;
    entry.reasons = reasons.slice(-ENTRY_REASONS_LIMIT);
  } else if (raw.reasons != null) {
    changed = true;
  }

  const goal = normalizeGoal(raw.goal);
  entry.goal = goal.goal;
  if (goal.changed) changed = true;

  // Handoff / overflow records are only present when they were written: the
  // default entry shape stays as it was, so an older checkpoint reads unchanged.
  const handoff = normalizeHandoff(raw.handoff);
  if (handoff.handoff !== null) entry.handoff = handoff.handoff;
  if (handoff.changed) changed = true;

  const contextOverflow = normalizeContextOverflow(raw.contextOverflow);
  if (contextOverflow.contextOverflow !== null) entry.contextOverflow = contextOverflow.contextOverflow;
  if (contextOverflow.changed) changed = true;

  return { entry, changed };
}

/**
 * Normalize one restart requester record.
 *
 * @param {unknown} raw
 * @returns {{ sessionId: string, requestedAt: number, reason: string|null, resume: boolean }|null}
 *   `null` when the record is unusable (invalid entries are dropped).
 */
function normalizeRequester(raw) {
  if (!isObject(raw)) return null;
  const sessionId = typeof raw.sessionId === 'string' && raw.sessionId.length > 0 ? raw.sessionId : null;
  if (!sessionId) return null;
  return {
    sessionId,
    requestedAt: isFiniteNumber(raw.requestedAt) ? raw.requestedAt : 0,
    reason: nullableString(raw.reason),
    resume: raw.resume !== false,
  };
}

/**
 * Normalize the list of sessions that requested the current restart cycle.
 * Invalid and duplicate entries are dropped; the newest requester comes first.
 *
 * @param {unknown} raw
 * @returns {{ sessionId: string, requestedAt: number, reason: string|null, resume: boolean }[]}
 */
function normalizeRequesters(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const requester = normalizeRequester(item);
    if (!requester || seen.has(requester.sessionId)) continue;
    seen.add(requester.sessionId);
    out.push(requester);
    if (out.length >= REQUESTERS_LIMIT) break;
  }
  return out;
}

/**
 * @param {unknown} raw
 * @returns {{ restart: object|null, changed: boolean }}
 */
/**
 * Coerce the "this request already took a snapshot" record.
 *
 * It is a pointer plus the numbers of that copy, and nothing else: the profile
 * itself lives in the backup directory, which is checked against the manifest
 * before it is used again.
 *
 * @param {unknown} raw
 * @returns {{ requestedAt: number, dir: string, profileDir: string|null, files: number, bytes: number, total: number, at: number }|null}
 */
function normalizeRestartSnapshot(raw) {
  if (!isObject(raw)) return null;
  if (typeof raw.dir !== 'string' || raw.dir === '') return null;
  const number = (value) => (isFiniteNumber(value) ? Math.max(0, Math.trunc(value)) : 0);
  return {
    requestedAt: number(raw.requestedAt),
    dir: raw.dir,
    profileDir: typeof raw.profileDir === 'string' && raw.profileDir !== '' ? raw.profileDir : null,
    files: number(raw.files),
    bytes: number(raw.bytes),
    total: number(raw.total),
    at: number(raw.at),
  };
}

function normalizeRestart(raw) {
  if (!isObject(raw)) return { restart: null, changed: raw !== null && raw !== undefined };
  let changed = false;
  for (const key of Object.keys(raw)) if (!RESTART_KEYS.has(key)) changed = true;

  const requesters = normalizeRequesters(raw.requesters);
  const restart = {
    generation: isFiniteNumber(raw.generation) && raw.generation >= 0 ? Math.trunc(raw.generation) : 0,
    requestedAt: isFiniteNumber(raw.requestedAt) ? raw.requestedAt : 0,
    reason: nullableString(raw.reason),
    bySessionId: nullableString(raw.bySessionId),
    resume: typeof raw.resume === 'boolean' ? raw.resume : true,
    attempt: isFiniteNumber(raw.attempt) && raw.attempt >= 0 ? Math.trunc(raw.attempt) : 0,
    softWarned: raw.softWarned === true,
    failedAttempts: isFiniteNumber(raw.failedAttempts) && raw.failedAttempts >= 0 ? Math.trunc(raw.failedAttempts) : 0,
    notBefore: isFiniteNumber(raw.notBefore) && raw.notBefore >= 0 ? raw.notBefore : 0,
    requesters,
    // Disarming the goals of goal-driven sessions is the default: a restart must
    // never deadlock behind a goal that keeps its own agent busy.
    parkGoals: raw.parkGoals !== false,
    // A restart that must not snapshot (the one that follows a manual rollback,
    // user decision 2026-11-02). It defaults to FALSE: every other restart keeps
    // taking its copy, and only a request that says so in bytes skips it.
    skipBackup: raw.skipBackup === true,
  };
  // The snapshot is only carried when there IS one: a checkpoint that never took
  // a snapshot must normalize to exactly the object it was.
  const snapshot = normalizeRestartSnapshot(raw.snapshot);
  if (snapshot !== null) restart.snapshot = snapshot;
  else if (raw.snapshot != null) changed = true;
  // THE LEDGER IS NOT HERE ANY MORE (2026-12-13, review F2): it was
  // `state.restart.needsProcess`, and a checkpoint that carried it is read
  // into the TOP LEVEL (`state.needsProcess`) by `normalizeState` - the debt
  // belongs to the process, not to the cycle, and a cycle that has not been
  // opened yet still owes something (a drift never queues a restart).
  if (raw.needsProcess != null) changed = true;
  // WHEN THIS RESTART CYCLE STARTED (bug, 2026-11-12) is NOT part of the
  // request record: it is a fact about the STATE (`state.restartCycleStartedAt`),
  // because the request record is replaced by every requester that comes later
  // and its exact shape is asserted field by field by an existing test. A file
  // that carries a cycle start INSIDE the request record (a hand-written one, or
  // one from a build that had the field) simply loses that key — the reader
  // falls back to the moment of the request, which is exactly what it did
  // before.
  if (!isFiniteNumber(raw.generation) || raw.generation < 0) changed = true;
  if (!isFiniteNumber(raw.requestedAt)) changed = true;
  if (!isFiniteNumber(raw.attempt) || raw.attempt < 0) changed = true;
  if (raw.failedAttempts != null && (!isFiniteNumber(raw.failedAttempts) || raw.failedAttempts < 0)) changed = true;
  if (raw.notBefore != null && !isFiniteNumber(raw.notBefore)) changed = true;
  if (typeof raw.parkGoals !== 'boolean' && raw.parkGoals != null) changed = true;
  if (typeof raw.skipBackup !== 'boolean' && raw.skipBackup != null) changed = true;
  if (typeof raw.resume !== 'boolean' && raw.resume != null) changed = true;
  if (raw.requesters != null && !Array.isArray(raw.requesters)) changed = true;
  if (Array.isArray(raw.requesters) && requesters.length !== raw.requesters.length) changed = true;
  return { restart, changed };
}

/**
 * THE KINDS OF "THIS NEEDS A NEW PROCESS" (2026-12-13, restart cycle, step 3).
 *
 * - `manifest`: a plugin's package.json was written under this process, so the
 *   loader's one-time read of it (`dsh.client`, `exports["./client"]`) is stale
 *   and only a new process can pick it up;
 * - `code`: a module the host named cannot be swapped by a reload;
 * - `drift`: the installed copy differs from the source directory, so neither a
 *   reload nor a restart brings the edited file in - it needs a reinstall.
 */
export const PROCESS_NEED_KINDS = Object.freeze(['manifest', 'code', 'drift']);

/** The upper bound on the ledger: a cycle that owes more than this is a bug elsewhere. */
const PROCESS_NEEDS_LIMIT = 32;

/**
 * THE KEY OF ONE LEDGER ENTRY (2026-12-13, restart cycle, step 3).
 *
 * Two entries are the same when they name the same thing in the same way:
 * `dsh-foo` + `manifest` is ONE need, however many times it is reported.
 *
 * The key is written ONCE, here, and both the reader (the attribution in
 * lib/apply.js) and the writer (the ledger below) ask this function - so
 * "is this the same need?" has one answer in the plugin, not two.
 *
 * @param {{ plugin?: string, kind?: string }} entry
 * @returns {string} the key
 */
export function processNeedKey(entry) {
  const plugin = isObject(entry) && typeof entry.plugin === 'string' ? entry.plugin : '';
  const kind = isObject(entry) && typeof entry.kind === 'string' ? entry.kind : '';
  return `${plugin}::${kind}`;
}

/**
 * Normalize one ledger entry.
 *
 * @param {unknown} raw
 * @returns {{ plugin: string, kind: string, reason: string|null, firstSeen: number, reportedBy: string|null }|null}
 *   `null` when the record is unusable (an entry without a plugin or with an
 *   unknown kind is dropped - a need nobody can name is not a need).
 */
function normalizeProcessNeed(raw) {
  if (!isObject(raw)) return null;
  const plugin = typeof raw.plugin === 'string' && raw.plugin !== '' ? raw.plugin : null;
  const kind = typeof raw.kind === 'string' && PROCESS_NEED_KINDS.includes(raw.kind) ? raw.kind : null;
  if (plugin === null || kind === null) return null;
  return {
    plugin,
    kind,
    reason: nullableString(raw.reason),
    firstSeen: isFiniteNumber(raw.firstSeen) ? raw.firstSeen : 0,
    reportedBy: nullableString(raw.reportedBy),
  };
}

/**
 * Normalize the ledger: invalid and duplicate entries are dropped, the newest
 * report comes last.
 *
 * @param {unknown} raw
 * @returns {{ plugin: string, kind: string, reason: string|null, firstSeen: number, reportedBy: string|null }[]}
 */
function normalizeProcessNeeds(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const need = normalizeProcessNeed(item);
    if (need === null) continue;
    const key = processNeedKey(need);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(need);
    if (out.length >= PROCESS_NEEDS_LIMIT) break;
  }
  return out;
}

/**
 * WHAT THE PROCESS STILL OWES (2026-12-13, restart cycle, step 3; review F2).
 *
 * THE LEDGER IS AT THE TOP LEVEL (`state.needsProcess`), because the debt
 * belongs to the PROCESS and not to a cycle: the old place was
 * `state.restart.needsProcess`, and a cycle that had not been opened yet had
 * nowhere to write the debt. A DRIFT never queues a restart (by design), so
 * that debt could never be recorded at all - and `continuum_status.processNeeds`
 * was empty for ever.
 *
 * @param {object} state
 * @returns {{ plugin: string, kind: string, reason: string|null, firstSeen: number, reportedBy: string|null }[]}
 */
export function processNeedsOf(state) {
  if (!isObject(state)) return [];
  return normalizeProcessNeeds(state.needsProcess);
}

/**
 * RECORD WHAT THE PROCESS STILL OWES (2026-12-13, restart cycle, step 3).
 *
 * DE-DUPLICATED by (plugin, kind): the same need reported twice is ONE entry,
 * and the FIRST report keeps its `firstSeen` and its `reportedBy` - a second
 * report says nothing new about when the debt appeared or who saw it first.
 *
 * Mutates `state` in place and returns the entries that were ADDED (the ones
 * nobody had reported before - those are the ones this call is the first to
 * know about).
 *
 * @param {object} state
 * @param {{ entries?: unknown[], reportedBy?: string|null, now?: number }} options
 * @returns {object[]} the entries that were added
 */
export function recordProcessNeeds(state, { entries, reportedBy = null, now = Date.now() } = {}) {
  if (!isObject(state)) return [];
  const list = normalizeProcessNeeds(state.needsProcess);
  const seen = new Set(list.map((need) => processNeedKey(need)));
  const added = [];
  for (const raw of Array.isArray(entries) ? entries : []) {
    const need = normalizeProcessNeed(raw);
    if (need === null) continue;
    const key = processNeedKey(need);
    if (seen.has(key)) continue;
    seen.add(key);
    const entry = {
      plugin: need.plugin,
      kind: need.kind,
      reason: need.reason,
      firstSeen: now,
      reportedBy: nullableString(reportedBy),
    };
    list.push(entry);
    added.push(entry);
    if (list.length >= PROCESS_NEEDS_LIMIT) break;
  }
  // THE KEY EXISTS ONLY WHEN THERE IS SOMETHING IN IT (2026-12-13, step 3):
  // a process that owes nothing carries no ledger, so the shape of a state
  // that changed nothing is exactly the shape it always had.
  if (list.length > 0) state.needsProcess = list;
  else delete state.needsProcess;
  state.updatedAt = now;
  return added;
}

/**
 * Coerce arbitrary JSON into a valid state document without ever throwing.
 *
 * @param {unknown} raw parsed JSON (or anything else)
 * @param {number} [now]
 * @returns {{ state: object, repaired: boolean }} `repaired` is true when any
 *   field was dropped, defaulted or retyped (the caller may want to rewrite).
 */
export function normalizeState(raw, now = Date.now()) {
  const state = createEmptyState(now);
  if (!isObject(raw)) {
    return { state, repaired: raw !== undefined };
  }
  let repaired = false;
  for (const key of Object.keys(raw)) if (!TOP_LEVEL_KEYS.has(key)) repaired = true;

  if (raw.version !== STATE_VERSION) repaired = true;

  if (typeof raw.bootId === 'string' && raw.bootId) state.bootId = raw.bootId;
  else if (raw.bootId != null) repaired = true;

  if (isFiniteNumber(raw.bootPid)) state.bootPid = Math.trunc(raw.bootPid);
  else if (raw.bootPid != null) repaired = true;

  if (isFiniteNumber(raw.bootStartedAt)) state.bootStartedAt = raw.bootStartedAt;
  else if (raw.bootStartedAt != null) repaired = true;

  if (isFiniteNumber(raw.generation) && raw.generation >= 0) state.generation = Math.trunc(raw.generation);
  else if (raw.generation != null) repaired = true;

  if (typeof raw.phase === 'string' && PHASES.includes(raw.phase)) state.phase = raw.phase;
  else if (raw.phase != null) repaired = true;

  if (raw.restartPhase != null) {
    const recorded = normalizeRestartPhase(raw.restartPhase, now);
    state.restartPhase = recorded.record;
    if (recorded.changed) repaired = true;
  }

  if (isFiniteNumber(raw.updatedAt)) state.updatedAt = raw.updatedAt;
  else if (raw.updatedAt != null) repaired = true;

  if (raw.profileDir != null) {
    const fact = normalizeProfileDirFact(raw.profileDir);
    state.profileDir = fact;
    if (fact === null) repaired = true;
  }

  if (raw.restart != null) {
    const restart = normalizeRestart(raw.restart);
    state.restart = restart.restart;
    if (restart.changed) repaired = true;
  }

  // WHEN THE PENDING RESTART CYCLE STARTED (bug, 2026-11-12). It is a fact
  // about the state, not about the request record, and it is only there when
  // the file carries it: a state file of the previous build has no such field,
  // and the reader falls back to the moment of the request — exactly what it
  // did before.
  if (isFiniteNumber(raw.restartCycleStartedAt)) {
    state.restartCycleStartedAt = raw.restartCycleStartedAt;
  } else if (raw.restartCycleStartedAt != null) {
    repaired = true;
  }

  // THE HANDOVER AND THE REFUSALS (2026-12-13, t23). Both are facts the NEXT
  // boot reads, so both must survive a read: a key that is in the allowlist but
  // never copied is a field that silently disappears on every reload - the very
  // class of bug this round is about.
  if (isObject(raw.restartHandover) && isFiniteNumber(raw.restartHandover.requestedAt)) {
    state.restartHandover = {
      requestedAt: raw.restartHandover.requestedAt,
      requesters: Array.isArray(raw.restartHandover.requesters)
        ? raw.restartHandover.requesters.filter((id) => typeof id === 'string')
        : [],
      bySessionId: typeof raw.restartHandover.bySessionId === 'string' ? raw.restartHandover.bySessionId : null,
      at: isFiniteNumber(raw.restartHandover.at) ? raw.restartHandover.at : null,
    };
  }
  // THE HANDOVER AS IT WAS WHEN THIS BOOT STARTED (t56, F2): it was written by
  // snapshotBootHandover and listed in TOP_LEVEL_KEYS, but never read back — so
  // markIdle's inTheRequest guard and bootInvolved got undefined after a reload.
  if (isObject(raw.bootHandover) && isFiniteNumber(raw.bootHandover.requestedAt)) {
    state.bootHandover = {
      requestedAt: raw.bootHandover.requestedAt,
      requesters: Array.isArray(raw.bootHandover.requesters)
        ? raw.bootHandover.requesters.filter((id) => typeof id === 'string')
        : [],
      bySessionId: typeof raw.bootHandover.bySessionId === 'string' ? raw.bootHandover.bySessionId : null,
      at: isFiniteNumber(raw.bootHandover.at) ? raw.bootHandover.at : null,
      bootId: typeof raw.bootHandover.bootId === 'string' && raw.bootHandover.bootId !== '' ? raw.bootHandover.bootId : null,
    }
  } else if (raw.bootHandover != null) repaired = true;

  // THE BOOT-TIME REPORTS (t55, LA) are read back like every other top-level fact.
  if (isObject(raw.bootWake)) {
    state.bootWake = {
      rule: typeof raw.bootWake.rule === 'string' && raw.bootWake.rule !== '' ? raw.bootWake.rule : 'unknown',
      why: typeof raw.bootWake.why === 'string' ? raw.bootWake.why : '',
      requestersAdded: Array.isArray(raw.bootWake.requestersAdded) ? raw.bootWake.requestersAdded.map(String) : [],
      // CAPTAINS OF TEAMS THIS RESTART SOFT-PAUSED (2026-12-30, T4-F3): their own
      // field, never mixed into requestersAdded; read back so a reload keeps it.
      pausedTeamCaptainsAdded: Array.isArray(raw.bootWake.pausedTeamCaptainsAdded) ? raw.bootWake.pausedTeamCaptainsAdded.map(String) : [],
      candidates: Array.isArray(raw.bootWake.candidates) ? raw.bootWake.candidates.map(String) : [],
      at: isFiniteNumber(raw.bootWake.at) ? raw.bootWake.at : null,
    }
  } else if (raw.bootWake != null) repaired = true;
  if (isObject(raw.bootHygiene)) state.bootHygiene = raw.bootHygiene;
  else if (raw.bootHygiene != null) repaired = true;

  if (Array.isArray(raw.adoptionSkipped)) {
    const kept = [];
    for (const item of raw.adoptionSkipped) {
      if (!isObject(item) || typeof item.sessionId !== 'string' || item.sessionId === '') continue;
      kept.push({
        sessionId: item.sessionId,
        goalId: typeof item.goalId === 'string' ? item.goalId : null,
        reason: typeof item.reason === 'string' ? item.reason : '',
        at: isFiniteNumber(item.at) ? item.at : null,
      });
    }
    // THE SAME ONE-ROW-PER-REFUSAL RULE ON READ (t56, F3): a file written by the
    // old dedupe (A, B, A, B ...) is collapsed instead of trusted as it is.
    const collapsed = []
    for (const item of kept) {
      const same = collapsed.find((row) => row.sessionId === item.sessionId && row.goalId === item.goalId && row.reason === item.reason)
      if (same !== undefined) same.at = item.at
      else collapsed.push(item)
    }
    if (collapsed.length > 0) state.adoptionSkipped = collapsed.slice(-ADOPTION_SKIPPED_LIMIT);
  }

  // THE RECOVERY LEDGER SURVIVES A RELOAD (t47): one record per session id, kept
  // apart from the session entries so rebuilding an entry cannot erase it.
  if (isObject(raw.recoveryLedger)) {
    const ledger = {};
    for (const [sessionId, item] of Object.entries(raw.recoveryLedger)) {
      if (!isObject(item) || sessionId === '') continue;
      // BY AGE (t54, M7′): a record older than RECOVERY_LEDGER_MAX_AGE_MS is dropped
      // on read as well, so a state file written by an older build cannot keep it.
      if (isFiniteNumber(item.at) && isFiniteNumber(now) && now - item.at > RECOVERY_LEDGER_MAX_AGE_MS) continue;
      ledger[sessionId] = {
        action: typeof item.action === 'string' && item.action.length > 0 ? item.action : null,
        detail: typeof item.detail === 'string' && item.detail.length > 0 ? item.detail : null,
        at: isFiniteNumber(item.at) ? item.at : null,
        // WHICH BOOT RECOVERED IT (t53, M7): only this boot's own recoveries keep
        // an entry alive in markIdle; older records stay readable as history.
        bootId: typeof item.bootId === 'string' && item.bootId !== '' ? item.bootId : null,
      };
    }
    if (Object.keys(ledger).length > 0) state.recoveryLedger = ledger;
  }

  // THE PAUSED-TEAM CAPTAINS ALREADY SETTLED (2026-12-30, T4-F2): read back like
  // the recovery ledger, so a refusal stays final across boots and a proven
  // wake is not repeated on every boot of the same generation.
  // KEYED BY (sessionId, teamId) (T4R-F3): ONE SESSION CAN CAPTAIN TWO TEAMS,
  // and each pause of each team has its own record — a second team's settlement
  // can never overwrite the first.
  if (isObject(raw.pausedTeamWakes)) {
    const wakes = hardenSessionMap({});
    for (const [sessionId, byTeam] of Object.entries(raw.pausedTeamWakes)) {
      if (isForbiddenSessionId(sessionId) || !isObject(byTeam)) {
        if (isForbiddenSessionId(sessionId)) repaired = true;
        continue;
      }
      const inner = hardenSessionMap({});
      for (const [teamId, item] of Object.entries(byTeam)) {
        if (teamId === '' || isForbiddenSessionId(teamId)) {
          repaired = true;
          continue;
        }
        if (!isObject(item) || !isFiniteNumber(item.pausedAt)) continue;
        setSessionEntry(inner, teamId, {
          teamId,
          generation: isFiniteNumber(item.generation) ? item.generation : null,
          pausedAt: item.pausedAt,
          action: typeof item.action === 'string' && item.action !== '' ? item.action : null,
          bootId: typeof item.bootId === 'string' && item.bootId !== '' ? item.bootId : null,
          recordedAt: isFiniteNumber(item.recordedAt) ? item.recordedAt : null,
        });
      }
      if (Object.keys(inner).length > 0) setSessionEntry(wakes, sessionId, inner);
    }
    if (Object.keys(wakes).length > 0) state.pausedTeamWakes = wakes;
  } else if (raw.pausedTeamWakes != null) repaired = true;

  if (isObject(raw.sessions)) {
    for (const [sessionId, value] of Object.entries(raw.sessions)) {
      // A session id that would land on the prototype of the map is dropped:
      // it can never be a real session, and keeping it would put the key
      // `__proto__` back into the state file.
      if (isForbiddenSessionId(sessionId)) {
        repaired = true;
        continue;
      }
      const normalized = normalizeEntry(value, sessionId, now);
      setSessionEntry(state.sessions, sessionId, normalized.entry);
      if (normalized.changed) repaired = true;
    }
  } else if (raw.sessions != null) {
    repaired = true;
  }

  // LEGACY: records written by the pause-based build. Kept verbatim so the
  // goals that build paused can still be resumed after the next boot.
  if (raw.parkedGoals != null) {
    const parked = normalizeParkedGoals(raw.parkedGoals);
    state.parkedGoals = parked.parkedGoals;
    if (parked.changed) repaired = true;
  }

  if (raw.disarmedGoals != null) {
    const disarmed = normalizeDisarmedGoals(raw.disarmedGoals);
    state.disarmedGoals = disarmed.disarmedGoals;
    if (disarmed.changed) repaired = true;
  }

  // The record of the feature announcements the user has already seen. It
  // survives a restart of the Host: an announcement that was shown once must
  // not come back with the next boot.
  if (raw.seenFeatureVersions != null) {
    const seen = normalizeSeenFeatureVersions(raw.seenFeatureVersions);
    state.seenFeatureVersions = seen.seenFeatureVersions;
    if (seen.changed) repaired = true;
  }

  // THE LEDGER OF WHAT THIS PROCESS OWES (2026-12-13, review F2).
  //
  // It is read from the top level, and a file that still carries the old
  // place (`restart.needsProcess`) is read from there too - so a checkpoint
  // written by the build before the move does not lose the debt.
  const legacyNeeds = isObject(raw.restart) && raw.restart.needsProcess != null
    ? raw.restart.needsProcess
    : null;
  const rawNeeds = raw.needsProcess != null ? raw.needsProcess : legacyNeeds;
  if (rawNeeds != null) {
    const needs = normalizeProcessNeeds(rawNeeds);
    if (needs.length > 0) state.needsProcess = needs;
    if (needs.length !== (Array.isArray(rawNeeds) ? rawNeeds.length : 0)) repaired = true;
  }

  // The recorded shutdown intent: it has to survive a restart, so the machine
  // goes off AFTER the restart and the work that resumed with it.
  if (raw.sleep != null) {
    const sleep = normalizeSleep(raw.sleep);
    state.sleep = sleep.sleep;
    if (sleep.changed) repaired = true;
  }

  // The answer of the one-time questions: it has to survive a restart, so a
  // question is never asked twice.
  if (raw.onboarding != null) {
    const onboarding = normalizeOnboarding(raw.onboarding);
    state.onboarding = onboarding.onboarding;
    if (onboarding.changed) repaired = true;
  }

  // THE FIRST SAFE COPY: what happened when this machine looked for a
  // known-good backup and found none. It survives a restart, so a machine with
  // NO safe copy can say so instead of looking healthy.
  if (raw.firstInstallBackup != null) {
    const seeded = normalizeFirstInstallBackup(raw.firstInstallBackup);
    if (seeded === null) repaired = true;
    else state.firstInstallBackup = seeded;
  }

  // THE SWEEP OF LEFTOVER WATCHER SCRIPTS: which files this platform could not
  // run and therefore removed. It survives a restart, so "leftover files = 0"
  // stays provable instead of being re-derived from an empty directory.
  if (raw.watcherHygiene != null) {
    const hygiene = normalizeWatcherHygiene(raw.watcherHygiene);
    if (hygiene === null) repaired = true;
    else state.watcherHygiene = hygiene;
  }

  // THE RESTART GATE: why the restart is (or is not) allowed right now. It is a
  // REPORT, not a permission — the live gate decides every time — but the answer
  // of the boot that wrote it must survive to the next boot.
  if (raw.restartGate != null) {
    const gate = normalizeRestartGate(raw.restartGate);
    if (gate === null) repaired = true;
    else state.restartGate = gate;
  }

  // A FILE THAT SAYS "deferred" WITHOUT A CYCLE IS REPAIRED, NOT CARRIED
  // (2026-12-13, t15 — review t14 F-D). The same ONE rule `writeState` asks;
  // a file written by a build that could leave the phase behind is read as
  // what it really describes: no restart is pending.
  const phaseBeforeSettle = state.phase;
  settleOrphanPhase(state);
  if (state.phase !== phaseBeforeSettle) repaired = true;

  return { state, repaired };
}

/**
 * Normalize the report of the legacy-watcher sweep.
 *
 * A value that is not an object says nothing about the sweep, so it is dropped
 * (and the caller marks the state as repaired).
 *
 * @param {unknown} raw
 * @returns {{ skipped: boolean, reason: string|null, removed: string[], kept: string[], scanned: number, error: string|null }|null}
 */
function normalizeWatcherHygiene(raw) {
  if (!isObject(raw)) return null;
  /** @param {unknown} value */
  const names = (value) => (Array.isArray(value)
    ? value.filter((name) => typeof name === 'string' && name !== '')
    : []);
  return {
    skipped: raw.skipped === true,
    reason: typeof raw.reason === 'string' && raw.reason !== '' ? raw.reason : null,
    removed: names(raw.removed),
    kept: names(raw.kept),
    scanned: isFiniteNumber(raw.scanned) && raw.scanned >= 0 ? Math.trunc(raw.scanned) : 0,
    error: typeof raw.error === 'string' && raw.error !== '' ? raw.error : null,
  };
}

/**
 * Normalize the report of the restart gate.
 *
 * `allow` and `reason` are the answer; without both there is nothing to read, so
 * the record is dropped. `blockedBy` names the sessions that were in the way.
 *
 * @param {unknown} raw
 * @returns {{ allow: boolean, reason: string, blockedBy: Array<{ sessionId: string|null, reason: string }>, quietForMs: number }|null}
 */
function normalizeRestartGate(raw) {
  if (!isObject(raw)) return null;
  const reason = typeof raw.reason === 'string' && raw.reason !== '' ? raw.reason : null;
  if (typeof raw.allow !== 'boolean' || reason === null) return null;
  const blockedBy = Array.isArray(raw.blockedBy)
    ? raw.blockedBy.filter((entry) => isObject(entry)).map((entry) => ({
      sessionId: typeof entry.sessionId === 'string' && entry.sessionId !== '' ? entry.sessionId : null,
      reason: typeof entry.reason === 'string' ? entry.reason : '',
    }))
    : [];
  return {
    allow: raw.allow,
    reason,
    blockedBy,
    quietForMs: isFiniteNumber(raw.quietForMs) && raw.quietForMs >= 0 ? raw.quietForMs : 0,
  };
}

/**
 * Normalize the record of the first-install safe copy.
 *
 * A record without a `result` says nothing, so it is dropped (and the caller
 * marks the state as repaired).
 *
 * @param {unknown} raw
 * @returns {{ result: string, at: number|null, dir: string|null, bytes: number|null, error: string|null }|null}
 */
function normalizeFirstInstallBackup(raw) {
  if (!isObject(raw)) return null;
  const result = typeof raw.result === 'string' && raw.result !== '' ? raw.result : null;
  if (result === null) return null;
  return {
    result,
    at: isFiniteNumber(raw.at) ? raw.at : null,
    dir: typeof raw.dir === 'string' && raw.dir !== '' ? raw.dir : null,
    bytes: isFiniteNumber(raw.bytes) ? raw.bytes : null,
    error: typeof raw.error === 'string' && raw.error !== '' ? raw.error : null,
  };
}

/**
 * Read a checkpoint from disk. Never throws and never creates directories.
 *
 * @param {string} filePath
 * @param {number} [now]
 * @returns {{ state: object, existed: boolean, corrupt: boolean, error: string|null, repaired: boolean }}
 *   `corrupt` is true only when the file exists but cannot be parsed; a
 *   missing file returns a fresh state with `existed: false`.
 */
export function readState(filePath, now = Date.now()) {
  let existed = false;
  let corrupt = false;
  let error = null;
  let raw = null;
  let parsed = false;

  try {
    const text = fs.readFileSync(filePath, 'utf8');
    existed = true;
    try {
      raw = JSON.parse(text.replace(/^\uFEFF/, ''));
      parsed = true;
    } catch (parseError) {
      corrupt = true;
      error = String(parseError && parseError.message ? parseError.message : parseError);
    }
  } catch (readError) {
    error = String(readError && readError.message ? readError.message : readError);
    if (readError && readError.code !== 'ENOENT') corrupt = true;
    try {
      existed = fs.existsSync(filePath);
    } catch {
      existed = false;
    }
    if (!existed) error = null;
  }

  if (!parsed) {
    return { state: createEmptyState(now), existed, corrupt, error, repaired: corrupt };
  }

  const normalized = normalizeState(raw, now);
  return {
    state: normalized.state,
    existed,
    corrupt,
    error,
    repaired: normalized.repaired,
  };
}

/**
 * Atomically persist a checkpoint. Creates the parent directory recursively.
 * Throws only on real I/O errors, and cleans up its temporary file when the
 * write or rename fails.
 *
 * @param {string} filePath
 * @param {object} state
 * @param {number} [now]
 * @returns {object} the same `state` (with `updatedAt` refreshed)
 */
/**
 * A PHASE WITHOUT ITS CYCLE IS NOT A PHASE (2026-12-13, t15 — review t14 F-D).
 *
 * `deferred` means "a restart cycle is pending". A state that says `deferred`
 * while `restart` is gone describes a restart that will never happen, and every
 * surface that reads the phase shows the user a wait with nothing behind it.
 * (The hosted instance was found exactly like that: `phase: 'deferred'` with
 * `restart: null`, four generations after the last real cycle.)
 *
 * THE ONE RULE, ASKED IN BOTH DIRECTIONS: `normalizeState` asks it when a file
 * is read, `writeState` asks it when one is written. There is no third place.
 *
 * @param {object} state
 * @returns {object} the same state
 */
export function settleOrphanPhase(state) {
  if (!isObject(state)) return state;
  if (!isObject(state.restart) && state.phase === 'deferred') state.phase = 'idle';
  return state;
}

/**
 * CARRY THE CYCLE ACROSS THE HANDOVER (2026-12-13, t23 — review t19-F1, the
 * option the captain chose: "the handover must carry the cycle").
 *
 * THE FIELD REPORT. After a restart nobody's goals were given back, and the
 * code was not the reason: `adoptDisarmedGoals` returns early unless
 * `state.restart.requestedAt` can be read, and that is IDENTICAL in the old and
 * the new tree (t19 proved it line by line). What changed is that the boot no
 * longer finds a cycle: by the time the new process reads the state, the cycle
 * has been consumed — sometimes by the boot itself, sometimes because it really
 * was carried out.
 *
 * WHY NOT JUST KEEP `restart = null` OFF THE DISK? Because "there is no restart
 * to carry out" and "the restart happened" are two different facts, and the
 * cycle field can only say the first one. Nulling it is correct: a second boot
 * must not restart again. What was missing is the MEMORY of the request, and
 * that is this record.
 *
 * IT IS WRITTEN ON EVERY PERSIST THAT STILL SEES A CYCLE, so it does not matter
 * WHICH path later nulls `restart` (settle, withdrawal, the restart itself): the
 * request is already on disk under a name nobody decides to clear.
 *
 * @param {object} state
 * @param {number} now
 * @returns {object} state
 */
/** How many refused adoptions are kept - enough to explain a boot, bounded. */
export const ADOPTION_SKIPPED_LIMIT = 20

/**
 * WRITE DOWN AN ADOPTION THAT WAS REFUSED (2026-12-13, t19-F2 / t23).
 *
 * "The restart gave my goal back" and "it did not" are both facts the user can
 * ask about, and only the first one was ever written down. This keeps the second
 * one: which session, which goal, and why the adoption left it alone.
 *
 * @param {object} state
 * @param {{ sessionId: string, goalId: string|null, reason: string, now?: number }} input
 * @returns {object} state
 */
export function recordAdoptionSkipped(state, { sessionId, goalId = null, reason = '', now = Date.now() } = {}) {
  if (!isObject(state) || typeof sessionId !== 'string' || sessionId === '') return state
  if (!Array.isArray(state.adoptionSkipped)) state.adoptionSkipped = []
  const row = {
    sessionId,
    goalId: typeof goalId === 'string' ? goalId : null,
    reason: typeof reason === 'string' ? reason : '',
    at: isFiniteNumber(now) ? now : Date.now(),
  }
  // ONE REFUSAL, ONE RECORD (t54, H6): the adoption runs once per recovery batch,
  // so the same refusal used to be appended five times — noise that hid how many
  // sessions were really refused. A repeat of the same (session, goal, reason)
  // only refreshes its timestamp.
  // LOOK FOR THE SAME REFUSAL ANYWHERE IN THE LIST (t56, F3): comparing with the
  // last row only missed it when two sessions were refused in turns (A, B, A, B
  // gave four rows for two refusals in the field). One row per
  // (session, goal, reason); a repeat only refreshes its timestamp.
  const same = state.adoptionSkipped.find((item) => isObject(item) && item.sessionId === row.sessionId && item.goalId === row.goalId && item.reason === row.reason)
  if (same !== undefined) {
    same.at = row.at
  } else {
    state.adoptionSkipped.push(row)
  }
  if (state.adoptionSkipped.length > ADOPTION_SKIPPED_LIMIT) {
    state.adoptionSkipped.splice(0, state.adoptionSkipped.length - ADOPTION_SKIPPED_LIMIT)
  }
  return state
}

/**
 * TAKE THE HANDOVER AS IT IS **NOW**, BEFORE THIS BOOT CAN CLEAR IT
 * (2026-12-13, t26 — review F2).
 *
 * THE FIELD REPORT: `restartHandover: null` at the second real boot, so the
 * guard in `markIdle` (which asks "is this session named by a fresh handover?")
 * said no, and the entries of the sessions the restart had just woken were
 * deleted again. The record had been there at the end of the previous process —
 * this boot cleared it before the guard was asked.
 *
 * The answer is a SNAPSHOT, not a rule: whatever the handover says when the boot
 * starts is what the boot decides with, and nobody can take that away by
 * settling a request halfway through.
 *
 * @param {object} state
 * @param {number} now
 * @returns {object} state
 */
export function snapshotBootHandover(state, now = Date.now()) {
  if (!isObject(state)) return state
  const record = isObject(state.restartHandover) ? state.restartHandover : null
  if (record === null || !isFiniteNumber(record.requestedAt)) return state
  state.bootHandover = {
    requestedAt: record.requestedAt,
    requesters: Array.isArray(record.requesters) ? record.requesters.filter((id) => typeof id === 'string') : [],
    bySessionId: typeof record.bySessionId === 'string' ? record.bySessionId : null,
    at: isFiniteNumber(now) ? now : Date.now(),
    // WHICH BOOT TOOK THIS SNAPSHOT (t57, F5). It is the boot's own record: a
    // later boot must not inherit its protection — a settled or cancelled request
    // would otherwise keep the requester entry alive for up to an hour.
    bootId: typeof state.bootId === 'string' && state.bootId !== '' ? state.bootId : (state.bootId ?? null),
  }
  return state
}

/**
 * WHO THIS BOOT IS ABOUT (t58, F9): the candidates the plan named, the cycle's
 * live requesters, and the boot's own handover snapshot — the LAST ONE ONLY WHEN
 * THE SNAPSHOT WAS TAKEN BY THIS BOOT (bootHandover.bootId === state.bootId).
 * A snapshot left over from an earlier boot must not name the sessions of this
 * one: a settled or cancelled request would otherwise make the recovery answer
 * for sessions it was never about.
 *
 * @param {object} state
 * @param {string[]} [candidates]
 * @returns {Set<string>}
 */
export function bootInvolvedOf(state, candidates = []) {
  const out = new Set((Array.isArray(candidates) ? candidates : []).map(String).filter(Boolean))
  const live = isObject(state) && isObject(state.restartHandover) && Array.isArray(state.restartHandover.requesters)
    ? state.restartHandover.requesters.map(String)
    : []
  for (const id of live) if (id) out.add(id)
  const here = isObject(state) && isObject(state.bootHandover) && state.bootHandover.bootId === state.bootId
  if (here && Array.isArray(state.bootHandover.requesters)) {
    for (const id of state.bootHandover.requesters.map(String)) if (id) out.add(id)
  }
  return out
}

export function rememberRestartHandover(state, now = Date.now()) {
  if (!isObject(state)) return state
  const restart = isObject(state.restart) ? state.restart : null
  if (restart === null) return state
  if (!isFiniteNumber(restart.requestedAt)) return state
  const requesters = Array.isArray(restart.requesters)
    ? restart.requesters.filter((item) => isObject(item) && typeof item.sessionId === 'string').map((item) => item.sessionId)
    : []
  state.restartHandover = {
    requestedAt: restart.requestedAt,
    requesters,
    bySessionId: typeof restart.bySessionId === 'string' ? restart.bySessionId : null,
    at: now,
  }
  return state
}

export function writeState(filePath, state, now = Date.now()) {
  if (!isObject(state)) throw new TypeError('writeState requires a state object');
  // THE PHASE MAY NOT OUTLIVE THE CYCLE (2026-12-13, t15 / review t14 F-D).
  // The rule is the ONE below, asked here as well: a file can only ever say
  // "deferred" about a cycle that is really in it.
  settleOrphanPhase(state);
  // THE HANDOVER CARRIES THE CYCLE (t23): written while the cycle is still there,
  // readable after it is gone.
  rememberRestartHandover(state, now);
  state.updatedAt = now;

  // Serialize before touching the filesystem: a JSON failure must not leave a
  // limbo temp file behind.
  const payload = `${JSON.stringify(state, null, 2)}\n`;

  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });

  const tmpPath = `${filePath}.tmp-${randomBytes(6).toString('hex')}`;
  try {
    const fd = fs.openSync(tmpPath, 'w');
    try {
      fs.writeFileSync(fd, payload, 'utf8');
      try {
        fs.fsyncSync(fd);
      } catch {
        /* fsync is a durability nicety, not a correctness requirement */
      }
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmpPath, filePath);
  } catch (error) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      /* best effort cleanup */
    }
    throw error;
  }
  return state;
}

/**
 * Is a read-back `sleep` section the very ticket that was written?
 *
 * The section is flat (`version`, `armed`, `armedAt`, `countdownSeconds`,
 * `hostSession`): every field must be strictly equal on both sides and no side
 * may carry a field the other one does not have. `null`/absent both mean "no
 * ticket".
 *
 * @param {unknown} intended
 * @param {unknown} actual
 * @returns {boolean}
 */
function sameSleepSection(intended, actual) {
  const left = intended === undefined ? null : intended;
  const right = actual === undefined ? null : actual;
  if (left === null || right === null) return left === right;
  if (!isObject(left) || !isObject(right)) return false;
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  for (const key of keys) if (left[key] !== right[key]) return false;
  return true;
}

/**
 * DURABLY CONSUME A TICKET — the strict write entry, used ONLY for the one
 * shutdown consumption step (and anything else that cannot afford a "maybe").
 *
 * `writeState` above is the shared, forgiving writer and is left untouched:
 * fsync is a nicety it swallows, and it returns as soon as `renameSync`
 * returned. That is fine for ordinary checkpoints. It is NOT enough for the
 * one-time shutdown intent, because the command may only be issued after the
 * cleared ticket is certainly on disk:
 *
 *   1. the same atomic write as `writeState` (temp file in the same directory →
 *      write → fsync → close → rename over the target);
 *   2. fsync of the file is MANDATORY here: a failure throws and cleans up the
 *      temp file (disk still holds the old, armed record);
 *   3. on POSIX the directory itself is fsynced after the rename (the rename
 *      is what makes the new content visible; the directory fsync is what makes
 *      the rename durable on a power loss). Windows cannot fsync a directory
 *      handle, so that step exists only on POSIX;
 *   4. READ-BACK VERIFICATION: the target file is read again, parsed, and its
 *      `sleep` section is compared field by field with what was meant to be
 *      written. Anything else (unparseable, missing, different) is a failure.
 *
 * Every failure THROWS (nothing is swallowed here); the caller decides how to
 * roll back its in-memory state, and must not go on to issue the shutdown
 * command. On success `{ ok: true, path }` is returned.
 *
 * @param {string} filePath
 * @param {object} state
 * @param {number} [now]
 * @returns {{ ok: true, path: string }}
 */
export function writeStateStrict(filePath, state, now = Date.now()) {
  if (!isObject(state)) throw new TypeError('writeStateStrict requires a state object');
  // The same preparation as `writeState`: a file may never say "deferred"
  // without its cycle, and the cycle is carried while it is still there.
  settleOrphanPhase(state);
  rememberRestartHandover(state, now);
  state.updatedAt = now;

  // Serialize BEFORE touching the filesystem. `intended` is the serialized
  // form, so the comparison below is against exactly what was written (not
  // against a live object that could still change).
  const payload = `${JSON.stringify(state, null, 2)}\n`;
  const intended = JSON.parse(payload);
  const intendedSleep = intended !== null && typeof intended === 'object' ? intended.sleep : undefined;

  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });

  const tmpPath = `${filePath}.tmp-${randomBytes(6).toString('hex')}`;
  try {
    const fd = fs.openSync(tmpPath, 'w');
    try {
      fs.writeFileSync(fd, payload, 'utf8');
      // NOT optional here: without a durable file the rename may expose an
      // empty or partial one after a crash.
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmpPath, filePath);
    if (process.platform !== 'win32') {
      let dirFd = null;
      try {
        dirFd = fs.openSync(dir, 'r');
        fs.fsyncSync(dirFd);
      } finally {
        if (dirFd !== null) fs.closeSync(dirFd);
      }
    }

    // READ-BACK VERIFICATION: the ticket on disk must be exactly the one the
    // caller meant to write (for consumption: no ticket at all).
    const readBackText = fs.readFileSync(filePath, 'utf8');
    let readBack;
    try {
      readBack = JSON.parse(readBackText.replace(/^\uFEFF/, ''));
    } catch (parseError) {
      throw new Error(`writeStateStrict: read-back verification failed: ${filePath} is not valid JSON (${parseError && parseError.message ? parseError.message : parseError})`);
    }
    if (!isObject(readBack)) {
      throw new Error(`writeStateStrict: read-back verification failed: ${filePath} does not hold a state object`);
    }
    const actualSleep = readBack.sleep;
    if (!sameSleepSection(intendedSleep, actualSleep)) {
      throw new Error(`writeStateStrict: read-back verification failed: the sleep section of ${filePath} is not what was written`);
    }
  } catch (error) {
    // Best effort: the temp file must never be left behind. After a successful
    // rename it no longer exists, so this is a no-op for the later steps.
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      /* nothing left to clean up */
    }
    throw error;
  }
  return { ok: true, path: filePath };
}

/**
 * Register the current boot. A different `pid` means DSH was restarted, so any
 * session that was still running is converted into a pending resume.
 * Mutates `state` in place and returns `{ state, isNewBoot }`.
 *
 * A new boot is also a new RETRY BUDGET: every session starts the cycle with
 * `resumeAttempts = 0` (bug, 2026-11-13) — see the loop below.
 *
 * @param {object} state
 * @param {{ pid: number, now?: number }} options
 * @returns {{ state: object, isNewBoot: boolean }}
 */
export function beginBoot(state, { pid, now = Date.now(), resolveSession = null } = {}) {
  const samePid = state.bootPid != null && state.bootPid === pid;
  if (samePid) return { state, isNewBoot: false, droppedSubagentRequesters: 0, clearedSubagentSessions: 0 };

  state.bootId = randomUUID();
  state.bootPid = pid == null ? null : pid;
  state.bootStartedAt = now;
  state.updatedAt = now;

  // ① THE LEFTOVERS OF A BUILD THAT DID NOT KNOW THE RULE (2026-12-13).
  //
  // A pending session the host refused as subagent-owned can never be
  // resumed: the refusal is permanent ("session \"<id>\" is owned by subagent
  // routing"). It is cleared HERE, once, and the session is marked as a child,
  // so nothing picks it up again -- neither this boot nor the next one.
  let clearedSubagentSessions = 0;
  if (isObject(state.sessions)) {
    for (const entry of Object.values(state.sessions)) {
      if (!isObject(entry)) continue;
      const error = entry.lastResumeError;
      if (typeof error !== 'string' || !error.includes(SUBAGENT_OWNED_MARKER)) continue;
      if (entry.pendingResume === true) {
        entry.pendingResume = false;
        entry.pendingSince = null;
        clearedSubagentSessions += 1;
      }
      // AN ABANDONED CHILD IS NOT "INTERRUPTED" FOR EVER (t56, F4): clearing only
      // pendingResume left interrupted=true on these entries, so every reader saw
      // a recovery that never ends. It is not pending any more — clear both marks.
      entry.interrupted = false;
      entry.interruptedAt = null;
      pushReason(entry, SUBAGENT_OWNER_REASON);
      entry.updatedAt = now;
    }
  }

  // ONLY THE SESSION THAT ASKED FOR THE RESTART CONTINUES (bug, 2026-11-23).
  //
  // The contract (README §1) is "every requester is woken afterwards" — nothing
  // promises that a conversation which merely happened to be RUNNING when the
  // request arrived gets woken. Builds up to 0.9.13 queued all of them, and the
  // restart gate then waited (minutes) for those very conversations to go idle:
  // by the time the host was killed they had FINISHED their turn, so the
  // continuation message was a wake-up out of nowhere. The user reported exactly
  // that ("重启之后会把没发起重启的会话唤醒").
  //
  // So this boot asks WHO ASKED. With a restart record it only converts
  // requesters (resume !== false) into `pendingResume`; a bystander is recorded
  // as interrupted and left quiet. Without a restart record (a crash) nothing
  // changed: a session that was mid-turn there is still recovered, because that
  // loss was what 0.9.10 set out to fix.
  const requesters = isObject(state.restart) && Array.isArray(state.restart.requesters)
    ? state.restart.requesters
    : null;

  // ② THE REQUESTERS THAT NAME A CHILD SESSION ARE DROPPED (2026-12-13).
  //
  // A child session is not a conversation: the host refuses it for ever, so a
  // request that names one is a request nobody can honour. It is taken out of
  // the list BEFORE the wake-up rule is computed, so it takes no part in the
  // retry budget either.
  let droppedSubagentRequesters = 0;
  if (requesters !== null) {
    const kept = [];
    for (const item of requesters) {
      const id = isObject(item) && item.sessionId != null ? String(item.sessionId) : '';
      if (id !== '' && isSubagentSession(state, id, { resolveSession })) {
        droppedSubagentRequesters += 1;
        continue;
      }
      kept.push(item);
    }
    if (droppedSubagentRequesters > 0) {
      if (isObject(state.restart)) {
        state.restart.requesters = kept;
        const bySessionId = state.restart.bySessionId;
        if (typeof bySessionId === 'string' && bySessionId !== '' && isSubagentSession(state, bySessionId, { resolveSession })) {
          state.restart.bySessionId = null;
        }
        state.updatedAt = now;
      }
    }
  }

  // THE CYCLE WAKES A SESSION ONLY IF THE SESSION IS REGISTERED FOR IT
  // (2026-12-13, step 2).
  //
  // ONE function answers that question for the whole plugin
  // ({@link willBeResumed}), so the boot recovery, the pill and the status
  // report cannot disagree about who will be woken. The rule it replaces read
  // the requesters here, in the boot, a second time - and a second reading is
  // a second answer.
  //
  // WITHOUT A CYCLE THERE IS NOTHING TO JOIN: a boot with no restart record is
  // a CRASH, and the session that was working then is recovered (bug,
  // 2026-11-12) - that is not a cycle waking it.
  //
  // THE QUESTION IS "IS THERE A CYCLE?", NOT "IS THERE A REQUESTER LIST?".
  // A checkpoint written by a build that kept no requester list still names
  // the session the cycle belongs to (`bySessionId`), and the ONE function
  // reads that as the participants of that cycle. Asking the list instead
  // would give a second answer for the same file - and the legacy file would
  // wake everybody, which is the very bug this rule replaced (bug,
  // 2026-11-23).
  /**
   * WHO DOES THE BOOT WAKE? (2026-12-13, t17 — review T11-F1)
   *
   * TWO QUESTIONS, TWO ANSWERS. "Who is on the pending cycle's list?" is a
   * question about a REQUEST; "who was working when the host went away?" is a
   * question about a CRASH. They used to be answered by ONE expression, and the
   * second one lost:
   *
   *   - no restart record at all            → everybody (the old default);
   *   - a restart record with NOBODY on it  → **everybody too**.
   *
   * The second line is the regression this fixes. The predicate asked "is there
   * a cycle OBJECT?", and an emptied cycle still answers yes: a cycle whose
   * requesters were all dropped (a consumed one, or one whose only requesters
   * were child sessions) is an object with an EMPTY participant list, so
   * `willBeResumed` said "no" for every session on the machine, the boot marked
   * all of them as bystanders, and nothing was recovered - the field report
   * after the t11 restart was `recoveredSessions: []` with two sessions that
   * had been waiting for exactly that restart.
   *
   * SO THE QUESTION IS "IS THERE ANYBODY ON THE LIST?", not "is there a list
   * object". One reading of the list ({@link cycleParticipants}) answers both.
   *
   * @param {string} sessionId
   * @returns {boolean} whether this session is woken by the boot
   */
  const wakesOnBoot = (sessionId) => {
    if (!isObject(state.restart)) return true;
    if (cycleParticipants(state).length === 0) return true;
    return willBeResumed(state, sessionId);
  };

  /** @deprecated kept for the one call site below; use {@link wakesOnBoot}. */
  const wakesUp = (sessionId) => wakesOnBoot(sessionId);

  // A CHILD SESSION IS NEVER WOKEN (2026-12-13): the host refuses it, so a
  // wake-up would fail for ever and would eat the retry budget of the boot.
  const wakesThis = (sessionId) => wakesOnBoot(sessionId) && !isSubagentSession(state, sessionId, { resolveSession });

  if (isObject(state.sessions)) {
    for (const [sessionId, entry] of Object.entries(state.sessions)) {
      if (!isObject(entry)) continue;
      // A bystander mark written by an EARLIER build is taken out of the queue
      // here: leaving it would wake the session once more, on the first boot
      // after the upgrade.
      if (
        entry.pendingResume === true
        && !wakesOnBoot(sessionId)
        && Array.isArray(entry.reasons)
        && entry.reasons.includes(RESTART_BYSTANDER_REASON)
      ) {
        entry.pendingResume = false;
        entry.pendingSince = null;
        entry.updatedAt = now;
      }
      // A CHILD SESSION IS NEVER QUEUED (2026-12-13): the host refuses it, so
      // a pending mark on it is a mark nothing can honour.
      if (entry.pendingResume === true && isSubagentSession(state, sessionId, { resolveSession })) {
        entry.pendingResume = false;
        entry.pendingSince = null;
        entry.updatedAt = now;
      }
      // THE RETRY BUDGET BELONGS TO THIS BOOT (bug, 2026-11-13).
      //
      // WHY: the counter was only reset in `markPendingResume` and in an
      // explicit `continuum_recover_now(force: true)`. A session that was NOT
      // running at the boot and got no new pending work therefore never got a
      // new budget — and one TRANSIENT failure (another plugin was broken for
      // a minute) disabled the recovery of that session FOR EVER: the counter
      // stayed at the cap, every later boot refused the session with
      // `resume-attempts-exhausted`, and the user could not recover it by hand.
      // (Field report 2026-11-13: session-9fef9189, two days of "nothing".)
      //
      // THE RULE: a boot is a new cycle, and a new cycle brings a new budget.
      // The counter is reset HERE and NOWHERE ELSE — inside the recovery the
      // cap of THIS boot must still bite, or a broken session would be retried
      // for ever.
      //
      // `lastResumeError` is KEPT: the reason of the last failure stays
      // visible in `continuum_status`.
      entry.resumeAttempts = 0;
      if (entry.running !== true) continue;
      entry.running = false;
      entry.runningSince = null;
      entry.interrupted = true;
      entry.interruptedAt = now;
      if (!wakesThis(sessionId)) {
        // A BYSTANDER: recorded, reported, and left quiet. The restart was not
        // its idea, so the boot does not start a turn for it.
        //
        // THE REASON IS WRITTEN DOWN (2026-12-13, t17 — review T11-F1). This
        // branch is the one place a boot CLEARS a pending mark without a resume,
        // and it used to clear it silently: the entry came out with
        // `pendingResume: false` and nothing saying why, so "the restart did not
        // bring my session back" could not be explained afterwards. Every clear
        // now carries its reason, and it is the same word the cleanup above uses.
        pushReason(entry, RESTART_BYSTANDER_REASON);
        entry.pendingResume = false;
        entry.pendingSince = null;
        entry.updatedAt = now;
        continue;
      }
      entry.pendingResume = true;
      entry.pendingSince = now;
      // WHERE THIS PENDING WORK COMES FROM (bug, 2026-11-12): the host
      // restarted while this session was working, so the USER's turn was cut in
      // half. That is not the same as "the plugin took this goal away" — the
      // goal may well be finished now, but the user still has an unanswered
      // question, so this session still deserves its continuation message.
      entry.pendingSource = PENDING_SOURCES.BOOT_INTERRUPTED;
      entry.updatedAt = now;
    }
  }

  // THE LEDGER OF THE OLD PROCESS IS SETTLED BY THIS BOOT (2026-12-13, review
  // F2).
  //
  // The ledger says what the PROCESS still owed (a manifest written under it, a
  // module the host could not swap, a copy that drifted). A new process reads
  // the manifests again and can swap the modules, so the debts of the old
  // process are settled BY the boot - and the new process starts with an empty
  // ledger. Before the move the ledger died with the cycle, so this is the
  // same behaviour, said in the place the ledger now lives.
  if (state.needsProcess !== undefined) {
    delete state.needsProcess;
    state.updatedAt = now;
  }

  // THE ANSWER IS WRITTEN DOWN, NEVER INFERRED LATER (2026-12-13, t17).
  //
  // "Why did nobody come back?" was answerable only by re-reading the code: the
  // boot woke or did not wake, and it said nothing about WHICH rule it used.
  // The count below is the one place that answer survives, and it is reported
  // by the caller together with the recovery results.
  const bootWakeRule = bootWakeRuleOf(state);
  return { state, isNewBoot: true, droppedSubagentRequesters, clearedSubagentSessions, bootWakeRule };
}

/**
 * Get (or lazily create) the checkpoint entry for a session.
 * Mutates `state` in place.
 *
 * @param {object} state
 * @param {string} sessionId
 * @returns {object} the entry
 */
export function entryFor(state, sessionId) {
  if (!isObject(state.sessions)) state.sessions = {};
  hardenSessionMap(state.sessions);
  const key = String(sessionId);
  // ONLY the own property is read: a bare `state.sessions[sessionId]` would
  // hand out `Object.prototype` itself for the id `__proto__`, and every
  // field written on it would land in the prototype of the whole process.
  const existing = ownSessionEntry(state.sessions, key);
  if (existing) return existing;
  const entry = defaultEntry(sessionId, Date.now());
  // `defineProperty` and not an assignment: an assignment to the key
  // `__proto__` would rewrite the prototype of the map instead of storing
  // the entry.
  setSessionEntry(state.sessions, key, entry);
  return entry;
}

/** @param {object} entry @param {string} reason */
export function pushReason(entry, reason) {
  if (!Array.isArray(entry.reasons)) entry.reasons = [];
  if (entry.reasons[entry.reasons.length - 1] === reason) return;
  entry.reasons.push(reason);
  if (entry.reasons.length > ENTRY_REASONS_LIMIT) {
    entry.reasons.splice(0, entry.reasons.length - ENTRY_REASONS_LIMIT);
  }
}

/**
 * Mark a session as actively running an agent turn.
 *
 * `pendingResume` / `pendingSince` are deliberately NOT cleared: a session that
 * asked for a restart and keeps working (or receives a new message) must still
 * be resumed once the host comes back.
 *
 * Mutates `state` in place and returns it.
 *
 * @param {object} state
 * @param {{ sessionId: string, goalId?: string|null, goalRevision?: number|null, reason?: string, now?: number }} options
 * @returns {object} state
 */
export function markRunning(state, { sessionId, goalId, goalRevision, reason, now = Date.now() } = {}) {
  if (!sessionId) return state;
  const entry = entryFor(state, sessionId);
  // A REBUILT ENTRY GETS ITS RECOVERY EVIDENCE BACK (t47): if the host starts a
  // new turn and the entry was gone (deleted by an idle transition, rebuilt from
  // scratch), the boot's record of what happened to this session is taken from
  // the recovery ledger — the entry can die, the evidence cannot.
  try {
    const ledger = isObject(state.recoveryLedger) ? ownSessionEntry(state.recoveryLedger, String(sessionId)) : null;
    if (isObject(ledger) && entry.lastRecoveryAction == null) {
      entry.lastRecoveryAction = typeof ledger.action === 'string' ? ledger.action : null;
      entry.lastRecoveryDetail = typeof ledger.detail === 'string' ? ledger.detail : null;
      if (!(Number(entry.resumeAttempts) > 0)) entry.resumeAttempts = 1;
    }
  } catch {
    /* an unreadable ledger never blocks a turn */
  }
  // THE TURN STARTED -- a real event of this session. But only on the
  // TRANSITION: the host pulses `agent/status` every few seconds per
  // session, so this function is called again and again while the turn
  // runs. A heartbeat is not activity, and stamping it would keep a stuck
  // session looking fresh for ever (the whole point of the stalled marker).
  const wasRunning = entry.running === true;
  entry.running = true;
  entry.runningSince = now;
  if (!wasRunning) entry.lastEventAt = now;
  entry.interrupted = false;
  entry.interruptedAt = null;
  entry.updatedAt = now;
  entry.lastResumeAt = entry.lastResumeAt ?? null;

  if (goalId != null || goalRevision != null) {
    entry.goal = {
      goalId: goalId == null ? entry.goal?.goalId ?? null : String(goalId),
      goalRevision: isFiniteNumber(goalRevision) ? goalRevision : entry.goal?.goalRevision ?? null,
      phase: entry.goal?.phase ?? null,
      updatedAt: now,
    };
  }
  if (typeof reason === 'string' && reason.trim()) pushReason(entry, reason.trim());

  state.updatedAt = now;
  return state;
}

/**
 * Mark a session as finished/idle. Entries with no goal and no pending resume
 * are removed to keep the checkpoint small.
 * Mutates `state` in place and returns it.
 *
 * @param {object} state
 * @param {string} sessionId
 * @param {{ now?: number }} [options]
 * @returns {object} state
 */
export function markIdle(state, sessionId, { now = Date.now(), releaseRequester = false } = {}) {
  if (!sessionId || !isObject(state.sessions)) return state;
  hardenSessionMap(state.sessions);
  const key = String(sessionId);
  // ONLY the own property is read: for the id `__proto__` a bare read would
  // hand out `Object.prototype`, and the writes below would land in the
  // prototype of the whole process.
  const entry = ownSessionEntry(state.sessions, key);
  if (!entry) return state;
  // THE TURN ENDED -- a real event of this session, and again only on the
  // TRANSITION: an idle session is pulsed by the host as well, and that
  // pulse is not activity either.
  const wasRunning = entry.running === true;
  entry.running = false;
  entry.runningSince = null;
  entry.updatedAt = now;
  if (wasRunning) entry.lastEventAt = now;
  state.updatedAt = now;
  // A handoff record must survive an idle transition: it is what keeps an
  // over-limit session out of the automatic resume path forever.
  if (isObject(entry.handoff)) return state;
  // THE SESSION THAT ASKED FOR THE RESTART CONTINUES AFTER IT (user decision,
  // 2026-12-03). Its turn just ended, but the restart it asked for has not been
  // carried out yet: dropping the record here made the boot recovery blind to
  // exactly the session that asked to continue. The record stays and the
  // pending work is written down until the restart is consumed or cancelled.
  //
  // "IS THIS SESSION ONE THE CYCLE WILL WAKE?" IS ASKED IN ONE PLACE
  // ({@link willBeResumed}, 2026-12-13, step 2). It used to be answered here
  // by reading the requesters array a second time - and a second reading is a
  // second answer: this one counted a requester that asked NOT to be resumed,
  // and it missed the owner of a checkpoint written by a build that kept no
  // requester list.
  const requestedAt = isObject(state.restart) && isFiniteNumber(state.restart.requestedAt)
    ? state.restart.requestedAt
    : null;
  // ONLY THE RESTART THAT IS STILL WAITING COUNTS (age bound, same as the
  // adoption's own limit): a request of nine days ago must not keep a session
  // in the recovery for ever — the user's locked goal stays locked.
  const askedForRestart = !releaseRequester
    && requestedAt !== null
    && now - requestedAt <= RESTART_REQUESTER_KEEP_MS
    && willBeResumed(state, key);
  if (askedForRestart) {
    if (entry.pendingResume !== true) {
      entry.pendingResume = true;
      entry.pendingSince = now;
    }
    return state;
  }
  // A REQUESTER IS NOT DELETED IN THE SAME BOOT THAT WOKE IT (2026-12-13, t24).
  //
  // This line is housekeeping: an entry with nothing pending and no goal is not
  // worth keeping. But a requester that the boot has just woken has no
  // `pendingResume` any more BY DESIGN - the recovery cleared it when it
  // succeeded - so the housekeeping deleted exactly the entry the restart had
  // just brought back, and the field report was "my session is in no state".
  //
  // The keep is bounded by the same age bound the request itself uses, so it
  // cannot resurrect an entry for ever.
  // THE SNAPSHOT FIRST, THE LIVE RECORD SECOND (t26 / F2): the boot decides with
  // what was there when it started, not with whatever a cancel left behind.
  // THE SNAPSHOT COUNTS ONLY IN THE BOOT THAT TOOK IT (t57, F5): bootHandover is
  // a snapshot of THIS boot's handover. A file that still carries the snapshot of
  // an earlier boot (the request was settled or cancelled since) must not keep
  // the requester entry alive for an hour in a later boot. Same boot: still the
  // first answer (t26 / F2).
  const bootHandoverHere = isObject(state.bootHandover) && state.bootHandover.bootId === state.bootId
  const requestRecord = bootHandoverHere
    ? state.bootHandover
    : (isObject(state.restartHandover) ? state.restartHandover : null);
  const handoverAt = requestRecord !== null && isFiniteNumber(requestRecord.requestedAt)
    ? requestRecord.requestedAt
    : null;
  // ONLY WHEN THE CYCLE IS GONE. While a request is still open, the
  // `askedForRestart` branch above already decides, and a withdrawal must be
  // able to release the session it released (t24: the first version of this
  // keep looked at the handover alone and made every cancellation keep its
  // entry for an hour).
  const inTheRequest = state.restart === null
    && handoverAt !== null
    && now - handoverAt <= RESTART_REQUESTER_KEEP_MS
    && Array.isArray(requestRecord.requesters)
    && requestRecord.requesters.includes(key);
  // A SESSION THE RECOVERY JUST HANDLED IS NOT HOUSEKEEPING (t52, M5). The
  // request-age cap above (60 min) is a rule about an old REQUEST, not about a
  // recovery that happened a second ago: in gen 1265 the request waited 108
  // minutes, so after the boot woke the session this very line deleted its entry
  // and with it the record of what the recovery had done. The recovery ledger
  // (state.recoveryLedger, written by setRecoveryOutcome) is the fact; it is kept
  // for one day after the recovery so the entry cannot be deleted underneath it.
  // ONLY A RECOVERY OF *THIS* BOOT PROTECTS THE ENTRY (t53, M7): the ledger keeps
  // records across boots (and is readable for a day), but a session recovered by
  // the PREVIOUS boot is ordinary history for this one — its entry is housekept
  // as usual. The record carries the bootId it was written under.
  const recovered = isObject(state.recoveryLedger) ? ownSessionEntry(state.recoveryLedger, key) : null
  const recoveredBoot = isObject(recovered) && typeof recovered.bootId === 'string' && recovered.bootId !== '' ? recovered.bootId : null
  const recoveredRecently = isObject(recovered) && isFiniteNumber(recovered.at) && now - recovered.at <= RECOVERY_ENTRY_KEEP_MS
    && recoveredBoot !== null && recoveredBoot === state.bootId
  if (!entry.pendingResume && !entry.goal && !inTheRequest && !recoveredRecently) delete state.sessions[key];
  // The delete may have taken the shadow of the inherited `__proto__`
  // accessor with it: put it back.
  hardenSessionMap(state.sessions);
  return state;
}

/**
 * Mark a session as needing a resume after a restart/interruption.
 * Mutates `state` in place and returns it.
 *
 * @param {object} state
 * @param {{ sessionId: string, reason?: string, goalId?: string|null, goalRevision?: number|null, source?: string, now?: number }} options
 * @returns {object} state
 */
export function markPendingResume(state, { sessionId, reason, goalId, goalRevision, source, now = Date.now() } = {}) {
  if (!sessionId) return state;
  const entry = entryFor(state, sessionId);
  const wasPending = entry.pendingResume === true;
  entry.running = false;
  entry.runningSince = null;
  entry.pendingResume = true;
  entry.resumeAttempts = 0;
  entry.lastResumeError = null;
  // A NEW PENDING RESUME STARTS WITHOUT THE "PAUSED BY US" CLAIM (t54, H6); the
  // adoption sets it again when its own pause owned the goal's quiet.
  entry.goalPausedByUs = false;
  entry.pendingSince = now;
  entry.updatedAt = now;
  // THE SESSION ASKED FOR A RESTART -- a real event of this session.
  entry.lastEventAt = now;
  // WHERE THIS PENDING WORK COMES FROM (bug, 2026-11-12). The marker says what
  // the pending work is ABOUT: an interrupted turn of the user (the boot cut it
  // short) or a goal that has to be given back. The two are answered
  // differently when the goal is finished.
  if (typeof source === 'string' && source.trim()) entry.pendingSource = source.trim();

  if (typeof reason === 'string' && reason.trim()) {
    pushReason(entry, reason.trim());
    entry.interrupted = true;
    if (!wasPending || entry.interruptedAt == null) entry.interruptedAt = now;
  }
  if (goalId != null || goalRevision != null) {
    entry.goal = {
      goalId: goalId == null ? entry.goal?.goalId ?? null : String(goalId),
      goalRevision: isFiniteNumber(goalRevision) ? goalRevision : entry.goal?.goalRevision ?? null,
      phase: entry.goal?.phase ?? null,
      updatedAt: now,
    };
  }

  state.updatedAt = now;
  return state;
}

/**
 * THE REASON A BYSTANDER CARRIES (bug, 2026-11-23).
 *
 * A restart belongs to the session that ASKED for it. Every OTHER conversation
 * that happened to be running when the request arrived is a bystander: it is
 * written down as interrupted (so `continuum_status` can report it) but it is
 * NEVER queued for recovery — waking it would cost a whole round of work that
 * nobody asked for, and the user sees it as "the session woke up by itself".
 *
 * The string is exported as the single source of truth: the restart tool writes
 * it, `beginBoot` recognises the marks of earlier builds by it.
 */
export const RESTART_BYSTANDER_REASON = 'interrupted by a restart another session requested';

/**
 * WHY AN ENTRY EXISTS THAT NOBODY MARKED (2026-12-13, t20).
 *
 * A requester can outlive its own entry: the entry is dropped when it is neither
 * pending nor carrying a goal, while the REQUEST for the restart is still open.
 * The boot creates the entry again so the session can be tried, and this reason
 * is what tells a reader later that the entry came from the request, not from a
 * silent idle conversation.
 */
export const RESTART_REQUESTER_REASON = 'asked for the restart that interrupted the host';

/**
 * WHY AN ENTRY EXISTS FOR A CAPTAIN WHOSE TEAM THIS RESTART PAUSED (2026-12-30).
 *
 * The pause ledger is the fact: the team was confirmed paused by this plugin for
 * this restart, so its captain must come back even when the checkpoint entry was
 * already cleaned up by an idle transition (the captain was not the requester
 * and had no host goal). This reason records where the wake-up came from.
 */
export const RESTART_PAUSED_TEAM_REASON = 'captain of a team paused by this restart: the team is returned after the restart';

/**
 * THE REASON A ZOMBIE PENDING MARK IS DROPPED (2026-12-13, t20 — review T11-F2).
 *
 * A `pendingResume` that the host keeps refusing ("that session does not exist")
 * is not pending work — it is a queue slot nobody can ever honour, and it kept
 * waking the boot for weeks (`mnemon-run-v1-…` in the field report). After
 * {@link ZOMBIE_PENDING_ATTEMPTS} consecutive refusals the mark is DROPPED and
 * this reason is written, so the next reader knows it was deliberate.
 */
export const SESSION_GONE_REASON = 'the host no longer has this session: dropped from the recovery queue'

/**
 * WRITE THE RULE THE BOOT USED THIS TIME (2026-12-13, t20 — review T11-F1).
 *
 * A readable record, on purpose: `rule` ("no-cycle" / "empty-cycle" / "cycle" /
 * "unknown"), WHICH conversations it added that no entry was carrying, and the
 * candidate list it ended up with. A reader who asks "why did this boot wake
 * these and not those" gets an answer from the file instead of from the code.
 *
 * @param {object} state
 * @param {{ rule: string, requestersAdded?: string[], pausedTeamCaptainsAdded?: string[], candidates?: string[], now?: number }} input
 * @returns {object} state
 */
export function setBootWake(state, { rule, requestersAdded = [], pausedTeamCaptainsAdded = [], candidates = [], now = Date.now() } = {}) {
  if (!isObject(state)) return state
  state.bootWake = {
    rule: typeof rule === 'string' && rule !== '' ? rule : 'unknown',
    // THE REASON, in the reader's words: the cycle is the authority when it has
    // anybody on it, and a boot with no (or an empty) cycle is the old default.
    // Beside the rule's own list, captains of teams this restart SOFT-PAUSED are
    // woken too (their pause ledger is the fact) — the copy says so instead of
    // pretending only the rule's participants ever come back.
    why: (rule === 'cycle'
      ? 'a restart cycle is open: only its participants are woken'
      : 'no cycle (or nobody on it): every session that was working is woken')
      + ', plus the captains of the teams this restart soft-paused (their confirmed pause ledger names them)',
    requestersAdded: (Array.isArray(requestersAdded) ? requestersAdded : []).map(String),
    // CAPTAINS OF PAUSED TEAMS HAVE THEIR OWN FIELD (2026-12-30, T4-F3): they
    // are not requesters and must not be read as such.
    pausedTeamCaptainsAdded: (Array.isArray(pausedTeamCaptainsAdded) ? pausedTeamCaptainsAdded : []).map(String),
    candidates: (Array.isArray(candidates) ? candidates : []).map(String),
    at: isFiniteNumber(now) ? now : Date.now(),
  }
  return state
}

/** How many "this session does not exist" answers before the mark is dropped. */
export const ZOMBIE_PENDING_ATTEMPTS = 3

/**
 * DOES THIS FAILURE SAY THE SESSION IS GONE (and not "not yet")?
 *
 * Deliberately narrow: only the phrases a session controller actually returns
 * for a session that does not exist count. A timeout, a busy controller or a
 * thrown error is NOT "gone" - those are retryable and must keep their mark.
 *
 * @param {unknown} text
 * @returns {boolean}
 */
export function looksLikeSessionGone(text) {
  if (typeof text !== 'string' || text === '') return false
  const value = text.toLowerCase()
  return /session\s*\/\s*not-found/.test(value)
    || value.includes('session not found')
    || value.includes('no such session')
    || value.includes('unknown session')
}

/**
 * A SESSION THE HOST OWNS BY SUBAGENT ROUTING (2026-12-13, restart cycle).
 *
 * A delegated child has no inbox of its own: the host's
 * `sessionController.resolveAgent` refuses it with
 * `session/agent-busy: session "<id>" is owned by subagent routing`. Such a
 * session can therefore NEVER be resumed, and it must never appear in
 * `state.restart.requesters`, in `state.sessions[*].pendingResume` or in the
 * list of recoverable sessions.
 *
 * The refusal is permanent, so the checkpoint remembers it: the reason below is
 * the mark, and the host's own words are the evidence it is read back from.
 */
export const SUBAGENT_OWNER_REASON = 'subagent-owner';

/** The words the host uses when it refuses a session owned by subagent routing. */
export const SUBAGENT_OWNED_MARKER = 'owned by subagent routing';

/**
 * Whether this session is one the host owns by subagent routing.
 *
 * THREE SOURCES, ONE ANSWER (2026-12-13, review F8):
 *
 *   1. the mark this plugin wrote down itself ({@link SUBAGENT_OWNER_REASON});
 *   2. the host's own refusal, remembered in `lastResumeError` ("... is owned
 *      by subagent routing"). This is how the leftovers of a build that did not
 *      know the rule are recognised;
 *   3. THE IDENTITY (the root-session rule of `lib/identity.js`): a session
 *      the host knows as a delegated child IS a child - even if nobody ever
 *      refused to resume it. The old code only knew about the sessions that
 *      had been refused, so a leftover child id nobody had touched yet was
 *      taken for a root conversation and was put into the resume list.
 *
 * The identity is asked through the `resolveSession` seam - the same resolver
 * `rootSessionIdOf` walks the parent chain with. Without it (a caller that
 * cannot reach the host) the answer falls back to the two written marks.
 *
 * @param {object} state
 * @param {string} sessionId
 * @param {{ resolveSession?: ((sessionId: string) => ({ origin?: string|null, parentSession?: string|null }|null))|null }} [options]
 * @returns {boolean}
 */
export function isSubagentSession(state, sessionId, { resolveSession = null } = {}) {
  try {
    if (!sessionId) return false;
    const id = String(sessionId);
    // ③ THE IDENTITY (the root-session rule).
    const identity = readSessionIdentity(resolveSession, id);
    if (identity !== null) {
      const root = rootSessionIdOf({
        id,
        origin: identity.origin,
        parentId: identity.parentSession,
      }, resolveSession);
      // The root is another session: this one is a delegated child. The root
      // is this session: it is a root conversation. `null` means the chain
      // could not be walked - unknown, so the written marks still get a say.
      if (root !== null) return root !== id;
    }
    if (!isObject(state) || !isObject(state.sessions)) return false;
    const entry = ownSessionEntry(state.sessions, id);
    if (!entry) return false;
    if (Array.isArray(entry.reasons) && entry.reasons.includes(SUBAGENT_OWNER_REASON)) return true;
    const error = entry.lastResumeError;
    return typeof error === 'string' && error.includes(SUBAGENT_OWNED_MARKER);
  } catch {
    return false;
  }
}

/**
 * WHAT THE HOST KNOWS ABOUT A SESSION (the identity seam).
 *
 * @param {((sessionId: string) => any)|null} resolveSession
 * @param {string} sessionId
 * @returns {{ origin: string|null, parentSession: string|null }|null} null when
 *   the host cannot be asked about this session
 */
function readSessionIdentity(resolveSession, sessionId) {
  if (typeof resolveSession !== 'function') return null;
  try {
    const raw = resolveSession(sessionId);
    if (!raw || typeof raw !== 'object') return null;
    const origin = typeof raw.origin === 'string' && raw.origin !== '' ? raw.origin : null;
    const parentSession = raw.parentSession != null && raw.parentSession !== ''
      ? String(raw.parentSession)
      : null;
    return { origin, parentSession };
  } catch {
    return null;
  }
}

/**
 * RECORD A RESTART THAT INTERRUPTED A CONVERSATION WHICH DID NOT ASK FOR IT.
 *
 * Not `markPendingResume`: that one QUEUES the session for recovery. A bystander
 * is only written down — `interrupted`, a reason, the last event time — and its
 * queued state is cleared, so a boot recovery leaves it quiet.
 *
 * `running` is deliberately NOT flipped to false here: this is called while the
 * conversation may still be working, and the honest record of a live turn is
 * `running: true`. `markIdle` takes it down when the turn really ends.
 *
 * Mutates `state` in place and returns it.
 *
 * @param {object} state
 * @param {{ sessionId: string, reason?: string, goalId?: string|null, now?: number }} options
 * @returns {object} state
 */
export function recordInterruptedByRestart(state, { sessionId, reason, goalId, now = Date.now() } = {}) {
  if (!sessionId) return state;
  const entry = entryFor(state, sessionId);
  if (typeof reason === 'string' && reason.trim()) pushReason(entry, reason.trim());
  entry.interrupted = true;
  if (entry.interruptedAt == null) entry.interruptedAt = now;
  // A bystander is NOT pending: the boot recovery must not wake it.
  entry.pendingResume = false;
  entry.pendingSince = null;
  entry.lastEventAt = now;
  entry.updatedAt = now;
  if (goalId != null) {
    entry.goal = {
      goalId: String(goalId),
      goalRevision: entry.goal?.goalRevision ?? null,
      phase: entry.goal?.phase ?? null,
      updatedAt: now,
    };
  }
  state.updatedAt = now;
  return state;
}

/**
 * WHERE THE PENDING WORK OF A SESSION COMES FROM (bug, 2026-11-12).
 *
 * The marker is written by the code that made the session pending:
 * `beginBoot` → 'boot-interrupted' (the host restarted while the session was
 * working), the adoption → 'adoption' (the plugin took this goal away), the
 * restart requester → 'restart-requested', the disposed agent → 'disposed'.
 *
 * A state file of an older build carries no marker, so the source is DERIVED
 * from the evidence the state itself holds — and the question is not "is there
 * a record?" but "WHICH EVENT IS THE NEWER ONE?" (bug, 2026-11-12):
 * - the pending work was made pending at `pendingSince`; a disarm (or the
 *   legacy park) happened at `disarmedAt` / `parkedAt`. The LATER of the two is
 *   the reason for this pending work — an older record cannot be the cause of a
 *   later interruption.
 * - `pendingSince` newer than the record ⇒ the session was interrupted
 *   mid-turn ⇒ 'boot-interrupted' (it still deserves its continuation message).
 * - the record newer (or as new) ⇒ the pending work is about the goal ⇒
 *   'adoption' (a finished goal has nothing to give back ⇒ quiet).
 * - no record at all ⇒ interrupted mid-turn ⇒ 'boot-interrupted'.
 *
 * WHY NOT A BLUNT DEFAULT: defaulting everything to 'adoption' would
 * silently drop the question of a session that a restart cut short (the cost
 * that is data loss); defaulting everything to 'boot-interrupted' would wake
 * the very sessions this task is about (the records in the field are adopted
 * ones). Asking which event is newer keeps BOTH: an adopted goal stays quiet,
 * an interrupted turn still gets its answer.
 *
 * @param {object} state
 * @param {string} sessionId
 * @returns {string} the source of the pending work
 */
export function pendingSourceOf(state, sessionId) {
  const sessions = isObject(state) && isObject(state.sessions) ? state.sessions : {};
  const entry = ownSessionEntry(sessions, String(sessionId));
  const marker = entry?.pendingSource;
  if (typeof marker === 'string' && marker.trim()) return marker.trim();
  const disarmed = disarmedRecord(state, sessionId);
  const parked = parkedRecord(state, sessionId);
  const recordAt = isFiniteNumber(disarmed?.disarmedAt)
    ? disarmed.disarmedAt
    : (isFiniteNumber(parked?.parkedAt) ? parked.parkedAt : null);
  if (recordAt === null) return PENDING_SOURCES.BOOT_INTERRUPTED;
  const pendingSince = isFiniteNumber(entry?.pendingSince) ? entry.pendingSince : null;
  if (pendingSince !== null && pendingSince > recordAt) return PENDING_SOURCES.BOOT_INTERRUPTED;
  return PENDING_SOURCES.ADOPTION;
}

/**
 * Forget a session entirely.
 * Mutates `state` in place and returns it.
 *
 * @param {object} state
 * @param {string} sessionId
 * @returns {object} state
 */
export function clearSession(state, sessionId) {
  if (!sessionId || !isObject(state.sessions)) return state;
  hardenSessionMap(state.sessions);
  const key = String(sessionId);
  const isOwn = Object.prototype.hasOwnProperty.call(state.sessions, key);
  const value = isOwn ? state.sessions[key] : undefined;
  // The shadow of the inherited `__proto__` accessor is not a session:
  // clearing it must not look like a state change.
  if (isOwn && value !== undefined) {
    delete state.sessions[key];
    state.updatedAt = Date.now();
  }
  hardenSessionMap(state.sessions);
  return state;
}

/**
 * Record (or clear, with `goalId: null`) the goal attached to a session.
 * Mutates `state` in place and returns it.
 *
 * @param {object} state
 * @param {string} sessionId
 * @param {{ goalId?: string|null, goalRevision?: number|null, phase?: string|null, now?: number }} options
 * @returns {object} state
 */
export function setGoal(state, sessionId, { goalId, goalRevision = null, phase = null, now = Date.now() } = {}) {
  if (!sessionId) return state;
  const entry = entryFor(state, sessionId);
  if (goalId == null) {
    entry.goal = null;
  } else {
    entry.goal = {
      goalId: String(goalId),
      goalRevision: isFiniteNumber(goalRevision) ? goalRevision : null,
      phase: typeof phase === 'string' ? phase : null,
      updatedAt: now,
    };
  }
  // THE GOAL OF THIS SESSION CHANGED -- a real event of this session.
  entry.lastEventAt = now;
  entry.updatedAt = now;
  state.updatedAt = now;
  return state;
}

/**
 * Record what the last recovery attempt did for a session. This is the
 * self-reporting half of the boot recovery: every attempt (including a plain
 * early return) leaves an action plus a short detail behind, so
 * `continuum_status` can explain why a session did not continue.
 *
 * Mutates `state` in place and returns it.
 *
 * @param {object} state
 * @param {string} sessionId
 * @param {{ action?: string|null, detail?: string|null, now?: number }} options
 * @returns {object} state
 */
export function setRecoveryOutcome(state, sessionId, { action = null, detail = null, now = Date.now() } = {}) {
  if (!sessionId) return state;
  const entry = entryFor(state, sessionId);
  entry.lastRecoveryAction = typeof action === 'string' && action.length > 0 ? action : null;
  entry.lastRecoveryDetail = typeof detail === 'string' && detail.length > 0 ? detail : null;
  entry.updatedAt = now;
  state.updatedAt = now;
  // THE EVIDENCE OUTLIVES THE ENTRY (t47, gen 1265): the requester's entry was
  // rebuilt blank by a later turn — action null, reasons ["turn"] — and the
  // recovery's own record went with it. The ledger is keyed by session id and
  // belongs to the STATE, not to the entry.
  if (!isObject(state.recoveryLedger)) state.recoveryLedger = {};
  const key = String(sessionId);
  const record = {
    action: typeof action === 'string' && action.length > 0 ? action : null,
    detail: typeof detail === 'string' && detail.length > 0 ? detail : null,
    at: now,
    // THE BOOT THAT RECOVERED IT (t53, M7): markIdle protects an entry only for a
    // recovery of the CURRENT boot; the record itself stays readable.
    bootId: typeof state.bootId === 'string' && state.bootId !== '' ? state.bootId : null,
  };
  if (key === '__proto__') {
    Object.defineProperty(state.recoveryLedger, key, { value: record, enumerable: true, configurable: true, writable: true });
  } else {
    state.recoveryLedger[key] = record;
  }
  // BY AGE FIRST (t54, M7′): anything older than RECOVERY_LEDGER_MAX_AGE_MS goes.
  for (const id of Object.keys(state.recoveryLedger)) {
    const rec = state.recoveryLedger[id]
    if (isObject(rec) && isFiniteNumber(rec.at) && now - rec.at > RECOVERY_LEDGER_MAX_AGE_MS) delete state.recoveryLedger[id]
  }
  // A LEDGER WITH NO CEILING IS A LEAK (t53, M7): keep the newest
  // RECOVERY_LEDGER_LIMIT records by `at`.
  const keys = Object.keys(state.recoveryLedger);
  if (keys.length > RECOVERY_LEDGER_LIMIT) {
    const oldestFirst = keys
      .filter((id) => id !== key)
      .sort((a, b) => (isFiniteNumber(state.recoveryLedger[a] && state.recoveryLedger[a].at) ? state.recoveryLedger[a].at : 0) - (isFiniteNumber(state.recoveryLedger[b] && state.recoveryLedger[b].at) ? state.recoveryLedger[b].at : 0));
    const remove = keys.length - RECOVERY_LEDGER_LIMIT;
    for (const id of oldestFirst.slice(0, remove)) delete state.recoveryLedger[id];
  }
  return state;
}

/**
 * Record that this plugin DISARMED the goal of a session before a restart.
 *
 * A disarmed goal stays durably `active`; the record only exists so the next
 * boot knows that re-arming it is safe and so `continuum_status` can report
 * what happened. It is REPORTING ONLY: it never decides whether a goal may be
 * disarmed (that is decided on the live goal state).
 *
 * The record of a session is OVERWRITTEN: a new disarm replaces the previous
 * one (kind `disarmed`, the new disarm timestamp, `resumedAt: null`), and the
 * LEGACY parked record of that session is dropped, so a record left over from
 * the pause-based build can never block a later disarm.
 *
 * THE OWNERSHIP OF THE RECORD IS WRITTEN HERE, IN ONE GO (bug, 2026-11-12).
 * The reason used to be patched into the record AFTER this call, so the next
 * disarm wiped it and the interface could no longer say WHY the goal was
 * taken away. `reason`, `cycle` and `goalRevision` are written together with
 * the timestamp now, and a caller that does not name a reason keeps the one
 * the record already had (a disarm that says nothing does not erase what is
 * known).
 *
 * Mutates `state` in place and returns it.
 *
 * @param {object} state
 * @param {string} sessionId
 * @param {{
 *   goalId?: string|null,
 *   disarmedAt?: number,
 *   reason?: string|null,
 *   cycle?: number|null,
 *   goalRevision?: number|null,
 * }} [options]
 *   `reason: null` clears the reason on purpose; leaving it out keeps the one
 *   the record already had.
 * @returns {object} state
 */
export function setDisarmedGoal(state, sessionId, { goalId = null, disarmedAt = Date.now(), reason, cycle = null, goalRevision = null } = {}) {
  if (!sessionId) return state;
  if (!isObject(state.disarmedGoals)) state.disarmedGoals = {};
  hardenSessionMap(state.disarmedGoals);
  const key = String(sessionId);
  const previous = ownSessionEntry(state.disarmedGoals, key);
  const keptReason = isObject(previous) ? nullableString(previous.reason) : null;
  setSessionEntry(state.disarmedGoals, key, {
    goalId: goalId == null ? null : String(goalId),
    disarmedAt: isFiniteNumber(disarmedAt) ? disarmedAt : Date.now(),
    resumedAt: null,
    // WHY the goal was taken away. A caller that does not name a reason keeps
    // the one the record already had: the overwrite must not throw away what
    // is known about the disarm.
    reason: reason === undefined ? keptReason : nullableString(reason),
    // WHICH restart cycle took it away, and WHICH revision of the goal it was
    // at that moment. Both are facts about the disarm itself, so they are not
    // inherited from the record they replace.
    cycle: isFiniteNumber(cycle) ? Math.trunc(cycle) : null,
    goalRevision: isFiniteNumber(goalRevision) ? Math.trunc(goalRevision) : null,
    // A new disarm ends the "the user armed it again" story: the goal is
    // disarmed again, so the takeover has to be seen anew.
    tookBackAt: null,
  });
  // The current shape supersedes the LEGACY one for this session: one session
  // has ONE goal record, so a stale legacy record can never linger next to it.
  if (isObject(state.parkedGoals)) {
    delete state.parkedGoals[String(sessionId)];
    // The delete may have taken the shadow of the inherited `__proto__`
    // accessor with it: put it back (same rule as `markIdle` / `clearSession`).
    hardenSessionMap(state.parkedGoals);
  }
  state.updatedAt = Date.now();
  return state;
}

/**
 * Stamp the goal record(s) of a session with the resume timestamp: the goal was
 * re-armed by this plugin, so the status must show it as resumed.
 *
 * Both record shapes are stamped (the current disarmed record and the LEGACY
 * parked record), because either one can describe the goal that was re-armed.
 * A session without a record simply has nothing to stamp.
 *
 * Mutates `state` in place and returns it.
 *
 * @param {object} state
 * @param {string} sessionId
 * @param {{ resumedAt?: number }} [options]
 * @returns {object} state
 */
export function stampResumedGoal(state, sessionId, { resumedAt = Date.now() } = {}) {
  if (!sessionId) return state;
  const at = isFiniteNumber(resumedAt) ? resumedAt : Date.now();
  let changed = false;
  for (const records of [state.disarmedGoals, state.parkedGoals]) {
    if (!isObject(records)) continue;
    // ONLY the own property is read (see `ownSessionEntry`).
    const record = ownSessionEntry(records, String(sessionId));
    if (!record) continue;
    record.resumedAt = at;
    changed = true;
  }
  if (changed) state.updatedAt = at;
  return state;
}

/**
 * Record that the USER armed the goal of a session again while a restart was
 * waiting (bug, 2026-11-12).
 *
 * WHY THIS IS A FACT OF ITS OWN: `resumedAt` says "the plugin gave this goal
 * back", and a goal the plugin gave back MUST be disarmable again — otherwise
 * the restart waits for a goal nobody can disarm any more (the deadlock of
 * 2026-11-02). The user taking the goal back is the opposite: that goal
 * belongs to the user now, and the restart has to wait for it instead of
 * taking it away again. The two must not be told apart by the same field, so
 * the takeover gets its own (`tookBackAt`).
 *
 * Mutates `state` in place and returns it.
 *
 * @param {object} state
 * @param {string} sessionId
 * @param {{ at?: number }} [options]
 * @returns {object} state
 */
export function markGoalTookBack(state, sessionId, { at = Date.now(), cycle = null } = {}) {
  if (!sessionId || !isObject(state.disarmedGoals)) return state;
  const record = ownSessionEntry(state.disarmedGoals, String(sessionId));
  if (!record) return state;
  record.tookBackAt = isFiniteNumber(at) ? at : Date.now();
  // WHICH restart cycle saw the takeover (bug, 2026-12-03). Left as-is when the
  // caller does not name one, so an old record never loses its scope.
  if (isFiniteNumber(cycle)) record.tookBackCycle = Math.trunc(cycle);
  state.updatedAt = record.tookBackAt;
  return state;
}

/**
 * DID THE USER ARM THIS GOAL AGAIN (bug, 2026-11-12)?
 *
 * The judgement is made on the OWNERSHIP of the record and on the LIVE goal:
 *
 *  - the record must say that a RESTART took the goal away (`reason`), or
 *    there is nothing to take back;
 *  - the record must NOT say that the plugin gave the goal back
 *    (`resumedAt`): a goal the plugin gave back may be disarmed again;
 *  - the goal must be `active` and `armed` again — it is armed, so somebody
 *    armed it;
 *  - the live goal must be NEWER than the revision the record was written at:
 *    the goal was changed after the disarm, and the only change that can make
 *    it armed again is somebody arming it.
 *
 * A record that already carries `tookBackAt` says the takeover was seen
 * before: the answer stays "yes", so the goal is not taken away again on the
 * next poll (the old bug: every three seconds the goal was disarmed again and
 * the record was overwritten).
 *
 * @param {unknown} record the disarmed-goal record of the session
 * @param {unknown} goal the LIVE goal of the session
 * @returns {boolean}
 */
export function isGoalTakenBackByUser(record, goal, { cycle = null } = {}) {
  if (!isObject(record) || !isObject(goal)) return false;
  const reason = typeof record.reason === 'string' ? record.reason : null;
  if (reason === null || !RESTART_DISARM_REASONS.has(reason)) return false;
  // A TAKEOVER BELONGS TO THE RESTART IT INTERRUPTED (bug, 2026-12-03).
  //
  // Real incident: a record carried a takeover of cycle 1095; a later cycle
  // 1104 asked for a restart and the goal's revision had grown through a
  // normal `goal_lifecycle` auto-sync (not a human). The stale takeover made
  // every poll skip the disarm and the restart waited for the goal for hours.
  // The record's `cycle` (and the takeover's own `tookBackCycle`) say WHICH
  // request the fact belongs to; any other cycle owns its goals anew.
  const takeoverCycle = isFiniteNumber(record.tookBackCycle)
    ? record.tookBackCycle
    : (isFiniteNumber(record.cycle) ? record.cycle : null);
  if (isFiniteNumber(cycle) && takeoverCycle !== null && takeoverCycle !== cycle) return false;
  // The takeover was seen before: it is still the user's goal.
  if (record.tookBackAt != null) return true;
  // The plugin gave this goal back itself: it may be disarmed again.
  if (record.resumedAt != null) return false;
  if (goal.phase !== 'active' || goal.activation !== 'armed') return false;
  const recorded = isFiniteNumber(record.goalRevision) ? record.goalRevision : null;
  // A record of the previous build has no revision: nothing can be said about
  // it, so the behaviour stays the one it always had.
  if (recorded === null) return false;
  return isFiniteNumber(goal.revision) && goal.revision > recorded;
}

/**
 * Clear the disarmed record of a session: the goal was re-armed. The record is
 * kept (with `resumedAt` set) so `continuum_status` can still report whether the
 * goal came back; a later disarm of the same session overwrites it.
 *
 * Mutates `state` in place and returns it.
 *
 * @param {object} state
 * @param {string} sessionId
 * @param {{ resumedAt?: number }} [options]
 * @returns {object} state
 */
export function clearDisarmedGoal(state, sessionId, { resumedAt = Date.now() } = {}) {
  if (!sessionId || !isObject(state.disarmedGoals)) return state;
  const record = ownSessionEntry(state.disarmedGoals, String(sessionId));
  if (!record) return state;
  record.resumedAt = isFiniteNumber(resumedAt) ? resumedAt : Date.now();
  state.updatedAt = Date.now();
  return state;
}

/**
 * The disarmed-goal record of a session that was not resumed yet, or null.
 *
 * @param {object} state
 * @param {string} sessionId
 * @returns {{ goalId: string|null, disarmedAt: number|null, resumedAt: number|null }|null}
 */
export function disarmedRecord(state, sessionId) {
  try {
    if (!isObject(state) || !isObject(state.disarmedGoals)) return null;
    const record = ownSessionEntry(state.disarmedGoals, String(sessionId));
    if (!record) return null;
    if (record.resumedAt !== null && record.resumedAt !== undefined) return null;
    return record;
  } catch {
    return null;
  }
}

/**
 * The OWN disarmed-goal record of a session, or null.
 *
 * Unlike `disarmedRecord`, a record that was already resumed is still
 * returned: the caller wants the record ITSELF (to annotate it), not the
 * "still pending" verdict. ONLY the own property is read, so a session id
 * that names an inherited property never hands out `Object.prototype`.
 *
 * @param {object} state
 * @param {string} sessionId
 * @returns {object|null}
 */
export function disarmedGoalEntry(state, sessionId) {
  if (!isObject(state) || !isObject(state.disarmedGoals)) return null;
  const entry = ownSessionEntry(state.disarmedGoals, String(sessionId));
  return entry === undefined ? null : entry;
}

/**
 * Record that the PREVIOUS (pause-based) build parked the goal of a session.
 * Kept for one purpose: the two goals that build paused must be resumable
 * after the next boot instead of being stranded in `paused`.
 *
 * Mutates `state` in place and returns it.
 *
 * @param {object} state
 * @param {string} sessionId
 * @param {{ goalId?: string|null, parkedAt?: number }} [options]
 * @returns {object} state
 */
export function setParkedGoal(state, sessionId, { goalId = null, parkedAt = Date.now() } = {}) {
  if (!sessionId) return state;
  if (!isObject(state.parkedGoals)) state.parkedGoals = {};
  hardenSessionMap(state.parkedGoals);
  setSessionEntry(state.parkedGoals, String(sessionId), {
    goalId: goalId == null ? null : String(goalId),
    parkedAt: isFiniteNumber(parkedAt) ? parkedAt : Date.now(),
    resumedAt: null,
  });
  state.updatedAt = Date.now();
  return state;
}

/**
 * Clear the LEGACY parked state of a session: the paused goal was resumed.
 * Mutates `state` in place and returns it.
 *
 * @param {object} state
 * @param {string} sessionId
 * @param {{ resumedAt?: number }} [options]
 * @returns {object} state
 */
export function clearParkedGoal(state, sessionId, { resumedAt = Date.now() } = {}) {
  if (!sessionId || !isObject(state.parkedGoals)) return state;
  const record = ownSessionEntry(state.parkedGoals, String(sessionId));
  if (!record) return state;
  record.resumedAt = isFiniteNumber(resumedAt) ? resumedAt : Date.now();
  state.updatedAt = Date.now();
  return state;
}

/**
 * The LEGACY parked-goal record of a session that was not resumed yet, or null.
 *
 * @param {object} state
 * @param {string} sessionId
 * @returns {{ goalId: string|null, parkedAt: number|null, resumedAt: number|null }|null}
 */
export function parkedRecord(state, sessionId) {
  try {
    if (!isObject(state) || !isObject(state.parkedGoals)) return null;
    const record = ownSessionEntry(state.parkedGoals, String(sessionId));
    if (!record) return null;
    if (record.resumedAt !== null && record.resumedAt !== undefined) return null;
    return record;
  } catch {
    return null;
  }
}

/**
 * Record that a session was HANDED OFF to a fresh session.
 *
 * The record is the durable marker that this session must never be resumed
 * automatically again: its conversation is what made every request fail with
 * "context window exceeds limit", so replaying it can only fail again. Writing
 * the record therefore also clears the resume flags (the session stops blocking
 * a restart and stops being picked up by `recoverableSessions`).
 *
 * Mutates `state` in place and returns it.
 *
 * @param {object} state
 * @param {string} sessionId the OLD (handed-off) session
 * @param {{ handedOffTo?: string|null, handoffAt?: number, carriedChars?: number|null }} [options]
 * @returns {object} state
 */
export function setHandoff(state, sessionId, { handedOffTo = null, handoffAt = Date.now(), carriedChars = null } = {}) {
  if (!sessionId) return state;
  const at = isFiniteNumber(handoffAt) ? handoffAt : Date.now();
  const entry = entryFor(state, sessionId);
  entry.handoff = {
    handedOffTo: handedOffTo == null ? null : String(handedOffTo),
    handoffAt: at,
    carriedChars: isFiniteNumber(carriedChars) ? Math.trunc(carriedChars) : null,
  };
  entry.pendingResume = false;
  entry.pendingSince = null;
  entry.running = false;
  entry.runningSince = null;
  entry.interrupted = false;
  entry.updatedAt = at;
  state.updatedAt = at;
  return state;
}

/**
 * The handoff record of a session, or null.
 *
 * @param {object} state
 * @param {string} sessionId
 * @returns {{ handedOffTo: string|null, handoffAt: number|null, carriedChars: number|null }|null}
 */
export function handoffRecord(state, sessionId) {
  try {
    if (!isObject(state) || !isObject(state.sessions)) return null;
    // ONLY the own property is read (see `ownSessionEntry`).
    const entry = ownSessionEntry(state.sessions, String(sessionId));
    if (!entry || !isObject(entry.handoff)) return null;
    return entry.handoff;
  } catch {
    return null;
  }
}

/**
 * Record (or clear, with `over: false`) the context-overflow verdict of a
 * session. Kept on the entry so `continuum_status` can report an over-limit
 * session even after it is no longer live.
 *
 * Mutates `state` in place and returns it.
 *
 * @param {object} state
 * @param {string} sessionId
 * @param {{ over?: boolean, inputTokens?: number|null, contextWindow?: number|null, detail?: string|null, detectedAt?: number }} [options]
 * @returns {object} state
 */
export function setContextOverflow(state, sessionId, { over = false, inputTokens = null, contextWindow = null, detail = null, detectedAt = Date.now() } = {}) {
  if (!sessionId) return state;
  const entry = entryFor(state, sessionId);
  if (over !== true) {
    entry.contextOverflow = null;
  } else {
    entry.contextOverflow = {
      over: true,
      inputTokens: nullableNumber(inputTokens),
      contextWindow: nullableNumber(contextWindow),
      detail: nullableString(detail),
      detectedAt: isFiniteNumber(detectedAt) ? detectedAt : Date.now(),
    };
  }
  state.updatedAt = Date.now();
  return state;
}

/**
 * THE PARTICIPANTS OF THE PENDING CYCLE (2026-12-13, restart cycle, step 2).
 *
 * ONE reading, ONE list. The requesters are the registry; the legacy
 * `bySessionId` is only a fallback for a checkpoint written by a build that
 * did not keep a requester list at all (it names ONE session, and that
 * session is the one the cycle belongs to).
 *
 * IT IS EXPORTED (2026-12-13, review F7): two places in `index.js` read the
 * requesters on their own - one of them even added the legacy `bySessionId`
 * to the list, which is the same second reading that was removed from
 * `continuum_cancel_restart` in step 2. A participant list has ONE reading.
 *
 * @param {object} state
 * @returns {{ sessionId: string, requestedAt: number, reason: string|null, resume: boolean }[]}
 */
export function cycleParticipants(state) {
  const cycle = isObject(state) && isObject(state.restart) ? state.restart : null
  if (cycle === null) return []
  const requesters = normalizeRequesters(cycle.requesters)
  if (requesters.length > 0) return requesters
  const legacy = nullableString(cycle.bySessionId)
  if (legacy === null) return []
  return [{
    sessionId: legacy,
    requestedAt: isFiniteNumber(cycle.requestedAt) ? cycle.requestedAt : 0,
    reason: nullableString(cycle.reason),
    resume: cycle.resume !== false,
  }]
}

/**
 * WILL THIS SESSION BE WOKEN BY THE CURRENT RESTART CYCLE?
 *
 * THE ONE ANSWER (2026-12-13, restart cycle, step 2).
 *
 * A restart cycle has ONE list of participants: `restart.requesters`. A session
 * that is in it will be woken when the host comes back; a session that is not
 * in it will NOT be - no matter what else is true about it (it was running, it
 * carries `pendingResume`, it is in the recoverable list).
 *
 * So "who is waiting for this restart" and "who will be resumed by it" are the
 * SAME question, and this function is where it is answered. The pill (the
 * waiters), the boot recovery (`beginBoot`) and the status report
 * (`continuum_status`) all ask THIS function, so they cannot disagree.
 *
 * A session that asked for the restart WITHOUT wanting to be resumed
 * (`resume: false`) is registered but not woken: it asked for the restart, not
 * for the continuation.
 *
 * @param {object} state
 * @param {string} sessionId
 * @returns {boolean} true when the current cycle will wake this session
 */
export function willBeResumed(state, sessionId) {
  const id = typeof sessionId === 'string' && sessionId !== '' ? sessionId : null
  if (id === null) return false
  return cycleParticipants(state).some(
    (entry) => entry.sessionId === id && entry.resume !== false,
  )
}

/**
 * THE SESSIONS THE CURRENT RESTART CYCLE WILL WAKE.
 *
 * The list behind {@link willBeResumed}, in one array - the same participants,
 * in the same order (newest requester first).
 *
 * @param {object} state
 * @returns {string[]} the session ids the pending cycle will wake
 */
export function resumedSessionIds(state) {
  return cycleParticipants(state)
    .filter((entry) => entry.resume !== false)
    .map((entry) => entry.sessionId)
}

/**
 * JOIN THE RESTART CYCLE THAT IS ALREADY PENDING (2026-12-13, step 2).
 *
 * A JOIN IS A REGISTRATION, NOT A NEW REQUEST. The caller is written into
 * `restart.requesters` and marked as pending resume - so the boot recovery
 * wakes it - and the IDENTITY of the cycle does not move: its `generation`,
 * the moment it was asked for (`requestedAt`) and its first requester
 * (`bySessionId`) stay exactly as they were. Only a request that OPENS a cycle
 * may move them.
 *
 * TWO CASES WHERE THERE IS NOTHING TO JOIN, and both answer with `null` (the
 * caller then has to say so out loud instead of promising a continuation):
 *
 *   - there is no pending cycle at all (`state.restart` is empty): a join
 *     cannot invent one;
 *   - the identity of the caller cannot be told (`bySessionId` is empty) or
 *     names a delegated child: a child is not a conversation, and an unknown
 *     id must never land in the resume list.
 *
 * Mutates `state` in place.
 *
 * @param {object} state
 * @param {{ reason?: string, bySessionId?: string|null, resume?: boolean, now?: number }} options
 * @returns {object|null} the state, or null when there was nothing to join
 */
export function joinRestart(state, { reason, bySessionId = null, resume = true, now = Date.now(), needsProcess = null, reportedBy = null, resolveSession = null } = {}) {
  const cycle = isObject(state) && isObject(state.restart) ? state.restart : null
  if (cycle === null) return null
  const sessionId = bySessionId == null ? null : String(bySessionId)
  if (sessionId === null || sessionId === '') return null
  if (isSubagentSession(state, sessionId, { resolveSession })) return null
  const reasonText = typeof reason === 'string' && reason.length > 0 ? reason : null
  // THE LIST OF PARTICIPANTS, with the joiner in front of it. A child session
  // is dropped (the host refuses it for ever) and a duplicate is replaced by
  // the fresh entry, so the joiner is registered exactly once.
  const requesters = []
  const seen = new Set()
  for (const item of normalizeRequesters(cycle.requesters)) {
    if (item.sessionId === sessionId) continue
    if (isSubagentSession(state, item.sessionId, { resolveSession })) continue
    if (seen.has(item.sessionId)) continue
    seen.add(item.sessionId)
    requesters.push(item)
  }
  requesters.unshift({ sessionId, requestedAt: now, reason: reasonText, resume: resume !== false })
  cycle.requesters = requesters.slice(0, REQUESTERS_LIMIT)
  // WHAT THE CYCLE OWES, AND WHAT THIS JOIN ADDED TO IT (2026-12-13, step 3).
  //
  // A join does not open a cycle, so it does not move the cycle's identity -
  // but it does not wipe the ledger either: the process still owes everything
  // the cycle already owed, and the needs this join brought are added to it.
  recordProcessNeeds(state, { entries: needsProcess, reportedBy, now })
  if (resume !== false) {
    markPendingResume(state, {
      sessionId,
      reason: reasonText ?? 'restart-requested',
      // The session asked to be part of this restart, so its OWN turn is cut
      // short by it: the pending work is an interrupted turn of the user (bug,
      // 2026-11-12), not a goal that has to be given back.
      source: PENDING_SOURCES.RESTART_REQUESTED,
      now,
    })
  }
  state.updatedAt = now
  return state
}

/**
 * Open a deferred restart cycle (bumps `generation` exactly once per request).
 *
 * Several sessions may ask for a restart at the same time. The requests are
 * COALESCED into one restart cycle: `generation` is bumped and `restart` is
 * replaced, but every requester is kept in `restart.requesters` (newest first,
 * one entry per distinct session id, capped at {@link REQUESTERS_LIMIT}) and
 * marked as pending resume, so the boot recovery wakes ALL of them.
 *
 * `restart.bySessionId` still holds the last requester for compatibility.
 *
 * TWO KINDS OF REQUEST (2026-12-13, restart cycle, step 2):
 *
 *   - `mode: 'start'` (the default) OPENS a cycle: the generation is bumped,
 *     `requestedAt` and `bySessionId` move to this request. This is what a
 *     session does when it asks for a restart.
 *   - `mode: 'join'` JOINS the cycle that is already pending: the caller is
 *     registered as a participant (and marked as pending resume) and the
 *     identity of the cycle does NOT move. This is what a session does when a
 *     restart is already on its way and it only wants to be part of it.
 *
 * Mutates `state` in place and returns it.
 *
 * @param {object} state
 * @param {{ reason?: string, bySessionId?: string|null, resume?: boolean, parkGoals?: boolean, skipBackup?: boolean, now?: number, mode?: 'start'|'join' }} options
 *   `skipBackup: true` marks a restart that MUST NOT take the pre-restart
 *   snapshot. It is off by default; the manual rollback sets it (user decision,
 *   2026-11-02) because the state this restart brings up was just restored from
 *   a copy, and copying it again only makes a duplicate that squeezes the older
 *   copies out of the list.
 *   `mode: 'join'` joins the pending cycle instead of opening one; it answers
 *   `null` when there is nothing to join (see {@link joinRestart}).
 * @returns {object|null} state, or null when `mode: 'join'` and there was
 *   nothing to join
 */
export function requestRestart(state, { reason, bySessionId = null, resume = true, parkGoals = true, skipBackup = false, now = Date.now(), mode = 'start', needsProcess = null, reportedBy = null, resolveSession = null } = {}) {
  // THE JOIN IS A DIFFERENT DOOR (2026-12-13): it registers the caller in the
  // cycle that is already pending and leaves the cycle's identity alone. It
  // never opens a second cycle.
  if (mode === 'join') {
    return joinRestart(state, { reason, bySessionId, resume, now, needsProcess, reportedBy, resolveSession })
  }
  const generation = (isFiniteNumber(state.generation) && state.generation >= 0 ? state.generation : 0) + 1;

  const previous = isObject(state.restart) ? state.restart : null;
  const requesters = [];
  if (previous && Array.isArray(previous.requesters)) {
    for (const item of previous.requesters) {
      const requester = normalizeRequester(item);
      // A CHILD SESSION IS NOT A REQUESTER (2026-12-13): the host refuses it
      // for ever, so a leftover that names one is dropped instead of carried
      // into the new cycle.
      if (requester && isSubagentSession(state, requester.sessionId, { resolveSession })) continue;
      if (requester && !requesters.some((entry) => entry.sessionId === requester.sessionId)) {
        requesters.push(requester);
      }
    }
  }
  // THE REQUESTER IS A ROOT CONVERSATION (2026-12-13).
  //
  // A delegated child has no inbox of its own and the host refuses it for
  // ever, so it is NOT a requester: the restart is still asked for, but
  // nobody is registered to be woken. An identity that cannot be told is
  // treated the same way -- "I do not know who this is" must not put a
  // session id into the resume list.
  const sessionId = bySessionId == null ? null : String(bySessionId);
  const requesterId = sessionId !== null && isSubagentSession(state, sessionId, { resolveSession }) ? null : sessionId;
  const reasonText = typeof reason === 'string' && reason.length > 0 ? reason : null;
  if (requesterId) {
    const kept = requesters.filter((entry) => entry.sessionId !== requesterId);
    kept.unshift({ sessionId: requesterId, requestedAt: now, reason: reasonText, resume: resume !== false });
    requesters.length = 0;
    requesters.push(...kept.slice(0, REQUESTERS_LIMIT));
  }

  // WHEN THIS RESTART CYCLE STARTED (bug, 2026-11-12).
  //
  // The request that comes SECOND does not start a new cycle: it joins the one
  // that is already pending, so the cycle keeps the moment its FIRST requester
  // asked for it. `requestedAt` moves to the new requester (and `defer_seconds`
  // may push it even further into the future) — that is the semantics of the
  // request and it does not change — but the IDENTITY of the cycle must not
  // move with it: a goal that was disarmed at 15:34 by the first requester
  // belongs to this cycle, whatever the second requester does to the clock.
  //
  // The cycle start lives in the STATE, not in the request record: the request
  // record is replaced by every requester that comes later, and its exact
  // shape is asserted field by field by an existing test. It is therefore read
  // from ONE place only — `state.restartCycleStartedAt` — so there is a single
  // truth about when this cycle started.
  const inherited = isFiniteNumber(state.restartCycleStartedAt) ? state.restartCycleStartedAt : null;
  const cycleStartedAt = inherited === null ? now : inherited;
  state.restartCycleStartedAt = cycleStartedAt;

  state.restart = {
    generation,
    requestedAt: now,
    reason: reasonText,
    bySessionId: requesterId,
    resume: resume !== false,
    attempt: 0,
    softWarned: false,
    failedAttempts: 0,
    notBefore: 0,
    requesters,
    // A goal-driven session must not deadlock the restart: disarming its goal is
    // on by default and can be turned off per restart request.
    parkGoals: parkGoals !== false,
    // THIS REQUEST ASKS FOR NO SNAPSHOT (default: it does want one). The
    // restart that carries out a manual rollback sets it, so the state that was
    // just restored is not copied on top of the list a second time.
    skipBackup: skipBackup === true,
  };
  // THE GENERATION ADVANCES ONLY WHEN THE CYCLE IS REALLY THERE (2026-12-13,
  // t15 — review t14 F-C).
  //
  // It used to be assigned at the TOP of this function, next to the phase -
  // before the requester list was even built. A throw anywhere in that window
  // left the state with a NEWER GENERATION and NO CYCLE, and nothing could ever
  // explain it: the hosted instance was found at generation 76 with
  // `restart: null` and four failed calls, one per generation.
  //
  // So the two are written LAST and TOGETHER, right after the cycle object
  // exists. Nothing between them can throw, and nothing before them can move
  // the generation. "The number went up" now means "a cycle is on the record".
  state.generation = generation;
  state.phase = 'deferred';
  // THE LEDGER IS NOT TOUCHED BY A NEW CYCLE (2026-12-13, review F2): it
  // lives at the top level (`state.needsProcess`), so "a new cycle does not
  // settle what the process already owed" holds by itself - there is nothing
  // to copy any more.
  // AND THE NEEDS THIS REQUEST BRINGS (2026-12-13, step 3). De-duplicated by
  // (plugin, kind), so the same need reported twice is one entry.
  recordProcessNeeds(state, { entries: needsProcess, reportedBy, now });
  for (const requester of requesters) {
    if (requester.resume === false) continue;
    markPendingResume(state, {
      sessionId: requester.sessionId,
      reason: requester.reason ?? 'restart-requested',
      // The session asked for the restart itself, so its OWN turn is cut short
      // by it: the pending work is an interrupted turn of the user (bug,
      // 2026-11-12), not a goal that has to be given back.
      source: PENDING_SOURCES.RESTART_REQUESTED,
      now,
    });
  }
  state.updatedAt = now;
  return state;
}

/**
 * Abandon a deferred restart.
 * Mutates `state` in place and returns it.
 *
 * @param {object} state
 * @param {{ now?: number }} [options]
 * @returns {object} state
 */
export function cancelRestart(state, { now = Date.now() } = {}) {
  state.restart = null;
  // A WITHDRAWN REQUEST PROTECTS NOTHING (2026-12-13, t24). The handover exists
  // so a boot can name the request that DISARMED something. Once the request is
  // gone — the user withdrew it, or the boot settled it — there is nothing left
  // to attribute, and keeping the record would make `markIdle` hold on to
  // entries for an hour after the restart was cancelled.
  delete state.restartHandover;
  // The cycle is over: the next request starts a new one.
  delete state.restartCycleStartedAt;
  state.phase = 'idle';
  state.updatedAt = now;
  return state;
}

/**
 * Withdraw ONE requester from a pending restart — "cancel MY restart".
 *
 * A restart request is COALESCED: several sessions may ask for the same
 * restart cycle, and every one of them is kept in `restart.requesters`. So
 * "withdraw the restart I asked for" must NOT take the other requesters
 * with it — that is how one session could cancel everybody's restart.
 *
 * The rules:
 *
 *   - the session must be a requester; if it is not, NOTHING is changed
 *     (`reason: 'not-a-requester'`) — never a silent "cancel everything";
 *   - the session id is required (`reason: 'no-session-id'` when it is
 *     missing) — it is never guessed;
 *   - the last requester leaving really cancels the restart (`cancelled:
 *     true`), with the same cleanup as {@link cancelRestart};
 *   - while other requesters remain, the restart stays and
 *     `restart.bySessionId` is re-pointed at the first of them when it
 *     pointed at the session that just left.
 *
 * Mutates `state` in place and returns the outcome.
 *
 * @param {object} state
 * @param {{ sessionId?: string|null, now?: number }} options
 * @returns {{ removed: boolean, cancelled: boolean, remaining: number, requesters: string[], reason: string }}
 */
export function cancelOwnRestart(state, { sessionId = null, now = Date.now() } = {}) {
  const restart = isObject(state.restart) ? state.restart : null;
  if (!restart) {
    return { removed: false, cancelled: false, remaining: 0, requesters: [], reason: 'no-restart-pending' };
  }
  const requesters = normalizeRequesters(restart.requesters);
  const ids = requesters.map((entry) => entry.sessionId);
  const id = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (id === '') {
    return { removed: false, cancelled: false, remaining: ids.length, requesters: ids, reason: 'no-session-id' };
  }
  // The requester list is the truth. The legacy fallback covers a state file
  // that knows only `bySessionId` (no requesters at all).
  const inList = ids.includes(id);
  const legacyOnly = !inList && requesters.length === 0 && restart.bySessionId === id;
  if (!inList && !legacyOnly) {
    return { removed: false, cancelled: false, remaining: ids.length, requesters: ids, reason: 'not-a-requester' };
  }
  const kept = requesters.filter((entry) => entry.sessionId !== id);
  if (kept.length === 0) {
    // The LAST requester left: the restart really goes away.
    cancelRestart(state, { now });
    return { removed: true, cancelled: true, remaining: 0, requesters: [], reason: 'cancelled' };
  }
  // Other sessions are still waiting for this restart: it stays.
  restart.requesters = kept;
  if (restart.bySessionId === id) {
    restart.bySessionId = kept[0].sessionId;
  }
  state.updatedAt = now;
  return {
    removed: true,
    cancelled: false,
    remaining: kept.length,
    requesters: kept.map((entry) => entry.sessionId),
    reason: 'withdrawn',
  };
}

/**
 * Record the shutdown intent: "switch the machine off when the work is done".
 *
 * The intent lives in the checkpoint file, so it survives a restart: a
 * shutdown that is asked for while a restart is pending waits for that
 * restart (and for the sessions that resume with it) before the machine goes
 * off.
 *
 * The ticket is written in the CURRENT shape, version SLEEP_INTENT_VERSION
 * (2), bound to the system boot it was armed in: `hostSession` is the id
 * `currentHostSession()` reports for this boot, or null when the identity is
 * unknown. A null identity may still be armed for the current process, but
 * such a ticket is never restorable after a restart (fail-closed). A value
 * that is not a non-empty string is stored as null — never guessed.
 *
 * Mutates `state` in place and returns it.
 *
 * @param {object} state
 * @param {{ armedAt?: number, countdownSeconds?: number|null, hostSession?: string|null }} [options]
 * @returns {object} state
 */
export function armSleep(state, { armedAt = Date.now(), countdownSeconds = null, hostSession = null } = {}) {
  state.sleep = {
    version: SLEEP_INTENT_VERSION,
    armed: true,
    armedAt: isFiniteNumber(armedAt) ? armedAt : Date.now(),
    countdownSeconds: isFiniteNumber(countdownSeconds) && countdownSeconds >= 0
      ? Math.trunc(countdownSeconds)
      : null,
    hostSession: nonEmptyTrimmedString(hostSession),
  };
  state.updatedAt = state.sleep.armedAt;
  return state;
}

/**
 * Forget the shutdown intent: the machine stays on (or it already went off).
 *
 * Clears every shape the intent can have on disk — the current version 2, the
 * isolated version 1 of an old unversioned record, or anything left in memory.
 *
 * Mutates `state` in place and returns it.
 *
 * @param {object} state
 * @param {{ now?: number }} [options]
 * @returns {object} state
 */
export function clearSleep(state, { now = Date.now() } = {}) {
  if (state.sleep === null || state.sleep === undefined) return state;
  state.sleep = null;
  state.updatedAt = now;
  return state;
}

/**
 * Set the lifecycle phase, ignoring unknown values.
 * Mutates `state` in place and returns it.
 *
 * @param {object} state
 * @param {string} phase
 * @returns {object} state
 */
export function setPhase(state, phase) {
  if (typeof phase === 'string' && PHASES.includes(phase)) {
    state.phase = phase;
    state.updatedAt = Date.now();
  }
  return state;
}

/**
 * A GOAL THE RESTART DISARMED IS STILL PENDING WORK (bug, 2026-11-11).
 *
 * WHY (user report, verbatim): "刚刚重启的时候，这个目标没有被触发继续". The boot
 * pass only looks at sessions that ALREADY carry `pendingResume`, and disarming
 * a goal for the restart never sets one — so a goal that was taken away was
 * never given back: that session sat idle with its goal disarmed, and
 * `recover_now` answered `no-pending-recovery` because nothing was pending.
 *
 * The disarmed/parked records are written BEFORE the restart and survive it, so
 * they are exactly the list of work that still has to happen. Only records from
 * THIS restart are adopted, so history from days ago cannot resurrect a
 * session that is long done.
 *
 * WHICH RECORDS BELONG TO THIS RESTART (user decision, 2026-11-25). The
 * ownership is read from the `reason` of the record and from NOTHING else: a
 * record that names a restart (`restart-queued` / `restart-blocking`) was
 * taken by this plugin for this restart, so the boot gives it back — whatever
 * the REQUEST's clock says. A record the USER stopped, and a record whose
 * origin was never written down (the records of the previous build, the
 * legacy parked ones), are left exactly as they are: "whoever disarmed it
 * gives it back". The age bound still applies to every record, so a disarm
 * that is days old stays history even when it names a restart.
 *
 * A GOAL THE USER STOPPED IS NOT ADOPTED (bug, 2026-11-11). `continuum_park_goal`
 * leaves a disarm record; if the user then PAUSES that goal, the record is
 * stale: adopting it would queue a continuation message and WAKE the session
 * the user deliberately silenced. The state of the goal is therefore part of
 * the guard: a goal whose phase is `paused` or `blocked` (or whose activation
 * says `paused`) is left alone.
 *
 * @param {object} state
 * @param {{ now?: number, getGoal?: (sessionId: string) => unknown }} [options]
 * @returns {object} state
 */
export function adoptDisarmedGoals(state, { now = Date.now(), getGoal = null, pausedTeams = [] } = {}) {
  if (!isObject(state) || !isObject(state.sessions)) return state
  const restart = isObject(state.restart) ? state.restart : null
  // The request of the restart that took the goals away. It is the ONLY source
  // of that fact: `restart.requestedAt` is part of the persisted record
  // (`RESTART_KEYS`), and nothing else carries it. The old fallback read
  // `state.lastRestart.requestedAt` — a field that is not in `TOP_LEVEL_KEYS`,
  // so it was thrown away on every read and never written in the first place:
  // a fallback that could never fire.
  // THE CYCLE FIRST, THE HANDOVER SECOND (2026-12-13, t23). Two readings of ONE
  // fact: the request this boot has to name. The live cycle is the freshest
  // answer; `restartHandover` is the same answer written down before the cycle
  // was consumed, and it is what makes this work at a boot where `restart` is
  // already null (the field case t19 could not explain from the adoption code).
  const handover = isObject(state.restartHandover) && isFiniteNumber(state.restartHandover.requestedAt)
    ? state.restartHandover.requestedAt
    : null
  const requestAt = isFiniteNumber(restart?.requestedAt)
    ? restart.requestedAt
    : handover
  // Without a restart to attribute them to, the records are just history: a
  // boot that cannot name the request must not resurrect anything.
  if (requestAt === null) return state
  for (const [map, atKey] of [[state.disarmedGoals, 'disarmedAt'], [state.parkedGoals, 'parkedAt']]) {
    if (!isObject(map)) continue
    for (const sessionId of Object.keys(map)) {
      const record = ownSessionEntry(map, sessionId)
      if (!isObject(record)) continue
      // Already given back: nothing to do.
      if (record.resumedAt != null) continue
      // HOW OLD IS THIS DISARM? (bug, 2026-11-12).
      //
      // The age bound applies to EVERY record, not only to the ones of the
      // previous build: a disarm that happened days ago is history, whatever it
      // says about the reason. (Real incident, 2026-11-12: at the boot of
      // generation 644 a record from 11-03 — nine days old — was adopted
      // because it named a restart, and a session that had been asleep for a
      // week was woken up for no reason at all.) A record that was never
      // resumed is never pruned, so without this bound an old record would
      // come back on every single boot.
      const at = isFiniteNumber(record[atKey]) ? record[atKey] : null
      if (at !== null && isFiniteNumber(now) && now - at > DISARMED_RECORD_MAX_AGE_MS) continue
      const entry = ownSessionEntry(state.sessions, sessionId)
      // A RECORD WITHOUT A SESSION IS AN ORPHAN (bug, 2026-11-11). The session
      // is gone, so the record can never be given back: adopting it would only
      // create a GHOST entry — a session that never existed, woken up by a
      // record of a goal nobody can resume. The record is dropped with the
      // session, so it does not come back on every boot.
      //
      // This is GARBAGE COLLECTION, not a judgement about the goal: an orphan
      // is dropped whoever disarmed it — the plugin, the user, or nobody — so
      // it is cleaned up BEFORE the ownership below is looked at. (A record of
      // unknown origin whose session is still there stays exactly where it is:
      // that one is the user's goal, not ours to touch.)
      if (!isObject(entry)) {
        delete map[sessionId];
        hardenSessionMap(map);
        continue;
      }
      // WHO TOOK THIS GOAL AWAY (user decision, 2026-11-25).
      //
      // "Whoever disarmed it gives it back." The `reason` of the record says who
      // took the goal away, and it is the ONLY thing that is looked at: a record
      // that names one of the restart reasons was taken by THIS plugin for THIS
      // restart, so the boot may give it back — whatever the request's clock
      // says. A record the USER stopped (`reason` null or 'manual-park'), and a
      // record whose origin was never written down at all (the records of the
      // previous build, the legacy parked ones), are NOT ours to give back: they
      // are left exactly as they are.
      //
      // The old rule GUESSED the owner from the timestamps ("no reason, but it
      // happened after the cycle started → it must be ours"), and that guess
      // handed back the goals the user had stopped on purpose. A guess is not an
      // ownership: only the plugin that took a goal away may give it back.
      const reason = typeof record.reason === 'string' ? record.reason : null
      if (!RESTART_DISARM_REASONS.has(reason)) continue
      // A running session, or one already queued for recovery, needs no help.
      if (entry.running === true || entry.pendingResume === true) continue
      // NEVER re-arm what the host already gave up on: an over-limit or handed
      // off session fails on every retry, so adopting it would loop forever.
      // The over-limit marker is an OBJECT (`{ over: true, ... }`), not a
      // boolean — the old `entry.contextOverflow === true` never matched it.
      if (isObject(entry) && (entry.handoff != null || (isObject(entry.contextOverflow) && entry.contextOverflow.over === true))) continue
      // A GOAL THE USER STOPPED STAYS QUIET (bug, 2026-11-11). The live goal
      // is the freshest source; the phase the checkpoint recorded for this
      // session (`entry.goal.phase`, written on every `goal/changed`) is the
      // fallback for the case where the session is not live (yet).
      //
      // A FINISHED goal stays quiet as well (bug, 2026-11-12) — but only here,
      // where the pending work IS the goal: there is nothing to give back. A
      // session whose turn was interrupted by the boot is a different case and
      // is decided by `shouldStayQuiet` with the source of the pending work.
      //
      // THE SNAPSHOT MAY BE STALE — AND THAT IS A DELIBERATE CHOICE (bug,
      // 2026-11-12): `entry.goal.phase` is the phase of the last
      // `goal/changed`, so it can still say `active` while the goal is
      // `complete` by now. There is no field evidence for which way to lean, so
      // the snapshot is trusted: waking a session that has nothing to do costs
      // one visible, retryable round, while the other side would drop the
      // message of a user whose turn was cut short.
      // A REFUSAL IS NEVER SILENT (2026-12-13, t19-F2 / t23). "My goal did not
      // come back" used to be answerable only by reading this code: the adoption
      // said `continue` and wrote nothing down. The record names the session,
      // the goal and the reason, and it is capped so it cannot grow without
      // bound.
      const live = readGoalOf(getGoal, sessionId);
      const skip = (why) => recordAdoptionSkipped(state, {
        sessionId,
        goalId: typeof record.goalId === 'string' ? record.goalId : null,
        reason: why,
        now,
      });
      // OUR OWN TEAM PAUSE IS NOT THE USER STOPPING THE GOAL (2026-12-15, t46).
      //
      // Gen 1265: this plugin disarmed the goal for the restart at 19:51:54
      // (`restart-blocking`, never given back), paused the team at 21:26:54.589,
      // and 0.56 s later the host set the goal's phase to `paused` — AgentTeams'
      // soft pause closes the captain's turn as the USER. The boot then read
      // "phase = paused" as "the user stopped it" and never gave the goal back.
      //
      // THE RULE, ONE SENTENCE: a quiet goal is OURS only when we disarmed it for
      // a restart and the quiet arrived with OUR team pause (the captain is in the
      // pause ledger and the goal's own timestamp is at/just after that pause);
      // everything else that is quiet is the user's and stays quiet.
      const ourPause = ownTeamPauseOf(pausedTeams, sessionId, live, entry.goal, typeof record.goalId === 'string' ? record.goalId : null, {
        currentGeneration: isFiniteNumber(state.generation) ? state.generation : null,
      })
      if (ourPause === null) {
        if (shouldStayQuiet({ goal: live, source: PENDING_SOURCES.ADOPTION })) {
          skip('the live goal is not resumable (paused, stopped or finished)');
          continue;
        }
        if (isObject(entry) && shouldStayQuiet({ goal: entry.goal, source: PENDING_SOURCES.ADOPTION })) {
          skip('the recorded goal phase says this goal must stay quiet');
          continue;
        }
      }
      markPendingResume(state, {
        sessionId,
        reason: 'a restart disarmed this goal and never gave it back',
        goalId: typeof record.goalId === 'string' ? record.goalId : null,
        source: PENDING_SOURCES.ADOPTION,
        now,
      })
      // THE VERDICT TRAVELS WITH THE ENTRY (t54, H6): adoption says this goal is
      // quiet BECAUSE OF OUR OWN TEAM PAUSE, and the recovery must not reach the
      // opposite conclusion one step later (its own "the user stopped this goal"
      // gate) — nor may it refuse to give the paused goal back.
      if (ourPause !== null) {
        const adopted = ownSessionEntry(state.sessions, sessionId)
        if (isObject(adopted)) {
          adopted.goalPausedByUs = normalizePauseClaim({
            teamId: typeof ourPause.teamId === 'string' ? ourPause.teamId : '',
            generation: isFiniteNumber(ourPause.generation) ? ourPause.generation : null,
            at: ourPause.at,
            goalId: typeof record.goalId === 'string' ? record.goalId : '',
            goalRevision: isFiniteNumber(record.goalRevision) ? record.goalRevision : null,
          })
        }
      }
    }
  }
  return state
}

/**
 * The live goal of a session, or undefined when it cannot be read.
 *
 * NEVER THROWS: a broken lookup must not decide anything — it only means that
 * the guard falls back to the recorded phase.
 *
 * @param {unknown} getGoal
 * @param {string} sessionId
 * @returns {unknown}
 */
function readGoalOf(getGoal, sessionId) {
  if (typeof getGoal !== 'function') return undefined
  try {
    return getGoal(sessionId)
  } catch {
    return undefined
  }
}

/**
 * Sessions that still need work after a boot, newest first.
 * Delegates to `lifecycle.selectRecoverableSessions` so there is one definition
 * of "recoverable" in the plugin.
 *
 * The adoption below is what makes a disarmed goal recoverable at all: it is the
 * only place that knows the restart was the one that took the goal away.
 *
 * @param {object} state
 * @param {{ limit?: number, now?: number, getGoal?: (sessionId: string) => unknown }} [options]
 * @returns {object[]} entries (live references into `state.sessions`)
 */
export function recoverableSessions(state, { limit, now, getGoal, pausedTeams } = {}) {
  adoptDisarmedGoals(state, {
    now: isFiniteNumber(now) ? now : Date.now(),
    getGoal: typeof getGoal === 'function' ? getGoal : null,
    pausedTeams: Array.isArray(pausedTeams) ? pausedTeams : [],
  })
  return selectRecoverableSessions(state, { limit });
}

/**
 * HOW LATE THE HOST'S GOAL PAUSE MAY ARRIVE AFTER OUR TEAM PAUSE (2026-12-15, t46).
 * The field reading: our pause at 21:26:54.589, the goal's `paused` at
 * 21:26:55.148 — 0.56 s. The window tolerates a slow host; it is not a licence
 * to claim a goal the user paused minutes earlier.
 */
export const OWN_TEAM_PAUSE_WINDOW_MS = 30_000

/**
 * THE UPPER BOUND OF THE NO-SNAPSHOT FALLBACK (t55, H8).
 *
 * When the pause ledger has no goal snapshot (records written by an older build),
 * the only link between our pause and a goal being `paused` is TIME. Our pause
 * flips the goal within seconds; a goal paused much later was paused by someone
 * else — in the field, the user paused the same goal again an hour later and the
 * old, unbounded rule gave it back (revoking the user's pause). So without a
 * snapshot the quiet must arrive at / just after our pause and no later than this.
 * Boundary: within this window a user pause that happens to fall right after our
 * attempt cannot be told apart from our own flip — records WITHOUT a snapshot
 * carry that residual ambiguity; new records carry a snapshot and the revision
 * check (t53, M8) instead.
 */
export const OWN_TEAM_PAUSE_MAX_LAG_MS = 15 * 60 * 1000


/** When the goal became quiet, as the host reports it (any of its stamps). */
function goalQuietAt(goal) {
  if (!isObject(goal)) return null
  for (const key of ['pausedAt', 'updatedAt', 'changedAt', 'updatedAtMs']) {
    const value = goal[key]
    if (isFiniteNumber(value)) return value
  }
  return null
}

/**
 * OUR OWN TEAM PAUSE, OR THE USER'S STOP?
 *
 * Returns the pause-ledger entry when the quiet goal belongs to a pause THIS
 * plugin made (the captain is in the ledger and the goal's timestamp is at or
 * just after that pause); `null` otherwise — which means "the user's, hands off".
 *
 * @returns {object|null}
 */
export function ownTeamPauseOf(pausedTeams, sessionId, liveGoal, recordedGoal, expectedGoalId = null, { currentGeneration = null } = {}) {
  const list = Array.isArray(pausedTeams) ? pausedTeams : []
  const bootGeneration = currentGeneration !== null && currentGeneration !== undefined && Number.isFinite(Number(currentGeneration))
    ? Number(currentGeneration)
    : null
  // THE SAME INTENTS THE TEAM SIDE USES (t53, M6): the list comes from
  // ourPauseIntents; the generation rule is that reader's rule, applied here too
  // because raw callers may hand entries straight in. An entry may carry BOTH its
  // current attempt and its last CONFIRMED pause (t54, M8′): the confirmed one is
  // tried first — it is the pause that really flipped the goal.
  const candidatesFor = (entry) => {
    const out = []
    const lc = entry && typeof entry === 'object' && entry.lastConfirmed && typeof entry.lastConfirmed === 'object' ? entry.lastConfirmed : null
    if (lc !== null && isFiniteNumber(Number(lc.at))) {
      const lcSession = typeof lc.sessionId === 'string' && lc.sessionId !== '' ? lc.sessionId : entry.sessionId
      if (String(lcSession ?? '') === String(sessionId) && pauseIntentInScope(lc.generation, bootGeneration)) {
        out.push({ at: Number(lc.at), generation: lc.generation ?? null, goalSnapshot: lc.goalSnapshot ?? null, entry })
      }
    }
    if (String(entry.sessionId ?? '') === String(sessionId) && isFiniteNumber(Number(entry.at)) && pauseIntentInScope(entry.generation, bootGeneration)) {
      out.push({ at: Number(entry.at), generation: entry.generation ?? null, goalSnapshot: entry.goalSnapshot ?? null, entry })
    }
    return out
  }
  const mine = []
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue
    mine.push(...candidatesFor(entry))
  }
  if (mine.length === 0) return null
  // THE GOAL MUST BE THE ONE WE DISARMED (t51, M1).
  const goalIds = [liveGoal, recordedGoal]
    .map((goal) => (isObject(goal) ? (typeof goal.goalId === 'string' ? goal.goalId : (typeof goal.id === 'string' ? goal.id : null)) : null))
    .filter((id) => id !== null)
  if (typeof expectedGoalId === 'string' && expectedGoalId !== '' && goalIds.length > 0 && !goalIds.includes(expectedGoalId)) return null
  const phaseOf = (goal) => (isObject(goal) && typeof goal.phase === 'string' ? goal.phase : null)
  const phase = phaseOf(liveGoal) ?? phaseOf(recordedGoal)
  // a) A STABLE pausedAt BEATS THE REFRESHED updatedAt (t51, M1).
  const livePausedAt = isObject(liveGoal) && isFiniteNumber(liveGoal.pausedAt) ? liveGoal.pausedAt : null
  const quietAt = livePausedAt ?? goalQuietAt(liveGoal) ?? goalQuietAt(recordedGoal)
  // THE HOST'S REVISION (t53, M8). dsh-goal: every durable mutation increments
  // it (GoalRef), and updatedAt is the epoch ms of the latest mutation.
  const revisionOf = (goal) => {
    if (!isObject(goal)) return null
    if (isFiniteNumber(goal.revision)) return goal.revision
    if (isFiniteNumber(goal.goalRevision)) return goal.goalRevision
    return null
  }
  const currentRevision = revisionOf(liveGoal) ?? revisionOf(recordedGoal)
  for (const cand of mine) {
    const at = cand.at
    // 3) THE USER STOPPED IT BEFORE WE PAUSED: quiet clearly earlier than our
    // pause was not caused by our pause, whatever the ledger says.
    if (quietAt !== null && quietAt < at - OWN_TEAM_PAUSE_WINDOW_MS) continue
    const snap = isObject(cand.goalSnapshot) ? cand.goalSnapshot : null
    if (snap !== null) {
      // THE SNAPSHOT TAKEN WHEN WE PAUSED THE CAPTAIN (t53, M8). Our pause explains
      // at most ONE transition, to paused: a snapshot taken before the flip
      // (active, revision R) allows R + 1; one taken after it (paused, revision R+1)
      // allows exactly that revision. More than that = mutated again afterwards.
      const snapGoalId = typeof snap.goalId === 'string' ? snap.goalId : null
      if (snapGoalId !== null && goalIds.length > 0 && !goalIds.includes(snapGoalId)) continue
      const snapRevision = isFiniteNumber(snap.revision) ? snap.revision : null
      if (snapRevision !== null && currentRevision !== null) {
        const allowed = snap.phase === 'paused' ? snapRevision : snapRevision + 1
        if (currentRevision > allowed) continue
      }
      if (phase === 'paused') return cand.entry
      continue
    }
    // LEGACY RECORDS (no snapshot) — TIME IS THE ONLY LINK, AND IT IS BOUNDED
    // (t55, H8): close to our pause ⇒ ours. Far after our pause (the user paused
    // the same goal again), or undateable ⇒ NOT ours. Residual boundary: within
    // the bound a user pause right after our attempt looks like our flip.
    // AN UNDATEABLE GOAL IS NOT OURS (t57, L-D): without a quiet timestamp there
    // is nothing that ties the pause to our attempt.
    if (quietAt === null) continue
    const lag = quietAt - at
    if (lag < -OWN_TEAM_PAUSE_WINDOW_MS) continue
    // ONE RULE FOR EVERY RECORD WITHOUT A SNAPSHOT (t58, F8 — withdrawing the
    // t57 L-B relaxation): fifteen minutes, confirmed by the host or not. A wider
    // window let a USER pause of the same goal 20–55 minutes after our pause be
    // claimed as ours and resumed (the user's pause was revoked). Safety first:
    // an old record whose goal went quiet later simply is not claimed. Records
    // WITH a snapshot are not bounded by time — they use the revision check.
    if (lag <= OWN_TEAM_PAUSE_MAX_LAG_MS) return cand.entry
  }
  return null
}
/**
 * THE ACTIVITY OF A BLOCKING SESSION (2026-11-21).
 *
 * WHAT THIS IS FOR: the status report used to say only HOW LONG a blocking
 * conversation has been running. "It has been running for three hours" and "it
 * has been stuck for three hours" read exactly the same, so nobody could tell
 * from the report whether it was worth stopping (user report, 2026-11-21
 * 22:56: "you do not know that the subagent changed its state").
 *
 * THE THREE FACTS, and nothing else:
 *
 *   - `lastEventAt`: when this session did something LAST. It is the time of
 *     the last WORK event observed for that session (a turn that started or
 *     ended, a tool that ran, a message that was written, a goal that
 *     changed). When no such event was ever observed the value is `null` --
 *     NEVER 0 and NEVER "now": an invented time is worse than no time,
 *     because it makes a dead session look alive.
 *   - `silentMs`: how long it has been silent since then. `null` when
 *     `lastEventAt` is `null` (there is nothing to measure from).
 *   - `stalled`: `silentMs !== null && silentMs >= STALLED_THRESHOLD_MS`.
 *
 * WHAT DOES NOT COUNT AS ACTIVITY: the heartbeat. The host pulses
 * `agent/status` every few seconds per session, and a session that hung keeps
 * answering that pulse for ever. If the heartbeat counted, every stuck
 * session would look fresh and the marker would never appear -- so the
 * heartbeat is deliberately NOT recorded (see `markRunning` / `markIdle`,
 * which stamp the activity only on the TRANSITION).
 *
 * ESM only, Node builtins only. No DSH / npm imports.
 */

/**
 * The three facts about one session, from the time of its last work event.
 *
 * @param {unknown} lastEventAt the time of the last work event (ms), or null
 * @param {number} [now]
 * @returns {{ lastEventAt: number|null, silentMs: number|null, stalled: boolean }}
 */
export function stalledInfo(lastEventAt, now = Date.now()) {
  const at = isFiniteNumber(lastEventAt) ? Math.trunc(lastEventAt) : null;
  if (at === null) return { lastEventAt: null, silentMs: null, stalled: false };
  const nowMs = isFiniteNumber(now) ? Math.trunc(now) : 0;
  const silentMs = Math.max(0, nowMs - at);
  return { lastEventAt: at, silentMs, stalled: silentMs >= STALLED_THRESHOLD_MS };
}

/**
 * The human-readable suffix a stalled blocker carries: " (silent 3h 12m)".
 *
 * @param {unknown} silentMs
 * @returns {string} the suffix, or '' when there is nothing to say
 */
export function stalledLabelSuffix(silentMs) {
  if (!isFiniteNumber(silentMs) || silentMs < 0) return '';
  const totalMinutes = Math.floor(silentMs / 60000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours > 0) return ` (silent ${hours}h ${minutes}m)`;
  return ` (silent ${minutes}m)`;
}

/**
 * The last work event of a session, from the three places it can be known.
 *
 * The order matters: an explicit resolver is the host's own live view and
 * wins; then the field a blocker entry carries itself; then the durable
 * record of the checkpoint. When none of them knows, the answer is `null`.
 *
 * @param {any} entry the blocker entry
 * @param {{ state?: object|null, getLastEventAt?: ((sessionId: string) => number|null)|null }} [options]
 * @returns {number|null}
 */
function lastEventAtOf(entry, { state = null, getLastEventAt = null } = {}) {
  const sessionId = entry && entry.sessionId != null ? String(entry.sessionId) : '';
  if (typeof getLastEventAt === 'function' && sessionId !== '') {
    let value = null;
    try {
      value = getLastEventAt(sessionId);
    } catch {
      value = null;
    }
    if (isFiniteNumber(value)) return Math.trunc(value);
  }
  if (isFiniteNumber(entry.lastEventAt)) return Math.trunc(entry.lastEventAt);
  if (sessionId !== '' && isObject(state) && isObject(state.sessions)) {
    const own = ownSessionEntry(state.sessions, sessionId);
    if (own && isFiniteNumber(own.lastEventAt)) return Math.trunc(own.lastEventAt);
  }
  return null;
}

/**
 * THE BLOCKING SESSIONS WITH THEIR ACTIVITY FACTS.
 *
 * Every entry keeps EVERY field it had: the label of a session that is not
 * stalled stays byte for byte the same and gets no suffix. Only a stalled
 * entry gets the readable suffix on its label.
 *
 * @param {any} blockedBy the blockers the gate reported
 * @param {{ state?: object|null, now?: number, getLastEventAt?: ((sessionId: string) => number|null)|null }} [options]
 * @returns {any[]} the same entries, with the three facts added
 */
export function stalledBlockerDetails(blockedBy, { state = null, now = Date.now(), getLastEventAt = null } = {}) {
  const list = Array.isArray(blockedBy) ? blockedBy : [];
  return list.map((entry) => {
    if (!isObject(entry)) return entry;
    const info = stalledInfo(lastEventAtOf(entry, { state, getLastEventAt }), now);
    const next = { ...entry, lastEventAt: info.lastEventAt, silentMs: info.silentMs, stalled: info.stalled };
    if (!info.stalled) return next;
    const label = typeof entry.label === 'string' ? entry.label : null;
    if (label === null) return next;
    next.label = label + stalledLabelSuffix(info.silentMs);
    return next;
  });
}

/**
 * THE SUMMARY OF THE BLOCKERS -- the copy for the top level.
 *
 * It carries the three facts of the blocker that has been silent the LONGEST
 * (that is the one a human has to look at), plus how many blockers there are
 * and which of them are stalled.
 *
 * @param {any} blockedBy the blockers the gate reported
 * @param {{ state?: object|null, now?: number, getLastEventAt?: ((sessionId: string) => number|null)|null }} [options]
 * @returns {{ total: number, stalledCount: number, stalledSessionIds: string[], lastEventAt: number|null, silentMs: number|null, stalled: boolean }}
 */
export function stalledSummary(blockedBy, { state = null, now = Date.now(), getLastEventAt = null } = {}) {
  const details = stalledBlockerDetails(blockedBy, { state, now, getLastEventAt });
  const stalledSessionIds = [];
  let oldest = null;
  for (const entry of details) {
    if (!isObject(entry)) continue;
    if (entry.stalled === true && entry.sessionId != null) stalledSessionIds.push(String(entry.sessionId));
    if (oldest === null) { oldest = entry; continue; }
    const here = isFiniteNumber(entry.silentMs) ? entry.silentMs : -1;
    const there = isFiniteNumber(oldest.silentMs) ? oldest.silentMs : -1;
    if (here > there) oldest = entry;
  }
  return {
    total: details.length,
    stalledCount: stalledSessionIds.length,
    stalledSessionIds,
    lastEventAt: oldest && isFiniteNumber(oldest.lastEventAt) ? oldest.lastEventAt : null,
    silentMs: oldest && isFiniteNumber(oldest.silentMs) ? oldest.silentMs : null,
    stalled: oldest ? oldest.stalled === true : false,
  };
}

/**
 * The activity facts of ONE session, out of the checkpoint.
 *
 * @param {object} state
 * @param {string} sessionId
 * @param {{ now?: number }} [options]
 * @returns {{ lastEventAt: number|null, silentMs: number|null, stalled: boolean }}
 */
export function sessionActivityDetails(state, sessionId, { now = Date.now() } = {}) {
  const entry = sessionEntry(state, sessionId);
  const lastEventAt = entry && isFiniteNumber(entry.lastEventAt) ? entry.lastEventAt : null;
  return stalledInfo(lastEventAt, now);
}

/**
 * RECORD THE LAST WORK EVENT OF A SESSION (durable).
 *
 * The host delivers the work events (a message, a tool, a turn) together with
 * the id of the session they belong to. This writes that moment into the
 * checkpoint, so the report can say how long the session has been silent -- and
 * so the fact survives the restart that follows it.
 *
 * A session that is not in the checkpoint gets nothing: the record would be a
 * ghost of a conversation the plugin never saw work.
 *
 * Mutates `state` in place and returns it.
 *
 * @param {object} state
 * @param {string} sessionId
 * @param {{ now?: number }} [options]
 * @returns {object} state
 */
export function noteSessionEvent(state, sessionId, { now = Date.now() } = {}) {
  if (!isObject(state) || !sessionId) return state;
  const entry = sessionEntry(state, String(sessionId));
  if (!entry) return state;
  entry.lastEventAt = isFiniteNumber(now) ? Math.trunc(now) : Date.now();
  state.updatedAt = entry.lastEventAt;
  return state;
}

/**
 * THE BOOT PLAN OF THE RECOVERY PASS — WITH THE ADOPTION (bug, 2026-11-11).
 *
 * WHY THIS IS ONE FUNCTION: the boot pass used to compute its plan FIRST and
 * to return early when the plan said "nothing to recover". But the plan only
 * looks at sessions that ALREADY carry `pendingResume`, and the adoption —
 * the thing that writes that mark for a goal a restart disarmed — ran later.
 * So `plan.recover === false` ended the boot before the adoption could ever
 * happen, and a session whose only pending work was a disarmed goal was never
 * recovered: it sat idle until somebody typed `recover_now`.
 *
 * The adoption therefore happens HERE, before the plan is computed, and both
 * the boot pass and the tests use this one function.
 *
 * @param {object} state
 * @param {{ resumeOnBoot?: boolean, limit?: number, now?: number, getGoal?: (sessionId: string) => unknown }} [options]
 * @returns {{ recover: boolean, sessions: object[], restartWasPending: boolean, phase: 'recovering'|'idle' }}
 */
/**
 * WHICH RULE DECIDES WHO THE BOOT WAKES (2026-12-13, t20).
 *
 * ONE reading, two callers ({@link beginBoot} and {@link bootRecoveryPlan}):
 * "no-cycle" and "empty-cycle" both mean the old default (everybody who was
 * working), "cycle" means only its participants.
 *
 * @param {object} state
 * @returns {'no-cycle'|'empty-cycle'|'cycle'}
 */
export function bootWakeRuleOf(state) {
  if (!isObject(state)) return 'unknown'
  if (!isObject(state.restart)) return 'no-cycle'
  return cycleParticipants(state).length === 0 ? 'empty-cycle' : 'cycle'
}

export function bootRecoveryPlan(state, { resumeOnBoot = true, limit = 4, now = Date.now(), getGoal = null, extraSessionIds = [], pausedTeams = [], pausedTeamCaptains = [] } = {}) {
  if (resumeOnBoot !== false) {
    adoptDisarmedGoals(state, {
      now: isFiniteNumber(now) ? now : Date.now(),
      getGoal: typeof getGoal === 'function' ? getGoal : null,
      pausedTeams: Array.isArray(pausedTeams) ? pausedTeams : [],
    });
  }
  const rule = bootWakeRuleOf(state);
  const plan = bootPlan(state, { resumeOnBoot, limit });
  if (resumeOnBoot === false) return { ...plan, bootWakeRule: rule };
  // THE FOURTH SOURCE OF CANDIDATES (2026-12-30, team return): the captains of
  // the teams THIS boot confirmed-paused through the pause ledger. A captain is
  // neither the requester nor (usually) a goal session, and its entry may
  // already be gone; the ledger is the fact, so the boot creates the candidate.
  const withRequesters = withRequesterCandidates(state, plan, extraSessionIds);
  const withCaptains = withPausedTeamCandidates(state, withRequesters, pausedTeamCaptains, { now });
  return { ...withCaptains, bootWakeRule: rule };
}

/**
 * THE BOOT'S CANDIDATE LIST IS A UNION, NOT ONE LIST (2026-12-13, t20 — review T11-F1).
 *
 * WHY THIS EXISTS. The recovery used to pick its candidates from the session
 * entries alone (`pendingResume` / `running`). Then the field report: two
 * conversations had waited for exactly this restart, and NEITHER came back —
 * their entries had been deleted (`markIdle` drops an entry that is neither
 * pending nor carrying a goal), so the candidate list was EMPTY and the boot
 * honestly reported "nothing to recover". The session that asked for the
 * restart is not a session entry; it is a REQUEST, and the request survives the
 * entry.
 *
 * SO THE LIST IS THE UNION OF THREE SOURCES, and each of them can name a
 * conversation the other two have forgotten:
 *
 *   1. the session entries (`bootPlan` — what the checkpoint says is pending);
 *   2. the CURRENT cycle's participants (`cycleParticipants`) — who asked for
 *      the restart that is still open;
 *   3. the requesters of the request record on disk (`extraSessionIds`, read by
 *      the caller from `last-restart-request.json`).
 *
 * "THERE IS NO ENTRY" IS NOT A REASON TO SKIP: the entry is CREATED, because the
 * request is the fact and the entry is the bookkeeping. A child session is still
 * refused (the host would refuse the resume for ever).
 *
 * @param {object} state
 * @param {{ recover: boolean, sessions?: object[] }} plan
 * @param {string[]} extraSessionIds
 * @returns {{ recover: boolean, sessions: object[], requestersAdded: string[] }}
 */
export function withRequesterCandidates(state, plan, extraSessionIds = []) {
  const sessions = Array.isArray(plan && plan.sessions) ? plan.sessions.slice() : [];
  const known = new Set(sessions.map((entry) => String(entry && entry.sessionId)))
  const requestersAdded = []
  const add = (id) => {
    if (typeof id !== 'string' || id === '') return
    if (known.has(id)) return
    if (isSubagentSession(state, id, {})) return
    // A SESSION THAT ALREADY CARRIES A GOAL IS NOT RE-QUEUED BY A REQUEST
    // (2026-12-13, t20 — keeps review R14 true).
    //
    // A request says "this conversation asked for the restart"; it does NOT say
    // "wake it even though its goal is locked". The goal record is the session's
    // own decision about whether it may come back, and the recovery honours it
    // through `shouldStayQuiet` — but only for sessions it already carries. A
    // requester added here has no entry of its own, so if one DOES exist and it
    // names a goal, the goal is the authority and the request stays out of it.
    const existing = ownSessionEntry(state.sessions, String(id))
    if (existing && isObject(existing.goal)) return
    known.add(id)
    const entry = entryFor(state, id)
    // THE NEW ENTRY SAYS WHY IT EXISTS: without this line the entry looks like
    // an idle conversation nobody asked about.
    pushReason(entry, RESTART_REQUESTER_REASON)
    requestersAdded.push(id)
    sessions.push(entry)
  }
  // A REQUEST OF NINE DAYS AGO WAKES NOBODY (2026-12-13, t20 — keeps review R14
  // true, and it is the same bound `markIdle` applies).
  //
  // "The restart was asked for" is only a reason to bring a conversation back
  // while that restart is still the one that interrupted it. An old request is
  // history: the user has moved on, and a goal they locked must not be reopened
  // by a note from last week. THE BOUND IS READ ONCE, HERE, so the union cannot
  // disagree with the rest of the boot about how old is too old.
  const requestedAt = isObject(state.restart) && isFiniteNumber(state.restart.requestedAt)
    ? state.restart.requestedAt
    : null
  const requestIsStale = requestedAt !== null && Date.now() - requestedAt > RESTART_REQUESTER_KEEP_MS
  if (!requestIsStale) {
    for (const participant of cycleParticipants(state)) {
      if (isObject(participant) && participant.resume !== false) add(String(participant.sessionId))
    }
    for (const id of Array.isArray(extraSessionIds) ? extraSessionIds : []) add(String(id))
  }
  return {
    ...plan,
    recover: sessions.length > 0,
    sessions,
    requestersAdded,
  }
}

/**
 * HOW MANY SETTLED PAUSED-TEAM CAPTAINS ARE REMEMBERED (2026-12-30, T4-F2).
 * Far more than one boot ever wakes; small enough to stay a tiny object.
 */
export const PAUSED_TEAM_WAKES_LIMIT = 64;

/** Does this settled-wake record describe the SAME pause as `item`? */
function samePausedTeamPause(record, item) {
  if (!isObject(record) || !isObject(item)) return false
  if (typeof item.sessionId !== 'string' || item.sessionId === '') return false
  if (typeof item.teamId !== 'string' || item.teamId === '') return false
  if (!isFiniteNumber(item.at)) return false
  if (String(record.teamId) !== String(item.teamId)) return false
  if (Number(record.pausedAt) !== Number(item.at)) return false
  const recordedGeneration = record.generation === null || record.generation === undefined ? null : Number(record.generation)
  const wantedGeneration = isFiniteNumber(item.generation) ? Number(item.generation) : null
  return recordedGeneration === wantedGeneration
}

/**
 * HAS THIS BOOT ALREADY SETTLED THE PAUSE THAT NAMES THIS CAPTAIN? (2026-12-30, T4-F2)
 *
 * A refusal (goal-stopped / pause-claim-expired) and a proven wake are FINAL
 * for that pause: the captain must not be put back in the queue on every later
 * boot of the same generation. A NEW confirmed pause of the team (new time /
 * generation) does not match and wakes the captain again.
 *
 * THE KEY IS (sessionId, teamId) (T4R-F3): one session can captain two teams,
 * and a settlement for one team's pause must neither satisfy nor erase the
 * lookup for the other team's pause.
 *
 * @param {object} state
 * @param {object} item { sessionId, teamId, generation, at }
 * @returns {boolean}
 */
export function pausedTeamWakeHandled(state, item) {
  if (!isObject(state) || !isObject(state.pausedTeamWakes) || !isObject(item)) return false
  if (typeof item.sessionId !== 'string' || item.sessionId === '') return false
  if (typeof item.teamId !== 'string' || item.teamId === '') return false
  const byTeam = ownSessionEntry(state.pausedTeamWakes, item.sessionId)
  if (!isObject(byTeam)) return false
  return samePausedTeamPause(ownSessionEntry(byTeam, item.teamId), item)
}

/**
 * RECORD THAT THE PAUSE NAMING THIS CAPTAIN WAS SETTLED BY THIS BOOT (2026-12-30, T4-F2).
 *
 * Stored under pausedTeamWakes[sessionId][teamId] (T4R-F3): every
 * "pause × captain" pair has its own record. The total number of records is
 * capped; the oldest recorded ones are dropped first.
 *
 * @param {object} state
 * @param {object} item { sessionId, teamId, generation, at }
 * @param {{ action?: string|null, now?: number }} [options]
 * @returns {object} state
 */
export function recordPausedTeamWake(state, item, { action = null, now = Date.now() } = {}) {
  if (!isObject(state) || !isObject(item)) return state
  const sessionId = typeof item.sessionId === 'string' ? item.sessionId : ''
  if (sessionId === '' || isForbiddenSessionId(sessionId)) return state
  if (typeof item.teamId !== 'string' || item.teamId === '' || isForbiddenSessionId(item.teamId) || !isFiniteNumber(item.at)) return state
  if (!isObject(state.pausedTeamWakes)) state.pausedTeamWakes = hardenSessionMap({})
  hardenSessionMap(state.pausedTeamWakes)
  let byTeam = ownSessionEntry(state.pausedTeamWakes, sessionId)
  if (!isObject(byTeam)) {
    byTeam = hardenSessionMap({})
    setSessionEntry(state.pausedTeamWakes, sessionId, byTeam)
  }
  hardenSessionMap(byTeam)
  setSessionEntry(byTeam, item.teamId, {
    teamId: item.teamId,
    generation: isFiniteNumber(item.generation) ? item.generation : null,
    pausedAt: item.at,
    action: typeof action === 'string' && action !== '' ? action : null,
    bootId: typeof state.bootId === 'string' && state.bootId !== '' ? state.bootId : null,
    recordedAt: isFiniteNumber(now) ? now : Date.now(),
  })
  // THE CAP: count records across all sessions/teams; drop the oldest first.
  const records = []
  for (const sid of Object.keys(state.pausedTeamWakes)) {
    const inner = ownSessionEntry(state.pausedTeamWakes, sid)
    if (!isObject(inner)) continue
    for (const tid of Object.keys(inner)) {
      const record = ownSessionEntry(inner, tid)
      records.push({ sid, tid, recordedAt: isObject(record) && isFiniteNumber(record.recordedAt) ? record.recordedAt : 0 })
    }
  }
  if (records.length > PAUSED_TEAM_WAKES_LIMIT) {
    records.sort((a, b) => a.recordedAt - b.recordedAt)
    for (const stale of records.slice(0, records.length - PAUSED_TEAM_WAKES_LIMIT)) {
      const inner = ownSessionEntry(state.pausedTeamWakes, stale.sid)
      if (!isObject(inner)) continue
      delete inner[stale.tid]
      hardenSessionMap(inner)
      if (Object.keys(inner).length === 0) {
        delete state.pausedTeamWakes[stale.sid]
        hardenSessionMap(state.pausedTeamWakes)
      }
    }
  }
  return state
}

/**
 * WRITE THE OWNERSHIP EVIDENCE OF OUR CONFIRMED PAUSE INTO THE CAPTAIN'S ENTRY.
 *
 * The entry of a paused captain may have been cleaned away by an idle
 * transition, so `adoptDisarmedGoals` had nothing to attach its claim to (the
 * orphaned disarm record is dropped). The pause ledger still holds the
 * CONFIRMED pause with the goal snapshot the plugin took around the pause; that
 * is the fact this claim is built from, in the same shape `adoptDisarmedGoals`
 * writes: { teamId, generation, at, goalId, goalRevision }.
 *
 * THE SESSION'S OWN GOAL RECORD IS NEVER OVERWRITTEN (2026-12-30, T4R-F1):
 *   - no goal record on the entry → the claim is written and entry.goal is a
 *     skeleton { goalId, goalRevision, phase: null }; the phase is deliberately
 *     left UNKNOWN because the snapshot says what the goal was when we paused,
 *     not what it is at this boot. Only the LIVE goal (checked again by
 *     recoverSession's pauseClaim re-check) may decide that the session stays
 *     quiet.
 *   - a goal record with the SAME goalId → the claim is written, the record is
 *     left exactly as it is.
 *   - a goal record with a DIFFERENT goalId → the snapshot speaks about an
 *     earlier goal, not the one this session carries now. NOTHING is written
 *     and entry.goal is not touched: the pause is treated as "no goal of this
 *     session to give back", the candidate stays, only the goal evidence is
 *     withheld. Overwriting it would erase the session's own record (and the
 *     evidence that the USER stopped its current goal) and wake a user-paused
 *     session.
 *
 * @returns {boolean} whether a claim was written
 */
function applyPausedTeamClaim(entry, item, now) {
  if (!isObject(entry) || !isObject(item)) return false
  const snapshot = isObject(item.goalSnapshot) ? item.goalSnapshot : null
  const claim = normalizePauseClaim({
    teamId: typeof item.teamId === 'string' ? item.teamId : '',
    generation: isFiniteNumber(item.generation) ? item.generation : null,
    at: isFiniteNumber(item.at) ? item.at : null,
    goalId: snapshot !== null && typeof snapshot.goalId === 'string' ? snapshot.goalId : '',
    goalRevision: snapshot !== null && isFiniteNumber(snapshot.revision) ? snapshot.revision : null,
  })
  if (claim === null) return false
  // AN ADOPTION'S CLAIM FOR THE SAME TEAM IS KEPT AS IT IS (2026-12-30): when
  // the entry still existed at boot, adoptDisarmedGoals already wrote the
  // ownership evidence from the disarm record (goalRevision may be null there)
  // and marked it pending. Overwriting it with the snapshot's revision would
  // change evidence this boot already decided on — one fact, one shape.
  const existingClaim = pauseClaimOf(entry)
  if (existingClaim !== null && String(existingClaim.teamId) === String(claim.teamId)) return false
  const recorded = isObject(entry.goal) ? entry.goal : null
  const recordedGoalId = recorded !== null && typeof recorded.goalId === 'string' ? recorded.goalId : ''
  // A DIFFERENT GOAL THAN THE SNAPSHOT NAMES: not ours to claim, not ours to touch.
  if (recordedGoalId !== '' && recordedGoalId !== claim.goalId) return false
  entry.goalPausedByUs = claim
  // ONLY A MISSING GOAL RECORD IS FILLED IN; an existing one with the same id
  // stays byte for byte as the session recorded it.
  if (recordedGoalId === '') {
    entry.goal = {
      goalId: claim.goalId,
      goalRevision: claim.goalRevision,
      phase: null,
      updatedAt: isFiniteNumber(now) ? now : Date.now(),
    }
  }
  entry.updatedAt = isFiniteNumber(now) ? now : Date.now()
  return true
}

/**
 * THE CAPTAINS THE PAUSE LEDGER NAMES ARE CANDIDATES TOO (2026-12-30).
 *
 * A team paused by this restart is a stop WE made and must be undone after the
 * boot. Its captain is not a requester, may have no host goal, and — because it
 * went idle when the pause cancelled its turn — may have NO checkpoint entry
 * left at all (`markIdle` deletes an entry with no pending work and no goal).
 * The ledger still names the captain, so the candidate is created here and
 * says why. Unlike a requester, an existing goal record does NOT veto this
 * candidate: the pause ledger (confirmed + in scope) is the ownership fact.
 *
 * Each item may be a bare session id or the ledger record
 * { sessionId, teamId, generation, at, goalSnapshot }. When the confirmed pause
 * carries a goal snapshot, its ownership claim is written into the entry
 * (goalPausedByUs + the goal id), so recoverSession's pauseClaim re-check can
 * give the paused goal back instead of reading "a paused goal = the user
 * stopped it" and keeping the captain quiet (T4-F1).
 *
 * A handed-off / over-limit session stays out (the automatic resume path never
 * touches it), a child session is refused as everywhere else, a session already
 * settled for this pause is skipped (T4-F2), and an `exclude` set (the sessions
 * this boot already attempted) is filtered BEFORE anything is written, so a
 * refused captain is never re-marked pending by the next batch.
 *
 * @param {object} state
 * @param {{ recover: boolean, sessions?: object[] }} plan
 * @param {Array<string|{sessionId: string, teamId?: string, generation?: number|null, at?: number, goalSnapshot?: object|null}>} sessionIds
 * @param {{ now?: number, exclude?: Set<string>|string[]|null }} [options]
 * @returns {{ recover: boolean, sessions: object[], pausedTeamCaptainsAdded: string[] }}
 */
export function withPausedTeamCandidates(state, plan, sessionIds = [], { now = Date.now(), exclude = null } = {}) {
  const sessions = Array.isArray(plan && plan.sessions) ? plan.sessions.slice() : []
  const known = new Set(sessions.map((entry) => String(entry && entry.sessionId)))
  const excluded = exclude instanceof Set ? exclude : (Array.isArray(exclude) ? new Set(exclude.map(String)) : null)
  const at = isFiniteNumber(now) ? now : Date.now()
  const pausedTeamCaptainsAdded = []
  for (const rawItem of Array.isArray(sessionIds) ? sessionIds : []) {
    const item = typeof rawItem === 'string' ? { sessionId: rawItem } : (isObject(rawItem) ? rawItem : null)
    const raw = item !== null && typeof item.sessionId === 'string' ? item.sessionId : ''
    if (raw === '') continue
    if (excluded !== null && excluded.has(raw)) continue
    if (isSubagentSession(state, raw, {})) continue
    if (pausedTeamWakeHandled(state, item)) continue
    const existing = isObject(state.sessions) ? ownSessionEntry(state.sessions, raw) : null
    if (isObject(existing)) {
      if (existing.done === true) continue
      if (isObject(existing.handoff)) continue
      if (isObject(existing.contextOverflow) && existing.contextOverflow.over === true) continue
    }
    if (known.has(raw)) {
      // Already a candidate through another source (a requester, or the
      // recovery pick): reuse that entry and only attach the ownership claim.
      const inPlan = sessions.find((entry) => isObject(entry) && String(entry.sessionId) === raw)
      if (isObject(inPlan)) applyPausedTeamClaim(inPlan, item, at)
      continue
    }
    known.add(raw)
    if (isObject(existing) && existing.pendingResume === true) {
      // Already pending (possibly with an adoption's pause claim): keep every
      // existing field and only add the reason this boot knows about it.
      pushReason(existing, RESTART_PAUSED_TEAM_REASON)
    } else {
      markPendingResume(state, {
        sessionId: raw,
        reason: RESTART_PAUSED_TEAM_REASON,
        now: at,
      })
    }
    const entry = ownSessionEntry(state.sessions, raw)
    if (!entry) continue
    applyPausedTeamClaim(entry, item, at)
    pausedTeamCaptainsAdded.push(raw)
    sessions.push(entry)
  }
  return {
    ...plan,
    recover: sessions.length > 0,
    sessions,
    pausedTeamCaptainsAdded,
  }
}

/**
 * Prune one goal-record map: a resumed record is diagnostics only and is
 * dropped once it is older than `maxAgeMs`; a record that was never resumed is
 * NEVER dropped, because a later boot still has to resume that goal.
 *
 * @param {object} map
 * @param {{ now: number, maxAgeMs: number, atKey: string, limit: number }} options
 */
function pruneGoalRecords(map, { now, maxAgeMs, atKey, limit }) {
  for (const id of Object.keys(map)) {
    const record = map[id];
    if (!isObject(record)) {
      delete map[id];
      continue;
    }
    const resumedAt = isFiniteNumber(record.resumedAt) ? record.resumedAt : null;
    if (resumedAt !== null && resumedAt < now - maxAgeMs) delete map[id];
  }
  const ids = Object.keys(map);
  if (ids.length > limit) {
    const at = (id) => {
      const record = map[id];
      return isObject(record) && isFiniteNumber(record[atKey]) ? record[atKey] : 0;
    };
    ids.sort((a, b) => at(b) - at(a));
    for (const id of ids.slice(limit)) delete map[id];
  }
  // A delete may have taken the shadow of the inherited `__proto__` accessor
  // with it: put it back, so a bare read of this map never answers
  // `Object.prototype`.
  hardenSessionMap(map);
}

/**
 * Keep the goal records small (both shapes). Mutates `state` in place.
 *
 * @param {object} state
 * @param {{ now?: number, maxAgeMs?: number }} [options]
 */
function pruneGoalRecordMaps(state, { now = Date.now(), maxAgeMs } = {}) {
  const age = isFiniteNumber(maxAgeMs) && maxAgeMs > 0 ? maxAgeMs : 7 * 24 * 60 * 60 * 1000;
  if (isObject(state.disarmedGoals)) {
    pruneGoalRecords(state.disarmedGoals, { now, maxAgeMs: age, atKey: 'disarmedAt', limit: DISARMED_GOALS_LIMIT });
  }
  if (isObject(state.parkedGoals)) {
    pruneGoalRecords(state.parkedGoals, { now, maxAgeMs: age, atKey: 'parkedAt', limit: PARKED_GOALS_LIMIT });
  }
}

/**
 * Keep the checkpoint small: cap the session map by `updatedAt` (newest wins)
 * and optionally drop finished entries older than `maxAgeMs`. Running and
 * pending-resume sessions are never dropped by age.
 * Mutates `state` in place and returns it.
 *
 * @param {object} state
 * @param {{ maxSessions?: number, now?: number, maxAgeMs?: number }} [options]
 * @returns {object} state
 */
export function pruneSessions(state, { maxSessions, now = Date.now(), maxAgeMs } = {}) {
  pruneGoalRecordMaps(state, { now, maxAgeMs });
  if (!isObject(state.sessions)) return state;
  const sessions = state.sessions;
  const ids = Object.keys(sessions);
  if (ids.length === 0) return state;

  const updatedAt = (id) => {
    const entry = sessions[id];
    return entry && isFiniteNumber(entry.updatedAt) ? entry.updatedAt : 0;
  };
  ids.sort((a, b) => updatedAt(b) - updatedAt(a));

  const cap = isFiniteNumber(maxSessions) && maxSessions >= 1 ? Math.trunc(maxSessions) : Infinity;
  const remove = new Set(ids.slice(cap));

  if (isFiniteNumber(maxAgeMs) && maxAgeMs > 0) {
    const cutoff = now - maxAgeMs;
    for (const id of ids) {
      const entry = sessions[id];
      if (!isObject(entry)) continue;
      if (entry.running === true || entry.pendingResume === true) continue;
      if (entry.goal) continue;
      // A handoff / overflow record is the durable "never auto-resume this
      // session again" marker: it is never dropped by age.
      if (isObject(entry.handoff) || isObject(entry.contextOverflow)) continue;
      if (isFiniteNumber(entry.updatedAt) && entry.updatedAt < cutoff) remove.add(id);
    }
  }

  for (const id of remove) delete sessions[id];
  // The delete may have taken the shadow of the inherited `__proto__` accessor
  // with it: put it back (same rule as `markIdle` / `clearSession`).
  hardenSessionMap(sessions);
  if (remove.size > 0) state.updatedAt = now;
  return state;
}

/**
 * The profile directory this host booted with, as a FACT (2026-11-03, t72).
 *
 * @param {object} state
 * @returns {{ dir: string, at: number, source: string }|null}
 */
export function readProfileDirFact(state) {
  if (!isObject(state)) return null;
  return normalizeProfileDirFact(state.profileDir);
}

/**
 * Write the profile directory this host booted with into the checkpoint.
 *
 * A boot that does NOT know the profile directory never erases what an older
 * boot wrote down: the broken manifest must not be able to delete the one
 * fact that lets the watchdog find its way home.
 *
 * @param {object} state
 * @param {{ dir?: string, source?: string }|null} resolved
 * @param {number} [now]
 * @returns {object} the same state
 */
export function writeProfileDirFact(state, resolved, now = Date.now()) {
  if (!isObject(state)) return state;
  const fact = profileDirFact(resolved, now);
  if (fact !== null) state.profileDir = fact;
  return state;
}
