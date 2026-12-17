// 1.2.6 web 端实测 · 第 3 轮（边界/非法输入）：同一会话里让模型继续调用 continuum_apply，故意传非法 mode。
// 同时把第 2 轮的状态 JSON 原文落盘留档。
const fs = await import('node:fs')
const OUT = 'C:/Users/Administrator/Documents/deepseek-harness/default-workspace/plugins/dsh-autorestart/docs/measurements/shots/web-126'

const task = await taskSpace('verify dsh-autorestart 1.2.6 web')
const page = task.page('p1')

const statusBlocks = await page.evaluate(() => {
  const out = []
  for (const el of document.querySelectorAll('pre, code')) {
    const t = (el.innerText || el.textContent || '').trim()
    if (t.includes('"summary"') && t.includes('"ok"')) out.push(t)
  }
  return out
})
fs.writeFileSync(OUT + '/status-output.txt', statusBlocks.join('\n\n---\n\n'), 'utf8')
console.log('status JSON 段数: ' + statusBlocks.length + '，已写 status-output.txt，长度 ' + statusBlocks.join('').length)

const prompt = [
  '再调用一次 continuum_apply 工具，参数照抄：',
  'changes 填 ["config"]；mode 填 "not-a-real-mode"（这是故意填的非法值，请不要改成别的值）；',
  'note 填 "web 1.2.6 边界测试"。',
  '调用完把工具返回的原始 JSON 一字不改贴出来，用 ``` 包起来。',
  '不要调用其它工具。',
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
for (let i = 0; i < 30; i++) {
  await page.waitForTimeout(5000)
  found = await page.evaluate(() => {
    const out = []
    for (const el of document.querySelectorAll('pre, code')) {
      const t = (el.innerText || el.textContent || '').trim()
      if (t.includes('"did"') && t.includes('"action"')) out.push(t)
    }
    return out
  })
  if (found.length > 0) break
}
fs.writeFileSync(OUT + '/apply-boundary-output.txt', found.join('\n\n---\n\n'), 'utf8')
console.log('=== 取到 apply JSON 段数: ' + found.length + ' ===')
if (found.length > 0) {
  console.log(found[found.length - 1].slice(0, 1600))
  const j = found[found.length - 1]
  console.log('=== 判定 ===')
  console.log('action: ' + ((j.match(/"action"\s*:\s*"([^"]+)"/) || [])[1] || '(未取到)'))
  console.log('did: ' + ((j.match(/"did"\s*:\s*"([^"]+)"/) || [])[1] || '(未取到)'))
  console.log('reason 含非法档位说明: ' + (/不是已知|unknown|not-a-real-mode/i.test(j) ? '✅' : '❌'))
  console.log('invalid-output 迹象: ' + (/is not a declared property|invalid output|Invalid output/i.test(j) ? '❌ 有' : '✅ 无'))
  console.log('reason 片段: ' + ((j.match(/"reason"\s*:\s*"([^"]{0,260})/) || [])[1] || ''))
}
try {
  await page.screenshot({ path: OUT + '/shot-03-boundary.png' })
  console.log('截图: ' + OUT + '/shot-03-boundary.png')
} catch (e) { console.log('截图失败: ' + e.message) }
