/**
 * Tests for the one-time install choice of the backup scope.
 *
 * The user is asked ONCE whether the pre-restart backup should also snapshot
 * the installed plugin tree. The answer is persisted through the official
 * `configEditor` service (the profile configuration is the single source of
 * truth), and the degraded path (no `configEditor`) falls back to a file in
 * the plugin's state directory.
 *
 * The client half is a classic script, so it is loaded in a sandbox with a
 * tiny React stand-in and a fake browser: that way the one-time prompt is
 * really rendered, really clicked and really observed.
 */

// Every temporary directory this file creates is removed when the run ends.
import './_tmp-guard.mjs'
import { isolateMarketState } from './_market-isolation.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import vm from 'node:vm'

import { apply, DEFAULTS } from '../index.js'

// THE MARKET OF THIS MACHINE MUST NOT REACH THESE TESTS (2026-12-07). The gate
// reads the plugin market's queue log and its status route, and both live on
// the machine the suite runs on — so the colour of a test would depend on
// whether THIS machine happened to have an update queued. See
// test/_market-isolation.mjs.
isolateMarketState()

/**
 * The browser-side key that records the one-time answer — the ONE question
 * of the first start (2026-11-30): the rescue button on the desktop.
 */
const CHOICE_KEY = 'dsh-autorestart:rescue-icon-v1'

/** The route that persists the choice. */
const CHOICE_PATH = '/__dsh_autorestart/choice'

/** Create a temporary state directory per test. */
function tempStateDir(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-autorestart-choice-${label}-`))
  return { dir, file: path.join(dir, 'state.json') }
}

/**
 * A fake Cordis context: it records the registered routes, the registered
 * tools and the warnings the plugin logs.
 */
function createContext({ services = {} } = {}) {
  const routes = []
  const warnings = []
  const tools = []
  const webServer = {
    register: (route) => {
      routes.push(route)
      return () => {}
    },
    getOrigin: () => 'http://127.0.0.1:1234',
    tapIndex: () => () => {},
  }
  const ctx = {
    logger: {
      info: () => undefined,
      warn: (...parts) => {
        warnings.push(parts.map((part) => (typeof part === 'string' ? part : JSON.stringify(part))).join(' '))
      },
      error: () => undefined,
    },
    fiber: { state: 2 },
    agents: { list: () => [], roots: () => [], get: () => undefined },
    goals: { get: () => undefined, resume: () => undefined },
    tools: {
      register: (definition) => {
        tools.push(definition)
        return () => {}
      },
      guard: () => () => {},
    },
    on: () => () => {},
    effect: (fn) => {
      fn()
      return () => {}
    },
    interval: () => () => {},
    timeout: () => () => {},
    get: (name) => (name === 'webServer' ? webServer : services[name]),
  }
  return { ctx, routes, warnings, tools }
}

/** Minimal Node response stand-in for the route handlers. */
function fakeResponse() {
  return {
    statusCode: 0,
    headers: {},
    body: '',
    setHeader(name, value) {
      this.headers[String(name).toLowerCase()] = value
    },
    end(chunk) {
      this.body = chunk === undefined ? '' : String(chunk)
    },
  }
}

/** A request with a JSON body, good enough for `readJsonBody`. */
function fakeRequest(method, body, url) {
  const payload = body === undefined ? '' : JSON.stringify(body)
  return {
    method,
    url: url || CHOICE_PATH,
    headers: { 'content-type': 'application/json' },
    socket: { remoteAddress: '127.0.0.1' },
    on(event, handler) {
      if (event === 'data') handler(payload)
      else if (event === 'end') handler()
      return this
    },
  }
}

/** Let the route's promise chain settle. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 10))

/** The choice route of a freshly applied plugin. */
function choiceRoute(routes) {
  const route = routes.find((entry) => entry.path === CHOICE_PATH)
  assert.ok(route, `the choice route ${CHOICE_PATH} must be registered`)
  return route
}

test('the choice route writes the answer into the profile configuration through the configEditor', async () => {
  const { dir, file } = tempStateDir('config')
  const edits = []
  const { ctx, routes } = createContext({
    services: {
      configEditor: {
        // The REAL shape of the service: it hands out the Loader's own
        // entries, and the row id lives in `entry.options.id`.
        entries: () => ([
          { options: { id: 'another-plugin', name: 'another-plugin', config: {} } },
          { options: { id: 'dsh-autorestart', name: 'dsh-autorestart', config: { backupOnRestart: true, maxBackups: 2 } } },
        ]),
        edit: async (entry, change) => {
          edits.push({
            rowId: entry && entry.options ? entry.options.id : null,
            next: change({ backupOnRestart: true, maxBackups: 2 }, { maxBackups: 2 }),
          })
        },
      },
    },
  })
  apply(ctx, { stateFile: file, recoveryDelayMs: 0, enabled: true })

  const res = fakeResponse()
  choiceRoute(routes).handler(fakeRequest('POST', { includePlugins: false }), res)
  await settle()

  assert.equal(res.statusCode, 200)
  assert.deepEqual(JSON.parse(res.body), { ok: true, applied: 'config', includePlugins: false })
  assert.equal(edits.length, 1, 'the profile row must be edited exactly once')
  assert.equal(edits[0].rowId, 'dsh-autorestart', 'the row of THIS plugin must be edited')
  assert.equal(edits[0].next.backupIncludePlugins, false)
  assert.equal(edits[0].next.backupOnRestart, true, 'the other keys of the row must be preserved')
  assert.equal(
    fs.existsSync(path.join(dir, 'install-choice.json')),
    false,
    'the fallback file must not be written when the profile configuration took the answer',
  )
})

test('the choice route degrades to the fallback file and warns when the configEditor is unavailable', async () => {
  const { dir, file } = tempStateDir('fallback')
  const { ctx, routes, warnings } = createContext()
  apply(ctx, { stateFile: file, recoveryDelayMs: 0, enabled: true })

  const res = fakeResponse()
  choiceRoute(routes).handler(fakeRequest('POST', { includePlugins: true }), res)
  await settle()

  assert.equal(res.statusCode, 200)
  assert.deepEqual(JSON.parse(res.body), { ok: true, applied: 'fallback-file', includePlugins: true })
  const fallback = path.join(dir, 'install-choice.json')
  assert.ok(fs.existsSync(fallback), 'the fallback file must be written')
  assert.equal(JSON.parse(fs.readFileSync(fallback, 'utf8')).includePlugins, true)
  assert.ok(
    warnings.some((line) => /configEditor/.test(line)),
    `the degradation must be logged as a warning, got: ${JSON.stringify(warnings)}`,
  )
})

test('a non-boolean answer is refused with 400 and nothing is written at all', async () => {
  const { dir, file } = tempStateDir('invalid')
  const edits = []
  const { ctx, routes } = createContext({
    services: {
      configEditor: {
        entries: () => ([{ patchId: 'dsh-autorestart' }]),
        edit: async (entry, change) => {
          edits.push(change({}, {}))
        },
      },
    },
  })
  apply(ctx, { stateFile: file, recoveryDelayMs: 0, enabled: true })

  for (const invalid of ['true', 1, 0, null, undefined, {}, []]) {
    const res = fakeResponse()
    choiceRoute(routes).handler(fakeRequest('POST', { includePlugins: invalid }), res)
    await settle()
    assert.equal(res.statusCode, 400, `includePlugins=${JSON.stringify(invalid)} must be refused`)
    assert.equal(JSON.parse(res.body).ok, false)
  }
  assert.equal(edits.length, 0, 'nothing may be written into the profile configuration')
  assert.equal(
    fs.existsSync(path.join(dir, 'install-choice.json')),
    false,
    'nothing may be written into the fallback file',
  )
})

test('continuum_status reports the effective backup scope and declares it in the strict output schema', () => {
  const { file } = tempStateDir('status')
  const { ctx, tools } = createContext()
  apply(ctx, { stateFile: file, recoveryDelayMs: 0, enabled: true, backupIncludePlugins: false })

  const status = tools.find((tool) => tool.name === 'continuum_status')
  assert.ok(status, 'continuum_status must be registered')
  assert.equal(status.output.schema.additionalProperties, false, 'the output schema is strict')
  assert.equal(status.output.schema.properties.backupIncludePlugins.type, 'boolean')

  const payload = status.execute({})
  assert.equal(payload.backupIncludePlugins, false, 'the effective value must be reported')
  for (const key of Object.keys(payload)) {
    assert.ok(key in status.output.schema.properties, `the reported field ${key} must be declared in the schema`)
  }
})

test('the profile row config decides the effective backup scope', () => {
  const withFalse = tempStateDir('scope-false')
  const falseCtx = createContext()
  apply(falseCtx.ctx, { stateFile: withFalse.file, recoveryDelayMs: 0, enabled: true, backupIncludePlugins: false })
  const falseTool = falseCtx.tools.find((tool) => tool.name === 'continuum_status')
  assert.equal(falseTool.execute({}).backupIncludePlugins, false)

  const withTrue = tempStateDir('scope-true')
  const trueCtx = createContext()
  apply(trueCtx.ctx, { stateFile: withTrue.file, recoveryDelayMs: 0, enabled: true, backupIncludePlugins: true })
  const trueTool = trueCtx.tools.find((tool) => tool.name === 'continuum_status')
  assert.equal(trueTool.execute({}).backupIncludePlugins, true)
})

test('the fallback file only fills the gap the profile row config leaves open', () => {
  const { dir, file } = tempStateDir('fallback-effective')
  fs.writeFileSync(path.join(dir, 'install-choice.json'), JSON.stringify({ includePlugins: false }))

  // The row config does not set the key: the recorded choice applies.
  const withoutRow = createContext()
  apply(withoutRow.ctx, { stateFile: file, recoveryDelayMs: 0, enabled: true })
  const withoutTool = withoutRow.tools.find((tool) => tool.name === 'continuum_status')
  assert.equal(withoutTool.execute({}).backupIncludePlugins, false)

  // The row config sets the key: it wins over the recorded choice.
  const withRow = createContext()
  apply(withRow.ctx, { stateFile: file, recoveryDelayMs: 0, enabled: true, backupIncludePlugins: true })
  const withTool = withRow.tools.find((tool) => tool.name === 'continuum_status')
  assert.equal(withTool.execute({}).backupIncludePlugins, true)
})

test('every config key carries a one-sentence description, the four backup knobs included', () => {
  const source = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  const start = source.indexOf('return schemastery.object({')
  assert.ok(start > 0, 'the config schema must be built')
  const end = source.indexOf('\n    })', start)
  assert.ok(end > start, 'the config schema must end')
  const body = source.slice(start, end)

  const keys = []
  const keyPattern = /(\w+):\s*schemastery\./g
  let match = keyPattern.exec(body)
  while (match !== null) {
    keys.push({ key: match[1], index: match.index })
    match = keyPattern.exec(body)
  }
  assert.ok(
    keys.length >= Object.keys(DEFAULTS).length,
    `the schema must declare every default key (${keys.length} < ${Object.keys(DEFAULTS).length})`,
  )

  for (let index = 0; index < keys.length; index += 1) {
    const chunk = body.slice(keys[index].index, index + 1 < keys.length ? keys[index + 1].index : body.length)
    const description = /\.description\('([^']*)'\)/.exec(chunk)
    assert.ok(description, `the config key ${keys[index].key} must carry a description`)
    assert.ok(description[1].length > 20, `the description of ${keys[index].key} must be a sentence`)
  }

  for (const key of ['backupOnRestart', 'backupIncludePlugins', 'maxBackups', 'rollbackTimeoutMs']) {
    assert.ok(keys.some((entry) => entry.key === key), `${key} must be part of the config schema`)
  }
  const includePlugins = body.slice(
    keys.find((entry) => entry.key === 'backupIncludePlugins').index,
    keys.find((entry) => entry.key === 'maxBackups').index,
  )
  assert.match(includePlugins, /3 extra seconds/, 'the description must state the time cost')
})

/* ------------------------------------------------------------------ *
 * The client half: the one-time prompt.
 * ------------------------------------------------------------------ */

/** A fake browser localStorage. */
function createStorage(initial = {}) {
  const map = new Map(Object.entries(initial))
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => {
      map.set(key, String(value))
    },
    removeItem: (key) => {
      map.delete(key)
    },
    clear: () => {
      map.clear()
    },
    has: (key) => map.has(key),
  }
}

/** Compare two dependency lists the way React does. */
function sameDeps(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b)) return false
  if (a.length !== b.length) return false
  return a.every((value, index) => Object.is(value, b[index]))
}

/**
 * A tiny React stand-in: enough for the classic client script.
 *
 * It keeps the hook state between renders, runs the effects after every
 * render and hands the rendered tree back to the test.
 */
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

/** Every node of a rendered tree, depth first. */
function walk(node, out = []) {
  if (!node || typeof node !== 'object') return out
  out.push(node)
  for (const child of node.children || []) walk(child, out)
  return out
}

/** The concatenated text of a rendered subtree. */
function textOf(node) {
  if (node === null || node === undefined) return ''
  if (typeof node === 'string') return node
  if (Array.isArray(node)) return node.map(textOf).join('')
  return (node.children || []).map(textOf).join('')
}

/**
 * Load the classic client script in a sandbox and mount the one-time prompt.
 *
 * @param {{ storage: object, fetches: object[], language?: string }} options
 */
function mountBackupChoicePanel({ storage, fetches, language = 'zh' }) {
  const source = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  let definition = null
  const styles = []
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load: (value) => {
          definition = value
        },
      },
      localStorage: storage,
      matchMedia: () => ({ matches: false }),
      addEventListener: () => {},
      removeEventListener: () => {},
    },
    document: {
      getElementById: () => null,
      createElement: (tag) => {
        const node = { tag, id: '', textContent: '', parentNode: null, setAttribute: () => {}, appendChild: () => {} }
        if (tag === 'style') styles.push(node)
        return node
      },
      head: {
        appendChild: (node) => {
          node.parentNode = sandbox.document.head
          return node
        },
        removeChild: () => {},
      },
    },
    fetch: (url, init) => {
      fetches.push({ url, init })
      const target = String(url)
      if (target.endsWith('/rescue-icon')) {
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true }) })
      }
      // The Host says the ONE question of the first start is still open.
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          pendingRestart: false,
          rescueIconOffer: true,
          instance: { platform: 'win32' },
        }),
      })
    },
    console,
    setTimeout,
    clearTimeout,
    // The shared poll must not keep the test process alive.
    setInterval: () => 0,
    clearInterval: () => {},
    AbortController,
  }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox, { filename: 'client.js' })
  assert.ok(definition, 'the client script must register itself with the module loader')

  const harness = createReactHarness()
  const module = definition.factory(() => harness.React)

  const dictionaries = {}
  const slots = new Map()
  const ctx = {
    effect: (fn) => {
      fn()
      return () => {}
    },
    locale: {
      register: (namespace, value) => {
        dictionaries[namespace] = value
      },
      bind: (namespace) => (key) => {
        const table = (dictionaries[namespace] || {})[language] || {}
        return Object.prototype.hasOwnProperty.call(table, key) ? table[key] : key
      },
    },
    slots: {
      // More than one component may live in the same slot (the install prompt
      // and the new-feature announcement both sit in the composer dock).
      inject: (name, thunk) => {
        const list = slots.get(name) || []
        list.push(thunk)
        slots.set(name, list)
      },
      register: (registration, Component) => ({ registration, Component }),
    },
  }
  module.apply(ctx)

  const thunks = slots.get('conversation.input.dock') || []
  const thunk = thunks.find((entry) => entry().registration.id === 'autorestart-backup-choice')
  assert.ok(thunk, 'the prompt must be registered in the composer dock')
  const { Component } = thunk()
  return {
    render: () => harness.render(Component, {}),
    dictionaries,
    styles,
    registration: thunk,
  }
}

test('the first start asks ONE question: the rescue button on the desktop', () => {
  const unanswered = createStorage()
  const mounted = mountBackupChoicePanel({ storage: unanswered, fetches: [] })
  const tree = mounted.render()
  assert.ok(tree, 'the prompt must be rendered when no answer was recorded')
  assert.equal(tree.props.role, 'status', 'the prompt must be a status panel')
  assert.equal(
    tree.props['data-dsh-autorestart-choice-step'],
    'rescue-icon',
    'the ONE question of the first start is the rescue button',
  )

  // The answer is recorded: the prompt is gone for good.
  const answered = createStorage({ [CHOICE_KEY]: 'skip' })
  const second = mountBackupChoicePanel({ storage: answered, fetches: [] })
  assert.equal(second.render(), null, 'the prompt must not be rendered once the answer was recorded')
})

test('clicking an option records the answer, calls the Host and hides the prompt', async () => {
  const storage = createStorage()
  const fetches = []
  const mounted = mountBackupChoicePanel({ storage, fetches })
  const tree = mounted.render()

  const options = walk(tree).filter((node) => node.type === 'button' && node.props['data-rescue-icon-choice'])
  assert.equal(options.length, 2, 'the prompt must offer exactly two options')
  const install = options.find((node) => node.props['data-rescue-icon-choice'] === 'install')
  assert.ok(install, 'the "put it on the desktop" option must exist')

  install.props.onClick()
  await settle()

  assert.equal(storage.getItem(CHOICE_KEY), 'install', 'the answer must be recorded in the browser')
  const calls = fetches.filter((call) => String(call.url).endsWith('/rescue-icon'))
  assert.equal(calls.length, 1, 'the rescue route must be called exactly once')
  assert.equal(calls[0].init.method, 'POST')
  assert.deepEqual(JSON.parse(calls[0].init.body), { action: 'install', confirmed: true })
  assert.equal(mounted.render(), null, 'the prompt must disappear after the answer')
})

test('the "no button" option answers the other way round', async () => {
  const storage = createStorage()
  const fetches = []
  const mounted = mountBackupChoicePanel({ storage, fetches })
  const tree = mounted.render()

  const skip = walk(tree).find(
    (node) => node.type === 'button' && node.props['data-rescue-icon-choice'] === 'skip',
  )
  assert.ok(skip, 'the "no button" option must exist')
  skip.props.onClick()
  await settle()

  assert.equal(storage.getItem(CHOICE_KEY), 'skip')
  const calls = fetches.filter((call) => String(call.url).endsWith('/rescue-icon'))
  assert.equal(calls.length, 1)
  assert.deepEqual(JSON.parse(calls[0].init.body), { action: 'skip', confirmed: true })
  assert.equal(mounted.render(), null, 'the prompt must disappear after the answer')
})

test('the prompt is a non-modal, closable panel that never disappears on its own', () => {
  const storage = createStorage()
  const mounted = mountBackupChoicePanel({ storage, fetches: [] })
  const tree = mounted.render()

  assert.equal(tree.type, 'div', 'the prompt must be an ordinary block, not a dialog')
  assert.equal(tree.props.role, 'status')
  assert.equal(tree.props['aria-modal'], undefined, 'the prompt must not be modal')
  assert.equal(tree.props.className, 'dsh-autorestart-choice')
  assert.equal(tree.props.tabIndex, 0, 'the prompt must be reachable with the keyboard')

  const close = walk(tree).find((node) => node.type === 'button' && node.props.className === 'dsh-autorestart-choice__close')
  assert.ok(close, 'the prompt must offer a × close control')
  assert.ok(close.props['aria-label'], 'the close control must carry an aria-label')

  // It does not disappear on its own: another render keeps it.
  assert.ok(mounted.render(), 'the prompt must stay until it is answered')
})

test('the × close control and the Esc key keep the default and record the answer', () => {
  const storage = createStorage()
  const mounted = mountBackupChoicePanel({ storage, fetches: [] })
  const tree = mounted.render()

  const close = walk(tree).find((node) => node.type === 'button' && node.props.className === 'dsh-autorestart-choice__close')
  assert.ok(close, 'the × close control must exist')
  close.props.onClick()
  assert.equal(storage.getItem(CHOICE_KEY), 'skip', 'closing must record the answer too')
  assert.equal(mounted.render(), null, 'the prompt must disappear after it was closed')

  // Esc does the same.
  const second = createStorage()
  const other = mountBackupChoicePanel({ storage: second, fetches: [] })
  const otherTree = other.render()
  assert.ok(otherTree.props.onKeyDown, 'the prompt must handle the keyboard')
  otherTree.props.onKeyDown({ key: 'Escape' })
  assert.equal(second.getItem(CHOICE_KEY), 'skip', 'Esc must record the answer too')
  assert.equal(other.render(), null, 'the prompt must disappear after Esc')
})

test('the prompt styles use the DSH theme tokens, not hard-coded colours', () => {
  const mounted = mountBackupChoicePanel({ storage: createStorage(), fetches: [] })
  mounted.render()
  const style = mounted.styles.find((node) => node.id === 'dsh-autorestart-choice')
  assert.ok(style, 'the prompt must inject its stylesheet')
  const tokens = style.textContent.match(/--dsw-alias-[a-z0-9-]+/g) || []
  const distinct = [...new Set(tokens)]
  assert.ok(distinct.length >= 2, `the stylesheet must use at least two theme tokens, got ${distinct.length}`)
  assert.ok(
    distinct.includes('--dsw-alias-border-l1'),
    'the surface must use the theme border token',
  )
  assert.ok(
    distinct.includes('--dsw-alias-bg-layer-1'),
    'the surface must use the theme background token',
  )
  assert.match(style.textContent, /@media \(max-width:1023px\)/, 'the prompt must adapt to a narrow window')
})

test('the choice route answers over real HTTP: 400 writes nothing, a legal answer flips the profile row, and the restore works', async () => {
  const { dir, file } = tempStateDir('http')
  const profileFile = path.join(dir, 'cordis.patch.yml')
  fs.writeFileSync(
    profileFile,
    [
      '- id: dsh-autorestart',
      '  name: dsh-autorestart',
      '  config:',
      '    enabled: true',
      '    backupOnRestart: true',
      '    backupIncludePlugins: true',
      '',
    ].join('\n'),
    'utf8',
  )

  // A stand-in for the Host's configEditor: it rewrites THIS plugin's row in
  // the profile patch file, the way the real service persists a choice.
  const edits = []
  const configEditor = {
    // The REAL shape: the service hands out the Loader's own entries.
    entries: () => ([{ options: { id: 'dsh-autorestart', name: 'dsh-autorestart', config: { backupIncludePlugins: true } } }]),
    edit: async (entry, change) => {
      const next = change({ enabled: true, backupOnRestart: true, backupIncludePlugins: true }, {})
      edits.push(next)
      const yaml = fs.readFileSync(profileFile, 'utf8').replace(
        /^(\s*backupIncludePlugins:)\s*\S+$/m,
        `$1 ${next.backupIncludePlugins}`,
      )
      fs.writeFileSync(profileFile, yaml, 'utf8')
    },
  }

  const { ctx, routes } = createContext({ services: { configEditor } })
  apply(ctx, { stateFile: file, recoveryDelayMs: 0, enabled: true })

  const server = http.createServer((req, res) => {
    const requestPath = (req.url || '').split('?')[0]
    const route = routes.find((entry) => entry.path === requestPath)
    if (!route) {
      res.statusCode = 404
      res.end('{"ok":false}')
      return
    }
    route.handler(req, res)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const post = (body) => fetch(`http://127.0.0.1:${port}${CHOICE_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })

  try {
    const before = fs.readFileSync(profileFile, 'utf8')

    // 1) an illegal answer must be refused with 400 and change nothing.
    const bad = await post({ includePlugins: 'definitely-not-a-boolean' })
    assert.equal(bad.status, 400, 'a non-boolean must be refused')
    assert.equal(fs.readFileSync(profileFile, 'utf8'), before, 'the profile must not change')
    assert.equal(edits.length, 0, 'nothing may be written into the profile configuration')

    // 2) a legal answer must really change the profile configuration.
    const good = await post({ includePlugins: false })
    assert.equal(good.status, 200)
    assert.deepEqual(await good.json(), { ok: true, applied: 'config', includePlugins: false })
    assert.match(
      fs.readFileSync(profileFile, 'utf8'),
      /backupIncludePlugins: false/,
      'the profile row must really change',
    )

    // 3) the original value must be restorable right away.
    const back = await post({ includePlugins: true })
    assert.equal(back.status, 200)
    assert.deepEqual(await back.json(), { ok: true, applied: 'config', includePlugins: true })
    assert.match(
      fs.readFileSync(profileFile, 'utf8'),
      /backupIncludePlugins: true/,
      'the restore must work',
    )
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('the option rows are clickable as a whole and carry the radio semantics', async () => {
  const storage = createStorage()
  const fetches = []
  const mounted = mountBackupChoicePanel({ storage, fetches })
  const tree = mounted.render()

  const rows = walk(tree).filter((node) => node.props && node.props.role === 'radio')
  assert.equal(rows.length, 2, 'both options must be rows with the radio role')
  for (const row of rows) {
    assert.equal(row.props['aria-checked'], 'false', 'a radio row must declare aria-checked')
    assert.equal(row.props.tabIndex, 0, 'a radio row must be focusable')
    assert.ok(row.props.onClick, 'the whole row must be clickable')
    assert.ok(row.props.onKeyDown, 'the whole row must answer the keyboard')
  }

  // Clicking the ROW (not the button) records the answer.
  const install = rows.find((row) => row.props['data-rescue-icon-choice'] === 'install')
  install.props.onClick()
  await settle()
  assert.equal(storage.getItem(CHOICE_KEY), 'install', 'the row itself must record the answer')
  const calls = fetches.filter((call) => String(call.url).endsWith('/rescue-icon'))
  assert.equal(calls.length, 1, 'the row click must call the Host exactly once')
  assert.deepEqual(JSON.parse(calls[0].init.body), { action: 'install', confirmed: true })
})

test('the primary option is recommended and both buttons say what they do', () => {
  const zh = JSON.parse(fs.readFileSync(new URL('../locale/zh.json', import.meta.url), 'utf8'))
  const en = JSON.parse(fs.readFileSync(new URL('../locale/en.json', import.meta.url), 'utf8'))
  const mounted = mountBackupChoicePanel({ storage: createStorage(), fetches: [] })
  const tree = mounted.render()

  // ① the buttons carry a concrete action, not a vague "choose".
  const buttons = walk(tree).filter((node) => node.type === 'button' && node.props.className.includes('__cta'))
  assert.equal(buttons.length, 2, 'both options must have their own button')
  const primary = buttons.find((node) => node.props.className.includes('--primary'))
  const secondary = buttons.find((node) => node.props.className.includes('--secondary'))
  assert.ok(primary && secondary, 'one primary and one secondary button are expected')
  assert.equal(primary.children[0], zh.rescueIcon.install, 'the primary button must say what it does')
  assert.equal(secondary.children[0], zh.rescueIcon.skip, 'the secondary button must say what it does')

  // ② the "recommended" pill is on the primary option only.
  const badges = walk(tree).filter((node) => node.props && node.props.className === 'dsh-autorestart-choice__badge')
  assert.equal(badges.length, 1, 'only the recommended option carries the pill')
  assert.equal(badges[0].children[0], '推荐', 'the pill must say 推荐')
  assert.equal(zh.rescueIcon.recommended, '推荐')
  assert.equal(en.rescueIcon.recommended, 'Recommended')
  assert.equal(mounted.dictionaries.dshAutorestart.en['rescueIcon.recommended'], 'Recommended')

  // ③ the stylesheet carries the breathing card and the radio semantics.
  const style = mounted.styles.find((node) => node.id === 'dsh-autorestart-choice')
  assert.match(style.textContent, /box-shadow/, 'the card must have a shadow')
  assert.match(style.textContent, /border-radius:12px/, 'the card must use the 12px radius')
  assert.match(style.textContent, /cursor:pointer/, 'the row must show a pointer cursor')
  assert.match(style.textContent, /@media \(max-width:640px\)/, 'the buttons must wrap on a narrow screen')
  const rows = walk(tree).filter((node) => node.props && node.props.role === 'radio')
  assert.ok(
    rows.length === 2 && rows.every((row) => row.props['aria-checked'] !== undefined),
    'the rows must expose aria-checked',
  )
})

test('the client renders exactly the texts of the locale files', () => {
  const zh = JSON.parse(fs.readFileSync(new URL('../locale/zh.json', import.meta.url), 'utf8'))
  const en = JSON.parse(fs.readFileSync(new URL('../locale/en.json', import.meta.url), 'utf8'))
  // The locale files are the MIRROR of the client dictionaries: the same key
  // carries the same text.
  const keys = [
    'title',
    'body',
    'install',
    'installHint',
    'skip',
    'skipHint',
    'footnote',
    'recommended',
    'dismissAria',
  ]

  const mounted = mountBackupChoicePanel({ storage: createStorage(), fetches: [] })
  const dictionaries = mounted.dictionaries.dshAutorestart
  for (const key of keys) {
    assert.equal(dictionaries.zh['rescueIcon.' + key], zh.rescueIcon[key], `zh.rescueIcon.${key} must match the client copy`)
    assert.equal(dictionaries.en['rescueIcon.' + key], en.rescueIcon[key], `en.rescueIcon.${key} must match the client copy`)
  }

  const tree = mounted.render()
  const text = textOf(tree)
  assert.ok(text.includes(zh.rescueIcon.install), 'the panel must show the "put it on the desktop" option')
  assert.ok(text.includes(zh.rescueIcon.skip), 'the panel must show the "no button" option')
  assert.ok(text.includes(zh.rescueIcon.footnote), 'the panel must say where the answer can be changed')
})

test('the first start asks about the rescue button ONLY (the other two questions are gone)', () => {
  const mounted = mountBackupChoicePanel({ storage: createStorage(), fetches: [] })
  const dictionaries = mounted.dictionaries.dshAutorestart
  const gone = [
    'backupChoiceTitle',
    'backupChoiceError',
    'sleep.choice.title',
    'sleep.choice.error',
    'supervisor.title',
    'supervisor.error',
  ]
  for (const key of gone) {
    assert.equal(dictionaries.zh[key], undefined, key + ' must be gone (user decision, 2026-11-30)')
    assert.equal(dictionaries.en[key], undefined, key + ' must be gone (user decision, 2026-11-30)')
  }

  // And the locale files do not carry them either.
  const zh = JSON.parse(fs.readFileSync(new URL('../locale/zh.json', import.meta.url), 'utf8'))
  const en = JSON.parse(fs.readFileSync(new URL('../locale/en.json', import.meta.url), 'utf8'))
  assert.equal(zh.backupChoiceTitle, undefined, 'the backup question must not be in the locale files any more')
  assert.equal(en.backupChoiceTitle, undefined, 'the backup question must not be in the locale files any more')
  assert.equal(zh.sleep.choice, undefined, 'the shutdown question must not be in the locale files any more')
  assert.equal(en.sleep.choice, undefined, 'the shutdown question must not be in the locale files any more')
  assert.equal(zh.supervisor, undefined, 'the supervisor question must not be in the locale files any more')
  assert.equal(en.supervisor, undefined, 'the supervisor question must not be in the locale files any more')

  // The one question that is left is there, in both languages.
  assert.ok(zh.rescueIcon.title, 'the rescue question must be in the locale files')
  assert.ok(en.rescueIcon.title, 'the rescue question must be in the locale files')
})


// ---------------------------------------------------------------------------
// THE WATCHDOG ANSWER (2026-11-01) - the "saved" that saved nothing.
//
// Field report: the panel said "the watchdog is on" and install-choice.json was
// never touched. Two independent faults made that possible:
//   - the /choice route did not know the two keys, so it answered 400;
//   - the client never looked at the answer and printed "saved" anyway.
// These two tests pin both halves.
// ---------------------------------------------------------------------------
