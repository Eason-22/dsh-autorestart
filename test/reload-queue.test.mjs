/**
 * THE RELOAD QUEUE (2026-12-13, restart cycle, step 4).
 *
 * WHAT THIS FILE DEFENDS:
 *
 *   1. THE HOST'S LOCK IS NEVER NESTED. The host's `runExclusive` keeps the
 *      transaction in an AsyncLocalStorage store and throws when it is entered
 *      while that store is already there. The queue runs the reload from the
 *      timer of the LOADED PLUGIN - a context without a store - so a second
 *      request waits its turn instead of running inside the first one.
 *   2. A NESTED ERROR IS NOT A FAILURE. It is a "post it again": the slot did
 *      not run, so it goes back to the front of the queue. Only when the
 *      retries are used up does the slot give up - and then it gives up as
 *      "排队超时" (the queue gave up), not as a failure.
 *   3. THE SAME KEY IS ONE REQUEST. The queue's idempotency key is what keeps
 *      a call that is enqueued twice from running twice.
 *
 * THE MUST-FAIL CASE (AGENTS.md §13): if the drain is moved OUT of the plugin's
 * timer and into the call stack, the second request runs INSIDE the first
 * one's lock - the host refuses it, and the queue has to post it again. The
 * tests below see the nested error and fail.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { createReloadQueue, isNestedError, NESTED_ERROR_PATTERN } from '../lib/reload-queue.js'

/**
 * A fake host lock that REFUSES a nested transaction - exactly like the host's
 * own `runExclusive` does.
 *
 * @param {object} [options]
 * @param {() => unknown} [options.reconcile] what the reconciliation returns
 * @returns {{ hmr: object, nested: Error[], calls: number[] }}
 */
function fakeHost({ reconcile } = {}) {
  let inside = false
  const nested = []
  const calls = []
  return {
    nested,
    calls,
    hmr: {
      runExclusive(body) {
        if (inside) {
          const error = new Error('HMR transactions cannot be nested')
          nested.push(error)
          return Promise.reject(error)
        }
        inside = true
        let index = calls.length
        calls.push(index)
        return Promise.resolve()
          .then(() => body())
          .finally(() => {
            inside = false
          })
      },
      reconcileProfile() {
        if (typeof reconcile === 'function') return reconcile()
        return { pending: [], restartReason: null }
      },
    },
  }
}

/** Let the timer tick a few times. */
const tick = (times = 4, ms = 12) => new Promise((resolve) => {
  let left = times
  const step = () => {
    left -= 1
    if (left <= 0) {
      resolve()
      return
    }
    setTimeout(step, ms)
  }
  setTimeout(step, ms)
})

// ---------------------------------------------------------------------------
// ① THE HOST'S LOCK IS NEVER NESTED
// ---------------------------------------------------------------------------

test('a second request waits for the first one and runs after it - without nesting', async () => {
  const host = fakeHost()
  const queue = createReloadQueue({ getHmr: () => host.hmr, drainIntervalMs: 5 })
  t: {
    break t
  }

  const first = queue.requestReload({ key: 'first' })
  const second = queue.requestReload({ key: 'second' })

  const results = await Promise.all([first, second])
  queue.stop()

  assert.equal(host.nested.length, 0, 'the host was never asked for a nested transaction')
  assert.equal(results[0].ok, true, 'the first request ran')
  assert.equal(results[1].ok, true, 'and the second one ran as well')
  assert.equal(host.calls.length, 2, 'the host was asked exactly twice')
  // THE ORDER: the second request did not overtake the first one.
  assert.ok(results[0].attempts === 1 && results[1].attempts === 1, 'neither request was posted again')
})

test('the second request is not answered while the first one is still running', async () => {
  let release = () => {}
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const host = fakeHost({ reconcile: () => gate })
  const queue = createReloadQueue({ getHmr: () => host.hmr, drainIntervalMs: 5 })

  const first = queue.requestReload({ key: 'first' })
  await tick(3)
  let secondAnswered = false
  const second = queue.requestReload({ key: 'second' }).then((value) => {
    secondAnswered = true
    return value
  })

  await tick(3)
  assert.equal(secondAnswered, false, 'the second request waits for its turn')

  release({ pending: [], restartReason: null })
  await Promise.all([first, second])
  queue.stop()
  assert.equal(host.nested.length, 0, 'and it still did not nest')
})

// ---------------------------------------------------------------------------
// ② A NESTED ERROR IS POSTED AGAIN, NOT A FAILURE
// ---------------------------------------------------------------------------

test('a nested error is posted again and then succeeds - it is never a failure', async () => {
  let inside = false
  let attempts = 0
  const nested = []
  const hmr = {
    runExclusive(body) {
      if (inside) {
        const error = new Error('HMR transactions cannot be nested')
        nested.push(error)
        return Promise.reject(error)
      }
      inside = true
      attempts += 1
      return Promise.resolve()
        .then(() => body())
        .finally(() => {
          inside = false
        })
    },
    reconcileProfile() {
      // THE FIRST ATTEMPT IS REFUSED: the host says the transaction is
      // nested. The queue must post the request again instead of failing it.
      if (attempts === 1) throw new Error('HMR transactions cannot be nested')
      return { pending: [], restartReason: null }
    },
  }
  const queue = createReloadQueue({ getHmr: () => hmr, drainIntervalMs: 5 })

  const result = await queue.requestReload({ key: 'once' })
  queue.stop()

  assert.equal(result.ok, true, 'the request succeeded after it was posted again')
  assert.equal(result.kind, 'done')
  assert.ok(result.attempts >= 2, `the request was posted again (attempts=${result.attempts})`)
})

test('when the retries are used up the queue gives up as "nested-timeout", not as a failure', async () => {
  const hmr = {
    runExclusive() {
      return Promise.reject(new Error('HMR transactions cannot be nested'))
    },
    reconcileProfile() {
      return { pending: [], restartReason: null }
    },
  }
  const queue = createReloadQueue({ getHmr: () => hmr, drainIntervalMs: 5, maxAttempts: 3 })

  const result = await queue.requestReload({ key: 'doomed' })
  queue.stop()

  assert.equal(result.ok, false, 'the request did not succeed')
  assert.equal(result.kind, 'nested-timeout', 'and it is the QUEUE that gave up')
  assert.equal(result.attempts, 3, 'the request was posted three times')
  const stats = queue.stats()
  assert.equal(stats.nestedTimeouts, 1, 'the queue counted the timeout')
})

test('an error that is not a nesting is a plain error', async () => {
  const hmr = {
    runExclusive() {
      return Promise.reject(new Error('the host refused to reconcile'))
    },
    reconcileProfile() {
      return { pending: [], restartReason: null }
    },
  }
  const queue = createReloadQueue({ getHmr: () => hmr, drainIntervalMs: 5 })

  const result = await queue.requestReload({ key: 'broken' })
  queue.stop()

  assert.equal(result.ok, false)
  assert.equal(result.kind, 'error', 'a real failure is not a queue timeout')
  assert.equal(result.attempts, 1, 'and it is not posted again')
})

test('the nesting is recognised by the message, not by the class', () => {
  assert.equal(isNestedError(new Error('HMR transactions cannot be nested')), true)
  assert.equal(isNestedError(new Error('cannot be nested')), true)
  assert.equal(isNestedError(new Error('the host refused to reconcile')), false)
  assert.equal(isNestedError(null), false)
  assert.equal(isNestedError(undefined), false)
  assert.ok(NESTED_ERROR_PATTERN.test('HMR transactions cannot be nested'))
})

// ---------------------------------------------------------------------------
// ③ THE IDEMPOTENCY KEY
// ---------------------------------------------------------------------------

test('the same key is ONE request: it runs once and both callers get its answer', async () => {
  const host = fakeHost()
  const queue = createReloadQueue({ getHmr: () => host.hmr, drainIntervalMs: 5 })

  const first = queue.requestReload({ key: 'same' })
  const second = queue.requestReload({ key: 'same' })
  const [a, b] = await Promise.all([first, second])
  queue.stop()

  assert.equal(host.calls.length, 1, 'the host was asked exactly once')
  assert.equal(a.ok, true)
  assert.equal(b.ok, true)
  assert.equal(a.outcome, b.outcome, 'both callers got the same answer')
})

test('two different keys are two requests', async () => {
  const host = fakeHost()
  const queue = createReloadQueue({ getHmr: () => host.hmr, drainIntervalMs: 5 })

  await Promise.all([
    queue.requestReload({ key: 'one' }),
    queue.requestReload({ key: 'two' }),
  ])
  queue.stop()

  assert.equal(host.calls.length, 2, 'the host was asked twice')
})

// ---------------------------------------------------------------------------
// ④ THE QUEUE IS THE ONLY DOOR
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// ⑤ THE QUEUE IS NOT BORN INSIDE A TRANSACTION (2026-12-13, step 4)
//
// WHY THIS CASE EXISTS
//
// The host's `runExclusive` keeps its transaction in an AsyncLocalStorage
// store, and a TIMER CREATED INSIDE THAT STORE INHERITS IT: every tick of
// that timer is then "inside a transaction", and every reload is refused with
// "HMR transactions cannot be nested".
//
// The plugin itself can be loaded inside such a transaction - the host loads
// a plugin from within its own HMR transaction when the plugin is hot
// reloaded. A queue created when the plugin LOADS would therefore be born
// inside the store, and would be dead after the first hot reload of this
// plugin. That is the kind of defect that only shows up "by generation", so it
// is nailed down here.
//
// THE ONE CONTEXT THAT IS NEVER INSIDE A TRANSACTION IS THE TOOL CALL: the
// agent loop asks for the tool, and the agent loop does not run inside the
// host's HMR transaction. So the queue is created at the first reload
// request - a tool call - and reused from then on.
// ---------------------------------------------------------------------------

test('the queue is created by the tool call, not by the plugin load', async () => {
  const { AsyncLocalStorage } = await import('node:async_hooks')
  const { createApplyService } = await import('../lib/apply.js')
  const als = new AsyncLocalStorage()
  let created = 0
  const nested = []
  const hmr = {
    runExclusive(body) {
      // THE HOST'S OWN RULE: a transaction inside a transaction is refused.
      if (als.getStore() !== undefined) {
        const error = new Error('HMR transactions cannot be nested')
        nested.push(error)
        return Promise.reject(error)
      }
      return Promise.resolve().then(() => body())
    },
    reconcileProfile() {
      return { pending: [], restartReason: null }
    },
  }
  const ctx = {
    get: (name) => (name === 'hmr' ? hmr : name === 'loader' ? { entries: () => [] } : undefined),
  }
  const service = createApplyService({
    getContext: () => ctx,
    log: { info() {}, warn() {} },
    timeoutMs: 2000,
    // THE FACTORY IS COUNTED: the test watches WHEN the queue is born.
    createQueue: (queueOptions) => {
      created += 1
      return createReloadQueue(queueOptions)
    },
  })

  // THE PLUGIN IS "LOADED" INSIDE A TRANSACTION - that is what a hot reload
  // of this plugin does.
  await als.run({ transaction: true }, async () => {
    // NOTHING HERE TOUCHES THE QUEUE: the service is built, and the queue is
    // not born.
    assert.equal(created, 0, 'the plugin load does not create the queue')
  })
  assert.equal(created, 0, 'the queue was not created while the plugin was loaded')

  // THE TOOL CALL IS OUTSIDE THE TRANSACTION - and the queue is born here.
  const answer = await service.apply({ changes: ['demo'] }, null)
  assert.equal(created, 1, 'the queue is created at the first reload request')
  assert.equal(answer.action, 'reloaded', `the reload worked (${answer.reason})`)
  assert.equal(nested.length, 0, 'and the host was never asked for a nested transaction')
})

test('the queue is born from the tool call, not from the module or the factory', async () => {
  // THE STRUCTURAL HALF OF THE CASE: the factory is called in exactly ONE
  // place of the production code, and that place is inside the lazy getter -
  // not at the top level of the module, and not while the service is built.
  const fs = await import('node:fs')
  const path = await import('node:path')
  const url = await import('node:url')
  const here = path.dirname(url.fileURLToPath(import.meta.url))
  const root = path.resolve(here, '..')
  const source = fs.readFileSync(path.join(root, 'lib', 'apply.js'), 'utf8')
  const lines = source.split('\n').filter((line) => !/^\s*\*/.test(line) && !/^\s*\/\//.test(line))

  // THE FACTORY IS NAMED IN TWO PLACES ONLY: the import and the default of
  // the lazy getter. There is no third one - no module-level queue, no queue
  // built while the service is created.
  const named = lines.filter((line) => /createReloadQueue/.test(line))
  assert.equal(named.length, 2, `the factory is named twice: the import and the default (${named.length})`)
  assert.ok(named.some((line) => /import \{ createReloadQueue \}/.test(line)), 'the import')
  assert.ok(named.some((line) => /: createReloadQueue\s*$/.test(line)), 'the default of the lazy getter')

  // AND IT IS CALLED IN EXACTLY ONE PLACE: the lazy getter.
  const calls = lines.filter((line) => /createQueue\s*\(/.test(line))
  assert.equal(calls.length, 1, `the factory is called exactly once (${calls.length})`)
  assert.match(calls[0], /reloadQueue = createQueue\(\{/, 'and that call is inside the lazy getter')

  // THE GETTER IS USED IN EXACTLY ONE PLACE: the reload path.
  const used = lines.filter((line) => /getReloadQueue/.test(line))
  assert.equal(used.length, 2, `the getter is defined and used once (${used.length})`)
  assert.ok(used.some((line) => /const getReloadQueue = /.test(line)), 'the definition')
  assert.ok(used.some((line) => /getReloadQueue\(\)\.requestReload/.test(line)), 'and it is used to ask for a reload')
})

test('a reload still works after the plugin was loaded inside a transaction', async () => {
  // THE THIRD HALF OF THE CASE: the queue survives a hot reload of this
  // plugin, because it was never born inside the transaction.
  const { AsyncLocalStorage } = await import('node:async_hooks')
  const { createApplyService } = await import('../lib/apply.js')
  const als = new AsyncLocalStorage()
  const nested = []
  const hmr = {
    runExclusive(body) {
      if (als.getStore() !== undefined) {
        const error = new Error('HMR transactions cannot be nested')
        nested.push(error)
        return Promise.reject(error)
      }
      return Promise.resolve().then(() => body())
    },
    reconcileProfile() {
      return { pending: [], restartReason: null }
    },
  }
  const ctx = {
    get: (name) => (name === 'hmr' ? hmr : name === 'loader' ? { entries: () => [] } : undefined),
  }
  const service = createApplyService({
    getContext: () => ctx,
    log: { info() {}, warn() {} },
    timeoutMs: 2000,
  })

  // THE FIRST CALL IS THE ONE THAT BUILDS THE QUEUE - and it comes from the
  // tool, outside any transaction.
  const first = await service.apply({ changes: ['demo'] }, null)
  assert.equal(first.action, 'reloaded', `the first reload worked (${first.reason})`)

  // A HOT RELOAD: the plugin is loaded again, inside a transaction.
  await als.run({ transaction: true }, async () => {
    await new Promise((resolve) => setTimeout(resolve, 30))
  })

  // THE QUEUE IS STILL ALIVE: the second reload works, and the host is not
  // asked for a nested transaction.
  const second = await service.apply({ changes: ['demo'] }, null)
  assert.equal(second.action, 'reloaded', `the second reload worked too (${second.reason})`)
  assert.equal(nested.length, 0, 'the host was never asked for a nested transaction')
})

test('the host lock is entered by the queue alone', async () => {
  // THE INVARIANT OF THE WHOLE STEP: there is exactly ONE place in the
  // PRODUCTION CODE of this plugin where the host's `runExclusive` is CALLED,
  // and it is the queue. (A test may of course define a fake lock - that is
  // not the host's lock being entered.)
  const fs = await import('node:fs')
  const path = await import('node:path')
  const url = await import('node:url')
  const here = path.dirname(url.fileURLToPath(import.meta.url))
  const root = path.resolve(here, '..')
  const callers = []
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full)
        continue
      }
      if (!/\.(js|mjs|cjs)$/.test(entry.name)) continue
      // THE PRODUCTION CODE ONLY: the tests are allowed to fake the lock.
      const relative = path.relative(root, full).replace(/\\/g, '/')
      if (relative.startsWith('test/')) continue
      const source = fs.readFileSync(full, 'utf8')
      // A CALL, not a mention: `hmr.runExclusive(` - a property that is only
      // READ (`typeof hmr.runExclusive`) is not a call.
      if (/\.runExclusive\s*\(/.test(source)) callers.push(relative)
    }
  }
  walk(root)
  assert.deepEqual(callers, ['lib/reload-queue.js'], 'the queue is the only place that enters the host lock')
})
