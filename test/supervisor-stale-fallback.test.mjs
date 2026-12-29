/**
 * R5-01 / R5-02: single-instance guarantees and the protocol acknowledgement.
 *
 *  - R5-02: an accepted restart is NOT killed until the requester sends
 *    `restart-ack` (sent only after it persisted `result:'issued'`). A silent
 *    OLD requester still gets its kill after the bounded ack timeout.
 *  - R5-01①: a REFUSED restart by the CURRENT supervisor clears its accepted
 *    flags; when the plugin safely falls back to its restart command and that
 *    command kills the host, the supervisor's health probe finds the new
 *    instance and WAITS — it must not spawn a second host.
 *
 * (The old-supervisor no-command-fallback path and the real-child ack E2E live
 * in test/supervisor-refresh.test.mjs and
 * test/supervisor-exit-intent-reconcile.test.mjs.)
 */
import './_tmp-guard.mjs'
import { isolateMarketState } from './_market-isolation.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import test from 'node:test'
import { EventEmitter } from 'node:events'

import {
  createRuntime,
  normalizeConfig,
  readRestartRequestRecord,
  takePreRestartSnapshot,
} from '../index.js'
import { requestRestart } from '../lib/checkpoint.js'
import { openControlChannel, runSupervisor } from '../supervisor/supervisor.js'

isolateMarketState()

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(predicate, timeoutMs = 4000, stepMs = 10) {
  const started = Date.now()
  for (;;) {
    if (await predicate()) return true
    if (Date.now() - started >= timeoutMs) return false
    await sleep(stepMs)
  }
}

function sendLine(port, message) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ port, host: '127.0.0.1' })
    let buffer = ''
    const timer = setTimeout(() => {
      try { socket.destroy() } catch { /* ignore */ }
      reject(new Error('control line timeout'))
    }, 3000)
    socket.on('connect', () => {
      try { socket.write(JSON.stringify(message) + '\n') } catch { /* handled by error */ }
    })
    socket.on('data', (chunk) => {
      buffer += String(chunk)
      const index = buffer.indexOf('\n')
      if (index < 0) return
      clearTimeout(timer)
      const line = buffer.slice(0, index)
      try { socket.destroy() } catch { /* ignore */ }
      resolve(line)
    })
    socket.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
  })
}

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

test('R5-02 protocol: accepted restart is NOT executed until restart-ack; ack kills immediately; a silent requester falls back to the bounded timeout', async () => {
  // Case 1: fast ack (new plugin). The ack arrives well before the timeout.
  let executedAt = null
  const channel = await openControlChannel({
    host: '127.0.0.1',
    port: 0,
    log: () => {},
    restartAckTimeoutMs: 600,
    onAction: (action) => (action === 'restart'
      ? { ok: true, execute: () => { executedAt = Date.now() } }
      : undefined),
  })
  assert.equal(channel.ok, true)
  try {
    const answeredAt = Date.now()
    const response = JSON.parse(await sendLine(channel.port, { action: 'restart' }))
    assert.equal(response.ok, true)
    assert.equal(response.scriptVersion, 2)
    assert.ok(response.capabilities.includes('restart-exit-intent'))
    await sleep(120)
    assert.equal(executedAt, null, 'no kill before the requester acknowledges that issued was persisted')
    const ackSentAt = Date.now()
    const ack = JSON.parse(await sendLine(channel.port, { action: 'restart-ack' }))
    assert.equal(ack.ok, true)
    assert.equal(ack.action, 'restart-ack')
    assert.equal(await waitFor(() => executedAt !== null, 400), true, 'the ack triggers the deferred kill')
    assert.ok(executedAt >= ackSentAt, 'the kill happens after the ack')
    assert.ok(executedAt - answeredAt < 550, 'the kill came from the ack, not from the 600ms fallback timeout')
  } finally {
    channel.close()
  }

  // Case 2: silent requester (an old plugin that sends no ack). The kill still
  // runs after the bounded ack timeout so old plugins are never stranded.
  let executed2 = null
  const channel2 = await openControlChannel({
    host: '127.0.0.1',
    port: 0,
    log: () => {},
    restartAckTimeoutMs: 160,
    onAction: (action) => (action === 'restart'
      ? { ok: true, execute: () => { executed2 = Date.now() } }
      : undefined),
  })
  assert.equal(channel2.ok, true)
  try {
    const answeredAt = Date.now()
    const response = JSON.parse(await sendLine(channel2.port, { action: 'restart' }))
    assert.equal(response.ok, true)
    await sleep(70)
    assert.equal(executed2, null, 'within the bounded timeout nothing has been killed yet')
    assert.equal(await waitFor(() => executed2 !== null, 600), true, 'the bounded ack timeout still performs the kill')
    assert.ok(executed2 - answeredAt >= 120, 'the fallback waits for the configured timeout, it is not immediate')
  } finally {
    channel2.close()
  }
})

test('R5-01①: a refused restart by the current supervisor does not respawn when the plugin command fallback replaces the host (spawn count stays 1)', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-r5-refuse-'))
  t.after(() => { try { fs.rmSync(base, { recursive: true, force: true }) } catch {} })
  const profile = path.join(base, 'profile')
  fs.mkdirSync(path.join(profile, 'node_modules', 'demo-plugin'), { recursive: true })
  fs.writeFileSync(path.join(profile, 'cordis.patch.yml'), 'rows:\n  - id: demo\n', 'utf8')
  fs.writeFileSync(path.join(profile, 'package.json'), '{"name":"demo-profile"}\n', 'utf8')
  const dir = path.join(base, 'state')
  fs.mkdirSync(dir, { recursive: true })
  const previousProfileDir = process.env.DSH_PROFILE_DIR
  const previousSupervised = process.env.DSH_AUTORESTART_SUPERVISED
  process.env.DSH_PROFILE_DIR = profile
  process.env.DSH_AUTORESTART_SUPERVISED = '1'
  t.after(() => {
    if (previousProfileDir === undefined) delete process.env.DSH_PROFILE_DIR
    else process.env.DSH_PROFILE_DIR = previousProfileDir
    if (previousSupervised === undefined) delete process.env.DSH_AUTORESTART_SUPERVISED
    else process.env.DSH_AUTORESTART_SUPERVISED = previousSupervised
  })

  // The boot-state marker belongs to another pid → the supervisor pre-check
  // REFUSES (cannot bind the exit-intent credential); it never kills the host.
  fs.writeFileSync(path.join(dir, 'boot-state.json'), JSON.stringify({
    state: 'starting', at: 1, bootId: 'old-boot@0123456789abcdef', pid: 999999,
  }), 'utf8')
  fs.writeFileSync(path.join(dir, 'last-restart-request.json'), JSON.stringify({
    version: 1, generation: 1, requestedAt: 1, result: 'executing',
  }), 'utf8')

  const kills = []
  const children = []
  let spawnCount = 0
  let probes = 0
  let healthy = false
  const controller = new AbortController()
  const running = runSupervisor({
    config: {
      execPath: 'node',
      argv: ['host.js'],
      stateDir: dir,
      control: { host: '127.0.0.1', port: 0 },
      timings: { restartDelayMs: 10, restartDelayMaxMs: 20, startTimeoutMs: 80, killGraceMs: 50, portFreeTimeoutMs: 50 },
    },
    stateDir: dir,
    spawnFn: () => {
      spawnCount += 1
      const child = new EventEmitter()
      child.pid = 4242
      child.stdout = { on() {} }
      child.stderr = { on() {} }
      child.kill = (signal) => {
        kills.push(signal)
        return true
      }
      children.push(child)
      return child
    },
    signal: controller.signal,
    probe: async () => {
      probes += 1
      return healthy
    },
    sleep: async (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 10))),
    log: () => {},
  })
  try {
    assert.equal(await waitFor(() => spawnCount >= 1 && fs.existsSync(path.join(dir, 'supervisor', 'control.json'))), true)

    const fake = fakeContext()
    const commands = []
    const runtime = createRuntime(fake.ctx, normalizeConfig({
      stateFile: path.join(dir, 'state.json'),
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
        // The fallback command kills the old host; the relaunched host is now
        // answering its health route (so the supervisor's probe sees it).
        healthy = true
        children[0].emit('exit', 0, null)
        return { ok: true, command, pid: 5555, exitCode: 0, signal: null, timedOut: false, error: null, output: '', onSpawnError: null }
      },
      scheduleDetached: () => ({ ok: true, method: 'test', error: null }),
      launchWatcher: () => ({ ok: true, method: 'test', error: null }),
      probeInstance: async () => ({ ok: false, reason: 'new instance never answered' }),
    })
    requestRestart(runtime.state, { reason: 'supervisor refuses; command fallback must be the only restarter', bySessionId: 'sess-self' })
    await runtime.executeRestart()

    assert.equal(commands.length, 1, 'the safe command fallback ran exactly once')
    assert.equal(commands[0], 'test-restart-command')
    // Let the supervisor observe the child exit, probe, and loop for a while.
    assert.equal(await waitFor(() => probes >= 2, 2000), true, 'the supervisor health-probed the new instance')
    await sleep(180)
    assert.equal(kills.length, 0, 'the supervisor never signalled the child itself (refusal did not kill)')
    assert.equal(spawnCount, 1, 'R5-01: NO second host — the refused restart was not left pending and the healthy instance is watched')
    assert.equal(children.length, 1)
    const record = readRestartRequestRecord(dir)
    assert.equal(record.result, 'failed', 'the old host-side request ended failed, never left as issued')
    assert.match(String(record.reason), /new instance never answered/)
    assert.equal(judgeNoPending(runtime), true)
  } finally {
    controller.abort()
    for (const child of children) {
      try { child.emit('exit', 1, null) } catch { /* already ended */ }
    }
    await Promise.race([running.catch(() => null), sleep(1500)])
  }
})

function judgeNoPending(runtime) {
  return runtime.state.restart === null || runtime.state.restart === undefined
}
