/**
 * THE RESTART CYCLE: one registry, one answer (2026-12-13, step 2).
 *
 * THE MODEL THIS FILE PINS.
 *
 * A restart cycle is ONE record with ONE list of participants:
 * `restart.requesters`. A session that is in it WILL be woken when the host
 * comes back; a session that is not in it will NOT be - no matter what else
 * is true about it (it was running, it carries `pendingResume`, it is in the
 * recoverable list).
 *
 * TWO THINGS WERE WRONG, and they are the two halves of this file:
 *
 *   1. THE JOIN WAS A LIE (the "already queued" branch). The answer said
 *      "重启之后接着说" - and registered nobody. The restart came, and the
 *      session that was promised a continuation stayed silent for ever.
 *      The join is now a REGISTRATION: the caller is written into the
 *      pending cycle and marked as pending resume.
 *
 *   2. "WHO WILL BE RESUMED?" HAD TWO ANSWERS. The boot recovery read the
 *      requesters, the pill read the requesters, the status report read
 *      something else - and three readings are three answers. There is now
 *      ONE function (`willBeResumed` / `resumedSessionIds`), and the three
 *      surfaces ask it.
 *
 * THE MUST-FAIL CASE is at the bottom of this file: it takes the join back
 * to "push the text, register nobody" and asserts that the criteria below
 * fail with it.
 *
 * ESM only, Node builtins only. Nothing here touches a real machine.
 */

// Every temporary directory this file creates is removed when the run ends.
import './_tmp-guard.mjs'
import { isolateMarketState } from './_market-isolation.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { apply } from '../index.js'
import {
  beginBoot,
  createEmptyState,
  joinRestart,
  requestRestart,
  resumedSessionIds,
  willBeResumed,
} from '../lib/checkpoint.js'

// THE MARKET OF THIS MACHINE MUST NOT REACH THESE TESTS (2026-12-07). The gate
// reads the plugin market's queue log and its status route, and both live on
// the machine the suite runs on — so the colour of a test would depend on
// whether THIS machine happened to have an update queued. See
// test/_market-isolation.mjs.
isolateMarketState()

/** A temporary state directory for one plugin instance. */
function tempStateFile(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-ar-cycle-${label}-`))
  const file = path.join(dir, 'state.json')
  const profile = path.join(dir, 'profile')
  fs.mkdirSync(profile, { recursive: true })
  return { dir, file, profile, backups: path.join(dir, 'backups') }
}

/** One conversation as the host reports it. `id` is the SESSION id. */
const agent = (sessionId, extra = {}) => ({
  id: sessionId,
  status: 'running',
  session: { header: { id: sessionId } },
  ...extra,
})

/**
 * A fake Cordis context.
 *
 * It registers the tools (so the REAL `continuum_apply` and
 * `continuum_status` can be driven) and the routes (so the `?state=1` route
 * the client UI polls can be asked what it reports).
 */
function createContext({ agents = [] } = {}) {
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
  const ctx = {
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    fiber: { state: 2 },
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
      if (name === 'sessionController') return { list: () => ({ items: [] }) }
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

/** Apply the plugin against a fresh state file and hand back the tools. */
function bootPlugin(label, agents = []) {
  const setup = tempStateFile(label)
  const harness = createContext({ agents })
  process.env.DSH_PROFILE_DIR = setup.profile
  const runtime = apply(harness.ctx, {
    restartMode: 'command',
    restartCommand: 'echo restart',
    rollbackTimeoutMs: 1000,
    stateFile: setup.file,
    backupDir: setup.backups,
    recoveryDelayMs: 0,
    enabled: true,
    resumeOnBoot: false,
    forceRestartWhenBusy: true,
  })
  const byName = new Map(harness.tools.map((tool) => [tool.name, tool]))
  return {
    setup,
    runtime,
    harness,
    byName,
    applyTool: byName.get('continuum_apply'),
    statusTool: byName.get('continuum_status'),
    restore: harness.restore,
  }
}

/** Read the persisted checkpoint the plugin writes. */
function readState(stateFile) {
  if (!fs.existsSync(stateFile)) return undefined
  return JSON.parse(fs.readFileSync(stateFile, 'utf8'))
}

/**
 * Ask the plugin's own `?state=1` route what it reports to the client UI, and
 * return the parsed body.
 *
 * The route is the ONLY source the composer pill reads, so this is the
 * closest a unit test gets to "what does the pill see".
 */
function readReportedState(routes) {
  assert.ok(Array.isArray(routes) && routes.length > 0, 'the plugin registered a route')
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      resolve(value)
    }
    const res = {
      statusCode: 200,
      headers: {},
      setHeader(name, value) { this.headers[name] = value },
      getHeader(name) { return this.headers[name] },
      writeHead(code) { this.statusCode = code; return this },
      write() {},
      end(chunk) {
        try {
          finish(JSON.parse(String(chunk == null ? '' : chunk)))
        } catch (error) {
          reject(new Error(`the state route did not answer JSON: ${String(chunk)}`))
        }
      },
    }
    try {
      routes[0].handler(
        { url: '/__dsh_autorestart/health?state=1', socket: { remoteAddress: '127.0.0.1' } },
        res,
      )
    } catch (error) {
      reject(error)
    }
  })
}

// ---------------------------------------------------------------------------
// ① THE REGISTRY: one list of participants, one answer
// ---------------------------------------------------------------------------

test('the participants of the cycle are the sessions that will be woken', () => {
  const state = createEmptyState(1_000)
  requestRestart(state, { reason: 'first', bySessionId: 'sess-a', now: 1_000 })

  assert.equal(willBeResumed(state, 'sess-a'), true, 'the requester will be woken')
  assert.deepEqual(resumedSessionIds(state), ['sess-a'], 'and the list says the same')

  // A SESSION THAT ASKED WITHOUT WANTING TO BE RESUMED is registered, but it
  // is not woken: it asked for the restart, not for the continuation.
  requestRestart(state, { reason: 'quiet', bySessionId: 'sess-quiet', resume: false, now: 2_000 })
  assert.equal(willBeResumed(state, 'sess-quiet'), false, 'resume:false is not woken')
  assert.ok(
    !resumedSessionIds(state).includes('sess-quiet'),
    'and it is not in the list of the sessions that are woken',
  )
})

test('a session that is not registered is not woken - and the answer does not guess', () => {
  const state = createEmptyState(1_000)
  // NO CYCLE AT ALL: nothing is promised, because nothing is pending.
  assert.equal(willBeResumed(state, 'sess-a'), false, 'no cycle, no promise')
  assert.deepEqual(resumedSessionIds(state), [], 'and no list')

  requestRestart(state, { reason: 'somebody else asked', bySessionId: 'sess-a', now: 1_000 })
  assert.equal(willBeResumed(state, 'sess-b'), false, 'a session that never asked is not woken')
  assert.equal(willBeResumed(state, ''), false, 'an empty id is not a session')
  assert.equal(willBeResumed(state, null), false, 'a missing id is not a session')
})

test('the boot recovery wakes the registered sessions - and only those', () => {
  const state = createEmptyState(1_000)
  requestRestart(state, { reason: 'first', bySessionId: 'sess-a', now: 1_000 })
  // A CONVERSATION THAT WAS ONLY RUNNING: it was interrupted by the restart,
  // but it never asked for it, so the cycle does not wake it.
  state.sessions['sess-b'] = {
    sessionId: 'sess-b',
    running: true,
    pendingResume: false,
    pendingSince: null,
    reasons: [],
    updatedAt: 1_000,
  }
  state.bootPid = 111

  beginBoot(state, { pid: 222, now: 5_000 })

  assert.equal(state.sessions['sess-a'].pendingResume, true, 'the requester is woken')
  assert.equal(state.sessions['sess-b'].pendingResume, false, 'the bystander is not woken by the cycle')
})

test('a checkpoint of an older build still names its participants', () => {
  // A CHECKPOINT WRITTEN BY A BUILD THAT KEPT NO REQUESTER LIST (2026-12-13).
  //
  // Such a file names the session the cycle belongs to in `bySessionId` - that
  // IS its registry, and the ONE function reads it as such. A checkpoint of a
  // newer build keeps a list, and the list wins.
  const legacy = {
    bootPid: 111,
    restart: { generation: 1, requestedAt: 1_000, bySessionId: 'sess-legacy', resume: true },
    sessions: {
      'sess-legacy': { sessionId: 'sess-legacy', running: true, pendingResume: true, reasons: [] },
      'sess-other': { sessionId: 'sess-other', running: true, pendingResume: true, reasons: [] },
    },
  }

  assert.equal(willBeResumed(legacy, 'sess-legacy'), true, 'the session the cycle belongs to is woken')
  assert.equal(willBeResumed(legacy, 'sess-other'), false, 'and nobody else is')
  assert.deepEqual(resumedSessionIds(legacy), ['sess-legacy'], 'the list says the same')

  // AND THE BOOT ASKS THE SAME FUNCTION: only that session is woken. (A boot
  // that woke everybody is the bug this rule replaced - bug, 2026-11-23.)
  beginBoot(legacy, { pid: 222, now: 5_000 })
  assert.equal(legacy.sessions['sess-legacy'].pendingResume, true, 'the owner of the cycle is woken')
  assert.equal(legacy.sessions['sess-other'].pendingResume, false, 'and nobody else is')
})

test('a boot with no cycle at all is a crash, and recovers the interrupted turn', () => {
  // NO CYCLE: there is nothing to join, so the boot recovery keeps its own
  // rule (bug, 2026-11-12) - a session that was working when the host died
  // is recovered. That is NOT the cycle waking it.
  const state = {
    bootPid: 111,
    sessions: {
      'sess-a': { sessionId: 'sess-a', running: true, pendingResume: false, reasons: [] },
    },
  }

  beginBoot(state, { pid: 222, now: 5_000 })

  assert.equal(state.sessions['sess-a'].pendingResume, true, 'the interrupted turn is recovered')
  assert.equal(
    willBeResumed(state, 'sess-a'),
    false,
    'but no cycle claims it - the two facts are about different mechanisms',
  )
})

// ---------------------------------------------------------------------------
// ② THE JOIN: a registration, not a new request
// ---------------------------------------------------------------------------

test('the join registers the caller and does not move the cycle', () => {
  const state = createEmptyState(1_000)
  requestRestart(state, { reason: 'somebody else asked', bySessionId: 'sess-other', now: 1_000 })
  const generationBefore = state.generation
  const requestedAtBefore = state.restart.requestedAt

  const joined = requestRestart(state, {
    mode: 'join',
    bySessionId: 'sess-caller',
    reason: 'this change joins the pending restart',
    now: 2_000,
  })

  assert.ok(joined, 'the join happened')
  const requesters = state.restart.requesters.map((entry) => entry.sessionId)
  assert.ok(requesters.includes('sess-caller'), 'the caller is registered')
  assert.ok(requesters.includes('sess-other'), 'the first requester is still there')
  assert.equal(state.sessions['sess-caller'].pendingResume, true, 'and it is marked as pending resume')

  // THE IDENTITY OF A CYCLE DOES NOT MOVE WHEN A SESSION JOINS IT.
  assert.equal(state.generation, generationBefore, 'the join does not open a second cycle')
  assert.equal(state.restart.requestedAt, requestedAtBefore, 'the moment the cycle was asked for stays')
  assert.equal(state.restart.bySessionId, 'sess-other', 'the cycle still belongs to the session that opened it')
})

test('a join with nothing to join registers nobody', () => {
  const state = createEmptyState(1_000)
  // NO PENDING CYCLE: a join cannot invent one.
  assert.equal(requestRestart(state, { mode: 'join', bySessionId: 'sess-caller', now: 2_000 }), null)
  assert.equal(state.restart, null, 'and nothing was written')
  assert.equal(state.generation, 0, 'no cycle was opened')
})

test('a join whose identity cannot be told registers nobody', () => {
  const state = createEmptyState(1_000)
  requestRestart(state, { reason: 'somebody else asked', bySessionId: 'sess-other', now: 1_000 })

  // NO IDENTITY: "I do not know who this is" must never put an id into the
  // resume list.
  assert.equal(requestRestart(state, { mode: 'join', bySessionId: null, now: 2_000 }), null)
  assert.equal(requestRestart(state, { mode: 'join', bySessionId: '', now: 2_000 }), null)
  assert.deepEqual(
    state.restart.requesters.map((entry) => entry.sessionId),
    ['sess-other'],
    'and the participants are untouched',
  )
})

test('a join is registered exactly once', () => {
  const state = createEmptyState(1_000)
  requestRestart(state, { reason: 'first', bySessionId: 'sess-a', now: 1_000 })
  requestRestart(state, { mode: 'join', bySessionId: 'sess-a', now: 2_000 })
  requestRestart(state, { mode: 'join', bySessionId: 'sess-a', now: 3_000 })

  const entries = state.restart.requesters.filter((entry) => entry.sessionId === 'sess-a')
  assert.equal(entries.length, 1, 'the same session is registered once, not three times')
})

// ---------------------------------------------------------------------------
// ③ THE STATUS REPORT AND THE PILL ASK THE SAME FUNCTION
// ---------------------------------------------------------------------------

test('the status report and the function agree about every session', async () => {
  // TWO CONVERSATIONS: one asks for the restart, the other is merely running
  // (it is a bystander - the restart interrupts it, but it never asked).
  const fake = bootPlugin('status', [agent('sess-ask'), agent('sess-other')])
  try {
    // ONE SESSION ASKS FOR THE RESTART.
    await fake.applyTool.execute(
      { mode: 'restart', note: 'the first request' },
      { agent: agent('sess-ask') },
    )

    const answer = fake.statusTool.execute({})
    const reported = new Map(
      (Array.isArray(answer.sessions) ? answer.sessions : []).map((entry) => [entry.sessionId, entry]),
    )

    // THE SAME FUNCTION PRODUCES BOTH NUMBERS - the test asserts that they
    // are EQUAL, not that they happen to have the same value today.
    assert.ok(reported.size > 0, 'the report lists the sessions it knows')
    for (const [sessionId, entry] of reported) {
      assert.equal(
        entry.youWillBeResumed,
        willBeResumed(fake.runtime.state, sessionId),
        `${sessionId}: the report and the function must agree`,
      )
      assert.equal(typeof entry.resumeHint, 'string', `${sessionId}: the report says what to do next`)
    }

    assert.equal(
      reported.get('sess-ask').youWillBeResumed,
      true,
      'the session that asked for the restart will be resumed',
    )
    assert.equal(
      reported.get('sess-other').youWillBeResumed,
      false,
      'the session that never asked will NOT be resumed',
    )
    assert.match(
      reported.get('sess-other').resumeHint,
      /不会自动继续|重新发一条消息/,
      'and it is told what to do instead',
    )
  } finally {
    fake.restore()
  }
})

test('the pill waits for exactly the sessions the cycle will wake', async () => {
  const fake = bootPlugin('pill', [agent('sess-ask')])
  let body
  try {
    await fake.applyTool.execute(
      { mode: 'restart', note: 'the first request' },
      { agent: agent('sess-ask') },
    )
    body = await readReportedState(fake.harness.routes)
  } finally {
    fake.restore()
  }

  assert.deepEqual(
    body.waiters,
    resumedSessionIds(fake.runtime.state),
    'the pill reads the same list the cycle keeps',
  )
  assert.ok(body.waiters.includes('sess-ask'), 'the session that asked waits for the restart')
})

// ---------------------------------------------------------------------------
// ④ THE MUST-FAIL CASE: the join that only pushes the words
// ---------------------------------------------------------------------------

test('MUST FAIL: a join that only pushes the words registers nobody', async () => {
  // THE BUG THIS PINS (2026-12-13, step 2; rewritten by review F4).
  //
  // The "already queued" branch used to push the sentence "重启之后接着说"
  // and register NOTHING: the caller was not written into the pending cycle,
  // so the restart came and this session stayed silent for ever.
  //
  // THE TEST NOW DRIVES THE REAL IMPLEMENTATION. The old version asserted
  // against a LOCAL STRING and a local state - it never called `joinRestart`,
  // so breaking the join left it green (that is what review F4 found). This
  // one calls the real `joinRestart` and asserts the facts the promise rests
  // on:
  //
  //   1. the caller IS in the requesters (the registration);
  //   2. the caller IS marked as pending resume (the wake-up);
  //   3. the one function (`willBeResumed`) says so too.
  //
  // Take the registration away - back to "push the words, register nobody" -
  // and these criteria fail with it.
  const state = createEmptyState(1_000)
  requestRestart(state, { reason: 'somebody else asked', bySessionId: 'sess-other', now: 1_000 })

  // THE REAL JOIN, through the real implementation.
  const joined = joinRestart(state, {
    reason: 'this change joins the pending restart',
    bySessionId: 'sess-caller',
    resume: true,
    now: 2_000,
  })

  assert.notEqual(joined, null, 'the join happened')
  // ① THE REGISTRATION.
  const requesters = state.restart.requesters.map((entry) => entry.sessionId)
  assert.ok(
    requesters.includes('sess-caller'),
    'the caller IS registered - so the promise can be kept',
  )
  // ② THE WAKE-UP.
  assert.equal(
    state.sessions['sess-caller'].pendingResume,
    true,
    'and it IS marked as pending resume - so the boot wakes it',
  )
  // ③ THE ONE FUNCTION.
  assert.equal(
    willBeResumed(state, 'sess-caller'),
    true,
    'and the one function says so too: the join leaves somebody to wake',
  )
})

test('MUST FAIL: the join without the registration makes the status report lie', async () => {
  // THE SAME BUG, SEEN FROM THE REPORT (rewritten by review F4).
  //
  // A report that says "you will be resumed" for a session that is not
  // registered is a lie the user finds out about after the restart, when
  // nothing comes back. The report asks the ONE function - so the broken
  // join cannot make it lie.
  //
  // THE CONTROL GROUP: the same question asked about a session that did NOT
  // join. The two answers have to differ, otherwise the function would not be
  // reading the registration at all.
  const state = createEmptyState(1_000)
  requestRestart(state, { reason: 'somebody else asked', bySessionId: 'sess-other', now: 1_000 })

  // THE REAL JOIN, through the real implementation.
  joinRestart(state, {
    reason: 'this change joins the pending restart',
    bySessionId: 'sess-caller',
    resume: true,
    now: 2_000,
  })

  assert.equal(
    willBeResumed(state, 'sess-caller'),
    true,
    'the session that joined IS resumed',
  )
  assert.equal(
    willBeResumed(state, 'sess-never-joined'),
    false,
    'and the one that never joined is not - whatever the words say',
  )
})
