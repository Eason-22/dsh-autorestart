/**
 * THE SESSION THAT COMES BACK AFTER A RELOAD — the tests of the restore chain.
 *
 * WHAT THIS FILE PINS DOWN (2026-12-06):
 *
 *   1. the session id comes from the INJECT face of the seat
 *      `conversation.session.header.utilities` and lands in the props
 *      (`props.sessionId`) of the component the Host renders;
 *   2. the session id is written into the browser's own storage under the key
 *      `dsh-autorestart:session-restore`, together with the moment it was
 *      written, and a marker OLDER THAN TWO MINUTES is not taken;
 *   3. `openSession` is given the session id ITSELF (a string), because the
 *      Host's signature is `openSession(target: SessionTarget)` and
 *      `SessionTarget = SessionId | SubagentAddress` — an object would be
 *      refused SILENTLY, which is the worst kind of broken;
 *   4. a session the Host refuses is given up on after twenty rounds of 700ms:
 *      the marker is forgotten and NOTHING reaches the page.
 *
 * THE CLOCK IS FAKE HERE. Twenty rounds of 700ms are fourteen seconds of real
 * time, so the sandbox's `setTimeout` only RECORDS what the client arms and the
 * test decides when a round happens. The constants in client.js are not touched:
 * the numbers below are the numbers the client uses, and they are read out of
 * the client's own behaviour, not out of its source.
 */

import './_tmp-guard.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

/** The client script (a classic script: it is evaluated inside a sandbox). */
const SOURCE = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')

/** The key the marker is written under. */
const MARKER_KEY = 'dsh-autorestart:session-restore'

/** Two minutes: the marker is only good for a reload that follows soon. */
const TTL_MS = 2 * 60 * 1000

/* ------------------------------------------------------------------ *
 * The pieces of the page the client half needs.
 * ------------------------------------------------------------------ */

/** The browser's storage: a map that answers like `window.localStorage`. */
function createStorage(seed = {}) {
  const values = new Map()
  for (const [key, value] of Object.entries(seed)) values.set(String(key), String(value))
  return {
    getItem: (key) => (values.has(String(key)) ? values.get(String(key)) : null),
    setItem: (key, value) => { values.set(String(key), String(value)) },
    removeItem: (key) => { values.delete(String(key)) },
    clear: () => { values.clear() },
  }
}

/**
 * The timers of the page, WITHOUT a clock: every `setTimeout` is only
 * remembered, and the test decides when it happens. `armed` keeps every timer
 * that was ever armed (with its delay), `pending` the ones that did not run.
 */
function createTimers() {
  const pending = []
  const armed = []
  return {
    setTimeout: (fn, ms) => {
      const timer = { fn, ms }
      pending.push(timer)
      armed.push(timer)
      return armed.length
    },
    clearTimeout: () => {},
    /** Every delay the client asked for, in order. */
    delays: () => armed.map((timer) => timer.ms),
    /** How many timers are waiting for their moment. */
    pendingCount: () => pending.length,
    /** Let the next waiting timer happen. */
    runNext: () => {
      const timer = pending.shift()
      if (!timer) return false
      timer.fn()
      return true
    },
    /** Let every waiting timer happen (the ones they arm in turn as well). */
    runAll: (limit = 200) => {
      let ran = 0
      while (pending.length > 0 && ran < limit) {
        const timer = pending.shift()
        timer.fn()
        ran += 1
      }
      return ran
    },
  }
}

/** A tiny React stand-in: the client half is a classic script without JSX. */
function createReactHarness() {
  const hooks = []
  let cursor = 0
  let pendingEffects = []

  const slotAt = (index) => {
    while (hooks.length <= index) {
      hooks.push({ value: undefined, deps: undefined, cleanup: undefined, initialized: false, effectInit: false })
    }
    return hooks[index]
  }

  const sameDeps = (a, b) => {
    if (!Array.isArray(a) || !Array.isArray(b)) return false
    if (a.length !== b.length) return false
    return a.every((value, index) => Object.is(value, b[index]))
  }

  const React = {
    createElement(type, props, ...children) {
      const flat = []
      const push = (child) => {
        if (Array.isArray(child)) child.forEach(push)
        else if (child !== null && child !== undefined && child !== false && child !== true) flat.push(child)
      }
      children.forEach(push)
      return { type, props: props || {}, children: flat }
    },
    useState(initial) {
      const index = cursor
      cursor += 1
      const slot = slotAt(index)
      if (!slot.initialized) {
        slot.initialized = true
        slot.value = typeof initial === 'function' ? initial() : initial
      }
      const setState = (next) => {
        const value = typeof next === 'function' ? next(slot.value) : next
        if (Object.is(value, slot.value)) return
        slot.value = value
      }
      return [slot.value, setState]
    },
    useRef(initial) {
      const index = cursor
      cursor += 1
      const slot = slotAt(index)
      if (!slot.initialized) {
        slot.initialized = true
        slot.value = { current: initial }
      }
      return slot.value
    },
    useEffect(fn, deps) {
      const index = cursor
      cursor += 1
      const slot = slotAt(index)
      const changed = !slot.effectInit || !sameDeps(slot.deps, deps)
      slot.deps = deps
      slot.effectInit = true
      if (changed) pendingEffects.push({ slot, fn })
    },
  }

  const render = (Component, props) => {
    cursor = 0
    pendingEffects = []
    const tree = Component(props)
    const effects = pendingEffects
    pendingEffects = []
    for (const { slot, fn } of effects) {
      if (typeof slot.cleanup === 'function') slot.cleanup()
      slot.cleanup = fn()
    }
    return tree
  }

  return { React, render }
}

/* ------------------------------------------------------------------ *
 * Mounting the client half.
 * ------------------------------------------------------------------ */

/**
 * Mount the client with a storage of our own, a fake `uiWorkspace` service
 * and a clock that does not move unless the test moves it.
 *
 * @param {{ seed?: object, service?: object }} [options]
 *   seed:    what the browser's storage holds BEFORE the page loads
 *   service: what `ctx.get('uiWorkspace')` answers (`undefined` = the Host is
 *            not up yet, which is a legal answer)
 */
function mountSessionRestore({ seed = {}, service = undefined } = {}) {
  let definition = null
  const slots = new Map()
  const timers = createTimers()
  const storage = createStorage(seed)

  const sandbox = {
    window: {
      __ModuleLoader__: {
        load: (value) => { definition = value },
      },
      localStorage: storage,
      sessionStorage: createStorage(),
      matchMedia: () => ({ matches: false }),
      addEventListener: () => {},
      removeEventListener: () => {},
      location: { reload: () => {} },
    },
    document: {
      getElementById: () => null,
      createElement: (tag) => ({ tag, id: '', textContent: '', parentNode: null, setAttribute: () => {}, appendChild: () => {} }),
      head: { appendChild: (node) => node, removeChild: () => {} },
      querySelector: () => null,
      hidden: false,
      visibilityState: 'visible',
      addEventListener: () => {},
      removeEventListener: () => {},
    },
    fetch: () => Promise.resolve({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, pendingRestart: false }),
    }),
    console,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
    AbortController,
  }
  vm.createContext(sandbox)
  vm.runInContext(SOURCE, sandbox, { filename: 'client.js' })
  assert.ok(definition, 'the client script must register itself with the module loader')

  const harness = createReactHarness()
  const module = definition.factory(() => harness.React)
  const ctx = {
    effect: (fn) => {
      fn()
      return () => {}
    },
    locale: {
      register: () => {},
      bind: () => (key) => key,
    },
    slots: {
      inject: (name, thunk) => {
        const list = slots.get(name) || []
        list.push(thunk)
        slots.set(name, list)
      },
      entries: () => [],
      register: (registration, Component) => ({ registration, Component }),
    },
    // THE SERVICE THE RESTORE READS. `ctx.get(name)` reads a service WITHOUT
    // waiting for it, so `undefined` is a legal answer (the Host is not up).
    get: (name) => (name === 'uiWorkspace' ? service : undefined),
  }
  // The page loads: the restore runs here, before anything is rendered.
  module.apply(ctx)

  /** The registration the plugin made in a slot, found by its id. */
  const registration = (slotName, id) => {
    for (const thunk of slots.get(slotName) || []) {
      const produced = thunk()
      const entry = (produced && typeof produced.next === 'function')
        ? produced.next().value
        : produced
      if (entry && entry.registration && entry.registration.id === id) return entry
    }
    assert.fail(`the plugin must register ${id} in ${slotName}`)
  }

  return {
    /** The browser's storage of this page. */
    storage,
    /** The timers of this page. */
    timers,
    /** The registration (with its inject face) of one entry. */
    registration,
    /** Render one registered component with props, like the Host's renderer. */
    render: (slotName, id, props) => harness.render(registration(slotName, id).Component, props || {}),
  }
}

/** A marker as the browser's storage holds it. */
function markerIn(storage) {
  const raw = storage.getItem(MARKER_KEY)
  if (raw === null) return null
  return JSON.parse(raw)
}

/* ------------------------------------------------------------------ *
 * 1. The session id arrives through the inject face.
 * ------------------------------------------------------------------ */

test('the session id arrives through inject and lands in the component props', () => {
  const mounted = mountSessionRestore()
  const entry = mounted.registration('conversation.session.header.utilities', 'autorestart-session-restore')
  assert.equal(
    typeof entry.registration.inject,
    'function',
    'the seat has no owner props of its own: the id can only come from the inject face',
  )

  // The Host calls the inject of a session-scoped entry with the id of the
  // session, and puts what it answers into the props of the component.
  const props = entry.registration.inject('sess-inject-1')
  assert.equal(props.sessionId, 'sess-inject-1', 'the first thing the inject gets IS the session id')
  assert.deepEqual(Object.keys(props), ['sessionId'], 'the props carry the session id and nothing else')

  // AND the component reads the id from the props.
  mounted.render('conversation.session.header.utilities', 'autorestart-session-restore', props)
  const marker = markerIn(mounted.storage)
  assert.ok(marker, 'the component must remember the session it was given')
  assert.equal(marker.sessionId, 'sess-inject-1', 'the session of the props is the session that is remembered')
})

/* ------------------------------------------------------------------ *
 * 2. The marker in the browser's storage, and its two minutes.
 * ------------------------------------------------------------------ */

test('the session is written into the browser storage with the session id and the moment', () => {
  const mounted = mountSessionRestore()
  assert.equal(mounted.storage.getItem(MARKER_KEY), null, 'the marker does not exist before the page shows a session')

  mounted.render('conversation.session.header.utilities', 'autorestart-session-restore', { sessionId: 'sess-write-1' })

  const raw = mounted.storage.getItem(MARKER_KEY)
  assert.ok(raw, 'the marker must be written under its own key')
  const marker = JSON.parse(raw)
  assert.equal(marker.sessionId, 'sess-write-1', 'the marker carries the session id')
  assert.equal(typeof marker.at, 'number', 'the marker carries the moment it was written')
  assert.ok(Math.abs(Date.now() - marker.at) < 5000, 'the moment must be NOW, not a constant')
  assert.deepEqual(Object.keys(marker).sort(), ['at', 'sessionId'], 'the marker is the session id and the moment')
})

test('a marker of the last two minutes is taken', () => {
  const opened = []
  const mounted = mountSessionRestore({
    seed: { [MARKER_KEY]: JSON.stringify({ sessionId: 'sess-fresh', at: Date.now() - TTL_MS + 1000 }) },
    service: { openSession: (target) => { opened.push(target) } },
  })
  assert.deepEqual(opened, ['sess-fresh'], 'a marker that is not too old is taken')
})

test('a marker older than two minutes is NOT taken', () => {
  const opened = []
  const mounted = mountSessionRestore({
    seed: { [MARKER_KEY]: JSON.stringify({ sessionId: 'sess-old', at: Date.now() - TTL_MS - 1000 }) },
    service: { openSession: (target) => { opened.push(target) } },
  })
  assert.deepEqual(opened, [], 'a marker of last time must not open anything')
  assert.equal(mounted.timers.pendingCount(), 0, 'a marker of last time must not start a retry loop')
})

/* ------------------------------------------------------------------ *
 * 3. openSession is given the session id ITSELF.
 * ------------------------------------------------------------------ */

test('openSession is given the session id itself — not an object', () => {
  const opened = []
  const mounted = mountSessionRestore({
    seed: { [MARKER_KEY]: JSON.stringify({ sessionId: 'sess-open-1', at: Date.now() }) },
    service: { openSession: (target) => { opened.push(target) } },
  })

  assert.equal(opened.length, 1, 'the session must be opened once')
  const target = opened[0]
  // THE HOST'S SIGNATURE: `openSession(target: SessionTarget)`, and
  // `SessionTarget = SessionId | SubagentAddress`. An object would be refused
  // silently, so the id must travel as the plain string it is.
  assert.equal(typeof target, 'string', 'the target of openSession is a session id (a string)')
  assert.equal(target, 'sess-open-1', 'the session id travels as it is')
  assert.equal(mounted.storage.getItem(MARKER_KEY), null, 'the marker is forgotten once the session is open')
  assert.equal(mounted.timers.pendingCount(), 0, 'a session that opened needs no further round')
})

/* ------------------------------------------------------------------ *
 * 4. A session the Host refuses is given up on — quietly.
 * ------------------------------------------------------------------ */

test('a refused session is given up on after twenty rounds of 700ms — silently', () => {
  const opened = []
  const mounted = mountSessionRestore({
    seed: { [MARKER_KEY]: JSON.stringify({ sessionId: 'sess-refused', at: Date.now() }) },
    service: {
      openSession: (target) => {
        opened.push(target)
        throw new Error('the host refuses this session')
      },
    },
  })

  assert.equal(opened.length, 1, 'the first round happens at once, while the page loads')
  assert.doesNotThrow(() => mounted.timers.runAll(), 'a refusal must never reach the page')

  assert.equal(opened.length, 20, 'the patience is twenty rounds — no more')
  const delays = mounted.timers.delays()
  assert.equal(delays.length, 19, 'nineteen more rounds are armed (the twentieth is the last one)')
  assert.ok(delays.every((ms) => ms === 700), 'every round waits 700ms')
  assert.equal(mounted.timers.pendingCount(), 0, 'no further round is armed after the patience is over')
  assert.equal(mounted.storage.getItem(MARKER_KEY), null, 'the marker is forgotten when the patience is over')
})

test('a page without the service does not open anything and does not throw', () => {
  const mounted = mountSessionRestore({
    seed: { [MARKER_KEY]: JSON.stringify({ sessionId: 'sess-no-service', at: Date.now() }) },
    service: undefined,
  })
  assert.doesNotThrow(() => mounted.timers.runAll(), 'a Host without the service must not break the page')
  assert.equal(mounted.storage.getItem(MARKER_KEY), null, 'the marker is forgotten when the patience is over')
})
