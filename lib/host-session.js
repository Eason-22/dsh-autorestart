/**
 * dsh-autorestart — the identity of the SYSTEM BOOT the host process runs in.
 *
 * The one-time shutdown intent ("收工关机") may survive a DSH process restart
 * or a hot reload — the machine is still the same machine, still the same boot
 * — but it must NOT survive a reboot, a power-off and a fresh start, or a new
 * boot session of the host. This module answers ONE question, purely and
 * deterministically:
 *
 *   "Which system boot is this process running in?"
 *
 * Two sources, chosen by platform:
 *
 *   linux (including WSL)  /proc/sys/kernel/random/boot_id — the kernel's exact,
 *                          random id for THIS boot; returned as `bootid:<id>`.
 *   win32 / darwin         neither OS exposes a readable exact boot id here, so
 *                          the boot moment is derived from the wall clock and
 *                          the uptime: bootEpoch = now - uptime * 1000, returned
 *                          as `boot:<epochMs>`. The derivation has sub-second
 *                          jitter, so a consumer must NOT compare these tokens
 *                          for string equality: `isRestorableSleepIntent` allows
 *                          a tolerance (HOST_SESSION_BOOT_TOLERANCE_MS) and asks
 *                          a second question (was the intent armed during THIS
 *                          boot, not before it?).
 *   anything else          null — unknown.
 *
 * UNKNOWN IS NEVER FABRICATED: a missing / empty / non-numeric / throwing
 * source makes the answer null, and a null identity is never restorable
 * (fail-closed). The caller may still arm the shutdown for the CURRENT process
 * with a null identity; such a ticket simply cannot come back after a restart.
 *
 * Everything is injectable (`platform`, `now`, `uptime`, `readFile`): this
 * module never writes a file, never spawns a command, and its only real reads
 * are the platform's own boot identity (os.uptime on Windows/macOS, the kernel
 * boot_id file on linux). ESM only, Node builtins only.
 */
import fs from 'node:fs';
import os from 'node:os';

/** Prefix of a token read from the kernel boot_id file (linux / WSL). */
export const HOST_SESSION_BOOT_ID_PREFIX = 'bootid:';

/** Prefix of a token derived from the wall clock and the uptime (win32 / darwin). */
export const HOST_SESSION_BOOT_PREFIX = 'boot:';

/**
 * How far apart two uptime-derived boot moments may be and still be the SAME
 * boot: ±120 s. Two readings of one boot differ by well under a second; a real
 * reboot moves the boot moment to a new point in time.
 */
export const HOST_SESSION_BOOT_TOLERANCE_MS = 120_000;

/**
 * The second gate for uptime-derived tokens: the intent must have been armed
 * no earlier than 2 s before the CURRENT boot moment. An intent that was armed
 * in a previous boot always predates this boot — even when a very fast reboot
 * happens to land within the ±120 s window.
 */
export const HOST_SESSION_ARMED_AFTER_BOOT_TOLERANCE_MS = 2_000;

/** Where the linux kernel publishes the random id of the current boot. */
export const LINUX_BOOT_ID_PATH = '/proc/sys/kernel/random/boot_id';

/** The only sleep-intent version that can ever be restorable (must equal SLEEP_INTENT_VERSION). */
const RESTORABLE_INTENT_VERSION = 2;

/** @param {unknown} value */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Read a number from an injected value: either the value itself or a function
 * producing it. Anything that throws or is not a number answers NaN.
 *
 * @param {unknown} source
 * @returns {number}
 */
function sampleNumber(source) {
  try {
    const value = typeof source === 'function' ? source() : source;
    return typeof value === 'number' ? value : Number.NaN;
  } catch {
    return Number.NaN;
  }
}

/**
 * The identity of the system boot this process is running in.
 *
 * @param {{
 *   platform?: string,
 *   now?: number|(() => number),
 *   uptime?: number|(() => number),
 *   readFile?: (file: string) => string|Buffer,
 * }} [options]
 * @returns {string|null} `bootid:<id>` on linux/WSL, `boot:<epochMs>` on
 *   Windows/macOS, null when the identity cannot be established.
 */
export function currentHostSession({
  platform = process.platform,
  now = Date.now(),
  uptime,
  readFile,
} = {}) {
  const plat = typeof platform === 'string' ? platform.trim().toLowerCase() : '';
  if (plat === '') return null;

  if (plat === 'linux') {
    // EXACT: the kernel's own random id for this boot. WSL is linux here: the
    // distro VM gets a new boot id on every boot, and a Windows reboot always
    // restarts the VM. No boot id readable ⇒ unknown ⇒ null (never derived
    // from uptime on this platform: the exact source is the contract).
    let raw;
    try {
      const reader = readFile === undefined
        ? (file) => fs.readFileSync(file, 'utf8')
        : readFile;
      if (typeof reader !== 'function') return null;
      raw = reader(LINUX_BOOT_ID_PATH);
    } catch {
      return null;
    }
    let text;
    if (typeof raw === 'string') text = raw;
    else if (Buffer.isBuffer(raw)) text = raw.toString('utf8');
    else return null;
    const id = text.trim();
    if (id === '') return null;
    return `${HOST_SESSION_BOOT_ID_PREFIX}${id}`;
  }

  if (plat === 'win32' || plat === 'darwin') {
    // ESTIMATED: neither platform gives us a readable boot id without running a
    // command, so the boot moment is derived from the clock and the uptime.
    // Both samples must be real numbers: uptime a finite positive number, the
    // derived boot moment finite and after the epoch. Anything else ⇒ null.
    let up;
    if (uptime === undefined) {
      try {
        up = os.uptime();
      } catch {
        return null;
      }
    } else {
      up = sampleNumber(uptime);
    }
    if (typeof up !== 'number' || !Number.isFinite(up) || up <= 0) return null;
    const moment = sampleNumber(now);
    if (!Number.isFinite(moment)) return null;
    const bootEpoch = moment - up * 1000;
    if (!Number.isFinite(bootEpoch) || bootEpoch <= 0) return null;
    return `${HOST_SESSION_BOOT_PREFIX}${Math.round(bootEpoch)}`;
  }

  return null;
}

/**
 * The numeric boot moment carried by a `boot:<epochMs>` token, or null when the
 * token is not exactly that form. Strict on purpose: digits only, no sign, no
 * spaces, no exponent, no trailing junk.
 *
 * @param {string} token
 * @returns {number|null}
 */
function parseBootEpoch(token) {
  const rest = token.slice(HOST_SESSION_BOOT_PREFIX.length);
  if (!/^\d+$/.test(rest)) return null;
  const value = Number(rest);
  return Number.isFinite(value) ? value : null;
}

/** @param {unknown} value */
function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

/**
 * MAY THIS PERSISTED SHUTDOWN INTENT BE ARMED AGAIN IN THIS SYSTEM BOOT?
 *
 * The answer is an object `{ restorable, reason }`: `reason` is the word the
 * boot path writes into the stale trace / the log, so it must say WHY.
 *
 * The checks, in this order (the first failure wins):
 *   - intent not an object                         → bad-value
 *   - version !== 2: version 1 or missing/null → legacy-version (an old
 *     unversioned record, or its isolated version 1 shape, is NEVER
 *     restorable); any other value → unsupported-version
 *   - armed !== true                               → not-armed
 *   - armedAt not a finite number                  → bad-value
 *   - hostSession not a non-empty string           → missing-host-session
 *   - current host session not a non-empty string  → host-session-unknown (fail-closed)
 *   - both `bootid:`                              → exact equality only
 *   - both `boot:`                                → |a - b| <= 120000 ms AND
 *                                                    armedAt >= b - 2000 ms
 *   - different forms / malformed / unknown        → host-session-changed
 *
 * `boot:` tokens are estimates, so they are compared with tolerance; the
 * `armedAt >= b - 2000` gate closes the fast-reboot gap the tolerance opens:
 * an intent armed before THIS boot started cannot be adopted by it.
 *
 * @param {unknown} intent the persisted sleep intent (`state.sleep`)
 * @param {unknown} currentHostSession what `currentHostSession()` answers NOW
 * @returns {{ restorable: boolean, reason: string }}
 */
export function isRestorableSleepIntent(intent, currentHostSession) {
  /** @param {string} reason */
  const no = (reason) => ({ restorable: false, reason });

  if (!isObject(intent)) return no('bad-value');

  if (intent.version !== RESTORABLE_INTENT_VERSION) {
    // Version 1 is the ISOLATED shape of an old, unversioned record (see
    // normalizeSleep): the boot path must judge it `legacy-version` so it is
    // cleared with that stale reason. A missing/null version is the old record
    // before isolation. Every other value is a version this build does not know.
    const legacy = intent.version === undefined || intent.version === null || intent.version === 1;
    return no(legacy ? 'legacy-version' : 'unsupported-version');
  }
  if (intent.armed !== true) return no('not-armed');
  if (typeof intent.armedAt !== 'number' || !Number.isFinite(intent.armedAt)) return no('bad-value');
  if (!isNonEmptyString(intent.hostSession)) return no('missing-host-session');
  if (!isNonEmptyString(currentHostSession)) return no('host-session-unknown');

  const recorded = intent.hostSession;
  const current = currentHostSession;

  if (recorded.startsWith(HOST_SESSION_BOOT_ID_PREFIX) && current.startsWith(HOST_SESSION_BOOT_ID_PREFIX)) {
    // EXACT boot ids: only strict equality. Both sides must carry an id; two
    // empty remainder tokens are not an identity.
    const recordedId = recorded.slice(HOST_SESSION_BOOT_ID_PREFIX.length);
    const currentId = current.slice(HOST_SESSION_BOOT_ID_PREFIX.length);
    if (recordedId.trim() === '' || currentId.trim() === '') return no('host-session-changed');
    return recordedId === currentId ? { restorable: true, reason: 'same-host-session' } : no('host-session-changed');
  }

  if (recorded.startsWith(HOST_SESSION_BOOT_PREFIX) && current.startsWith(HOST_SESSION_BOOT_PREFIX)) {
    const recordedEpoch = parseBootEpoch(recorded);
    const currentEpoch = parseBootEpoch(current);
    // A token that carries the prefix but no real epoch is not a host session.
    if (recordedEpoch === null || currentEpoch === null) return no('host-session-changed');
    const withinTolerance = Math.abs(recordedEpoch - currentEpoch) <= HOST_SESSION_BOOT_TOLERANCE_MS;
    const armedInThisBoot = intent.armedAt >= currentEpoch - HOST_SESSION_ARMED_AFTER_BOOT_TOLERANCE_MS;
    return withinTolerance && armedInThisBoot
      ? { restorable: true, reason: 'same-host-session' }
      : no('host-session-changed');
  }

  // One side is a kernel boot id and the other an uptime estimate (or a form we
  // do not know): they describe different kinds of session and never match.
  return no('host-session-changed');
}
