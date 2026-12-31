/**
 * THE WHOLE FIELD CHAIN, END TO END (2026-12-30, t10 integration).
 *
 * WHAT HAPPENED IN THE FIELD (gen 1291):
 *   Two AgentTeams teams held a restart up. The plugin soft-paused both — the
 *   pause ledger says `paused` (confirmed, this cycle). AgentTeams ended each
 *   captain's turn as a user cancel; neither captain was the requester, neither
 *   had a host goal, and going idle deleted both checkpoint entries. After the
 *   restart the recovery only knew the requester: the two captains were never
 *   woken, the team return participant checked once, saw `captain-not-live`,
 *   and the teams stayed paused for ever.
 *
 * WHY A SEPARATE FILE (t9 observation ①):
 *   The wake side (team-captain-wake.test.mjs) and the wait side
 *   (team-return-retry.test.mjs) are each pinned well, but each stops at its own
 *   module boundary. This file runs ONE boot through the real plugin and lets
 *   the REAL built-in AgentTeams participant find the teams with its own HTTP
 *   door against a loopback stand-in for the host:
 *
 *     pause ledger (confirmed, in scope)
 *       -> confirmedPausedTeamCaptains -> bootRecoveryPlan / withPausedTeamCandidates
 *       -> recoverAfterRestart wakes requester + both goal-less, entry-less, non-requester captains
 *       -> announceRecovery broadcasts -> built-in agent-teams participant scans the remembered workspace
 *       -> each captain comes online only AFTER its wake-up (asynchronously, one later than the 500 ms poll)
 *       -> participant's bounded wait sees both live -> authenticated HTTP resume EXACTLY ONCE per team
 *       -> last-recovery.json records resumed=2, failedTeams=[] and the record of the walk.
 *
 * The only test double for the outside world is a loopback HTTP server standing
 * in for the DSH host + AgentTeams routes (issued cookie on login, 200 on the
 * resume route). Nothing in production code is modified or injected.
 *
 * Fixture roots live under ~/.dsh-scratch/test-runs/dsh-autorestart only and
 * the whole run root is removed when the file finishes (AGENTS §15; this
 * checkout has no vendored test/support/dsh-test-sandbox copy, same reason as
 * team-captain-wake.test.mjs).
 *
 * ESM only, Node builtins only.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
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
import { PAUSE_STATES, readPauseLedger, stampPausedTeam } from '../lib/pause-ledger.js'
import { rememberTeamWorkspaces, TEAM_DIR_NAME } from '../lib/agent-teams-recovery.js'

const NOW = Date.now()
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const CAP_A = 'session-cap-alpha'
const CAP_B = 'session-cap-beta'
const REQUESTER = 'session-requester'
const GENERATION = 1266

const SCRATCH_ROOT = path.join(os.homedir(), '.dsh-scratch', 'test-runs', 'dsh-autorestart')
const RUN_ROOT = path.join(SCRATCH_ROOT, `team-captain-return-flow-${process.pid}-${Date.now().toString(36)}`)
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

/** A loopback stand-in for the DSH host + AgentTeams routes the participant calls. */
async function startFakeHost(t) {
  const log = { logins: [], resumes: [] }
  // Whatever the AgentTeams resume route writes back is modelled by host.onResume.
  const host = { port: 0, log, onResume: null }
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    if (req.method === 'GET' && url.pathname === '/') {
      log.logins.push({ token: url.searchParams.get('token') })
      res.writeHead(303, { location: '/', 'set-cookie': 'dsh-auth-flow=ok; Path=/; HttpOnly' })
      res.end()
      return
    }
    if (req.method === 'POST' && url.pathname === '/plugins/dsh-agent-teams/resume') {
      let raw = ''
      req.on('data', (chunk) => { raw += chunk })
      req.on('end', () => {
        let body = null
        try { body = JSON.parse(raw) } catch {}
        log.resumes.push({ body, cookie: String(req.headers.cookie || '') })
        // AgentTeams' own route flips the team record to running before it answers 200;
        // the stand-in does the same so the test can read the real outcome from disk.
        if (typeof host.onResume === 'function' && body && typeof body.teamId === 'string') host.onResume(body)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
      })
      return
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: false, error: 'not-a-route' }))
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  t.after(async () => {
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
  })
  const address = server.address()
  assert.ok(address && Number(address.port) > 0, 'the fake host listens on a loopback port')
  host.port = Number(address.port)
  return host
}

/** Write the two teams of the field into a workspace remembered on disk. */
function writeFieldTeams(t, stateDir) {
  const ws = tempDir(t, 'workspace')
  for (const [teamId, captain] of [['alpha', CAP_A], ['beta', CAP_B]]) {
    const dir = path.join(ws, TEAM_DIR_NAME, teamId)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'team.json'), JSON.stringify({
      id: teamId,
      name: teamId,
      captainSessionId: captain,
      members: [],
      halted: false,
      phase: null,
      // The field shape before the restart: the plugin's soft pause left the record paused.
      runtimeControl: { status: 'paused', revision: 7, updatedAt: NOW - 1_000 },
      tasks: [
        { id: 't1', status: 'completed' },
        { id: 't2', status: 'in_progress' },
      ],
    }), 'utf8')
  }
  rememberTeamWorkspaces(path.join(stateDir, 'team-workspaces.json'), [ws])
  return ws
}

/** The field state: requester pending, both captains' entries cleaned away by idle. */
function fieldState(t, label) {
  const dir = tempDir(t, label)
  const file = path.join(dir, 'state.json')
  const state = createEmptyState(NOW - 120_000)
  state.generation = GENERATION - 1
  requestRestart(state, {
    reason: 'the user asked for this restart',
    bySessionId: REQUESTER,
    now: NOW - 50_000,
  })
  assert.equal(state.generation, GENERATION, 'the request opened this generation')
  for (const captain of [CAP_A, CAP_B]) {
    markRunning(state, { sessionId: captain, reason: 'turn', now: NOW - 45_000 })
    markIdle(state, captain, { now: NOW - 40_000 })
    assert.equal(state.sessions[captain], undefined, `the field shape: ${captain} has no checkpoint entry any more`)
  }
  fs.writeFileSync(file, JSON.stringify(state), 'utf8')
  // The confirmed pause of THIS cycle, as the pause step writes it to the ledger.
  for (const [teamId, captain] of [['alpha', CAP_A], ['beta', CAP_B]]) {
    stampPausedTeam(file, teamId, {
      generation: GENERATION,
      at: NOW - 30_000,
      status: PAUSE_STATES.PAUSED,
      sessionId: captain,
    })
  }
  return { dir, file }
}

function mount(file, { port, onlineDelayMs }) {
  const timeouts = []
  const prompts = []
  // A captain comes online only AFTER the boot recovery woke it — and, as in
  // the field, asynchronously: beta later than one 500 ms poll of the participant.
  const onlineAt = new Map()
  const isLive = (id) => {
    const key = String(id)
    const at = onlineAt.get(key)
    return at !== undefined && Date.now() >= at
  }
  const agents = {
    list: () => [...onlineAt.keys()].filter(isLive).map((id) => ({ id, status: 'idle' })),
    roots: () => [...onlineAt.keys()].filter(isLive).map((id) => ({ id, status: 'idle' })),
    get: (id) => (isLive(id) ? { id: String(id), status: 'idle' } : undefined),
  }
  const controller = {
    resolveAgent: async (id) => ({
      agent: {
        id,
        status: 'idle',
        idle: true,
        followup: (message) => {
          prompts.push({ id: String(id), text: JSON.stringify(message) })
          if (onlineAt.has(String(id)) === false) {
            onlineAt.set(String(id), Date.now() + (onlineDelayMs[String(id)] ?? 100))
          }
        },
      },
    }),
  }
  const ctx = {
    logger: Object.assign(() => undefined, { info: () => {}, warn: () => {}, error: () => {} }),
    fiber: { state: 2 },
    agents,
    goals: { get: () => undefined, resume: () => undefined, pause: () => undefined, block: () => undefined },
    sessionController: controller,
    tools: { register: () => () => {}, guard: () => () => {} },
    get: () => undefined,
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
    resumeOnBoot: true,
    maxSessions: 4,
  })
  // The participant's authenticated door reads origin + token from the runtime
  // lazily on first use; point it at the loopback stand-in.
  runtime.webPort = port
  runtime.token = 'flow-host-token'
  return { runtime, timeouts, prompts }
}

const readRecord = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'last-recovery.json'), 'utf8'))

/** Pretend a new host process boots from the state file the previous boot wrote. */
function nextBootFile(file) {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  raw.bootPid = Number.isFinite(Number(raw.bootPid)) ? Number(raw.bootPid) + 100_003 : 900_001
  fs.writeFileSync(file, JSON.stringify(raw), 'utf8')
}

async function waitFor(what, predicate, timeoutMs = 12_000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    let value
    try { value = predicate() } catch { value = undefined }
    if (value) return value
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${what}`)
    await sleep(50)
  }
}

test('field chain: confirmed-paused ledger -> two goal-less, entry-less, non-requester captains woken -> both wait online -> participant resumes each team once over the authenticated door', async (t) => {
  const { dir, file } = fieldState(t, 'flow')
  const host = await startFakeHost(t)
  const ws = writeFieldTeams(t, dir)
  // AgentTeams' resume route (the real one) writes status 'running' before answering 200.
  // The loopback stand-in performs the same write on its own copy, so the assertion below
  // reads the outcome from each team.json instead of trusting the 200 alone.
  host.onResume = (body) => {
    const teamFile = path.join(ws, TEAM_DIR_NAME, String(body.teamId), 'team.json')
    const team = JSON.parse(fs.readFileSync(teamFile, 'utf8'))
    team.runtimeControl = { ...team.runtimeControl, status: 'running', revision: Number(team.runtimeControl.revision) + 1, updatedAt: Date.now() }
    fs.writeFileSync(teamFile, JSON.stringify(team), 'utf8')
  }

  const { runtime, timeouts, prompts } = mount(file, {
    port: host.port,
    onlineDelayMs: { [CAP_A]: 150, [CAP_B]: 750, [REQUESTER]: 50 },
  })
  assert.equal(runtime.isNewBoot, true, 'the fixture boots as a new host process')

  // ── THE BOOT PASS ───────────────────────────────────────────────────────
  const boot = timeouts.find((entry) => entry.ms === 0) ?? timeouts[0]
  assert.ok(boot, 'the boot pass is scheduled')
  boot.fn()

  // Wait until the recovery record carries the participant's own result.
  const record = await waitFor('the participant to finish the team return', () => {
    const value = readRecord(dir)
    const called = Array.isArray(value.called) ? value.called.find((entry) => entry.name === 'agent-teams') : null
    return called && called.ok === true && called.detail && called.detail.resumed === 2 ? value : null
  })

  // ── ① THE WAKE: both captains entered the candidates without any entry ──
  const candidates = runtime.state.bootWake.candidates
  for (const id of [REQUESTER, CAP_A, CAP_B]) {
    assert.ok(candidates.includes(id), `${id} is a boot wake candidate: ${JSON.stringify(candidates)}`)
    assert.ok(prompts.some((item) => item.id === id), `${id} was woken with a continuation message: ${JSON.stringify(prompts.map((p) => p.id))}`)
    assert.ok(runtime.state.sessions[id], `${id} has a checkpoint entry after the boot`)
  }
  assert.deepEqual(runtime.state.bootWake.pausedTeamCaptainsAdded.slice().sort(), [CAP_A, CAP_B].sort(),
    'the wake record names the two captains in their own field')
  const capability = runtime.state.sessions[CAP_A]
  assert.ok(!capability.goalPausedByUs, `a captain with no goal keeps no goal claim: ${JSON.stringify(capability)}`)
  assert.ok(capability.goal === undefined || capability.goal === null, `a captain with no goal gets no invented goal record: ${JSON.stringify(capability.goal)}`)
  for (const id of [CAP_A, CAP_B]) {
    assert.equal(runtime.state.sessions[id].pendingResume, false, `${id} is not left pending after its continuation was queued`)
  }

  // ── ② THE WAIT: each captain was polled until it really came online ─────
  const called = record.called.find((entry) => entry.name === 'agent-teams')
  const detail = called.detail
  assert.equal(detail.mode, 'interrupted-only', 'the default team-return mode is in force')
  assert.deepEqual(detail.pausedTeamsConsidered.slice().sort(), ['alpha', 'beta'], 'the ledger named both teams to the participant')
  assert.ok(detail.scannedDirs.map((d) => String(d).toLowerCase()).includes(path.join(ws, TEAM_DIR_NAME).toLowerCase()),
    `the participant found the workspace remembered on disk: ${JSON.stringify(detail.scannedDirs)}`)
  assert.ok(detail.teamsConsidered >= 2, `both field teams were considered: ${detail.teamsConsidered}`)
  assert.deepEqual(detail.failedTeams, [], `nobody failed: ${JSON.stringify(detail.failedTeams)}`)
  assert.equal(detail.resumed, 2)
  assert.deepEqual(detail.resumedTeams.map((entry) => entry.teamId).sort(), ['alpha', 'beta'])
  assert.deepEqual(detail.resumedTeams.map((entry) => entry.via), ['http', 'http'], 'resumed through the authenticated door')

  // ── ③ THE DOOR: one login, one resume POST per team, correct ids ────────
  assert.equal(host.log.logins.length, 1, 'the participant logged in once')
  assert.equal(host.log.logins[0].token, 'flow-host-token', 'with the runtime token')
  assert.equal(host.log.resumes.length, 2, `each team resumed exactly once: ${JSON.stringify(host.log.resumes)}`)
  const resumed = host.log.resumes.map((entry) => entry.body).sort((a, b) => String(a.teamId).localeCompare(String(b.teamId)))
  assert.deepEqual(resumed.map((body) => ({ teamId: body.teamId, sessionId: body.sessionId })), [
    { teamId: 'alpha', sessionId: CAP_A },
    { teamId: 'beta', sessionId: CAP_B },
  ])
  for (const entry of host.log.resumes) {
    assert.match(entry.cookie, /dsh-auth-flow=ok/, 'the resume POST carried the admission cookie')
    assert.equal(typeof entry.body.reason, 'string')
  }
  assert.ok(host.log.resumes.every((entry) => !entry.body.teamId || entry.body.sessionId !== REQUESTER), 'the requester was never mistaken for a captain')

  // ── ③b THE OUTCOME: both team records are back to running on disk ───────
  const statuses = {}
  for (const [teamId, captain] of [['alpha', CAP_A], ['beta', CAP_B]]) {
    const team = JSON.parse(fs.readFileSync(path.join(ws, TEAM_DIR_NAME, teamId, 'team.json'), 'utf8'))
    assert.equal(team.runtimeControl.status, 'running', `${teamId}: the team record is back to running`)
    assert.equal(team.runtimeControl.revision, 8, `${teamId}: the resume bumped the revision exactly once`)
    assert.equal(team.captainSessionId, captain, `${teamId}: same captain`)
    statuses[teamId] = team.runtimeControl.status
  }
  t.diagnostic(`team records after the return: alpha status=${statuses.alpha}, beta status=${statuses.beta}`)

  // ── ④ THE RECORD: the boot verdict and the recovery evidence agree ──────
  assert.equal(runtime.recovery.ran, true)
  assert.equal(runtime.recovery.ok, true, 'a successful team return leaves the boot verdict ok')
  assert.equal(record.emitted, true, 'the recovery was announced')
  assert.deepEqual(record.failures, [])
  const teamCalled = record.participants.calledCount
  assert.ok(teamCalled >= 1)
  for (const id of [REQUESTER, CAP_A, CAP_B]) {
    assert.ok(record.interruptedSessions.includes(id), `${id} is in interruptedSessions: ${JSON.stringify(record.interruptedSessions)}`)
    const line = record.results.find((item) => item && item.sessionId === id)
    assert.ok(line, `${id} has a recovery result: ${JSON.stringify(record.results)}`)
    assert.notEqual(line.action, 'nothing', `${id} was actually handled: ${JSON.stringify(line)}`)
  }
  // The boot wrote its state back: both captains' own evidence survives there.
  for (const id of [CAP_A, CAP_B]) {
    const entry = runtime.state.sessions[id]
    assert.ok(typeof entry.lastRecoveryAction === 'string' && entry.lastRecoveryAction !== '',
      `${id} carries its recovery action: ${JSON.stringify(entry)}`)
  }

  // ── ⑤ THE LEDGER SETTLEMENT: this round is marked returned by this boot ──
  const ledger = readPauseLedger(file)
  for (const teamId of ['alpha', 'beta']) {
    const row = ledger[teamId]
    assert.ok(row, `${teamId} ledger row still exists (history is kept)`)
    assert.equal(typeof row.returnedAt, 'number', `${teamId}: returnedAt is written after the boot: ${JSON.stringify(row)}`)
    assert.ok(Number.isFinite(row.returnedAt))
    assert.equal(row.returnedBootId, runtime.state.bootId, `${teamId}: returnedBootId is the boot that gave the team back`)
    assert.equal(row.returnedReason, 'boot-returned', `${teamId}: the reason says the boot returned it`)
    assert.equal(row.status, 'paused', `${teamId}: the original pause status is kept as history`)
    assert.equal(row.generation, GENERATION, `${teamId}: the original generation is kept`)
  }

  // ── ⑥ THE SAME GENERATION AGAIN: a second boot wakes nobody and POSTs nothing ──
  nextBootFile(file)
  const secondStart = Date.now()
  const second = mount(file, {
    port: host.port,
    onlineDelayMs: { [CAP_A]: 50, [CAP_B]: 50, [REQUESTER]: 50 },
  })
  assert.equal(second.runtime.isNewBoot, true, 'the fixture boots as a new host process')
  const secondBoot = second.timeouts.find((entry) => entry.ms === 0) ?? second.timeouts[0]
  assert.ok(secondBoot, 'the second boot pass is scheduled')
  secondBoot.fn()
  const record2 = await waitFor('the second boot to settle', () => {
    const value = readRecord(dir)
    return value.at >= secondStart && value.emitted === true ? value : null
  })
  const secondCandidates = second.runtime.state.bootWake ? second.runtime.state.bootWake.candidates : []
  for (const id of [CAP_A, CAP_B]) {
    assert.ok(!secondCandidates.includes(id), `${id} is not woken again in the same generation: ${JSON.stringify(secondCandidates)}`)
    assert.ok(!second.prompts.some((item) => item.id === id), `${id} gets no continuation prompt again: ${JSON.stringify(second.prompts.map((p) => p.id))}`)
  }
  assert.equal(host.log.resumes.length, 2, `no team resume POST is sent on the second boot: ${JSON.stringify(host.log.resumes)}`)
  assert.equal(record2.results.some((item) => item && [CAP_A, CAP_B].includes(item.sessionId)), false,
    `the settled captains have no recovery result on the second boot: ${JSON.stringify(record2.results)}`)
  const ledgerAfter = readPauseLedger(file)
  for (const teamId of ['alpha', 'beta']) {
    assert.equal(ledgerAfter[teamId].returnedAt, ledger[teamId].returnedAt, `${teamId}: returnedAt is idempotent across boots`)
    assert.equal(ledgerAfter[teamId].returnedBootId, runtime.state.bootId, `${teamId}: the first returning boot stays recorded`)
  }
  for (const [teamId] of [['alpha', CAP_A], ['beta', CAP_B]]) {
    const team = JSON.parse(fs.readFileSync(path.join(ws, TEAM_DIR_NAME, teamId, 'team.json'), 'utf8'))
    assert.equal(team.runtimeControl.status, 'running', `${teamId}: still running after the second boot`)
  }
})
