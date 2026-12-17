/**
 * dsh-autorestart — THE RECOVERY BUS (2026-12-13, restart cycle, step 5).
 *
 * WHY THIS FILE EXISTS
 *
 * The recovery of the sessions is this plugin's business. What happens to the
 * OTHER plugins after a restart is THEIRS: a plugin with its own state (a
 * memory plugin, a task board, a client cache) has to put its own house in
 * order when the host comes back, and it must not need this plugin to know
 * that it exists.
 *
 * So the plugin does two things, and only two:
 *
 *   1. it BROADCASTS once, when the recovery phase is over:
 *      `ctx.emit('continuum/recovered', payload)` - with
 *      `{bootId, generation, at, interruptedSessions[], recoveredSessions[]}`.
 *      The broadcast happens EXACTLY ONCE per boot, even when there was
 *      nothing to recover: "the phase is over" is a fact worth saying, and a
 *      listener that waits for it must not wait for ever.
 *
 *   2. it offers an OPTIONAL SERVICE, `continuumRecovery`, with ONE method:
 *      `registerParticipant({name, order, recover})`. A participant is called
 *      after the broadcast, in `order` (lower first), with the payload.
 *
 * THE RESTART PLUGIN KNOWS NO CONCRETE PLUGIN. It never names a participant,
 * never asks for one, and never waits for one: a participant that throws is a
 * WARNING, never a failure of the recovery.
 *
 * THE SWITCH (`recoveryParticipants.enabled`, default false) SAYS WHETHER THE
 * PARTICIPANTS ARE CALLED - and nothing else. The service is registered and
 * the broadcast happens either way, so a plugin that is installed can
 * register itself and be ready before anybody turns the switch on (a switch
 * that also unregistered the service would make "installed" mean "invisible").
 *
 * ESM only, Node builtins only. No DSH / npm imports.
 */

import fs from 'node:fs'
import path from 'node:path'

/** THE EVENT THE RECOVERY IS ANNOUNCED WITH. */
export const RECOVERED_EVENT = 'continuum/recovered'

/** THE NAME OF THE OPTIONAL SERVICE. */
export const RECOVERY_SERVICE = 'continuumRecovery'

/** THE RECORD OF THE LAST RECOVERY, inside the state directory. */
export const LAST_RECOVERY_FILE = 'last-recovery.json'

/**
 * THE ACTIONS THAT MEAN "THIS SESSION IS BACK".
 *
 * The recovery of a session ends with one of several actions, and only some
 * of them mean the session was really resumed: `resume-via-prompt` (it was
 * prompted again), `resume-disarmed-goal` / `resume-paused-goal` / `rearm-goal`
 * (its goal was armed again). The others say what did NOT happen
 * (`nothing`, `goal-stopped`, `context-overflow`, `prompt-failed`, ...).
 *
 * THE RULE IS HERE, IN ONE PLACE: "which sessions are recovered" must have
 * one answer in the plugin, not one per reader.
 *
 * @param {unknown} action
 * @returns {boolean}
 */
export function isRecoveredAction(action) {
  if (typeof action !== 'string' || action === '') return false
  if (action === 'rearm-goal') return true
  // THE MESSAGE THAT WAS ACTUALLY SENT (2026-12-13, t26 — review F3).
  //
  // `prompt-continuation` is the action of the ordinary success path — the
  // continuation message went out through `followup()` / `prompt()`. It does not
  // start with `resume-`, so the old rule did not count it, and a boot that
  // REALLY woke a session reported `recoveredSessions: []`. The user then read
  // "nothing was recovered" while holding the message in their hand.
  if (action === 'prompt-continuation') return true
  // THE MESSAGE WENT OUT, ONLY THE GOAL LOOKUP FAILED (t58, F10): `goal-lookup-failed`
  // is the ordinary continuation path whose goals.get() did not answer — the
  // followup() had ALREADY been accepted when this action is written (the
  // prompt-failed paths return `prompt-failed` instead). The message was in the
  // user's hand while the file said "not recovered" — the same shape as t26/F3.
  if (action === 'goal-lookup-failed') return true
  // THE HOST WOKE IT FIRST, AND THAT IS STILL A WAKE (t26 / F3): if the agent was
  // already live when we looked, the session is up — we record that we looked
  // and found it awake, instead of leaving no trace at all.
  if (action === 'already-live') return true
  return action.startsWith('resume-')
}

/**
 * THE SESSIONS A RECOVERY ACTUALLY BROUGHT BACK.
 *
 * @param {object[]} results the results of the recovery pass
 * @returns {string[]} the session ids, in the order the recovery found them
 */
export function recoveredSessionIdsOf(results) {
  if (!Array.isArray(results)) return []
  const ids = []
  for (const result of results) {
    if (result === null || typeof result !== 'object') continue
    const sessionId = typeof result.sessionId === 'string' ? result.sessionId : ''
    if (sessionId === '') continue
    if (!isRecoveredAction(result.action)) continue
    ids.push(sessionId)
  }
  return ids
}

/**
 * THE PAYLOAD OF THE ANNOUNCEMENT.
 *
 * The shape IS the contract: a listener may rely on these five fields.
 *
 * @param {{
 *   bootId?: string|null,
 *   generation?: number|null,
 *   at?: number,
 *   interruptedSessions?: string[],
 *   recoveredSessions?: string[],
 * }} [input]
 * @returns {{ bootId: string, generation: number, at: number, interruptedSessions: string[], recoveredSessions: string[] }}
 */
export function recoveryPayload(input = {}) {
  const source = input !== null && typeof input === 'object' ? input : {}
  const list = (value) => (Array.isArray(value)
    ? value.filter((item) => typeof item === 'string' && item !== '')
    : [])
  return {
    bootId: typeof source.bootId === 'string' ? source.bootId : '',
    generation: Number.isFinite(Number(source.generation)) ? Number(source.generation) : 0,
    at: Number.isFinite(Number(source.at)) ? Number(source.at) : Date.now(),
    interruptedSessions: list(source.interruptedSessions),
    recoveredSessions: list(source.recoveredSessions),
  }
}

/**
 * ONE PARTICIPANT, IN THE SHAPE THE BUS CALLS IT.
 *
 * @param {unknown} spec what the participant registered
 * @returns {{ name: string, order: number, recover: Function }|null} null when it is not usable
 */
export function normalizeParticipant(spec) {
  if (spec === null || typeof spec !== 'object') return null
  const recover = typeof spec.recover === 'function' ? spec.recover : null
  if (recover === null) return null
  const name = typeof spec.name === 'string' && spec.name.trim() !== ''
    ? spec.name.trim()
    : 'unnamed-participant'
  const order = Number.isFinite(Number(spec.order)) ? Number(spec.order) : 0
  // A PARTICIPANT THAT BRINGS ITS OWN SWITCH (2026-12-13, t16). The bus switch
  // (`recoveryParticipants.enabled`) is for plugins that register from OUTSIDE:
  // it is off by default because this plugin cannot know whether a stranger is
  // ready. A participant declared `always` is called on ITS OWN condition - that
  // is how the built-in one works by default without forcing strangers in.
  const always = spec.always === true
  return { name, order, recover, always }
}

/**
 * THE ORDER OF THE PARTICIPANTS.
 *
 * Lower `order` first. The sort is STABLE, so two participants with the same
 * order keep the order they registered in - the registration order is a
 * sensible tie-break, and it is the same on every run.
 *
 * @param {{order: number}[]} participants
 * @returns {{order: number}[]}
 */
export function participantsInOrder(participants) {
  if (!Array.isArray(participants)) return []
  return participants.slice().sort((a, b) => {
    const left = Number.isFinite(Number(a?.order)) ? Number(a.order) : 0
    const right = Number.isFinite(Number(b?.order)) ? Number(b.order) : 0
    return left - right
  })
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function errorText(value) {
  if (value !== null && typeof value === 'object' && typeof value.message === 'string' && value.message !== '') {
    return value.message
  }
  return String(value)
}

/**
 * THE RECOVERY BUS.
 *
 * @param {object} [options]
 * @param {any} [options.ctx] the plugin's context (the broadcast and the service)
 * @param {object} [options.log] where the warnings go
 * @param {string} [options.stateDir] where `last-recovery.json` is written
 * @param {boolean|(() => boolean)} [options.enabled] whether the participants are CALLED
 * @param {() => number} [options.now] the clock (a test replaces it)
 * @returns {{
 *   service: { registerParticipant: (spec: object) => object|null },
 *   participants: () => object[],
 *   failures: () => object[],
 *   broadcast: (payload: object) => Promise<object>,
 * }}
 */
export function createRecoveryBus(options = {}) {
  const ctx = options.ctx !== null && typeof options.ctx === 'object' ? options.ctx : null
  const log = options.log !== null && typeof options.log === 'object'
    ? options.log
    : { info() {}, warn() {} }
  const stateDir = typeof options.stateDir === 'string' ? options.stateDir.trim() : ''
  const now = typeof options.now === 'function' ? options.now : () => Date.now()
  const enabled = options.enabled

  /** WHAT HAPPENED WHEN EACH PARTICIPANT WAS REGISTERED (t24). */
  let registrationLog = []

  /** THE PARTICIPANTS, IN THE ORDER THEY WERE REGISTERED. */
  const participants = []
  /** WHAT WENT WRONG IN THE LAST BROADCAST. */
  let failures = []
  /** THE RESULT OF THE LAST BROADCAST. */
  let lastResult = null

  /**
   * ARE THE PARTICIPANTS CALLED?
   *
   * The switch is read AT BROADCAST TIME, so a row that is edited while the
   * host runs is honoured without a restart.
   *
   * @returns {boolean}
   */
  /**
   * REGISTRATION THAT CANNOT LOSE THE RACE (2026-12-13, t26 — review F1).
   *
   * THE FIELD REPORT: `participants.registered: []` on a real boot, while the
   * plugin does register its built-in participant. Whatever the reason (an
   * instance created twice, a registration that ran after the first broadcast,
   * a throw nobody saw), the ANSWER IS NOT TO GUESS: it is to make the roster
   * complete BY THE TIME anybody reads it.
   *
   * `prepare` is called at the START of every broadcast, before the roster is
   * read. The plugin puts its registration there, idempotently, so the order of
   * "apply() returned" and "the first announcement happened" stops mattering.
   *
   * @returns {void}
   */
  const runPrepare = () => {
    // THE PREPARE HOOK IS A CREATION OPTION, NOT A SERVICE METHOD (t26 / F1):
  // the published service has exactly one method, and that contract is pinned.
  const prepare = options.prepare
    if (typeof prepare !== 'function') return
    try {
      prepare({ register: registerParticipant, participants: () => participants.slice() })
    } catch (error) {
      log.warn('the recovery bus prepare hook failed:', errorText(error))
      registrationLog.push({ name: 'prepare', order: null, always: false, via: 'prepare-threw', at: now(), error: errorText(error) })
    }
  }

  const participantsEnabled = () => {
    if (typeof enabled === 'function') {
      try {
        return enabled() === true
      } catch {
        return false
      }
    }
    return enabled === true
  }

  /**
   * REGISTER A PARTICIPANT.
   *
   * A participant that cannot be used (no `recover`) is refused with a
   * warning - never with a throw: a broken plugin must not be able to break
   * the registration of a good one.
   *
   * @param {{ name?: string, order?: number, recover?: Function }} spec
   * @returns {{ name: string, order: number, recover: Function }|null}
   */
  const registerParticipant = (spec, via = 'direct') => {
    if (participants.some((existing) => existing.name === (spec && spec.name))) {
      // IDEMPOTENT (t26 / F1): the same participant may be offered twice (boot
      // wiring + the lazy prepare hook). Twice is not an error and must not
      // produce two calls.
      return participants.find((existing) => existing.name === spec.name)
    }
    const participant = normalizeParticipant(spec)
    if (participant === null) {
      log.warn('a recovery participant was refused: it has no `recover` function')
      // A REFUSAL IS RECORDED (t24): "nobody was called" must never be the only
      // evidence that a registration was attempted.
      registrationLog.push({ name: 'refused', order: null, always: false, at: now(), error: 'no recover function' })
      return null
    }
    participants.push(participant)
    registrationLog.push({ name: participant.name, order: participant.order, always: participant.always === true, via: typeof via === 'string' ? via : 'direct', at: now() })
    log.info('a recovery participant registered', { name: participant.name, order: participant.order, always: participant.always === true })
    return participant
  }

  /**
   * WRITE THE RECORD OF WHAT HAPPENED.
   *
   * It is written on EVERY broadcast - not only when something failed - so
   * the file always describes THIS boot and a reader never mistakes an old
   * failure for a new one.
   *
   * @param {object} record
   * @returns {boolean} whether the record was written
   */
  const writeRecord = (record) => {
    if (stateDir === '') return false
    const file = path.join(stateDir, LAST_RECOVERY_FILE)
    try {
      fs.mkdirSync(stateDir, { recursive: true })
      const temporary = file + '.tmp'
      fs.writeFileSync(temporary, JSON.stringify(record, null, 2) + '\n', 'utf8')
      fs.renameSync(temporary, file)
      return true
    } catch (error) {
      log.warn('the recovery record could not be written:', errorText(error))
      return false
    }
  }

  /**
   * ANNOUNCE THE RECOVERY, AND CALL THE PARTICIPANTS.
   *
   * THE BROADCAST COMES FIRST: a listener of the event hears about the
   * recovery even when the participants are switched off, and even when
   * there was nothing to recover.
   *
   * @param {object} payload
   * @param {{ extra?: object }} [options] `extra` is merged into the record -
   *   the things THIS plugin knows about the boot that are not a participant's
   *   business (t20: the boot's wake rule)
   * @returns {Promise<{ emitted: boolean, called: object[], failures: object[] }>}
   */
  const broadcast = async (payload, callOptions = {}) => {
    // THE ROSTER IS COMPLETED BEFORE ANYBODY READS IT (t26 / F1).
    runPrepare()
    const message = recoveryPayload(payload)
    failures = []
    const called = []
    // ① THE BROADCAST. A listener that throws is the listener's problem: it
    // must not turn the recovery into a failure.
    let emitted = false
    try {
      if (ctx !== null && typeof ctx.emit === 'function') {
        ctx.emit(RECOVERED_EVENT, message)
        emitted = true
      }
    } catch (error) {
      log.warn('a listener of the recovery event threw:', errorText(error))
    }
    // ② THE PARTICIPANTS. The switch decides for the ones that registered from
    // OUTSIDE; a participant that carries `always` is asked on its own
    // condition (t16), so the built-in one works by default.
    const switchedOn = participantsEnabled()
    {
      for (const participant of participantsInOrder(participants)) {
        if (participant.always !== true && !switchedOn) continue
        try {
          // WHAT THE PARTICIPANT REPORTS is kept with its line in the record:
          // "it ran" and "it did something" are two different facts, and the
          // five numbers of the team scan are the second one.
          const detail = await participant.recover(message)
          called.push({ name: participant.name, order: participant.order, ok: true, detail: detail ?? null })
        } catch (error) {
          // A PARTICIPANT THAT THROWS IS A WARNING. The recovery of the
          // sessions already happened; a participant that cannot restore its
          // own state does not unmake that.
          log.warn(`the recovery participant "${participant.name}" failed:`, errorText(error))
          const failure = {
            name: participant.name,
            order: participant.order,
            error: errorText(error),
            at: now(),
          }
          failures.push(failure)
          called.push({ name: participant.name, order: participant.order, ok: false })
        }
      }
    }
    // ③ THE RECORD.
    // THE EXTRA FACTS OF THIS BOOT (2026-12-13, t20). Merged LAST, and only the
    // plain ones: a caller cannot rewrite the recovery lists this way, because
    // those are written FIRST above.
    const extra = callOptions !== null && typeof callOptions === 'object' && callOptions.extra !== null && typeof callOptions.extra === 'object'
      ? callOptions.extra
      : {}
    // WHY NOBODY RAN IS PART OF THE ANSWER (2026-12-13, t24). The field report
    // was a record that said `called: []` and nothing else: no roster, no
    // reason, so "was it not registered, or did the switch hide it?" could not
    // be answered from the file. Both are in it now.
    const participantsRecord = {
      registered: registrationLog.slice(),
      switchedOn,
      calledCount: called.length,
      warning: called.length === 0
        ? (participants.length === 0
            ? 'no recovery participant was registered for this boot: nothing could be called'
            : 'participants were registered but none was called (the switch is off and none carries always)')
        : null,
    }
    writeRecord({
      at: message.at,
      bootId: message.bootId,
      generation: message.generation,
      emitted,
      interruptedSessions: message.interruptedSessions,
      recoveredSessions: message.recoveredSessions,
      participantsEnabled: participantsEnabled(),
      participants: participantsRecord,
      called,
      failures,
      ...extra,
    })
    lastResult = { emitted, called, failures, participants: participantsRecord }
    return lastResult
  }

  return {
    // THE SERVICE OTHER PLUGINS USE. The name and the shape are the contract.
    service: {
      registerParticipant,
    },
    participants: () => participants.slice(),
    failures: () => failures.slice(),
    lastResult: () => lastResult,
    broadcast,
  }
}
