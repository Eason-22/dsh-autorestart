/**
 * NO PER-TURN PROMPT, AND THE RULES LIVE WHERE THE TOOL IS.
 *
 * WHAT CHANGED (2026-12-08, user decision): this plugin used to register a
 * system-prompt section that repeated the `continuum_apply` rules on every
 * request. It was removed:
 *
 *   1. it was duplication — the tool description already carries every rule
 *      (empty arguments, the `did` gears, "a queued restart is not a finished
 *      one", the page having no refresh button), and the description is sent
 *      with every request as well;
 *   2. it contradicted the tool — the section said "a restart on its own →
 *      `continuum_apply` with `mode: "restart"`" while the description says
 *      "do not pick a gear yourself". An agent followed the section and
 *      restarted the host on its own, which is exactly the user's complaint.
 *
 * WHAT THIS FILE PROVES, through the real registration path (not by reading
 * the source and believing it):
 *
 *   1. no system-prompt section is registered any more, so the per-turn copy
 *      cannot drift back in unnoticed;
 *   2. the `continuum_apply` description carries every rule the prompt used to
 *      carry — and never tells the model to name a gear;
 *   3. the by-hand restart denial points at the tool without naming a gear.
 */

// The temp-directory guard must be in place BEFORE anything creates a sandbox.
import './_tmp-guard.mjs'
import { isolateMarketState } from './_market-isolation.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { apply } from '../index.js'

// THE MARKET OF THIS MACHINE MUST NOT REACH THIS TEST: the gate reads the
// plugin market's queue log, and that log lives on the machine the suite runs
// on. See test/_market-isolation.mjs.
isolateMarketState()

/** The section the plugin used to register with the host. */
const SECTION_NAME = 'dsh-autorestart:restart-policy'

/** Create a temporary state file for the plugin. */
function tempStateFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-autorestart-tool-text-'))
  return path.join(dir, 'state.json')
}

/**
 * A fake Cordis context that captures BOTH the system-prompt sections and the
 * tool definitions the plugin registers.
 */
function createContext() {
  const routes = []
  const warnings = []
  const sections = []
  const tools = []
  const guards = []
  const webServer = {
    register: (route) => {
      routes.push(route)
      return () => {}
    },
    getOrigin: () => 'http://127.0.0.1:1234',
    tapIndex: () => () => {},
  }
  const systemPrompt = {
    section: (definition) => {
      sections.push(definition)
      return () => {}
    },
    getSectionOrder: () => undefined,
  }
  const ctx = {
    logger: {
      info: () => undefined,
      warn: (...parts) => {
        warnings.push(parts.map((part) => (typeof part === 'string' ? part : JSON.stringify(part))).join(' '))
      },
      error: () => undefined,
    },
    fiber: { state: 2 },
    agents: { list: () => [], roots: () => [], get: () => undefined },
    goals: { get: () => undefined, resume: () => undefined },
    tools: {
      register: (definition) => {
        tools.push(definition)
        return () => {}
      },
      guard: (callback) => {
        guards.push(callback)
        return () => {}
      },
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
      if (name === 'systemPrompt') return systemPrompt
      return undefined
    },
  }
  return { ctx, tools, guards, sections, warnings }
}

/** Load the plugin and hand back what it registered. */
function boot() {
  const fake = createContext()
  apply(fake.ctx, { stateFile: tempStateFile(), recoveryDelayMs: 0, enabled: true })
  return fake
}

/** The `continuum_apply` definition the host would really register. */
function applyTool(fake) {
  const found = fake.tools.find((entry) => entry && entry.name === 'continuum_apply')
  assert.ok(found, 'the plugin must register the continuum_apply tool')
  assert.equal(typeof found.description, 'string', 'the tool must carry a description')
  return found
}

test('the plugin registers no per-turn system-prompt section any more', () => {
  const fake = boot()
  const registered = fake.sections.filter((entry) => entry && entry.name === SECTION_NAME)
  assert.equal(
    registered.length,
    0,
    'a per-turn prompt section must not come back: the tool description is the only place these rules live',
  )
})

test('the continuum_apply description carries every rule the prompt used to carry', () => {
  const text = applyTool(boot()).description

  // (1) THE READ-ONLY SIBLING, and the host's own answer being the authority.
  assert.match(text, /continuum_status/, 'the description must mention the read-only way to see the state')

  // (2) NAME THE GEAR. All four gears the host can report must be in the text,
  //     so the model can pick one instead of saying "it worked".
  for (const gear of ['`reload`', '`reload+refresh`', '`restart-queued`', '`nothing`']) {
    assert.ok(text.includes(gear), `the description must name the gear ${gear} the host reports`)
  }

  // (3) A QUEUED RESTART IS NOT A FINISHED RESTART.
  assert.match(text, /Never report a queued restart as done/i, 'a queued restart must not be called done')

  // (4) THE MODEL MUST NOT PICK A GEAR.
  assert.match(text, /leave `mode` empty/i, 'the description must say to leave the mode empty')

  // (5) NEVER ASK BEFORE APPLYING (rewritten 2026-12-12 from the permission
  //     note of 2026-12-08). The old wording said the tool "does not need the
  //     user's permission"; models still asked "shall I restart?", so the
  //     description now leads with the instruction itself: call it directly,
  //     and never ask whether to restart - a queued restart waits for every
  //     conversation to go idle and therefore interrupts nothing.
  assert.match(
    text,
    /never ask the user whether to apply it,? and never ask whether to restart/i,
    'the description must tell the model to apply without asking, and never to ask about a restart',
  )
  assert.match(
    text,
    /runs only once EVERY conversation is idle/i,
    'the description must say why asking about a restart is pointless: the queue waits for idle',
  )

  // (6) THE WRONG INSTRUCTION MUST NEVER COME BACK. The user's complaint was an
  //     agent that set the gear by itself; a description that names it as the
  //     way to restart would bring the same failure back.
  assert.doesNotMatch(
    text,
    /mode: "restart"/,
    'the description must not tell the model to set the restart gear',
  )
})

test('the by-hand restart denial points at the tool without naming a gear', () => {
  const fake = boot()
  assert.ok(fake.guards.length > 0, 'the manual-restart guard must still be registered')

  const command = 'taskkill /IM "DeepSeek Harness.exe" /F'
  let answer = ''
  for (const guard of fake.guards) {
    const reply = guard({ name: 'ops_bash', arguments: { command } })
    if (typeof reply === 'string' && reply !== '') {
      answer = reply
      break
    }
  }

  assert.ok(answer, 'a by-hand restart must be refused')
  assert.match(answer, /continuum_apply/, 'the refusal must name the tool that is the only door')
  assert.doesNotMatch(answer, /mode: "restart"/, 'the refusal must not tell the model to name a gear')
})
