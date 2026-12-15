/**
 * MAKE A CHANGE TAKE EFFECT — the routing core of the `continuum_apply` tool.
 *
 * THE MODEL SAYS ONE SENTENCE ("make the change take effect") AND THE CODE
 * DECIDES WHAT TO DO. The model does not pick a strategy, because the model
 * cannot know the host: whether this host has hot reload at all, which
 * plugins the reload actually swapped, and whether what is left over can only
 * be fixed by a restart. All three are facts about the running host, so all
 * three are read here, from the host, at the moment the change is applied.
 *
 * THE HOST API IS NARROW, AND THESE TWO RULES ARE NOT OPTIONAL:
 *
 *   1. `reconcileProfile()` MUST run inside `runExclusive()`. The host throws
 *      "HMR profile reconciliation must run inside runExclusive" otherwise
 *      (verified in @deepseek-ai/dsh-hmr 0.2.1, lib/index.js).
 *   2. `reconcileProfile()` DOES NOT EMIT A "reload finished" event. The only
 *      honest way to learn which plugins were swapped is to photograph the
 *      loader entries before and after and compare the fiber uids: a new uid
 *      means the plugin runs a NEW instance.
 *
 * AND THE TWO THINGS THAT MUST NOT BE DONE:
 *
 *   - The module caches are NOT cleared by hand, and a fiber is NOT disposed
 *     and re-applied by hand. The community plugin warns that this sequence,
 *     one step out of order, makes the loader write `disabled: true` into the
 *     user's profile and KEEP it there.
 *   - The host's `hmr` service is read through `ctx.get('hmr')`, never through
 *     a declared `inject`. This plugin is the one that brings a dead host
 *     back: it must never refuse to load because an optional service is
 *     missing.
 *
 * This module imports NOTHING from the host: everything it needs comes in
 * through the options, so it can be reasoned about (and tested) on its own.
 *
 * The one thing it reads from the machine is the DISK - and only for three
 * facts the host cannot report (see "THE INSTALL FACTS" below): a manifest
 * that was written under this process, an installed copy that drifted from the
 * source directory, and whether the two are the same file. Those reads never
 * throw and never block: this plugin's first duty is to come up even when the
 * host does not.
 */

import { createHash } from 'node:crypto'
import fsDefault from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { PROCESS_NEED_KINDS } from './checkpoint.js'
import { createReloadQueue } from './reload-queue.js'

/**
 * WHAT THE MODEL MAY SAY IT CHANGED.
 *
 * NONE OF THESE DECIDE ANYTHING. They are the model's own account of the
 * change, and they are used for exactly two things: to explain the answer in
 * words, and to say "the host did not see anything" when that is what
 * happened. The routing is decided by the host, never by this list.
 */
export const APPLY_CHANGE_KINDS = Object.freeze([
  'host-code',
  'client-code',
  'config',
  'install-remove',
  'dependency',
  'manifest-only',
  'host-core',
  'worker-code',
  'entry-change',
  'package-moved',
  'docs-text',
])

/** WHAT THE TOOL DID. The `action` field of every answer is one of these. */
export const APPLY_ACTIONS = Object.freeze([
  // The plugins were reloaded and nothing is left over.
  'reloaded',
  // A restart was queued: the change can only take effect after it.
  'restart-queued',
  // A restart IS pending and the change goes out with it - but it was not
  // queued FOR THIS SESSION, so this session will not be continued after the
  // restart. `willResume` says so (`false` here, `true` above).
  'restart-queued-elsewhere',
  // The reload did not finish in time. It is NOT a success.
  'timeout',
  // The reload threw, or the restart could not be queued.
  'failed',
])

/**
 * WHICH GEAR ACTUALLY RAN — the one word the model can read out straight and
 * repeat to the user (2026-12-07).
 *
 * `action` says whether the call SUCCEEDED. It never said what happened: a
 * reload that also refreshed the page came back as a plain `reloaded`, and the
 * refresh decision only ever reached the model inside a Chinese sentence in
 * `reason`. So every agent had to parse prose to answer the user's one real
 * question - "did my change take effect, and was it a refresh or a restart?" -
 * and agents that did not parse it guessed.
 *
 * Four values, one meaning each:
 *   reload         - the plugins were swapped; the page was NOT refreshed
 *   reload+refresh - the plugins were swapped AND the page was told to refresh
 *   restart-queued - nothing is live yet; it takes effect after the restart
 *   nothing        - this call applied nothing (timeout / failed / no change)
 *
 * `reload+refresh` follows what the host ACTUALLY did: a host without a refresh
 * switch reports `reload`, because nothing was refreshed there.
 */
export const APPLY_DIDS = Object.freeze([
  'reload',
  'reload+refresh',
  'restart-queued',
  'nothing',
])

/**
 * WHAT EACH ACTION DID TO THE CHANGE (2026-12-13).
 *
 * The `did` field is derived from the action in ONE place, so a new action
 * cannot forget to say what it did. The two restart actions share the gear:
 * the change goes out with the pending restart in both of them - what differs
 * is whether THIS session is one of the sessions it will wake (`willResume`).
 */
const DID_BY_ACTION = Object.freeze({
  reloaded: 'reload',
  'restart-queued': 'restart-queued',
  'restart-queued-elsewhere': 'restart-queued',
  timeout: 'nothing',
  failed: 'nothing',
})

/**
 * THE REASON CODES, IN THE WORDS A PERSON CAN ACT ON.
 *
 * The first four are the host's own codes (`@deepseek-ai/dsh-hmr` 0.2.1:
 * `PendingModule.reason` and `ProfileReconciliation.restartReason`); the last
 * one is this plugin's, for a host that has no hot reload at all.
 */
export const APPLY_REASON_TEXT = Object.freeze({
  'host-module': '改动落在宿主自己的静态依赖图里，热重载换不掉它，只能重启',
  'unmanaged-plugin': '改动属于不在插件树里的代码，热重载换不掉它，只能重启',
  'module-comparison': '文件比较没能完成，宿主说不准哪些模块变了，只能重启',
  'package-moved': '包被挪到了别的目录，运行时的映射发布不了，只能重启',
  'no-hmr': '这台宿主没有开热重载，只能重启',
})

/** The sentence the tool uses when a restart was queued. */
export const RESTART_QUEUED_TEXT = '已排队重启，将在所有会话空闲时执行'

/**
 * THE SENTENCE FOR A RESTART THAT IS NOT THIS SESSION'S (2026-12-13).
 *
 * ONE sentence, used wherever the answer has to say "this restart is not
 * queued for you": the caller is not registered as one of the sessions the
 * restart will wake, so it will NOT continue automatically after the restart.
 *
 * It is the counterpart of "重启之后接着说": that one is only allowed when the
 * registration really happened, and this one is what is said when it did not.
 */
export const NOT_RESUMED_TEXT = '这次重启不是为你排的，重启后本会话不会自动继续'

/**
 * WHAT TO DO WHEN THIS HOST CANNOT BE RESTARTED AT ALL.
 *
 * THE SENTENCE NAMES THE FIX, NOT THE FEELING. "重启失败了" sends the reader
 * looking in the wrong place; "把 restartMode 设成 command 并填上 restartCommand"
 * tells them exactly which two fields to fill in.
 */
export const RESTART_CAPABILITY_NEXT_STEP =
  '这台宿主没有重启手段：请在插件配置里把 restartMode 设成 command 并填上 restartCommand（一条真能把这台宿主重启并拉起来的命令），或者改用桌面版宿主；在此之前只能由用户手动重启。'

/**
 * CAN THIS HOST BE RESTARTED AT ALL?
 *
 * THE ONE PLACE THAT ANSWERS IT - AND BOTH PLACES ASK IT.
 *
 * THE BUG THIS FIXES: the tool answered "a restart is queued" the moment the
 * request was queued, but whether this host CAN be restarted at all was only
 * checked when the restart was about to RUN - minutes later, at the next idle
 * moment. A host that cannot be restarted was therefore told "queued", and
 * then nothing ever happened: the answer was a promise the code could not
 * keep, and the only trace was one line in the log.
 *
 * SO THE QUESTION IS ASKED BEFORE THE PROMISE IS MADE. The queue-time check
 * (this file) and the execution-time check (index.js) call THIS ONE FUNCTION,
 * so the two cannot answer differently: a host that is told "a restart is
 * queued" is a host this function says CAN be restarted.
 *
 * TWO WAYS TO RESTART A HOST, AND NO THIRD:
 *   - `restartMode: 'command'` with a non-empty `restartCommand`: the command
 *     is run, and it is supposed to bring the host back.
 *   - the desktop app: `isDesktopApp` is true AND the host told the plugin
 *     which executable to launch again (`appExePath`).
 * A host with NEITHER cannot be restarted by this plugin at all.
 *
 * @param {object} [input] the facts about this host
 * @param {object} [input.config] the plugin's own configuration
 * @param {object} [input.env] what the host is (`isDesktopApp`, `appExePath`)
 * @returns {{
 *   canRestart: boolean,
 *   useCustomCommand: boolean,
 *   canRelaunchDesktop: boolean,
 *   mode: string,
 *   command: string,
 *   missing: string,
 *   reason: string,
 * }} what this host can do - and, when it can do nothing, what is missing
 */
export function describeRestartCapability({ config = {}, env = {} } = {}) {
  const cfg = config !== null && typeof config === 'object' ? config : {}
  const host = env !== null && typeof env === 'object' ? env : {}
  // THE MODE THAT WILL REALLY BE USED. A mode that is neither 'app' nor
  // 'command' falls back to 'app' - the very same fallback the plugin's own
  // config normalization applies, so the two can never disagree.
  const configuredMode = typeof cfg.restartMode === 'string' ? cfg.restartMode : ''
  const mode = configuredMode === 'command' ? 'command' : 'app'
  const command = typeof cfg.restartCommand === 'string' ? cfg.restartCommand : ''
  const useCustomCommand = mode === 'command' && command.trim() !== ''
  // THE DESKTOP APP BRINGS ITSELF BACK - but only when the plugin knows the
  // binary to launch again with. Without that binary the plugin cannot start
  // the app a second time, so it cannot restart the host either: the two
  // facts travel together, and the answer must not promise what the plugin
  // cannot do.
  const canRelaunchDesktop = Boolean(host.isDesktopApp && host.appExePath)
  const canRestart = useCustomCommand || canRelaunchDesktop
  // WHAT IS MISSING - NAMED, NOT VAGUE. "the queue was busy" would send the
  // reader to the wrong place; "restartCommand is empty" names the field.
  let missing = ''
  let reason = ''
  if (!canRestart) {
    if (mode === 'command') {
      missing = 'restartCommand'
      reason = '重启方式是 command（跑 restartCommand），但 restartCommand 是空的，没有可以执行的重启命令'
    } else if (host.isDesktopApp) {
      missing = 'appExePath'
      reason = '这台宿主是桌面版，但宿主没有给出桌面程序的路径（appExePath），插件没法把桌面版重新拉起来'
    } else {
      missing = 'restartCommand'
      reason = '重启方式是 app（由桌面版把自己拉起来），但这台宿主不是桌面版，也没有配 restartCommand'
    }
  }
  return {
    canRestart,
    useCustomCommand,
    canRelaunchDesktop,
    // THE BINARY THE RELAUNCH STEP NEEDS. It is reported separately because it
    // is not a reason to promise nothing: the relaunch step refuses on its own
    // when it is unknown ('scheduleDetachedRestart requires appExePath').
    appExePathKnown: Boolean(host.appExePath),
    mode,
    command,
    configuredMode,
    missing,
    reason,
  }
}

/**
 * THE STATE OF THE LAST LOOK, AND THE ONCE-ONLY MARK.
 *
 * BOTH LIVE ON `globalThis`, BECAUSE THE RELOAD REPLACES THIS PLUGIN: every
 * module-level variable is gone the moment the reload lands, and the one
 * place in the process that survives it is `globalThis` - the same trick the
 * reload token uses.
 */
const APPLY_SWAP_STATE_KEY = Symbol.for('dsh-autorestart.apply.swapState')
const APPLY_ESCALATED_KEY = Symbol.for('dsh-autorestart.apply.escalated')

/**
 * THE GEARS THE CALLER MAY ASK FOR.
 *
 * `auto` is the default and the only gear the host picks on its own: the
 * caller says WHAT changed, the code decides HOW. The other three are an
 * explicit override, for the case where the user (or a debugging session)
 * really wants ONE gear and not the routing.
 *
 *   - `auto`    the automatic routing, unchanged
 *   - `reload`  reload the changed plugins; no page refresh, no restart
 *   - `refresh` reload, and make the page refresh even if nothing changed
 *   - `restart` do not reload at all; queue a restart
 */
export const APPLY_MODES = Object.freeze(['auto', 'reload', 'refresh', 'restart'])

/**
 * What each gear does, in the one sentence the answer can carry.
 *
 * The answer has no room for a seventh key (its schema is strict), so the
 * gear is said IN WORDS, in `reason`.
 */
const APPLY_MODE_TEXT = Object.freeze({
  auto: '档位：auto（自动路由）：由宿主决定是重载、刷新还是重启。',
  reload: '档位：reload（你指定的）：只做重载——不刷新页面，也不排队重启。',
  refresh: '档位：refresh（你指定的）：重载之后强制让页面刷新，不管界面产物变没变。',
  restart: '档位：restart（你指定的）：跳过重载，直接排队重启。',
})

/**
 * Read one OPTIONAL service from the context.
 *
 * `ctx.get(name)` is Cordis' official door for optional access: a service that
 * is not there answers `undefined` instead of making the plugin refuse to
 * activate. A plain `ctx.name` only works for services this plugin declared in
 * `inject`, which is a HARD dependency - and this plugin must never declare
 * one it cannot do without.
 *
 * Older hosts without `ctx.get` fall back to the property. BOTH paths are
 * guarded, so neither throws: a Cordis context THROWS for a service that was
 * never declared in `inject` ("cannot get property \"hmr\" without inject"),
 * and this plugin must never refuse to load because an optional service is
 * missing.
 *
 * @param {unknown} ctx
 * @param {string} name
 * @returns {unknown}
 */
export function serviceOf(ctx, name) {
  const safe = ctx !== null && typeof ctx === 'object' ? ctx : {}
  try {
    if (typeof safe.get === 'function') return safe.get(name)
  } catch {
    // A `get` that throws is the same as a service that is not there.
    return undefined
  }
  // THE OLD-HOST FALLBACK, guarded as well: reading the property of a context
  // that does not declare the service throws, and that throw must not escape.
  try {
    return safe[name]
  } catch {
    return undefined
  }
}

/**
 * The human sentence for one reason code.
 *
 * @param {unknown} code
 * @returns {string} the sentence, or an empty string when there is no code
 */
export function describeReason(code) {
  if (typeof code !== 'string' || code === '') return ''
  const known = APPLY_REASON_TEXT[code]
  if (typeof known === 'string' && known !== '') return known
  return `宿主给出的原因是 ${code}`
}

/**
 * The name a plugin is called in the answer.
 *
 * The loader entry knows the file the plugin was loaded from; the folder that
 * holds it is the plugin's name (`.../dsh-autorestart/index.js` ->
 * `dsh-autorestart`). The entry id is the fallback.
 *
 * @param {any} entry the loader entry
 * @param {string} id the entry id
 * @returns {string}
 */
export function pluginLabel(entry, id) {
  const filename = entry && entry.subtree && typeof entry.subtree.filename === 'string'
    ? entry.subtree.filename
    : ''
  if (filename !== '') {
    const parts = filename.split(/[\\/]+/).filter((part) => part !== '')
    const last = parts.length > 0 ? parts[parts.length - 1] : ''
    if (last.toLowerCase() === 'index.js' && parts.length >= 2) return parts[parts.length - 2]
    const dot = last.lastIndexOf('.')
    return dot > 0 ? last.slice(0, dot) : last
  }
  return typeof id === 'string' ? id : ''
}

/**
 * THE MODULE THE HOST ACTUALLY LOADED FOR AN ENTRY.
 *
 * The loader knows every plugin by TWO names, and only one of them is the
 * package:
 *
 *   - the entry id (`include:agent-teams`) - a configuration line id the
 *     bundle author wrote by hand. It is NOT the package name.
 *   - the module it loaded (`dsh-agent-teams`) - the package.
 *
 * A snapshot record carries the module in `spec`; a raw loader entry carries
 * it in `options.name`. Both are read here, so one function serves both.
 *
 * @param {any} entry a loader entry or a snapshot record
 * @returns {string}
 */
function moduleSpecOf(entry) {
  if (entry === null || typeof entry !== 'object') return ''
  const options = entry.options
  if (options !== null && typeof options === 'object' && typeof options.name === 'string') {
    const name = options.name.trim()
    if (name !== '') return name
  }
  if (typeof entry.spec === 'string') {
    const spec = entry.spec.trim()
    if (spec !== '') return spec
  }
  return ''
}

/**
 * THE FILE THE HOST LOADED A PLUGIN FROM.
 *
 * @param {any} entry a loader entry or a snapshot record
 * @returns {string}
 */
function entryFileOf(entry) {
  if (entry === null || typeof entry !== 'object') return ''
  const subtree = entry.subtree
  if (subtree !== null && typeof subtree === 'object' && typeof subtree.filename === 'string' && subtree.filename !== '') {
    return subtree.filename
  }
  if (typeof entry.file === 'string' && entry.file !== '') return entry.file
  return ''
}

/**
 * THE PACKAGE PART OF A MODULE NAME.
 *
 * `@scope/pkg/tools` is the package `@scope/pkg`; `pkg/tools` is `pkg`.
 *
 * @param {string} spec
 * @returns {string}
 */
function packagePartOf(spec) {
  if (typeof spec !== 'string') return ''
  const parts = spec.split('/').filter((part) => part !== '')
  if (parts.length === 0) return ''
  if (parts[0].startsWith('@')) return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : parts[0]
  return parts[0]
}

/**
 * THE PACKAGE NAMES THIS PROCESS ALREADY READ FROM THE DISK.
 *
 * ONE PACKAGE, ONE READ. The answer is cached per directory and per file
 * system, so a host with two hundred loaded plugins reads a package's
 * `package.json` once - not once per question, and not once per label.
 */
const PACKAGE_NAME_CACHE = new WeakMap()

/**
 * @param {object} fsLike
 * @returns {Map<string, string>}
 */
function packageNameCacheFor(fsLike) {
  let cache = PACKAGE_NAME_CACHE.get(fsLike)
  if (cache === undefined) {
    cache = new Map()
    PACKAGE_NAME_CACHE.set(fsLike, cache)
  }
  return cache
}

/**
 * THE `name` FIELD OF THE package.json IN THAT DIRECTORY.
 *
 * @param {string} dir
 * @param {object} fsLike
 * @returns {string} the name, or an empty string when it cannot be read
 */
function packageNameInDir(dir, fsLike) {
  if (dir === '') return ''
  const cache = packageNameCacheFor(fsLike)
  const cached = cache.get(dir)
  if (cached !== undefined) return cached
  const manifest = readJsonFile(path.join(dir, 'package.json'), fsLike)
  const name = manifest !== null && typeof manifest.name === 'string' ? manifest.name.trim() : ''
  cache.set(dir, name)
  return name
}

/**
 * THE PACKAGE NAME THE FILE THE HOST LOADED BELONGS TO.
 *
 * @param {string} file
 * @param {object} fsLike
 * @returns {string}
 */
function packageNameOfFile(file, fsLike) {
  if (file === '') return ''
  // THE BOUNDARY (2026-12-07). Walking up from a path that is not absolute on
  // THIS platform escapes the path it was given: on POSIX a Windows-shaped
  // `C:/plugins/x/index.js` walks `C:/plugins/x` -> `C:/plugins` -> `C:` -> `.`
  // and reads the `package.json` of whatever directory the process happens to
  // run in - the suite's own repository, in the case that found this. A path
  // that cannot be trusted to stay inside its own package names nothing from
  // the disk; the host's own word is the fallback.
  if (!path.isAbsolute(file)) return ''
  let dir = path.dirname(file)
  for (let level = 0; level < 4; level += 1) {
    const name = packageNameInDir(dir, fsLike)
    if (name !== '') return name
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return ''
}

/**
 * THE PACKAGE A LOADER ENTRY REALLY IS.
 *
 * THREE FACTS, IN THE ORDER THEY ARE BELIEVED:
 *
 *   1. THE DISK. A package's own `package.json` says what it is called. The
 *      file the host loaded points at that package; when the host does not
 *      give a file, the profile's installed copy does - and it is found by
 *      the MODULE the host loaded, never by the label.
 *   2. THE HOST'S OWN WORD. The module the host loaded IS the package it
 *      loaded, reduced to its package part (`@scope/pkg/tools` -> `@scope/pkg`).
 *   3. NOTHING. Then there is no package name to be had.
 *
 * IT NEVER THROWS AND IT NEVER GUESSES: a package that cannot be read is a
 * package that is not there, and the answer falls back to the host's word.
 *
 * @param {any} entry a loader entry or a snapshot record
 * @param {{ profileDir?: string, fsLike?: object }} [input]
 * @returns {string} the package name, or an empty string
 */
export function packageNameOfEntry(entry, input = {}) {
  const settings = input !== null && typeof input === 'object' ? input : {}
  const fsLike = settings.fsLike !== null && typeof settings.fsLike === 'object' ? settings.fsLike : fsDefault
  const profileDir = dirOf(settings.profileDir)
  if (entry === null || typeof entry !== 'object') return ''
  const name = packageNameOfFile(entryFileOf(entry), fsLike)
  if (name !== '') return name
  const spec = moduleSpecOf(entry)
  const pkg = packagePartOf(spec)
  if (profileDir !== '' && pkg !== '' && !pkg.includes(':')) {
    const installed = packageNameInDir(path.join(profileDir, 'node_modules', ...pkg.split('/')), fsLike)
    if (installed !== '') return installed
  }
  return pkg
}

/**
 * Photograph the loader entries: which plugin runs which fiber.
 *
 * The uid is the whole point: the host allocates a NEW uid for every new
 * plugin instance, so a changed uid means the plugin was replaced. The
 * snapshot is a plain Map so it can be compared with another one.
 *
 * @param {unknown} loader the loader service
 * @returns {Map<string, { uid: number|null, label: string }>}
 */
export function readLoaderSnapshot(loader) {
  const snapshot = new Map()
  if (!loader || typeof loader.entries !== 'function') return snapshot
  let entries = null
  try {
    entries = loader.entries()
  } catch {
    return snapshot
  }
  if (entries === null || typeof entries[Symbol.iterator] !== 'function') return snapshot
  try {
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') continue
      const id = typeof entry.id === 'string' && entry.id !== '' ? entry.id : null
      if (id === null) continue
      const fiber = entry.fiber
      const uid = fiber && typeof fiber.uid === 'number' ? fiber.uid : null
      snapshot.set(id, {
        uid,
        label: pluginLabel(entry, id),
        spec: moduleSpecOf(entry),
        file: entryFileOf(entry),
      })
    }
  } catch {
    // A loader that throws half way gives what it gave: a partial snapshot is
    // still a snapshot, and an empty one only means "nothing can be said".
  }
  return snapshot
}

/**
 * WHICH PLUGINS WERE SWAPPED BETWEEN TWO SNAPSHOTS?
 *
 * A plugin counts as replaced when its uid changed (a new instance runs), when
 * it appeared (it was added) or when it disappeared (it was removed).
 *
 * @param {Map<string, { uid: number|null, label: string }>} before
 * @param {Map<string, { uid: number|null, label: string }>} after
 * @returns {string[]} the names, sorted
 */
export function replacedPlugins(before, after) {
  const names = []
  const seen = new Set()
  const push = (record) => {
    // THE PACKAGE NAME, NOT THE LABEL: the host calls a plugin it loaded
    // from a profile bundle `include:<line id>`, and that is not a name
    // anybody can use.
    const label = record !== null && typeof record === 'object' && typeof record.label === 'string'
      ? record.label.trim()
      : ''
    const name = packageNameOfEntry(record) || label
    if (name === '' || seen.has(name)) return
    seen.add(name)
    names.push(name)
  }
  const first = before instanceof Map ? before : new Map()
  const second = after instanceof Map ? after : new Map()
  for (const [id, entry] of second) {
    const was = first.get(id)
    if (was === undefined) {
      push(entry)
      continue
    }
    if (was.uid !== entry.uid) push(entry)
  }
  for (const [id, entry] of first) {
    if (!second.has(id)) push(entry)
  }
  return names.sort()
}

/**
 * THE LOADER ENTRIES AS THEY WERE THE LAST TIME THIS PLUGIN LOOKED.
 *
 * For every entry: the uid it ran, and when it was seen. The uid ALONE
 * cannot answer "did the change take effect", because THE HOST'S OWN FILE
 * WATCHER may have swapped the plugin before this call even started - so "the
 * uid did not change during THIS reload" says nothing about whether the new
 * code is running. What answers it is the uid the plugin ran LAST TIME: if it
 * is the same now, the plugin has been running that very instance all along,
 * and a file written since then is not live.
 *
 * @returns {Record<string, { uid: number|null, at: number }>}
 */
export function readSwapState() {
  try {
    const value = globalThis[APPLY_SWAP_STATE_KEY]
    if (value === null || typeof value !== 'object') return {}
    return value
  } catch {
    return {}
  }
}

/**
 * REMEMBER THE LOADER ENTRIES AS THEY ARE NOW.
 *
 * ONLY THE ENTRIES THAT CHANGED ARE MOVED. An entry that still runs the same
 * instance keeps the moment it was last seen, because that moment is exactly
 * what says "a file written after it is not live yet" - moving it would make
 * a stale plugin look fresh.
 *
 * @param {Map<string, { uid: number|null, label: string }>} snapshot
 * @param {number} [at] when the entries were looked at
 * @returns {Record<string, { uid: number|null, at: number }>}
 */
export function rememberSwapState(snapshot, at = Date.now()) {
  const state = readSwapState()
  if (!(snapshot instanceof Map)) return state
  for (const [id, entry] of snapshot) {
    const known = state[id]
    if (known !== null && typeof known === 'object' && known.uid === entry.uid) continue
    state[id] = { uid: entry.uid, at }
  }
  try {
    globalThis[APPLY_SWAP_STATE_KEY] = state
  } catch {
    // A host that refuses the write is not a reason to fail the change.
  }
  return state
}

/**
 * HAS THIS PROCESS ALREADY ESCALATED ONCE?
 *
 * The escalation is a ONE-WAY door in one process: "reload -> it did not
 * take effect -> restart" must not become "reload -> it did not take effect
 * -> restart -> reload -> ...".
 *
 * @returns {boolean}
 */
export function escalationRecorded() {
  try {
    return globalThis[APPLY_ESCALATED_KEY] === true
  } catch {
    return false
  }
}

/**
 * MARK THIS PROCESS AS HAVING ESCALATED ONCE.
 */
export function recordEscalation() {
  try {
    globalThis[APPLY_ESCALATED_KEY] = true
  } catch {
    // A host that refuses the write is not a reason to fail the change.
  }
}

/**
 * THE NAMES OF THE PLUGINS A LOADER SNAPSHOT HOLDS.
 *
 * @param {Map<string, { uid: number|null, label: string }>} snapshot
 * @returns {string[]}
 */
export function labelsOf(snapshot) {
  const labels = []
  if (!(snapshot instanceof Map)) return labels
  for (const entry of snapshot.values()) {
    const label = entry && typeof entry.label === 'string' ? entry.label : ''
    if (label !== '') labels.push(label)
  }
  return labels
}

/**
 * THE PREFIX THE HOST PUTS ON A BUNDLE PLUGIN'S LOADER LABEL.
 *
 * A plugin the host loaded as part of a profile bundle is labelled
 * `include:<package>`. The package name itself never carries this prefix,
 * so the two have to be unwrapped before they are compared.
 */
const APPLY_INCLUDE_PREFIX = 'include:'

/**
 * THE PACKAGE NAME INSIDE A LOADER LABEL.
 *
 * @param {string} value
 * @returns {string} the name without the bundle prefix
 */
function stripIncludePrefix(value) {
  if (typeof value !== 'string') return ''
  return value.startsWith(APPLY_INCLUDE_PREFIX)
    ? value.slice(APPLY_INCLUDE_PREFIX.length)
    : value
}

/**
 * DOES THIS LOADER LABEL NAME THAT PACKAGE?
 *
 * The loader knows a plugin by the folder it was loaded from, so a scoped
 * package (`@scope/name`) arrives as `name`. A plugin loaded as part of a
 * profile bundle arrives as `include:name`. Both wrappers are taken off
 * before the two names are compared, so the same plugin is recognized
 * whichever way the host loaded it.
 *
 * @param {string} label
 * @param {string} name
 * @returns {boolean}
 */
function labelNamesPackage(label, name) {
  const bareLabel = stripIncludePrefix(label)
  const bareName = stripIncludePrefix(name)
  if (bareLabel === '' || bareName === '') return false
  if (bareLabel === bareName) return true
  const parts = bareName.split('/')
  return bareLabel === parts[parts.length - 1]
}

/**
 * DOES A PACKAGE NAME NAME THAT PACKAGE?
 *
 * A scoped package has two spellings (`@scope/name` and `name`) and both
 * name the same package.
 *
 * @param {string} packageName
 * @param {string} name
 * @returns {boolean}
 */
function packageNameMatches(packageName, name) {
  if (typeof packageName !== 'string' || packageName === '') return false
  if (typeof name !== 'string' || name === '') return false
  if (packageName === name) return true
  const packageTail = packageName.split('/').pop()
  const nameTail = name.split('/').pop()
  return packageTail === nameTail
}

/**
 * Does this loader entry belong to that plugin?
 *
 * THE FACTS, IN THE ORDER THEY ARE BELIEVED:
 *
 *   1. THE PACKAGE NAME - the `name` in the package's own package.json (the
 *      disk), or the module the host loaded when the disk says nothing.
 *   2. THE MODULE THE HOST LOADED - a deep import (`pkg/tools`) still names
 *      its package.
 *   3. THE LABEL - the old string comparison, kept as the degraded way: it
 *      is all there is when the host told us nothing else.
 *
 * @param {{ label?: string, spec?: string, file?: string }} entry
 * @param {string} name
 * @param {{ profileDir?: string, fsLike?: object }} [input]
 * @returns {boolean}
 */
export function entryMatchesName(entry, name, input = {}) {
  if (typeof name !== 'string' || name === '') return false
  if (entry === null || typeof entry !== 'object') return false
  if (packageNameMatches(packageNameOfEntry(entry, input), name)) return true
  const spec = moduleSpecOf(entry)
  if (spec !== '' && (spec === name || packagePartOf(spec) === name)) return true
  const label = typeof entry.label === 'string' ? entry.label : ''
  return labelNamesPackage(label, name)
}

/**
 * THE PROFILE DIRECTORY OF THE RUNNING HOST.
 *
 * The host's own `profileContext` first - it is the directory the host's hot
 * reload compares against, so it is the truth. The environment variables are
 * the fallback for a host that does not expose it.
 *
 * @param {unknown} ctx
 * @param {object} [fsLike]
 * @returns {string} the directory, or an empty string
 */
export function profileDirOf(ctx, fsLike = fsDefault) {
  const profile = serviceOf(ctx, 'profileContext')
  const dir = profile !== null && typeof profile === 'object' && typeof profile.dir === 'string'
    ? profile.dir.trim()
    : ''
  if (dir !== '' && isDirectory(fsLike, dir)) return dir
  return resolveProfileDir(process.env, fsLike)
}

/**
 * THE RUNTIME FILES OF A PLUGIN, PLUS THE FILE IT IS LOADED FROM.
 *
 * The runtime files are the ones the host's own comparison watches; the entry
 * file is the one the plugin is loaded through, so a change to it is a change
 * to the code that runs.
 *
 * @param {string} dir the plugin's package root
 * @param {object} [fsLike]
 * @returns {string[]} relative paths, sorted
 */
export function pluginRuntimeFiles(dir, fsLike = fsDefault) {
  const root = dirOf(dir)
  const files = collectRuntimeFiles(root, fsLike)
  if (root === '') return files
  const manifest = readJsonFile(path.join(root, 'package.json'), fsLike)
  const main = manifest !== null && typeof manifest.main === 'string' && manifest.main.trim() !== ''
    ? manifest.main.trim()
    : 'index.js'
  const entry = main.replace(/^[.][\\/]/, '')
  if (entry !== '' && !files.includes(entry)) files.push(entry)
  return files.sort()
}

/**
 * WHEN WAS THE LAST OF THIS PLUGIN'S FILES WRITTEN?
 *
 * @param {string} dir the plugin's package root
 * @param {object} [fsLike]
 * @returns {number} the newest modification time in epoch milliseconds, or 0
 */
export function newestFileTime(dir, fsLike = fsDefault) {
  const root = dirOf(dir)
  if (root === '') return 0
  let newest = 0
  for (const relative of pluginRuntimeFiles(root, fsLike)) {
    const stat = statOf(fsLike, path.join(root, relative))
    if (stat === null) continue
    if (stat.mtimeMs > newest) newest = stat.mtimeMs
  }
  return newest
}

/**
 * WHICH PLUGINS HAVE CODE ON DISK THAT IS NEWER THAN WHAT RAN?
 *
 * THE EXPECTATION OF THE RELOAD, READ FROM THE DISK - the same place the
 * host reads it from. A plugin whose runtime files were written after this
 * plugin last looked at it SHOULD have been swapped by the reload; whether it
 * was is the loader's answer, not this one's.
 *
 * IT NEVER THROWS AND IT NEVER BLOCKS: a fact that cannot be read is a fact
 * that is not there.
 *
 * @param {{ ctx?: unknown, labels?: string[], entries?: Map<string, object>|object[], fsLike?: object }} [input]
 * @returns {{ ok: boolean, changed: Map<string, number>, note: string }}
 */
export function changedSinceLastLook(input = {}) {
  const settings = input !== null && typeof input === 'object' ? input : {}
  const fsLike = settings.fsLike !== null && typeof settings.fsLike === 'object' ? settings.fsLike : fsDefault
  const labels = Array.isArray(settings.labels) ? settings.labels : []
  const out = { ok: false, changed: new Map(), note: '' }
  try {
    if (labels.length === 0) {
      out.note = '宿主没有报出任何已加载的插件，没有可比的对象'
      return out
    }
    const profileDir = profileDirOf(settings.ctx, fsLike)
    if (profileDir === '') {
      out.note = '这台宿主的 profile 目录没有问出来，没法知道哪些插件的代码变了'
      return out
    }
    const sources = readLocalPluginSources(profileDir, fsLike)
    if (sources.size === 0) {
      out.note = 'profile 的依赖里没有指向本机目录的插件（file: / link:），没有可比的对象'
      return out
    }
    const known = settings.entries !== undefined && settings.entries !== null
      ? settings.entries
      : new Set(labels.map((label) => String(label)))
    let counted = 0
    for (const [name, info] of sources) {
      if (counted >= APPLY_INSPECT_MAX_PLUGINS) break
      const dir = dirOf(info.sourceDir)
      if (dir === '') continue
      // The host knows a plugin by the package it loaded, not by the
      // configuration line id it was given. Both spellings are accepted.
      if (!labelMatches(known, name, { profileDir, fsLike }) && !labelMatches(known, path.basename(dir), { profileDir, fsLike })) continue
      counted += 1
      const newest = newestFileTime(dir, fsLike)
      if (newest <= 0) continue
      out.changed.set(name, newest)
      const folder = path.basename(dir)
      if (folder !== '' && folder !== name) out.changed.set(folder, newest)
    }
    out.ok = true
    return out
  } catch (error) {
    out.ok = false
    out.changed = new Map()
    out.note = `看哪些插件的代码变了的时候出错了：${errorText(error)}`
    return out
  }
}

/**
 * THE PLUGINS THAT ARE STILL RUNNING THE OLD CODE.
 *
 * A plugin is stale when all three of these hold:
 *
 *   1. its files on disk were written after this plugin last looked at it,
 *   2. it runs the very same instance it ran then (the uid did not change),
 *   3. the uid is there to compare - without one, nothing can be said.
 *
 * The host's own watcher may have swapped the plugin before the reload even
 * started: then the uid is NOT the one from the last look, the new code IS
 * running, and this plugin is not stale. That is the difference between "the
 * reload did nothing" (normal - the watcher got there first) and "the change
 * is not live" (the failure this tool has to catch).
 *
 * @param {{ snapshot?: Map<string, { uid: number|null, label: string, spec?: string, file?: string }>, state?: object, changed?: Map<string, number>, profileDir?: string, fsLike?: object }} [input]
 * @returns {string[]} the names of the stale plugins, sorted
 */
export function stalePlugins(input = {}) {
  const settings = input !== null && typeof input === 'object' ? input : {}
  const snapshot = settings.snapshot instanceof Map ? settings.snapshot : new Map()
  const state = settings.state !== null && typeof settings.state === 'object' ? settings.state : {}
  const changed = settings.changed instanceof Map ? settings.changed : new Map()
  const profileDir = dirOf(settings.profileDir)
  const fsLike = settings.fsLike !== null && typeof settings.fsLike === 'object' ? settings.fsLike : fsDefault
  const stale = new Set()
  for (const [name, newest] of changed) {
    if (!Number.isFinite(newest)) continue
    for (const [id, entry] of snapshot) {
      if (!entryMatchesName(entry, name, { profileDir, fsLike })) continue
      const known = state[id]
      if (known === null || typeof known !== 'object') continue
      if (!Number.isFinite(known.at)) continue
      if (entry.uid === null || known.uid === null) continue
      if (known.uid !== entry.uid) continue
      if (newest <= known.at) continue
      stale.add(name)
    }
  }
  return [...stale].sort()
}

/**
 * THE CLIENT GRAPH: WHAT THE PAGE IS RUNNING RIGHT NOW.
 *
 * "A plugin was replaced" is NOT the same question as "does the page have to
 * be refreshed". A plugin can be replaced on the host side while its
 * interface bundle stays byte for byte the same - the page is then already
 * running the right code, and a refresh would throw away the draft the user
 * has not sent yet.
 *
 * THE HOST ANSWERS THE PRECISE QUESTION ITSELF: `ctx.clientModules.graph()`
 * is the composed client graph, and every row carries the `rev` of its
 * bundle - a revision derived from that bundle's mtime, ctime and size. A row
 * that appeared or disappeared means the page's module list changed; a row
 * whose `rev` changed means the bytes the page runs changed. Either one means
 * "refresh"; neither means "do not".
 *
 * WHEN THE GRAPH CANNOT BE READ the answer DEGRADES to the coarse rule - "a
 * plugin was replaced, so refresh" - and SAYS SO, because a coarse answer must
 * never be passed off as a precise one.
 */

/**
 * Read the client graph into a plain `id -> rev` map.
 *
 * Everything that can go wrong here - no such service, a service that throws,
 * a shape this plugin does not recognise - answers `{ ok: false }` with the
 * reason in words. The caller then knows it is looking at a DEGRADED answer
 * and can say so to the user.
 *
 * @param {unknown} ctx the live host context
 * @returns {{ ok: boolean, entries: Map<string, string>|null, reason: string }}
 */
export function readClientGraph(ctx) {
  const service = serviceOf(ctx, 'clientModules')
  if (!service || typeof service.graph !== 'function') {
    return { ok: false, entries: null, reason: '这台宿主没有客户端图服务（ctx.clientModules）' }
  }
  let graph = null
  try {
    graph = service.graph()
  } catch (error) {
    return { ok: false, entries: null, reason: `读客户端图时宿主报错：${errorText(error)}` }
  }
  if (graph === null || typeof graph !== 'object') {
    return { ok: false, entries: null, reason: '客户端图不是一个对象' }
  }
  const list = graph.entries
  if (!Array.isArray(list)) {
    return { ok: false, entries: null, reason: '客户端图里没有 entries 列表' }
  }
  const entries = new Map()
  for (const item of list) {
    if (item === null || typeof item !== 'object') {
      return { ok: false, entries: null, reason: '客户端图的条目不是一个对象' }
    }
    const id = typeof item.id === 'string' ? item.id : ''
    const rev = typeof item.rev === 'string' ? item.rev : ''
    // A row without a revision is a shape this plugin does not understand.
    // Treating it as "nothing changed" would be a LIE about the page.
    if (id === '' || rev === '') {
      return { ok: false, entries: null, reason: '客户端图的条目没有 id 或 rev' }
    }
    entries.set(id, rev)
  }
  return { ok: true, entries, reason: '' }
}

/**
 * WHAT CHANGED IN THE CLIENT GRAPH?
 *
 * @param {Map<string, string>} before the graph before the reload
 * @param {Map<string, string>} after the graph after the reload
 * @returns {{ added: string[], removed: string[], revised: string[], changed: boolean }}
 */
export function compareClientGraphs(before, after) {
  const first = before instanceof Map ? before : new Map()
  const second = after instanceof Map ? after : new Map()
  const added = []
  const removed = []
  const revised = []
  for (const [id, rev] of second) {
    const was = first.get(id)
    if (was === undefined) added.push(id)
    else if (was !== rev) revised.push(id)
  }
  for (const id of first.keys()) {
    if (!second.has(id)) removed.push(id)
  }
  return {
    added: added.sort(),
    removed: removed.sort(),
    revised: revised.sort(),
    changed: added.length + removed.length + revised.length > 0,
  }
}

/**
 * DOES THE PAGE HAVE TO BE REFRESHED?
 *
 * The precise answer comes from the client graph: any row added, removed or
 * carrying a new revision means the page runs different bytes and has to be
 * refreshed. Nothing changed means the page is fine exactly as it is.
 *
 * When the graph could not be read the answer DEGRADES to the coarse rule -
 * "a plugin was replaced, so refresh" - and carries the reason, so the model
 * can tell the user that this time the answer is a rough one.
 *
 * @param {object} input
 * @param {{ ok: boolean, entries: Map<string,string>|null, reason: string }} [input.before]
 * @param {{ ok: boolean, entries: Map<string,string>|null, reason: string }} [input.after]
 * @param {string[]} [input.replaced] the plugins the host swapped
 * @returns {{ mode: 'precise'|'degraded', refresh: boolean, changed: boolean, added: string[], removed: string[], revised: string[], reason: string }}
 */
export function decidePageRefresh({ before, after, replaced } = {}) {
  const names = Array.isArray(replaced) ? replaced.filter((name) => typeof name === 'string') : []
  const readable = (side) => side !== null && typeof side === 'object' && side.ok === true && side.entries instanceof Map
  if (!readable(before) || !readable(after)) {
    const why = !readable(before)
      ? (before && typeof before.reason === 'string' ? before.reason : '读不到重载前的客户端图')
      : (after && typeof after.reason === 'string' ? after.reason : '读不到重载后的客户端图')
    return {
      mode: 'degraded',
      refresh: names.length > 0,
      changed: false,
      added: [],
      removed: [],
      revised: [],
      reason: why,
    }
  }
  const diff = compareClientGraphs(before.entries, after.entries)
  return {
    mode: 'precise',
    refresh: diff.changed,
    changed: diff.changed,
    added: diff.added,
    removed: diff.removed,
    revised: diff.revised,
    reason: '',
  }
}

/**
 * THE DECISION IN ONE SENTENCE, in the words a person can act on.
 *
 * @param {ReturnType<typeof decidePageRefresh>} decision
 * @returns {string}
 */
export function describePageRefresh(decision) {
  if (decision === null || typeof decision !== 'object') return ''
  if (decision.mode === 'degraded') {
    const tail = decision.refresh === true
      ? '有插件被替换，按粗判要刷新页面。'
      : '没有插件被替换，按粗判不刷新页面。'
    return `页面要不要刷新：这次是粗判（${decision.reason}）。${tail}`
  }
  if (decision.changed !== true) {
    return '页面要不要刷新：界面产物一个字节都没变，不用刷新——输入框里没发出去的草稿不会丢。'
  }
  const parts = []
  if (decision.added.length > 0) parts.push(`新增：${decision.added.join('、')}`)
  if (decision.removed.length > 0) parts.push(`消失：${decision.removed.join('、')}`)
  if (decision.revised.length > 0) parts.push(`产物更新：${decision.revised.join('、')}`)
  return `页面要不要刷新：界面产物变了（${parts.join('；')}），要刷新。`
}

/**
 * LET THE HOST FINISH ITS OWN BOOKKEEPING.
 *
 * The host recomposes the client graph in a microtask after a plugin is
 * replaced, so the graph read straight after the reload can still be the OLD
 * one. One macrotask of waiting is enough for those microtasks to run, and it
 * costs the user nothing.
 *
 * @returns {Promise<void>}
 */
function settle() {
  return new Promise((resolve) => {
    if (typeof setImmediate === 'function') setImmediate(resolve)
    else setTimeout(resolve, 0)
  })
}

/**
 * The model's own account of the change, cleaned up.
 *
 * @param {unknown} value
 * @returns {string[]}
 */
export function normalizeChanges(value) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const name = item.trim()
    if (name === '' || out.includes(name)) continue
    out.push(name)
  }
  return out
}

/**
 * The gear this call asked for.
 *
 * Nothing asked for (or a value that is not a gear) means `auto`: the
 * automatic routing, unchanged. `asked` says whether the caller named a gear
 * at all, so the answer can say "this ran on the gear you picked" - and only
 * then.
 *
 * @param {unknown} value
 * @returns {{ mode: 'auto'|'reload'|'refresh'|'restart', asked: boolean, raw: string }}
 */
export function normalizeMode(value) {
  const raw = typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (raw === '') return { mode: 'auto', asked: false, raw: '' }
  if (!APPLY_MODES.includes(raw)) return { mode: 'auto', asked: false, raw }
  return { mode: raw, asked: true, raw }
}

/**
 * The host's `pending` list, in the shape the answer declares.
 *
 * @param {unknown} value
 * @returns {{ url: string, reason: string }[]}
 */
export function normalizePending(value) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const item of value) {
    if (!item || typeof item !== 'object') continue
    const url = typeof item.url === 'string' ? item.url : ''
    const reason = typeof item.reason === 'string' ? item.reason : ''
    out.push({ url, reason })
  }
  return out
}

/**
 * THE HOST-WIDE BUCKET OF THE LEDGER (2026-12-13, restart cycle, step 3).
 *
 * A need that is not about one plugin - the host's own reason for wanting a
 * new process - is recorded under this name, so the ledger holds ONE entry for
 * it and the attribution can ask "does the process already owe this?".
 */
export const HOST_WIDE_NEED = '*'

/**
 * THE FILE PATH OF A MODULE URL (2026-12-13, restart cycle, step 3).
 *
 * @param {string} url
 * @returns {string} the path, or '' when the url does not name a file
 */
function filePathOf(url) {
  try {
    return fileURLToPath(url)
  } catch {
    return ''
  }
}

/**
 * WHAT WAS WRITTEN ON DISK DURING THIS CALL (2026-12-13, restart cycle, step 3).
 *
 * "During this call" is measured against the moment the call started: a file
 * whose newest version is OLDER than that was written before the call, so it
 * is not this call's doing. The caller's own edit usually is - and the ledger
 * (what the process already owes) is what says so.
 *
 * @param {{ changed?: Map<string, number>, urls?: string[], since?: number }} [input]
 *   `changed` is the disk check's map (plugin name -> newest file time);
 *   `urls` are the module urls the host named.
 * @returns {Set<string>} the names written during the window (plugin names and module urls)
 */
export function writtenDuring(input = {}) {
  const settings = input !== null && typeof input === 'object' ? input : {}
  const since = Number.isFinite(settings.since) ? settings.since : 0
  const out = new Set()
  const changed = settings.changed instanceof Map ? settings.changed : new Map()
  for (const [name, at] of changed) {
    if (!Number.isFinite(at) || at <= since) continue
    out.add(name)
  }
  for (const url of Array.isArray(settings.urls) ? settings.urls : []) {
    if (typeof url !== 'string' || url === '') continue
    const file = filePathOf(url)
    if (file === '') continue
    try {
      const stat = fsDefault.statSync(file)
      if (Number.isFinite(stat.mtimeMs) && stat.mtimeMs > since) out.add(url)
    } catch {
      // A file that cannot be read is a fact that is not there.
    }
  }
  return out
}

/**
 * THE LEFTOVER, SPLIT INTO TWO BUCKETS (2026-12-13, restart cycle, step 3).
 *
 * THE VERDICT OF A CALL IS ABOUT THAT CALL. The leftovers the host reports can
 * belong to somebody else - another conversation queued a restart, another
 * session's plugin was upgraded - and judging them as THIS call's failure is
 * the lie this split removes.
 *
 * ONE RULE, IN ONE PLACE:
 *
 *   A PENDING MODULE is MINE when the process does not already owe it - the
 *   ledger of the pending cycle does not name it. It is NEW: nobody has
 *   reported it yet, so this call is the one that has to settle it.
 *
 *   THE HOST-WIDE REASON is MINE when the process does not already owe it
 *   AND this call's own change did not go through (the reload swapped
 *   nothing while the disk did change): the reason exists because of this
 *   call.
 *
 *   A MANIFEST is MINE when the process does not already owe it AND this call
 *   is involved with that plugin: it swapped the plugin, the plugin's files
 *   were written during this call, or the plugin's source is in play at all
 *   (the loader still holds the manifest it read at startup).
 *
 *   Everything else is THEIRS: the ledger already owes it, or a cycle is
 *   pending and this call cannot name it as its own doing - the new process
 *   that cycle will bring settles it either way.
 *
 * @param {object} input
 * @param {{url: string, reason: string}[]} [input.pending] the host's pending modules
 * @param {string|null} [input.restartReason] the host's host-wide reason
 * @param {{name: string, touched?: boolean, touchedAt?: number, manifestAt?: number}[]} [input.manifestChanged] the plugins whose manifest was written
 * @param {string[]} [input.replaced] the plugins THIS call swapped
 * @param {{plugin: string, kind: string}[]} [input.ledger] what the pending cycle already owes
 * @param {boolean} [input.cyclePending] whether a restart cycle is pending
 * @param {number} [input.since] when this call started (the window of "this call")
 * @param {Set<string>|string[]} [input.diskChanged] what was written during this call's window
 * @returns {{ mine: { pending: object[], restartReason: string|null, manifest: object[] }, theirs: { pending: object[], restartReason: string|null, manifest: object[] } }}
 */
export function attributeLeftover(input = {}) {
  const settings = input !== null && typeof input === 'object' ? input : {}
  const pending = normalizePending(settings.pending)
  const restartReason = typeof settings.restartReason === 'string' && settings.restartReason !== ''
    ? settings.restartReason
    : null
  const manifest = []
  const manifestNames = new Set()
  for (const record of Array.isArray(settings.manifestChanged) ? settings.manifestChanged : []) {
    const name = record !== null && typeof record === 'object' && typeof record.name === 'string' ? record.name : ''
    if (name === '' || manifestNames.has(name)) continue
    manifestNames.add(name)
    manifest.push(record)
  }
  const replaced = []
  for (const name of Array.isArray(settings.replaced) ? settings.replaced : []) {
    if (typeof name !== 'string' || name === '') continue
    if (!replaced.includes(name)) replaced.push(name)
  }
  const ledger = Array.isArray(settings.ledger) ? settings.ledger : []
  const diskChanged = settings.diskChanged instanceof Set
    ? settings.diskChanged
    : new Set(Array.isArray(settings.diskChanged) ? settings.diskChanged : [])
  const since = Number.isFinite(settings.since) ? settings.since : 0
  // DOES THE PENDING CYCLE ALREADY OWE IT? The ledger is the one book of the
  // process' debts, and this is the only question asked about it here.
  const owed = (plugin, kind) => ledger.some((need) => (
    need !== null
    && typeof need === 'object'
    && need.plugin === plugin
    && need.kind === kind
  ))
  // A CYCLE IS PENDING: then something else is already going to bring the new
  // process, and a leftover this call cannot name is that cycle's business.
  const cyclePending = settings.cyclePending === true
  // THE RELOAD SWAPPED NOTHING: this call's change is not live yet, so a
  // leftover that only a new process can settle belongs to this call.
  const swappedNothing = replaced.length === 0
  // A PLUGIN WHOSE FILES WERE WRITTEN DURING THIS CALL: the change is on the
  // disk and this call put it there.
  const touchedDuringCall = (record) => (
    since > 0
    && (
      (Number.isFinite(record.touchedAt) && record.touchedAt >= since)
      || (Number.isFinite(record.manifestAt) && record.manifestAt >= since)
    )
  )
  const mine = { pending: [], restartReason: null, manifest: [] }
  const theirs = { pending: [], restartReason: null, manifest: [] }
  for (const item of pending) {
    // THE MODULE IS NEW: nobody owes it yet, so this call is the one that has
    // to settle it - unless this call swapped code and cannot name it.
    const evidence = diskChanged.has(item.url) || swappedNothing
    if (!owed(item.url, 'code') && (!cyclePending || evidence)) mine.pending.push(item)
    else theirs.pending.push(item)
  }
  if (restartReason !== null) {
    // THE HOST-WIDE REASON IS NOT ABOUT ONE PLUGIN: there is no file of it to
    // watch, so it belongs to whoever found it first - unless this call is
    // the one whose change did not go through.
    const evidence = swappedNothing && diskChanged.size > 0
    if (!owed(HOST_WIDE_NEED, 'code') && (!cyclePending || evidence)) mine.restartReason = restartReason
    else theirs.restartReason = restartReason
  }
  for (const record of manifest) {
    const name = record.name
    // THE PLUGIN THIS CALL IS INVOLVED WITH: it swapped the plugin, or the
    // plugin's source or manifest was written during this call. Then the
    // change is this call's - and it needs a new process, because the loader
    // still holds the manifest it read at startup.
    const evidence = replaced.includes(name)
      || diskChanged.has(name)
      || touchedDuringCall(record)
      || record.touched === true
    if (!owed(name, 'manifest') && (!cyclePending || evidence)) mine.manifest.push(record)
    else theirs.manifest.push(record)
  }
  return { mine, theirs }
}

/**
 * WHAT THE PROCESS STILL OWES, IN THE LEDGER'S SHAPE (2026-12-13, restart cycle, step 3).
 *
 * The shape is the contract between this file and the ledger in
 * lib/checkpoint.js: `{ plugin, kind, reason }`. The de-duplication happens on
 * the other side of that door (one key function, one place).
 *
 * @param {{ pending?: object[], restartReason?: string|null, manifestChanged?: object[], drifted?: object[] }} [input]
 * @returns {{plugin: string, kind: string, reason: string|null}[]}
 */
export function processNeedsFrom(input = {}) {
  const settings = input !== null && typeof input === 'object' ? input : {}
  const out = []
  const push = (plugin, kind, reason) => {
    if (typeof plugin !== 'string' || plugin === '') return
    if (out.some((need) => need.plugin === plugin && need.kind === kind)) return
    out.push({
      plugin,
      kind,
      reason: typeof reason === 'string' && reason !== '' ? reason : null,
    })
  }
  for (const item of normalizePending(settings.pending)) push(item.url, 'code', item.reason)
  if (typeof settings.restartReason === 'string' && settings.restartReason !== '') {
    push(HOST_WIDE_NEED, 'code', settings.restartReason)
  }
  for (const record of Array.isArray(settings.manifestChanged) ? settings.manifestChanged : []) {
    if (record !== null && typeof record === 'object' && typeof record.name === 'string') {
      push(record.name, 'manifest', 'the manifest was written under this process')
    }
  }
  for (const record of Array.isArray(settings.drifted) ? settings.drifted : []) {
    if (record !== null && typeof record === 'object' && typeof record.name === 'string') {
      push(record.name, 'drift', 'the installed copy differs from the source directory')
    }
  }
  return out
}

/** A readable text for anything that was thrown. */
function errorText(error) {
  if (error === null || error === undefined) return 'unknown error'
  if (typeof error === 'string') return error
  const message = typeof error.message === 'string' ? error.message : ''
  return message !== '' ? message : String(error)
}

/**
 * THE KIND OF ONE APPLY (2026-12-13, restart cycle, step 4).
 *
 * THE THREE NAMES COME FROM ONE PLACE: `PROCESS_NEED_KINDS` in
 * lib/checkpoint.js - the same list the ledger of the pending cycle and
 * `continuum_status` use. A fourth name would be a second vocabulary.
 *
 * - `manifest`: a plugin's package.json was written under this process, so the
 *   change needs a NEW PROCESS;
 * - `drift`: the installed copy differs from the source directory, so the
 *   change needs a REINSTALL;
 * - `code`: everything else - the change is code, and a reload carries it.
 *
 * @param {{ manifestChanged?: object[], drifted?: object[], pending?: object[] }} [input]
 * @returns {string} one of `PROCESS_NEED_KINDS`
 */
export function applyKindOf(input = {}) {
  const settings = input !== null && typeof input === 'object' ? input : {}
  const manifest = Array.isArray(settings.manifestChanged) ? settings.manifestChanged : []
  const drifted = Array.isArray(settings.drifted) ? settings.drifted : []
  if (manifest.length > 0) return PROCESS_NEED_KINDS[0]
  if (drifted.length > 0) return PROCESS_NEED_KINDS[2]
  return PROCESS_NEED_KINDS[1]
}

/**
 * THE PACKAGE A FILE BELONGS TO, READ FROM THE PATH ALONE.
 *
 * The host loads a plugin from `.../node_modules/<name>/...`, so the name is
 * the segment behind the last `node_modules`. No disk read, no guessing: the
 * path says it.
 *
 * @param {string} file
 * @returns {string}
 */
export function packageNameOfPath(file) {
  if (typeof file !== 'string' || file === '') return ''
  const parts = file.replace(/\\/g, '/').split('/').filter((part) => part !== '')
  for (let index = parts.length - 1; index >= 0; index -= 1) {
    if (parts[index] !== 'node_modules') continue
    const name = parts[index + 1]
    if (typeof name !== 'string' || name === '') return ''
    if (name.startsWith('@')) {
      const scoped = parts[index + 2]
      return typeof scoped === 'string' && scoped !== '' ? `${name}/${scoped}` : name
    }
    return name
  }
  return ''
}

/**
 * THE UID OF THE LOADER ENTRY OF ONE PACKAGE (2026-12-13, restart cycle, step 4).
 *
 * The host gives every plugin instance a new uid, so the uid says WHICH
 * INSTANCE is running. The ledger writes it down, and a reader compares it with
 * the running one: a record whose uid does not match was written by an
 * instance that is gone.
 *
 * @param {Map<string, { uid: number|null, label: string, spec: string, file: string }>} snapshot
 * @param {string} [packageName] the package to look for
 * @returns {number|null} the uid, or null when the package is not loaded
 */
export function pluginUidOf(snapshot, packageName = 'dsh-autorestart') {
  if (!(snapshot instanceof Map)) return null
  for (const record of snapshot.values()) {
    if (record === null || typeof record !== 'object') continue
    if (packageNameOfPath(record.file) !== packageName) continue
    return typeof record.uid === 'number' ? record.uid : null
  }
  return null
}

/**
 * THE LOADER ENTRIES AS A LIST - the shape the ledger writes down.
 *
 * @param {Map<string, { uid: number|null, label: string }>} snapshot
 * @returns {{ id: string, uid: number|null, label: string }[]}
 */
export function loaderEntriesOf(snapshot) {
  if (!(snapshot instanceof Map)) return []
  const entries = []
  for (const [id, record] of snapshot) {
    if (record === null || typeof record !== 'object') continue
    entries.push({
      id: String(id),
      uid: typeof record.uid === 'number' ? record.uid : null,
      label: typeof record.label === 'string' ? record.label : '',
    })
  }
  return entries
}

// ---------------------------------------------------------------------------
// THE INSTALL FACTS THE HOST DOES NOT REPORT
// ---------------------------------------------------------------------------

/**
 * THREE FACTS, ALL READ FROM THE DISK, NONE OF THEM ASKED OF THE HOST.
 *
 * The host answers "what did you change and what can I swap"; it never answers
 * "is the code I am running the code you edited". These three facts are that
 * gap, and each of them has exactly ONE honest way to be read:
 *
 *   1. A plugin's `package.json` was written AFTER this process started.
 *      The loader reads the manifest ONCE, at startup, and keeps `dsh.client`
 *      and `exports["./client"]` for the lifetime of the process - so a
 *      reload cannot pick a new manifest up, and that plugin has to be
 *      replaced by a NEW PROCESS. This is read from the disk on purpose: it
 *      must not depend on `reconcileProfile()` noticing it.
 *   2. The installed copy and the source directory hold DIFFERENT BYTES.
 *      Then the host runs a copy, not the thing that was edited: no reload and
 *      no restart can pick the change up, and only a reinstall can. That is a
 *      PRECONDITION, not a stronger kind of restart - which is why it is a
 *      branch of its own below and never an entry in a ranking.
 *   3. Whether the two are the SAME FILE (a link) or two files that happen to
 *      hold the same bytes (a copy). This is the evidence that lets the
 *      answer show its work: "what you edited and what I run are the same
 *      bytes" - or, honestly, "they are not".
 *
 * EVERY READ IS BOUNDED AND NONE OF THEM THROWS. A fact that cannot be read
 * is a fact that is not there: the inspection degrades to a note, never to an
 * error, because this plugin's first duty is to come up even when the host
 * does not.
 */

/** How many plugins one inspection looks at. */
export const APPLY_INSPECT_MAX_PLUGINS = 64

/** How many runtime files of one plugin one inspection compares. */
export const APPLY_INSPECT_MAX_FILES = 400

/** How deep the runtime-file walk goes inside one plugin. */
export const APPLY_INSPECT_MAX_DEPTH = 8

/** The files of a plugin that can change how it runs. */
const RUNTIME_ROOT_FILES = Object.freeze(['package.json', 'cordis.patch.yml'])

/** A usable directory path, or an empty string. */
function dirOf(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : ''
}

/** Does this path exist as a directory? */
function isDirectory(fsLike, target) {
  try {
    return fsLike.statSync(target).isDirectory() === true
  } catch {
    return false
  }
}

/** Does this path exist as a file? */
function isFile(fsLike, target) {
  try {
    return fsLike.statSync(target).isFile() === true
  } catch {
    return false
  }
}

/** The stat of a path, or null when it cannot be read. */
function statOf(fsLike, target) {
  try {
    return fsLike.statSync(target)
  } catch {
    return null
  }
}

/** The real path of a directory (symlinks resolved), or an empty string. */
function realPathOf(fsLike, target) {
  try {
    return typeof fsLike.realpathSync === 'function' ? fsLike.realpathSync(target) : target
  } catch {
    return ''
  }
}

/** Read one JSON file, or null (never throws). */
function readJsonFile(file, fsLike) {
  try {
    const text = fsLike.readFileSync(file, 'utf8')
    const parsed = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text)
    return parsed !== null && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

/**
 * THE PROFILE DIRECTORY OF THIS HOST — ASKED, NOT GUESSED.
 *
 * `DSH_PROFILE_DIR` first, then `DSH_HOME` + `DSH_PROFILE`. When neither
 * names a directory that exists, the answer is an empty string: "I cannot
 * tell", which the caller turns into "skip the inspection" - never into a
 * guess about somebody else's profile.
 *
 * @param {object} [env]
 * @param {object} [fsLike]
 * @returns {string} the profile directory, or an empty string
 */
export function resolveProfileDir(env = process.env, fsLike = fsDefault) {
  const source = env !== null && typeof env === 'object' ? env : {}
  const explicit = typeof source.DSH_PROFILE_DIR === 'string' ? source.DSH_PROFILE_DIR.trim() : ''
  if (explicit !== '') {
    const dir = path.resolve(explicit)
    if (isDirectory(fsLike, dir)) return dir
  }
  const home = typeof source.DSH_HOME === 'string' ? source.DSH_HOME.trim() : ''
  const profile = typeof source.DSH_PROFILE === 'string' ? source.DSH_PROFILE.trim() : ''
  if (home !== '' && profile !== '') {
    const dir = path.join(home, 'profiles', profile)
    if (isDirectory(fsLike, dir)) return dir
  }
  return ''
}

/**
 * THE MOMENT THIS PROCESS STARTED.
 *
 * The loader read every manifest at that moment, so a file written later
 * cannot have been part of what this process loaded. `process.uptime()` is the
 * honest clock for it: the PLUGIN may have been reloaded, but the PROCESS is
 * what read the manifest, and the process is what has to be replaced.
 *
 * @param {number} [now]
 * @returns {number} the epoch milliseconds the process started at
 */
export function processStartedAt(now = Date.now()) {
  const uptime = typeof process !== 'undefined' && typeof process.uptime === 'function'
    ? Number(process.uptime())
    : 0
  if (!Number.isFinite(uptime) || uptime <= 0) return 0
  return now - uptime * 1000
}

/**
 * THE FILES OF A PLUGIN THAT CAN CHANGE HOW IT RUNS.
 *
 * `package.json` and `cordis.patch.yml` at the root, and everything under
 * `lib/`. `node_modules`, dot-directories, `test/` and `tools/` are left out:
 * they are not loaded as the plugin's own code.
 *
 * @param {string} dir the plugin's package root
 * @param {object} [fsLike]
 * @param {{ maxFiles?: number, maxDepth?: number }} [options]
 * @returns {string[]} relative paths, sorted
 */
export function collectRuntimeFiles(dir, fsLike = fsDefault, { maxFiles = APPLY_INSPECT_MAX_FILES, maxDepth = APPLY_INSPECT_MAX_DEPTH } = {}) {
  const root = dirOf(dir)
  const files = []
  if (root === '') return files
  for (const name of RUNTIME_ROOT_FILES) {
    if (isFile(fsLike, path.join(root, name))) files.push(name)
  }
  const walk = (relative, depth) => {
    if (depth > maxDepth || files.length >= maxFiles) return
    let names = []
    try {
      names = fsLike.readdirSync(path.join(root, relative), { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of names) {
      if (files.length >= maxFiles) return
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue
      const next = relative === '' ? entry.name : `${relative}/${entry.name}`
      if (entry.isDirectory()) walk(next, depth + 1)
      else if (entry.isFile()) files.push(next)
    }
  }
  walk('lib', 0)
  return files.sort()
}

/**
 * THE SHA-256 OF A FILE, or null when it cannot be read.
 *
 * @param {string} file
 * @param {object} [fsLike]
 * @returns {string|null}
 */
export function sha256File(file, fsLike = fsDefault) {
  try {
    return createHash('sha256').update(fsLike.readFileSync(file)).digest('hex')
  } catch {
    return null
  }
}

/**
 * DO TWO PATHS NAME THE SAME FILE ON DISK?
 *
 * On Windows this is the file index (a hard link shares it), on POSIX the
 * inode. It answers "would editing one change the other" - a different
 * question from "do they hold the same bytes", and the one pnpm's link mode
 * turns on.
 *
 * @param {string} a
 * @param {string} b
 * @param {object} [fsLike]
 * @returns {boolean}
 */
export function sameFileIdentity(a, b, fsLike = fsDefault) {
  try {
    const left = fsLike.statSync(a, { bigint: true })
    const right = fsLike.statSync(b, { bigint: true })
    return left.dev === right.dev && left.ino === right.ino
  } catch {
    return false
  }
}

/**
 * COMPARE THE INSTALLED COPY WITH THE SOURCE DIRECTORY.
 *
 * CONTENT, not identity: the two can hold the same bytes under two names
 * (pnpm hard-links a workspace package rather than copying it), and editing
 * the source then breaks the link - the copy keeps the old bytes while the
 * hashes still match until the editor replaces the file. A file that is
 * missing on one side counts as a difference: "this expected file is gone" is
 * exactly the observation a reinstall has to catch.
 *
 * @param {{ sourceDir?: string, installedDir?: string, files?: string[], fsLike?: object }} [input]
 * @returns {{ diverged: boolean, files: string[], sameFile: boolean }}
 */
export function compareRuntimeTrees(input = {}) {
  const settings = input !== null && typeof input === 'object' ? input : {}
  const fsLike = settings.fsLike !== null && typeof settings.fsLike === 'object' ? settings.fsLike : fsDefault
  const source = dirOf(settings.sourceDir)
  const installed = dirOf(settings.installedDir)
  const out = { diverged: false, files: [], sameFile: true }
  if (source === '' || installed === '') return out
  const files = Array.isArray(settings.files) ? settings.files : []
  for (const relative of files) {
    if (typeof relative !== 'string' || relative === '') continue
    const from = path.join(source, relative)
    const to = path.join(installed, relative)
    const a = sha256File(from, fsLike)
    const b = sha256File(to, fsLike)
    if (a !== b) {
      out.diverged = true
      out.files.push(relative)
    }
    if (a !== null && b !== null && sameFileIdentity(from, to, fsLike) !== true) out.sameFile = false
  }
  return out
}

/**
 * THE PLUGINS THIS PROFILE INSTALLS FROM A DIRECTORY ON THIS MACHINE.
 *
 * Only a `file:` or a `link:` spec names a directory here; every other spec
 * (a registry version, a workspace range) does not, and a plugin installed
 * that way has no source directory to compare against.
 *
 * @param {string} profileDir
 * @param {object} [fsLike]
 * @returns {Map<string, { spec: string, sourceDir: string }>}
 */
export function readLocalPluginSources(profileDir, fsLike = fsDefault) {
  const out = new Map()
  const dir = dirOf(profileDir)
  if (dir === '') return out
  const manifest = readJsonFile(path.join(dir, 'package.json'), fsLike)
  if (manifest === null) return out
  const dependencies = manifest.dependencies !== null && typeof manifest.dependencies === 'object'
    ? manifest.dependencies
    : {}
  for (const [name, spec] of Object.entries(dependencies)) {
    if (typeof spec !== 'string') continue
    const raw = spec.startsWith('file:')
      ? spec.slice('file:'.length)
      : (spec.startsWith('link:') ? spec.slice('link:'.length) : '')
    if (raw === '') continue
    // npm's `file:` and `link:` specs are relative to the profile directory.
    const sourceDir = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(dir, raw)
    out.set(name, { spec, sourceDir })
  }
  return out
}

/**
 * HOW MANY PLUGINS THE HOST SAYS IT LOADED.
 *
 * @param {Map<string, object>|Set<string>|string[]|object[]} known
 * @returns {number}
 */
function knownCount(known) {
  if (known instanceof Map || known instanceof Set) return known.size
  if (Array.isArray(known)) return known.length
  return 0
}

/**
 * THE NAMES THE HOST SAYS IT LOADED.
 *
 * A loader entry has two names, and the label is the unreliable one: the
 * host calls a plugin it loaded from a profile bundle `include:<line id>`,
 * and that line id is whatever the bundle author wrote - it is NOT the
 * package name. So the names are collected from the facts: the package name
 * of every entry (the disk first, then the module the host loaded) and the
 * label itself.
 *
 * @param {Map<string, object>|Set<string>|string[]|object[]} known
 * @param {{ profileDir?: string, fsLike?: object }} [input]
 * @returns {Set<string>}
 */
function loadedNames(known, input = {}) {
  const names = new Set()
  const add = (value) => {
    if (typeof value !== 'string' || value === '') return
    names.add(value)
    const bare = stripIncludePrefix(value)
    if (bare !== '' && bare !== value) names.add(bare)
  }
  const records = known instanceof Map
    ? known.values()
    : (Array.isArray(known) || known instanceof Set ? known : [])
  for (const record of records) {
    if (typeof record === 'string') {
      add(record)
      continue
    }
    if (record === null || typeof record !== 'object') continue
    add(packageNameOfEntry(record, input))
    add(typeof record.label === 'string' ? record.label : '')
  }
  return names
}

/**
 * Does the host say it loaded this package?
 *
 * @param {Map<string, object>|Set<string>|string[]|object[]} known
 * @param {string} name
 * @param {{ profileDir?: string, fsLike?: object }} [input]
 * @returns {boolean}
 */
function labelMatches(known, name, input = {}) {
  if (typeof name !== 'string' || name === '') return false
  const names = loadedNames(known, input)
  if (names.has(name)) return true
  const parts = name.split('/')
  return names.has(parts[parts.length - 1])
}

/**
 * THE INSTALL FACTS, IN ONE PASS.
 *
 * ONLY THE PLUGINS THE HOST ACTUALLY LOADED ARE LOOKED AT: a plugin that is
 * not running cannot be the reason a change did not take effect, and looking
 * at everything would mean hashing every tree in the profile for nothing.
 *
 * @param {{ profileDir?: string, labels?: string[], entries?: Map<string, object>|object[], sinceMs?: number, fsLike?: object }} [input]
 * @returns {{ ok: boolean, reason: string, plugins: object[] }}
 */
export function inspectPluginInstalls(input = {}) {
  const settings = input !== null && typeof input === 'object' ? input : {}
  const fsLike = settings.fsLike !== null && typeof settings.fsLike === 'object' ? settings.fsLike : fsDefault
  const labels = Array.isArray(settings.labels) ? settings.labels : []
  const sinceMs = Number.isFinite(settings.sinceMs) ? settings.sinceMs : 0
  const profileDir = dirOf(settings.profileDir)
  const out = { ok: false, reason: '', plugins: [] }
  if (profileDir === '') {
    out.reason = '这台宿主的 profile 目录没有问出来，安装副本与源目录没法比'
    return out
  }
  const known = settings.entries !== undefined && settings.entries !== null
    ? settings.entries
    : new Set(labels.map((label) => String(label)))
  if (knownCount(known) === 0) {
    out.reason = '宿主没有报出任何已加载的插件，没有可比的对象'
    return out
  }
  const sources = readLocalPluginSources(profileDir, fsLike)
  if (sources.size === 0) {
    out.reason = 'profile 的依赖里没有指向本机目录的插件（file: / link:），没有可比的对象'
    return out
  }
  let counted = 0
  for (const [name, info] of sources) {
    if (counted >= APPLY_INSPECT_MAX_PLUGINS) break
    if (!labelMatches(known, name, { profileDir, fsLike })) continue
    counted += 1
    const installedDir = path.join(profileDir, 'node_modules', ...name.split('/'))
    const record = {
      name,
      installedDir,
      sourceDir: info.sourceDir,
      manifestChanged: false,
      // WHEN THE FACTS HAPPENED (2026-12-13, restart cycle, step 3): the
      // attribution needs to know whether a change happened DURING a call or
      // before it - a change that was already on the disk when the process
      // started is not the doing of the call that found it.
      manifestAt: 0,
      touchedAt: 0,
      touched: false,
      drift: [],
      sameFile: null,
      note: '',
    }
    // ① THE MANIFEST. The file the loader read at startup.
    const manifestStat = statOf(fsLike, path.join(installedDir, 'package.json'))
    if (manifestStat !== null) {
      record.manifestAt = manifestStat.mtimeMs
      record.manifestChanged = sinceMs > 0 && manifestStat.mtimeMs > sinceMs
    }
    // ② THE DRIFT, and ③ THE EVIDENCE.
    if (!isDirectory(fsLike, info.sourceDir) || !isDirectory(fsLike, installedDir)) {
      record.note = '源目录或安装副本读不到，没法比对'
      out.plugins.push(record)
      continue
    }
    const sameDir = realPathOf(fsLike, info.sourceDir) === realPathOf(fsLike, installedDir)
    // THE ENTRY FILE IS PART OF THE COMPARISON (2026-12-08, review F1).
    //
    // `collectRuntimeFiles()` only knows the manifest, the patch file and
    // `lib/**` - so the file the plugin is LOADED THROUGH (`index.js`, or
    // whatever the manifest's `main` names) was never compared. A host that
    // runs a COPY and a user who edits the source's `index.js` were therefore
    // invisible to the drift check: nothing was touched, nothing had drifted,
    // the change went through the hot reload, and the answer said "the change
    // took effect" - while the host was still running the old copy. That is
    // worse than "a restart would fix it": it is a lie.
    //
    // `pluginRuntimeFiles()` is the list that DOES include the entry file,
    // and the SAME list is used for `touched` below - a file that is not
    // compared must not be able to make a plugin look touched either.
    const sourceFiles = pluginRuntimeFiles(info.sourceDir, fsLike)
    const files = sameDir
      ? sourceFiles
      : [...new Set([...sourceFiles, ...pluginRuntimeFiles(installedDir, fsLike)])]
    record.touched = sinceMs > 0 && files.some((relative) => {
      const stat = statOf(fsLike, path.join(info.sourceDir, relative))
      return stat !== null && stat.mtimeMs > sinceMs
    })
    // WHEN THE SOURCE WAS TOUCHED (2026-12-13, step 3): the newest file of
    // the source, so the attribution can tell "this call's change" from "a
    // change that was already there".
    for (const relative of files) {
      const stat = statOf(fsLike, path.join(info.sourceDir, relative))
      if (stat !== null && stat.mtimeMs > record.touchedAt) record.touchedAt = stat.mtimeMs
    }
    if (sameDir) {
      // The installed copy IS the source directory: there is nothing to
      // compare, and that is itself the evidence.
      record.sameFile = true
      record.drift = []
    } else {
      const comparison = compareRuntimeTrees({
        sourceDir: info.sourceDir,
        installedDir,
        files,
        fsLike,
      })
      record.drift = comparison.files
      record.sameFile = comparison.sameFile
    }
    out.plugins.push(record)
  }
  out.ok = true
  return out
}

/**
 * THE EVIDENCE, IN WORDS.
 *
 * "What you edited and what I run are the same bytes" - or, honestly, "they
 * are not". The answer carries this so a reader never has to take the word
 * "reloaded" for proof.
 *
 * @param {object} record one plugin record
 * @returns {string}
 */
export function describeInstallEvidence(record) {
  if (record === null || typeof record !== 'object') return ''
  const name = typeof record.name === 'string' ? record.name : '这个插件'
  if (record.sameFile === true) {
    return `${name} 的安装副本和源目录是同一份文件（软链或硬链），你改的就是我跑的那份`
  }
  if (record.sameFile === false) {
    return `${name} 的安装副本和源目录不是同一份文件（dev/ino 不同），改源目录不会改到宿主跑的那份`
  }
  return `${name} 的源目录读不出来，没法证明安装副本和你改的是不是同一份`
}

/**
 * BUILD THE ROUTER.
 *
 * @param {object} options
 * @param {() => unknown} options.getContext the live host context
 * @param {{ info: Function, warn: Function }} [options.log]
 * @param {(request: { reason: string, exec: unknown }) => Promise<{ accepted?: boolean, reason?: string }>} options.queueRestart
 *        asks the host to queue a restart (the same path the restart handler uses).
 *        THE SEAM MAY REFUSE, AND IT HAS TO SAY WHY: a refusal that carries
 *        `reason: 'already-queued'` means "a restart is already pending, this
 *        request joins it" - the only refusal that may be answered as "already
 *        queued". EVERY OTHER refusal (cancelled, refused, unknown) is a
 *        failure, and is answered as one.
 * @param {() => void} [options.persist] writes the checkpoint to disk
 * @param {() => void} [options.bumpReloadToken] asks the host to refresh every open page
 * @param {number} [options.timeoutMs] how long the reload may take (default 30 s)
 * @returns {{ apply: (args?: object, exec?: unknown) => Promise<object> }}
 */
export function createApplyService(options = {}) {
  const getContext = typeof options.getContext === 'function' ? options.getContext : () => null
  const log = options.log && typeof options.log === 'object'
    ? options.log
    : { info() {}, warn() {} }
  const queueRestart = typeof options.queueRestart === 'function'
    ? options.queueRestart
    : async () => ({ accepted: false })
  const persist = typeof options.persist === 'function' ? options.persist : () => {}
  const bumpReloadToken = typeof options.bumpReloadToken === 'function' ? options.bumpReloadToken : null
  // THE HOST SUPPLIES WHAT THIS HOST CAN DO ABOUT A RESTART. The plugin knows
  // its own configuration and what the host is; the router only asks.
  const getRestartCapability = typeof options.getRestartCapability === 'function'
    ? options.getRestartCapability
    : null
  // THE LEDGER OF THE PENDING CYCLE (2026-12-13, restart cycle, step 3).
  //
  // The router asks TWO things through this one door: whether a restart cycle
  // is pending, and what that cycle already owes. The ledger is the baseline
  // of the attribution in `attributeLeftover` - a leftover the process already
  // owes is not this call's failure.
  const readProcessState = typeof options.readProcessState === 'function'
    ? options.readProcessState
    : () => ({ cyclePending: false, needs: [] })
  // WRITE A NEED INTO THE LEDGER WITHOUT OPENING A CYCLE (the drift: it needs
  // a reinstall, not a new process). The ledger belongs to the cycle, so a
  // need reported when no cycle is pending has nowhere to go - and the answer
  // says what has to happen anyway.
  const reportNeeds = typeof options.reportNeeds === 'function'
    ? options.reportNeeds
    : () => {}
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 30000

  // THE RELOAD QUEUE (2026-12-13, restart cycle, step 4).
  //
  // THE ONE DOOR A RELOAD GOES THROUGH. The queue also REPLACES the serial
  // lock this service used to have: two calls of `continuum_apply` used to be
  // answered "busy" (the second one dropped), and now the second one waits its
  // turn and runs. One mechanism serializes the reloads - not a lock AND a
  // queue.
  //
  // THE QUEUE IS CREATED LAZILY, AND THAT IS NOT A DETAIL (2026-12-13, step 4):
  //
  // The host's `runExclusive` keeps its transaction in an AsyncLocalStorage
  // store, and a timer CREATED INSIDE that store inherits it - every tick of
  // that timer would then be "inside a transaction", and every reload would
  // be refused with "HMR transactions cannot be nested".
  //
  // The plugin itself can be loaded INSIDE such a transaction: the host loads
  // a plugin from within its own HMR transaction when the plugin is hot
  // reloaded. So a queue created when the plugin loads would be born inside
  // the store - and would be dead after the FIRST hot reload of this plugin.
  //
  // The one context that is never inside a transaction is the TOOL CALL: the
  // agent loop asks for the tool, and the agent loop does not run inside the
  // host's HMR transaction. So the queue is created at the FIRST reload
  // request - which is a tool call - and reused from then on.
  const createQueue = typeof options.createQueue === 'function'
    ? options.createQueue
    : createReloadQueue
  let reloadQueue = null
  /**
   * THE QUEUE, CREATED THE FIRST TIME IT IS NEEDED.
   *
   * @returns {object} the queue
   */
  const getReloadQueue = () => {
    if (reloadQueue === null) {
      reloadQueue = createQueue({
        // THE HOST'S HOT RELOAD SERVICE, READ LATE: the service may not be
        // loaded yet when this plugin is.
        getHmr: () => {
          const ctx = getContext()
          return ctx === null || ctx === undefined ? null : serviceOf(ctx, 'hmr')
        },
        log,
      })
    }
    return reloadQueue
  }

  // THE LEDGER OF WHAT THIS CALL DID (2026-12-13, restart cycle, step 4).
  //
  // The answer says what THIS call did; the ledger says what the last call did
  // and what all the calls did. The router writes the record; the host side
  // adds the two generations (the boot id and the plugin uid) and puts the
  // record on the disk.
  const recordApply = typeof options.recordApply === 'function'
    ? options.recordApply
    : () => {}

  // THE COUNTER OF THE CALLS (2026-12-13, restart cycle, step 4).
  //
  // Every call gets its own key in the reload queue, so two calls are two
  // requests: the second one waits its turn and runs. The key is unique, and
  // the queue's idempotency (the same key twice is one request) is what
  // protects a call that is enqueued twice by mistake.
  let reloadCounter = 0

  /**
   * THE ANSWER. Eight keys, always the same eight, in the same order.
   *
   * The tool's output schema is STRICT (`additionalProperties: false`): one
   * key the schema does not name makes the WHOLE answer invalid, and the
   * host then tells the model "tool returned invalid output" while the
   * action itself already happened. Every answer therefore goes through this
   * one place, so the shape cannot drift.
   *
   * `did` IS DERIVED HERE, NOT AT THE CALL SITES (2026-12-07). There are
   * fourteen `answer(` calls in this file; threading a seventh argument
   * through every one of them is fourteen chances to forget, and a forgotten
   * one is not a missing word in a sentence - it is an `undefined` the strict
   * schema rejects, which kills the whole tool for every later call. So the
   * default comes from `action` right here, and only the reload path - the one
   * that can ALSO refresh - overrides it.
   */
  const answer = (action, replaced, pending, restartReason, reason, nextStep, did, willResume) => ({
    action,
    // `did` SITS SECOND, right after `action`, in the same order the schema
    // declares it: the two words that answer "what happened?" belong together
    // at the front, where a reader (and the shape test) finds them first.
    did: did !== undefined
      ? did
      : (DID_BY_ACTION[action] ?? 'nothing'),
    replaced,
    pending,
    restartReason,
    reason,
    nextStep,
    // WILL THIS SESSION CONTINUE AFTER THE RESTART? (2026-12-13)
    //
    // The answer is TRUE only when the caller is REGISTERED as one of the
    // sessions the pending restart will wake - "登记者 = 会被唤醒者". A
    // restart that somebody else queued does NOT carry this session, and
    // saying so is the difference between a promise the plugin can keep and
    // one it cannot.
    //
    // The default is FALSE: a branch that forgets to say it must not
    // over-promise, and the shape test pins that every branch that DOES
    // queue a restart says it.
    willResume: willResume !== undefined ? willResume : false,
  })

  /**
   * THE STATE OF THE PENDING CYCLE, READ THROUGH THE ONE DOOR (2026-12-13,
   * restart cycle, step 3).
   *
   * A fact that cannot be read is a fact that is not there: a host that cannot
   * answer is treated as "no cycle is pending" - the old way of asking for a
   * restart, which opens a cycle when there is none.
   *
   * @returns {{ cyclePending: boolean, needs: object[] }}
   */
  const readProcessStateSafe = () => {
    try {
      const value = readProcessState()
      if (value === null || typeof value !== 'object') return { cyclePending: false, needs: [] }
      return {
        cyclePending: value.cyclePending === true,
        needs: Array.isArray(value.needs) ? value.needs : [],
      }
    } catch (error) {
      log.warn('the state of the pending restart could not be read:', errorText(error))
      return { cyclePending: false, needs: [] }
    }
  }

  /**
   * WHAT THIS HOST CAN DO ABOUT A RESTART.
   *
   * THE HOST SUPPLIES THE ANSWER (the plugin knows its own configuration and
   * what the host is; the router only asks). When nobody supplies it, the
   * answer is "unknown" and the call is let through: a fact that cannot be
   * read must not block a restart that would work.
   *
   * @returns {{canRestart: boolean, reason: string}} what this host can do
   */
  const restartCapability = () => {
    if (getRestartCapability === null) return { canRestart: true, reason: '' }
    try {
      const value = getRestartCapability()
      if (value === null || typeof value !== 'object') return { canRestart: true, reason: '' }
      if (typeof value.canRestart !== 'boolean') return { canRestart: true, reason: '' }
      return value
    } catch (error) {
      log.warn('the restart capability could not be read:', errorText(error))
      return { canRestart: true, reason: '' }
    }
  }

  /**
   * WHAT TO SAY WHEN THE RESTART COULD NOT BE QUEUED.
   *
   * TWO REASONS, TWO SENTENCES. A restart that could not be QUEUED (the
   * queue was busy) may still happen later; a host that CANNOT BE RESTARTED
   * never will. The second one has to name what is missing - "the queue was
   * busy" would send the reader looking in the wrong place for ever.
   *
   * @param {{accepted: boolean, blocked?: object}} result what requestRestart answered
   * @param {{reason: string, nextStep: string}} fallback the wording for a queue that was merely busy
   * @returns {{reason: string, nextStep: string}}
   */
  /**
   * THE EXCEPTION OF THIS CALL (2026-12-13, t15 — review t14 F-A).
   *
   * `requestRestart` catches whatever the host threw; the text has to reach TWO
   * readers - the answer (`refusalOf`) and the ledger (`last-apply.json`) - and
   * `requestRestart` is a different closure from `apply`. One slot, claimed by
   * the call that throws and cleared by the call that writes the record, so an
   * error can never be reported on a LATER call.
   */
  let lastApplyError = ''
  const noteApplyError = (text) => {
    lastApplyError = typeof text === 'string' ? text : String(text ?? '')
  }

  const refusalOf = (result, fallback) => {
    const blocked = result && result.blocked
    if (blocked && blocked.canRestart === false) {
      const missing = typeof blocked.reason === 'string' && blocked.reason !== ''
        ? blocked.reason
        : '这台宿主没有任何重启手段'
      return {
        reason: `这台宿主没有重启手段：${missing}。所以没有排队重启——排上去也不会发生。`,
        nextStep: RESTART_CAPABILITY_NEXT_STEP,
      }
    }
    // AN EXCEPTION IS NOT "THE QUEUE WAS BUSY" (2026-12-13, t15 — review t14
    // F-A).
    //
    // The catch in `requestRestart` answers `{ errored: true, reason: <the
    // error> }`, and this function used to throw that text away and print the
    // generic "重启没有排上队，需要手动重启。" for it. The consequence is the one
    // the hosted instance showed: a host that CAN restart answered "the restart
    // did not get queued", and the exception that really happened was in
    // neither the answer nor the ledger - so the case could not be diagnosed at
    // all. The text IS the diagnosis; it is said here, and the ledger keeps it
    // in its `error` field.
    if (result && result.errored === true) {
      const text = typeof result.reason === 'string' && result.reason.trim() !== '' ? result.reason.trim() : ''
      const detail = text === '' ? '原因不明' : text
      return {
        reason: `内部错误：${detail}。这次重启没有排上队——这是插件内部的异常，不是队列忙，也不是这台宿主不能重启。`,
        nextStep: '这是插件的内部异常：请把上面这句原文（内部错误：…）报给插件维护者，并手动重启宿主。',
      }
    }
    return fallback
  }

  /**
   * Ask the host to queue a restart; never throws.
   *
   * THE PROMISE IS MADE ONLY IF IT CAN BE KEPT. A host that cannot be
   * restarted at all must not be told "a restart is queued": the request
   * would be accepted here and dropped at the next idle moment, and the
   * reader would wait for ever. This asks THE SAME QUESTION the
   * execution-time check asks (index.js), through THE SAME FUNCTION.
   *
   * The answer also says WHETHER THE CALLER IS ONE OF THE SESSIONS THE
   * RESTART WILL WAKE (2026-12-13): a host that accepted the request without
   * registering the caller (its identity could not be read) must not be
   * answered with "重启之后接着说".
   */
  const requestRestart = async (reason, exec, { needsProcess = null, mode = null } = {}) => {
    const capability = restartCapability()
    if (capability.canRestart !== true) {
      log.warn('no restart method available; not promising a queued restart:', capability.reason)
      return { accepted: false, blocked: capability }
    }
    try {
      // THE GATE OF THE CYCLE (2026-12-13, restart cycle, step 3): a restart
      // that is already pending is JOINED, not opened a second time. A join
      // registers the caller and leaves the cycle's identity alone (its
      // generation, the moment it was asked for and its first requester do not
      // move) - so the second conversation's leftover cannot take the first
      // one's cycle away from it.
      //
      // THE CALLER MAY ASK FOR A MODE (2026-12-13): the explicit `restart`
      // gear always opens a cycle of its own - the caller asked for a
      // restart, and a pending one does not refuse it. Only the branches
      // where the caller did NOT ask for anything join a pending cycle.
      const effectiveMode = mode ?? (readProcessStateSafe().cyclePending ? 'join' : 'start')
      const result = await queueRestart({ reason, exec, mode: effectiveMode, needsProcess })
      if (result && result.joined === false) {
        // WHY THE JOIN WAS REFUSED DECIDES WHAT MAY BE PROMISED (2026-12-13,
        // review F1).
        //
        //   'unknown-session' - the cycle IS still pending; only this session
        //                       could not be named. The change goes out with
        //                       that pending restart, so the answer may say
        //                       so - and it must not promise a continuation
        //                       nobody arranged.
        //   'no-pending-restart' - there IS NO cycle to join. Nothing is
        //                       pending, this call neither queued a restart
        //                       nor hot-reloaded, so the change is NOT
        //                       applied. The answer must be a FAILURE: saying
        //                       "已排队重启 / 这次改动会跟着队列里那次重启一起
        //                       生效" here would be promising a restart that
        //                       does not exist.
        //   anything else - unknown: nothing may be promised.
        //
        // The old code set `alreadyQueued: true` for EVERY refusal, so the
        // second case was answered as a success. A failure that is dressed up
        // as a success is worse than a failure: the reader repeats it.
        const why = typeof result.reason === 'string' ? result.reason : ''
        const cycleStillPending = why === 'unknown-session'
        return { accepted: false, refused: true, joined: false, alreadyQueued: cycleStillPending, reason: why }
      }
      if (result && (result.accepted === true || result.joined === true)) {
        // A SEAM THAT DOES NOT SAY IS TAKEN AT ITS WORD: it accepted the
        // request, so the caller is in it. A seam that DOES say `willResume:
        // false` is taken at its word too - that is the whole point of the
        // field.
        //
        // A JOIN IS AN ACCEPTANCE TOO (2026-12-13, restart cycle, step 3):
        // the seam that registered the caller in the pending cycle did
        // exactly what was asked of it.
        return {
          accepted: true,
          joined: result.joined === true,
          willResume: result.willResume !== false,
        }
      }
      // "NOT ACCEPTED" IS NOT "ALREADY QUEUED" (2026-12-08, review F3a).
      //
      // The old code turned EVERY non-accepted answer into "the queue is
      // occupied, so a restart is pending" - and then told the reader that
      // the change would go out with that restart. That is a claim this code
      // cannot make: a non-accepted answer may also mean "cancelled", "the
      // host refused", or anything else the host knows and this code does
      // not. (The production seam accepts every request, so the old branch
      // was not even reachable there.)
      //
      // So the seam has to say WHY it refused, and only ONE reason counts as
      // "already queued": `already-queued`. Everything else is a refusal, and
      // a refusal is answered as a failure - because the truth about a
      // change that will NOT be applied is worth more than a promise.
      const refusal = result !== null && typeof result === 'object' ? result : {}
      const why = typeof refusal.reason === 'string' ? refusal.reason.trim() : ''
      const alreadyQueued = refusal.alreadyQueued === true || why === 'already-queued'
      return { accepted: false, refused: true, alreadyQueued, reason: why }
    } catch (error) {
      log.warn('the restart could not be queued:', errorText(error))
      // THE TEXT GOES BOTH WAYS (2026-12-13, t15 — review t14 F-A): into the
      // answer (through `refusalOf`) and into the ledger, so the next reader of
      // `last-apply.json` can see what threw instead of "the queue was busy".
      const text = errorText(error)
      noteApplyError(text)
      return { accepted: false, errored: true, reason: text }
    }
  }

  /**
   * JOIN THE RESTART THAT IS ALREADY PENDING (2026-12-13, step 2).
   *
   * A restart that somebody else queued is a fact the host reports ("already
   * queued"). What is NOT a fact is whether THIS session will be woken by it -
   * and the only way to make it one is to REGISTER: the caller is written
   * into the pending cycle's participants and marked as pending resume.
   *
   * Without that registration the answer may not say "重启之后接着说": the
   * restart would come, and this session would stay silent for ever.
   *
   * @returns {Promise<{ joined: boolean, willResume: boolean, reason: string }>}
   */
  const joinPendingRestart = async (exec) => {
    try {
      const result = await queueRestart({
        reason: 'this change joins the restart that is already pending',
        exec,
        mode: 'join',
      })
      if (result && result.joined === true) {
        return { joined: true, willResume: result.willResume !== false, reason: '' }
      }
      const why = result && typeof result.reason === 'string' ? result.reason : ''
      return { joined: false, willResume: false, reason: why }
    } catch (error) {
      log.warn('the pending restart could not be joined:', errorText(error))
      return { joined: false, willResume: false, reason: errorText(error) }
    }
  }

  /**
   * REPORT WHAT THE PROCESS STILL OWES, WITHOUT OPENING A CYCLE (2026-12-13,
   * restart cycle, step 3).
   *
   * THE DRIFT IS SUCH A NEED: it is settled by a REINSTALL, not by a new
   * process, so it never queues a restart - but it is a debt of the process,
   * and the ledger is where the process' debts are written down.
   *
   * @param {object[]} needs the needs, in the ledger's shape
   */
  const reportProcessNeeds = (needs) => {
    if (!Array.isArray(needs) || needs.length === 0) return
    try {
      reportNeeds(needs)
    } catch (error) {
      log.warn('the process needs could not be recorded:', errorText(error))
    }
  }

  /**
   * THE WORDS OF A CALL THAT JOINED THE PENDING RESTART (2026-12-13, restart
   * cycle, step 3).
   *
   * ONE wording for ONE fact: the change goes out with the restart that is
   * already on its way, and this session is one of the sessions it will wake -
   * or it is not, and the answer says that instead of promising a
   * continuation nobody arranged.
   *
   * @param {boolean} willResume whether this session is registered for it
   * @returns {string[]} the sentences, in order
   */
  const joinedWords = (willResume) => [
    '重启队列里已经排着一次重启（可能是别的会话排的），所以这一轮没有另排一次：这次改动会跟着队列里那次重启一起生效。',
    willResume ? '你已经被登记进这次重启：重启之后这个会话会自动继续。' : `${NOT_RESUMED_TEXT}。`,
    `${RESTART_QUEUED_TEXT}。`,
  ]

  /**
   * THE ANSWER OF A BRANCH THAT QUEUED (OR JOINED) A RESTART.
   *
   * ONE question decides the shape: "will this session continue after the
   * restart?" The answer is `yes` only when the caller is REGISTERED as one
   * of the sessions the restart will wake. Everything else is answered
   * honestly - the change still goes out with the pending restart, but this
   * session is not one of the sessions it wakes.
   *
   * @param {{ willResume: boolean, replaced?: string[], pending?: object[], restartReason?: string|null, reason: string }} input
   * @returns {object} the answer
   */
  const restartQueuedAnswer = ({ willResume, replaced = [], pending = [], restartReason = null, reason }) => {
    if (willResume === true) {
      return answer(
        'restart-queued',
        replaced,
        pending,
        restartReason,
        reason,
        `${RESTART_QUEUED_TEXT}；这一轮先把话说完，重启之后接着说。`,
        undefined,
        true,
      )
    }
    return answer(
      'restart-queued-elsewhere',
      replaced,
      pending,
      restartReason,
      reason,
      '这次改动会跟着那次重启一起生效，但重启后本会话不会自动继续：你要接着说，就重新发一条消息。',
      undefined,
      false,
    )
  }

  /**
   * ASK THE HOST TO REFRESH EVERY OPEN PAGE; never throws.
   *
   * The page watches the reload token and reloads itself when it changes, so
   * this is the host-side switch behind "the page has to be refreshed" - no
   * F5, no lost draft the user did not ask to lose.
   *
   * @returns {boolean} whether the host was asked
   */
  const bumpPageRefresh = () => {
    if (bumpReloadToken === null) return false
    try {
      bumpReloadToken()
      return true
    } catch (error) {
      log.warn('the page refresh could not be requested:', errorText(error))
      return false
    }
  }

  /**
   * READ THE INSTALL FACTS THE HOST DOES NOT REPORT.
   *
   * Three things, all of them read from the disk and none of them asked of the
   * host (see "THE INSTALL FACTS" above): a manifest that was written under
   * this process, an installed copy that drifted from the source directory,
   * and whether the two are the same file.
   *
   * THE DRIFT IS ONLY A FINDING FOR A PLUGIN THAT IS IN PLAY: one the reload
   * just swapped, or one whose source was touched since the process started.
   * A plugin that has been stale for months is not the reason THIS change did
   * not take effect, and it must not block every other change for ever.
   *
   * IT NEVER THROWS AND IT NEVER BLOCKS: a fact that cannot be read is a fact
   * that is not there.
   *
   * @param {Map<string, { uid: number|null, label: string }>} snapshot the loader snapshot
   * @param {string[]} replaced the plugins the reload swapped
   * @returns {{ manifestChanged: object[], drifted: object[], note: string }}
   */
  const inspectInstalls = (snapshot, replaced) => {
    const empty = { manifestChanged: [], drifted: [], note: '' }
    try {
      // THE HOST'S OWN ENTRIES, NOT THEIR LABELS. The label of a plugin the
      // host loaded from a profile bundle is the configuration line id
      // (`include:agent-teams`), and that is not the package name
      // (`dsh-agent-teams`); the entries themselves carry the package.
      // THE SAME PROFILE DIRECTORY THE REST OF THIS FILE ASKS FOR.
      // `profileDirOf` asks the host's own `profileContext` first and only
      // falls back to the environment - and the reload self-check
      // (`changedSinceLastLook`) has always used it. Reading the environment
      // HERE was a second, narrower rule inside one file: on a host that
      // exposes the profile directory only through the context, the manifest
      // and the drift check silently found nothing, and the answer did not
      // even say so.
      const profileDir = profileDirOf(getContext())
      if (profileDir === '') {
        return { ...empty, note: '这台宿主的 profile 目录没有问出来，安装副本与源目录没法比' }
      }
      const inspection = inspectPluginInstalls({
        profileDir,
        entries: snapshot,
        sinceMs: processStartedAt(),
      })
      if (!inspection.ok) return { ...empty, note: inspection.reason }
      const swapped = new Set(Array.isArray(replaced) ? replaced.map((name) => String(name)) : [])
      const manifestChanged = []
      const drifted = []
      for (const record of inspection.plugins) {
        if (record.manifestChanged) manifestChanged.push(record)
        const inPlay = record.touched || labelMatches(swapped, record.name)
        if (record.drift.length > 0 && inPlay) drifted.push(record)
      }
      return { manifestChanged, drifted, note: inspection.reason }
    } catch (error) {
      log.warn('the install inspection could not be done:', errorText(error))
      return { ...empty, note: `安装副本的检查没能做完：${errorText(error)}` }
    }
  }

  /**
   * MAKE THE CHANGE TAKE EFFECT.
   *
   * @param {object} args the tool arguments
   * @param {unknown} exec the host's execution context (the agent lives here)
   * @param {object|null} [facts] the ledger facts of this call (filled in here)
   * @returns {Promise<object>} the eight-key answer
   */
  const runApply = async (args = {}, exec = null, facts = null) => {
    const changes = normalizeChanges(args && args.changes)
    const note = typeof (args && args.note) === 'string' ? args.note.trim() : ''
    // THE MOMENT THIS CALL STARTED (2026-12-13, restart cycle, step 3): the
    // window "the disk changed during this call" is measured against.
    const callStartedAt = Date.now()
    // THE LEDGER OF THE PENDING CYCLE (2026-12-13, restart cycle, step 3):
    // what the process already owes. It is the baseline of the attribution -
    // a leftover the process already owes is not this call's failure.
    const processState = readProcessStateSafe()
    // THE GEAR THIS CALL ASKED FOR. `auto` (the default) is the automatic
    // routing, unchanged. The other three are an explicit override, and the
    // answer says WHICH gear it ran on - in `reason`, because the answer has
    // no room for a seventh key.
    const gear = normalizeMode(args && args.mode)
    const mode = gear.mode
    const modeNote = gear.asked
      ? APPLY_MODE_TEXT[mode]
      : (gear.raw !== '' ? `档位 ${gear.raw} 不是已知的档位，按 auto（自动路由）处理。` : '')
    const ctx = getContext()
    const hmr = serviceOf(ctx, 'hmr')

    // (0) THE RESTART GEAR: the caller asked for a restart and nothing else.
    // No reload at all - the host is asked to queue the restart right away.
    if (mode === 'restart') {
      const queued = await requestRestart(
        note !== '' ? note : 'the caller asked for a restart',
        exec,
        // THE CALLER ASKED FOR A RESTART (2026-12-13, step 3): this opens a
        // cycle of its own, even when one is pending - the caller said so.
        { mode: 'start' },
      )
      const refusal = refusalOf(queued, {
        reason: '重启没有排上队，需要手动重启。',
        nextStep: '重启没有排上队：请让用户手动重启宿主。',
      })
      const reason = [
        modeNote,
        '没有做热重载：这一档就是直接排队重启。',
        queued.accepted ? `${RESTART_QUEUED_TEXT}。` : refusal.reason,
        queued.accepted && queued.willResume !== true ? `${NOT_RESUMED_TEXT}。` : '',
        changes.length > 0 ? `你报告的改动：${changes.join('、')}（这一项不参与判断，只用来对照）。` : '你没有说明改了些什么（changes 是空的）。',
        note !== '' ? `备注：${note}` : '',
      ].filter((part) => part !== '').join(' ')
      if (!queued.accepted) {
        return answer('failed', [], [], null, reason, refusal.nextStep)
      }
      return restartQueuedAnswer({ willResume: queued.willResume === true, reason })
    }

    // (1) NO HOT RELOAD ON THIS HOST. Not an error: a host without hot reload
    // is a perfectly good host, it just cannot swap code without a restart.
    if (!hmr || typeof hmr.runExclusive !== 'function' || typeof hmr.reconcileProfile !== 'function') {
      log.warn('this host has no hot reload; only a restart can make the change take effect')
      const queued = await requestRestart('the change needs a restart: this host has no hot reload', exec)
      const refusal = refusalOf(queued, {
        reason: '重启没有排上队，需要手动重启。',
        nextStep: '这台宿主只能重启；这次没能排上队，请让用户手动重启宿主。',
      })
      const reason = [
        modeNote,
        '这台宿主没有热重载，只能重启。',
        mode !== 'auto' ? `（你指定的 ${mode} 档位在这台宿主上做不到：没有热重载就没有重载可做。）` : '',
        queued.accepted ? `${RESTART_QUEUED_TEXT}。` : refusal.reason,
        queued.accepted && queued.willResume !== true ? `${NOT_RESUMED_TEXT}。` : '',
        changes.length > 0 ? `你报告的改动：${changes.join('、')}（这一项不参与判断，只用来对照）。` : '你没有说明改了些什么（changes 是空的）。',
        note !== '' ? `备注：${note}` : '',
      ].filter((part) => part !== '').join(' ')
      if (!queued.accepted) {
        return answer('failed', [], [], 'no-hmr', reason, refusal.nextStep)
      }
      return restartQueuedAnswer({ willResume: queued.willResume === true, restartReason: 'no-hmr', reason })
    }

    // (2) THE RELOAD IS QUEUED, NOT REFUSED (2026-12-13, restart cycle, step 4).
    //
    // There is no "busy" any more. A second call that arrives while the first
    // one is still running is a legitimate request: it waits its turn in the
    // queue and runs when the slot in front of it is done. The old lock
    // answered "busy" and DROPPED the request - one mechanism serialized the
    // reloads, and it was the one that threw work away.
    const loader = serviceOf(ctx, 'loader')
    const before = readLoaderSnapshot(loader)
    // THE ENTRIES AS THEY ARE NOW BECOME THE BASELINE OF THIS CALL: an entry
    // this plugin has never seen is remembered with this moment, so a file
    // written from here on can be told apart from one that was already live.
    rememberSwapState(before)
    // (2.5) THE PRE-CHECK — THE INSTALL FACTS, READ BEFORE ANYTHING IS RELOADED.
    //
    // WHY BEFORE THE RELOAD (the incident of 2026-12-08).
    //
    // A change can need two things at once: a reload for the files the host
    // can swap, and a NEW PROCESS for the files it cannot (a manifest that
    // was written under this process). The old order was "reload first, ask
    // afterwards": the reload swapped this very plugin, so the answer came
    // from an instance that was already gone - it wrote half of its answer
    // and threw, and the caller was told "the restart did not get in, call
    // it again with mode=restart".
    //
    // So the facts are read FIRST and the routing is decided BEFORE the
    // reload runs. A change that needs a new process never runs a reload at
    // all: the restart is queued and the answer says so - in ONE call.
    //
    // THE FACTS - both of them read from the disk, neither of them asked of
    // the host:
    //   - a manifest that was written under this process  -> a NEW PROCESS
    //   - an installed copy that drifted from the source -> a REINSTALL
    //
    // THE `before` SNAPSHOT IS ENOUGH. The manifest is compared with the
    // moment the PROCESS started, not with the moment the reload ran, so
    // there is nothing here to wait for.
    //
    // ONLY IN THE AUTOMATIC GEAR. The explicit gears are PROMISES: `reload`
    // says "reload, do not queue a restart", `refresh` says "reload and
    // refresh the page". A promise this tool makes must not be broken by
    // this tool. The automatic gear promises nothing - it is the one that
    // lets the host decide - so only there may the host decide "this needs
    // a new process".
    const preInspection = mode === 'auto'
      ? inspectInstalls(before, [])
      : { manifestChanged: [], drifted: [], note: '' }
    const preManifestChanged = preInspection.manifestChanged
    const preDrifted = preInspection.drifted
    // THE MANIFEST CHANGE IS ATTRIBUTED BEFORE A RESTART IS QUEUED
    // (2026-12-13, restart cycle, step 3).
    //
    // A manifest the pending cycle ALREADY owes is another session's upgrade:
    // this call is not about it, so it must not take that cycle away from the
    // session that opened it. It reloads as usual and says what it did.
    //
    // THE RULE IS THE ONE IN `attributeLeftover` - there is one rule, not two.
    const preAttribution = attributeLeftover({
      manifestChanged: preManifestChanged,
      replaced: [],
      ledger: processState.needs,
      cyclePending: processState.cyclePending,
      since: callStartedAt,
      diskChanged: [],
    })
    const preMine = preAttribution.mine.manifest
    const preTheirs = preAttribution.theirs.manifest

    // (2.5.1) THE INSTALLED COPY DRIFTED FROM THE SOURCE DIRECTORY.
    //
    // THE SAME VERDICT AS AFTER THE RELOAD, BUT SOONER - and for the same
    // reason: the host runs a COPY, so a restart would load that very same
    // stale copy, and a reload loads it too. Neither of them can bring the
    // edited file in; only a reinstall can. So nothing is queued, nothing is
    // reloaded, and the answer says what has to happen first.
    if (preDrifted.length > 0) {
      // THE DRIFT IS A DEBT OF THE PROCESS (2026-12-13, step 3): it is
      // written into the ledger, because a reinstall - not a restart - is
      // what settles it.
      reportProcessNeeds(processNeedsFrom({ drifted: preDrifted }))
      const parts = [
        modeNote,
        `安装副本与源目录内容不一致，重载和重启都换不掉，需要先重装：${preDrifted.map((record) => `${record.name}（${record.drift.slice(0, 3).join('、')}${record.drift.length > 3 ? ` 等 ${record.drift.length} 个文件` : ''}）`).join('；')}。逐个运行时文件做的 SHA-256 比对：源目录 ${preDrifted[0].sourceDir}，安装副本 ${preDrifted[0].installedDir}。`,
      ]
      for (const record of preDrifted) parts.push(`${describeInstallEvidence(record)}。`)
      parts.push('所以这一轮没有做热重载、也没有排队重启：重载和重启装的都还是这份旧副本。')
      return answer(
        'failed',
        [],
        [],
        null,
        parts.join(' '),
        `先重装 ${preDrifted.map((record) => record.name).join('、')}：把 profile 里它的依赖改成 link:（或重新 pnpm install）再装一次；装完再调用一次 continuum_apply。`,
      )
    }

    // (2.5.2) A NEW PROCESS IS NEEDED: A MANIFEST WAS WRITTEN UNDER THIS PROCESS.
    //
    // The loader read every manifest when the process started, and it keeps
    // `dsh.client` and `exports["./client"]` for the lifetime of the process.
    // A reload cannot pick a new manifest up - that plugin has to be
    // replaced by a NEW PROCESS. So the restart is queued RIGHT HERE and the
    // reload does not run at all: one call, one answer, no half-applied
    // change and nothing left to call again.
    if (preMine.length > 0) {
      const names = preMine.map((record) => record.name).join('、')
      const queued = await requestRestart(
        `the change needs a restart: the manifest of ${names} changed after this process started`,
        exec,
        { needsProcess: processNeedsFrom({ manifestChanged: preMine }) },
      )
      const parts = [
        modeNote,
        `这些插件的 package.json 在这个进程启动之后被改过：${names}。加载器只在启动时读一次清单，并把 dsh.client 和 exports["./client"] 记一辈子，热重载换不掉它，必须换进程。`,
        '所以这一轮没有做热重载：热重载换不掉这份清单，直接排队重启，一次就到位。',
        changes.length > 0 ? `你报告的改动：${changes.join('、')}（这一项不参与判断，只用来对照）。` : '你没有说明改了些什么（changes 是空的）。',
      ]
      // THE MANIFEST CHANGE THAT IS NOT THIS CALL'S (2026-12-13, step 3): it
      // is said out loud, and it does not change this call's verdict.
      if (preTheirs.length > 0) {
        parts.push(`另外，${preTheirs.map((record) => record.name).join('、')} 的 package.json 也在这个进程启动之后被改过，但那是这个进程之前就欠着的（别的会话留下的），不是这次调用造成的，所以这一轮没有为它排队重启。`)
      }
      if (note !== '') parts.push(`备注：${note}`)
      // DID THIS CALL GET A RESTART OF ITS OWN? Until it does, the answer must
      // not promise a continuation (2026-12-13): the promise belongs to the
      // REGISTRATION, not to the fact that some restart is pending.
      let willResume = false
      if (queued.accepted && queued.joined === true) {
        // THE JOIN (2026-12-13, restart cycle, step 3): the cycle was already
        // pending, so this call registered itself in it instead of opening a
        // second one - and the cycle's identity did not move.
        willResume = queued.willResume === true
        for (const sentence of joinedWords(willResume)) parts.push(sentence)
      } else if (queued.accepted) {
        willResume = queued.willResume === true
        parts.push(`${RESTART_QUEUED_TEXT}。`)
        if (!willResume) parts.push(`${NOT_RESUMED_TEXT}。`)
      } else if (queued.blocked && queued.blocked.canRestart === false) {
        // THIS HOST CAN NEVER BE RESTARTED. Answering "queued" here would be
        // a promise nobody can keep.
        parts.push(`这台宿主没有重启手段：${queued.blocked.reason}。所以没有排队重启——排上去也不会发生。`)
        return answer('failed', [], [], null, parts.join(' '), RESTART_CAPABILITY_NEXT_STEP)
      } else if (queued.alreadyQueued === true) {
        // THE HOST SAID SO: a restart IS pending and this request joins it,
        // so the change goes out with that one. That is "already queued", not
        // a failure - and it is not a reason to call this tool again.
        //
        // ONLY HERE. The other four branches (mode=restart, no-hmr, the
        // leftover and the stale one) do NOT recognize "already queued" -
        // and that is a decision, not an oversight (2026-12-08): in those
        // four the restart really was not queued, or the reload really was
        // half done, and saying "already queued" there would be the very
        // same kind of lie this branch was fixed for.
        //
        // AND THE JOIN IS REAL (2026-12-13, step 2): the caller is REGISTERED
        // as one of the sessions the pending restart will wake. The words
        // "重启之后接着说" are only allowed after that registration - before
        // this, the branch pushed the sentence and registered nobody, so the
        // restart came and this session stayed silent for ever.
        //
        // THE JOIN IS TRIED ONCE (2026-12-13, step 3): a seam that already
        // refused the join (`joined: false`) is not asked a second time.
        let joined = { joined: false, willResume: false }
        if (queued.joined !== false) joined = await joinPendingRestart(exec)
        willResume = joined.joined === true && joined.willResume === true
        for (const sentence of joinedWords(willResume)) parts.push(sentence)
      } else {
        // THE QUEUE REFUSED, AND IT DID NOT SAY "already queued". Then
        // NOTHING is known about a pending restart, so nothing may be
        // promised: the change is not applied and the reader has to be told
        // the truth - a manual restart, not another call of this tool.
        const why = typeof queued.reason === 'string' && queued.reason !== ''
          ? `（宿主说：${queued.reason}）`
          : ''
        parts.push(`重启没有排上队${why}，所以这一轮没有排上队：这次改动还没有生效。`)
        return answer('failed', [], [], null, parts.join(' '), '重启没有排上队：请让用户手动重启宿主。')
      }
      return restartQueuedAnswer({ willResume, reason: parts.join(' ') })
    }

    // THE CLIENT GRAPH BEFORE THE RELOAD. These are the bytes the page runs
    // right now; the graph after the reload says whether they changed.
    const beforeGraph = readClientGraph(ctx)

    // (4) THE RELOAD, THROUGH THE QUEUE (2026-12-13, restart cycle, step 4).
    //
    // The host's `runExclusive` REJECTS a nested call, and `reconcileProfile`
    // THROWS when it is not inside one. Both are the host's rules, not this
    // plugin's - and the queue is how this plugin keeps them: the request goes
    // into the queue, and the queue runs it from the timer of the LOADED
    // PLUGIN, a context that has no HMR store and therefore cannot nest.
    //
    // THE KEY IS THE IDEMPOTENCY KEY OF THIS CALL. The same call cannot run
    // twice; two different calls are two different requests, and the second
    // one waits its turn instead of being dropped.
    const reloadKey = `apply:${++reloadCounter}`
    const queuedReload = getReloadQueue().requestReload({ key: reloadKey, meta: { mode } })
    const guarded = queuedReload.then(
      (value) => ({ kind: 'done', value }),
      (error) => ({ kind: 'failed', error }),
    )

    // (3) THE TIMEOUT. The race never PRETENDS the reload worked: the slow
    // branch answers "still running", and the work really settles in the
    // background - the queue keeps it, so it is not lost.
    let timer = null
    const raced = await Promise.race([
      guarded,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve({ kind: 'timeout' }), timeoutMs)
      }),
    ])
    if (timer !== null) clearTimeout(timer)

    if (raced.kind === 'timeout') {
      return answer(
        'timeout',
        [],
        [],
        null,
        [modeNote, `重载还在进行，没有结束（等了 ${Math.round(timeoutMs / 1000)} 秒）。`].filter((part) => part !== '').join(' '),
        '过一会儿再查一次状态；现在不能说改动已经生效。',
      )
    }

    // THE QUEUE GAVE UP (2026-12-13, step 4): the host refused the transaction
    // again and again, so the request never got its turn. That is not a failure
    // of the change - it is the queue that ran out of chances - and the answer
    // says so instead of saying "failed".
    if (raced.kind === 'done' && raced.value && raced.value.kind === 'nested-timeout') {
      const error = raced.value.error
      log.warn('the reload queue gave up on a nested hot reload:', errorText(error))
      if (facts !== null && typeof facts === 'object') facts.status = 'nested-timeout'
      return answer(
        'timeout',
        [],
        [],
        null,
        [modeNote, `重载排队超时：宿主的热重载事务一直被判定为嵌套，重投了 ${raced.value.attempts} 次还是没有轮到它。`].filter((part) => part !== '').join(' '),
        '过一会儿再查一次状态；这次不能肯定改动已经生效。',
      )
    }

    if (raced.kind === 'failed' || (raced.kind === 'done' && raced.value && raced.value.ok === false)) {
      const error = raced.kind === 'failed' ? raced.error : raced.value.error
      log.warn('the hot reload failed:', errorText(error))
      return answer(
        'failed',
        [],
        [],
        null,
        [modeNote, `热重载失败：${errorText(error)}`].filter((part) => part !== '').join(' '),
        '改动没有生效（热重载失败）：请让用户手动重启宿主。',
      )
    }

    // (5) WHAT WAS ACTUALLY SWAPPED. The host does not say, so the loader
    // entries are compared: a new uid is a new plugin instance.
    const outcome = raced.kind === 'done' && raced.value && typeof raced.value.outcome === 'object'
      ? raced.value.outcome
      : {}
    const after = readLoaderSnapshot(serviceOf(ctx, 'loader'))
    const replaced = replacedPlugins(before, after)
    // THE CLIENT GRAPH AFTER THE RELOAD. The host recomposes it in a
    // microtask, so one macrotask of waiting makes sure the graph read here
    // is the NEW one and not the old one.
    await settle()
    const afterGraph = readClientGraph(ctx)
    // DOES THE PAGE HAVE TO BE REFRESHED? A precise answer when the host's
    // client graph can be read, a coarse one (and it says so) when it cannot.
    // THE `reload` GEAR DOES NOT EVEN LOOK: it skips the decision (and the
    // refresh switch) altogether, so the answer says "skipped", not "no".
    const refresh = mode === 'reload'
      ? null
      : decidePageRefresh({ before: beforeGraph, after: afterGraph, replaced })
    const pending = normalizePending(outcome.pending)
    const restartReason = typeof outcome.restartReason === 'string' && outcome.restartReason !== ''
      ? outcome.restartReason
      : null

    // (5.5) THE INSTALL FACTS. Three things the host does not report, all of
    // them read from the disk: a manifest that was written under this process,
    // an installed copy that drifted from the source directory, and whether
    // the two are the same file. The host's own answer is NOT enough: the
    // loader remembers `dsh.client` and `exports["./client"]` for the lifetime
    // of the process, so a reload cannot pick a new manifest up no matter what
    // `reconcileProfile()` says about it.
    //
    // THE PRE-CHECK (2.5) ALREADY READ THE MANIFEST, and this second look is
    // still worth it: it sees the plugins the reload just SWAPPED, and a
    // drift that belongs to a swapped plugin is invisible to a check that
    // ran before anything was swapped.
    const inspection = inspectInstalls(after, replaced)
    const manifestChanged = inspection.manifestChanged
    const drifted = inspection.drifted
    // THE NOTE IS PART OF THE ANSWER, NOT ONLY OF THE LOG. A fact that could
    // not be read is a fact that is not there - but the reader has to be told
    // that it is missing, or the silence reads as "there was nothing to find".
    const inspectionNote = inspection.note

    // (5.6) DID THE RELOAD REALLY TAKE EFFECT?
    //
    // THE VERDICT IS COMPUTED HERE, WHERE EVERY FACT IS AT HAND, AND ACTED ON
    // FURTHER DOWN - where the branches that already queue a restart have had
    // their say, so a restart is never queued twice.
    //
    // THE HOST SAYS "THE RELOAD FINISHED". IT DOES NOT SAY "THE NEW CODE IS
    // RUNNING", and that gap is the one failure nothing else catches: a
    // plugin whose file was written, whose instance was never swapped, and
    // whose old code is still running. The answer would say "the change took
    // effect" and nobody would ever look again.
    //
    // "THE RELOAD SWAPPED NOTHING" IS NOT A FAILURE BY ITSELF: the host's own
    // file watcher may have swapped the plugin before this call even started.
    // What is a failure is a plugin that was written to, and that has been
    // running the very same instance ever since.
    const verified = readLoaderSnapshot(serviceOf(ctx, 'loader'))
    const profileDir = profileDirOf(ctx)
    // THE ENTRIES, NOT THEIR LABELS: the label of a plugin the host loaded
    // from a profile bundle is the configuration line id, not the package.
    //
    // THE LABELS GO WITH THEM (2026-12-09). The check answers "which plugins
    // does the host hold, so that the disk can be compared with the code that
    // runs" - and it refuses to compare anything when it is not told. Without
    // them it returned at its first guard, and the answer below was written
    // against a check that had never run: "the disk did not change" said
    // about a file that HAD changed. The labels are the names of the loaded
    // plugins, so the check can find them on the disk.
    const changed = changedSinceLastLook({ ctx, entries: verified, labels: labelsOf(verified) })
    let stale = []
    if (!changed.ok) {
      // DEGRADED, NEVER BLOCKING. A fact that cannot be read is a fact that
      // is not there, and this plugin's first duty is to come up even when the
      // host does not.
      log.warn('the reload could not be checked:', changed.note)
    } else {
      stale = stalePlugins({ snapshot: verified, state: readSwapState(), changed: changed.changed, profileDir })
    }
    // The entries are remembered BEFORE any branch returns: the next call
    // measures against this one.
    rememberSwapState(verified)

    // (5.7) THE LEFTOVER, SPLIT INTO TWO BUCKETS (2026-12-13, restart cycle,
    // step 3).
    //
    // THE VERDICT OF THIS CALL IS ABOUT THIS CALL. The leftovers the host
    // reports can belong to somebody else - another conversation queued a
    // restart, another session's plugin was upgraded - and judging them as
    // this call's failure is exactly the lie this split removes.
    //
    // THE RULE IS IN ONE PLACE (`attributeLeftover`): a leftover is this
    // call's when the process does not owe it yet and this call either
    // swapped nothing or can name it; the rest is the process' debt.
    const attribution = attributeLeftover({
      pending,
      restartReason,
      manifestChanged,
      replaced,
      ledger: processState.needs,
      cyclePending: processState.cyclePending,
      since: callStartedAt,
      // WHAT WAS WRITTEN DURING THIS CALL: the window is this call's, and a
      // file that was written before it is not this call's doing.
      diskChanged: writtenDuring({
        changed: changed.changed,
        urls: pending.map((item) => item.url),
        since: callStartedAt,
      }),
    })

    // (8) THE RESULT IS WRITTEN DOWN BEFORE IT IS ANSWERED. The reload may
    // have replaced this very plugin, and a replaced instance keeps nothing
    // in memory: the checkpoint on disk is the only thing that survives.
    try {
      persist()
    } catch (error) {
      log.warn('the checkpoint could not be written after the reload:', errorText(error))
    }

    const parts = []
    // THE GEAR IS SAID FIRST: the answer says which gear it ran on, before
    // anything else, so a reader sees it without knowing the internals.
    if (modeNote !== '') parts.push(modeNote)
    if (replaced.length > 0) parts.push(`热重载换掉了这些插件：${replaced.join('、')}。`)
    else parts.push('热重载没有换掉任何插件。')
    // THE LEFTOVER THIS CALL IS RESPONSIBLE FOR (2026-12-13, restart cycle,
    // step 3): it is what the verdict is about, so it is said first.
    for (const item of attribution.mine.pending) {
      const text = describeReason(item.reason)
      parts.push(text !== '' ? `${item.url}：${text}。` : `${item.url}：宿主说它要等一次重启。`)
    }
    if (attribution.mine.restartReason !== null) {
      const text = describeReason(attribution.mine.restartReason)
      parts.push(text !== '' ? `还有一个全局原因：${text}。` : `还有一个全局原因：${attribution.mine.restartReason}。`)
    }
    // THE LEFTOVER THAT IS NOT THIS CALL'S (2026-12-13, restart cycle, step 3).
    //
    // It is a real debt of the process - somebody else's change is still
    // waiting for a new process - so it is said out loud. It does NOT judge
    // this call: the verdict is about what this call did.
    const theirs = attribution.theirs
    if (theirs.pending.length > 0 || theirs.restartReason !== null || theirs.manifest.length > 0) {
      const spoken = []
      for (const item of theirs.pending) {
        const text = describeReason(item.reason)
        spoken.push(text !== '' ? `${item.url}：${text}` : `${item.url}：宿主说它要等一次重启`)
      }
      if (theirs.restartReason !== null) {
        const text = describeReason(theirs.restartReason)
        spoken.push(text !== '' ? `还有一个全局原因：${text}` : `还有一个全局原因：${theirs.restartReason}`)
      }
      for (const record of theirs.manifest) {
        spoken.push(`${record.name} 的 package.json 在这个进程启动之后被改过`)
      }
      parts.push(`另外，这个进程还欠着的东西跟这次调用无关（已经排着的那次重启会把它带出来），也不影响这次调用的结论：${spoken.join('；')}。`)
    }
    if (changes.length > 0) parts.push(`你报告的改动：${changes.join('、')}（这一项不参与判断，只用来对照）。`)
    else parts.push('你没有说明改了些什么（changes 是空的）。')
    // THE STALE FACT, IN THE WORDS THE CHECK SUPPORTS.
    //
    // "The files on disk are newer than the code that runs" is NOT a reason
    // to restart (2026-12-09, the host's own document, dsh-hmr): the host
    // replaces a package whose files changed on disk at the NEXT
    // recomposition - an edited link: package, an upgraded dependency - and a
    // restart would load the very same files, so it cannot help.
    //
    // So the answer says what IS true: the change is not live yet, and the
    // host puts it in place at the next recomposition. It never claims the
    // change took effect, and it never queues a restart.
    if (stale.length > 0) {
      parts.push(`磁盘上的文件比现在跑着的代码新：${stale.join('、')}。宿主会在下一次重新组合（profile 重新组合，或插件管理器触发）时把它们换上——原地改过的包就是这么生效的，所以不需要重启。`)
    }
    // (2.6) NOTHING WAS SWAPPED BY THIS CALL.
    //
    // USER REPORT (2026-12-09): the answer used to add "这类改动常常要重启才
    // 生效", and the caller queued a second restart that was later withdrawn.
    //
    // A reload that swapped nothing means the host found nothing newer on disk
    // than the copies it holds - so there is nothing left to apply, and the
    // change is either already live or was never on disk. A restart cannot
    // help either way; only the host saying a module needs a new process (or a
    // manifest written under this process) can, and both are decided EARLIER,
    // in the routing above.
    //
    // THE CONCLUSION FOLLOWS THE CHECK, NEVER THE OTHER WAY ROUND (2026-12-09):
    //
    //   - the check found something newer on disk: the change is NOT live
    //     yet, and the host swaps it at the next recomposition. The sentence
    //     above says so, and nothing more is said here - in particular, the
    //     answer does not claim the disk did not change;
    //   - the check could not run: this round did not check, and the answer
    //     says so instead of pretending the change is live;
    //   - the check ran and found nothing: the change is live.
    if (replaced.length === 0 && pending.length === 0 && restartReason === null && changes.length > 0) {
      if (stale.length === 0) {
        parts.push(changed.ok
          ? '宿主没有检测到任何变化：这次没有可换的东西（改动要么已经在之前生效，要么磁盘上没变），不需要重启。'
          : `宿主没有检测到任何变化：这次没有可换的东西（热重载没有换掉任何插件）；这一轮没有检查改动是不是已经在跑（${changed.note}），所以还不知道它是不是已经换上；不需要重启。`)
      }
    }
    if (note !== '') parts.push(`备注：${note}`)
    // THE PAGE VERDICT. The answer has six keys and no room for a seventh,
    // so the verdict about the page goes into the WORDS: `reason` says
    // whether the page has to be refreshed (and whether that answer is
    // precise or a rough one), `nextStep` says what to tell the user.
    // THE GEAR DECIDES THE WORDS: `reload` skipped the decision, `refresh`
    // forces the refresh whatever the artifacts did.
    const refreshText = refresh === null
      ? '页面要不要刷新：按你指定的档位（reload）跳过了刷新判定——页面没有被要求刷新。'
      : (mode === 'refresh'
        ? '页面要不要刷新：要刷新——按你指定的档位（refresh），不管界面产物变没变都刷新；页面里没发出去的草稿会丢，先跟用户说一声。'
        : describePageRefresh(refresh))
    if (refreshText !== '') parts.push(refreshText)

    // THE MANIFEST FINDING. A plugin's package.json was written after this
    // process started, so the loader is holding on to a manifest that is no
    // longer on disk: it read `dsh.client` and `exports["./client"]` once, at
    // startup, and keeps them for the lifetime of the process. A reload cannot
    // pick the new manifest up - that plugin has to be replaced by a NEW
    // PROCESS. This is read from the disk, so it does not depend on
    // `reconcileProfile()` having noticed it.
    if (attribution.mine.manifest.length > 0) {
      parts.push(`这些插件的 package.json 在这个进程启动之后被改过：${attribution.mine.manifest.map((record) => record.name).join('、')}。加载器只在启动时读一次清单，并把 dsh.client 和 exports["./client"] 记一辈子，热重载换不掉它，必须换进程。`)
    }

    // THE INSTALL INSPECTION CONCLUDED NOTHING - SO SAY SO. The answer has
    // six keys and no room for a seventh, so the note goes into the WORDS:
    // the reader learns that the copy/manifest check did not conclude,
    // instead of reading the silence as "there was nothing to find".
    if (inspectionNote !== '') {
      parts.push(`安装副本与清单的检查没有结论：${inspectionNote}`)
    }

    // (6) THE INSTALLED COPY DRIFTED FROM THE SOURCE DIRECTORY.
    //
    // This is NOT a stronger kind of restart - it is a PRECONDITION. The host
    // runs a COPY, so a restart would load the very same stale copy: the
    // change would still not be live, and the answer would promise something
    // the host cannot deliver. So this branch queues NOTHING and says what to
    // do instead.
    //
    // IT IS A BRANCH OF ITS OWN, NEVER AN ENTRY IN A RANKING. A ranking ("the
    // strongest action wins") is exactly what swallows it: an action the
    // ranking does not know gets rank -1, is dropped, and a dropped action is
    // a change that gets reported as done. This one is not "a restart, only
    // stronger" - it is "a restart does not help", and it has to be said out
    // loud.
    if (drifted.length > 0) {
      // THE DRIFT IS A DEBT OF THE PROCESS (2026-12-13, step 3): it is
      // written into the ledger, because a reinstall - not a restart - is
      // what settles it.
      reportProcessNeeds(processNeedsFrom({ drifted }))
      parts.push(`安装副本与源目录内容不一致，重载和重启都换不掉，需要先重装：${drifted.map((record) => `${record.name}（${record.drift.slice(0, 3).join('、')}${record.drift.length > 3 ? ` 等 ${record.drift.length} 个文件` : ''}）`).join('；')}。逐个运行时文件做的 SHA-256 比对：源目录 ${drifted[0].sourceDir}，安装副本 ${drifted[0].installedDir}。`)
      for (const record of drifted) parts.push(`${describeInstallEvidence(record)}。`)
      parts.push('所以这一轮没有排队重启：重启装的还是这份旧副本，重启也换不掉你改的那份。')
      return answer(
        'failed',
        replaced,
        pending,
        restartReason,
        parts.join(' '),
        `先重装 ${drifted.map((record) => record.name).join('、')}：把 profile 里它的依赖改成 link:（或重新 pnpm install）再装一次；装完再调用一次 continuum_apply。`,
      )
    }

    // (7) SOMETHING IS LEFT OVER: only a restart can finish the job.
    //
    // AND IT IS THIS CALL'S LEFTOVER (2026-12-13, restart cycle, step 3): a
    // leftover that belongs to somebody else does not make this call a
    // failure, and it does not make it queue a restart either. The call
    // answers what it did, and the other session's debt stays that session's
    // business (it is in the ledger, and `continuum_status` reports it).
    const minePending = attribution.mine.pending
    const mineReason = attribution.mine.restartReason
    const mineManifest = attribution.mine.manifest
    if (minePending.length > 0 || mineReason !== null || mineManifest.length > 0) {
      // THE GEAR SAYS: DO NOT ESCALATE. `reload` and `refresh` are one gear
      // each, and neither of them is the restart gear, so the leftover is
      // said out loud instead of being escalated behind the caller's back.
      if (mode !== 'auto') {
        parts.push(minePending.length > 0 || mineReason !== null
          ? `宿主报告有模块只能靠重启才生效；按你指定的档位（${mode}）这次没有排队重启，那部分改动还没有生效。`
          : `按你指定的档位（${mode}）这次没有排队重启，那份清单的改动还没有生效。`)
        return answer(
          'failed',
          replaced,
          pending,
          restartReason,
          parts.join(' '),
          '重载做了，但那几个模块还没有生效：要让它们生效，请让用户手动重启宿主。',
        )
      }
      // WHY THE RESTART IS NEEDED, IN ONE PHRASE. The manifest case is NOT the
      // host's reason, so it is named as what it is.
      const why = minePending.length > 0
        ? `${minePending.length} module(s) keep their old code`
        : (mineReason !== null
          ? mineReason
          : 'a plugin manifest changed after this process started')
      const queued = await requestRestart(
        `the change needs a restart: ${why}`,
        exec,
        {
          // THE CYCLE THAT IS ALREADY PENDING IS JOINED (2026-12-13, step 3):
          // this change goes out with it, and the cycle's identity does not
          // move - the first requester keeps it.
          mode: processState.cyclePending ? 'join' : 'start',
          needsProcess: processNeedsFrom({
            pending: minePending,
            restartReason: mineReason,
            manifestChanged: mineManifest,
          }),
        },
      )
      if (!queued.accepted) {
        const refusal = refusalOf(queued, {
          reason: '重启没有排上队，需要手动重启。',
          nextStep: '改动只做了一半：这次没能排上队，请让用户手动重启宿主。',
        })
        parts.push(refusal.reason)
        if (refresh !== null && refresh.refresh === true) parts.push('页面还没更新，要手动重启才会带出来。')
        return answer(
          'failed',
          replaced,
          minePending,
          mineReason,
          parts.join(' '),
          refusal.nextStep,
        )
      }
      parts.push(`${RESTART_QUEUED_TEXT}。`)
      if (queued.willResume !== true) parts.push(`${NOT_RESUMED_TEXT}。`)
      if (refresh !== null && refresh.refresh === true) parts.push('页面不用单独刷新：这次排队的重启会把它带出来。')
      return restartQueuedAnswer({
        willResume: queued.willResume === true,
        replaced,
        pending: minePending,
        restartReason: mineReason,
        reason: parts.join(' '),
      })
    }

    // (7.2) THE RELOAD DID NOT TAKE EFFECT - AND WHAT THE HOST DOES ABOUT IT.
    //
    // THE STALE FACT IS REPORTED ABOVE, WHERE THE CHECK PRODUCED IT. It is
    // NOT a reason to restart (2026-12-09, the host's own document, dsh-hmr):
    // the host replaces a package whose files changed on disk at the NEXT
    // recomposition - an edited link: package, an upgraded dependency - and a
    // restart would load the very same files, so it cannot help.
    //
    // THE SECOND RESTART ENTRY IS GONE (2026-12-09). This branch used to queue
    // a restart here, and the same answer then contradicted itself: it said
    // that no restart was needed AND that one was queued - the caller could
    // not act on that. The host decides what needs a new process, and it says
    // so in `pending` / `restartReason` / the manifest - all three are decided
    // EARLIER, in the routing above.
    //
    // SO NOTHING IS QUEUED HERE. The answer says the change is not live yet,
    // and that the host will put it in place at the next recomposition.

    // (7) THE PAGE REFRESH SWITCH. Only here: the change really took effect
    // through the reload, so the page is the only thing left that could be
    // running the old bytes. A queued restart brings the page back anyway.
    // THE `refresh` GEAR ASKS FOR IT ANYWAY (the artifacts may be unchanged);
    // the `reload` GEAR NEVER ASKS (it does not even look).
    // DID THE PAGE REALLY GET REFRESHED? (2026-12-07) `did` reports what
    // happened, so it follows bumpPageRefresh()'s answer and not the mere
    // intention: a host with no refresh switch refreshed nothing, and saying
    // "reload+refresh" there would be the same kind of lie the model then
    // repeats to the user.
    let pageRefreshed = false
    if (refresh !== null && (refresh.refresh === true || mode === 'refresh')) {
      pageRefreshed = bumpPageRefresh()
      parts.push(
        pageRefreshed
          ? '已经通知页面自己刷新（最多四秒后，不用你按 F5）。'
          : '这台宿主没有刷新开关，页面可能还是旧的。',
      )
    }

    // WHAT THE NEXT STEP SAYS MUST MATCH WHAT THE CHECK KNOWS (2026-12-09).
    //
    //   - the disk is newer than the code that runs: the change is NOT live
    //     yet. The host puts it in place at the next recomposition - that is
    //     how an edited link: package takes effect - and a restart is not it;
    //   - the check could not run and nothing was swapped: this round did not
    //     check, so the answer must not promise that the change is live;
    //   - the check ran and found nothing: the change is live.
    const pageNote = refresh === null
      ? '按你指定的档位（reload）没有刷新页面，输入框里没发出去的草稿还在。'
      : (mode === 'refresh'
        ? '按你指定的档位（refresh）页面几秒内会自己刷新一下（输入框里没发出去的草稿会丢，先跟用户说一声）。'
        : (refresh.refresh === true
          ? '界面变了，页面几秒内会自己刷新一下（输入框里没发出去的草稿会丢，先跟用户说一声）。'
          : '页面不用刷新，输入框里没发出去的草稿还在。'))
    const nextStep = stale.length > 0
      ? `那几个插件还没换上：宿主会在下一次重新组合时换上它们（不用换进程）；${pageNote}接着验证一下新行为。`
      : (!changed.ok && replaced.length === 0
        ? `这一轮没有检查改动是不是已经在跑，所以还不能肯定它是不是生效了；${pageNote}接着验证一下新行为。`
        : `改动已经生效，不需要再做别的；${pageNote}接着验证一下新行为。`)

    // THE LEDGER FACTS OF THIS CALL (2026-12-13, restart cycle, step 4): what
    // the record says about the change, so a reader of the ledger does not
    // have to guess which kind of change it was.
    if (facts !== null && typeof facts === 'object') {
      facts.kind = applyKindOf({ manifestChanged, drifted })
      facts.target = replaced[0] ?? manifestChanged[0]?.name ?? drifted[0]?.name ?? ''
      facts.manifestChanged = manifestChanged.map((record) => record.name)
      facts.loaderEntries = loaderEntriesOf(verified)
    }

    return answer(
      'reloaded',
      replaced,
      // THE STRUCTURED FIELDS CARRY THIS CALL'S LEFTOVER (2026-12-13, restart
      // cycle, step 3): the other session's debt is said in the `reason` (a
      // sentence of its own) and it does not travel in this call's verdict.
      minePending,
      mineReason,
      parts.join(' '),
      nextStep,
      pageRefreshed ? 'reload+refresh' : 'reload',
    )
  }

  /**
   * THE STATUS OF A CALL IN THE LEDGER (2026-12-13, review F6).
   *
   * The ledger says `ok` only for a call that ended the way it usually does.
   * A call that FAILED or that TIMED OUT is recorded with its own word, so a
   * reader of the ledger cannot read a failure as a success - the old code
   * wrote `ok` for every call, and a failed reload was recorded as a success.
   *
   * `nested-timeout` is the queue's own word: the request never got its turn,
   * which is not the same as the reload having failed.
   *
   * @param {string} action the action of the answer
   * @param {string} status what the call itself said
   * @returns {string} the status to write into the ledger
   */
  const ledgerStatusOf = (action, status) => {
    if (status === 'nested-timeout') return status
    if (action === 'failed' || action === 'timeout') return action
    return 'ok'
  }

  /**
   * THE DOOR (2026-12-13, restart cycle, step 4).
   *
   * Every call goes through here, so the ledger gets a record of EVERY call -
   * the ones that reloaded, the ones that queued a restart, the ones that
   * failed. The record is written AFTER the answer is known and BEFORE the
   * answer is returned: the reload may have replaced this very plugin, and a
   * replaced instance keeps nothing.
   *
   * @param {object} args the tool arguments
   * @param {unknown} exec the host's execution context
   * @returns {Promise<object>} the eight-key answer
   */
  const apply = async (args = {}, exec = null) => {
    // THE EXCEPTION OF THIS CALL, IF ANY (t15 / F-A): claimed at the start so a
    // stale text from an earlier call can never be reported on this one.
    lastApplyError = ''
    const facts = { kind: null, target: '', manifestChanged: [], loaderEntries: [], status: 'ok', error: '' }
    const result = await runApply(args, exec, facts)
    facts.error = lastApplyError
    lastApplyError = ''
    try {
      recordApply({
        at: Date.now(),
        action: result.action,
        did: result.did,
        reason: result.reason,
        target: facts.target,
        replaced: result.replaced,
        pending: result.pending,
        manifestChanged: facts.manifestChanged,
        kind: facts.kind ?? applyKindOf({}),
        loaderEntries: facts.loaderEntries,
        status: ledgerStatusOf(result.action, facts.status),
        error: facts.error,
      })
    } catch (error) {
      // THE LEDGER IS A BOOKKEEPING, NOT THE CALL: a ledger that cannot be
      // written does not unmake the change that already happened.
      log.warn('the apply ledger could not be written:', errorText(error))
    }
    return result
  }

  // THE FIRST LOOK. The loader entries as they are right now - the baseline
  // every later verdict is measured against. It is taken HERE, when this
  // plugin loads, because that is the last moment before anything can be
  // edited: the host's own file watcher may swap a plugin the moment its
  // file changes, and only a baseline from before that tells the two apart.
  rememberSwapState(readLoaderSnapshot(serviceOf(getContext(), 'loader')))

  return { apply }
}
