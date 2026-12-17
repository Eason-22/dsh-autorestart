// 1.2.6 web 端实测 · 第 4 轮（真机重启 / 失败后的真实副作用）：
// 先补存第 3 轮非法档位的真实返回；再让模型调 continuum_apply(mode:"restart") 发起托管 web 实例真重启；
// 等 access.json 的 pid/bootId 真变化后，用新 token 重新打开页面、截图、留档，最后 finish 本任务空间。
const fs = await import('node:fs')
const OUT = 'C:/Users/Administrator/Documents/deepseek-harness/default-workspace/plugins/dsh-autorestart/docs/measurements/shots/web-126'
const ACCESS = '\\\\wsl.localhost\\Ubuntu-22.04\\home\\fg\\.dsh\\storages\\dsh-autorestart\\access.json'
const readAccess = () => JSON.parse(fs.readFileSync(ACCESS, 'utf8'))
const before = readAccess()
console.log('OLD access: pid=' + before.pid + ' bootId=' + String(before.bootId).slice(0, 8) + ' port=' + before.port)

const task = await useTaskSpace('verify dsh-autorestart 1.2.6 web')
const page = task.page('p1')

// ① 补存第 3 轮非法档位的真实 apply 返回
const boundary = await page.evaluate(() => {
  const out = []
  for (const el of document.querySelectorAll('pre, code')) {
    const t = (el.innerText || el.textContent || '').trim()
    if (/^\{\s*"action"\s*:\s*"reloaded"/.test(t)) out.push(t)
  }
  return out
})
const b = boundary[boundary.length - 1] || ''
fs.writeFileSync(OUT + '/apply-boundary-output.txt', b, 'utf8')
console.log('boundary block found:' + boundary.length + ' did=reload:' + /"did"\s*:\s*"reload"/.test(b) + ' hasUnknownModeNote:' + /不是已知的档位/.test(b) + ' savedLen:' + b.length)

// ② 让模型发起真正的重启
const prompt = [
  '现在做一次真正的重启测试：请调用一次 continuum_apply 工具，参数照抄：',
  'changes 填 ["config"]；mode 填 "restart"；note 填 "web 1.2.6 真机重启实测"。',
  '调用完把工具返回的原始 JSON 一字不改贴出来，用 ``` 包起来；然后写一句总结就结束本轮，不要再调用别的工具。',
].join('\n')
await page.evaluate((text) => {
  const el = document.querySelector('[contenteditable="true"], div[role="textbox"]')
  if (!el) return
  el.focus()
  document.execCommand('insertText', false, text)
}, prompt)
await page.waitForTimeout(1500)
await page.click('button[aria-label="发送消息"]', { label: '发送消息' })

let replyBlocks = []
for (let i = 0; i < 20; i++) {
  await page.waitForTimeout(4000)
  replyBlocks = await page.evaluate(() => {
    const out = []
    for (const el of document.querySelectorAll('pre, code')) {
      const t = (el.innerText || el.textContent || '').trim()
      if (/^\{\s*"action"\s*:\s*"restart-queued"/.test(t) && t.includes('"willResume"')) out.push(t)
    }
    return out
  })
  if (replyBlocks.length > 0) break
}
const r = replyBlocks[replyBlocks.length - 1] || ''
fs.writeFileSync(OUT + '/apply-restart-output.txt', r, 'utf8')
console.log('restart reply blocks:' + replyBlocks.length + ' hasRestartQueued:' + /"did"\s*:\s*"restart-queued"/.test(r) + ' willResumeTrue:' + /"willResume"\s*:\s*true/.test(r))
if (r) console.log(r.slice(0, 700))
try { await page.screenshot({ path: OUT + '/shot-04-restart-queued.png' }) } catch (e) { console.log('shot4 fail ' + e.message) }

// ③ 等新进程真的起来（access.json 的 pid 与 bootId 都变）
let after = null
let changedAt = null
const t0 = Date.now()
for (let i = 0; i < 60; i++) {
  await page.waitForTimeout(3000)
  try {
    const a = readAccess()
    if (a.pid !== before.pid && String(a.bootId) !== String(before.bootId)) { after = a; changedAt = Date.now(); break }
  } catch (e) { /* mid-restart file may be missing: keep waiting */ }
}
if (!after) {
  console.log('RESULT: restart NOT observed within wait (old pid ' + before.pid + ')')
} else {
  console.log('NEW access: pid=' + after.pid + ' bootId=' + String(after.bootId).slice(0, 8) + ' port=' + after.port + ' afterMs=' + (changedAt - t0))
  fs.writeFileSync(OUT + '/access-after-restart.json', JSON.stringify({ before: { pid: before.pid, bootId: before.bootId, port: before.port }, after: { pid: after.pid, bootId: after.bootId, port: after.port, at: after.at } }, null, 2), 'utf8')
  await page.waitForTimeout(5000)
  await page.goto(after.url)
  await page.waitForTimeout(9000)
  const snap = await page.snapshot()
  const text = typeof snap === 'string' ? snap : JSON.stringify(snap, null, 2)
  fs.writeFileSync(OUT + '/snapshot-after-restart.txt', text, 'utf8')
  const info = await page.evaluate(() => ({
    title: document.title,
    url: location.href.replace(/token=[^&]+/, 'token=***'),
    textTail: (document.body.innerText || '').slice(-2500),
    hasError: /cannot get required service|Something went wrong|authentication required/i.test(document.body.innerText || ''),
    buttons: [...document.querySelectorAll('button')].map((b) => b.getAttribute('aria-label') || b.textContent.trim()).filter(Boolean).slice(0, 12),
  }))
  fs.writeFileSync(OUT + '/page-after-restart.json', JSON.stringify(info, null, 2), 'utf8')
  console.log('AFTER page title:', info.title, '| url:', info.url, '| hasError:', info.hasError)
  console.log('AFTER buttons:', JSON.stringify(info.buttons))
  try { await page.screenshot({ path: OUT + '/shot-05-after-restart.png' }) } catch (e) { console.log('shot5 fail ' + e.message) }
}

// ④ 收尾：关闭本任务空间自己开的页面
try { console.log('finish:', JSON.stringify(await task.finish({ keep: [] })).slice(0, 400)) } catch (e) { console.log('finish fail ' + e.message) }
