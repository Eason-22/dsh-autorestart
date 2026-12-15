/**
 * PAUSE THE TEAM THAT HOLDS THE RESTART UP (2026-12-14, t40).
 *
 * THE SAME THREE RULES `disarmBlockingGoals` FOLLOWS, because it is the same
 * decision: only the blockers, only after the requesters have stopped, and once
 * per generation. Plus the one this feature needs on its own: a pause refreshes
 * the team record, so the boot recovery must still know the restart was what
 * stopped it.
 *
 * ESM only, Node builtins only.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { pauseBlockingTeams, selectTeamsToPause, TEAM_DIR_NAME } from '../lib/team-pause.js'
import { selectTeams } from '../lib/agent-teams-recovery.js'

const BOOT_AT = 1_800_000_000_000

/** A team record shaped like the host writes it. */
function team(overrides = {}) {
  return {
    id: 'alpha',
    captainSessionId: 'session-captain',
    halted: false,
    phase: null,
    runtimeControl: { status: 'running', revision: 7 },
    tasks: [{ id: 't1', status: 'in_progress' }],
    ...overrides,
  }
}

/** A fake host that records the pause requests. */
function fakeHost({ status = 200, body = '{"ok":true}' } = {}) {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init.method, body: JSON.parse(init.body) })
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => body,
    }
  }
  return { calls, fetchImpl }
}

/** A workspace holding one team. */
function workspaceWith(t, records) {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ar-t40-'))
  t.after(() => {
    try {
      fs.rmSync(ws, { recursive: true, force: true })
    } catch {}
  })
  for (const record of records) {
    const dir = path.join(ws, TEAM_DIR_NAME, String(record.id))
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'team.json'), JSON.stringify(record), 'utf8')
  }
  return ws
}

// ---------------------------------------------------------------------------
// ① A BLOCKING TEAM IS PAUSED, EXACTLY ONCE, WITH ITS OWN ID
// ---------------------------------------------------------------------------

test('① a blocking team is paused once, and the body names it', async (t) => {
  const ws = workspaceWith(t, [team()])
  const host = fakeHost()

  const result = await pauseBlockingTeams({
    dirs: [ws],
    blockingSessionIds: ['session-captain'],
    generation: 11,
    pausedForCycle: new Map(),
    origin: 'http://127.0.0.1:5357',
    fetchImpl: host.fetchImpl,
  })

  assert.equal(result.paused.length, 1, JSON.stringify(result))
  assert.equal(result.paused[0].teamId, 'alpha')
  assert.equal(host.calls.length, 1, 'one POST')
  assert.match(host.calls[0].url, /\/plugins\/dsh-agent-teams\/pause$/)
  assert.equal(host.calls[0].method, 'POST')
  assert.equal(host.calls[0].body.teamId, 'alpha')
  assert.equal(host.calls[0].body.expectedRevision, 7, 'the revision the record carries')
})

// ---------------------------------------------------------------------------
// ② / ③ STAGED AND HALTED ARE NEVER CALLED (the route would answer 409)
// ---------------------------------------------------------------------------

test('② a staged plan is not paused', async (t) => {
  const ws = workspaceWith(t, [team({ phase: 'staged' })])
  const host = fakeHost()
  const result = await pauseBlockingTeams({
    dirs: [ws],
    blockingSessionIds: ['session-captain'],
    generation: 11,
    origin: 'http://127.0.0.1:1',
    fetchImpl: host.fetchImpl,
  })
  assert.equal(host.calls.length, 0, 'nothing was sent')
  assert.equal(result.skipped[0].reason, 'staged')
})

test('③ a halted team is not paused', async (t) => {
  const ws = workspaceWith(t, [team({ halted: true })])
  const host = fakeHost()
  const result = await pauseBlockingTeams({
    dirs: [ws],
    blockingSessionIds: ['session-captain'],
    generation: 11,
    origin: 'http://127.0.0.1:1',
    fetchImpl: host.fetchImpl,
  })
  assert.equal(host.calls.length, 0)
  assert.equal(result.skipped[0].reason, 'halted')
})

// ---------------------------------------------------------------------------
// ④ THE THREE-SECOND TICK DOES NOT POST AGAIN
// ---------------------------------------------------------------------------

test('④ five passes pause once', async (t) => {
  const ws = workspaceWith(t, [team()])
  const host = fakeHost()
  const pausedForCycle = new Map()

  for (let round = 0; round < 5; round += 1) {
    await pauseBlockingTeams({
      dirs: [ws],
      blockingSessionIds: ['session-captain'],
      generation: 11,
      pausedForCycle,
      origin: 'http://127.0.0.1:5357',
      fetchImpl: host.fetchImpl,
    })
  }

  assert.equal(host.calls.length, 1, `one POST for the whole cycle: ${host.calls.length}`)
})

// ---------------------------------------------------------------------------
// ⑤ A TEAM THAT IS NOT HOLDING ANYTHING UP IS LEFT ALONE
// ---------------------------------------------------------------------------

test('⑤ a team whose captain is idle is not paused', async (t) => {
  const ws = workspaceWith(t, [team()])
  const host = fakeHost()
  const result = await pauseBlockingTeams({
    dirs: [ws],
    blockingSessionIds: ['session-somebody-else'],
    generation: 11,
    origin: 'http://127.0.0.1:1',
    fetchImpl: host.fetchImpl,
  })
  assert.equal(host.calls.length, 0)
  assert.equal(result.skipped[0].reason, 'not-blocking')
})

test('⑤ a team with everything finished is not paused', () => {
  const { chosen, skipped } = selectTeamsToPause({
    teams: [team({ tasks: [{ id: 't1', status: 'completed' }] })],
    blockingSessionIds: ['session-captain'],
  })
  assert.equal(chosen.length, 0)
  assert.equal(skipped[0].reason, 'settled')
})

// ---------------------------------------------------------------------------
// ⑥ A FAILED PAUSE IS RECORDED AND DOES NOT THROW
// ---------------------------------------------------------------------------

test('⑥ a 409 is recorded with the reason and the host\'s own words', async (t) => {
  const ws = workspaceWith(t, [team()])
  const host = fakeHost({ status: 409, body: '{"error":"team is staged"}' })

  const result = await pauseBlockingTeams({
    dirs: [ws],
    blockingSessionIds: ['session-captain'],
    generation: 11,
    origin: 'http://127.0.0.1:5357',
    fetchImpl: host.fetchImpl,
  })

  assert.equal(result.failed.length, 1, 'recorded, not thrown')
  assert.equal(result.failed[0].reason, 'http-409')
  assert.match(result.failed[0].detail, /staged/, 'the host sentence is kept')
  assert.equal(result.failed[0].door, 'http')
})

test('⑥ a host that throws is recorded, not raised', async (t) => {
  const ws = workspaceWith(t, [team()])
  const result = await pauseBlockingTeams({
    dirs: [ws],
    blockingSessionIds: ['session-captain'],
    generation: 11,
    origin: 'http://127.0.0.1:5357',
    fetchImpl: async () => {
      throw new Error('ECONNREFUSED 127.0.0.1:5357')
    },
  })
  assert.equal(result.failed.length, 1)
  assert.equal(result.failed[0].reason, 'pause-threw')
  assert.match(result.failed[0].detail, /ECONNREFUSED/)
})

// ---------------------------------------------------------------------------
// ⑦ A PAUSED TEAM COMES BACK: THE RECORD OUTRANKS THE CLOCK
// ---------------------------------------------------------------------------

test('⑦ a team this restart paused is a candidate even though its record is newer', () => {
  // THE TRAP: pausing writes the record, so `updatedAt` is AFTER the boot that
  // paused it — and the time rule would say "not interrupted".
  const paused = {
    teamId: 'alpha',
    captainSessionId: 'session-captain',
    halted: false,
    phase: null,
    status: 'running',
    unfinished: 2,
    updatedAt: BOOT_AT + 5_000,
  }

  const without = selectTeams({
    teams: [paused],
    mode: 'interrupted-only',
    interruptedSessions: ['session-captain'],
    bootAt: BOOT_AT,
  })
  assert.equal(without.chosen.length, 0, 'the clock alone says "not interrupted"')

  const withRecord = selectTeams({
    teams: [paused],
    mode: 'interrupted-only',
    interruptedSessions: ['session-captain'],
    bootAt: BOOT_AT,
    pausedTeamIds: ['alpha'],
  })
  assert.deepEqual(withRecord.chosen.map((entry) => entry.teamId), ['alpha'], 'the record says "we paused it"')
})
