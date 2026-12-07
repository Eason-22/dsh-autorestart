// 第二轮：让被测插件自己动起来（主角原则）。
// 触发：在托管实例的会话里让宿主调用 dsh-autorestart 自己的 continuum_apply 工具，
//       传一个「本插件自己被改动」的文件路径 —— 这正是 1.2.0 改的「按磁盘真实包名认插件」那条链路。
// 痕迹：插件自己返回的 JSON（action / reason / replaced 里是否点名 dsh-autorestart）。
// 结果：宿主侧可观测的路由判定。

const OUT = 'C:/Users/Administrator/Documents/deepseek-harness/default-workspace/plugins/dsh-autorestart/docs/measurements/shots'
const URL = 'http://127.0.0.1:5601/?token=N3upNfjc1h63o1HkhlpsBghzsmfZxMhrStD9KQ3iBdI'

const task = await taskSpace('verify dsh-autorestart 1.2.0 web')
const page = task.page('p1')
await page.goto(URL)
await page.waitForTimeout(8000)

// 新建会话，避免动到别人正在跑的那条
const snap0 = await page.snapshot()
const newBtn = snap0.split('\n').find((l) => l.includes('新建会话'))
console.log('=== 新建会话按钮: ' + (newBtn || '(没找到)') + ' ===')
if (newBtn) {
  const ref = newBtn.match(/ref=(\d+)/)?.[1]
  if (ref) await page.click({ ref: Number(ref) })
  await page.waitForTimeout(4000)
}

// 在输入框里下指令：只调用工具、只贴原文、不执行重启
const prompt = [
  '请只做一件事：调用 continuum_apply 工具。',
  '参数：changes 填 ["config"]，files 填',
  '["/mnt/c/Users/Administrator/Documents/deepseek-harness/default-workspace/plugins/dsh-autorestart/package.json"]。',
  '不要填 mode，不要填 note。',
  '调用完把工具返回的原始 JSON 一字不改贴出来。',
  '重要：只是看路由判定，**绝对不要真的执行重启**；如果返回 action 是 restart-queued，也不要去点任何重启按钮。',
].join('')

await page.fill('textarea', prompt).catch(async () => { await page.keyboard?.type?.(prompt) })
await page.waitForTimeout(1000)
await page.keyboard?.press?.('Enter')
await page.waitForTimeout(45000)

const snap = await page.snapshot()
const lines = snap.split('\n')
console.log('=== SNAPSHOT 行数: ' + lines.length + ' ===')
console.log('=== 命中: continuum_apply 返回的 JSON ===')
console.log(lines.filter((l) => /action|reason|replaced|reload|restart|dsh-autorestart/i.test(l)).slice(0, 40).join('\n') || '(无命中)')
console.log('=== 命中: 错误 ===')
console.log(lines.filter((l) => /cannot get required service|authentication required|Error|错误|失败|异常/i.test(l)).slice(0, 15).join('\n') || '(无命中)')

await page.screenshot({ path: OUT + '/web-02-apply.png' })
console.log('=== 截图已存 ===')
