/**
 * THE SCAN ROOT (2026-12-14, t27).
 *
 * THE THIRD REAL BOOT, and the first one where the participant actually ran:
 *
 *     participants.registered = [{ name: 'agent-teams', via: 'boot' }]
 *     calledCount = 1, called[0].ok = true
 *     detail = { teamsConsidered: 0, resumed: 0, scannedDirs: [] }
 *
 * The team was right there, in
 * `<workspace>/plugins/dsh-autorestart/.agent-teams/restart-cycle-1-2-5/team.json`
 * — but the scan never looked there. AgentTeams puts a team under
 * `workspaceOf(captain) + '/.agent-teams'`: the workspace OF THE CONVERSATION.
 * This plugin looked at the host's `process.cwd()` and the workspace service,
 * neither of which is that directory.
 *
 * AND `scannedDirs: []` COULD NOT SAY SO: an empty list cannot distinguish
 * "nothing was scanned" from "scanned, found nothing". That is the second half
 * of this file.
 *
 * ESM only, Node builtins only.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  createAgentTeamsParticipant,
  resolveWorkspaceDirs,
  scanTeams,
  TEAM_DIR_NAME,
} from '../lib/agent-teams-recovery.js'

function tempDir(t, label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-ar-t27-${label}-`))
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {}
  })
  return dir
}

/** A workspace holding one team. */
function workspaceWithTeam(t, label, id, overrides = {}) {
  const ws = tempDir(t, label)
  const dir = path.join(ws, TEAM_DIR_NAME, id)
  fs.mkdirSync(dir, { recursive: true })
  const team = {
    id,
    name: id,
    captainSessionId: 'session-captain',
    members: [],
    tasks: [{ id: 't1', status: 'in_progress' }],
    ...overrides,
  }
  fs.writeFileSync(path.join(dir, 'team.json'), JSON.stringify(team), 'utf8')
  return ws
}

/** A live agent table, the way the host exposes it. */
function liveAgents(...agents) {
  return { list: () => agents, get: (id) => agents.find((agent) => String(agent.id) === String(id)) }
}

// ---------------------------------------------------------------------------
// ① THE WORKSPACE COMES FROM THE CONVERSATION, NOT FROM THE HOST'S CWD
// ---------------------------------------------------------------------------

test('① a paused team in the CONVERSATION workspace is found and resumed', async (t) => {
  const ws = workspaceWithTeam(t, 'found', 'alpha', { runtimeControl: { status: 'running' } })
  const calls = []
  const participant = createAgentTeamsParticipant({
    // THE ONE THING THE REAL HOST HAS AND THE OLD CODE IGNORED: the live
    // conversation says which directory it belongs to.
    ctx: { agents: liveAgents({ id: 'session-captain', cwd: ws }) },
    log: { info() {}, warn() {} },
    mode: 'always',
    resumeViaHttp: async (input) => {
      calls.push(input)
      return { ok: true }
    },
  })

  const detail = await participant.recover({ interruptedSessions: ['session-captain'] })

  // THE HOST'S OWN cwd MAY HOLD A `.agent-teams` TOO (it does on the real
  // machine), so the count is not pinned here — what matters is that THIS
  // conversation's workspace was scanned and its team resumed.
  assert.ok(detail.teamsConsidered >= 1, `the team is COUNTED (it used to be 0): ${detail.teamsConsidered}`)
  assert.equal(detail.resumed, 1, 'and resumed')
  assert.deepEqual(detail.resumedTeams.map((team) => team.teamId), ['alpha'])
  assert.equal(calls.length, 1)
  assert.ok(
    detail.scannedDirs.some((dir) => dir.startsWith(ws)),
    `the conversation's workspace was scanned: ${JSON.stringify(detail.scannedDirs)}`,
  )
})

test('② a team in a NON-default workspace is still found', async (t) => {
  // THE FIELD SHAPE: the workspace is not the host's cwd and not the profile.
  const ws = workspaceWithTeam(t, 'elsewhere', 'beta', { runtimeControl: { status: 'running' } })
  const dirs = resolveWorkspaceDirs({ agents: liveAgents({ id: 'session-captain', cwd: ws }) })
  assert.ok(dirs.includes(ws), 'the agent cwd is one of the roots')
  // ONLY the conversation's workspace is scanned here, so the finding is exact.
  const scan = scanTeams({ dirs: [ws] })
  assert.deepEqual(scan.teams.map((team) => team.teamId), ['beta'])
})

test('② the workspace is read through several agent shapes', async (t) => {
  const ws = workspaceWithTeam(t, 'shapes', 'gamma', { runtimeControl: { status: 'running' } })
  const shapes = [
    { id: 'a', cwd: ws },
    { id: 'b', workspace: ws },
    { id: 'c', workspacePath: ws },
    { id: 'd', session: { header: { cwd: ws } } },
    { id: 'e', session: { header: { workspace: ws } } },
  ]
  for (const agent of shapes) {
    const dirs = resolveWorkspaceDirs({ agents: liveAgents(agent) })
    assert.ok(dirs.includes(ws), `the workspace is read from ${Object.keys(agent).join('+')}`)
  }
})

// ---------------------------------------------------------------------------
// ③ `scannedDirs` NEVER LIES BY BEING EMPTY
// ---------------------------------------------------------------------------

test('③ a workspace with no teams still reports the roots it tried', (t) => {
  const empty = tempDir(t, 'empty')
  const scan = scanTeams({ dirs: [empty] })
  assert.equal(scan.teams.length, 0)
  assert.equal(scan.dirs.length, 1, 'the root is listed')
  assert.ok(scan.dirs[0].includes(TEAM_DIR_NAME), 'and it is the .agent-teams path that was tried')
})

test('③ a root that does not exist is still listed as scanned', () => {
  const scan = scanTeams({ dirs: ['C:/definitely/not/here-12345'] })
  assert.equal(scan.teams.length, 0)
  assert.equal(scan.dirs.length, 1, 'tried and empty is not "not scanned"')
})

// ---------------------------------------------------------------------------
// ④ THE EXISTING RULES STILL BITE
// ---------------------------------------------------------------------------

test('④ halted and staged teams in the found workspace are still excluded', async (t) => {
  const ws = workspaceWithTeam(t, 'excluded', 'halted-team', {
    runtimeControl: { status: 'running' },
    halted: true,
  })
  const stagedDir = path.join(ws, TEAM_DIR_NAME, 'staged-team')
  fs.mkdirSync(stagedDir, { recursive: true })
  fs.writeFileSync(path.join(stagedDir, 'team.json'), JSON.stringify({
    id: 'staged-team',
    captainSessionId: 'session-captain',
    phase: 'staged',
    runtimeControl: { status: 'running' },
    tasks: [{ id: 't1', status: 'pending' }],
  }), 'utf8')

  const calls = []
  const participant = createAgentTeamsParticipant({
    ctx: { agents: liveAgents({ id: 'session-captain', cwd: ws }) },
    log: { info() {}, warn() {} },
    mode: 'always',
    resumeViaHttp: async (input) => {
      calls.push(input)
      return { ok: true }
    },
  })
  const detail = await participant.recover({ interruptedSessions: ['session-captain'] })

  assert.equal(calls.length, 0, 'neither is resumed')
  assert.ok(detail.teamsConsidered >= 2, `both are counted: ${detail.teamsConsidered}`)
  assert.ok(detail.excludedHalted >= 1, 'the halted one is in its bucket')
  assert.ok(detail.excludedStaged >= 1, 'the staged one too')
  assert.equal(detail.resumed, 0)
})
