/**
 * 「DSH 每次启动有没有正常走完」的记录（task T1）。
 *
 * WHY THIS FILE EXISTS: 崩溃归因需要知道「上一次启动到底走完了没有」。
 * 现在能拿到的信号只有两条：进程没了（可能是崩溃，也可能是用户自己关的），
 * 以及启动日志里的报错。两条都不够——我们需要一条**由 DSH 自己写下**的事实：
 * 启动时写下 'starting'，启动真的走完了（过了 STARTUP_OK_DELAY_MS）再改成 'ok'。
 * 下一次启动读到的还是 'starting'，那就是上一次没走完。
 *
 * WHY IT MAY NOT DEPEND ON DSH: 这个文件将来要被「DSH 根本没跑起来」时的局外页面
 * 直接加载——那种情况下宿主插件自己都没起来，import 任何 @deepseek/* 都会一起完蛋。
 * 所以这里**只 import node 内置模块**，一条 DSH 依赖都不许有。
 *
 * THE WRITES ARE ATOMIC: 先写临时文件再 rename（跟 lib/restart-verdict.js 的
 * writeRestartVerdict 同一个写法）。半截的记录一旦被读出来，「上次崩了」这个
 * 结论就会是假的——假的崩溃比没有崩溃更坏，它会让人白回滚一次好配置。
 *
 * READS NEVER THROW: 读不到就是读不到（null / crashed:false），不是异常。
 * 启动流程最脆弱的时候（正在起不来），恰恰是最不该再抛一个异常的时候。
 */

import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'

/** 启动状态文件的名字（放在 stateDir 里，和 checkpoint、backups 做邻居）。 */
export const BOOT_STATE_FILE = 'boot-state.json'

/**
 * 启动后多久算「正常完成」（毫秒）。
 * 超过这个窗口还没写 'ok'，就说明这一次启动没走完（要么崩了，要么卡住了）。
 */
export const STARTUP_OK_DELAY_MS = 30_000

/** 记录里的两种状态：'starting' = 起来了但还没走完，'ok' = 走完了。 */
export const BOOT_STATES = Object.freeze({
  STARTING: 'starting',
  OK: 'ok',
})

/**
 * 启动失败的分类——**唯一真相**。
 * 归类时只在这个集合里取值；陌生值一律丢弃成 'unknown'：
 * 分类不出来就说「不知道」，绝不猜一个看起来像的。猜出来的分类会让回滚
 * 往错的方向走，比没有分类更糟。
 */
export const STARTUP_CLASSIFICATIONS = Object.freeze([
  'session-log-corrupt',
  'bundle-parse-failed',
  'patch-tree-conflict',
  'unknown',
])

/**
 * 每条规则的顺序就是优先级：先命中先算。
 * 每条规则里的正则都必须**足够具体**——宁可漏判成 'unknown'，也不要把
 * 一个 bundle 加载失败说成「会话日志坏了」，那会把人引到错误的文件上。
 */
const CLASSIFICATION_RULES = Object.freeze([
  {
    value: 'session-log-corrupt',
    patterns: [
      // 「session log corrupt」：会话 + 日志 + 损坏，三者都要在
      /\bsessions?\b[^\n]{0,40}\b(?:logs?|history|transcript|records?|jsonl|files?)\b[^\n]{0,40}(?:corrupt|invalid|malformed|unreadable|truncat)/i,
      /会话[^\n]{0,40}(?:日志|历史|记录|文件)[^\n]{0,40}(?:损坏|无效|无法解析|不合法)/i,
      // 反过来的语序：「corrupt session log」
      /(?:corrupt|invalid|malformed|unreadable)[^\n]{0,40}\bsessions?\b[^\n]{0,40}\b(?:logs?|history|transcript|records?|jsonl|files?)\b/i,
      /(?:损坏|无效|无法解析)[^\n]{0,40}会话[^\n]{0,40}(?:日志|历史|记录|文件)/i,
      // 「failed to parse session log」：失败 + 解析 + 会话日志
      /(?:failed|unable|cannot|error)\b[^\n]{0,24}\b(?:parse|read|load|decode)\b[^\n]{0,40}\bsessions?\b[^\n]{0,24}\b(?:logs?|history|transcript|records?|jsonl|files?)\b/i,
      /(?:失败|无法|错误)[^\n]{0,24}(?:解析|读取|加载)[^\n]{0,40}会话[^\n]{0,24}(?:日志|历史|记录|文件)/i,
    ],
  },
  {
    value: 'patch-tree-conflict',
    patterns: [
      /\bpatch(?:es|ed|ing)?\b[^\n]{0,60}\bconflict/i,
      /\bconflict[^\n]{0,60}\bpatch/i,
      /(?:already exists|eexist|not empty)\b[^\n]{0,60}\bpatch/i,
      /\bpatch[^\n]{0,60}(?:already exists|eexist|not empty)\b/i,
      /(?:已存在|冲突)[^\n]{0,60}patch/i,
      /patch[^\n]{0,60}(?:已存在|冲突)/i,
    ],
  },
  {
    value: 'bundle-parse-failed',
    patterns: [
      // 「failed to load bundle」：失败 + 加载 + bundle
      /(?:failed|unable|cannot|error)\b[^\n]{0,24}\b(?:parse|load|resolve|read)\b[^\n]{0,40}\b(?:bundle|composition)\b/i,
      /(?:失败|无法|错误)[^\n]{0,24}(?:解析|加载|读取)[^\n]{0,40}(?:bundle|插件包|组合)/i,
      // 「bundle parse failed」：bundle + 解析 + 失败
      /\b(?:bundle|composition)\b[^\n]{0,40}\b(?:parse|load|resolve|read)\b[^\n]{0,40}(?:fail|error|cannot|unable|invalid|unexpected)/i,
      /\b(?:bundle|composition)\b[^\n]{0,60}(?:syntaxerror|unexpected token|unexpected end of json|invalid json)/i,
    ],
  },
])

/** 只有「普通对象」才算一份记录：数组、字符串、数字都不是。 */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 把调用方给的目录收拾成一个能用的字符串（空串 = 没有目录）。 */
function stateDirOf(stateDir) {
  return typeof stateDir === 'string' ? stateDir.trim() : ''
}

/** 时间戳转成人能看懂的 ISO 串；不给就用空串（摘要里就不带时间）。 */
function formatTime(value) {
  if (!Number.isFinite(value)) return ''
  try {
    return new Date(value).toISOString()
  } catch {
    return ''
  }
}

/**
 * 原子地写一份启动记录：先写临时文件，再 rename 过去。
 * rename 在同一个目录里是原子的，所以读者要么看到旧记录，要么看到新记录，
 * 永远看不到半截的 JSON。
 *
 * @param {string} stateDir 状态目录
 * @param {object} record 要写的记录
 * @returns {{ ok: boolean, path: string, error: string|null }}
 */
function writeBootRecord(stateDir, record) {
  const dir = stateDirOf(stateDir)
  if (dir === '') return { ok: false, path: '', error: 'writeBootState requires stateDir' }
  const target = path.join(dir, BOOT_STATE_FILE)
  let temporary = ''
  try {
    fs.mkdirSync(dir, { recursive: true })
    temporary = `${target}.tmp-${randomBytes(6).toString('hex')}`
    fs.writeFileSync(temporary, `${JSON.stringify(record, null, 2)}\n`, 'utf8')
    fs.renameSync(temporary, target)
    return { ok: true, path: target, error: null }
  } catch (error) {
    // 写失败了就把临时文件清掉，别在状态目录里留垃圾（下次读的人会以为
    // 「那次启动崩在半路」）。
    if (temporary !== '') {
      try { fs.rmSync(temporary, { force: true }) } catch { /* 清不掉就算了，不是大事 */ }
    }
    return {
      ok: false,
      path: target,
      error: String(error && error.message ? error.message : error),
    }
  }
}

/**
 * 启动状态文件在 stateDir 里的完整路径。
 * 页面（尤其是局外页面）需要知道去哪儿找这份记录。
 *
 * @param {string} stateDir 状态目录
 * @returns {string} 路径；没有目录时返回空串
 */
export function bootStatePath(stateDir) {
  const dir = stateDirOf(stateDir)
  if (dir === '') return ''
  return path.join(dir, BOOT_STATE_FILE)
}

/**
 * 读上一次（或这一次）启动留下的记录。
 * **永远不抛异常**：文件不存在、JSON 坏了、里面装的不是对象——都返回 null。
 * 理由见文件头：启动流程最脆弱的时候不该再抛异常。
 *
 * @param {string} stateDir 状态目录
 * @returns {{ state: string|null, at: number|null, bootId: string|null, pid: number|null, okAt: number|null }|null}
 */
export function readBootState(stateDir) {
  const dir = stateDirOf(stateDir)
  if (dir === '') return null
  try {
    let text = fs.readFileSync(path.join(dir, BOOT_STATE_FILE), 'utf8')
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
    const parsed = JSON.parse(text)
    // 数组、字符串、数字都不是记录：宁可说「没有」，也不把 `[]` 当成一次启动。
    if (!isPlainObject(parsed)) return null
    return {
      state: typeof parsed.state === 'string' ? parsed.state : null,
      at: Number.isFinite(parsed.at) ? parsed.at : null,
      bootId: typeof parsed.bootId === 'string' ? parsed.bootId : null,
      pid: Number.isFinite(parsed.pid) ? parsed.pid : null,
      okAt: Number.isFinite(parsed.okAt) ? parsed.okAt : null,
    }
  } catch {
    return null
  }
}

/**
 * 写下「这一次启动开始了，但还没走完」。
 * 启动流程一开始就要写：只有先写下 'starting'，下一次启动才有东西可对照。
 *
 * @param {string} stateDir 状态目录
 * @param {{ at?: number, bootId?: string, pid?: number }} [options]
 *   `at` 缺省就是现在；`pid` 缺省就是当前进程；`bootId` 缺省 null。
 * @returns {{ ok: boolean, path: string, error: string|null }}
 */
export function writeBootStarting(stateDir, options = {}) {
  const source = isPlainObject(options) ? options : {}
  const record = {
    state: BOOT_STATES.STARTING,
    at: Number.isFinite(source.at) ? source.at : Date.now(),
    bootId: typeof source.bootId === 'string' && source.bootId !== '' ? source.bootId : null,
    pid: Number.isFinite(source.pid) ? source.pid : process.pid,
  }
  return writeBootRecord(stateDir, record)
}

/**
 * 写下「这一次启动走完了」。
 * 在 'starting' 那条记录的基础上补 `state: 'ok'` 和 `okAt`——启动时间、pid、
 * bootId 都留着，因为归因时要靠它们对上「是哪一次启动出的事」。
 *
 * @param {string} stateDir 状态目录
 * @param {{ at?: number, bootId?: string }} [options]
 *   `at` 是**启动完成的时间**（写进 `okAt`）；缺省就是现在。
 * @returns {{ ok: boolean, path: string, error: string|null }}
 */
export function writeBootOk(stateDir, options = {}) {
  const source = isPlainObject(options) ? options : {}
  const current = readBootState(stateDir)
  const record = {
    state: BOOT_STATES.OK,
    // 启动时间沿用 'starting' 那条记录；没有就 null——不猜。
    at: current ? current.at : null,
    bootId: typeof source.bootId === 'string' && source.bootId !== ''
      ? source.bootId
      : (current ? current.bootId : null),
    pid: current ? current.pid : null,
    okAt: Number.isFinite(source.at) ? source.at : Date.now(),
  }
  return writeBootRecord(stateDir, record)
}

/**
 * 上一次启动是不是没走完（也就是「崩了」）。
 * 判据只有一个：磁盘上留着 'starting'——上一次启动了，但从来没写下 'ok'。
 * 读不到记录时不是崩溃，是「没有证据」，所以返回 crashed:false。
 *
 * 「这条标记是本进程写的，所以不算崩溃」这条豁免**故意不在这里**（2026-12-06）：
 * 这个函数回答的是「上一次启动走没走完」，它必须能从**进程外面**回答——
 * 救援台（tools/rescue/rescue-server.mjs）就是一个进程之外的观察者，它看到别的
 * 进程留下的 'starting' 就得报崩溃。把豁免塞进这个公共函数，就等于顺手把
 * 「从外面看上一次启动」这件事的语义也改了（假的崩溃比没有崩溃更坏）。
 * 豁免放在调用方自己那份判定里（index.js 的 ownBootMarker：这条标记是不是本
 * 进程写的），公共语义才不动。
 *
 * @param {string} stateDir 状态目录
 * @returns {{ crashed: true, since: number|null, bootId: string|null }|{ crashed: false }}
 */
export function detectPreviousCrash(stateDir) {
  const record = readBootState(stateDir)
  if (!record) return { crashed: false }
  if (record.state !== BOOT_STATES.STARTING) return { crashed: false }
  return { crashed: true, since: record.at, bootId: record.bootId }
}

/**
 * 这次启动是不是已经「超时」了——'starting' 挂了超过 STARTUP_OK_DELAY_MS。
 * 用来区分「还在慢慢启动」和「卡死/崩了」。
 *
 * @param {object|null} bootState 一条启动记录
 * @param {number} [now] 参照时刻（缺省现在）
 * @returns {boolean}
 */
export function isStartupOverdue(bootState, now = Date.now()) {
  if (!isPlainObject(bootState)) return false
  if (bootState.state !== BOOT_STATES.STARTING) return false
  if (!Number.isFinite(bootState.at)) return false
  const reference = Number.isFinite(now) ? now : Date.now()
  return reference - bootState.at >= STARTUP_OK_DELAY_MS
}

/**
 * 把一个分类值收进 STARTUP_CLASSIFICATIONS 这个集合里。
 * 陌生值一律丢弃成 'unknown'——分类的取值只有这一个来源。
 *
 * @param {string} value 候选分类
 * @returns {string} 集合里的分类值
 */
export function normalizeClassification(value) {
  if (typeof value === 'string' && STARTUP_CLASSIFICATIONS.includes(value)) return value
  return 'unknown'
}

/**
 * 从启动日志的尾部判断「这次启动为什么没走完」。
 * 认不出来就如实返回 'unknown'——**不许猜**：猜出来的分类会让人往错的文件上找。
 *
 * @param {string} logTail 日志尾部文本
 * @param {string|object} [extra] 额外的错误文本（也可以是 { error, text, message }）
 * @returns {string} STARTUP_CLASSIFICATIONS 里的一个值
 */
export function classifyStartupFailure(logTail, extra) {
  const texts = []
  if (typeof logTail === 'string' && logTail !== '') texts.push(logTail)
  if (typeof extra === 'string' && extra !== '') texts.push(extra)
  if (isPlainObject(extra)) {
    for (const key of ['error', 'text', 'message', 'detail', 'stack']) {
      const value = extra[key]
      if (typeof value === 'string' && value !== '') texts.push(value)
    }
  }
  if (texts.length === 0) return 'unknown'
  for (const rule of CLASSIFICATION_RULES) {
    for (const text of texts) {
      for (const pattern of rule.patterns) {
        if (pattern.test(text)) return normalizeClassification(rule.value)
      }
    }
  }
  return 'unknown'
}

/**
 * 给页面用的一句话摘要。
 * 说的必须是磁盘上真的写着的事：没记录就说没记录，不替 DSH 编一个状态。
 *
 * @param {object|null} bootState 一条启动记录
 * @returns {string}
 */
export function summaryOf(bootState) {
  if (!isPlainObject(bootState)) return '没有启动记录'
  const state = typeof bootState.state === 'string' ? bootState.state : null
  const at = Number.isFinite(bootState.at) ? bootState.at : null
  const okAt = Number.isFinite(bootState.okAt) ? bootState.okAt : null
  if (state === BOOT_STATES.OK) {
    const stamp = formatTime(okAt ?? at)
    return stamp === '' ? '上一次启动正常完成' : `上一次启动正常完成（${stamp}）`
  }
  if (state === BOOT_STATES.STARTING) {
    const stamp = formatTime(at)
    return stamp === '' ? '上一次启动没有走完' : `上一次启动没有走完（开始于 ${stamp}）`
  }
  if (state !== null) return `启动状态未知：${state}`
  return '启动记录不完整'
}
