// 1.2.6 web 端实测 · 第 5 轮（重启之后）：用新的 token 重新打开托管 web 实例页面，确认页面重新可用、
// 会话恢复留在原会话，并完成本轮实测的空间收尾。
const fs = await import('node:fs')
const OUT = 'C:/Users/Administrator/Documents/deepseek-harness/default-workspace/plugins/dsh-autorestart/docs/measurements/shots/web-126'
const ACCESS = '\\\\wsl.localhost\\Ubuntu-22.04\\home\\fg\\.dsh\\storages\\dsh-autorestart\\access.json'
const a = JSON.parse(fs.readFileSync(ACCESS, 'utf8'))
console.log('access: pid=' + a.pid + ' bootId=' + String(a.bootId).slice(0, 8) + ' port=' + a.port + ' tokenLen=' + String(a.token || '').length)
fs.writeFileSync(OUT + '/access-after-restart.json', JSON.stringify({ pid: a.pid, bootId: a.bootId, port: a.port, at: a.at, urlTokenLen: String(a.token || '').length }, null, 2), 'utf8')

const spaces = await listTaskSpaces()
console.log('spaces before:', JSON.stringify(spaces.map((s) => ({ id: s.id, name: s.name, ownership: s.ownership, taskId: s.taskId }))))
let task
try { task = await useTaskSpace('verify dsh-autorestart 1.2.6 web') } catch (e) { console.log('useTaskSpace failed: ' + e.message); task = await taskSpace('verify dsh-autorestart 1.2.6 web') }
const page = task.page('p1')
await page.goto(a.url)
await page.waitForTimeout(9000)
const snap = await page.snapshot()
const text = typeof snap === 'string' ? snap : JSON.stringify(snap, null, 2)
fs.writeFileSync(OUT + '/snapshot-after-restart.txt', text, 'utf8')
const info = await page.evaluate(() => ({
  title: document.title,
  url: location.href.replace(/token=[^&]+/, 'token=***'),
  hasError: /cannot get required service|Something went wrong|authentication required/i.test(document.body.innerText || ''),
  buttons: [...document.querySelectorAll('button')].map((b) => b.getAttribute('aria-label') || b.textContent.trim()).filter(Boolean).slice(0, 14),
  textTail: (document.body.innerText || '').slice(-2200),
}))
fs.writeFileSync(OUT + '/page-after-restart.json', JSON.stringify(info, null, 2), 'utf8')
console.log('AFTER title:', info.title)
console.log('AFTER url:', info.url)
console.log('AFTER hasError:', info.hasError)
console.log('AFTER buttons:', JSON.stringify(info.buttons))
console.log('snapshotLen:', text.length)
console.log('=== page text tail ===')
console.log(info.textTail)
try { await page.screenshot({ path: OUT + '/shot-05-after-restart.png' }); console.log('shot-05-after-restart.png saved') } catch (e) { console.log('shot5 fail ' + e.message) }

try {
  const fin = await task.finish({ keep: [] })
  console.log('finish:', JSON.stringify(fin).slice(0, 500))
} catch (e) { console.log('finish fail: ' + e.message) }
