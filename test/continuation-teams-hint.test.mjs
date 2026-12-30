/**
 * THE CONTINUATION MESSAGE HAS TWO VERSIONS (team-return fix; previously t25).
 *
 * WHY. A team that a restart interrupted was soft-paused by this plugin to let
 * the restart through. The recovery participant now waits (bounded) for the
 * captain to come online and resumes the team itself through AgentTeams' own
 * entry points. The captain must NOT call agent_teams_resume itself: it only
 * checks the team status and either continues or reports honestly. The message
 * says so — and ONLY on a machine that really has AgentTeams.
 *
 * WHAT THIS FILE PINS:
 *   ① AgentTeams reachable ⇒ exactly the two approved sentences replace the old
 *     "resume it yourself" block: no conditional old opener, no instruction to
 *     call agent_teams_resume, and every decisive sentence is present;
 *   ② not reachable ⇒ the message is BYTE-FOR-BYTE the old plain one;
 *   ③ a detector that throws ⇒ the plain version, and the session is still
 *      resumed (the detector may never break a recovery);
 *   ④ the configured override still wins over both versions.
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

/** The approved replacement block, verbatim (team-return fix). */
const TEAM_LINES = [
  '重启前为放行重启，重启插件软暂停了挡住重启的团队；它会在你上线后自动恢复团队（沿用原任务与上下文），你不需要自己调用 agent_teams_resume。',
  '开始前用 agent_teams_status 查看团队状态：已回到「运行中」就直接继续原任务并正常派活；仍显示「已暂停」就先别派活，几秒后再确认一次（可能恢复程序还没处理完），不要自行恢复；仍未恢复就如实告诉用户团队名称和看到的状态。用户自己暂停或手动叫停（halted）的团队保持原样，不要恢复或改动。',
]

const GENERIC_LINE = '请先检查当前工作区、未完成的 todo 列表与最近的工具结果，判断中断点，然后直接从中断处继续原任务：不要等待新的用户指令，不要重复已完成的工作，完成剩余步骤后再向用户说明结果。如果任务已经在中断前完成，请直接给出结论。'

test('① with AgentTeams the message carries exactly the new "the plugin resumes, you only check status" block', () => {
  const text = continuationPrompt(ENTRY, { now: NOW, agentTeams: true })

  // THE EXACT SHAPE: the generic three lines, the two approved lines in order,
  // and the closing tag — nothing added, nothing conditional.
  const expected = [
    '<continuum_resume>',
    `主机（DeepSeek Harness）在 ${ISO} 重启。你上一轮的会话被中断（原因：restart-requested）。`,
    GENERIC_LINE,
    ...TEAM_LINES,
    '</continuum_resume>',
  ].join('\n')
  assert.equal(text, expected, 'the AgentTeams message is the generic envelope plus exactly the approved block')

  // THE OLD "RESUME IT YOURSELF" INSTRUCTIONS ARE GONE.
  assert.ok(!text.includes('如果这台机器上有 AgentTeams 团队'), 'the old conditional opener is gone')
  assert.ok(!text.includes('请先调用 ' + AGENT_TEAMS_RESUME_TOOL), 'the captain is never told to call the resume tool first')
  assert.ok(!text.includes('请先调用 agent_teams_resume'), 'no instruction to call agent_teams_resume')
  assert.ok(!text.includes('恢复成功后再继续派活'), 'the old resume-then-dispatch instruction is gone')
  assert.ok(!text.includes('再调一次 agent_teams_resume'), 'the old order-gotcha "call it again" line is gone')

  // CORE SENTENCES: the plugin resumes automatically; the captain only checks.
  assert.ok(text.includes('重启插件软暂停了挡住重启的团队'), 'it says the restart plugin soft-paused the team')
  assert.ok(text.includes('它会在你上线后自动恢复团队'), 'it says the plugin resumes the team automatically')
  assert.ok(text.includes('你不需要自己调用 agent_teams_resume'), 'it explicitly frees the captain from calling agent_teams_resume')
  assert.ok(text.includes('开始前用 agent_teams_status 查看团队状态'), 'it asks the captain to check status with agent_teams_status')
  assert.ok(text.includes('已回到「运行中」就直接继续原任务并正常派活'), 'running ⇒ continue the original task and dispatch normally')
  assert.ok(text.includes('仍显示「已暂停」就先别派活'), 'still paused ⇒ do not dispatch yet')
  assert.ok(text.includes('几秒后再确认一次'), 'and check again a few seconds later')
  assert.ok(text.includes('不要自行恢复'), 'and never resume it yourself')
  assert.ok(text.includes('仍未恢复就如实告诉用户团队名称和看到的状态'), 'still not recovered ⇒ report the team name and observed status honestly')
  assert.ok(text.includes('用户自己暂停或手动叫停（halted）的团队保持原样，不要恢复或改动'), 'user-paused / halted teams are left untouched')

  // STILL THE SAME ENVELOPE, AND THE PLACEHOLDERS KEEP THEIR MEANING.
  assert.ok(text.startsWith('<continuum_resume>'))
  assert.ok(text.trimEnd().endsWith('</continuum_resume>'))
  assert.ok(text.includes(ISO), 'the restart time placeholder is still filled')
  assert.ok(text.includes('原因：restart-requested'), 'the reason is still filled')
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
