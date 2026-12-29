// LINK-SAFE DELETION OF BACKUP / STAGING TREES (2026-12-28, 1.2.9).
//
// The defect: under the Electron desktop runtime fs.rmSync({recursive:true})
// FOLLOWS an NTFS junction, so cleaning a backup tree that held a link to a
// live directory deleted the live directory's files. Plain Node does not
// follow the link, which is why the old code looked fine under `node --test`.
//
// Every fixture here is a scratch directory; nothing touches a real backup.
// The victim directory holds a sentinel file and must still hold it after the
// removal — the assertion that fails against the old fs.rmSync implementation
// under Electron.
import './_tmp-guard.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { cleanupStaleStaging, removeDirectoryTree } from '../lib/backup.js'
import { removeTreeNoFollow } from '../lib/safe-remove.js'

function tempDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-safe-remove-' + label + '-'))
}

function put(root, relPath, content) {
  const full = path.join(root, relPath)
  fs.mkdirSync(path.dirname(full), { recursive: true })
  fs.writeFileSync(full, content, 'utf8')
}

/** A directory link: an NTFS junction on Windows, a directory symlink elsewhere. */
function linkDir(target, linkPath) {
  fs.symlinkSync(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
}

/**
 * Remove the fixtures. Every link-bearing tree goes through the LINK-SAFE
 * helper first, so the test runner's own exit cleanup (plain fs.rmSync) never
 * meets a junction even if an assertion failed half way through.
 */
function cleanup(root, ...trees) {
  for (const tree of trees) {
    if (typeof tree === 'string') {
      try { removeTreeNoFollow(tree) } catch {}
    }
  }
  if (typeof root === 'string') {
    try { fs.rmSync(root, { recursive: true, force: true }) } catch {}
  }
}

// ---------------------------------------------------------------------------
// ① the reported shape: a tree with a junction inside it
// ---------------------------------------------------------------------------

test('removeDirectoryTree: a junction inside the tree is removed as a link; the victim survives', () => {
  const root = tempDir('tree')
  const victim = path.join(root, 'victim')
  const tree = path.join(root, 'tree')
  try {
    put(victim, 'sentinel.txt', 'alive')
    put(victim, 'nested/keep.txt', 'alive too')
    put(tree, 'config/a.txt', 'a')
    put(tree, 'node_modules/real-plugin/index.js', 'x')
    const linked = path.join(tree, 'linked-victim')
    linkDir(victim, linked)
    assert.equal(fs.lstatSync(linked).isSymbolicLink(), true, 'fixture: the junction is reported as a link')

    const result = removeDirectoryTree(tree)
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.removed, true)
    assert.equal(result.error, null)
    assert.equal(typeof result.readOnlyCleared, 'number')

    assert.equal(fs.existsSync(tree), false, 'the tree itself is gone')
    assert.equal(fs.existsSync(linked), false, 'the junction entry is gone')
    assert.equal(fs.existsSync(victim), true, 'THE VICTIM DIRECTORY SURVIVES')
    assert.equal(fs.readFileSync(path.join(victim, 'sentinel.txt'), 'utf8'), 'alive', 'THE SENTINEL FILE SURVIVES')
    assert.equal(fs.readFileSync(path.join(victim, 'nested/keep.txt'), 'utf8'), 'alive too', 'and so does its nested file')
  } finally {
    cleanup(root, tree)
  }
})

// ---------------------------------------------------------------------------
// ② the named root itself was swapped for a junction
// ---------------------------------------------------------------------------

test('removeDirectoryTree: when the root is itself a junction, only the link goes', () => {
  const root = tempDir('rootlink')
  const victim = path.join(root, 'victim')
  const link = path.join(root, 'backup-shell')
  try {
    put(victim, 'sentinel.txt', 'alive')
    linkDir(victim, link)

    const result = removeDirectoryTree(link)
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.removed, true)
    assert.throws(() => fs.lstatSync(link), (error) => error && error.code === 'ENOENT', 'the link is gone')
    assert.equal(fs.readFileSync(path.join(victim, 'sentinel.txt'), 'utf8'), 'alive', 'THE VICTIM IS UNTOUCHED')
  } finally {
    cleanup(root, link)
  }
})

// ---------------------------------------------------------------------------
// ③ read-only entries: the helper itself chmods and retries (no clearReadOnlyAttributes)
// ---------------------------------------------------------------------------

test('removeTreeNoFollow clears a read-only file itself through chmod + retry', () => {
  const root = tempDir('readonly')
  const tree = path.join(root, 'tree')
  try {
    put(tree, 'locked.txt', 'x')
    put(tree, 'dir/inner.txt', 'y')
    fs.chmodSync(path.join(tree, 'locked.txt'), 0o444)

    const result = removeTreeNoFollow(tree)
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.deepEqual(result.errors, [])
    assert.equal(fs.existsSync(tree), false, 'the read-only tree is gone')
  } finally {
    cleanup(root, tree)
  }
})

// ---------------------------------------------------------------------------
// ④ a delete that cannot finish is REPORTED, not swallowed, and siblings still go
// ---------------------------------------------------------------------------

test('removeTreeNoFollow returns errors instead of swallowing a failed delete', () => {
  const root = tempDir('fail')
  const tree = path.join(root, 'tree')
  const stuck = path.join(tree, 'stuck.txt')
  put(tree, 'stuck.txt', 'x')
  put(tree, 'other.txt', 'y')
  const refusal = (what) => {
    const error = new Error('simulated ' + what + ' refusal')
    error.code = 'EPERM'
    return error
  }
  const refusing = {
    lstatSync: (...args) => fs.lstatSync(...args),
    readdirSync: (...args) => fs.readdirSync(...args),
    rmdirSync: (...args) => fs.rmdirSync(...args),
    unlinkSync: (target) => {
      if (path.resolve(String(target)) === path.resolve(stuck)) throw refusal('unlink')
      return fs.unlinkSync(target)
    },
    chmodSync: () => {
      throw refusal('chmod')
    },
  }
  try {
    const result = removeTreeNoFollow(tree, { impl: refusing, maxRetries: 1, retryDelayMs: 0 })
    assert.equal(result.ok, false, 'a failed delete is not a success')
    assert.equal(result.errors.some((line) => line.includes(stuck) && line.includes('simulated unlink refusal')), true,
      'the path that refused is named: ' + JSON.stringify(result.errors))
    assert.equal(fs.existsSync(stuck), true, 'the refusing file is still on disk')
    assert.equal(fs.existsSync(path.join(tree, 'other.txt')), false, 'the deletable sibling still went')
  } finally {
    cleanup(root, tree)
  }
})

// ---------------------------------------------------------------------------
// ⑤ stale staging cleanup (the 5th direct rmSync site) follows the same rule
// ---------------------------------------------------------------------------

test('cleanupStaleStaging: a junction inside a leftover staging tree is removed as a link only', () => {
  const root = tempDir('staging')
  const backups = path.join(root, 'backups')
  const victim = path.join(root, 'victim')
  const staging = path.join(backups, '.staging-2026-12-28T00-00-00-000Z')
  try {
    put(victim, 'sentinel.txt', 'alive')
    put(staging, 'config/package.json', '{}')
    linkDir(victim, path.join(staging, 'linked-victim'))

    const answer = cleanupStaleStaging(backups)
    assert.deepEqual(answer.removed, ['.staging-2026-12-28T00-00-00-000Z'], 'the staging dir is reported removed')
    assert.equal(answer.reason, '', 'and no failure was recorded')
    assert.equal(fs.existsSync(staging), false, 'the staging directory is gone')
    assert.equal(fs.readFileSync(path.join(victim, 'sentinel.txt'), 'utf8'), 'alive', 'THE VICTIM IS UNTOUCHED')
  } finally {
    cleanup(root, staging)
  }
})
