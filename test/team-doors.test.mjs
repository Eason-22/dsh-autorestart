/**
 * THE DOOR THAT OPENS (2026-12-14, t42).
 *
 * THE FIELD READING, gen 1258: the team was correctly identified as interrupted
 * and then lost to two closed doors —
 *
 *     { via: 'tool', reason: 'tool-threw',      detail: 'Tool batch execution failed' }
 *     { via: 'http', reason: 'http-401',        detail: 'unauthorized' }
 *
 * The HTTP route was not broken; it was asking who we were. Log in with the host
 * token, keep the cookie, send it — and the same route answers 400 (a parameter
 * complaint) instead of 401, which is the proof that the admission passed.
 *
 * ESM only, Node builtins only.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { cookieFromSetCookie, createHostAuth, tokenFromAccess, tokenFromAccessFile } from '../lib/host-auth.js'
import { createAgentTeamsParticipant, TEAM_DIR_NAME } from '../lib/agent-teams-recovery.js'
import { pauseTeam } from '../lib/team-pause.js'
import { PAUSE_STATES, pauseLedgerPath, readPauseLedger, stampPausedTeam, convergePauseLedger, stillPausing, PAUSING_LIMIT_MS } from '../lib/pause-ledger.js'

const ORIGIN = 'http://127.0.0.1:5357'

/** A host that hands out a cookie on `/?token=…` and then accepts it. */
function fakeHost({ refuseLogin = false, afterLogin = 200 } = {}) {
  const calls = []
  let issued = 0
  const fetchImpl = async (url, init) => {
    const method = (init && init.method) || 'GET'
    calls.push({ url, method, cookie: init && init.headers ? init.headers.cookie : undefined })
    if (method === 'GET') {
      issued += 1
      if (refuseLogin) return { status: 401, ok: false, headers: { get: () => '' }, text: async () => 'no' }
      return {
        status: 303,
        ok: false,
        headers: { get: (name) => (name === 'set-cookie' ? `dsh-auth-session=${issued}; Path=/; HttpOnly` : '') },
        text: async () => '',
      }
    }
    const cookie = init && init.headers ? init.headers.cookie : ''
    if (!cookie) return { status: 401, ok: false, headers: { get: () => '' }, text: async () => 'unauthorized' }
    if (afterLogin >= 400) {
      return { status: afterLogin, ok: false, headers: { get: () => '' }, text: async () => '{"error":"sessionId and teamId are required"}' }
    }
    return { status: 200, ok: true, headers: { get: () => '' }, text: async () => '{"ok":true}' }
  }
  return { calls, fetchImpl }
}

// ---------------------------------------------------------------------------
// THE LOGIN, IN PIECES
// ---------------------------------------------------------------------------

test('the cookie is read out of set-cookie and nothing else', () => {
  assert.equal(cookieFromSetCookie('dsh-auth-session=abc; Path=/; HttpOnly'), 'dsh-auth-session=abc')
  assert.equal(cookieFromSetCookie(['dsh-auth-x=1; Path=/']), 'dsh-auth-x=1')
  assert.equal(cookieFromSetCookie(''), '')
})

test('the token comes out of access.json, or out of its url', () => {
  assert.equal(tokenFromAccess({ token: 'abc' }), 'abc')
  assert.equal(tokenFromAccess({ url: 'http://127.0.0.1:5357/?token=xyz' }), 'xyz')
  assert.equal(tokenFromAccess({}), '')
})

test('access.json on disk is read, and a missing file is not an error', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ar-t42-auth-'))
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }) } catch {} })
  const file = path.join(dir, 'access.json')
  fs.writeFileSync(file, JSON.stringify({ token: 'from-disk', url: `http://127.0.0.1:5357/?token=from-disk` }), 'utf8')
  assert.equal(tokenFromAccessFile(file), 'from-disk')
  assert.equal(tokenFromAccessFile(path.join(dir, 'nope.json')), '')
})

test('the login is done once and the cookie is reused', async () => {
  const host = fakeHost()
  const auth = createHostAuth({ origin: ORIGIN, tokenOf: () => 'tok', fetchImpl: host.fetchImpl })

  await auth.post('/plugins/dsh-agent-teams/resume', { a: 1 })
  await auth.post('/plugins/dsh-agent-teams/resume', { a: 2 })

  const logins = host.calls.filter((call) => call.method === 'GET').length
  const posts = host.calls.filter((call) => call.method === 'POST')
  assert.equal(logins, 1, 'one login for the process')
  assert.equal(posts.length, 2)
  assert.ok(posts.every((call) => String(call.cookie).startsWith('dsh-auth-session=')), 'both posts carried it')
  assert.match(host.calls[0].url, /\?token=tok$/)
})

test('a 401 drops the cookie and logs in again, once', async () => {
  let first = true
  const calls = []
  const fetchImpl = async (url, init) => {
    const method = (init && init.method) || 'GET'
    calls.push(method)
    if (method === 'GET') {
      return { status: 303, ok: false, headers: { get: () => `dsh-auth-s=${calls.length}` }, text: async () => '' }
    }
    const stale = init.headers.cookie === 'dsh-auth-s=1'
    if (first && stale) {
      first = false
      return { status: 401, ok: false, headers: { get: () => '' }, text: async () => 'unauthorized' }
    }
    return { status: 200, ok: true, headers: { get: () => '' }, text: async () => '{"ok":true}' }
  }
  const auth = createHostAuth({ origin: ORIGIN, tokenOf: () => 'tok', fetchImpl })
  const answer = await auth.post('/plugins/dsh-agent-teams/resume', {})
  assert.equal(answer.ok, true, 'the retry succeeded')
  assert.equal(calls.filter((m) => m === 'GET').length, 2, 'it logged in twice, not in a loop')
})

// ---------------------------------------------------------------------------
// ② THE DOOR THAT WORKS: A TEAM IS ACTUALLY RESUMED
// ---------------------------------------------------------------------------

function workspaceWithTeam(t) {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ar-t42-'))
  t.after(() => { try { fs.rmSync(ws, { recursive: true, force: true }) } catch {} })
  const dir = path.join(ws, TEAM_DIR_NAME, 'alpha')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'team.json'), JSON.stringify({
    id: 'alpha',
    captainSessionId: 'session-captain',
    runtimeControl: { status: 'running', updatedAt: 1 },
    tasks: [{ id: 't1', status: 'in_progress' }],
  }), 'utf8')
  return ws
}

test('② with a working door the team IS resumed', async (t) => {
  const ws = workspaceWithTeam(t)
  const host = fakeHost()
  const auth = createHostAuth({ origin: ORIGIN, tokenOf: () => 'tok', fetchImpl: host.fetchImpl })

  const participant = createAgentTeamsParticipant({
    ctx: { agents: { list: () => [{ id: 'session-captain', cwd: ws }], get: () => ({ id: 'session-captain' }) } },
    log: { info() {}, warn() {} },
    mode: 'interrupted-only',
    bootAt: () => 1_800_000_000_000,
    authPost: (routePath, body) => auth.post(routePath, body),
  })

  const detail = await participant.recover({ interruptedSessions: ['session-captain'], at: 1_800_000_000_000 })

  assert.ok(
    detail.resumedTeams.some((team) => team.teamId === 'alpha'),
    `resumed through the authenticated door: ${JSON.stringify({ resumed: detail.resumedTeams, failed: detail.failedTeams })}`,
  )
  const post = host.calls.find((call) => call.method === 'POST')
  assert.match(post.url, /\/plugins\/dsh-agent-teams\/resume$/)
})

test('② a refused door is still reported with its reason and the host sentence', async (t) => {
  const ws = workspaceWithTeam(t)
  const host = fakeHost({ afterLogin: 400 })
  const auth = createHostAuth({ origin: ORIGIN, tokenOf: () => 'tok', fetchImpl: host.fetchImpl })

  const participant = createAgentTeamsParticipant({
    ctx: { agents: { list: () => [{ id: 'session-captain', cwd: ws }], get: () => ({ id: 'session-captain' }) } },
    log: { info() {}, warn() {} },
    mode: 'interrupted-only',
    bootAt: () => 1_800_000_000_000,
    authPost: (routePath, body) => auth.post(routePath, body),
  })

  const detail = await participant.recover({ interruptedSessions: ['session-captain'], at: 1_800_000_000_000 })
  const failed = detail.failedTeams.find((team) => team.teamId === 'alpha')
  assert.ok(failed, 'it is on the failure list')
  assert.equal(failed.attempts.length, 1, 'ONE door now, not two (§14)')
  assert.equal(failed.attempts[0].via, 'http')
  assert.equal(failed.attempts[0].reason, 'http-400')
  assert.match(failed.attempts[0].detail, /sessionId and teamId are required/, 'the host sentence is kept')
})

// ---------------------------------------------------------------------------
// ③ A REFUSED PAUSE IS WRITTEN AS 'failed', NEVER LEFT 'pausing'
// ---------------------------------------------------------------------------

test('③ a 401 pause is a failed pause on disk', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ar-t42-ledger-'))
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }) } catch {} })
  const stateFile = path.join(dir, 'state.json')

  const auth = createHostAuth({
    origin: ORIGIN,
    tokenOf: () => 'tok',
    fetchImpl: async (url, init) => {
      if ((init && init.method) === 'GET') {
        return { status: 303, ok: false, headers: { get: () => 'dsh-auth-s=1' }, text: async () => '' }
      }
      return { status: 401, ok: false, headers: { get: () => '' }, text: async () => 'unauthorized' }
    },
  })

  const result = await pauseTeam({
    teamId: 'alpha',
    sessionId: 'session-captain',
    request: (routePath, body) => auth.post(routePath, body),
  })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'http-401')

  stampPausedTeam(stateFile, 'alpha', { generation: 7, status: PAUSE_STATES.PAUSING })
  stampPausedTeam(stateFile, 'alpha', {
    generation: 7,
    status: PAUSE_STATES.FAILED,
    reason: result.reason,
    detail: result.detail,
  })
  const ledger = readPauseLedger(stateFile)
  assert.equal(ledger.alpha.status, 'failed')
  assert.equal(ledger.alpha.reason, 'http-401')
})

// ---------------------------------------------------------------------------
// ④ NOBODY STAYS IN 'pausing'
// ---------------------------------------------------------------------------

test('④ a pausing record older than the limit is turned into a failed one', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ar-t42-stale-'))
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }) } catch {} })
  const stateFile = path.join(dir, 'state.json')
  const old = Date.now() - PAUSING_LIMIT_MS - 1000

  stampPausedTeam(stateFile, 'alpha', { generation: 7, at: old, status: PAUSE_STATES.PAUSING })
  stampPausedTeam(stateFile, 'beta', { generation: 7, at: Date.now(), status: PAUSE_STATES.PAUSING })

  // The self-check names the offender before anything is touched.
  assert.deepEqual(stillPausing(stateFile), ['alpha'])

  const { converged } = convergePauseLedger(stateFile)
  assert.deepEqual(converged.map((entry) => entry.teamId), ['alpha'])

  const ledger = readPauseLedger(stateFile)
  assert.equal(ledger.alpha.status, 'failed')
  assert.equal(ledger.alpha.reason, 'stale-pausing')
  assert.match(ledger.alpha.detail, /never confirmed/)
  // THE FRESH ONE IS LEFT ALONE: it may still be in flight.
  assert.equal(ledger.beta.status, 'pausing')
  assert.ok(fs.existsSync(pauseLedgerPath(stateFile)))
})
