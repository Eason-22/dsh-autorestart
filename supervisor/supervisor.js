/**
 * dsh-autorestart — the supervisor.
 *
 * WHY A SEPARATE PROCESS. The plugin lives INSIDE the host. When the host
 * dies, the plugin dies with it — so the plugin can never be the thing that
 * brings the host back. The supervisor is therefore a standalone Node process
 * (zero dependencies, no plugin imports) that the plugin COPIES into the
 * state directory and registers with the platform's "start at login"
 * mechanism.
 *
 * WHAT IT DOES (the whole job, in order):
 *
 *   1. take the exclusive lock — a second supervisor must never race the
 *      first one (two supervisors = two hosts = two web servers);
 *   2. write its pid and open the control channel (a loopback TCP socket);
 *   3. start the host with the command from `supervisor.json`;
 *   4. watch it. When it exits, wait a backoff and start it again;
 *   5. when the host does NOT come back, restore the snapshot the plugin
 *      asked for (`rollback-request.json`) and try once more;
 *   6. answer the control channel: `restart` (kill + start again) and `stop`
 *      (kill and exit).
 *
 * THE BACKOFF. The delay doubles after every failed start (1s → 2s → 4s …)
 * and is capped (30s by default). It is reset to the base delay ONLY after a
 * start that actually worked — a host that starts and dies again keeps the
 * delay, so a crash loop does not become a spawn loop.
 *
 * THE ENVIRONMENT. The host is NOT started with `env: process.env`: that
 * would carry the host's own internal variables (`DSH_HOME`, `DSH_PROFILE`,
 * …) into the next start and the profile would drift. Only a WHITELIST is
 * inherited, plus the two profile variables the plugin knows and the three
 * markers that tell the plugin "I was started by the supervisor".
 *
 * STANDALONE. This file is copied to `<stateDir>/supervisor/supervisor.js`
 * and runs from there: it imports NOTHING from the plugin (a rollback of the
 * plugin tree would take the supervisor with it otherwise).
 *
 * Usage: `node supervisor.js --config <supervisor.json>`
 */

import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { spawn } from 'node:child_process'

// @dsh-autorestart-supervisor-script version=2 capabilities=restart-exit-intent,restart-refusal

/** The version of the supervisor configuration this file understands. */
export const SUPERVISOR_CONFIG_VERSION = 1

/**
 * R5-04: THE MACHINE-READABLE IDENTITY OF THIS SCRIPT.
 *
 * The exact marker line above (and pinned in lib/supervisor.js
 * `SUPERVISOR_SCRIPT_MARKER`) is the ONE source-format contract the plugin
 * uses to recognize a current installed copy: a fixed comment line right
 * below the imports, NOT a drifting regex over runtime constants. Old copies
 * have no such line → stale. `test/supervisor-refresh.test.mjs` pins the exact
 * text, and `lib/supervisor.js` compares against the same string.
 */
export const SUPERVISOR_SCRIPT_MARKER = '// @dsh-autorestart-supervisor-script version=2 capabilities=restart-exit-intent,restart-refusal'

/**
 * R4-02: THE SCRIPT'S OWN VERSION + CAPABILITIES, carried in every control
 * response. The plugin copies this file to `<stateDir>/supervisor/supervisor.js`
 * at install time; an OLD copy (already on disk / still running) does not send
 * these fields, so `requestSupervisorAction` can tell it apart and refuse to
 * believe a silent "restart" was issued.
 */
export const SUPERVISOR_SCRIPT_VERSION = 2
export const SUPERVISOR_CAPABILITIES = Object.freeze(['restart-exit-intent', 'restart-refusal'])

/**
 * R5-02: PROTOCOL-LEVEL CONFIRMATION BEFORE THE KILL (replaces the old fixed
 * 75 ms grace, which was only a probability):
 *
 *   1. supervisor answers the `restart` request with `{ok:true, ...}` (the
 *      credential is already on disk);
 *   2. the requester (the plugin in the host being replaced) persists
 *      `last-restart-request.json` (`result:'issued'`) and then sends
 *      `{action:'restart-ack'}` on the control channel;
 *   3. ONLY THEN does the supervisor run the deferred kill (`execute()`).
 *
 * The timeout is a BOUNDED fallback for an OLD plugin that does not know the
 * ack (or a requester that died before acking): without an ack within this
 * many milliseconds the kill still runs, so an old plugin is never stranded.
 * New plugins ack within milliseconds of writing `issued`; the ack is the
 * protocol guarantee. Worst case for a new plugin is "ack lost" → kill at the
 * timeout; the credential is on disk either way.
 */
export const SUPERVISOR_RESTART_ACK_TIMEOUT_MS = 2000

/** The name of the autostart record (a scheduled task / a systemd unit). */
export const SUPERVISOR_TASK_NAME = 'dsh-autorestart-web'

/** The environment marker that says "a supervisor started me". */
export const SUPERVISED_ENV = 'DSH_AUTORESTART_SUPERVISED'

/** The environment marker that carries the supervisor's pid. */
export const SUPERVISOR_PID_ENV = 'DSH_AUTORESTART_SUPERVISOR_PID'

/** The environment marker that carries the restart generation. */
export const GENERATION_ENV = 'DSH_AUTORESTART_GENERATION'

/**
 * The variables the host inherits from the supervisor.
 *
 * Everything else is dropped on purpose: the host's own internal variables
 * (`DSH_HOME`, `DSH_PROFILE`, …) must NOT leak into the next start.
 */
export const INHERITED_ENV_KEYS = Object.freeze([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LC_ALL',
  'SystemRoot',
  'TEMP',
  'TMP',
  'APPDATA',
  'LOCALAPPDATA',
  'ProgramData',
  'NUMBER_OF_PROCESSORS',
  'WSLENV',
  'WSL_DISTRO_NAME',
  'WSL_INTEROP',
])

/**
 * The profile files a rollback puts back.
 *
 * The SAME list lives in `lib/backup.js` of the plugin. It is written out
 * here on purpose: the supervisor is a standalone process and may not import
 * the plugin (a rollback of the plugin tree would take it down with it).
 * `test/supervisor.test.mjs` asserts that the two lists agree.
 */
export const CONFIG_FILES = Object.freeze(['cordis.patch.yml', 'package.json', 'pnpm-lock.yaml'])

/** The directory (inside the profile) that holds the installed plugins. */
export const PLUGINS_DIR = 'node_modules'

/** The default backoff: the first retry waits this long. */
export const DEFAULT_RESTART_DELAY_MS = 1000

/** The default cap of the backoff. */
export const DEFAULT_RESTART_DELAY_MAX_MS = 30000

/** The default time the supervisor waits for the host to answer. */
export const DEFAULT_START_TIMEOUT_MS = 90000

/** The default grace period between SIGTERM and SIGKILL. */
export const DEFAULT_KILL_GRACE_MS = 15000

/** The default time the supervisor waits for the port to become free. */
export const DEFAULT_PORT_FREE_TIMEOUT_MS = 30000

/** The log file grows to this size before it is truncated. */
export const MAX_LOG_BYTES = 2 * 1024 * 1024

/** @param {unknown} value */
function errorText(value) {
  if (value && typeof value.message === 'string' && value.message) return value.message
  return String(value)
}

/**
 * Parse the command line of the supervisor.
 *
 * @param {string[]} argv
 * @returns {{ configPath: string|null, help: boolean }}
 */
export function parseArgs(argv) {
  const list = Array.isArray(argv) ? argv : []
  let configPath = null
  for (let index = 0; index < list.length; index += 1) {
    const arg = String(list[index] ?? '')
    if (arg === '--config' || arg === '-c') {
      configPath = typeof list[index + 1] === 'string' ? list[index + 1] : null
      index += 1
      continue
    }
    if (arg.startsWith('--config=')) {
      configPath = arg.slice('--config='.length)
      continue
    }
    if (arg === '--help' || arg === '-h') return { configPath: null, help: true }
  }
  return { configPath, help: false }
}

/**
 * The environment the host is started with.
 *
 * @param {object} baseEnv the environment of the supervisor
 * @param {{ supervisorPid?: number, generation?: number, profileEnv?: object }} [options]
 * @returns {Record<string, string>}
 */
export function buildChildEnv(baseEnv, options = {}) {
  const source = baseEnv && typeof baseEnv === 'object' ? baseEnv : {}
  const env = {}
  for (const key of INHERITED_ENV_KEYS) {
    const value = source[key]
    if (typeof value === 'string' && value !== '') env[key] = value
  }
  const profileEnv = options.profileEnv && typeof options.profileEnv === 'object' ? options.profileEnv : {}
  for (const [key, value] of Object.entries(profileEnv)) {
    if (typeof value === 'string' && value !== '') env[key] = value
  }
  env[SUPERVISED_ENV] = '1'
  if (Number.isFinite(Number(options.supervisorPid))) env[SUPERVISOR_PID_ENV] = String(options.supervisorPid)
  if (Number.isFinite(Number(options.generation))) env[GENERATION_ENV] = String(options.generation)
  return env
}

/**
 * The next backoff delay.
 *
 * The delay DOUBLES (and is capped). It is reset to the base delay only
 * after a start that worked — see {@link shouldResetBackoff}.
 *
 * @param {number} current the delay of the last attempt
 * @param {{ baseMs?: number, maxMs?: number }} [options]
 * @returns {number} the delay for the next attempt, in milliseconds
 */
export function nextRestartDelay(current, options = {}) {
  const base = Number.isFinite(Number(options.baseMs)) && Number(options.baseMs) > 0
    ? Math.trunc(Number(options.baseMs))
    : DEFAULT_RESTART_DELAY_MS
  const max = Number.isFinite(Number(options.maxMs)) && Number(options.maxMs) > 0
    ? Math.trunc(Number(options.maxMs))
    : DEFAULT_RESTART_DELAY_MAX_MS
  const previous = Number.isFinite(Number(current)) && Number(current) > 0 ? Math.trunc(Number(current)) : base
  if (previous >= max) return max
  return Math.min(max, previous * 2)
}

/**
 * Whether the backoff is reset after this attempt.
 *
 * ONLY a start that worked resets it: a host that starts and dies again
 * keeps the delay, so a crash loop does not become a spawn loop.
 *
 * @param {boolean} healthy whether the host answered its health route
 * @returns {boolean}
 */
export function shouldResetBackoff(healthy) {
  return healthy === true
}

/**
 * Whether a pid is alive.
 *
 * @param {number} pid
 * @returns {boolean}
 */
export function isProcessAlive(pid) {
  const number = Number(pid)
  if (!Number.isFinite(number) || number <= 0) return false
  try {
    process.kill(number, 0)
    return true
  } catch (error) {
    // EPERM means the process exists but belongs to somebody else.
    return error && error.code === 'EPERM'
  }
}

/**
 * Take the exclusive lock of the supervisor.
 *
 * A lock that belongs to a DEAD process is stale and is taken over — a
 * supervisor that was killed must not block its own successor for ever.
 *
 * @param {string} lockPath
 * @param {{ pid?: number, isAlive?: (pid: number) => boolean }} [options]
 * @returns {{ ok: boolean, stale: boolean, error: string|null }}
 */
export function acquireLock(lockPath, options = {}) {
  const file = typeof lockPath === 'string' ? lockPath.trim() : ''
  if (file === '') return { ok: false, stale: false, error: 'acquireLock requires a path' }
  const pid = Number.isFinite(Number(options.pid)) ? Number(options.pid) : process.pid
  const alive = typeof options.isAlive === 'function' ? options.isAlive : isProcessAlive
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
  } catch {
    /* the directory may already be there */
  }
  try {
    const handle = fs.openSync(file, 'wx')
    try {
      fs.writeFileSync(handle, JSON.stringify({ pid, at: new Date().toISOString() }), 'utf8')
    } catch {
      /* the owner is what matters */
    }
    try {
      fs.closeSync(handle)
    } catch {
      /* nothing else to do */
    }
    return { ok: true, stale: false, error: null }
  } catch {
    // The lock exists: is its owner still alive?
    let owner = 0
    try {
      const raw = fs.readFileSync(file, 'utf8')
      const parsed = JSON.parse(raw)
      owner = Number(parsed && parsed.pid)
    } catch {
      owner = 0
    }
    if (owner > 0 && alive(owner)) {
      return { ok: false, stale: false, error: 'another supervisor is already running (pid ' + owner + ')' }
    }
    try {
      fs.rmSync(file, { force: true })
    } catch {
      /* the takeover fails below */
    }
    try {
      const handle = fs.openSync(file, 'wx')
      try {
        fs.writeFileSync(handle, JSON.stringify({ pid, at: new Date().toISOString() }), 'utf8')
      } catch {
        /* the owner is what matters */
      }
      try {
        fs.closeSync(handle)
      } catch {
        /* nothing else to do */
      }
      return { ok: true, stale: true, error: null }
    } catch (error) {
      return { ok: false, stale: false, error: errorText(error) }
    }
  }
}

/**
 * Release the lock.
 *
 * @param {string} lockPath
 * @returns {boolean}
 */
export function releaseLock(lockPath) {
  try {
    fs.rmSync(String(lockPath ?? ''), { force: true })
    return true
  } catch {
    return false
  }
}

/**
 * Whether a port is free (nothing is listening on it).
 *
 * @param {number} port
 * @param {string} [host]
 * @returns {Promise<boolean>}
 */
export function isPortFree(port, host = '127.0.0.1') {
  const number = Number(port)
  if (!Number.isFinite(number) || number <= 0) return Promise.resolve(true)
  return new Promise((resolve) => {
    const socket = net.connect({ port: number, host })
    const done = (free) => {
      try {
        socket.destroy()
      } catch {
        /* nothing else to do */
      }
      resolve(free)
    }
    socket.once('connect', () => done(false))
    socket.once('error', () => done(true))
    socket.setTimeout(1000, () => done(true))
  })
}

/**
 * Wait until a port is free.
 *
 * @param {number} port
 * @param {{ timeoutMs?: number, intervalMs?: number, host?: string, isFree?: Function }} [options]
 * @returns {Promise<boolean>} whether the port became free in time
 */
export async function waitForPortFree(port, options = {}) {
  const timeout = Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0
    ? Math.trunc(Number(options.timeoutMs))
    : DEFAULT_PORT_FREE_TIMEOUT_MS
  const interval = Number.isFinite(Number(options.intervalMs)) && Number(options.intervalMs) > 0
    ? Math.trunc(Number(options.intervalMs))
    : 500
  const isFree = typeof options.isFree === 'function' ? options.isFree : isPortFree
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (await isFree(port, options.host || '127.0.0.1')) return true
    await new Promise((resolve) => setTimeout(resolve, interval))
  }
  return false
}

/**
 * Read the configuration of the supervisor.
 *
 * @param {string} configPath
 * @returns {{ ok: boolean, config: object|null, error: string|null }}
 */
export function readConfig(configPath) {
  const file = typeof configPath === 'string' ? configPath.trim() : ''
  if (file === '') return { ok: false, config: null, error: 'readConfig requires a path' }
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!parsed || typeof parsed !== 'object') return { ok: false, config: null, error: 'the configuration is not an object' }
    return { ok: true, config: parsed, error: null }
  } catch (error) {
    return { ok: false, config: null, error: errorText(error) }
  }
}

/**
 * Append a line to the log file (and truncate it when it grew too big).
 *
 * @param {string} logPath
 * @param {string} message
 * @returns {boolean} whether the line was written
 */
export function appendLog(logPath, message) {
  const file = typeof logPath === 'string' ? logPath.trim() : ''
  if (file === '') return false
  const line = new Date().toISOString() + ' ' + String(message ?? '') + '\n'
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    try {
      const stat = fs.statSync(file)
      if (stat.size > MAX_LOG_BYTES) fs.rmSync(file, { force: true })
    } catch {
      /* no log yet */
    }
    fs.appendFileSync(file, line, 'utf8')
    return true
  } catch {
    return false
  }
}

/**
 * The answer of the control channel to one request.
 *
 * @param {unknown} request
 * @returns {{ ok: boolean, action: string, error: string|null }}
 */
export function buildControlResponse(request) {
  const body = request && typeof request === 'object' ? request : {}
  const action = typeof body.action === 'string' ? body.action.trim() : ''
  if (action === 'ping') return { ok: true, action: 'ping', error: null }
  if (action === 'restart') return { ok: true, action: 'restart', error: null }
  if (action === 'stop') return { ok: true, action: 'stop', error: null }
  // R5-02: protocol acknowledgement sent by the requester AFTER it persisted
  // `last-restart-request.json = issued`. The supervisor kills only on ack (or
  // after SUPERVISOR_RESTART_ACK_TIMEOUT_MS as a bounded fallback for old plugins).
  if (action === 'restart-ack') return { ok: true, action: 'restart-ack', error: null }
  return { ok: false, action: '', error: 'unknown action' }
}

/**
 * Restore a snapshot over the profile.
 *
 * The same semantics as `restoreBackup` in the plugin, implemented here
 * because the supervisor may not import the plugin.
 *
 * @param {{ backupDir?: string, profileDir?: string }} options
 * @returns {{ ok: boolean, restored: string[], error: string|null }}
 */
export function restoreSnapshot({ backupDir = '', profileDir = '' } = {}) {
  const backup = typeof backupDir === 'string' ? backupDir.trim() : ''
  const profile = typeof profileDir === 'string' ? profileDir.trim() : ''
  const restored = []
  if (backup === '') return { ok: false, restored, error: 'restoreSnapshot requires backupDir' }
  if (profile === '') return { ok: false, restored, error: 'restoreSnapshot requires profileDir' }
  try {
    const configDir = path.join(backup, 'config')
    for (const name of CONFIG_FILES) {
      const source = path.join(configDir, name)
      if (!fs.existsSync(source)) continue
      fs.copyFileSync(source, path.join(profile, name))
      restored.push(name)
    }
    const plugins = path.join(backup, PLUGINS_DIR)
    if (fs.existsSync(plugins)) {
      fs.cpSync(plugins, path.join(profile, PLUGINS_DIR), { recursive: true, force: true })
      restored.push(PLUGINS_DIR)
    }
  } catch (error) {
    return { ok: false, restored, error: errorText(error) }
  }
  if (restored.length === 0) return { ok: false, restored, error: 'the snapshot holds nothing that could be restored' }
  return { ok: true, restored, error: null }
}

/**
 * Read the rollback request the plugin left behind.
 *
 * @param {string} file
 * @returns {object|null}
 */
export function readRollbackRequest(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(String(file ?? ''), 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

/**
 * Ask the health route whether the host is alive.
 *
 * The URL is the LOOPBACK one WITHOUT a token: the plugin's health route
 * answers loopback requests without authentication, so the supervisor never
 * needs (and never sees) the boot token.
 *
 * @param {string} url
 * @param {{ timeoutMs?: number }} [options]
 * @returns {Promise<boolean>}
 */
export function probeHealth(url, options = {}) {
  const target = typeof url === 'string' ? url.trim() : ''
  if (target === '') return Promise.resolve(false)
  const timeout = Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0
    ? Math.trunc(Number(options.timeoutMs))
    : 5000
  return new Promise((resolve) => {
    let settled = false
    const done = (healthy) => {
      if (settled) return
      settled = true
      resolve(healthy)
    }
    let request
    try {
      request = http.get(target, { timeout }, (response) => {
        const chunks = []
        response.on('data', (chunk) => chunks.push(chunk))
        response.on('end', () => {
          try {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
            done(body && body.ok === true)
          } catch {
            done(false)
          }
        })
        response.on('error', () => done(false))
      })
    } catch {
      done(false)
      return
    }
    request.on('timeout', () => {
      try {
        request.destroy()
      } catch {
        /* nothing else to do */
      }
      done(false)
    })
    request.on('error', () => done(false))
  })
}

/** The plugin's exit-intent file name (same directory: stateDir). */
export const EXIT_INTENT_FILE_NAME = 'last-exit-intent.json'

/** The supervisor's own, human-readable report of its last restart attempt. */
export const SUPERVISOR_RESTART_REPORT_FILE = 'last-restart-report.json'

/**
 * The plugin re-writes `last-restart-request.json` right after the control
 * channel accepts a restart, so the failure merged there synchronously can be
 * overwritten by that write. A short delayed re-merge puts the field back.
 */
export const SUPERVISOR_REPORT_MERGE_DELAY_MS = 150

/** Default lifetime of the supervisor's exit credential: 10 minutes. */
export const SUPERVISOR_EXIT_INTENT_TTL_MS = 600_000

/**
 * The profile fingerprint carried by the boot id (its last '@' section).
 * Same rule as index.js `bindingOfBootId` and lib/exit-intent.js.
 *
 * @param {unknown} bootId
 * @returns {string}
 */
function bindingOfBootIdLocal(bootId) {
  if (typeof bootId !== 'string' || bootId === '') return ''
  const at = bootId.lastIndexOf('@')
  if (at < 0) return ''
  return bootId.slice(at + 1)
}

/** @param {unknown} value */
function nonEmptyText(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : ''
}

/** @param {unknown} value */
function finiteIntLocal(value) {
  if (value === null || value === undefined || value === '') return null
  const number = Number(value)
  return Number.isFinite(number) ? Math.trunc(number) : null
}

/**
 * Read a JSON record from the state directory, tolerating a BOM and garbage.
 *
 * @param {string} file
 * @param {object} io
 * @returns {object|null}
 */
function readStateJson(file, io) {
  try {
    let text = io.readFileSync(file, 'utf8')
    if (typeof text !== 'string') return null
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
    const parsed = JSON.parse(text)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

/**
 * EXIT INTENT (issue #12) — written by the supervisor in the last instant
 * before it sends SIGTERM to the host it started.
 *
 * WHY IN THIS FILE AND NOT AN IMPORT: supervisor.js is copied alone into
 * `<stateDir>/supervisor/` and runs OUTSIDE the plugin; it may not import
 * `lib/exit-intent.js` (a plugin rollback would take the import with it). The
 * record shape and the file name are the same as lib/exit-intent.js:
 * `{ version:1, state:'issued', kind:'supervisor', ... }`.
 *
 * THE IDENTITY COMES FROM THE TWO FILES THE PLUGIN ALREADY WRITES:
 *   - `boot-state.json` → the full boot id (`runtime.bootId@profileBinding`)
 *     and the host pid — it MUST be the very child this supervisor is about
 *     to kill (a stale marker of another process is refused, never guessed);
 *   - `last-restart-request.json` → generation / requestedAt → requestKey.
 * A caller may pass the fields explicitly instead (`bootId`, `pid`,
 * `profileBinding`, `requestKey`), which is mostly for tests.
 *
 * FAILURE IS SAFE: if no matching identity can be established, NOTHING is
 * written (`ok:false, wrote:false, error`). A death without a credential is
 * treated as a crash (rollback), never the other way round — and the caller
 * (`runChild`) does not kill the host without a credential (see there).
 *
 * ONE-SHOT: an already `issued` credential of the same requestKey is NEVER
 * overwritten (`{ ok:false, error:'already-issued', wrote:false, record }`),
 * exactly like lib/exit-intent.js `issueExitIntent`. `wrote:true` says THIS
 * call created the credential on disk; only such a call may later remove it.
 *
 * @param {string} stateDir
 * @param {number|string} childPid the host process this supervisor is about to kill
 * @param {{
 *   fs?: object, now?: number|Function, ttlMs?: number, bootId?: string,
 *   pid?: number, profileBinding?: string, requestKey?: string,
 *   generation?: number|null, requestedAt?: number|null,
 *   reason?: string|null, note?: string|null,
 * }} [options]
 * @returns {{ ok: boolean, path: string, error: string|null, wrote?: boolean, requestKey?: string, issuedAt?: number|null, record?: object }}
 */
export function writeSupervisorExitIntent(stateDir, childPid, options = {}) {
  const source = options && typeof options === 'object' && !Array.isArray(options) ? options : {}
  const io = source.fs && typeof source.fs.readFileSync === 'function' ? source.fs : fs
  const dir = nonEmptyText(stateDir) || nonEmptyText(source.stateDir)
  if (dir === '') return { ok: false, path: '', error: 'writeSupervisorExitIntent requires stateDir' }
  const pid = finiteIntLocal(source.pid) ?? finiteIntLocal(childPid)
  if (pid === null || pid <= 0) return { ok: false, path: '', error: 'writeSupervisorExitIntent requires the child pid' }
  let bootId = nonEmptyText(source.bootId)
  let profileBinding = nonEmptyText(source.profileBinding)
  let requestKey = nonEmptyText(source.requestKey)
  let generation = finiteIntLocal(source.generation)
  let requestedAt = finiteIntLocal(source.requestedAt)
  if (bootId === '' || profileBinding === '') {
    const bootState = readStateJson(path.join(dir, 'boot-state.json'), io)
    if (bootState === null) {
      return { ok: false, path: '', error: 'no boot-state.json to bind the exit intent to' }
    }
    const bootPid = finiteIntLocal(bootState.pid)
    if (bootPid !== pid) {
      return {
        ok: false,
        path: '',
        error: 'boot-state.json belongs to pid ' + String(bootState.pid) + ', not to the child pid ' + String(pid),
      }
    }
    if (bootId === '') bootId = nonEmptyText(bootState.bootId)
    if (profileBinding === '' && bootId !== '') profileBinding = bindingOfBootIdLocal(bootId)
  }
  if (bootId === '') return { ok: false, path: '', error: 'the boot identity has no bootId' }
  if (profileBinding === '') return { ok: false, path: '', error: 'the boot identity carries no profile binding' }
  if (requestKey === '' || generation === null || requestedAt === null) {
    const request = readStateJson(path.join(dir, 'last-restart-request.json'), io)
    if (request !== null) {
      if (generation === null) generation = finiteIntLocal(request.generation)
      if (requestedAt === null) requestedAt = finiteIntLocal(request.requestedAt)
    }
    if (requestKey === '') {
      requestKey = 'g' + (generation === null ? '?' : String(generation))
        + '@' + (requestedAt === null ? '?' : String(requestedAt))
    }
  }
  const target = path.join(dir, EXIT_INTENT_FILE_NAME)
  // SAME-SEMANTICS AS lib/exit-intent.js issueExitIntent: an issued credential
  // of this requestKey is never overwritten (issued is non-reentrant). Report
  // `wrote:false` so the caller knows THIS call did not put that file there —
  // a failed second kill must not clear the first call's credential.
  const existing = readStateJson(target, io)
  if (existing !== null && existing.state === 'issued' && existing.requestKey === requestKey) {
    return {
      ok: false,
      error: 'already-issued',
      path: target,
      wrote: false,
      requestKey,
      issuedAt: finiteIntLocal(existing.issuedAt),
      record: existing,
    }
  }
  if (existing !== null && existing.state === 'consumed' && existing.requestKey === requestKey) {
    return { ok: false, error: 'already-consumed', path: target, wrote: false, requestKey }
  }
  const sourceNow = source.now
  const now = typeof sourceNow === 'function'
    ? finiteIntLocal(sourceNow())
    : finiteIntLocal(sourceNow)
  const issuedAt = now === null ? Date.now() : now
  const ttlNumber = Number(source.ttlMs)
  const ttlMs = Number.isFinite(ttlNumber) && ttlNumber > 0 ? Math.trunc(ttlNumber) : SUPERVISOR_EXIT_INTENT_TTL_MS
  const record = {
    version: 1,
    state: 'issued',
    kind: 'supervisor',
    gated: null,
    requestKey,
    generation,
    requestedAt,
    bootId,
    pid,
    profileBinding,
    preparedAt: issuedAt,
    issuedAt,
    voidedAt: null,
    consumedAt: null,
    killConfirmedAt: null,
    expiresAt: issuedAt + ttlMs,
    reason: nonEmptyText(source.reason) || null,
    note: nonEmptyText(source.note) || null,
  }
  let temporary = ''
  try {
    if (typeof io.mkdirSync === 'function') io.mkdirSync(dir, { recursive: true })
    temporary = target + '.tmp-' + randomBytes(6).toString('hex')
    io.writeFileSync(temporary, JSON.stringify(record, null, 2) + '\n', 'utf8')
    io.renameSync(temporary, target)
    return { ok: true, path: target, error: null, wrote: true, requestKey, issuedAt, record }
  } catch (error) {
    if (temporary !== '') {
      try {
        if (typeof io.rmSync === 'function') io.rmSync(temporary, { force: true })
      } catch {
        /* nothing else to do */
      }
    }
    return { ok: false, path: target, error: errorText(error), wrote: false }
  }
}

/**
 * The user-readable record of a restart that could NOT leave an exit-intent
 * credential. It is written to the supervisor report AND merged into
 * `last-restart-request.json` (the raw record the plugin already reads and
 * exposes), so the failure is not just one log line that disappears with the
 * process.
 *
 * @param {unknown} error
 * @param {{ pid?: number|null, requestKey?: string|null, at?: number }} [options]
 * @returns {object}
 */
export function buildSupervisorExitIntentFailure(error, options = {}) {
  const source = options && typeof options === 'object' ? options : {}
  const at = finiteIntLocal(source.at) ?? Date.now()
  const text = error === null || error === undefined || error === '' ? 'unknown error' : errorText(error)
  return {
    code: 'supervisor-exit-intent-unavailable',
    ok: false,
    at,
    atLocal: new Date(at).toISOString(),
    error: text,
    pid: finiteIntLocal(source.pid),
    requestKey: nonEmptyText(source.requestKey) || null,
    credentialWritten: false,
    killed: false,
    restartPerformed: false,
    rolledBack: false,
    message: 'the supervisor could not write the exit-intent credential for this restart (' + text + '); '
      + 'it did not stop the host, so this restart did not happen and the configuration was left untouched. '
      + 'A later unexpected exit is still treated as a crash and rolled back.',
  }
}

/**
 * Atomically write the supervisor's own report of its last restart attempt to
 * `<stateDir>/supervisor/last-restart-report.json`. Never throws.
 *
 * @param {string} stateDir
 * @param {object} report
 * @param {{ fs?: object }} [options]
 * @returns {{ ok: boolean, path: string, error: string|null }}
 */
export function writeSupervisorRestartReport(stateDir, report, options = {}) {
  const source = options && typeof options === 'object' ? options : {}
  const io = source.fs && typeof source.fs.writeFileSync === 'function' ? source.fs : fs
  const dir = nonEmptyText(stateDir)
  if (dir === '') return { ok: false, path: '', error: 'writeSupervisorRestartReport requires stateDir' }
  const dirSupervisor = path.join(dir, 'supervisor')
  const target = path.join(dirSupervisor, SUPERVISOR_RESTART_REPORT_FILE)
  const payload = report && typeof report === 'object' && !Array.isArray(report) ? report : {}
  let temporary = ''
  try {
    if (typeof io.mkdirSync === 'function') io.mkdirSync(dirSupervisor, { recursive: true })
    temporary = target + '.tmp-' + randomBytes(6).toString('hex')
    io.writeFileSync(temporary, JSON.stringify({ version: 1, kind: 'supervisor-restart-report', ...payload }, null, 2) + '\n', 'utf8')
    io.renameSync(temporary, target)
    return { ok: true, path: target, error: null }
  } catch (error) {
    if (temporary !== '') {
      try {
        if (typeof io.rmSync === 'function') io.rmSync(temporary, { force: true })
      } catch {
        /* nothing else to do */
      }
    }
    return { ok: false, path: target, error: errorText(error) }
  }
}

/**
 * Merge `supervisorExitIntent` into `last-restart-request.json` WITHOUT
 * touching the plugin's fields (`result`, `reason`, `by`, ...). Atomic.
 *
 * CROSS-PROCESS CONTRACT (R4-04) — read this before changing either side:
 *   - WHO WRITES: the SUPERVISOR process (this function) appends one extra
 *     field (`supervisorExitIntent`) to the plugin's request record; it never
 *     modifies or deletes the plugin-owned fields. The plugin (index.js
 *     `buildRestartRequestRecord` / `recordRestartRequestFate`) is the ONLY
 *     writer of those fields and knows nothing about this extra field.
 *   - WHO READS: the raw request record (the plugin exposes it as
 *     `lastRestartRequest`), for diagnosis only. Correctness does NOT depend on
 *     this field: R3-01 reports the refusal synchronously in the control
 *     response, and the supervisor also writes its own
 *     `<stateDir>/supervisor/last-restart-report.json`.
 *   - CONFLICT: the plugin writes its `issued` record right after it receives
 *     the control response, which can overwrite this field. The caller merges
 *     once synchronously and RETRIES ONCE after
 *     SUPERVISOR_REPORT_MERGE_DELAY_MS (150 ms), and every merge re-reads the
 *     record immediately before its own atomic rename. If the plugin writes
 *     again afterwards the field may be lost; `last-restart-report.json` stays
 *     authoritative for diagnostics. This guard also refuses to merge into a
 *     record that already belongs to a DIFFERENT requestKey.
 *   - WHY NOT MORE RETRIES: extra delayed writes would race more plugin writes
 *     for an informational field; the durable report file already exists.
 *
 * @param {string} stateDir
 * @param {object} failure
 * @param {{ fs?: object }} [options]
 * @returns {{ ok: boolean, written: boolean, skipped?: boolean, path: string, error: string|null }}
 */
export function mergeSupervisorExitIntentFailure(stateDir, failure, options = {}) {
  const source = options && typeof options === 'object' ? options : {}
  const io = source.fs && typeof source.fs.readFileSync === 'function' ? source.fs : fs
  const dir = nonEmptyText(stateDir)
  if (dir === '') return { ok: false, written: false, path: '', error: 'mergeSupervisorExitIntentFailure requires stateDir' }
  const target = path.join(dir, 'last-restart-request.json')
  const record = readStateJson(target, io)
  if (record === null) return { ok: false, written: false, path: target, error: 'no readable last-restart-request.json' }
  const failureKey = failure && typeof failure === 'object' ? nonEmptyText(failure.requestKey) : ''
  const recordGeneration = finiteIntLocal(record.generation)
  const recordRequestedAt = finiteIntLocal(record.requestedAt)
  if (failureKey !== '' && recordGeneration !== null && recordRequestedAt !== null
    && `g${recordGeneration}@${recordRequestedAt}` !== failureKey) {
    return {
      ok: false,
      written: false,
      skipped: true,
      path: target,
      error: 'the request record now belongs to another request; supervisorExitIntent was not merged',
    }
  }
  const merged = { ...record, supervisorExitIntent: failure }
  let temporary = ''
  try {
    temporary = target + '.tmp-' + randomBytes(6).toString('hex')
    io.writeFileSync(temporary, JSON.stringify(merged, null, 2) + '\n', 'utf8')
    io.renameSync(temporary, target)
    return { ok: true, written: true, path: target, error: null }
  } catch (error) {
    if (temporary !== '') {
      try {
        if (typeof io.rmSync === 'function') io.rmSync(temporary, { force: true })
      } catch {
        /* nothing else to do */
      }
    }
    return { ok: false, written: false, path: target, error: errorText(error) }
  }
}

/**
 * Remove the supervisor's own credential after a kill that did NOT happen
 * (`child.kill` returned false or threw). Only a `kind:'supervisor'` record
 * with the same requestKey (when known) is removed — never another path's
 * credential, never another request's.
 *
 * @param {string} stateDir
 * @param {{ requestKey?: string|null, pid?: number|null, fs?: object }} [options]
 * @returns {boolean} true when no credential of ours is left on disk
 */
export function clearSupervisorExitIntent(stateDir, options = {}) {
  const source = options && typeof options === 'object' && !Array.isArray(options) ? options : {}
  const io = source.fs && typeof source.fs.readFileSync === 'function' ? source.fs : fs
  const dir = nonEmptyText(stateDir)
  if (dir === '') return false
  const target = path.join(dir, EXIT_INTENT_FILE_NAME)
  const record = readStateJson(target, io)
  if (record === null) {
    try {
      return typeof io.existsSync === 'function' ? io.existsSync(target) === false : true
    } catch {
      return false
    }
  }
  if (record.kind !== 'supervisor') return false
  const wantKey = nonEmptyText(source.requestKey)
  if (wantKey !== '' && record.requestKey !== wantKey) return false
  const wantPid = finiteIntLocal(source.pid)
  if (wantPid !== null && record.pid !== wantPid) return false
  try {
    if (typeof io.rmSync === 'function') io.rmSync(target, { force: true })
    else if (typeof io.unlinkSync === 'function') io.unlinkSync(target)
    else return false
    return true
  } catch {
    return false
  }
}

/**
 * Start the host and wait until it exits.
 *
 * `onControl` is a REGISTER callback (not an action listener): runChild calls
 * `onControl(handler)` once, where `handler('restart')` is the PRE-CHECK for
 * THIS child (the ONLY control action a handler handles; `stop` never signals
 * the host). runSupervisor stores that handler and invokes it only for
 * `restart`. The handler returns either a refusal
 * `{ok:false,refused:true,code,error}` or `{ok:true,execute}` where `execute()`
 * performs the actual `child.kill('SIGTERM')`. The control channel sends its
 * response first, waits for the requester's `restart-ack` (R5-02, bounded by
 * the ack timeout for old plugins), and only then runs `execute()` — so the
 * requester (the host being killed) has persisted `result:'issued'` before it
 * is signalled.
 *
 * EXIT INTENT (issue #12): when the handler is called with `restart`, the
 * supervisor writes the issued credential for THIS child (pid + boot identity)
 * in the pre-check, before the kill is scheduled.
 *   - credential could not be written (identity not bindable / disk error):
 *     the host is NOT killed (a kill without a credential would be judged a
 *     crash and roll the configuration back). The failure is written into
 *     `<stateDir>/supervisor/last-restart-report.json` and merged into
 *     `last-restart-request.json` as `supervisorExitIntent`, with a readable
 *     `message`; the plugin reads that raw record;
 *   - credential already issued for the same requestKey: it is not overwritten;
 *     the kill is still attempted, and that failure never clears the existing
 *     credential (`wrote:false`);
 *   - kill returns false / throws after THIS call wrote the credential and no
 *     earlier kill on this child succeeded: the credential is removed again
 *     (the host is alive; a later real crash must roll back).
 *
 * @param {{
 *   config: object,
 *   generation: number,
 *   log: (message: string) => void,
 *   spawnFn?: Function,
 *   onControl?: (register: (handler: (action: string) => ({ ok?: boolean, execute?: Function, error?: string, code?: string }|undefined)) => void) => void,
 *   stateDir?: string,
 *   exitIntent?: object|null,
 * }} options
 * @returns {Promise<{ code: number|null, signal: string|null }>}
 */
export async function runChild({
  config,
  generation = 1,
  log = () => {},
  spawnFn = spawn,
  onControl = null,
  stateDir = '',
  exitIntent = null,
} = {}) {
  const execPath = typeof config.execPath === 'string' ? config.execPath : ''
  const execArgv = Array.isArray(config.execArgv) ? config.execArgv.map(String) : []
  const argv = Array.isArray(config.argv) ? config.argv.map(String) : []
  if (execPath === '' || argv.length === 0) {
    log('the configuration has no start command')
    return { code: null, signal: null }
  }
  const env = buildChildEnv(process.env, {
    supervisorPid: process.pid,
    generation,
    profileEnv: config.profileEnv && typeof config.profileEnv === 'object' ? config.profileEnv : {},
  })
  log('starting the host: ' + [execPath, ...execArgv, ...argv].join(' '))
  const child = spawnFn(execPath, [...execArgv, ...argv], {
    cwd: typeof config.cwd === 'string' && config.cwd !== '' ? config.cwd : process.cwd(),
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (child.stdout && typeof child.stdout.on === 'function') {
    child.stdout.on('data', (chunk) => log('host: ' + String(chunk).trimEnd()))
  }
  if (child.stderr && typeof child.stderr.on === 'function') {
    child.stderr.on('data', (chunk) => log('host: ' + String(chunk).trimEnd()))
  }
  return await new Promise((resolve) => {
    let settled = false
    const finish = (code, signal) => {
      if (settled) return
      settled = true
      resolve({ code, signal })
    }
    // Per-child flag: has a kill signal already been sent successfully by this
    // child's handler? Only a credential written by THIS call and no earlier
    // successful kill may be cleared when a later kill attempt fails.
    let killedOnce = false
    if (typeof onControl === 'function') {
      onControl((action) => {
        // Only 'restart' is handled here. control 'stop' is NOT routed to the
        // child's handler (it must never signal the supervised host).
        if (action !== 'restart') return undefined
        // EXIT INTENT (issue #12): write the issued credential for THIS child
        // immediately before the kill signal.
        const intentOptions = exitIntent && typeof exitIntent === 'object' && !Array.isArray(exitIntent)
          ? { ...exitIntent }
          : {}
        const intentDir = nonEmptyText(stateDir) || nonEmptyText(config.stateDir)
        const io = intentOptions.fs
        let written = null
        try {
          written = writeSupervisorExitIntent(intentDir, child.pid, intentOptions)
        } catch (error) {
          written = { ok: false, error: errorText(error), wrote: false, requestKey: null }
        }
        const alreadyIssued = Boolean(written && written.ok !== true && written.error === 'already-issued')
        if (written && written.ok !== true && !alreadyIssued) {
          // NO CREDENTIAL → DO NOT KILL. Killing now would be attributed to a
          // crash on the next start and silently roll the configuration back.
          // The failure is made visible (report file + request record).
          const failure = buildSupervisorExitIntentFailure(
            written && written.error ? written.error : 'unknown error',
            { pid: finiteIntLocal(child.pid), requestKey: written && written.requestKey ? written.requestKey : null },
          )
          log(failure.message)
          try {
            writeSupervisorRestartReport(intentDir, {
              at: failure.at,
              atLocal: failure.atLocal,
              action: 'restart',
              pid: failure.pid,
              requestKey: failure.requestKey,
              bootId: null,
              exitIntent: {
                ok: false,
                wrote: false,
                error: failure.error,
                issuedAt: null,
                path: written && written.path ? written.path : null,
              },
              killed: false,
              restartPerformed: false,
              exitIntentFailure: failure,
              message: failure.message,
            }, { fs: io })
          } catch {
            /* the log line above still happened */
          }
          try { mergeSupervisorExitIntentFailure(intentDir, failure, { fs: io }) } catch { /* report file remains */ }
          // The plugin writes its own `issued` request record right after the
          // control response; re-merge shortly after so the failure survives
          // that write.
          try {
            const timer = setTimeout(() => {
              try { mergeSupervisorExitIntentFailure(intentDir, failure, { fs: io }) } catch { /* best effort */ }
            }, SUPERVISOR_REPORT_MERGE_DELAY_MS)
            if (timer && typeof timer.unref === 'function') timer.unref()
          } catch {
            /* best effort */
          }
          // R3-01: the control response must say the restart was REFUSED, not
          // accepted. The plugin then voids any credential and falls back to
          // its command path (or reports a failure) instead of believing a
          // restart was issued that never happened.
          return {
            ok: false,
            refused: true,
            code: failure.code,
            error: failure.message,
            message: failure.message,
          }
        }
        if (alreadyIssued) {
          // The credential of this requestKey is already on disk: never
          // overwrite it, and never clear it from this call (wrote:false).
          log('the exit intent of this request is already issued; keeping it untouched')
        }
        // R4-01: THE DECISION AND THE KILL ARE SEPARATE.
        // This pre-check has already established that the credential exists
        // (or is already issued) and that the restart may proceed. The actual
        // child.kill is returned as `execute` so openControlChannel can WRITE
        // THE RESPONSE FIRST (and give the requester a short moment to record
        // it) and only then signal the host — which IS the requester. Calling
        // child.kill here would kill the only process waiting for our answer.
        return {
          ok: true,
          refused: false,
          execute: () => {
            const killedBefore = killedOnce
            let killed = false
            try {
              killed = child.kill('SIGTERM') === true
            } catch (error) {
              log('the host could not be stopped: ' + errorText(error))
              killed = false
            }
            if (killed) killedOnce = true
            const wroteByThisCall = Boolean(written && written.ok === true && written.wrote === true)
            let cleared = false
            if (!killed && wroteByThisCall && !killedBefore) {
              try {
                cleared = clearSupervisorExitIntent(intentDir, {
                  requestKey: written.requestKey,
                  pid: child.pid,
                  fs: io,
                })
                if (!cleared) log('the exit intent of the failed restart kill could not be cleared')
              } catch (error) {
                log('the exit intent of the failed restart kill could not be cleared: ' + errorText(error))
              }
            }
            try {
              const record = written && written.record && typeof written.record === 'object' ? written.record : null
              writeSupervisorRestartReport(intentDir, {
                at: Date.now(),
                atLocal: new Date().toISOString(),
                action: 'restart',
                pid: finiteIntLocal(child.pid),
                requestKey: written && written.requestKey ? written.requestKey : null,
                bootId: record && typeof record.bootId === 'string' ? record.bootId : null,
                exitIntent: {
                  ok: true,
                  wrote: wroteByThisCall,
                  alreadyIssued,
                  error: alreadyIssued ? 'already-issued' : null,
                  issuedAt: written && written.issuedAt !== undefined ? written.issuedAt : null,
                  path: written && written.path ? written.path : null,
                },
                killed,
                restartPerformed: killed,
                cleared,
                message: killed
                  ? null
                  : 'the host could not be stopped; '
                    + (cleared
                      ? 'the exit-intent credential written by this call was removed'
                      : 'an existing exit-intent credential was left untouched'),
              }, { fs: io })
            } catch {
              /* the report is advisory once the kill path ran */
            }
            return { ok: true, killed, cleared, alreadyIssued }
          },
        }
      })
    }
    child.on('error', (error) => {
      log('the host could not be started: ' + errorText(error))
      finish(null, null)
    })
    child.on('exit', (code, signal) => {
      log('the host exited (code ' + String(code) + ', signal ' + String(signal) + ')')
      finish(code === undefined ? null : code, signal ?? null)
    })
  })
}

/**
 * The control channel: a loopback TCP socket the plugin can talk to.
 *
 * `onAction(action)` is the PRE-CHECK; it does NOT kill the host itself
 * (R4-01). It may return:
 *   - nothing → accepted with nothing further to do (`stop`/`ping`);
 *   - `{ ok:false, error, code? }` → REFUSED (R3-01): the response is
 *     `{ ok:false, action, error, code }` and nothing is executed;
 *   - `{ ok:true, execute: fn }` → accepted: the response is written FIRST and
 *     `execute()` (the real kill) runs only when the requester sends
 *     `{action:'restart-ack'}` AFTER persisting `result:'issued'` (R5-02
 *     protocol), or after `restartAckTimeoutMs` (default
 *     SUPERVISOR_RESTART_ACK_TIMEOUT_MS) as a bounded fallback for old plugins.
 *     The requester is usually the host being replaced, so it must receive its
 *     `{ok:true}` answer before it dies.
 * Every response also carries `scriptVersion` + `capabilities` so the plugin
 * can detect an old installed copy that does not support exit-intent restarts.
 * `buildControlResponse` itself stays the pure syntax check.
 *
 * @param {{
 *   host?: string,
 *   port?: number,
 *   onAction?: (action: string) => ({ ok?: boolean, error?: string, code?: string, execute?: () => unknown }|void),
 *   log?: (message: string) => void,
 *   restartAckTimeoutMs?: number,
 * }} options
 * @returns {Promise<{ ok: boolean, port: number, close: () => void, error: string|null }>}
 */
export function openControlChannel(options = {}) {
  const host = typeof options.host === 'string' && options.host !== '' ? options.host : '127.0.0.1'
  const log = typeof options.log === 'function' ? options.log : () => {}
  const ackTimeoutNumber = Number(options.restartAckTimeoutMs)
  const ackTimeoutMs = Number.isFinite(ackTimeoutNumber) && ackTimeoutNumber > 0
    ? Math.trunc(ackTimeoutNumber)
    : SUPERVISOR_RESTART_ACK_TIMEOUT_MS

  // R5-02: one deferred kill waiting for the requester's `restart-ack` (or the
  // bounded ack timeout). Kept at channel scope because the ack may arrive on
  // a NEW loopback connection (`acknowledgeSupervisorRestart`).
  let pendingRestart = null
  const runPendingExecute = (why) => {
    const entry = pendingRestart
    if (entry === null) return
    pendingRestart = null
    if (entry.timer !== null) {
      try {
        clearTimeout(entry.timer)
      } catch {
        /* nothing else to do */
      }
    }
    try {
      entry.execute()
    } catch (error) {
      log('the accepted action could not be executed (' + String(why) + '): ' + errorText(error))
    }
  }

  return new Promise((resolve) => {
    const server = net.createServer((socket) => {
      let buffer = ''
      socket.on('data', (chunk) => {
        buffer += String(chunk)
        let index = buffer.indexOf('\n')
        while (index >= 0) {
          const line = buffer.slice(0, index)
          buffer = buffer.slice(index + 1)
          let request = null
          try {
            request = JSON.parse(line)
          } catch {
            request = null
          }
          const actionName = request && typeof request.action === 'string' ? request.action.trim() : ''
          if (actionName === 'restart-ack') {
            // The requester has persisted `result:'issued'`; kill NOW.
            const ackResponse = {
              ok: true,
              action: 'restart-ack',
              error: null,
              scriptVersion: SUPERVISOR_SCRIPT_VERSION,
              capabilities: SUPERVISOR_CAPABILITIES,
            }
            try {
              socket.write(JSON.stringify(ackResponse) + '\n')
            } catch {
              /* the socket is gone */
            }
            runPendingExecute('ack')
            index = buffer.indexOf('\n')
            continue
          }
          const baseResponse = {
            ...buildControlResponse(request),
            scriptVersion: SUPERVISOR_SCRIPT_VERSION,
            capabilities: SUPERVISOR_CAPABILITIES,
          }
          let response = baseResponse
          let execute = null
          if (baseResponse.ok && typeof options.onAction === 'function') {
            let outcome = null
            try {
              outcome = options.onAction(baseResponse.action)
            } catch (error) {
              outcome = { ok: false, error: errorText(error) }
            }
            if (outcome && typeof outcome === 'object' && outcome.ok === false) {
              response = {
                ...baseResponse,
                ok: false,
                error: typeof outcome.error === 'string' && outcome.error !== ''
                  ? outcome.error
                  : 'the supervisor refused the request',
                code: typeof outcome.code === 'string' && outcome.code !== '' ? outcome.code : null,
              }
            } else if (outcome && typeof outcome === 'object' && typeof outcome.execute === 'function') {
              execute = outcome.execute
            }
          }
          const payload = JSON.stringify(response) + '\n'
          if (typeof execute === 'function') {
            // R4-01/R5-02: answer FIRST and do NOT kill yet. The kill runs when
            // the requester acks that it persisted `issued`, or at the bounded
            // ack timeout (old plugin / dead requester) — never before the
            // response was written.
            if (pendingRestart !== null) runPendingExecute('superseded')
            const entry = { execute, timer: null }
            entry.timer = setTimeout(() => {
              if (pendingRestart === entry) runPendingExecute('ack-timeout')
            }, ackTimeoutMs)
            if (entry.timer && typeof entry.timer.unref === 'function') entry.timer.unref()
            pendingRestart = entry
            try {
              socket.write(payload)
            } catch {
              runPendingExecute('write-failed')
            }
          } else {
            try {
              socket.write(payload)
            } catch {
              /* the socket is gone */
            }
          }
          index = buffer.indexOf('\n')
        }
      })
      socket.on('error', () => {
        /* a broken client must not take the supervisor down */
      })
    })
    server.on('error', (error) => {
      log('the control channel could not be opened: ' + errorText(error))
      resolve({ ok: false, port: 0, close: () => {}, error: errorText(error) })
    })
    server.listen(options.port && Number(options.port) > 0 ? Number(options.port) : 0, host, () => {
      const address = server.address()
      const port = address && typeof address === 'object' ? Number(address.port) : 0
      resolve({
        ok: true,
        port,
        close: () => {
          if (pendingRestart !== null) {
            try {
              clearTimeout(pendingRestart.timer)
            } catch {
              /* nothing else to do */
            }
            pendingRestart = null
          }
          try {
            server.close()
          } catch {
            /* nothing else to do */
          }
        },
        error: null,
      })
    })
  })
}

/**
 * The main loop of the supervisor.
 *
 * @param {{
 *   config: object,
 *   stateDir?: string,
 *   log?: (message: string) => void,
 *   spawnFn?: Function,
 *   probe?: (url: string, options: object) => Promise<boolean>,
 *   sleep?: (ms: number) => Promise<void>,
 *   now?: () => number,
 *   signal?: AbortSignal,
 *   restartAckTimeoutMs?: number,
 * }} options
 *   `signal` (optional) ends the loop at the next child boundary without
 *   signalling the host; it exists for embedding/tests.
 * @returns {Promise<{ ok: boolean, reason: string }>}
 */
export async function runSupervisor(options = {}) {
  const config = options.config && typeof options.config === 'object' ? options.config : {}
  const log = typeof options.log === 'function' ? options.log : () => {}
  const probe = typeof options.probe === 'function' ? options.probe : probeHealth
  const sleep = typeof options.sleep === 'function'
    ? options.sleep
    : (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const stateDir = typeof options.stateDir === 'string' && options.stateDir !== ''
    ? options.stateDir
    : (typeof config.stateDir === 'string' ? config.stateDir : '')
  const supervisorDir = path.join(stateDir, 'supervisor')
  const lockPath = path.join(supervisorDir, 'supervisor.lock')
  const pidPath = path.join(supervisorDir, 'supervisor.pid')
  const controlPath = path.join(supervisorDir, 'control.json')
  const rollbackRequestPath = path.join(supervisorDir, 'rollback-request.json')
  const reportPath = path.join(stateDir, 'last-rollback.json')

  const lock = acquireLock(lockPath)
  if (!lock.ok) {
    log('another supervisor is already running: ' + String(lock.error))
    return { ok: false, reason: String(lock.error) }
  }
  if (lock.stale) log('the lock of a dead supervisor was taken over')

  const timings = config.timings && typeof config.timings === 'object' ? config.timings : {}
  const baseDelay = Number(timings.restartDelayMs) > 0 ? Number(timings.restartDelayMs) : DEFAULT_RESTART_DELAY_MS
  const maxDelay = Number(timings.restartDelayMaxMs) > 0 ? Number(timings.restartDelayMaxMs) : DEFAULT_RESTART_DELAY_MAX_MS
  const startTimeout = Number(timings.startTimeoutMs) > 0 ? Number(timings.startTimeoutMs) : DEFAULT_START_TIMEOUT_MS
  const killGrace = Number(timings.killGraceMs) > 0 ? Number(timings.killGraceMs) : DEFAULT_KILL_GRACE_MS
  const portFreeTimeout = Number(timings.portFreeTimeoutMs) > 0
    ? Number(timings.portFreeTimeoutMs)
    : DEFAULT_PORT_FREE_TIMEOUT_MS

  try {
    fs.mkdirSync(supervisorDir, { recursive: true })
    fs.writeFileSync(pidPath, String(process.pid), 'utf8')
  } catch {
    /* the lock is the real guard */
  }

  // R5-01: TWO explicit, accepted-only flags. `restartRequested` is set ONLY
  // when the current child's pre-check returned {ok:true, execute} (credential
  // written); a refused restart sets neither flag, so the supervisor does NOT
  // respawn after the plugin's safe command fallback kills the host — its
  // health probe simply finds the new instance. `stopRequested` keeps the
  // release semantics of control 'stop' (never signals the host; the
  // supervisor exits after the current child ends). The pre-check/execute path
  // is the ONLY restart path.
  let restartRequested = false
  let stopRequested = false
  // controlHandler points at the CURRENT child's handler (runChild registers it
  // through onControl); it is set to null as soon as that child ends.
  let controlHandler = null
  const channel = await openControlChannel({
    host: config.control && typeof config.control.host === 'string' ? config.control.host : '127.0.0.1',
    port: config.control && Number(config.control.port) > 0 ? Number(config.control.port) : 0,
    log,
    restartAckTimeoutMs: options.restartAckTimeoutMs,
    onAction: (action) => {
      if (action === 'restart') {
        // Last control action wins (same as the release behaviour) — but a
        // refused restart is NOT recorded as pending.
        restartRequested = false
        stopRequested = false
        if (typeof controlHandler !== 'function') {
          return {
            ok: false,
            refused: true,
            code: 'no-supervised-host',
            error: 'no supervised host is currently running, so there is nothing to restart',
          }
        }
        try {
          // R3-01/R4-01: the handler is a PRE-CHECK. It returns either a
          // refusal ({ok:false,error,code}) — merged into the response, nothing
          // killed — or {ok:true, execute} where openControlChannel sends the
          // response first and runs the real kill after the requester's ack.
          const outcome = controlHandler(action)
          if (outcome && typeof outcome === 'object' && outcome.ok === true && typeof outcome.execute === 'function') {
            restartRequested = true
          }
          return outcome
        } catch (error) {
          return { ok: false, error: errorText(error), code: 'supervisor-control-handler-failed' }
        }
      }
      if (action === 'stop') {
        // Release semantics: record the request only; the supervisor loop
        // exits after the current child ends. It never signals the host.
        stopRequested = true
        restartRequested = false
      }
      return undefined
    },
  })
  if (!channel.ok) {
    releaseLock(lockPath)
    return { ok: false, reason: String(channel.error) }
  }
  try {
    fs.writeFileSync(controlPath, JSON.stringify({
      type: 'tcp',
      host: config.control && typeof config.control.host === 'string' ? config.control.host : '127.0.0.1',
      port: channel.port,
      pid: process.pid,
      at: new Date().toISOString(),
    }), 'utf8')
  } catch {
    /* the control port is written into the config as well */
  }
  log('the supervisor is up (pid ' + process.pid + ', control port ' + channel.port + ')')

  let delay = baseDelay
  let generation = Number(config.generation) > 0 ? Number(config.generation) : 1
  let stopping = false
  // R5-01: after the supervised child ends, if the health route answers (the
  // plugin's command fallback relaunched the host, or a self-healing host came
  // back) the supervisor WATCHES that live instance — probe, wait, probe again
  // — and does NOT spawn a second host. A new child is started only once the
  // health route stops answering.
  let watchingHealthy = false
  try {
    while (!stopping) {
      // `signal` is an optional embedding/test stop: ends the loop at a child
      // boundary WITHOUT sending any signal to the supervised host.
      if (options.signal && options.signal.aborted) break
      if (watchingHealthy) {
        const stillHealthy = await probe(config.healthUrl, { timeoutMs: 5000 })
        if (stillHealthy) {
          delay = shouldResetBackoff(true) ? baseDelay : delay
          await sleep(delay)
          continue
        }
        watchingHealthy = false
      }
      const port = Number(config.port) > 0 ? Number(config.port) : 0
      if (port > 0) {
        const free = await waitForPortFree(port, { timeoutMs: portFreeTimeout })
        if (!free) log('the port ' + port + ' is still taken; starting anyway')
      }
      const result = await runChild({
        config,
        generation,
        log,
        spawnFn: options.spawnFn,
        onControl: (handler) => {
          // controlHandler points at the CURRENT child's handler until that
          // child ends (null is assigned right below).
          controlHandler = handler
        },
        stateDir,
        exitIntent: options.exitIntent,
      })
      // The child has ended: never route a later action to its handler.
      controlHandler = null
      if (options.signal && options.signal.aborted) break
      if (restartRequested) {
        restartRequested = false
        log('the supervisor was asked to restart the host')
        delay = baseDelay
        continue
      }
      if (stopRequested) {
        stopRequested = false
        stopping = true
        log('the supervisor was asked to stop')
        break
      }

      // The host exited. Did it come back on its own (a self-healing host)?
      const deadline = Date.now() + startTimeout
      let healthy = false
      while (Date.now() < deadline) {
        healthy = await probe(config.healthUrl, { timeoutMs: 5000 })
        if (healthy) break
        await sleep(2000)
      }
      if (healthy) {
        log('the host is answering its health route again; the supervisor waits')
        watchingHealthy = true
        delay = shouldResetBackoff(true) ? baseDelay : delay
        await sleep(delay)
        continue
      }

      // It never came back. A snapshot may be waiting to be put back.
      const request = readRollbackRequest(rollbackRequestPath)
      if (request && typeof request.backupDir === 'string') {
        log('the host never came back; restoring the snapshot')
        const restored = restoreSnapshot({
          backupDir: request.backupDir,
          profileDir: typeof request.profileDir === 'string' ? request.profileDir : '',
        })
        try {
          fs.writeFileSync(reportPath, JSON.stringify({
            ok: false,
            at: new Date().toISOString(),
            waitedMs: startTimeout,
            rolledBack: restored.ok === true,
            rollbackError: restored.ok === true ? null : String(restored.error),
            reason: 'the host never came back',
            backupDir: request.backupDir,
            appStarted: false,
          }), 'utf8')
        } catch {
          /* the report is advisory */
        }
        try {
          fs.rmSync(rollbackRequestPath, { force: true })
        } catch {
          /* nothing else to do */
        }
        generation += 1
        continue
      }

      delay = nextRestartDelay(delay, { baseMs: baseDelay, maxMs: maxDelay })
      log('restarting the host in ' + delay + 'ms')
      await sleep(delay)
    }
  } finally {
    channel.close()
    try {
      fs.rmSync(pidPath, { force: true })
    } catch {
      /* nothing else to do */
    }
    releaseLock(lockPath)
  }
  return { ok: true, reason: 'the supervisor stopped' }
}

/**
 * The entry point: `node supervisor.js --config <supervisor.json>`.
 *
 * @param {string[]} [argv]
 * @returns {Promise<{ ok: boolean, reason: string }>}
 */
export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv)
  if (args.help) {
    // eslint-disable-next-line no-console
    console.log('usage: node supervisor.js --config <supervisor.json>')
    return { ok: true, reason: 'help' }
  }
  if (!args.configPath) {
    // eslint-disable-next-line no-console
    console.error('the supervisor needs --config <supervisor.json>')
    return { ok: false, reason: 'no --config' }
  }
  const read = readConfig(args.configPath)
  if (!read.ok) {
    // eslint-disable-next-line no-console
    console.error('the supervisor configuration could not be read: ' + String(read.error))
    return { ok: false, reason: String(read.error) }
  }
  const config = read.config
  const stateDir = typeof config.stateDir === 'string' ? config.stateDir : path.dirname(path.dirname(args.configPath))
  const logPath = path.join(stateDir, 'supervisor', 'supervisor.log')
  const log = (message) => {
    appendLog(logPath, message)
    // eslint-disable-next-line no-console
    console.log(message)
  }
  return await runSupervisor({ config: { ...config, stateDir }, stateDir, log })
}

// The file is a script AND a module: the tests import the pure pieces, the
// scheduler runs it.
const invokedDirectly = (() => {
  try {
    const entry = process.argv[1]
    if (!entry) return false
    return path.resolve(entry) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
  } catch {
    return false
  }
})()

if (invokedDirectly) {
  void main()
}
