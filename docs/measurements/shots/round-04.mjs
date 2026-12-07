// 第四轮：让被测插件自己动起来（主角原则）。
// 输入框是 contenteditable 的 DIV，不是 textarea —— 用页面内写入 + 点「发送消息」。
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

const wrote = await page.evaluate((text) => {
  const el = document.querySelector('[contenteditable="true"], .uV2eYG_input, div[role="textbox"]')
  if (!el) return { ok: false, why: 'no editable element' }
  el.focus()
  // React 受控输入：要用 execCommand 或原生 setter 才能触发 onChange
  const ok = document.execCommand('insertText', false, text)
  return { ok, len: (el.textContent || '').length, tag: el.tagName, cls: (el.className || '').slice(0, 40) }
}, prompt)
console.log('=== 写入结果: ' + JSON.stringify(wrote) + ' ===')
await page.waitForTimeout(1500)

const before = await page.snapshot()
console.log('=== 写入后输入框快照 ===')
console.log(before.split('\n').filter((l) => /continuum_apply|发送消息/i.test(l)).slice(0, 5).join('\n') || '(没看到写入内容)')

await page.click('button[aria-label="发送消息"]', { label: '发送消息' })
await page.waitForTimeout(55000)

const snap = await page.snapshot()
const lines = snap.split('\n')
console.log('=== SNAPSHOT 行数: ' + lines.length + ' ===')
console.log('=== 命中: 工具返回 / 路由判定 ===')
console.log(lines.filter((l) => /"action"|"reason"|"replaced"|continuum_apply|restart-queued|reloaded|refreshed|dsh-autorestart/i.test(l)).slice(0, 40).join('\n') || '(无命中)')
console.log('=== 命中: 错误 ===')
console.log(lines.filter((l) => /cannot get required service|authentication required|Error|错误|失败|异常/i.test(l)).slice(0, 15).join('\n') || '(无命中)')

await page.screenshot({ path: OUT + '/web-04-apply.png' })
console.log('=== 截图已存 ===')
