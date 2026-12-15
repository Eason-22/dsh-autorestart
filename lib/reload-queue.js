/**
 * dsh-autorestart — THE ONE DOOR A RELOAD GOES THROUGH (2026-12-13, step 4).
 *
 * WHY THIS FILE EXISTS
 *
 * The host's hot reload refuses to run inside itself: `runExclusive()` keeps the
 * transaction in an AsyncLocalStorage store and THROWS when it is entered while
 * that store is already there ("HMR transactions cannot be nested"). A tool that
 * reloads from inside a reload is therefore a tool that fails - and it fails in
 * the one place where the user is waiting for the change to take effect.
 *
 * The old code called `hmr.runExclusive(...)` from the tool's own call stack, so
 * a second call that arrived while the first one was still running either had
 * to be refused ("busy") or had to run nested (and fail). Both are wrong: the
 * second request is a legitimate request, and the host itself shows the way
 * out - it starts its own reloads from a context that has NO store
 * (`executing.exit()`), so the transaction cannot be nested.
 *
 * SO THE QUEUE IS THE ONLY DOOR, AND THE TIMER IS THE ONLY ENTRY:
 *
 *   - `requestReload({key, run})` puts a SLOT into the queue and returns a
 *     promise. The slot is `{key, run}` - the key is its idempotency key, the
 *     run is the work.
 *   - The queue is drained by a `setInterval` THAT WAS CREATED WHEN THE PLUGIN
 *     LOADED. A timer callback runs in a context of its own: there is no HMR
 *     store there, so `runExclusive()` cannot be nested - not by the queue, not
 *     by the tool, not by anybody.
 *   - ONE slot runs at a time. A request that arrives while another one runs
 *     waits its turn in the FIFO and runs when the slot in front of it is done.
 *
 * THE NESTED ERROR IS NOT A FAILURE:
 *
 * If `runExclusive()` answers "cannot be nested" anyway, the slot did NOT run,
 * so it is POSTED AGAIN (it goes back to the front of the queue and the next
 * tick tries again). Only when the retries are used up does the slot give up -
 * and then it gives up as "排队超时" (the queue gave up), NOT as a failure: the
 * change may well be live, nobody knows, and saying "failed" would send the
 * reader looking in the wrong place.
 *
 * ESM only, Node builtins only. No DSH / npm imports.
 */

import { clearInterval as clearIntervalHost, setInterval as setIntervalHost } from 'node:timers';

/**
 * THE MESSAGE THE HOST USES WHEN A TRANSACTION IS NESTED.
 *
 * The host's own wording (dsh-hmr 0.2.1): "HMR transactions cannot be nested".
 * The test is loose on purpose - the sentence is what matters, not the exact
 * wording of the host that produced it.
 */
export const NESTED_ERROR_PATTERN = /cannot be nested/i;

/** HOW MANY TIMES A NESTED SLOT IS POSTED AGAIN BEFORE IT GIVES UP. */
export const DEFAULT_MAX_ATTEMPTS = 3;

/** HOW OFTEN THE QUEUE LOOKS AT ITS SLOTS (milliseconds). */
export const DEFAULT_DRAIN_INTERVAL_MS = 25;

/**
 * IS THIS ERROR THE HOST REFUSING A NESTED TRANSACTION?
 *
 * @param {unknown} error
 * @returns {boolean}
 */
export function isNestedError(error) {
  if (error === null || error === undefined) return false
  const text = typeof error.message === 'string' && error.message !== ''
    ? error.message
    : String(error)
  return NESTED_ERROR_PATTERN.test(text)
}

/**
 * THE RELOAD QUEUE.
 *
 * @param {object} [options]
 * @param {() => any} [options.getHmr] the host's hot reload service (read late:
 *   the service may not be loaded yet when this plugin is)
 * @param {number} [options.maxAttempts] how often a nested slot is posted again
 * @param {number} [options.drainIntervalMs] how often the queue is drained
 * @param {Function} [options.setInterval] the timer (a test replaces it)
 * @param {Function} [options.clearInterval] the timer clearer
 * @param {object} [options.log] where the warnings go
 * @returns {{
 *   requestReload: (input?: { key?: string|null, run?: Function|null, meta?: any }) => Promise<object>,
 *   pending: () => number,
 *   stats: () => object,
 *   stop: () => void,
 * }}
 */
export function createReloadQueue(options = {}) {
  const getHmr = typeof options.getHmr === 'function' ? options.getHmr : () => null
  const maxAttempts = Number.isFinite(options.maxAttempts) && options.maxAttempts > 0
    ? Math.trunc(options.maxAttempts)
    : DEFAULT_MAX_ATTEMPTS
  const drainIntervalMs = Number.isFinite(options.drainIntervalMs) && options.drainIntervalMs > 0
    ? Math.trunc(options.drainIntervalMs)
    : DEFAULT_DRAIN_INTERVAL_MS
  const setIntervalFn = typeof options.setInterval === 'function' ? options.setInterval : setIntervalHost
  const clearIntervalFn = typeof options.clearInterval === 'function' ? options.clearInterval : clearIntervalHost
  const log = options.log !== null && typeof options.log === 'object'
    ? options.log
    : { info() {}, warn() {} }

  /**
   * THE ONE `hmr.runExclusive` CALL IN THE WHOLE REPOSITORY (2026-12-13,
   * step 4).
   *
   * Every other place that wants a reload asks the queue - so there is exactly
   * one place where the host's lock is entered, and exactly one place where a
   * nesting could ever happen.
   *
   * @param {() => any} body
   * @returns {Promise<any>}
   */
  const runExclusive = (body) => {
    const hmr = getHmr()
    if (!hmr || typeof hmr.runExclusive !== 'function') {
      throw new Error('this host has no hot reload')
    }
    return hmr.runExclusive(body)
  }

  /**
   * THE DEFAULT WORK OF A SLOT: the host's own profile reconciliation, inside
   * the host's own lock.
   *
   * @returns {Promise<any>}
   */
  const defaultRun = () => runExclusive(() => {
    const hmr = getHmr()
    if (!hmr || typeof hmr.reconcileProfile !== 'function') {
      throw new Error('this host has no hot reload')
    }
    return hmr.reconcileProfile()
  })

  /** THE SLOTS THAT ARE WAITING, OLDEST FIRST. */
  const slots = []
  /** THE SLOT OF EVERY KEY - the idempotency map. */
  const byKey = new Map()
  /** THE SLOT THAT IS RUNNING RIGHT NOW (null when the queue is idle). */
  let running = null
  let counter = 0
  let drained = 0
  let nestedRetries = 0
  let nestedTimeouts = 0
  let stopped = false

  const timer = setIntervalFn(() => {
    void drain()
  }, drainIntervalMs)
  // THE TIMER MUST NOT HOLD THE PROCESS ALIVE. It is woken again while there
  // is work (see `keepAlive`), and it lets go of the process when there is
  // none - a plugin that polls must not keep a host from shutting down.
  if (timer !== null && timer !== undefined && typeof timer.unref === 'function') timer.unref()

  /** Keep the process alive while the queue has work. */
  const keepAlive = () => {
    if (timer !== null && timer !== undefined && typeof timer.ref === 'function') timer.ref()
  }

  /** Let the process go when the queue is idle. */
  const letGo = () => {
    if (timer !== null && timer !== undefined && typeof timer.unref === 'function') timer.unref()
  }

  /**
   * RUN THE NEXT SLOT, IF THE QUEUE IS IDLE.
   *
   * One slot at a time: a request that arrives while another one runs waits
   * its turn. The wait is what keeps the host's lock un-nested.
   */
  async function drain() {
    if (stopped) return
    if (running !== null) return
    const slot = slots.shift()
    if (slot === undefined) {
      letGo()
      return
    }
    running = slot
    slot.attempts += 1
    let result = null
    try {
      const outcome = await slot.run()
      result = { ok: true, kind: 'done', outcome, attempts: slot.attempts }
    } catch (error) {
      if (isNestedError(error) && slot.attempts < maxAttempts) {
        // THE SLOT DID NOT RUN. It is posted again - at the front of the queue,
        // because it was asked for first - and the next tick tries it again
        // from the timer, which has no store and therefore cannot nest.
        nestedRetries += 1
        slots.unshift(slot)
        running = null
        log.warn('the hot reload was nested; the request is posted again:', String(error))
        return
      }
      if (isNestedError(error)) {
        // THE RETRIES ARE USED UP. This is not a failure of the change: it is
        // the queue that gave up, and the answer says so.
        nestedTimeouts += 1
        result = { ok: false, kind: 'nested-timeout', error, attempts: slot.attempts }
      } else {
        result = { ok: false, kind: 'error', error, attempts: slot.attempts }
      }
    }
    running = null
    byKey.delete(slot.key)
    drained += 1
    slot.resolve(result)
    if (slots.length > 0) {
      void drain()
    } else {
      letGo()
    }
  }

  /**
   * ASK FOR A RELOAD.
   *
   * The same key twice is the SAME request: the second one does not run the
   * work again, it waits for the first one's answer. That is what makes the
   * key worth having - a retried call must not reload twice.
   *
   * @param {{ key?: string|null, run?: Function|null, meta?: any }} [input]
   * @returns {Promise<{ ok: boolean, kind: string, outcome?: any, error?: any, attempts: number }>}
   */
  function requestReload(input = {}) {
    const request = input !== null && typeof input === 'object' ? input : {}
    if (stopped) {
      return Promise.resolve({
        ok: false,
        kind: 'error',
        error: new Error('the reload queue is closed'),
        attempts: 0,
      })
    }
    const key = typeof request.key === 'string' && request.key !== ''
      ? request.key
      : `slot-${++counter}`
    const existing = byKey.get(key)
    if (existing !== undefined) return existing.promise
    let settle = () => {}
    const promise = new Promise((resolve) => {
      settle = resolve
    })
    const slot = {
      key,
      run: typeof request.run === 'function' ? request.run : defaultRun,
      meta: request.meta ?? null,
      attempts: 0,
      promise,
      resolve: settle,
    }
    slots.push(slot)
    byKey.set(key, slot)
    keepAlive()
    return promise
  }

  return {
    requestReload,
    /** HOW MANY SLOTS ARE WAITING (the one that runs is not waiting). */
    pending: () => slots.length,
    /** WHAT THE QUEUE DID SO FAR. */
    stats: () => ({
      pending: slots.length,
      running: running !== null,
      drained,
      nestedRetries,
      nestedTimeouts,
      maxAttempts,
    }),
    /** CLOSE THE QUEUE. The timer stops; the slots that wait are not run. */
    stop: () => {
      stopped = true
      try {
        clearIntervalFn(timer)
      } catch {
        /* a timer that is already gone is not a problem */
      }
    },
  }
}
