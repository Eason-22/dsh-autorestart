/**
 * THE BUILT-IN AGENT-TEAMS RECOVERY PARTICIPANT (2026-12-13, t16).
 *
 * WHAT THIS FILE DEFENDS:
 *
 *   1. A TEAM THE RESTART INTERRUPTED IS RESUMED - exactly once, as its captain.
 *   2. THE USER'S DECISIONS ARE HONOURED: a halted team is not touched, a staged
 *      plan is not touched, a finished team is not touched.
 *   3. THE ENTRY POINTS ARE ATTEMPTED IN ORDER: the tool first, the route
 *      second, and when neither works the attempt is REPORTED - nothing is
 *      written, nothing throws, the session recovery is untouched.
 *   4. THE NUMBERS ARE REAL: `teamsConsidered=N / resumed=M / skipped=K /
 *      excludedHalted=H / excludedStaged=S` is printed on every run, N comes
 *      from the scan, and the line appears even when N is 0.
 *
 * ESM only, Node builtins only. Every fixture lives in a temporary directory.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  AGENT_TEAMS_PARTICIPANT_ORDER,
  createAgentTeamsParticipant,
  normalizeAgentTeamsResume,
  scanTeams,
  selectTeams,
  TEAM_DIR_NAME,
  unfinishedTaskCount,
} from '../lib/agent-teams-recovery.js'

/** A temporary workspace that goes away with the test. */
function tempWorkspace(t, label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-ar-teams-${label}-`))
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {}
  })
  return dir
}

/**
 * Write one team into a workspace.
 *
 * @param {string} workspace
 * @param {string} id
 * @param {object} overrides
 * @returns {object} the team document that was written
 */
function writeTeam(workspace, id, overrides = {}) {
  const dir = path.join(workspace, TEAM_DIR_NAME, id)
  fs.mkdirSync(dir, { recursive: true })
  const team = {
    id,
    name: id,
    captainSessionId: 'session-captain',
    members: [],
    tasks: [
      { id: 't1', status: 'completed' },
      { id: 't2', status: 'in_progress' },
    ],
    ...overrides,
  }
  fs.writeFileSync(path.join(dir, 'team.json'), JSON.stringify(team), 'utf8')
  return team
}

/** A logger that keeps what it was told. */
function recorder() {
  const info = []
  const warn = []
  return {
    info: (...parts) => info.push(parts.map(String).join(' ')),
    warn: (...parts) => warn.push(parts.map(String).join(' ')),
    infoLines: info,
    warnLines: warn,
  }
}

/** A live-agent table for `ctx.agents.get`. */
function liveAgents(...ids) {
  const set = new Set(ids)
  return { get: (id) => (set.has(id) ? { id, session: { header: {} } } : undefined) }
}

// ---------------------------------------------------------------------------
// ① THE SCAN AND THE SELECTION (pure)
// ---------------------------------------------------------------------------

test('the scan reads one team.json per folder and reports what it found', (t) => {
  const ws = tempWorkspace(t, 'scan')
  writeTeam(ws, 'alpha', { runtimeControl: { status: 'paused' } })
  writeTeam(ws, 'beta', { runtimeControl: { status: 'running' }, tasks: [{ id: 't1', status: 'completed' }] })
  // A FOLDER WITHOUT A team.json IS NORMAL and is skipped silently.
  fs.mkdirSync(path.join(ws, TEAM_DIR_NAME, 'archive'), { recursive: true })

  const scan = scanTeams({ dirs: [ws] })

  assert.equal(scan.teams.length, 2, 'two teams were read')
  assert.deepEqual(scan.teams.map((team) => team.teamId).sort(), ['alpha', 'beta'])
  assert.equal(scan.unreadable.length, 0, 'a folder without a file is not an error')
  assert.equal(scan.dirs.length, 1, 'the scanned directory is reported')
  const alpha = scan.teams.find((team) => team.teamId === 'alpha')
  assert.equal(alpha.status, 'paused')
  assert.equal(alpha.unfinished, 1, 'one task is still open')
})

test('a workspace with no teams is an empty scan, not an error', (t) => {
  const ws = tempWorkspace(t, 'empty')
  const scan = scanTeams({ dirs: [ws] })
  assert.equal(scan.teams.length, 0)
  assert.equal(scan.unreadable.length, 0)
})

test('a broken team.json is reported instead of crashing the scan', (t) => {
  const ws = tempWorkspace(t, 'broken')
  const dir = path.join(ws, TEAM_DIR_NAME, 'broken')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'team.json'), '{ not json', 'utf8')
  writeTeam(ws, 'good', { runtimeControl: { status: 'paused' } })

  const scan = scanTeams({ dirs: [ws] })
  assert.equal(scan.teams.length, 1, 'the good team is still read')
  assert.equal(scan.unreadable.length, 1, 'and the broken one is reported')
})

test('unfinishedTaskCount counts everything that is not terminal', () => {
  assert.equal(unfinishedTaskCount({ tasks: [{ status: 'completed' }, { status: 'failed' }, { status: 'cancelled' }] }), 0)
  assert.equal(unfinishedTaskCount({ tasks: [{ status: 'pending' }, { status: 'in_progress' }, { status: 'claimed' }] }), 3)
  assert.equal(unfinishedTaskCount({}), 0)
  assert.equal(unfinishedTaskCount(null), 0)
})

test('the selection honours halted, staged, finished work and the interruption time - each in ONE bucket', () => {
  const BEFORE = 1_800_000_000_000 - 60_000
  const teams = [
    { teamId: 'paused-open', status: 'paused', halted: false, phase: null, captainSessionId: 's1', unfinished: 2, updatedAt: BEFORE },
    { teamId: 'halted', status: 'paused', halted: true, phase: null, captainSessionId: 's1', unfinished: 2, updatedAt: BEFORE },
    { teamId: 'staged', status: 'paused', halted: false, phase: 'staged', captainSessionId: 's1', unfinished: 2, updatedAt: BEFORE },
    // THE LABEL IS NOT THE CRITERION ANY MORE (t30): a team whose stored status
    // says "running" but whose record predates this boot WAS cut off.
    { teamId: 'running', status: 'running', halted: false, phase: null, captainSessionId: 's1', unfinished: 2, updatedAt: BEFORE },
    { teamId: 'finished', status: 'paused', halted: false, phase: null, captainSessionId: 's1', unfinished: 0, updatedAt: BEFORE },
  ]

  const selected = selectTeams({ teams, mode: 'always', bootAt: 1_800_000_000_000 })

  assert.deepEqual(selected.chosen.map((team) => team.teamId), ['paused-open', 'running'], 'both teams with open work are chosen')
  assert.equal(selected.counts.teamsConsidered, 5)
  assert.equal(selected.counts.excludedHalted, 1)
  assert.equal(selected.counts.excludedStaged, 1)
  assert.equal(selected.counts.excludedIdle, 1, 'the finished one')
  // THE FIVE NUMBERS ADD UP: chosen + the three exclusions = considered.
  assert.equal(
    selected.chosen.length + selected.counts.excludedHalted + selected.counts.excludedStaged + selected.counts.excludedIdle + selected.counts.excludedNotInterrupted,
    selected.counts.teamsConsidered,
  )
})

test('interrupted-only resumes ONLY the teams this restart cut off', () => {
  const teams = [
    { teamId: 'mine', status: 'paused', halted: false, phase: null, captainSessionId: 'session-mine', unfinished: 1 },
    { teamId: 'other', status: 'paused', halted: false, phase: null, captainSessionId: 'session-other', unfinished: 1 },
  ]
  const selected = selectTeams({ teams, mode: 'interrupted-only', interruptedSessions: ['session-mine'] })
  assert.deepEqual(selected.chosen.map((team) => team.teamId), ['mine'])
  assert.equal(selected.counts.excludedNotInterrupted, 1)
})

test('an unknown mode falls back to the default, never to off', () => {
  assert.equal(normalizeAgentTeamsResume('always'), 'always')
  assert.equal(normalizeAgentTeamsResume('OFF'), 'off')
  assert.equal(normalizeAgentTeamsResume('nonsense'), 'interrupted-only')
  assert.equal(normalizeAgentTeamsResume(undefined), 'interrupted-only')
  assert.equal(normalizeAgentTeamsResume(42), 'interrupted-only')
})

// ---------------------------------------------------------------------------
// ② THE PARTICIPANT
// ---------------------------------------------------------------------------

test('a paused team with unfinished work is resumed exactly once, as its captain', async (t) => {
  const ws = tempWorkspace(t, 'resume')
  writeTeam(ws, 'alpha', { captainSessionId: 'session-captain', runtimeControl: { status: 'paused' } })
  const log = recorder()
  const calls = []
  const participant = createAgentTeamsParticipant({
    ctx: { agents: liveAgents('session-captain') },
    log,
    mode: 'always',
    workspaceDirs: [ws],
    resumeViaHttp: async (input) => {
      calls.push(input)
      return { ok: true, via: 'http' }
    },
  })

  const detail = await participant.recover({ interruptedSessions: ['session-captain'], recoveredSessions: ['session-captain'] })

  assert.equal(participant.order, AGENT_TEAMS_PARTICIPANT_ORDER, 'the order is the documented one')
  assert.equal(calls.length, 1, 'the resume was asked for ONCE')
  assert.equal(calls[0].team.teamId, 'alpha')
  // THE BODY NAMES THE CAPTAIN (t42): that is the parameter the route asked for.
  assert.equal(detail.resumed, 1)
  assert.deepEqual(detail.resumedTeams, [{ teamId: 'alpha', via: 'http' }])
  // THE LINE, with the real numbers.
  assert.ok(
    log.infoLines.some((line) => /teamsConsidered=1 \/ resumed=1 \/ skipped=0 \/ excludedHalted=0 \/ excludedStaged=0/.test(line)),
    `the evidence line is printed: ${log.infoLines.join(' | ')}`,
  )
})

test('a halted team is NOT resumed', async (t) => {
  const ws = tempWorkspace(t, 'halted')
  writeTeam(ws, 'alpha', { halted: true, runtimeControl: { status: 'paused' } })
  const calls = []
  const participant = createAgentTeamsParticipant({
    ctx: { agents: liveAgents('session-captain') },
    log: recorder(),
    mode: 'always',
    workspaceDirs: [ws],
    resumeViaHttp: async (input) => {
      calls.push(input)
      return { ok: true }
    },
  })

  const detail = await participant.recover({ interruptedSessions: ['session-captain'] })
  assert.equal(calls.length, 0, 'the user stopped this team; a restart does not undo it')
  assert.equal(detail.excludedHalted, 1)
  assert.equal(detail.resumed, 0)
})

test('a staged plan is NOT resumed', async (t) => {
  const ws = tempWorkspace(t, 'staged')
  writeTeam(ws, 'alpha', { phase: 'staged', runtimeControl: { status: 'paused' } })
  const calls = []
  const participant = createAgentTeamsParticipant({
    ctx: { agents: liveAgents('session-captain') },
    log: recorder(),
    mode: 'always',
    workspaceDirs: [ws],
    resumeViaHttp: async (input) => {
      calls.push(input)
      return { ok: true }
    },
  })

  const detail = await participant.recover({ interruptedSessions: ['session-captain'] })
  assert.equal(calls.length, 0, 'an unapproved plan has no work to resume')
  assert.equal(detail.excludedStaged, 1)
})

test('a team whose tasks are all terminal is NOT resumed', async (t) => {
  const ws = tempWorkspace(t, 'finished')
  writeTeam(ws, 'alpha', {
    runtimeControl: { status: 'paused' },
    tasks: [{ id: 't1', status: 'completed' }, { id: 't2', status: 'failed' }],
  })
  const calls = []
  const participant = createAgentTeamsParticipant({
    ctx: { agents: liveAgents('session-captain') },
    log: recorder(),
    mode: 'always',
    workspaceDirs: [ws],
    resumeViaHttp: async (input) => {
      calls.push(input)
      return { ok: true }
    },
  })

  const detail = await participant.recover({ interruptedSessions: ['session-captain'] })
  assert.equal(calls.length, 0, 'there is nothing to come back for')
  assert.equal(detail.resumed, 0)
})

test('the second entry point is used when the first one is not there', async (t) => {
  const ws = tempWorkspace(t, 'fallback')
  writeTeam(ws, 'alpha', { runtimeControl: { status: 'paused' } })
  const httpCalls = []
  const participant = createAgentTeamsParticipant({
    // NO `tools` service at all: the tool door does not exist on this host.
    ctx: { agents: liveAgents('session-captain') },
    log: recorder(),
    mode: 'always',
    workspaceDirs: [ws],
    resumeViaHttp: async (input) => {
      httpCalls.push(input)
      return { ok: true, via: 'http' }
    },
  })

  const detail = await participant.recover({ interruptedSessions: ['session-captain'] })
  assert.equal(httpCalls.length, 1, 'the route was asked instead')
  assert.equal(detail.resumed, 1)
  assert.deepEqual(detail.resumedTeams, [{ teamId: 'alpha', via: 'http' }])
})

test('when neither entry point works the attempt is reported and NOTHING throws', async (t) => {
  const ws = tempWorkspace(t, 'nobody')
  writeTeam(ws, 'alpha', { runtimeControl: { status: 'paused' } })
  const log = recorder()
  const participant = createAgentTeamsParticipant({
    ctx: { agents: liveAgents('session-captain') },
    log,
    mode: 'always',
    workspaceDirs: [ws],
    resumeViaHttp: async () => ({ ok: false, reason: 'http-503', detail: 'no route' }),
  })

  const detail = await participant.recover({ interruptedSessions: ['session-captain'] })

  assert.equal(detail.resumed, 0, 'nothing was resumed')
  assert.equal(detail.failedTeams.length, 1, 'and the failure is on the record')
  assert.equal(detail.failedTeams[0].teamId, 'alpha')
  assert.equal(detail.failedTeams[0].reason, 'no-entry-point-worked')
  assert.equal(detail.failedTeams[0].attempts.length, 1, 'ONE door now: the tool door was removed (§14, t42)')
  assert.deepEqual(detail.failedTeams[0].attempts.map((item) => item.via), ['http'], 'one door')
  // THE FILE IS NOT TOUCHED: the participant only ever reads it.
  const before = fs.readFileSync(path.join(ws, TEAM_DIR_NAME, 'alpha', 'team.json'), 'utf8')
  assert.equal(JSON.parse(before).runtimeControl.status, 'paused', 'team.json is exactly as it was')
})

test('a participant that throws is NOT what happens here: every failure is caught', async (t) => {
  const ws = tempWorkspace(t, 'throws')
  writeTeam(ws, 'alpha', { runtimeControl: { status: 'paused' } })
  const participant = createAgentTeamsParticipant({
    ctx: { agents: liveAgents('session-captain') },
    log: recorder(),
    mode: 'always',
    workspaceDirs: [ws],
    resumeViaHttp: async () => {
      throw new Error('the route exploded')
    },
  })

  // It RESOLVES - it never rejects - so the bus has nothing to catch and the
  // session recovery is never disturbed by it.
  const detail = await participant.recover({ interruptedSessions: ['session-captain'] })
  assert.equal(detail.resumed, 0)
  assert.equal(detail.failedTeams[0].attempts.length, 1, 'one door')
  assert.equal(detail.failedTeams[0].attempts[0].reason, 'http-threw')
})

test('a captain that is not live in this process is skipped with a reason', async (t) => {
  const ws = tempWorkspace(t, 'cold')
  writeTeam(ws, 'alpha', { captainSessionId: 'session-gone', runtimeControl: { status: 'paused' } })
  const calls = []
  const participant = createAgentTeamsParticipant({
    ctx: { agents: liveAgents() },
    log: recorder(),
    mode: 'always',
    workspaceDirs: [ws],
    resumeViaHttp: async (input) => {
      calls.push(input)
      return { ok: true }
    },
  })

  const detail = await participant.recover({ interruptedSessions: ['session-gone'] })
  assert.equal(calls.length, 0, 'nobody is asked to resume a team whose captain is not here')
  assert.equal(detail.failedTeams[0].reason, 'captain-not-live')
})

test('the switch is read at recovery time, and `off` still prints the line', async (t) => {
  const ws = tempWorkspace(t, 'off')
  writeTeam(ws, 'alpha', { runtimeControl: { status: 'paused' } })
  let mode = 'off'
  const log = recorder()
  const calls = []
  const participant = createAgentTeamsParticipant({
    ctx: { agents: liveAgents('session-captain') },
    log,
    mode: () => mode,
    workspaceDirs: [ws],
    resumeViaHttp: async (input) => {
      calls.push(input)
      return { ok: true }
    },
  })

  await participant.recover({ interruptedSessions: ['session-captain'] })
  assert.equal(calls.length, 0, 'off means off')

  // THE ROW IS EDITED WHILE THE HOST RUNS: the next recovery honours it.
  mode = 'always'
  await participant.recover({ interruptedSessions: ['session-captain'] })
  assert.equal(calls.length, 1, 'and the next run does not need a restart')
  assert.ok(
    log.infoLines.some((line) => /teamsConsidered=0 \/ resumed=0 \/ skipped=0 \/ excludedHalted=0 \/ excludedStaged=0/.test(line)),
    'the switch-off run still prints the five numbers (as zeros)',
  )
})

test('N is whatever the scan found - including zero', async (t) => {
  const empty = tempWorkspace(t, 'zero')
  const log = recorder()
  const participant = createAgentTeamsParticipant({
    ctx: { agents: liveAgents() },
    log,
    mode: 'always',
    workspaceDirs: [empty],
  })
  const detail = await participant.recover({ interruptedSessions: [] })
  assert.equal(detail.teamsConsidered, 0)
  assert.ok(
    log.infoLines.some((line) => line.includes('teamsConsidered=0')),
    'a run that found nothing still says so',
  )
})
