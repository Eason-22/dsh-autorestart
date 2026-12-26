// Unit tests for the SHAPE of the one-time shutdown intent: the host-session
// identity it is bound to, the versioned on-disk form, legacy isolation, bad
// values, and the strict write entry used to consume the ticket before the
// shutdown command is issued. No real command is ever started, and every
// temporary file lives under ~/.dsh-scratch/test-runs and is removed again.
import './_tmp-guard.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  currentHostSession,
  isRestorableSleepIntent,
  LINUX_BOOT_ID_PATH,
  HOST_SESSION_BOOT_TOLERANCE_MS,
  HOST_SESSION_ARMED_AFTER_BOOT_TOLERANCE_MS,
} from '../lib/host-session.js';
import {
  SLEEP_INTENT_VERSION,
  STATE_VERSION,
  armSleep,
  clearSleep,
  createEmptyState,
  isRestorableSleepIntent as isRestorableFromCheckpoint,
  normalizeState,
  readState,
  writeState,
  writeStateStrict,
} from '../lib/checkpoint.js';

const T = 1_700_000_000_000;
const BOOT = T;
const SCRATCH_ROOT = path.join(os.homedir(), '.dsh-scratch', 'test-runs');
const RUN_PREFIX = `sleep-intent-shape-${process.pid}-`;

/** A unique scratch directory for one test; removed by t.after even on failure. */
function scratchDir(t) {
  fs.mkdirSync(SCRATCH_ROOT, { recursive: true });
  const dir = fs.mkdtempSync(path.join(SCRATCH_ROOT, RUN_PREFIX));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Left-over temp files (`*.tmp-<rand>`) in a directory. */
function tempEntries(dir) {
  return fs.readdirSync(dir).filter((name) => name.includes('.tmp-'));
}

/** Short label for an arbitrary test value (JSON turns NaN/Infinity into null). */
function label(value) {
  try {
    if (typeof value === 'function') return '[function]';
    if (value === undefined) return 'undefined';
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/* ==================================================================== *
 * 1. currentHostSession — which system boot is this process in?
 * ==================================================================== */

test('win32 and darwin derive boot:<epochMs> from now minus uptime; same boot is equal, a reboot differs', () => {
  for (const platform of ['win32', 'darwin']) {
    const first = currentHostSession({ platform, now: T, uptime: 3600.25 });
    assert.equal(first, `boot:${Math.round(T - 3600.25 * 1000)}`, `${platform}: the token is the boot epoch in ms`);
    assert.match(first, /^boot:\d+$/);

    // The same boot sampled later: now and uptime advance together, the derived
    // boot moment does not move.
    const later = currentHostSession({ platform, now: T + 7 * 60 * 1000, uptime: 3600.25 + 420 });
    assert.equal(later, first, `${platform}: stable across calls within one boot`);

    // After a reboot uptime restarts near zero: the boot moment is the new
    // boot's epoch, a different token.
    const rebooted = currentHostSession({ platform, now: T + 7 * 60 * 1000, uptime: 12.5 });
    assert.notEqual(rebooted, first);
    assert.equal(rebooted, `boot:${Math.round(T + 7 * 60 * 1000 - 12.5 * 1000)}`);

    // Functions are accepted as well as plain numbers (the contract's defaults
    // are Date.now()/os.uptime()).
    assert.equal(currentHostSession({ platform, now: () => T, uptime: () => 3600.25 }), first);
  }
});

test('linux (including WSL) reads the kernel boot_id: trimmed, prefixed bootid:, exact and stable', () => {
  const seen = [];
  const readFile = (file) => {
    seen.push(file);
    return '  9f1c2d3e-4a5b-6c7d-8e9f-0a1b2c3d4e5f\n';
  };
  const first = currentHostSession({ platform: 'linux', readFile, now: T, uptime: 100 });
  assert.equal(first, 'bootid:9f1c2d3e-4a5b-6c7d-8e9f-0a1b2c3d4e5f');
  assert.deepEqual(seen, [LINUX_BOOT_ID_PATH]);
  assert.equal(LINUX_BOOT_ID_PATH, '/proc/sys/kernel/random/boot_id');

  // Same boot again (a Buffer from the reader is fine too): equal token.
  const again = currentHostSession({
    platform: 'linux',
    readFile: () => Buffer.from('9f1c2d3e-4a5b-6c7d-8e9f-0a1b2c3d4e5f\r\n', 'utf8'),
  });
  assert.equal(again, first);

  // Another boot: the kernel hands out another id.
  const nextBoot = currentHostSession({ platform: 'linux', readFile: () => '11111111-2222-3333-4444-555555555555\n' });
  assert.notEqual(nextBoot, first);
  assert.equal(nextBoot, 'bootid:11111111-2222-3333-4444-555555555555');
});

test('linux: unreadable, empty or non-string boot_id is unknown (null) — never guessed from uptime', () => {
  const base = { platform: 'linux', now: T, uptime: 100 };
  assert.equal(currentHostSession({ ...base, readFile: () => { throw new Error('simulated EACCES'); } }), null);
  for (const bad of ['', '   ', '\n\t\r\n', null, undefined, 42, {}, [], true]) {
    assert.equal(currentHostSession({ ...base, readFile: () => bad }), null, `boot_id ${label(bad)} must not produce an identity`);
  }
  // No usable reader at all.
  assert.equal(currentHostSession({ ...base, readFile: null }), null);
  assert.equal(currentHostSession({ ...base, readFile: 'not-a-function' }), null);
});

test('win32/darwin: missing, non-numeric, non-positive or impossible readings are unknown (null)', () => {
  for (const platform of ['win32', 'darwin']) {
    const ok = { platform, now: T, uptime: 100 };
    assert.equal(currentHostSession(ok), `boot:${T - 100 * 1000}`);
    const bads = [
      { uptime: 0 },
      { uptime: -1 },
      { uptime: Number.NaN },
      { uptime: Number.POSITIVE_INFINITY },
      { uptime: Number.NEGATIVE_INFINITY },
      { uptime: '100' },
      { uptime: null },
      { uptime: true },
      { uptime: {} },
      { now: Number.NaN },
      { now: Number.POSITIVE_INFINITY },
      { now: '1700000000000' },
      { now: null },
      { now: 1000, uptime: 1 }, // bootEpoch === 0 is not after the epoch
      { now: 500, uptime: 1 }, // bootEpoch < 0
      { uptime: 1e308 }, // bootEpoch is not finite
      { uptime: () => { throw new Error('simulated uptime failure'); } },
      { uptime: () => 'not-a-number' },
      { now: () => { throw new Error('simulated clock failure'); } },
    ];
    for (const patch of bads) {
      assert.equal(currentHostSession({ ...ok, ...patch }), null, `${platform}: ${label(patch)} must be unknown`);
    }
  }
});

test('unknown platforms never get an identity and never read a file', () => {
  let reads = 0;
  const readFile = () => {
    reads += 1;
    return 'x';
  };
  for (const platform of ['freebsd', 'openbsd', 'sunos', 'aix', 'android', 'cygwin', 'linux2', '', '   ', null, 42, {}]) {
    assert.equal(currentHostSession({ platform, readFile, now: T, uptime: 100 }), null, `platform ${label(platform)}`);
  }
  assert.equal(reads, 0);
});

/* ==================================================================== *
 * 2. isRestorableSleepIntent — the fail-closed restore rule
 * ==================================================================== */

const KERNEL_ID = 'bootid:kernel-boot-1';

/** A well-formed version 2 ticket; override one field per case. */
function v2(overrides = {}) {
  return {
    version: 2,
    armed: true,
    armedAt: BOOT + 5000,
    countdownSeconds: 20,
    hostSession: KERNEL_ID,
    ...overrides,
  };
}

const OK = { restorable: true, reason: 'same-host-session' };

test('bootid: tokens are compared for EXACT equality only', () => {
  assert.deepEqual(isRestorableSleepIntent(v2(), KERNEL_ID), OK);
  assert.deepEqual(isRestorableSleepIntent(v2(), 'bootid:kernel-boot-2'), { restorable: false, reason: 'host-session-changed' });
  // No trimming / prefix-matching / case-folding / numeric tolerance on boot ids.
  assert.deepEqual(isRestorableSleepIntent(v2(), `${KERNEL_ID} `), { restorable: false, reason: 'host-session-changed' });
  assert.deepEqual(isRestorableSleepIntent(v2(), 'bootid:k'), { restorable: false, reason: 'host-session-changed' });
  assert.deepEqual(isRestorableSleepIntent(v2(), 'bootid:KERNEL-BOOT-1'), { restorable: false, reason: 'host-session-changed' });
  // An empty id after the prefix is not an identity, even when both sides are equal.
  for (const empty of ['bootid:', 'bootid:   ']) {
    assert.equal(isRestorableSleepIntent(v2({ hostSession: empty }), empty).restorable, false);
    assert.equal(isRestorableSleepIntent(v2({ hostSession: empty }), `${KERNEL_ID}`).restorable, false);
    assert.equal(isRestorableSleepIntent(v2(), empty).restorable, false);
  }
});

test('boot: tokens allow ±120000 ms of estimate drift, and require the ticket to be armed in THIS boot', () => {
  const recorded = `boot:${BOOT}`;
  const at = (currentEpoch, armedAt) => isRestorableSleepIntent(
    v2({ hostSession: recorded, armedAt }),
    `boot:${currentEpoch}`,
  );

  // Same boot, estimated within a second of each other.
  assert.deepEqual(at(BOOT, BOOT + 5000), OK);
  assert.deepEqual(at(BOOT + 800, BOOT + 5000), OK, 'a later estimate of the same boot (+800 ms) still matches');
  assert.deepEqual(at(BOOT - 800, BOOT + 5000), OK, 'an earlier estimate of the same boot (-800 ms) still matches');

  // The tolerance is inclusive at ±120000 ms ...
  assert.equal(HOST_SESSION_BOOT_TOLERANCE_MS, 120000);
  assert.deepEqual(at(BOOT + 120000, BOOT + 118000), OK);
  assert.deepEqual(at(BOOT - 120000, BOOT + 5000), OK);
  // ... and a boot moment beyond it is another boot, whatever armedAt says.
  assert.deepEqual(at(BOOT + 120001, BOOT + 120001 + 1000), { restorable: false, reason: 'host-session-changed' });
  assert.deepEqual(at(BOOT - 120001, BOOT + 5000), { restorable: false, reason: 'host-session-changed' });

  // SECOND GATE: a fast reboot lands within ±120 s of the previous boot moment.
  // The old ticket was armed BEFORE this boot started (more than 2 s before the
  // current boot epoch), so this boot must not adopt it.
  assert.equal(HOST_SESSION_ARMED_AFTER_BOOT_TOLERANCE_MS, 2000);
  assert.deepEqual(at(BOOT + 60000, BOOT + 5000), { restorable: false, reason: 'host-session-changed' });
  // Boundary: armedAt exactly 2000 ms before the current boot epoch is accepted ...
  assert.deepEqual(at(BOOT + 1000, BOOT + 1000 - 2000), OK);
  // ... one millisecond earlier is not.
  assert.deepEqual(at(BOOT + 1000, BOOT + 1000 - 2001), { restorable: false, reason: 'host-session-changed' });
  // Within tolerance but armed before this boot by more than 2 s.
  assert.deepEqual(at(BOOT + 120000, BOOT + 117999), { restorable: false, reason: 'host-session-changed' });
});

test('boot: tokens that are not a real epoch are never restorable', () => {
  const malformed = ['boot:', 'boot:abc', 'boot:-5', 'boot:+123', 'boot:1e3', 'boot: 123', 'boot:123.5', 'boot:123x', 'boot:0x10', 'boot:Infinity'];
  for (const bad of malformed) {
    const armedAt = BOOT + 5000;
    assert.deepEqual(isRestorableSleepIntent(v2({ hostSession: bad, armedAt }), bad), { restorable: false, reason: 'host-session-changed' }, `both ${bad}`);
    assert.deepEqual(isRestorableSleepIntent(v2({ hostSession: bad, armedAt }), `boot:${BOOT}`), { restorable: false, reason: 'host-session-changed' }, `recorded ${bad}`);
    assert.deepEqual(isRestorableSleepIntent(v2({ hostSession: `boot:${BOOT}`, armedAt }), bad), { restorable: false, reason: 'host-session-changed' }, `current ${bad}`);
  }
});

test('different token forms — and unknown forms — never match, even when the strings are equal', () => {
  const same = [
    'session-xyz',
    'bootid',
    'bootidkernel-boot-1',
    'boot',
    'BOOTID:kernel-boot-1',
    'BOOT:1700000000000',
    'uuid:9f1c2d3e',
  ];
  for (const token of same) {
    assert.deepEqual(isRestorableSleepIntent(v2({ hostSession: token }), token), { restorable: false, reason: 'host-session-changed' }, `unknown form ${token}`);
  }
  // A kernel boot id on one side and an uptime estimate on the other.
  assert.deepEqual(isRestorableSleepIntent(v2({ hostSession: 'bootid:kernel-boot-1' }), `boot:${BOOT}`), { restorable: false, reason: 'host-session-changed' });
  assert.deepEqual(isRestorableSleepIntent(v2({ hostSession: `boot:${BOOT}` }), 'bootid:kernel-boot-1'), { restorable: false, reason: 'host-session-changed' });
});

test('the check order is fixed: object → version → armed → armedAt → hostSession → current session', () => {
  // Not an object at all.
  for (const bad of [null, undefined, 'ticket', 42, true, [], ['x'], () => {}]) {
    assert.deepEqual(isRestorableSleepIntent(bad, KERNEL_ID), { restorable: false, reason: 'bad-value' }, `intent ${label(bad)}`);
    assert.deepEqual(isRestorableSleepIntent(bad, null), { restorable: false, reason: 'bad-value' });
  }

  // version: missing/null is a LEGACY record; any other non-2 value is unsupported.
  for (const legacy of [1, null, undefined]) {
    const intent = v2({ version: legacy });
    if (legacy === undefined) delete intent.version;
    assert.deepEqual(isRestorableSleepIntent(intent, KERNEL_ID), { restorable: false, reason: 'legacy-version' }, `version ${label(legacy)}`);
    // Even with a forged hostSession / armed:false, the version is judged first.
    assert.deepEqual(isRestorableSleepIntent({ ...intent, armed: false }, KERNEL_ID), { restorable: false, reason: 'legacy-version' });
  }
  for (const unsupported of [0, 3, 99, 2.5, -1, Number.NaN, '2', '1', true, {}]) {
    assert.deepEqual(isRestorableSleepIntent(v2({ version: unsupported }), KERNEL_ID), { restorable: false, reason: 'unsupported-version' }, `version ${label(unsupported)}`);
    assert.deepEqual(isRestorableSleepIntent(v2({ version: unsupported, armed: false }), KERNEL_ID), { restorable: false, reason: 'unsupported-version' });
  }

  // armed must be the boolean true.
  for (const armed of [false, 'true', 1, 0, null, undefined]) {
    const intent = v2({ armed });
    if (armed === undefined) delete intent.armed;
    assert.deepEqual(isRestorableSleepIntent(intent, KERNEL_ID), { restorable: false, reason: 'not-armed' }, `armed ${label(armed)}`);
    assert.deepEqual(isRestorableSleepIntent({ ...intent, hostSession: null }, null), { restorable: false, reason: 'not-armed' });
  }

  // armedAt must be a finite number.
  for (const armedAt of ['1700000000000', null, undefined, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, true, {}]) {
    const intent = v2({ armedAt });
    if (armedAt === undefined) delete intent.armedAt;
    assert.deepEqual(isRestorableSleepIntent(intent, KERNEL_ID), { restorable: false, reason: 'bad-value' }, `armedAt ${label(armedAt)}`);
    // armedAt is judged before hostSession.
    assert.deepEqual(isRestorableSleepIntent({ ...intent, hostSession: null }, null), { restorable: false, reason: 'bad-value' });
  }

  // hostSession must be a non-empty (non-blank) string.
  for (const hostSession of [null, undefined, '', '   ', '\n\t', 42, true, {}, [], () => KERNEL_ID]) {
    const intent = v2({ hostSession });
    if (hostSession === undefined) delete intent.hostSession;
    assert.deepEqual(isRestorableSleepIntent(intent, KERNEL_ID), { restorable: false, reason: 'missing-host-session' }, `hostSession ${label(hostSession)}`);
    // hostSession is judged before the current session.
    assert.deepEqual(isRestorableSleepIntent(intent, null), { restorable: false, reason: 'missing-host-session' });
  }

  // The current session must be a non-empty (non-blank) string: fail-closed.
  for (const current of [null, undefined, '', '   ', '\n\t', 42, true, {}, [], () => KERNEL_ID]) {
    assert.deepEqual(isRestorableSleepIntent(v2(), current), { restorable: false, reason: 'host-session-unknown' }, `current ${label(current)}`);
  }
  assert.deepEqual(isRestorableSleepIntent(v2({ hostSession: `boot:${BOOT}` }), null), { restorable: false, reason: 'host-session-unknown' });
});

test('stripping the version from a restorable ticket turns it into a legacy record (the old build shape)', () => {
  const restorable = v2();
  assert.deepEqual(isRestorableSleepIntent(restorable, KERNEL_ID), OK);
  const { version, ...oldShape } = restorable;
  assert.equal('version' in oldShape, false);
  // The very ticket that was restorable a moment ago is NOT restorable once it
  // is in the old three-field shape — the version is what makes it current.
  assert.deepEqual(isRestorableSleepIntent(oldShape, KERNEL_ID), { restorable: false, reason: 'legacy-version' });
  // And the reader never promotes it: it is isolated as version 1.
  const normalized = normalizeState({ ...createEmptyState(T), sleep: oldShape }, T);
  assert.equal(normalized.repaired, true);
  assert.deepEqual(normalized.state.sleep, {
    version: 1,
    armed: true,
    armedAt: restorable.armedAt,
    countdownSeconds: restorable.countdownSeconds,
    hostSession: null,
  });
  assert.deepEqual(isRestorableSleepIntent(normalized.state.sleep, KERNEL_ID), { restorable: false, reason: 'legacy-version' });
});

/* ==================================================================== *
 * 3. The versioned on-disk shape: armSleep / normalizeState / readState
 * ==================================================================== */

test('SLEEP_INTENT_VERSION is 2 and the restore rule is the same function from both modules', () => {
  assert.equal(SLEEP_INTENT_VERSION, 2);
  assert.equal(isRestorableFromCheckpoint, isRestorableSleepIntent);
});

test('armSleep writes the complete version 2 ticket; it survives normalizeState and a read from disk', (t) => {
  const state = createEmptyState(T);
  armSleep(state, { armedAt: T, countdownSeconds: 20, hostSession: KERNEL_ID });
  assert.deepEqual(state.sleep, {
    version: 2,
    armed: true,
    armedAt: T,
    countdownSeconds: 20,
    hostSession: KERNEL_ID,
  });
  assert.deepEqual(Object.keys(state.sleep), ['version', 'armed', 'armedAt', 'countdownSeconds', 'hostSession']);
  assert.equal(state.updatedAt, T);

  // normalizeState keeps BOTH version and hostSession (the field-dropping trap).
  const normalized = normalizeState(JSON.parse(JSON.stringify(state)), T + 10);
  assert.equal(normalized.repaired, false);
  assert.deepEqual(normalized.state.sleep, state.sleep);

  // A trip through the shared writer and readState keeps them too.
  const dir = scratchDir(t);
  const file = path.join(dir, 'state.json');
  writeState(file, state, T + 20);
  const read = readState(file, T + 30);
  assert.equal(read.corrupt, false);
  assert.equal(read.repaired, false);
  assert.deepEqual(read.state.sleep, {
    version: 2,
    armed: true,
    armedAt: T,
    countdownSeconds: 20,
    hostSession: KERNEL_ID,
  });
  assert.deepEqual(isRestorableSleepIntent(read.state.sleep, KERNEL_ID), OK);
});

test('armSleep keeps only a non-empty hostSession string; bad values and lengths become null', () => {
  for (const bad of [undefined, null, '', '   ', '\n\t', 42, true, {}, [], () => KERNEL_ID]) {
    const state = createEmptyState(T);
    armSleep(state, { armedAt: T, countdownSeconds: 10, hostSession: bad });
    assert.equal(state.sleep.hostSession, null, `hostSession ${label(bad)}`);
    assert.equal(state.sleep.version, 2);
    assert.equal(state.sleep.armed, true);
  }
  const trimmed = createEmptyState(T);
  armSleep(trimmed, { armedAt: T, hostSession: `  ${KERNEL_ID}\n` });
  assert.equal(trimmed.sleep.hostSession, KERNEL_ID);

  const lengths = createEmptyState(T);
  armSleep(lengths, { armedAt: T, countdownSeconds: 20.9, hostSession: KERNEL_ID });
  assert.equal(lengths.sleep.countdownSeconds, 20);
  for (const bad of [-1, -0.5, '20', Number.NaN, Number.POSITIVE_INFINITY, {}, true]) {
    armSleep(lengths, { armedAt: T, countdownSeconds: bad, hostSession: KERNEL_ID });
    assert.equal(lengths.sleep.countdownSeconds, null, `countdownSeconds ${label(bad)}`);
  }
  armSleep(lengths, { armedAt: T, countdownSeconds: 0, hostSession: KERNEL_ID });
  assert.equal(lengths.sleep.countdownSeconds, 0);
  armSleep(lengths, { armedAt: Number.NaN, countdownSeconds: 5, hostSession: KERNEL_ID });
  assert.equal(Number.isFinite(lengths.sleep.armedAt), true, 'a non-numeric armedAt falls back to now, as before');
  assert.equal(lengths.updatedAt, lengths.sleep.armedAt);

  // A null identity may arm the CURRENT process, but this ticket can never be
  // restored in any boot (fail-closed), whatever the current session says.
  const unknown = createEmptyState(T);
  armSleep(unknown, { armedAt: T, countdownSeconds: 0, hostSession: null });
  assert.equal(unknown.sleep.armed, true);
  assert.deepEqual(isRestorableSleepIntent(unknown.sleep, KERNEL_ID), { restorable: false, reason: 'missing-host-session' });
  assert.deepEqual(isRestorableSleepIntent(unknown.sleep, null), { restorable: false, reason: 'missing-host-session' });
});

test('an unversioned armed record from the old build is isolated as version 1, flagged repaired, never restorable', (t) => {
  for (const legacy of [
    { armed: true, armedAt: T, countdownSeconds: 20 },
    { armed: true, armedAt: T, countdownSeconds: 0 },
    { armed: true, armedAt: T },
  ]) {
    const expected = {
      version: 1,
      armed: true,
      armedAt: T,
      countdownSeconds: legacy.countdownSeconds === undefined ? null : legacy.countdownSeconds,
      hostSession: null,
    };
    const normalized = normalizeState({ ...createEmptyState(T), sleep: legacy }, T + 1);
    assert.equal(normalized.repaired, true, 'rewriting an old record is reported as a repair');
    assert.deepEqual(normalized.state.sleep, expected, 'the old record is kept in the isolated shape, not silently lost');

    // Whatever the current host session looks like, a version 1 record is legacy.
    for (const current of [KERNEL_ID, `boot:${T}`, 'bootid:9f1c2d3e', null, '']) {
      assert.deepEqual(isRestorableSleepIntent(normalized.state.sleep, current), { restorable: false, reason: 'legacy-version' });
      assert.equal(isRestorableSleepIntent(normalized.state.sleep, current).restorable, false);
    }

    // Reading the isolated shape back is clean and never upgrades it to v2.
    const again = normalizeState(JSON.parse(JSON.stringify(normalized.state)), T + 2);
    assert.equal(again.repaired, false);
    assert.deepEqual(again.state.sleep, expected);
  }

  // An old unversioned record that tries to smuggle in a hostSession still
  // comes out with hostSession:null and stays legacy.
  const smuggled = normalizeState({
    ...createEmptyState(T),
    sleep: { armed: true, armedAt: T, countdownSeconds: 20, hostSession: KERNEL_ID },
  }, T + 1);
  assert.equal(smuggled.repaired, true);
  assert.deepEqual(smuggled.state.sleep, { version: 1, armed: true, armedAt: T, countdownSeconds: 20, hostSession: null });
  assert.deepEqual(isRestorableSleepIntent(smuggled.state.sleep, KERNEL_ID), { restorable: false, reason: 'legacy-version' });

  // The same, read from an actual state file on disk.
  const dir = scratchDir(t);
  const file = path.join(dir, 'state.json');
  fs.writeFileSync(file, JSON.stringify({
    ...createEmptyState(T),
    version: STATE_VERSION,
    sleep: { armed: true, armedAt: T, countdownSeconds: 20 },
  }), 'utf8');
  const read = readState(file, T + 3);
  assert.equal(read.corrupt, false);
  assert.equal(read.repaired, true);
  assert.deepEqual(read.state.sleep, { version: 1, armed: true, armedAt: T, countdownSeconds: 20, hostSession: null });
  assert.deepEqual(isRestorableSleepIntent(read.state.sleep, KERNEL_ID), { restorable: false, reason: 'legacy-version' });
});

test('the isolated version 1 shape round-trips cleanly, but a hostSession in it is stripped and it never restores', () => {
  const isolated = { version: 1, armed: true, armedAt: T, countdownSeconds: 20, hostSession: null };
  const normalized = normalizeState({ ...createEmptyState(T), sleep: isolated }, T);
  assert.equal(normalized.repaired, false);
  assert.deepEqual(normalized.state.sleep, isolated);
  assert.deepEqual(isRestorableSleepIntent(normalized.state.sleep, KERNEL_ID), { restorable: false, reason: 'legacy-version' });

  for (const forged of [KERNEL_ID, `boot:${T}`, 'bootid:x']) {
    const spoofed = normalizeState({ ...createEmptyState(T), sleep: { ...isolated, hostSession: forged } }, T);
    assert.equal(spoofed.repaired, true);
    assert.deepEqual(spoofed.state.sleep, isolated, 'version 1 never carries a host session');
    assert.deepEqual(isRestorableSleepIntent(spoofed.state.sleep, forged), { restorable: false, reason: 'legacy-version' });
  }
});

test('a version 2 record with a bad hostSession drops the value to null (repaired) and cannot restore', () => {
  for (const bad of ['', '   ', '\n', 42, true, {}, [], () => KERNEL_ID]) {
    const raw = { version: 2, armed: true, armedAt: T, countdownSeconds: 20, hostSession: bad };
    const normalized = normalizeState({ ...createEmptyState(T), sleep: raw }, T);
    assert.equal(normalized.repaired, true, `hostSession ${label(bad)} is a repair`);
    assert.deepEqual(normalized.state.sleep, {
      version: 2,
      armed: true,
      armedAt: T,
      countdownSeconds: 20,
      hostSession: null,
    });
    assert.deepEqual(isRestorableSleepIntent(normalized.state.sleep, KERNEL_ID), { restorable: false, reason: 'missing-host-session' });
    assert.equal(isRestorableSleepIntent(normalized.state.sleep, null).restorable, false);
  }

  // Absent/null hostSession is the legitimate "identity unknown" ticket: it
  // reads back clean, and it is still never restorable.
  for (const absent of [undefined, null]) {
    const raw = { version: 2, armed: true, armedAt: T, countdownSeconds: 20, hostSession: absent };
    const normalized = normalizeState({ ...createEmptyState(T), sleep: raw }, T);
    assert.equal(normalized.repaired, false);
    assert.equal(normalized.state.sleep.hostSession, null);
    assert.equal(normalized.state.sleep.version, 2);
    assert.deepEqual(isRestorableSleepIntent(normalized.state.sleep, KERNEL_ID), { restorable: false, reason: 'missing-host-session' });
  }
  const missing = normalizeState({ ...createEmptyState(T), sleep: { version: 2, armed: true, armedAt: T, countdownSeconds: 20 } }, T);
  assert.equal(missing.repaired, false);
  assert.equal(missing.state.sleep.hostSession, null);

  // Whitespace around a real id is trimmed (flagged as a repair) and the id survives.
  const padded = normalizeState({
    ...createEmptyState(T),
    sleep: { version: 2, armed: true, armedAt: T, countdownSeconds: 20, hostSession: `  ${KERNEL_ID} \n` },
  }, T);
  assert.equal(padded.repaired, true);
  assert.equal(padded.state.sleep.hostSession, KERNEL_ID);
  assert.deepEqual(isRestorableSleepIntent(padded.state.sleep, KERNEL_ID), OK);
});

test('bad sleep records are dropped as a whole: nothing broken can arm anything', (t) => {
  const bads = [
    'yes', 42, true, [], ['armed'], () => {},
    {},
    { armed: false, armedAt: T },
    { armed: 'yes', armedAt: T },
    { armed: 1, armedAt: T },
    { armed: true },
    { armed: true, armedAt: 'nonsense' },
    { armed: true, armedAt: null },
    { armed: true, armedAt: Number.NaN },
    { armed: true, armedAt: Number.POSITIVE_INFINITY },
    { armed: true, armedAt: String(T) },
    // An illegal countdown drops the record instead of quietly becoming "default".
    { armed: true, armedAt: T, countdownSeconds: '20' },
    { armed: true, armedAt: T, countdownSeconds: -1 },
    { armed: true, armedAt: T, countdownSeconds: Number.NaN },
    { armed: true, armedAt: T, countdownSeconds: Number.POSITIVE_INFINITY },
    { armed: true, armedAt: T, countdownSeconds: {} },
    { armed: true, armedAt: T, countdownSeconds: true },
    // Unknown / non-numeric versions.
    { version: 0, armed: true, armedAt: T, countdownSeconds: 20 },
    { version: 3, armed: true, armedAt: T, countdownSeconds: 20, hostSession: KERNEL_ID },
    { version: 99, armed: true, armedAt: T, countdownSeconds: 20 },
    { version: 2.5, armed: true, armedAt: T, countdownSeconds: 20 },
    { version: -1, armed: true, armedAt: T, countdownSeconds: 20 },
    { version: Number.NaN, armed: true, armedAt: T, countdownSeconds: 20 },
    { version: '2', armed: true, armedAt: T, countdownSeconds: 20, hostSession: KERNEL_ID },
    { version: '1', armed: true, armedAt: T, countdownSeconds: 20 },
    { version: true, armed: true, armedAt: T, countdownSeconds: 20 },
    // Even with a plausible version and host session, one broken field drops the ticket.
    { version: 2, armed: true, armedAt: 'nope', countdownSeconds: 20, hostSession: KERNEL_ID },
    { version: 2, armed: false, armedAt: T, countdownSeconds: 20, hostSession: KERNEL_ID },
    { version: 2, armed: true, armedAt: T, countdownSeconds: -5, hostSession: KERNEL_ID },
    { version: 1, armed: true, armedAt: 'nope', countdownSeconds: 20, hostSession: null },
    { version: 1, armed: true, armedAt: T, countdownSeconds: 'soon', hostSession: null },
  ];
  for (const bad of bads) {
    const normalized = normalizeState({ ...createEmptyState(T), sleep: bad }, T);
    assert.equal(normalized.repaired, true, `must be flagged repaired: ${label(bad)}`);
    assert.equal(normalized.state.sleep, null, `must be dropped: ${label(bad)}`);
    assert.deepEqual(isRestorableSleepIntent(normalized.state.sleep, KERNEL_ID), { restorable: false, reason: 'bad-value' });
    assert.deepEqual(isRestorableSleepIntent(normalized.state.sleep, null), { restorable: false, reason: 'bad-value' });
  }
  // A bad record on disk is dropped by readState too (it does not throw), and
  // an invalid armed record never comes back as a restorable ticket.
  const dir = scratchDir(t);
  const file = path.join(dir, 'state.json');
  fs.writeFileSync(file, JSON.stringify({
    ...createEmptyState(T),
    sleep: { version: 2, armed: true, armedAt: T, countdownSeconds: '20', hostSession: `boot:${T}` },
  }), 'utf8');
  const read = readState(file, T + 5);
  assert.equal(read.corrupt, false);
  assert.equal(read.repaired, true);
  assert.equal(read.state.sleep, null);
  assert.deepEqual(isRestorableSleepIntent(read.state.sleep, `boot:${T}`), { restorable: false, reason: 'bad-value' });
});

test('a fractional countdown is truncated (flagged); extra fields are dropped (flagged); absent countdown is null', () => {
  const frac = normalizeState({
    ...createEmptyState(T),
    sleep: { version: 2, armed: true, armedAt: T, countdownSeconds: 20.9, hostSession: KERNEL_ID },
  }, T);
  assert.equal(frac.repaired, true);
  assert.deepEqual(frac.state.sleep, { version: 2, armed: true, armedAt: T, countdownSeconds: 20, hostSession: KERNEL_ID });

  const extra = normalizeState({
    ...createEmptyState(T),
    sleep: { version: 2, armed: true, armedAt: T, countdownSeconds: 20, hostSession: KERNEL_ID, from: '1.2.6' },
  }, T);
  assert.equal(extra.repaired, true);
  assert.deepEqual(extra.state.sleep, { version: 2, armed: true, armedAt: T, countdownSeconds: 20, hostSession: KERNEL_ID });
  assert.equal('from' in extra.state.sleep, false);

  for (const sleep of [
    { version: 2, armed: true, armedAt: T, hostSession: null },
    { version: 2, armed: true, armedAt: T, countdownSeconds: null, hostSession: null },
    { armed: true, armedAt: T },
    { version: 1, armed: true, armedAt: T, countdownSeconds: null, hostSession: null },
  ]) {
    const n = normalizeState({ ...createEmptyState(T), sleep }, T);
    assert.equal(n.state.sleep.countdownSeconds, null, `countdown ${label(sleep)}`);
  }
  // A state without any sleep intent is untouched and clean.
  const none = normalizeState(JSON.parse(JSON.stringify(createEmptyState(T))), T);
  assert.equal(none.repaired, false);
  assert.equal(none.state.sleep, null);
});

test('clearSleep clears both versions and updates updatedAt; a cleared state has nothing restorable', () => {
  const v2state = createEmptyState(T);
  armSleep(v2state, { armedAt: T, countdownSeconds: 20, hostSession: KERNEL_ID });
  clearSleep(v2state, { now: T + 111 });
  assert.equal(v2state.sleep, null);
  assert.equal(v2state.updatedAt, T + 111);

  const v1state = createEmptyState(T);
  v1state.sleep = { version: 1, armed: true, armedAt: T, countdownSeconds: 20, hostSession: null };
  clearSleep(v1state, { now: T + 222 });
  assert.equal(v1state.sleep, null);
  assert.equal(v1state.updatedAt, T + 222);

  const bare = createEmptyState(T);
  clearSleep(bare, { now: T + 333 });
  assert.equal(bare.sleep, null);
  assert.equal(bare.updatedAt, T, 'nothing to clear: untouched');

  const normalized = normalizeState(JSON.parse(JSON.stringify(v2state)), T + 400);
  assert.equal(normalized.repaired, false);
  assert.equal(normalized.state.sleep, null);
  assert.deepEqual(isRestorableSleepIntent(normalized.state.sleep, KERNEL_ID), { restorable: false, reason: 'bad-value' });
});

/* ==================================================================== *
 * 4. writeStateStrict — the strict entry that may precede a shutdown spawn
 * ==================================================================== */

test('writeStateStrict writes the consumed (null) ticket, verifies the read-back and leaves no temp file', (t) => {
  const dir = scratchDir(t);
  const nested = path.join(dir, 'nested');
  const file = path.join(nested, 'state.json');
  const state = createEmptyState(T);
  armSleep(state, { armedAt: T, countdownSeconds: 20, hostSession: KERNEL_ID });
  writeState(file, state, T + 1);
  assert.equal(readState(file, T + 2).state.sleep.armed, true);

  // CONSUME: clear in memory, then the strict write the sleep path uses before
  // it may spawn the shutdown command.
  clearSleep(state, { now: T + 100 });
  const result = writeStateStrict(file, state, T + 100);
  assert.deepEqual(result, { ok: true, path: file });
  assert.equal(state.updatedAt, T + 100);

  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(raw.sleep, null);
  assert.equal(raw.updatedAt, T + 100);
  const read = readState(file, T + 101);
  assert.equal(read.corrupt, false);
  assert.equal(read.repaired, false);
  assert.equal(read.state.sleep, null);
  assert.deepEqual(tempEntries(nested), []);
  assert.deepEqual(fs.readdirSync(dir), ['nested']);
});

test('writeStateStrict round-trips an armed version 2 ticket field for field', (t) => {
  const dir = scratchDir(t);
  const file = path.join(dir, 'state.json');
  const state = createEmptyState(T);
  armSleep(state, { armedAt: T, countdownSeconds: 30, hostSession: KERNEL_ID });
  const result = writeStateStrict(file, state, T + 5);
  assert.equal(result.ok, true);
  assert.equal(result.path, file);
  const read = readState(file, T + 6);
  assert.equal(read.corrupt, false);
  assert.equal(read.repaired, false);
  assert.deepEqual(read.state.sleep, {
    version: 2,
    armed: true,
    armedAt: T,
    countdownSeconds: 30,
    hostSession: KERNEL_ID,
  });
  assert.deepEqual(isRestorableSleepIntent(read.state.sleep, KERNEL_ID), OK);
  assert.deepEqual(tempEntries(dir), []);
});

test('writeStateStrict throws on an fsync failure and leaves the old armed record intact; writeState still tolerates fsync errors', (t) => {
  const dir = scratchDir(t);
  const file = path.join(dir, 'state.json');
  const state = createEmptyState(T);
  armSleep(state, { armedAt: T, countdownSeconds: 20, hostSession: KERNEL_ID });
  writeState(file, state, T + 1);
  const before = fs.readFileSync(file, 'utf8');

  // Consume in memory; the strict write must fail because fsync fails.
  clearSleep(state, { now: T + 50 });
  const realFsync = fs.fsyncSync;
  fs.fsyncSync = () => {
    const error = new Error('simulated EIO on fsync');
    error.code = 'EIO';
    throw error;
  };
  try {
    assert.throws(() => writeStateStrict(file, state, T + 51), /simulated EIO on fsync/);
  } finally {
    fs.fsyncSync = realFsync;
  }
  assert.equal(fs.readFileSync(file, 'utf8'), before, 'the armed record on disk is untouched');
  assert.deepEqual(tempEntries(dir), [], 'the temp file was cleaned up');
  assert.equal(readState(file, T + 52).state.sleep.armed, true, 'the disk still carries the armed ticket');
  assert.equal(readState(file, T + 52).state.sleep.version, 2);

  // The shared writeState keeps its historical semantics: fsync is a durability
  // nicety it swallows, and the write succeeds.
  const shared = createEmptyState(T + 60);
  fs.fsyncSync = () => {
    throw new Error('simulated EIO on fsync');
  };
  try {
    assert.doesNotThrow(() => writeState(file, shared, T + 60));
  } finally {
    fs.fsyncSync = realFsync;
  }
  assert.equal(readState(file, T + 61).state.sleep, null);
  assert.equal(shared.updatedAt, T + 60);
});

test('writeStateStrict throws, keeps the previous file and cleans up when the rename fails', (t) => {
  const dir = scratchDir(t);
  const file = path.join(dir, 'state.json');
  const state = createEmptyState(T);
  armSleep(state, { armedAt: T, countdownSeconds: 20, hostSession: KERNEL_ID });
  writeState(file, state, T + 1);
  const before = fs.readFileSync(file, 'utf8');

  clearSleep(state, { now: T + 50 });
  const realRename = fs.renameSync;
  fs.renameSync = () => {
    const error = new Error('simulated EACCES on rename');
    error.code = 'EACCES';
    throw error;
  };
  try {
    assert.throws(() => writeStateStrict(file, state, T + 51), /simulated EACCES on rename/);
  } finally {
    fs.renameSync = realRename;
  }
  assert.equal(fs.readFileSync(file, 'utf8'), before, 'the armed record on disk is untouched');
  assert.deepEqual(tempEntries(dir), []);
});

test('writeStateStrict cleans up the temp file when writing the payload fails', (t) => {
  const dir = scratchDir(t);
  const file = path.join(dir, 'state.json');
  const state = createEmptyState(T);
  armSleep(state, { armedAt: T, countdownSeconds: 20, hostSession: KERNEL_ID });
  writeState(file, state, T + 1);
  const before = fs.readFileSync(file, 'utf8');

  clearSleep(state, { now: T + 50 });
  const realWriteFileSync = fs.writeFileSync;
  fs.writeFileSync = function patchedWriteFileSync(target, ...rest) {
    if (typeof target === 'number') {
      const error = new Error('simulated ENOSPC on write');
      error.code = 'ENOSPC';
      throw error;
    }
    return realWriteFileSync.call(fs, target, ...rest);
  };
  try {
    assert.throws(() => writeStateStrict(file, state, T + 51), /simulated ENOSPC on write/);
  } finally {
    fs.writeFileSync = realWriteFileSync;
  }
  assert.equal(fs.readFileSync(file, 'utf8'), before, 'the armed record on disk is untouched');
  assert.deepEqual(tempEntries(dir), []);
});

test('writeStateStrict read-back verification is real: a different or unreadable sleep section makes it throw', (t) => {
  const dir = scratchDir(t);
  const file = path.join(dir, 'state.json');
  const state = createEmptyState(T);
  armSleep(state, { armedAt: T, countdownSeconds: 20, hostSession: KERNEL_ID });
  writeState(file, state, T + 1);
  const before = fs.readFileSync(file, 'utf8');
  clearSleep(state, { now: T + 50 });

  const realReadFileSync = fs.readFileSync;

  // 1) The read-back shows the OLD armed ticket instead of the consumed state.
  fs.readFileSync = function patchedReadFileSync(target, ...rest) {
    if (String(target) === file) return before;
    return realReadFileSync.call(fs, target, ...rest);
  };
  try {
    assert.throws(() => writeStateStrict(file, state, T + 51), /read-back verification failed: the sleep section/);
  } finally {
    fs.readFileSync = realReadFileSync;
  }
  assert.deepEqual(tempEntries(dir), [], 'no temp file is left behind even after a post-rename failure');

  // 2) The read-back is not valid JSON.
  fs.readFileSync = function patchedReadFileSync(target, ...rest) {
    if (String(target) === file) return '{"sleep":';
    return realReadFileSync.call(fs, target, ...rest);
  };
  try {
    assert.throws(() => writeStateStrict(file, state, T + 52), /read-back verification failed: .* is not valid JSON/);
  } finally {
    fs.readFileSync = realReadFileSync;
  }

  // 3) The read-back parses, but does not hold a state object.
  fs.readFileSync = function patchedReadFileSync(target, ...rest) {
    if (String(target) === file) return 'null';
    return realReadFileSync.call(fs, target, ...rest);
  };
  try {
    assert.throws(() => writeStateStrict(file, state, T + 53), /read-back verification failed: .* does not hold a state object/);
  } finally {
    fs.readFileSync = realReadFileSync;
  }
  assert.deepEqual(tempEntries(dir), []);

  // With an honest read-back the same state is verified and written.
  const ok = writeStateStrict(file, state, T + 54);
  assert.deepEqual(ok, { ok: true, path: file });
  assert.equal(readState(file, T + 55).state.sleep, null);
});

test('writeStateStrict refuses a non-object state without touching the filesystem', (t) => {
  const dir = scratchDir(t);
  const file = path.join(dir, 'state.json');
  for (const bad of [null, undefined, 'state', 42, [], () => {}]) {
    assert.throws(() => writeStateStrict(file, bad, T), TypeError, `state ${label(bad)}`);
  }
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(fs.readdirSync(dir), []);
});

/* ==================================================================== *
 * 5. Cleanup: every scratch directory this file created is gone.
 * ==================================================================== */

test('every scratch directory this file created was removed', () => {
  if (!fs.existsSync(SCRATCH_ROOT)) return;
  const leftovers = fs.readdirSync(SCRATCH_ROOT).filter((name) => name.startsWith(RUN_PREFIX));
  assert.deepEqual(leftovers, []);
});
