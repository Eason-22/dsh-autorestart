/**
 * THE RESUME INSTRUCTION NOW BELONGS TO THE PLUGIN, AND WHICH DOOR FAILED
 * (team-return fix; section A was "the fifth sentence", 2026-12-14, t28).
 *
 * A. THE CAPTAIN DOES NOT RESUME THE TEAM. The recovery participant waits for
 *    the captain and resumes the interrupted team itself; the continuation
 *    message tells the captain the restart plugin resumes it automatically, that
 *    it must NOT call agent_teams_resume itself, and only checks the team status
 *    with agent_teams_status. The old "already running no-op / call the resume
 *    tool again after dispatch" paragraph is gone.
 *
 * B. WHICH DOOR FAILED. `resumed: 0` used to be answered by `failed`, full stop.
 *    The record now names the door (`tool` / `http`), the machine-readable
 *    reason (`tool-threw` / `tool-refused` / `no-host-origin` / `http-4xx`) and
 *    the ORIGINAL sentence the door returned.
 *
 * ESM only, Node builtins only.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { createAgentTeamsParticipant, TEAM_DIR_NAME } from '../lib/agent-teams-recovery.js'
import { continuationPrompt } from '../lib/lifecycle.js'

const NOW = 1797195600000
const ENTRY = { sessionId: 'session-a', reasons: ['restart-requested'] }

/** THE MESSAGE THIS PLUGIN SENDS WHEN AGENTTEAMS IS NOT THERE (pinned verbatim). */
function plainMessage() {
  const iso = new Date(NOW).toISOString()
  return [
    '<continuum_resume>',
    `主机（DeepSeek Harness）在 ${iso} 重启。你上一轮的会话被中断（原因：restart-requested）。`,
    '请先检查当前工作区、未完成的 todo 列表与最近的工具结果，判断中断点，然后直接从中断处继续原任务：不要等待新的用户指令，不要重复已完成的工作，完成剩余步骤后再向用户说明结果。如果任务已经在中断前完成，请直接给出结论。',
    '</continuum_resume>',
  ].join('\n')
}

// ---------------------------------------------------------------------------
// A — THE PLUGIN RESUMES; THE CAPTAIN ONLY CHECKS STATUS
// ---------------------------------------------------------------------------

test('A: the AgentTeams message puts the resume on the restart plugin and tells the captain to only check status', () => {
  const text = continuationPrompt(ENTRY, { now: NOW, agentTeams: true })

  // THE APPROVED BLOCK (team-return fix).
  assert.ok(text.includes('它会在你上线后自动恢复团队'), 'it says the restart plugin resumes the team automatically')
  assert.ok(text.includes('你不需要自己调用 agent_teams_resume'), 'the captain is explicitly told it does not call the resume tool')
  assert.ok(text.includes('开始前用 agent_teams_status 查看团队状态'), 'the captain checks the team status instead')
  assert.ok(text.includes('已回到「运行中」就直接继续原任务并正常派活'), 'running ⇒ continue and dispatch normally')
  assert.ok(text.includes('仍显示「已暂停」就先别派活'), 'still paused ⇒ do not dispatch yet')
  assert.ok(text.includes('不要自行恢复'), 'and never resume it yourself')
  assert.ok(text.includes('仍未恢复就如实告诉用户团队名称和看到的状态'), 'still not recovered ⇒ report honestly')

  // THE OLD SELF-RESUME PARAGRAPH IS GONE.
  assert.ok(!text.includes('如果这台机器上有 AgentTeams 团队'), 'the old conditional opener is gone')
  assert.ok(!text.includes('顺序坑'), 'the old order-gotcha sentence is gone')
  assert.ok(!text.includes('已经在运行'), 'the old "already running" no-op sentence is gone')
  assert.ok(!text.includes('派完之后再调一次 agent_teams_resume'), 'the old resume-again-after-dispatch rule is gone')
  assert.ok(!text.includes('不要假装已经派过活'), 'the old failure-reporting sentence is gone with the block')
})

test('A: without AgentTeams the message is still the four-sentence one, byte for byte', () => {
  const text = continuationPrompt(ENTRY, { now: NOW })
  assert.equal(text, plainMessage(), 'no fifth sentence, no stray line')
  // AND IT REALLY IS THE OLD TEXT: the four sentences are all there and the fifth
  // is not.
  assert.ok(!text.includes('顺序坑'))
  assert.ok(!text.includes('agent_teams_resume'), 'and none of the AgentTeams sentences either')
})

// ---------------------------------------------------------------------------
// B — WHICH DOOR FAILED
// ---------------------------------------------------------------------------

function workspaceWithTeam(t) {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ar-t28-'))
  const dir = path.join(ws, TEAM_DIR_NAME, 'alpha')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'team.json'), JSON.stringify({
    id: 'alpha',
    captainSessionId: 'session-captain',
    runtimeControl: { status: 'running' },
    tasks: [{ id: 't1', status: 'in_progress' }],
  }), 'utf8')
  t.after(() => {
    try {
      fs.rmSync(ws, { recursive: true, force: true })
    } catch {}
  })
  return ws
}

test('B: the failing door is recorded with its reason and the original text', async (t) => {
  const ws = workspaceWithTeam(t)
  const participant = createAgentTeamsParticipant({
    ctx: { agents: { list: () => [{ id: 'session-captain', cwd: ws }], get: () => ({ id: 'session-captain' }) } },
    log: { info() {}, warn() {} },
    mode: 'always',
    // ONE DOOR (t42, §14): the tool door threw on every real machine and was
    // removed, not disabled. The http door is the only way in.
    resumeViaHttp: async () => ({ ok: false, reason: 'http-503', detail: 'the route said: gateway down' }),
  })

  const detail = await participant.recover({ interruptedSessions: ['session-captain'] })

  assert.equal(detail.resumed, 0)
  const failed = detail.failedTeams.find((team) => team.teamId === 'alpha')
  assert.ok(failed, 'the team is on the failure list')
  assert.equal(failed.reason, 'no-entry-point-worked')
  assert.equal(failed.attempts.length, 1, 'ONE door is recorded')

  const [http] = failed.attempts
  assert.equal(http.door, 'http')
  assert.equal(http.reason, 'http-503')
  assert.match(http.detail, /gateway down/, 'the original text of the door')
})

test('B: a door that refuses WITHOUT a message still gets a readable detail', async (t) => {
  const ws = workspaceWithTeam(t)
  const participant = createAgentTeamsParticipant({
    ctx: { agents: { list: () => [{ id: 'session-captain', cwd: ws }], get: () => ({ id: 'session-captain' }) } },
    log: { info() {}, warn() {} },
    mode: 'always',
    // THE TOOL DOOR IS NOT THERE AT ALL, and the route has no origin to call.
    resumeViaHttp: async () => ({ ok: false, reason: 'no-host-origin' }),
  })

  const detail = await participant.recover({ interruptedSessions: ['session-captain'] })
  const failed = detail.failedTeams.find((team) => team.teamId === 'alpha')
  for (const attempt of failed.attempts) {
    assert.ok(attempt.reason !== '', 'every attempt has a reason')
    assert.ok(attempt.detail !== '', `every attempt has a readable detail (${attempt.door})`)
  }
  assert.ok(
    failed.attempts.some((attempt) => attempt.reason === 'no-host-origin'),
    `the http door says why it could not even try: ${JSON.stringify(failed.attempts)}`,
  )
})
