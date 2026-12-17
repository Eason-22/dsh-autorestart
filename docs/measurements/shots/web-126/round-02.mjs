// 1.2.6 web 端实测 · 第 2 轮（正常路径）：新建会话，让模型调用 continuum_status（只读），取原始 JSON 与界面截图。
const OUT = 'C:/Users/Administrator/Documents/deepseek-harness/default-workspace/plugins/dsh-autorestart/docs/measurements/shots/web-126'
const URL = 'http://127.0.0.1:5601/?token=REDACTED-EXPIRED'

const task = await taskSpace('verify dsh-autorestart 1.2.6 web')
const page = task.page('p1')
await page.goto(URL)
await page.waitForTimeout(8000)
await page.click('button[aria-label="新建会话"]', { label: '新建会话' })
await page.waitForTimeout(5000)

const prompt = [
  '请只调用一次 continuum_status 工具（参数 include_sessions 填 false）。',
  '调用完把工具返回的原始 JSON 一字不改贴出来，用 ``` 包起来。',
  '重要：不要调用其它工具，不要改任何设置。',
].join('\n')

await page.evaluate((text) => {
  const el = document.querySelector('[contenteditable="true"], div[role="textbox"]')
  if (!el) return
  el.focus()
  document.execCommand('insertText', false, text)
}, prompt)
await page.waitForTimeout(1500)
await page.click('button[aria-label="发送消息"]', { label: '发送消息' })

let found = []
for (let i = 0; i < 24; i++) {
  await page.waitForTimeout(5000)
  found = await page.evaluate(() => {
    const out = []
    for (const el of document.querySelectorAll('pre, code')) {
      const t = (el.innerText || el.textContent || '').trim()
      if (t.includes('"summary"') && t.includes('"ok"')) out.push(t)
    }
    return out
  })
  if (found.length > 0) break
}
console.log('=== 取到状态 JSON 段数: ' + found.length + ' ===')
found.slice(0, 1).forEach((t) => {
  console.log('--- 状态 JSON 原文（前 4000 字符）---')
  console.log(t.slice(0, 4000))
})
const joined = found.join('\n')
console.log('=== 判定 ===')
console.log('ok=true: ' + (/"ok"\s*:\s*true/.test(joined) ? '✅' : '❌'))
console.log('summary 有: ' + (/"summary"\s*:\s*"/.test(joined) ? '✅' : '❌'))
const m = joined.match(/"summary"\s*:\s*"([^"]{0,200})/)
if (m) console.log('summary 开头: ' + m[1])
console.log('restartNowTool: ' + ((joined.match(/"restartNowTool"\s*:\s*"([^"]+)"/) || [])[1] || '(未出现)'))
console.log('youWillBeResumed: ' + ((joined.match(/"youWillBeResumed"\s*:\s*(true|false)/) || [])[1] || '(未出现)'))
console.log('stateFile: ' + ((joined.match(/"stateFile"\s*:\s*"([^"]+)"/) || [])[1] || '(未出现)'))
console.log('invalid-output 迹象: ' + (/is not a declared property|invalid output|Invalid output/.test(joined) ? '❌ 有' : '✅ 无'))

try {
  await page.screenshot({ path: OUT + '/shot-02-status.png' })
  console.log('截图: ' + OUT + '/shot-02-status.png')
} catch (e) {
  console.log('截图失败: ' + e.message)
}
