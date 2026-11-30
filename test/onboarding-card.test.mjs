/**
 * THE COPY OF THE FIRST START (2026-11-30).
 *
 * The first start asks ONE question: shall a rescue button be put on the
 * desktop? The questions about the backup scope, about the shutdown button and
 * about the self-starting supervisor are GONE (user decision, 2026-11-30) —
 * they asked about things that already have a default.
 *
 * The supervisor itself is NOT gone: the settings page still installs and
 * uninstalls it, so its copy lives on.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

/** Load the client script and take its built-in dictionaries. */
function loadClient() {
  const source = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  const sandbox = {
    window: {
      __ModuleLoader__: { load: () => {} },
      localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {}, clear: () => {} },
      sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {}, clear: () => {} },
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
    },
    navigator: { language: 'zh-CN' },
    fetch: () => Promise.resolve({ ok: true, status: 200, json: async () => ({}) }),
    console,
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
    AbortController,
  }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox, { filename: 'client.js' })
  return sandbox.__dshAutorestartClient.dictionaries
}

const dictionaries = loadClient()
const zh = JSON.parse(fs.readFileSync(new URL('../locale/zh.json', import.meta.url), 'utf8'))
const en = JSON.parse(fs.readFileSync(new URL('../locale/en.json', import.meta.url), 'utf8'))

test('the first start asks about the rescue button, in both languages', () => {
  for (const [name, locale] of [['zh', zh], ['en', en]]) {
    assert.ok(locale.rescueIcon, `${name}: the copy of the rescue question is missing`)
    for (const key of ['title', 'body', 'install', 'installHint', 'skip', 'skipHint', 'footnote']) {
      const text = locale.rescueIcon[key]
      assert.equal(typeof text, 'string', `${name}.rescueIcon.${key} is missing`)
      assert.ok(text.length > 0, `${name}.rescueIcon.${key} must not be empty`)
    }
  }
})

test('the copy of the three questions that are gone is gone', () => {
  // THE USER DECISION (2026-11-30): the first start asks ONE question. The
  // words of the other two questions are not in the dictionaries any more.
  for (const [name, locale] of [['zh', zh], ['en', en]]) {
    assert.equal(locale.backupChoiceTitle, undefined, `${name}: the backup question must be gone`)
    assert.equal(locale.sleep.choice, undefined, `${name}: the shutdown question must be gone`)
    assert.equal(locale.supervisor, undefined, `${name}: the supervisor question must be gone`)
  }
  for (const key of ['backupChoiceTitle', 'sleep.choice.title', 'supervisor.title']) {
    assert.equal(dictionaries.zh[key], undefined, 'zh.' + key + ' must be gone')
    assert.equal(dictionaries.en[key], undefined, 'en.' + key + ' must be gone')
  }
})

test('the built-in dictionaries of the client carry the same copy', () => {
  // The client falls back to its own dictionaries when the locale file of the
  // host is missing — so the two must not drift apart.
  for (const key of ['title', 'body', 'install', 'installHint', 'skip', 'skipHint', 'footnote', 'recommended', 'dismissAria']) {
    assert.equal(typeof dictionaries.zh['rescueIcon.' + key], 'string', 'zh.rescueIcon.' + key + ' is missing')
    assert.equal(typeof dictionaries.en['rescueIcon.' + key], 'string', 'en.rescueIcon.' + key + ' is missing')
  }
  assert.equal(dictionaries.zh['rescueIcon.recommended'], '推荐')
  assert.equal(dictionaries.en['rescueIcon.recommended'], 'Recommended')
})

test('the settings page can say who starts the host', () => {
  for (const key of ['status', 'installed', 'external', 'unknown', 'capable', 'install', 'uninstall', 'access']) {
    assert.equal(typeof dictionaries.zh['settings.supervisor.' + key], 'string', 'zh.settings.supervisor.' + key + ' is missing')
    assert.equal(typeof dictionaries.en['settings.supervisor.' + key], 'string', 'en.settings.supervisor.' + key + ' is missing')
  }
  assert.equal(dictionaries.zh['settings.groups.supervisor'], '开机自启')
  assert.equal(dictionaries.en['settings.groups.supervisor'], 'Start at login')
  // The settings copy exists in the locale files too.
  assert.ok(zh.settings.supervisor, 'the zh locale has no supervisor settings')
  assert.ok(en.settings.supervisor, 'the en locale has no supervisor settings')
  assert.equal(zh.settings.groups.supervisor, '开机自启')
  assert.equal(en.settings.groups.supervisor, 'Start at login')
})

test('the supervisor copy is the same in both languages', () => {
  // A key that exists in one language but not in the other shows the raw key
  // in the interface — so the two dictionaries must carry the same keys.
  const zhKeys = Object.keys(zh.settings.supervisor).sort()
  const enKeys = Object.keys(en.settings.supervisor).sort()
  assert.deepEqual(zhKeys, enKeys, 'the supervisor settings must exist in both languages')
  const zhCard = Object.keys(zh.rescueIcon).sort()
  const enCard = Object.keys(en.rescueIcon).sort()
  assert.deepEqual(zhCard, enCard, 'the copy of the rescue question must exist in both languages')
})
