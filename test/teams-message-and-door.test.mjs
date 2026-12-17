/**
 * THE FIFTH SENTENCE, AND WHICH DOOR FAILED (2026-12-14, t28).
 *
 * A. THE ORDER GOTCHA. A team that finished everything it was given is not
 *    "stopped": the resume tool answers "it is already running", which is a
 *    normal NO-OP. The model reads that as success and dispatches; the new task
 *    then sits on a scheduler nobody started. The message has to say it.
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
// A — THE FIFTH SENTENCE
// ---------------------------------------------------------------------------

test('A: the message names the "already running" no-op and the resume-after-dispatch rule', () => {
  const text = continuationPrompt(ENTRY, { now: NOW, agentTeams: true })

  assert.ok(text.includes('已经在运行'), 'it says the answer can be "already running"')
  assert.ok(text.includes('空操作'), 'and that this is a NO-OP, not a failure')
  assert.ok(
    text.includes('派完之后再调一次 agent_teams_resume'),
    'and that a new task needs a SECOND resume after it is dispatched',
  )
  // IT IS THE FIFTH LINE OF THE SAME PARAGRAPH, not a separate block.
  const lines = text.split('\n')
  const at = lines.findIndex((line) => line.includes('顺序坑'))
  assert.ok(at > 0, 'the sentence is in the message')
  assert.ok(lines[at - 1].includes('不要假装已经派过活'), 'right after the fourth sentence')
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
