/**
 * THE TEST ENVIRONMENT MUST NEVER WRITE INTO THE USER'S REAL STATE DIRECTORY
 * (2026-11-03).
 *
 * A test that forgot its `stateFile` fell through to the default, which is the
 * machine's own `.dsh/storages/dsh-autorestart/state.json`. The plugin then wrote
 * `access.json` / `watchdog-ready.json` there with the test's fake port (1234). The
 * watchdog reads that port to decide whether the host is alive, so a test run could
 * leave it probing a port that does not exist.
 *
 * The guard in `resolveStateFile` refuses that LOUDLY (a silent skip would hide the
 * missing `stateFile` for ever). These tests pin the refusal and the reason.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { isolateMarketState } from './_market-isolation.mjs'
import { apply } from '../index.js'

// THE MARKET OF THIS MACHINE MUST NOT REACH THESE TESTS (2026-12-07). The gate
// reads the plugin market's queue log and its status route, and both live on
// the machine the suite runs on — so the colour of a test would depend on
// whether THIS machine happened to have an update queued. See
// test/_market-isolation.mjs.
isolateMarketState()

/**
 * Is `target` really INSIDE the directory `dir`? A string prefix is not enough:
 * `~/.dsh-scratch/...` starts with `~/.dsh` but is a sibling directory, not the
 * real state directory. `path.relative` answers the directory-boundary question.
 */
function isInsideDirectory(target, dir) {
  const relative = path.relative(path.resolve(dir), path.resolve(target))
  return relative !== ''
    && relative !== '..'
    && !relative.startsWith('..' + path.sep)
    && !path.isAbsolute(relative)
}

function fakeContext() {
  return {
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    fiber: { state: 2 },
    agents: { list: () => [], roots: () => [], get: () => undefined },
    goals: { get: () => undefined, resume: () => undefined },
    tools: { register: () => () => {}, guard: () => () => {} },
    on: () => () => {},
    effect: (fn) => { fn(); return () => {} },
    interval: () => () => {},
    timeout: () => () => {},
    get: () => undefined,
  }
}

test('the real user state directory is REFUSED while tests are running', () => {
  const homedir = os.homedir()
  const realFile = path.join(homedir, '.dsh', 'storages', 'dsh-autorestart', 'state.json')

  const saved = process.env.NODE_TEST_CONTEXT
  process.env.NODE_TEST_CONTEXT = 'child-v8'
  // The shared market isolation points DSH_HOME at its scratch sandbox. This
  // test is about the REAL user state directory (the one the guard refuses),
  // so hide DSH_HOME for its duration and put it back afterwards.
  const savedHome = process.env.DSH_HOME
  delete process.env.DSH_HOME
  try {
    assert.throws(
      // No stateFile: exactly the mistake the guard exists for.
      () => apply(fakeContext(), { recoveryDelayMs: 0, enabled: true }),
      (error) => {
        assert.match(String(error.message), /refusing to use the REAL user state directory while running tests/)
        assert.ok(
          String(error.message).includes(realFile),
          'the message names the directory it refused: ' + String(error.message),
        )
        assert.match(String(error.message), /pass an explicit stateFile/)
        assert.match(String(error.message), /watchdog would then probe the wrong port/)
        return true
      },
    )
  } finally {
    if (saved === undefined) delete process.env.NODE_TEST_CONTEXT
    else process.env.NODE_TEST_CONTEXT = saved
    if (savedHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = savedHome
  }
})

test('a temporary stateFile is accepted and declared to be honoured', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-state-guard-'))
  const stateFile = path.join(dir, 'state.json')
  const runtime = apply(fakeContext(), { stateFile, recoveryDelayMs: 0, enabled: true })
  try {
    assert.equal(runtime.stateFile, stateFile, 'the temporary state file is what the runtime uses')
    assert.equal(isInsideDirectory(stateFile, path.join(os.homedir(), '.dsh')), false, 'and it is not inside the real .dsh')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('the real-.dsh check follows directory boundaries, not a string prefix', () => {
  const home = os.homedir()
  const realDsh = path.join(home, '.dsh')
  // The shared scratch area the test rules require is a SIBLING of ~/.dsh; its
  // name merely starts with ".dsh" and must never be mistaken for the real one.
  const scratchState = path.join(home, '.dsh-scratch', 'test-runs', 'dsh-autorestart', 'run-1', 'state.json')
  assert.equal(isInsideDirectory(scratchState, realDsh), false, '.dsh-scratch is not inside .dsh')
  // The protection itself is NOT relaxed: a file really below ~/.dsh is inside.
  const realState = path.join(realDsh, 'storages', 'dsh-autorestart', 'state.json')
  assert.equal(isInsideDirectory(realState, realDsh), true, 'a real ~/.dsh/storages path is inside the real .dsh')
  assert.equal(isInsideDirectory(path.join(realDsh, 'access.json'), realDsh), true, 'a direct child of ~/.dsh is inside')
  // The directory itself is not a state file inside it, and a look-alike parent
  // name (".dsh-other") is not inside either.
  assert.equal(isInsideDirectory(realDsh, realDsh), false, 'the directory is not a file inside itself')
  assert.equal(isInsideDirectory(path.join(home, '.dsh-other', 'state.json'), realDsh), false)
})

test('without the test signal the default directory is still allowed (production)', () => {
  const saved = process.env.NODE_TEST_CONTEXT
  delete process.env.NODE_TEST_CONTEXT
  const savedHome = process.env.DSH_HOME
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-state-prod-'))
  process.env.DSH_HOME = dir
  try {
    // A fake DSH_HOME keeps this from touching the real directory while proving the
    // guard stays out of the way when it is not a test run.
    const runtime = apply(fakeContext(), { recoveryDelayMs: 0, enabled: true })
    assert.equal(runtime.stateFile, path.join(dir, 'storages', 'dsh-autorestart', 'state.json'))
  } finally {
    if (saved === undefined) delete process.env.NODE_TEST_CONTEXT
    else process.env.NODE_TEST_CONTEXT = saved
    if (savedHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = savedHome
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
