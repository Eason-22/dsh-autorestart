/**
 * "DID THIS RESTART INTERRUPT IT?" (2026-12-14, t30).
 *
 * THE HOSTED FIELD READING, and it was the last piece:
 *
 *     teamsConsidered: 2, resumed: 0,
 *     skippedTeams: [{ reason: 'status-running' }, ...], failedTeams: []
 *
 * The scan root was right by then — it SAW both teams — and both were skipped
 * because their stored `runtimeControl.status` said `"running"`. That field is a
 * MISTAKE TO READ: AgentTeams computes "paused" at runtime (the owner is not this
 * process, the work is not finished) and never writes it back. So the feature
 * could never fire on a real machine.
 *
 * THE QUESTION IS ABOUT TIME AND WORK, NOT ABOUT A LABEL:
 *   unfinished work  AND  the record predates this boot  ⇒  interrupted.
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
  selectTeams,
  TEAM_DIR_NAME,
} from '../lib/agent-teams-recovery.js'

const BOOT_AT = 1_800_000_000_000
const BEFORE_BOOT = BOOT_AT - 60_000
const AFTER_BOOT = BOOT_AT + 60_000

/** One team, as the scanner describes it. */
function team(overrides = {}) {
  return {
    teamId: 'alpha',
    captainSessionId: 'session-captain',
    // THE FIELD SHAPE: the label says "running", the timestamps say "cut off".
    status: 'running',
    halted: false,
    phase: null,
    unfinished: 2,
    updatedAt: BEFORE_BOOT,
    ...overrides,
  }
}

// ---------------------------------------------------------------------------
// ① THE FIELD CASE: status "running" BUT CUT OFF ⇒ RESUMED
// ---------------------------------------------------------------------------

test('① a "running" team whose record predates this boot IS resumed', () => {
  const chosen = selectTeams({
    teams: [team()],
    mode: 'interrupted-only',
    interruptedSessions: ['session-captain'],
    bootAt: BOOT_AT,
  })

  assert.deepEqual(chosen.chosen.map((entry) => entry.teamId), ['alpha'], 'the label does not decide it; the time does')
  assert.equal(chosen.skipped.length, 0)
})

test('① the whole participant resumes it through the fake door', async (t) => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ar-t30-'))
  t.after(() => {
    try {
      fs.rmSync(ws, { recursive: true, force: true })
    } catch {}
  })
  const dir = path.join(ws, TEAM_DIR_NAME, 'alpha')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'team.json'), JSON.stringify({
    id: 'alpha',
    captainSessionId: 'session-captain',
    runtimeControl: { status: 'running', updatedAt: BEFORE_BOOT },
    tasks: [{ id: 't1', status: 'in_progress' }],
  }), 'utf8')

  const calls = []
  const participant = createAgentTeamsParticipant({
    ctx: { agents: { list: () => [{ id: 'session-captain', cwd: ws }], get: () => ({ id: 'session-captain' }) } },
    log: { info() {}, warn() {} },
    mode: 'interrupted-only',
    bootAt: () => BOOT_AT,
    resumeViaHttp: async (input) => {
      calls.push(input)
      return { ok: true }
    },
  })

  const detail = await participant.recover({ interruptedSessions: ['session-captain'], at: BOOT_AT })

  // THE HOST'S OWN cwd MAY HOLD A `.agent-teams` TOO (it does on the real
  // machine), so the totals are not pinned here — what matters is that THIS
  // team, whose label says "running" and whose record predates the boot, was
  // resumed.
  assert.ok(detail.teamsConsidered >= 1)
  assert.ok(
    detail.resumedTeams.some((entry) => entry.teamId === 'alpha'),
    `the hosted case resumes now: ${JSON.stringify({ skipped: detail.skippedTeams, resumed: detail.resumedTeams })}`,
  )
  assert.ok(calls.some((call) => call.team && call.team.teamId === 'alpha'), 'and it went through the door')
})

// ---------------------------------------------------------------------------
// ② WRITTEN AFTER THIS BOOT STARTED ⇒ NOT INTERRUPTED
// ---------------------------------------------------------------------------

test('② a team touched after this boot started is left alone, and the reason says so', () => {
  const chosen = selectTeams({
    teams: [team({ updatedAt: AFTER_BOOT })],
    mode: 'interrupted-only',
    interruptedSessions: ['session-captain'],
    bootAt: BOOT_AT,
  })
  assert.equal(chosen.chosen.length, 0)
  assert.equal(chosen.skipped[0].reason, 'not-interrupted', 'a readable reason, not "status-running"')
})

// ---------------------------------------------------------------------------
// ③ NOTHING LEFT TO DO ⇒ "settled"
// ---------------------------------------------------------------------------

test('③ a team with every task finished is skipped as settled', () => {
  const chosen = selectTeams({
    teams: [team({ unfinished: 0 })],
    mode: 'interrupted-only',
    interruptedSessions: ['session-captain'],
    bootAt: BOOT_AT,
  })
  assert.equal(chosen.chosen.length, 0)
  assert.equal(chosen.skipped[0].reason, 'settled')
})

// ---------------------------------------------------------------------------
// ④ halted / staged still win, whatever the timestamps say
// ---------------------------------------------------------------------------

test('④ halted and staged are skipped first, with their own reasons', () => {
  const chosen = selectTeams({
    teams: [team({ teamId: 'h', halted: true }), team({ teamId: 's', phase: 'staged' })],
    mode: 'always',
    interruptedSessions: ['session-captain'],
    bootAt: BOOT_AT,
  })
  assert.equal(chosen.chosen.length, 0)
  assert.deepEqual(chosen.skipped.map((entry) => entry.reason), ['halted', 'staged'])
  assert.equal(chosen.counts.excludedHalted, 1)
  assert.equal(chosen.counts.excludedStaged, 1)
})

// ---------------------------------------------------------------------------
// THE NUMBERS STILL ADD UP
// ---------------------------------------------------------------------------

test('the counts still partition the scan', () => {
  const chosen = selectTeams({
    teams: [
      team({ teamId: 'a' }),
      team({ teamId: 'b', updatedAt: AFTER_BOOT }),
      team({ teamId: 'c', unfinished: 0 }),
      team({ teamId: 'd', halted: true }),
      team({ teamId: 'e', phase: 'staged' }),
    ],
    mode: 'interrupted-only',
    interruptedSessions: ['session-captain'],
    bootAt: BOOT_AT,
  })
  const total = chosen.chosen.length + chosen.counts.excludedHalted + chosen.counts.excludedStaged + chosen.counts.excludedIdle + chosen.counts.excludedNotInterrupted
  assert.equal(total, chosen.counts.teamsConsidered, 'every team lands in exactly one bucket')
  assert.deepEqual(chosen.chosen.map((entry) => entry.teamId), ['a'])
})
