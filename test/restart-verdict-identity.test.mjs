/**
 * THE PROCESS-IDENTITY AND CERTIFICATION GUARD (issue #12).
 *
 * THE DEFECT THIS PINS DOWN: the app-mode self-check wrote `result: 'ok'` even
 * when the boot that "verified" the restart was the SAME process (or when the
 * pending record did not say which process it came from). The history could
 * only diagnose that after the fact (`processChanged: false`, `falseSuccess:
 * true`) — it did not stop the success, and it did not stop the snapshot from
 * being stamped as "booted". The restart request was then recorded as
 * `succeeded` although the host had never come back as a new process.
 *
 * THE RULE PINNED HERE:
 *   1. A startup self-check may be `ok` ONLY when the process replacement is a
 *      PROVEN fact: `bootId` and `previousBootId` both non-empty and different.
 *      Same process, missing previous id, missing current id — all non-ok, with
 *      an explicit reason.
 *   2. A backup may be certified as "booted" ONLY by such a proven new process,
 *      with all four startup checks passed and the content fingerprints equal.
 *      Same process / unknown identity gets `certified: false`,
 *      `certifiedBy: 'none'`, no evidence, and a reason naming the identity
 *      failure.
 *   3. New writes can never produce an `ok` record whose `processChanged` is
 *      false: the write guard downgrades it to `failed` before it reaches disk
 *      or the history. `falseSuccess` remains a legacy diagnostic only — old
 *      lines already on disk stay readable.
 *   4. The command-mode probe path (`decideProbeCertification`) is unchanged:
 *      it certifies on equal fingerprints + a health probe answering, because
 *      the caller has already proven the instance is a new boot.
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
  appendRestartHistory,
  BOOT_CHECK_SOURCE,
  buildRestartHistoryRecord,
  buildRestartVerdict,
  decideBootCertification,
  decideBootVerification,
  decideProbeCertification,
  FINGERPRINT_MATCH_EVIDENCE,
  FINGERPRINT_STATES,
  judgeProcessChange,
  judgeStartupProcessIdentity,
  PROCESS_IDENTITY_REASONS,
  PROCESS_IDENTITY_STATES,
  PROBE_CHECK_SOURCE,
  readRestartHistory,
  readRestartVerdict,
  RESTART_CHECK_NAMES,
  RESTART_HISTORY_FILE,
  RESTART_RESULTS,
  RESTART_VERDICT_FILE,
  summarizeRestartVerdict,
  writeRestartVerdict,
} from '../lib/restart-verdict.js'

const CURRENT = 'boot-current'
const PREVIOUS = 'boot-previous'
const SNAPSHOT_FP = 'sha256:' + 'a'.repeat(64)
const OTHER_FP = 'sha256:' + 'b'.repeat(64)

function stateDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ar-identity-'))
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }) } catch {} })
  return dir
}

function fourChecks(patch = {}) {
  return RESTART_CHECK_NAMES.map((name) => ({
    name,
    ok: name in patch ? patch[name] : true,
    detail: name + ' detail',
  }))
}

function okVerdict(patch = {}) {
  return {
    result: RESTART_RESULTS.OK,
    mode: 'app',
    generation: 51,
    requestedAt: 1_700_000_000_000,
    startedAt: 1_700_000_001_000,
    verifiedAt: 1_700_000_009_000,
    bootId: CURRENT,
    previousBootId: PREVIOUS,
    checks: fourChecks(),
    reason: 'the new instance came up and every check passed',
    ...patch,
  }
}

function sameContent() {
  return { snapshotFingerprint: SNAPSHOT_FP, currentFingerprint: SNAPSHOT_FP }
}

/* ------------------------------------------------------------------ *
 * ① judgeStartupProcessIdentity — the one identity judgment.
 * ------------------------------------------------------------------ */

test('a different current and previous boot id is a PROVEN process replacement', () => {
  const identity = judgeStartupProcessIdentity(CURRENT, PREVIOUS)
  assert.equal(identity.changed, true)
  assert.equal(identity.proven, true)
  assert.equal(identity.state, PROCESS_IDENTITY_STATES.REPLACED)
  assert.equal(identity.state, 'replaced')
  assert.equal(identity.reasonCode, PROCESS_IDENTITY_REASONS.REPLACED)
  assert.equal(identity.reason, 'the restart replaced the process')
  assert.equal(identity.currentBootId, CURRENT)
  assert.equal(identity.previousBootId, PREVIOUS)
  assert.equal(judgeProcessChange(CURRENT, PREVIOUS), true, 'the old tri-state judge is unchanged')
})

test('the SAME boot id is the same process — never proven, with an explicit reason', () => {
  const identity = judgeStartupProcessIdentity(CURRENT, CURRENT)
  assert.equal(identity.changed, false)
  assert.equal(identity.proven, false)
  assert.equal(identity.state, 'same-process')
  assert.equal(identity.reasonCode, 'same-process')
  assert.equal(identity.reason, 'the restart did not replace the process')
  assert.equal(identity.currentBootId, CURRENT)
  assert.equal(identity.previousBootId, CURRENT)
  // The old tri-state judge agrees: false (not null).
  assert.equal(judgeProcessChange(CURRENT, CURRENT), false)
  // Whitespace around the same id does not turn it into a new process.
  const padded = judgeStartupProcessIdentity('  ' + CURRENT + '  ', CURRENT)
  assert.equal(padded.changed, false)
  assert.equal(padded.proven, false)
})

test('MISSING previousBootId is unknown — non-proven and says which id was missing', () => {
  for (const missing of [null, undefined, '', '   ']) {
    const identity = judgeStartupProcessIdentity(CURRENT, missing)
    assert.equal(identity.changed, null)
    assert.equal(identity.proven, false)
    assert.equal(identity.state, 'unknown')
    assert.equal(identity.reasonCode, 'previous-boot-id-missing')
    assert.match(identity.reason, /cannot tell whether the restart replaced the process/)
    assert.match(identity.reason, /previousBootId is missing or empty/)
    assert.equal(identity.currentBootId, CURRENT)
    assert.equal(identity.previousBootId, null)
    assert.equal(judgeProcessChange(CURRENT, missing), null)
  }
})

test('MISSING current bootId is unknown — non-proven and says the current id was missing', () => {
  for (const missing of [null, undefined, '', '   ']) {
    const identity = judgeStartupProcessIdentity(missing, PREVIOUS)
    assert.equal(identity.changed, null)
    assert.equal(identity.proven, false)
    assert.equal(identity.state, 'unknown')
    assert.equal(identity.reasonCode, 'current-boot-id-missing')
    assert.match(identity.reason, /cannot tell whether the restart replaced the process/)
    assert.match(identity.reason, /the current bootId is missing or empty/)
    assert.equal(identity.currentBootId, null)
    assert.equal(identity.previousBootId, PREVIOUS)
  }
})

test('BOTH boot ids missing is unknown with its own reason code', () => {
  const identity = judgeStartupProcessIdentity(null, null)
  assert.equal(identity.changed, null)
  assert.equal(identity.proven, false)
  assert.equal(identity.state, 'unknown')
  assert.equal(identity.reasonCode, 'both-boot-ids-missing')
  assert.match(identity.reason, /cannot tell whether the restart replaced the process/)
  assert.match(identity.reason, /both bootId and previousBootId are missing or empty/)
})

/* ------------------------------------------------------------------ *
 * ② decideBootVerification — the unified startup verdict.
 * ------------------------------------------------------------------ */

test('a new process + all four checks passing is ok and allowed to certify', () => {
  const decision = decideBootVerification({
    bootId: CURRENT,
    previousBootId: PREVIOUS,
    checks: fourChecks(),
  })
  assert.equal(decision.ok, true)
  assert.equal(decision.result, RESTART_RESULTS.OK)
  assert.equal(decision.reason, 'the new instance came up and every check passed')
  assert.equal(decision.reasonCode, 'verified')
  assert.equal(decision.processChanged, true)
  assert.equal(decision.processReplaced, true)
  assert.equal(decision.identityState, 'replaced')
  assert.equal(decision.identityReason, 'the restart replaced the process')
  assert.equal(decision.identityReasonCode, 'process-replaced')
  assert.equal(decision.currentBootId, CURRENT)
  assert.equal(decision.previousBootId, PREVIOUS)
  assert.equal(decision.certificationAllowed, true)
  assert.equal(decision.checksOk, true)
  assert.deepEqual(decision.passed, [...RESTART_CHECK_NAMES])
  assert.deepEqual(decision.failed, [])
  assert.deepEqual(decision.missing, [])
  assert.deepEqual(decision.extraFailed, [])
})

test('SAME process + all four checks passing is FAILED and may not certify a backup', () => {
  const decision = decideBootVerification({
    bootId: CURRENT,
    previousBootId: CURRENT,
    checks: fourChecks(),
  })
  assert.equal(decision.ok, false)
  assert.equal(decision.result, RESTART_RESULTS.FAILED)
  assert.equal(decision.reason, 'the restart did not replace the process')
  assert.equal(decision.reasonCode, 'same-process')
  assert.equal(decision.processChanged, false)
  assert.equal(decision.processReplaced, false)
  assert.equal(decision.identityState, 'same-process')
  assert.equal(decision.certificationAllowed, false)
  // The checks themselves did pass — that is exactly why the identity rule has
  // to be a separate gate: passing checks cannot make the same process a reboot.
  assert.equal(decision.checksOk, true)
  assert.deepEqual(decision.failed, [])
})

test('MISSING previousBootId + all four checks passing is FAILED and may not certify', () => {
  const decision = decideBootVerification({
    bootId: CURRENT,
    previousBootId: null,
    checks: fourChecks(),
  })
  assert.equal(decision.ok, false)
  assert.equal(decision.result, RESTART_RESULTS.FAILED)
  assert.equal(decision.reason, 'cannot tell whether the restart replaced the process: previousBootId is missing or empty')
  assert.equal(decision.reasonCode, 'previous-boot-id-missing')
  assert.equal(decision.processChanged, null)
  assert.equal(decision.processReplaced, false)
  assert.equal(decision.identityState, 'unknown')
  assert.equal(decision.certificationAllowed, false)
  assert.equal(decision.checksOk, true)
})

test('MISSING current bootId + all four checks passing is FAILED and may not certify', () => {
  const decision = decideBootVerification({
    bootId: null,
    previousBootId: PREVIOUS,
    checks: fourChecks(),
  })
  assert.equal(decision.ok, false)
  assert.equal(decision.result, RESTART_RESULTS.FAILED)
  assert.equal(decision.reason, 'cannot tell whether the restart replaced the process: the current bootId is missing or empty')
  assert.equal(decision.reasonCode, 'current-boot-id-missing')
  assert.equal(decision.processChanged, null)
  assert.equal(decision.processReplaced, false)
  assert.equal(decision.identityState, 'unknown')
  assert.equal(decision.certificationAllowed, false)
  assert.equal(decision.checksOk, true)
})

test('BOTH boot ids missing + four checks passing is FAILED with the both-missing reason', () => {
  const decision = decideBootVerification({ checks: fourChecks() })
  assert.equal(decision.ok, false)
  assert.equal(decision.result, RESTART_RESULTS.FAILED)
  assert.equal(decision.reasonCode, 'both-boot-ids-missing')
  assert.match(decision.reason, /both bootId and previousBootId are missing or empty/)
  assert.equal(decision.certificationAllowed, false)
  assert.equal(decision.processReplaced, false)
})

test('a proven new process with a FAILING startup check is still failed and cannot certify', () => {
  const decision = decideBootVerification({
    bootId: CURRENT,
    previousBootId: PREVIOUS,
    checks: fourChecks({ plugin: false }),
  })
  assert.equal(decision.ok, false)
  assert.equal(decision.result, RESTART_RESULTS.FAILED)
  assert.equal(decision.reasonCode, 'startup-checks-failed')
  assert.match(decision.reason, /plugin failed/)
  assert.equal(decision.processChanged, true, 'the identity fact stays true')
  assert.equal(decision.processReplaced, true)
  assert.equal(decision.certificationAllowed, false)
  assert.equal(decision.checksOk, false)
  assert.deepEqual(decision.failed, ['plugin'])
})

test('a proven new process missing startup checks is failed — fewer than four is not a pass', () => {
  const partial = decideBootVerification({
    bootId: CURRENT,
    previousBootId: PREVIOUS,
    checks: fourChecks().slice(0, 2),
  })
  assert.equal(partial.ok, false)
  assert.equal(partial.result, RESTART_RESULTS.FAILED)
  assert.equal(partial.certificationAllowed, false)
  assert.deepEqual(partial.missing, ['plugin', 'recovery'])
  assert.match(partial.reason, /did not run: plugin, recovery/)

  for (const checks of [[], null, undefined]) {
    const empty = decideBootVerification({ bootId: CURRENT, previousBootId: PREVIOUS, checks })
    assert.equal(empty.ok, false, 'no checks ran -> not ok')
    assert.equal(empty.certificationAllowed, false)
    assert.deepEqual(empty.missing, [...RESTART_CHECK_NAMES])
  }
})

test('a proven new process with an extra failing or contradictory check is failed', () => {
  const extra = decideBootVerification({
    bootId: CURRENT,
    previousBootId: PREVIOUS,
    checks: [...fourChecks(), { name: 'cookies', ok: false, detail: 'cookie clear failed' }],
  })
  assert.equal(extra.ok, false)
  assert.equal(extra.certificationAllowed, false)
  assert.deepEqual(extra.extraFailed, ['cookies'])
  assert.match(extra.reason, /cookies/)

  const twice = decideBootVerification({
    bootId: CURRENT,
    previousBootId: PREVIOUS,
    checks: [...fourChecks(), { name: 'routes', ok: false, detail: 'a second routes check failed' }],
  })
  assert.equal(twice.ok, false, 'a report that disagrees with itself is not a pass')
  assert.equal(twice.certificationAllowed, false)
  assert.deepEqual(twice.failed, ['routes'])
})

test('decideBootVerification never claims ok without proven replacement (matrix)', () => {
  const cases = [
    { bootId: CURRENT, previousBootId: CURRENT },
    { bootId: CURRENT, previousBootId: null },
    { bootId: null, previousBootId: PREVIOUS },
    { bootId: '', previousBootId: '' },
    { bootId: undefined, previousBootId: PREVIOUS },
    { bootId: CURRENT, previousBootId: undefined },
  ]
  for (const ids of cases) {
    const decision = decideBootVerification({ ...ids, checks: fourChecks() })
    assert.notEqual(decision.result, RESTART_RESULTS.OK, JSON.stringify(ids))
    assert.equal(decision.ok, false)
    assert.equal(decision.certificationAllowed, false)
    assert.equal(decision.processReplaced, false)
    assert.equal(typeof decision.reason, 'string')
    assert.ok(decision.reason.length > 0)
  }
})

/* ------------------------------------------------------------------ *
 * ③ decideBootCertification — the backup-certification guard.
 * ------------------------------------------------------------------ */

test('a proven new process + four checks + equal fingerprints certifies as full-checks', () => {
  const decision = decideBootCertification(fourChecks(), {
    ...sameContent(),
    bootId: CURRENT,
    previousBootId: PREVIOUS,
  })
  assert.equal(decision.certified, true)
  assert.equal(decision.certifiedBy, BOOT_CHECK_SOURCE)
  assert.equal(decision.certifiedBy, 'full-checks')
  assert.equal(decision.certificationEvidence, FINGERPRINT_MATCH_EVIDENCE)
  assert.equal(decision.certificationEvidence, 'fingerprint-match')
  assert.equal(decision.fingerprintState, FINGERPRINT_STATES.EQUAL)
  assert.equal(decision.fingerprintsEqual, true)
  assert.equal(decision.processChanged, true)
  assert.equal(decision.processReplaced, true)
  assert.equal(decision.identityState, 'replaced')
  assert.equal(decision.identityReason, 'the restart replaced the process')
  assert.equal(decision.currentBootId, CURRENT)
  assert.equal(decision.previousBootId, PREVIOUS)
  assert.match(decision.reason, /all four startup checks passed/)
  assert.match(decision.reason, /exactly the configuration the snapshot holds/)
  assert.match(decision.reason, /it is a new process/)
})

test('SAME process refuses backup certification even when checks and fingerprints pass', () => {
  const decision = decideBootCertification(fourChecks(), {
    ...sameContent(),
    bootId: CURRENT,
    previousBootId: CURRENT,
  })
  assert.equal(decision.certified, false)
  assert.equal(decision.certifiedBy, 'none')
  assert.equal(decision.certificationEvidence, null)
  assert.equal(decision.processChanged, false)
  assert.equal(decision.processReplaced, false)
  assert.equal(decision.identityState, 'same-process')
  assert.equal(decision.identityReason, 'the restart did not replace the process')
  assert.equal(decision.identityReasonCode, 'same-process')
  assert.equal(decision.fingerprintsEqual, true, 'the content was fine — the process was not new')
  assert.deepEqual(decision.failed, [], 'the four checks were fine too')
  assert.match(decision.reason, /^the copy stays unproven: /)
  assert.match(decision.reason, /the restart did not replace the process/)
})

test('MISSING previousBootId refuses backup certification with the previous-id reason', () => {
  const decision = decideBootCertification(fourChecks(), {
    ...sameContent(),
    bootId: CURRENT,
  })
  assert.equal(decision.certified, false)
  assert.equal(decision.certifiedBy, 'none')
  assert.equal(decision.certificationEvidence, null)
  assert.equal(decision.processChanged, null)
  assert.equal(decision.processReplaced, false)
  assert.equal(decision.identityState, 'unknown')
  assert.equal(decision.identityReasonCode, 'previous-boot-id-missing')
  assert.match(decision.reason, /previousBootId is missing or empty/)
})

test('MISSING current bootId refuses backup certification with the current-id reason', () => {
  const decision = decideBootCertification(fourChecks(), {
    ...sameContent(),
    previousBootId: PREVIOUS,
  })
  assert.equal(decision.certified, false)
  assert.equal(decision.certifiedBy, 'none')
  assert.equal(decision.certificationEvidence, null)
  assert.equal(decision.processChanged, null)
  assert.equal(decision.processReplaced, false)
  assert.equal(decision.identityState, 'unknown')
  assert.equal(decision.identityReasonCode, 'current-boot-id-missing')
  assert.match(decision.reason, /the current bootId is missing or empty/)
})

test('the OLD call shape (no boot identity at all) certifies nothing', () => {
  const decision = decideBootCertification(fourChecks(), sameContent())
  assert.equal(decision.certified, false, 'missing identity is unknown, and unknown refuses')
  assert.equal(decision.certifiedBy, 'none')
  assert.equal(decision.certificationEvidence, null)
  assert.equal(decision.processReplaced, false)
  assert.equal(decision.identityState, 'unknown')
  assert.equal(decision.identityReasonCode, 'both-boot-ids-missing')
  assert.match(decision.reason, /^the copy stays unproven: /)
  assert.match(decision.reason, /both bootId and previousBootId are missing or empty/)
})

test('a proven new process but mismatched content still refuses, with the content reason first', () => {
  const decision = decideBootCertification(fourChecks(), {
    snapshotFingerprint: SNAPSHOT_FP,
    currentFingerprint: OTHER_FP,
    bootId: CURRENT,
    previousBootId: PREVIOUS,
  })
  assert.equal(decision.certified, false)
  assert.equal(decision.certifiedBy, 'none')
  assert.equal(decision.certificationEvidence, null)
  assert.equal(decision.processChanged, true)
  assert.equal(decision.processReplaced, true)
  assert.equal(decision.fingerprintState, FINGERPRINT_STATES.MISMATCH)
  assert.match(decision.reason, /the configuration was changed between the two boots/)
  assert.doesNotMatch(decision.reason, /cannot tell whether the restart replaced the process/)
  assert.doesNotMatch(decision.reason, /did not replace the process/)
})

test('a proven new process with missing or failing checks still refuses certification', () => {
  const partial = decideBootCertification(fourChecks().slice(0, 2), {
    ...sameContent(),
    bootId: CURRENT,
    previousBootId: PREVIOUS,
  })
  assert.equal(partial.certified, false)
  assert.equal(partial.certifiedBy, 'none')
  assert.equal(partial.certificationEvidence, null)
  assert.equal(partial.processReplaced, true)
  assert.deepEqual(partial.missing, ['plugin', 'recovery'])
  assert.match(partial.reason, /did not run: plugin, recovery/)

  const failing = decideBootCertification(fourChecks({ routes: false }), {
    ...sameContent(),
    bootId: CURRENT,
    previousBootId: PREVIOUS,
  })
  assert.equal(failing.certified, false)
  assert.equal(failing.certificationEvidence, null)
  assert.deepEqual(failing.failed, ['routes'])
})

/* ------------------------------------------------------------------ *
 * ④ decideProbeCertification — the probe path is unchanged.
 * ------------------------------------------------------------------ */

test('the health-probe path still certifies on equal fingerprints, without process ids', () => {
  const decision = decideProbeCertification(sameContent())
  assert.equal(decision.certified, true)
  assert.equal(decision.certifiedBy, PROBE_CHECK_SOURCE)
  assert.equal(decision.certifiedBy, 'command-probe')
  assert.equal(decision.certificationEvidence, 'fingerprint-match')
  assert.equal(decision.fingerprintState, FINGERPRINT_STATES.EQUAL)
  assert.equal(decision.fingerprintsEqual, true)
  assert.equal(
    decision.reason,
    'the health probe answered and this boot runs exactly the configuration the snapshot holds (sha256:aaaaa)',
  )
  // No process gate was added to the probe decision: it keeps its old shape.
  assert.equal('processReplaced' in decision, false)
  assert.equal('certificationAllowed' in decision, false)
})

test('decideProbeCertification is NOT an identity gate — callers must prove the responder is a new boot first', () => {
  // CONTRACT (issue #12, review F1): this function answers ONLY "are the two
  // content fingerprints equal?". It takes no boot ids and ignores identity-like
  // extra properties by design. The PRECONDITION lives at the caller: the health
  // probe must have returned a new-instance bootId that is non-empty and
  // DIFFERENT from the old instance's expectedBootId; a same-boot-id / unknown
  // response must be rejected before this function is ever called. This test
  // pins that there is no hidden identity gate here to be mistaken for one.
  const withIdentityExtras = decideProbeCertification({
    ...sameContent(),
    bootId: CURRENT,
    previousBootId: CURRENT,
  })
  assert.equal(
    withIdentityExtras.certified,
    true,
    'the probe decision ignores boot ids — it is a content gate, not an identity gate',
  )
  assert.equal('processReplaced' in withIdentityExtras, false)
  assert.equal('identityState' in withIdentityExtras, false)

  // WHERE the identity gate actually lives: the startup paths refuse the same
  // process / unknown identity even when checks and content fingerprints pass.
  assert.equal(judgeProcessChange(CURRENT, CURRENT), false)
  const startup = decideBootVerification({
    bootId: CURRENT,
    previousBootId: CURRENT,
    checks: fourChecks(),
  })
  assert.equal(startup.ok, false)
  assert.equal(startup.processReplaced, false)
  assert.equal(startup.certificationAllowed, false)
  const cert = decideBootCertification(fourChecks(), {
    ...sameContent(),
    bootId: CURRENT,
    previousBootId: CURRENT,
  })
  assert.equal(cert.certified, false)
  assert.equal(cert.processReplaced, false)
  assert.equal(cert.certificationEvidence, null)
})

test('the health-probe path still refuses changed or missing fingerprints', () => {
  const mismatch = decideProbeCertification({ snapshotFingerprint: SNAPSHOT_FP, currentFingerprint: OTHER_FP })
  assert.equal(mismatch.certified, false)
  assert.equal(mismatch.certifiedBy, 'none')
  assert.equal(mismatch.certificationEvidence, null)
  assert.equal(mismatch.fingerprintState, FINGERPRINT_STATES.MISMATCH)

  const missing = decideProbeCertification({ snapshotFingerprint: SNAPSHOT_FP })
  assert.equal(missing.certified, false)
  assert.equal(missing.certifiedBy, 'none')
  assert.equal(missing.fingerprintState, FINGERPRINT_STATES.CURRENT_MISSING)

  const none = decideProbeCertification()
  assert.equal(none.certified, false)
  assert.equal(none.fingerprintState, FINGERPRINT_STATES.BOTH_MISSING)
})

/* ------------------------------------------------------------------ *
 * ⑤ THE WRITE GUARD — new records can never be ok + same process.
 * ------------------------------------------------------------------ */

test('buildRestartVerdict downgrades an unproven ok record and names the reason', () => {
  for (const [patch, pattern] of [
    [{ bootId: CURRENT, previousBootId: CURRENT }, /the restart did not replace the process/],
    [{ bootId: CURRENT, previousBootId: null }, /previousBootId is missing or empty/],
    [{ bootId: null, previousBootId: PREVIOUS }, /the current bootId is missing or empty/],
    [{ bootId: null, previousBootId: null }, /both bootId and previousBootId are missing or empty/],
  ]) {
    const input = okVerdict(patch)
    const record = buildRestartVerdict(input)
    assert.equal(record.result, RESTART_RESULTS.FAILED, JSON.stringify(patch))
    assert.match(record.reason, pattern)
    assert.equal(record.bootId, patch.bootId)
    assert.equal(record.previousBootId, patch.previousBootId)
    assert.equal(input.result, RESTART_RESULTS.OK, 'the caller input is not mutated')
  }
})

test('buildRestartVerdict keeps a proven ok record ok, and leaves pending/failed alone', () => {
  const ok = buildRestartVerdict(okVerdict())
  assert.equal(ok.result, RESTART_RESULTS.OK)
  assert.equal(ok.reason, 'the new instance came up and every check passed')

  const pending = buildRestartVerdict({
    result: RESTART_RESULTS.PENDING,
    bootId: null,
    previousBootId: PREVIOUS,
    reason: 'waiting for the new instance',
  })
  assert.equal(pending.result, RESTART_RESULTS.PENDING, 'pending is not a false success')
  assert.equal(pending.reason, 'waiting for the new instance')

  const failed = buildRestartVerdict({
    result: RESTART_RESULTS.FAILED,
    bootId: CURRENT,
    previousBootId: CURRENT,
    reason: 'listener failed',
  })
  assert.equal(failed.result, RESTART_RESULTS.FAILED)
  assert.equal(failed.reason, 'listener failed', 'a failed record keeps its own reason')
})

test('writeRestartVerdict never persists ok + same process in the verdict or the history', (t) => {
  const dir = stateDir(t)
  writeRestartVerdict(dir, okVerdict({ bootId: CURRENT, previousBootId: CURRENT }))

  const stored = JSON.parse(fs.readFileSync(path.join(dir, RESTART_VERDICT_FILE), 'utf8'))
  assert.equal(stored.result, RESTART_RESULTS.FAILED)
  assert.equal(stored.reason, 'the restart did not replace the process')
  assert.equal(stored.bootId, CURRENT)
  assert.equal(stored.previousBootId, CURRENT)

  const [entry] = readRestartHistory(dir)
  assert.equal(entry.result, RESTART_RESULTS.FAILED)
  assert.equal(entry.processChanged, false)
  assert.equal(entry.falseSuccess, false, 'no new false success can be produced')
  assert.equal(entry.checksOk, true, 'the checks passed — the failure is the process identity')
})

test('writeRestartVerdict never persists ok with a missing previous or current boot id', (t) => {
  for (const patch of [
    { bootId: CURRENT, previousBootId: null },
    { bootId: null, previousBootId: PREVIOUS },
  ]) {
    const dir = stateDir(t)
    writeRestartVerdict(dir, okVerdict(patch))
    const stored = readRestartVerdict(dir)
    assert.equal(stored.result, RESTART_RESULTS.FAILED, JSON.stringify(patch))
    assert.match(stored.reason, /cannot tell whether the restart replaced the process/)
    const [entry] = readRestartHistory(dir)
    assert.equal(entry.processChanged, null)
    assert.equal(entry.falseSuccess, false)
  }
})

test('buildRestartHistoryRecord and appendRestartHistory also refuse to create a new false success', (t) => {
  const built = buildRestartHistoryRecord(okVerdict({ bootId: CURRENT, previousBootId: CURRENT }), { now: 99 })
  assert.equal(built.result, RESTART_RESULTS.FAILED)
  assert.equal(built.processChanged, false)
  assert.equal(built.falseSuccess, false)
  assert.equal(built.reason, 'the restart did not replace the process')

  const dir = stateDir(t)
  appendRestartHistory(dir, okVerdict({ bootId: CURRENT, previousBootId: CURRENT }))
  const [entry] = readRestartHistory(dir)
  assert.equal(entry.result, RESTART_RESULTS.FAILED)
  assert.equal(entry.falseSuccess, false)

  // A normal new-process ok record still writes ok + processChanged true.
  const goodDir = stateDir(t)
  appendRestartHistory(goodDir, okVerdict())
  const [good] = readRestartHistory(goodDir)
  assert.equal(good.result, RESTART_RESULTS.OK)
  assert.equal(good.processChanged, true)
  assert.equal(good.falseSuccess, false)
})

test('no newly written ok record can carry falseSuccess (matrix)', (t) => {
  for (const patch of [
    {},
    { bootId: CURRENT, previousBootId: CURRENT },
    { bootId: CURRENT, previousBootId: null },
    { bootId: null, previousBootId: PREVIOUS },
    { bootId: null, previousBootId: null },
  ]) {
    const dir = stateDir(t)
    writeRestartVerdict(dir, okVerdict(patch))
    const [entry] = readRestartHistory(dir)
    assert.equal(entry.falseSuccess, false, JSON.stringify(patch))
    if (entry.result === RESTART_RESULTS.OK) {
      assert.equal(entry.processChanged, true, 'ok implies a proven process change')
    }
  }
})

/* ------------------------------------------------------------------ *
 * ⑥ OLD RECORDS STAY READABLE — diagnostics, not rewritten history.
 * ------------------------------------------------------------------ */

test('an OLD ok record written by a previous version stays readable as recorded', (t) => {
  const dir = stateDir(t)
  const oldRecord = okVerdict({ bootId: CURRENT, previousBootId: CURRENT, reason: 'the new instance came up and every check passed' })
  fs.writeFileSync(path.join(dir, RESTART_VERDICT_FILE), JSON.stringify(oldRecord, null, 2) + '\n', 'utf8')

  const read = readRestartVerdict(dir)
  assert.ok(read, 'the old record can still be read')
  assert.equal(read.result, RESTART_RESULTS.OK, 'reading does not rewrite what was recorded')
  assert.equal(read.bootId, CURRENT)
  assert.equal(read.previousBootId, CURRENT)
  assert.equal(judgeProcessChange(read.bootId, read.previousBootId), false, 'and the diagnostic still sees same-process')

  const summary = summarizeRestartVerdict(read)
  assert.equal(summary.result, RESTART_RESULTS.OK, 'the summary reports the old record as recorded')

  // The old shape is still complete: no field disappeared.
  for (const field of ['result', 'bootId', 'previousBootId', 'checks', 'snapshot', 'reason', 'executionEntered', 'settledBy']) {
    assert.ok(field in read, 'old record keeps ' + field)
  }
})

test('an OLD history line with processChanged false / falseSuccess true stays readable', (t) => {
  const dir = stateDir(t)
  const legacyLine = {
    recordedAt: 1_700_000_010_000,
    result: RESTART_RESULTS.OK,
    bootId: CURRENT,
    previousBootId: CURRENT,
    processChanged: false,
    falseSuccess: true,
    checks: fourChecks(),
    checksOk: true,
    failedChecks: [],
  }
  fs.writeFileSync(path.join(dir, RESTART_HISTORY_FILE), JSON.stringify(legacyLine) + '\n', 'utf8')

  const [entry] = readRestartHistory(dir)
  assert.equal(entry.result, RESTART_RESULTS.OK)
  assert.equal(entry.processChanged, false)
  assert.equal(entry.falseSuccess, true, 'legacy diagnostics are not rewritten on read')
})
