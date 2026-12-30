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
import os from 'node:os'
import path from 'node:path'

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
 * THE WORKSPACES THIS PLUGIN HAS SEEN A TEAM IN (2026-12-15, t45).
 *
 * The real machine, gen 1265: the recovery scanned TWO directories — the cwd of
 * the one live conversation and the profile — while two workspaces that really
 * held teams (`dsh-goal-contract`, paused by this very plugin one minute
 * earlier, and `dsh-autorestart` itself) were never looked at. A scan that only
 * knows the conversations alive at that instant can never see the others.
 *
 * So every workspace where a team file was actually found is written to this
 * small file (next to the state file, atomic write) and read back on every
 * later boot: the list of places to look does not depend on who is online.
 */
export const TEAM_WORKSPACES_FILE = 'team-workspaces.json'

/** How many remembered workspaces are kept (a bound, not a guess at "enough"). */
export const TEAM_WORKSPACES_LIMIT = 200

/**
 * THE PATH AS IT WILL BE READ.
 *
 * A workspace can be a Windows drive path, a WSL UNC path
 * (`\\wsl.localhost\Ubuntu-22.04\home\...` or `\\wsl$\...`) or a POSIX path on a
 * Linux/WSL host (`/home/...`, `/mnt/c/...`). `path.join` on Windows rewrites the
 * separator and turns a POSIX-looking string into `\home\...`; a URL-style
 * forward slash is wrong for a UNC root. So the separator is taken from the
 * workspace itself and never mixed.
 */
function separatorOf(dir) {
  const text = String(dir ?? '')
  if (text.includes('\\')) return '\\'
  return '/'
}

/** `<workspace>/.agent-teams` (or the `\` form for a UNC / Windows root). */
export function teamDirOf(dir) {
  const root = String(dir ?? '').replace(/[\\/]+$/, '')
  const sep = separatorOf(root)
  return `${root}${sep}${TEAM_DIR_NAME}`
}

/** A stable key for "the same workspace" across `/` vs `\` spellings. */
export function workspaceKey(dir) {
  let key = String(dir ?? '').trim().replace(/\\/g, '/').replace(/\/+$/, '')
  // Windows drive letters and the WSL UNC hosts are case-insensitive.
  if (/^[a-zA-Z]:\//.test(key) || /^\/\/wsl(\$|\.localhost)\//i.test(key)) key = key.toLowerCase()
  return key
}

/**
 * The remembered workspaces (empty when the file is missing or unreadable — a
 * memory that cannot be read is a memory that is not there, never an error).
 *
 * @param {string} file
 * @returns {string[]}
 */
export function knownTeamWorkspaces(file) {
  if (typeof file !== 'string' || file === '') return []
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    const list = Array.isArray(raw && raw.workspaces) ? raw.workspaces : []
    return list.filter((item) => typeof item === 'string' && item.trim() !== '')
  } catch {
    return []
  }
}

/**
 * Remember these workspaces (atomic write, de-duplicated by `workspaceKey`,
 * oldest dropped past the limit).
 *
 * @param {string} file
 * @param {string[]} dirs
 * @returns {string[]} the list now on disk
 */
export function rememberTeamWorkspaces(file, dirs) {
  if (typeof file !== 'string' || file === '') return []
  const known = knownTeamWorkspaces(file)
  const seen = new Set(known.map(workspaceKey))
  const merged = [...known]
  for (const dir of Array.isArray(dirs) ? dirs : []) {
    if (typeof dir !== 'string' || dir.trim() === '') continue
    const key = workspaceKey(dir)
    if (key === '' || seen.has(key)) continue
    seen.add(key)
    merged.push(dir.trim())
  }
  const bounded = merged.slice(-TEAM_WORKSPACES_LIMIT)
  try {
    const temp = `${file}.tmp-${process.pid}`
    fs.writeFileSync(temp, JSON.stringify({ version: 1, workspaces: bounded }, null, 2), 'utf8')
    fs.renameSync(temp, file)
  } catch {
    // A memory that cannot be written must not break the recovery.
  }
  return bounded
}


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
 * THE BUDGET OF ONE RESUME CALL (t59, B — the gen 1272 field).
 *
 * The host route POST /plugins/dsh-agent-teams/resume runs resumeTeam, which
 * brings a paused team back (members, runtime control) and took longer than
 * the 5 s default of createHostAuth. The client aborted at 5 s and recorded
 * BOTH teams as `failedTeams: [{reason: 'no-entry-point-worked', attempts:
 * [{reason: 'timeout', detail: 'This operation was aborted'}]}]` — while
 * team.json showed both running with a fresh resume record and their tasks
 * were moving again. The resume call therefore asks for its own 30 s budget
 * (passed as the third argument of `authPost` → `createHostAuth().post`).
 */
export const RESUME_HTTP_TIMEOUT_MS = 30000

/**
 * HOW LONG A TIMEOUT IS VERIFIED AGAINST team.json BEFORE IT IS A FAILURE
 * (t59, B). A timeout only says the client stopped waiting - the server may
 * still complete the resume. So after an aborted call the participant reads the
 * team file for up to 30 s: whatever is still in flight lands there. Only a
 * team that is still NOT running with a fresh resume record after that wait is
 * reported as failed. The call is never sent a second time (the server may be
 * working on the first one).
 */
export const RESUME_CONFIRM_WAIT_MS = 30000

/** How often the team file is re-read during that bounded confirmation wait. */
export const RESUME_CONFIRM_POLL_MS = 500

/**
 * HOW LONG THE RECOVERY WAITS FOR A SELECTED TEAM'S CAPTAIN TO COME ONLINE.
 *
 * The boot recovery brings the captain conversation back ASYNCHRONOUSLY: the
 * participant can run while `ctx.agents.get(captainSessionId)` still answers
 * empty. Skipping the team at that instant used to leave the team paused for
 * ever (`captain-not-live` was final). Instead the recovery polls for a BOUNDED
 * time — long enough for the captain to come back, short enough that a team
 * whose captain never returns cannot hold the recovery. `sleep` and `now` are
 * injectable so tests never wait for real time.
 */
export const CAPTAIN_WAIT_MS = 30000

/** How often the live agent table is re-read while waiting for the captain. */
export const CAPTAIN_POLL_MS = 500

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
  const unreadableRoots = []
  const scanned = []
  for (const dir of Array.isArray(dirs) ? dirs : []) {
    if (typeof dir !== 'string' || dir === '') continue
    // THE SEPARATOR COMES FROM THE WORKSPACE (t45): a Windows root stays `\`, a
    // WSL UNC root is `\\wsl.localhost\<distro>\…` + `\.agent-teams`, a POSIX root
    // stays `/`. `path.join` would rewrite the first two on Windows.
    const base = teamDirOf(dir)
    // THE ROOT IS LISTED EVEN WHEN IT IS EMPTY (t27): an empty `scannedDirs` cannot
    // tell "nothing was scanned" from "scanned and found nothing", and that is
    // exactly the question the third real boot could not answer.
    scanned.push(base)
    let names = []
    try {
      names = readdir(base)
    } catch (error) {
      // NO `.agent-teams` IN THIS WORKSPACE IS NORMAL: most workspaces have no
      // team at all. It is not even worth a log line — but a remembered
      // workspace that is GONE (a drive that is not mounted, a WSL distro that
      // is not running) is written down where the record can show it (t45).
      unreadableRoots.push({ dir, root: base, reason: String((error && error.code) || (error && error.message) || error) })
      continue
    }
    for (const name of names) {
      const file = `${base}${separatorOf(base)}${name}${separatorOf(base)}${TEAM_FILE_NAME}`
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
  return { teams, unreadable, unreadableRoots, dirs: scanned }
}

/**
 * WHICH TEAMS THIS RUN RESUME, and why the others were left alone.
 *
 * THE RULES, in the order they are asked (the first one that hits wins, so every
 * team lands in exactly ONE bucket and the numbers add up):
 *
 *   1. `halted`            → excludedHalted. The user stopped it.
 *   2. `phase: staged`     → excludedStaged. There is no approved work yet.
 *   3. nothing unfinished  → excludedIdle. All tasks terminal: nothing to come back for.
 *   4. stored `paused`/`pausing` that OUR ledger does not name → excludedIdle,
 *                            reason `paused-by-user`. A stored pause nobody of
 *                            ours wrote down is the user's own decision.
 *   5. record written AFTER this boot (and not paused by us) → excludedIdle,
 *                            reason `not-interrupted`: touched by the running process.
 *   6. `interrupted-only` and neither this team's captain is in the interrupted
 *                            list NOR our ledger names the team →
 *                            excludedNotInterrupted, reason `not-interrupted`.
 *   7. otherwise            → chosen. (The stored status is never a criterion:
 *                            AgentTeams computes it at runtime and never writes
 *                            `paused` back — field teams stay `running`.)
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
    // WHOSE PAUSE IS THIS? (2026-12-15, t46 — "whoever stopped it gives it back".)
    //
    // A team whose stored status is `paused`/`pausing` was stopped by SOMEONE. It
    // is given back only when the pause ledger says THIS plugin paused it for a
    // restart (`pausedByUs`); a stored pause nobody of ours wrote down is the
    // user's own pause and is never undone by a boot. The ledger is the single
    // ownership record — the status alone cannot tell the two apart.
    if (!pausedByUs.has(String(team.teamId)) && (team.status === 'paused' || team.status === 'pausing')) {
      counts.excludedIdle += 1
      skipped.push({ teamId: team.teamId, reason: 'paused-by-user' })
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
    // A TEAM WE PAUSED OURSELVES FOR THIS RESTART IS EXEMPT FROM THE INTERRUPTED
    // LIST (t52, H2): its pause refreshed `updatedAt`, so it is not "in the
    // interrupted list" by construction — the list names the sessions the
    // restart cut off, not the ones we stopped to let it through. The ledger
    // (pausedByUs, this cycle only) is the ownership record.
    if (why === 'interrupted-only' && !interrupted.has(team.captainSessionId) && !pausedByUs.has(String(team.teamId))) {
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
/**
 * THE WORKSPACES THE DESKTOP CLIENT HAS REGISTERED (2026-12-15, t50).
 *
 * THE FIELD FACT: the user's WSL project (a UNC path \\wsl.localhost\<distro>\home\...)
 * lives in the desktop client's own workspace table —
 * `<DSH_HOME>/storages/workspace.json` → `tables.workspaces[*].path` — and is
 * readable from the Windows host's Node like any directory. It was NOT listed by
 * the live sources (no live conversation pointed at it, the workspace service
 * did not return it, and the t45 memory only knows what was scanned before), so
 * a restart with its team unfinished never saw it.
 *
 * A source that is not there (no file, bad JSON) is simply not there: it never
 * breaks the other sources.
 *
 * 0.4.0-alpha stores workspaces in a v3 shape: a row may carry only
 * `defaultEnvironmentId`, and the directory lives in
 * `tables.environments[id].resources` (first `kind:'dir'` with a path). Both
 * shapes are read, v2 `row.path` first; see `registeredWorkspaceDirs`.
 */
export function workspaceRegistryFiles() {
  const files = []
  const addFile = (dir) => {
    if (typeof dir !== 'string' || dir.trim() === '') return
    const file = path.join(dir.trim(), 'storages', 'workspace.json')
    if (!files.includes(file)) files.push(file)
  }
  try {
    if (typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim() !== '') addFile(process.env.DSH_HOME)
  } catch { /* no env */ }
  try {
    const profile = process.env.DSH_PROFILE_DIR
    if (typeof profile === 'string' && profile.trim() !== '') {
      addFile(path.resolve(profile, '..', '..'))
      addFile(path.resolve(profile, '..'))
    }
  } catch { /* no env */ }
  try {
    addFile(path.join(os.homedir(), '.dsh'))
  } catch { /* no home */ }
  return files
}

export function registeredWorkspaceDirs(file = null) {
  const files = typeof file === 'string' && file !== '' ? [file] : workspaceRegistryFiles()
  for (const candidate of files) {
    try {
      const raw = JSON.parse(fs.readFileSync(candidate, 'utf8'))
      const tables = raw && raw.tables ? raw.tables : null
      const workspaces = tables ? tables.workspaces : null
      // THE REAL SHAPE (measured 2026-12-15): `tables.workspaces` is an OBJECT MAP
      // keyed by workspace id — `{ "<id>": { path, title, sessionIds, … } }` — not
      // an array. Both shapes are read so a change of storage format cannot make
      // the source silently empty again.
      const rows = Array.isArray(workspaces)
        ? workspaces
        : (workspaces && typeof workspaces === 'object' ? Object.values(workspaces) : [])
      // C-HOST-2 (2026-12-26): the 0.4.0-alpha workspace storage (v3) no longer
      // puts the directory on the workspace row. The row names an environment
      // (`defaultEnvironmentId`); the environment's `resources` list carries
      // the directories, and the FIRST `kind:'dir'` resource whose `path` is a
      // non-empty string is the workspace directory. `tables.environments` is
      // normally an object map keyed by id; an array of `{ id, resources }`
      // entries is read too (matched by `id`, or by numeric index).
      const environments = tables ? tables.environments : null
      const out = []
      for (const row of rows) {
        try {
          // ① v2 FIRST, unchanged: a non-empty string `path` on the row wins.
          let dir = typeof row.path === 'string' ? row.path.trim() : ''
          if (dir === '') {
            // ② v3 only when the row itself has no usable path. These property
            // reads are deliberately NOT optional-chained: every malformed
            // shape (row not an object, environments missing, id absent,
            // resources not an array, defaultEnvironmentId not a string) throws
            // here and the per-row catch below turns that into "skip this row".
            // The catch is load-bearing — removing it makes a bad row abort
            // the whole read, which the mutation test pins.
            const environmentId = row.defaultEnvironmentId.trim()
            if (environmentId !== '') {
              const environment = Array.isArray(environments)
                ? (environments.find((item) => item && typeof item === 'object' && item.id === environmentId) || environments[environmentId])
                : environments[environmentId]
              const resources = environment.resources
              const found = resources.find((item) => item
                && item.kind === 'dir'
                && typeof item.path === 'string'
                && item.path.trim() !== '')
              if (found) dir = found.path.trim()
            }
          }
          if (dir !== '' && !out.includes(dir)) out.push(dir)
        } catch {
          /* a workspace row we cannot understand is skipped: it never throws
             and never hides the other rows */
        }
      }
      if (out.length > 0) return out
    } catch {
      /* a registry that cannot be read is a source that is not there */
    }
  }
  return []
}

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
  // THE DESKTOP CLIENT'S OWN WORKSPACE TABLE (t50): includes the WSL projects
  // (\\wsl.localhost\<distro>\home\... UNC roots) that no live conversation may be
  // pointing at when the restart happens.
  for (const dir of registeredWorkspaceDirs()) add(dir)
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
 *   resumeConfirmWaitMs?: number,
 *   resumeConfirmPollMs?: number,
 *   captainWaitMs?: number,
 *   captainPollMs?: number,
 *   sleep?: (ms: number) => Promise<void>,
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
  // THE BOUNDED CONFIRMATION WAIT AFTER A RESUME TIMEOUT (t59, B): real
  // constants in production, overridable so a test does not wait 30 s.
  const confirmWaitMs = Number.isFinite(Number(options.resumeConfirmWaitMs)) && Number(options.resumeConfirmWaitMs) >= 0
    ? Number(options.resumeConfirmWaitMs)
    : RESUME_CONFIRM_WAIT_MS
  const confirmPollMs = Number.isFinite(Number(options.resumeConfirmPollMs)) && Number(options.resumeConfirmPollMs) > 0
    ? Number(options.resumeConfirmPollMs)
    : RESUME_CONFIRM_POLL_MS
  // THE BOUNDED WAIT FOR A CAPTAIN TO COME ONLINE: real constants in production,
  // overridable so a test does not wait 30 s.
  const captainWaitMs = Number.isFinite(Number(options.captainWaitMs)) && Number(options.captainWaitMs) >= 0
    ? Number(options.captainWaitMs)
    : CAPTAIN_WAIT_MS
  const captainPollMs = Number.isFinite(Number(options.captainPollMs)) && Number(options.captainPollMs) > 0
    ? Number(options.captainPollMs)
    : CAPTAIN_POLL_MS
  const sleep = typeof options.sleep === 'function' ? options.sleep : (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const modeOf = typeof options.mode === 'function' ? options.mode : () => options.mode
  const dirsOf = typeof options.workspaceDirs === 'function'
    ? options.workspaceDirs
    : () => (Array.isArray(options.workspaceDirs) ? options.workspaceDirs : resolveWorkspaceDirs(ctx))
  const originOf = typeof options.origin === 'function' ? options.origin : () => options.origin
  // THE WORKSPACES REMEMBERED FROM EARLIER RUNS (t45): read at recovery time, not
  // at construction time — the file is written by the pause step of the very same
  // process.
  const knownOf = typeof options.knownWorkspaces === 'function' ? options.knownWorkspaces : () => options.knownWorkspaces
  const rememberOf = typeof options.rememberWorkspaces === 'function' ? options.rememberWorkspaces : () => {}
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

  /** The clock behind the captain wait; a broken injected clock never hangs the wait. */
  const readNow = () => {
    try {
      const value = Number(now())
      return Number.isFinite(value) ? value : 0
    } catch {
      return 0
    }
  }

  /**
   * WAIT, BOUNDED, FOR THE CAPTAIN TO COME ONLINE.
   *
   * The boot recovery revives the captain conversation asynchronously, so a
   * participant that checks once can see an empty `ctx.agents.get` for a team
   * that is about to come back. Poll every `captainPollMs` until `captainWaitMs`
   * has passed; the loop is ALSO bounded by the number of rounds so a frozen or
   * broken clock cannot make it spin or wait for ever. A missing agent table or
   * a zero wait means "no wait": the caller reports `captain-not-live` at once.
   */
  const waitForCaptainOnline = async (sessionId) => {
    const bounds = { timeoutMs: captainWaitMs, pollMs: captainPollMs }
    if (captainIsLive(sessionId)) return { live: true, waitedMs: 0, checks: 1, ...bounds }
    let canLookup = false
    try {
      canLookup = Boolean(ctx && typeof ctx.agents?.get === 'function')
    } catch {
      canLookup = false
    }
    if (!canLookup || !(captainWaitMs > 0) || typeof sessionId !== 'string' || sessionId === '') {
      return { live: false, waitedMs: 0, checks: 1, ...bounds }
    }
    const startedAt = readNow()
    const rounds = Math.max(1, Math.ceil(captainWaitMs / captainPollMs))
    const deadline = startedAt + captainWaitMs
    let checks = 1
    for (let round = 1; round <= rounds; round += 1) {
      try {
        await sleep(captainPollMs)
      } catch {
        break
      }
      checks += 1
      if (captainIsLive(sessionId)) {
        return { live: true, waitedMs: Math.max(0, readNow() - startedAt), checks, ...bounds }
      }
      if (readNow() >= deadline) break
    }
    return { live: false, waitedMs: Math.max(0, readNow() - startedAt), checks, ...bounds }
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
      }, { timeoutMs: RESUME_HTTP_TIMEOUT_MS })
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
  /**
   * WHAT team.json SAID ABOUT THIS TEAM BEFORE OUR RESUME CALL (t61, B fix).
   *
   * Read once, right before the call: the revision of the runtime control and
   * the requestId of any resume record already there. The confirmation after a
   * timeout compares against THIS snapshot — never against a timestamp alone.
   * (A refreshed updatedAt is written by ANY runtime-control change; the gen
   * 1272 teams even already showed status running with a previous resume record.)
   */
  const teamControlBeforeAttempt = (team) => {
    const file = typeof team.file === 'string' && team.file !== '' ? team.file : ''
    if (file === '') return null
    const read = readTeamFile(file, io)
    if (!read.ok) return null
    const control = read.team.runtimeControl
    if (control === null || typeof control !== 'object') return null
    const rawRevision = control.revision
    const revision = rawRevision !== null && rawRevision !== undefined && Number.isFinite(Number(rawRevision)) ? Number(rawRevision) : null
    const resume = control.resume !== null && typeof control.resume === 'object' ? control.resume : null
    const requestId = resume !== null && typeof resume.requestId === 'string' && resume.requestId !== '' ? resume.requestId : null
    return { status: typeof control.status === 'string' ? control.status : null, revision, requestId }
  }

  /**
   * DID A RESUME REALLY LAND AFTER OUR CALL, ACCORDING TO team.json? (t61, B fix)
   *
   * THE HOST'S OWN WRITES (lib/runtime-control.js of @nanmicoder/dsh-agent-teams):
   *   - a resume that starts writes status 'resuming', revision = old + 1, and a
   *     NEW resume.requestId (randomUUID per call — the plugin sends none);
   *   - while members revive it only refreshes updatedAt (revision unchanged);
   *   - finalising writes status 'running' (or 'partial') with revision = +1
   *     again and the SAME new requestId; it keeps that requestId's createdAt
   *     (createdAt: current.resume?.createdAt ?? Date.now()), so a timestamp is
   *     not evidence of a new landing;
   *   - a call on a team already running returns 'already_running' and writes
   *     nothing (no revision bump, no new requestId).
   *
   * SO THE ONLY PROOF OF THIS CALL LANDING: status === 'running' AND the
   * revision is STRICTLY GREATER than the revision before our attempt AND the
   * resume.requestId is non-empty and DIFFERENT from the requestId before our
   * attempt. updatedAt / createdAt are never used as proof. An in-flight
   * 'resuming' record matches none of this and is simply waited through.
   */
  const teamFileSaysResumed = (team, before) => {
    if (before === null || before === undefined) return false
    if (before.revision === null || !Number.isFinite(before.revision)) return false
    const file = typeof team.file === 'string' && team.file !== '' ? team.file : ''
    if (file === '') return false
    const read = readTeamFile(file, io)
    if (!read.ok) return false
    const control = read.team.runtimeControl
    if (control === null || typeof control !== 'object') return false
    // 'resuming' is the host working on it — in flight, not proof yet; 'partial'
    // / 'paused' / 'pausing' are not a landed resume.
    if (control.status !== 'running') return false
    const rawRevision = control.revision
    const revision = rawRevision !== null && rawRevision !== undefined && Number.isFinite(Number(rawRevision)) ? Number(rawRevision) : null
    if (revision === null || !(revision > before.revision)) return false
    const resume = control.resume !== null && typeof control.resume === 'object' ? control.resume : null
    const requestId = resume !== null && typeof resume.requestId === 'string' && resume.requestId !== '' ? resume.requestId : null
    if (requestId === null) return false
    return requestId !== before.requestId
  }

  /**
   * WAIT, BOUNDED, FOR team.json TO SHOW THE RESUME THAT TIMED OUT ON THE WIRE.
   * The loop is bounded by BOTH the clock and the number of rounds (a frozen
   * clock in a test cannot make it spin for ever). A record that is still
   * 'resuming' keeps the loop waiting: only a landed resume (running + revision
   * strictly greater + a new requestId) returns true.
   */
  const confirmResumeFromTeamFile = async (team, before) => {
    const rounds = Math.max(1, Math.ceil(confirmWaitMs / confirmPollMs))
    const deadline = now() + confirmWaitMs
    for (let round = 0; round <= rounds; round += 1) {
      if (teamFileSaysResumed(team, before)) return true
      if (round === rounds || now() >= deadline) return false
      await sleep(confirmPollMs)
    }
    return false
  }

  const resumeOne = async (team) => {
    const attempts = []
    // ONE DOOR, NOT TWO (2026-12-14, t42). The tool door threw `Tool batch
    // execution failed` on the real host and no argument shape fixed it; the
    // authenticated HTTP door works. Keeping a second entrance that can never
    // open is exactly what §14 forbids, so it is gone, not disabled.
    for (const [name, run] of [['http', viaHttp]]) {
      // THE BASELINE BEFORE THE CALL (t61): revision + resume.requestId as they
      // are now. Nothing later is believed without beating this snapshot.
      const before = teamControlBeforeAttempt(team)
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
      // B (t59): AN ABORTED CALL IS NOT A FAILED RESUME YET. The server may
      // still be finishing it - the gen 1272 field had both teams running in
      // team.json while the client had recorded them as failed. Wait (bounded)
      // for the file to show it; never send the resume again.
      const timedOut = reason === 'timeout' || /abort/i.test(raw)
      if (timedOut && await confirmResumeFromTeamFile(team, before)) {
        return { teamId: team.teamId, ok: true, via: (result && result.via) || door, confirmedBy: 'team-file' }
      }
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
    let scan = { teams: [], unreadable: [], unreadableRoots: [], dirs: [] }
    try {
      const dirs = typeof dirsOf === 'function' ? dirsOf() : dirsOf
      // ALL KNOWN WORKSPACES, NOT ONLY THE LIVE ONES (t45): the sources of this
      // pass (`dirsOf` — the workspace service, live conversations, cwd) joined
      // with the workspaces a team was ever found in (on disk, survives the boot).
      // Without the second half, a team paused by THIS plugin in a workspace whose
      // conversation is not among the ones alive at boot was never looked at.
      let known = []
      try {
        const value = typeof knownOf === 'function' ? knownOf() : knownOf
        known = Array.isArray(value) ? value : []
      } catch {
        known = []
      }
      const merged = []
      const seenKeys = new Set()
      for (const dir of [...(Array.isArray(dirs) ? dirs : []), ...known]) {
        if (typeof dir !== 'string' || dir.trim() === '') continue
        const key = workspaceKey(dir)
        if (key === '' || seenKeys.has(key)) continue
        seenKeys.add(key)
        merged.push(dir.trim())
      }
      scan = scanTeams({ dirs: merged, io })
      // REMEMBER WHERE TEAMS WERE FOUND (t45) so the next boot looks there again.
      try {
        const found = [...new Set(scan.teams.map((team) => team.dir).filter((dir) => typeof dir === 'string' && dir !== ''))]
        if (found.length > 0) rememberOf(found)
      } catch {
        /* a memory that cannot be written is not a failed recovery */
      }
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
    // ROOTS THAT COULD NOT BE READ (t45): a remembered workspace whose drive is
    // not mounted or whose WSL distro is not running is skipped quietly AND named
    // here, so "scanned nothing" and "could not look" stay different answers.
    detail.unreadableRoots = Array.isArray(scan.unreadableRoots) ? scan.unreadableRoots : []
    // THE ONES THE RULES DID NOT EXPLAIN (already running, nothing unfinished,
    // not interrupted) are counted here so the five numbers always add up.
    const decided = selection.chosen.length + selection.counts.excludedHalted + selection.counts.excludedStaged
    detail.skipped = Math.max(0, selection.counts.teamsConsidered - decided)

    // EACH SELECTED TEAM WAITS FOR ITS OWN CAPTAIN CONCURRENTLY; THE RESUMES
    // THEMSELVES STAY SERIAL. Waiting is scoped to selection.chosen only:
    // halted / staged / settled / user-paused / not-interrupted teams are never
    // touched here. A captain that comes online inside the bounded wait goes
    // straight down the existing resumeOne path — once; one that never does is
    // reported with the wait timeout. The resumes run one at a time (a live
    // captain's team does not wait for a dead captain's timeout, but two ready
    // teams keep the old one-door-at-a-time behaviour), and the results are
    // recorded in selection order so the record stays deterministic.
    let resumeQueue = Promise.resolve()
    const outcomes = await Promise.all(selection.chosen.map(async (team) => {
      const captain = await waitForCaptainOnline(team.captainSessionId)
      if (!captain.live) {
        return {
          failed: {
            teamId: team.teamId,
            reason: 'captain-not-live',
            detail: `captain did not come online within ${captain.timeoutMs}ms (等待超时: the bounded wait timed out after ${captain.waitedMs}ms, ${captain.checks} checks every ${captain.pollMs}ms)`,
            waitedMs: captain.waitedMs,
            checks: captain.checks,
          },
        }
      }
      const turn = resumeQueue.then(() => resumeOne(team))
      resumeQueue = turn.then(() => {}, () => {})
      const outcome = await turn
      return { outcome }
    }))
    for (const entry of outcomes) {
      if (entry.failed) {
        detail.failedTeams.push(entry.failed)
        continue
      }
      const outcome = entry.outcome
      if (outcome.ok === true) {
        // confirmedBy: 'team-file' says the wire call timed out and the resume
        // was proven from team.json instead (t59, B).
        detail.resumedTeams.push({ teamId: outcome.teamId, via: outcome.via, ...(outcome.confirmedBy ? { confirmedBy: outcome.confirmedBy } : {}) })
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
