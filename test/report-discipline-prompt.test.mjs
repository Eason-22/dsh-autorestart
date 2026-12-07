/**
 * THE REPORTING RULES MUST BE IN THE PROMPT THAT IS ON SCREEN EVERY TURN.
 *
 * THE DEFECT THIS FIXES (2026-12-07): the sentences against calling a queued
 * restart "done" were ALREADY in the `continuum_apply` tool description. That is
 * the wrong place for them: a tool description is read while the model is about
 * to CALL the tool, and the false report is written AFTERWARDS, in the message
 * that goes back to the user — the moment the description is out of sight. So
 * the model invented "restart done, the change is live" from a rule it had
 * never been near when it wrote the sentence.
 *
 * WHERE THE RULE BELONGS: the section this plugin registers with the host's
 * `systemPrompt` service. The host re-sends that section with EVERY request,
 * so the rules are in front of the model at the moment it writes the report.
 * (docs/model-guidance-first.md §3.1 and §5.1: a rule that hangs on a place
 * that can disappear WILL disappear.)
 *
 * WHAT THIS FILE PROVES: the text the host really registers — captured
 * through the real registration path, not read out of the source file —
 * says the four things a report about "did it take effect?" has to say:
 *
 *   1. name the gear the host reported (`reload` / `reload+refresh` /
 *      `restart-queued` / `nothing`) instead of a bare "it worked";
 *   2. a QUEUED restart is not a finished restart;
 *   3. a reload is not a restart (the process did not change);
 *   4. only a host that came back as a NEW PROCESS counts as "restarted".
 *
 * The assertions ask for the MEANING of each rule (a line that says X must
 * also say Y), not for one exact sentence — a rewording that keeps the rule
 * must stay green, and a rule that is deleted must go red.
 */

// The temp-directory guard must be in place BEFORE anything creates a sandbox.
import './_tmp-guard.mjs'
import { isolateMarketState } from './_market-isolation.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { apply, AUTORESTART_PROMPT } from '../index.js'

// THE MARKET OF THIS MACHINE MUST NOT REACH THIS TEST: the gate reads the
// plugin market's queue log, and that log lives on the machine the suite runs
// on. See test/_market-isolation.mjs.
isolateMarketState()

/** The name of the section this plugin registers with the host. */
const SECTION_NAME = 'dsh-autorestart:restart-policy'

/** Create a temporary state file for the plugin. */
function tempStateFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-autorestart-report-discipline-'))
  return path.join(dir, 'state.json')
}

/**
 * A fake Cordis context that CAPTURES the system-prompt sections the plugin
 * registers — this is the text the host sends to the model with every request.
 */
function createContext() {
  const routes = []
  const warnings = []
  const sections = []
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
    tools: { register: () => () => {}, guard: () => () => {} },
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
  return { ctx, routes, warnings, sections }
}

/**
 * The prompt the host injects on EVERY request, captured through the real
 * registration path.
 *
 * @returns {string}
 */
function capturedPromptText() {
  const { ctx, sections } = createContext()
  apply(ctx, { stateFile: tempStateFile(), recoveryDelayMs: 0, enabled: true })
  const section = sections.find((entry) => entry && entry.name === SECTION_NAME)
  assert.ok(section, `the plugin must register the system-prompt section ${SECTION_NAME}`)
  assert.equal(typeof section.text, 'string', 'the registered section must carry text')
  return section.text
}

/**
 * The first line of the prompt that talks about something.
 *
 * @param {string} text
 * @param {string} needle
 * @returns {string} the line, or '' when no line mentions it
 */
function lineWith(text, needle) {
  return text.split('\n').find((line) => line.includes(needle)) || ''
}

test('the prompt the host injects every turn tells the model how to report a change', () => {
  const text = capturedPromptText()

  // The registered text IS the exported prompt: the export cannot drift away
  // from what the host really sends.
  assert.equal(text, AUTORESTART_PROMPT)

  // The rules that were already there must still be there.
  assert.match(text, /continuum_apply/, 'the trigger criteria must survive the new block')
  assert.match(text, /continuum_status/, 'the trigger criteria must survive the new block')

  // (1) NAME THE GEAR. All four gears the host can report must be in the text,
  //     so the model can pick one instead of saying "it worked".
  for (const gear of ['`reload`', '`reload+refresh`', '`restart-queued`', '`nothing`']) {
    assert.ok(text.includes(gear), `the prompt must name the gear ${gear} the host reports`)
  }

  // (2) A QUEUED RESTART IS NOT A FINISHED RESTART. The line about
  //     `restart-queued` must say it is queued AND that it has not run.
  const queued = lineWith(text, '`restart-queued`')
  assert.ok(queued, 'the prompt must say what a queued restart is')
  assert.match(queued, /queue/i, 'a queued restart must be called queued')
  assert.match(
    queued,
    /(has not|hasn't|not)\s+(run|yet|finished|done)/i,
    'a queued restart must be told apart from a finished one',
  )

  // (3) A RELOAD IS NOT A RESTART. The line about `reload` must say the process
  //     did not change and must not be reported as a restart.
  const reload = lineWith(text, '`reload`')
  assert.ok(reload, 'the prompt must say what a reload is')
  assert.match(reload, /process/i, 'a reload must say what happened to the process')
  assert.match(reload, /not a restart/i, 'a reload must not be reported as a restart')

  // (4) ONLY A NEW PROCESS COUNTS AS A RESTART.
  assert.match(
    text,
    /new process/i,
    'the prompt must say that only a host that came back as a new process is a restart',
  )

  // THE FLOOR IS WRITTEN DOWN: one good report and one bad report, so the
  // model knows what "wrong" looks like (not only what "right" looks like).
  assert.match(text, /Good:/i, 'the prompt must show one report that is right')
  const bad = lineWith(text, 'Bad:')
  assert.ok(bad, 'the prompt must show one report that is wrong')
  assert.match(bad, /restart/i, 'the wrong example must be about claiming a restart')
  assert.match(bad, /done|live/i, 'the wrong example must be the bare "done / live" claim')

  // THE PRIORITY, WHEN THE REPORT HAS TO BE SHORT: keep the gear, drop the rest.
  assert.match(text, /keep the gear/i, 'the prompt must say which half of the report survives a short answer')
})

test('the reporting rules are guidance, not a gate', () => {
  const text = capturedPromptText()
  // A gate refuses the model's action; guidance only says how to speak. The
  // prompt must not promise the host will block or refuse a report.
  assert.doesNotMatch(
    text,
    /will refuse|is refused|request denied|we will block|you are not allowed/i,
    'the reporting rules must not be written as a refusal rule (that is the gate\'s job)',
  )
})
