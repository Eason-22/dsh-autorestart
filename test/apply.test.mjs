/**
 * THE APPLY ROUTER — every branch, pinned in the repository.
 *
 * `lib/apply.js` decides HOW a change that is already on disk takes effect:
 * it reloads the changed plugins, and when the host itself (or a module
 * outside the plugin tree) is what changed, it queues a restart instead. The
 * model NEVER picks the strategy - the host does, by reading its own state.
 *
 * That makes the routing the one part of this plugin that has to be
 * exercised: a branch that answers the wrong thing ("the change took effect"
 * when it did not) is worse than a crash, because the model reports it to the
 * user as the truth. So this file drives the router through a FAKE host - a
 * fake `hmr` service, a fake loader and a fake restart queue - and pins:
 *
 *   1. `reloaded`        - the reload finished and nothing is left over.
 *   2. `restart-queued`  - modules are left over (`pending` is not empty).
 *   3. `restart-queued`  - the host gave a host-wide reason.
 *   4. `restart-queued`  - this host has no hot reload at all.
 *   5. `busy`            - another reload is still running.
 *   6. `timeout`         - the reload did not finish in time.
 *   7. `failed`          - the reload threw.
 *   8. `failed`          - the restart could not be queued.
 *
 * AND THE SHAPE OF EVERY ANSWER: exactly seven keys, in the order the tool's
 * output schema declares them. The schema is strict (`additionalProperties:
 * false`), so ONE key too many makes the whole answer invalid while the
 * action behind it has already happened - the host then says "tool returned
 * invalid output" and the model believes nothing happened.
 *
 * ESM only, Node builtins only. Nothing here touches a real machine.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import {
  APPLY_ACTIONS,
  APPLY_DIDS,
  createApplyService,
  serviceOf,
} from '../lib/apply.js'

/** The seven keys every answer carries, in the order the schema declares them. */
const ANSWER_KEYS = ['action', 'did', 'replaced', 'pending', 'restartReason', 'reason', 'nextStep']

/**
 * One loader entry: the plugin, the fiber that runs it (its uid IS the
 * instance) and the file it was loaded from.
 *
 * @param {string} id the entry id
 * @param {number} uid the uid of the instance that runs it
 * @param {string} filename the file the plugin was loaded from
 * @returns {object}
 */
const loaderEntry = (id, uid, filename) => ({
  id,
  fiber: { uid },
  subtree: { filename },
})

/**
 * A loader whose entries can change - that is exactly what a reload does to
 * it: the plugins that were swapped run a new instance (a new uid), the new
 * plugins appear and the removed ones disappear.
 *
 * @param {object[]} [initial] the entries before the reload
 * @returns {{ entries: () => object[], set: (next: object[]) => void }}
 */
function fakeLoader(initial = []) {
  let entries = initial
  return {
    entries: () => entries,
    set(next) {
      entries = next
    },
  }
}

/**
 * A fake `hmr` service.
 *
 * `runExclusive` runs its body in a microtask, like the host's own lock
 * does, so a body that throws rejects the returned promise instead of
 * throwing out of it.
 *
 * @param {object} [options]
 * @param {() => unknown} [options.reconcile] what `reconcileProfile` returns
 * @param {() => void} [options.onReload] runs inside the reload (the loader changes here)
 * @returns {object}
 */
function fakeHmr({ reconcile, onReload } = {}) {
  return {
    runExclusive(body) {
      return Promise.resolve().then(() => body())
    },
    reconcileProfile() {
      if (typeof onReload === 'function') onReload()
      if (typeof reconcile !== 'function') return { pending: [], restartReason: null }
      return reconcile()
    },
  }
}

/**
 * A fake context. `ctx.get` is Cordis' door for an OPTIONAL service: a
 * service that is not there answers `undefined`.
 *
 * @param {object} [options]
 * @param {unknown} [options.hmr] the hot reload service (or nothing)
 * @param {unknown} [options.loader] the loader service
 * @returns {object}
 */
function fakeCtx({ hmr, loader } = {}) {
  return {
    get(name) {
      if (name === 'hmr') return hmr
      if (name === 'loader') return loader
      return undefined
    },
  }
}

/**
 * The router, with every dependency faked.
 *
 * @param {object} [options]
 * @param {unknown} [options.hmr] the fake hot reload service
 * @param {object} [options.loader] the fake loader
 * @param {(request: object) => Promise<object>} [options.queueRestart] the fake restart queue
 * @param {number} [options.timeoutMs] how long the reload may take
 * @param {() => void} [options.persist] the fake checkpoint writer
 * @returns {{ router: { apply: Function }, queued: object[] }}
 */
function makeRouter({ hmr, loader, queueRestart, timeoutMs = 1000, persist } = {}) {
  const ctx = fakeCtx({ hmr, loader })
  const queued = []
  const router = createApplyService({
    getContext: () => ctx,
    log: { info() {}, warn() {}, error() {} },
    queueRestart: async (request) => {
      queued.push(request)
      if (typeof queueRestart === 'function') return queueRestart(request)
      return { accepted: true }
    },
    persist: typeof persist === 'function' ? persist : () => {},
    timeoutMs,
  })
  return { router, queued }
}

/**
 * A promise plus the function that settles it.
 *
 * @returns {{ promise: Promise<unknown>, release: (value?: unknown) => void }}
 */
function deferred() {
  let release = () => {}
  const promise = new Promise((resolve) => {
    release = resolve
  })
  return { promise, release }
}

/**
 * The shape every answer must have, checked on every branch.
 *
 * @param {string} label which branch produced the answer
 * @param {object} answer the answer
 */
function assertAnswerShape(label, answer) {
  assert.deepEqual(
    Object.keys(answer),
    ANSWER_KEYS,
    `${label}: exactly the seven schema keys, in the schema order`,
  )
  assert.ok(APPLY_ACTIONS.includes(answer.action), `${label}: the action is one the schema declares`)
  assert.ok(APPLY_DIDS.includes(answer.did), `${label}: did is one of the four gears the schema declares`)
  assert.ok(Array.isArray(answer.replaced), `${label}: replaced is a list`)
  for (const name of answer.replaced) assert.equal(typeof name, 'string', `${label}: a replaced name is a string`)
  assert.ok(Array.isArray(answer.pending), `${label}: pending is a list`)
  for (const item of answer.pending) {
    assert.deepEqual(Object.keys(item), ['url', 'reason'], `${label}: a pending item is a url and a reason`)
  }
  assert.ok(
    answer.restartReason === null || typeof answer.restartReason === 'string',
    `${label}: the restart reason is a string or null`,
  )
  assert.equal(typeof answer.reason, 'string', `${label}: the reason is a sentence`)
  assert.equal(typeof answer.nextStep, 'string', `${label}: the next step is a sentence`)
}

// ---------------------------------------------------------------------------
// ① reloaded
// ---------------------------------------------------------------------------

test('reloaded: the reload finished and nothing is left over', async () => {
  const loader = fakeLoader([loaderEntry('alpha', 1, 'C:/plugins/dsh-alpha/index.js')])
  const hmr = fakeHmr({ reconcile: async () => ({ pending: [], restartReason: null }) })
  const written = []
  const { router, queued } = makeRouter({ hmr, loader, persist: () => written.push('checkpoint') })

  const answer = await router.apply({ changes: ['config'] })

  assertAnswerShape('reloaded', answer)
  assert.equal(answer.action, 'reloaded')
  assert.deepEqual(answer.replaced, [], 'no plugin changed its instance')
  assert.deepEqual(answer.pending, [])
  assert.equal(answer.restartReason, null)
  assert.deepEqual(queued, [], 'nothing is left over, so no restart is queued')
  assert.match(answer.reason, /生效|换掉/, 'the reason says what happened')
  assert.match(answer.nextStep, /生效/, 'the next step says the change is live')
  assert.deepEqual(written, ['checkpoint'], 'the checkpoint is written before the answer')
})

// ---------------------------------------------------------------------------
// ② restart-queued, because modules are left over
// ---------------------------------------------------------------------------

test('restart-queued: the modules the host could not swap are listed, and a restart is queued', async () => {
  const hmr = fakeHmr({
    reconcile: async () => ({
      pending: [{ url: 'file:///C:/dsh/host-core.js', reason: 'host-module' }],
      restartReason: null,
    }),
  })
  const { router, queued } = makeRouter({ hmr, loader: fakeLoader([]) })

  const answer = await router.apply({ changes: ['host-code'] })

  assertAnswerShape('restart-queued (pending)', answer)
  assert.equal(answer.action, 'restart-queued')
  assert.deepEqual(answer.pending, [{ url: 'file:///C:/dsh/host-core.js', reason: 'host-module' }])
  assert.equal(answer.restartReason, null)
  assert.equal(queued.length, 1, 'the restart is queued exactly once')
  assert.match(queued[0].reason, /restart/i, 'the restart carries the reason it was asked for')
  assert.match(answer.reason, /file:\/\/\/C:\/dsh\/host-core\.js/, 'the reason names the module')
  assert.match(answer.reason, /只能重启/, 'the reason explains that only a restart can finish it')
})

// ---------------------------------------------------------------------------
// ③ restart-queued, because the host gave a host-wide reason
// ---------------------------------------------------------------------------

test('restart-queued: a host-wide reason from the host also means a restart', async () => {
  const hmr = fakeHmr({ reconcile: async () => ({ pending: [], restartReason: 'unmanaged-plugin' }) })
  const { router, queued } = makeRouter({ hmr, loader: fakeLoader([]) })

  const answer = await router.apply({ changes: ['config'] })

  assertAnswerShape('restart-queued (restartReason)', answer)
  assert.equal(answer.action, 'restart-queued')
  assert.deepEqual(answer.pending, [], 'no module is listed, the reason is host-wide')
  assert.equal(answer.restartReason, 'unmanaged-plugin')
  assert.equal(queued.length, 1, 'the restart is queued exactly once')
  assert.match(answer.reason, /不在插件树里的代码/, 'the host reason is spelled out for the user')
})

// ---------------------------------------------------------------------------
// ④ restart-queued, because this host has no hot reload at all
// ---------------------------------------------------------------------------

test('restart-queued: a host without hot reload can only be restarted', async () => {
  const { router, queued } = makeRouter({ hmr: undefined, loader: fakeLoader([]) })

  const answer = await router.apply({ changes: ['config'] })

  assertAnswerShape('restart-queued (no hot reload)', answer)
  assert.equal(answer.action, 'restart-queued')
  assert.equal(answer.restartReason, 'no-hmr')
  assert.deepEqual(answer.replaced, [], 'nothing was reloaded, so nothing was replaced')
  assert.deepEqual(answer.pending, [])
  assert.equal(queued.length, 1, 'the restart is queued exactly once')
  assert.match(answer.reason, /没有热重载/, 'the reason says the host has no hot reload')
})

// ---------------------------------------------------------------------------
// ⑤ busy
// ---------------------------------------------------------------------------

test('busy: a second call while a reload is running starts nothing', async () => {
  const gate = deferred()
  const hmr = fakeHmr({ reconcile: () => gate.promise })
  const { router, queued } = makeRouter({ hmr, loader: fakeLoader([]), timeoutMs: 500 })

  const first = router.apply({ changes: ['config'] })
  const second = await router.apply({ changes: ['config'] })

  assertAnswerShape('busy', second)
  assert.equal(second.action, 'busy')
  assert.deepEqual(second.replaced, [], 'the busy answer replaces nothing')
  assert.deepEqual(second.pending, [])
  assert.equal(second.restartReason, null)
  assert.match(second.reason, /没结束/, 'the reason says the previous reload has not finished')
  assert.match(second.nextStep, /等/, 'the next step says to wait instead of retrying in a loop')

  gate.release({ pending: [], restartReason: null })
  const firstAnswer = await first
  assert.equal(firstAnswer.action, 'reloaded', 'the first call still finishes its own reload')
  assert.deepEqual(queued, [], 'the busy call queued nothing')
})

// ---------------------------------------------------------------------------
// ⑥ timeout
// ---------------------------------------------------------------------------

test('timeout: a reload that does not finish is not a success, and the lock stays held', async () => {
  const gate = deferred()
  const hmr = fakeHmr({ reconcile: () => gate.promise })
  const { router } = makeRouter({ hmr, loader: fakeLoader([]), timeoutMs: 30 })

  const answer = await router.apply({ changes: ['config'] })

  assertAnswerShape('timeout', answer)
  assert.equal(answer.action, 'timeout')
  assert.deepEqual(answer.replaced, [], 'a timeout replaces nothing')
  assert.deepEqual(answer.pending, [])
  assert.equal(answer.restartReason, null)
  assert.match(answer.reason, /没有结束/, 'the reason says the reload is still running')
  assert.match(answer.nextStep, /不能说改动已经生效|再说/, 'the next step refuses to call it live')

  // THE LOCK IS STILL HELD: the reload really is still running, so the second
  // call must not start a second one.
  const second = await router.apply({ changes: ['config'] })
  assert.equal(second.action, 'busy', 'the lock is held while the reload runs')

  // ... AND IT IS RELEASED ONLY WHEN THE RELOAD REALLY ENDS.
  gate.release({ pending: [], restartReason: null })
  await new Promise((resolve) => {
    setTimeout(resolve, 10)
  })
  const third = await router.apply({ changes: ['config'] })
  assert.notEqual(third.action, 'busy', 'the lock is released once the reload ended')
  assert.equal(third.action, 'reloaded')
})

// ---------------------------------------------------------------------------
// ⑦ failed, because the reload threw
// ---------------------------------------------------------------------------

test('failed: a reload that throws never claims the change took effect', async () => {
  const hmr = fakeHmr({
    reconcile: () => {
      throw new Error('the host refused to reconcile')
    },
  })
  const { router, queued } = makeRouter({ hmr, loader: fakeLoader([]) })

  const answer = await router.apply({ changes: ['config'] })

  assertAnswerShape('failed (the reload threw)', answer)
  assert.equal(answer.action, 'failed')
  assert.deepEqual(answer.replaced, [])
  assert.deepEqual(answer.pending, [])
  assert.equal(answer.restartReason, null)
  assert.match(answer.reason, /the host refused to reconcile/, 'the reason carries what the host said')
  assert.match(answer.nextStep, /没有生效/, 'the next step says the change did not take effect')
  assert.deepEqual(queued, [], 'the router does not queue a restart behind a failed reload')
})

test('failed: a host that refuses the reload lock at all is a failure too', async () => {
  const hmr = {
    runExclusive() {
      throw new Error('the host refuses a nested reload')
    },
    reconcileProfile() {
      return { pending: [], restartReason: null }
    },
  }
  const { router } = makeRouter({ hmr, loader: fakeLoader([]) })

  const answer = await router.apply({ changes: ['config'] })

  assertAnswerShape('failed (the lock refused)', answer)
  assert.equal(answer.action, 'failed')
  assert.match(answer.reason, /the host refuses a nested reload/)
})

// ---------------------------------------------------------------------------
// ⑧ failed, because the restart could not be queued
// ---------------------------------------------------------------------------

test('failed: a restart that cannot be queued is a failure, not a quiet success', async () => {
  const hmr = fakeHmr({
    reconcile: async () => ({
      pending: [{ url: 'file:///C:/dsh/host-core.js', reason: 'host-module' }],
      restartReason: null,
    }),
  })
  const { router, queued } = makeRouter({
    hmr,
    loader: fakeLoader([]),
    queueRestart: async () => ({ accepted: false }),
  })

  const answer = await router.apply({ changes: ['host-code'] })

  assertAnswerShape('failed (the restart was not queued)', answer)
  assert.equal(answer.action, 'failed')
  assert.deepEqual(answer.pending, [{ url: 'file:///C:/dsh/host-core.js', reason: 'host-module' }], 'the leftover is still reported')
  assert.equal(queued.length, 1, 'the restart was asked for')
  assert.match(answer.reason, /重启没有排上队/, 'the reason says the restart did not get in')
  assert.match(answer.nextStep, /continuum_apply/, 'the next step asks for a manual restart through continuum_apply')
  assert.match(answer.nextStep, /mode=restart/, 'and it names the gear to use')
})

// ---------------------------------------------------------------------------
// THE SHAPE OF EVERY ANSWER, ON EVERY BRANCH
// ---------------------------------------------------------------------------

/**
 * ONE ANSWER PER BRANCH.
 *
 * Each branch is built on its own router, so the shape of the answer can be
 * checked on all of them at once - and not only on the branch a given test
 * happens to drive.
 *
 * @returns {Promise<{ label: string, answer: object }[]>}
 */
async function collectBranchAnswers() {
  const answers = []
  const record = async (label, run) => {
    answers.push({ label, answer: await run() })
  }

  await record('reloaded', async () => {
    const { router } = makeRouter({
      hmr: fakeHmr({ reconcile: async () => ({ pending: [], restartReason: null }) }),
      loader: fakeLoader([]),
    })
    return router.apply({ changes: ['config'] })
  })

  await record('restart-queued (pending)', async () => {
    const { router } = makeRouter({
      hmr: fakeHmr({
        reconcile: async () => ({
          pending: [{ url: 'file:///a.js', reason: 'host-module' }],
          restartReason: null,
        }),
      }),
      loader: fakeLoader([]),
    })
    return router.apply({ changes: ['host-code'] })
  })

  await record('restart-queued (restartReason)', async () => {
    const { router } = makeRouter({
      hmr: fakeHmr({ reconcile: async () => ({ pending: [], restartReason: 'unmanaged-plugin' }) }),
      loader: fakeLoader([]),
    })
    return router.apply({ changes: ['config'] })
  })

  await record('restart-queued (no hot reload)', async () => {
    const { router } = makeRouter({ hmr: undefined, loader: fakeLoader([]) })
    return router.apply({ changes: ['config'] })
  })

  await record('busy', async () => {
    const gate = deferred()
    const { router } = makeRouter({
      hmr: fakeHmr({ reconcile: () => gate.promise }),
      loader: fakeLoader([]),
      timeoutMs: 500,
    })
    const first = router.apply({ changes: ['config'] })
    const second = await router.apply({ changes: ['config'] })
    gate.release({ pending: [], restartReason: null })
    await first
    return second
  })

  await record('timeout', async () => {
    const gate = deferred()
    const { router } = makeRouter({
      hmr: fakeHmr({ reconcile: () => gate.promise }),
      loader: fakeLoader([]),
      timeoutMs: 30,
    })
    const answer = await router.apply({ changes: ['config'] })
    gate.release({ pending: [], restartReason: null })
    return answer
  })

  await record('failed (the reload threw)', async () => {
    const { router } = makeRouter({
      hmr: fakeHmr({
        reconcile: () => {
          throw new Error('boom')
        },
      }),
      loader: fakeLoader([]),
    })
    return router.apply({ changes: ['config'] })
  })

  await record('failed (the restart was not queued)', async () => {
    const { router } = makeRouter({
      hmr: fakeHmr({
        reconcile: async () => ({
          pending: [{ url: 'file:///a.js', reason: 'host-module' }],
          restartReason: null,
        }),
      }),
      loader: fakeLoader([]),
      queueRestart: async () => ({ accepted: false }),
    })
    return router.apply({ changes: ['host-code'] })
  })

  return answers
}

test('every answer carries exactly the seven schema keys, in the schema order', async () => {
  const answers = await collectBranchAnswers()

  assert.equal(answers.length, 8, 'the eight branches are all here')
  for (const { label, answer } of answers) {
    assertAnswerShape(label, answer)
  }

  // And every action the schema declares is actually reachable.
  const produced = new Set(answers.map(({ answer }) => answer.action))
  assert.deepEqual(
    [...produced].sort(),
    [...APPLY_ACTIONS].sort(),
    'every action the output schema declares was produced by one of the branches',
  )
})

// ---------------------------------------------------------------------------
// WHICH PLUGINS WERE ACTUALLY SWAPPED
// ---------------------------------------------------------------------------

test('a plugin that now runs a new instance is reported as replaced', async () => {
  const loader = fakeLoader([
    loaderEntry('alpha', 1, 'C:/plugins/dsh-alpha/index.js'),
    loaderEntry('beta', 5, 'C:/plugins/dsh-beta/index.js'),
  ])
  const hmr = fakeHmr({
    reconcile: async () => ({ pending: [], restartReason: null }),
    onReload: () => loader.set([
      // `alpha` runs a NEW instance: the uid changed.
      loaderEntry('alpha', 2, 'C:/plugins/dsh-alpha/index.js'),
      // `beta` runs the SAME instance: the uid did not change.
      loaderEntry('beta', 5, 'C:/plugins/dsh-beta/index.js'),
    ]),
  })
  const { router } = makeRouter({ hmr, loader })

  const answer = await router.apply({ changes: ['client-code'] })

  assert.equal(answer.action, 'reloaded')
  assert.deepEqual(answer.replaced, ['dsh-alpha'], 'only the plugin with a new uid is reported')
  assert.match(answer.reason, /dsh-alpha/, 'the reason names the swapped plugin')
})

test('a plugin that was just added is reported as replaced', async () => {
  const loader = fakeLoader([loaderEntry('alpha', 1, 'C:/plugins/dsh-alpha/index.js')])
  const hmr = fakeHmr({
    reconcile: async () => ({ pending: [], restartReason: null }),
    onReload: () => loader.set([
      loaderEntry('alpha', 1, 'C:/plugins/dsh-alpha/index.js'),
      loaderEntry('gamma', 9, 'C:/plugins/dsh-gamma/index.js'),
    ]),
  })
  const { router } = makeRouter({ hmr, loader })

  const answer = await router.apply({ changes: ['install-remove'] })

  assert.equal(answer.action, 'reloaded')
  assert.deepEqual(answer.replaced, ['dsh-gamma'], 'the new plugin is reported')
})

test('a plugin that disappeared is reported as well', async () => {
  const loader = fakeLoader([
    loaderEntry('alpha', 1, 'C:/plugins/dsh-alpha/index.js'),
    loaderEntry('beta', 5, 'C:/plugins/dsh-beta/index.js'),
  ])
  const hmr = fakeHmr({
    reconcile: async () => ({ pending: [], restartReason: null }),
    onReload: () => loader.set([loaderEntry('alpha', 1, 'C:/plugins/dsh-alpha/index.js')]),
  })
  const { router } = makeRouter({ hmr, loader })

  const answer = await router.apply({ changes: ['install-remove'] })

  assert.equal(answer.action, 'reloaded')
  assert.deepEqual(answer.replaced, ['dsh-beta'], 'the removed plugin is reported')
})

// ---------------------------------------------------------------------------
// THE OPTIONAL SERVICE IS OPTIONAL
// ---------------------------------------------------------------------------

test('serviceOf reads an optional service through ctx.get', () => {
  const hmr = { runExclusive() {} }
  assert.equal(serviceOf({ get: (name) => (name === 'hmr' ? hmr : undefined) }, 'hmr'), hmr)
  assert.equal(serviceOf({ get: () => undefined }, 'hmr'), undefined)
})

test('serviceOf survives a get that throws', () => {
  assert.equal(
    serviceOf({
      get() {
        throw new Error('no such service')
      },
    }, 'hmr'),
    undefined,
    'a get that throws is the same as a service that is not there',
  )
})

test('serviceOf falls back to the property on a host without ctx.get', () => {
  const hmr = { runExclusive() {} }
  assert.equal(serviceOf({ hmr }, 'hmr'), hmr)
})

test('serviceOf never throws, not even for a context that refuses the property', () => {
  // A Cordis context THROWS for a service this plugin never declared in
  // `inject` ("cannot get property \"hmr\" without inject"). Reading an
  // OPTIONAL service must not turn that into a crash of the plugin itself.
  const hostile = new Proxy({}, {
    get(target, property) {
      if (property === 'get') return undefined
      throw new Error(`cannot get property "${String(property)}" without inject`)
    },
  })

  assert.equal(serviceOf(hostile, 'hmr'), undefined, 'a context that refuses the property answers "not there"')
})
