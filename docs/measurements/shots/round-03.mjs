// 第三轮：让被测插件自己动起来（主角原则）。
// 触发：在托管实例的会话里让宿主调用 dsh-autorestart 自己的 continuum_apply 工具，
//       files 指向本插件自己的 package.json —— 正是 1.2.0 改的「按磁盘真实包名认插件」那条链路。
// 痕迹：插件自己返回的 JSON（action / reason / replaced 里是否点名 dsh-autorestart）。
// 结果：宿主侧可观测的路由判定。
// 纪律：只调工具看判定，绝不真的执行重启。

const OUT = 'C:/Users/Administrator/Documents/deepseek-harness/default-workspace/plugins/dsh-autorestart/docs/measurements/shots'
const URL = 'http://127.0.0.1:5601/?token=N3upNfjc1h63o1HkhlpsBghzsmfZxMhrStD9KQ3iBdI'

const task = await taskSpace('verify dsh-autorestart 1.2.0 web')
const page = task.page('p1')
await page.goto(URL)
await page.waitForTimeout(8000)

// 新建会话，不动别人正在跑的那条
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

// 找到输入框：先 snapshot 看有没有可用的选择器
const s0 = await page.snapshot()
const boxLine = s0.split('\n').filter((l) => /textbox|textarea|输入|发送/i.test(l)).slice(0, 8)
console.log('=== 输入框候选 ===')
console.log(boxLine.join('\n') || '(无命中)')

await page.fill('textarea', prompt, { label: '填写指令' }).catch(async (e) => {
  console.log('textarea 填不进去: ' + e.message)
  const ta = await page.evaluate(() => {
    const el = document.querySelector('textarea, [contenteditable="true"], input[type="text"]')
    return el ? (el.tagName + '|' + (el.getAttribute('aria-label') || '') + '|' + (el.className || '').slice(0, 60)) : null
  })
  console.log('页面里找到的输入元素: ' + JSON.stringify(ta))
})
await page.waitForTimeout(1500)
await page.press('textarea', 'Enter', { label: '发送' }).catch(async () => {
  console.log('Enter 发送失败，改用页面内提交')
  await page.evaluate(() => {
    const el = document.querySelector('textarea')
    if (!el) return
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }))
  })
})

await page.waitForTimeout(50000)

const snap = await page.snapshot()
const lines = snap.split('\n')
console.log('=== SNAPSHOT 行数: ' + lines.length + ' ===')
console.log('=== 命中: 工具返回 / 路由判定 ===')
console.log(lines.filter((l) => /"action"|"reason"|"replaced"|continuum_apply|restart-queued|reloaded|refreshed/i.test(l)).slice(0, 40).join('\n') || '(无命中)')
console.log('=== 命中: 错误 ===')
console.log(lines.filter((l) => /cannot get required service|authentication required|Error|错误|失败|异常/i.test(l)).slice(0, 15).join('\n') || '(无命中)')

await page.screenshot({ path: OUT + '/web-03-apply.png' })
console.log('=== 截图已存 ===')
