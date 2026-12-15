/**
 * THE PAGE VERDICT — does the page have to be refreshed?
 *
 * `lib/apply.js` reloads the plugins that changed. When that is done, ONE
 * question is left: the page is still running the OLD bytes — does it have to
 * be refreshed?
 *
 * The lazy answer is "a plugin was replaced, so refresh". That is wrong in the
 * expensive direction: a refresh flickers the window and throws away the
 * draft the user has not sent yet. The precise answer comes from the HOST's
 * own client graph: the rows of that graph are the artifacts the page runs,
 * and every row carries a revision. Nothing changed in the graph means the
 * page runs the same bytes and must NOT be refreshed.
 *
 * So this file pins five things:
 *
 *   1. A changed revision  -> refresh, and the plugin is named.
 *   2. A swapped plugin whose artifacts did not change -> NO refresh.
 *   3. A new row or a gone row -> refresh, and the row is named.
 *   4. A graph that cannot be read -> a DEGRADED verdict that says WHY, and
 *      the coarse rule ("a plugin was replaced, so refresh").
 *   5. The answer of `continuum_apply` still has exactly SIX keys: the verdict
 *      about the page lives in the WORDS (`reason` / `nextStep`), never in a
 *      seventh key — the tool's output schema is strict, and one key too many
 *      makes the whole answer invalid while the action already happened.
 *
 * The first four are checked twice: once on the pure functions, and once
 * through the router (`createApplyService`), because the router is what
 * actually calls `bumpReloadToken()` — and "does not refresh" only counts if
 * the refresh switch is really NOT pulled.
 *
 * ESM only, Node builtins only. Nothing here touches a real machine.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import {
  compareClientGraphs,
  createApplyService,
  decidePageRefresh,
  describePageRefresh,
  readClientGraph,
} from '../lib/apply.js'

/**
 * The eight keys every answer carries, in the order the schema declares them.
 *
 * `willResume` came with the restart cycle (2026-12-13): the answer says
 * whether THIS session is one of the sessions the pending restart will wake.
 */
const ANSWER_KEYS = ['action', 'did', 'replaced', 'pending', 'restartReason', 'reason', 'nextStep', 'willResume']

/**
 * The shape `readClientGraph` answers with when the graph CAN be read.
 *
 * @param {[string, string][]} rows the rows: `[id, revision]`
 * @returns {{ ok: boolean, entries: Map<string, string>, reason: string }}
 */
function readable(rows) {
  return { ok: true, entries: new Map(rows), reason: '' }
}

/**
 * The shape `readClientGraph` answers with when the graph CANNOT be read.
 *
 * @param {string} reason why it could not be read
 * @returns {{ ok: boolean, entries: null, reason: string }}
 */
function unreadable(reason) {
  return { ok: false, entries: null, reason }
}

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
 * @param {() => void} [options.onReload] runs inside the reload (the loader and
 *        the client graph change here)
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
 * The host's client graph: the rows the page runs, each with a revision.
 * The reload changes the rows - that is the whole point of the graph.
 *
 * @param {[string, string][]} [initial] the rows before the reload
 * @returns {{ graph: () => object, set: (next: [string, string][]) => void }}
 */
function fakeClientModules(initial = []) {
  let rows = initial
  return {
    graph() {
      return { entries: rows.map(([id, rev]) => ({ id, rev })) }
    },
    set(next) {
      rows = next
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
 * @param {unknown} [options.clientModules] the client graph service
 * @returns {object}
 */
function fakeCtx({ hmr, loader, clientModules } = {}) {
  return {
    get(name) {
      if (name === 'hmr') return hmr
      if (name === 'loader') return loader
      if (name === 'clientModules') return clientModules
      return undefined
    },
  }
}

/**
 * The router, with every dependency faked.
 *
 * `bumps` records every call of the refresh switch, so a test can tell
 * "the page was asked to refresh" from "the page was left alone".
 *
 * @param {object} [options]
 * @param {unknown} [options.hmr] the fake hot reload service
 * @param {object} [options.loader] the fake loader
 * @param {object} [options.clientModules] the fake client graph service
 * @param {number} [options.timeoutMs] how long the reload may take
 * @returns {{ router: { apply: Function }, bumps: string[] }}
 */
function makeRouter({ hmr, loader, clientModules, timeoutMs = 1000 } = {}) {
  const ctx = fakeCtx({ hmr, loader, clientModules })
  const bumps = []
  const router = createApplyService({
    getContext: () => ctx,
    log: { info() {}, warn() {}, error() {} },
    queueRestart: async () => ({ accepted: true }),
    persist: () => {},
    bumpReloadToken: () => {
      bumps.push('bump')
    },
    timeoutMs,
  })
  return { router, bumps }
}

/**
 * The shape of an answer, checked on every branch that produces one.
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
  assert.equal(typeof answer.reason, 'string', `${label}: the reason is a sentence`)
  assert.equal(typeof answer.nextStep, 'string', `${label}: the next step is a sentence`)
}

// ---------------------------------------------------------------------------
// ① A CHANGED REVISION -> REFRESH, AND THE PLUGIN IS NAMED
// ---------------------------------------------------------------------------

test('a changed revision means the page has to be refreshed, and the plugin is named', () => {
  const before = readable([['dsh-alpha', 'rev-1'], ['dsh-beta', 'rev-1']])
  const after = readable([['dsh-alpha', 'rev-2'], ['dsh-beta', 'rev-1']])

  const decision = decidePageRefresh({ before, after, replaced: ['dsh-alpha'] })

  assert.equal(decision.mode, 'precise', 'the graph could be read, so the verdict is precise')
  assert.equal(decision.refresh, true, 'the page runs different bytes, so it must be refreshed')
  assert.equal(decision.changed, true)
  assert.deepEqual(decision.revised, ['dsh-alpha'], 'the plugin whose artifact changed is named')
  assert.deepEqual(decision.added, [], 'nothing was added')
  assert.deepEqual(decision.removed, [], 'nothing disappeared')
  assert.equal(decision.reason, '', 'a precise verdict has nothing to excuse')
})

// ---------------------------------------------------------------------------
// ② A SWAPPED PLUGIN WHOSE ARTIFACTS DID NOT CHANGE -> NO REFRESH
//    (the most valuable line of the whole file: no flicker, no lost draft)
// ---------------------------------------------------------------------------

test('a swapped plugin whose artifacts did not change does not need a refresh', () => {
  const before = readable([['dsh-alpha', 'rev-1']])
  const after = readable([['dsh-alpha', 'rev-1']])

  const decision = decidePageRefresh({ before, after, replaced: ['dsh-alpha'] })

  assert.equal(decision.mode, 'precise')
  assert.equal(decision.refresh, false, 'the page runs the same bytes, so it must NOT be refreshed')
  assert.equal(decision.changed, false)
  assert.deepEqual(decision.added, [])
  assert.deepEqual(decision.removed, [])
  assert.deepEqual(decision.revised, [])
})

// ---------------------------------------------------------------------------
// ③ A NEW ROW OR A GONE ROW -> REFRESH, AND THE ROW IS NAMED
// ---------------------------------------------------------------------------

test('a new row means the page has to be refreshed, and the new row is named', () => {
  const before = readable([['dsh-alpha', 'rev-1']])
  const after = readable([['dsh-alpha', 'rev-1'], ['dsh-gamma', 'rev-1']])

  const decision = decidePageRefresh({ before, after, replaced: [] })

  assert.equal(decision.mode, 'precise')
  assert.equal(decision.refresh, true)
  assert.deepEqual(decision.added, ['dsh-gamma'], 'the new row is named')
  assert.deepEqual(decision.removed, [])
  assert.deepEqual(decision.revised, [])
})

test('a row that disappeared means the page has to be refreshed, and the gone row is named', () => {
  const before = readable([['dsh-alpha', 'rev-1'], ['dsh-beta', 'rev-1']])
  const after = readable([['dsh-alpha', 'rev-1']])

  const decision = decidePageRefresh({ before, after, replaced: [] })

  assert.equal(decision.mode, 'precise')
  assert.equal(decision.refresh, true)
  assert.deepEqual(decision.removed, ['dsh-beta'], 'the gone row is named')
  assert.deepEqual(decision.added, [])
  assert.deepEqual(decision.revised, [])
})

// ---------------------------------------------------------------------------
// ④ THE GRAPH CANNOT BE READ -> A DEGRADED VERDICT THAT SAYS WHY
// ---------------------------------------------------------------------------

test('a graph that cannot be read degrades the verdict and says why', () => {
  const before = unreadable('这台宿主没有客户端图服务（ctx.clientModules）')
  const after = unreadable('这台宿主没有客户端图服务（ctx.clientModules）')

  const decision = decidePageRefresh({ before, after, replaced: ['dsh-alpha'] })

  assert.equal(decision.mode, 'degraded', 'the answer is a rough one, and it says so')
  assert.equal(decision.refresh, true, 'the coarse rule: a plugin was replaced, so refresh')
  assert.equal(decision.changed, false, 'a degraded verdict knows nothing about the artifacts')
  assert.deepEqual(decision.added, [])
  assert.deepEqual(decision.removed, [])
  assert.deepEqual(decision.revised, [])
  assert.equal(decision.reason, '这台宿主没有客户端图服务（ctx.clientModules）', 'the reason says why')
  assert.match(decision.reason, /客户端图/, 'the reason names what could not be read')
})

test('a degraded verdict refreshes only when a plugin was actually replaced', () => {
  const before = unreadable('读不到客户端图')
  const after = unreadable('读不到客户端图')

  const withPlugin = decidePageRefresh({ before, after, replaced: ['dsh-alpha'] })
  const withoutPlugin = decidePageRefresh({ before, after, replaced: [] })

  assert.equal(withPlugin.refresh, true, 'a plugin was replaced -> refresh')
  assert.equal(withoutPlugin.refresh, false, 'nothing was replaced -> no refresh')
  assert.equal(withoutPlugin.mode, 'degraded')
})

test('every way of not being able to read the graph degrades the verdict and says why', () => {
  const cases = [
    {
      label: 'the service is not there',
      ctx: fakeCtx({}),
      expect: /客户端图服务/,
    },
    {
      label: 'the host throws',
      ctx: fakeCtx({
        clientModules: {
          graph() {
            throw new Error('the graph blew up')
          },
        },
      }),
      expect: /the graph blew up/,
    },
    {
      label: 'the shape is not one this plugin knows',
      ctx: fakeCtx({
        clientModules: {
          graph() {
            return { entries: [{ id: 'dsh-alpha' }] }
          },
        },
      }),
      expect: /id 或 rev/,
    },
  ]

  for (const item of cases) {
    const before = readClientGraph(item.ctx)

    assert.equal(before.ok, false, `${item.label}: the graph is not readable`)
    assert.equal(before.entries, null, `${item.label}: there are no entries to compare`)
    assert.match(before.reason, item.expect, `${item.label}: the reason says what happened`)

    const decision = decidePageRefresh({ before, after: before, replaced: ['dsh-alpha'] })
    assert.equal(decision.mode, 'degraded', `${item.label}: the verdict degrades`)
    assert.equal(decision.refresh, true, `${item.label}: the coarse rule applies`)
    assert.equal(decision.reason, before.reason, `${item.label}: the reason is carried through`)
  }
})

test('a graph that can be read is read into an id -> revision map', () => {
  const ctx = fakeCtx({
    clientModules: fakeClientModules([['dsh-alpha', 'rev-1'], ['dsh-beta', 'rev-2']]),
  })

  const graph = readClientGraph(ctx)

  assert.equal(graph.ok, true)
  assert.equal(graph.reason, '')
  assert.ok(graph.entries instanceof Map, 'the entries are a map')
  assert.deepEqual([...graph.entries.entries()], [['dsh-alpha', 'rev-1'], ['dsh-beta', 'rev-2']])
})

// ---------------------------------------------------------------------------
// THE COMPARISON ITSELF
// ---------------------------------------------------------------------------

test('the comparison tells the three kinds of change apart, and sorts them', () => {
  const before = new Map([
    ['dsh-beta', 'rev-1'],
    ['dsh-alpha', 'rev-1'],
  ])
  const after = new Map([
    ['dsh-gamma', 'rev-1'],
    ['dsh-alpha', 'rev-2'],
  ])

  const diff = compareClientGraphs(before, after)

  assert.deepEqual(diff.added, ['dsh-gamma'])
  assert.deepEqual(diff.removed, ['dsh-beta'])
  assert.deepEqual(diff.revised, ['dsh-alpha'])
  assert.equal(diff.changed, true)
})

test('two identical graphs have nothing changed', () => {
  const rows = new Map([['dsh-alpha', 'rev-1']])
  const diff = compareClientGraphs(rows, new Map(rows))

  assert.deepEqual(diff.added, [])
  assert.deepEqual(diff.removed, [])
  assert.deepEqual(diff.revised, [])
  assert.equal(diff.changed, false)
})

// ---------------------------------------------------------------------------
// THE VERDICT IN ONE SENTENCE
// ---------------------------------------------------------------------------

test('the verdict says what happened, in the words a person can act on', () => {
  const unchanged = describePageRefresh(decidePageRefresh({
    before: readable([['dsh-alpha', 'rev-1']]),
    after: readable([['dsh-alpha', 'rev-1']]),
    replaced: ['dsh-alpha'],
  }))
  assert.match(unchanged, /不用刷新/, 'an unchanged page does not have to be refreshed')
  assert.match(unchanged, /草稿/, 'the reason mentions the draft that must not be lost')

  const changed = describePageRefresh(decidePageRefresh({
    before: readable([['dsh-alpha', 'rev-1']]),
    after: readable([['dsh-alpha', 'rev-2']]),
    replaced: ['dsh-alpha'],
  }))
  assert.match(changed, /要刷新/, 'a changed page has to be refreshed')
  assert.match(changed, /dsh-alpha/, 'the changed plugin is named')

  const degraded = describePageRefresh(decidePageRefresh({
    before: unreadable('这台宿主没有客户端图服务（ctx.clientModules）'),
    after: unreadable('这台宿主没有客户端图服务（ctx.clientModules）'),
    replaced: ['dsh-alpha'],
  }))
  assert.match(degraded, /粗判/, 'a degraded verdict says it is a rough one')
  assert.match(degraded, /客户端图/, 'a degraded verdict says why')
})

// ---------------------------------------------------------------------------
// THROUGH THE ROUTER: THE REFRESH SWITCH IS REALLY PULLED (OR REALLY NOT)
// ---------------------------------------------------------------------------

test('through the router: a changed artifact refreshes the page', async () => {
  const loader = fakeLoader([loaderEntry('alpha', 1, 'C:/plugins/dsh-alpha/index.js')])
  const clientModules = fakeClientModules([['dsh-alpha', 'rev-1']])
  const hmr = fakeHmr({
    reconcile: async () => ({ pending: [], restartReason: null }),
    onReload: () => {
      loader.set([loaderEntry('alpha', 2, 'C:/plugins/dsh-alpha/index.js')])
      clientModules.set([['dsh-alpha', 'rev-2']])
    },
  })
  const { router, bumps } = makeRouter({ hmr, loader, clientModules })

  const answer = await router.apply({ changes: ['client-code'] })

  assertAnswerShape('reloaded (the artifact changed)', answer)
  assert.equal(answer.action, 'reloaded')
  assert.deepEqual(bumps, ['bump'], 'the page is asked to refresh')
  assert.match(answer.reason, /dsh-alpha/, 'the reason names the plugin whose artifact changed')
  assert.match(answer.nextStep, /刷新/, 'the next step tells the model the page will refresh')
})

test('through the router: a swapped plugin whose artifacts did not change leaves the page alone', async () => {
  const loader = fakeLoader([loaderEntry('alpha', 1, 'C:/plugins/dsh-alpha/index.js')])
  const clientModules = fakeClientModules([['dsh-alpha', 'rev-1']])
  const hmr = fakeHmr({
    reconcile: async () => ({ pending: [], restartReason: null }),
    onReload: () => {
      // The plugin IS swapped (a new uid) ...
      loader.set([loaderEntry('alpha', 2, 'C:/plugins/dsh-alpha/index.js')])
      // ... but the artifact the page runs did not change by a single byte.
      clientModules.set([['dsh-alpha', 'rev-1']])
    },
  })
  const { router, bumps } = makeRouter({ hmr, loader, clientModules })

  const answer = await router.apply({ changes: ['client-code'] })

  assertAnswerShape('reloaded (nothing changed on the page)', answer)
  assert.equal(answer.action, 'reloaded')
  assert.deepEqual(answer.replaced, ['dsh-alpha'], 'the plugin really was swapped')
  assert.deepEqual(bumps, [], 'the page is NOT asked to refresh: no flicker, no lost draft')
  assert.match(answer.reason, /不用刷新/, 'the reason says the page does not have to be refreshed')
  assert.match(answer.nextStep, /页面不用刷新/, 'the next step says the draft is safe')
})

test('through the router: a new artifact refreshes the page and is named', async () => {
  const loader = fakeLoader([loaderEntry('alpha', 1, 'C:/plugins/dsh-alpha/index.js')])
  const clientModules = fakeClientModules([['dsh-alpha', 'rev-1']])
  const hmr = fakeHmr({
    reconcile: async () => ({ pending: [], restartReason: null }),
    onReload: () => {
      loader.set([loaderEntry('alpha', 2, 'C:/plugins/dsh-alpha/index.js')])
      clientModules.set([['dsh-alpha', 'rev-1'], ['dsh-gamma', 'rev-1']])
    },
  })
  const { router, bumps } = makeRouter({ hmr, loader, clientModules })

  const answer = await router.apply({ changes: ['client-code'] })

  assert.deepEqual(bumps, ['bump'], 'the page is asked to refresh')
  assert.match(answer.reason, /dsh-gamma/, 'the reason names the new artifact')
})

test('through the router: a host without a client graph falls back to the coarse rule and says so', async () => {
  const loader = fakeLoader([loaderEntry('alpha', 1, 'C:/plugins/dsh-alpha/index.js')])
  const hmr = fakeHmr({
    reconcile: async () => ({ pending: [], restartReason: null }),
    onReload: () => loader.set([loaderEntry('alpha', 2, 'C:/plugins/dsh-alpha/index.js')]),
  })
  // NOTE: no `clientModules` at all - this host cannot be asked.
  const { router, bumps } = makeRouter({ hmr, loader })

  const answer = await router.apply({ changes: ['client-code'] })

  assertAnswerShape('reloaded (degraded)', answer)
  assert.equal(answer.action, 'reloaded')
  assert.deepEqual(answer.replaced, ['dsh-alpha'], 'a plugin was replaced')
  assert.deepEqual(bumps, ['bump'], 'the coarse rule: a plugin was replaced, so refresh')
  assert.match(answer.reason, /粗判/, 'the reason says the answer is a rough one')
  assert.match(answer.reason, /客户端图/, 'the reason says what could not be read')
})

test('through the router: a host without a client graph and without a swap leaves the page alone', async () => {
  const loader = fakeLoader([loaderEntry('alpha', 1, 'C:/plugins/dsh-alpha/index.js')])
  const hmr = fakeHmr({
    reconcile: async () => ({ pending: [], restartReason: null }),
    onReload: () => loader.set([loaderEntry('alpha', 2, 'C:/plugins/dsh-alpha/index.js')]),
  })
  const { router, bumps } = makeRouter({ hmr, loader: fakeLoader([]) })

  const answer = await router.apply({ changes: ['client-code'] })

  assert.equal(answer.action, 'reloaded')
  assert.deepEqual(answer.replaced, [], 'nothing was swapped')
  assert.deepEqual(bumps, [], 'the coarse rule says: nothing was replaced, so no refresh')
  assert.match(answer.reason, /粗判/, 'the reason still says the answer is a rough one')
})

// ---------------------------------------------------------------------------
// ⑤ THE ANSWER STILL HAS EXACTLY SIX KEYS
// ---------------------------------------------------------------------------

test('the verdict about the page lives in the words, never in a seventh key', async () => {
  const answers = []

  // (a) precise, the artifact changed
  {
    const loader = fakeLoader([loaderEntry('alpha', 1, 'C:/plugins/dsh-alpha/index.js')])
    const clientModules = fakeClientModules([['dsh-alpha', 'rev-1']])
    const hmr = fakeHmr({
      reconcile: async () => ({ pending: [], restartReason: null }),
      onReload: () => {
        loader.set([loaderEntry('alpha', 2, 'C:/plugins/dsh-alpha/index.js')])
        clientModules.set([['dsh-alpha', 'rev-2']])
      },
    })
    const { router } = makeRouter({ hmr, loader, clientModules })
    answers.push(await router.apply({ changes: ['client-code'] }))
  }

  // (b) precise, nothing changed
  {
    const loader = fakeLoader([loaderEntry('alpha', 1, 'C:/plugins/dsh-alpha/index.js')])
    const clientModules = fakeClientModules([['dsh-alpha', 'rev-1']])
    const hmr = fakeHmr({
      reconcile: async () => ({ pending: [], restartReason: null }),
      onReload: () => {
        loader.set([loaderEntry('alpha', 2, 'C:/plugins/dsh-alpha/index.js')])
        clientModules.set([['dsh-alpha', 'rev-1']])
      },
    })
    const { router } = makeRouter({ hmr, loader, clientModules })
    answers.push(await router.apply({ changes: ['client-code'] }))
  }

  // (c) degraded, the graph cannot be read
  {
    const loader = fakeLoader([loaderEntry('alpha', 1, 'C:/plugins/dsh-alpha/index.js')])
    const hmr = fakeHmr({
      reconcile: async () => ({ pending: [], restartReason: null }),
      onReload: () => loader.set([loaderEntry('alpha', 2, 'C:/plugins/dsh-alpha/index.js')]),
    })
    const { router } = makeRouter({ hmr, loader })
    answers.push(await router.apply({ changes: ['client-code'] }))
  }

  assert.equal(answers.length, 3, 'the three verdicts are all here')
  for (const answer of answers) {
    assert.deepEqual(
      Object.keys(answer),
      ANSWER_KEYS,
      'exactly the seven schema keys: the verdict about the page is not a key of its own',
    )
    assert.ok(
      !('refresh' in answer) && !('pageRefresh' in answer) && !('mode' in answer),
      'no key carries the verdict',
    )
    assert.match(
      answer.reason,
      /页面要不要刷新/,
      'the verdict about the page is in the reason, in words',
    )
    assert.match(answer.nextStep, /刷新/, 'the next step tells the model what the page will do')
  }
})
