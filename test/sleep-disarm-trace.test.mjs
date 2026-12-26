/**
 * Tests for the trace a disarmed shutdown intent leaves on disk.
 *
 * The report was: "I armed the shutdown last night, and this morning the
 * intent was gone." The only path that clears the intent is the disarm, and
 * the disarm used to leave nothing but one log line — the running Host does
 * not keep its logs, so "the intent was gone" could not be proven afterwards.
 *
 * The rule now: **every disarm writes a trace.** The file `last-sleep.json`
 * sits next to the other `last-*.json` records of the plugin and says WHEN the
 * intent was cleared (at), WHY it was cleared (reason) and what the intent
 * looked like before it went away (armedAt, countdownSeconds).
 *
 * A trace that cannot be written must never break the disarm: the intent is
 * cleared first, and the file is a side effect of that, not the other way
 * round.
 */

// Every temporary directory this file creates is removed when the run ends.
import './_tmp-guard.mjs'
import { isolateMarketState } from './_market-isolation.mjs'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  apply,
  readSleepTraceRecord,
  SLEEP_TRACE_FILE,
  sweepSleepTraceTemps,
  writeSleepTraceRecord,
} from '../index.js'

// THE MARKET OF THIS MACHINE MUST NOT REACH THESE TESTS (2026-12-07). The gate
// reads the plugin market's queue log and its status route, and both live on
// the machine the suite runs on — so the colour of a test would depend on
// whether THIS machine happened to have an update queued. See
// test/_market-isolation.mjs.
isolateMarketState()

const SLEEP_PATH = '/__dsh_autorestart/sleep'

/* ------------------------------------------------------------------ *
 * The Host half.
 * ------------------------------------------------------------------ */

/** A temporary state file for the plugin. */
function tempStateFile(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-autorestart-sleep-trace-${label}-`))
  return path.join(dir, 'state.json')
}

/**
 * A fake Cordis context: the routes, the timers, the tools — and a logger
 * that keeps what it was told, so the test can look at the warnings.
 */
function createContext({ agents = [], logs = [] } = {}) {
  const routes = []
  const timers = []
  const tools = []
  const webServer = {
    register: (route) => {
      routes.push(route)
      return () => {}
    },
    getOrigin: () => 'http://127.0.0.1:1234',
    tapIndex: () => () => {},
  }
  const record = (level) => (...parts) => {
    logs.push({
      level,
      message: parts
        .map((part) => (typeof part === 'string' ? part : JSON.stringify(part)))
        .join(' '),
    })
  }
  const ctx = {
    logger: {
      info: record('info'),
      warn: record('warn'),
      error: record('error'),
    },
    fiber: { state: 2 },
    agents: {
      list: () => agents,
      roots: () => agents,
      get: () => undefined,
    },
    goals: {
      get: () => undefined,
      resume: () => undefined,
    },
    tools: {
      register: (tool) => {
        tools.push(tool)
        return () => {}
      },
      guard: () => () => {},
    },
    on: () => () => {},
    effect: (fn) => {
      fn()
      return () => {}
    },
    interval: (fn, ms) => {
      const timer = { fn, ms, disposed: false }
      timers.push(timer)
      return () => {
        timer.disposed = true
      }
    },
    timeout: (fn) => {
      fn()
      return () => {}
    },
    get: (name) => (name === 'webServer' ? webServer : undefined),
  }
  return { ctx, routes, timers, tools, logs }
}

function fakeResponse() {
  return {
    statusCode: 0,
    headers: {},
    body: '',
    setHeader(name, value) {
      this.headers[String(name).toLowerCase()] = value
    },
    end(chunk) {
      this.body = chunk === undefined ? '' : String(chunk)
    },
  }
}

function fakeRequest(method, body, url) {
  const payload = typeof body === 'string' ? body : JSON.stringify(body ?? {})
  return {
    method,
    url: url || SLEEP_PATH,
    headers: { 'content-type': 'application/json' },
    socket: { remoteAddress: '127.0.0.1' },
    on(event, handler) {
      if (event === 'data') handler(payload)
      else if (event === 'end') handler()
      return this
    },
  }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 10))

async function callSleep(routes, method, body) {
  const entry = routes.find((route) => route.path === SLEEP_PATH)
  assert.ok(entry, 'the sleep route is registered')
  const response = fakeResponse()
  entry.handler(fakeRequest(method, body), response)
  await settle()
  return JSON.parse(response.body)
}

function readState(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

/**
 * Mount the plugin on a temporary state file.
 *
 * `spawn` replaces the process spawner: the default one records the power off
 * and reports a child that is already running.
 */
function applyPlugin(ctx, file, overrides = {}, spawn) {
  const powerOffs = []
  apply(
    ctx,
    {
      stateFile: file,
      recoveryDelayMs: 0,
      enabled: true,
      restartGraceMs: 0,
      sleepCountdownSeconds: 20,
      ...overrides,
    },
    {
      sleepSpawn:
        spawn ||
        ((command, args) => {
          powerOffs.push({ command, args })
          return { pid: 4242, unref() {} }
        }),
    },
  )
  return { powerOffs }
}

/**
 * A fake child process that reports a real exit code to `runShutdown`:
 * `spawn` then `exit` with the given code (0 = executed, non-zero = refused).
 * Nothing is ever executed — this is a plain EventEmitter.
 */
function exitedChild(code) {
  return () => {
    const child = new EventEmitter()
    child.pid = 4242
    child.unref = () => {}
    setTimeout(() => {
      child.emit('spawn')
      child.emit('exit', code, null)
    }, 5)
    return child
  }
}

/* ------------------------------------------------------------------ *
 * The helpers of the test itself.
 * ------------------------------------------------------------------ */

/** The trace file of a state directory, or null while it is not there. */
function traceOf(stateDir) {
  const target = path.join(stateDir, SLEEP_TRACE_FILE)
  if (!fs.existsSync(target)) return null
  if (!fs.statSync(target).isFile()) return null
  return readSleepTraceRecord(stateDir)
}

/**
 * Wait for the disarm to leave its FINAL trace.
 *
 * A real shutdown writes two records: `phase:'submitted'` before the spawn
 * (what is about to happen) and `phase:'final'` when the result is known.
 * Only the final one is the trace of how the intent ended.
 */
async function waitForTrace(stateDir, timeoutMs = 5000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const trace = traceOf(stateDir)
    if (trace && (trace.phase === undefined || trace.phase === 'final' || trace.phase === 'stale')) return trace
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  return null
}

/**
 * Arm the shutdown intent and let it end one way or another:
 * `cancel` clears it by hand, every other way ends with the machine going off
 * (or refusing to).
 */
async function disarmOnce({ label, countdownSeconds = 20, cancel = false, dryRun = false, spawn }) {
  const file = tempStateFile(label)
  const stateDir = path.dirname(file)
  const logs = []
  const { ctx, routes } = createContext({ logs })
  const previousDryRun = process.env.DSH_AUTORESTART_SLEEP_DRYRUN
  if (dryRun) process.env.DSH_AUTORESTART_SLEEP_DRYRUN = '1'
  try {
    applyPlugin(ctx, file, { sleepCountdownSeconds: countdownSeconds }, spawn)
    await callSleep(routes, 'POST', { action: 'arm' })
    if (cancel) await callSleep(routes, 'POST', { action: 'cancel' })
    const trace = await waitForTrace(stateDir)
    return { trace, logs, state: readState(file), stateDir }
  } finally {
    if (dryRun) {
      if (previousDryRun === undefined) delete process.env.DSH_AUTORESTART_SLEEP_DRYRUN
      else process.env.DSH_AUTORESTART_SLEEP_DRYRUN = previousDryRun
    }
  }
}

/** Every trace has to say the same four things. */
function assertCompleteTrace(trace, reason) {
  assert.ok(trace, `the disarm wrote ${SLEEP_TRACE_FILE}`)
  assert.equal(typeof trace.at, 'number', 'the trace says WHEN it was written')
  assert.ok(trace.at > 0, 'the moment in the trace is a real one')
  assert.equal(trace.reason, reason, 'the trace says WHY the intent was cleared')
  assert.equal(typeof trace.armedAt, 'number', 'the trace says WHEN the intent was armed')
  assert.ok(trace.armedAt > 0, 'the armed moment in the trace is a real one')
  assert.equal(typeof trace.countdownSeconds, 'number', 'the trace says how long the countdown was')
}

/* ------------------------------------------------------------------ *
 * The four reasons a shutdown intent can end.
 * ------------------------------------------------------------------ */

test('a cancelled shutdown intent leaves a trace behind', async () => {
  const { trace, state } = await disarmOnce({ label: 'cancelled', cancel: true })
  assertCompleteTrace(trace, 'cancelled')
  assert.equal(trace.countdownSeconds, 20, 'the trace remembers the countdown of the intent')
  assert.equal(state.sleep, null, 'the intent is cleared')
})

test('a dry run leaves a trace behind', async () => {
  const { trace, state } = await disarmOnce({ label: 'dry-run', countdownSeconds: 0, dryRun: true })
  assertCompleteTrace(trace, 'dry-run')
  assert.equal(trace.countdownSeconds, 0, 'the trace remembers the countdown of the intent')
  assert.equal(state.sleep, null, 'the intent is cleared')
})

test('a shutdown that went through leaves a trace behind', async () => {
  // A spawner that reports exit code 0: the ONLY outcome that counts as
  // executed. A spawner without events is "unknown" now (one-shot contract).
  const { trace, state } = await disarmOnce({
    label: 'shutdown-completed',
    countdownSeconds: 0,
    spawn: exitedChild(0),
  })
  assertCompleteTrace(trace, 'shutdown-completed')
  assert.equal(trace.countdownSeconds, 0, 'the trace remembers the countdown of the intent')
  assert.equal(trace.phase, 'final', 'the trace is the final record of the run')
  assert.equal(trace.verdict, 'executed')
  assert.equal(trace.confirmed, true)
  assert.equal(trace.exitCode, 0)
  assert.equal(state.sleep, null, 'the intent is cleared')
})

test('a shutdown whose answer is unknown is consumed, not reported as completed', async () => {
  // The default fake spawner returns a child without events: the command may
  // have run, its answer is unknown. The ticket is spent, and the trace must
  // NOT claim the shutdown completed nor tell the user to retry.
  const { trace, state } = await disarmOnce({ label: 'shutdown-unknown', countdownSeconds: 0 })
  assertCompleteTrace(trace, 'shutdown-unknown')
  assert.equal(trace.countdownSeconds, 0, 'the trace remembers the countdown of the intent')
  assert.equal(trace.phase, 'final')
  assert.equal(trace.verdict, 'unknown')
  assert.equal(trace.confirmed, false)
  assert.equal(trace.error, null)
  assert.equal(state.sleep, null, 'the spent intent is gone from the checkpoint')
})

test('a shutdown that failed leaves a trace behind', async () => {
  const { trace, state } = await disarmOnce({
    label: 'shutdown-failed',
    countdownSeconds: 0,
    spawn: () => {
      throw new Error('the machine refused to go off')
    },
  })
  assertCompleteTrace(trace, 'shutdown-failed')
  assert.equal(trace.countdownSeconds, 0, 'the trace remembers the countdown of the intent')
  assert.equal(state.sleep, null, 'the intent is cleared')
})

/* ------------------------------------------------------------------ *
 * A trace that cannot be written must not break the disarm.
 * ------------------------------------------------------------------ */

test('a state directory that cannot hold the trace does not break the disarm', async () => {
  const file = tempStateFile('unwritable')
  const stateDir = path.dirname(file)
  // A DIRECTORY with the name of the trace file: the temporary file can be
  // written, but it cannot be renamed onto a directory — so the write fails
  // in a way that has nothing to do with the permissions of the machine.
  fs.mkdirSync(path.join(stateDir, SLEEP_TRACE_FILE))
  const logs = []
  const { ctx, routes } = createContext({ logs })

  applyPlugin(ctx, file, { sleepCountdownSeconds: 20 })
  await callSleep(routes, 'POST', { action: 'arm' })
  await callSleep(routes, 'POST', { action: 'cancel' })
  await settle()

  assert.equal(readState(file).sleep, null, 'the intent was cleared anyway')
  assert.equal(traceOf(stateDir), null, 'there is no trace to read')
  const warnings = logs.filter((entry) => entry.level === 'warn').map((entry) => entry.message)
  assert.ok(
    warnings.some((message) => message.includes('sleep trace')),
    `the failure is reported, got ${JSON.stringify(warnings)}`,
  )
})

/* ------------------------------------------------------------------ *
 * ORPHANED SLEEP-TRACE TEMP FILES (A15).
 *
 * A trace is written as `last-sleep.json.tmp-<12 lowercase hex>` and renamed.
 * A process killed in between leaves that temporary file behind. The sweep
 * removes ONLY those files: own prefix, exact 12-hex suffix, regular file,
 * top level of the state directory. Everything else is left alone.
 * ------------------------------------------------------------------ */

test('the orphan sweep removes only own sleep-trace regular temp files at the top level', (t) => {
  const file = tempStateFile('sweep-own')
  const dir = path.dirname(file)
  const removedNames = ['last-sleep.json.tmp-0123456789ab', 'last-sleep.json.tmp-ffffffffffff']
  for (const name of removedNames) fs.writeFileSync(path.join(dir, name), 'half-written orphan')
  // Everything here LOOKS related but is not one of our exact temp files.
  const keptFiles = [
    'last-sleep.json',                                  // the official record
    'state.json.tmp-0123456789ab',                      // the checkpoint's temp
    'last-sleep.json.tmp-0123456789a',                  // 11 hex
    'last-sleep.json.tmp-0123456789abc',                // 13 hex
    'last-sleep.json.tmp-0123456789ab.bak',             // extra suffix
    'last-sleep.json.tmp-0123456789ag',                 // non-hex character
    'other.json.tmp-0123456789ab',                      // another prefix
    'xlast-sleep.json.tmp-0123456789ab',                // not the exact prefix
    'real-target.txt',                                  // a symlink target below
  ]
  for (const name of keptFiles) fs.writeFileSync(path.join(dir, name), 'keep me')
  // A DIRECTORY wearing an exact matching name: never unlinked.
  const directoryName = 'last-sleep.json.tmp-aaaaaaaaaaaa'
  fs.mkdirSync(path.join(dir, directoryName))
  // The sweep is not recursive: an orphan in a subdirectory is not its business.
  fs.mkdirSync(path.join(dir, 'nested'))
  const nestedOrphan = path.join(dir, 'nested', 'last-sleep.json.tmp-cccccccccccc')
  fs.writeFileSync(nestedOrphan, 'nested orphan')
  // A SYMLINK wearing an exact matching name: lstat says it is not a regular
  // file, so it must survive (the target is not touched either). Creating a
  // symlink may be refused on this machine; then that case is only reported.
  let symlinkName = null
  try {
    symlinkName = 'last-sleep.json.tmp-bbbbbbbbbbbb'
    fs.symlinkSync(path.join(dir, 'real-target.txt'), path.join(dir, symlinkName), 'file')
  } catch (error) {
    symlinkName = null
    t.diagnostic(`symlink could not be created on this machine (${error && error.code ? error.code : error}); symlink case not exercised`)
  }

  const before = fs.readdirSync(dir)
  const matching = before.filter((name) => /^last-sleep\.json\.tmp-[0-9a-f]{12}$/.test(name))
  const report = sweepSleepTraceTemps(dir)

  assert.deepEqual([...report.removed].sort(), [...removedNames].sort(), 'only the matching regular files are removed')
  assert.equal(report.scanned, before.length, 'scanned counts the real top-level entries examined')
  assert.equal(report.candidates, matching.length, 'candidates counts the real names that matched the exact pattern')
  assert.deepEqual(report.failed, [])
  for (const name of removedNames) {
    assert.equal(fs.existsSync(path.join(dir, name)), false, `${name} is gone`)
  }
  for (const name of keptFiles) {
    assert.equal(fs.existsSync(path.join(dir, name)), true, `${name} is left alone`)
  }
  const directoryStat = fs.lstatSync(path.join(dir, directoryName))
  assert.equal(directoryStat.isDirectory(), true, 'a directory with a matching name is left alone')
  assert.equal(fs.existsSync(nestedOrphan), true, 'nothing below the top level is touched')
  if (symlinkName !== null) {
    const linkStat = fs.lstatSync(path.join(dir, symlinkName))
    assert.equal(linkStat.isSymbolicLink(), true, 'a symlink with a matching name is left alone')
    assert.equal(fs.existsSync(path.join(dir, 'real-target.txt')), true, 'the symlink target is left alone too')
  }
})

test('an uppercase hex suffix is not one of our orphaned temp files', () => {
  // In its own directory: on a case-insensitive filesystem (Windows) an
  // uppercase twin cannot coexist with the lowercase orphan, so it is checked
  // separately — the pattern is case-sensitive and the file must survive.
  const file = tempStateFile('sweep-uppercase')
  const dir = path.dirname(file)
  const upper = path.join(dir, 'last-sleep.json.tmp-0123456789AB')
  fs.writeFileSync(upper, 'keep me')
  const report = sweepSleepTraceTemps(dir)
  assert.deepEqual(report.removed, [])
  assert.equal(report.candidates, 0, 'uppercase hex is not a candidate')
  assert.equal(fs.existsSync(upper), true, 'uppercase hex is left alone')
})

test('activating the plugin sweeps its own orphaned trace temps before sleep starts', () => {
  const file = tempStateFile('sweep-startup')
  const dir = path.dirname(file)
  const orphan = path.join(dir, 'last-sleep.json.tmp-0123456789ab')
  const foreign = path.join(dir, 'state.json.tmp-0123456789ab')
  fs.writeFileSync(orphan, '{"partial":')
  fs.writeFileSync(foreign, 'not ours')
  const { ctx } = createContext()
  applyPlugin(ctx, file)
  assert.equal(fs.existsSync(orphan), false, 'the orphan is swept at activation')
  assert.equal(fs.existsSync(foreign), true, 'another temp file is not touched')
})

test('writing a trace sweeps own orphans first and leaves other files alone', () => {
  const file = tempStateFile('sweep-before-write')
  const dir = path.dirname(file)
  const orphan = path.join(dir, 'last-sleep.json.tmp-0123456789ab')
  const foreign = path.join(dir, 'state.json.tmp-0123456789ab')
  fs.writeFileSync(orphan, 'partial')
  fs.writeFileSync(foreign, 'not ours')
  const written = writeSleepTraceRecord(dir, { at: 123, phase: 'final', reason: 'test' })
  assert.equal(written.ok, true)
  assert.equal(fs.existsSync(orphan), false, 'the orphan is swept before the new trace is written')
  assert.equal(fs.existsSync(foreign), true, 'other files stay')
  assert.deepEqual(readSleepTraceRecord(dir), { at: 123, phase: 'final', reason: 'test' })
  assert.deepEqual(fs.readdirSync(dir).filter((name) => /^last-sleep\.json\.tmp-/.test(name)), [])
})

test('a failed trace rename removes the temporary file it just created', () => {
  const file = tempStateFile('sweep-own-failure')
  const dir = path.dirname(file)
  const written = writeSleepTraceRecord(dir, { at: 1 }, {
    rename: () => {
      throw new Error('simulated rename failure')
    },
  })
  assert.equal(written.ok, false)
  assert.match(written.error, /simulated rename failure/)
  assert.equal(fs.existsSync(path.join(dir, SLEEP_TRACE_FILE)), false)
  assert.deepEqual(
    fs.readdirSync(dir).filter((name) => /^last-sleep\.json\.tmp-/.test(name)),
    [],
    'the temp file this call created is cleaned up',
  )
})

test('sweep failures only warn, and a later trace write still succeeds', () => {
  const file = tempStateFile('sweep-warn')
  const dir = path.dirname(file)
  const orphanName = 'last-sleep.json.tmp-0123456789ab'
  const orphan = path.join(dir, orphanName)
  fs.writeFileSync(orphan, 'partial')
  const warnings = []
  const log = { warn: (...parts) => warnings.push(parts.join(' ')) }

  // lstat fails for the candidate: warned, nothing removed, nothing thrown.
  const statReport = sweepSleepTraceTemps(dir, {
    lstat: () => {
      throw new Error('simulated lstat EIO')
    },
    log,
  })
  assert.deepEqual(statReport.failed, [orphanName])
  assert.deepEqual(statReport.removed, [])
  assert.equal(fs.existsSync(orphan), true)
  assert.ok(
    warnings.some((message) => message.includes('orphaned sleep trace temp file') && message.includes('simulated lstat EIO')),
    `the lstat failure is warned, got ${JSON.stringify(warnings)}`,
  )

  // readdir fails: warned, empty report, nothing thrown.
  const readReport = sweepSleepTraceTemps(dir, {
    readdir: () => {
      throw new Error('simulated readdir EIO')
    },
    log,
  })
  assert.equal(readReport.scanned, 0)
  assert.deepEqual(readReport.removed, [])
  assert.ok(warnings.some((message) => message.includes('simulated readdir EIO')))

  // unlink fails during a real trace write: warned, the write STILL succeeds.
  const before = warnings.length
  const written = writeSleepTraceRecord(dir, { at: 7, phase: 'final', reason: 'after-warning' }, {
    unlink: () => {
      throw new Error('simulated unlink EACCES')
    },
    log,
  })
  assert.equal(written.ok, true, 'the trace write is not blocked by the failed sweep')
  assert.deepEqual(readSleepTraceRecord(dir), { at: 7, phase: 'final', reason: 'after-warning' })
  assert.equal(fs.existsSync(orphan), true, 'the file that could not be unlinked is still there')
  assert.ok(
    warnings.slice(before).some((message) => message.includes('simulated unlink EACCES') && message.includes('orphaned sleep trace temp file')),
    'the unlink failure is warned',
  )
})
