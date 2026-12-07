/**
 * THE ONE-TIME QUESTION ABOUT THE RESCUE BUTTON ON THE DESKTOP (2026-11-30).
 *
 * The user asked for it in one sentence: 「弹窗问用户要不要用这个功能，要的话，
 * 就会在桌面放一个救援按钮」. This file pins the Host side of that question:
 *
 *   1. `POST /rescue-icon` with `{"action":"skip"}` records the answer and
 *      touches NOTHING on the machine;
 *   2. `POST /rescue-icon` with `{"action":"install"}` really puts the button on
 *      the desktop and records the answer;
 *   3. the answer is remembered ACROSS A RESTART (a fresh runtime reads the
 *      record back), so the question is not asked again;
 *   4. the answer does NOT live in `state.onboarding`: that record holds ONE
 *      answer, and the one that is in it today belongs to the question about
 *      the supervisor. A second question must not erase it - so the answer of
 *      the supervisor survives answering this one.
 *
 * EVERYTHING THIS FILE TOUCHES IS IN A TEMPORARY DIRECTORY: the state
 * directory, the "desktop" and the icon copy. The real desktop of the user is
 * never written by a test run.
 */

// Every temporary directory this file creates is removed when the run ends.
import './_tmp-guard.mjs'
import { isolateMarketState } from './_market-isolation.mjs';
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test';

import {
  buildRescueIconRoute,
  createRuntime,
  normalizeConfig,
} from '../index.js';

// THE MARKET OF THIS MACHINE MUST NOT REACH THESE TESTS (2026-12-07). The gate
// reads the plugin market's queue log and its status route, and both live on
// the machine the suite runs on — so the colour of a test would depend on
// whether THIS machine happened to have an update queued. See
// test/_market-isolation.mjs.
isolateMarketState();

/** The file the answer of this question is written to. */
const RECORD_FILE = 'rescue-icon-choice.json'

/**
 * A host that has nothing.
 *
 * The runtime asks the host for services it can live without (the sessions
 * service, the session controller); `null` is the honest answer for all of
 * them, and the plugin handles that.
 */
const emptyCtx = {
  get: () => null,
  effect: () => () => {},
  timeout: (fn, ms) => setTimeout(fn, ms),
  interval: (fn, ms) => setInterval(fn, ms),
  goals: { list: () => [] },
  agents: { list: () => [] },
};

/**
 * The runtime of the plugin, with its state directory in a temporary place.
 *
 * @param {string} stateDir
 * @returns {{ runtime: object, config: object }}
 */
function makeRuntime(stateDir) {
  const config = normalizeConfig({ stateFile: path.join(stateDir, 'state.json') })
  const runtime = createRuntime(emptyCtx, config)
  return { runtime, config }
}

/**
 * A LAUNCHER IN A TEMPORARY PLACE, with a stub .bat next to it.
 *
 * WHY THIS EXISTS (2026-12-07): the installer writes the profile wrapper NEXT
 * TO THE LAUNCHER IT IS GIVEN - `tools/rescue/install-shortcut.mjs` puts it in
 * the launcher's own directory. A test that does not say where the launcher is
 * therefore writes that wrapper into the REPOSITORY, and the wrapper points at
 * a sandbox that is gone the next minute: litter nobody asked for. So the test
 * says where the launcher is, and the repository stays clean.
 *
 * @param {string} tag what this sandbox is for; it shows up in the directory name
 * @returns {string} the launcher the desktop icon should point at
 */
function temporaryLauncher(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-rescue-icon-${tag}-`))
  const launcher = path.join(dir, 'launch-rescue.bat')
  fs.writeFileSync(launcher, '@echo off\r\n')
  return launcher
}

/**
 * The runtime AS THE ROUTE SEES IT, with the desktop, the icon copy and the
 * launcher pointed at temporary places. Everything else is the real runtime.
 *
 * @param {object} runtime
 * @param {{ desktopDir: string, iconCopyPath: string, target: string }} places
 * @returns {object}
 */
function runtimeWithTemporaryPlaces(runtime, places) {
  return {
    get rescueIconOffer() { return runtime.rescueIconOffer },
    get env() { return runtime.env },
    async installRescueIcon() {
      return runtime.installRescueIcon({
        desktopDir: places.desktopDir,
        iconCopyPath: places.iconCopyPath,
        target: places.target,
      })
    },
    recordRescueIconChoice(choice) { return runtime.recordRescueIconChoice(choice) },
  }
}

/**
 * Serve the route on a real local HTTP server and post to it.
 *
 * @param {object} route
 * @param {object} body
 * @returns {Promise<{ status: number, json: any }>}
 */
async function post(route, body) {
  const server = http.createServer((req, res) => {
    if (req.url !== route.path) {
      res.statusCode = 404
      res.end('{}')
      return
    }
    route.handler(req, res)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  try {
    const response = await fetch(`http://127.0.0.1:${port}${route.path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    const text = await response.text()
    let json = null
    try {
      json = JSON.parse(text)
    } catch {
      json = { raw: text }
    }
    return { status: response.status, json }
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}

test('the answer of the rescue-icon question is remembered, and the question is not asked again', { skip: process.platform !== 'win32' }, async (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-rescue-icon-state-'))
  const desktopDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-rescue-icon-desktop-'))
  const iconCopyPath = path.join(desktopDir, 'icon.ico')

  const { runtime, config } = makeRuntime(stateDir)
  const target = temporaryLauncher('remembered')
  const route = buildRescueIconRoute(
    emptyCtx,
    runtimeWithTemporaryPlaces(runtime, { desktopDir, iconCopyPath, target }),
    config,
  )

  // BEFORE ANY ANSWER: the question may be asked, and nothing is recorded.
  assert.equal(runtime.rescueIconChoice, null)
  // THE CONTRACT WITH THE INTERFACE (2026-11-30): `rescueIconOffer` is a
  // BOOLEAN, the exact sibling of `supervisorOffer`. The interface reads it
  // with `typeof info.rescueIconOffer === 'boolean'` - an object there would
  // silently fall back to "ask the card anyway".
  assert.equal(typeof runtime.rescueIconOffer, 'boolean')
  assert.equal(runtime.rescueIconOffer, true)
  assert.equal(fs.existsSync(path.join(stateDir, RECORD_FILE)), false)

  await t.test('「不要」records the answer and touches nothing on the machine', async () => {
    const answer = await post(route, { action: 'skip', confirmed: true })
    assert.equal(answer.status, 200)
    assert.equal(answer.json.ok, true)
    assert.equal(answer.json.choice, 'skip')
    assert.equal(answer.json.shortcut, null)
    // NO shortcut was created: the desktop is still empty.
    assert.deepEqual(fs.readdirSync(desktopDir), [])
  })

  await t.test('the record says which question was answered and what the answer was', () => {
    const raw = JSON.parse(fs.readFileSync(path.join(stateDir, RECORD_FILE), 'utf8'))
    assert.equal(raw.feature, 'rescueIcon')
    assert.equal(raw.choice, 'skip')
    assert.equal(typeof raw.version, 'string')
    assert.equal(typeof raw.answeredAt, 'number')
  })

  await t.test('「要」really puts the button on the desktop and records the answer', { skip: process.platform !== 'win32' }, async () => {
    const answer = await post(route, { action: 'install', confirmed: true })
    assert.equal(answer.status, 200)
    assert.equal(answer.json.ok, true)
    assert.equal(answer.json.choice, 'install')
    assert.ok(answer.json.shortcut, 'the answer names the shortcut it created')
    assert.equal(answer.json.shortcut.desktopDir, desktopDir)
    // The shortcut is really there.
    assert.ok(fs.existsSync(path.join(desktopDir, 'DSH救援.lnk')))
    const raw = JSON.parse(fs.readFileSync(path.join(stateDir, RECORD_FILE), 'utf8'))
    assert.equal(raw.feature, 'rescueIcon')
    assert.equal(raw.choice, 'install')
  })

  await t.test('answering again changes the answer', async () => {
    const answer = await post(route, { action: 'skip', confirmed: true })
    assert.equal(answer.status, 200)
    assert.equal(answer.json.choice, 'skip')
    const raw = JSON.parse(fs.readFileSync(path.join(stateDir, RECORD_FILE), 'utf8'))
    assert.equal(raw.choice, 'skip')
  })
})

test('the answer survives a restart of the Host, so the question is asked ONCE', () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-rescue-icon-restart-'))
  const first = makeRuntime(stateDir)
  assert.equal(first.runtime.rescueIconChoice, null)
  assert.equal(first.runtime.rescueIconOffer, true)
  first.runtime.recordRescueIconChoice('skip')

  // A FRESH runtime, as after a restart of the Host: it reads the record back.
  const second = makeRuntime(stateDir)
  assert.equal(second.runtime.rescueIconChoice.choice, 'skip')
  assert.equal(typeof second.runtime.rescueIconOffer, 'boolean')
  assert.equal(second.runtime.rescueIconOffer, false)
})

test('answering the rescue-icon question does NOT erase the answer about the supervisor', () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-rescue-icon-supervisor-'))
  const { runtime } = makeRuntime(stateDir)

  // THE ANSWER OF THE OTHER QUESTION (the supervisor) is recorded first.
  runtime.recordSupervisorChoice('install')
  assert.equal(runtime.onboardingChoice.feature, 'supervisor')
  assert.equal(runtime.supervisorOffer, false)

  // Now this question is answered.
  runtime.recordRescueIconChoice('install')
  assert.equal(runtime.rescueIconChoice.choice, 'install')

  // THE ANSWER OF THE SUPERVISOR IS STILL THERE. `state.onboarding` holds ONE
  // answer, so the rescue icon must NOT have been written into it.
  assert.equal(runtime.onboardingChoice.feature, 'supervisor')
  assert.equal(runtime.onboardingChoice.choice, 'install')
  assert.equal(runtime.supervisorOffer, false)
})

test('the route refuses an answer it does not understand, and refuses an unconfirmed install', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-rescue-icon-bad-'))
  const desktopDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-rescue-icon-bad-desktop-'))
  const { runtime, config } = makeRuntime(stateDir)
  const route = buildRescueIconRoute(
    emptyCtx,
    runtimeWithTemporaryPlaces(runtime, {
      desktopDir,
      iconCopyPath: path.join(desktopDir, 'icon.ico'),
      target: temporaryLauncher('refused'),
    }),
    config,
  )

  const unknown = await post(route, { action: 'maybe', confirmed: true })
  assert.equal(unknown.status, 400)
  assert.equal(unknown.json.ok, false)
  assert.equal(typeof unknown.json.error, 'string')
  assert.ok(unknown.json.error.length > 0)

  const unconfirmed = await post(route, { action: 'install' })
  assert.equal(unconfirmed.status, 400)
  assert.equal(unconfirmed.json.ok, false)
  assert.equal(typeof unconfirmed.json.error, 'string')
  // Nothing was written to the machine and nothing was recorded.
  assert.deepEqual(fs.readdirSync(desktopDir), [])
  assert.equal(fs.existsSync(path.join(stateDir, RECORD_FILE)), false)
})
