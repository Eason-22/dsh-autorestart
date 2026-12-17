// 1.2.6 web 端实测 · 第 1 轮：打开托管 web 实例、看首屏与可用入口、截图。
const OUT = 'C:/Users/Administrator/Documents/deepseek-harness/default-workspace/plugins/dsh-autorestart/docs/measurements/shots/web-126'
const URL = 'http://127.0.0.1:5601/?token=REDACTED-EXPIRED'

const task = await taskSpace('verify dsh-autorestart 1.2.6 web')
const page = task.page('p1')
await page.goto(URL)
await page.waitForTimeout(9000)

const snap = await page.snapshot()
const text = typeof snap === 'string' ? snap : JSON.stringify(snap, null, 2)
console.log('=== snapshot length: ' + text.length + ' ===')
console.log(text.split('\n').slice(0, 90).join('\n'))

try {
  await page.screenshot({ path: OUT + '/shot-01-opened.png' })
  console.log('截图: ' + OUT + '/shot-01-opened.png')
} catch (e) {
  console.log('截图失败: ' + e.message)
}

try {
  const info = await page.evaluate(() => ({
    title: document.title,
    url: location.href.replace(/token=[^&]+/, 'token=***'),
    buttons: [...document.querySelectorAll('button')].map((b) => b.getAttribute('aria-label') || b.textContent.trim()).filter(Boolean).slice(0, 30),
    hasError: /cannot get required service|Something went wrong|authentication required/i.test(document.body.innerText || ''),
  }))
  console.log('=== page info ===')
  console.log(JSON.stringify(info, null, 2))
} catch (e) {
  console.log('page info 失败: ' + e.message)
}

const bad = ['cannot get required service', 'Something went wrong', 'authentication required']
for (const s of bad) console.log((text.includes(s) ? '❌' : '✅') + ' 不应出现: ' + s)
console.log('=== 首屏判据: ' + (text.length > 500 && !bad.some((s) => text.includes(s)) ? 'PASS' : 'FAIL') + ' ===')
