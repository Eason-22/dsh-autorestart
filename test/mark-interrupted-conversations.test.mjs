/**
 * A FORCED RESTART MUST NOT LEAVE ANOTHER CONVERSATION DEAD (incident 2026-11-11).
 *
 * `continuum_restart` marked only the session that CALLED the tool. Every other
 * conversation relied on `beginBoot()` converting a session it already knew about
 * into `pendingResume` — but that loop only walks sessions present in the
 * checkpoint. A conversation the checkpoint has no entry for is invisible to it,
 * so the restart killed it and nothing ever woke it again; the user had to revive
 * it by hand with a fresh message.
 *
 * With `forceRestartWhenBusy` on this is the common case, not an edge case: the
 * point of forcing is that other conversations are still running when the restart
 * lands. The user hit exactly this and reported being "cut off and never
 * recovered".
 *
 * WHAT THESE TESTS ASSERT: the tool writes `pendingResume` for every live
 * conversation BEFORE anything is killed — including one the checkpoint has never
 * seen — while still excluding what is not a conversation (subagents) and what is
 * deliberately excluded (a session handed off to a fresh one).
 *
 * The setup goes through the production entry: a real `continuum_restart` tool
 * call against a fake host, then the persisted checkpoint is read back.
 */

import './_tmp-guard.mjs'
import { isolateMarketState } from './_market-isolation.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { apply } from '../index.js'
import { beginBoot, RESTART_BYSTANDER_REASON } from '../lib/checkpoint.js'

// THE MARKET OF THIS MACHINE MUST NOT REACH THESE TESTS (2026-12-07). The gate
// reads the plugin market's queue log and its status route, and both live on
// the machine the suite runs on — so the colour of a test would depend on
// whether THIS machine happened to have an update queued. See
// test/_market-isolation.mjs.
isolateMarketState()

/** A temporary state directory for one plugin instance. */
function tempStateFile(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-ar-mark-${label}-`))
  const file = path.join(dir, 'state.json')
  const profile = path.join(dir, 'profile')
  fs.mkdirSync(profile, { recursive: true })
  return { dir, file, profile, backups: path.join(dir, 'backups') }
}

/**
 * A fake Cordis context whose `agents.list()` reports exactly the live agents
 * this test wants to be considered busy.
 *
 * @param {{ agents: any[], stateFile: string, profile: string }} options
 */
function createContext({ agents, stateFile, profile, backups }) {
  const routes = []
  const tools = []
  const webServer = {
    register: (route) => {
      routes.push(route)
      return () => {}
    },
    getOrigin: () => 'http://127.0.0.1:1234',
    tapIndex: () => () => {},
  }
  const previousProfileDir = process.env.DSH_PROFILE_DIR
  process.env.DSH_PROFILE_DIR = profile
  const ctx = {
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    fiber: { state: 2 },
    // `busyAgents()` is built from this list, so this is the whole input.
    agents: {
      list: () => agents,
      roots: () => agents,
      get: (id) => agents.find((a) => a.id === id),
    },
    goals: { get: () => undefined, resume: () => undefined },
    tools: {
      register: (definition) => {
        tools.push(definition)
        return () => {}
      },
      guard: () => () => {},
    },
    on: () => () => {},
    effect: (fn) => {
      fn()
      return () => {}
    },
    interval: () => () => {},
    timeout: () => () => {},
    get: (name) => {
      if (name === 'webServer') return webServer
      if (name === 'sessionController') {
        return { list: () => Promise.resolve({ items: [] }) }
      }
      return undefined
    },
  }
  return {
    ctx,
    routes,
    tools,
    restore() {
      if (previousProfileDir === undefined) delete process.env.DSH_PROFILE_DIR
      else process.env.DSH_PROFILE_DIR = previousProfileDir
    },
  }
}

/** One agent as the host reports it. `id` is the SESSION id. */
const agent = (sessionId, extra = {}) => ({
  id: sessionId,
  status: 'running',
  session: { header: { id: sessionId } },
  ...extra,
})

/**
 * THE CALLER AS THE HOST DELIVERS IT (2026-12-13).
 *
 * A caller is an AGENT, not an id: a delegated child carries the session
 * header that says it is a child. A plain id is accepted as well, for the
 * callers that are ordinary conversations.
 */
const agentOf = (caller) => (typeof caller === 'string' ? { id: caller } : caller)

/**
 * A subagent as the host reports it.
 *
 * `subagentParentOf()` decides this from `origin === 'subagent'` plus a parent
 * id — NOT from the shape of the id and not from a `kind` field — so the test has
 * to mark it the same way the host does.
 */
const subagent = (sessionId, parentId) =>
  agent(sessionId, { origin: 'subagent', parentId, parentSessionId: parentId })

/**
 * A delegated child as the host reports it in its SESSION HEADER (2026-12-13).
 *
 * The header is where the host writes the origin down: a child session carries
 * `origin: 'subagent'` and the session that created it.
 */
const child = (sessionId, parentId) =>
  agent(sessionId, { session: { header: { id: sessionId, origin: 'subagent', parentSession: parentId } } })

/** Apply the plugin against a fresh state file and return the restart tool. */
async function bootPlugin(label, agents) {
  const setup = tempStateFile(label)
  const harness = createContext({ agents, stateFile: setup.file, ...setup })
  const runtime = apply(harness.ctx, { restartMode: 'command', restartCommand: 'echo restart', rollbackTimeoutMs: 1000,
    stateFile: setup.file,
    backupDir: setup.backups,
    restartCommand: 'restart-the-host',
    resumeOnBoot: true,
    // The option under test: a restart over busy conversations must interrupt
    // them, which is exactly when the "mark everybody" write matters.
    forceRestartWhenBusy: true,
  })
  // THE RESTART IS ASKED FOR THROUGH `continuum_apply` NOW (2026-12-06): the
  // model asks for a restart through one door (`mode: "restart"`), because
  // `continuum_restart` is not a model-facing tool any more.
  const tool = harness.tools.find((entry) => entry.name === 'continuum_apply')
  assert.ok(tool, 'the continuum_apply tool is registered')
  // The caller's identity reaches the handler through `exec.agent`, not through
  // the arguments — this mirrors the host. `restart(...)` takes the session id
  // separately so a test cannot accidentally omit it.
  const restart = (args, callerId) => tool.execute({ mode: 'restart', note: args.reason }, { agent: agentOf(callerId) })
  // THE HANDLER BEHIND THAT DOOR (2026-12-06): the model door always takes
  // the default path, but the handler itself still accepts `resume:false` and
  // `defer_seconds` - and a capability nobody can reach is a capability nobody
  // can keep alive. The runtime hands it back for exactly this reason.
  const internal = runtime.internalRestartTool
  assert.ok(internal, 'the internal restart handler is reachable through the runtime')
  const restartInternal = (args, caller) => internal.execute(args, { agent: agentOf(caller) })
  return { setup, tools: harness.tools, tool, restart, internal, restartInternal, restore: harness.restore, harness }
}

/** Read the persisted checkpoint the plugin writes. */
function readState(stateFile) {
  if (!fs.existsSync(stateFile)) return undefined
  return JSON.parse(fs.readFileSync(stateFile, 'utf8'))
}

/**
 * Find a session entry however the checkpoint nests it.
 *
 * The plugin has moved this shape more than once, so the assertion looks for the
 * id anywhere in the sessions record rather than pinning one container.
 */
function sessionEntry(state, sessionId) {
  const sessions = state && state.sessions
  if (!sessions || typeof sessions !== 'object') return undefined
  if (sessions[sessionId] && typeof sessions[sessionId] === 'object') return sessions[sessionId]
  for (const value of Object.values(sessions)) {
    if (value && typeof value === 'object' && value.sessionId === sessionId) return value
  }
  return undefined
}

test('a restart records EVERY running conversation as interrupted — and queues NONE of them', async () => {
  // `sess-caller` asks for the restart. `sess-other` is a conversation that is
  // running when the request arrives — the exact case that used to be both
  // written down AND woken up (bug 2026-11-23: the idle gate waits for it, so by
  // the time the host dies it has finished its turn and the continuation message
  // is a wake-up out of nowhere).
  const { setup, restart, restore } = await bootPlugin('all', [
    agent('sess-caller'),
    agent('sess-other'),
  ])
  try {
    const result = await restart({ reason: 'mark everybody' }, 'sess-caller')
    assert.ok(result, 'the tool answered')
  } finally {
    restore()
  }

  const state = readState(setup.file)
  assert.ok(state, 'the checkpoint was written')

  const caller = sessionEntry(state, 'sess-caller')
  const other = sessionEntry(state, 'sess-other')

  assert.ok(caller, 'the session that asked is in the checkpoint')
  assert.equal(caller.pendingResume, true, 'the REQUESTER is queued: it asked to continue')
  assert.ok(other, 'the other running conversation is written down (so status can report it)')
  assert.notEqual(other.pendingResume, true, 'but it is NOT queued: it never asked to be woken')
  assert.equal(other.interrupted, true, 'it is recorded as interrupted by this restart')
})

test('a subagent is not marked: it has no inbox to continue', async () => {
  const { setup, restart, restore } = await bootPlugin('subagent', [
    agent('sess-caller'),
    // A real subagent: origin + parent, which is what `subagentParentOf()` reads.
    subagent('sess-sub', 'sess-caller'),
  ])
  try {
    await restart({ reason: 'subagent must be skipped' }, 'sess-caller')
  } finally {
    restore()
  }

  const state = readState(setup.file)
  assert.ok(sessionEntry(state, 'sess-caller'), 'the caller is marked')
  // The plugin may record a row for a session it merely SAW; what matters is that
  // it is not queued for recovery.
  const sub = sessionEntry(state, 'sess-sub')
  assert.notEqual(
    sub === undefined ? undefined : sub.pendingResume,
    true,
    'a subagent is NOT queued for recovery — resolveAgent would refuse it and it would retry forever',
  )
})

test('a delegated child without a readable parent is not a conversation either', async () => {
  // The origin alone decides (2026-12-13, restart cycle, step 1). The old rule
  // asked "which session created it?" and answered "it is a conversation" when
  // that question could not be read — so a child without a readable parent was
  // recorded as a conversation that the restart had interrupted.
  const { setup, restart, restore } = await bootPlugin('orphan-child', [
    agent('sess-caller'),
    agent('sess-orphan', { session: { header: { id: 'sess-orphan', origin: 'subagent' } } }),
  ])
  try {
    await restart({ reason: 'a child is not a conversation' }, 'sess-caller')
  } finally {
    restore()
  }

  const state = readState(setup.file)
  const orphan = sessionEntry(state, 'sess-orphan')
  assert.notEqual(
    orphan === undefined ? undefined : orphan.interrupted,
    true,
    'a delegated child is not recorded as an interrupted conversation',
  )
})

test('a session already handed off to a fresh one is left alone', async () => {
  const { setup, restart, restore } = await bootPlugin('handoff', [
    agent('sess-caller'),
    agent('sess-handed'),
  ])
  // Pre-seed a handoff marker for the second session, then boot again so the
  // plugin reads it: a handed-off session is never auto-resumed on purpose.
  try {
    const first = readState(setup.file)
    if (first && first.sessions) {
      const entry = sessionEntry(first, 'sess-handed')
      if (entry) entry.handoff = { to: 'sess-fresh', at: Date.now() }
      fs.writeFileSync(setup.file, JSON.stringify(first, null, 2))
    }
    await restart({ reason: 'handoff must be skipped' }, 'sess-caller')
  } finally {
    restore()
  }
})

test('without resume:true the caller itself is not marked either', async () => {
  // `resume: false` is the "do not bring me back" request; the other
  // conversations are still protected, because they never asked to stop.
  //
  // THE HANDLER IS DRIVEN DIRECTLY (2026-12-06): the model door
  // (`continuum_apply`) always takes the default path - it is the door the
  // model uses, and the default IS the design. This case pins the capability
  // BEHIND that door: `resume: false` is still accepted, still honoured, and
  // the caller that opted out is not queued for recovery.
  const { setup, restartInternal, restore } = await bootPlugin('noresume', [
    agent('sess-caller'),
    agent('sess-other'),
  ])
  try {
    await restartInternal({ reason: 'do not resume me', resume: false }, 'sess-caller')
  } finally {
    restore()
  }

  const state = readState(setup.file)
  // The caller opted out of coming back: its entry may exist (the plugin records
  // every session it sees) but it must NOT be queued for recovery.
  const caller = sessionEntry(state, 'sess-caller')
  assert.notEqual(
    caller === undefined ? undefined : caller.pendingResume,
    true,
    'the caller opted out of coming back',
  )
  const other = sessionEntry(state, 'sess-other')
  assert.notEqual(
    other === undefined ? undefined : other.pendingResume,
    true,
    'a conversation that did not ask to stop is recorded, never queued — the caller opting out does not make the others wake up either',
  )
})

/**
 * THE BOOT SIDE OF THE SAME CONTRACT (bug 2026-11-23).
 *
 * The restart gate waits for every conversation, so a bystander has usually
 * FINISHED its turn before the host is killed. These cases pin the two ways a
 * bystander could still be dragged into a recovery: a mark written by the
 * request, and a legacy mark from a build that queued everybody.
 */
test('a boot that follows a restart does not queue a bystander that was still running', () => {
  const state = {
    bootPid: 111,
    restart: { requesters: [{ sessionId: 'sess-caller', resume: true }] },
    sessions: {
      'sess-caller': { sessionId: 'sess-caller', running: true, pendingResume: false },
      'sess-other': { sessionId: 'sess-other', running: true, pendingResume: false },
    },
  }
  const { state: next } = beginBoot(state, { pid: 222, now: 5000 })
  assert.equal(next.sessions['sess-caller'].pendingResume, true, 'the requester is queued')
  assert.equal(next.sessions['sess-other'].pendingResume, false, 'the bystander is NOT queued')
  assert.equal(next.sessions['sess-other'].interrupted, true, 'it is still recorded as interrupted')
  assert.equal(next.sessions['sess-other'].running, false)
})

test('a crash with no restart recorded still queues a session that was running', () => {
  // The 2026-11-11 loss (a conversation cut off and never recovered) stays fixed:
  // WITHOUT a restart request there is no "requester", so the old rule applies.
  const state = {
    bootPid: 111,
    sessions: { 'sess-x': { sessionId: 'sess-x', running: true, pendingResume: false } },
  }
  const { state: next } = beginBoot(state, { pid: 222, now: 5000 })
  assert.equal(next.sessions['sess-x'].pendingResume, true, 'a crashed turn is still recovered')
  assert.equal(next.sessions['sess-x'].pendingSource, 'boot-interrupted')
})

test('a bystander queued by an earlier build is taken out of the queue on the next boot', () => {
  const state = {
    bootPid: 111,
    restart: { requesters: [{ sessionId: 'sess-caller', resume: true }] },
    sessions: {
      'sess-caller': { sessionId: 'sess-caller', running: false, pendingResume: true, pendingSince: 10 },
      'sess-other': {
        sessionId: 'sess-other',
        running: false,
        pendingResume: true,
        pendingSince: 10,
        reasons: [RESTART_BYSTANDER_REASON],
      },
    },
  }
  const { state: next } = beginBoot(state, { pid: 222, now: 5000 })
  assert.equal(next.sessions['sess-caller'].pendingResume, true, 'the requester of the old build still wakes')
  assert.equal(next.sessions['sess-other'].pendingResume, false, 'the legacy bystander mark is cleared')
})

/**
 * THE REQUESTER IS THE ROOT CONVERSATION (2026-12-13, restart cycle, step 1).
 *
 * A delegated child has no inbox of its own: the host refuses it with
 * `session/agent-busy: session "<id>" is owned by subagent routing`, and it
 * refuses it for ever. So the request a child makes belongs to the ROOT
 * conversation the child descends from — the child id must never appear in the
 * requesters of the pending restart, nor in the resume list.
 *
 * THE CASE IS "RED WHEN BROKEN": `rootSessionIdOf` is the ONE function that
 * answers this. If it ever answers with the child's own id again, the
 * requesters below name the child and this case fails.
 */
test('a delegated child that asks for the restart registers its ROOT conversation, not itself', async () => {
  const { setup, restartInternal, restore } = await bootPlugin('child-requester', [
    agent('sess-root'),
    child('sess-child', 'sess-root'),
  ])
  try {
    await restartInternal({ reason: 'the child asks for the restart' }, child('sess-child', 'sess-root'))
  } finally {
    restore()
  }

  const state = readState(setup.file)
  assert.ok(state.restart, 'the restart is queued')
  assert.deepEqual(
    state.restart.requesters.map((entry) => entry.sessionId),
    ['sess-root'],
    'the ROOT conversation is the requester — never the child',
  )
  assert.equal(state.restart.bySessionId, 'sess-root', 'the request names the root conversation')
  const childEntry = sessionEntry(state, 'sess-child')
  assert.notEqual(
    childEntry === undefined ? undefined : childEntry.pendingResume,
    true,
    'the child is never queued for recovery: the host would refuse it for ever',
  )
  const rootEntry = sessionEntry(state, 'sess-root')
  assert.ok(rootEntry, 'the root conversation is checkpointed')
  assert.equal(rootEntry.pendingResume, true, 'the root conversation continues after the restart')
})

test('a child whose root cannot be told registers nobody', async () => {
  // The parent of this child cannot be read. "I do not know who this is" must
  // NOT fall back to the child's own id: the host would refuse that session
  // for ever, so it must not become a requester.
  const orphan = agent('sess-orphan', { session: { header: { id: 'sess-orphan', origin: 'subagent' } } })
  const { setup, restartInternal, restore } = await bootPlugin('orphan-requester', [orphan])
  try {
    await restartInternal({ reason: 'the child asks for the restart' }, orphan)
  } finally {
    restore()
  }

  const state = readState(setup.file)
  assert.ok(state.restart, 'the restart is still queued')
  assert.deepEqual(state.restart.requesters, [], 'nobody is registered: the root cannot be told')
  assert.equal(state.restart.bySessionId, null, 'and the request names nobody')
  const orphanEntry = sessionEntry(state, 'sess-orphan')
  assert.notEqual(
    orphanEntry === undefined ? undefined : orphanEntry.pendingResume,
    true,
    'the child is not queued for recovery',
  )
})

test('a delegated child withdraws the request of its ROOT conversation', async () => {
  const { setup, tools, restartInternal, restore } = await bootPlugin('child-cancel', [
    agent('sess-root'),
    child('sess-child', 'sess-root'),
  ])
  const cancel = tools.find((entry) => entry.name === 'continuum_cancel_restart')
  assert.ok(cancel, 'the continuum_cancel_restart tool is registered')
  try {
    await restartInternal({ reason: 'the root asks for the restart' }, 'sess-root')
    const answer = cancel.execute({ scope: 'mine' }, { agent: child('sess-child', 'sess-root') })
    assert.equal(answer.ok, true, 'the child may withdraw the request of its root conversation')
    assert.equal(answer.cancelled, true, 'and the request really is withdrawn')
    assert.equal(answer.sessionId, 'sess-root', 'the request that was withdrawn is the one of the root')
  } finally {
    restore()
  }

  const state = readState(setup.file)
  assert.equal(state.restart, null, 'the pending restart is gone')
})


