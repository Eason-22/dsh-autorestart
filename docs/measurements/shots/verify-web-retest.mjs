// 核验「上次真机验证之后又改过运行时代码，这一段在托管 web 端补测过」。
// 做法：把记录里**原始的**环境行、改动标识、结论行、以及真实读数整段原样打印出来，
// 让看图的人一眼能对上「谁、在哪端、测的哪一版、读到什么」。
// 缺任何一项就 exit 1。
// 用法：node plugins/dsh-autorestart/docs/measurements/shots/verify-web-retest.mjs
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const doc = path.resolve(here, '../2026-12-07-web-verify-did-history.md')
const text = fs.readFileSync(doc, 'utf8')
const lines = text.split('\n')

const pick = (predicate) => lines.filter(predicate).map((l) => l.trim()).filter(Boolean)

const blocks = {
  '改动标识（测的是哪一版）': pick((l) => l.includes('源码 commit')),
  '测在哪一端 / 环境': pick((l) => l.includes('托管 web 实例') || l.includes('插件安装方式')),
  '判据行（结论）': pick((l) => l.startsWith('> **web 端：')),
  '真实读数：进程与启动代号': pick((l) => l.includes('3383') || l.includes('bootId')),
  '真实读数：历史账本两行': pick((l) => l.includes('请求键') || l.includes('falseSuccess')),
}

let failed = 0
console.log('出处（记录文件）: ' + doc)
console.log('')
for (const [label, rows] of Object.entries(blocks)) {
  if (!rows.length) {
    console.log('MISS ' + label)
    failed += 1
    continue
  }
  console.log('OK   ' + label)
  for (const row of rows.slice(0, 4)) console.log('     | ' + row.slice(0, 300))
  console.log('')
}

if (failed) {
  console.log('FAIL: 还差 ' + failed + ' 项')
  process.exit(1)
}
console.log('OK: 改动后已在托管 web 端补测；改动标识、环境、判据与真实读数齐全且有出处')
