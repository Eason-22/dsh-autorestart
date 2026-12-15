/**
 * THE REVIEW OF 2026-12-13, AND WHAT IT FOUND (2026-12-13, task t12).
 *
 * Nine findings, and this file carries the ones that needed a test of their
 * own. Every one of them is a "MUST FAIL" case: break the mechanism and the
 * test here goes red with it.
 *
 *   F1 (high) - the join refusal was dressed up as a success. In test/apply.test.mjs.
 *   F2 (medium) - the ledger had no container without a cycle. In test/verdict-isolation.test.mjs.
 *   F3 (medium) - the tool description still spoke the old "busy" language. HERE.
 *   F4 (low) - two "MUST FAIL" cases that never called the implementation. In test/restart-cycle-join.test.mjs.
 *   F5 (low) - a failed recovery announced nothing. HERE.
 *   F6 (low) - the ledger said "ok" for a failed call. HERE.
 *   F7 (low) - the participant list had two more readings. HERE.
 *   F8 (low) - the child-session guard only knew the sessions that were refused. HERE.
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
  cycleParticipants,
  isSubagentSession,
  requestRestart,
} from '../lib/checkpoint.js'

/** A temporary directory that goes away with the test. */
function tempDir(t, label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-ar-review-${label}-`))
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {}
  })
  return dir
}

/** Let the pending promises settle. */
const settle = () => new Promise((resolve) => {
  setTimeout(resolve, 60)
})

// ---------------------------------------------------------------------------
// F3: THE TOOL DESCRIPTION SPEAKS THE QUEUE, NOT THE OLD "busy"
// ---------------------------------------------------------------------------

test('F3: the apply tool description does not speak the old "busy" language any more', async (t) => {
  // THE BUG THIS PINS (2026-12-13, review F3).
  //
  // The description still told the model that a call can answer "busy" and
  // that it should wait in a loop instead of calling again - which is the
  // OPPOSITE of what the reload queue does since step 4: the second call
  // WAITS ITS TURN and runs. A description is re-sent on every turn, so the
  // wrong sentence is a wrong instruction for ever.
  const dir = tempDir(t, 'f3')
  const tools = []
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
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

  apply(ctx, {
    stateFile: path.join(dir, 'state.json'),
    restartMode: 'command',
    restartCommand: 'echo restart',
    recoveryDelayMs: 0,
    enabled: true,
  })

  const tool = tools.find((entry) => entry.name === 'continuum_apply')
  assert.ok(tool, 'continuum_apply must be registered')
  const description = String(tool.description || '')

  assert.doesNotMatch(description, /"busy"/, 'the description does not mention the action that no longer exists')
  assert.doesNotMatch(description, /\bbusy\b/, 'and it does not use the old word at all')
  assert.doesNotMatch(description, /in a loop/, 'and it does not tell the model to call it again in a loop')
  // AND THE QUEUE SEMANTICS ARE SAID INSTEAD.
  assert.match(description, /queue/i, 'the description says that the reloads go through a queue')
  assert.match(description, /never\s*\n?\s*dropped/i, 'and that a request is never dropped')
})

// ---------------------------------------------------------------------------
// F5: THE ANNOUNCEMENT HAPPENS EVEN WHEN THE RECOVERY FAILED
// ---------------------------------------------------------------------------

test('F5: a recovery that fails is announced anyway - the phase is over either way', async (t) => {
  // THE BUG THIS PINS (2026-12-13, review F5).
  //
  // The announcement lived only in the branch that answered "the recovery
  // finished". When the recovery THREW, nothing was announced at all - and the
  // contract says the recovery phase is announced EXACTLY once per start, so
  // a listener that waits for it would wait for ever.
  //
  // THE RECOVERY FAILS HERE because the checkpoint cannot be written any more
  // (the state is frozen): the recovery pass throws, and the boot must still
  // say that the phase is over.
  const dir = tempDir(t, 'f5')
  const events = []
  const timeouts = []
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    fiber: { state: 2 },
    agents: { list: () => [], roots: () => [], get: () => undefined },
    goals: { get: () => undefined, resume: () => undefined },
    tools: { register: () => () => {}, guard: () => () => {} },
    get: () => undefined,
    on: () => () => {},
    effect: (fn) => {
      fn()
      return () => {}
    },
    interval: () => () => {},
    timeout: (fn) => {
      timeouts.push(fn)
      return () => {}
    },
    provide: () => () => {},
    emit: (event, payload) => {
      events.push({ event, payload })
    },
  }

  const runtime = apply(ctx, {
    stateFile: path.join(dir, 'state.json'),
    restartMode: 'command',
    restartCommand: 'echo restart',
    recoveryDelayMs: 0,
    enabled: true,
    resumeOnBoot: true,
    maxSessions: 4,
  })

  // THE RECOVERY FAILS: the checkpoint cannot be written any more.
  Object.freeze(runtime.state)

  const boot = timeouts[0]
  assert.ok(boot, 'the boot recovery pass must be scheduled')
  boot()
  await settle()

  assert.equal(runtime.recovery.ok, false, 'the recovery really failed')
  const announcements = events.filter((entry) => entry.event === 'continuum/recovered')
  assert.equal(announcements.length, 1, 'and it was announced anyway - exactly once')
  assert.deepEqual(
    Object.keys(announcements[0].payload).sort(),
    ['at', 'bootId', 'generation', 'interruptedSessions', 'recoveredSessions'],
    'the payload still has the five fields the contract names',
  )
})

// ---------------------------------------------------------------------------
// F6: THE LEDGER SAYS WHAT THE CALL DID
// ---------------------------------------------------------------------------

test('F6: the ledger status agrees with the action of the call', async (t) => {
  // THE BUG THIS PINS (2026-12-13, review F6).
  //
  // The ledger wrote `status: 'ok'` for EVERY call - a call that failed and a
  // call that timed out were recorded as successes. A reader of the ledger
  // could not tell a failure from a success.
  const dir = tempDir(t, 'f6')
  const { createApplyService } = await import('../lib/apply.js')
  const records = []
  const router = createApplyService({
    getContext: () => ({
      get: () => undefined,
      logger: { info() {}, warn() {}, error() {} },
    }),
    log: { info() {}, warn() {}, error() {} },
    // THE CALL FAILS: the host refuses the restart and the reload.
    queueRestart: async () => ({ accepted: false, reason: 'host-refused' }),
    recordApply: (record) => {
      records.push(record)
    },
  })

  const answer = await router.apply({ changes: ['manifest-only'] })
  assert.equal(answer.action, 'failed', 'the call failed')
  assert.equal(records.length, 1, 'the ledger has one record')
  assert.equal(records[0].status, 'failed', 'and the ledger says so')
  assert.equal(records[0].action, 'failed', 'the action agrees with it')
})

// ---------------------------------------------------------------------------
// F7: THE PARTICIPANT LIST HAS ONE READING
// ---------------------------------------------------------------------------

test('F7: the participant list is read in ONE place', () => {
  // THE BUG THIS PINS (2026-12-13, review F7).
  //
  // Two places in `index.js` read the requesters on their own - and one of
  // them even added the legacy `bySessionId` to the list, which is the same
  // second reading that step 2 removed from `continuum_cancel_restart`.
  const source = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  // The COMMENTS may of course talk about `restart.requesters` - what must not
  // exist is CODE that reads it.
  const code = source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((line) => line.replace(/\/\/.*$/, ''))
    .join('\n')
  assert.equal(
    /restart\.requesters/.test(code),
    false,
    'index.js does not read the requesters itself: it asks cycleParticipants()',
  )
})

test('F7: the one reading also knows the legacy requester', () => {
  // THE LEGACY CHECKPOINT names ONE session instead of keeping a list. The one
  // reading has to see it - otherwise the sessions of an old checkpoint are
  // released by nobody.
  const state = createEmptyState(1_000)
  state.restart = {
    generation: 1,
    requestedAt: 1_000,
    reason: 'an old build asked for a restart',
    bySessionId: 'sess-legacy',
    resume: true,
    attempt: 0,
    softWarned: false,
    failedAttempts: 0,
    notBefore: 0,
    requesters: [],
    parkGoals: true,
    skipBackup: false,
  }
  assert.deepEqual(
    cycleParticipants(state).map((participant) => participant.sessionId),
    ['sess-legacy'],
    'the legacy requester is a participant',
  )
})

// ---------------------------------------------------------------------------
// F8: A CHILD SESSION IS A CHILD BECAUSE OF ITS IDENTITY
// ---------------------------------------------------------------------------

test('F8: a leftover child session is recognised by its identity, not by a refusal', () => {
  // THE BUG THIS PINS (2026-12-13, review F8).
  //
  // The second line of defence only knew the sessions the host had REFUSED
  // ("... is owned by subagent routing"). A leftover child session id that
  // nobody had ever refused was taken for a root conversation - and was put
  // into the list of the sessions a restart wakes.
  //
  // The identity is asked instead: the host says who the session is.
  const state = createEmptyState(1_000)
  requestRestart(state, { reason: 'somebody else asked', bySessionId: 'sess-root', now: 1_000 })

  // A LEFTOVER: a requester that names a child session. NOTHING refused it -
  // there is no mark and no `lastResumeError`.
  state.restart.requesters.push({ sessionId: 'sess-child', requestedAt: 1_000, reason: 'left over', resume: true })

  // THE HOST SAYS WHO IT IS.
  const resolveSession = (sessionId) => (sessionId === 'sess-child'
    ? { origin: 'subagent', parentSession: 'sess-root' }
    : null)

  assert.equal(
    isSubagentSession(state, 'sess-child', { resolveSession }),
    true,
    'the child is a child - nobody had to refuse it first',
  )
  assert.equal(
    isSubagentSession(state, 'sess-root', { resolveSession }),
    false,
    'and the root conversation is not',
  )

  // AND IT IS NOT CARRIED INTO THE NEXT CYCLE.
  requestRestart(state, {
    reason: 'another restart',
    bySessionId: 'sess-root',
    now: 2_000,
    resolveSession,
  })
  assert.ok(
    !state.restart.requesters.some((entry) => entry.sessionId === 'sess-child'),
    'the child is not carried into the new cycle',
  )
})
