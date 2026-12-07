// 第十轮（2026-12-07 23:xx）：失败路径 + 完整返回原文。
// 为什么要造这一步：发版流程第 2 步要求「四类场景都覆盖」，失败路径必须真的造一次。
// 这台实例配了 restartCommand，「没能力」这一条造不出来，所以用**非法输入**造失败路径：
//   mode 填一个根本不存在的值 —— 看插件是老实报错，还是假装成功（后者才是真缺陷）。
// 判据：① 返回里必须带 did；② did 不能是像「已经生效」这种假话；③ 页面没坏。
const OUT = 'C:/Users/Administrator/Documents/deepseek-harness/default-workspace/plugins/dsh-autorestart/docs/measurements/shots'
const URL = 'http://127.0.0.1:5601/?token=mE8wfH2LzqoKRnNwnQuf6dhtx7reccGUuhsUqT3gccc'

const task = await taskSpace('verify dsh-autorestart fail-path web')
const page = task.page('p1')
await page.goto(URL)
await page.waitForTimeout(9000)

await page.click('button[aria-label="新建会话"]', { label: '新建会话' })
await page.waitForTimeout(5000)

const prompt = [
  '请只调用一次 continuum_apply 工具，参数照抄：',
  'changes 填 ["config"]；',
  'mode 填 "not-a-real-mode"（这是故意填的非法值，请不要改成别的值）；',
  'files 填 ["/mnt/c/Users/Administrator/Documents/deepseek-harness/default-workspace/plugins/dsh-autorestart/package.json"]。',
  '调用完把工具返回的原始 JSON 一字不改贴出来，用 ``` 包起来。',
  '重要：不要点任何重启按钮，不要调其它工具。',
].join('\n')

await page.evaluate((text) => {
  const el = document.querySelector('[contenteditable="true"], div[role="textbox"]')
  if (!el) return
  el.focus()
  document.execCommand('insertText', false, text)
}, prompt)
await page.waitForTimeout(1500)
await page.click('button[aria-label="发送消息"]', { label: '发送消息' })
await page.waitForTimeout(85000)

const blocks = await page.evaluate(() => {
  const out = []
  for (const el of document.querySelectorAll('pre, code')) {
    const t = (el.innerText || el.textContent || '').trim()
    if (t.includes('"action"')) out.push(t)
  }
  return out
})
console.log('=== 取到 JSON 段数: ' + blocks.length + ' ===')
blocks.slice(0, 2).forEach((t, i) => {
  console.log('--- 段 ' + (i + 1) + ' 全文 ---')
  console.log(t)
})

const joined = blocks.join('\n')
const did = joined.match(/"did"\s*:\s*"([^"]*)"/)
const action = joined.match(/"action"\s*:\s*"([^"]*)"/)
const reason = joined.match(/"reason"\s*:\s*"([^"]{0,200})/)
console.log('=== 判定 ===')
console.log('  action = ' + (action ? action[1] : '(没取到)'))
console.log('  did    = ' + (did ? did[1] : '(没取到)'))
console.log('  reason = ' + (reason ? reason[1].replace(/\\"/g, '"') : '(没取到)'))
console.log('  did 存在: ' + (did ? '✅' : '❌'))
console.log('  did 值合法: ' + (did && ['reload', 'reload+refresh', 'restart-queued', 'nothing'].includes(did[1]) ? '✅' : '❌'))

await page.screenshot({ path: OUT + '/web-10-failpath.png' })
console.log('=== 截图已存 ===')
