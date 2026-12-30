/**
 * THE LIFECYCLE OF ONE RESTART ROUND'S PAUSED TEAMS (2026-12-30, round scope).
 *
 * One confirmed pause belongs to ONE restart round:
 *   - the boot of that round gives its teams back, announces the recovery and
 *     then settles the ledger row (returnedAt / returnedBootId / returnedReason);
 *   - a second boot of the SAME generation reads the settled row and wakes /
 *     prompts / resumes nobody;
 *   - a previous generation's confirmed pause is NEVER woken by this round,
 *     and the ledger rows of other rounds are never touched by this round;
 *   - a new confirmed pause of the same team stamps a fresh row (no returned
 *     mark) and can be returned again by its own round;
 *   - a new boot with recovery switched off still settles its own round, while
 *     a hot reload (isNewBoot=false) never settles anything;
 *   - a round that ends without a restart (withdrawn, cancelled, dropped or
 *     superseded) immediately returns every team it paused through the
 *     authenticated AgentTeams resume route and settles its rows — success or
 *     failure — so no team is ever left paused for ever;
 *   - a restart that really ran (including the boot's own settlement of an
 *     executed/queued request) never triggers that abandoned-round return.
 *
 * Every test mounts the REAL plugin through apply(); the only injected thing is
 * runtime.hostPost (the authenticated poster) where an abandoned-round resume
 * must be observed. Fixture roots live under ~/.dsh-scratch/test-runs only and
 * the whole run root is removed when the file finishes.
 *
 * ESM only, Node builtins only.
 */

import './_market-isolation.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'

import { apply } from '../index.js'
import {
  createEmptyState,
  markIdle,
  markRunning,
  requestRestart,
} from '../lib/checkpoint.js'
import {
  PAUSE_STATES,
  markPausedTeamsReturned,
  readPauseLedger,
  stampPausedTeam,
} from '../lib/pause-ledger.js'
import { rememberTeamWorkspaces, TEAM_DIR_NAME } from '../lib/agent-teams-recovery.js'

const NOW = Date.now()
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const REQUESTER = 'session-requester'
const CAP_A = 'session-cap-alpha'
const CAP_B = 'session-cap-beta'
const CAP_PAINT = 'session-cap-painting'
const CAP_MINI = 'session-cap-mini-hr'
const CAP_OLD = 'session-cap-old-unreturned'
const GENERATION = 1266

const SCRATCH_ROOT = path.join(os.homedir(), '.dsh-scratch', 'test-runs', 'dsh-autorestart')
const RUN_ROOT = path.join(SCRATCH_ROOT, `team-captain-round-lifecycle-${process.pid}-${Date.now().toString(36)}`)
fs.mkdirSync(RUN_ROOT, { recursive: true })
after(() => {
  fs.rmSync(RUN_ROOT, { recursive: true, force: true })
  assert.equal(fs.existsSync(RUN_ROOT), false, 'the run root under ~/.dsh-scratch is removed as a whole')
})

function tempDir(t, label) {
  fs.mkdirSync(RUN_ROOT, { recursive: true })
  const dir = fs.mkdtempSync(path.join(RUN_ROOT, `${label}-`))
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })
  return dir
}

/** A state file of a pending restart at `generation`, with the captains' entries cleaned by idle. */
function seedState(t, label, { generation = GENERATION, attempt = 0 } = {}) {
  const dir = tempDir(t, label)
  const file = path.join(dir, 'state.json')
  const state = createEmptyState(NOW - 120_000)
  state.generation = generation - 1
  requestRestart(state, {
    reason: 'the user asked for this restart',
    bySessionId: REQUESTER,
    now: NOW - 50_000,
  })
  assert.equal(state.generation, generation, 'the request opened this generation')
  assert.equal(state.restart.generation, generation)
  if (attempt > 0) state.restart.attempt = attempt
  for (const [captain, teamId] of [[CAP_A, 'alpha'], [CAP_PAINT, 'painting'], [CAP_MINI, 'mini-hr'], [CAP_OLD, 'old-unreturned']]) {
    markRunning(state, { sessionId: captain, reason: 'turn', now: NOW - 45_000 })
    markIdle(state, captain, { now: NOW - 40_000 })
    assert.equal(state.sessions[captain], undefined, `${teamId}: the captain entry was cleaned by idle`)
  }
  fs.writeFileSync(file, JSON.stringify(state), 'utf8')
  return { dir, file }
}

function stampConfirmed(file, teamId, sessionId, { generation = GENERATION, at = NOW - 30_000 } = {}) {
  stampPausedTeam(file, teamId, { generation, at, status: PAUSE_STATES.PAUSED, sessionId })
}

/** Write paused team records in a workspace remembered by the state directory. */
function seedTeamWorkspace(t, stateDir, teams) {
  const ws = tempDir(t, 'workspace')
  for (const [teamId, captain] of Object.entries(teams)) {
    const teamDir = path.join(ws, TEAM_DIR_NAME, teamId)
    fs.mkdirSync(teamDir, { recursive: true })
    fs.writeFileSync(path.join(teamDir, 'team.json'), JSON.stringify({
      id: teamId,
      name: teamId,
      captainSessionId: captain,
      members: [],
      halted: false,
      phase: null,
      runtimeControl: { status: 'paused', revision: 7, updatedAt: NOW - 1_000 },
      tasks: [{ id: 't1', status: 'completed' }, { id: 't2', status: 'in_progress' }],
    }), 'utf8')
  }
  rememberTeamWorkspaces(path.join(stateDir, 'team-workspaces.json'), [ws])
  return ws
}

/** Flip a team's runtimeControl to running the way AgentTeams' own resume route does. */
function markTeamRunning(ws, teamId) {
  const teamFile = path.join(ws, TEAM_DIR_NAME, String(teamId), 'team.json')
  const team = JSON.parse(fs.readFileSync(teamFile, 'utf8'))
  team.runtimeControl = {
    ...team.runtimeControl,
    status: 'running',
    revision: Number(team.runtimeControl.revision) + 1,
    updatedAt: Date.now(),
  }
  fs.writeFileSync(teamFile, JSON.stringify(team), 'utf8')
}

/** Pretend a new host process boots from the state file the previous boot wrote. */
function nextBootFile(file) {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  raw.bootPid = Number.isFinite(Number(raw.bootPid)) ? Number(raw.bootPid) + 100_003 : 900_001
  fs.writeFileSync(file, JSON.stringify(raw), 'utf8')
}

/** Make the state file look like a HOT RELOAD of the current process (beginBoot => isNewBoot=false). */
function hotReloadFile(file) {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  raw.bootPid = process.pid
  fs.writeFileSync(file, JSON.stringify(raw), 'utf8')
}

const readRecord = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'last-recovery.json'), 'utf8'))

async function waitFor(what, predicate, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    let value
    try { value = predicate() } catch { value = undefined }
    if (value) return value
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${what}`)
    await sleep(30)
  }
}

/** Mount the real plugin through apply(); tool, route and timer registrations are captured. */
function mount(file, { resumeOnBoot = true, prompts = [], config = {}, hooks = {}, hostPost = null, initiallyLive = [] } = {}) {
  const timeouts = []
  const tools = []
  const routes = []
  // A captain becomes live once its continuation prompt was queued by the
  // boot recovery, so the participant's bounded wait sees it and attempts the
  // authenticated resume; a fixture that wants a captain up from the start
  // names it in initiallyLive.
  const online = new Set(initiallyLive.map((id) => String(id)))
  const services = {
    webServer: {
      register: (route) => {
        routes.push(route)
        return () => {}
      },
      tapIndex: () => () => {},
    },
  }
  const ctx = {
    logger: Object.assign(() => undefined, { info: () => {}, warn: () => {}, error: () => {} }),
    fiber: { state: 2 },
    agents: {
      list: () => [...online].map((id) => ({ id, status: 'idle' })),
      roots: () => [...online].map((id) => ({ id, status: 'idle' })),
      get: (id) => (online.has(String(id)) ? { id: String(id), status: 'idle' } : undefined),
    },
    goals: { get: () => undefined, resume: () => undefined, pause: () => undefined, block: () => undefined },
    sessionController: {
      resolveAgent: async (id) => ({
        agent: {
          id,
          status: 'idle',
          idle: true,
          followup: (message) => {
            prompts.push({ id: String(id), text: JSON.stringify(message) })
            if (typeof hooks.onFollowup === 'function') hooks.onFollowup({ id: String(id), message })
            online.add(String(id))
          },
        },
      }),
    },
    tools: {
      register: (definition) => {
        tools.push(definition)
        return () => {}
      },
      guard: () => () => {},
    },
    get: (name) => (name === 'webServer' ? services.webServer : undefined),
    on: () => () => {},
    effect: (fn) => {
      const d = fn()
      return () => {
        if (typeof d === 'function') d()
      }
    },
    interval: (fn, ms) => {
      timeouts.push({ fn, ms })
      return () => {}
    },
    timeout: (fn, ms) => {
      timeouts.push({ fn, ms })
      return () => {}
    },
    provide: () => undefined,
    emit: () => undefined,
  }
  const runtime = apply(ctx, {
    stateFile: file,
    recoveryDelayMs: 0,
    recoveryBatchDelayMs: 0,
    enabled: true,
    resumeOnBoot,
    maxSessions: 4,
    restartMode: 'command',
    restartCommand: 'echo restart',
    rollbackTimeoutMs: 1000,
    ...config,
  })
  // Assigned synchronously before any announcement microtask runs, so even the
  // recovery-disabled branch's immediate announcement uses this poster.
  if (typeof hostPost === 'function') runtime.hostPost = hostPost
  return { runtime, timeouts, prompts, tools, routes }
}

/** Fire the scheduled boot recovery pass and wait until its recovery + announcement have finished. */
async function runBoot(timeouts, dir, runtime) {
  const boot = timeouts.find((entry) => entry.ms === 0) ?? timeouts[0]
  assert.ok(boot, 'the boot pass is scheduled')
  boot.fn()
  return await waitFor('the boot recovery and announcement to finish', () => {
    if (!runtime.recovery || runtime.recovery.ran !== true) return null
    const record = readRecord(dir)
    return record && record.emitted === true ? record : null
  })
}

function fakeResponse() {
  return {
    statusCode: 0,
    headers: {},
    body: '',
    setHeader(name, value) {
      this.headers[name] = value
    },
    end(body) {
      this.body = String(body ?? '')
    },
  }
}

// ---------------------------------------------------------------------------
// ① REPLAY: OLD ROUND COMPLETED + CURRENT ROUND PAUSED -> ONLY CURRENT WAKES
// ---------------------------------------------------------------------------

test('replay: the old round (mini-HR, already returned) and an old unreturned row stay quiet; only this round (painting) is woken and settled', async (t) => {
  const { dir, file } = seedState(t, 'replay')
  const oldReturnedAt = NOW - 90_000
  stampConfirmed(file, 'mini-hr', CAP_MINI, { generation: 1265, at: NOW - 100_000 })
  stampConfirmed(file, 'old-unreturned', CAP_OLD, { generation: 1265, at: NOW - 99_000 })
  // mini-HR was already given back by its own round; old-unreturned was never settled.
  markPausedTeamsReturned(file, { generation: 1265, bootId: 'boot-1265', reason: 'boot-returned', teamIds: ['mini-hr'], now: oldReturnedAt })
  // The current round paused painting (its team record exists, so the
  // participant really attempts the return).
  stampConfirmed(file, 'painting', CAP_PAINT, { generation: 1266, at: NOW - 30_000 })
  seedTeamWorkspace(t, dir, { painting: CAP_PAINT })

  const prompts = []
  const posted = []
  const hostPost = async (routePath, body, options) => {
    posted.push({ routePath, body, options })
    return { ok: true }
  }
  const { runtime, timeouts } = mount(file, { prompts, hostPost })
  assert.equal(runtime.isNewBoot, true, 'the fixture boots as a new host process')
  const record = await runBoot(timeouts, dir, runtime)

  const candidates = runtime.state.bootWake.candidates
  assert.ok(candidates.includes(CAP_PAINT), `the current round captain is a candidate: ${JSON.stringify(candidates)}`)
  assert.ok(prompts.some((item) => item.id === CAP_PAINT), `the current round captain is woken: ${JSON.stringify(prompts.map((p) => p.id))}`)
  for (const id of [CAP_MINI, CAP_OLD]) {
    assert.ok(!candidates.includes(id), `${id} (old round) must NOT be a candidate: ${JSON.stringify(candidates)}`)
    assert.ok(!prompts.some((item) => item.id === id), `${id} (old round) must NOT be woken`)
    assert.ok(!record.results.some((item) => item && item.sessionId === id), `${id} (old round) must NOT have a recovery result`)
  }

  const teamCalled = Array.isArray(record.called) ? record.called.find((entry) => entry.name === 'agent-teams') : null
  assert.ok(teamCalled && teamCalled.detail, `the participant ran: ${JSON.stringify(record.called)}`)
  assert.deepEqual(teamCalled.detail.resumedTeams.map((item) => item.teamId), ['painting'], 'the participant returned the pinned round team exactly once')
  assert.equal(teamCalled.detail.resumed, 1)
  assert.equal(posted.length, 1, 'exactly one resume POST was made')
  assert.equal(posted[0].routePath, '/plugins/dsh-agent-teams/resume')
  assert.equal(posted[0].body.teamId, 'painting')
  assert.equal(posted[0].body.sessionId, CAP_PAINT)

  const ledger = readPauseLedger(file)
  assert.equal(typeof ledger.painting.returnedAt, 'number', `this round is settled on the ledger: ${JSON.stringify(ledger.painting)}`)
  assert.equal(ledger.painting.returnedBootId, runtime.state.bootId, 'returnedBootId names this boot')
  assert.equal(ledger.painting.returnedReason, 'boot-returned')
  assert.equal(ledger['mini-hr'].returnedAt, oldReturnedAt, 'the old completed row is untouched')
  assert.equal(ledger['mini-hr'].returnedBootId, 'boot-1265', 'the old returning boot stays recorded')
  assert.equal(ledger['mini-hr'].returnedReason, 'boot-returned')
  assert.equal(ledger['old-unreturned'].returnedAt, undefined, 'an old unreturned row is not settled by this round')
  // A real boot return is NEVER the abandoned-round return.
  assert.ok(posted.every((item) => !String(item.body && item.body.reason || '').includes('cycle-abandoned')),
    `the boot return did not call the abandoned-round hook: ${JSON.stringify(posted)}`)
  assert.equal(ledger.painting.returnedReason.startsWith('cycle-abandoned'), false)
})

// ---------------------------------------------------------------------------
// ② SAME GENERATION, SECOND BOOT: ZERO WAKE, ZERO RECOVERY, ZERO RESUME
// ---------------------------------------------------------------------------

test('same generation second boot: after the first boot settled the round, the next boot wakes nobody, prompts nobody, resumes nobody and has no recovery result', async (t) => {
  const { dir, file } = seedState(t, 'second-boot')
  stampConfirmed(file, 'alpha', CAP_A, { generation: 1266, at: NOW - 30_000 })
  seedTeamWorkspace(t, dir, { alpha: CAP_A })
  const posted = []
  const hostPost = async (routePath, body, options) => {
    posted.push({ routePath, body, options })
    return { ok: true }
  }

  const prompts = []
  const first = mount(file, { prompts, hostPost })
  assert.equal(first.runtime.isNewBoot, true)
  const record1 = await runBoot(first.timeouts, dir, first.runtime)
  const firstTeam = Array.isArray(record1.called) ? record1.called.find((entry) => entry.name === 'agent-teams') : null
  assert.ok(firstTeam && firstTeam.detail, 'the first boot ran the participant')
  assert.deepEqual(firstTeam.detail.resumedTeams.map((item) => item.teamId), ['alpha'], 'the first boot returned the team once')
  assert.equal(posted.length, 1, 'one resume POST on the first boot')
  const ledgerAfterFirst = readPauseLedger(file)
  assert.equal(typeof ledgerAfterFirst.alpha.returnedAt, 'number')
  assert.equal(ledgerAfterFirst.alpha.returnedReason, 'boot-returned')
  assert.ok(prompts.some((item) => item.id === CAP_A), 'the first boot woke the captain while the round was open')
  const returnedAt = ledgerAfterFirst.alpha.returnedAt

  nextBootFile(file)
  const prompts2 = []
  const secondStart = Date.now()
  const second = mount(file, { prompts: prompts2, hostPost })
  assert.equal(second.runtime.isNewBoot, true)
  const boot2 = second.timeouts.find((entry) => entry.ms === 0) ?? second.timeouts[0]
  assert.ok(boot2, 'the second boot pass is scheduled')
  boot2.fn()
  const record2 = await waitFor('the second boot to settle', () => {
    if (!second.runtime.recovery || second.runtime.recovery.ran !== true) return null
    const value = readRecord(dir)
    return value.at >= secondStart && value.emitted === true ? value : null
  })

  const candidates2 = second.runtime.state.bootWake ? second.runtime.state.bootWake.candidates : []
  assert.ok(!candidates2.includes(CAP_A), `same-generation second boot: no candidate: ${JSON.stringify(candidates2)}`)
  assert.ok(!prompts2.some((item) => item.id === CAP_A), `same-generation second boot: no prompt: ${JSON.stringify(prompts2.map((p) => p.id))}`)
  assert.ok(!record2.results.some((item) => item && item.sessionId === CAP_A), `same-generation second boot: no recovery result: ${JSON.stringify(record2.results)}`)
  const teamCalled = Array.isArray(record2.called) ? record2.called.find((entry) => entry.name === 'agent-teams') : null
  if (teamCalled && teamCalled.detail) {
    assert.equal(teamCalled.detail.resumed ?? 0, 0, `the participant resumed no team on the second boot: ${JSON.stringify(teamCalled.detail)}`)
  }
  assert.equal(posted.length, 1, `no team resume POST on the same-generation second boot: ${JSON.stringify(posted)}`)
  const ledgerAfterSecond = readPauseLedger(file)
  assert.equal(ledgerAfterSecond.alpha.returnedAt, returnedAt, 'returnedAt is idempotent across boots')
  assert.equal(ledgerAfterSecond.alpha.returnedReason, 'boot-returned')
})

// ---------------------------------------------------------------------------
// ③ A NEW PAUSE OF THE SAME TEAM CLEARS THE MARKS AND CAN BE RETURNED AGAIN
// ---------------------------------------------------------------------------

test('a new confirmed pause of the same team clears returnedAt and is returned again by its own round', async (t) => {
  const { dir, file } = seedState(t, 'new-pause')
  stampConfirmed(file, 'alpha', CAP_A, { generation: 1266, at: NOW - 30_000 })
  seedTeamWorkspace(t, dir, { alpha: CAP_A })
  const posted = []
  const hostPost = async (routePath, body, options) => {
    posted.push({ routePath, body, options })
    return { ok: true }
  }

  const first = mount(file, { prompts: [], hostPost })
  const firstRecord = await runBoot(first.timeouts, dir, first.runtime)
  const firstTeam = Array.isArray(firstRecord.called) ? firstRecord.called.find((entry) => entry.name === 'agent-teams') : null
  assert.deepEqual(firstTeam.detail.resumedTeams.map((item) => item.teamId), ['alpha'], 'the first round returned alpha once')
  assert.equal(posted.length, 1)
  const firstLedger = readPauseLedger(file)
  assert.equal(typeof firstLedger.alpha.returnedAt, 'number')
  const firstReturnedAt = firstLedger.alpha.returnedAt
  const firstBootId = first.runtime.state.bootId

  // A new round starts, and the same team is confirmed-paused again: a fresh row.
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  requestRestart(raw, { reason: 'a second restart', bySessionId: REQUESTER, now: Date.now() })
  assert.equal(raw.generation, 1267, 'the next request opened generation 1267')
  raw.sessions = {}
  fs.writeFileSync(file, JSON.stringify(raw), 'utf8')
  stampConfirmed(file, 'alpha', CAP_A, { generation: 1267, at: Date.now() - 1_000 })
  assert.equal(readPauseLedger(file).alpha.returnedAt, undefined, 'a new PAUSED stamp starts without the returned marks')
  nextBootFile(file)

  const prompts2 = []
  const second = mount(file, { prompts: prompts2, hostPost })
  assert.equal(second.runtime.isNewBoot, true)
  const record2 = await runBoot(second.timeouts, dir, second.runtime)
  assert.ok(second.runtime.state.bootWake.candidates.includes(CAP_A),
    `the new pause wakes the captain again: ${JSON.stringify(second.runtime.state.bootWake)}`)
  assert.ok(prompts2.some((item) => item.id === CAP_A), 'the captain receives a continuation prompt for the new round')
  assert.ok(record2.results.some((item) => item && item.sessionId === CAP_A), 'the new round has its own recovery result')
  const secondTeam = Array.isArray(record2.called) ? record2.called.find((entry) => entry.name === 'agent-teams') : null
  assert.deepEqual(secondTeam.detail.resumedTeams.map((item) => item.teamId), ['alpha'], 'the new round returned alpha again')
  assert.equal(posted.length, 2, 'a second resume POST for the new round')
  const ledger2 = readPauseLedger(file)
  assert.equal(typeof ledger2.alpha.returnedAt, 'number', 'the new round returned the team again')
  assert.ok(ledger2.alpha.returnedAt > firstReturnedAt, 'the new returnedAt is newer than the old one')
  assert.equal(ledger2.alpha.returnedBootId, second.runtime.state.bootId, 'returnedBootId is the new boot')
  assert.notEqual(ledger2.alpha.returnedBootId, firstBootId)
  assert.equal(ledger2.alpha.generation, 1267)
  assert.equal(ledger2.alpha.returnedReason, 'boot-returned')
})

// ---------------------------------------------------------------------------
// ④ resumeOnBoot=false SETTLES ON A NEW BOOT; A HOT RELOAD NEVER SETTLES
// ---------------------------------------------------------------------------

test('a new boot with resumeOnBoot=false settles this round as recovery-disabled; reopening the same round (even with recovery on) wakes and recovers nobody', async (t) => {
  const { dir, file } = seedState(t, 'disabled')
  stampConfirmed(file, 'alpha', CAP_A, { generation: 1266, at: NOW - 30_000 })
  const ws = seedTeamWorkspace(t, dir, { alpha: CAP_A })
  const posted = []
  const hostPost = async (routePath, body, options) => {
    posted.push({ routePath, body, options })
    if (routePath === '/plugins/dsh-agent-teams/resume' && body && body.teamId) markTeamRunning(ws, body.teamId)
    return { ok: true }
  }

  const prompts = []
  const disabled = mount(file, { resumeOnBoot: false, prompts, hostPost, initiallyLive: [CAP_A] })
  assert.equal(disabled.runtime.isNewBoot, true)
  assert.equal(disabled.runtime.recovery.ran, false, 'no recovery pass ran with the switch off')

  // THE ANNOUNCEMENT HAPPENS FIRST (t15/F1): the built-in participant reads the
  // still-open ledger, resumes the team through the authenticated route, and
  // only AFTER the announcement does `.finally` settle the round.
  const disabledRecord = await waitFor('the disabled boot announcement', () => {
    const value = readRecord(dir)
    return value.emitted === true ? value : null
  })
  const disabledTeam = Array.isArray(disabledRecord.called) ? disabledRecord.called.find((entry) => entry.name === 'agent-teams') : null
  assert.ok(disabledTeam && disabledTeam.detail, `the disabled boot ran the participant: ${JSON.stringify(disabledRecord.called)}`)
  assert.ok((disabledTeam.detail.pausedTeamsConsidered ?? []).includes('alpha'),
    `the participant saw the open paused team before settlement: ${JSON.stringify(disabledTeam.detail.pausedTeamsConsidered)}`)
  assert.equal(disabledTeam.detail.resumed, 1, `the team was really returned once: ${JSON.stringify(disabledTeam.detail.resumedTeams)}`)
  assert.deepEqual(disabledTeam.detail.resumedTeams.map((item) => item.teamId), ['alpha'])
  assert.deepEqual(disabledTeam.detail.failedTeams, [])
  assert.equal(posted.length, 1, `one resume POST for the disabled new boot: ${JSON.stringify(posted)}`)
  assert.equal(posted[0].routePath, '/plugins/dsh-agent-teams/resume')
  assert.deepEqual({ sessionId: posted[0].body.sessionId, teamId: posted[0].body.teamId }, { sessionId: CAP_A, teamId: 'alpha' })
  const teamAfter = JSON.parse(fs.readFileSync(path.join(ws, TEAM_DIR_NAME, 'alpha', 'team.json'), 'utf8'))
  assert.equal(teamAfter.runtimeControl.status, 'running', 'the team record is back to running')
  assert.equal(teamAfter.runtimeControl.revision, 8, 'the resume bumped the revision exactly once')

  const ledger = await waitFor('the disabled round to settle after the announcement', () => {
    const row = readPauseLedger(file).alpha
    return typeof row.returnedAt === 'number' ? row : null
  })
  assert.equal(ledger.returnedBootId, disabled.runtime.state.bootId)
  assert.equal(ledger.returnedReason, 'recovery-disabled')
  assert.equal(disabled.runtime.bootRoundGeneration, null, 'the pin is cleared after the announcement settles the round')
  const settledAt = ledger.returnedAt

  // The same generation boots again, this time with recovery switched ON:
  // the settled row wakes nobody and sends no resume again.
  nextBootFile(file)
  const prompts2 = []
  const second = mount(file, { resumeOnBoot: true, prompts: prompts2, hostPost })
  const record2 = await runBoot(second.timeouts, dir, second.runtime)
  const candidates2 = second.runtime.state.bootWake ? second.runtime.state.bootWake.candidates : []
  assert.ok(!candidates2.includes(CAP_A), `recovery re-enabled in the same round does not wake the captain: ${JSON.stringify(candidates2)}`)
  assert.ok(!prompts2.some((item) => item.id === CAP_A), `no prompt after the disabled round was settled: ${JSON.stringify(prompts2.map((p) => p.id))}`)
  assert.ok(!record2.results.some((item) => item && item.sessionId === CAP_A), `no recovery result after the disabled round was settled: ${JSON.stringify(record2.results)}`)
  assert.equal(posted.length, 1, 'no second resume POST when the same round reopens')
  const ledger2 = readPauseLedger(file)
  assert.equal(ledger2.alpha.returnedAt, settledAt, 'the settlement is not rewritten by the later boot')
  assert.equal(ledger2.alpha.returnedReason, 'recovery-disabled', 'the reason stays the disabled new boot')
})

test('a hot reload (isNewBoot=false) never settles the ledger, with recovery on or off', async (t) => {
  for (const [label, resumeOnBoot] of [['hot-on', true], ['hot-off', false]]) {
    const { dir, file } = seedState(t, label)
    stampConfirmed(file, 'alpha', CAP_A, { generation: 1266, at: NOW - 30_000 })
    hotReloadFile(file)

    const prompts = []
    const { runtime, timeouts } = mount(file, { resumeOnBoot, prompts })
    assert.equal(runtime.isNewBoot, false, `${label}: same pid is a hot reload, not a new boot`)
    assert.equal(readPauseLedger(file).alpha.returnedAt, undefined, `${label}: a hot reload leaves this round's ledger open`)
    assert.equal(fs.existsSync(path.join(dir, 'last-recovery.json')), false, `${label}: a hot reload does not announce the recovery`)
    // No pending pause was settled or woken by the reload.
    assert.equal(prompts.length, 0, `${label}: a hot reload wakes nobody`)
    assert.ok(timeouts.every((entry) => entry.ms !== 0), `${label}: a hot reload schedules no boot recovery pass`)
  }
})

// ---------------------------------------------------------------------------
// ⑤ ABANDONED ROUNDS RETURN THEIR PAUSED TEAMS IMMEDIATELY
// ---------------------------------------------------------------------------

test('cancel tool (scope mine, last requester): returns this round\'s paused team through the authenticated resume route, does not block the answer, and settles the ledger', async (t) => {
  const { file } = seedState(t, 'cancel-mine')
  stampConfirmed(file, 'alpha', CAP_A, { generation: 1266, at: NOW - 30_000 })
  stampConfirmed(file, 'old-team', CAP_OLD, { generation: 1265, at: NOW - 90_000 })

  const { runtime, tools } = mount(file, { prompts: [] })
  const posted = []
  let releasePost = null
  runtime.hostPost = (routePath, body, options) => {
    posted.push({ routePath, body, options })
    return new Promise((resolve) => { releasePost = resolve })
  }
  const cancel = tools.find((tool) => tool.name === 'continuum_cancel_restart')
  assert.ok(cancel, 'the cancel tool is registered')

  const result = cancel.execute({ reason: 'changed my mind' }, { agent: { id: REQUESTER, status: 'running' } })
  // THE ANSWER IS NOT BLOCKED BY THE TEAM ROUTE (the hostPost promise is still pending).
  assert.equal(result.ok, true, `the withdrawal succeeds: ${JSON.stringify(result)}`)
  assert.equal(result.cancelled, true, 'the last requester withdrew the round')
  assert.equal(result.remainingRequesters, 0)
  await waitFor('the resume POST to be attempted', () => posted.length === 1)
  assert.equal(posted[0].routePath, '/plugins/dsh-agent-teams/resume')
  assert.deepEqual({ sessionId: posted[0].body.sessionId, teamId: posted[0].body.teamId }, { sessionId: CAP_A, teamId: 'alpha' })
  assert.match(String(posted[0].body.reason), /withdrew its restart request/)
  assert.equal(posted[0].options.timeoutMs, 30000, 'the resume call uses the 30 s budget')
  assert.ok(releasePost, 'the resume call was awaited in flight')
  releasePost({ ok: true })
  const settled = await waitFor('the ledger row to be marked returned', () => {
    const row = readPauseLedger(file).alpha
    return typeof row.returnedAt === 'number' ? row : null
  })
  assert.match(String(settled.returnedReason), /^cycle-abandoned: /, 'the reason marks it as abandoned')
  assert.match(String(settled.returnedReason), /withdrew its restart request/)
  assert.equal(settled.returnedBootId, runtime.state.bootId)
  assert.equal(runtime.state.restart, null, 'the pending restart is gone')
  assert.equal(readPauseLedger(file)['old-team'].returnedAt, undefined, 'a team of another round is never touched')
})

test('cancel tool (scope all) goes through the drop choke point and returns this round\'s paused teams', async (t) => {
  const { file } = seedState(t, 'cancel-all')
  stampConfirmed(file, 'alpha', CAP_A, { generation: 1266, at: NOW - 30_000 })

  const { runtime, tools } = mount(file, { prompts: [] })
  const posted = []
  runtime.hostPost = async (routePath, body, options) => {
    posted.push({ routePath, body, options })
    return { ok: true }
  }
  const cancel = tools.find((tool) => tool.name === 'continuum_cancel_restart')
  const result = cancel.execute({ reason: 'nobody restarts any more', scope: 'all' })
  assert.equal(result.cancelled, true)
  await waitFor('the resume POST', () => posted.length === 1)
  assert.equal(posted[0].routePath, '/plugins/dsh-agent-teams/resume')
  assert.equal(posted[0].body.teamId, 'alpha')
  assert.equal(posted[0].body.sessionId, CAP_A)
  const settled = await waitFor('the ledger settlement', () => {
    const row = readPauseLedger(file).alpha
    return typeof row.returnedAt === 'number' ? row : null
  })
  assert.match(String(settled.returnedReason), /^cycle-abandoned: dropRestartRequest: /)
  assert.equal(runtime.state.restart, null)
})

test('HTTP cancel route (last requester): returns this round\'s paused team and settles the ledger', async (t) => {
  const { file } = seedState(t, 'cancel-route')
  stampConfirmed(file, 'alpha', CAP_A, { generation: 1266, at: NOW - 30_000 })

  const { runtime, routes } = mount(file, { prompts: [] })
  const posted = []
  runtime.hostPost = async (routePath, body, options) => {
    posted.push({ routePath, body, options })
    return { ok: true }
  }
  runtime.markRestartStage('waiting', { reason: 'test: cancellable round' })
  const route = routes.find((entry) => entry.path === '/__dsh_autorestart/cancel')
  assert.ok(route, 'the cancel route is registered')
  const response = fakeResponse()
  const request = {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    socket: { remoteAddress: '127.0.0.1' },
    on: (event, handler) => {
      if (event === 'data') handler(JSON.stringify({ sessionId: REQUESTER, scope: 'mine' }))
      if (event === 'end') handler()
    },
  }
  route.handler(request, response)
  const payload = await waitFor('the cancel route answer', () => {
    if (!response.body) return null
    return JSON.parse(response.body)
  })
  assert.equal(response.statusCode, 200)
  assert.equal(payload.ok, true)
  assert.equal(payload.cancelled, true)
  await waitFor('the resume POST', () => posted.length === 1)
  assert.equal(posted[0].routePath, '/plugins/dsh-agent-teams/resume')
  assert.equal(posted[0].body.teamId, 'alpha')
  assert.equal(posted[0].body.sessionId, CAP_A)
  assert.match(String(posted[0].body.reason), /cancel route/)
  const settled = await waitFor('the ledger settlement', () => {
    const row = readPauseLedger(file).alpha
    return typeof row.returnedAt === 'number' ? row : null
  })
  assert.match(String(settled.returnedReason), /^cycle-abandoned: the last requester withdrew its restart request through the cancel route/)
  assert.equal(runtime.state.restart, null)
})

test('dropRestartRequest (scheduler/idle-gate drop path): returns this round\'s paused teams, settles the ledger, and a non-finite generation does nothing', async (t) => {
  const { file } = seedState(t, 'drop')
  stampConfirmed(file, 'alpha', CAP_A, { generation: 1266, at: NOW - 30_000 })
  stampConfirmed(file, 'old-team', CAP_OLD, { generation: 1265, at: NOW - 90_000 })

  const { runtime } = mount(file, { prompts: [] })
  const posted = []
  runtime.hostPost = async (routePath, body, options) => {
    posted.push({ routePath, body, options })
    return { ok: true }
  }
  // A non-finite generation never acts.
  const noop = await runtime.releaseAbandonedCycleTeams({ generation: Number.NaN, reason: 'not a round' })
  assert.deepEqual(noop.attempted, [])
  assert.equal(posted.length, 0)

  const dropped = runtime.dropRestartRequest({ reason: 'the test dropped it', by: 'test' })
  assert.equal(dropped.dropped, true)
  await waitFor('the resume POST', () => posted.length === 1)
  assert.equal(posted[0].routePath, '/plugins/dsh-agent-teams/resume')
  assert.equal(posted[0].body.teamId, 'alpha')
  assert.equal(posted[0].body.sessionId, CAP_A)
  assert.match(String(posted[0].body.reason), /dropRestartRequest: the test dropped it/)
  const settled = await waitFor('the ledger settlement', () => {
    const row = readPauseLedger(file).alpha
    return typeof row.returnedAt === 'number' ? row : null
  })
  assert.match(String(settled.returnedReason), /^cycle-abandoned: dropRestartRequest: the test dropped it/)
  assert.equal(settled.returnedBootId, runtime.state.bootId)
  assert.equal(readPauseLedger(file)['old-team'].returnedAt, undefined, 'another round\'s team is untouched')
  assert.equal(runtime.state.restart, null)
})

test('a new restart request (continuum_apply, mode restart) supersedes the pending round: the old round\'s paused team is returned and settled; a join releases nothing', async (t) => {
  const { file } = seedState(t, 'supersede')
  stampConfirmed(file, 'alpha', CAP_A, { generation: 1266, at: NOW - 30_000 })

  const { runtime, tools } = mount(file, { prompts: [] })
  const posted = []
  runtime.hostPost = async (routePath, body, options) => {
    posted.push({ routePath, body, options })
    return { ok: true }
  }
  // A join never opens a round: nothing is released and the generation stays.
  const joined = runtime.requestRestartSuperseding(runtime.state, {
    mode: 'join',
    bySessionId: REQUESTER,
    reason: 'a second requester joins',
    now: Date.now(),
  })
  assert.ok(joined !== null, 'the join found the pending round')
  assert.equal(runtime.state.generation, 1266, 'a join never bumps the generation')
  assert.equal(runtime.state.restart.generation, 1266)
  await sleep(60)
  assert.equal(posted.length, 0, 'a join releases no team')
  assert.equal(readPauseLedger(file).alpha.returnedAt, undefined)

  const applyTool = tools.find((tool) => tool.name === 'continuum_apply')
  assert.ok(applyTool, 'the continuum_apply tool is registered')
  await applyTool.execute({ mode: 'restart', note: 'the next round' }, { agent: { id: REQUESTER, status: 'running' } })
  assert.equal(runtime.state.generation, 1267, 'the new request opened generation 1267')
  assert.equal(runtime.state.restart.generation, 1267)
  await waitFor('the superseded round\'s resume POST', () => posted.length === 1)
  assert.equal(posted[0].routePath, '/plugins/dsh-agent-teams/resume')
  assert.equal(posted[0].body.teamId, 'alpha')
  assert.equal(posted[0].body.sessionId, CAP_A)
  assert.match(String(posted[0].body.reason), /superseded by a new restart request/)
  const settled = await waitFor('the superseded round\'s ledger settlement', () => {
    const row = readPauseLedger(file).alpha
    return typeof row.returnedAt === 'number' ? row : null
  })
  assert.match(String(settled.returnedReason), /^cycle-abandoned: superseded by a new restart request/)
  assert.equal(settled.returnedReason.includes('the next round'), true)
  assert.equal(settled.returnedBootId, runtime.state.bootId)
})

test('a resolved non-ok resume answer is a failure (real hostPost shape): the cancel answer succeeds, the ledger is still settled, and no rejection escapes', async (t) => {
  const { file } = seedState(t, 'cancel-failure')
  stampConfirmed(file, 'alpha', CAP_A, { generation: 1266, at: NOW - 30_000 })
  stampConfirmed(file, 'beta', CAP_A, { generation: 1266, at: NOW - 29_000 })

  const { runtime, tools } = mount(file, { prompts: [] })
  const posted = []
  // THE REAL FAILURE SHAPE (t15/F2): hostPost resolves an answer object with
  // ok:false instead of throwing.
  runtime.hostPost = async (routePath, body, options) => {
    posted.push({ routePath, body, options })
    return { ok: false, status: 500, reason: 'http-500', detail: 'the team route is unavailable' }
  }
  let unhandled = null
  const onUnhandled = (reason) => { unhandled = reason }
  process.on('unhandledRejection', onUnhandled)
  t.after(() => process.off('unhandledRejection', onUnhandled))

  const cancel = tools.find((tool) => tool.name === 'continuum_cancel_restart')
  const result = cancel.execute({ reason: 'changed my mind' }, { agent: { id: REQUESTER, status: 'running' } })
  assert.equal(result.ok, true)
  assert.equal(result.cancelled, true, 'the withdrawal answer does not depend on the team route')
  await waitFor('both resume attempts', () => posted.length === 2)
  const ledger = await waitFor('the ledger settlement after the failures', () => {
    const value = readPauseLedger(file)
    return typeof value.alpha.returnedAt === 'number' && typeof value.beta.returnedAt === 'number' ? value : null
  })
  assert.match(String(ledger.alpha.returnedReason), /^cycle-abandoned: /)
  assert.match(String(ledger.beta.returnedReason), /^cycle-abandoned: /)
  assert.equal(ledger.alpha.returnedBootId, runtime.state.bootId)
  await sleep(120)
  assert.equal(unhandled, null, `no unhandled rejection escaped: ${String(unhandled)}`)
})

test('a throwing resume stub is still caught: cancel succeeds, both rows are settled and no rejection escapes', async (t) => {
  const { file } = seedState(t, 'cancel-throw')
  stampConfirmed(file, 'alpha', CAP_A, { generation: 1266, at: NOW - 30_000 })
  stampConfirmed(file, 'beta', CAP_A, { generation: 1266, at: NOW - 29_000 })

  const { runtime, tools } = mount(file, { prompts: [] })
  const posted = []
  runtime.hostPost = async (routePath, body, options) => {
    posted.push({ routePath, body, options })
    throw new Error('the team route threw')
  }
  let unhandled = null
  const onUnhandled = (reason) => { unhandled = reason }
  process.on('unhandledRejection', onUnhandled)
  t.after(() => process.off('unhandledRejection', onUnhandled))

  const cancel = tools.find((tool) => tool.name === 'continuum_cancel_restart')
  const result = cancel.execute({ reason: 'changed my mind' }, { agent: { id: REQUESTER, status: 'running' } })
  assert.equal(result.ok, true)
  assert.equal(result.cancelled, true)
  await waitFor('both throwing attempts', () => posted.length === 2)
  const ledger = await waitFor('the ledger settlement after the throws', () => {
    const value = readPauseLedger(file)
    return typeof value.alpha.returnedAt === 'number' && typeof value.beta.returnedAt === 'number' ? value : null
  })
  assert.match(String(ledger.alpha.returnedReason), /^cycle-abandoned: /)
  assert.match(String(ledger.beta.returnedReason), /^cycle-abandoned: /)
  await sleep(120)
  assert.equal(unhandled, null, `no unhandled rejection escaped: ${String(unhandled)}`)
})

test('releaseAbandonedCycleTeams classifies answers: only ok===true is resumed; ok:false, no answer and a throw are failures (attempted rows still settled)', async (t) => {
  const { file } = seedState(t, 'release-classify')
  stampConfirmed(file, 'alpha', CAP_A, { generation: 1266, at: NOW - 30_000 })
  stampConfirmed(file, 'beta', CAP_B, { generation: 1266, at: NOW - 29_000 })
  stampConfirmed(file, 'gamma', CAP_PAINT, { generation: 1266, at: NOW - 28_000 })
  stampConfirmed(file, 'delta', CAP_OLD, { generation: 1266, at: NOW - 27_000 })

  const { runtime } = mount(file, { prompts: [] })
  runtime.hostPost = async (routePath, body) => {
    if (body.teamId === 'alpha') return { ok: true }
    if (body.teamId === 'beta') return { ok: false, status: 500, reason: 'http-500', detail: 'boom' }
    if (body.teamId === 'gamma') return undefined
    throw new Error('socket exploded')
  }
  const out = await runtime.releaseAbandonedCycleTeams({ generation: 1266, reason: 'probe' })
  assert.deepEqual(out.resumed, ['alpha'], 'only an explicit ok===true counts as resumed')
  assert.deepEqual(out.attempted, ['alpha', 'beta', 'gamma', 'delta'])
  assert.equal(out.failed.length, 3, `three failures: ${JSON.stringify(out.failed)}`)
  const failedByTeam = Object.fromEntries(out.failed.map((item) => [item.teamId, item]))
  assert.equal(failedByTeam.beta.reason, 'http-500')
  assert.equal(failedByTeam.beta.status, 500)
  assert.equal(failedByTeam.beta.detail, 'boom')
  assert.equal(failedByTeam.gamma.reason, 'http-refused')
  assert.equal(failedByTeam.gamma.status, null)
  assert.equal(failedByTeam.delta.reason, 'post-threw')
  assert.match(String(failedByTeam.delta.error), /socket exploded/)
  // Every attempted row is settled (success and failure alike), marked abandoned.
  const ledger = readPauseLedger(file)
  for (const teamId of ['alpha', 'beta', 'gamma', 'delta']) {
    assert.equal(typeof ledger[teamId].returnedAt, 'number', `${teamId} attempted row is settled`)
    assert.match(String(ledger[teamId].returnedReason), /^cycle-abandoned: probe$/)
    assert.equal(ledger[teamId].returnedBootId, runtime.state.bootId)
  }
})

// ---------------------------------------------------------------------------
// ⑤b THE PINNED ROUND (F2): generation moves during recovery -> still the pinned round
// ---------------------------------------------------------------------------

test('pinned round: state.generation advances while recovery is waking a candidate; wake, participant and settlement still use the round pinned at recovery start', async (t) => {
  const { dir, file } = seedState(t, 'pinned-round')
  const CAP_FUTURE = 'session-cap-future'
  stampConfirmed(file, 'painting', CAP_PAINT, { generation: 1266, at: NOW - 30_000 })
  // A team of the NEXT round is already in the ledger when the recovery runs.
  stampConfirmed(file, 'future', CAP_FUTURE, { generation: 1267, at: NOW - 29_000 })
  seedTeamWorkspace(t, dir, { painting: CAP_PAINT })
  const posted = []
  const hostPost = async (routePath, body, options) => {
    posted.push({ routePath, body, options })
    return { ok: true }
  }

  const prompts = []
  const hooks = {}
  const { runtime, timeouts } = mount(file, { prompts, hooks, hostPost })
  // THE GENERATION MOVES DURING THE RECOVERY: right after the current round's
  // captain is woken (followup is called before the recovery finishes and
  // before the announcement broadcasts). A live read would now see 1267.
  hooks.onFollowup = ({ id }) => {
    if (id === CAP_PAINT && runtime.state.generation === 1266) {
      runtime.state.generation = 1267
      runtime.persist()
    }
  }
  assert.equal(runtime.isNewBoot, true)
  const record = await runBoot(timeouts, dir, runtime)

  const candidates = runtime.state.bootWake.candidates
  assert.ok(candidates.includes(CAP_PAINT), `the pinned round's captain is woken: ${JSON.stringify(candidates)}`)
  assert.ok(!candidates.includes(CAP_FUTURE), `the next round's captain is NOT woken by this recovery: ${JSON.stringify(candidates)}`)
  assert.ok(prompts.some((item) => item.id === CAP_PAINT), 'the pinned round captain received its continuation prompt')
  assert.ok(!prompts.some((item) => item.id === CAP_FUTURE), 'the next round captain received no prompt')
  assert.equal(runtime.state.generation, 1267, 'the state generation really moved during the recovery')

  // THE PARTICIPANT READ THE PINNED ROUND (1266), NOT THE MOVED STATE (1267).
  const teamCalled = Array.isArray(record.called) ? record.called.find((entry) => entry.name === 'agent-teams') : null
  assert.ok(teamCalled && teamCalled.detail, `the agent-teams participant ran: ${JSON.stringify(record.called)}`)
  assert.ok(teamCalled.detail.pausedTeamsConsidered.includes('painting'),
    `the participant was offered the pinned round's paused team: ${JSON.stringify(teamCalled.detail.pausedTeamsConsidered)}`)
  assert.ok(!teamCalled.detail.pausedTeamsConsidered.includes('future'),
    `the participant was NOT offered the moved generation's team: ${JSON.stringify(teamCalled.detail.pausedTeamsConsidered)}`)
  assert.deepEqual(teamCalled.detail.resumedTeams.map((item) => item.teamId), ['painting'],
    'the participant returned the pinned round team through the route')
  assert.equal(posted.length, 1, 'one resume POST for the pinned round team')
  assert.deepEqual({ sessionId: posted[0].body.sessionId, teamId: posted[0].body.teamId }, { sessionId: CAP_PAINT, teamId: 'painting' })

  // THE SETTLEMENT USED THE PINNED ROUND (1266): painting is settled by THIS
  // boot; the next round's future row stays open for its own round.
  const ledger = readPauseLedger(file)
  assert.equal(typeof ledger.painting.returnedAt, 'number', `the pinned round's team is settled: ${JSON.stringify(ledger.painting)}`)
  assert.equal(ledger.painting.returnedBootId, runtime.state.bootId, 'settled by this boot')
  assert.equal(ledger.painting.returnedReason, 'boot-returned')
  assert.equal(ledger.painting.generation, 1266, 'the settled row is the pinned round')
  assert.equal(ledger.future.returnedAt, undefined, 'the next round\'s row is not touched by this boot')
  assert.equal(ledger.future.returnedBootId, undefined)
  assert.equal(ledger.future.generation, 1267)
  assert.equal(runtime.bootRoundGeneration, null, 'the pin is cleared once the boot announcement is over')
})

// ---------------------------------------------------------------------------
// ⑥ A RESTART THAT RAN NEVER TRIGGERS THE ABANDONED-ROUND RETURN
// ---------------------------------------------------------------------------

test('normal execution: the boot settlement of an already-executed request settles the round as boot-returned, never as abandoned, and calls no abandoned-round resume', async (t) => {
  const { dir, file } = seedState(t, 'executed', { attempt: 1 })
  stampConfirmed(file, 'alpha', CAP_A, { generation: 1266, at: NOW - 30_000 })
  seedTeamWorkspace(t, dir, { alpha: CAP_A })

  const prompts = []
  const posted = []
  const hostPost = async (routePath, body, options) => {
    posted.push({ routePath, body, options })
    return { ok: true }
  }
  const { runtime, timeouts } = mount(file, { prompts, hostPost })
  assert.equal(runtime.isNewBoot, true)
  const record = await runBoot(timeouts, dir, runtime)
  const teamCalled = Array.isArray(record.called) ? record.called.find((entry) => entry.name === 'agent-teams') : null
  assert.deepEqual(teamCalled.detail.resumedTeams.map((item) => item.teamId), ['alpha'], 'the normal boot participant returned alpha once')
  assert.equal(posted.length, 1, 'exactly one resume POST (the participant return)')
  assert.equal(posted[0].routePath, '/plugins/dsh-agent-teams/resume')
  assert.equal(posted[0].body.teamId, 'alpha')

  // The boot settled the old executed request (dropRestartRequest path)...
  assert.equal(runtime.state.restart, null, 'the boot dropped the already-executed request')
  assert.ok(prompts.some((item) => item.id === CAP_A), 'the boot recovery woke the captain of this round')
  // ...but that settlement is NOT an abandoned round: the team is returned by
  // the normal boot path, and no abandoned-round resume call was made.
  const ledger = readPauseLedger(file)
  assert.equal(ledger.alpha.returnedReason, 'boot-returned', 'the normal boot return owns the settlement')
  assert.equal(ledger.alpha.returnedReason.startsWith('cycle-abandoned'), false)
  assert.equal(ledger.alpha.returnedBootId, runtime.state.bootId)
  assert.ok(posted.every((item) => !String(item.body && item.body.reason || '').includes('cycle-abandoned')),
    `no abandoned-round resume call for a restart that ran: ${JSON.stringify(posted)}`)
})

// ---------------------------------------------------------------------------
// ⑥b F3: ONLY THE TEAMS THE PARTICIPANT ACTUALLY ATTEMPTED ARE SETTLED
// ---------------------------------------------------------------------------

test('attempted-only settlement (F3): the participant returns the real team; a ghost paused row it never touched stays open for a later round', async (t) => {
  const { dir, file } = seedState(t, 'ghost')
  const CAP_GHOST = 'session-cap-ghost'
  stampConfirmed(file, 'live', CAP_A, { generation: 1266, at: NOW - 30_000 })
  stampConfirmed(file, 'ghost', CAP_GHOST, { generation: 1266, at: NOW - 29_000 })
  // Only 'live' has a team record in a scanned workspace; 'ghost' is nowhere on disk.
  seedTeamWorkspace(t, dir, { live: CAP_A })
  const posted = []
  const hostPost = async (routePath, body, options) => {
    posted.push({ routePath, body, options })
    return { ok: true }
  }

  const prompts = []
  const { runtime, timeouts } = mount(file, { prompts, hostPost })
  const record = await runBoot(timeouts, dir, runtime)
  const teamCalled = Array.isArray(record.called) ? record.called.find((entry) => entry.name === 'agent-teams') : null
  assert.deepEqual(teamCalled.detail.resumedTeams.map((item) => item.teamId), ['live'], 'only the real team was attempted')
  assert.equal(teamCalled.detail.failedTeams.length, 0)

  const ledger = readPauseLedger(file)
  assert.equal(typeof ledger.live.returnedAt, 'number', 'the attempted team is settled')
  assert.equal(ledger.live.returnedReason, 'boot-returned')
  assert.equal(ledger.live.returnedBootId, runtime.state.bootId)
  assert.equal(ledger.ghost.returnedAt, undefined, 'the ghost row the participant never touched is NOT marked returned')
  assert.equal(ledger.ghost.returnedReason, undefined)
  assert.equal(ledger.ghost.returnedBootId, undefined)
  assert.equal(posted.length, 1, 'no resume attempt was fabricated for the ghost')
})

test('participant switched off (mode off) attempts nothing: the ledger row stays open so a later round can still return the team', async (t) => {
  const { dir, file } = seedState(t, 'mode-off')
  stampConfirmed(file, 'alpha', CAP_A, { generation: 1266, at: NOW - 30_000 })
  seedTeamWorkspace(t, dir, { alpha: CAP_A })
  const posted = []
  const hostPost = async (routePath, body, options) => {
    posted.push({ routePath, body, options })
    return { ok: true }
  }

  const prompts = []
  const { runtime, timeouts } = mount(file, { prompts, hostPost, config: { agentTeamsResume: 'off' } })
  const record = await runBoot(timeouts, dir, runtime)
  const teamCalled = Array.isArray(record.called) ? record.called.find((entry) => entry.name === 'agent-teams') : null
  assert.equal(teamCalled.detail.mode, 'off')
  assert.equal(teamCalled.detail.resumed, 0)
  assert.equal(posted.length, 0, 'the disabled participant made no resume POST')
  const ledger = readPauseLedger(file)
  assert.equal(ledger.alpha.returnedAt, undefined, 'a round the participant never attempted is not claimed returned')
  assert.equal(ledger.alpha.returnedReason, undefined)
  assert.equal(runtime.bootRoundGeneration, null, 'the pin is still cleared after the announcement')
})
