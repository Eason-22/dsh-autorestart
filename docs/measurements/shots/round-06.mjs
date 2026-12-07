// 第六轮：从 DOM 里把 continuum_apply 返回的那段 JSON 原文整段取出来（逐字）。
const OUT = 'C:/Users/Administrator/Documents/deepseek-harness/default-workspace/plugins/dsh-autorestart/docs/measurements/shots'
const URL = 'http://127.0.0.1:5601/?token=N3upNfjc1h63o1HkhlpsBghzsmfZxMhrStD9KQ3iBdI'

const task = await taskSpace('verify dsh-autorestart 1.2.0 web')
const page = task.page('p1')
await page.goto(URL)
await page.waitForTimeout(7000)

const text = await page.evaluate(() => {
  const out = []
  // 代码块通常在 pre/code 里；也可能被拆成多个 span
  for (const el of document.querySelectorAll('pre, code')) {
    const t = (el.innerText || el.textContent || '').trim()
    if (t.includes('"action"') || t.includes('replaced') || t.includes('reloaded')) out.push(t)
  }
  if (out.length === 0) {
    // 退一步：整页文本里找 JSON 段
    const all = document.body.innerText || ''
    const i = all.indexOf('"action"')
    if (i >= 0) out.push(all.slice(Math.max(0, i - 200), i + 1500))
  }
  return out
})

console.log('=== 取到的 JSON 段数: ' + text.length + ' ===')
text.forEach((t, i) => {
  console.log('--- 段 ' + (i + 1) + ' ---')
  console.log(t.slice(0, 2000))
})

await page.screenshot({ path: OUT + '/web-06-json.png' })
console.log('=== 截图已存 ===')
