/**
 * THE AWAY GATE ON THE HOST'S QUESTION WATERFALL ("关机时不弹任何提问卡").
 *
 * The tool-name gate (`gate.test.mjs`) only sees three tool names, so a card
 * asked for by anything else walked right past it: the intake gate asks the
 * host DIRECTLY (`service.ask(request)`) from inside its own `tools/pre-execute`
 * hook, and the card popped while the user was away.
 *
 * The host's `userQuestions.ask()` is `ctx.waterfall('user-questions/request',
 * request, noAnswerer)` — that waterfall is the ONE entrance for every card.
 * So the gate sits there:
 *   - the shutdown is armed  -> the question is short-circuited: no card, no
 *     answer is invented, and the caller gets the host's own "nobody answered"
 *     error (`NO_PROVIDER`);
 *   - the shutdown is not armed -> the question goes out EXACTLY as before;
 *   - the switch is off        -> nothing is registered at all;
 *   - the gate breaks          -> it fails OPEN (the question goes out).
 *
 * NOTHING IN THIS FILE CAN SWITCH THE machine OFF: the sleep state is a fake
 * object (`{ controller: { status: () => ({ armed }) } }`), so the real
 * shutdown controller is never involved.
 */

// Every temporary directory this file creates is removed when the run ends.
import './_tmp-guard.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'

import {
  ASK_REQUEST_EVENT,
  AWAY_GATE_DENIAL,
  awayNoAnswererError,
  registerAskRequestGate,
} from '../index.js'

/**
 * A fake Cordis context that records the listeners the gate registers.
 *
 * @returns {{ ctx: object, listeners: { event: string, handler: Function, options: object|undefined }[] }}
 */
function createContext() {
  const listeners = []
  const ctx = {
    on: (event, handler, options) => {
      listeners.push({ event, handler, options })
      return () => {}
    },
    effect: (fn) => { fn(); return () => {} },
  }
  return { ctx, listeners }
}

/**
 * A fake runtime: the gate only needs a log and a counter.
 *
 * @returns {{ log: object, askRequestBlocks: number }}
 */
function createRuntime() {
  return {
    log: { info: () => undefined, warn: () => undefined, error: () => undefined },
    askRequestBlocks: 0,
  }
}

/**
 * A fake sleep state.
 *
 * The real controller is never involved, so this file cannot switch the
 * machine off.
 *
 * @param {boolean} armed
 * @returns {{ controller: { status: () => object } }}
 */
function fakeSleep(armed) {
  return {
    controller: {
      status: () => ({ phase: armed ? 'waiting' : 'idle', armed, countdownSeconds: armed ? 20 : 0 }),
    },
  }
}

/* ------------------------------------------------------------------ *
 * 1. Armed -> the card is never asked for, and no answer is invented.
 * ------------------------------------------------------------------ */

test('the question waterfall gate holds a card back while the user is away', async () => {
  const { ctx, listeners } = createContext()
  const runtime = createRuntime()
  registerAskRequestGate(ctx, runtime, { gateOnSleep: true }, fakeSleep(true))

  assert.equal(listeners.length, 1, 'the gate must register exactly one listener')
  assert.equal(listeners[0].event, ASK_REQUEST_EVENT, 'on the host question waterfall')
  assert.equal(listeners[0].event, 'user-questions/request', 'the event name the host uses')
  assert.equal(
    listeners[0].options?.prepend,
    true,
    'ahead of the browser forwarder, or the card is created before the gate sees it',
  )

  let nextCalls = 0
  const next = async () => {
    nextCalls += 1
    return { answers: [{ id: 'q1', selected: ['yes'] }] }
  }

  let thrown = null
  try {
    await listeners[0].handler({ questions: [{ id: 'q1' }] }, next)
  } catch (error) {
    thrown = error
  }

  assert.notEqual(thrown, null, 'the card must not be asked for')
  assert.equal(nextCalls, 0, 'the rest of the waterfall must never run')
  assert.equal(runtime.askRequestBlocks, 1, 'the gate must count what it held back')

  // THE ERROR IS THE HOST'S OWN "NOBODY ANSWERED" ERROR. The host rebuilds
  // a thrown error into `UserQuestionError` when it sees exactly these three
  // fields (`restoreUserQuestionError`), so that is what is checked here.
  assert.equal(thrown.name, 'UserQuestionError', 'the host must read it as a user-question error')
  assert.equal(typeof thrown.message, 'string', 'and it must carry a message')
  assert.equal(thrown.code, 'NO_PROVIDER', 'and it must mean "nobody answered"')

  // THE WORDING THE MODEL SEES IS THE ONE THE USER ALREADY AGREED ON
  // (`AWAY_GATE_DENIAL`): "the user has left the computer (he clicked
  // 'shut down for the night')" and what to do instead. A placeholder like
  // "no user-questions answerer accepted the request" tells the model
  // nothing it can act on, so it is asserted here, against the constant
  // itself — never against a copy of the text.
  assert.equal(
    thrown.message,
    AWAY_GATE_DENIAL,
    'the model must be told the agreed wording, not a placeholder',
  )

  // IT IS NEVER AN ANSWER. An invented answer would read as the user having
  // agreed to something.
  assert.equal(thrown.answers, undefined, 'no answer may be invented')
  assert.equal(Object.prototype.hasOwnProperty.call(thrown, 'answers'), false, 'and none may be attached')
  assert.equal(
    Array.isArray(thrown.answers) || typeof thrown.answers === 'object',
    false,
    'the short circuit must not look like an answer at all',
  )
})

test('the short circuit error survives a remote hop with only plain fields', () => {
  // A request may cross a remote bridge, where only plain fields survive.
  // The host rebuilds the error from `{ name, message, code }`, so those three
  // must be there — own and enumerable — after a JSON round trip.
  const error = awayNoAnswererError()
  const wire = JSON.parse(JSON.stringify(error))
  assert.equal(wire.name, 'UserQuestionError', 'the name must survive the wire')
  assert.equal(typeof wire.message, 'string', 'the message must survive the wire')
  assert.equal(wire.code, 'NO_PROVIDER', 'the code must survive the wire')
  assert.equal(
    wire.message,
    AWAY_GATE_DENIAL,
    'the agreed wording must survive the wire too',
  )
})

/* ------------------------------------------------------------------ *
 * 2. Not armed -> the question goes out exactly as before.
 * ------------------------------------------------------------------ */

test('the question waterfall gate stays out of the way while the user is at the desk', async () => {
  const { ctx, listeners } = createContext()
  const runtime = createRuntime()
  registerAskRequestGate(ctx, runtime, { gateOnSleep: true }, fakeSleep(false))

  const request = { questions: [{ id: 'q1' }] }
  const answer = { answers: [{ id: 'q1', selected: ['yes'] }] }
  let nextCalls = 0
  const next = async () => {
    nextCalls += 1
    return answer
  }

  const result = await listeners[0].handler(request, next)

  assert.equal(nextCalls, 1, 'the question must go out as usual')
  assert.equal(result, answer, 'and the answer must come back untouched')
  assert.equal(runtime.askRequestBlocks, 0, 'nothing was held back')
  assert.deepEqual(
    request,
    { questions: [{ id: 'q1' }] },
    'the request must not be rewritten in any way',
  )
})

/* ------------------------------------------------------------------ *
 * 3. The switch is off -> nothing is registered at all.
 * ------------------------------------------------------------------ */

test('the question waterfall gate registers nothing when the switch is off', () => {
  const { ctx, listeners } = createContext()
  const runtime = createRuntime()
  registerAskRequestGate(ctx, runtime, { gateOnSleep: false }, fakeSleep(true))

  assert.equal(listeners.length, 0, 'a disabled gate must not register a listener at all')
  assert.equal(runtime.askRequestBlocks, 0, 'a disabled gate must not count anything')
})

/* ------------------------------------------------------------------ *
 * 4. The gate breaks -> it fails OPEN.
 * ------------------------------------------------------------------ */

test('the question waterfall gate fails open when it breaks', async () => {
  const { ctx, listeners } = createContext()
  const warnings = []
  let broken = true
  const runtime = {
    log: {
      info: () => undefined,
      warn: (...parts) => {
        const line = parts.map((part) => String(part)).join(' ')
        if (broken) {
          broken = false
          throw new Error('the logger exploded')
        }
        warnings.push(line)
      },
      error: () => undefined,
    },
    askRequestBlocks: 0,
  }
  registerAskRequestGate(ctx, runtime, { gateOnSleep: true }, fakeSleep(true))

  const answer = { answers: [{ id: 'q1', selected: ['yes'] }] }
  let nextCalls = 0
  const next = async () => {
    nextCalls += 1
    return answer
  }

  const result = await listeners[0].handler({ questions: [{ id: 'q1' }] }, next)

  assert.equal(nextCalls, 1, 'a broken gate must let the question through')
  assert.equal(result, answer, 'and must not touch the answer')
  assert.equal(runtime.askRequestBlocks, 0, 'nothing was really held back')
  assert.ok(
    warnings.some((line) => line.includes('failed')),
    'the failure must be logged',
  )
})

/* ------------------------------------------------------------------ *
 * 5. The counter is readable on the health route.
 * ------------------------------------------------------------------ */

test('the health route reports how many question cards the gate held back', () => {
  const source = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  assert.ok(
    source.includes('askRequestBlocks: runtime.askRequestBlocks ?? 0'),
    'the health payload must expose the question-waterfall counter',
  )
  assert.ok(
    source.includes('registerAskRequestGate(ctx, runtime, config, sleep)'),
    'the plugin must wire the question-waterfall gate in',
  )
})
