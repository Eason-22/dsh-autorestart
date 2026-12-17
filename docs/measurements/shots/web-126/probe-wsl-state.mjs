import fs from 'node:fs';
const d = '/home/fg/.dsh/storages/dsh-autorestart';
const iso = (ms) => (ms ? new Date(ms).toISOString().slice(0, 19) : null);
const s = JSON.parse(fs.readFileSync(d + '/state.json', 'utf8'));
console.log('state: gen', s.generation, 'phase', s.phase, 'pid', s.bootPid, 'bootId', String(s.bootId).slice(0, 8), 'bootAt', iso(s.bootStartedAt), 'restart', s.restart ? 'open gen ' + s.restart.generation : 'null');
for (const [id, e] of Object.entries(s.sessions || {})) {
  if (e.running || e.pendingResume || (e.goal && ['active', 'paused'].includes(e.goal.phase))) {
    console.log(' session', id.slice(0, 24), JSON.stringify({ running: e.running, goal: e.goal && e.goal.phase + '/rev' + e.goal.goalRevision, pending: e.pendingResume, action: e.lastRecoveryAction }));
  }
}
console.log('top keys:', Object.keys(s).join(','));
const v = JSON.parse(fs.readFileSync(d + '/last-restart-verdict.json', 'utf8'));
console.log('last verdict:', JSON.stringify({ result: v.result, generation: v.generation, requestedAt: iso(v.requestedAt), bootId: String(v.bootId).slice(0, 8), requesters: v.requesters }));
const rec = JSON.parse(fs.readFileSync(d + '/last-recovery.json', 'utf8'));
console.log('last-recovery: at', iso(rec.at), 'gen', rec.generation, 'bootId', String(rec.bootId || '').slice(0, 8), 'results', Array.isArray(rec.results) ? rec.results.length : 'n/a', 'recovered', JSON.stringify(rec.recoveredSessions));
const a = JSON.parse(fs.readFileSync(d + '/access.json', 'utf8'));
console.log('access: pid', a.pid, 'port', a.port, 'bootId', String(a.bootId).slice(0, 8), 'urlTokenLen', String(a.token || '').length);
for (const f of ['/home/fg/.dsh/profiles/web/cordis.patch.yml', '/home/fg/.dsh/profiles/web/config/cordis.patch.yml']) {
  try { const t = fs.readFileSync(f, 'utf8'); console.log('has', f, 'restartMode:', /restartMode:\s*(\S+)/.exec(t)?.[1], 'restartCommand:', /restartCommand:\s*(.+)/.exec(t)?.[1]); } catch (e) { console.log('no', f); }
}
for (const f of ['/home/fg/restart-web.sh', '/home/fg/supervise-web.sh']) console.log(f, fs.existsSync(f) ? 'exists' : 'missing');
