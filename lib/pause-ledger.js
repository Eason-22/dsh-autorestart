/**
 * THE PAUSE LEDGER — ON DISK BEFORE THE RESTART, NOT AFTER IT
 * (2026-12-14, t41 — the hole t40 left open.)
 *
 * t40 paused a blocking team with `void promise.then(...)`: fire and forget. The
 * record lived in `state.pausedTeams`, which is flushed on the next persist —
 * and a restart can happen between the POST and that flush. The team came back
 * with a refreshed `updatedAt`, the "was this restart interrupted?" rule said
 * no, and the pause became a deadlock: stopped before the restart, never
 * resumed after it.
 *
 * TWO ANSWERS, BOTH HERE:
 *
 *   B. WRITE IT AT ONCE. The ledger is its own small file, written atomically
 *      the moment a pause starts (`status: 'pausing'`), then updated to
 *      `'paused'` or `'failed'`. Even if the process dies in the same instant,
 *      the disk already says what we did.
 *
 *   A. WAIT BEFORE KILLING. `waitForPauseWork` gives the in-flight pause up to
 *      three seconds to land; on timeout it RETURNS, it does not throw and does
 *      not hold the restart. The caller persists right after.
 *
 * AND THE ASYMMETRY THAT MATTERS: only `paused` counts as "this restart
 * interrupted it". A `failed` pause must NOT be dressed up as an interruption —
 * the team was never stopped, so resuming it is not the recovery of anything.
 *
 * ESM only, Node builtins only.
 */

import fs from 'node:fs'
import path from 'node:path'

export const PAUSE_LEDGER_FILE = 'paused-teams.json'
export const PAUSE_STATES = Object.freeze({ PAUSING: 'pausing', PAUSED: 'paused', FAILED: 'failed' })

/** HOW LONG A RECORD MAY SAY 'pausing' BEFORE IT IS A LIE (2026-12-14, t42). */
export const PAUSING_LIMIT_MS = 2 * 60 * 1000

/**
 * NOBODY STAYS IN 'pausing' (2026-12-14, t42 — the field reading).
 *
 * Three teams sat in `pausing` for ever: the POST had been refused (401) and the
 * result was never written back, so the ledger said "we are about to pause" about
 * something that had already finished failing. A state that only a successful
 * continuation leaves is a state that lies whenever the continuation never comes.
 *
 * Every record therefore ENDS: a `pausing` older than the limit is turned into a
 * `failed` with a readable reason, on the spot, and reported.
 *
 * @returns {{converged: Array<{teamId: string, ageMs: number}>, ledger: object}}
 */
export function convergePauseLedger(stateFile, { now = () => Date.now(), limitMs = PAUSING_LIMIT_MS } = {}) {
  const ledger = readPauseLedger(stateFile)
  const at = now()
  const converged = []
  let changed = false
  for (const [teamId, entry] of Object.entries(ledger)) {
    if (entry.status !== PAUSE_STATES.PAUSING) continue
    const since = Number.isFinite(entry.at) ? entry.at : null
    const ageMs = since === null ? Number.POSITIVE_INFINITY : Math.max(0, at - since)
    if (ageMs < limitMs) continue
    ledger[teamId] = {
      ...entry,
      status: PAUSE_STATES.FAILED,
      reason: 'stale-pausing',
      detail: `the pause was never confirmed (${since === null ? 'no timestamp' : `${Math.round(ageMs / 1000)}s`} old) — the host never answered, or the answer was lost`,
    }
    converged.push({ teamId, ageMs })
    changed = true
  }
  if (changed) writePauseLedger(stateFile, ledger, { now })
  return { converged, ledger }
}

/** Records still saying 'pausing' — the ledger's own self-check surface. */
export function stillPausing(stateFile, { now = () => Date.now(), limitMs = PAUSING_LIMIT_MS } = {}) {
  const ledger = readPauseLedger(stateFile)
  const at = now()
  return Object.entries(ledger)
    .filter(([, entry]) => entry.status === PAUSE_STATES.PAUSING)
    .filter(([, entry]) => !Number.isFinite(entry.at) || at - entry.at >= limitMs)
    .map(([teamId]) => teamId)
}

/** Where the ledger lives: next to the state file, so it survives the restart. */
export function pauseLedgerPath(stateFile) {
  const dir = path.dirname(String(stateFile ?? ''))
  return path.join(dir, PAUSE_LEDGER_FILE)
}

/**
 * Read the ledger. A missing or unreadable file is an empty ledger — this is a
 * report, never a reason to fail the boot.
 *
 * @returns {Record<string, {generation: number|null, at: number|null, status: string, reason?: string, detail?: string}>}
 */
export function readPauseLedger(stateFile) {
  try {
    const raw = JSON.parse(fs.readFileSync(pauseLedgerPath(stateFile), 'utf8'))
    const teams = raw && typeof raw.teams === 'object' && raw.teams !== null ? raw.teams : {}
    const clean = {}
    for (const [teamId, entry] of Object.entries(teams)) {
      if (!entry || typeof entry !== 'object') continue
      clean[String(teamId)] = {
        generation: Number.isFinite(Number(entry.generation)) ? Number(entry.generation) : null,
        at: Number.isFinite(Number(entry.at)) ? Number(entry.at) : null,
        status: String(entry.status ?? ''),
        ...(typeof entry.reason === 'string' ? { reason: entry.reason } : {}),
        ...(typeof entry.detail === 'string' ? { detail: entry.detail } : {}),
      }
    }
    return clean
  } catch {
    return {}
  }
}

/** Atomic write: a half-written ledger would be worse than none. */
export function writePauseLedger(stateFile, teams, { now = () => Date.now() } = {}) {
  const file = pauseLedgerPath(stateFile)
  const body = JSON.stringify({ version: 1, updatedAt: now(), teams: teams ?? {} }, null, 2)
  const temp = `${file}.tmp-${process.pid}`
  fs.writeFileSync(temp, body, 'utf8')
  fs.renameSync(temp, file)
  return file
}

/** One entry, merged into the ledger and flushed. Returns the whole ledger. */
export function stampPausedTeam(stateFile, teamId, entry, { now = () => Date.now() } = {}) {
  const ledger = readPauseLedger(stateFile)
  ledger[String(teamId)] = {
    generation: Number.isFinite(Number(entry && entry.generation)) ? Number(entry.generation) : null,
    at: Number.isFinite(Number(entry && entry.at)) ? Number(entry.at) : now(),
    status: String((entry && entry.status) ?? PAUSE_STATES.PAUSING),
    ...(entry && typeof entry.reason === 'string' ? { reason: entry.reason } : {}),
    ...(entry && typeof entry.detail === 'string' ? { detail: entry.detail } : {}),
  }
  writePauseLedger(stateFile, ledger, { now })
  return ledger
}

/**
 * WHICH TEAMS THIS RESTART REALLY PAUSED.
 *
 * `failed` is deliberately absent: a pause that did not land did not stop the
 * team, so the boot must not treat it as interrupted.
 *
 * @returns {string[]} teamIds
 */
export function pausedByThisRestart(stateFile) {
  const ledger = readPauseLedger(stateFile)
  return Object.entries(ledger)
    .filter(([, entry]) => entry.status === PAUSE_STATES.PAUSED)
    .map(([teamId]) => teamId)
}

/**
 * WAIT FOR THE IN-FLIGHT PAUSE — BUT NEVER LONGER THAN THE BUDGET (t41, answer A).
 *
 * @param {Promise<any>|null|undefined} work
 * @param {{ timeoutMs?: number, now?: Function }} [options]
 * @returns {Promise<{completed: boolean, timedOut: boolean, detail: string}>}
 */
export async function waitForPauseWork(work, { timeoutMs = 3000 } = {}) {
  if (!work || typeof work.then !== 'function') {
    return { completed: true, timedOut: false, detail: 'there was no pause in flight' }
  }
  let timer = null
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ __timeout: true }), Math.max(0, Number(timeoutMs) || 0))
  })
  try {
    const settled = await Promise.race([work.then((value) => ({ __value: value })), timeout])
    if (settled && settled.__timeout === true) {
      // THE RESTART GOES ON: a pause that does not answer in three seconds is a
      // note in the record, not a reason to keep the user waiting.
      return {
        completed: false,
        timedOut: true,
        detail: `the pause did not finish within ${timeoutMs}ms; the restart went on without it`,
      }
    }
    return { completed: true, timedOut: false, detail: 'the pause finished before the restart' }
  } catch (error) {
    return {
      completed: true,
      timedOut: false,
      detail: `the pause finished with an error: ${String(error && error.message ? error.message : error)}`,
    }
  } finally {
    if (timer) clearTimeout(timer)
  }
}
