/**
 * dsh-autorestart — REMEMBER THE WINDOW (desktop client only).
 *
 * The desktop client opens its main window at a hard-coded 1280x820 every
 * time, and it never writes the size the user chose back: the window is
 * created by the Electron shell (`lib/main.js` in the app package), and the
 * Host that loads this plugin is a CHILD of that shell. The child holds no
 * handle on the `BrowserWindow`, and the shell's own IPC protocol
 * (`starting` / `ready` / `platform-session` / `plugin-operation`) says
 * nothing about window geometry — so the Host cannot move the window itself.
 *
 * What the Host CAN do is start one small helper that stays with the window
 * for the whole run. The helper:
 *
 *   1. finds the main window (the one the shell that started us owns) and
 *      applies the geometry the previous run left behind, before the shell
 *      shows the window;
 *   2. polls that window and writes the geometry back whenever it changes.
 *
 * The helper is a PowerShell script (Windows PowerShell 5.1 ships with
 * Windows, so there is nothing to install and nothing to compile). It is
 * written into the plugin's own state directory when it is missing or
 * outdated, and it is removed with that directory when the plugin goes.
 *
 * WHERE THIS RUNS — and where it does NOT:
 *
 * The desktop client starts the Host with an IPC channel
 * (`stdio: ['ignore', 'pipe', 'pipe', 'ipc']` in the shell), so the Host has
 * `process.send`. A hosted `dsh web` has NO such channel: the desktop app's
 * own CLI and `dsh web` both start the Host inside the same process, so there
 * is no child channel to give it and the answer is false. That channel is
 * therefore the signal used here: it is a fact about how the host was
 * started, not a guess about a port, an environment variable or a file name.
 *
 * A host without that channel (a hosted web instance, a terminal `dsh`) does
 * not register this feature at all: no helper is written, no process is
 * started, and the plugin loads exactly as before.
 *
 * ESM only, Node builtins only — no new dependency.
 *
 * @module dsh-autorestart/lib/window-state
 */

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** The file the geometry is kept in, inside the plugin's state directory. */
export const WINDOW_STATE_FILE = 'desktop-window-state.json'

/** The helper script that watches the window, in the same directory. */
export const WINDOW_HELPER_FILE = 'window-state-helper.ps1'

/** How often the helper looks at the window (milliseconds). */
export const DEFAULT_INTERVAL_MS = 800

/** The smallest interval the helper accepts (milliseconds). */
export const MIN_INTERVAL_MS = 300

/** The smallest window the helper restores (the shell's own minimum). */
export const MIN_WIDTH = 520

/** The smallest window height the helper restores (the shell's own minimum). */
export const MIN_HEIGHT = 600

/** The image of the desktop shell, used when the parent pid is not enough. */
export const DEFAULT_EXE_NAME = 'DeepSeek Harness.exe'

/** The title of the main window, used to pick it out of the shell's windows. */
export const DEFAULT_TITLE_HINT = 'DeepSeek Harness'

/**
 * The file the standalone `dsh-window-state` plugin kept in the harness home.
 *
 * It is read ONCE, when this plugin starts for the first time, so the window
 * the user had chosen survives the merge instead of being lost once.
 */
export const LEGACY_STATE_FILE = 'desktop-window-state.json'

/**
 * The suffix the old file gets after it was taken over.
 *
 * The old file is NOT deleted: the user may want it back. Renaming it is what
 * keeps the migration from running twice.
 */
export const LEGACY_MIGRATED_SUFFIX = '.migrated'

/**
 * How often the helper may miss the window before it gives up.
 *
 * The window is created a moment after the host starts, so the helper looks
 * for it a while before it concludes that there is no window to watch. The
 * number lives HERE, and the helper is told it, so the rule is decided in one
 * place and can be tested without a window.
 */
export const DEFAULT_MISS_LIMIT = 120

/**
 * The exit code the helper uses when it gives up looking for the window.
 *
 * A clean end is 0 (the host is gone, nothing left to watch). Giving up is a
 * degradation, so it gets a code of its own: the plugin warns on a non-zero
 * exit code, and that warning carries this number.
 */
export const HELPER_GAVE_UP_EXIT_CODE = 3

/**
 * The file the one-shot early restore leaves behind, inside the state directory.
 *
 * It says "this boot has started (or finished) restoring the window". `apply`
 * reads it and the long-lived helper then only watches, so it does not apply
 * the geometry a SECOND time ~45 s later and undo what the user changed in
 * between. It carries a `state`: `pending` while the one-shot helper is still
 * working, `done` once the geometry is really applied.
 */
export const RESTORE_MARKER_FILE = 'window-state-restored.json'

/** How long a finished (`done`) marker still counts as "this boot" (ms). */
export const RESTORE_MARKER_MAX_AGE_MS = 10 * 60 * 1000

/**
 * How long a `pending` marker ("the restore was started") still counts.
 *
 * On a HOT RELOAD `apply` runs milliseconds after the import — before the
 * one-shot helper has even started. A marker that only appeared when the
 * restore FINISHED would be read too late, and the geometry would be applied
 * twice. So the marker is written as `pending` at the import and `apply`
 * accepts that. The bound is short on purpose: a `pending` marker older than
 * this belongs to a one-shot restore that died without cleaning up, and
 * `apply` must replay the geometry instead of trusting it.
 */
export const RESTORE_PENDING_MAX_AGE_MS = 30 * 1000

/**
 * How many times the one-shot early restore may miss the window before it
 * gives up. It runs before `apply`, so the window is normally there already;
 * the bound just keeps a helper from hanging around on a broken launch.
 */
export const EARLY_MISS_LIMIT = 30

/**
 * The helper script.
 *
 * It is written to disk at runtime instead of shipped as a file, so the
 * plugin keeps its "one file per concern" layout and needs no extra package
 * entry. The logic is the one of the standalone `dsh-window-state` plugin
 * (MIT), with one addition: the window of the shell that started this Host is
 * found by its PROCESS ID (`-ParentPid`), which is exact, instead of by the
 * image name alone.
 *
 * @type {string}
 */
export const HELPER_SCRIPT = `# dsh-autorestart - the helper that remembers the window.
#
# The desktop client opens its main window at a hard-coded 1280x820 and never
# writes the size the user chose back. The Host that starts this script is a
# child of the Electron shell: it holds no handle on the window, so the window
# has to be watched from the outside. This script:
#
#   1. finds the main window and applies the geometry the previous run left
#      behind, before the shell shows the window;
#   2. polls that window and writes the geometry back whenever it changes.
#
# The state file is the one the plugin reads:
#   { "rect": { "x": 1, "y": 2, "width": 3, "height": 4 },
#     "maximized": false, "dpi": 96, "savedAt": "2026-01-01T00:00:00.000Z" }
#
# Adapted from the standalone dsh-window-state plugin (MIT).
param(
  [Parameter(Mandatory = $true)][string]$StateFile,
  [int]$IntervalMs = 800,
  [string]$ExeName = 'DeepSeek Harness.exe',
  [string]$TitleHint = 'DeepSeek Harness',
  [int]$ParentPid = 0,
  [int]$HostPid = 0,
  [int]$MissLimit = 120,
  # THE ONE-SHOT EARLY RESTORE: apply the geometry, leave the marker, exit.
  [switch]$RestoreOnly,
  # THE LONG-LIVED HELPER after the early restore: do not apply again.
  [switch]$SkipRestore,
  [string]$RestoreMarker = ''
)

$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class DshWindowNative {
    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc proc, IntPtr lParam);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassNameW(IntPtr hWnd, StringBuilder text, int count);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr hWnd, StringBuilder text, int count);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
    [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
    [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr insertAfter, int x, int y, int cx, int cy, uint flags);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int command);
    [DllImport("user32.dll")] public static extern int GetSystemMetrics(int index);
    [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr hWnd);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr OpenProcess(uint access, bool inherit, uint processId);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] public static extern bool QueryFullProcessImageNameW(IntPtr process, uint flags, StringBuilder path, ref uint size);
    [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr handle);

    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

    public static string ImagePath(uint processId) {
        IntPtr handle = OpenProcess(0x1000, false, processId);
        if (handle == IntPtr.Zero) return null;
        try {
            StringBuilder buffer = new StringBuilder(1024);
            uint size = (uint)buffer.Capacity;
            if (!QueryFullProcessImageNameW(handle, 0, buffer, ref size)) return null;
            return buffer.ToString(0, (int)size);
        } finally { CloseHandle(handle); }
    }
}
'@

$SM_XVIRTUALSCREEN = 76
$SM_YVIRTUALSCREEN = 77
$SM_CXVIRTUALSCREEN = 78
$SM_CYVIRTUALSCREEN = 79
$SW_MAXIMIZE = 3
$SWP_NOZORDER = 0x0004
$SWP_NOACTIVATE = 0x0010
$SWP_NOOWNERZORDER = 0x0200

$script:imagePathCache = @{}
$script:lastSignature = ''

function Get-WindowImagePath([uint32]$processId) {
  if ($script:imagePathCache.ContainsKey($processId)) { return $script:imagePathCache[$processId] }
  $path = [DshWindowNative]::ImagePath($processId)
  $script:imagePathCache[$processId] = $path
  return $path
}

# THE HOST THAT STARTED THIS HELPER.
#
# The window belongs to the host, so when the host is gone the window is gone
# with it and there is nothing left to watch. The helper asks on every round
# and leaves as soon as the answer is "gone".
function Test-HostAlive([int]$targetPid) {
  if ($targetPid -le 0) { return $true }
  $process = Get-Process -Id $targetPid -ErrorAction SilentlyContinue
  return ($null -ne $process)
}

function Find-MainWindow {
  param([switch]$RequireLarge)

  $script:bestHandle = [IntPtr]::Zero
  $script:bestScore = -1
  $script:imagePathCache = @{}

  $callback = {
    param([IntPtr]$hWnd, [IntPtr]$lParam)

    $classBuffer = New-Object System.Text.StringBuilder 256
    [void][DshWindowNative]::GetClassNameW($hWnd, $classBuffer, 256)
    if ($classBuffer.ToString() -ne 'Chrome_WidgetWin_1') { return $true }

    [uint32]$processId = 0
    [void][DshWindowNative]::GetWindowThreadProcessId($hWnd, [ref]$processId)
    if ($processId -eq 0) { return $true }

    $rect = New-Object DshWindowNative+RECT
    if (-not [DshWindowNative]::GetWindowRect($hWnd, [ref]$rect)) { return $true }
    $width = $rect.Right - $rect.Left
    $height = $rect.Bottom - $rect.Top
    $area = [int64]$width * [int64]$height
    if ($area -le 0) { return $true }

    $titleBuffer = New-Object System.Text.StringBuilder 512
    [void][DshWindowNative]::GetWindowTextW($hWnd, $titleBuffer, 512)
    $title = $titleBuffer.ToString()
    $titled = $title.IndexOf($TitleHint, [System.StringComparison]::OrdinalIgnoreCase) -ge 0

    # THE WINDOW OF THE SHELL THAT STARTED US. The process id is exact, so it
    # wins over every other candidate - but the biggest window of that process
    # wins over the smaller ones (the welcome and the update dialog).
    if ($ParentPid -gt 0 -and $processId -eq $ParentPid) {
      $score = [int64]10000000000000
      if ($titled) { $score += [int64]1000000000 }
      $score += $area
      if ($score -gt $script:bestScore) {
        $script:bestScore = $score
        $script:bestHandle = $hWnd
      }
      return $true
    }

    # Before the saved bounds are applied, the main window is still at the
    # shell's creation size, so ignore transient narrow windows such as the
    # welcome or the update dialog, which share the application process.
    if ($RequireLarge -and ($width -lt 900 -or $height -lt 500)) { return $true }

    $imagePath = Get-WindowImagePath -processId $processId
    if ([string]::IsNullOrEmpty($imagePath)) { return $true }
    if ([System.IO.Path]::GetFileName($imagePath) -ne $ExeName) { return $true }

    if ($titled) {
      $score = [int64]1000000000000 + $area
    } elseif ($area -ge 200000) {
      $score = $area
    } else {
      $score = -1
    }

    if ($score -gt $script:bestScore) {
      $script:bestScore = $score
      $script:bestHandle = $hWnd
    }
    return $true
  }

  [void][DshWindowNative]::EnumWindows([DshWindowNative+EnumWindowsProc]$callback, [IntPtr]::Zero)
  return $script:bestHandle
}

function Get-Bounds([IntPtr]$handle) {
  $rect = New-Object DshWindowNative+RECT
  if (-not [DshWindowNative]::GetWindowRect($handle, [ref]$rect)) { return $null }
  return [pscustomobject]@{
    x      = [int]$rect.Left
    y      = [int]$rect.Top
    width  = [int]($rect.Right - $rect.Left)
    height = [int]($rect.Bottom - $rect.Top)
  }
}

function Get-WindowDpi([IntPtr]$handle) {
  try {
    $dpi = [DshWindowNative]::GetDpiForWindow($handle)
    if ($dpi -ge 96) { return [int]$dpi }
  } catch { }
  return 96
}

function Restore-Bounds([IntPtr]$handle, $state) {
  $x = [int]$state.rect.x
  $y = [int]$state.rect.y
  $width = [int]$state.rect.width
  $height = [int]$state.rect.height

  if ($width -lt 520) { $width = 520 }
  if ($height -lt 600) { $height = 600 }

  $virtualX = [DshWindowNative]::GetSystemMetrics($SM_XVIRTUALSCREEN)
  $virtualY = [DshWindowNative]::GetSystemMetrics($SM_YVIRTUALSCREEN)
  $virtualWidth = [DshWindowNative]::GetSystemMetrics($SM_CXVIRTUALSCREEN)
  $virtualHeight = [DshWindowNative]::GetSystemMetrics($SM_CYVIRTUALSCREEN)

  if ($virtualWidth -gt 0 -and $width -gt $virtualWidth) { $width = $virtualWidth }
  if ($virtualHeight -gt 0 -and $height -gt $virtualHeight) { $height = $virtualHeight }

  if ($virtualWidth -gt 0 -and $virtualHeight -gt 0) {
    if ($x -lt $virtualX) { $x = $virtualX }
    if ($y -lt $virtualY) { $y = $virtualY }
    if ($x + $width -gt $virtualX + $virtualWidth) { $x = $virtualX + $virtualWidth - $width }
    if ($y + $height -gt $virtualY + $virtualHeight) { $y = $virtualY + $virtualHeight - $height }
  }

  $flags = [uint32]($SWP_NOZORDER -bor $SWP_NOACTIVATE -bor $SWP_NOOWNERZORDER)
  [void][DshWindowNative]::SetWindowPos($handle, [IntPtr]::Zero, $x, $y, $width, $height, $flags)
}

function Write-State($state) {
  $directory = [System.IO.Path]::GetDirectoryName($StateFile)
  if (-not [string]::IsNullOrEmpty($directory) -and -not (Test-Path -LiteralPath $directory)) {
    [void][System.IO.Directory]::CreateDirectory($directory)
  }
  $state.savedAt = (Get-Date).ToUniversalTime().ToString('o')
  $json = $state | ConvertTo-Json -Depth 6 -Compress
  # The temporary name carries the process id: after a host restart the old
  # helper is still winding down, and two helpers must never write the same
  # temporary file.
  $temporary = "$StateFile.tmp.$PID"
  [System.IO.File]::WriteAllText($temporary, $json, (New-Object System.Text.UTF8Encoding($false)))
  [System.IO.File]::Copy($temporary, $StateFile, $true)
  Remove-Item -LiteralPath $temporary -Force -ErrorAction SilentlyContinue
}

# TAKE THE PENDING MARKER BACK WHEN THE ONE-SHOT RESTORE DOES NOT FINISH.
#
# The marker is written as "pending" before this script even starts, so a hot
# reload's apply cannot start a second, geometry-applying helper in the gap.
# If this restore fails or times out, that pending marker must not survive:
# apply would trust it and the window would stay at its default size.
function Remove-RestoreMarker {
  if ($RestoreMarker -eq '') { return }
  try {
    if (Test-Path -LiteralPath $RestoreMarker) {
      Remove-Item -LiteralPath $RestoreMarker -Force -ErrorAction SilentlyContinue
    }
  } catch { }
}

function Save-Bounds([IntPtr]$handle, $state) {
  $bounds = Get-Bounds -handle $handle
  if ($null -eq $bounds) { return }
  if ($bounds.width -lt 200 -or $bounds.height -lt 200) { return }

  $zoomed = [DshWindowNative]::IsZoomed($handle)
  if (-not $zoomed) {
    $state.rect = $bounds
    $state.dpi = Get-WindowDpi -handle $handle
  }
  $state.maximized = [bool]$zoomed

  $rectSignature = ''
  if ($null -ne $state.rect) {
    $rectSignature = "$($state.rect.x),$($state.rect.y),$($state.rect.width),$($state.rect.height)"
  }
  $signature = "$rectSignature,$($state.maximized),$($state.dpi)"
  if ($signature -eq $script:lastSignature) { return }
  $script:lastSignature = $signature
  Write-State $state
}

$state = $null
if (Test-Path -LiteralPath $StateFile) {
  try {
    $state = Get-Content -LiteralPath $StateFile -Raw | ConvertFrom-Json
  } catch {
    $state = $null
  }
}
# A state file WITHOUT a rectangle is still worth keeping: it is the state of a
# window that was never seen in its normal size (a user who always runs the
# app maximized), and the maximized flag has to survive until the next launch.
# Only a file that could not be read at all is replaced.
if ($null -eq $state) {
  $state = [pscustomobject]@{ rect = $null; maximized = $false; dpi = 96; savedAt = $null }
}

# A LONG-LIVED HELPER THAT FOLLOWS AN EARLY RESTORE does not apply again:
# $applied starts true, so the loop goes straight to watching and saving.
$applied = [bool]$SkipRestore
$maximizePending = $false
$missingTicks = 0
$gaveUp = $false
$restoreWaits = 0
$targetHandle = [IntPtr]::Zero

while ($true) {
  # THE HOST IS GONE: the window went with it. Nothing left to watch.
  if (-not (Test-HostAlive $HostPid)) { break }

  if ($targetHandle -eq [IntPtr]::Zero -or -not [DshWindowNative]::IsWindow($targetHandle)) {
    $targetHandle = Find-MainWindow -RequireLarge:(-not $applied)
  }

  $handle = $targetHandle
  if ($handle -eq [IntPtr]::Zero) {
    $missingTicks = $missingTicks + 1
    # The window is created a moment after the host starts, so a missing
    # window is normal for a while. The limit is the one the plugin decided;
    # past it there is nothing left to watch, and that is a degradation.
    if ($missingTicks -ge $MissLimit) { $gaveUp = $true; break }
    Start-Sleep -Milliseconds $IntervalMs
    continue
  }

  $missingTicks = 0

  if (-not $applied) {
    $applied = $true
    if ($null -ne $state.rect) {
      Restore-Bounds -handle $handle -state $state
    }
    # The maximized state is restored on its own: a window the user always
    # keeps maximized has no normal rectangle to restore, and it still has to
    # come back maximized.
    if ([bool]$state.maximized) { $maximizePending = $true }
    Start-Sleep -Milliseconds 250
    continue
  }

  if ($maximizePending -and [DshWindowNative]::IsWindowVisible($handle)) {
    if (-not [DshWindowNative]::IsZoomed($handle)) {
      [void][DshWindowNative]::ShowWindow($handle, $SW_MAXIMIZE)
    }
    $maximizePending = $false
  }

  # THE ONE-SHOT EARLY RESTORE ends here: the geometry was applied (and the
  # maximized state applied, or there was none to apply). It leaves a marker
  # and exits without ever writing the state file - saving belongs to the
  # long-lived helper.
  if ($RestoreOnly) {
    # The window may need a moment to become visible before it can be
    # maximized; wait a bounded number of rounds for that.
    if ($maximizePending) {
      $restoreWaits = $restoreWaits + 1
      if ($restoreWaits -lt 20) {
        Start-Sleep -Milliseconds $IntervalMs
        continue
      }
      # THE MAXIMIZED STATE WAS NOT APPLIED. Take the pending marker back so
      # the long-lived helper replays the geometry (a rectangle replay is
      # cheap) and tries the maximize again. Leaving it would tell that helper
      # "already restored" and the window would stay at the default size.
      Remove-RestoreMarker
      exit 0
    }
    if ($RestoreMarker -ne '') {
      try {
        $marker = [pscustomobject]@{
          pid   = $HostPid
          at    = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
          state = 'done'
        }
        [System.IO.File]::WriteAllText($RestoreMarker, ($marker | ConvertTo-Json -Compress), (New-Object System.Text.UTF8Encoding($false)))
      } catch { }
    }
    exit 0
  }

  if (-not [DshWindowNative]::IsIconic($handle)) {
    Save-Bounds -handle $handle -state $state
  }

  Start-Sleep -Milliseconds $IntervalMs
}

# GIVING UP IS REPORTED, AND IT HAS A CODE OF ITS OWN.
#
# A helper that could not find the window is not a normal end, so it exits
# with its own code; the plugin turns a non-zero code into a warning that
# carries the number. The host being gone ends the loop above WITHOUT a code
# (exit 0) - that is the normal end, not a failure.
# LEAVING THE LOOP WITHOUT A DONE MARKER IS A FAILURE (the host is gone or the
# window was never found): take the pending marker back so the next apply
# replays the geometry instead of trusting a restore that never happened.
if ($RestoreOnly) { Remove-RestoreMarker }
if ($gaveUp) { exit ${HELPER_GAVE_UP_EXIT_CODE} }
`

/**
 * @param {unknown} value
 * @returns {number|null} the value as an integer, or null when it is not one.
 */
function toInteger(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.round(value)
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return Math.round(parsed)
  }
  return null
}

/**
 * @param {unknown} value
 * @returns {string} the trimmed string, or an empty string.
 */
function toText(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * The rectangle of the window, or null when it is not a usable one.
 *
 * A rectangle smaller than the shell's own minimum is refused: restoring it
 * would produce a window the user cannot work in.
 *
 * @param {unknown} raw
 * @returns {{ x: number, y: number, width: number, height: number }|null}
 */
export function normalizeRect(raw) {
  if (!raw || typeof raw !== 'object') return null
  const x = toInteger(raw.x)
  const y = toInteger(raw.y)
  const width = toInteger(raw.width)
  const height = toInteger(raw.height)
  if (x === null || y === null || width === null || height === null) return null
  if (width < MIN_WIDTH || height < MIN_HEIGHT) return null
  if (width > 100000 || height > 100000) return null
  if (x < -100000 || y < -100000 || x > 100000 || y > 100000) return null
  return { x, y, width, height }
}

/**
 * The remembered window state, in the shape the plugin stores it.
 *
 * @param {unknown} raw
 * @returns {{ rect: object|null, maximized: boolean, dpi: number, savedAt: string|null }|null}
 */
export function normalizeWindowState(raw) {
  if (!raw || typeof raw !== 'object') return null
  const rect = normalizeRect(raw.rect)
  const maximized = raw.maximized === true
  const dpi = toInteger(raw.dpi)
  const savedAt = toText(raw.savedAt)
  // Nothing to restore: no rectangle and no maximized state.
  if (rect === null && !maximized) return null
  return {
    rect,
    maximized,
    dpi: dpi !== null && dpi >= 48 && dpi <= 480 ? dpi : 96,
    savedAt: savedAt === '' ? null : savedAt,
  }
}

/**
 * Read a remembered window state out of its JSON.
 *
 * A file that is not JSON, or that holds nonsense, is treated as "nothing
 * remembered" — never as an error.
 *
 * @param {unknown} text
 * @returns {{ rect: object|null, maximized: boolean, dpi: number, savedAt: string|null }|null}
 */
export function parseWindowState(text) {
  if (typeof text !== 'string' || text.trim() === '') return null
  let raw = null
  try {
    raw = JSON.parse(text)
  } catch {
    return null
  }
  return normalizeWindowState(raw)
}

/**
 * Where the geometry is kept.
 *
 * @param {string} stateDir
 * @returns {string|null} the file, or null when there is no state directory.
 */
export function windowStatePath(stateDir) {
  const dir = toText(stateDir)
  if (dir === '') return null
  return path.join(dir, WINDOW_STATE_FILE)
}

/**
 * Where the helper script is kept.
 *
 * @param {string} stateDir
 * @returns {string|null} the file, or null when there is no state directory.
 */
export function windowHelperPath(stateDir) {
  const dir = toText(stateDir)
  if (dir === '') return null
  return path.join(dir, WINDOW_HELPER_FILE)
}

/**
 * The geometry the previous run left behind.
 *
 * @param {string} stateDir
 * @param {{ fs?: object }} [options]
 * @returns {{ rect: object|null, maximized: boolean, dpi: number, savedAt: string|null }|null}
 */
export function readWindowState(stateDir, options = {}) {
  const file = windowStatePath(stateDir)
  if (file === null) return null
  const fsImpl = options.fs ?? fs
  let text = ''
  try {
    text = String(fsImpl.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
  return parseWindowState(text)
}

/**
 * Where the plugin keeps its window files when no `stateFile` is configured.
 *
 * The same rule the plugin itself uses: `$DSH_HOME` (or `~/.dsh`) plus
 * `storages/dsh-autorestart`. Only the early restore needs it: it runs before
 * `apply`, so it cannot ask the runtime.
 *
 * @param {{ env?: object, homedir?: () => string }} [options]
 * @returns {string}
 */
export function defaultWindowStateDir(options = {}) {
  return path.join(resolveHarnessHome(options), 'storages', 'dsh-autorestart')
}

/**
 * Where the early-restore marker lives.
 *
 * @param {string} stateDir
 * @returns {string|null}
 */
export function restoreMarkerPath(stateDir) {
  const dir = toText(stateDir)
  if (dir === '') return null
  return path.join(dir, RESTORE_MARKER_FILE)
}

/**
 * Read the marker the early restore left behind.
 *
 * `state` is `pending` while the one-shot helper is still working and `done`
 * once the geometry is really applied. A marker written before this field
 * existed counts as `done`.
 *
 * @param {string} stateDir
 * @param {{ fs?: object }} [options]
 * @returns {{ pid: number, at: number, state: string, file: string }|null}
 */
export function readRestoreMarker(stateDir, options = {}) {
  const file = restoreMarkerPath(stateDir)
  if (file === null) return null
  const fsImpl = options.fs ?? fs
  let text = ''
  try {
    text = String(fsImpl.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
  let parsed = null
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object') return null
  const pid = toInteger(parsed.pid)
  const at = Number(parsed.at)
  if (pid === null || !Number.isFinite(at)) return null
  const state = parsed.state === 'pending' ? 'pending' : 'done'
  return { pid, at, state, file }
}

/**
 * Write the marker (a `pending` one at the import, a `done` one from the
 * helper). Best effort: a marker that cannot be written is not an error.
 *
 * @param {string} stateDir
 * @param {{ pid?: number, at?: number, state?: string }} [entry]
 * @param {{ fs?: object }} [options]
 * @returns {boolean} whether it was written.
 */
export function writeRestoreMarker(stateDir, entry = {}, options = {}) {
  const file = restoreMarkerPath(stateDir)
  if (file === null) return false
  const fsImpl = options.fs ?? fs
  const pid = toInteger(entry.pid) ?? process.pid
  const at = Number.isFinite(entry.at) ? entry.at : Date.now()
  const state = entry.state === 'pending' ? 'pending' : 'done'
  try {
    fsImpl.writeFileSync(file, JSON.stringify({ pid, at, state }), 'utf8')
    return true
  } catch {
    return false
  }
}

/**
 * Take the marker back. Used when a one-shot restore fails or times out, so a
 * later `apply` (or a later boot) does not trust a restore that never finished.
 *
 * @param {string} stateDir
 * @param {{ fs?: object }} [options]
 * @returns {boolean} whether it was removed.
 */
export function removeRestoreMarker(stateDir, options = {}) {
  const file = restoreMarkerPath(stateDir)
  if (file === null) return false
  const fsImpl = options.fs ?? fs
  try {
    fsImpl.unlinkSync(file)
    return true
  } catch {
    return false
  }
}

/**
 * Does this marker say "this boot has already started the restore"?
 *
 * The marker must belong to this host, be written during this boot (it cannot
 * predate the process — a recycled pid must not suppress the restore) and be
 * young enough: a `done` marker for the whole run, a `pending` one only while
 * the one-shot helper can still be working.
 *
 * @param {{ pid: number, at: number, state: string }|null} marker
 * @param {{ hostPid?: number, now?: number, hostStart?: number }} [options]
 * @returns {boolean}
 */
export function markerAnnouncesRestore(marker, options = {}) {
  if (marker === null) return false
  const now = Number.isFinite(options.now) ? options.now : Date.now()
  const hostStart = Number.isFinite(options.hostStart)
    ? options.hostStart
    : now - Math.floor(process.uptime() * 1000)
  const hostPid = toInteger(options.hostPid)
  if (hostPid !== null && marker.pid !== hostPid) return false
  const age = now - marker.at
  if (!(age >= 0)) return false
  if (!(marker.at >= hostStart - 5000)) return false
  if (marker.state === 'pending') return age <= RESTORE_PENDING_MAX_AGE_MS
  return age <= RESTORE_MARKER_MAX_AGE_MS
}

/**
 * Where the harness home is.
 *
 * The same rule the runtime uses: `$DSH_HOME` when it is set, `~/.dsh`
 * otherwise. The old plugin kept its file there.
 *
 * @param {{ env?: object, homedir?: () => string }} [options]
 * @returns {string} the harness home.
 */
export function resolveHarnessHome(options = {}) {
  const env = options.env ?? process.env
  const configured = toText(env.DSH_HOME)
  if (configured !== '') return configured
  const home = typeof options.homedir === 'function' ? options.homedir() : os.homedir()
  return path.join(String(home), '.dsh')
}

/**
 * Take the geometry of the standalone plugin over.
 *
 * It runs ONCE: only when the plugin's own file is not there yet and the old
 * one is. The old file is read, mapped into this plugin's format and written
 * into the plugin's state directory; then the old file is RENAMED (never
 * deleted — the user may want it back), which is also what keeps a second
 * start from migrating it again.
 *
 * The maximized state travels on its own: a window the user only ever saw
 * maximized has no rectangle, and that must not cost the user the maximized
 * state on the next launch.
 *
 * @param {{ stateDir?: string, harnessHome?: string, env?: object, fs?: object, now?: number }} [options]
 * @returns {{
 *   migrated: boolean,
 *   reason: string,
 *   from: string|null,
 *   to: string|null,
 *   renamedTo: string|null,
 * }}
 */
export function migrateLegacyWindowState(options = {}) {
  const fsImpl = options.fs ?? fs
  const env = options.env ?? process.env
  const stateDir = toText(options.stateDir)
  if (stateDir === '') {
    return { migrated: false, reason: 'no-state-dir', from: null, to: null, renamedTo: null }
  }
  const target = windowStatePath(stateDir)

  // THE TEST GUARD (the same convention as index.js uses for the state file).
  //
  // Without an explicit harness home the takeover would land in
  // `$DSH_HOME` or `~/.dsh` — the user's OWN home. A test run would then rename
  // or overwrite the window the user has, which is a real loss and not a test
  // detail. So a test run may only take over a home it names itself.
  //
  // THE TEST MARKER IS READ FROM `process.env` AS WELL, NOT ONLY FROM THE
  // `env` THE CALLER PASSED. A caller that passes `env` (to simulate
  // `$DSH_HOME`, say) used to slip past a guard that only looked at that
  // object; the home then fell back to the real one. What decides is whether
  // THIS PROCESS is a test run, not what the caller passed in.
  const injectedHome = toText(options.harnessHome) !== ''
  const underTest = Boolean(process.env.NODE_TEST_CONTEXT) || Boolean(env.NODE_TEST_CONTEXT)
  if (!injectedHome && underTest) {
    return { migrated: false, reason: 'under-test', from: null, to: target, renamedTo: null }
  }

  // The file of THIS plugin is the one that counts: it is never overwritten.
  try {
    if (fsImpl.existsSync(target) === true) {
      return { migrated: false, reason: 'own-file-exists', from: null, to: target, renamedTo: null }
    }
  } catch {
    // A disk that cannot answer is treated as "the file is not there".
  }

  const home = injectedHome ? toText(options.harnessHome) : resolveHarnessHome(options)
  const legacy = path.join(home, LEGACY_STATE_FILE)
  const renamedTo = legacy + LEGACY_MIGRATED_SUFFIX

  // WHERE THE OLD FILE MAY BE.
  //
  // It is normally `desktop-window-state.json` in the harness home. But it may
  // already carry the `.migrated` name: whoever retired the old plugin put it
  // aside under that name, and the geometry is still in it. Both names are
  // read, so the takeover does not depend on who renamed it.
  let text = ''
  let source = null
  for (const candidate of [legacy, renamedTo]) {
    try {
      text = String(fsImpl.readFileSync(candidate, 'utf8'))
      source = candidate
      break
    } catch {
      // Not there: try the next name.
    }
  }
  if (source === null) {
    return { migrated: false, reason: 'no-legacy-file', from: legacy, to: target, renamedTo: null }
  }

  const parsed = parseWindowState(text)
  if (parsed === null) {
    return { migrated: false, reason: 'legacy-unreadable', from: source, to: target, renamedTo: null }
  }

  const now = Number.isFinite(options.now) ? options.now : Date.now()
  const state = {
    rect: parsed.rect,
    maximized: parsed.maximized,
    dpi: parsed.dpi,
    // The geometry was measured when the old plugin wrote it: that moment is
    // the truthful one, so it travels with the geometry.
    savedAt: parsed.savedAt ?? new Date(now).toISOString(),
  }
  try {
    fsImpl.mkdirSync(stateDir, { recursive: true })
    fsImpl.writeFileSync(target, JSON.stringify(state), 'utf8')
  } catch (error) {
    return {
      migrated: false,
      reason: 'write-failed',
      from: source,
      to: target,
      renamedTo: null,
      error: String(error),
    }
  }

  // THE OLD FILE STAYS ON DISK, under a name that says it was taken over.
  //
  // It is never overwritten: when a file already carries the `.migrated` name,
  // the old one goes beside it with a timestamp, so BOTH are kept. The user's
  // window record must never be lost to a takeover.
  let renamed = false
  let target_name = renamedTo
  if (source !== renamedTo) {
    try {
      if (fsImpl.existsSync(renamedTo) === true) {
        target_name = `${renamedTo}.${timestampSuffix(options.now)}`
      }
      fsImpl.renameSync(source, target_name)
      renamed = true
    } catch {
      // A file that cannot be renamed is not a reason to lose the geometry: the
      // plugin's own file is there now, so the next start skips the migration.
      target_name = null
    }
  }

  return {
    migrated: true,
    reason: 'migrated',
    from: source,
    to: target,
    renamedTo: target_name,
  }
}

/**
 * The stamp that keeps two files with the same name apart.
 *
 * @param {number} [now] - the moment in milliseconds.
 * @returns {string} something like `20261209-121314`.
 */
export function timestampSuffix(now = Date.now()) {
  const at = new Date(Number.isFinite(now) ? now : Date.now())
  const pad = (value) => String(value).padStart(2, '0')
  return [
    at.getUTCFullYear(),
    pad(at.getUTCMonth() + 1),
    pad(at.getUTCDate()),
    '-',
    pad(at.getUTCHours()),
    pad(at.getUTCMinutes()),
    pad(at.getUTCSeconds()),
  ].join('')
}

/**
 * Should the helper keep looking for the window?
 *
 * The window is created a moment after the host starts, so a missing window
 * is normal for a while. The helper keeps looking until it missed the window
 * `limit` times in a row; after that there is nothing left to watch.
 *
 * @param {{ misses?: number, limit?: number }} [options]
 * @returns {{ keepLooking: boolean, misses: number, limit: number }}
 */
export function decideWindowSearch(options = {}) {
  const rawMisses = Number.isFinite(options.misses) ? Math.trunc(options.misses) : 0
  const misses = rawMisses > 0 ? rawMisses : 0
  const rawLimit = Number.isFinite(options.limit) ? Math.trunc(options.limit) : DEFAULT_MISS_LIMIT
  const limit = rawLimit > 0 ? rawLimit : DEFAULT_MISS_LIMIT
  return { keepLooking: misses < limit, misses, limit }
}

/**
 * What has to be said when the helper is gone.
 *
 * A helper that ends with an exit code of its own is a helper that failed;
 * that is worth a warning. A helper that ends because the plugin stopped it,
 * or that ends cleanly, is nothing to report.
 *
 * @param {{ code?: number|null, signal?: string|null, stderr?: string, stopping?: boolean }} [options]
 * @returns {{ level: string, message: string }|null}
 */
export function describeHelperExit(options = {}) {
  if (options.stopping === true) return null
  const code = options.code === undefined || options.code === null ? null : options.code
  if (code === 0) return null
  const signal = options.signal === undefined || options.signal === null ? null : options.signal
  const detail = toText(options.stderr) === '' ? 'no diagnostic output' : toText(options.stderr)
  return {
    level: 'warn',
    message: `the window helper exited (code ${String(code)}, signal ${String(signal)}): ${detail}`,
  }
}

/**
 * Is that process still there?
 *
 * @param {number} pid
 * @returns {boolean}
 */
export function isProcessAlive(pid) {
  const value = Number.isSafeInteger(pid) ? pid : Number(pid)
  if (!Number.isFinite(value) || value <= 0) return false
  try {
    process.kill(value, 0)
    return true
  } catch (error) {
    // EPERM: the process is there, this process may just not signal it.
    return error?.code === 'EPERM'
  }
}

/**
 * Is the host that started this helper gone?
 *
 * The helper watches a window that belongs to the host. When the host is
 * gone, the window is gone with it, and the helper has nothing left to do.
 *
 * @param {{ hostPid?: number, isAlive?: (pid: number) => boolean }} [options]
 * @returns {boolean}
 */
export function hostIsGone(options = {}) {
  const hostPid = toInteger(options.hostPid) ?? 0
  if (hostPid <= 0) return false
  const alive = typeof options.isAlive === 'function' ? options.isAlive : isProcessAlive
  try {
    return alive(hostPid) !== true
  } catch {
    // A probe that cannot answer is not a reason to stop watching.
    return false
  }
}

/**
 * Is this host the desktop client?
 *
 * The signal is the IPC channel the desktop shell gives the Host it starts
 * (`process.send`). A hosted `dsh web` has no such channel: the desktop app's
 * own CLI and `dsh web` both start the Host inside the same process, so there
 * is no channel to give it and the answer is false. Nothing here is guessed
 * from a port, an environment variable or a file name.
 *
 * @param {{ platform?: string, hasIpcChannel?: boolean }} [options]
 * @returns {{ supported: boolean, reason: string, platform: string, hasIpcChannel: boolean }}
 */
export function detectWindowStateSupport(options = {}) {
  const platform = toText(options.platform) || process.platform
  const hasIpcChannel = options.hasIpcChannel === undefined
    ? typeof process.send === 'function'
    : options.hasIpcChannel === true
  if (platform !== 'win32') {
    return { supported: false, reason: 'not-windows', platform, hasIpcChannel }
  }
  if (!hasIpcChannel) {
    return { supported: false, reason: 'not-desktop-client', platform, hasIpcChannel }
  }
  return { supported: true, reason: 'desktop-client', platform, hasIpcChannel }
}

/**
 * Locate Windows PowerShell 5.1, so the helper does not depend on `PATH`.
 *
 * @param {{ env?: object, exists?: (file: string) => boolean }} [options]
 * @returns {string} the absolute executable, or the bare command name.
 */
export function resolvePowerShell(options = {}) {
  const env = options.env ?? process.env
  const exists = typeof options.exists === 'function'
    ? options.exists
    : (file) => {
      try {
        return fs.existsSync(file)
      } catch {
        return false
      }
    }
  const systemRoot = toText(env.SystemRoot) === '' ? 'C:\\Windows' : toText(env.SystemRoot)
  const candidate = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  try {
    if (exists(candidate) === true) return candidate
  } catch {
    // Fall through to the bare command name.
  }
  return 'powershell.exe'
}

/**
 * Write the helper script into the state directory, when it is missing or
 * outdated.
 *
 * @param {string} stateDir
 * @param {{ fs?: object, source?: string }} [options]
 * @returns {string|null} the file, or null when there is no state directory.
 */
export function materializeHelper(stateDir, options = {}) {
  const file = windowHelperPath(stateDir)
  if (file === null) return null
  const fsImpl = options.fs ?? fs
  const source = typeof options.source === 'string' ? options.source : HELPER_SCRIPT
  try {
    if (String(fsImpl.readFileSync(file, 'utf8')) === source) return file
  } catch {
    // Not there yet, or unreadable: write it.
  }
  fsImpl.mkdirSync(stateDir, { recursive: true })
  fsImpl.writeFileSync(file, source, 'utf8')
  return file
}

/**
 * Start remembering the window.
 *
 * NOTHING HERE MAY THROW: a plugin that cannot remember the window still has
 * to load, and a machine that cannot run the helper is a normal machine.
 * Every failure is reported and answered with "not started".
 *
 * @param {object} ctx - the plugin's Cordis context (used for the disposer).
 * @param {{
 *   stateDir?: string,
 *   platform?: string,
 *   hasIpcChannel?: boolean,
 *   parentPid?: number,
 *   hostPid?: number,
 *   intervalMs?: number,
 *   exeName?: string,
 *   titleHint?: string,
 *   missLimit?: number,
 *   harnessHome?: string,
 *   env?: object,
 *   now?: number,
 *   isAlive?: (pid: number) => boolean,
 *   log?: { info?: Function, warn?: Function },
 *   spawn?: Function,
 *   fs?: object,
 * }} [options]
 * @returns {{
 *   started: boolean,
 *   reason: string,
 *   stateFile: string|null,
 *   helperFile: string|null,
 *   platform: string,
 *   hasIpcChannel: boolean,
 * }}
 */
export function startWindowState(ctx, options = {}) {
  const log = options.log ?? {}
  const say = (level, message) => {
    try {
      if (typeof log[level] === 'function') log[level](message)
    } catch {
      // Logging is best effort; it must never break the plugin.
    }
  }

  const support = detectWindowStateSupport({
    platform: options.platform,
    hasIpcChannel: options.hasIpcChannel,
  })
  const base = {
    started: false,
    reason: support.reason,
    stateFile: null,
    helperFile: null,
    platform: support.platform,
    hasIpcChannel: support.hasIpcChannel,
  }
  if (!support.supported) {
    say('info', `the window geometry is not remembered here (${support.reason})`)
    return base
  }

  const stateDir = toText(options.stateDir)
  if (stateDir === '') {
    say('warn', 'the window geometry is not remembered: the plugin has no state directory')
    return { ...base, reason: 'no-state-dir' }
  }

  const fsImpl = options.fs ?? fs
  let helperFile = null
  try {
    helperFile = materializeHelper(stateDir, { fs: fsImpl })
  } catch (error) {
    say('warn', 'the window helper could not be written: ' + String(error))
    return { ...base, reason: 'helper-not-written' }
  }
  const stateFile = windowStatePath(stateDir)

  // THE GEOMETRY OF THE STANDALONE PLUGIN (taken over once).
  //
  // The user had a window size before this plugin existed, and it is kept in
  // the harness home. It is read once, when this plugin has no file of its
  // own yet, and the old file is renamed rather than deleted.
  let migration = null
  try {
    migration = migrateLegacyWindowState({
      stateDir,
      harnessHome: options.harnessHome,
      env: options.env,
      fs: fsImpl,
      now: options.now,
    })
    if (migration.migrated) {
      say('info', `the window geometry of the old plugin was taken over (${migration.from} → ${migration.to})`)
    }
  } catch (error) {
    say('warn', 'the window geometry of the old plugin could not be taken over: ' + String(error))
  }

  const interval = toInteger(options.intervalMs)
  const intervalMs = interval !== null && interval >= MIN_INTERVAL_MS ? interval : DEFAULT_INTERVAL_MS
  const exeName = toText(options.exeName) === '' ? DEFAULT_EXE_NAME : toText(options.exeName)
  const titleHint = toText(options.titleHint) === '' ? DEFAULT_TITLE_HINT : toText(options.titleHint)
  const parentPid = toInteger(options.parentPid) ?? 0
  const hostPid = toInteger(options.hostPid) ?? 0
  const missLimit = toInteger(options.missLimit) !== null && (toInteger(options.missLimit) ?? 0) > 0
    ? toInteger(options.missLimit)
    : DEFAULT_MISS_LIMIT

  // DID THE ONE-SHOT EARLY RESTORE ALREADY PUT THE WINDOW BACK THIS BOOT?
  //
  // It runs when this module is imported. On a cold start `apply` is ~40 s
  // later, so a `done` marker is what it usually sees; on a HOT RELOAD `apply`
  // runs milliseconds after the import, i.e. while the one-shot helper is
  // still compiling. That is why the import writes a `pending` marker FIRST:
  // `apply` accepts "the restore was started" as well ("already applied" would
  // be too late and the geometry would be applied twice). A `pending` marker
  // only counts for a short while, so one that died without cleaning up does
  // not suppress the restore.
  //
  // THE MARKER IS READ FROM THE CONFIGURED stateDir. The one-shot restore
  // always writes it into the DEFAULT directory, so with a custom `stateFile`
  // this check finds nothing and the helper applies the configured geometry
  // (a second time). That is the accepted tradeoff: before `apply` runs the
  // plugin cannot know the configured directory, so the early geometry comes
  // from the default one.
  const restored = readRestoreMarker(stateDir, { fs: fsImpl })
  const now = Number.isFinite(options.now) ? options.now : Date.now()
  const hostStart = now - Math.floor(process.uptime() * 1000)
  const restoredEarly = markerAnnouncesRestore(restored, { hostPid, now, hostStart })

  // A host that is already gone has no window to watch.
  if (hostIsGone({ hostPid, isAlive: options.isAlive })) {
    say('info', 'the window geometry is not remembered: the host that owns the window is gone')
    return { ...base, reason: 'host-gone', helperFile, stateFile }
  }

  const args = [
    '-NoLogo',
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-WindowStyle',
    'Hidden',
    '-File',
    helperFile,
    '-StateFile',
    stateFile,
    '-IntervalMs',
    String(intervalMs),
    '-ExeName',
    exeName,
    '-TitleHint',
    titleHint,
    '-MissLimit',
    String(missLimit),
  ]
  if (parentPid > 0) args.push('-ParentPid', String(parentPid))
  if (hostPid > 0) args.push('-HostPid', String(hostPid))
  if (restoredEarly) args.push('-SkipRestore')

  const spawnFn = typeof options.spawn === 'function' ? options.spawn : spawn
  let child = null
  try {
    child = spawnFn(resolvePowerShell(options), args, {
      cwd: stateDir,
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe'],
    })
  } catch (error) {
    say('warn', 'the window helper could not be started: ' + String(error))
    return { ...base, reason: 'helper-not-started', helperFile, stateFile }
  }

  // The helper talks on stderr; the tail is kept so a failure can be said.
  let stderrTail = ''
  let stopping = false
  try {
    if (child?.stderr && typeof child.stderr.setEncoding === 'function') {
      child.stderr.setEncoding('utf8')
    }
    if (child?.stderr && typeof child.stderr.on === 'function') {
      child.stderr.on('data', (chunk) => {
        stderrTail = (stderrTail + String(chunk)).slice(-2000)
      })
    }
    if (child && typeof child.on === 'function') {
      child.on('error', (error) => {
        say('warn', 'the window helper failed to start: ' + String(error?.message ?? error))
      })
      child.on('exit', (code, signal) => {
        const described = describeHelperExit({ code, signal, stderr: stderrTail, stopping })
        if (described === null) return
        say(described.level, described.message)
      })
    }
  } catch {
    // The child is running; not being able to watch it is not a failure.
  }

  try {
    if (ctx && typeof ctx.effect === 'function') {
      ctx.effect(() => () => {
        stopping = true
        try {
          child?.kill?.()
        } catch {
          // The helper may already have exited with the window.
        }
      }, 'dsh-autorestart: window geometry')
    }
  } catch (error) {
    say('warn', 'the window helper could not be registered for cleanup: ' + String(error))
  }

  const remembered = readWindowState(stateDir, { fs: fsImpl })
  const description = remembered?.rect
    ? `${remembered.rect.width}x${remembered.rect.height} at ${remembered.rect.x},${remembered.rect.y}`
    : 'nothing remembered yet'
  say('info', `the window geometry is remembered (${description}; state: ${stateFile})`)

  return {
    started: true,
    reason: support.reason,
    stateFile,
    helperFile,
    platform: support.platform,
    hasIpcChannel: support.hasIpcChannel,
    migration,
    restoredEarly,
  }
}

/**
 * THE ONE-SHOT EARLY RESTORE — run when this MODULE is imported, not when the
 * plugin is applied.
 *
 * MEASURED (2026-12-09, real desktop restart): the Host starts at T, the shell
 * shows the window at T+2.6 s, and this plugin's `apply` runs at T+46 s — the
 * Loader imports the plugin module first, and `apply` waits until the injected
 * services (`sessionController`, ...) exist. Starting the helper from `apply`
 * therefore left the window at its default 312,110 1296x828 for ~43 s.
 *
 * The module, however, is imported at the START of the boot (the Loader's
 * `_init` does `await import(...)` and only then hands the plugin to the
 * registry, whose apply is the part that waits). So the same helper is started
 * HERE, in one-shot mode: it finds the window, applies the remembered
 * rectangle and the maximized state, turns the marker (`RESTORE_MARKER_FILE`)
 * into `done` and exits. BEFORE the helper starts, this function writes that
 * marker as `pending`: on a HOT RELOAD `apply` runs milliseconds after the
 * import, before the helper could have finished, and it must already see that
 * the restore was started. The long-lived helper started from `apply` then
 * only watches and saves. A one-shot that fails, times out, or cannot even be
 * started deletes the pending marker again, so `apply` -- or a later boot --
 * replays the geometry instead of trusting a restore that never happened.
 *
 * A NO-OP outside the desktop client (no IPC channel), under a test run, and
 * when nothing is remembered yet. It runs even when the plugin is DISABLED in
 * the config: `apply` is what reads `enabled`, and this runs before it (the
 * long-lived helper still only starts from `apply`). It never throws and never
 * writes the state file.
 *
 * A CUSTOM `stateFile` IS NOT KNOWN HERE: the one-shot restore always uses the
 * DEFAULT state directory, while the long-lived helper uses the configured
 * one. A custom `stateFile` therefore sees the default directory's geometry
 * for the first seconds, and the configured geometry once `apply` runs. The
 * marker lives in the default directory, so the custom-directory helper does
 * not see it and applies the configured geometry again (documented tradeoff).
 *
 * @param {object} [options] - injectable primitives (used by the tests).
 *   `underTest` forces the test guard either way.
 * @returns {{ started: boolean, reason: string, stateDir: string|null, helperFile: string|null, pid?: number|null }}
 */
export function bootstrapEarlyWindowState(options = {}) {
  const base = { started: false, reason: '', stateDir: null, helperFile: null }
  const env = options.env ?? process.env
  // `underTest` is the test seam: a test run may force the guard either way.
  const underTest = options.underTest === undefined
    ? Boolean(process.env.NODE_TEST_CONTEXT) || Boolean(env.NODE_TEST_CONTEXT)
    : options.underTest === true
  if (underTest) return { ...base, reason: 'under-test' }
  const support = detectWindowStateSupport({
    platform: options.platform,
    hasIpcChannel: options.hasIpcChannel,
  })
  if (!support.supported) return { ...base, reason: support.reason }

  let stateDir = toText(options.stateDir)
  if (stateDir === '') {
    try {
      // The one-shot restore cannot know `stateFile` before `apply`. It always
      // reads the DEFAULT state directory; a custom `stateFile` is only known
      // to the long-lived helper started from `apply` (documented tradeoff).
      stateDir = defaultWindowStateDir({ env, homedir: options.homedir })
    } catch {
      return { ...base, reason: 'early-restore-failed' }
    }
  }
  if (stateDir === '') return { ...base, reason: 'no-state-dir' }
  base.stateDir = stateDir
  const hostPid = toInteger(options.hostPid) ?? process.pid
  // A host that is already gone has no window to restore.
  if (hostIsGone({ hostPid, isAlive: options.isAlive })) {
    return { ...base, reason: 'host-gone' }
  }
  const fsImpl = options.fs ?? fs

  // The old plugin's geometry FIRST: the helper reads the state file once, at
  // start, and a first run has no file of its own yet.
  try {
    migrateLegacyWindowState({
      stateDir,
      harnessHome: options.harnessHome,
      env,
      fs: fsImpl,
      now: options.now,
    })
  } catch {
    // A takeover that fails is not a reason to skip the restore.
  }

  const remembered = readWindowState(stateDir, { fs: fsImpl })
  if (remembered === null) return { ...base, reason: 'nothing-remembered' }

  let helperFile = null
  try {
    helperFile = materializeHelper(stateDir, { fs: fsImpl })
  } catch {
    return { ...base, reason: 'helper-not-written' }
  }
  base.helperFile = helperFile

  const stateFile = windowStatePath(stateDir)
  const markerFile = restoreMarkerPath(stateDir)
  const parentPid = toInteger(options.parentPid) ?? process.ppid
  const exeName = toText(options.exeName) === '' ? DEFAULT_EXE_NAME : toText(options.exeName)
  const titleHint = toText(options.titleHint) === '' ? DEFAULT_TITLE_HINT : toText(options.titleHint)
  const args = [
    '-NoLogo',
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-WindowStyle',
    'Hidden',
    '-File',
    helperFile,
    '-StateFile',
    stateFile,
    '-RestoreOnly',
    '-RestoreMarker',
    markerFile,
    '-MissLimit',
    String(EARLY_MISS_LIMIT),
    '-ExeName',
    exeName,
    '-TitleHint',
    titleHint,
  ]
  if (parentPid > 0) args.push('-ParentPid', String(parentPid))
  if (hostPid > 0) args.push('-HostPid', String(hostPid))

  // THE PENDING MARKER GOES FIRST, BEFORE THE HELPER STARTS.
  //
  // On a hot reload `apply` runs milliseconds after this import, i.e. before
  // the one-shot helper has written its `done` marker; it would then start the
  // long-lived helper WITHOUT `-SkipRestore` and the geometry would be applied
  // a second time. Writing `pending` here, synchronously, makes "the restore
  // was STARTED" visible to `apply` immediately. The helper turns it into
  // `done` when the geometry is really applied, and deletes it when it fails
  // or times out (the `Remove-RestoreMarker` branches in its script).
  const markerAt = Number.isFinite(options.now) ? options.now : Date.now()
  const pendingWritten = writeRestoreMarker(
    stateDir,
    { pid: hostPid, at: markerAt, state: 'pending' },
    { fs: fsImpl },
  )

  const spawnFn = typeof options.spawn === 'function' ? options.spawn : spawn
  try {
    const child = spawnFn(resolvePowerShell({ env }), args, {
      cwd: stateDir,
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'ignore'],
    })
    try {
      if (child && typeof child.on === 'function') child.on('error', () => {})
    } catch {
      // Watching a one-shot helper is best effort.
    }
    try {
      if (child && typeof child.unref === 'function') child.unref()
    } catch {
      // Not holding the host open is best effort too.
    }
    return { ...base, started: true, reason: 'early-restore', pid: child?.pid ?? null }
  } catch {
    // The one-shot never ran: take the pending marker back so `apply` replays
    // the geometry instead of trusting a restore that does not exist.
    if (pendingWritten) removeRestoreMarker(stateDir, { fs: fsImpl })
    return { ...base, reason: 'helper-not-started' }
  }
}

/**
 * THE EARLY RESTORE, STARTED BY THE MODULE IMPORT.
 *
 * This is the one side effect at import time in this module, and it is on
 * purpose: `apply` is ~43 s late (see above), the import is not.
 *
 * - Outside a desktop Host it answers `not-desktop-client` and does nothing.
 * - Under a test run it answers `under-test` and does nothing.
 * - It DOES run when the plugin is disabled in the config, because `apply` is
 *   what reads `enabled` and this runs before `apply` (the long-lived helper
 *   still only starts from `apply`). The window is restored once either way.
 * - It always uses the DEFAULT state directory; a custom `stateFile` is only
 *   known to the long-lived helper (documented tradeoff, see the JSDoc above).
 *
 * A throw at import time would break the plugin load, so the call is wrapped:
 * a failure answers `early-restore-failed` and is warned about, never thrown.
 */
function safeEarlyWindowState() {
  try {
    return bootstrapEarlyWindowState()
  } catch (error) {
    try {
      console.warn('[dsh-autorestart] the early window restore could not run:', String(error))
    } catch {
      // A console that cannot be written is not a reason to fail the import.
    }
    return { started: false, reason: 'early-restore-failed', stateDir: null, helperFile: null }
  }
}

export const EARLY_WINDOW_STATE = safeEarlyWindowState()
