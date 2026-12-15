/**
 * A HOST THAT CANNOT BE RESTARTED MUST NOT BE TOLD "A RESTART IS QUEUED".
 *
 * THE BUG THIS FILE PINS: the tool answered "a restart is queued" the moment
 * the request was queued, but whether this host CAN be restarted at all was
 * only checked when the restart was about to RUN - minutes later, at the next
 * idle moment. A hosted host with an empty `restartCommand` was therefore
 * told "queued", and then nothing ever happened: the only trace was one line
 * in the log. The promise was in the ANSWER, and the answer is what the model
 * repeats to the user.
 *
 * THE FIX HAS TWO HALVES, AND THIS FILE PINS BOTH:
 *
 *   1. THE QUESTION IS ASKED BEFORE THE PROMISE IS MADE. The queue-time check
 *      (lib/apply.js) refuses to say "restart-queued" on a host that cannot
 *      be restarted, and says what is missing instead.
 *   2. THERE IS ONE RULE, IN ONE PLACE. The queue-time check and the
 *      execution-time check (index.js) call THE SAME exported function, so the
 *      two cannot answer differently. That is proved here by ASSERTIONS, not
 *      by reading the diff: the function is exported, the two call sites are
 *      checked against the source, and a matrix of hosts is driven through
 *      both sides at once.
 *
 * ESM only, Node builtins only. Nothing here touches a real machine.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'

import {
  APPLY_ACTIONS,
  APPLY_DIDS,
  createApplyService,
  describeRestartCapability,
} from '../lib/apply.js'

/**
 * The eight keys every answer carries, in the order the schema declares them.
 *
 * `willResume` came with the restart cycle (2026-12-13): the answer says
 * whether THIS session is one of the sessions the pending restart will wake.
 */
const ANSWER_KEYS = ['action', 'did', 'replaced', 'pending', 'restartReason', 'reason', 'nextStep', 'willResume']

/** The source of the plugin's entry point (the execution-time side). */
const INDEX_SOURCE = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')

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
 * A loader whose entries can change.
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
 * @param {object} [options]
 * @param {() => unknown} [options.reconcile] what `reconcileProfile` returns
 * @returns {object}
 */
function fakeHmr({ reconcile } = {}) {
  return {
    runExclusive(body) {
      return Promise.resolve().then(() => body())
    },
    reconcileProfile() {
      if (typeof reconcile !== 'function') return { pending: [], restartReason: null }
      return reconcile()
    },
  }
}

/**
 * A fake context. `ctx.get` is Cordis' door for an OPTIONAL service.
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
 * @param {unknown} [options.loader] the fake loader
 * @param {() => object} [options.getRestartCapability] what this host can do about a restart
 * @returns {{ router: { apply: Function }, queued: object[] }}
 */
function makeRouter({ hmr, loader, getRestartCapability } = {}) {
  const ctx = fakeCtx({ hmr, loader })
  const queued = []
  const router = createApplyService({
    getContext: () => ctx,
    log: { info() {}, warn() {}, error() {} },
    queueRestart: async (request) => {
      queued.push(request)
      return { accepted: true }
    },
    persist: () => {},
    timeoutMs: 1000,
    ...(typeof getRestartCapability === 'function' ? { getRestartCapability } : {}),
  })
  return { router, queued }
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
  assert.ok(Array.isArray(answer.pending), `${label}: pending is a list`)
  assert.equal(typeof answer.reason, 'string', `${label}: the reason is a sentence`)
  assert.equal(typeof answer.nextStep, 'string', `${label}: the next step is a sentence`)
}

/**
 * THE HOSTS THIS FILE KNOWS ABOUT.
 *
 * The first two are the ones the task is about; the last two are the
 * "must not be broken" ones.
 */
const HOSTED_WITHOUT_A_COMMAND = {
  config: { restartMode: 'command', restartCommand: '' },
  env: { isDesktopApp: false, appExePath: null },
}

const HOSTED_WITH_A_COMMAND = {
  config: { restartMode: 'command', restartCommand: '/home/fg/restart-web.sh' },
  env: { isDesktopApp: false, appExePath: null },
}

const DESKTOP_APP = {
  config: { restartMode: 'app', restartCommand: '' },
  env: { isDesktopApp: true, appExePath: 'C:/Program Files/DeepSeek Harness/DeepSeek Harness.exe' },
}

const DESKTOP_APP_WITHOUT_A_PATH = {
  config: { restartMode: 'app', restartCommand: '' },
  env: { isDesktopApp: true, appExePath: null },
}

// ---------------------------------------------------------------------------
// ① THE FUNCTION ITSELF
// ---------------------------------------------------------------------------

test('describeRestartCapability: a hosted host with no restart command cannot be restarted', () => {
  const capability = describeRestartCapability(HOSTED_WITHOUT_A_COMMAND)

  assert.equal(capability.canRestart, false, 'there is no way to restart this host')
  assert.equal(capability.useCustomCommand, false, 'the command mode needs a command, and there is none')
  assert.equal(capability.canRelaunchDesktop, false, 'and it is not the desktop app')
  assert.equal(capability.missing, 'restartCommand', 'the missing field is named')
  assert.match(capability.reason, /restartCommand/, 'the reason names the field to fill in')
  assert.match(capability.reason, /空/, 'the reason says it is empty')
})

test('describeRestartCapability: a hosted host with a restart command can be restarted', () => {
  const capability = describeRestartCapability(HOSTED_WITH_A_COMMAND)

  assert.equal(capability.canRestart, true)
  assert.equal(capability.useCustomCommand, true)
  assert.equal(capability.canRelaunchDesktop, false)
  assert.equal(capability.missing, '', 'nothing is missing')
  assert.equal(capability.reason, '', 'and there is nothing to complain about')
})

test('describeRestartCapability: the desktop app can be restarted', () => {
  const capability = describeRestartCapability(DESKTOP_APP)

  assert.equal(capability.canRestart, true)
  assert.equal(capability.canRelaunchDesktop, true)
  assert.equal(capability.useCustomCommand, false)
  assert.equal(capability.appExePathKnown, true)
})

test('describeRestartCapability: the desktop app without a known binary cannot be relaunched', () => {
  const capability = describeRestartCapability(DESKTOP_APP_WITHOUT_A_PATH)

  assert.equal(capability.canRestart, false, 'without the binary the plugin cannot start the app again')
  assert.equal(capability.canRelaunchDesktop, false, 'a desktop app with no binary is not relaunchable')
  assert.equal(capability.missing, 'appExePath')
  assert.match(capability.reason, /appExePath/)
})

test('describeRestartCapability: a mode that is neither app nor command falls back to app', () => {
  // THE SAME FALLBACK THE PLUGIN'S OWN CONFIG NORMALIZATION APPLIES
  // (index.js: `if (config.restartMode !== 'app' && config.restartMode !== 'command') ...`).
  // The two must not disagree about what a typo'd mode means.
  const capability = describeRestartCapability({
    config: { restartMode: 'cmd', restartCommand: '/home/fg/restart-web.sh' },
    env: { isDesktopApp: false, appExePath: null },
  })

  assert.equal(capability.mode, 'app', 'the mode really used is app')
  assert.equal(capability.configuredMode, 'cmd', 'and the mode that was written down is still reported')
  assert.equal(capability.canRestart, false, 'a hosted host with a typo is not restartable either')
})

// ---------------------------------------------------------------------------
// ② THE QUEUE-TIME GATE: NO MEANS, NO PROMISE
// ---------------------------------------------------------------------------

test('no restart method: the answer is action=failed (NOT restart-queued) and it names the missing field', async () => {
  const hmr = fakeHmr({
    reconcile: async () => ({
      pending: [{ url: 'file:///C:/dsh/host-core.js', reason: 'host-module' }],
      restartReason: null,
    }),
  })
  const { router, queued } = makeRouter({
    hmr,
    loader: fakeLoader([loaderEntry('alpha', 1, 'C:/plugins/dsh-alpha/index.js')]),
    getRestartCapability: () => describeRestartCapability(HOSTED_WITHOUT_A_COMMAND),
  })

  const answer = await router.apply({ changes: ['host-code'] })

  assertAnswerShape('no restart method', answer)
  assert.equal(answer.action, 'failed', 'the answer is a failure, not a queued restart')
  assert.notEqual(answer.action, 'restart-queued', 'it never says "restart-queued"')
  assert.equal(answer.did, 'nothing', 'nothing was applied and nothing was queued')
  assert.deepEqual(queued, [], 'the restart was never queued: a promise nobody can keep')
  assert.match(answer.reason, /没有重启手段/, 'the reason says there is no way to restart')
  assert.match(answer.reason, /restartCommand/, 'and it names the field that is missing')
  assert.match(answer.nextStep, /restartCommand/, 'the next step says what to fill in')
})

test('no restart method: the "restart" gear fails the same way', async () => {
  const { router, queued } = makeRouter({
    hmr: fakeHmr(),
    loader: fakeLoader([]),
    getRestartCapability: () => describeRestartCapability(HOSTED_WITHOUT_A_COMMAND),
  })

  const answer = await router.apply({ mode: 'restart' })

  assertAnswerShape('no restart method (mode=restart)', answer)
  assert.equal(answer.action, 'failed')
  assert.equal(answer.did, 'nothing')
  assert.deepEqual(queued, [], 'nothing was queued')
  assert.match(answer.reason, /restartCommand/, 'the reason names what is missing')
})

test('no restart method: a host without hot reload fails the same way', async () => {
  const { router, queued } = makeRouter({
    hmr: undefined,
    loader: fakeLoader([]),
    getRestartCapability: () => describeRestartCapability(HOSTED_WITHOUT_A_COMMAND),
  })

  const answer = await router.apply({ changes: ['config'] })

  assertAnswerShape('no restart method (no hot reload)', answer)
  assert.equal(answer.action, 'failed')
  assert.equal(answer.did, 'nothing')
  assert.deepEqual(queued, [])
  assert.match(answer.reason, /restartCommand/)
})

// ---------------------------------------------------------------------------
// ③ THE HOSTS THAT CAN BE RESTARTED ARE NOT BROKEN
// ---------------------------------------------------------------------------

test('the desktop app still gets "restart-queued" (the fix must not misfire)', async () => {
  const hmr = fakeHmr({
    reconcile: async () => ({
      pending: [{ url: 'file:///C:/dsh/host-core.js', reason: 'host-module' }],
      restartReason: null,
    }),
  })
  const { router, queued } = makeRouter({
    hmr,
    loader: fakeLoader([]),
    getRestartCapability: () => describeRestartCapability(DESKTOP_APP),
  })

  const answer = await router.apply({ changes: ['host-code'] })

  assertAnswerShape('desktop app', answer)
  assert.equal(answer.action, 'restart-queued', 'the desktop app is told exactly what it was told before')
  assert.equal(answer.did, 'restart-queued')
  assert.equal(queued.length, 1, 'the restart is queued exactly once')
  assert.match(answer.reason, /已排队重启/, 'the reason still says the restart is queued')
})

test('a hosted host with a restart command still gets "restart-queued"', async () => {
  const hmr = fakeHmr({
    reconcile: async () => ({
      pending: [{ url: 'file:///C:/dsh/host-core.js', reason: 'host-module' }],
      restartReason: null,
    }),
  })
  const { router, queued } = makeRouter({
    hmr,
    loader: fakeLoader([]),
    getRestartCapability: () => describeRestartCapability(HOSTED_WITH_A_COMMAND),
  })

  const answer = await router.apply({ changes: ['host-code'] })

  assertAnswerShape('hosted with a command', answer)
  assert.equal(answer.action, 'restart-queued')
  assert.equal(answer.did, 'restart-queued')
  assert.equal(queued.length, 1, 'the restart is queued exactly once')
})

test('a host whose capability nobody supplied is not blocked (an unknown fact must not stop a restart)', async () => {
  const hmr = fakeHmr({
    reconcile: async () => ({
      pending: [{ url: 'file:///C:/dsh/host-core.js', reason: 'host-module' }],
      restartReason: null,
    }),
  })
  const { router, queued } = makeRouter({ hmr, loader: fakeLoader([]) })

  const answer = await router.apply({ changes: ['host-code'] })

  assertAnswerShape('unknown capability', answer)
  assert.equal(answer.action, 'restart-queued', 'the old behaviour is kept when nobody supplies the fact')
  assert.equal(queued.length, 1)
})

// ---------------------------------------------------------------------------
// ④ ONE RULE, ONE PLACE - PROVED BY ASSERTIONS, NOT BY READING THE DIFF
// ---------------------------------------------------------------------------

test('the execution-time check in index.js calls the exported function, and has no copy of the rule', () => {
  // THE IMPORT: the function is the ONE both sides use.
  assert.match(
    INDEX_SOURCE,
    /import\s*\{[^}]*describeRestartCapability[^}]*\}\s*from\s*'\.\/lib\/apply\.js'/s,
    'index.js imports describeRestartCapability from lib/apply.js',
  )
  // THE CALL: the execution-time branch asks that function.
  assert.match(
    INDEX_SOURCE,
    /describeRestartCapability\(\{\s*config,\s*env\s*\}\)/,
    'the execution-time check calls describeRestartCapability({ config, env })',
  )
  // NO SECOND COPY OF THE RULE. If index.js kept its own expression, the two
  // sides could drift apart - which is the whole failure this fix removes.
  assert.doesNotMatch(
    INDEX_SOURCE,
    /config\.restartMode\s*===\s*'command'\s*&&\s*config\.restartCommand\.trim\(\)\s*!==\s*''/,
    'index.js no longer computes the command capability itself',
  )
  assert.doesNotMatch(
    INDEX_SOURCE,
    /env\.isDesktopApp\s*&&\s*env\.appExePath/,
    'index.js no longer computes the desktop capability itself',
  )
  // AND THE QUEUE-TIME SIDE IS FED BY THE SAME FUNCTION.
  assert.match(
    INDEX_SOURCE,
    /getRestartCapability:\s*\(\)\s*=>\s*describeRestartCapability\(\{\s*config,\s*env:\s*runtime\.env\s*\}\)/,
    'the apply router is given the very same function as its capability',
  )
})

test('the queue-time gate and the exported function cannot disagree (a matrix of hosts)', async () => {
  const hosts = [
    ['hosted, no command', HOSTED_WITHOUT_A_COMMAND],
    ['hosted, with a command', HOSTED_WITH_A_COMMAND],
    ['the desktop app', DESKTOP_APP],
    ['the desktop app without a path', DESKTOP_APP_WITHOUT_A_PATH],
    ['a hosted host with a typo in the mode', {
      config: { restartMode: 'cmd', restartCommand: '' },
      env: { isDesktopApp: false, appExePath: null },
    }],
  ]

  for (const [label, host] of hosts) {
    const capability = describeRestartCapability(host)
    const hmr = fakeHmr({
      reconcile: async () => ({
        pending: [{ url: 'file:///C:/dsh/host-core.js', reason: 'host-module' }],
        restartReason: null,
      }),
    })
    const { router, queued } = makeRouter({
      hmr,
      loader: fakeLoader([]),
      getRestartCapability: () => describeRestartCapability(host),
    })

    const answer = await router.apply({ changes: ['host-code'] })

    assertAnswerShape(label, answer)
    assert.equal(
      answer.action === 'restart-queued',
      capability.canRestart,
      `${label}: the answer is "restart-queued" exactly when the shared function says the host can be restarted`,
    )
    assert.equal(
      queued.length,
      capability.canRestart ? 1 : 0,
      `${label}: the restart is queued exactly when the shared function says it can be`,
    )
  }
})
