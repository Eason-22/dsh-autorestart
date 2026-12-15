/**
 * THE VERDICT OF A CALL IS ABOUT THAT CALL (2026-12-13, restart cycle, step 3).
 *
 * ONE CALL, ONE VERDICT. What the process still owes from an earlier call is
 * another session's business: it must not turn this call's answer into
 * "failed / nothing", and it must not take the pending cycle away from the
 * session that opened it.
 *
 * THE THREE FACTS THIS FILE PINS:
 *
 *   1. A has queued a restart. B calls `continuum_apply` with `mode=reload`
 *      and B's own plugin really IS swapped by the reload ⇒ B's answer is
 *      `reloaded` / `reload` with a non-empty `replaced` - NOT
 *      `failed` / `nothing`. (Before this step B got `failed`, because the
 *      leftover B did not cause was judged as B's failure.)
 *
 *   2. B's reason mentions A's leftover - but B's `did` is not affected by it,
 *      the pending cycle's `generation` does not move, and `bySessionId` is
 *      still A. B does not open a second cycle and does not take A's.
 *
 *   3. The ledger (`state.restart.needsProcess`) is de-duplicated and
 *      `continuum_status` can read it (`processNeeds`).
 *
 * AND THE RULE THAT MAKES IT SO: ONE rule, in ONE function
 * (`attributeLeftover` in lib/apply.js). The file below also pins that rule
 * on its own, so it cannot be duplicated into a second place.
 *
 * ESM only, Node builtins only. Nothing here touches a real machine.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  attributeLeftover,
  createApplyService,
  processNeedsFrom,
  writtenDuring,
} from '../lib/apply.js'
import {
  createEmptyState,
  joinRestart,
  processNeedsOf,
  recordProcessNeeds,
  requestRestart,
} from '../lib/checkpoint.js'
import { apply } from '../index.js'

/**
 * One loader entry: the plugin, the fiber that runs it (its uid IS the
 * instance) and the file it was loaded from.
 *
 * @param {string} id the entry id
 * @param {number} uid the uid of the instance that runs it
 * @param {string} filename the file the plugin was loaded from
 * @returns {object}
 */
const loaderEntry = (id, uid, filename) => ({
  id,
  fiber: { uid },
  subtree: { filename },
})

/**
 * A loader whose entries can change - that is what a reload does to it.
 *
 * @param {object[]} [initial] the entries before the reload
 * @returns {{ entries: () => object[], set: (next: object[]) => void }}
 */
function fakeLoader(initial = []) {
  let entries = initial
  return {
    entries: () => entries,
    set(next) {
      entries = next
    },
  }
}

/**
 * A fake `hmr` service.
 *
 * @param {object} [options]
 * @param {() => unknown} [options.reconcile] what `reconcileProfile` returns
 * @param {() => void} [options.onReload] runs inside the reload
 * @returns {object}
 */
function fakeHmr({ reconcile, onReload } = {}) {
  return {
    runExclusive(body) {
      return Promise.resolve().then(() => body())
    },
    reconcileProfile() {
      if (typeof onReload === 'function') onReload()
      if (typeof reconcile !== 'function') return { pending: [], restartReason: null }
      return reconcile()
    },
  }
}

/**
 * A fake context: `ctx.get` is Cordis' door for an OPTIONAL service.
 *
 * @param {object} [options]
 * @returns {object}
 */
function fakeCtx({ hmr, loader } = {}) {
  return {
    get(name) {
      if (name === 'hmr') return hmr
      if (name === 'loader') return loader
      return undefined
    },
  }
}

/**
 * The router, with every dependency faked.
 *
 * @param {object} [options]
 * @param {object} [options.hmr] the fake hot reload service
 * @param {object} [options.loader] the fake loader
 * @param {(request: object) => Promise<object>} [options.queueRestart] the fake restart queue
 * @param {{ cyclePending: boolean, needs: object[] }} [options.processState] the pending cycle
 * @param {(needs: object[]) => void} [options.reportNeeds] the ledger writer
 * @returns {{ router: { apply: Function }, queued: object[] }}
 */
function makeRouter({ hmr, loader, queueRestart, processState, reportNeeds } = {}) {
  const ctx = fakeCtx({ hmr, loader })
  const queued = []
  const router = createApplyService({
    getContext: () => ctx,
    log: { info() {}, warn() {}, error() {} },
    queueRestart: async (request) => {
      queued.push(request)
      if (typeof queueRestart === 'function') return queueRestart(request)
      return { accepted: true }
    },
    persist: () => {},
    timeoutMs: 1000,
    readProcessState: () => (typeof processState === 'function'
      ? processState()
      : (processState ?? { cyclePending: false, needs: [] })),
    reportNeeds: typeof reportNeeds === 'function' ? reportNeeds : () => {},
  })
  return { router, queued }
}

/* ------------------------------------------------------------------ *
 * ① THE RULE, ON ITS OWN (one place, one rule)
 * ------------------------------------------------------------------ */

test('the attribution rule: a leftover the process already owes is not this call\'s', () => {
  const attributed = attributeLeftover({
    pending: [{ url: 'dsh-test://module', reason: 'needs-a-new-process' }],
    restartReason: null,
    manifestChanged: [],
    replaced: ['dsh-b'],
    ledger: [{ plugin: 'dsh-test://module', kind: 'code' }],
    cyclePending: true,
  })

  assert.equal(attributed.mine.pending.length, 0, 'the leftover is not this call\'s')
  assert.equal(attributed.theirs.pending.length, 1, 'it belongs to the cycle that already owes it')
  assert.equal(attributed.theirs.pending[0].url, 'dsh-test://module')
})

test('the attribution rule: with no cycle pending, the leftover IS this call\'s', () => {
  const attributed = attributeLeftover({
    pending: [{ url: 'dsh-test://module', reason: 'needs-a-new-process' }],
    restartReason: null,
    manifestChanged: [],
    replaced: [],
    ledger: [],
    cyclePending: false,
  })

  assert.equal(attributed.mine.pending.length, 1, 'nobody else owes it, so this call does')
  assert.equal(attributed.theirs.pending.length, 0)
})

test('the attribution rule: a module written during THIS call is this call\'s even when a cycle is pending', () => {
  const attributed = attributeLeftover({
    pending: [{ url: 'dsh-test://module', reason: 'needs-a-new-process' }],
    restartReason: null,
    manifestChanged: [],
    replaced: [],
    ledger: [],
    cyclePending: true,
    diskChanged: new Set(['dsh-test://module']),
  })

  assert.equal(attributed.mine.pending.length, 1, 'the file was written during this call')
  assert.equal(attributed.theirs.pending.length, 0)
})

test('the attribution rule: the ledger names a need exactly once, whatever it is reported as', () => {
  const needs = processNeedsFrom({
    pending: [{ url: 'dsh-test://module', reason: 'needs-a-new-process' }],
    restartReason: null,
    manifestChanged: [],
    drifted: [],
  })
  assert.deepEqual(needs, [
    { plugin: 'dsh-test://module', kind: 'code', reason: 'needs-a-new-process' },
  ])
})

test('what was written during this call: a file written before the window is not this call\'s', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-written-during-'))
  try {
    const file = path.join(dir, 'module.js')
    fs.writeFileSync(file, 'export const a = 1\n')
    const old = new Date(Date.now() - 60_000)
    fs.utimesSync(file, old, old)

    const before = writtenDuring({ urls: [`file:///${file.replace(/\\/g, '/')}`], since: Date.now() })
    assert.equal(before.size, 0, 'the file was written before the window: not this call\'s doing')

    const now = new Date()
    fs.utimesSync(file, now, now)
    const during = writtenDuring({ urls: [`file:///${file.replace(/\\/g, '/')}`], since: Date.now() - 1000 })
    assert.equal(during.size, 1, 'the file was written inside the window: this call\'s doing')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

/* ------------------------------------------------------------------ *
 * ② A QUEUED RESTART DOES NOT JUDGE ANOTHER CALL
 * ------------------------------------------------------------------ */

test('A queued a restart; B calls mode=reload and B\'s plugin really is swapped ⇒ B is "reloaded", not "failed"', async () => {
  // A's leftover: a module that only a new process can load. It is the
  // PENDING CYCLE that owes it - not B.
  const hmr = fakeHmr({
    reconcile: async () => ({
      pending: [{ url: 'dsh-test://module', reason: 'needs-a-new-process' }],
      restartReason: null,
    }),
  })
  const loader = fakeLoader([loaderEntry('dsh-b', 1, 'C:/plugins/dsh-b/index.js')])
  const { router, queued } = makeRouter({
    hmr,
    loader,
    // THE CYCLE IS PENDING: A asked for a restart and it is on its way.
    processState: { cyclePending: true, needs: [{ plugin: 'dsh-test://module', kind: 'code' }] },
    queueRestart: async () => ({ accepted: false, reason: 'already-queued' }),
  })
  // B's own plugin IS swapped by the reload.
  hmr.reconcileProfile = () => {
    loader.set([loaderEntry('dsh-b', 2, 'C:/plugins/dsh-b/index.js')])
    return { pending: [{ url: 'dsh-test://module', reason: 'needs-a-new-process' }], restartReason: null }
  }

  const answer = await router.apply({ changes: ['client-code'], mode: 'reload' })

  assert.equal(answer.action, 'reloaded', 'B\'s call did what B asked for')
  assert.equal(answer.did, 'reload', 'and the gear it ran on')
  assert.deepEqual(answer.replaced, ['dsh-b'], 'B\'s own plugin really was swapped')
  assert.equal(queued.length, 0, 'B queued no restart: the leftover was not B\'s')
})

test('B\'s reason mentions A\'s leftover, but B\'s did is not affected and the cycle keeps its identity', async () => {
  const state = createEmptyState(1_000)
  // A OPENS THE CYCLE.
  requestRestart(state, { reason: 'A needs a new process', bySessionId: 'session-a', now: 1_000 })
  const generationBefore = state.generation

  const hmr = fakeHmr({
    reconcile: async () => ({
      pending: [{ url: 'dsh-test://module', reason: 'needs-a-new-process' }],
      restartReason: null,
    }),
  })
  const loader = fakeLoader([loaderEntry('dsh-b', 1, 'C:/plugins/dsh-b/index.js')])
  const { router } = makeRouter({
    hmr,
    loader,
    processState: () => ({ cyclePending: true, needs: processNeedsOf(state) }),
    queueRestart: async () => ({ accepted: false, reason: 'already-queued' }),
  })
  hmr.reconcileProfile = () => {
    loader.set([loaderEntry('dsh-b', 2, 'C:/plugins/dsh-b/index.js')])
    return { pending: [{ url: 'dsh-test://module', reason: 'needs-a-new-process' }], restartReason: null }
  }

  const answer = await router.apply({ changes: ['client-code'], mode: 'reload' })

  // ① B'S REASON MENTIONS A'S LEFTOVER.
  assert.match(answer.reason, /dsh-test:\/\/module/, 'the leftover is said out loud')
  assert.match(answer.reason, /跟这次调用无关/, 'and it is said as somebody else\'s')
  // ② B'S `did` IS NOT AFFECTED BY IT.
  assert.equal(answer.did, 'reload', 'B did a reload')
  assert.equal(answer.action, 'reloaded', 'and the verdict is about B')
  // ③ THE CYCLE KEEPS ITS IDENTITY.
  assert.equal(state.generation, generationBefore, 'the generation did not move')
  assert.equal(state.restart.bySessionId, 'session-a', 'the cycle still belongs to A')
})

test('B\'s own leftover still queues a restart for B - the isolation does not swallow a real failure', async () => {
  const hmr = fakeHmr({
    reconcile: async () => ({
      pending: [{ url: 'dsh-test://b-module', reason: 'needs-a-new-process' }],
      restartReason: null,
    }),
  })
  const loader = fakeLoader([loaderEntry('dsh-b', 1, 'C:/plugins/dsh-b/index.js')])
  const { router, queued } = makeRouter({
    hmr,
    loader,
    // A CYCLE IS PENDING, BUT IT DOES NOT OWE B'S MODULE.
    processState: { cyclePending: true, needs: [{ plugin: 'dsh-test://a-module', kind: 'code' }] },
    queueRestart: async () => ({ accepted: true, willResume: true }),
  })

  const answer = await router.apply({ changes: ['host-code'] })

  assert.equal(answer.action, 'restart-queued', 'B\'s own leftover is still B\'s failure')
  assert.equal(queued.length, 1, 'and it queues a restart')
})

/* ------------------------------------------------------------------ *
 * ③ THE LEDGER
 * ------------------------------------------------------------------ */

test('the ledger is de-duplicated and `continuum_status` can read it', () => {
  const state = createEmptyState(1_000)
  requestRestart(state, { reason: 'a restart', bySessionId: 'session-a', now: 1_000 })

  const added = recordProcessNeeds(state, {
    entries: [
      { plugin: 'dsh-x', kind: 'manifest', reason: 'the manifest was written under this process' },
      { plugin: 'dsh-x', kind: 'manifest', reason: 'the same need, reported again' },
      { plugin: 'dsh-y', kind: 'code', reason: 'a module the host cannot swap' },
    ],
    reportedBy: 'session-a',
    now: 2_000,
  })

  assert.equal(added.length, 2, 'the same need reported twice is ONE entry')
  const needs = processNeedsOf(state)
  assert.equal(needs.length, 2)
  assert.equal(needs[0].plugin, 'dsh-x')
  assert.equal(needs[0].kind, 'manifest')
  assert.equal(needs[0].reportedBy, 'session-a', 'the first reporter keeps the record')
  assert.equal(needs[0].firstSeen, 2_000, 'and the first moment it was seen')
  assert.equal(needs[1].plugin, 'dsh-y')

  // THE LEDGER SURVIVES A NEW CYCLE: the process still owes it.
  requestRestart(state, { reason: 'another restart', bySessionId: 'session-b', now: 3_000 })
  assert.equal(processNeedsOf(state).length, 2, 'a new cycle does not settle the old debt')
})

test('a join does not move the cycle, and it adds what it brings', () => {
  const state = createEmptyState(1_000)
  requestRestart(state, { reason: 'A needs a new process', bySessionId: 'session-a', now: 1_000 })
  const generation = state.generation
  const requestedAt = state.restart.requestedAt

  const joined = joinRestart(state, {
    reason: 'B joins',
    bySessionId: 'session-b',
    now: 2_000,
    needsProcess: [{ plugin: 'dsh-z', kind: 'manifest', reason: 'a manifest' }],
    reportedBy: 'session-b',
  })

  assert.notEqual(joined, null, 'the join happened')
  assert.equal(state.generation, generation, 'the join does not bump the generation')
  assert.equal(state.restart.requestedAt, requestedAt, 'and it does not move the moment it was asked for')
  assert.equal(state.restart.bySessionId, 'session-a', 'the first requester keeps the cycle')
  assert.deepEqual(
    state.restart.requesters.map((item) => item.sessionId),
    ['session-b', 'session-a'],
    'the joiner is registered as a participant',
  )
  assert.equal(processNeedsOf(state).length, 1, 'what the join brought is added to the ledger')
  assert.equal(processNeedsOf(state)[0].plugin, 'dsh-z')
})

test('the ledger key exists only when there is something in it', () => {
  const state = createEmptyState(1_000)
  requestRestart(state, { reason: 'a restart', bySessionId: 'session-a', now: 1_000 })
  assert.equal(state.needsProcess, undefined, 'a process that owes nothing carries no ledger')

  recordProcessNeeds(state, {
    entries: [{ plugin: 'dsh-x', kind: 'drift', reason: 'the copy differs' }],
    reportedBy: 'session-a',
    now: 2_000,
  })
  assert.equal(Array.isArray(state.needsProcess), true, 'and it appears when there is a need')
})

test('the ledger survives the write and the read: what the file carries is what the reader sees', () => {
  const state = createEmptyState(1_000)
  requestRestart(state, { reason: 'a restart', bySessionId: 'session-a', now: 1_000 })
  recordProcessNeeds(state, {
    entries: [{ plugin: 'dsh-x', kind: 'manifest', reason: 'a manifest' }],
    reportedBy: 'session-a',
    now: 2_000,
  })
  const written = JSON.parse(JSON.stringify(state))
  assert.equal(written.needsProcess.length, 1, 'the ledger is in the file')
  assert.equal(written.needsProcess[0].plugin, 'dsh-x')
})

test('THE LEDGER EXISTS WITHOUT A CYCLE (review F2): a drift is recorded even though it never queues a restart', () => {
  // THE BUG THIS PINS (2026-12-13, review F2).
  //
  // The ledger used to live on the cycle (`state.restart.needsProcess`), and a
  // cycle that had not been opened yet had nowhere to write the debt. A DRIFT
  // never queues a restart - by design, a reinstall is what settles it - so
  // that debt could never be recorded, and `continuum_status.processNeeds` was
  // empty for ever.
  //
  // The container now exists with or without a cycle.
  const state = createEmptyState(1_000)
  assert.equal(state.restart, null, 'there is NO cycle here')

  const added = recordProcessNeeds(state, {
    entries: [{ plugin: 'dsh-drifted', kind: 'drift', reason: 'the installed copy differs from the source' }],
    reportedBy: 'session-a',
    now: 2_000,
  })

  assert.equal(added.length, 1, 'the drift was recorded')
  assert.equal(processNeedsOf(state).length, 1, 'and it is readable')
  assert.equal(processNeedsOf(state)[0].plugin, 'dsh-drifted')
  assert.equal(processNeedsOf(state)[0].kind, 'drift')
})

/* ------------------------------------------------------------------ *
 * ④ THE LEDGER IS READABLE BY `continuum_status`
 * ------------------------------------------------------------------ */

/**
 * A fake Cordis context: it registers the tools, so the REAL
 * `continuum_status` can be driven.
 *
 * @returns {object}
 */
function fakeCordisContext() {
  const tools = []
  const previousProfileDir = process.env.DSH_PROFILE_DIR
  const ctx = {
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    fiber: { state: 2 },
    agents: { list: () => [], roots: () => [], get: () => undefined },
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
    get: () => undefined,
  }
  return {
    ctx,
    tools,
    restore() {
      if (previousProfileDir === undefined) delete process.env.DSH_PROFILE_DIR
      else process.env.DSH_PROFILE_DIR = previousProfileDir
    },
  }
}

test('`continuum_status` reports the ledger as `processNeeds`', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-process-needs-'))
  const stateFile = path.join(dir, 'state.json')
  const profile = path.join(dir, 'profile')
  fs.mkdirSync(profile, { recursive: true })
  const harness = fakeCordisContext()
  process.env.DSH_PROFILE_DIR = profile
  t.after(() => {
    harness.restore()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  const runtime = apply(harness.ctx, {
    restartMode: 'command',
    restartCommand: 'echo restart',
    rollbackTimeoutMs: 1000,
    stateFile,
    recoveryDelayMs: 0,
    enabled: true,
    resumeOnBoot: false,
  })
  const status = harness.tools.find((tool) => tool.name === 'continuum_status')
  assert.ok(status, 'the status tool is registered')

  // NO CYCLE: the process owes nothing.
  const before = status.execute({})
  assert.deepEqual(before.processNeeds, [], 'a process that owes nothing reports an empty ledger')

  // A CYCLE WITH A NEED IN IT.
  requestRestart(runtime.state, { reason: 'a restart', bySessionId: 'session-a', now: Date.now() })
  recordProcessNeeds(runtime.state, {
    entries: [
      { plugin: 'dsh-x', kind: 'manifest', reason: 'the manifest was written under this process' },
      { plugin: 'dsh-y', kind: 'code', reason: 'a module the host cannot swap' },
    ],
    reportedBy: 'session-a',
    now: Date.now(),
  })
  runtime.persist()

  const after = status.execute({})
  assert.equal(after.processNeeds.length, 2, 'the ledger is reported')
  assert.equal(after.processNeeds[0].plugin, 'dsh-x')
  assert.equal(after.processNeeds[0].kind, 'manifest')
  assert.equal(after.processNeeds[1].plugin, 'dsh-y')
  // AND THE SCHEMA DECLARES IT: an undeclared key makes the whole tool
  // answer "invalid output".
  const properties = status.output?.schema?.properties
    ?? status.output?.jsonSchema?.properties
    ?? null
  assert.ok(properties !== null, 'the output schema is readable')
  assert.ok(Object.prototype.hasOwnProperty.call(properties, 'processNeeds'), 'the schema declares `processNeeds`')
})
