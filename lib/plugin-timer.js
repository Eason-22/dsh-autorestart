/**
 * dsh-autorestart — the plugin's own timer adapter (C-HOST-1, 2026-12-26).
 *
 * WHY THIS EXISTS: the host moved its timer service to a different key.
 *
 *   0.3.x / 0.4.0-alpha.1   timer plugin registers `'timer'`, mixes
 *                           interval/timeout/... into the plugin context;
 *   0.4.0-alpha.2           the same plugin registers `'std:timer'`.
 *
 * `inject` is a HARD dependency in cordis: a key the host does not provide
 * leaves the plugin's fiber INACTIVE — the plugin body never runs and nothing
 * is logged as an error. Injecting `'timer'` therefore stops the plugin from
 * loading on alpha.2; injecting `'std:timer'` stops it on 0.3; injecting both
 * loads on neither. Reading a mixin such as `ctx.interval` needs the matching
 * service to be INJECTED, so without a timer key the helper is not reachable.
 *
 * The host's timer plugin also hangs every timer on ITS OWN fiber. Reaching
 * into `ctx.get('std:timer').interval(...)` would therefore leave our timers
 * alive after this plugin is hot-reloaded — the very kind of stale timer this
 * release is about. So the plugin owns its timers:
 *
 *   - `index.js` injects no timer key at all;
 *   - this adapter has three fixed outcomes when `ctx.interval` / `ctx.timeout`
 *     is read:
 *       1. it IS a function            ⇒ call it (fake contexts in the tests,
 *                                        and any host that still exposes it);
 *       2. reading it THROWS           ⇒ the host does not admit the service
 *                                        (cordis: "cannot get property ...
 *                                        without inject"); use the plugin's
 *                                        LOCAL global setInterval/setTimeout
 *                                        with `unref()`, all of them owned by
 *                                        ONE `ctx.effect` and cleared together
 *                                        when the plugin unloads/reloads;
 *       3. it is undefined / null      ⇒ throw a clear error: a context
 *                                        without the capability keeps failing
 *                                        loudly (it never silently degrades),
 *                                        and a non-function value is refused
 *                                        the same way.
 *
 * Both methods are resolved independently and lazily, so a fake context that
 * only has `interval` still works for `interval` and loudly fails `timeout`,
 * exactly as a direct `ctx.timeout(...)` call did before.
 *
 * Nothing here spawns commands or touches files. ESM only, no dependencies.
 */

/** @returns {void} */
const noop = () => {}

/**
 * Create the timer adapter for one plugin instance.
 *
 * @param {object} ctx the plugin's cordis context (needs `effect` only when the
 *   plugin-local timers are actually used)
 * @returns {{ interval: (fn: () => void, ms: number) => (() => void), timeout: (fn: () => void, ms: number) => (() => void) }}
 */
export function createPluginTimer(ctx) {
  /** The plugin-local timers that are alive right now: `{ handle, clear }`. */
  const local = new Set()
  let effectInstalled = false
  let disposed = false

  const clearAll = () => {
    for (const entry of [...local]) {
      local.delete(entry)
      try {
        entry.clear(entry.handle)
      } catch { /* a timer that is already gone is fine */ }
    }
  }

  /**
   * The ONE ctx.effect that owns every plugin-local timer. Registered on the
   * first fallback use; cordis runs the disposer when this plugin's fiber is
   * disposed (unload / hot reload), and it clears every handle at once.
   */
  const ensureLocalRegistry = () => {
    if (effectInstalled) return
    if (!ctx || (typeof ctx !== 'object' && typeof ctx !== 'function') || typeof ctx.effect !== 'function') {
      throw new Error('dsh-autorestart: the host timer is not usable and ctx.effect is missing; plugin-local timers could not be registered for cleanup')
    }
    effectInstalled = true
    ctx.effect(() => () => {
      disposed = true
      clearAll()
    })
  }

  /** Remove one local timer from the registry and clear it (idempotent). */
  const release = (entry) => {
    if (!local.delete(entry)) return
    try {
      entry.clear(entry.handle)
    } catch { /* already gone */ }
  }

  /**
   * Decide where one method comes from. The ORDER is the contract:
   * function → host helper; property read throws → plugin-local timer;
   * undefined/null → explicit error.
   *
   * @param {'interval'|'timeout'} name
   */
  const resolve = (name) => {
    let value
    try {
      value = ctx[name]
    } catch {
      // The cordis accessor refuses because the timer service is not injected.
      // That is the production path on both host generations: use OUR timers.
      ensureLocalRegistry()
      return { mode: 'local' }
    }
    if (typeof value === 'function') {
      const host = value
      return { mode: 'host', call: (fn, ms) => host.call(ctx, fn, ms) }
    }
    if (value === undefined || value === null) {
      throw new Error(`dsh-autorestart: ctx.${name} is not available on this host context (${value === null ? 'null' : 'undefined'}); refusing to silently fall back to untracked timers`)
    }
    throw new Error(`dsh-autorestart: ctx.${name} is not a function (got ${typeof value}); refusing to silently fall back to untracked timers`)
  }

  /**
   * Periodic timer. Returns a callable dispose, the same shape as `ctx.interval`.
   *
   * @param {() => void} fn
   * @param {number} ms
   * @returns {() => void}
   */
  const interval = (fn, ms) => {
    if (typeof fn !== 'function') throw new TypeError('dsh-autorestart: plugin timer interval requires a callback function')
    const source = resolve('interval')
    if (source.mode === 'host') return source.call(fn, ms)
    if (disposed) return noop
    const handle = setInterval(fn, ms)
    if (handle && typeof handle.unref === 'function') handle.unref()
    const entry = { handle, clear: clearInterval }
    local.add(entry)
    return () => release(entry)
  }

  /**
   * One-shot timer. Returns a callable dispose, the same shape as `ctx.timeout`.
   *
   * @param {() => void} fn
   * @param {number} ms
   * @returns {() => void}
   */
  const timeout = (fn, ms) => {
    if (typeof fn !== 'function') throw new TypeError('dsh-autorestart: plugin timer timeout requires a callback function')
    const source = resolve('timeout')
    if (source.mode === 'host') return source.call(fn, ms)
    if (disposed) return noop
    let entry = null
    const handle = setTimeout(() => {
      if (entry !== null) release(entry)
      fn()
    }, ms)
    if (handle && typeof handle.unref === 'function') handle.unref()
    entry = { handle, clear: clearTimeout }
    local.add(entry)
    return () => {
      if (entry !== null) release(entry)
    }
  }

  return { interval, timeout }
}
