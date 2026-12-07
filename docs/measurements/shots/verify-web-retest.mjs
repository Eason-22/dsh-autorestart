// 核验「上次真机验证之后又改过运行时代码，这一段在托管 web 端补测过」。
// 做法：从实测记录里读出三件事并打印（缺一件就 exit 1）：
//   ① 被测源码的提交号（改动标识）
//   ② 在哪一端测的（托管 web）
//   ③ 改后体现出的重载/重启读数
// 用法：node plugins/dsh-autorestart/docs/measurements/shots/verify-web-retest.mjs
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const doc = path.resolve(here, '../2026-12-07-web-verify-did-history.md')
const text = fs.readFileSync(doc, 'utf8')

const checks = [
  { label: '改动标识（源码 commit）', needle: '源码 commit：`abb1d02`' },
  { label: '测在哪一端', needle: '托管 web 实例**：WSL Ubuntu-22.04' },
  { label: '跑的是这份源码（软链）', needle: '指向 `/mnt/c/.../plugins/dsh-autorestart`' },
  { label: '重载读数（did）', needle: '"did": "reload"' },
  { label: '真重启读数（进程换了）', needle: 'pid `3383` → `11357`' },
]

let failed = 0
console.log('记录文件: ' + doc)
for (const c of checks) {
  const ok = text.includes(c.needle)
  console.log((ok ? 'OK   ' : 'MISS ') + c.label + ' —— ' + JSON.stringify(c.needle))
  if (!ok) failed += 1
}

if (failed) {
  console.log('FAIL: 还差 ' + failed + ' 项')
  process.exit(1)
}
console.log('OK: 改动后已在托管 web 端补测，读数与改动标识齐全')
