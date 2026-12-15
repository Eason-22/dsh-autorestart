/**
 * THE IDENTITY OF A CONVERSATION (2026-12-13, restart cycle, step 1).
 *
 * A restart is a whole-host event, but it BELONGS to one root conversation. A
 * delegated child (a "subagent") has no inbox of its own: the host's
 * `sessionController.resolveAgent` refuses such a session with
 * `session/agent-busy: session "<id>" is owned by subagent routing`. So a child
 * session id must NEVER end up in `state.restart.requesters`, in
 * `state.sessions[*].pendingResume`, or in the list of recoverable sessions.
 *
 * ONE function answers "which conversation does this agent belong to":
 * {@link rootSessionIdOf}. Every place that records a requester asks it, so the
 * answer cannot drift apart from place to place. There is no second way to
 * spell it: a caller that wants a requester asks this module, not the host.
 *
 * ESM only, Node builtins only. No DSH / npm imports.
 */

/** The origin the host gives a session that a delegated child owns. */
export const SUBAGENT_ORIGIN = 'subagent';

/**
 * The session header of an agent, or null when it cannot be read.
 *
 * @param {any} agent
 * @returns {any|null}
 */
function headerOf(agent) {
  try {
    if (!agent || typeof agent !== 'object') return null;
    const session = agent.session && typeof agent.session === 'object' ? agent.session : null;
    if (!session) return null;
    return session.header && typeof session.header === 'object' ? session.header : null;
  } catch {
    return null;
  }
}

/**
 * The origin of the session an agent runs, as the host writes it down.
 *
 * The session header is the authority (the host reads
 * `session.header.origin` to decide whether a session belongs to subagent
 * routing). An agent that carries the origin itself is read as well when its
 * header does not say anything -- both are the same fact, and one rule has to
 * read both of them.
 *
 * @param {any} agent
 * @returns {string|null} the origin, or null when it cannot be read
 */
export function sessionOriginOf(agent) {
  try {
    const header = headerOf(agent);
    const fromHeader = header ? header.origin : undefined;
    if (fromHeader != null) {
      return typeof fromHeader === 'string' && fromHeader !== '' ? fromHeader : null;
    }
    const fromAgent = agent && agent.origin != null ? agent.origin : undefined;
    return typeof fromAgent === 'string' && fromAgent !== '' ? fromAgent : null;
  } catch {
    return null;
  }
}

/**
 * The session that created this agent, when this agent is a delegated child.
 *
 * The origin is the ONLY reliable marker: a forked session also carries a
 * parent session, but it is a top-level conversation, not a subagent.
 *
 * @param {any} agent
 * @returns {string|null} the parent session id, or null when this is not a
 *   child (or when the parent cannot be read)
 */
export function subagentParentOf(agent) {
  try {
    if (sessionOriginOf(agent) !== SUBAGENT_ORIGIN) return null;
    const header = headerOf(agent);
    const parent = agent.parentId != null
      ? agent.parentId
      : agent.parentSessionId != null
        ? agent.parentSessionId
        : (header ? header.parentSession : undefined);
    if (parent == null || parent === '') return null;
    return String(parent);
  } catch {
    return null;
  }
}

/**
 * Read what the host knows about ONE session, through the resolver the caller
 * provides.
 *
 * @param {((sessionId: string) => any)|null|undefined} resolveSession
 * @param {string} sessionId
 * @returns {{ origin: string|null, parentSession: string|null }|null}
 */
function readResolved(resolveSession, sessionId) {
  try {
    if (typeof resolveSession !== 'function') return null;
    const raw = resolveSession(sessionId);
    if (!raw || typeof raw !== 'object') return null;
    const origin = typeof raw.origin === 'string' && raw.origin !== '' ? raw.origin : null;
    const parent = raw.parentSession != null && raw.parentSession !== ''
      ? String(raw.parentSession)
      : null;
    return { origin, parentSession: parent };
  } catch {
    return null;
  }
}

/**
 * THE ROOT CONVERSATION an agent belongs to.
 *
 * This is the ONE answer to "who owns the restart this agent asks for":
 *
 *   - a normal conversation answers with its own session id;
 *   - a delegated child answers with the ROOT conversation it descends from
 *     (the parent chain is walked, so a child of a child still answers with
 *     the root);
 *   - a child whose root cannot be reached answers with `null` -- NEVER with
 *     its own id. A child id in the resume list is a session the host refuses
 *     for ever, so "I do not know" must not fall back to it.
 *
 * @param {any} agent the live agent (or anything with the same shape)
 * @param {(sessionId: string) => ({ origin?: string|null, parentSession?: string|null }|null)} [resolveSession]
 *   how to read a session that is not the agent itself. Without it the direct
 *   parent is taken for the root -- which is the normal case, because a
 *   delegated child is created by a root conversation.
 * @returns {string|null} the root session id, or null when it cannot be told
 */
export function rootSessionIdOf(agent, resolveSession) {
  try {
    if (!agent || typeof agent !== 'object') return null;
    const id = agent.id != null && agent.id !== '' ? String(agent.id) : '';
    if (id === '') return null;

    const origin = sessionOriginOf(agent);
    if (origin !== SUBAGENT_ORIGIN) return id;

    // A DELEGATED CHILD: walk up to the root. The child's own id is never the
    // answer.
    let parent = subagentParentOf(agent);
    if (parent === null) return null;

    const seen = new Set([id, parent]);
    for (;;) {
      const info = readResolved(resolveSession, parent);
      // The parent cannot be read: it is taken for the root. A child is
      // created by a conversation, and the common case is that this
      // conversation is the root itself.
      if (info === null) return parent;
      if (info.origin !== SUBAGENT_ORIGIN) return parent;
      // The parent is a child too: keep walking.
      const grand = info.parentSession;
      if (grand === null || seen.has(grand)) return null;
      seen.add(grand);
      parent = grand;
    }
  } catch {
    return null;
  }
}
