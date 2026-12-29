// LINK-SAFE REMOVAL OF THE SUPERVISOR DIRECTORY (2026-12-28, 1.2.9).
//
// The supervisor directory is removed in two places — the rollback after a
// failed installation and the uninstall itself. Both used a bare
// fs.rmSync(paths.dir, { recursive: true, force: true }), which under Electron
// follows an NTFS junction. These tests put a junction to a victim directory
// inside a SCRATCH supervisor state directory and drive the real functions:
// the directory must go, the victim and its sentinel files must survive.
// No real supervisor directory and no real backup is touched.
import './_tmp-guard.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { HOST_KINDS } from '../lib/host-kind.js'
import { removeTreeNoFollow } from '../lib/safe-remove.js'
import { installSupervisor, supervisorPaths, uninstallSupervisor } from '../lib/supervisor.js'

const NODE = 'C:\\Program Files\\nodejs\\node.exe'

// The two installSupervisor rollback tests below drive a WINDOWS installation
// (platform:'win32', the Windows node interpreter path above, schtasks, host
// WINDOWS). On Linux/macOS the real installSupervisor rejects that interpreter
// with node-interpreter-not-found BEFORE it reaches the scheduler/rollback
// cleanup, so the Windows-only assertions cannot be exercised there. They stay
// at full strength on win32 and are skipped with this explicit reason elsewhere.
const WINDOWS_ONLY_INSTALL_ROLLBACK_SKIP = process.platform === 'win32'
  ? false
  : 'Windows-only install rollback: relies on the Windows node interpreter path and schtasks; on non-win32 installSupervisor returns node-interpreter-not-found before the rollback cleanup runs'

/**
 * A scratch state dir whose supervisor directory holds real files, a real
 * subdirectory AND a junction to a victim directory with sentinel files.
 */
function fixture(label) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-supervisor-safe-' + label + '-'))
  const stateDir = path.join(base, 'state')
  const startupDir = path.join(base, 'startup')
  const victim = path.join(base, 'victim')
  const paths = supervisorPaths(stateDir)
  fs.mkdirSync(stateDir, { recursive: true })
  fs.mkdirSync(startupDir, { recursive: true })
  fs.mkdirSync(path.join(victim, 'nested'), { recursive: true })
  fs.writeFileSync(path.join(victim, 'sentinel.txt'), 'alive')
  fs.writeFileSync(path.join(victim, 'nested', 'keep.txt'), 'alive too')
  fs.mkdirSync(path.join(paths.dir, 'cache', 'nested'), { recursive: true })
  fs.writeFileSync(path.join(paths.dir, 'supervisor.log'), 'log')
  fs.writeFileSync(path.join(paths.dir, 'cache', 'nested', 'item.txt'), 'cache')
  fs.writeFileSync(path.join(paths.dir, 'supervisor.json'), JSON.stringify({ kind: 'windows-schtasks' }), 'utf8')
  const link = path.join(paths.dir, 'linked-victim')
  fs.symlinkSync(victim, link, process.platform === 'win32' ? 'junction' : 'dir')
  assert.equal(fs.lstatSync(link).isSymbolicLink(), true, 'fixture: the junction is reported as a link')
  return { base, stateDir, startupDir, victim, paths, link }
}

/** Remove the fixtures link-safely first, so the exit cleanup never meets a junction. */
function cleanup(f, ...extraRoots) {
  for (const root of [f.stateDir, ...extraRoots]) {
    if (typeof root === 'string') {
      try { removeTreeNoFollow(root) } catch {}
    }
  }
  try { fs.rmSync(f.base, { recursive: true, force: true }) } catch {}
}

function assertVictimAlive(f) {
  assert.equal(fs.existsSync(path.join(f.victim, 'sentinel.txt')), true, 'THE VICTIM SENTINEL SURVIVES')
  assert.equal(fs.readFileSync(path.join(f.victim, 'sentinel.txt'), 'utf8'), 'alive')
  assert.equal(fs.readFileSync(path.join(f.victim, 'nested', 'keep.txt'), 'utf8'), 'alive too')
}

// ---------------------------------------------------------------------------
// ① uninstallSupervisor: the supervisor directory contains a junction
// ---------------------------------------------------------------------------

test('uninstallSupervisor removes the supervisor tree link-safely; the junction target survives', async () => {
  const f = fixture('uninstall')
  try {
    const result = await uninstallSupervisor({
      stateDir: f.stateDir,
      startupDir: f.startupDir,
      platform: 'win32',
      execFileSyncFn: () => '',
      stopSupervisor: async () => ({ ok: true }),
    })
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.error, null)
    const cleanupStep = result.steps.find((step) => step.kind === 'cleanup')
    assert.ok(cleanupStep, 'the cleanup step is reported')
    assert.equal(cleanupStep.ok, true, JSON.stringify(cleanupStep))
    assert.equal(cleanupStep.error, null)

    assert.equal(fs.existsSync(f.paths.dir), false, 'the supervisor directory is gone')
    assert.equal(fs.existsSync(f.link), false, 'the junction entry is gone')
    assertVictimAlive(f)
  } finally {
    cleanup(f)
  }
})

// ---------------------------------------------------------------------------
// ② installSupervisor rollback: the failed installation's directory is removed
// ---------------------------------------------------------------------------

test('installSupervisor rollback removes the supervisor tree link-safely; the junction target survives', { skip: WINDOWS_ONLY_INSTALL_ROLLBACK_SKIP }, () => {
  const f = fixture('install-rollback')
  try {
    const calls = []
    const exec = (file, args) => {
      const list = Array.isArray(args) ? args.map(String) : []
      calls.push({ file, args: list })
      if (file === 'schtasks' && list[0] === '/Query') {
        const error = new Error('ERROR: cannot query the scheduled task')
        error.status = 1
        error.stderr = error.message
        throw error
      }
      return ''
    }
    const logs = []
    const result = installSupervisor({
      stateDir: f.stateDir,
      startupDir: f.startupDir,
      platform: 'win32',
      confirmed: true,
      nodePath: NODE,
      execPath: NODE,
      argv: [NODE, 'C:\\dsh\\bin\\dsh', 'web'],
      execArgv: [],
      cwd: 'C:\\dsh',
      env: {},
      host: { kind: HOST_KINDS.WINDOWS, evidence: 'process.platform' },
      execFileSyncFn: exec,
      copySupervisor: () => '// fake',
      log: (message) => logs.push(String(message)),
    })

    assert.equal(result.ok, false, 'the installation failed as arranged')
    assert.match(String(result.error), /cannot be queried/)
    assert.ok(calls.some((call) => call.file === 'schtasks' && call.args[0] === '/Create'), 'the task was created')
    const cleanupStep = result.steps.find((step) => step.kind === 'rollback-cleanup')
    assert.ok(cleanupStep, 'the rollback cleanup is reported: ' + JSON.stringify(result.steps.map((step) => step.kind)))
    assert.equal(cleanupStep.ok, true, JSON.stringify(cleanupStep))
    assert.equal(cleanupStep.error, null)

    assert.equal(fs.existsSync(f.paths.dir), false, 'the half-installed supervisor directory is gone')
    assert.equal(fs.existsSync(f.link), false, 'the junction entry is gone')
    assertVictimAlive(f)
    assert.equal(fs.existsSync(f.paths.pendingUninstall), false, 'nothing was left over, so no pending cleanup was written')
    assert.deepEqual(logs, [], 'a successful cleanup logs no failure')
  } finally {
    cleanup(f)
  }
})

// ---------------------------------------------------------------------------
// ③ cleanup failures are visible, not swallowed (uninstall)
// ---------------------------------------------------------------------------

test('uninstallSupervisor reports a supervisor directory it could not remove instead of swallowing it', async () => {
  const f = fixture('uninstall-fail')
  const originalUnlink = fs.unlinkSync
  fs.unlinkSync = (target) => {
    if (path.resolve(String(target)).startsWith(path.resolve(f.paths.dir) + path.sep)) {
      const error = new Error('simulated unlink refusal')
      error.code = 'EPERM'
      throw error
    }
    return originalUnlink(target)
  }
  let result
  try {
    result = await uninstallSupervisor({
      stateDir: f.stateDir,
      startupDir: f.startupDir,
      platform: 'win32',
      execFileSyncFn: () => '',
      stopSupervisor: async () => ({ ok: true }),
    })
  } finally {
    fs.unlinkSync = originalUnlink
  }
  try {
    assert.equal(result.ok, false, 'an unfinished cleanup is not success')
    const cleanupStep = result.steps.find((step) => step.kind === 'cleanup')
    assert.ok(cleanupStep)
    assert.equal(cleanupStep.ok, false, 'the cleanup step says it failed')
    assert.match(String(cleanupStep.error), /simulated unlink refusal/, 'and names why: ' + cleanupStep.error)
    assert.ok(result.pending, 'the pending cleanup list is returned')
    assert.equal(fs.existsSync(f.paths.pendingUninstall), true, 'and written next to the supervisor directory')
    assert.match(String(result.error), /pending cleanup was written/)
    assertVictimAlive(f)
  } finally {
    cleanup(f)
  }
})

// ---------------------------------------------------------------------------
// ④ cleanup failures are visible, not swallowed (installation rollback)
// ---------------------------------------------------------------------------

test('installSupervisor rollback reports a supervisor directory it could not remove', { skip: WINDOWS_ONLY_INSTALL_ROLLBACK_SKIP }, () => {
  const f = fixture('install-rollback-fail')
  const originalUnlink = fs.unlinkSync
  fs.unlinkSync = (target) => {
    if (path.resolve(String(target)).startsWith(path.resolve(f.paths.dir) + path.sep)) {
      const error = new Error('simulated unlink refusal')
      error.code = 'EPERM'
      throw error
    }
    return originalUnlink(target)
  }
  const logs = []
  let result
  try {
    result = installSupervisor({
      stateDir: f.stateDir,
      startupDir: f.startupDir,
      platform: 'win32',
      confirmed: true,
      nodePath: NODE,
      execPath: NODE,
      argv: [NODE, 'C:\\dsh\\bin\\dsh', 'web'],
      execArgv: [],
      cwd: 'C:\\dsh',
      env: {},
      host: { kind: HOST_KINDS.WINDOWS, evidence: 'process.platform' },
      execFileSyncFn: (file, args) => {
        const list = Array.isArray(args) ? args.map(String) : []
        if (file === 'schtasks' && list[0] === '/Query') {
          const error = new Error('ERROR: cannot query the scheduled task')
          error.status = 1
          error.stderr = error.message
          throw error
        }
        return ''
      },
      copySupervisor: () => '// fake',
      log: (message) => logs.push(String(message)),
    })
  } finally {
    fs.unlinkSync = originalUnlink
  }
  try {
    assert.equal(result.ok, false)
    const cleanupStep = result.steps.find((step) => step.kind === 'rollback-cleanup')
    assert.ok(cleanupStep, 'the rollback cleanup step is present')
    assert.equal(cleanupStep.ok, false, 'it reports the failure')
    assert.match(String(cleanupStep.error), /simulated unlink refusal/, 'and names why: ' + cleanupStep.error)
    assert.ok(logs.some((line) => line.includes('could not be removed after the failed installation')), 'the failure is logged')
    assert.equal(fs.existsSync(f.paths.pendingUninstall), true, 'the pending cleanup list is written')
    const pending = JSON.parse(fs.readFileSync(f.paths.pendingUninstall, 'utf8'))
    assert.equal(pending.reason, 'install-rollback-incomplete')
    assert.ok(pending.failed.some((step) => step.kind === 'rollback-cleanup' && /simulated unlink refusal/.test(step.error)))
    assertVictimAlive(f)
  } finally {
    cleanup(f)
  }
})
