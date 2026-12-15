/**
 * THE LEDGER OF THE APPLY TOOL (2026-12-13, restart cycle, step 4).
 *
 * WHAT THIS FILE DEFENDS:
 *
 *   1. EVERY CALL LEAVES A RECORD. The answer of a call says what that call
 *      did; the ledger says what the last call did and what all the calls
 *      did.
 *   2. THE TWO GENERATIONS. The boot id says which PROCESS wrote the record,
 *      the plugin uid says which INSTANCE of this plugin wrote it. A record
 *      whose uid does not match the running instance is a STALE SNAPSHOT, and
 *      the reader is told so.
 *   3. THE WRITE IS ATOMIC. A reader never sees half a record.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  applyHistoryPath,
  lastApplyPath,
  normalizeLedgerRecord,
  readApplyHistory,
  readLastApply,
  staleSnapshotOf,
  writeApplyLedger,
} from '../lib/apply-ledger.js'
import { applyKindOf, loaderEntriesOf, pluginUidOf } from '../lib/apply.js'

/** A state directory that goes away with the test. */
function tempDir(t, label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-ar-ledger-${label}-`))
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {}
  })
  return dir
}

const record = {
  at: 1_700_000_000_000,
  action: 'reloaded',
  did: 'reload',
  reason: 'the plugins were swapped',
  target: 'dsh-demo',
  replaced: ['dsh-demo'],
  pending: [],
  manifestChanged: [],
  kind: 'code',
  bootId: 'boot-1',
  pluginUid: 42,
  loaderEntries: [{ id: 'dsh-demo', uid: 42, label: 'demo' }],
}

// ---------------------------------------------------------------------------
// ① THE FILES
// ---------------------------------------------------------------------------

test('one call leaves one record in the history and one in the last conclusion', (t) => {
  const dir = tempDir(t, 'write')

  const written = writeApplyLedger({ stateDir: dir, record })
  assert.equal(written.ok, true, 'the ledger was written')

  const last = readLastApply(dir)
  assert.equal(last.ok, true)
  assert.equal(last.record.action, 'reloaded')
  assert.equal(last.record.did, 'reload')
  assert.equal(last.record.target, 'dsh-demo')
  assert.equal(last.record.pluginUid, 42)
  assert.equal(last.record.bootId, 'boot-1')

  const history = readApplyHistory(dir)
  assert.equal(history.records.length, 1, 'the history has one line')
  assert.equal(history.records[0].action, 'reloaded')
})

test('two calls leave two lines in the history', (t) => {
  const dir = tempDir(t, 'two')

  writeApplyLedger({ stateDir: dir, record: { ...record, at: 1 } })
  writeApplyLedger({ stateDir: dir, record: { ...record, at: 2, action: 'restart-queued', did: 'restart-queued' } })

  const history = readApplyHistory(dir)
  assert.equal(history.records.length, 2, 'the history has one line per call')
  assert.equal(history.records[0].action, 'reloaded')
  assert.equal(history.records[1].action, 'restart-queued')

  // THE LAST CONCLUSION IS THE LAST CALL.
  const last = readLastApply(dir)
  assert.equal(last.record.action, 'restart-queued')
})

test('the last conclusion is written atomically: no temporary file is left behind', (t) => {
  const dir = tempDir(t, 'atomic')

  writeApplyLedger({ stateDir: dir, record })

  assert.ok(fs.existsSync(lastApplyPath(dir)), 'the last conclusion is there')
  assert.ok(!fs.existsSync(lastApplyPath(dir) + '.tmp'), 'the temporary file is gone')
  assert.ok(fs.existsSync(applyHistoryPath(dir)), 'the history is there')
})

test('a state directory that does not exist yet is created', (t) => {
  const dir = path.join(tempDir(t, 'mkdir'), 'deep', 'state')

  const written = writeApplyLedger({ stateDir: dir, record })
  assert.equal(written.ok, true)
  assert.ok(fs.existsSync(lastApplyPath(dir)))
})

test('a ledger without a state directory says so instead of throwing', () => {
  const written = writeApplyLedger({ stateDir: '', record })
  assert.equal(written.ok, false)
  assert.match(written.error, /state directory/)
})

// ---------------------------------------------------------------------------
// ② THE TWO GENERATIONS
// ---------------------------------------------------------------------------

test('a record whose plugin uid is not the running one is a stale snapshot', () => {
  const current = { pluginUid: 42, bootId: 'boot-1' }

  assert.deepEqual(staleSnapshotOf(record, current), { stale: false, reason: '' }, 'the same instance is not stale')

  const other = staleSnapshotOf({ ...record, pluginUid: 7 }, current)
  assert.equal(other.stale, true, 'another instance is stale')
  assert.equal(other.reason, 'plugin-uid', 'and the reason says which generation moved')

  const otherBoot = staleSnapshotOf({ ...record, bootId: 'boot-0' }, current)
  assert.equal(otherBoot.stale, true, 'another boot is stale')
  assert.equal(otherBoot.reason, 'boot-id')
})

test('a record that says nothing about the generations is not declared stale', () => {
  const current = { pluginUid: 42, bootId: 'boot-1' }
  assert.deepEqual(staleSnapshotOf(null, current), { stale: false, reason: 'no-record' })
  assert.deepEqual(
    staleSnapshotOf({ pluginUid: null, bootId: '' }, current),
    { stale: false, reason: '' },
    'a record without generations cannot be judged',
  )
})

// ---------------------------------------------------------------------------
// ③ THE FACTS THE ROUTER FILLS IN
// ---------------------------------------------------------------------------

test('the kind of a call is one of the three the ledger of the cycle uses', () => {
  assert.equal(applyKindOf({ manifestChanged: [{ name: 'dsh-x' }] }), 'manifest')
  assert.equal(applyKindOf({ drifted: [{ name: 'dsh-x' }] }), 'drift')
  assert.equal(applyKindOf({}), 'code')
  assert.equal(applyKindOf({ pending: [{ url: 'x' }] }), 'code')
})

test('the plugin uid is read from the loader entries by the package name', () => {
  const snapshot = new Map([
    ['dsh-other', { uid: 7, label: 'other', spec: 'dsh-other', file: 'C:/p/node_modules/dsh-other/index.js' }],
    ['dsh-autorestart', { uid: 42, label: 'self', spec: 'dsh-autorestart', file: 'C:/p/node_modules/dsh-autorestart/index.js' }],
  ])
  assert.equal(pluginUidOf(snapshot), 42, 'the uid of this package is found')
  assert.equal(pluginUidOf(snapshot, 'dsh-other'), 7, 'and of another one')
  assert.equal(pluginUidOf(snapshot, 'dsh-nothing'), null, 'a package that is not loaded has no uid')
  assert.equal(pluginUidOf(null), null)
})

test('the loader entries of the record are the real ones', () => {
  const snapshot = new Map([
    ['a', { uid: 1, label: 'A' }],
    ['b', { uid: 2, label: 'B' }],
  ])
  const entries = loaderEntriesOf(snapshot)
  assert.equal(entries.length, 2, 'one entry per loader entry')
  assert.deepEqual(entries[0], { id: 'a', uid: 1, label: 'A' })
  assert.deepEqual(loaderEntriesOf(null), [])
})

test('a record without the fields still has the shape the readers expect', () => {
  const normalized = normalizeLedgerRecord({})
  assert.equal(normalized.action, '')
  assert.equal(normalized.kind, 'code')
  assert.equal(normalized.status, 'ok')
  assert.deepEqual(normalized.replaced, [])
  assert.deepEqual(normalized.loaderEntries, [])
  assert.equal(normalized.pluginUid, null)
})

// ---------------------------------------------------------------------------
// ④ THE REAL TOOL LEAVES A REAL RECORD
// ---------------------------------------------------------------------------

/**
 * A fake Cordis context with a hot reload service and a loader.
 *
 * @param {object} [options]
 * @returns {{ ctx: object, tools: object[] }}
 */
function fakeCordisContext({ hmr, loader }) {
  const tools = []
  const ctx = {
    logger: Object.assign(() => undefined, { info: () => undefined, warn: () => undefined, error: () => undefined }),
    fiber: { state: 2 },
    agents: {
      list: () => [],
      roots: () => [],
      get: () => undefined,
    },
    goals: { get: () => undefined, resume: () => undefined, pause: () => undefined, block: () => undefined },
    tools: {
      register: (definition) => {
        tools.push(definition)
        return () => {}
      },
      guard: () => () => {},
    },
    get: (name) => {
      if (name === 'hmr') return hmr
      if (name === 'loader') return loader
      return undefined
    },
    on: () => () => {},
    effect: (fn) => {
      const disposer = fn()
      return () => {
        if (typeof disposer === 'function') disposer()
      }
    },
    interval: () => () => {},
    timeout: () => () => {},
    provide: () => undefined,
    emit: () => undefined,
  }
  return { ctx, tools }
}

test('a reload through the real tool leaves a record with the loader entries of the moment', async (t) => {
  const dir = tempDir(t, 'e2e')
  const stateFile = path.join(dir, 'state.json')
  const profile = path.join(dir, 'profile')
  fs.mkdirSync(profile, { recursive: true })
  const previousProfile = process.env.DSH_PROFILE_DIR
  process.env.DSH_PROFILE_DIR = profile
  t.after(() => {
    if (previousProfile === undefined) delete process.env.DSH_PROFILE_DIR
    else process.env.DSH_PROFILE_DIR = previousProfile
  })

  // THE LOADER AS THE HOST SEES IT: two plugins, one of them this one.
  const entries = [
    { id: 'dsh-demo', fiber: { uid: 11 }, subtree: { filename: 'C:/p/node_modules/dsh-demo/index.js' } },
    { id: 'dsh-autorestart', fiber: { uid: 42 }, subtree: { filename: 'C:/p/node_modules/dsh-autorestart/index.js' } },
  ]
  let current = entries
  const loader = { entries: () => current }
  const hmr = {
    runExclusive(body) {
      return Promise.resolve().then(() => body())
    },
    reconcileProfile() {
      // THE HOST SWAPS A PLUGIN: the loader runs a new instance of it.
      current = [entries[0], { id: 'dsh-autorestart', fiber: { uid: 43 }, subtree: { filename: 'C:/p/node_modules/dsh-autorestart/index.js' } }]
      return { pending: [], restartReason: null }
    },
  }
  const harness = fakeCordisContext({ hmr, loader })
  const { apply } = await import('../index.js')
  apply(harness.ctx, {
    restartMode: 'command',
    restartCommand: 'echo restart',
    rollbackTimeoutMs: 1000,
    stateFile,
    recoveryDelayMs: 0,
    enabled: true,
    resumeOnBoot: false,
  })
  const tool = harness.tools.find((entry) => entry.name === 'continuum_apply')
  assert.ok(tool, 'the apply tool is registered')

  const answer = await tool.execute(
    { changes: ['dsh-demo'] },
    { agent: { id: 'sess-a', session: { header: { id: 'sess-a' } } } },
  )
  assert.equal(answer.action, 'reloaded', `the reload worked (${answer.reason})`)

  // THE LAST CONCLUSION.
  const last = readLastApply(dir)
  assert.equal(last.ok, true, 'the last conclusion can be read')
  assert.equal(last.record.action, 'reloaded', 'it carries the conclusion of this call')
  assert.ok(
    last.record.did === 'reload' || last.record.did === 'reload+refresh',
    `and the gear it ran (${last.record.did})`,
  )
  assert.equal(last.record.kind, 'code', 'a reload is a change of code')
  assert.ok(last.record.bootId !== '', 'and the boot id of the process that wrote it')
  assert.equal(last.record.pluginUid, 42, 'and the uid of the instance that wrote it')

  // THE LOADER ENTRIES ARE THE REAL ONES.
  assert.equal(last.record.loaderEntries.length, 2, 'one entry per loader entry')
  assert.deepEqual(
    last.record.loaderEntries.map((entry) => entry.id).sort(),
    ['dsh-autorestart', 'dsh-demo'],
    'and they are the entries the host holds',
  )

  // THE HISTORY HAS ONE LINE FOR THE CALL.
  const history = readApplyHistory(dir)
  assert.equal(history.records.length, 1, 'the history has one line for this call')
  assert.equal(history.records[0].action, 'reloaded')
})

test('the status report says whether the last conclusion is still about the running instance', async (t) => {
  const dir = tempDir(t, 'stale')
  const stateFile = path.join(dir, 'state.json')
  const profile = path.join(dir, 'profile')
  fs.mkdirSync(profile, { recursive: true })
  const previousProfile = process.env.DSH_PROFILE_DIR
  process.env.DSH_PROFILE_DIR = profile
  t.after(() => {
    if (previousProfile === undefined) delete process.env.DSH_PROFILE_DIR
    else process.env.DSH_PROFILE_DIR = previousProfile
  })

  // A RECORD OF ANOTHER INSTANCE (the uid does not match).
  writeApplyLedger({
    stateDir: dir,
    record: { ...record, pluginUid: 7, bootId: 'boot-old' },
  })

  const entries = [
    { id: 'dsh-autorestart', fiber: { uid: 42 }, subtree: { filename: 'C:/p/node_modules/dsh-autorestart/index.js' } },
  ]
  const harness = fakeCordisContext({
    hmr: {
      runExclusive(body) {
        return Promise.resolve().then(() => body())
      },
      reconcileProfile() {
        return { pending: [], restartReason: null }
      },
    },
    loader: { entries: () => entries },
  })
  const { apply } = await import('../index.js')
  apply(harness.ctx, {
    restartMode: 'command',
    restartCommand: 'echo restart',
    rollbackTimeoutMs: 1000,
    stateFile,
    recoveryDelayMs: 0,
    enabled: true,
    resumeOnBoot: false,
  })
  const status = harness.tools.find((entry) => entry.name === 'continuum_status')
  assert.ok(status, 'the status tool is registered')

  const answer = status.execute({})
  assert.ok(answer.lastApply, 'the last conclusion is reported')
  assert.equal(answer.lastApply.action, 'reloaded', 'it carries what the last call did')
  assert.equal(answer.lastApply.stale, true, 'and it is declared a STALE SNAPSHOT')
  assert.ok(
    answer.lastApply.staleReason === 'plugin-uid' || answer.lastApply.staleReason === 'boot-id',
    `the reason names the generation that moved (${answer.lastApply.staleReason})`,
  )
})
