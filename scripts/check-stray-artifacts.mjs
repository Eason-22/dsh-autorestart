#!/usr/bin/env node
/**
 * STRAY-ARTIFACT GUARD — the repository must not carry test-run debris.
 *
 * WHY THIS EXISTS (2026-12-13): running the full suite on Windows can leave a
 * literal `%SystemDrive%` directory in the plugin root (a Windows Installer /
 * registry-cache write made by a test child process, never by this plugin's own
 * code). It is 950KB of .db files, it is not part of the package, and a careless
 * `git add -A` would ship it. It reproduces only under a full concurrent run —
 * not file by file — so no single test can own the cleanup.
 *
 * THE INVARIANT: before a commit or a release, the plugin root and `test/` hold
 * no directory or file whose name contains `%`. This script is the one place
 * that decides it.
 *
 * USAGE
 *   node scripts/check-stray-artifacts.mjs            # report, exit 1 when found
 *   node scripts/check-stray-artifacts.mjs --clean    # move them out to TEMP
 *
 * `--clean` MOVES (never deletes) — the moved copy stays in the system temp dir
 * so nothing is lost and nothing can be restored into the wrong place.
 */
import { existsSync, mkdirSync, readdirSync, renameSync, statSync } from 'node:fs'
import { join, dirname, basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'

const pluginDir = dirname(dirname(fileURLToPath(import.meta.url)))
const clean = process.argv.includes('--clean')

/** Directories that may legitimately contain a `%` in a name on some machines. */
const SKIP = new Set(['.git', 'node_modules', '.agent-teams', '.agents', '.workflow-one'])

function collect(dir, depth) {
  const found = []
  if (depth > 2) return found
  let entries
  try {
    entries = readdirSync(dir)
  } catch {
    return found
  }
  for (const name of entries) {
    if (SKIP.has(name)) continue
    const full = join(dir, name)
    let stat
    try {
      stat = statSync(full)
    } catch {
      continue
    }
    if (name.includes('%')) {
      found.push({ path: full, name, isDirectory: stat.isDirectory(), bytes: stat.isDirectory() ? null : stat.size })
      continue
    }
    if (stat.isDirectory()) found.push(...collect(full, depth + 1))
  }
  return found
}

const strays = collect(pluginDir, 0)

if (strays.length === 0) {
  console.log(`stray artifacts: 0 (scanned ${pluginDir} + 2 levels, skipping ${[...SKIP].join(', ')})`)
  process.exit(0)
}

console.log(`stray artifacts: ${strays.length}`)
for (const item of strays) console.log(`  ${item.path}${item.bytes === null ? ' (directory)' : ` (${item.bytes} bytes)`}`)

if (!clean) {
  console.log('\nThis is not a test failure: it is repository debris. Run with --clean to move it out of the repo.')
  process.exit(1)
}

for (const item of strays) {
  const dest = join(tmpdir(), `dsh-autorestart-stray-${randomUUID()}`, item.name)
  mkdirSync(dirname(dest), { recursive: true })
  renameSync(item.path, dest)
  console.log(`moved ${item.name} -> ${dest}`)
}
console.log('stray artifacts moved out of the repository')
process.exit(0)
