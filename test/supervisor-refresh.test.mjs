/**
 * R4-02: THE INSTALLED STANDALONE SUPERVISOR COPY MUST BE REFRESHED ON UPGRADE.
 *
 * `supervisor/supervisor.js` is copied to `<stateDir>/supervisor/supervisor.js`
 * at install time. Updating the plugin package does not touch that copy, so an
 * existing installation would keep the OLD supervisor (restart silently does
 * nothing, no exit-intent credential).
 *
 * This file pins:
 *   1. an old installed copy is detected as stale (`supervisorScriptStatus`,
 *      `supervisorStatus().scriptStale` + readable reason);
 *   2. `refreshSupervisorScript` atomically replaces it with the packaged copy,
 *      leaves config/lock/pid/control (and any autostart record) untouched,
 *      and is idempotent;
 *   3. no installed supervisor → refresh is a no-op (never creates one);
 *   4. a locked copy that cannot be replaced → `{ok:false, stale:true, error}`,
 *      old file intact, no temp residue; status keeps saying stale;
 *   5. plugin activation (`apply`) performs the refresh for an existing install;
 *   6. a STILL RUNNING old supervisor (legacy `{ok:true}` without
 *      scriptVersion/capabilities) is NEVER accepted as an issued restart: the
 *      plugin runtime voids credentials and falls back to its command, ending
 *      failed with a readable reason rather than pretending it was issued.
 */
import './_tmp-guard.mjs'
import { isolateMarketState } from './_market-isolation.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import test from 'node:test'

import {
  apply,
  createRuntime,
  normalizeConfig,
  profileBindingOf,
  readRestartRequestRecord,
  takePreRestartSnapshot,
} from '../index.js'
import { requestRestart } from '../lib/checkpoint.js'
import { readExitIntent } from '../lib/exit-intent.js'
import {
  SUPERVISOR_SCRIPT_MARKER,
  buildSupervisorConfig,
  packagedSupervisorPath,
  refreshSupervisorScript,
  requestSupervisorAction,
  supervisorPaths,
  supervisorResponseIsCurrent,
  supervisorScriptFacts,
  supervisorScriptStatus,
  supervisorStatus,
  writeSupervisorConfig,
} from '../lib/supervisor.js'

isolateMarketState()

const OLD_SUPERVISOR = [
  '// old installed supervisor copy (before issue #12)',
  '// no control-handler wiring, no scriptVersion, no exit-intent capability',
  "console.log('old supervisor')",
  '',
].join('\n')

function tempStateDir(label = 'dsh-supervisor-refresh-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), label))
}

function tempProfile(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-supervisor-refresh-profile-'))
  t.after(() => { try { fs.rmSync(base, { recursive: true, force: true }) } catch {} })
  const profile = path.join(base, 'profile')
  fs.mkdirSync(path.join(profile, 'node_modules', 'demo-plugin'), { recursive: true })
  fs.writeFileSync(path.join(profile, 'cordis.patch.yml'), 'rows:\n  - id: demo\n', 'utf8')
  fs.writeFileSync(path.join(profile, 'package.json'), '{"name":"demo-profile"}\n', 'utf8')
  fs.writeFileSync(path.join(profile, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n', 'utf8')
  return profile
}

function withProfileEnv(t, profile) {
  const previous = process.env.DSH_PROFILE_DIR
  process.env.DSH_PROFILE_DIR = profile
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_PROFILE_DIR
    else process.env.DSH_PROFILE_DIR = previous
  })
}

/** Seed an old installed supervisor copy + config + running-ish state files. */
function seedOldInstall(dir) {
  const paths = supervisorPaths(dir)
  fs.mkdirSync(paths.dir, { recursive: true })
  fs.writeFileSync(paths.script, OLD_SUPERVISOR, 'utf8')
  writeSupervisorConfig(dir, buildSupervisorConfig({
    stateDir: dir, kind: 'windows-schtasks', mode: 'installed', execPath: 'node', argv: ['host.js'],
  }))
  fs.writeFileSync(paths.pid, '999999999', 'utf8')
  fs.writeFileSync(paths.lock, '{"owner":"test"}', 'utf8')
  fs.writeFileSync(paths.control, JSON.stringify({ type: 'tcp', host: '127.0.0.1', port: 9 }), 'utf8')
  return paths
}

function tempFilesIn(dir) {
  try {
    return fs.readdirSync(dir).filter((name) => name.includes('.tmp-'))
  } catch {
    return []
  }
}

test('old installed supervisor copy is detected as stale; refresh replaces it atomically and leaves config/lock/pid/control untouched', () => {
  const dir = tempStateDir()
  const paths = seedOldInstall(dir)
  const configBefore = fs.readFileSync(paths.config, 'utf8')
  const pidBefore = fs.readFileSync(paths.pid, 'utf8')
  const lockBefore = fs.readFileSync(paths.lock, 'utf8')
  const controlBefore = fs.readFileSync(paths.control, 'utf8')
  const packaged = fs.readFileSync(packagedSupervisorPath(), 'utf8')

  const before = supervisorScriptStatus(dir)
  assert.equal(before.exists, true)
  assert.equal(before.stale, true, 'a copy without scriptVersion/restart-exit-intent is stale')
  assert.equal(before.installedVersion, null)
  assert.equal(before.packagedVersion, 2)
  assert.equal(before.hasExitIntent, false)
  assert.equal(before.packagedHasExitIntent, true)

  const statusBefore = supervisorStatus({ stateDir: dir, env: {}, platform: 'win32', inspectExternal: () => ({ reason: '' }) })
  assert.equal(statusBefore.scriptStale, true)
  assert.equal(statusBefore.detail.script.stale, true)
  assert.match(statusBefore.reason, /installed supervisor script is outdated/)
  // R5-03: the user-visible status text says what to do about the running old supervisor.
  assert.match(statusBefore.reason, /restart the supervisor \(reinstall it, sign out and sign back in, or restart the supervisor process\)/)

  const refreshed = refreshSupervisorScript(dir)
  assert.equal(refreshed.ok, true, String(refreshed.error))
  assert.equal(refreshed.refreshed, true)
  assert.equal(refreshed.changed, true)
  assert.equal(refreshed.stale, false)
  assert.equal(refreshed.staleBefore, true)
  assert.equal(refreshed.previousVersion, null)
  assert.equal(fs.readFileSync(paths.script, 'utf8'), packaged, 'the installed copy equals the packaged script')
  assert.equal(fs.readFileSync(paths.config, 'utf8'), configBefore, 'config untouched')
  assert.equal(fs.readFileSync(paths.pid, 'utf8'), pidBefore, 'pid file untouched (no process was killed/restarted)')
  assert.equal(fs.readFileSync(paths.lock, 'utf8'), lockBefore, 'lock untouched')
  assert.equal(fs.readFileSync(paths.control, 'utf8'), controlBefore, 'control.json untouched')
  assert.deepEqual(tempFilesIn(paths.dir), [], 'no temp residue')

  const after = supervisorScriptStatus(dir)
  assert.equal(after.stale, false)
  assert.equal(after.installedVersion, 2)
  assert.equal(after.packagedVersion, 2)
  assert.equal(after.hasExitIntent, true)
  assert.equal(after.differs, false)
  const statusAfter = supervisorStatus({ stateDir: dir, env: {}, platform: 'win32', inspectExternal: () => ({ reason: '' }) })
  assert.equal(statusAfter.scriptStale, false)
  assert.equal(statusAfter.detail.script.installedVersion, 2)
  assert.equal(statusAfter.reason.includes('installed supervisor script is outdated'), false)

  // Idempotent: a second refresh does nothing.
  const again = refreshSupervisorScript(dir)
  assert.equal(again.ok, true)
  assert.equal(again.refreshed, false)
  assert.equal(again.changed, false)
  assert.equal(again.stale, false)
})

test('no installed supervisor: refresh is a no-op and never creates a copy', () => {
  const dir = tempStateDir()
  const result = refreshSupervisorScript(dir)
  assert.equal(result.ok, true)
  assert.equal(result.refreshed, false)
  assert.equal(result.installed, false)
  assert.equal(result.stale, false)
  assert.equal(fs.existsSync(supervisorPaths(dir).dir), false, 'activation must not install a supervisor on its own')
  assert.equal(supervisorScriptStatus(dir).exists, false)
  assert.equal(supervisorScriptStatus(dir).stale, false)
})

test('locked old copy: refresh fails visibly (stale stays true), old file intact, no temp residue, retry succeeds', () => {
  const dir = tempStateDir()
  const paths = seedOldInstall(dir)
  const locked = refreshSupervisorScript(dir, {
    renameSyncFn: () => {
      const error = new Error('EPERM: the file is in use by another process')
      error.code = 'EPERM'
      throw error
    },
  })
  assert.equal(locked.ok, false)
  assert.equal(locked.refreshed, false)
  assert.equal(locked.changed, false)
  assert.equal(locked.stale, true)
  assert.equal(locked.pending, true)
  assert.match(String(locked.error), /could not be refreshed/)
  assert.equal(fs.readFileSync(paths.script, 'utf8'), OLD_SUPERVISOR, 'the old copy is left intact')
  assert.deepEqual(tempFilesIn(paths.dir), [], 'the temp file was cleaned up after the failed rename')
  const status = supervisorScriptStatus(dir)
  assert.equal(status.stale, true, 'status keeps reporting the outdated copy')
  const retry = refreshSupervisorScript(dir)
  assert.equal(retry.ok, true)
  assert.equal(retry.refreshed, true)
  assert.equal(supervisorScriptStatus(dir).stale, false)
})

function fakeContext() {
  const tools = new Map()
  const routes = []
  const handlers = new Map()
  const webServer = {
    register: (route) => { routes.push(route); return () => {} },
    getOrigin: () => 'http://127.0.0.1:5601',
    port: 5601,
    tapIndex: () => () => {},
  }
  const ctx = {
    logger: Object.assign(() => undefined, { info: () => {}, warn: () => {}, error: () => {} }),
    fiber: { state: 2 },
    agents: { list: () => [], roots: () => [], get: () => undefined },
    goals: { get: () => undefined, resume: () => undefined, pause: () => undefined, disarm: () => undefined, block: () => undefined },
    tools: { register: (definition) => { if (definition && definition.name) tools.set(definition.name, definition); return () => {} }, guard: () => () => {} },
    get: (name) => (name === 'webServer' ? webServer : undefined),
    on: (event, handler) => {
      const list = handlers.get(event) || []
      list.push(handler)
      handlers.set(event, list)
      return () => {}
    },
    effect: (fn) => { const disposer = fn(); return () => { if (typeof disposer === 'function') disposer() } },
    interval: () => () => {},
    timeout: () => () => {},
    provide: () => {},
    emit: (event, payload) => { for (const handler of handlers.get(event) || []) handler(payload) },
  }
  return { ctx, tools, routes, webServer }
}

test('plugin activation (apply) refreshes an old installed supervisor copy; config is unchanged', (t) => {
  const dir = tempStateDir()
  const profile = tempProfile(t)
  withProfileEnv(t, profile)
  const paths = seedOldInstall(dir)
  const configBefore = fs.readFileSync(paths.config, 'utf8')
  const packaged = fs.readFileSync(packagedSupervisorPath(), 'utf8')
  const stateFile = path.join(dir, 'state.json')
  const fake = fakeContext()
  const runtime = apply(fake.ctx, {
    stateFile,
    recoveryDelayMs: 0,
    enabled: true,
    resumeOnBoot: true,
    maxSessions: 4,
    settleMs: 0,
    restartGraceMs: 0,
    restartMode: 'command',
    restartCommand: 'echo never',
    rollbackTimeoutMs: 1000,
    backupOnRestart: false,
    backupIncludePlugins: false,
    deferPollMs: 250,
  })
  assert.ok(runtime, 'apply returned a runtime')
  assert.equal(fs.readFileSync(paths.script, 'utf8'), packaged, 'activation replaced the old script with the packaged one')
  assert.equal(fs.readFileSync(paths.config, 'utf8'), configBefore, 'the supervisor config is untouched')
  assert.equal(supervisorScriptStatus(dir).stale, false)
  assert.deepEqual(tempFilesIn(paths.dir), [])
})

test('a still-running OLD supervisor response (ok:true without scriptVersion/capabilities) is not accepted as issued', async () => {
  const dir = tempStateDir()
  const paths = supervisorPaths(dir)
  fs.mkdirSync(paths.dir, { recursive: true })
  let legacyRequests = 0
  const server = net.createServer((socket) => {
    let buffer = ''
    socket.on('data', (chunk) => {
      buffer += String(chunk)
      if (buffer.includes('\n')) {
        buffer = ''
        legacyRequests += 1
        // Exactly what the pre-#12 supervisor answered: ok:true, no markers, no kill.
        socket.write(JSON.stringify({ ok: true, action: 'restart', error: null }) + '\n')
      }
    })
    socket.on('error', () => {})
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const port = server.address().port
    fs.writeFileSync(paths.control, JSON.stringify({ type: 'tcp', host: '127.0.0.1', port, pid: process.pid }), 'utf8')
    assert.equal(supervisorResponseIsCurrent({ ok: true, scriptVersion: 2, capabilities: ['restart-exit-intent'] }), true)
    assert.equal(supervisorResponseIsCurrent({ ok: true, action: 'restart', error: null }), false)
    assert.equal(supervisorResponseIsCurrent(null), false)

    const answer = await requestSupervisorAction({ stateDir: dir, action: 'restart', timeoutMs: 2000 })
    assert.equal(legacyRequests, 1)
    assert.equal(answer.ok, false, 'the old supervisor silent ok:true must not be accepted')
    assert.equal(answer.staleSupervisor, true)
    assert.equal(answer.response.ok, true, 'the legacy response itself is returned for diagnostics')
    assert.equal(answer.code, 'supervisor-script-outdated')
    assert.equal(answer.restartSupervisorRequired, true)
    assert.match(String(answer.error), /outdated script/)
    // R5-03: the readable remedy names the concrete actions.
    assert.match(String(answer.error), /restart the supervisor/)
    assert.match(String(answer.error), /reinstall it, sign out and sign back in, or restart the supervisor process/)
    assert.match(String(answer.error), /NOT performed/)
    assert.equal(/falling back/i.test(String(answer.error)), false, 'the stale path no longer promises a command fallback')

    // control 'stop' is not capability-gated (old semantics remain usable).
    const stop = await requestSupervisorAction({ stateDir: dir, action: 'stop', timeoutMs: 2000 })
    assert.equal(stop.ok, true, 'stop is not rejected for an old supervisor')
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('plugin runtime with a still-running OLD supervisor: NO command fallback, credential voided, request failed with readable remedy, host left alive', async (t) => {
  const dir = tempStateDir()
  const profile = tempProfile(t)
  withProfileEnv(t, profile)
  const previousSupervised = process.env.DSH_AUTORESTART_SUPERVISED
  process.env.DSH_AUTORESTART_SUPERVISED = '1'
  t.after(() => {
    if (previousSupervised === undefined) delete process.env.DSH_AUTORESTART_SUPERVISED
    else process.env.DSH_AUTORESTART_SUPERVISED = previousSupervised
  })
  const paths = supervisorPaths(dir)
  fs.mkdirSync(paths.dir, { recursive: true })
  let legacyRequests = 0
  // A legacy supervisor has exactly ONE running host and never spawns another
  // because of this failed request: it sees no kill command at all.
  let legacySpawns = 1
  let legacySignals = 0
  const server = net.createServer((socket) => {
    let buffer = ''
    socket.on('data', (chunk) => {
      buffer += String(chunk)
      if (buffer.includes('\n')) {
        buffer = ''
        legacyRequests += 1
        // Old release: ok:true with no scriptVersion/capabilities; it does NOT
        // kill and cannot cancel/ignore its own pending restart.
        socket.write(JSON.stringify({ ok: true, action: 'restart', error: null }) + '\n')
      }
    })
    socket.on('error', () => {})
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    fs.writeFileSync(paths.control, JSON.stringify({ type: 'tcp', host: '127.0.0.1', port: server.address().port, pid: process.pid }), 'utf8')
    // A prepared credential existed (plugin prepared before asking the supervisor).
    fs.writeFileSync(path.join(dir, 'last-exit-intent.json'), JSON.stringify({
      version: 1, state: 'prepared', kind: 'command', requestKey: 'g1@1', generation: 1, requestedAt: 1,
      bootId: 'b@x', pid: process.pid, profileBinding: profileBindingOf(profile),
      preparedAt: Date.now(), issuedAt: null, voidedAt: null, consumedAt: null, killConfirmedAt: null,
      expiresAt: Date.now() + 60000, reason: null, note: null, gated: null,
    }), 'utf8')
    const stateFile = path.join(dir, 'state.json')
    const fake = fakeContext()
    const commands = []
    let probeCalls = 0
    const runtime = createRuntime(fake.ctx, normalizeConfig({
      stateFile,
      restartMode: 'command',
      restartCommand: 'test-restart-command',
      settleMs: 0,
      restartGraceMs: 0,
      backupOnRestart: false,
      backupIncludePlugins: false,
      rollbackTimeoutMs: 1000,
      deferPollMs: 250,
    }), {
      timer: { interval: () => () => {}, timeout: () => () => {} },
      env: { platform: 'win32', isDesktopApp: false, appExePath: null },
      snapshot: (options) => takePreRestartSnapshot(options),
      runCommand: async ({ command }) => {
        commands.push(command)
        legacySignals += 1
        legacySpawns += 1
        return { ok: true, command, pid: 5555, exitCode: 0, signal: null, timedOut: false, error: null, output: '', onSpawnError: null }
      },
      scheduleDetached: () => ({ ok: true, method: 'test', error: null }),
      launchWatcher: () => ({ ok: true, method: 'test', error: null }),
      probeInstance: async () => {
        probeCalls += 1
        return { ok: false, reason: 'never reached' }
      },
    })
    requestRestart(runtime.state, { reason: 'legacy supervisor cannot restart', bySessionId: 'sess-self' })
    await runtime.executeRestart()

    assert.equal(legacyRequests, 1, 'the old supervisor was asked once')
    assert.equal(commands.length, 0, 'R5-01: the stale-supervisor path MUST NOT fall back to the killing restart command')
    assert.equal(probeCalls, 0, 'no new-instance probe because no command was issued')
    assert.equal(legacySignals, 0, 'the host was NOT killed')
    assert.equal(legacySpawns, 1, 'no second host was spawned')
    // Credential voided (a prepared one became void), request terminal failed.
    const finalIntent = readExitIntent(dir)
    assert.notEqual(finalIntent, null)
    assert.equal(finalIntent.state, 'void', 'the credential is explicitly voided')
    const finalRecord = readRestartRequestRecord(dir)
    assert.equal(finalRecord.result, 'failed', 'terminal failed — never issued, never retried in a loop')
    assert.equal(finalRecord.by, 'supervisor')
    assert.equal(finalRecord.staleSupervisor, true)
    assert.equal(finalRecord.restartSupervisorRequired, true)
    assert.equal(finalRecord.supervisorScriptOutdated, true)
    assert.match(String(finalRecord.reason), /outdated script/)
    assert.match(String(finalRecord.reason), /restart the supervisor \(reinstall it, sign out and sign back in, or restart the supervisor process\)/)
    assert.match(String(finalRecord.reason), /NOT performed/)
    assert.equal(runtime.state.restart ?? null, null, 'no pending request is left behind')
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('R5-04: the packaged supervisor carries the fixed machine-readable marker line; old copies without it are stale', () => {
  const packaged = fs.readFileSync(packagedSupervisorPath(), 'utf8')
  assert.equal(
    SUPERVISOR_SCRIPT_MARKER,
    '// @dsh-autorestart-supervisor-script version=2 capabilities=restart-exit-intent,restart-refusal',
  )
  const markerLines = packaged.split(/\r?\n/).filter((line) => line.trim().startsWith('// @dsh-autorestart-supervisor-script '))
  assert.deepEqual(markerLines.map((line) => line.trim()), [SUPERVISOR_SCRIPT_MARKER],
    'exactly one marker line, and it equals the constant lib/supervisor.js compares against')
  // The marker sits near the top of the script (after the imports), not buried.
  assert.ok(packaged.indexOf(SUPERVISOR_SCRIPT_MARKER) < 3000, 'the marker is in the top section of the supervisor script')
  const facts = supervisorScriptFacts(packaged)
  assert.equal(facts.validMarker, true)
  assert.equal(facts.version, 2)
  assert.equal(facts.hasExitIntent, true)
  assert.deepEqual(facts.capabilities, ['restart-exit-intent', 'restart-refusal'])
  assert.equal(facts.marker, SUPERVISOR_SCRIPT_MARKER)

  // An old copy (no marker at all) is recognized and stale — even if it
  // happens to mention the runtime constants somewhere else in its text.
  const oldFacts = supervisorScriptFacts([
    'export const SUPERVISOR_SCRIPT_VERSION = 2',
    "export const SUPERVISOR_CAPABILITIES = ['restart-exit-intent']",
  ].join('\n'))
  assert.equal(oldFacts.validMarker, false)
  assert.equal(oldFacts.version, null)
  assert.equal(oldFacts.hasExitIntent, false)

  // A malformed / truncated marker is NOT accepted.
  const malformed = supervisorScriptFacts('// @dsh-autorestart-supervisor-script version=2\n')
  assert.equal(malformed.validMarker, false)
  assert.equal(malformed.version, null)
  assert.equal(malformed.hasExitIntent, false)

  // A copy with a modified marker/missing capability is stale.
  const dir = tempStateDir()
  const paths = seedOldInstall(dir)
  const tampered = packaged.replace('capabilities=restart-exit-intent,restart-refusal', 'capabilities=other-feature')
  fs.writeFileSync(paths.script, tampered, 'utf8')
  const status = supervisorScriptStatus(dir, { packagedSource: packaged })
  assert.equal(status.stale, true, 'a marker without restart-exit-intent is stale')
  assert.equal(status.hasExitIntent, false)
})

test('R5-01 cleanup: the superseded control mechanisms are deleted from the supervisor source (no parallel old path)', () => {
  const packaged = fs.readFileSync(packagedSupervisorPath(), 'utf8')
  assert.equal(packaged.includes('pendingAction'), false, 'the old generic pendingAction mechanism is gone (flags only)')
  assert.equal(packaged.includes('SUPERVISOR_RESPONSE_KILL_GRACE_MS'), false, 'the fixed 75ms grace is gone (protocol ack + bounded timeout)')
  assert.equal(/if \(action === ['"]stop['"]\)\s*\{[\s\S]{0,200}child\.kill/.test(packaged), false,
    'the old stop->child.kill branch is gone from the child handler')
  assert.ok(packaged.includes('SUPERVISOR_RESTART_ACK_TIMEOUT_MS'), 'the bounded ack fallback has one named constant')
  assert.ok(packaged.includes("actionName === 'restart-ack'"), 'the ack is handled before any execute')
})
