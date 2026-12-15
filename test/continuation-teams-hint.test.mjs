/**
 * THE CONTINUATION MESSAGE HAS TWO VERSIONS (2026-12-13, t25).
 *
 * WHY. A team that a restart interrupted comes back PAUSED — its own rule, so it
 * does not burn rounds on its own. The model then reads the continuation message
 * and dispatches work; that work lands on a scheduler that is not running, and
 * "I dispatched it" becomes "nothing happened". The cheapest honest fix is to
 * let the MESSAGE say "resume the team first" — and to say it ONLY on a machine
 * that really has AgentTeams.
 *
 * WHAT THIS FILE PINS:
 *   ① AgentTeams reachable ⇒ the message names the resume tool and the rule;
 *   ② not reachable ⇒ the message is BYTE-FOR-BYTE the old one (no stray line);
 *   ③ a detector that throws ⇒ the plain version, and the session is still
 *      resumed (the detector may never break a recovery);
 *   ④⑤ the two decisive sentences are load-bearing (remove either ⇒ ① goes red).
 *
 * ESM only, Node builtins only.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import {
  AGENT_TEAMS_PACKAGE,
  AGENT_TEAMS_RESUME_TOOL,
  detectAgentTeams,
  loaderHasAgentTeams,
  toolNamesOf,
} from '../lib/agent-teams-presence.js'
import { continuationPrompt } from '../lib/lifecycle.js'

/** The message the plugin sent BEFORE this change, written out literally. */
function legacyMessage({ appName = 'DeepSeek Harness', iso, reason }) {
  return [
    '<continuum_resume>',
    `主机（${appName}）在 ${iso} 重启。你上一轮的会话被中断（原因：${reason}）。`,
    '请先检查当前工作区、未完成的 todo 列表与最近的工具结果，判断中断点，然后直接从中断处继续原任务：不要等待新的用户指令，不要重复已完成的工作，完成剩余步骤后再向用户说明结果。如果任务已经在中断前完成，请直接给出结论。',
    '</continuum_resume>',
  ].join('\n')
}

const NOW = 1797195000000
const ISO = new Date(NOW).toISOString()
const ENTRY = { sessionId: 'session-a', reasons: ['restart-requested'] }

// ---------------------------------------------------------------------------
// THE DETECTOR
// ---------------------------------------------------------------------------

test('the detector finds the tool through several shapes of the tools service', () => {
  const shapes = [
    { getAll: () => [{ name: AGENT_TEAMS_RESUME_TOOL }] },
    { list: () => [AGENT_TEAMS_RESUME_TOOL] },
    { get: (name) => (name === AGENT_TEAMS_RESUME_TOOL ? { name } : undefined) },
    { has: (name) => name === AGENT_TEAMS_RESUME_TOOL },
    { registered: (name) => (name === AGENT_TEAMS_RESUME_TOOL ? { name } : undefined) },
  ]
  for (const tools of shapes) {
    const found = detectAgentTeams({ tools })
    assert.equal(found.present, true, `the tool must be found through ${Object.keys(tools)[0]}`)
    assert.equal(found.via, 'tool')
  }
  // AND THE PROBE LIST IS REPORTED, so a log line can explain the answer.
  assert.deepEqual(toolNamesOf({}).names, [])
})

test('the detector falls back to the loader rows', () => {
  assert.equal(loaderHasAgentTeams([{ name: AGENT_TEAMS_PACKAGE }]), true)
  assert.equal(loaderHasAgentTeams({ plugins: [{ package: `@nanmicoder/${AGENT_TEAMS_PACKAGE}` }] }), true)
  assert.equal(loaderHasAgentTeams([{ name: 'dsh-codekg' }]), false)
  const found = detectAgentTeams({ tools: {}, loader: [{ name: AGENT_TEAMS_PACKAGE }] })
  assert.equal(found.present, true)
  assert.equal(found.via, 'loader')
})

test('③ a detector that throws answers "no" instead of breaking the recovery', () => {
  const exploding = {
    getAll() {
      throw new Error('the tools service is not ready')
    },
    get() {
      throw new Error('nope')
    },
    list() {
      throw new Error('nope')
    },
    has() {
      throw new Error('nope')
    },
    registered() {
      throw new Error('nope')
    },
  }
  const found = detectAgentTeams({ tools: exploding })
  assert.equal(found.present, false, 'a broken probe is a "no"')
  // AND THE MESSAGE IS STILL BUILT — the recovery is never blocked by this.
  const text = continuationPrompt(ENTRY, { now: NOW, agentTeams: found.present })
  assert.ok(text.includes('<continuum_resume>'))
})

// ---------------------------------------------------------------------------
// ① THE MESSAGE, WITH AGENTTEAMS
// ---------------------------------------------------------------------------

test('① with AgentTeams the message tells the model to resume the team first', () => {
  const text = continuationPrompt(ENTRY, { now: NOW, agentTeams: true })

  assert.ok(text.includes('先调用 ' + AGENT_TEAMS_RESUME_TOOL), 'it names the tool the model must call')
  assert.ok(text.includes('先恢复团队') || text.includes('恢复团队（它会沿用原任务与上下文）'), 'and says why')
  // THE TWO DECISIVE SENTENCES.
  assert.ok(text.includes('已暂停'), 'it says a team may be paused now')
  assert.ok(text.includes('用户手动停掉的团队（halted）不要恢复'), 'and that a halted team is the user\'s decision')
  assert.ok(text.includes('不要假装已经派过活'), 'and that a failure must be reported')
  // STILL THE SAME ENVELOPE.
  assert.ok(text.startsWith('<continuum_resume>'))
  assert.ok(text.trimEnd().endsWith('</continuum_resume>'))
})

// ---------------------------------------------------------------------------
// ② WITHOUT AGENTTEAMS: BYTE FOR BYTE THE OLD MESSAGE
// ---------------------------------------------------------------------------

test('② without AgentTeams the message is exactly the old one', () => {
  const text = continuationPrompt(ENTRY, { now: NOW })
  const legacy = legacyMessage({ iso: ISO, reason: 'restart-requested' })
  assert.equal(text, legacy, 'no stray line about a plugin the user does not have')
  // AND EXPLICITLY FALSE IS THE SAME AS ABSENT.
  assert.equal(continuationPrompt(ENTRY, { now: NOW, agentTeams: false }), legacy)
})

test('the configured override still wins over both versions', () => {
  assert.equal(continuationPrompt(ENTRY, { now: NOW, agentTeams: true, override: 'my own words' }), 'my own words')
})
