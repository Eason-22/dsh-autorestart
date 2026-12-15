/**
 * THE RESTART REQUEST'S OWN PARAMETERS (2026-12-06).
 *
 * `continuum_restart` is not a model-facing tool any more: the model asks for
 * a restart through `continuum_apply`, and that door always takes the DEFAULT
 * path (`resume:true`, `parkGoals:true`, no defer). The BODY that carries the
 * restart still takes the four parameters it has always taken, and this file
 * pins what each of them does:
 *
 *   - `reason`        - why the restart is needed
 *   - `resume`        - `false` means "do not bring me back"
 *   - `defer_seconds` - push the first idle check into the future
 *   - `parkGoals`     - `false` means "do not disarm the goal"
 *
 * A capability that cannot be reached cannot be kept alive, so the internal
 * handler is reachable from here (the runtime hands it back) even though the
 * model never sees it.
 *
 * WHAT IS ASSERTED: the values that reach `requestRestart()` - the checkpoint
 * records them verbatim - plus the fact that the model-facing door keeps the
 * default path and offers no way around it.
 */

import './_tmp-guard.mjs'
import { isolateMarketState } from './_market-isolation.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { apply } from '../index.js'

// THE MARKET OF THIS MACHINE MUST NOT REACH THESE TESTS (2026-12-07). The gate
// reads the plugin market's queue log and its status route, and both live on
// the machine the suite runs on — so the colour of a test would depend on
// whether THIS machine happened to have an update queued. See
// test/_market-isolation.mjs.
isolateMarketState()

/** A temporary state directory for one plugin instance. */
function tempStateFile(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-ar-params-${label}-`))
  const file = path.join(dir, 'state.json')
  const profile = path.join(dir, 'profile')
  fs.mkdirSync(profile, { recursive: true })
  return { dir, file, profile, backups: path.join(dir, 'backups') }
}

/** One agent as the host reports it. `id` is the SESSION id. */
const agent = (sessionId, extra = {}) => ({
  id: sessionId,
  status: 'running',
  session: { header: { id: sessionId } },
  ...extra,
})

/**
 * A fake Cordis context: just enough of one for the plugin to boot and for a
 * restart request to be written down.
 */
function createContext({ agents, profile }) {
  const routes = []
  const tools = []
  const webServer = {
    register: (route) => {
      routes.push(route)
      return () => {}
    },
    getOrigin: () => 'http://127.0.0.1:1234',
    tapIndex: () => () => {},
  }
  const previousProfileDir = process.env.DSH_PROFILE_DIR
  process.env.DSH_PROFILE_DIR = profile
  const ctx = {
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    fiber: { state: 2 },
    agents: {
      list: () => agents,
      roots: () => agents,
      get: (id) => agents.find((a) => a.id === id),
    },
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
    get: (name) => {
      if (name === 'webServer') return webServer
      if (name === 'sessionController') {
        return { list: () => Promise.resolve({ items: [] }) }
      }
      return undefined
    },
  }
  return {
    ctx,
    routes,
    tools,
    restore() {
      if (previousProfileDir === undefined) delete process.env.DSH_PROFILE_DIR
      else process.env.DSH_PROFILE_DIR = previousProfileDir
    },
  }
}

/**
 * Boot the plugin and hand back both doors: the internal handler (which takes
 * the four parameters) and the model-facing `continuum_apply` (which does
 * not).
 */
async function bootPlugin(label) {
  const setup = tempStateFile(label)
  const harness = createContext({ agents: [agent('sess-caller')], profile: setup.profile })
  const runtime = apply(harness.ctx, { restartMode: 'command', restartCommand: 'echo restart', rollbackTimeoutMs: 1000,
    stateFile: setup.file,
    backupDir: setup.backups,
    restartCommand: 'restart-the-host',
    resumeOnBoot: true,
    forceRestartWhenBusy: true,
  })
  const internal = runtime.internalRestartTool
  assert.ok(internal, 'the internal restart handler is reachable through the runtime')
  const applyTool = harness.tools.find((entry) => entry.name === 'continuum_apply')
  assert.ok(applyTool, 'the continuum_apply tool is registered')
  const exec = { agent: { id: 'sess-caller' } }
  return {
    setup,
    tools: harness.tools,
    internal,
    applyTool,
    restore: harness.restore,
    harness,
    exec,
  }
}

/** Read the persisted checkpoint the plugin writes. */
function readState(stateFile) {
  if (!fs.existsSync(stateFile)) return undefined
  return JSON.parse(fs.readFileSync(stateFile, 'utf8'))
}

test('the internal handler takes the default path when nothing is passed', async () => {
  const { setup, internal, exec, restore } = await bootPlugin('defaults')
  const before = Date.now()
  try {
    await internal.execute({}, exec)
  } finally {
    restore()
  }
  const after = Date.now()

  const restart = (readState(setup.file) || {}).restart
  assert.ok(restart, 'the checkpoint records the restart request')
  assert.equal(restart.resume, true, 'resume defaults to true')
  assert.equal(restart.parkGoals, true, 'parkGoals defaults to true')
  assert.ok(
    restart.requestedAt >= before && restart.requestedAt <= after,
    'no defer: the request is due NOW, not in the future',
  )
})

test('resume:false reaches the restart request', async () => {
  const { setup, internal, exec, restore } = await bootPlugin('noresume')
  try {
    await internal.execute({ reason: 'do not resume me', resume: false }, exec)
  } finally {
    restore()
  }

  const restart = (readState(setup.file) || {}).restart
  assert.ok(restart, 'the checkpoint records the restart request')
  assert.equal(restart.resume, false, 'the request says: do not bring this session back')
  assert.equal(
    restart.requesters[0].resume,
    false,
    'the requester row carries it too - this is what the boot pass reads',
  )
})

test('defer_seconds pushes the first idle check into the future', async () => {
  const { setup, internal, exec, restore } = await bootPlugin('defer')
  const before = Date.now()
  try {
    await internal.execute({ reason: 'later', defer_seconds: 30 }, exec)
  } finally {
    restore()
  }
  const after = Date.now()

  const restart = (readState(setup.file) || {}).restart
  assert.ok(restart, 'the checkpoint records the restart request')
  assert.ok(
    restart.requestedAt >= before + 29_000,
    `the request is due in ~30s, not now (requestedAt=${restart.requestedAt}, before=${before})`,
  )
  assert.ok(
    restart.requestedAt <= after + 31_000,
    `the request is due in ~30s, not later than that (requestedAt=${restart.requestedAt}, after=${after})`,
  )
})

test('parkGoals:false reaches the restart request', async () => {
  const { setup, internal, exec, restore } = await bootPlugin('nopark')
  try {
    await internal.execute({ reason: 'keep my goal', parkGoals: false }, exec)
  } finally {
    restore()
  }

  const restart = (readState(setup.file) || {}).restart
  assert.ok(restart, 'the checkpoint records the restart request')
  assert.equal(restart.parkGoals, false, 'no goal is disarmed when the caller says so')
})

test('the model-facing door is continuum_apply, and it takes the default path', async () => {
  const { setup, tools, applyTool, exec, restore } = await bootPlugin('modeldoor')

  // THE MODEL NEVER SEES THE INTERNAL HANDLER (it is not a `continuum_` name
  // and it is never registered).
  const names = tools.map((entry) => entry.name)
  assert.ok(!names.includes('continuum_restart'), 'continuum_restart is not registered')
  assert.ok(!names.includes('internal-restart'), 'the internal handler is not registered')
  assert.ok(names.includes('continuum_apply'), 'continuum_apply is the one door')

  // AND IT OFFERS NO WAY AROUND THE DEFAULTS: no `resume`, no `deferSeconds`,
  // no `parkGoals` on the model's parameters.
  const properties = Object.keys(applyTool.parameters.properties)
  assert.deepEqual(properties.sort(), ['changes', 'mode', 'note'])
  for (const forbidden of ['resume', 'parkGoals', 'deferSeconds', 'defer_seconds']) {
    assert.ok(!properties.includes(forbidden), `continuum_apply does not expose ${forbidden}`)
  }

  // THE ANSWER STILL HAS EXACTLY EIGHT KEYS (the schema is strict).
  //
  // `willResume` came with the restart cycle (2026-12-13): the answer says
  // whether THIS session is one of the sessions the pending restart will wake.
  assert.deepEqual(
    Object.keys(applyTool.output.schema.properties).sort(),
    ['action', 'did', 'nextStep', 'pending', 'reason', 'replaced', 'restartReason', 'willResume'],
  )

  const before = Date.now()
  try {
    const answer = await applyTool.execute({ mode: 'restart', note: 'later' }, exec)
    assert.ok(answer, 'the tool answered')
    assert.equal(answer.action, 'restart-queued', 'the restart was queued')
  } finally {
    restore()
  }
  const after = Date.now()

  const restart = (readState(setup.file) || {}).restart
  assert.ok(restart, 'the checkpoint records the restart request')
  assert.equal(restart.resume, true, 'the model door always resumes the caller')
  assert.equal(restart.parkGoals, true, 'the model door always parks the goal')
  assert.ok(
    restart.requestedAt >= before && restart.requestedAt <= after,
    'the model door never defers',
  )
})
