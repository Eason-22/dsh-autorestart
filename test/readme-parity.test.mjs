/**
 * THE TWO READMES SAY THE SAME THINGS (2026-12-14, t22).
 *
 * THE DEFECT THIS PINS DOWN
 *
 * `README.md` (English) and `docs/README.zh.md` (Chinese) are the SAME
 * document in two languages. When the Chinese one falls behind, the Chinese
 * reader is told LESS than the English reader — and the plugin looks like it
 * does less than it does. That is exactly what happened: the Chinese README
 * never learned about
 *
 *   1. the JOIN (calling `continuum_apply` while a restart is queued joins it),
 *   2. `youWillBeResumed` (will the pending restart wake THIS session?),
 *   3. the clickable blockers (the panel lists them, one click opens the
 *      conversation that holds the restart),
 *   4. the answer fields `willResume` / `processNeeds` / `lastApply`,
 *   5. the three files the plugin now writes (`last-apply.json`,
 *      `apply-history.jsonl`, `last-recovery.json`),
 *
 * while the English README told all five. A user reads the Chinese one and
 * concludes the plugin has none of it.
 *
 * THE RULE
 *
 *   1. every feature marker below is in BOTH files — one marker, two
 *      languages, one meaning (AGENTS.md §14: one decision, one wording);
 *   2. the two files carry THE SAME set of markers — the Chinese one may
 *      never describe fewer features than the English one;
 *   3. every tool the plugin registers is named in BOTH files.
 *
 * The markers that are code identifiers (`youWillBeResumed`, `last-apply.json`,
 * …) are literally the same in both languages. The one that is prose
 * ("clickable" / "可点条目") carries a pair, because a Chinese sentence
 * cannot contain the English word.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = path.dirname(fileURLToPath(new URL('../package.json', import.meta.url)))

const EN = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8')
const ZH = fs.readFileSync(path.join(ROOT, 'docs', 'README.zh.md'), 'utf8')

/**
 * THE FEATURE MARKERS.
 *
 * `id` is what the feature is called here; `en` / `zh` are what the two
 * READMEs must contain. A marker is only a marker when BOTH sides carry it.
 *
 * THE MARKERS PIN THE SENTENCE, NOT THE WORD. A bare `join` would also be
 * satisfied by the word "joined" somewhere else, and a bare `stale` by
 * "stale cookies" — so each marker is a FRAGMENT OF THE ACTUAL SENTENCE that
 * tells the reader this feature exists. (That is what the red checks prove:
 * deleting the sentence makes the test go red, not just editing a word.)
 */
const FEATURES = [
  // ① THE JOIN.
  { id: 'the join', en: ['**joins** that restart', 'does not join'], zh: ['**join** 那一轮', '不会 join'] },
  // ② THE WAKE-UP OF ONE SESSION.
  { id: 'youWillBeResumed', en: ['**`youWillBeResumed`**'], zh: ['**`youWillBeResumed`**'] },
  { id: 'resumeHint', en: ['`resumeHint`'], zh: ['`resumeHint`'] },
  // ③ THE CLICKABLE BLOCKERS.
  { id: 'the clickable blockers', en: ['lists them as clickable items'], zh: ['可点条目'] },
  // ④ THE ANSWER FIELDS.
  { id: 'willResume', en: ['**`willResume`**'], zh: ['**`willResume`**'] },
  { id: 'processNeeds', en: ['**`processNeeds`**'], zh: ['**`processNeeds`**'] },
  { id: 'lastApply', en: ['**`lastApply`**'], zh: ['**`lastApply`**'] },
  { id: 'stale', en: ['**`stale`** / `staleReason`'], zh: ['**`stale`** / `staleReason`'] },
  // ⑤ THE FILES THE PLUGIN WRITES.
  { id: 'last-apply.json', en: ['last-apply.json'], zh: ['last-apply.json'] },
  { id: 'apply-history.jsonl', en: ['apply-history.jsonl'], zh: ['apply-history.jsonl'] },
  { id: 'last-recovery.json', en: ['last-recovery.json'], zh: ['last-recovery.json'] },
  // ⑥ THE RECOVERY SOCKET — the capability OTHER plugins use.
  { id: 'the recovery event', en: ['the event `continuum/recovered`'], zh: ['事件 `continuum/recovered`'] },
  { id: 'the recovery service', en: ['the optional service `continuumRecovery`'], zh: ['可选服务 `continuumRecovery`'] },
  { id: 'the participant registration', en: ['`registerParticipant({name, order, recover})`'], zh: ['`registerParticipant({name, order, recover})`'] },
  { id: 'the participants switch', en: ['`recoveryParticipants.enabled`'], zh: ['`recoveryParticipants.enabled`'] },
  // ⑦ THE TWO CONFIGURATION KEYS — the markers are the TABLE ROW, so a key
  //    that is only mentioned in prose does not satisfy them.
  { id: 'the recoveryParticipants row', en: ['`recoveryParticipants.enabled` | `false` |'], zh: ['`recoveryParticipants.enabled` | `false` |'] },
  { id: 'the agentTeamsResume row', en: ['`agentTeamsResume` | `interrupted-only` |'], zh: ['`agentTeamsResume` | `interrupted-only` |'] },
  // ⑧ THE 1.2.11 ROUND-SCOPED TEAM RETURN — the current version line, the
  //    "only this round's confirmed pauses count" rule and the two symbols /
  //    reason that name the ledger marks and the abandoned-round return path
  //    must appear in BOTH readmes, so the 1.2.11 sections cannot drift apart.
  { id: '1.2.11 current version', en: ['Current version: **1.2.11**'], zh: ['当前版本：**1.2.11**'] },
  {
    id: '1.2.11 round-scoped team return',
    en: ['only pauses confirmed for the current round', '`markPausedTeamsReturned`', '`releaseAbandonedCycleTeams`', 'cycle-abandoned'],
    zh: ['只认本轮已确认且未归还的暂停', '`markPausedTeamsReturned`', '`releaseAbandonedCycleTeams`', 'cycle-abandoned'],
  },
  // ⑨ THE 1.2.11 EVIDENCE WORDING — the archived old team is out of the scanned
  //    layer (not "missing") and the settled old team is settled, not "done".
  {
    id: '1.2.11 old-team evidence wording',
    en: ['.agent-teams/archive/silkroad-v023-packages-large-screen', '`skippedTeams`', '`settled`'],
    zh: ['.agent-teams/archive/silkroad-v023-packages-large-screen', '`skippedTeams`', '`settled`'],
  },
]

/**
 * The lines of ONE section: the heading and everything up to the next heading.
 *
 * @param {string} markdown
 * @param {string} heading the heading line, exactly as it is written
 * @returns {string[]}
 */
function sectionOf(markdown, heading) {
  const lines = markdown.split('\n')
  const start = lines.findIndex((line) => line.trim() === heading)
  if (start < 0) return []
  const out = []
  for (let index = start + 1; index < lines.length; index += 1) {
    if (/^#{1,6} /.test(lines[index])) break
    out.push(lines[index])
  }
  return out
}

/** The tools the plugin registers, read out of the source itself. */
function registeredToolNames() {
  const source = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8')
  const names = new Set()
  for (const match of source.matchAll(/name:\s*'(continuum_[a-z_]+)'/g)) names.add(match[1])
  return [...names].sort()
}

test('both READMEs carry every feature marker — the Chinese one is never behind', () => {
  for (const feature of FEATURES) {
    for (const marker of feature.en) {
      assert.ok(EN.includes(marker), `README.md must mention ${feature.id} (${marker})`)
    }
    for (const marker of feature.zh) {
      assert.ok(ZH.includes(marker), `docs/README.zh.md must mention ${feature.id} (${marker})`)
    }
  }
})

test('the two READMEs carry THE SAME feature markers', () => {
  const enPresent = FEATURES.filter((f) => f.en.every((m) => EN.includes(m))).map((f) => f.id)
  const zhPresent = FEATURES.filter((f) => f.zh.every((m) => ZH.includes(m))).map((f) => f.id)
  assert.deepEqual(
    zhPresent,
    enPresent,
    'the Chinese README describes exactly the features the English one describes',
  )
})

test('both READMEs name every tool the plugin registers', () => {
  const tools = registeredToolNames()
  assert.ok(tools.length >= 8, `the tool list was read out of the source (${tools.length})`)
  for (const name of tools) {
    assert.ok(EN.includes(name), `README.md must name the tool ${name}`)
    assert.ok(ZH.includes(name), `docs/README.zh.md must name the tool ${name}`)
  }
})

test('the three files the plugin writes are described in BOTH languages', () => {
  // Each one has to say WHAT it is for, not only name it.
  const files = ['last-apply.json', 'apply-history.jsonl', 'last-recovery.json']
  for (const file of files) {
    const enLine = EN.split('\n').find((line) => line.includes(file) && line.trim().startsWith('|'))
    const zhLine = ZH.split('\n').find((line) => line.includes(file) && line.trim().startsWith('|'))
    assert.ok(enLine, `README.md must DESCRIBE ${file} in the file table`)
    assert.ok(zhLine, `docs/README.zh.md must DESCRIBE ${file} in the file table`)
    // The cell after the path is not empty: a name without a purpose says nothing.
    const enCell = enLine.split('|').slice(2).join('|').trim()
    const zhCell = zhLine.split('|').slice(2).join('|').trim()
    assert.ok(enCell.length >= 20, `the English row of ${file} says what it is for`)
    assert.ok(zhCell.length >= 20, `the Chinese row of ${file} says what it is for`)
  }
})

test('both languages answer the same question: MAY THESE FILES BE DELETED', () => {
  // The files are runtime records, not state. Both READMEs have to say so —
  // otherwise one language leaves the reader guessing whether a stray file is
  // safe to remove.
  const enDelete = EN.split('\n').find((line) => /may be deleted/i.test(line))
  const zhDelete = ZH.split('\n').find((line) => /能删/.test(line))
  assert.ok(enDelete, 'README.md must say which of the files may be deleted')
  assert.ok(zhDelete, 'docs/README.zh.md must say which of the files may be deleted')
})

test('both Configuration tables carry the two recovery keys, with their defaults', () => {
  // A key that is only mentioned in a paragraph is not a SETTING the reader
  // can change: the Configuration table is where the settings live.
  const enRows = sectionOf(EN, '## Configuration')
  const zhRows = sectionOf(ZH, '## 配置项')
  assert.ok(enRows.length > 20, 'the English Configuration table was found')
  assert.ok(zhRows.length > 20, 'the Chinese Configuration table was found')
  const cases = [
    { key: 'recoveryParticipants.enabled', def: 'false' },
    { key: 'agentTeamsResume', def: 'interrupted-only' },
  ]
  for (const one of cases) {
    for (const [label, rows] of [['README.md', enRows], ['docs/README.zh.md', zhRows]]) {
      const row = rows.find((line) => line.startsWith('| `' + one.key + '` |'))
      assert.ok(row, `${label}: the Configuration table must have a row for ${one.key}`)
      assert.ok(
        row.includes('`' + one.def + '`'),
        `${label}: ${one.key} must show its default (${one.def}): ${row}`,
      )
    }
  }
})
