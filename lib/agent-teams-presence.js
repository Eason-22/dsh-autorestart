/**
 * IS AGENT-TEAMS HERE? (2026-12-13, t25.)
 *
 * WHY THIS EXISTS. A team that a restart interrupted comes back PAUSED (that is
 * its own rule: a paused team must not burn rounds on its own). The model then
 * reads the continuation message, dispatches work, and everything it dispatches
 * queues on a scheduler that is not running — "I dispatched it" and nothing
 * happens. The cheapest honest fix is to let the MESSAGE say so: when
 * AgentTeams is installed, the continuation message tells the model to resume
 * the team first.
 *
 * WHAT THIS MODULE MAY NOT DO. It does not import AgentTeams, does not read its
 * state files, and does not depend on it being loaded in a particular order. It
 * only looks at two things the host already exposes:
 *
 *   1. the TOOLS the agent can call (`agent_teams_resume` present ⇒ the model
 *      can actually resume a team);
 *   2. the LOADER rows (`dsh-agent-teams` in the plugin list ⇒ it is installed
 *      even if the tool is not reachable from this agent).
 *
 * EVERY probe is defensive: a shape that is not there is simply "not this
 * signal", and a probe that throws means "no" — never a broken continuation.
 *
 * ESM only, Node builtins only.
 */

/** The tool whose presence means "the model can resume a team itself". */
export const AGENT_TEAMS_RESUME_TOOL = 'agent_teams_resume'

/** The package name (or a suffix of it) that means AgentTeams is installed. */
export const AGENT_TEAMS_PACKAGE = 'dsh-agent-teams'

/**
 * THE NAMES OF THE TOOLS THIS AGENT CAN REACH, as far as the host will say.
 *
 * Five shapes are tried because the tools service has moved between releases and
 * a detector that only knows one of them silently says "no AgentTeams" on a
 * machine that has it:
 *
 *   `getAll(agent)` / `list(agent)` — the reachable entries;
 *   `registered(name, agent)`       — the existence question itself;
 *   `get(name)` / `has(name)`       — a single lookup.
 *
 * @param {unknown} tools
 * @param {unknown} [agent]
 * @returns {{ names: string[], probed: string[] }}
 */
export function toolNamesOf(tools, agent) {
  const names = []
  const probed = []
  if (tools === null || typeof tools !== 'object') return { names, probed }
  const take = (value) => {
    const list = Array.isArray(value) ? value : (value && typeof value === 'object' && Array.isArray(value.entries) ? value.entries : [])
    for (const item of list) {
      const name = typeof item === 'string'
        ? item
        : (item && typeof item === 'object' && typeof item.name === 'string' ? item.name : '')
      if (name !== '') names.push(name)
    }
  }
  for (const method of ['getAll', 'list']) {
    probed.push(method)
    try {
      if (typeof tools[method] === 'function') take(tools[method](agent))
    } catch {
      /* a probe that throws is a probe that is not there */
    }
  }
  for (const method of ['get', 'has']) {
    probed.push(method)
    try {
      if (typeof tools[method] === 'function') {
        const found = tools[method](AGENT_TEAMS_RESUME_TOOL, agent)
        if (found) names.push(AGENT_TEAMS_RESUME_TOOL)
      }
    } catch {
      /* ignore */
    }
  }
  try {
    if (typeof tools.registered === 'function') {
      probed.push('registered')
      const found = tools.registered(AGENT_TEAMS_RESUME_TOOL, agent)
      if (found !== undefined && found !== null && found !== false) names.push(AGENT_TEAMS_RESUME_TOOL)
    }
  } catch {
    /* ignore */
  }
  return { names, probed }
}

/**
 * DOES THE LOADER KNOW AGENTTEAMS?
 *
 * The rows are read through an injected reader (`readLoaderSnapshot` in this
 * plugin), so this module needs no file system of its own.
 *
 * @param {unknown} snapshot
 * @returns {boolean}
 */
export function loaderHasAgentTeams(snapshot) {
  const rows = Array.isArray(snapshot)
    ? snapshot
    : (snapshot && typeof snapshot === 'object' && Array.isArray(snapshot.plugins) ? snapshot.plugins : [])
  for (const row of rows) {
    const names = []
    if (typeof row === 'string') names.push(row)
    else if (row && typeof row === 'object') {
      for (const key of ['name', 'package', 'id', 'spec']) {
        if (typeof row[key] === 'string') names.push(row[key])
      }
    }
    for (const name of names) {
      if (name.includes(AGENT_TEAMS_PACKAGE)) return true
    }
  }
  return false
}

/**
 * THE ANSWER, WITH ITS REASON.
 *
 * `via` is the signal that said yes (`tool` / `loader`), or `none`; `detail`
 * says what was probed, so a log line can explain the choice instead of leaving
 * "which version of the message did this boot use?" to be guessed.
 *
 * NEVER THROWS: the continuation message is more important than the answer.
 *
 * @param {{ tools?: unknown, agent?: unknown, loader?: unknown }} input
 * @returns {{ present: boolean, via: 'tool'|'loader'|'none', detail: string }}
 */
export function detectAgentTeams({ tools = null, agent = null, loader = null } = {}) {
  try {
    const { names, probed } = toolNamesOf(tools, agent)
    if (names.includes(AGENT_TEAMS_RESUME_TOOL)) {
      return { present: true, via: 'tool', detail: `the tool ${AGENT_TEAMS_RESUME_TOOL} is reachable (probed ${probed.join('/') || 'nothing'})` }
    }
    if (loaderHasAgentTeams(loader)) {
      return { present: true, via: 'loader', detail: `the loader lists ${AGENT_TEAMS_PACKAGE}` }
    }
    return { present: false, via: 'none', detail: `no ${AGENT_TEAMS_RESUME_TOOL} tool and no ${AGENT_TEAMS_PACKAGE} row (probed ${probed.join('/') || 'nothing'})` }
  } catch (error) {
    // A DETECTOR THAT THROWS IS A "NO" (requirement ③): the session must still
    // be resumed, with the plain message it always had.
    return { present: false, via: 'none', detail: `the detector threw: ${String(error && error.message ? error.message : error)}` }
  }
}
