/**
 * THE TEAM RETURN WAITS, BOUNDED, FOR THE CAPTAIN TO COME ONLINE (team-return fix).
 *
 * THE FIELD FAILURE. The boot recovery revives the captain conversation
 * asynchronously. When the agent-teams participant ran first, `ctx.agents.get`
 * answered empty for a captain that was about to come back; the participant
 * recorded `failedTeams: [{reason: 'captain-not-live'}]` once and continued —
 * the team stayed paused for ever.
 *
 * WHAT THIS FILE PINS:
 *   ① a captain that comes online on a later poll is resumed — exactly once,
 *     through the existing resumeOne path (here the HTTP door);
 *   ② a captain that never comes online fails only at the bound, with the wait
 *     timeout in the detail, never throws and never sends a resume;
 *   ③ the defaults are 30 s total / 500 ms poll, and sleep/now are injectable;
 *   ④ only selection.chosen teams are waited for: halted / staged / settled /
 *     user-paused / not-interrupted teams are never queried or touched;
 *   ⑤ waits overlap: a live captain's team resumes while a dead captain's team
 *     is still inside its bounded wait.
 *
 * ESM only, Node builtins only. Fixtures live in temporary directories removed
 * with the test.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  CAPTAIN_POLL_MS,
  CAPTAIN_WAIT_MS,
  createAgentTeamsParticipant,
  TEAM_DIR_NAME,
} from '../lib/agent-teams-recovery.js'

function tempWorkspace(t, label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-ar-team-return-${label}-`))
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {}
  })
  return dir
}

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

/** A fake timer: records every sleep, advances the injected clock. */
function fakeClock() {
  const state = {
    clock: 0,
    sleeps: [],
    async sleep(ms) {
      state.sleeps.push(ms)
      state.clock += ms
    },
    now: () => state.clock,
  }
  return state
}

// ---------------------------------------------------------------------------
// ③ DEFAULTS
// ---------------------------------------------------------------------------

test('③ the defaults are a 30 s bounded wait polled every 500 ms', () => {
  assert.equal(CAPTAIN_WAIT_MS, 30000)
  assert.equal(CAPTAIN_POLL_MS, 500)
})

// ---------------------------------------------------------------------------
// ① A LATE CAPTAIN IS RESUMED ONCE
// ---------------------------------------------------------------------------

test('① a captain that comes online after two polls is resumed exactly once through the existing path', async (t) => {
  const ws = tempWorkspace(t, 'late')
  writeTeam(ws, 'alpha', { captainSessionId: 'session-late', runtimeControl: { status: 'running' } })
  const clock = fakeClock()
  const resumeCalls = []
  let lookups = 0
  const participant = createAgentTeamsParticipant({
    ctx: {
      agents: {
        // The captain appears after the 2nd post-sleep poll (3rd lookup overall).
        get: (id) => {
          if (id !== 'session-late') return undefined
          lookups += 1
          return lookups >= 3 ? { id } : undefined
        },
      },
    },
    log: recorder(),
    mode: 'always',
    workspaceDirs: [ws],
    // No captainWaitMs / captainPollMs override: the production defaults apply,
    // with only sleep/now injected so the test runs instantly.
    sleep: clock.sleep,
    now: clock.now,
    resumeViaHttp: async (input) => {
      resumeCalls.push(input)
      return { ok: true, via: 'http' }
    },
  })

  const detail = await participant.recover({ interruptedSessions: ['session-late'] })

  assert.equal(lookups, 3, 'checked once immediately, then once after each of two 500 ms polls')
  assert.deepEqual(clock.sleeps, [CAPTAIN_POLL_MS, CAPTAIN_POLL_MS], 'the production 500 ms poll interval was used')
  assert.equal(resumeCalls.length, 1, 'the resume was sent EXACTLY once, after the captain came online')
  assert.equal(resumeCalls[0].team.teamId, 'alpha')
  assert.equal(detail.resumed, 1)
  assert.deepEqual(detail.resumedTeams, [{ teamId: 'alpha', via: 'http' }])
  assert.deepEqual(detail.failedTeams, [], 'no captain-not-live failure once the captain is live')
})

// ---------------------------------------------------------------------------
// ② A CAPTAIN THAT NEVER COMES ONLINE FAILS AT THE BOUND
// ---------------------------------------------------------------------------

test('② a captain that never comes online uses the full default 30 s / 500 ms bound, then fails with the timeout in detail', async (t) => {
  const ws = tempWorkspace(t, 'never-default')
  writeTeam(ws, 'alpha', { captainSessionId: 'session-gone', runtimeControl: { status: 'running' } })
  const clock = fakeClock()
  const resumeCalls = []
  let lookups = 0
  const participant = createAgentTeamsParticipant({
    ctx: { agents: { get: (id) => { lookups += 1; return undefined } } },
    log: recorder(),
    mode: 'always',
    workspaceDirs: [ws],
    sleep: clock.sleep,
    now: clock.now,
    resumeViaHttp: async (input) => {
      resumeCalls.push(input)
      return { ok: true }
    },
  })

  const detail = await participant.recover({ interruptedSessions: ['session-gone'] })

  assert.equal(clock.sleeps.length, 60, '60 polls of 500 ms = the default 30 s bound')
  assert.ok(clock.sleeps.every((ms) => ms === CAPTAIN_POLL_MS))
  assert.equal(clock.clock, CAPTAIN_WAIT_MS, 'waited exactly to the 30 s bound, not more')
  assert.equal(lookups, 61, 'one initial check + one after every poll')
  assert.equal(resumeCalls.length, 0, 'a team whose captain never came online is never sent a resume')
  assert.equal(detail.resumed, 0)
  assert.equal(detail.failedTeams.length, 1)
  const failed = detail.failedTeams[0]
  assert.equal(failed.teamId, 'alpha')
  assert.equal(failed.reason, 'captain-not-live')
  assert.match(failed.detail, /等待超时/, 'the failure records that the bounded wait timed out')
  assert.match(failed.detail, /timed out/, 'in plain words too')
  assert.match(failed.detail, /30000ms/, 'and names the bound it waited')
  assert.equal(failed.waitedMs, CAPTAIN_WAIT_MS)
  assert.equal(failed.checks, 61)
})

test('② an injected wait/poll is honoured, and a frozen clock cannot make the wait spin for ever', async (t) => {
  const ws = tempWorkspace(t, 'never-custom')
  writeTeam(ws, 'alpha', { captainSessionId: 'session-gone', runtimeControl: { status: 'running' } })
  const sleeps = []
  let lookups = 0
  const participant = createAgentTeamsParticipant({
    ctx: { agents: { get: () => { lookups += 1; return undefined } } },
    log: recorder(),
    mode: 'always',
    workspaceDirs: [ws],
    captainWaitMs: 1200,
    captainPollMs: 300,
    now: () => 0, // frozen clock: the round bound must still end the loop
    sleep: async (ms) => { sleeps.push(ms) },
    resumeViaHttp: async () => {
      throw new Error('must not be called')
    },
  })

  const detail = await participant.recover({ interruptedSessions: ['session-gone'] })

  assert.deepEqual(sleeps, [300, 300, 300, 300], 'ceil(1200 / 300) = 4 bounded rounds')
  assert.equal(lookups, 5)
  assert.equal(detail.resumed, 0)
  assert.equal(detail.failedTeams.length, 1)
  assert.equal(detail.failedTeams[0].reason, 'captain-not-live')
  assert.match(detail.failedTeams[0].detail, /等待超时/)
  assert.match(detail.failedTeams[0].detail, /1200ms/)
})

test('② a zero wait fails at once without sleeping or resuming', async (t) => {
  const ws = tempWorkspace(t, 'zero-wait')
  writeTeam(ws, 'alpha', { captainSessionId: 'session-gone', runtimeControl: { status: 'running' } })
  const sleeps = []
  let resumeCalls = 0
  const participant = createAgentTeamsParticipant({
    ctx: { agents: { get: () => undefined } },
    log: recorder(),
    mode: 'always',
    workspaceDirs: [ws],
    captainWaitMs: 0,
    captainPollMs: 300,
    sleep: async (ms) => { sleeps.push(ms) },
    resumeViaHttp: async () => {
      resumeCalls += 1
      return { ok: true }
    },
  })
  const detail = await participant.recover({ interruptedSessions: ['session-gone'] })
  assert.deepEqual(sleeps, [])
  assert.equal(resumeCalls, 0)
  assert.equal(detail.failedTeams[0].reason, 'captain-not-live')
  assert.match(detail.failedTeams[0].detail, /等待超时/)
})

test('② a sleep that throws does not make recover reject: the team is reported as captain-not-live', async (t) => {
  const ws = tempWorkspace(t, 'sleep-throws')
  writeTeam(ws, 'alpha', { captainSessionId: 'session-gone', runtimeControl: { status: 'running' } })
  const participant = createAgentTeamsParticipant({
    ctx: { agents: { get: () => undefined } },
    log: recorder(),
    mode: 'always',
    workspaceDirs: [ws],
    captainWaitMs: 1000,
    captainPollMs: 100,
    sleep: async () => {
      throw new Error('the timer service exploded')
    },
    resumeViaHttp: async () => {
      throw new Error('must not be called')
    },
  })
  const detail = await participant.recover({ interruptedSessions: ['session-gone'] })
  assert.equal(detail.resumed, 0)
  assert.equal(detail.failedTeams.length, 1)
  assert.equal(detail.failedTeams[0].reason, 'captain-not-live')
  assert.match(detail.failedTeams[0].detail, /等待超时/)
})

// ---------------------------------------------------------------------------
// ④ ONLY selection.chosen TEAMS ARE WAITED FOR
// ---------------------------------------------------------------------------

test('④ halted / staged / settled / user-paused / not-interrupted teams are never queried or waited for', async (t) => {
  const ws = tempWorkspace(t, 'non-candidates')
  const BOOT_AT = 1_800_000_000_000
  const BEFORE = BOOT_AT - 60_000
  const AFTER = BOOT_AT + 60_000
  writeTeam(ws, 'chosen', { captainSessionId: 'session-chosen', runtimeControl: { status: 'running', updatedAt: BEFORE } })
  writeTeam(ws, 'halted', { halted: true, captainSessionId: 'session-halted', runtimeControl: { status: 'paused', updatedAt: BEFORE } })
  writeTeam(ws, 'staged', { phase: 'staged', captainSessionId: 'session-staged', runtimeControl: { status: 'paused', updatedAt: BEFORE } })
  writeTeam(ws, 'settled', {
    captainSessionId: 'session-settled',
    runtimeControl: { status: 'running', updatedAt: BEFORE },
    tasks: [{ id: 't1', status: 'completed' }, { id: 't2', status: 'failed' }],
  })
  writeTeam(ws, 'user-paused', { captainSessionId: 'session-userpaused', runtimeControl: { status: 'paused', updatedAt: BEFORE } })
  writeTeam(ws, 'not-interrupted', { captainSessionId: 'session-other', runtimeControl: { status: 'running', updatedAt: BEFORE } })
  writeTeam(ws, 'touched-after-boot', { captainSessionId: 'session-touched', runtimeControl: { status: 'running', updatedAt: AFTER } })

  const queried = []
  const sleeps = []
  const resumeCalls = []
  const participant = createAgentTeamsParticipant({
    ctx: {
      agents: {
        get: (id) => {
          queried.push(id)
          return id === 'session-chosen' ? { id } : undefined
        },
      },
    },
    log: recorder(),
    mode: 'interrupted-only',
    bootAt: () => BOOT_AT,
    pausedTeams: () => [],
    workspaceDirs: [ws],
    captainWaitMs: 5000,
    captainPollMs: 100,
    now: () => 0,
    sleep: async (ms) => { sleeps.push(ms) },
    resumeViaHttp: async (input) => {
      resumeCalls.push(input)
      return { ok: true, via: 'http' }
    },
  })

  const detail = await participant.recover({ interruptedSessions: ['session-chosen'] })

  assert.deepEqual(queried, ['session-chosen'], 'ONLY the chosen team\'s captain is looked up')
  assert.deepEqual(sleeps, [], 'no waiting at all when the only chosen captain is already live')
  assert.equal(resumeCalls.length, 1)
  assert.equal(resumeCalls[0].team.teamId, 'chosen')
  assert.equal(detail.teamsConsidered, 7)
  assert.equal(detail.excludedHalted, 1)
  assert.equal(detail.excludedStaged, 1)
  assert.equal(detail.resumed, 1)
  assert.deepEqual(detail.resumedTeams, [{ teamId: 'chosen', via: 'http' }])
  assert.deepEqual(detail.failedTeams, [], 'no non-candidate team entered the wait or the failure list')
  const reasons = detail.skippedTeams.map((entry) => `${entry.teamId}:${entry.reason}`).sort()
  assert.deepEqual(reasons, [
    'halted:halted',
    'not-interrupted:not-interrupted',
    'settled:settled',
    'staged:staged',
    'touched-after-boot:not-interrupted',
    'user-paused:paused-by-user',
  ])
})

// ---------------------------------------------------------------------------
// ⑤ WAITS OVERLAP
// ---------------------------------------------------------------------------

test('⑤ a live captain resumes while a dead captain is still being waited for (waits do not serialize)', async (t) => {
  const ws = tempWorkspace(t, 'overlap')
  writeTeam(ws, 'alpha', { captainSessionId: 'session-dead', runtimeControl: { status: 'running' } })
  writeTeam(ws, 'beta', { captainSessionId: 'session-live', runtimeControl: { status: 'running' } })
  const events = []
  let clock = 0
  const participant = createAgentTeamsParticipant({
    ctx: { agents: { get: (id) => (id === 'session-live' ? { id } : undefined) } },
    log: recorder(),
    mode: 'always',
    workspaceDirs: [ws],
    captainWaitMs: 1000,
    captainPollMs: 100,
    now: () => clock,
    sleep: async (ms) => {
      events.push('sleep')
      clock += ms
    },
    resumeViaHttp: async (input) => {
      events.push(`resume:${input.team.teamId}`)
      return { ok: true, via: 'http' }
    },
  })

  const detail = await participant.recover({ interruptedSessions: ['session-dead', 'session-live'] })

  const betaResumeAt = events.indexOf('resume:beta')
  const lastSleepAt = events.lastIndexOf('sleep')
  assert.ok(betaResumeAt >= 0, 'beta\'s captain is live and beta is resumed')
  assert.ok(betaResumeAt < lastSleepAt, `beta resumed before alpha finished waiting: ${JSON.stringify(events)}`)
  assert.equal(events.filter((event) => event === 'resume:beta').length, 1)
  assert.equal(events.filter((event) => event === 'resume:alpha').length, 0, 'alpha is never resumed: its captain never came online')
  assert.equal(events.filter((event) => event === 'sleep').length, 10, 'alpha still waits its full 10 x 100 ms bound')
  assert.deepEqual(detail.resumedTeams, [{ teamId: 'beta', via: 'http' }])
  assert.equal(detail.failedTeams.length, 1)
  assert.equal(detail.failedTeams[0].teamId, 'alpha')
  assert.equal(detail.failedTeams[0].reason, 'captain-not-live')
})

test('⑤ two already-live captains are resumed one at a time (the existing one-door-at-a-time behaviour is kept)', async (t) => {
  const ws = tempWorkspace(t, 'serial-resumes')
  writeTeam(ws, 'alpha', { captainSessionId: 'session-a', runtimeControl: { status: 'running' } })
  writeTeam(ws, 'beta', { captainSessionId: 'session-b', runtimeControl: { status: 'running' } })
  const live = new Set(['session-a', 'session-b'])
  let active = 0
  let maxActive = 0
  const resumedIds = []
  const participant = createAgentTeamsParticipant({
    ctx: { agents: { get: (id) => (live.has(id) ? { id } : undefined) } },
    log: recorder(),
    mode: 'always',
    workspaceDirs: [ws],
    resumeViaHttp: async (input) => {
      active += 1
      maxActive = Math.max(maxActive, active)
      resumedIds.push(input.team.teamId)
      await new Promise((resolve) => setTimeout(resolve, 10))
      active -= 1
      return { ok: true, via: 'http' }
    },
  })

  const detail = await participant.recover({ interruptedSessions: ['session-a', 'session-b'] })

  assert.equal(maxActive, 1, 'the resume door is never called concurrently')
  assert.equal(resumedIds.length, 2, 'each team is resumed exactly once')
  assert.deepEqual(resumedIds.slice().sort(), ['alpha', 'beta'])
  assert.equal(detail.resumed, 2)
  assert.deepEqual(detail.failedTeams, [])
})
