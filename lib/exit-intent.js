/**
 * 预期退出凭据（exit intent）—— 「这一次进程要死，是插件自己安排的」。
 *
 * WHY THIS FILE EXISTS (issue #12): 崩溃归因只看 `boot-state.json` 还是
 * 'starting' 就认定「上一次启动没走完」，于是插件自己 taskkill 宿主也被当成
 * 崩溃，触发自动回滚。可是「进程没了」和「进程被自己杀的」是两件事：前者
 * 要回滚救场，后者是重启的正常一步，回滚只会把刚换上的配置又换回去，然后
 * 下一轮重启再死一次——连环重启。
 *
 * 凭据在真正杀进程的前一刻落下，下一次启动读到上一 boot 还是 'starting' 时
 * 拿它来核对：状态必须是 issued（指令已经交给操作系统/调度器）、没有过期、
 * 绑定的就是上一次那个 boot（完整启动编号 `runtime.bootId@profileBinding`
 * —— 与 boot-state.json 里的 bootId 同一字符串）、就是那个 pid、就是那个
 * profile。任何一条对不上（prepared / void / consumed / 坏文件 / 缺失 /
 * 过期 / 错 bootId / 错 pid / 错 profile）一律按「没有凭据」处理 → 真崩溃
 * 照旧回滚。宁可把一次计划内退出误判成崩溃，也绝不能让一次真崩溃被这张纸
 * 放过去。
 *
 * 一次性：下一个 boot 消费一次（issued → consumed）之后即失效，不能被第二个
 * boot 再拿来用。
 *
 * 依赖：只 import node 内置模块（与 lib/boot-state.js 一样，不依赖 DSH）。
 * 写：临时文件 + rename，原子落盘；半截 JSON 永远不会被读到。
 * 读：永不抛异常；读不到 / 坏 JSON / 不是对象 → null。
 *
 * 可注入：所有读写函数最后一个参数是 options，可传 `fs`（同名同步接口子集）
 * 与 `now`（毫秒时钟，函数或数字）/ `ttlMs`，测试不需要改系统时间，也可以
 * 用内存 fs 观察「临时文件 + rename」。不传就是真实 node:fs 与 Date.now()。
 */

import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'

/** 磁盘文件的名字（与 boot-state.json 同目录：stateDir）。 */
export const EXIT_INTENT_FILE = 'last-exit-intent.json'

/** 记录里的四种状态。只有 'issued' 可能让 judgeExpectedExit 返回 expected:true。 */
export const EXIT_INTENT_STATES = Object.freeze({
  /** 准备中（尚未把杀进程/重启指令交给操作系统）——进程此刻死亡按真崩溃处理。 */
  PREPARED: 'prepared',
  /** 指令已真正交给操作系统/调度器（或就在 taskkill 前一刻）：预期退出。 */
  ISSUED: 'issued',
  /** 被作废（闸门拒绝 / taskkill 失败 / supervisor 拒收等）：不算预期退出。 */
  VOID: 'void',
  /** 已被下一个 boot 消费（一次性）：不再有效。 */
  CONSUMED: 'consumed',
})

/** 三条会真正杀宿主的路径。 */
export const EXIT_INTENT_KINDS = Object.freeze({
  /** 命令模式：用户自定义重启命令（由 index.js 在 spawn 返回 pid 后写）。 */
  COMMAND: 'command',
  /** 桌面 app 模式的独立延迟助手（.cmd 在 taskkill 前一刻写）。 */
  DESKTOP_HELPER: 'desktop-helper',
  /** 自管 supervisor（supervisor.js 在 child.kill 前一刻写）。 */
  SUPERVISOR: 'supervisor',
})

/** 凭据默认有效期：10 分钟（可被调用方的 ttlMs 收紧）。 */
export const EXIT_INTENT_TTL_MS = 600_000

/**
 * THE TWO WINDOWS OF AN ISSUED CREDENTIAL (review R3-02).
 *
 *   WINDOW 1 — "the kill is imminent / the old process is still alive":
 *     `issuedAt .. expiresAt` while written by the desktop helper (60 s,
 *     DESKTOP_HELPER_EXIT_INTENT_TTL_MS in lib/restart.js). If taskkill never
 *     runs, the old process keeps living with this credential on disk; after
 *     this short window a later real crash is NOT excused and rolls back.
 *
 *   WINDOW 2 — "the next boot may load slowly": the helper writes the issued
 *     credential in the last instant before taskkill and, ONLY when taskkill
 *     succeeded, confirms the kill: `killConfirmedAt = now` and
 *     `expiresAt = killConfirmedAt + KILL_CONFIRMED_EXIT_INTENT_TTL_MS`
 *     (10 minutes). The dying process is then known to be the one we chose to
 *     kill; the relaunched host may take minutes (large profile / slow disk)
 *     before the plugin evaluates the previous boot, and that legitimate
 *     startup must still be recognised as an expected exit. Identity binding
 *     (bootId / pid / profileBinding) is NOT relaxed by this extension.
 *
 * A credential without `killConfirmedAt` keeps the short window only: an old
 * process that survived a failed/never-run taskkill can never be excused after
 * the short window, no matter how long the next boot then takes.
 */
export const KILL_CONFIRMED_EXIT_INTENT_TTL_MS = 600_000

/** 记录格式版本。 */
const EXIT_INTENT_VERSION = 1

const STATE_VALUES = Object.freeze(Object.values(EXIT_INTENT_STATES))
const KIND_VALUES = Object.freeze(Object.values(EXIT_INTENT_KINDS))

/** @param {unknown} value */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** @param {unknown} value */
function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

/** @param {unknown} value */
function finiteNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value)
  return null
}

/** @param {unknown} value */
function positiveInt(value) {
  const number = finiteNumber(value)
  return number !== null && number > 0 ? Math.trunc(number) : null
}

/** @param {unknown} stateDir */
function stateDirOf(stateDir) {
  return typeof stateDir === 'string' ? stateDir.trim() : ''
}

/**
 * 取调用方注入的 fs（同步接口子集）；没给就用真实 node:fs。
 * @param {{ fs?: object }|undefined} options
 */
function fsOf(options) {
  const candidate = options && typeof options === 'object' ? options.fs : null
  return candidate && typeof candidate === 'object' && typeof candidate.readFileSync === 'function'
    ? candidate
    : fs
}

/**
 * 取当前时刻：options.now（函数或数字）→ fallback → Date.now()。
 * @param {{ now?: number|Function }|undefined} options
 * @param {number|null} [fallback]
 */
function clockOf(options, fallback = null) {
  const source = options && typeof options === 'object' ? options.now : undefined
  if (typeof source === 'function') {
    try {
      const value = source()
      if (Number.isFinite(value)) return Math.trunc(value)
    } catch {
      /* fall through */
    }
  }
  if (typeof source === 'number' && Number.isFinite(source)) return Math.trunc(source)
  if (typeof fallback === 'number' && Number.isFinite(fallback)) return Math.trunc(fallback)
  return Date.now()
}

/** @param {{ ttlMs?: number }|undefined} options @param {unknown} inputTtl */
function ttlOf(options, inputTtl) {
  const fromInput = finiteNumber(inputTtl)
  if (fromInput !== null && fromInput > 0) return Math.trunc(fromInput)
  const fromOptions = options && typeof options === 'object' ? finiteNumber(options.ttlMs) : null
  if (fromOptions !== null && fromOptions > 0) return Math.trunc(fromOptions)
  return EXIT_INTENT_TTL_MS
}

/** 去掉 undefined 的浅拷贝，用于合并「旧 prepared 底稿 + 本次输入」。 */
function definedOnly(value) {
  const out = {}
  if (!isPlainObject(value)) return out
  for (const [key, entry] of Object.entries(value)) {
    if (entry !== undefined) out[key] = entry
  }
  return out
}

/**
 * `g<generation>@<requestedAt>` —— 与 restart-verdict 的 restartRequestKey
 * 同一口径。generation / requestedAt 缺一个就用 '?' 占位（与那边一致）。
 * 两个都缺 → null（没有请求身份）。
 *
 * @param {{ generation?: unknown, requestedAt?: unknown }|null} input
 * @returns {string|null}
 */
function requestKeyOf(input) {
  if (!isPlainObject(input)) return null
  const generation = finiteNumber(input.generation)
  const requestedAt = finiteNumber(input.requestedAt)
  if (generation === null && requestedAt === null) return null
  return `g${generation === null ? '?' : Math.trunc(generation)}@${requestedAt === null ? '?' : Math.trunc(requestedAt)}`
}

/**
 * boot-state.json 的 bootId 末尾的 profile 指纹（最后一个 '@' 之后）。
 * 与 index.js 的 bindingOfBootId 同一口径；拿不到返回 ''。
 *
 * @param {unknown} bootId
 * @returns {string}
 */
export function bindingOfBootId(bootId) {
  if (typeof bootId !== 'string' || bootId === '') return ''
  const at = bootId.lastIndexOf('@')
  if (at < 0) return ''
  return bootId.slice(at + 1)
}

/**
 * 凭据在 stateDir 里的完整路径（stateDir 为空 → ''）。
 * @param {string} stateDir
 * @returns {string}
 */
export function exitIntentPath(stateDir) {
  const dir = stateDirOf(stateDir)
  if (dir === '') return ''
  return path.join(dir, EXIT_INTENT_FILE)
}

/**
 * 把任意输入规整成一份记录：未知字段丢弃，缺字段 / 类型不对 → null。
 * 纯函数（不读盘、不写盘、不取时钟）。state 不认识时降为 'prepared'（最
 * 保守的一档：绝不会被当成 expected）；kind 不认识 → null；version 恒为 1。
 *
 * @param {object} [input]
 * @returns {{
 *   version: 1,
 *   state: string,
 *   kind: string|null,
 *   requestKey: string|null,
 *   generation: number|null,
 *   requestedAt: number|null,
 *   bootId: string|null,
 *   pid: number|null,
 *   profileBinding: string|null,
 *   preparedAt: number|null,
 *   issuedAt: number|null,
 *   voidedAt: number|null,
 *   consumedAt: number|null,
 *   killConfirmedAt: number|null,
 *   expiresAt: number|null,
 *   reason: string|null,
 *   note: string|null,
 *   gated: boolean|null,
 * }}
 */
export function buildExitIntent(input) {
  const source = isPlainObject(input) ? input : {}
  const generation = finiteNumber(source.generation)
  const requestedAt = finiteNumber(source.requestedAt)
  return {
    version: EXIT_INTENT_VERSION,
    state: STATE_VALUES.includes(source.state) ? source.state : EXIT_INTENT_STATES.PREPARED,
    kind: KIND_VALUES.includes(source.kind) ? source.kind : null,
    requestKey: nonEmptyString(source.requestKey) ?? requestKeyOf({ generation, requestedAt }),
    generation: generation === null ? null : Math.trunc(generation),
    requestedAt: requestedAt === null ? null : Math.trunc(requestedAt),
    bootId: nonEmptyString(source.bootId),
    pid: positiveInt(source.pid),
    profileBinding: nonEmptyString(source.profileBinding),
    preparedAt: finiteNumber(source.preparedAt),
    issuedAt: finiteNumber(source.issuedAt),
    voidedAt: finiteNumber(source.voidedAt),
    consumedAt: finiteNumber(source.consumedAt),
    killConfirmedAt: finiteNumber(source.killConfirmedAt),
    expiresAt: finiteNumber(source.expiresAt),
    reason: nonEmptyString(source.reason),
    note: nonEmptyString(source.note),
    // R-3：desktop-helper 区分有闸 / 无闸（其它 kind 为 null）。可选字段。
    gated: typeof source.gated === 'boolean' ? source.gated : null,
  }
}

/**
 * 容错读：永远不抛。没文件 / 坏 JSON / 不是普通对象 → null。
 *
 * @param {string} stateDir
 * @param {{ fs?: object }} [options]
 * @returns {ReturnType<typeof buildExitIntent>|null}
 */
export function readExitIntent(stateDir, options = {}) {
  const dir = stateDirOf(stateDir)
  if (dir === '') return null
  const io = fsOf(options)
  try {
    let text = io.readFileSync(path.join(dir, EXIT_INTENT_FILE), 'utf8')
    if (typeof text !== 'string') return null
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
    const parsed = JSON.parse(text)
    if (!isPlainObject(parsed)) return null
    return buildExitIntent(parsed)
  } catch {
    return null
  }
}

/**
 * 原子写：先写同目录临时文件，再 rename 到位；失败清掉临时文件。
 *
 * @param {string} stateDir
 * @param {object} record
 * @param {{ fs?: object }} [options]
 * @returns {{ ok: boolean, path: string, error: string|null }}
 */
export function writeExitIntent(stateDir, record, options = {}) {
  const dir = stateDirOf(stateDir)
  if (dir === '') return { ok: false, path: '', error: 'writeExitIntent requires stateDir' }
  const io = fsOf(options)
  const target = path.join(dir, EXIT_INTENT_FILE)
  let temporary = ''
  try {
    if (typeof io.mkdirSync === 'function') io.mkdirSync(dir, { recursive: true })
    temporary = `${target}.tmp-${randomBytes(6).toString('hex')}`
    io.writeFileSync(temporary, `${JSON.stringify(buildExitIntent(record), null, 2)}\n`, 'utf8')
    io.renameSync(temporary, target)
    return { ok: true, path: target, error: null }
  } catch (error) {
    if (temporary !== '') {
      try {
        if (typeof io.rmSync === 'function') io.rmSync(temporary, { force: true })
        else if (typeof io.unlinkSync === 'function') io.unlinkSync(temporary)
      } catch {
        /* 清不掉就算了，不是大事 */
      }
    }
    return { ok: false, path: target, error: String(error && error.message ? error.message : error) }
  }
}

/**
 * 清除凭据文件。删掉了返回 true；本来就没有 / 目录为空 / 删失败 → false。
 * 删除失败（例如文件被占用）不能让调用方以为已经清掉了：返回 false。
 *
 * @param {string} stateDir
 * @param {{ fs?: object }} [options]
 * @returns {boolean}
 */
export function clearExitIntent(stateDir, options = {}) {
  const dir = stateDirOf(stateDir)
  if (dir === '') return false
  const io = fsOf(options)
  const target = path.join(dir, EXIT_INTENT_FILE)
  try {
    if (typeof io.unlinkSync === 'function') {
      io.unlinkSync(target)
      return true
    }
    if (typeof io.rmSync === 'function') {
      io.rmSync(target, { force: true })
      return true
    }
    return false
  } catch (error) {
    if (error && error.code === 'ENOENT') return false
    try {
      const exists = typeof io.existsSync === 'function' ? io.existsSync(target) : null
      return exists === false
    } catch {
      return false
    }
  }
}

/** 同一 requestKey 吗？空 key 永远不算「同一」。 */
function sameRequestKey(record, requestKey) {
  return Boolean(record && typeof record.requestKey === 'string' && record.requestKey !== ''
    && typeof requestKey === 'string' && requestKey !== '' && record.requestKey === requestKey)
}

/**
 * 写一份 prepared 凭据（尚未发出任何杀进程指令）。
 * - 同一 requestKey 已有 issued → `{ ok:false, error:'already-issued' }`，磁盘不动；
 * - 同一 requestKey 已有 prepared → 允许重写（刷新时间）；
 * - 已有 void / consumed / 别的 requestKey → 新周期，覆盖。
 *
 * @param {string} stateDir
 * @param {object} [input] 记录字段 + 可选 at / ttlMs
 * @param {{ fs?: object, now?: number|Function, ttlMs?: number }} [options]
 * @returns {{ ok: boolean, error: string|null, path: string, record?: object }}
 */
export function prepareExitIntent(stateDir, input = {}, options = {}) {
  const dir = stateDirOf(stateDir)
  const target = exitIntentPath(dir)
  if (dir === '') return { ok: false, error: 'prepareExitIntent requires stateDir', path: '' }
  const source = definedOnly(input)
  const existing = readExitIntent(dir, options)
  const requestKey = nonEmptyString(source.requestKey) ?? requestKeyOf(source)
  if (existing && existing.state === EXIT_INTENT_STATES.ISSUED
    && (requestKey === null || existing.requestKey === requestKey)) {
    return { ok: false, error: 'already-issued', path: target, record: existing }
  }
  if (existing && existing.state === EXIT_INTENT_STATES.CONSUMED && sameRequestKey(existing, requestKey)) {
    return { ok: false, error: 'already-consumed', path: target, record: existing }
  }
  const at = clockOf(options, finiteNumber(source.at) ?? finiteNumber(source.now) ?? finiteNumber(source.preparedAt))
  const ttlMs = ttlOf(options, source.ttlMs)
  const base = existing && existing.state === EXIT_INTENT_STATES.PREPARED && sameRequestKey(existing, requestKey)
    ? existing
    : null
  const record = buildExitIntent({
    ...(base || {}),
    ...source,
    requestKey: requestKey ?? base?.requestKey ?? null,
    state: EXIT_INTENT_STATES.PREPARED,
    preparedAt: base && finiteNumber(base.preparedAt) !== null ? base.preparedAt : at,
    issuedAt: null,
    voidedAt: null,
    consumedAt: null,
    expiresAt: at + ttlMs,
  })
  const written = writeExitIntent(dir, record, options)
  return { ok: written.ok, error: written.error, path: written.path, record }
}

/**
 * 把凭据标成 issued（指令已真正交给操作系统 / 就在 taskkill 前一刻）。
 * - prepared / 无 / void / consumed（不同 requestKey）→ issued；
 * - 已有 issued 同 requestKey → `{ ok:false, error:'already-issued' }`，磁盘不动
 *   （**已发出不可重入**：无论是否过期，同一 requestKey 都不能再发第二次）；
 * - 已有 issued 但 requestKey 不同 → 允许开始新周期。
 *
 * @param {string} stateDir
 * @param {object} [input]
 * @param {{ fs?: object, now?: number|Function, ttlMs?: number }} [options]
 * @returns {{ ok: boolean, error: string|null, path: string, record?: object }}
 */
export function issueExitIntent(stateDir, input = {}, options = {}) {
  const dir = stateDirOf(stateDir)
  const target = exitIntentPath(dir)
  if (dir === '') return { ok: false, error: 'issueExitIntent requires stateDir', path: '' }
  const source = definedOnly(input)
  const existing = readExitIntent(dir, options)
  const srcKey = nonEmptyString(source.requestKey) ?? requestKeyOf(source)
  if (existing && existing.state === EXIT_INTENT_STATES.ISSUED
    && (srcKey === null || existing.requestKey === srcKey)) {
    return { ok: false, error: 'already-issued', path: target, record: existing }
  }
  if (existing && existing.state === EXIT_INTENT_STATES.CONSUMED && sameRequestKey(existing, srcKey)) {
    return { ok: false, error: 'already-consumed', path: target, record: existing }
  }
  const base = existing && existing.state === EXIT_INTENT_STATES.PREPARED
    && (srcKey === null || existing.requestKey === srcKey)
    ? existing
    : null
  const merged = { ...(base || {}), ...source }
  const requestKey = srcKey ?? base?.requestKey ?? requestKeyOf(merged)
  const at = clockOf(options, finiteNumber(source.at) ?? finiteNumber(source.now) ?? finiteNumber(source.issuedAt))
  const ttlMs = ttlOf(options, source.ttlMs)
  const explicitExpiry = finiteNumber(source.expiresAt)
  const record = buildExitIntent({
    ...merged,
    requestKey: requestKey ?? null,
    state: EXIT_INTENT_STATES.ISSUED,
    preparedAt: base && finiteNumber(base.preparedAt) !== null
      ? base.preparedAt
      : (finiteNumber(source.preparedAt) ?? at),
    issuedAt: at,
    voidedAt: null,
    consumedAt: null,
    expiresAt: explicitExpiry !== null ? explicitExpiry : at + ttlMs,
  })
  const written = writeExitIntent(dir, record, options)
  return { ok: written.ok, error: written.error, path: written.path, record }
}

/**
 * 作废 issued / prepared（闸门拒绝、taskkill 失败、supervisor 拒收、旧进程存活）。
 * void / consumed / 缺失 / 坏文件 → 不改动，返回 false。返回 true 表示已落盘 void。
 *
 * @param {string} stateDir
 * @param {{ reason?: string|null, at?: number|null }} [options]
 * @param {{ fs?: object, now?: number|Function }} [deps]
 * @returns {boolean}
 */
export function voidExitIntent(stateDir, options = {}, deps = {}) {
  const dir = stateDirOf(stateDir)
  if (dir === '') return false
  const existing = readExitIntent(dir, deps)
  if (!existing) return false
  if (existing.state !== EXIT_INTENT_STATES.ISSUED && existing.state !== EXIT_INTENT_STATES.PREPARED) return false
  const source = isPlainObject(options) ? options : {}
  const at = clockOf(deps, finiteNumber(source.at))
  const reason = nonEmptyString(source.reason) ?? existing.reason
  const record = buildExitIntent({ ...existing, state: EXIT_INTENT_STATES.VOID, voidedAt: at, reason })
  return writeExitIntent(dir, record, deps).ok
}

/**
 * 消费一次：issued → consumed，返回消费后的记录；状态不对 / 过期 / 过滤条件
 * 不匹配 / 写盘失败 → null，磁盘不动（消费必须是可证明成功的一次性动作）。
 *
 * @param {string} stateDir
 * @param {{ at?: number|null, now?: number|null, requestKey?: string|null, bootId?: string|null, pid?: number|null, profileBinding?: string|null, ttlMs?: number }} [options]
 * @param {{ fs?: object, now?: number|Function, ttlMs?: number }} [deps]
 * @returns {ReturnType<typeof buildExitIntent>|null}
 */
export function consumeExitIntent(stateDir, options = {}, deps = {}) {
  const dir = stateDirOf(stateDir)
  if (dir === '') return null
  const existing = readExitIntent(dir, deps)
  if (!existing || existing.state !== EXIT_INTENT_STATES.ISSUED) return null
  const source = isPlainObject(options) ? options : {}
  const now = clockOf(deps, finiteNumber(source.at) ?? finiteNumber(source.now))
  if (existing.expiresAt === null || !(now < existing.expiresAt)) return null
  const ttlMs = finiteNumber(source.ttlMs) ?? (deps && finiteNumber(deps.ttlMs))
  const base = existing.issuedAt ?? existing.preparedAt
  if (ttlMs !== null && ttlMs > 0) {
    if (base === null || !(now < base + Math.trunc(ttlMs))) return null
  }
  const wantKey = nonEmptyString(source.requestKey)
  if (wantKey !== null && existing.requestKey !== wantKey) return null
  const wantBoot = nonEmptyString(source.bootId)
  if (wantBoot !== null && existing.bootId !== wantBoot) return null
  const wantBinding = nonEmptyString(source.profileBinding)
  if (wantBinding !== null && existing.profileBinding !== wantBinding) return null
  const wantPid = positiveInt(source.pid)
  if (wantPid !== null && existing.pid !== wantPid) return null
  const record = buildExitIntent({
    ...existing,
    state: EXIT_INTENT_STATES.CONSUMED,
    consumedAt: now,
  })
  const written = writeExitIntent(dir, record, deps)
  return written.ok ? record : null
}

/**
 * 纯判定：这一份凭据能不能解释「上一次那个进程的退出是预期的」？
 *
 * 判据（全部满足才 expected:true，why:'ok'）：
 *   - state === 'issued'；
 *   - 未过期：expiresAt 是有限数且 now < expiresAt；调用方给了 ttlMs 时还要求
 *     now < (issuedAt ?? preparedAt) + ttlMs；
 *   - kind / requestKey / profileBinding 都是合法非空值（半截记录不算数）；
 *   - 调用方传了 profileBinding → 必须 === 记录的 profileBinding；
 *   - 身份：调用方传了 bootId → 记录的 bootId 必须完全相等（完整启动编号
 *     `runtime.bootId@profileBinding`）；传了 pid → 记录的 pid 必须相等；
 *     两个都传就两个都要相等（避免「错 bootId 但 pid 碰巧相同」被放过）。
 *     至少要比一个身份字段；记录里至少也要有一个身份字段。
 *
 * @param {object|null} intent
 * @param {{ bootId?: string|null, pid?: number|null, profileBinding?: string|null, now?: number, ttlMs?: number }} [options]
 * @returns {{ expected: boolean, why: string, state: string }}
 */
export function judgeExpectedExit(intent, options = {}) {
  const rawState = isPlainObject(intent) && STATE_VALUES.includes(intent.state) ? intent.state : 'none'
  const no = (why) => ({ expected: false, why, state: rawState })
  if (!isPlainObject(intent)) return no('no-intent')
  const record = buildExitIntent(intent)
  if (record.state !== EXIT_INTENT_STATES.ISSUED) return { expected: false, why: 'not-issued', state: record.state }
  if (record.kind === null || record.requestKey === null || record.profileBinding === null
    || (record.bootId === null && record.pid === null)) {
    return no('invalid-intent')
  }
  const source = isPlainObject(options) ? options : {}
  const now = clockOf({ now: source.now })
  if (record.expiresAt === null || !(now < record.expiresAt)) return no('expired')
  const ttlMs = finiteNumber(source.ttlMs)
  if (ttlMs !== null && ttlMs > 0) {
    const base = record.issuedAt ?? record.preparedAt
    if (base === null || !(now < base + Math.trunc(ttlMs))) return no('expired')
  }
  const wantBinding = nonEmptyString(source.profileBinding)
  if (wantBinding !== null && record.profileBinding !== wantBinding) return no('profile-mismatch')
  const wantBoot = nonEmptyString(source.bootId)
  const wantPid = positiveInt(source.pid)
  if (wantBoot === null && wantPid === null) return no('identity-unchecked')
  if (wantBoot !== null && record.bootId !== wantBoot) return no('identity-mismatch')
  if (wantPid !== null && record.pid !== wantPid) return no('identity-mismatch')
  return { expected: true, why: 'ok', state: record.state }
}

/**
 * 这份凭据是否还「占着」某个 requestKey（issued 未过期，或 prepared 未过期）。
 * void / consumed / 缺失 / 坏记录 / 已过期 → false。
 *
 * @param {object|null} intent
 * @param {{ requestKey?: string|null, now?: number, ttlMs?: number }} [options]
 * @returns {boolean}
 */
export function isExitIntentLive(intent, options = {}) {
  if (!isPlainObject(intent)) return false
  const record = buildExitIntent(intent)
  if (record.state !== EXIT_INTENT_STATES.ISSUED && record.state !== EXIT_INTENT_STATES.PREPARED) return false
  const source = isPlainObject(options) ? options : {}
  const wantKey = nonEmptyString(source.requestKey)
  if (wantKey !== null && record.requestKey !== wantKey) return false
  const now = clockOf({ now: source.now })
  const expiry = record.state === EXIT_INTENT_STATES.ISSUED ? record.expiresAt : (record.expiresAt ?? record.preparedAt)
  if (expiry === null || !(now < expiry)) return false
  const ttlMs = finiteNumber(source.ttlMs)
  if (ttlMs !== null && ttlMs > 0) {
    const base = record.state === EXIT_INTENT_STATES.ISSUED
      ? (record.issuedAt ?? record.preparedAt)
      : record.preparedAt
    if (base === null || !(now < base + Math.trunc(ttlMs))) return false
  }
  return true
}
