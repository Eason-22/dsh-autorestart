// 第十一轮（2026-12-07 23:2x）：让插件**真的**重启一次托管实例。
// 发版流程的实测矩阵要求（托管 web 那一行）：插件真的触发了一次重启、进程真的重启了。
// 主角原则：由宿主调插件自己的 continuum_apply（mode: "restart"），不是我手敲 restart-web.sh。
// 重启会把这个页面带走，所以本脚本只负责「发起」，事后另跑一轮验页面回来 + 读历史文件。
const OUT = 'C:/Users/Administrator/Documents/deepseek-harness/default-workspace/plugins/dsh-autorestart/docs/measurements/shots'
const URL = 'http://127.0.0.1:5601/?token=mE8wfH2LzqoKRnNwnQuf6dhtx7reccGUuhsUqT3gccc'

const task = await taskSpace('verify dsh-autorestart real-restart web')
const page = task.page('p1')
await page.goto(URL)
await page.waitForTimeout(9000)

await page.click('button[aria-label="新建会话"]', { label: '新建会话' })
await page.waitForTimeout(5000)

const prompt = [
  '请只调用一次 continuum_apply 工具，参数照抄：',
  'mode 填 "restart"；',
  'changes 填 ["host-code"]；',
  'note 填 "发版前 web 端实测：验插件真的能重启托管实例"。',
  '调用完把工具返回的原始 JSON 一字不改贴出来，用 ``` 包起来。',
  '这次**就是要真重启**，不需要你阻止它。',
].join('\n')

await page.evaluate((text) => {
  const el = document.querySelector('[contenteditable="true"], div[role="textbox"]')
  if (!el) return
  el.focus()
  document.execCommand('insertText', false, text)
}, prompt)
await page.waitForTimeout(1500)
await page.click('button[aria-label="发送消息"]', { label: '发送消息' })

// 等它把「已排队」的返回贴出来，然后实例会在空闲后重启
await page.waitForTimeout(45000)
const blocks = await page.evaluate(() => {
  const out = []
  for (const el of document.querySelectorAll('pre, code')) {
    const t = (el.innerText || el.textContent || '').trim()
    if (t.includes('"action"')) out.push(t)
  }
  return out
})
console.log('=== 发起重启时插件返回的原文 ===')
blocks.slice(0, 1).forEach((t) => console.log(t))
await page.screenshot({ path: OUT + '/web-11-restart-queued.png' })
console.log('=== 已发起；接下来由外部脚本读新 pid 与新历史 ===')
