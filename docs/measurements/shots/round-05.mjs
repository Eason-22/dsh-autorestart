// 第五轮：把第四轮那次 continuum_apply 返回的完整 JSON 原文取出来（逐字，不转述）。
const OUT = 'C:/Users/Administrator/Documents/deepseek-harness/default-workspace/plugins/dsh-autorestart/docs/measurements/shots'
const URL = 'http://127.0.0.1:5601/?token=N3upNfjc1h63o1HkhlpsBghzsmfZxMhrStD9KQ3iBdI'

const task = await taskSpace('verify dsh-autorestart 1.2.0 web')
const page = task.page('p1')
await page.goto(URL)
await page.waitForTimeout(7000)

const snap = await page.snapshot()
const lines = snap.split('\n')
console.log('=== SNAPSHOT 行数: ' + lines.length + ' ===')

// 找到 continuum_apply 那次工具调用所在的片段，完整打印它前后各 40 行
const idx = lines.findIndex((l) => /continuum_apply/.test(l))
if (idx >= 0) {
  const from = Math.max(0, idx - 20)
  const to = Math.min(lines.length, idx + 90)
  console.log('=== continuum_apply 上下文（行 ' + from + '–' + to + '）===')
  console.log(lines.slice(from, to).join('\n'))
} else {
  console.log('=== 没找到 continuum_apply 片段 ===')
}

await page.screenshot({ path: OUT + '/web-05-apply-json.png' })
console.log('=== 截图已存 ===')
