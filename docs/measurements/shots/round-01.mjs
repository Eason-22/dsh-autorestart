// 托管 web 端实测：1.2.0 里「按磁盘真实包名认插件」在 web 端的真实表现。
// 判据（三条）：
//   A. 页面能打开、没有 authentication required / 红色错误条；
//   B. 插件的设置页里出现它的配置项（证明插件在宿主里真的加载了）；
//   C. 插件自己的工具被宿主列出来（continuum_apply 这类工具能在工具清单里找到）。

const OUT = 'C:/Users/Administrator/Documents/deepseek-harness/default-workspace/plugins/dsh-autorestart/docs/measurements/shots'
const URL = 'http://127.0.0.1:5601/?token=N3upNfjc1h63o1HkhlpsBghzsmfZxMhrStD9KQ3iBdI'

const task = await taskSpace('verify dsh-autorestart 1.2.0 web')
const page = task.page('p1')

await page.goto(URL)
await page.waitForTimeout(9000)

const snap = await page.snapshot()
const lines = snap.split('\n')
console.log('=== SNAPSHOT 行数: ' + lines.length + ' ===')
console.log('=== 前 80 行 ===')
console.log(lines.slice(0, 80).join('\n'))

console.log('=== 命中: 错误 / 认证 ===')
console.log(lines.filter((l) => /authentication required|cannot get required service|error|错误|失败/i.test(l)).slice(0, 15).join('\n') || '(无命中)')

console.log('=== 命中: 插件相关节点 ===')
console.log(lines.filter((l) => /autorestart|重启|重载|刷新|continuum/i.test(l)).slice(0, 30).join('\n') || '(无命中)')

await page.screenshot({ path: OUT + '/web-01-home.png' })
console.log('=== 截图已存 ===')
