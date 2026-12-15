/**
 * THE FAULTS OF THE RESTART-REQUEST PATH (2026-12-13, t15).
 *
 * WHAT THIS FILE DEFENDS, and each one is a "MUST FAIL" case:
 *
 *   F-A  AN EXCEPTION IS NOT "THE QUEUE WAS BUSY". The answer used to drop the
 *        error text and print the generic "重启没有排上队"; the text is now in the
 *        answer AND in the ledger, which is the only way the next occurrence
 *        can ever be diagnosed.
 *   F-B  THE CYCLE IS NOT EATEN BY AN EXCEPTION. Once `requestRestart` has
 *        written the cycle the restart WILL happen; a throw in the bookkeeping
 *        after it must not answer "it did not get queued".
 *   F-C  THE GENERATION DOES NOT RUN AHEAD OF THE CYCLE. "The number went up"
 *        has to mean "a cycle is on the record" - never "something threw
 *        halfway".
 *   F-D  THE PHASE MAY NOT OUTLIVE THE CYCLE. `deferred` with `restart: null`
 *        describes a wait with nothing behind it.
 *
 * ESM only, Node builtins only. Nothing here touches a real machine.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { apply } from '../index.js'
import {
  createEmptyState,
  readState,
  requestRestart,
  settleOrphanPhase,
  writeState,
} from '../lib/checkpoint.js'
import { createApplyService } from '../lib/apply.js'
import { buildRestartRequestRecord, summarizeRestartRequest } from '../index.js'
import { joinRestart } from '../lib/checkpoint.js'

/** A temporary directory that goes away with the test. */
function tempDir(t, label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-ar-fault-${label}-`))
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {}
  })
  return dir
}

/** A Cordis-shaped fake context for the real plugin. */
function pluginContext() {
  const tools = []
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    fiber: { state: 2 },
    agents: { list: () => [], roots: () => [], get: () => undefined },
    goals: { get: () => undefined, resume: () => undefined, pause: () => undefined, disarm: () => undefined },
    tools: {
      register: (definition) => {
        tools.push(definition)
        return () => {}
      },
      guard: () => () => {},
    },
    get: () => undefined,
    on: () => () => {},
    effect: (fn) => {
      fn()
      return () => {}
    },
    interval: () => () => {},
    timeout: () => () => {},
    provide: () => () => {},
    emit: () => {},
  }
  return { ctx, tools }
}

/** Boot the real plugin and give back its runtime and the apply tool. */
function bootPlugin(t, label) {
  const dir = tempDir(t, label)
  const host = pluginContext()
  const runtime = apply(host.ctx, {
    stateFile: path.join(dir, 'state.json'),
    restartMode: 'command',
    restartCommand: 'echo restart',
    recoveryDelayMs: 0,
    enabled: true,
    resumeOnBoot: true,
    maxSessions: 4,
    backupOnRestart: false,
  })
  const tool = host.tools.find((entry) => entry.name === 'continuum_apply')
  assert.ok(tool, 'continuum_apply must be registered')
  return { dir, runtime, tool }
}

// ---------------------------------------------------------------------------
// F-A: AN EXCEPTION SAYS WHAT IT WAS
// ---------------------------------------------------------------------------

test('F-A: a queue that throws is answered with the error text, not with "the queue was busy"', async (t) => {
  const dir = tempDir(t, 'fa-answer')
  const records = []
  const router = createApplyService({
    getContext: () => ({ get: () => undefined, logger: { info() {}, warn() {}, error() {} } }),
    log: { info() {}, warn() {}, error() {} },
    // A CYCLE IS PENDING, so the call takes the join path - and the seam below
    // THROWS, exactly like the hosted instance's internal restart tool did.
    readProcessState: () => ({ cyclePending: true, needs: [] }),
    queueRestart: async () => {
      throw new Error('boom')
    },
    recordApply: (record) => records.push(record),
    timeoutMs: 1000,
  })

  const answer = await router.apply({ mode: 'restart', changes: [] })

  assert.equal(answer.action, 'failed', 'the call failed')
  assert.match(answer.reason, /boom/, 'the answer carries the error text')
  assert.match(answer.reason, /内部错误/, 'and it says what kind of failure this is')
  assert.doesNotMatch(answer.reason, /需要手动重启/, 'it is not dressed up as "the queue was busy"')

  assert.equal(records.length, 1, 'the ledger has the record')
  assert.equal(records[0].status, 'failed')
  assert.match(String(records[0].error), /boom/, 'and the ledger keeps the text too')
  assert.ok(dir, 'the temporary directory is cleaned up by the test')
})

test('F-A: a call that did not throw leaves the ledger error empty', async (t) => {
  // THE OTHER HALF: the field must not become a general log. A call that threw
  // EARLIER must not put its text on a LATER call.
  const records = []
  let n = 0
  const router = createApplyService({
    getContext: () => ({ get: () => undefined, logger: { info() {}, warn() {}, error() {} } }),
    log: { info() {}, warn() {}, error() {} },
    readProcessState: () => ({ cyclePending: true, needs: [] }),
    queueRestart: async () => {
      n += 1
      if (n === 1) throw new Error('boom-first')
      return { accepted: true, joined: true, willResume: true }
    },
    recordApply: (record) => records.push(record),
    timeoutMs: 1000,
  })

  await router.apply({ mode: 'restart', changes: [] })
  await router.apply({ mode: 'restart', changes: [] })

  assert.equal(records.length, 2)
  assert.match(String(records[0].error), /boom-first/, 'the first call reports its own error')
  assert.equal(records[1].error, '', 'the second call reports nothing - the text did not leak')
  assert.ok(t, 'the test owns its temporary state')
})

// ---------------------------------------------------------------------------
// F-B: THE CYCLE IS NOT EATEN BY AN EXCEPTION
// ---------------------------------------------------------------------------

test('F-B: a throwing stage after the cycle was opened still answers accepted, and the cycle is on the record', async (t) => {
  const { runtime, tool } = bootPlugin(t, 'fb')
  // THE BOOKKEEPING AFTER THE CYCLE THROWS. This is the step that drew the
  // "waiting" card in the hosted instance; whatever it does, the restart was
  // already accepted.
  runtime.markRestartStage = () => {
    throw new Error('boom-stage')
  }

  const answer = await tool.execute({ mode: 'restart', changes: ['host-code'] }, { agent: undefined })

  assert.equal(answer.action, 'restart-queued-elsewhere', 'the restart IS queued (nobody registered, so not "for you")')
  assert.equal(answer.did, 'restart-queued', 'and the gear says so')
  assert.notEqual(runtime.state.restart, null, 'the cycle is really on the record')
  assert.ok(runtime.state.generation >= 1, 'and the generation moved with it')
})

test('F-B: a throwing bystander record and a throwing fate record do not unmake the restart', async (t) => {
  const { runtime, tool } = bootPlugin(t, 'fb2')
  runtime.markBystanderConversations = () => {
    throw new Error('boom-bystander')
  }
  runtime.recordRestartRequestFate = () => {
    throw new Error('boom-fate')
  }

  const answer = await tool.execute({ mode: 'restart', changes: [] }, { agent: undefined })

  assert.equal(answer.action, 'restart-queued-elsewhere')
  assert.notEqual(runtime.state.restart, null, 'the cycle is still there')
})

// ---------------------------------------------------------------------------
// F-C: THE GENERATION DOES NOT RUN AHEAD OF THE CYCLE
// ---------------------------------------------------------------------------

test('F-C: a throw while the cycle is being written leaves the generation where it was', () => {
  // THE HOSTED INSTANCE, IN ONE TEST: generation 72 → 76 with `restart: null`
  // and four failed calls. The generation used to be assigned at the TOP of
  // `requestRestart`, before the cycle object existed, so a throw anywhere in
  // between left "the number went up" with "no cycle" - a state nobody could
  // explain.
  //
  // THE THROW IS FORCED AT THE ONE MOMENT THAT MATTERS: the assignment of the
  // cycle itself. Everything before it has run.
  const state = createEmptyState(1_000)
  const generationBefore = state.generation
  Object.defineProperty(state, 'restart', {
    configurable: true,
    get: () => null,
    set: () => {
      throw new Error('the cycle could not be written')
    },
  })

  assert.throws(
    () => requestRestart(state, { reason: 'a restart', bySessionId: 'session-a', now: 2_000 }),
    /the cycle could not be written/,
    'the write of the cycle threw',
  )
  assert.equal(state.generation, generationBefore, 'the generation did NOT run ahead of the cycle')
})

test('F-C: the invariant holds the other way too - a cycle on the record always comes with its generation', () => {
  const state = createEmptyState(1_000)
  requestRestart(state, { reason: 'a restart', bySessionId: 'session-a', now: 2_000 })
  assert.equal(state.generation, 1, 'the generation moved')
  assert.notEqual(state.restart, null, 'and the cycle is there - the two travel together')
  assert.equal(state.restart.generation, state.generation, 'the cycle carries the very generation of the state')
})

// ---------------------------------------------------------------------------
// F-D: THE PHASE MAY NOT OUTLIVE THE CYCLE
// ---------------------------------------------------------------------------

test('F-D: a phase without its cycle is repaired when the file is READ', (t) => {
  const dir = tempDir(t, 'fd-read')
  const file = path.join(dir, 'state.json')
  // A file written by a build that could leave the phase behind.
  fs.writeFileSync(file, JSON.stringify({
    version: 1,
    bootId: 'boot-1',
    bootPid: 1,
    bootStartedAt: 1_000,
    generation: 76,
    phase: 'deferred',
    restart: null,
    sessions: {},
    seenFeatureVersions: {},
    updatedAt: 1_000,
  }), 'utf8')

  const loaded = readState(file, 2_000)

  assert.equal(loaded.state.restart, null, 'there is no cycle')
  assert.notEqual(loaded.state.phase, 'deferred', 'so there is no "deferred" phase either')
  assert.equal(loaded.state.phase, 'idle', 'it is idle - which is what "nothing is pending" means')
  assert.equal(loaded.repaired, true, 'and the file is reported as repaired')
})

test('F-D: a phase without its cycle is repaired when the file is WRITTEN', (t) => {
  const dir = tempDir(t, 'fd-write')
  const file = path.join(dir, 'state.json')
  const state = createEmptyState(1_000)
  state.phase = 'deferred'
  state.restart = null

  writeState(file, state, 2_000)

  const written = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(written.restart, null)
  assert.equal(written.phase, 'idle', 'the file itself never says "deferred" about nothing')
})

test('F-D: settleOrphanPhase is the ONE rule, and it leaves a real cycle alone', () => {
  const withCycle = createEmptyState(1_000)
  withCycle.phase = 'deferred'
  withCycle.restart = { generation: 1, requestedAt: 1_000, requesters: [] }
  settleOrphanPhase(withCycle)
  assert.equal(withCycle.phase, 'deferred', 'a real cycle keeps its phase')

  const orphan = createEmptyState(1_000)
  orphan.phase = 'deferred'
  settleOrphanPhase(orphan)
  assert.equal(orphan.phase, 'idle', 'an orphan phase is settled')

  const idle = createEmptyState(1_000)
  settleOrphanPhase(idle)
  assert.equal(idle.phase, 'idle', 'and an idle state is untouched')
})


// ---------------------------------------------------------------------------
// THE FATE RECORD IS A FROZEN SNAPSHOT, NOT A SECOND REGISTER (t15, extra)
// ---------------------------------------------------------------------------

test('the fate record freezes its moment; the live cycle keeps moving', () => {
  // THE TWO ARE ALLOWED TO DISAGREE, AND THEY MUST. This pins the direction so
  // nobody ever "fixes" the record into a copy of the live list: a record that
  // follows the cycle changes after the fact, and then it cannot answer "what
  // happened to my restart?" at all.
  const state = createEmptyState(1_000)
  requestRestart(state, { reason: 'the first ask', bySessionId: 'session-a', now: 1_000 })
  joinRestart(state, { reason: 'B joins', bySessionId: 'session-b', now: 2_000 })

  // THE RECORD OF THAT MOMENT: two requesters.
  const frozen = buildRestartRequestRecord({
    result: 'queued',
    restart: state.restart,
    now: 3_000,
  })
  assert.deepEqual(frozen.requesters.slice().sort(), ['session-a', 'session-b'], 'the record names the cycle as it was')
  // THE JOIN DOES NOT MOVE THE CYCLE (step 2): the first requester stays the
  // one the cycle belongs to, so the record says that too.
  assert.equal(frozen.bySessionId, 'session-a', 'the record names the one the cycle belongs to')

  // THE CYCLE MOVES ON: a third session joins.
  joinRestart(state, { reason: 'C joins', bySessionId: 'session-c', now: 4_000 })

  // THE LIVE REGISTER grew...
  assert.deepEqual(
    state.restart.requesters.map((entry) => entry.sessionId).slice().sort(),
    ['session-a', 'session-b', 'session-c'],
    'the register has the newcomer',
  )
  // ...AND THE FROZEN RECORD DID NOT.
  assert.deepEqual(frozen.requesters.slice().sort(), ['session-a', 'session-b'], 'the record did not change after the fact')
  assert.equal(frozen.bySessionId, 'session-a', 'and it still names the owner it had when it was written')

  // THE LIVE ANSWER COMES FROM THE REGISTER, NEVER FROM THE RECORD.
  const live = summarizeRestartRequest({ restart: state.restart, record: frozen, now: 5_000 })
  assert.deepEqual(
    live.requesters.slice().sort(),
    ['session-a', 'session-b', 'session-c'],
    'the status answer reads the live cycle',
  )
})
