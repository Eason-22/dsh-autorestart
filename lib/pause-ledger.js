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
 * ONE SET OF PAUSE INTENTS, TWO READERS (t53, M6 — the gen 1265/1266 field
 * reading). A pause this plugin STARTED is recorded in one of three states:
 * `paused` (confirmed), `pausing` (the request is on its way) or `failed` with
 * reason `stale-pausing` (the confirmation was LOST — the pause may well have
 * landed: in the field the target flipped to paused 0.56 s after our POST while
 * the ledger still said `failed`). All three mean "we initiated this pause".
 * `ourPauseIntents` is the ONLY reader of that set: the goal side and the team
 * side both take their answer from it, so they can never disagree. A `failed`
 * pause with any OTHER reason never landed and is not an intent.
 *
 * ESM only, Node builtins only.
 */

import fs from 'node:fs'
import path from 'node:path'

export const PAUSE_LEDGER_FILE = 'paused-teams.json'
export const PAUSE_STATES = Object.freeze({ PAUSING: 'pausing', PAUSED: 'paused', FAILED: 'failed' })

/**
 * IS THIS LEDGER ENTRY A PAUSE THIS PLUGIN INITIATED? (t53, M6)
 *
 * The ONE answer to "did we start a pause on this team": paused, pausing, and
 * failed only when the failure means "the confirmation was lost" (stale-pausing).
 * A failed pause for any other reason (401, 500, ...) never landed.
 *
 * @param {object} entry one ledger entry
 * @returns {boolean}
 */
export function isPauseIntentEntry(entry) {
  if (!entry || typeof entry !== 'object') return false
  if (entry.status === PAUSE_STATES.PAUSED || entry.status === PAUSE_STATES.PAUSING) return true
  return entry.status === PAUSE_STATES.FAILED && entry.reason === 'stale-pausing'
}

/**
 * WHICH GENERATIONS' INTENTS SPEAK FOR A BOOT OF GENERATION `generation` (t53).
 *
 * A pause is stamped with the generation of the cycle that asked for the restart
 * (`restart.generation`); the boot that performs that restart is the NEXT
 * generation. In the field: the intent is generation 1265, the boot is 1266.
 * So an intent speaks for a boot when it belongs to the boot's own generation
 * (same-cycle reads) or to the generation right before it (the cycle whose
 * restart this boot is). An intent of generation 1264 is NOT this boot's pause.
 *
 * @param {number|null} entryGeneration
 * @param {number|null} bootGeneration
 * @returns {boolean}
 */
export function pauseIntentInScope(entryGeneration, bootGeneration) {
  if (bootGeneration === null || bootGeneration === undefined) return true
  const g = Number(bootGeneration)
  if (!Number.isFinite(g)) return true
  const e = Number(entryGeneration)
  if (!Number.isFinite(e)) return false
  return e === g || e === g - 1
}

/** Keep only the plain, meaningful fields of a goal snapshot (t53, M8). */
function cleanGoalSnapshot(raw) {
  if (!raw || typeof raw !== 'object') return null
  const out = {}
  if (typeof raw.goalId === 'string' && raw.goalId !== '') out.goalId = raw.goalId
  if (typeof raw.phase === 'string' && raw.phase !== '') out.phase = raw.phase
  if (Number.isFinite(Number(raw.revision))) out.revision = Number(raw.revision)
  if (Number.isFinite(Number(raw.updatedAt))) out.updatedAt = Number(raw.updatedAt)
  if (Number.isFinite(Number(raw.at))) out.at = Number(raw.at)
  if (typeof raw.source === 'string' && raw.source !== '') out.source = raw.source
  return Object.keys(out).length > 0 ? out : null
}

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

/** The last CONFIRMED pause we recorded for this team (t54, M8′). */
export function confirmedOf(entry) {
  if (!entry || typeof entry !== 'object') return null
  const raw = entry.lastConfirmed && typeof entry.lastConfirmed === 'object' ? entry.lastConfirmed : null
  if (raw !== null) {
    const snap = cleanGoalSnapshot(raw.goalSnapshot)
    return {
      generation: Number.isFinite(Number(raw.generation)) ? Number(raw.generation) : null,
      at: Number.isFinite(Number(raw.at)) ? Number(raw.at) : null,
      sessionId: typeof raw.sessionId === 'string' ? raw.sessionId : '',
      ...(snap !== null ? { goalSnapshot: snap } : {}),
    }
  }
  // LEGACY: a record written before lastConfirmed existed. A row that still says
  // `paused` IS the confirmation itself.
  if (entry.status === PAUSE_STATES.PAUSED) {
    const snap = cleanGoalSnapshot(entry.goalSnapshot)
    return {
      generation: Number.isFinite(Number(entry.generation)) ? Number(entry.generation) : null,
      at: Number.isFinite(Number(entry.at)) ? Number(entry.at) : null,
      sessionId: typeof entry.sessionId === 'string' ? entry.sessionId : '',
      ...(snap !== null ? { goalSnapshot: snap } : {}),
    }
  }
  return null
}

/**
 * DID THIS TEAM REALLY GET STOPPED BY US? (t54, H7)
 *
 * Only a CONFIRMED pause counts for the TEAM side (resuming a team is undoing a
 * stop: a pause whose confirmation was lost may never have landed — in the field
 * the three gen-1266 attempts left their teams running). The GOAL side may also
 * use an unconfirmed intent as a lead, but only with a snapshot/fact behind it.
 */
export function isConfirmedPause(entry) {
  const confirmed = confirmedOf(entry)
  return confirmed !== null && confirmed.at !== null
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
        // WHO CAPTAINED THE TEAM WE PAUSED (t46): the session whose goal the
        // host may have flipped to `paused` 0.56 s later. Without it the boot
        // cannot tell "our pause stopped that goal" from "the user stopped it".
        ...(typeof entry.sessionId === 'string' && entry.sessionId !== '' ? { sessionId: entry.sessionId } : {}),
        ...(typeof entry.reason === 'string' ? { reason: entry.reason } : {}),
        ...(typeof entry.detail === 'string' ? { detail: entry.detail } : {}),
        // THE GOAL AS IT WAS WHEN WE PAUSED ITS CAPTAIN (t53, M8): the host's
        // `revision` increments on EVERY durable goal mutation (see GoalRef in
        // dsh-goal), so a revision beyond the one our pause can explain means the
        // goal was changed again afterwards - by the user.
        ...(cleanGoalSnapshot(entry.goalSnapshot) !== null ? { goalSnapshot: cleanGoalSnapshot(entry.goalSnapshot) } : {}),
        // THE LAST CONFIRMED PAUSE IS HISTORY (t54, M8′): a later attempt that never
        // landed must not erase the pause that really stopped the team.
        ...(entry.lastConfirmed && typeof entry.lastConfirmed === 'object'
          ? {
              lastConfirmed: {
                ...entry.lastConfirmed,
                ...(cleanGoalSnapshot(entry.lastConfirmed.goalSnapshot) !== null
                  ? { goalSnapshot: cleanGoalSnapshot(entry.lastConfirmed.goalSnapshot) }
                  : {}),
              },
            }
          : {}),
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
  // THE CAPTAIN IS KEPT ACROSS STAMPS (t46): a later `paused` stamp that does not
  // repeat the session must not lose who the team belonged to.
  const prior = ledger[String(teamId)] || {}
  const sessionId = entry && typeof entry.sessionId === 'string' && entry.sessionId !== ''
    ? entry.sessionId
    : (typeof prior.sessionId === 'string' ? prior.sessionId : '')
  // THE GOAL SNAPSHOT TAKEN WHEN WE PAUSED ITS CAPTAIN (t53, M8) is carried
  // forward like the captain: a later stamp that does not repeat it keeps it,
  // a fresh observation replaces it.
  const freshSnapshot = entry ? cleanGoalSnapshot(entry.goalSnapshot) : null
  const goalSnapshot = freshSnapshot !== null ? freshSnapshot : cleanGoalSnapshot(prior.goalSnapshot)
  const status = String((entry && entry.status) ?? PAUSE_STATES.PAUSING)
  // THE LAST CONFIRMED PAUSE IS NEVER OVERWRITTEN BY AN ATTEMPT THAT DID NOT LAND
  // (t54, M8′): only a new CONFIRMED pause replaces it. The history keeps its own
  // generation, time, captain and goal snapshot.
  const priorConfirmed = confirmedOf(prior)
  const at = Number.isFinite(Number(entry && entry.at)) ? Number(entry.at) : now()
  const generation = Number.isFinite(Number(entry && entry.generation)) ? Number(entry.generation) : null
  // A CONFIRMED PAUSE IS NOT DEMOTED BY A LATER TICK (t59, C — the gen 1272 field).
  //
  // Every poll tick stamped status:'pausing' on the blocking teams again, even
  // after the host had CONFIRMED the pause of this round. The ledger then read
  // "pausing at 13:03:42" (a later tick) over "lastConfirmed at 13:02:30", and
  // the top-level status never said 'paused' again. One round, one answer: a
  // 'pausing' stamp for the SAME round as an existing confirmation (or an
  // existing confirmed row) is a no-op — the ledger keeps status:'paused' and the
  // time of the confirmation.
  const sameRound = (a, b) => {
    const norm = (v) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? null : Number(v))
    return norm(a) === norm(b)
  }
  const confirmedThisRound = priorConfirmed !== null && sameRound(priorConfirmed.generation, generation)
  const pausedThisRound = prior.status === PAUSE_STATES.PAUSED && sameRound(prior.generation, generation)
  if (status === PAUSE_STATES.PAUSING && (confirmedThisRound || pausedThisRound)) {
    return ledger
  }
  const lastConfirmed = status === PAUSE_STATES.PAUSED
    ? { generation, at, sessionId, ...(goalSnapshot !== null ? { goalSnapshot } : {}) }
    : priorConfirmed
  ledger[String(teamId)] = {
    ...(lastConfirmed !== null ? { lastConfirmed } : {}),
    generation,
    at,
    status,
    ...(sessionId !== '' ? { sessionId } : {}),
    ...(entry && typeof entry.reason === 'string' ? { reason: entry.reason } : {}),
    ...(entry && typeof entry.detail === 'string' ? { detail: entry.detail } : {}),
    ...(goalSnapshot !== null ? { goalSnapshot } : {}),
  }
  writePauseLedger(stateFile, ledger, { now })
  return ledger
}

/**
 * OUR PAUSE INTENTS: THE ONE READER BOTH SIDES USE (t53, M6).
 *
 * Every pause this plugin initiated — in ANY of its three states (paused,
 * pausing, failed+stale-pausing) — with its captain, time, generation and the
 * goal snapshot taken when the pause was made. The goal side (ownTeamPauseOf)
 * and the team side (selectTeams' pausedTeamIds) both take their intents from
 * HERE; there is no second state set anywhere.
 *
 * SCOPE: an intent speaks for the boot of generation `generation` when it belongs
 * to that generation or to the generation right before it (the cycle whose
 * restart the boot performs). generation === null reads the whole ledger (only
 * for diagnostics and raw unit tests).
 *
 * @returns {Array<{teamId: string, sessionId: string, at: number|null, generation: number|null, status: string, confirmed: boolean, reason?: string, goalSnapshot?: object}>}
 */
export function ourPauseIntents(stateFile, { generation = null } = {}) {
  const ledger = readPauseLedger(stateFile)
  const scoped = generation !== null && generation !== undefined && Number.isFinite(Number(generation))
    ? Number(generation)
    : null
  return Object.entries(ledger)
    .filter(([, entry]) => isPauseIntentEntry(entry))
    // IN SCOPE when the current attempt OR the last confirmed pause speaks for this
    // boot (t54, M8′: the confirmed pause is the one that matters for ownership).
    .filter(([, entry]) => {
      const confirmed = confirmedOf(entry)
      return pauseIntentInScope(entry.generation, scoped) || (confirmed !== null && pauseIntentInScope(confirmed.generation, scoped))
    })
    .map(([teamId, entry]) => {
      const confirmed = confirmedOf(entry)
      return {
        teamId,
        // MAY BE EMPTY on records written before t51 (M4): the caller enriches it
        // from the team file (the captain the team names) before attributing.
        sessionId: typeof entry.sessionId === 'string' ? entry.sessionId : (confirmed !== null ? confirmed.sessionId : ''),
        at: Number.isFinite(entry.at) ? entry.at : null,
        generation: Number.isFinite(entry.generation) ? entry.generation : null,
        status: String(entry.status ?? ''),
        // WHETHER A PAUSE WAS EVER CONFIRMED (t61): the top-level `status` can be
        // 'failed' + stale-pausing (or 'pausing') while lastConfirmed sits behind
        // it; callers must read this boolean instead of guessing from `status`.
        confirmed: isConfirmedPause(entry),
        ...(typeof entry.reason === 'string' ? { reason: entry.reason } : {}),
        ...(entry.goalSnapshot ? { goalSnapshot: entry.goalSnapshot } : {}),
        ...(confirmed !== null ? { lastConfirmed: confirmed } : {}),
      }
    })
}

/**
 * WHICH TEAMS THIS BOOT MAY RESUME AS "PAUSED BY US" — the SAME intent set as
 * the goal side (t53, M6: it used to accept only `paused`, which made the team
 * side skip `goal-confirm-gate` as not-interrupted in the field).
 *
 * @returns {string[]} teamIds
 */
export function pausedByThisRestart(stateFile, { generation = null } = {}) {
  // CONFIRMED PAUSES ONLY (t54, H7): resuming a team is undoing a stop, and only a
  // stop the host confirmed is one we may undo. An unconfirmed attempt (pausing /
  // failed+stale-pausing) must NEVER bypass the user's own pause.
  const scoped = generation !== null && generation !== undefined && Number.isFinite(Number(generation)) ? Number(generation) : null
  const ledger = readPauseLedger(stateFile)
  return Object.entries(ledger)
    .filter(([, entry]) => isConfirmedPause(entry))
    .filter(([, entry]) => pauseIntentInScope(confirmedOf(entry).generation, scoped))
    .map(([teamId]) => teamId)
}

/**
 * THE CAPTAINS OF THE TEAMS THIS BOOT REALLY PAUSED (2026-12-30, team return).
 *
 * The team side may only undo a stop the host CONFIRMED and only for the pause
 * this boot belongs to: isConfirmedPause + pauseIntentInScope, the same two
 * gates pausedByThisRestart uses. A pausing attempt, a failed / stale-pausing
 * attempt with no confirmation behind it, an old generation and a team the user
 * paused themselves (never in this ledger) all stay out.
 *
 * Unlike pausedByThisRestart this keeps the captain: the boot recovery needs
 * the SESSION to wake, not only the team id. Records written before the ledger
 * carried a captain inside lastConfirmed may still name it on the top level; a
 * record that names nobody at all is returned with sessionId '' so the caller
 * can enrich it from the team file.
 *
 * The confirmed goal snapshot travels too (2026-12-30, review T4-F1): it is the
 * ownership evidence the boot writes into the captain's `goalPausedByUs` claim
 * when its checkpoint entry is already gone — the ledger, not a stale checkpoint
 * record, is the fact that OUR confirmed pause is what stopped the team.
 *
 * @returns {Array<{teamId: string, sessionId: string, generation: number|null, at: number, goalSnapshot: object|null}>}
 */
export function confirmedPausedTeamCaptains(stateFile, { generation = null } = {}) {
  const scoped = generation !== null && generation !== undefined && Number.isFinite(Number(generation))
    ? Number(generation)
    : null
  const ledger = readPauseLedger(stateFile)
  const out = []
  for (const [teamId, entry] of Object.entries(ledger)) {
    if (!isConfirmedPause(entry)) continue
    const confirmed = confirmedOf(entry)
    if (confirmed === null || confirmed.at === null) continue
    if (!pauseIntentInScope(confirmed.generation, scoped)) continue
    const confirmedSession = typeof confirmed.sessionId === 'string' ? confirmed.sessionId : ''
    const entrySession = typeof entry.sessionId === 'string' ? entry.sessionId : ''
    out.push({
      teamId,
      sessionId: confirmedSession !== '' ? confirmedSession : entrySession,
      generation: confirmed.generation,
      at: confirmed.at,
      goalSnapshot: confirmed.goalSnapshot && typeof confirmed.goalSnapshot === 'object' ? confirmed.goalSnapshot : null,
    })
  }
  return out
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
