// 1.2.6 web 端实测 · 第 3c 轮：把非法档位那次 continuum_apply 的真实返回 JSON 从页面代码块取出来落盘。
const fs = await import('node:fs')
const OUT = 'C:/Users/Administrator/Documents/deepseek-harness/default-workspace/plugins/dsh-autorestart/docs/measurements/shots/web-126'
const task = await taskSpace('verify dsh-autorestart 1.2.6 web')
const page = task.page('p1')
const blocks = await page.evaluate(() => {
  const out = []
  for (const el of document.querySelectorAll('pre, code')) {
    const t = (el.innerText || el.textContent || '').trim()
    if (/^\{[\s\S]*"action"\s*:/.test(t) && t.includes('"did"') && !t.includes('"ok": true')) out.push(t)
  }
  return out
})
console.log('候选 apply JSON 段数:', blocks.length)
const pick = blocks[blocks.length - 1] || ''
fs.writeFileSync(OUT + '/apply-boundary-output.txt', pick, 'utf8')
console.log('--- 原文 ---')
console.log(pick.slice(0, 1400))
console.log('--- 判定 ---')
console.log('did reload: ' + (/"did"\s*:\s*"reload"/.test(pick) ? '✅' : '❌'))
console.log('说明非法档位按 auto: ' + (/不是已知的档位/.test(pick) ? '✅' : '❌'))
console.log('备注回显: ' + (/web 1\.2\.6 边界测试/.test(pick) ? '✅' : '❌'))
console.log('invalid-output 迹象: ' + (/is not a declared property|invalid output/i.test(pick) ? '❌' : '✅ 无'))
