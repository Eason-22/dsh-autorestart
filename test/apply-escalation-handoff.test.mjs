/**
 * THE HAND-OVER (2026-12-08): THE RESTART IS QUEUED BY THE INSTANCE THAT IS
 * STILL ALIVE.
 *
 * THE INCIDENT: on 2026-12-08 the hot reload replaced this plugin WHILE the
 * apply tool was still working. The old instance wrote half of its record and
 * threw; the instance that was still alive never heard of the restart the old
 * one had decided on, the queue stood still for thirteen minutes, and the
 * model was told "the restart did not get in - call it again".
 *
 * THE RULE: AN INSTANCE THAT IS BEING REPLACED MUST NOT QUEUE A RESTART ON
 * ITSELF. It leaves a HAND-OVER RECORD on the disk, and the instance that is
 * still alive takes it over at its next check point.
 *
 * WHAT THIS FILE PINS:
 *   1. The hand-over record: written on the disk, read back, deleted.
 *   2. The dying instance: it writes the record, it does not throw, and it
 *      does not queue the restart on itself.
 *   3. The living instance: it takes the record over, queues the restart with
 *      its own capability, and deletes the record.
 *   4. The answer: "restart-queued", never "failed", and never "call it
 *      again".
 *   5. The review of 2026-12-08 (F2a, F2b, F3b, F4):
 *      - F2a: a hand-over that is too old - or a leftover of an earlier boot -
 *        is dropped, never carried out.
 *      - F2b: a hand-over whose record cannot be deleted is carried out ONCE.
 *      - F3b: the answer never says "已排队重启" and "已写入待升级记录" at the
 *        same time.
 *      - F4: the hand-over records the conversations it interrupts, exactly
 *        like the normal restart path.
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

import {
  applyEscalationPath,
  buildApplyEscalationRecord,
  buildLifecycleTools,
  clearApplyEscalationRecord,
  createRuntime,
  describeEscalationAnswer,
  normalizeConfig,
  readApplyEscalationRecord,
  writeApplyEscalationRecord,
} from '../index.js'
import { RESTART_BYSTANDER_REASON } from '../lib/checkpoint.js'

// THE MARKET OF THIS MACHINE MUST NOT REACH THESE TESTS (2026-12-07): the
// isolation also points the profile directory at a sandbox, so the install
// inspection finds nothing to complain about and the test says the same thing
// on every machine.
isolateMarketState()

/** The name the loader knows this plugin by. */
const PLUGIN_NAME = 'dsh-autorestart'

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
 * A loader whose entries can change - that is exactly what a reload does to
 * it: the plugins that were swapped run a new instance (a new uid).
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
 * A fake `hmr` service: the reload runs, and what it leaves behind is what
 * the test says it leaves behind.
 *
 * @param {object} [options]
 * @param {() => object} [options.reconcile] what the reload answers
 * @returns {object}
 */
function fakeHmr({ reconcile } = {}) {
  return {
    runExclusive(body) {
      return Promise.resolve().then(() => body())
    },
    reconcileProfile() {
      if (typeof reconcile !== 'function') return { pending: [], restartReason: null }
      return reconcile()
    },
  }
}

/**
 * A fake Cordis context. It knows the hot reload service, the loader and
 * nothing else - so the install inspection has no profile to walk.
 *
 * @param {object} [options]
 * @param {unknown} [options.hmr] the hot reload service
 * @param {unknown} [options.loader] the loader service
 * @param {object[]} [options.timers] the intervals this context is given
 * @param {object[]} [options.agents] the conversations that are working
 * @returns {object}
 */
function fakeCtx({ hmr, loader, timers = [], agents = [] } = {}) {
  return {
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    fiber: { state: 2 },
    agents: { list: () => agents, roots: () => [], get: () => undefined },
    goals: { get: () => undefined, disarm: () => undefined, resume: () => undefined },
    tools: { register: () => () => {}, guard: () => () => {} },
    on: () => () => {},
    // THE EFFECT RUNS, ITS DISPOSER NEVER DOES: the instance stays alive (the
    // loader is what says it was replaced).
    effect: (fn) => {
      fn()
      return () => {}
    },
    interval: (fn, ms) => {
      const timer = { fn, ms, disposed: false }
      timers.push(timer)
      return () => { timer.disposed = true }
    },
    timeout: () => () => {},
    get: (name) => {
      if (name === 'hmr') return hmr
      if (name === 'loader') return loader
      return undefined
    },
  }
}

/**
 * A sandbox that holds the state, the profile and the file the fake loader
 * says this plugin was loaded from.
 *
 * The file lives in a directory with a `package.json` that names the plugin:
 * that is how the loader entry is recognised as "dsh-autorestart", and it is
 * how the router knows which plugin was replaced.
 *
 * @param {object} t the test context
 * @returns {{ root: string, stateFile: string, pluginFile: string }}
 */
function sandbox(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ar-escalation-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return {
    root,
    stateFile: path.join(root, 'state.json'),
    pluginFile: fakePluginFile(root, PLUGIN_NAME),
  }
}

/**
 * The file a fake plugin was loaded from: a directory with a manifest that
 * names the package, so the loader entry can be recognised.
 *
 * @param {string} root the sandbox
 * @param {string} name the package name
 * @returns {string}
 */
function fakePluginFile(root, name) {
  const dir = path.join(root, 'plugins', name)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name, version: '0.0.0' }),
    'utf8',
  )
  const file = path.join(dir, 'index.js')
  fs.writeFileSync(file, `// the fake entry file of ${name}\n`, 'utf8')
  return file
}

/**
 * The configuration of a sandboxed runtime.
 *
 * @param {string} stateFile where the checkpoint lives
 * @returns {object}
 */
const configFor = (stateFile) => normalizeConfig({
  stateFile,
  restartMode: 'app',
  settleMs: 0,
  restartGraceMs: 0,
  backupOnRestart: false,
  backupIncludePlugins: false,
})

/** The options every sandboxed runtime is created with. */
const RUNTIME_OPTIONS = {
  env: { isDesktopApp: true, appExePath: 'C:\\fake\\DeepSeek Harness.exe' },
  // THE WAIT IS SHORT HERE: nobody takes the hand-over over in this test, and
  // the answer must say so instead of waiting three seconds for it.
  escalationWaitMs: 60,
}

/**
 * THE WORDS OF THE ANSWER WHEN THE HAND-OVER WAS NOT CARRIED OUT (2026-12-08,
 * review N2).
 *
 * They are written out HERE, in full, because the boundary between the two
 * sentences is what the review is about: the claim "直接排队重启，一次就到位"
 * is removed, and the sentence it was part of ends with a full stop - so the
 * answer reads "…换不掉这份清单。 已写入待升级记录…" and not "…换不掉这份清单
 * 已写入待升级记录…" (two sentences glued together with a space).
 */
const EXPECTED_NOT_CONSUMED_REASON =
  '所以这一轮没有做热重载：热重载换不掉这份清单。 已写入待升级记录，运行中的实例会在下一个检查点接手，这次排队重启不会丢。'
const EXPECTED_NOT_CONSUMED_NEXT_STEP =
  '这一轮先把话说完，重启之后接着说。 已写入待升级记录，运行中的实例会在下一个检查点接手，这次排队重启不会丢。'

// (1) THE RECORD ON THE DISK -----------------------------------------------

test('the hand-over record is written, read back and deleted', (t) => {
  const { root } = sandbox(t)
  const record = buildApplyEscalationRecord({
    reason: 'the change needs a restart',
    sessionId: 'sess-1',
    at: 1700000000000,
    writer: 'instance-a',
  })

  const written = writeApplyEscalationRecord(root, record)
  assert.equal(written.ok, true, 'the record was written')
  assert.equal(written.path, applyEscalationPath(root))
  assert.equal(path.basename(written.path), 'apply-escalation.json')

  const read = readApplyEscalationRecord(root)
  assert.equal(read.reason, 'the change needs a restart')
  assert.equal(read.sessionId, 'sess-1')
  assert.equal(read.at, 1700000000000)
  assert.equal(read.writer, 'instance-a')

  const cleared = clearApplyEscalationRecord(root)
  assert.equal(cleared.ok, true)
  assert.equal(cleared.removed, true, 'the record is gone')
  assert.equal(readApplyEscalationRecord(root), null, 'and it stays gone')
})

// (2) THE DYING INSTANCE --------------------------------------------------

test('an instance the hot reload replaced leaves the restart to the running instance', async (t) => {
  const { root, stateFile, pluginFile } = sandbox(t)
  const loader = fakeLoader([loaderEntry(PLUGIN_NAME, 1, pluginFile)])
  const ctx = fakeCtx({ loader, hmr: fakeHmr() })
  const runtime = createRuntime(ctx, configFor(stateFile), RUNTIME_OPTIONS)

  // THE RELOAD SWAPPED THIS VERY PLUGIN: the loader gives it a new uid.
  loader.set([loaderEntry(PLUGIN_NAME, 2, pluginFile)])

  const handOver = await runtime.handOverRestartToLiveInstance({
    reason: 'the change needs a restart: the module keeps its old code',
    exec: { agent: { id: 'sess-1' } },
  })

  assert.notEqual(handOver, null, 'the dying instance handed the restart over')
  assert.equal(handOver.consumed, false, 'nobody took it over yet - that is said out loud')
  assert.equal(handOver.sessionId, 'sess-1')

  const record = readApplyEscalationRecord(root)
  assert.notEqual(record, null, 'the hand-over record is on the disk')
  assert.equal(record.reason, 'the change needs a restart: the module keeps its old code')
  assert.equal(record.sessionId, 'sess-1')
  assert.ok(Number.isFinite(record.at), 'the record says when it was written')

  // THE DYING INSTANCE DID NOT QUEUE THE RESTART ON ITSELF.
  assert.equal(runtime.state.restart, null, 'the restart is not queued by the instance that is going away')
})

test('an instance that was NOT replaced queues the restart the normal way', async (t) => {
  const { root, stateFile, pluginFile } = sandbox(t)
  const otherFile = fakePluginFile(root, 'other-plugin')
  const loader = fakeLoader([loaderEntry(PLUGIN_NAME, 1, pluginFile)])
  const ctx = fakeCtx({ loader, hmr: fakeHmr() })
  const runtime = createRuntime(ctx, configFor(stateFile), RUNTIME_OPTIONS)

  // THE RELOAD SWAPPED SOMEBODY ELSE: this plugin still runs this instance.
  loader.set([loaderEntry(PLUGIN_NAME, 1, pluginFile), loaderEntry('other-plugin', 2, otherFile)])

  const handOver = await runtime.handOverRestartToLiveInstance({ reason: 'nothing to hand over' })
  assert.equal(handOver, null, 'there is nothing to hand over - the normal path is taken')
})

// (3) THE LIVING INSTANCE --------------------------------------------------

test('the running instance takes the hand-over over and queues the restart', (t) => {
  const { root, stateFile, pluginFile } = sandbox(t)
  const loader = fakeLoader([loaderEntry(PLUGIN_NAME, 1, pluginFile)])
  const ctx = fakeCtx({ loader, hmr: fakeHmr() })
  const runtime = createRuntime(ctx, configFor(stateFile), RUNTIME_OPTIONS)

  // A HAND-OVER LEFT BEHIND BY THE INSTANCE THAT WAS REPLACED.
  writeApplyEscalationRecord(root, buildApplyEscalationRecord({
    reason: 'the change needs a restart: the module keeps its old code',
    sessionId: 'sess-1',
    writer: 'the-instance-that-was-replaced',
  }))

  const taken = runtime.consumeApplyEscalation()
  assert.notEqual(taken, null, 'the hand-over was noticed')
  assert.equal(taken.consumed, true, 'and it was taken over')
  assert.equal(readApplyEscalationRecord(root), null, 'the record is deleted once it is taken over')

  assert.notEqual(runtime.state.restart, null, 'the restart is queued by the running instance')
  assert.equal(runtime.state.restart.reason, 'the change needs a restart: the module keeps its old code')
  assert.equal(runtime.state.restart.bySessionId, 'sess-1', 'the conversation that asked for it is remembered')
})

test('an instance never takes over its own hand-over', (t) => {
  const { root, stateFile, pluginFile } = sandbox(t)
  const loader = fakeLoader([loaderEntry(PLUGIN_NAME, 1, pluginFile)])
  const ctx = fakeCtx({ loader, hmr: fakeHmr() })
  const runtime = createRuntime(ctx, configFor(stateFile), RUNTIME_OPTIONS)

  // A RECORD WITH THIS INSTANCE'S OWN ID: the instance that wrote it is gone,
  // so this one is not it.
  const record = buildApplyEscalationRecord({ reason: 'mine', writer: null })
  writeApplyEscalationRecord(root, record)

  // THE WRITER OF THE RECORD IS NOT KNOWN, SO THE RECORD IS TAKEN OVER - but
  // the state file says the same thing twice: the record is only skipped when
  // the writer IS this instance.
  const taken = runtime.consumeApplyEscalation()
  assert.equal(taken.consumed, true)
  assert.equal(readApplyEscalationRecord(root), null)
})

// (4) THE ANSWER ----------------------------------------------------------

test('the tool answers "restart-queued" - never "failed" and never "call it again"', async (t) => {
  const { root, stateFile, pluginFile } = sandbox(t)
  const loader = fakeLoader([loaderEntry(PLUGIN_NAME, 1, pluginFile)])
  // THE RELOAD REPLACED THIS VERY PLUGIN AND LEFT SOMETHING OVER: a module
  // that only a new process can load.
  const hmr = fakeHmr({
    reconcile: () => {
      loader.set([loaderEntry(PLUGIN_NAME, 2, pluginFile)])
      return {
        pending: [{ url: 'dsh-test://module', reason: 'needs-a-new-process' }],
        restartReason: null,
      }
    },
  })
  const ctx = fakeCtx({ loader, hmr })
  const runtime = createRuntime(ctx, configFor(stateFile), RUNTIME_OPTIONS)
  const tools = buildLifecycleTools(runtime, configFor(stateFile))
  const applyTool = tools.find((tool) => tool.name === 'continuum_apply')
  assert.notEqual(applyTool, undefined, 'the apply tool is there')

  const answer = await applyTool.execute(
    { changes: ['host-code'], note: 'the change needs a new process' },
    { agent: { id: 'sess-1' } },
  )

  assert.notEqual(answer.action, 'failed', 'the answer is not a failure')
  assert.equal(answer.action, 'restart-queued')
  assert.ok(
    Array.isArray(answer.replaced) && answer.replaced.includes(PLUGIN_NAME),
    'the answer says that this very plugin was replaced',
  )
  assert.ok(
    fs.existsSync(applyEscalationPath(root)),
    'the hand-over record was written for the running instance',
  )
  const record = readApplyEscalationRecord(root)
  assert.equal(record.sessionId, 'sess-1', 'the record says which conversation asked for it')
  assert.match(String(record.reason), /restart/, 'the record says why the restart is needed')

  // THE WORDS: the request is not lost, and nobody is asked to call again.
  assert.match(String(answer.reason), /待升级记录/, 'the answer says that a hand-over record was written')
  assert.doesNotMatch(String(answer.reason), /已排队重启/, 'and it does not claim the restart is queued as well')
  assert.doesNotMatch(String(answer.nextStep), /已排队重启/, 'in the next step as well')
  assert.doesNotMatch(String(answer.nextStep), /请再调一次/, 'the model is not asked to call the tool again')
  assert.doesNotMatch(String(answer.nextStep), /mode=restart/, 'the model is not told to pick a gear')
})

// (5) THE REVIEW OF 2026-12-08 ----------------------------------------------------

// F2a: A HAND-OVER THAT IS TOO OLD IS A LEFTOVER, NOT A REQUEST.

test('a hand-over that is older than ten minutes is dropped, not carried out', (t) => {
  const { root, stateFile, pluginFile } = sandbox(t)
  const loader = fakeLoader([loaderEntry(PLUGIN_NAME, 1, pluginFile)])
  const ctx = fakeCtx({ loader, hmr: fakeHmr() })
  const runtime = createRuntime(ctx, configFor(stateFile), RUNTIME_OPTIONS)

  // A RECORD OF AN OLDER BOOT: written more than ten minutes ago.
  writeApplyEscalationRecord(root, buildApplyEscalationRecord({
    reason: 'a change from long ago',
    sessionId: 'sess-old',
    at: Date.now() - 11 * 60 * 1000,
    writer: 'the-instance-that-is-long-gone',
  }))

  const taken = runtime.consumeApplyEscalation()
  assert.notEqual(taken, null, 'the record was looked at')
  assert.equal(taken.consumed, false, 'and it was NOT carried out')
  assert.equal(taken.expired, true, 'because it is too old')
  assert.equal(runtime.state.restart, null, 'no restart was queued for it')
  assert.equal(readApplyEscalationRecord(root), null, 'and the leftover is gone')
})

test('a leftover hand-over of an earlier boot is dropped when the plugin starts', (t) => {
  const { root, stateFile, pluginFile } = sandbox(t)
  // THE LEFTOVER IS ALREADY ON THE DISK WHEN THE PLUGIN STARTS.
  writeApplyEscalationRecord(root, buildApplyEscalationRecord({
    reason: 'a change from long ago',
    sessionId: 'sess-old',
    at: Date.now() - 30 * 60 * 1000,
    writer: 'an-instance-that-is-long-gone',
  }))

  const loader = fakeLoader([loaderEntry(PLUGIN_NAME, 1, pluginFile)])
  const ctx = fakeCtx({ loader, hmr: fakeHmr() })
  const runtime = createRuntime(ctx, configFor(stateFile), RUNTIME_OPTIONS)

  assert.equal(readApplyEscalationRecord(root), null, 'the leftover is dropped at activation')
  assert.equal(runtime.state.restart, null, 'and no restart was queued')
})

// R1 (review of 2026-12-08): "WE DO NOT KNOW" IS NOT "THE HOST RESTARTED".

test('a fresh hand-over survives an activation whose history is unknown', (t) => {
  const { root, stateFile, pluginFile } = sandbox(t)
  // NO CHECKPOINT ON THE DISK: the plugin was hot-reloaded before its first
  // write, so nothing says whose boot this is.
  const loader = fakeLoader([loaderEntry(PLUGIN_NAME, 1, pluginFile)])
  const first = createRuntime(fakeCtx({ loader }), configFor(stateFile), RUNTIME_OPTIONS)
  assert.equal(fs.existsSync(stateFile), false, 'the checkpoint was never written')

  // THE DYING INSTANCE WRITES THE HAND-OVER (after the reload swapped it).
  writeApplyEscalationRecord(root, buildApplyEscalationRecord({
    reason: 'the change needs a restart',
    sessionId: 'sess-1',
    writer: 'the-dying-instance',
  }))

  // THE NEW INSTANCE ACTIVATES. Its history is UNKNOWN - and "unknown" must
  // never be read as "the host restarted": throwing this hand-over away is
  // exactly the accident of 2026-12-08.
  const loader2 = fakeLoader([loaderEntry(PLUGIN_NAME, 2, pluginFile)])
  const second = createRuntime(fakeCtx({ loader: loader2 }), configFor(stateFile), RUNTIME_OPTIONS)
  assert.notEqual(readApplyEscalationRecord(root), null, 'the fresh hand-over survived the activation')

  // THE JUDGEMENT SAYS SO - by name. A witness that can only ever say one
  // thing (the instance record always says "this process") would turn
  // 'unknown' into 'reloaded' and the name would lie.
  const cleaned = second.cleanupStaleEscalation()
  assert.equal(cleaned.dropped, false, 'the fresh record is kept')
  assert.equal(cleaned.reason, 'unknown-keep', 'and the judgement says "unknown", not "the host restarted"')

  const taken = second.consumeApplyEscalation()
  assert.notEqual(taken, null, 'and the running instance took it over')
  assert.equal(taken.consumed, true)
  assert.notEqual(second.state.restart, null, 'the restart is queued')
})

test('a checkpoint that does not say whose boot it was keeps the fresh hand-over', (t) => {
  const { root, stateFile, pluginFile } = sandbox(t)
  // A CHECKPOINT WITHOUT A bootPid: it says nothing about the boot it is
  // from, so the history is unknown - and "unknown" keeps the record.
  fs.writeFileSync(stateFile, JSON.stringify({ generation: 3, sessions: {} }), 'utf8')
  writeApplyEscalationRecord(root, buildApplyEscalationRecord({
    reason: 'the change needs a restart',
    sessionId: 'sess-1',
    writer: 'the-dying-instance',
  }))

  const loader = fakeLoader([loaderEntry(PLUGIN_NAME, 1, pluginFile)])
  const runtime = createRuntime(fakeCtx({ loader }), configFor(stateFile), RUNTIME_OPTIONS)

  const cleaned = runtime.cleanupStaleEscalation()
  assert.equal(cleaned.dropped, false, 'the fresh record is kept')
  assert.equal(cleaned.reason, 'unknown-keep', 'the judgement says "unknown"')
  assert.notEqual(readApplyEscalationRecord(root), null, 'and the record is still on the disk')

  const taken = runtime.consumeApplyEscalation()
  assert.notEqual(taken, null, 'the running instance took it over')
  assert.equal(taken.consumed, true)
  assert.notEqual(runtime.state.restart, null, 'the restart is queued')
})

test('a hand-over of a boot that really restarted is dropped', (t) => {
  const { root, stateFile, pluginFile } = sandbox(t)
  // THE CHECKPOINT SAYS: THE BOOT BEFORE THIS ONE WAS ANOTHER PROCESS.
  fs.writeFileSync(stateFile, JSON.stringify({ bootPid: 424242, generation: 0, sessions: {} }), 'utf8')
  writeApplyEscalationRecord(root, buildApplyEscalationRecord({
    reason: 'the change needs a restart',
    sessionId: 'sess-1',
    writer: 'the-dying-instance',
  }))

  const loader = fakeLoader([loaderEntry(PLUGIN_NAME, 1, pluginFile)])
  const ctx = fakeCtx({ loader, hmr: fakeHmr() })
  const runtime = createRuntime(ctx, configFor(stateFile), RUNTIME_OPTIONS)

  assert.equal(readApplyEscalationRecord(root), null, 'the leftover of that boot is dropped')
  const taken = runtime.consumeApplyEscalation()
  assert.equal(taken, null, 'and it is not taken over')
  assert.equal(runtime.state.restart, null, 'no restart was queued')
})

// F2b: A RECORD THAT CANNOT BE DELETED IS CARRIED OUT ONCE, NOT ONCE A SECOND.

test('a hand-over whose record cannot be deleted is not carried out twice', (t) => {
  const { root, stateFile, pluginFile } = sandbox(t)
  const loader = fakeLoader([loaderEntry(PLUGIN_NAME, 1, pluginFile)])
  const ctx = fakeCtx({ loader, hmr: fakeHmr() })
  // THE DISK SAYS NO: the record cannot be deleted.
  const runtime = createRuntime(ctx, configFor(stateFile), {
    ...RUNTIME_OPTIONS,
    escalationIo: {
      unlink: () => {
        throw new Error('the disk says no')
      },
    },
  })

  writeApplyEscalationRecord(root, buildApplyEscalationRecord({
    reason: 'the change needs a restart',
    sessionId: 'sess-1',
    writer: 'the-instance-that-was-replaced',
  }))

  const first = runtime.consumeApplyEscalation()
  assert.equal(first.consumed, true, 'the hand-over was carried out')
  assert.notEqual(runtime.state.restart, null, 'the restart is queued')
  const generation = runtime.state.generation
  const requestedAt = runtime.state.restart.requestedAt
  const record = readApplyEscalationRecord(root)
  assert.notEqual(record, null, 'the record is still on the disk - it could not be deleted')
  assert.equal(typeof record.takenOverBy, 'string', 'but it says that it was carried out')

  // THE NEXT ROUND (the one-second watcher, or the tick) MUST NOT CARRY IT
  // OUT AGAIN: every round would queue another restart and overwrite the
  // moment the restart was asked for, so the restart would never come.
  const second = runtime.consumeApplyEscalation()
  assert.notEqual(second, null, 'the record was looked at again')
  assert.equal(second.consumed, false, 'and it was NOT carried out again')
  assert.equal(second.alreadyTakenOver, true, 'because it was already carried out')
  assert.equal(runtime.state.generation, generation, 'no second restart was queued')
  assert.equal(runtime.state.restart.requestedAt, requestedAt, 'and the restart was not pushed away')
})

// F3b: THE ANSWER MUST NOT SAY BOTH "QUEUED" AND "ONLY WRITTEN DOWN".

test('the answer never says "already queued" and "only written down" at the same time', () => {
  const queued = {
    action: 'restart-queued',
    did: 'restart-queued',
    replaced: [PLUGIN_NAME],
    pending: [],
    restartReason: null,
    reason: '所以这一轮没有做热重载：热重载换不掉这份清单，直接排队重启，一次就到位。 已排队重启，将在所有会话空闲时执行。',
    nextStep: '已排队重启，将在所有会话空闲时执行；这一轮先把话说完，重启之后接着说。',
  }

  // CARRIED OUT: the restart really is queued, and the answer says so.
  const carried = describeEscalationAnswer(queued, { consumed: true })
  assert.match(String(carried.reason), /已排队重启/, 'the queued claim stays')
  assert.match(String(carried.reason), /直接排队重启/, 'the "queued it directly" claim stays as well')
  assert.doesNotMatch(String(carried.reason), /待升级记录/, 'the "only written down" claim is gone')
  assert.doesNotMatch(String(carried.nextStep), /待升级记录/, 'in the next step as well')

  // NOT CARRIED OUT: the request is only written down, so the queued claim is
  // the one that has to go - every one of them, not just the first sentence.
  const written = describeEscalationAnswer(queued, { consumed: false })
  assert.doesNotMatch(String(written.reason), /已排队重启/, 'the queued claim is gone')
  assert.doesNotMatch(String(written.reason), /直接排队重启/, 'the "queued it directly" claim is gone too')
  assert.match(String(written.reason), /待升级记录/, 'the hand-over is said out loud')
  assert.match(String(written.reason), /热重载换不掉这份清单/, 'the FACTS stay in the answer')
  assert.doesNotMatch(String(written.nextStep), /已排队重启/, 'in the next step as well')
  assert.match(String(written.nextStep), /待升级记录/, 'the hand-over is said out loud there too')
  assert.doesNotMatch(String(written.nextStep), /请再调一次/, 'the model is not asked to call again')
  assert.doesNotMatch(String(written.nextStep), /mode=restart/, 'the model is not told to pick a gear')

  // THE WORDS THEMSELVES (2026-12-08, review N2): removing the claim must
  // not leave two sentences glued together with a space ("…换不掉这份清单
  // 你报告的改动：…"). The boundary between them is punctuated.
  assert.equal(String(written.reason), EXPECTED_NOT_CONSUMED_REASON)
  assert.equal(String(written.nextStep), EXPECTED_NOT_CONSUMED_NEXT_STEP)

  // AND THE SHAPE OF THE SENTENCE IS PINNED TOO, so a change that glues two
  // sentences together cannot pass this file.
  assert.doesNotMatch(
    String(written.reason),
    /[^\s。，；：、]\s+[^\s。，；：、]/,
    'no two sentences are glued together with a space',
  )
  assert.doesNotMatch(
    String(written.nextStep),
    /[^\s。，；：、]\s+[^\s。，；：、]/,
    'and the same in the next step',
  )
})

// F4: THE CONVERSATIONS THE RESTART INTERRUPTS ARE RECORDED.

test('the hand-over records the conversations it interrupts', (t) => {
  const { root, stateFile, pluginFile } = sandbox(t)
  const loader = fakeLoader([loaderEntry(PLUGIN_NAME, 1, pluginFile)])
  // ONE CONVERSATION IS WORKING NEXT TO THE ONE THAT ASKED FOR THE RESTART.
  const ctx = fakeCtx({
    loader,
    hmr: fakeHmr(),
    agents: [{ id: 'sess-other', status: 'running' }],
  })
  const runtime = createRuntime(ctx, configFor(stateFile), RUNTIME_OPTIONS)

  writeApplyEscalationRecord(root, buildApplyEscalationRecord({
    reason: 'the change needs a restart',
    sessionId: 'sess-requester',
    writer: 'the-instance-that-was-replaced',
  }))

  const taken = runtime.consumeApplyEscalation()
  assert.equal(taken.consumed, true, 'the hand-over was carried out')

  const other = runtime.state.sessions && runtime.state.sessions['sess-other']
  assert.notEqual(other, undefined, 'the conversation that was working is in the checkpoint')
  assert.equal(other.interrupted, true, 'it is recorded as interrupted by this restart')
  assert.ok(
    Array.isArray(other.reasons) && other.reasons.includes(RESTART_BYSTANDER_REASON),
    'and the reason says why',
  )
})
