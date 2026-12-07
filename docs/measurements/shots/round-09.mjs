// 第九轮（2026-12-07 23:xx）：验今天这批改动在托管 web 端是否真的生效。
// 验三件：
//   A. `continuum_apply` 的返回里有没有 `did`（今天新加的字段），值必须是四种之一
//   B. `continuum_status` 报的「重启入口工具名」是不是 `continuum_apply`（旧名 continuum_restart 已不存在）
//   C. 页面没坏：没有 authentication required / cannot get required service
// 主角原则：两件都由宿主调插件自己的工具，不是我手敲命令、也不是改文件伪造。
const OUT = 'C:/Users/Administrator/Documents/deepseek-harness/default-workspace/plugins/dsh-autorestart/docs/measurements/shots'
const URL = 'http://127.0.0.1:5601/?token=mE8wfH2LzqoKRnNwnQuf6dhtx7reccGUuhsUqT3gccc'

const task = await taskSpace('verify dsh-autorestart did-field web')
const page = task.page('p1')
await page.goto(URL)
await page.waitForTimeout(9000)

// --- C：页面没坏（先取一次全文，命中的错误文案直接打印）---
const bad = await page.evaluate(() => {
  const body = document.body.innerText || ''
  const hits = []
  for (const s of ['authentication required', 'cannot get required service', 'is not a declared property']) {
    if (body.includes(s)) hits.push(s)
  }
  return hits
})
console.log('=== C 页面错误文案命中: ' + (bad.length ? bad.join(' | ') : '无') + ' ===')
await page.screenshot({ path: OUT + '/web-09-home.png' })

// --- 新建会话 ---
await page.click('button[aria-label="新建会话"]', { label: '新建会话' })
await page.waitForTimeout(5000)

// --- A：让宿主调 continuum_apply，并把返回原文贴出来 ---
const prompt = [
  '请只做两件事，按顺序。',
  '第一件：调用 continuum_apply 工具，changes 填 ["config"]，',
  'files 填 ["/mnt/c/Users/Administrator/Documents/deepseek-harness/default-workspace/plugins/dsh-autorestart/package.json"]，',
  '不要填 mode、不要填 note。',
  '第二件：调用 continuum_status 工具。',
  '两件都完成后，把两个工具返回的原始 JSON 各自一字不改贴出来，用 ``` 包起来。',
  '重要：只看判定结果，绝对不要真的执行重启；如果某个返回里 action 是 restart-queued，也不要点任何重启按钮，不要调任何别的工具。',
].join('\n')

await page.evaluate((text) => {
  const el = document.querySelector('[contenteditable="true"], div[role="textbox"]')
  if (!el) return
  el.focus()
  document.execCommand('insertText', false, text)
}, prompt)
await page.waitForTimeout(1500)
await page.click('button[aria-label="发送消息"]', { label: '发送消息' })
await page.waitForTimeout(95000)

const blocks = await page.evaluate(() => {
  const out = []
  for (const el of document.querySelectorAll('pre, code')) {
    const t = (el.innerText || el.textContent || '').trim()
    if (t.includes('"action"') || t.includes('"restartNowTool"')) out.push(t)
  }
  return out
})
console.log('=== 取到 JSON 段数: ' + blocks.length + ' ===')
blocks.slice(0, 3).forEach((t, i) => {
  console.log('--- 段 ' + (i + 1) + ' ---')
  console.log(t.slice(0, 3000))
})

// --- A 的判定：did 字段 ---
const ALLOWED = ['reload', 'reload+refresh', 'restart-queued', 'nothing']
const joined = blocks.join('\n')
const didMatch = joined.match(/"did"\s*:\s*"([^"]*)"/)
if (!didMatch) {
  console.log('=== A 判定: ❌ 返回里没有 did 字段 ===')
} else {
  const ok = ALLOWED.includes(didMatch[1])
  console.log('=== A 判定: ' + (ok ? '✅' : '❌') + ' did="' + didMatch[1] + '"（合法值: ' + ALLOWED.join(' / ') + '） ===')
}

// --- B 的判定：重启入口工具名 ---
const toolMatch = joined.match(/"restartNowTool"\s*:\s*"([^"]*)"/)
console.log('=== B 判定: ' + (toolMatch
  ? (toolMatch[1] === 'continuum_apply' ? '✅' : '❌') + ' restartNowTool="' + toolMatch[1] + '"'
  : '❌ 没取到 restartNowTool') + ' ===')

await page.screenshot({ path: OUT + '/web-09-result.png' })
console.log('=== 截图已存 ===')
