/**
 * THE BUILT-IN RECOVERY PARTICIPANT FOR AGENT-TEAMS (2026-12-13, t16).
 *
 * WHY THIS EXISTS. Step 5 built the socket — a `continuum/recovered` event and a
 * `continuumRecovery.registerParticipant()` service — and **nobody plugged
 * anything in**. So after a restart a paused AgentTeams team stayed paused, and
 * the user had to resume it by hand.
 *
 * WHAT THIS PLUGIN MAY AND MAY NOT DO. It knows NOTHING about AgentTeams: it
 * does not import it, it does not require it to expose a service, and it NEVER
 * writes `team.json`. It READS the team files (a scan, nothing else) and then
 * asks AgentTeams to resume itself **through AgentTeams' own entry points**:
 *
 *   1. the `agent_teams_resume` TOOL, executed as the captain conversation
 *      (AgentTeams answers "already running" for a team that does not need it);
 *   2. its HTTP route `POST /plugins/dsh-agent-teams/resume`, with the host's
 *      own origin and the captain's session id;
 *   3. neither available: the attempt is REPORTED and nothing is written. A
 *      plugin that forged `team.json` would be impersonating a team it does not
 *      own, and the next real resume would work on a lie.
 *
 * ONE READING PER FACT (AGENTS.md §14):
 *   - "which teams exist"       → {@link scanTeams}
 *   - "should this one be resumed" → {@link selectTeams}
 *   - "how is a team resumed"   → {@link createAgentTeamsParticipant} (tool → http)
 *
 * ESM only, Node builtins only. No DSH / npm imports.
 */

/** THE MODES of `agentTeamsResume`, in the order they get wider. */
import fs from 'node:fs'

export const AGENT_TEAMS_RESUME_MODES = Object.freeze(['off', 'interrupted-only', 'always'])

/**
 * THE DEFAULT: only the teams THIS restart interrupted.
 *
 * `always` would wake a team the user paused deliberately a week ago, every time
 * the host reboots — a pause is a decision, and a restart is not a reason to
 * undo it. `off` keeps the old manual behaviour. The middle one is the only
 * default that resumes what the restart broke and nothing else.
 */
export const DEFAULT_AGENT_TEAMS_RESUME = 'interrupted-only'

/** The name of the directory the team files live in, inside a workspace. */
export const TEAM_DIR_NAME = '.agent-teams'

/** The file that describes one team. */
export const TEAM_FILE_NAME = 'team.json'

/**
 * THE STATUSES THAT MEAN "THIS TEAM IS NOT WORKING ANY MORE".
 *
 * Taken from AgentTeams' own runtime control: `paused` (durably paused),
 * `pausing` (a pause that did not finish - the process went away in the middle),
 * `partial` (a resume that only woke some members). A `running` team needs
 * nothing, and `resuming` is already being handled by somebody.
 */
export const RECOVERABLE_TEAM_STATUSES = Object.freeze(['paused', 'pausing', 'partial'])

/**
 * THE TASK STATUSES AFTER WHICH NOTHING IS LEFT TO DO.
 *
 * The same three AgentTeams uses (`TERMINAL_TASK_STATUSES`); a task in any other
 * status is unfinished work. A team whose tasks are all terminal has nothing to
 * come back for - resuming it would start an agent for no reason.
 */
export const TERMINAL_TASK_STATUSES = Object.freeze(['completed', 'failed', 'cancelled'])

/**
 * THE ORDER THIS PARTICIPANT RUNS IN.
 *
 * 1000 — deliberately the LAST thing that happens. A participant runs after the
 * session recovery (the broadcast is made after it), but among THEMSELVES the
 * order decides what a participant may assume, and resuming a team can only
 * work once everything it depends on is back: its captain conversation, the
 * tools of the plugins it uses, and any other participant that restores state.
 * A low number here would ask AgentTeams to wake a captain that the recovery
 * pass has not revived yet.
 */
export const AGENT_TEAMS_PARTICIPANT_ORDER = 1000

/** The reason given to AgentTeams when this plugin asks it to resume. */
export const RESUME_REASON = 'the host restarted and interrupted this team (dsh-autorestart recovery)'

/**
 * Coerce the configured value into one of {@link AGENT_TEAMS_RESUME_MODES}.
 *
 * An unknown value falls back to the DEFAULT - not to `off`: a typo in a config
 * row must not silently disable the feature the row was clearly meant to use.
 *
 * @param {unknown} raw
 * @returns {'off'|'interrupted-only'|'always'}
 */
export function normalizeAgentTeamsResume(raw) {
  if (typeof raw === 'string') {
    const value = raw.trim().toLowerCase()
    if (AGENT_TEAMS_RESUME_MODES.includes(value)) return value
  }
  return DEFAULT_AGENT_TEAMS_RESUME
}

/**
 * HOW MANY TASKS OF THIS TEAM ARE STILL OPEN.
 *
 * @param {object} team a parsed `team.json`
 * @returns {number}
 */
export function unfinishedTaskCount(team) {
  const tasks = team !== null && typeof team === 'object' && Array.isArray(team.tasks) ? team.tasks : []
  let count = 0
  for (const task of tasks) {
    if (task === null || typeof task !== 'object') continue
    const status = typeof task.status === 'string' ? task.status : ''
    if (!TERMINAL_TASK_STATUSES.includes(status)) count += 1
  }
  return count
}

/**
 * Read one `team.json` without ever throwing.
 *
 * @param {string} file
 * @param {{ readFileSync?: Function }} [io]
 * @returns {{ ok: true, team: object }|{ ok: false, error: string }}
 */
function readTeamFile(file, io = {}) {
  const read = typeof io.readFileSync === 'function' ? io.readFileSync.bind(io) : fs.readFileSync
  try {
    const raw = read(file, 'utf8')
    const team = JSON.parse(typeof raw === 'string' ? raw : String(raw))
    if (team === null || typeof team !== 'object' || Array.isArray(team)) {
      return { ok: false, error: 'not-an-object' }
    }
    return { ok: true, team }
  } catch (error) {
    return { ok: false, error: String(error && error.message ? error.message : error) }
  }
}

/**
 * WHAT ONE TEAM FILE SAYS, in the shape this module decides with.
 *
 * @param {object} team a parsed `team.json`
 * @param {{ dir?: string, file?: string }} [where]
 * @returns {object}
 */
function describeTeam(team, where = {}) {
  const control = team.runtimeControl !== null && typeof team.runtimeControl === 'object' ? team.runtimeControl : null
  const status = control !== null && typeof control.status === 'string' ? control.status : null
  const tasks = Array.isArray(team.tasks) ? team.tasks : []
  return {
    teamId: typeof team.id === 'string' && team.id !== '' ? team.id : '',
    name: typeof team.name === 'string' ? team.name : '',
    // WHAT THE RUNTIME SAYS. `null` means "this team has no runtime control
    // record at all" - an older file, or a team that never paused.
    status,
    // THE USER'S STOP. It is a decision, and this plugin is not allowed to undo
    // it: a halted team is un-halted by the user, not by a restart.
    halted: team.halted === true,
    // A PLAN THAT WAS NEVER APPROVED. There is no work to resume - the team is
    // waiting for the captain to accept the plan.
    phase: typeof team.phase === 'string' ? team.phase : null,
    captainSessionId: typeof team.captainSessionId === 'string' ? team.captainSessionId : '',
    // THE CRITERION (t30): when the record was last written. `status` stays for
    // the record only - it is computed at runtime and never says "interrupted".
    updatedAt: control !== null && Number.isFinite(Number(control.updatedAt)) ? Number(control.updatedAt) : null,
    tasks: tasks.length,
    unfinished: unfinishedTaskCount(team),
    dir: where.dir ?? '',
    file: where.file ?? '',
  }
}

/**
 * SCAN THE WORKSPACES FOR TEAM FILES. Read-only; never throws.
 *
 * ONE directory level under `.agent-teams/`, which is where AgentTeams keeps
 * one folder per team (`<ws>/.agent-teams/<team>/team.json`). `archive` is a
 * folder of its own in some installs and simply has no `team.json` — it is
 * skipped by the file test, not by a name list, so a team that is really named
 * "archive" is still read.
 *
 * @param {{ dirs?: string[], io?: { readdirSync?: Function, readFileSync?: Function, existsSync?: Function } }} [input]
 * @returns {{ teams: object[], unreadable: {file: string, error: string}[], dirs: string[] }}
 */
export function scanTeams({ dirs = [], io = {} } = {}) {
  const readdir = typeof io.readdirSync === 'function' ? io.readdirSync.bind(io) : fs.readdirSync
  const teams = []
  const unreadable = []
  const scanned = []
  for (const dir of Array.isArray(dirs) ? dirs : []) {
    if (typeof dir !== 'string' || dir === '') continue
    const base = `${dir}/${TEAM_DIR_NAME}`
    // THE ROOT IS LISTED EVEN WHEN IT IS EMPTY (t27): an empty `scannedDirs` cannot
    // tell "nothing was scanned" from "scanned and found nothing", and that is
    // exactly the question the third real boot could not answer.
    scanned.push(base)
    let names = []
    try {
      names = readdir(base)
    } catch {
      // NO `.agent-teams` IN THIS WORKSPACE IS NORMAL: most workspaces have no
      // team at all. It is not even worth a log line.
      continue
    }
    for (const name of names) {
      const file = `${base}/${name}/${TEAM_FILE_NAME}`
      const read = readTeamFile(file, io)
      if (!read.ok) {
        // A FOLDER WITHOUT A FILE IS THE COMMON CASE (archive, a template, a
        // half-created folder). Only an EXISTING file that cannot be parsed is
        // reported, because that one is a real problem.
        if (read.error !== 'no-file-system' && !/ENOENT/.test(read.error)) {
          unreadable.push({ file, error: read.error })
        }
        continue
      }
      teams.push(describeTeam(read.team, { dir, file }))
    }
  }
  return { teams, unreadable, dirs: scanned }
}

/**
 * WHICH TEAMS THIS RUN RESUME, and why the others were left alone.
 *
 * THE RULES, in the order they are asked (the first one that hits wins, so every
 * team lands in exactly ONE bucket and the numbers add up):
 *
 *   1. `halted`          → excludedHalted. The user stopped it.
 *   2. `phase: staged`   → excludedStaged. There is no approved work yet.
 *   3. `running`/other   → skipped. Nothing to do (already working, or a status
 *                          this plugin does not resume).
 *   4. no unfinished work → skipped. All tasks terminal: nothing to come back for.
 *   5. `interrupted-only` and this team is not in the interrupted list → skipped.
 *   6. otherwise         → chosen.
 *
 * @param {{ teams?: object[], mode?: string, interruptedSessions?: string[] }} [input]
 * @returns {{ chosen: object[], skipped: object[], counts: {teamsConsidered:number, excludedHalted:number, excludedStaged:number, excludedIdle:number, excludedNotInterrupted:number} }}
 */
export function selectTeams({
  teams = [],
  mode = DEFAULT_AGENT_TEAMS_RESUME,
  interruptedSessions = [],
  bootAt = null,
  // TEAMS THIS RESTART PAUSED ITSELF (2026-12-14, t40). Pausing refreshes the
  // team record, so `updatedAt` lands AFTER the boot that paused it and the time
  // rule would answer "not interrupted" - the team would come back paused for
  // ever. The record written when we paused is the answer, and it weighs the
  // same as `restartHandover`.
  pausedTeamIds = [],
} = {}) {
  // WHICH BOOT IS "THIS BOOT" (2026-12-14, t30 — the hosted field reading).
  //
  // A team record that predates this process is a team the restart cut off; one
  // written after it started belongs to the process that is running now. The
  // caller passes the boot time; without it this rule cannot be asked, so it is
  // skipped rather than guessed.
  const cutoff = Number.isFinite(bootAt) ? bootAt : null
  // A TEAM THIS RESTART PAUSED ITSELF IS A CANDIDATE (2026-12-14, t40): pausing
  // refreshes `updatedAt`, so the time rule below would answer "not interrupted"
  // and the team would come back paused for ever.
  const pausedByUs = new Set((Array.isArray(pausedTeamIds) ? pausedTeamIds : []).map(String));
  const list = Array.isArray(teams) ? teams : []
  const why = normalizeAgentTeamsResume(mode)
  const interrupted = new Set(
    (Array.isArray(interruptedSessions) ? interruptedSessions : [])
      .filter((id) => typeof id === 'string' && id !== ''),
  )
  const chosen = []
  const skipped = []
  const counts = {
    teamsConsidered: list.length,
    excludedHalted: 0,
    excludedStaged: 0,
    excludedIdle: 0,
    excludedNotInterrupted: 0,
  }
  for (const team of list) {
    if (team.halted === true) {
      counts.excludedHalted += 1
      skipped.push({ teamId: team.teamId, reason: 'halted' })
      continue
    }
    if (team.phase === 'staged') {
      counts.excludedStaged += 1
      skipped.push({ teamId: team.teamId, reason: 'staged' })
      continue
    }
    // THE STORED STATUS IS NOT THE QUESTION (2026-12-14, t30).
    //
    // AgentTeams computes "paused" at RUNTIME (owner is not this process, work
    // not finished) and NEVER writes it back into `runtimeControl.status`. On
    // the hosted machine both teams were `status: "running"` while being
    // exactly the teams a restart had cut off - and the old rule skipped both
    // with `status-running`, so the feature could never fire in the field.
    //
    // "DID THIS RESTART INTERRUPT IT?" IS A QUESTION ABOUT TIME AND WORK:
    //   - the team still has unfinished work, AND
    //   - its record was last written BEFORE this process started.
    // The status is kept in the scan for the record, never as a criterion.
    if (!(team.unfinished > 0)) {
      counts.excludedIdle += 1
      skipped.push({ teamId: team.teamId, reason: 'settled' })
      continue
    }
    if (cutoff !== null && !pausedByUs.has(String(team.teamId))) {
      const touchedAt = Number.isFinite(team.updatedAt) ? team.updatedAt : null
      // NO TIMESTAMP IS NOT "INTERRUPTED": an unreadable record is left alone.
      if (touchedAt !== null && touchedAt > cutoff) {
        counts.excludedIdle += 1
        skipped.push({ teamId: team.teamId, reason: 'not-interrupted' })
        continue
      }
    }
    if (why === 'interrupted-only' && !interrupted.has(team.captainSessionId)) {
      counts.excludedNotInterrupted += 1
      skipped.push({ teamId: team.teamId, reason: 'not-interrupted' })
      continue
    }
    chosen.push(team)
  }
  return { chosen, skipped, counts }
}

/**
 * THE WORKSPACE DIRECTORIES THIS HOST WORKS IN.
 *
 * Four doors, tried in this order, because the host has moved this fact around
 * between releases and a participant that scanned the wrong directory would
 * report "0 teams" for ever:
 *
 *   1. the `workspace` service's own list (`list()` / `roots()`);
 *   2. a `workspace` object on the context that carries `path`;
 *   3. the process' working directory;
 *   4. the caller's explicit list (tests and an operator escape hatch).
 *
 * @param {object} ctx
 * @param {string[]} [extra]
 * @returns {string[]} unique, non-empty directories
 */
export function resolveWorkspaceDirs(ctx, extra = []) {
  const out = []
  const add = (value) => {
    if (typeof value !== 'string' || value.trim() === '') return
    const dir = value.trim()
    if (!out.includes(dir)) out.push(dir)
  }
  for (const dir of Array.isArray(extra) ? extra : []) add(dir)
  // THE LIVE CONVERSATIONS FIRST (2026-12-14, t27 — the third real boot).
  //
  // AgentTeams puts a team under `workspaceOf(captain) + '/.agent-teams'`: the
  // workspace OF THE CONVERSATION, not the host's working directory. The scan
  // used to look at the host's `process.cwd()` and the workspace service — on the
  // real machine neither is the conversation's workspace, so it scanned nothing
  // and honestly reported `teamsConsidered: 0`.
  //
  // THE SAME FACT IS ALREADY HERE, on the recovered agents: a live agent knows
  // the directory its conversation was created in. Reading it from the agent is
  // the closest thing to `workspaceOf(captain)` this plugin can do without
  // importing AgentTeams.
  try {
    const agents = ctx && ctx.agents
    const list = agents && typeof agents.list === 'function' ? agents.list() : []
    for (const agent of Array.isArray(list) ? list : []) {
      for (const value of [
        agent && agent.cwd,
        agent && agent.workspace,
        agent && agent.workspacePath,
        agent && agent.session && agent.session.header && agent.session.header.cwd,
        agent && agent.session && agent.session.header && agent.session.header.workspace,
      ]) add(value)
    }
  } catch {
    /* an agents table that cannot be read is a source that is not there */
  }
  const service = (() => {
    try {
      return ctx && typeof ctx.get === 'function' ? ctx.get('workspace') : undefined
    } catch {
      return undefined
    }
  })()
  for (const reader of ['list', 'roots']) {
    try {
      if (service && typeof service[reader] === 'function') {
        const value = service[reader]()
        for (const item of Array.isArray(value) ? value : []) {
          add(item && typeof item === 'object' ? item.path : item)
        }
      }
    } catch {
      /* a door that fails is simply a door that is not there */
    }
  }
  try {
    add(ctx && ctx.workspace && typeof ctx.workspace === 'object' ? ctx.workspace.path : undefined)
  } catch {
    /* ignore */
  }
  try {
    add(process.cwd())
  } catch {
    /* ignore */
  }
  return out
}

/**
 * THE BUILT-IN RECOVERY PARTICIPANT.
 *
 * It never throws: the recovery of the sessions already happened, and a team
 * that cannot be resumed must not unmake that (the bus treats a throw as a
 * warning anyway — this module simply does not rely on it).
 *
 * @param {{
 *   ctx?: object,
 *   log?: { info?: Function, warn?: Function },
 *   mode?: string|(() => string),
 *   workspaceDirs?: string[]|(() => string[]),
 *   io?: { readdirSync?: Function, readFileSync?: Function },
 *   resumeViaTool?: (input: object) => Promise<object>,
 *   resumeViaHttp?: (input: object) => Promise<object>,
 *   origin?: string|(() => string),
 *   now?: () => number,
 * }} [options]
 * @returns {{ name: string, order: number, always: boolean, recover: (message: object) => Promise<object> }}
 */
export function createAgentTeamsParticipant(options = {}) {
  const ctx = options.ctx !== null && typeof options.ctx === 'object' ? options.ctx : null
  const log = options.log !== null && typeof options.log === 'object' ? options.log : {}
  const info = typeof log.info === 'function' ? log.info.bind(log) : () => {}
  const warn = typeof log.warn === 'function' ? log.warn.bind(log) : () => {}
  const io = options.io !== null && typeof options.io === 'object' ? options.io : {}
  const now = typeof options.now === 'function' ? options.now : () => Date.now()
  const modeOf = typeof options.mode === 'function' ? options.mode : () => options.mode
  const dirsOf = typeof options.workspaceDirs === 'function'
    ? options.workspaceDirs
    : () => (Array.isArray(options.workspaceDirs) ? options.workspaceDirs : resolveWorkspaceDirs(ctx))
  const originOf = typeof options.origin === 'function' ? options.origin : () => options.origin
  // WHEN THIS PROCESS STARTED (t30): the line between "cut off by the restart"
  // and "written by the process that is running now".
  const bootAtOf = typeof options.bootAt === 'function' ? options.bootAt : () => options.bootAt
  const pausedTeamsOf = typeof options.pausedTeams === 'function' ? options.pausedTeams : () => options.pausedTeams
  const resumeViaTool = typeof options.resumeViaTool === 'function' ? options.resumeViaTool : null
  const resumeViaHttp = typeof options.resumeViaHttp === 'function' ? options.resumeViaHttp : null
  /** THE AUTHENTICATED POSTER (t42): the resume route is behind the host check. */
  const authPost = typeof options.authPost === 'function' ? options.authPost : null

  /**
   * IS THE CAPTAIN OF THIS TEAM ALIVE IN THIS PROCESS?
   *
   * `ctx.agents.get(id)` answers the live agent, and the boot recovery of THIS
   * plugin is what brought it back - so by the time a participant runs, the
   * captain of an interrupted team is expected to be there. A captain that
   * cannot be reached is not a reason to guess: the team is skipped and said so.
   */
  const captainIsLive = (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId === '') return false
    try {
      if (!ctx || typeof ctx.agents?.get !== 'function') return false
      return Boolean(ctx.agents.get(sessionId))
    } catch {
      return false
    }
  }

  /** ① THE TOOL of AgentTeams, executed AS THE CAPTAIN. */
  const viaTool = async (team) => {
    if (resumeViaTool !== null) return resumeViaTool({ team, agent: captainAgent(team) })
    const tools = ctx && typeof ctx === 'object' ? ctx.tools : null
    if (!tools || typeof tools.execute !== 'function') {
      return { ok: false, reason: 'tools.execute-unavailable' }
    }
    const agent = captainAgent(team)
    if (!agent) return { ok: false, reason: 'captain-not-live' }
    try {
      const outcome = await tools.execute({
        calls: [{ name: 'agent_teams_resume', arguments: { reason: RESUME_REASON } }],
        agent,
      })
      // THE HOST'S ANSWER IS A BATCH OF OUTCOMES. Anything that names a failure
      // is a failure; a batch that came back at all is a success for our part.
      const failed = Boolean(outcome && typeof outcome === 'object' && outcome.ok === false)
      return failed
        ? { ok: false, reason: 'tool-refused', detail: String(outcome.error ?? outcome.reason ?? '') }
        : { ok: true, via: 'tool' }
    } catch (error) {
      return { ok: false, reason: 'tool-threw', detail: String(error && error.message ? error.message : error) }
    }
  }

  /** ② THE HTTP ROUTE of AgentTeams, on the host's own origin. */
  const viaHttp = async (team) => {
    if (resumeViaHttp !== null) return resumeViaHttp({ team })
    if (authPost !== null) {
      // THE ONE THING THAT MADE THIS DOOR WORK (t42): the POST carries the host's
      // session cookie, obtained by logging in with the token first. Without it
      // the route answers 401 and the team is "no-entry-point-worked" for ever.
      const answer = await authPost('/plugins/dsh-agent-teams/resume', {
        sessionId: team.captainSessionId,
        teamId: team.teamId,
        reason: RESUME_REASON,
      })
      return answer && answer.ok === true
        ? { ok: true, via: 'http' }
        : { ok: false, reason: String((answer && answer.reason) || 'http-refused'), detail: String((answer && answer.detail) || '') }
    }
    const origin = (() => {
      try {
        const value = originOf()
        return typeof value === 'string' ? value.replace(/\/+$/, '') : ''
      } catch {
        return ''
      }
    })()
    if (origin === '') return { ok: false, reason: 'no-host-origin' }
    const url = `${origin}/plugins/dsh-agent-teams/resume`
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sessionId: team.captainSessionId,
          teamId: team.teamId,
          reason: RESUME_REASON,
        }),
      })
      if (!response.ok) {
        const text = await response.text().catch(() => '')
        return { ok: false, reason: `http-${response.status}`, detail: String(text).slice(0, 200) }
      }
      return { ok: true, via: 'http' }
    } catch (error) {
      return { ok: false, reason: 'http-threw', detail: String(error && error.message ? error.message : error) }
    }
  }

  const captainAgent = (team) => {
    try {
      return ctx && typeof ctx.agents?.get === 'function' ? ctx.agents.get(team.captainSessionId) : undefined
    } catch {
      return undefined
    }
  }

  /**
   * RESUME ONE TEAM: tool first, then the route, then nothing.
   *
   * @param {object} team
   * @returns {Promise<{ teamId: string, ok: boolean, via?: string, reason?: string, detail?: string }>}
   */
  const resumeOne = async (team) => {
    const attempts = []
    // ONE DOOR, NOT TWO (2026-12-14, t42). The tool door threw `Tool batch
    // execution failed` on the real host and no argument shape fixed it; the
    // authenticated HTTP door works. Keeping a second entrance that can never
    // open is exactly what §14 forbids, so it is gone, not disabled.
    for (const [name, run] of [['http', viaHttp]]) {
      let result
      try {
        result = await run(team)
      } catch (error) {
        result = { ok: false, reason: `${name}-threw`, detail: String(error && error.message ? error.message : error) }
      }
      if (result && result.ok === true) {
        return { teamId: team.teamId, ok: true, via: result.via ?? name }
      }
      // WHICH DOOR FAILED, AND WHAT IT SAID (2026-12-14, t28). `via` names the
      // door (`tool` / `http`), `reason` the machine-readable answer
      // (`tool-threw` / `tool-refused` / `no-host-origin` / `http-4xx` / ...), and
      // `detail` the ORIGINAL sentence - never an empty string, because "failed"
      // on its own is what sent us looking twice.
      const door = name === 'tool' ? 'tool' : 'http'
      const reason = String(result && result.reason ? result.reason : `${door}-unknown`)
      const raw = result && result.detail ? String(result.detail) : ''
      attempts.push({
        via: name,
        door,
        reason,
        detail: raw !== '' ? raw : `${door} door refused without a message (${reason})`,
      })
    }
    // ③ NEITHER DOOR: report it. NOTHING is written to `team.json` - see the
    // header of this file.
    return { teamId: team.teamId, ok: false, reason: 'no-entry-point-worked', attempts }
  }

  /**
   * THE RECOVERY STEP ITSELF.
   *
   * @param {{ interruptedSessions?: string[], recoveredSessions?: string[] }} [message]
   * @returns {Promise<object>} the summary (also what the bus records)
   */
  const recover = async (message = {}) => {
    const mode = normalizeAgentTeamsResume(typeof modeOf === 'function' ? modeOf() : modeOf)
    const interruptedSessions = Array.isArray(message.interruptedSessions) ? message.interruptedSessions : []
    const detail = {
      at: now(),
      mode,
      teamsConsidered: 0,
      resumed: 0,
      skipped: 0,
      excludedHalted: 0,
      excludedStaged: 0,
      resumedTeams: [],
      failedTeams: [],
      skippedTeams: [],
      scannedDirs: [],
      unreadable: [],
    }
    if (mode === 'off') {
      // THE SWITCH IS OFF: nothing is scanned, and the line still appears - a
      // reader has to be able to tell "switched off" from "found nothing".
      info('agent-teams recovery: teamsConsidered=0 / resumed=0 / skipped=0 / excludedHalted=0 / excludedStaged=0 (the switch is off)')
      return detail
    }
    let scan = { teams: [], unreadable: [], dirs: [] }
    try {
      const dirs = typeof dirsOf === 'function' ? dirsOf() : dirsOf
      scan = scanTeams({ dirs: Array.isArray(dirs) ? dirs : [], io })
    } catch (error) {
      warn('agent-teams recovery: the team files could not be scanned:', String(error))
    }
    const bootAt = (() => {
      try {
        const value = bootAtOf()
        return Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : (Number.isFinite(Number(message.at)) ? Number(message.at) : null)
      } catch {
        return Number.isFinite(Number(message.at)) ? Number(message.at) : null
      }
    })()
    let pausedTeamIds = []
    try {
      const paused = typeof pausedTeamsOf === 'function' ? pausedTeamsOf() : null
      pausedTeamIds = Array.isArray(paused) ? paused.map((entry) => String(entry && entry.teamId ? entry.teamId : entry)) : []
    } catch {
      pausedTeamIds = []
    }
    const selection = selectTeams({ teams: scan.teams, mode, interruptedSessions, bootAt, pausedTeamIds })
    detail.pausedTeamsConsidered = pausedTeamIds
    detail.bootAt = bootAt
    detail.teamsConsidered = selection.counts.teamsConsidered
    detail.excludedHalted = selection.counts.excludedHalted
    detail.excludedStaged = selection.counts.excludedStaged
    detail.scannedDirs = scan.dirs
    detail.unreadable = scan.unreadable
    // THE ONES THE RULES DID NOT EXPLAIN (already running, nothing unfinished,
    // not interrupted) are counted here so the five numbers always add up.
    const decided = selection.chosen.length + selection.counts.excludedHalted + selection.counts.excludedStaged
    detail.skipped = Math.max(0, selection.counts.teamsConsidered - decided)

    for (const team of selection.chosen) {
      if (!captainIsLive(team.captainSessionId)) {
        detail.failedTeams.push({ teamId: team.teamId, reason: 'captain-not-live' })
        continue
      }
      const outcome = await resumeOne(team)
      if (outcome.ok === true) {
        detail.resumedTeams.push({ teamId: outcome.teamId, via: outcome.via })
      } else {
        detail.failedTeams.push({ teamId: outcome.teamId, reason: outcome.reason, attempts: outcome.attempts })
      }
    }
    detail.resumed = detail.resumedTeams.length
    // THE KEPT RECORD OF THE DECISIONS - the five numbers, plus what happened to
    // each team that was actually tried.
    detail.skippedTeams = Array.isArray(selection.skipped) ? selection.skipped : []
    const line = `agent-teams recovery: teamsConsidered=${detail.teamsConsidered} / resumed=${detail.resumed} / skipped=${detail.skipped} / excludedHalted=${detail.excludedHalted} / excludedStaged=${detail.excludedStaged} (mode=${mode})`
    if (detail.failedTeams.length > 0) {
      warn(line + ` - ${detail.failedTeams.length} could not be resumed`, detail.failedTeams)
    } else {
      info(line)
    }
    return detail
  }

  return {
    // THE CONTRACT OF A PARTICIPANT (step 5's `registerParticipant`).
    name: 'agent-teams',
    order: AGENT_TEAMS_PARTICIPANT_ORDER,
    // ITS OWN SWITCH DECIDES, NOT `recoveryParticipants.enabled`: this one is
    // built in, it is the whole reason the socket exists, and leaving it behind
    // a switch nobody turns on is exactly the bug t16 fixes.
    always: true,
    recover,
  }
}
