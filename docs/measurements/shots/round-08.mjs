// 第八轮：文件已真的改动，再让插件自己判定 —— 验「按磁盘真实包名认插件」这条链路。
// 判据：返回的 replaced / reason 里点名 dsh-autorestart（宿主以 include: 名字加载它，
//       认不出就会漏报 —— 1.2.0 修的正是这条）。
const OUT = 'C:/Users/Administrator/Documents/deepseek-harness/default-workspace/plugins/dsh-autorestart/docs/measurements/shots'
const URL = 'http://127.0.0.1:5601/?token=N3upNfjc1h63o1HkhlpsBghzsmfZxMhrStD9KQ3iBdI'

const task = await taskSpace('verify dsh-autorestart 1.2.0 web')
const page = task.page('p1')
await page.goto(URL)
await page.waitForTimeout(8000)

await page.click('button[aria-label="新建会话"]', { label: '新建会话' })
await page.waitForTimeout(5000)

const prompt = [
  '请只做一件事：调用 continuum_apply 工具。',
  '参数：changes 填 ["config"]，files 填',
  '["/mnt/c/Users/Administrator/Documents/deepseek-harness/default-workspace/plugins/dsh-autorestart/package.json"]。',
  '不要填 mode，不要填 note。',
  '调用完把工具返回的原始 JSON 一字不改贴出来。',
  '重要：只是看路由判定，绝对不要真的执行重启；如果返回 action 是 restart-queued，也不要点任何重启按钮。',
].join('')

await page.evaluate((text) => {
  const el = document.querySelector('[contenteditable="true"], .uV2eYG_input, div[role="textbox"]')
  if (!el) return
  el.focus()
  document.execCommand('insertText', false, text)
}, prompt)
await page.waitForTimeout(1500)
await page.click('button[aria-label="发送消息"]', { label: '发送消息' })
await page.waitForTimeout(60000)

const text = await page.evaluate(() => {
  const out = []
  for (const el of document.querySelectorAll('pre, code')) {
    const t = (el.innerText || el.textContent || '').trim()
    if (t.includes('"action"')) out.push(t)
  }
  return out
})
console.log('=== 取到的 JSON 段数: ' + text.length + ' ===')
text.slice(0, 2).forEach((t, i) => {
  console.log('--- 段 ' + (i + 1) + ' ---')
  console.log(t.slice(0, 2500))
})

await page.screenshot({ path: OUT + '/web-08-changed.png' })
console.log('=== 截图已存 ===')
