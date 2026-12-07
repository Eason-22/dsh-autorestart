/**
 * 仓库写入守卫：测试不许把临时目录写进真实仓库（2026-12-07）。
 *
 * 这道守卫防的是什么：
 *
 *   救援台（rescue）的快捷方式包装脚本是**按机器生成**的：装插件时，
 *   `tools/rescue/install-shortcut.mjs` 在启动器旁边写一个
 *   `launch-rescue-<profile 名>.bat`，里面把本机的 profile 目录**原样写死**。
 *   那个目录按 profile 名生成，profile 叫什么它就叫什么。
 *
 *   当这份代码被**测试**驱动而不是被**装插件**驱动时，写出来的就是一个
 *   一次性的沙箱路径 —— 典型的是测试用的临时目录：
 *
 *     call "%~dp0launch-rescue.bat" --profile-dir "C:\...\Temp\dsh-ar-market-iso-XXXXXX\profile"
 *
 *   这个文件有两个问题：
 *     1. 它写的是**这台机器**的路径，对别人是错的；
 *     2. 它指向的目录**马上就要消失**（测试跑完就没了），留下一个坏快捷方式。
 *
 *   以前它就是这么溜进版本库的：1.1.1 那次提交把
 *   `tools/rescue/launch-rescue-desktop.bat`（写着本机真实 profile 路径）
 *   带进了 git。后来根因被修掉了（测试不再往仓库写包装脚本），
 *   但**机制**没有上：没有任何一道东西会拦住「下一次又写进来」。
 *   这道守卫就是那个机制。
 *
 *   守卫的判据是**内容里出现临时目录的特征**，不是文件名：
 *   `os.tmpdir()` 的路径、`AppData\Local\Temp`、`\Temp\`、`dsh-ar-market-iso-`。
 *   命中就红，并且点名是哪个文件、哪一行。
 *
 *   守卫**只认包装脚本的命名规则** `launch-rescue-<profile 名>.bat`：
 *   真正的启动器 `launch-rescue.bat` 不在这个范围里 —— 它是仓库的一部分，
 *   不带 profile 路径，也不该被这道守卫盯着。
 *
 * 这道守卫**不做什么**：
 *   - 不删任何文件：它只报告，谁该删由人决定；
 *   - 不看 `git ls-files`：磁盘上留着、版本库里没有的文件同样是问题
 *     （那正是「拿掉但本机还要用」的那种）；
 *   - 不判断一个**真实** profile 路径该不该在仓库里：那不是临时目录，
 *     那是「按机器生成」的问题，由 .gitignore 和 `git rm --cached` 管。
 *
 * 第二条用例是**阳性对照**：它自己造一个带临时路径的包装脚本，
 * 证明这道守卫真的能抓住（不是永远绿的摆设），同时证明它不误伤
 * 同名的真启动器。
 *
 * ESM only, Node builtins only.
 */

// Every temporary directory this file creates is removed when the run ends.
import './_tmp-guard.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const RESCUE_DIR = path.join(REPO_ROOT, 'tools', 'rescue')

/**
 * 只认**包装脚本**：`launch-rescue-<profile 名>.bat`。
 *
 * 真的启动器 `launch-rescue.bat` 不匹配（`launch-rescue-` 后面至少要有一个字符），
 * 它是仓库的一部分，不带 profile 路径，不该被这道守卫盯着。
 */
const WRAPPER_PATTERN = /^launch-rescue-.+\.bat$/i

/** 把 Windows 的反斜杠和大小写差异抹平，免得同一条路径有两种写法就漏掉了。 */
function normalize(text) {
  return String(text).toLowerCase().split('\\').join('/')
}

/**
 * 临时目录的特征 —— 内容里出现任何一条，就说明这个文件写的是一次性的沙箱路径。
 *
 * @returns {Array<[string, string]>} [人话标签, 归一化后的特征]
 */
function tempMarkers() {
  const markers = [
    ['AppData\\Local\\Temp', normalize('AppData\\Local\\Temp')],
    ['\\Temp\\', normalize('\\Temp\\')],
    ['dsh-ar-market-iso-', 'dsh-ar-market-iso-'],
  ]
  const tmp = os.tmpdir()
  if (typeof tmp === 'string' && tmp !== '') {
    markers.unshift([`os.tmpdir() = ${tmp}`, normalize(tmp)])
  }
  return markers
}

/**
 * 扫一个目录，找出所有「包装脚本 + 内容指向临时目录」的组合。
 *
 * @param {string} dir 要扫的目录
 * @param {string} dirLabel 报告里用来显示这个目录的名字
 * @returns {Array<{ file: string, line: number, markers: string[], text: string }>}
 */
function scanTempProfileViolations(dir, dirLabel) {
  const violations = []
  let entries = []
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return violations
  }
  const markers = tempMarkers()
  for (const entry of entries) {
    if (!entry.isFile()) continue
    if (!WRAPPER_PATTERN.test(entry.name)) continue
    const file = path.join(dir, entry.name)
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/)
    lines.forEach((line, index) => {
      const haystack = normalize(line)
      const hit = markers
        .filter(([, needle]) => needle !== '' && haystack.includes(needle))
        .map(([label]) => label)
      if (hit.length > 0) {
        violations.push({
          file: `${dirLabel}/${entry.name}`,
          line: index + 1,
          markers: hit,
          text: line.trim(),
        })
      }
    })
  }
  return violations
}

test('the repository has NO rescue wrapper pointing at a temporary directory', () => {
  assert.ok(
    fs.existsSync(RESCUE_DIR),
    `tools/rescue/ 不存在（${RESCUE_DIR}）—— 仓库结构变了，这道守卫没东西可守`,
  )

  const violations = scanTempProfileViolations(RESCUE_DIR, 'tools/rescue')
  const detail = violations
    .map((v) => `  ${v.file}:${v.line}  命中「${v.markers.join('」「')}」 → ${v.text}`)
    .join('\n')

  assert.equal(
    violations.length,
    0,
    '仓库里出现了指向临时目录的救援台包装脚本。\n' +
      '这些文件是测试跑出来的产物（profile 指向一次性的沙箱目录，跑完就没了），\n' +
      '既不该留在仓库里，也不该进版本库：\n' +
      `${detail}\n` +
      '处理办法：删掉这些文件；根因是测试把自己的输出写进了仓库，\n' +
      '正解是让测试写进系统临时目录。',
  )
})

test('the guard really catches a planted temporary wrapper (it is not a decoration)', () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ar-repo-guard-'))
  const plantedProfile = path.join(os.tmpdir(), 'dsh-ar-market-iso-XXXXXX', 'profile')
  const body = [
    '@echo off',
    `call "%~dp0launch-rescue.bat" --profile-dir "${plantedProfile}"`,
    'exit /b %ERRORLEVEL%',
    '',
  ].join('\n')

  // 一个按命名规则来的包装脚本 —— 这才是守卫该抓的。
  fs.writeFileSync(path.join(sandbox, 'launch-rescue-planted.bat'), body, 'utf8')
  // 真正的启动器，同名规则之外 —— 守卫不该抓它。
  fs.writeFileSync(path.join(sandbox, 'launch-rescue.bat'), body, 'utf8')

  const violations = scanTempProfileViolations(sandbox, 'sandbox')
  assert.equal(
    violations.length,
    1,
    `守卫应该只抓到那一个包装脚本，实际抓到：${JSON.stringify(violations, null, 2)}`,
  )
  assert.equal(violations[0].file, 'sandbox/launch-rescue-planted.bat')
  assert.equal(violations[0].line, 2, '必须点名是哪一行')
  assert.ok(
    violations[0].markers.includes('dsh-ar-market-iso-'),
    `应该点名命中的特征，实际：${JSON.stringify(violations[0].markers)}`,
  )
})
