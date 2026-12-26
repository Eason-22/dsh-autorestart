/**
 * THE MARKET STATE A TEST MUST NOT READ FROM THE REAL MACHINE (2026-12-07).
 *
 * THE DEFECT THIS FIXES: fifteen tests were RED on a machine that has the
 * plugin market installed and GREEN on a machine that has not. The gate was
 * right — the machine really had an update queued — and the TEST was wrong: it
 * built the scenario "nobody is working, so the restart must go" and then let
 * the gate read the machine's own market into that scenario. A test whose
 * colour depends on the machine it ran on is worse than a red test: the CI box
 * and the developer's laptop can disagree, and nothing in the test says why.
 *
 * THE GATE ASKS THE MARKET TWO QUESTIONS, AND BOTH ANSWERS CAME FROM THE
 * MACHINE:
 *
 *   1. "IS AN UPDATE STILL WAITING IN YOUR QUEUE?" — the queue lives in the
 *      BROWSER, so the market's status route answers "idle" while an update
 *      waits; the market's own log (`<profileDir>/.dsh-market/log.ndjson`) is
 *      the only witness of it. The profile directory is resolved from
 *      `DSH_PROFILE_DIR` FIRST (`resolveProfileDirDetailed`), so a test that
 *      points it at a sandbox of its own never reads the machine's log.
 *   2. "ARE YOU INSTALLING RIGHT NOW?" — the market's status route,
 *      `GET /dsh-market/status`. The plugin calls
 *      `probeMarketStatus({ url, timeoutMs })`, and that function falls back to
 *      `globalThis.fetch` when the caller passes no `fetchImpl` — so
 *      answering the market's path inside `fetch` injects the answer exactly
 *      where the plugin reads it.
 *
 * WHY ONE HELPER AND NOT A FIX IN EACH TEST: the isolation lives in ONE
 * place, so a test file that starts a plugin instance declares ONCE that it
 * runs against a sandbox and not against the machine. A test that forgets the
 * isolation is red on one machine and green on the next; a test file that
 * says so is the same on every machine.
 *
 * WHAT THIS DOES NOT CHANGE: not one assertion. The gate still evaluates the
 * market — it just evaluates THIS test's market, the way it evaluates the
 * market of a machine that has no plugin market installed.
 *
 * ESM only, Node builtins only.
 */

// The temp-directory guard must be in place BEFORE the sandbox is made, so the
// sandbox is removed when the run ends — however the run ends.
import './_tmp-guard.mjs'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { MARKET_STATUS_PATH } from '../lib/market-probe.js'

/** What the market's status route answers. Idle is the default. */
const answer = {
  busy: false,
  packageName: null,
  phase: null,
  probes: 0,
}

/**
 * Is this URL the market's status route?
 *
 * THE PATH, NOT THE HOST: the plugin asks `http://127.0.0.1:<port>/dsh-market/status`
 * by default and a configured `marketStatusUrl` may point anywhere — but the
 * ROUTE is the market's own, and that is what this helper answers.
 *
 * @param {unknown} url
 * @returns {boolean}
 */
function isMarketStatusUrl(url) {
  const text = typeof url === 'string'
    ? url
    : (url && typeof url.url === 'string' ? url.url : '')
  if (text === '') return false
  try {
    const pathname = new URL(text).pathname
    return pathname === MARKET_STATUS_PATH || pathname.endsWith(MARKET_STATUS_PATH)
  } catch {
    return false
  }
}

/**
 * THE MARKET, AS THE TEST SEES IT.
 *
 * A test that needs "the market is installing something" says so here; a test
 * that needs "nobody is working" says nothing at all — the default answer is
 * the idle market, which is what a machine without the plugin market gives.
 */
export const market = {
  /** How many times the plugin asked the market (the probe is countable). */
  get probes() {
    return answer.probes
  },
  /** The market is installing `packageName` right now. */
  setInstalling(packageName = 'dsh-market-test', phase = 'install') {
    answer.busy = true
    answer.packageName = packageName
    answer.phase = phase
    return market
  },
  /** The market is idle: nothing is installing, nothing is queued. */
  setIdle() {
    answer.busy = false
    answer.packageName = null
    answer.phase = null
    return market
  },
}

let installed = false

/**
 * Give THIS PROCESS a market of its own.
 *
 * IDEMPOTENT: the sandbox and the `fetch` answer are process-wide, so a file
 * can call this once at the top and every test in it is isolated. Calling it
 * again is harmless.
 *
 * @param {{ after?: (fn: () => void) => void }} [t] the test context, when the
 *   caller wants the market's answer reset when that test ends
 * @returns {typeof market}
 */
export function isolateMarketState(t) {
  install()
  market.setIdle()
  if (t && typeof t.after === 'function') {
    t.after(() => {
      market.setIdle()
    })
  }
  return market
}

/** The one-time installation: a sandbox profile and the market's answer. */
function install() {
  if (installed) return
  installed = true

  // (1) THE PROFILE. The market's log and the plugin files live under it, so a
  //     sandbox without them answers "this machine has no market, and no
  //     plugin files are moving" — exactly what a machine without the plugin
  //     market answers. A missing log is read as "nothing is queued"
  //     (`readMarketLogTail` never throws), and the first plugin-file sample
  //     is a baseline, never a change.
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ar-market-iso-'))
  const profile = path.join(base, 'profile')
  fs.mkdirSync(profile, { recursive: true })
  const previousProfileDir = process.env.DSH_PROFILE_DIR
  process.env.DSH_PROFILE_DIR = profile
  // THE HARNESS HOME IS PART OF THE SANDBOX TOO (F1, 2026-12-26). The plugin's
  // runtime.persist() asks resolveProfileDirDetailed() for the profile and that
  // resolver REMEMBERS the answer in `<DSH_HOME>/storages/dsh-autorestart/
  // profile-dir.json` by default. Redirecting only DSH_PROFILE_DIR left DSH_HOME
  // pointing at the real `~/.dsh`, so every mounted test rewrote the production
  // memo with this sandbox profile. Point DSH_HOME at a directory under the
  // same scratch base and restore the previous value when the process exits.
  const dshHome = path.join(base, 'dsh-home')
  fs.mkdirSync(dshHome, { recursive: true })
  const previousDshHome = process.env.DSH_HOME
  process.env.DSH_HOME = dshHome
  process.on('exit', () => {
    if (previousProfileDir === undefined) delete process.env.DSH_PROFILE_DIR
    else process.env.DSH_PROFILE_DIR = previousProfileDir
    if (previousDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousDshHome
  })

  // (2) THE MARKET'S STATUS ROUTE. `probeMarketStatus` reads it through
  //     `globalThis.fetch`, so this is where the answer is injected. Every
  //     OTHER url is left alone: the helper isolates the market, not the net.
  const realFetch = globalThis.fetch
  if (typeof realFetch !== 'function') return
  globalThis.fetch = async (url, init) => {
    if (!isMarketStatusUrl(url)) return realFetch(url, init)
    answer.probes += 1
    return {
      ok: true,
      status: 200,
      json: async () => ({
        busy: answer.busy,
        active: answer.busy,
        currentPackage: answer.busy ? answer.packageName : null,
        phase: answer.busy ? answer.phase : null,
      }),
    }
  }
  process.on('exit', () => {
    globalThis.fetch = realFetch
  })
}
