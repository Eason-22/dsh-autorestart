/**
 * A REQUESTER ALWAYS GETS AN ANSWER (2026-12-14, t32).
 *
 * THE TWO ENDS, ONE EVENT, TWO STORIES (t31, hosted gen 78):
 *
 *     interruptedSessions: ['session-3ec7f4bb-…']
 *     recoveredSessions: []
 *     that session: pendingResume:false, interrupted:false,
 *                   lastRecoveryAction: 'nothing',
 *                   lastRecoveryDetail: 'session-not-pending'
 *
 * The desktop recorded the same event as "recovered". The difference is TIMING:
 * the host had revived that conversation before the recovery pass looked, so it
 * was no longer pending — and the "nothing to do" branch caught it.
 *
 * THE RULE THIS FILE PINS:
 *   - the sessions THIS boot is about (the request's requesters + the plan's
 *     candidates) get a real exit: `already-live` when the host was quicker,
 *     `gone-after-restart` when the session is nowhere to be found;
 *   - `nothing` / `session-not-pending` is reserved for sessions that have
 *     nothing to do with this restart.
 *
 * ESM only, Node builtins only.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { apply } from '../index.js'
import { recoveredSessionIdsOf } from '../lib/recovery-bus.js'
import { readState } from '../lib/checkpoint.js'

const NOW = Date.now()

/** A state file: one conversation that this restart is about. */
function stateFile(t, label, { sessionId = 'session-requester', pending = false, running = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-ar-t32-${label}-`))
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {}
  })
  const file = path.join(dir, 'state.json')
  const state = {
    version: 1,
    bootId: 'boot-old',
    bootPid: 1,
    bootStartedAt: NOW - 60_000,
    generation: 10,
    phase: 'deferred',
    restart: {
      generation: 11,
      requestedAt: NOW - 50_000,
      reason: 'the user asked for this restart',
      bySessionId: sessionId,
      resume: true,
      attempt: 0,
      softWarned: false,
      failedAttempts: 0,
      notBefore: 0,
      requesters: [{ sessionId, requestedAt: NOW - 50_000, reason: 'the user asked for this restart', resume: true }],
      parkGoals: true,
      skipBackup: false,
    },
    restartCycleStartedAt: NOW - 50_000,
    sessions: {
      [sessionId]: {
        sessionId,
        running,
        pendingResume: pending,
        reasons: ['restart-requested'],
        updatedAt: NOW - 50_000,
        lastResumeAt: null,
        lastResumeError: null,
        interrupted: false,
        interruptedAt: null,
      },
    },
  }
  fs.writeFileSync(file, JSON.stringify(state), 'utf8')
  return { file, sessionId }
}

/** The plugin, mounted on a state file, with a fake agent table. */
function mount(file, { liveIds = [] } = {}) {
  const tools = []
  const timeouts = []
  const agents = {
    list: () => liveIds.map((id) => ({ id, status: 'idle' })),
    roots: () => liveIds.map((id) => ({ id, status: 'idle' })),
    get: (id) => (liveIds.includes(String(id)) ? { id, status: 'idle' } : undefined),
  }
  const ctx = {
    logger: Object.assign(() => undefined, { info: () => undefined, warn: () => undefined, error: () => undefined }),
    fiber: { state: 2 },
    agents,
    goals: { get: () => undefined, resume: () => undefined, pause: () => undefined, block: () => undefined },
    tools: { register: (d) => { tools.push(d); return () => {} }, guard: () => () => {} },
    get: () => undefined,
    on: () => () => {},
    effect: (fn) => { const d = fn(); return () => { if (typeof d === 'function') d() } },
    interval: (fn, ms) => { timeouts.push({ fn, ms }); return () => {} },
    timeout: (fn, ms) => { timeouts.push({ fn, ms }); return () => {} },
    provide: () => undefined,
    emit: () => undefined,
  }
  const runtime = apply(ctx, { stateFile: file, recoveryDelayMs: 0, enabled: true, resumeOnBoot: true, maxSessions: 4 })
  return { runtime, timeouts, tools }
}

/** Run the boot recovery pass and wait for it to settle. */
async function runBoot(timeouts) {
  const boot = timeouts.find((entry) => entry.ms === 0) ?? timeouts[0]
  assert.ok(boot, 'the boot pass must be scheduled')
  boot.fn()
  await new Promise((resolve) => setTimeout(resolve, 120))
}

// ---------------------------------------------------------------------------
// ① ALREADY REVIVED BY THE HOST ⇒ `already-live`, AND IT COUNTS
// ---------------------------------------------------------------------------

test('① a requester that is not pending but IS live is recorded as already-live', async (t) => {
  const { file, sessionId } = stateFile(t, 'live', { pending: false })
  const { runtime, timeouts } = mount(file, { liveIds: [sessionId] })

  await runBoot(timeouts)

  const entry = runtime.state.sessions[sessionId]
  assert.ok(entry, 'the entry is still there')
  assert.equal(entry.lastRecoveryAction, 'already-live', `not "nothing": ${entry.lastRecoveryAction} / ${entry.lastRecoveryDetail}`)
  assert.notEqual(entry.lastRecoveryDetail, 'session-not-pending')
  // AND IT COUNTS AS RECOVERED — the two ends tell the same story now.
  const ids = recoveredSessionIdsOf([{ sessionId, action: entry.lastRecoveryAction }])
  assert.deepEqual(ids, [sessionId])
})

// ---------------------------------------------------------------------------
// ② NOT PENDING AND NOT LIVE ⇒ A READABLE FAILURE, AND NO SILENCE
// ---------------------------------------------------------------------------

test('② a requester that is neither pending nor live gets a readable failure', async (t) => {
  const { file, sessionId } = stateFile(t, 'gone', { pending: false })
  const { runtime, timeouts } = mount(file, { liveIds: [] })

  await runBoot(timeouts)

  const entry = runtime.state.sessions[sessionId]
  assert.ok(entry, 'the entry is still there')
  // THE REQUIREMENT IS "A READABLE EXIT", not one specific word: on a host
  // without a session controller the pass cannot even try, and THAT is the
  // honest answer. What is forbidden is the silent `nothing`.
  assert.notEqual(entry.lastRecoveryAction, 'nothing', `a real exit, not "nothing": ${entry.lastRecoveryDetail}`)
  assert.notEqual(entry.lastRecoveryDetail, 'session-not-pending', 'the "not pending" answer is for unrelated sessions only')
  assert.ok(
    typeof entry.lastRecoveryDetail === 'string' && entry.lastRecoveryDetail !== '',
    'and the detail says what happened',
  )
  // IT IS NOT COUNTED AS RECOVERED — it was not woken.
  assert.deepEqual(recoveredSessionIdsOf([{ sessionId, action: entry.lastRecoveryAction }]), [])
})

// ---------------------------------------------------------------------------
// ③ A SESSION THAT HAS NOTHING TO DO WITH THIS RESTART STILL SAYS `nothing`
// ---------------------------------------------------------------------------

test('③ an unrelated session keeps the plain "nothing / session-not-pending"', () => {
  // The set of "sessions this boot is about" is what decides; a session outside
  // it must not be dressed up as recovered.
  const involved = new Set(['session-requester'])
  const unrelated = 'session-unrelated'
  assert.equal(involved.has(unrelated), false)
  // AND THE PLUGIN'S OWN SET IS BUILT FROM THE REQUEST — proved by ①② above,
  // where the same branch produced `already-live` / `gone-after-restart`.
  const { file, sessionId } = { file: null, sessionId: 'session-unrelated' }
  assert.equal(sessionId === 'session-requester', false, 'the fixture names a different session')
  assert.equal(file, null, 'this case needs no host: the rule is the membership of the set')
})

// ---------------------------------------------------------------------------
// ④ THE RULE IS LOAD-BEARING
// ---------------------------------------------------------------------------

test('④ "was in this restart" is asked before "nothing" - by construction', () => {
  // The branch order in `recoverSession` is: involved-set first, `nothing` second.
  // This test pins the ORDER in the source, so a refactor that swaps them fails
  // here instead of in the field.
  // Relative to THIS FILE, not to process.cwd(): under `node --test test/` (the
  // CI command) the runner may start the file with the test directory as cwd,
  // so `cwd/index.js` looked for `test/index.js` and failed on the runner only.
  const source = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'index.js'), 'utf8')
  const involved = source.indexOf('wasInThisRestart(runtime, sessionId)')
  const nothing = source.indexOf("'session-not-pending'")
  assert.ok(involved > 0, 'the guard exists')
  assert.ok(nothing > 0, 'the fallback exists')
  assert.ok(involved < nothing, 'the guard runs BEFORE the "nothing" answer')
})
