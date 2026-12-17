// 1.2.6 web 端实测 · 第 3b 轮：查看上一轮发送后的页面文本与所有代码块尾部，确认真实回复。
const OUT = 'C:/Users/Administrator/Documents/deepseek-harness/default-workspace/plugins/dsh-autorestart/docs/measurements/shots/web-126'
const task = await taskSpace('verify dsh-autorestart 1.2.6 web')
const page = task.page('p1')
const info = await page.evaluate(() => {
  const blocks = [...document.querySelectorAll('pre, code')].map((el) => (el.innerText || el.textContent || '').trim()).filter(Boolean)
  const text = document.body.innerText || ''
  return { title: document.title, blockCount: blocks.length, blockLens: blocks.map((b) => b.length), blocksTail: blocks.map((b) => b.slice(0, 120)), textTail: text.slice(-4500) }
})
console.log('title:', info.title)
console.log('blocks:', info.blockCount, JSON.stringify(info.blockLens))
for (const b of info.blocksTail) console.log('BLOCK> ' + b.replace(/\n/g, ' ').slice(0, 110))
console.log('=== text tail ===')
console.log(info.textTail)
try { await page.screenshot({ path: OUT + '/shot-03b-page.png' }); console.log('shot-03b-page.png saved') } catch (e) { console.log('shot fail ' + e.message) }
