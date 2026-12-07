// 第十二轮（2026-12-07 23:3x）：重启之后，页面能不能正常用 + 收尾关掉我开的浏览器空间。
// 判据（发版流程实测矩阵：web 页面重新可用）：
//   ① 用重启后的**新 token**能打开（旧 token 应该失效）
//   ② 页面没有 authentication required / cannot get required service / 红色错误
//   ③ 能新建会话（说明宿主真的在正常服务，不是只回了个 200 的壳）
const OUT = 'C:/Users/Administrator/Documents/deepseek-harness/default-workspace/plugins/dsh-autorestart/docs/measurements/shots'
const OLD = 'http://127.0.0.1:5601/?token=mE8wfH2LzqoKRnNwnQuf6dhtx7reccGUuhsUqT3gccc'
const NEW = 'http://127.0.0.1:5601/?token=Wpguh4BRlPQ4V4pIPVMQOmlkMPMi4JvvucBf_3lyZ9M'

const task = await taskSpace('verify dsh-autorestart after-restart web')
const page = task.page('p1')

// ① 旧 token 应该已经失效
await page.goto(OLD)
await page.waitForTimeout(6000)
const oldBody = await page.evaluate(() => (document.body.innerText || '').slice(0, 300))
console.log('=== ① 旧 token 打开后的页面开头 ===')
console.log(oldBody.replace(/\s+/g, ' ').slice(0, 200))
console.log('  旧 token 失效判定: ' + (/authentication required|unauthor|登录|token/i.test(oldBody) ? '✅ 已失效' : '⚠️ 看起来还能用（需人看）'))

// ②③ 新 token 打开 + 新建会话
await page.goto(NEW)
await page.waitForTimeout(9000)
const bad = await page.evaluate(() => {
  const body = document.body.innerText || ''
  const hits = []
  for (const s of ['authentication required', 'cannot get required service', 'is not a declared property']) {
    if (body.includes(s)) hits.push(s)
  }
  return hits
})
console.log('=== ② 新 token 页面错误文案: ' + (bad.length ? bad.join(' | ') : '无') + ' ===')
await page.screenshot({ path: OUT + '/web-12-after-restart.png' })

await page.click('button[aria-label="新建会话"]', { label: '新建会话' })
await page.waitForTimeout(6000)
const canCompose = await page.evaluate(() => !!document.querySelector('[contenteditable="true"], div[role="textbox"]'))
console.log('=== ③ 重启后能新建会话并拿到输入框: ' + (canCompose ? '✅' : '❌') + ' ===')
await page.screenshot({ path: OUT + '/web-12-new-session.png' })

// --- 收尾：只关我自己开的这几个空间，别人的/用户的一个不碰 ---
const spaces = await listTaskSpaces()
const mine = spaces.filter((x) => /verify dsh-autorestart/i.test(String(x.name)))
console.log('=== 我开的空间: ' + mine.length + ' 个 ===')
for (const s of mine) {
  const t = await taskSpace(s.id)
  console.log('  关闭 ' + s.name + ': ' + JSON.stringify(await t.finish({ keep: [] })))
}
const left = await listTaskSpaces()
console.log('=== 剩余空间（应只剩不是我的）===')
console.log(left.map((s) => s.id + ':' + s.name).join('\n') || '(空)')
