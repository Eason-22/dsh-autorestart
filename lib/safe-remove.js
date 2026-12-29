/**
 * LINK-SAFE RECURSIVE REMOVAL (2026-12-28, 1.2.9).
 *
 * WHY THIS EXISTS: under the Electron desktop runtime `fs.rmSync(path, {
 * recursive: true })` FOLLOWS an NTFS junction and removes the directory the
 * junction points at. A backup tree, a staging directory or a leftover shell
 * that holds such a link therefore turns "clean up this tree" into "delete the
 * live directory the link points at". Plain Node's `fs.rmSync` does not follow
 * the link, so `node --test` never saw the difference — only the desktop host
 * (Electron) did. See dsh-runtime-temp-isolation/lib/fs-safe.js for the same
 * rule applied to run directories.
 *
 * THE RULE HERE: every entry is inspected with lstat FIRST.
 *   - a symbolic link or junction is removed AS A LINK (unlink, or rmdir when
 *     the link is a directory reparse point). Its target is never listed,
 *     unlinked, chmod'ed or removed;
 *   - a real directory is listed and each child is removed the same way, then
 *     the (now empty) directory itself is rmdir'ed;
 *   - anything else is unlinked as a file.
 * A read-only file or directory is made writable and the operation retried. A
 * LINK IS NEVER chmod'ed: chmod on a link can act on its target.
 *
 * Errors are RETURNED, never swallowed. `errors` names every path that could
 * not be removed, and `ok` is true only when the target is really gone.
 */

import fs from 'node:fs'
import path from 'node:path'

/** How many times an entry is retried after a read-only / transient refusal. */
export const REMOVE_MAX_RETRIES = 3
/** Pause between two attempts (same value the old fs.rmSync call passed). */
export const REMOVE_RETRY_DELAY_MS = 50

// Codes that a chmod-to-writable + later retry can cure (Windows read-only
// attribute, a transient lock, a directory that just became empty).
const RETRYABLE = new Set(['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY'])
// unlink() on a Windows directory junction (or a link on some filesystems) can
// refuse with one of these; rmdir() on the link removes only the link itself.
const LINK_NEEDS_RMDIR = new Set(['EPERM', 'EACCES', 'EISDIR', 'ENOTEMPTY', 'EINVAL'])

function codeOf(error) {
  return error && typeof error.code === 'string' ? error.code : ''
}

function messageOf(error) {
  return error && error.message ? String(error.message) : String(error)
}

function isMissing(error) {
  const code = codeOf(error)
  return code === 'ENOENT' || code === 'ENOTDIR'
}

function sleepSync(ms) {
  if (!(ms > 0)) return
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function lstatOrNull(impl, target) {
  try {
    return impl.lstatSync(target)
  } catch (error) {
    if (isMissing(error)) return null
    throw error
  }
}

/**
 * Remove one link — and ONLY the link. Never chmod'ed (chmod on a link can act
 * on its target); only the link's own name is unlinked / rmdir'ed.
 */
function removeLink(ctx, target) {
  let lastError = null
  for (let attempt = 0; attempt <= ctx.maxRetries; attempt += 1) {
    if (attempt > 0) sleepSync(ctx.retryDelayMs)
    try {
      try {
        ctx.impl.unlinkSync(target)
      } catch (error) {
        if (isMissing(error)) return
        if (!LINK_NEEDS_RMDIR.has(codeOf(error))) throw error
        // A Windows junction (and a directory symlink on some filesystems) is
        // removed with rmdir; the target behind the link is left untouched.
        ctx.impl.rmdirSync(target)
      }
      return
    } catch (error) {
      if (isMissing(error)) return
      lastError = error
      if (!RETRYABLE.has(codeOf(error))) break
    }
  }
  ctx.note(target + ': ' + messageOf(lastError))
}

/**
 * Run one removal operation, making a read-only entry writable before a retry.
 * Returns true when the entry is gone (or was already gone).
 */
function removeWithRetry(ctx, target, operation, writableMode) {
  let lastError = null
  let chmodError = null
  for (let attempt = 0; attempt <= ctx.maxRetries; attempt += 1) {
    if (attempt > 0) {
      try {
        ctx.impl.chmodSync(target, writableMode)
      } catch (error) {
        if (!isMissing(error)) chmodError = error
      }
      sleepSync(ctx.retryDelayMs)
    }
    try {
      operation()
      return true
    } catch (error) {
      if (isMissing(error)) return true
      lastError = error
      if (!RETRYABLE.has(codeOf(error))) break
    }
  }
  const suffix = chmodError ? ' (chmod before retry failed: ' + messageOf(chmodError) + ')' : ''
  ctx.note(target + ': ' + messageOf(lastError) + suffix)
  return false
}

function removeDirectory(ctx, target) {
  let names = null
  let lastError = null
  for (let attempt = 0; attempt <= ctx.maxRetries; attempt += 1) {
    if (attempt > 0) {
      try {
        ctx.impl.chmodSync(target, 0o700)
      } catch { /* the next readdir attempt reports the real problem */ }
      sleepSync(ctx.retryDelayMs)
    }
    try {
      names = ctx.impl.readdirSync(target)
      break
    } catch (error) {
      if (isMissing(error)) return
      lastError = error
      if (!RETRYABLE.has(codeOf(error))) break
    }
  }
  if (names === null) {
    ctx.note(target + ': ' + messageOf(lastError))
    return
  }
  for (const name of names) removeEntry(ctx, path.join(target, name))
  // rmdir only after the children: a directory that still holds something is
  // reported, never silently skipped.
  removeWithRetry(ctx, target, () => ctx.impl.rmdirSync(target), 0o700)
}

function removeEntry(ctx, target) {
  let stat = null
  try {
    stat = ctx.impl.lstatSync(target)
  } catch (error) {
    if (isMissing(error)) return
    ctx.note(target + ': ' + messageOf(error))
    return
  }
  if (stat.isSymbolicLink()) {
    removeLink(ctx, target)
    return
  }
  if (stat.isDirectory()) {
    removeDirectory(ctx, target)
    return
  }
  removeWithRetry(ctx, target, () => ctx.impl.unlinkSync(target), 0o600)
}

/**
 * Recursively remove a tree WITHOUT EVER FOLLOWING A LINK.
 *
 * @param {string} target path to remove (directory, file or link)
 * @param {{ impl?: object, maxRetries?: number, retryDelayMs?: number }} [options]
 *   `impl` is the fs module to use (defaults to node:fs; injectable for tests)
 * @returns {{ ok: boolean, errors: string[] }} `ok` is true only when `target`
 *   no longer exists (lstat) and no error was recorded; `errors` names every
 *   path that could not be removed. Never throws.
 */
export function removeTreeNoFollow(target, options) {
  const errors = []
  const root = typeof target === 'string' ? target : ''
  if (root === '') {
    return { ok: false, errors: ['no path was named'] }
  }
  const opts = options !== null && typeof options === 'object' ? options : {}
  const ctx = {
    impl: opts.impl !== undefined && opts.impl !== null ? opts.impl : fs,
    maxRetries: Number.isInteger(opts.maxRetries) && opts.maxRetries >= 0 ? opts.maxRetries : REMOVE_MAX_RETRIES,
    retryDelayMs: typeof opts.retryDelayMs === 'number' && opts.retryDelayMs >= 0 ? opts.retryDelayMs : REMOVE_RETRY_DELAY_MS,
    note(message) {
      errors.push(message)
    },
  }
  try {
    removeEntry(ctx, root)
  } catch (error) {
    // Defensive: a caller cleaning up after a failure must still get an answer,
    // not a second throw. The unexpected error is recorded, never swallowed.
    ctx.note(root + ': ' + messageOf(error))
  }
  let stillThere = false
  try {
    stillThere = lstatOrNull(ctx.impl, root) !== null
  } catch (error) {
    ctx.note(root + ': could not be checked after the delete: ' + messageOf(error))
    return { ok: false, errors }
  }
  if (stillThere) {
    if (errors.length === 0) errors.push(root + ': still on disk after the delete')
    return { ok: false, errors }
  }
  return { ok: errors.length === 0, errors }
}
