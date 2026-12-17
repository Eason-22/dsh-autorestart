import fs from 'node:fs';
const d = '/home/fg/.dsh/storages/dsh-autorestart';
const iso = (ms) => (ms ? new Date(ms).toISOString().slice(0, 19) : null);
const s = JSON.parse(fs.readFileSync(d + '/state.json', 'utf8'));
console.log('FINAL state: gen', s.generation, 'phase', s.phase, 'pid', s.bootPid, 'bootId', String(s.bootId).slice(0, 8), 'bootAt', iso(s.bootStartedAt), 'restart', s.restart ? 'open' : 'null');
for (const [id, e] of Object.entries(s.sessions || {})) {
  if (id.startsWith('session-6a9a98d7') || id.startsWith('session-d2e13ccc')) {
    console.log(' session', id.slice(0, 22), JSON.stringify({ running: e.running, pendingResume: e.pendingResume, action: e.lastRecoveryAction, detail: e.lastRecoveryDetail, goal: e.goal && { phase: e.goal.phase, rev: e.goal.goalRevision } }));
  }
}
console.log('bootWake:', JSON.stringify(s.bootWake).slice(0, 400));
console.log('disarmedGoals:', JSON.stringify(s.disarmedGoals || {}).slice(0, 600));
const v = JSON.parse(fs.readFileSync(d + '/last-restart-verdict.json', 'utf8'));
console.log('verdict:', JSON.stringify({ result: v.result, generation: v.generation, requestedAt: iso(v.requestedAt), verifiedAt: iso(v.verifiedAt), durationMs: v.durationMs, bootId: String(v.bootId).slice(0, 8), processChanged: v.processChanged, falseSuccess: v.falseSuccess, requesters: v.requesters, checks: (v.checks || []).map((c) => c.name + ':' + c.ok) }));
const rec = JSON.parse(fs.readFileSync(d + '/last-recovery.json', 'utf8'));
console.log('recovery: at', iso(rec.at), 'gen', rec.generation, 'bootId', String(rec.bootId).slice(0, 8), 'interrupted', JSON.stringify(rec.interruptedSessions), 'recovered', JSON.stringify(rec.recoveredSessions));
console.log('results:', JSON.stringify(rec.results));
console.log('ledger entries:', Object.keys(s.recoveryLedger || {}).length, 'bootIds:', JSON.stringify([...new Set(Object.values(s.recoveryLedger || {}).map((r) => String(r.bootId).slice(0, 8)))]));
const lines = fs.readFileSync('/home/fg/dsh-web-supervisor.log', 'utf8').trim().split('\n');
console.log('supervisor tail:', lines.slice(-6).join(' | ').slice(0, 700));
