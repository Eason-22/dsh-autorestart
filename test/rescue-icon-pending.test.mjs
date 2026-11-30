/**
 * THE RESCUE-BUTTON QUESTION: THE HOST DECIDES (2026-11-30).
 *
 * The user said it in one sentence:
 *
 *   重点不是看有没有图标来问的，而是**看是不是问过了，问过了就不再问了**。
 *
 * So the question is asked ONCE, and the HOST is the one that knows whether it
 * was answered — it keeps the answer across a reload and across a restart.
 *
 * THE BUG THIS FILE PINS DOWN: the browser's own record used to be consulted
 * FIRST, so one leftover value in one browser could veto the Host forever:
 * the Host said 「ask again」 (its record was gone), the browser said 「already
 * answered」 (its value was still there), and the card never came back.
 *
 * So the order is the Host first:
 *
 *   1. the Host says yes or no (the boolean `rescueIconOffer`): the Host wins,
 *      in BOTH directions — the browser's record may not veto it;
 *   2. the Host does not report the flag (a Host that predates the question):
 *      the browser's own record decides, and the platform decides whether a
 *      desktop shortcut is even possible.
 *
 * The REAL source is extracted from `client.js` and evaluated with a stubbed
 * `localStorage`, so what this file tests is the shipped code, not a copy.
 *
 * This file also pins the SETTINGS-PAGE WAY BACK: the button the user clicks
 * when the icon was deleted, and the exact request it sends.
 */

// Every temporary directory this file creates is removed when the run ends.
import './_tmp-guard.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

const CLIENT = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const ZH = fs.readFileSync(new URL('../locale/zh.json', import.meta.url), 'utf8')
const EN = fs.readFileSync(new URL('../locale/en.json', import.meta.url), 'utf8')

/**
 * Extract one function (by name) out of the client source, braces matched.
 *
 * @param {string} name the function name
 * @returns {string} the source of that function
 */
function extractFunction(name) {
  const start = CLIENT.indexOf('function ' + name + '(')
  assert.notEqual(start, -1, name + ' must exist in client.js')
  const braceStart = CLIENT.indexOf('{', start)
  let depth = 0
  for (let i = braceStart; i < CLIENT.length; i += 1) {
    const ch = CLIENT[i]
    if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) return CLIENT.slice(start, i + 1)
    }
  }
  throw new Error('unbalanced braces: ' + name)
}

/**
 * The REAL `rescueIconChoicePending`, on top of a stubbed localStorage.
 *
 * @param {string|null} stored what the browser remembers (null = it remembers
 *   nothing)
 * @returns {(info: object) => boolean} the pending decision
 */
function makePending(stored) {
  const sandbox = {
    window: {
      localStorage: {
        getItem: () => stored,
        setItem: () => {},
      },
    },
  }
  vm.createContext(sandbox)
  vm.runInContext([
    "const RESCUE_ICON_KEY = 'dsh-autorestart:rescue-icon-v1'",
    extractFunction('rescueIconChoiceUnanswered'),
    extractFunction('desktopShortcutSupported'),
    extractFunction('rescueIconChoicePending'),
    'globalThis.pending = rescueIconChoicePending',
  ].join('\n'), sandbox, { filename: 'client.js-fragment' })
  return (info) => sandbox.pending(info)
}

const ON_WINDOWS = { instance: { platform: 'win32' } }

test('the HOST decides whether the question is asked — the browser cannot veto it', async (t) => {
  await t.test('the Host says yes: the card is asked, whatever the browser remembers', () => {
    assert.equal(
      makePending('install')({ ...ON_WINDOWS, rescueIconOffer: true }),
      true,
      'a leftover browser value may not silence the Host',
    )
  })

  await t.test('the Host says no: the card is not asked, whatever the browser remembers', () => {
    assert.equal(
      makePending('install')({ ...ON_WINDOWS, rescueIconOffer: false }),
      false,
      'the Host already knows the answer',
    )
  })

  await t.test('the Host is silent (an older Host): the browser record decides', () => {
    assert.equal(
      makePending('install')(ON_WINDOWS),
      false,
      'the browser already answered',
    )
    assert.equal(
      makePending(null)(ON_WINDOWS),
      true,
      'and with no answer anywhere the card is asked',
    )
  })

  await t.test('the browser answer is still written, so the card goes at once', () => {
    assert.ok(
      CLIENT.includes('function writeRescueIconChoice(value)'),
      'the browser still records the answer',
    )
    assert.ok(
      CLIENT.includes('writeRescueIconChoice(action)'),
      'and the card calls it when the answer reaches the Host',
    )
  })
})

test('the settings page offers the way back, and it asks the Host, not the browser', async (t) => {
  await t.test('the button is there, with its sentence, in both languages', () => {
    assert.ok(CLIENT.includes('在桌面放一个救援按钮'), 'the button text is in client.js')
    assert.ok(ZH.includes('在桌面放一个救援按钮'), 'the button text is in locale/zh.json')
    assert.ok(CLIENT.includes('图标被删掉后，点这里重新生成。'), 'the sentence is in client.js')
    assert.ok(ZH.includes('图标被删掉后，点这里重新生成。'), 'the sentence is in locale/zh.json')
    assert.ok(EN.includes('Put a rescue button on the desktop'), 'and the English mirror has it')
  })

  await t.test('it posts the one route the question used, with that one body', () => {
    assert.ok(
      CLIENT.includes('await fetch(rescueIconUrlFor(info), {'),
      'the button posts to the route the Host published',
    )
    assert.ok(
      CLIENT.includes("body: JSON.stringify({ action: 'install', confirmed: true }),"),
      'and the body is exactly {action:"install",confirmed:true}',
    )
    assert.ok(
      !CLIENT.includes("action: 'uninstall'") && !CLIENT.includes("action: 'remove'"),
      'no second install path was invented',
    )
  })

  await t.test('a refusal is shown, never swallowed', () => {
    assert.ok(
      CLIENT.includes("fill(t('settings.rescueIcon.failed'), { message })"),
      'the Host reason is shown when it refuses',
    )
    assert.ok(
      CLIENT.includes("setRescueIconNote(t('settings.rescueIcon.done'))"),
      'and the success is said when it worked',
    )
  })
})
