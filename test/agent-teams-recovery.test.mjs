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
  RESUME_CONFIRM_POLL_MS,
  RESUME_CONFIRM_WAIT_MS,
  RESUME_HTTP_TIMEOUT_MS,
  scanTeams,
  selectTeams,
  TEAM_DIR_NAME,
  unfinishedTaskCount,
} from '../lib/agent-teams-recovery.js'
import { createHostAuth } from '../lib/host-auth.js'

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
  writeTeam(ws, 'beta', { runtimeControl: { status: 'paused' }, tasks: [{ id: 't1', status: 'completed' }] })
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
  writeTeam(ws, 'good', { runtimeControl: { status: 'running' } })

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

  // t46: a stored `paused` team is given back only when the pause LEDGER says
  // this plugin paused it — `pausedTeamIds` is that ownership record.
  const selected = selectTeams({ teams, mode: 'always', bootAt: 1_800_000_000_000, pausedTeamIds: ['paused-open'] })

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
    { teamId: 'mine', status: 'running', halted: false, phase: null, captainSessionId: 'session-mine', unfinished: 1 },
    { teamId: 'other', status: 'running', halted: false, phase: null, captainSessionId: 'session-other', unfinished: 1 },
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
  writeTeam(ws, 'alpha', { captainSessionId: 'session-captain', runtimeControl: { status: 'running' } })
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
    runtimeControl: { status: 'running' },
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
  writeTeam(ws, 'alpha', { runtimeControl: { status: 'running' } })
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
  writeTeam(ws, 'alpha', { runtimeControl: { status: 'running' } })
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
  assert.equal(JSON.parse(before).runtimeControl.status, 'running', 'team.json is exactly as it was')
})

test('a participant that throws is NOT what happens here: every failure is caught', async (t) => {
  const ws = tempWorkspace(t, 'throws')
  writeTeam(ws, 'alpha', { runtimeControl: { status: 'running' } })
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

test('a captain that is not live is waited for up to the bound, then reported as a timeout (team-return fix)', async (t) => {
  const ws = tempWorkspace(t, 'cold')
  writeTeam(ws, 'alpha', { captainSessionId: 'session-gone', runtimeControl: { status: 'running' } })
  const calls = []
  const sleeps = []
  let clock = 0
  const participant = createAgentTeamsParticipant({
    ctx: { agents: liveAgents() },
    log: recorder(),
    mode: 'always',
    workspaceDirs: [ws],
    // Bounded wait, injected so the test does not wait for real time.
    captainWaitMs: 1500,
    captainPollMs: 500,
    now: () => clock,
    sleep: async (ms) => {
      sleeps.push(ms)
      clock += ms
    },
    resumeViaHttp: async (input) => {
      calls.push(input)
      return { ok: true }
    },
  })

  const detail = await participant.recover({ interruptedSessions: ['session-gone'] })
  assert.equal(calls.length, 0, 'nobody is asked to resume a team whose captain never came online')
  assert.deepEqual(sleeps, [500, 500, 500], 'polled every 500ms for the full 1500ms bound')
  assert.equal(detail.failedTeams.length, 1)
  assert.equal(detail.failedTeams[0].reason, 'captain-not-live')
  assert.match(detail.failedTeams[0].detail, /等待超时/, 'the failure says the bounded wait timed out')
})

test('the switch is read at recovery time, and `off` still prints the line', async (t) => {
  const ws = tempWorkspace(t, 'off')
  writeTeam(ws, 'alpha', { runtimeControl: { status: 'running' } })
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


/* ------------------------------------------------------------------------- *
 * B (t59): THE RESUME ROUTE CAN TAKE LONGER THAN THE 5 s DEFAULT, AND A
 * TIMEOUT IS NOT A FAILURE UNTIL team.json SAYS SO. (gen 1272 field: both
 * teams were running with a fresh resume record while last-recovery.json said
 * failedTeams: [{reason: 'no-entry-point-worked', attempts: [{reason: 'timeout',
 * detail: 'This operation was aborted'}]}].)
 * ------------------------------------------------------------------------- */

const sleepReal = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Read the team.json of one team under a workspace. */
function readTeam(ws, id) {
  return JSON.parse(fs.readFileSync(path.join(ws, TEAM_DIR_NAME, id, 'team.json'), 'utf8'))
}

test('B t59: the resume call carries its own 30 s budget — the 5 s default is not what a resume is cut off by', async (t) => {
  assert.equal(RESUME_HTTP_TIMEOUT_MS, 30000, 'the resume budget is 30 s, not the 5 s host default')
  assert.ok(RESUME_HTTP_TIMEOUT_MS > 5000)
  assert.equal(RESUME_CONFIRM_WAIT_MS, 30000, 'a timed-out resume is confirmed against team.json for up to 30 s')
  assert.equal(RESUME_CONFIRM_POLL_MS, 500)
  const ws = tempWorkspace(t, 'budget')
  writeTeam(ws, 'alpha', { runtimeControl: { status: 'paused', updatedAt: Date.now() - 60000 } })
  const seen = []
  const participant = createAgentTeamsParticipant({
    ctx: { agents: liveAgents('session-captain') },
    log: recorder(),
    mode: 'always',
    workspaceDirs: [ws],
    // the record of this restart's own pause: a user pause is never resumed
    pausedTeams: () => ['alpha'],
    authPost: async (route, body, options) => {
      seen.push({ route, body, options })
      return { ok: true, status: 200, reason: 'ok', detail: '' }
    },
  })
  const detail = await participant.recover({ interruptedSessions: ['session-captain'] })
  assert.equal(detail.resumed, 1, JSON.stringify(detail))
  assert.equal(seen.length, 1, 'one call, one door')
  assert.equal(seen[0].route, '/plugins/dsh-agent-teams/resume')
  assert.deepEqual(seen[0].options, { timeoutMs: RESUME_HTTP_TIMEOUT_MS })
})

test('B t59: a host-auth whose DEFAULT budget is tiny still completes the resume, because the call asks for its own budget', async (t) => {
  const ws = tempWorkspace(t, 'slow-host')
  writeTeam(ws, 'alpha', { runtimeControl: { status: 'paused', updatedAt: Date.now() - 60000 } })
  const posts = []
  const fetchImpl = async (url, init) => {
    if (init.method === 'GET') {
      return { status: 303, headers: { get: (name) => (name === 'set-cookie' ? 'dsh-auth-test=1; Path=/; HttpOnly' : '') } }
    }
    posts.push(String(url))
    // Slower than the DEFAULT budget (5 ms) by far, well inside the resume budget (30 s).
    // The fake fetch honours AbortSignal the way real fetch does: aborting IS a rejection.
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, 40)
      if (init.signal) {
        init.signal.addEventListener('abort', () => {
          clearTimeout(timer)
          const error = new Error('This operation was aborted')
          error.name = 'AbortError'
          reject(error)
        })
      }
    })
    return { ok: true, status: 200, text: async () => '{"ok":true}' }
  }
  const auth = createHostAuth({ origin: 'http://127.0.0.1:9', tokenOf: () => 'token', fetchImpl, timeoutMs: 5 })
  const participant = createAgentTeamsParticipant({
    ctx: { agents: liveAgents('session-captain') },
    log: recorder(),
    mode: 'always',
    workspaceDirs: [ws],
    // the record of this restart's own pause: a user pause is never resumed
    pausedTeams: () => ['alpha'],
    authPost: (route, body, options) => auth.post(route, body, options),
    resumeConfirmWaitMs: 20,
    resumeConfirmPollMs: 5,
  })
  const detail = await participant.recover({ interruptedSessions: ['session-captain'] })
  assert.equal(posts.length, 1)
  assert.equal(detail.resumed, 1, 'the slow host answer counts: ' + JSON.stringify(detail))
  assert.deepEqual(detail.failedTeams, [], 'no false failure for a resume the server completed')
  assert.deepEqual(detail.resumedTeams, [{ teamId: 'alpha', via: 'http' }])
})

test('B t59: a resume aborted on the wire that team.json shows as running with a fresh resume record counts as resumed (and is not sent twice)', async (t) => {
  const ws = tempWorkspace(t, 'timed-out-but-landed')
  writeTeam(ws, 'alpha', { runtimeControl: { status: 'paused', revision: 4, updatedAt: Date.now() - 60000 } })
  let calls = 0
  const participant = createAgentTeamsParticipant({
    ctx: { agents: liveAgents('session-captain') },
    log: recorder(),
    mode: 'always',
    workspaceDirs: [ws],
    // the record of this restart's own pause: a user pause is never resumed
    pausedTeams: () => ['alpha'],
    resumeConfirmWaitMs: 400,
    resumeConfirmPollMs: 15,
    resumeViaHttp: async () => {
      calls += 1
      // The server keeps working after the client gave up: it writes the resume.
      await sleepReal(35)
      const team = readTeam(ws, 'alpha')
      const landedAt = Date.now()
      team.runtimeControl = {
        status: 'running',
        revision: 6,
        epoch: 2,
        ownerId: 'new-owner',
        updatedAt: landedAt,
        resume: { requestId: 'r-1', epoch: 2, createdAt: landedAt, eligibleMemberNames: [], startedMemberNames: [] },
      }
      fs.writeFileSync(path.join(ws, TEAM_DIR_NAME, 'alpha', 'team.json'), JSON.stringify(team), 'utf8')
      return { ok: false, reason: 'timeout', detail: 'This operation was aborted' }
    },
  })
  const detail = await participant.recover({ interruptedSessions: ['session-captain'] })
  assert.equal(calls, 1, 'the resume is never re-sent after a timeout')
  assert.equal(detail.resumed, 1, JSON.stringify(detail))
  assert.deepEqual(detail.failedTeams, [], 'the timeout was not a failure')
  assert.deepEqual(detail.resumedTeams, [{ teamId: 'alpha', via: 'http', confirmedBy: 'team-file' }])
})

test('B t59: a timeout that team.json never confirms is still a failure after the bounded wait — and the resume is not re-sent', async (t) => {
  const ws = tempWorkspace(t, 'timed-out-for-real')
  writeTeam(ws, 'alpha', { runtimeControl: { status: 'paused', updatedAt: Date.now() - 60000 } })
  let calls = 0
  const participant = createAgentTeamsParticipant({
    ctx: { agents: liveAgents('session-captain') },
    log: recorder(),
    mode: 'always',
    workspaceDirs: [ws],
    // the record of this restart's own pause: a user pause is never resumed
    pausedTeams: () => ['alpha'],
    resumeConfirmWaitMs: 90,
    resumeConfirmPollMs: 15,
    resumeViaHttp: async () => {
      calls += 1
      return { ok: false, reason: 'timeout', detail: 'This operation was aborted' }
    },
  })
  const detail = await participant.recover({ interruptedSessions: ['session-captain'] })
  assert.equal(calls, 1, 'no blind re-send while the server may still be working')
  assert.equal(detail.resumed, 0)
  assert.equal(detail.failedTeams.length, 1)
  assert.equal(detail.failedTeams[0].teamId, 'alpha')
  assert.equal(detail.failedTeams[0].reason, 'no-entry-point-worked')
  assert.equal(detail.failedTeams[0].attempts.length, 1)
  assert.equal(detail.failedTeams[0].attempts[0].via, 'http')
  assert.equal(detail.failedTeams[0].attempts[0].reason, 'timeout')
  assert.equal(detail.failedTeams[0].attempts[0].detail, 'This operation was aborted')
  assert.equal(readTeam(ws, 'alpha').runtimeControl.status, 'paused', 'team.json was only read, never written by the plugin')
})

test('B t59: a team.json that says running only because of an OLD resume record is not taken as proof of THIS call', async (t) => {
  const ws = tempWorkspace(t, 'stale-running-proof')
  const longAgo = Date.now() - 120000
  writeTeam(ws, 'alpha', {
    runtimeControl: {
      status: 'paused',
      revision: 4,
      updatedAt: longAgo,
      resume: { requestId: 'old-resume', epoch: 1, createdAt: longAgo, eligibleMemberNames: [], startedMemberNames: [] },
    },
  })
  let calls = 0
  const participant = createAgentTeamsParticipant({
    ctx: { agents: liveAgents('session-captain') },
    log: recorder(),
    mode: 'always',
    workspaceDirs: [ws],
    // the record of this restart's own pause: a user pause is never resumed
    pausedTeams: () => ['alpha'],
    resumeConfirmWaitMs: 80,
    resumeConfirmPollMs: 15,
    resumeViaHttp: async () => {
      calls += 1
      // Only the status flips; the resume record and updatedAt are older than our attempt.
      const team = readTeam(ws, 'alpha')
      team.runtimeControl.status = 'running'
      fs.writeFileSync(path.join(ws, TEAM_DIR_NAME, 'alpha', 'team.json'), JSON.stringify(team), 'utf8')
      return { ok: false, reason: 'timeout', detail: 'This operation was aborted' }
    },
  })
  const detail = await participant.recover({ interruptedSessions: ['session-captain'] })
  assert.equal(calls, 1)
  assert.equal(detail.resumed, 0, 'an old resume record proves nothing about this call')
  assert.equal(detail.failedTeams.length, 1)
  assert.equal(detail.failedTeams[0].attempts[0].reason, 'timeout')
})

/* ------------------------------------------------------------------------- *
 * t61 (review of t59 by t60): THE FALSE POSITIVE IN THE TIMEOUT CONFIRMATION.
 *
 * t59 confirmed a timed-out resume from `updatedAt >= since` (and createdAt).
 * Those are merely "last write" stamps: the host keeps an old resume record
 * and any runtime-control write refreshes updatedAt. A team that was running
 * with a previous resume record, whose resume timed out and did NOT land, and
 * whose updatedAt was refreshed afterwards, was recorded as resumed.
 *
 * THE HOST FACTS (lib/runtime-control.js of @nanmicoder/dsh-agent-teams):
 *   - a resume that starts writes status 'resuming', revision = old + 1 and a
 *     NEW resume.requestId (resumeTeamWorkOnce, ~:513-528);
 *   - reviving members only refreshes updatedAt (~:650);
 *   - finishing writes status 'running' (or 'partial') with revision = +1
 *     again and the SAME new requestId; createdAt is kept from the in-flight
 *     record (~:665-678);
 *   - on a team already running it returns 'already_running' and writes NOTHING.
 * SO: proof = status 'running' AND revision > revision-before-our-call AND a
 * non-empty resume.requestId different from the one before our call.
 * ------------------------------------------------------------------------- */

test('B t61 ①: a team that was already running with an old resume record and only had updatedAt refreshed after our timeout is NOT counted as resumed', async (t) => {
  // The t60 verifier minimal repro: calls=1, no resume landed, updatedAt newer
  // than the attempt, revision unchanged, resume record from a previous round.
  const ws = tempWorkspace(t, 'fp-updatedAt')
  const longAgo = Date.now() - 120000
  writeTeam(ws, 'alpha', {
    runtimeControl: {
      status: 'running',
      revision: 4,
      epoch: 1,
      updatedAt: longAgo,
      resume: { requestId: 'previous-call', epoch: 1, createdAt: longAgo, eligibleMemberNames: [], startedMemberNames: [] },
    },
  })
  let calls = 0
  const participant = createAgentTeamsParticipant({
    ctx: { agents: liveAgents('session-captain') },
    log: recorder(),
    mode: 'always',
    workspaceDirs: [ws],
    resumeConfirmWaitMs: 120,
    resumeConfirmPollMs: 15,
    resumeViaHttp: async () => {
      calls += 1
      // Somebody touches runtimeControl after our attempt started (updatedAt refreshes),
      // but nothing about the control changed: same revision, same resume request.
      await sleepReal(15)
      const team = readTeam(ws, 'alpha')
      team.runtimeControl.updatedAt = Date.now()
      fs.writeFileSync(path.join(ws, TEAM_DIR_NAME, 'alpha', 'team.json'), JSON.stringify(team), 'utf8')
      return { ok: false, reason: 'timeout', detail: 'This operation was aborted' }
    },
  })
  const detail = await participant.recover({ interruptedSessions: ['session-captain'] })
  assert.equal(calls, 1, 'the resume is sent once')
  assert.equal(detail.resumed, 0, 'a refreshed updatedAt is not proof of a resume: ' + JSON.stringify(detail))
  assert.deepEqual(detail.resumedTeams, [], 'nothing may be recorded as resumed')
  assert.equal(detail.failedTeams.length, 1, 'the timed-out resume stays a failure')
  assert.equal(detail.failedTeams[0].teamId, 'alpha')
  assert.equal(detail.failedTeams[0].attempts[0].reason, 'timeout')
})

test('B t61 ②: a real landing — the host writes resuming first, then running with the revision increased and a new resume.requestId — counts as resumed, once', async (t) => {
  const ws = tempWorkspace(t, 'fp-resuming-then-running')
  writeTeam(ws, 'alpha', { runtimeControl: { status: 'paused', revision: 3, epoch: 1, updatedAt: Date.now() - 60000 } })
  const writeControl = (control) => {
    const team = readTeam(ws, 'alpha')
    team.runtimeControl = control
    fs.writeFileSync(path.join(ws, TEAM_DIR_NAME, 'alpha', 'team.json'), JSON.stringify(team), 'utf8')
  }
  let calls = 0
  const participant = createAgentTeamsParticipant({
    ctx: { agents: liveAgents('session-captain') },
    log: recorder(),
    mode: 'always',
    workspaceDirs: [ws],
    pausedTeams: () => ['alpha'],
    resumeConfirmWaitMs: 500,
    resumeConfirmPollMs: 10,
    resumeViaHttp: async () => {
      calls += 1
      const at = Date.now()
      const resume = { requestId: 'new-call-id', epoch: 2, createdAt: at, eligibleMemberNames: [], startedMemberNames: [] }
      // In flight (host ~:513-528): status 'resuming', revision 3 -> 4, new requestId.
      writeControl({ status: 'resuming', revision: 4, epoch: 2, ownerId: 'new-owner', updatedAt: at, resume })
      // Finishing (host ~:660-686): running, revision 4 -> 5, the same new requestId.
      setTimeout(() => {
        writeControl({ status: 'running', revision: 5, epoch: 2, ownerId: 'new-owner', updatedAt: Date.now(), resume: { ...resume, startedMemberNames: ['m1'] } })
      }, 40)
      return { ok: false, reason: 'timeout', detail: 'This operation was aborted' }
    },
  })
  const detail = await participant.recover({ interruptedSessions: ['session-captain'] })
  assert.equal(calls, 1, 'the resume is never re-sent after a timeout')
  assert.equal(detail.resumed, 1, JSON.stringify(detail))
  assert.deepEqual(detail.failedTeams, [], 'the timed-out call landed; it is not a failure')
  assert.deepEqual(detail.resumedTeams, [{ teamId: 'alpha', via: 'http', confirmedBy: 'team-file' }])
})

test('B t61 ③: status flipped to running but the revision did NOT increase — impossible to be our resume — stays failed', async (t) => {
  const ws = tempWorkspace(t, 'fp-no-revision-bump')
  writeTeam(ws, 'alpha', { runtimeControl: { status: 'paused', revision: 3, epoch: 1, updatedAt: Date.now() - 60000 } })
  let calls = 0
  const participant = createAgentTeamsParticipant({
    ctx: { agents: liveAgents('session-captain') },
    log: recorder(),
    mode: 'always',
    workspaceDirs: [ws],
    pausedTeams: () => ['alpha'],
    resumeConfirmWaitMs: 90,
    resumeConfirmPollMs: 15,
    resumeViaHttp: async () => {
      calls += 1
      const team = readTeam(ws, 'alpha')
      const at = Date.now()
      // running + a brand-new resume record, but revision is still 3.
      team.runtimeControl = {
        status: 'running',
        revision: 3,
        epoch: 1,
        updatedAt: at,
        resume: { requestId: 'fresh-looking-id', epoch: 1, createdAt: at, eligibleMemberNames: [], startedMemberNames: [] },
      }
      fs.writeFileSync(path.join(ws, TEAM_DIR_NAME, 'alpha', 'team.json'), JSON.stringify(team), 'utf8')
      return { ok: false, reason: 'timeout', detail: 'This operation was aborted' }
    },
  })
  const detail = await participant.recover({ interruptedSessions: ['session-captain'] })
  assert.equal(calls, 1)
  assert.equal(detail.resumed, 0, 'without a revision bump it cannot be our resume: ' + JSON.stringify(detail))
  assert.equal(detail.failedTeams.length, 1)
  assert.equal(detail.failedTeams[0].attempts[0].reason, 'timeout')
})

test('B t61 ④: the revision increased but resume.requestId is the SAME one from before our attempt — not proof — stays failed', async (t) => {
  const ws = tempWorkspace(t, 'fp-same-request-id')
  const longAgo = Date.now() - 120000
  writeTeam(ws, 'alpha', {
    runtimeControl: {
      status: 'running',
      revision: 3,
      epoch: 1,
      updatedAt: longAgo,
      resume: { requestId: 'previous-call', epoch: 1, createdAt: longAgo, eligibleMemberNames: [], startedMemberNames: [] },
    },
  })
  let calls = 0
  const participant = createAgentTeamsParticipant({
    ctx: { agents: liveAgents('session-captain') },
    log: recorder(),
    mode: 'always',
    workspaceDirs: [ws],
    resumeConfirmWaitMs: 90,
    resumeConfirmPollMs: 15,
    resumeViaHttp: async () => {
      calls += 1
      const team = readTeam(ws, 'alpha')
      // Some other runtime-control write bumped the revision and updatedAt; the
      // resume record is still the previous round's.
      team.runtimeControl.revision = 4
      team.runtimeControl.updatedAt = Date.now()
      fs.writeFileSync(path.join(ws, TEAM_DIR_NAME, 'alpha', 'team.json'), JSON.stringify(team), 'utf8')
      return { ok: false, reason: 'timeout', detail: 'This operation was aborted' }
    },
  })
  const detail = await participant.recover({ interruptedSessions: ['session-captain'] })
  assert.equal(calls, 1)
  assert.equal(detail.resumed, 0, 'a revision bump without a new resume requestId is not proof: ' + JSON.stringify(detail))
  assert.equal(detail.failedTeams.length, 1)
  assert.equal(detail.failedTeams[0].attempts[0].reason, 'timeout')
})
