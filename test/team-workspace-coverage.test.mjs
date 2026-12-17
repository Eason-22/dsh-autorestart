/**
 * THE RECOVERY MUST LOOK IN EVERY WORKSPACE A TEAM CAN LIVE IN (2026-12-15, t45).
 *
 * THE FIELD READING (gen 1265): `scannedDirs` held two roots — the cwd of the one
 * conversation alive at boot and the profile — while `dsh-goal-contract` (paused
 * by this very plugin a minute earlier, three unfinished tasks) and
 * `dsh-autorestart` (two unfinished placeholder tasks) were never looked at. A
 * scan that only knows the conversations alive at that instant cannot see them.
 *
 * SO THE SOURCES ARE JOINED: the workspace service's roots, the conversations
 * that are running now, the process cwd, AND every workspace a team was ever
 * found in (remembered on disk, so it survives the boot). Windows drive paths,
 * WSL UNC paths (`\\wsl.localhost\<distro>\…`, `\\wsl$\<distro>\…`) and POSIX
 * paths are all read with Node's own fs; separators are taken from the workspace
 * itself so a UNC path is never rewritten into a mixed form.
 *
 * ESM only, Node builtins only.
 */

import './_tmp-guard.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  createAgentTeamsParticipant,
  scanTeams,
  teamDirOf,
  resolveWorkspaceDirs,
  registeredWorkspaceDirs,
  workspaceKey,
  knownTeamWorkspaces,
  rememberTeamWorkspaces,
  TEAM_DIR_NAME,
  TEAM_WORKSPACES_FILE,
} from '../lib/agent-teams-recovery.js'

const BOOT_AT = 1_800_000_000_000
const BEFORE_BOOT = BOOT_AT - 60_000

/** One on-disk team in a fresh temporary workspace (a real Windows path). */
function windowsWorkspace(t, label, team, { tasks = [{ id: 't1', status: 'in_progress' }], updatedAt = BEFORE_BOOT } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-ar-t45-${label}-`))
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {}
  })
  fs.mkdirSync(path.join(dir, TEAM_DIR_NAME, team), { recursive: true })
  fs.writeFileSync(path.join(dir, TEAM_DIR_NAME, team, 'team.json'), JSON.stringify({
    id: team,
    captainSessionId: 'session-captain',
    runtimeControl: { status: 'running', updatedAt },
    tasks,
  }), 'utf8')
  return dir
}

/** A participant over a context whose agents point somewhere else (or nowhere). */
function participant(t, { dirs = [], known = null, memoryFile = null, ctx = null, outcome = { ok: true } } = {}) {
  const calls = []
  const p = createAgentTeamsParticipant({
    ctx: ctx ?? { agents: { list: () => [], get: (id) => (String(id) === 'session-captain' ? { id } : undefined) } },
    log: { info() {}, warn() {} },
    mode: 'interrupted-only',
    bootAt: () => BOOT_AT,
    ...(known !== null ? { knownWorkspaces: known } : {}),
    ...(memoryFile !== null ? { rememberWorkspaces: (found) => rememberTeamWorkspaces(memoryFile, found) } : {}),
    ...(dirs.length > 0 ? { workspaceDirs: dirs } : { workspaceDirs: () => (typeof dirs === 'function' ? dirs() : dirs) }),
    resumeViaHttp: async (input) => {
      calls.push(input)
      return outcome
    },
  })
  return { p, calls }
}

// ---------------------------------------------------------------------------
// PATH SHAPES (pure)
// ---------------------------------------------------------------------------

test('the team folder path keeps the separator of the workspace', () => {
  assert.equal(teamDirOf('C:\\Users\\a\\proj'), 'C:\\Users\\a\\proj\\.agent-teams')
  assert.equal(teamDirOf('\\\\wsl.localhost\\Ubuntu-22.04\\home\\fg\\proj'), '\\\\wsl.localhost\\Ubuntu-22.04\\home\\fg\\proj\\.agent-teams')
  assert.equal(teamDirOf('/home/fg/proj'), '/home/fg/proj/.agent-teams')
  assert.equal(teamDirOf('C:\\Users\\a\\proj\\'), 'C:\\Users\\a\\proj\\.agent-teams', 'trailing separators are not doubled')
})

test('the same workspace spelled with / or \\ is one entry', () => {
  assert.equal(workspaceKey('C:\\Users\\a\\proj\\'), workspaceKey('c:/users/a/proj'))
  assert.equal(workspaceKey('\\\\wsl.localhost\\Ubuntu-22.04\\home\\fg'), workspaceKey('//wsl.localhost/ubuntu-22.04/home/fg'))
  assert.notEqual(workspaceKey('/home/fg/a'), workspaceKey('/home/fg/b'))
})

test('the remembered list survives a write/read cycle and is bounded', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ar-t45-mem-'))
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }) } catch {} })
  const file = path.join(dir, TEAM_WORKSPACES_FILE)

  assert.deepEqual(knownTeamWorkspaces(file), [], 'a missing memory is an empty memory')
  rememberTeamWorkspaces(file, ['C:\\ws\\one', 'C:\\ws\\one\\'])
  rememberTeamWorkspaces(file, ['\\\\wsl.localhost\\Ubuntu-22.04\\home\\fg\\proj'])
  assert.deepEqual(knownTeamWorkspaces(file), ['C:\\ws\\one', '\\\\wsl.localhost\\Ubuntu-22.04\\home\\fg\\proj'], 'no duplicate for two spellings')
})

// ---------------------------------------------------------------------------
// ① A TEAM IN ANOTHER WINDOWS WORKSPACE IS FOUND AND RESUMED
// ---------------------------------------------------------------------------

test('① a team in another Windows workspace is scanned and resumed', async (t) => {
  const ws = windowsWorkspace(t, 'other', 'alpha')
  // The LIVE conversation is somewhere else — the workspace holding the team is
  // not anyone's cwd at this instant.
  const liveDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ar-t45-live-'))
  t.after(() => { try { fs.rmSync(liveDir, { recursive: true, force: true }) } catch {} })
  const ctx = {
    agents: {
      list: () => [{ id: 'session-captain', cwd: liveDir }],
      get: (id) => (String(id) === 'session-captain' ? { id } : undefined),
    },
  }
  // It is known because it was remembered — that is the production road.
  const memFile = path.join(liveDir, TEAM_WORKSPACES_FILE)
  rememberTeamWorkspaces(memFile, [ws])

  const { p, calls } = participant(t, { known: () => knownTeamWorkspaces(memFile), memoryFile: memFile, ctx })
  const detail = await p.recover({ interruptedSessions: ['session-captain'] })

  assert.ok(
    detail.scannedDirs.some((entry) => entry.toLowerCase().includes(ws.toLowerCase())),
    `the other workspace was scanned: ${JSON.stringify(detail.scannedDirs)}`,
  )
  assert.equal(detail.teamsConsidered, 1, `and its team counted: ${JSON.stringify(detail)}`)
  assert.ok(detail.resumedTeams.some((team) => team.teamId === 'alpha'), 'and resumed')
  assert.equal(calls.length, 1)
})

// ---------------------------------------------------------------------------
// ② A TEAM IN A WSL UNC WORKSPACE IS FOUND AND RESUMED
// ---------------------------------------------------------------------------

test('② a team in a WSL UNC workspace is scanned and resumed', async () => {
  const unc = '\\\\wsl.localhost\\Ubuntu-22.04\\home\\fg\\proj'
  const base = `${unc}\\.agent-teams`
  const files = {
    [base]: ['wsl-team'],
    [`${base}\\wsl-team\\team.json`]: JSON.stringify({
      id: 'wsl-team',
      captainSessionId: 'session-captain',
      runtimeControl: { status: 'running', updatedAt: BEFORE_BOOT },
      tasks: [{ id: 't1', status: 'in_progress' }],
    }),
  }
  const io = {
    readdirSync: (p) => {
      if (files[p]) return files[p]
      const error = new Error(`ENOENT: no such file or directory, scandir '${p}'`)
      error.code = 'ENOENT'
      throw error
    },
    readFileSync: (p) => {
      if (typeof files[p] === 'string') return files[p]
      const error = new Error(`ENOENT: no such file or directory, open '${p}'`)
      error.code = 'ENOENT'
      throw error
    },
  }

  // THE WORKSPACE IS KNOWN BECAUSE IT WAS REMEMBERED (that is how the pause step
  // recorded it); no live conversation is pointing at a WSL path at this boot.
  const memFile = path.join(os.tmpdir(), `dsh-ar-t45-unc-${process.pid}.json`)
  rememberTeamWorkspaces(memFile, [unc])
  const p = createAgentTeamsParticipant({
    ctx: { agents: { list: () => [], get: (id) => (String(id) === 'session-captain' ? { id } : undefined) } },
    log: { info() {}, warn() {} },
    mode: 'interrupted-only',
    bootAt: () => BOOT_AT,
    knownWorkspaces: () => knownTeamWorkspaces(memFile),
    io,
    resumeViaHttp: async () => ({ ok: true }),
  })
  try {
    const detail = await p.recover({ interruptedSessions: ['session-captain'] })

  assert.ok(
    detail.scannedDirs.includes(`${unc}\\.agent-teams`),
    `the UNC root is listed with backslashes only: ${JSON.stringify(detail.scannedDirs)}`,
  )
  assert.equal(detail.teamsConsidered, 1)
  assert.ok(detail.resumedTeams.some((team) => team.teamId === 'wsl-team'), `resumed: ${JSON.stringify(detail.failedTeams)}`)
  assert.ok(!detail.unreadableRoots.some((entry) => entry.dir === unc), 'the UNC root itself was readable')
  } finally {
    try { fs.rmSync(memFile, { force: true }) } catch {}
  }
})

test('② a WSL path on a Linux host (/mnt/...) keeps forward slashes', () => {
  const io = {
    readdirSync: (p) => (p === '/mnt/c/work/.agent-teams' ? [] : (() => { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e })()),
    readFileSync: () => '',
  }
  const scan = scanTeams({ dirs: ['/mnt/c/work'], io })
  assert.deepEqual(scan.dirs, ['/mnt/c/work/.agent-teams'])
})

// ---------------------------------------------------------------------------
// ③ (must-fail) THE SOURCES MUST NOT BE "LIVE CONVERSATIONS / CWD ONLY"
// ---------------------------------------------------------------------------

test('③ a remembered workspace that is gone is skipped quietly and named in unreadableRoots', async (t) => {
  const gone = '\\\\wsl.localhost\\NoSuchDistro\\home\\fg\\ghost'
  const memFile = path.join(os.tmpdir(), `dsh-ar-t45-gone-${process.pid}.json`)
  rememberTeamWorkspaces(memFile, [gone])
  try {
    const { p } = participant(t, { known: () => knownTeamWorkspaces(memFile) })
    const detail = await p.recover({ interruptedSessions: ['session-captain'] })
    assert.equal(detail.resumed, 0, 'nothing resumed from a workspace that is not there')
    assert.ok(detail.unreadableRoots.some((entry) => entry.dir === gone), `named as unreadable: ${JSON.stringify(detail.unreadableRoots)}`)
    assert.ok(detail.scannedDirs.includes(teamDirOf(gone)), 'and still listed as a root that was tried')
  } finally {
    try { fs.rmSync(memFile, { force: true }) } catch {}
  }
})

// ---------------------------------------------------------------------------
// ④ halted / staged ARE STILL LEFT ALONE, IN ANY WORKSPACE
// ---------------------------------------------------------------------------

test('④ halted and staged teams are excluded wherever they live', async (t) => {
  const halted = windowsWorkspace(t, 'halted', 'h')
  const staged = windowsWorkspace(t, 'staged', 's')
  const kept = windowsWorkspace(t, 'kept', 'k')
  // Mark the two as halted / staged.
  const write = (dir, team, patch) => {
    const file = path.join(dir, TEAM_DIR_NAME, team, 'team.json')
    const record = JSON.parse(fs.readFileSync(file, 'utf8'))
    fs.writeFileSync(file, JSON.stringify({ ...record, ...patch }), 'utf8')
  }
  write(halted, 'h', { halted: true })
  write(staged, 's', { phase: 'staged' })

  const memFile = path.join(os.tmpdir(), `dsh-ar-t45-hs-${process.pid}.json`)
  rememberTeamWorkspaces(memFile, [halted, staged, kept])
  try {
    const { p, calls } = participant(t, { known: () => knownTeamWorkspaces(memFile), memoryFile: memFile })
    const detail = await p.recover({ interruptedSessions: ['session-captain'] })
    assert.equal(detail.excludedHalted, 1)
    assert.equal(detail.excludedStaged, 1)
    assert.deepEqual(detail.resumedTeams.map((team) => team.teamId), ['k'], 'only the one that is neither halted nor staged')
    assert.equal(calls.length, 1)
  } finally {
    try { fs.rmSync(memFile, { force: true }) } catch {}
  }
})

// ---------------------------------------------------------------------------
// ⑤ THE MEMORY WORKS ACROSS RUNS: A SECOND PROCESS SEES THE WORKSPACE
// ---------------------------------------------------------------------------

test('⑤ a workspace found in one run is scanned in the next without any live conversation there', async (t) => {
  const ws = windowsWorkspace(t, 'memory', 'beta')
  const memFile = path.join(os.tmpdir(), `dsh-ar-t45-run-${process.pid}.json`)
  try {
    // FIRST RUN: the workspace is among the sources (a conversation was there).
    const first = participant(t, { dirs: [ws], memoryFile: memFile, known: () => knownTeamWorkspaces(memFile) })
    const firstDetail = await first.p.recover({ interruptedSessions: ['session-captain'] })
    assert.ok(firstDetail.resumedTeams.some((team) => team.teamId === 'beta'))
    assert.ok(knownTeamWorkspaces(memFile).some((dir) => workspaceKey(dir) === workspaceKey(ws)), 'the workspace was remembered on disk')

    // SECOND RUN: no live conversation points there, no explicit dirs.
    const second = participant(t, { memoryFile: memFile, known: () => knownTeamWorkspaces(memFile) })
    const secondDetail = await second.p.recover({ interruptedSessions: ['session-captain'] })
    assert.ok(
      secondDetail.scannedDirs.some((entry) => entry.toLowerCase().includes(ws.toLowerCase())),
      `the remembered workspace is scanned again: ${JSON.stringify(secondDetail.scannedDirs)}`,
    )
    assert.equal(secondDetail.teamsConsidered, 1)
  } finally {
    try { fs.rmSync(memFile, { force: true }) } catch {}
  }
})

// ---------------------------------------------------------------------------
// ⑥ THE DESKTOP CLIENT'S WORKSPACE REGISTRY — THE WSL (UNC) PROJECTS (t50)
// ---------------------------------------------------------------------------
//
// THE FIELD FACT: the WSL project lives in the desktop client's workspace table
// (`<DSH_HOME>/storages/workspace.json` → `tables.workspaces`, an OBJECT MAP keyed
// by id: `{ "<id>": { path, title, … } }`). No live conversation pointed at it,
// the workspace service did not list it, and the t45 memory did not know it yet —
// so it was never scanned. The machine-independent fixture below uses its own
// DSH_HOME and its own UNC root; nothing of this machine is named here.

test('⑥ a registered WSL (UNC) workspace is scanned and its team resumed with no live conversation', async (t) => {
  const UNC = '\\\\wsl.localhost\\Contoso-Distro\\home\\dev\\project'
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ar-t50-home-'))
  fs.mkdirSync(path.join(fakeHome, 'storages'), { recursive: true })
  // THE REAL SHAPE: an object map keyed by workspace id.
  fs.writeFileSync(path.join(fakeHome, 'storages', 'workspace.json'), JSON.stringify({
    tables: {
      workspaces: {
        'ws-1': { title: 'project', path: UNC, sessionIds: [], createdAt: 1, updatedAt: 2 },
        'ws-2': { title: 'local', path: 'C:\\nowhere\\local-proj' },
      },
    },
  }), 'utf8')
  const prevHome = process.env.DSH_HOME
  const prevProfile = process.env.DSH_PROFILE_DIR
  const prevUserProfile = process.env.USERPROFILE
  process.env.DSH_HOME = fakeHome
  delete process.env.DSH_PROFILE_DIR
  process.env.USERPROFILE = fakeHome
  t.after(() => {
    if (prevHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevHome
    if (prevProfile === undefined) delete process.env.DSH_PROFILE_DIR; else process.env.DSH_PROFILE_DIR = prevProfile
    if (prevUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUserProfile
    try { fs.rmSync(fakeHome, { recursive: true, force: true }) } catch {}
  })

  // THE SOURCE ITSELF: the registry names the UNC root, resolveWorkspaceDirs carries it.
  const registered = registeredWorkspaceDirs()
  assert.ok(registered.includes(UNC), `registry read the UNC path: ${JSON.stringify(registered)}`)
  const ctx = { agents: { list: () => [], get: (id) => (String(id) === 'session-captain' ? { id } : undefined) } }
  const dirs = resolveWorkspaceDirs(ctx)
  assert.ok(dirs.includes(UNC), `resolveWorkspaceDirs carries the UNC root: ${JSON.stringify(dirs)}`)
  assert.equal(teamDirOf(UNC), UNC + '\\.agent-teams', 'UNC keeps its leading double backslash')

  // A fake fs that knows only the UNC workspace (and nothing on this machine).
  const base = UNC + '\\.agent-teams'
  const files = {
    [base]: ['wsl-team'],
    [base + '\\wsl-team\\team.json']: JSON.stringify({
      id: 'wsl-team',
      captainSessionId: 'session-captain',
      runtimeControl: { status: 'running', updatedAt: BEFORE_BOOT },
      tasks: [{ id: 't1', status: 'in_progress' }, { id: 't2', status: 'in_progress' }],
    }),
  }
  const io = {
    readdirSync: (p) => { if (files[p]) return files[p]; const e = new Error('ENOENT ' + p); e.code = 'ENOENT'; throw e },
    readFileSync: (p) => { if (typeof files[p] === 'string') return files[p]; const e = new Error('ENOENT ' + p); e.code = 'ENOENT'; throw e },
  }
  const p = createAgentTeamsParticipant({
    ctx,
    log: { info() {}, warn() {} },
    mode: 'interrupted-only',
    bootAt: () => BOOT_AT,
    workspaceDirs: () => resolveWorkspaceDirs(ctx),
    io,
    resumeViaHttp: async () => ({ ok: true }),
  })
  const detail = await p.recover({ interruptedSessions: ['session-captain'] })

  assert.ok(detail.scannedDirs.includes(base), `the UNC root was scanned: ${JSON.stringify(detail.scannedDirs)}`)
  assert.ok(detail.resumedTeams.some((team) => team.teamId === 'wsl-team'), `resumed: ${JSON.stringify(detail.failedTeams)}`)
})

test('⑥ an unreachable registered UNC root is skipped quietly and named in unreadableRoots', async (t) => {
  const UNC = '\\\\wsl.localhost\\NoSuch-Distro\\home\\dev\\ghost'
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ar-t50-ghost-'))
  fs.mkdirSync(path.join(fakeHome, 'storages'), { recursive: true })
  fs.writeFileSync(path.join(fakeHome, 'storages', 'workspace.json'), JSON.stringify({ tables: { workspaces: { 'ws-g': { title: 'ghost', path: UNC } } } }), 'utf8')
  const prevHome = process.env.DSH_HOME
  const prevUserProfile = process.env.USERPROFILE
  process.env.DSH_HOME = fakeHome
  process.env.USERPROFILE = fakeHome
  t.after(() => {
    if (prevHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevHome
    if (prevUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUserProfile
    try { fs.rmSync(fakeHome, { recursive: true, force: true }) } catch {}
  })
  const p = createAgentTeamsParticipant({
    ctx: { agents: { list: () => [], get: () => undefined } },
    log: { info() {}, warn() {} },
    mode: 'interrupted-only',
    bootAt: () => BOOT_AT,
  })
  const detail = await p.recover({ interruptedSessions: [] })
  assert.equal(detail.resumed, 0, 'nothing to resume from a root that is not there')
  assert.ok(detail.unreadableRoots.some((entry) => entry.dir === UNC), `named in unreadableRoots: ${JSON.stringify(detail.unreadableRoots.map((e) => e.dir))}`)
})
