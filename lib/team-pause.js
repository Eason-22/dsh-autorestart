/**
 * PAUSE THE TEAM THAT IS HOLDING THE RESTART UP (2026-12-14, t40).
 *
 * THE RULE IS THE SAME ONE `disarmBlockingGoals` FOLLOWS, and that is the whole
 * point: a team whose captain is one of the sessions blocking the restart is
 * paused the same way a blocking goal is disarmed — after the requesters have
 * stopped, once per generation, and a failure never holds the restart up.
 *
 * THE ENTRY POINT IS THE HOST'S OWN ROUTE (verified, not guessed):
 *
 *     POST <origin>/plugins/dsh-agent-teams/pause   { teamId, expectedRevision? }
 *
 * The route resolves the workspace and the captain itself. It answers 409 for a
 * `staged` plan (not approved yet) and for a `halted` team (resume it first) —
 * which is why those two are filtered HERE, before anything is sent.
 *
 * PAUSE IS A SOFT PAUSE: no new work, active members are drained, unfinished
 * tasks and conversation history are kept. The captain's turn is closed as "the
 * user cancelled", so it is NOT resumed by the restart — which is exactly what
 * makes the pause worth doing.
 *
 * ESM only, Node builtins only.
 */

import fs from 'node:fs'
import path from 'node:path'

import { createHostAuth } from './host-auth.js'

export const TEAM_DIR_NAME = '.agent-teams'
export const PAUSE_PATH = '/plugins/dsh-agent-teams/pause'

/** The team record, read the one way this plugin reads it. */
export function describeTeamShape(team) {
  const control = team && typeof team.runtimeControl === 'object' && team.runtimeControl !== null ? team.runtimeControl : null
  const tasks = Array.isArray(team && team.tasks) ? team.tasks : []
  const finished = (task) => {
    const status = task && typeof task.status === 'string' ? task.status : ''
    return status === 'completed' || status === 'cancelled' || status === 'failed'
  }
  return {
    teamId: String((team && (team.id ?? team.teamId)) ?? ''),
    captainSessionId: String((team && team.captainSessionId) ?? ''),
    halted: team && team.halted === true,
    phase: team && typeof team.phase === 'string' ? team.phase : null,
    revision: control && Number.isFinite(Number(control.revision)) ? Number(control.revision) : null,
    unfinished: tasks.filter((task) => !finished(task)).length,
  }
}

/**
 * WHICH TEAMS MAY BE PAUSED RIGHT NOW.
 *
 * FOUR REASONS TO LEAVE A TEAM ALONE, and each one is named in the answer so the
 * record says WHY instead of "skipped":
 *   - `halted`      it is stopped already (resume it first, the route would 409)
 *   - `staged`      the plan is not approved yet (the route would 409)
 *   - `settled`     it has no unfinished work: nothing is holding the restart up
 *   - `not-blocking` its captain is not one of the sessions blocking the restart
 *
 * @param {object} input
 * @param {Array<object>} input.teams
 * @param {Set<string>|string[]} input.blockingSessionIds
 * @returns {{chosen: object[], skipped: Array<{teamId: string, reason: string}>}}
 */
export function selectTeamsToPause({ teams = [], blockingSessionIds = [] } = {}) {
  const blocking = blockingSessionIds instanceof Set
    ? new Set([...blockingSessionIds].map(String))
    : new Set((Array.isArray(blockingSessionIds) ? blockingSessionIds : []).map(String))
  const chosen = []
  const skipped = []
  for (const team of Array.isArray(teams) ? teams : []) {
    const shape = describeTeamShape(team)
    if (shape.teamId === '') {
      skipped.push({ teamId: '', reason: 'no-team-id' })
      continue
    }
    if (shape.halted) {
      skipped.push({ teamId: shape.teamId, reason: 'halted' })
      continue
    }
    if (shape.phase === 'staged') {
      skipped.push({ teamId: shape.teamId, reason: 'staged' })
      continue
    }
    if (!(shape.unfinished > 0)) {
      skipped.push({ teamId: shape.teamId, reason: 'settled' })
      continue
    }
    if (!blocking.has(shape.captainSessionId)) {
      skipped.push({ teamId: shape.teamId, reason: 'not-blocking' })
      continue
    }
    chosen.push(shape)
  }
  return { chosen, skipped }
}

/**
 * ASK THE HOST TO PAUSE ONE TEAM.
 *
 * It never throws: the answer is `{ ok, reason, detail }`, where `detail` is the
 * host's OWN SENTENCE (or the failure that stopped us before it answered). A
 * restart must not be held up by a pause that did not work.
 *
 * @param {object} input
 * @returns {Promise<{ok: boolean, status?: number, reason: string, detail: string}>}
 */
export async function pauseTeam({
  origin,
  teamId,
  sessionId = '',
  expectedRevision = null,
  fetchImpl = null,
  request = null,
  tokenOf = null,
  timeoutMs = 5000,
} = {}) {
  const id = String(teamId ?? '')
  if (id === '') return { ok: false, reason: 'no-team-id', detail: 'the team record carries no id' }

  // THE BODY AgentTeams ASKS FOR (read out of its own interface code, t42):
  //   { sessionId: <captain>, teamId, expectedRevision? }
  const body = { teamId: id }
  if (String(sessionId ?? '') !== '') body.sessionId = String(sessionId)
  if (Number.isFinite(Number(expectedRevision))) body.expectedRevision = Number(expectedRevision)

  // THE ADMISSION FIRST (t42): the route is behind the host's session check, so
  // an unauthenticated POST is a 401 no matter how right the body is. The
  // authenticated poster already knows the host — it needs no origin of its own.
  if (typeof request === 'function') {
    try {
      const answer = await request(PAUSE_PATH, body)
      return {
        ok: answer && answer.ok === true,
        status: Number(answer && answer.status) || 0,
        reason: String((answer && answer.reason) || (answer && answer.ok ? 'paused' : 'pause-failed')),
        detail: String((answer && answer.detail) || ''),
      }
    } catch (error) {
      return { ok: false, reason: 'pause-threw', detail: String(error && error.message ? error.message : error) }
    }
  }

  if (typeof origin !== 'string' || origin === '') {
    return { ok: false, reason: 'no-host-origin', detail: 'the host has not published an origin yet' }
  }

  const doFetch = typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch
  if (typeof doFetch !== 'function') {
    return { ok: false, reason: 'no-fetch', detail: 'this runtime has no fetch' }
  }

  // THE ADMISSION (t42): the route is behind the host's session check, so an
  // unauthenticated POST is a 401 no matter how right the body is. `request` is
  // the authenticated poster; without one we build it here from the token.
  if (typeof tokenOf === 'function') {
    const auth = createHostAuth({ origin, tokenOf, fetchImpl, timeoutMs })
    const answer = await auth.post(PAUSE_PATH, body)
    return {
      ok: answer.ok === true,
      status: answer.status,
      reason: answer.reason,
      detail: answer.detail,
    }
  }

  const controller = typeof AbortController === 'function' ? new AbortController() : null
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null
  try {
    const response = await doFetch(`${origin}${PAUSE_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller ? controller.signal : undefined,
    })
    const status = Number(response && response.status) || 0
    let text = ''
    try {
      text = await response.text()
    } catch {
      text = ''
    }
    if (response && response.ok === true) {
      return { ok: true, status, reason: 'paused', detail: text.slice(0, 200) }
    }
    return { ok: false, status, reason: `http-${status || 'unknown'}`, detail: text.slice(0, 200) }
  } catch (error) {
    const detail = String(error && error.message ? error.message : error)
    const aborted = error && (error.name === 'AbortError' || /abort/i.test(detail))
    return { ok: false, reason: aborted ? 'timeout' : 'pause-threw', detail }
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** The team records under `<dir>/.agent-teams/*​/team.json`, read only. */
export function readTeamsUnder(dir) {
  const base = path.join(String(dir), TEAM_DIR_NAME)
  let names = []
  try {
    names = fs.readdirSync(base)
  } catch {
    return []
  }
  const teams = []
  for (const name of names) {
    const file = path.join(base, name, 'team.json')
    try {
      teams.push(JSON.parse(fs.readFileSync(file, 'utf8')))
    } catch {
      // A half-written or missing record is not this pass' business.
    }
  }
  return teams
}

/**
 * THE WHOLE STEP: find the teams that hold the restart up and pause them.
 *
 * ONE PAUSE PER TEAM PER GENERATION. The tick runs every three seconds; without
 * the memo the same team would be POSTed to on every poll. A FAILED pause is
 * memoised too — a wrong route does not fix itself in three seconds, and the
 * record would turn into a scroll.
 *
 * @param {object} input
 * @param {string[]} input.dirs             workspaces to scan (read only)
 * @param {Set<string>|string[]} input.blockingSessionIds
 * @param {number|null} input.generation    this restart cycle
 * @param {Map<string, number>} input.pausedForCycle
 * @param {Function} [input.fetchImpl]
 * @param {Function} [input.now]
 * @returns {Promise<{paused: object[], failed: object[], skipped: object[]}>}
 */
export async function pauseBlockingTeams({
  request = null,
  tokenOf = null,
  dirs = [],
  blockingSessionIds = [],
  generation = null,
  pausedForCycle = new Map(),
  origin = '',
  fetchImpl = null,
  now = () => Date.now(),
} = {}) {
  const teams = []
  const seen = new Set()
  for (const dir of Array.isArray(dirs) ? dirs : []) {
    for (const team of readTeamsUnder(dir)) {
      const shape = describeTeamShape(team)
      if (shape.teamId === '' || seen.has(shape.teamId)) continue
      seen.add(shape.teamId)
      teams.push(team)
    }
  }
  const { chosen, skipped } = selectTeamsToPause({ teams, blockingSessionIds })

  const paused = []
  const failed = []
  for (const team of chosen) {
    // ONE PAUSE PER CYCLE: asked before anything is sent, so a poll cannot
    // repeat it and a failure cannot repeat the noise either.
    if (generation !== null && pausedForCycle.get(team.teamId) === generation) continue
    if (generation !== null) pausedForCycle.set(team.teamId, generation)
    const result = await pauseTeam({
      origin,
      teamId: team.teamId,
      sessionId: team.captainSessionId,
      expectedRevision: team.revision,
      fetchImpl,
      request,
      tokenOf,
    })
    const at = now()
    if (result.ok) {
      // THE CAPTAIN GOES WITH THE RECORD (t46): the boot needs to know whose
      // goal the host may have flipped to `paused` because of THIS pause.
      paused.push({ teamId: team.teamId, sessionId: team.captainSessionId, pausedAt: at, generation, status: result.status ?? null })
    } else {
      failed.push({
        teamId: team.teamId,
        reason: String(result.reason),
        detail: String(result.detail ?? ''),
        door: 'http',
        failedAt: at,
        generation,
      })
    }
  }
  return { paused, failed, skipped }
}
