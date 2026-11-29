/**
 * dsh-autorestart - 局外救援台（DSH 完全不运行时也能用）。
 *
 * WHY THIS FILE EXISTS:
 *
 * 这个插件的快照是「DSH 起得来才写得出来」的东西：备份由插件在重启前触发，
 * 回滚由插件在设置页里点。真到了 DSH 起不来的那天（起不来 → 没有设置页 →
 * 没有回滚按钮），用户手上就只剩一堆没人读的目录。
 *
 * 所以这里有一个「局外」的入口：双击 launch-rescue.bat，用 DSH 自带的 node
 * 起一个只绑 127.0.0.1 的小服务，列出全部快照，并允许点一下回滚。
 *
 * THE ONE RULE THAT SHAPES EVERYTHING HERE:
 *
 * 这个进程不许依赖 DSH 运行时。它只 import `node:*` 和本仓的
 * `lib/backup.js` / `lib/restart-verdict.js`（这两个模块自己只用 node 内置
 * 模块）。没有 `@deepseek/*`，没有插件宿主，没有配置服务。于是 DSH 挂掉、
 * 插件没加载、profile 读不出来的时候，这个页面照样起得来。
 *
 * WHAT IT DOES NOT DO:
 *
 * - 它不删快照。只读列表 + 一次回滚。删快照仍然是插件自己的事。
 * - 它不写 profile，除非用户带着一次性 token 明确点了「确认回滚」。
 * - 它不假装自己知道哪份快照是好的：没有启动验证记录的那份，页面上就写
 *   「这份没被启动验证过」，而不是替用户做一个它没有依据的判断。
 *
 * ESM only, Node builtins only. No DSH / npm imports.
 */

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import {
  backupsRoot,
  isUsableRestorePoint,
  latestKnownGood,
  listBackupIdentities,
  restoreBackup,
} from '../../lib/backup.js';
import { detectPreviousCrash, readBootState, summaryOf } from '../../lib/boot-state.js';
import { readRestartVerdict, summarizeRestartVerdict } from '../../lib/restart-verdict.js';

/** The directory this file lives in (the static page sits next to it). */
const HERE = path.dirname(fileURLToPath(import.meta.url));

/** The single-file page. It is read from disk, never from the network. */
const PAGE_FILE = path.join(HERE, 'index.html');

/** The only address this server ever binds. */
export const HOST = '127.0.0.1';

/** How long the one-time token is (bytes). 16 bytes = 32 hex characters. */
export const TOKEN_BYTES = 16;

/**
 * The command line this tool understands.
 *
 * @param {string[]} argv
 * @returns {{ stateDir: string, backupsDir: string, profileDir: string, port: number, open: boolean, help: boolean }}
 */
export function parseArgs(argv = []) {
  const list = Array.isArray(argv) ? argv.map((value) => String(value ?? '')) : [];
  const out = { stateDir: '', backupsDir: '', profileDir: '', port: 0, open: true, help: false };
  for (let index = 0; index < list.length; index += 1) {
    const arg = list[index];
    const next = () => (index + 1 < list.length ? list[index + 1] : '');
    if (arg === '--state-dir') { out.stateDir = next(); index += 1; continue; }
    if (arg.startsWith('--state-dir=')) { out.stateDir = arg.slice('--state-dir='.length); continue; }
    if (arg === '--backups-dir') { out.backupsDir = next(); index += 1; continue; }
    if (arg.startsWith('--backups-dir=')) { out.backupsDir = arg.slice('--backups-dir='.length); continue; }
    if (arg === '--profile-dir') { out.profileDir = next(); index += 1; continue; }
    if (arg.startsWith('--profile-dir=')) { out.profileDir = arg.slice('--profile-dir='.length); continue; }
    if (arg === '--port') { out.port = Number.parseInt(next(), 10) || 0; index += 1; continue; }
    if (arg.startsWith('--port=')) { out.port = Number.parseInt(arg.slice('--port='.length), 10) || 0; continue; }
    if (arg === '--no-open') { out.open = false; continue; }
    if (arg === '--help' || arg === '-h') { out.help = true; continue; }
  }
  return out;
}

/** The help text (Chinese, like the rest of the page). */
export function helpText() {
  return [
    'DSH 局外救援台 —— DSH 起不来时也能列快照、回滚。',
    '',
    '用法：node tools/rescue/rescue-server.mjs [选项]',
    '',
    '  --state-dir <目录>    插件的状态目录（里面是 backups/）',
    '                        默认 <DSH_HOME 或 ~/.dsh>/storages/dsh-autorestart',
    '  --backups-dir <目录>  直接指定快照根目录（优先于 --state-dir/backups）',
    '  --profile-dir <目录>  回滚写回的目标 profile 目录',
    '                        默认 <DSH_HOME 或 ~/.dsh>/profiles/<DSH_PROFILE 或 desktop>',
    '  --port <端口>        监听端口，默认 0（由系统分配）',
    '  --no-open            不自动打开浏览器',
    '  --help               显示这段说明',
  ].join('\n');
}

/**
 * Where this run reads from and writes to.
 *
 * The precedence is deliberately "what somebody SAID outranks what we guessed":
 * a command line flag beats an environment variable beats the default.
 *
 * @param {{ argv?: string[], env?: object, homeDir?: string }} [options]
 * @returns {{
 *   home: string, homeSource: string, profileName: string,
 *   stateDir: string, stateDirSource: string,
 *   backupsDir: string, backupsDirSource: string,
 *   profileDir: string, profileDirSource: string,
 *   problems: Array<object>
 * }}
 */
export function resolvePaths(options = {}) {
  const settings = options !== null && typeof options === 'object' ? options : {};
  const env = settings.env !== null && typeof settings.env === 'object' ? settings.env : process.env;
  const homeDir = typeof settings.homeDir === 'string' && settings.homeDir !== '' ? settings.homeDir : os.homedir();
  const args = parseArgs(settings.argv);

  const explicitHome = typeof env.DSH_HOME === 'string' ? env.DSH_HOME.trim() : '';
  const home = explicitHome !== '' ? explicitHome : path.join(homeDir, '.dsh');
  const homeSource = explicitHome !== '' ? '环境变量 DSH_HOME' : `默认（${home}）`;

  const profileName = typeof env.DSH_PROFILE === 'string' && env.DSH_PROFILE.trim() !== ''
    ? env.DSH_PROFILE.trim()
    : 'desktop';

  const stateDir = args.stateDir !== ''
    ? path.resolve(args.stateDir)
    : path.join(home, 'storages', 'dsh-autorestart');
  const stateDirSource = args.stateDir !== '' ? '命令行 --state-dir' : homeSource;

  const backupsDir = args.backupsDir !== ''
    ? path.resolve(args.backupsDir)
    : backupsRoot(stateDir);
  const backupsDirSource = args.backupsDir !== '' ? '命令行 --backups-dir' : `${stateDirSource} 下的 backups/`;

  const explicitProfileDir = typeof env.DSH_PROFILE_DIR === 'string' ? env.DSH_PROFILE_DIR.trim() : '';
  const profileDir = args.profileDir !== ''
    ? path.resolve(args.profileDir)
    : (explicitProfileDir !== ''
      ? path.resolve(explicitProfileDir)
      : path.join(home, 'profiles', profileName));
  const profileDirSource = args.profileDir !== ''
    ? '命令行 --profile-dir'
    : (explicitProfileDir !== '' ? '环境变量 DSH_PROFILE_DIR' : `${homeSource} 下的 profiles/${profileName}`);

  const paths = {
    home,
    homeSource,
    profileName,
    stateDir,
    stateDirSource,
    backupsDir,
    backupsDirSource,
    profileDir,
    profileDirSource,
  };
  paths.problems = pathProblems(paths);
  return paths;
}

/**
 * THE PART THAT MUST NEVER BE SILENT (workspace rule: 缺省失配必须当场报错).
 *
 * Every path we could not reach is reported with three things: which path is
 * unreachable, which one we actually tried, and what to change. A page that
 * shows an empty list without saying why is worse than no page at all.
 *
 * @param {object} paths
 * @returns {Array<{ key: string, path: string, source: string, message: string }>}
 */
export function pathProblems(paths) {
  const problems = [];
  const exists = (target) => {
    try { return fs.existsSync(target); } catch { return false; }
  };
  if (!exists(paths.stateDir)) {
    problems.push({
      key: 'stateDir',
      path: paths.stateDir,
      source: paths.stateDirSource,
      message: `状态目录不可达：当前试的是 ${paths.stateDir}（来源：${paths.stateDirSource}）。`
        + '请用 --state-dir <目录> 指向插件的状态目录，或设置环境变量 DSH_HOME 指向正确的 DSH 主目录。',
    });
  }
  if (!exists(paths.backupsDir)) {
    problems.push({
      key: 'backupsDir',
      path: paths.backupsDir,
      source: paths.backupsDirSource,
      message: `快照目录不可达：当前试的是 ${paths.backupsDir}（来源：${paths.backupsDirSource}）。`
        + '请用 --backups-dir <目录> 直接指定快照根目录，或用 --state-dir 指向含有 backups/ 的状态目录。',
    });
  }
  if (!exists(paths.profileDir)) {
    problems.push({
      key: 'profileDir',
      path: paths.profileDir,
      source: paths.profileDirSource,
      message: `回滚目标目录不可达：当前试的是 ${paths.profileDir}（来源：${paths.profileDirSource}）。`
        + '请用 --profile-dir <目录> 指定要写回的 profile，或设置环境变量 DSH_PROFILE / DSH_HOME。',
    });
  }
  return problems;
}

/**
 * Every snapshot, newest first, in the shape the page needs.
 *
 * `usable` is the plugin's OWN criterion (isUsableRestorePoint): a copy that
 * was never certified by a boot record is NOT usable, and the page says so
 * instead of pretending the newest copy is a safe one.
 *
 * @param {string} backupsDir
 * @returns {Array<object>}
 */
export function listSnapshots(backupsDir) {
  let entries = [];
  try {
    entries = listBackupIdentities(backupsDir);
  } catch {
    return [];
  }
  return entries.map((entry) => {
    const boot = entry && entry.boot !== null && typeof entry.boot === 'object' ? entry.boot : null;
    return {
      stamp: typeof entry.name === 'string' ? entry.name : '',
      name: typeof entry.name === 'string' ? entry.name : '',
      dir: typeof entry.dir === 'string' ? entry.dir : '',
      at: Number.isFinite(entry.at) ? entry.at : null,
      atLocal: typeof entry.atLocal === 'string' ? entry.atLocal : null,
      sizeBytes: Number.isFinite(entry.bytes) ? entry.bytes : null,
      fileCount: Number.isFinite(entry.files) ? entry.files : null,
      usable: isUsableRestorePoint(entry) === true,
      hasBootFacts: boot !== null,
      bootStarted: boot !== null && boot.started === true,
      bootContentMatched: boot !== null && boot.contentMatched === true,
      reason: typeof entry.reason === 'string' ? entry.reason : '',
    };
  });
}

/**
 * The copy the page recommends.
 *
 * The rule the user gave: prefer the copy a boot record proved; if there is no
 * such copy, fall back to "the most recent one" and say out loud that nobody
 * ever verified it.
 *
 * @param {string} backupsDir
 * @returns {{ verified: boolean, target: object|null, reason: string }}
 */
export function recommendSnapshot(backupsDir) {
  const snapshots = listSnapshots(backupsDir);
  let known = null;
  try {
    known = latestKnownGood(backupsDir);
  } catch {
    known = null;
  }
  if (known !== null && known !== undefined) {
    const match = snapshots.find((item) => item.stamp === known.name);
    return {
      verified: true,
      target: match !== undefined ? match : null,
      reason: '这份被启动验证过：重启后它起来过、内容也对得上。',
    };
  }
  if (snapshots.length > 0) {
    return {
      verified: false,
      target: snapshots[0],
      reason: '没有任何一份被启动验证过。这里给的是按时间倒序的第一份（最近的一份），它没被验证过。',
    };
  }
  return {
    verified: false,
    target: null,
    reason: '没有任何快照：目录里一份都没有，没法回滚。',
  };
}

/**
 * Everything the page needs to say about "how is it going right now".
 *
 * @param {object} paths
 * @returns {object}
 */
export function readStatus(paths) {
  const snapshots = listSnapshots(paths.backupsDir);
  const verdict = summarizeRestartVerdict(readRestartVerdict(paths.stateDir));
  const newest = snapshots.length > 0 ? snapshots[0] : null;
  // 「上次启动走没走完」由 boot-state 说（它是 DSH 自己写下的事实）；重启结果
  // 由 restart-verdict 说。两条都是只读，缺一条都不影响另一条。
  const bootState = readBootState(paths.stateDir);
  const crash = detectPreviousCrash(paths.stateDir);
  return {
    paths: {
      stateDir: paths.stateDir,
      stateDirSource: paths.stateDirSource,
      backupsDir: paths.backupsDir,
      backupsDirSource: paths.backupsDirSource,
      profileDir: paths.profileDir,
      profileDirSource: paths.profileDirSource,
    },
    problems: paths.problems,
    snapshotCount: snapshots.length,
    bootState: bootState === null ? null : {
      state: bootState.state,
      at: bootState.at,
      okAt: bootState.okAt,
      summary: summaryOf(bootState),
    },
    previousCrash: crash,
    lastRestart: verdict === null ? null : {
      result: verdict.result,
      mode: verdict.mode,
      startedAt: verdict.startedAt,
      verifiedAt: verdict.verifiedAt,
      durationMs: verdict.durationMs,
      failedChecks: verdict.failedChecks,
      reason: verdict.reason,
      snapshot: verdict.snapshot,
    },
    newestBootFacts: newest === null ? null : {
      stamp: newest.stamp,
      hasBootFacts: newest.hasBootFacts,
      started: newest.bootStarted,
      contentMatched: newest.bootContentMatched,
    },
  };
}

/**
 * Is this the token we handed out?
 *
 * The comparison is constant time, so a caller cannot learn the token by
 * measuring how long the answer took.
 *
 * @param {string} given
 * @param {string} expected
 * @returns {boolean}
 */
export function tokenMatches(given, expected) {
  const a = Buffer.from(String(given ?? ''), 'utf8');
  const b = Buffer.from(String(expected ?? ''), 'utf8');
  if (a.length !== b.length || a.length === 0) return false;
  return timingSafeEqual(a, b);
}

/**
 * Resolve the `dir` a rollback request asks for.
 *
 * A request may only name a copy INSIDE the backups root: a bare name is
 * joined onto the root, an absolute path must already be inside it. Anything
 * else is refused, so a crafted request cannot make this tool restore some
 * other directory of the disk.
 *
 * @param {string} raw
 * @param {string} backupsDir
 * @returns {{ ok: boolean, dir: string, error: string }}
 */
export function resolveBackupDir(raw, backupsDir) {
  const asked = typeof raw === 'string' ? raw.trim() : '';
  if (asked === '') return { ok: false, dir: '', error: '没有指定要回滚哪一份快照。' };
  const root = path.resolve(backupsDir);
  let candidate = asked;
  if (!path.isAbsolute(asked)) candidate = path.join(root, asked);
  candidate = path.resolve(candidate);
  const inside = candidate === root || candidate.startsWith(root + path.sep);
  if (!inside) {
    return { ok: false, dir: '', error: `只允许回滚快照目录里的副本，${candidate} 不在 ${root} 里面。` };
  }
  if (!fs.existsSync(candidate)) {
    return { ok: false, dir: '', error: `快照目录不存在：${candidate}` };
  }
  return { ok: true, dir: candidate, error: '' };
}

/**
 * The HTTP handler.
 *
 * Reads are open (they change nothing); EVERY write needs the one-time token
 * that was handed out with the URL. A missing or wrong token is 403.
 *
 * @param {{ paths: object, token: string }} options
 * @returns {(req, res) => void}
 */
export function createHandler(options = {}) {
  const paths = options.paths;
  const token = String(options.token ?? '');
  let page = null;

  const sendJson = (res, status, payload) => {
    const body = JSON.stringify(payload);
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': Buffer.byteLength(body),
    });
    res.end(body);
  };

  const sendText = (res, status, body, type = 'text/plain; charset=utf-8') => {
    res.writeHead(status, {
      'content-type': type,
      'cache-control': 'no-store',
      'content-length': Buffer.byteLength(body),
    });
    res.end(body);
  };

  const readBody = (req) => new Promise((resolve) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1024 * 64) req.destroy();
    });
    req.on('end', () => resolve(raw));
    req.on('error', () => resolve(''));
  });

  return async (req, res) => {
    const url = new URL(req.url ?? '/', `http://${HOST}`);
    const route = url.pathname;

    if (req.method === 'GET' && (route === '/' || route === '/index.html')) {
      if (page === null) {
        try {
          page = fs.readFileSync(PAGE_FILE, 'utf8');
        } catch {
          sendText(res, 500, `救援页面的文件读不出来：${PAGE_FILE}`);
          return;
        }
      }
      sendText(res, 200, page, 'text/html; charset=utf-8');
      return;
    }

    if (req.method === 'GET' && route === '/api/snapshots') {
      sendJson(res, 200, listSnapshots(paths.backupsDir));
      return;
    }

    if (req.method === 'GET' && route === '/api/recommend') {
      sendJson(res, 200, recommendSnapshot(paths.backupsDir));
      return;
    }

    if (req.method === 'GET' && route === '/api/status') {
      sendJson(res, 200, readStatus(paths));
      return;
    }

    if (req.method === 'POST' && route === '/api/rollback') {
      // THE WRITE GATE. No token, wrong token: 403, and nothing is touched.
      const given = url.searchParams.get('t') ?? '';
      if (!tokenMatches(given, token)) {
        sendJson(res, 403, { ok: false, restored: [], error: '缺少或错误的访问令牌，回滚被拒绝。' });
        return;
      }
      const raw = await readBody(req);
      let asked = '';
      try {
        const parsed = JSON.parse(raw === '' ? '{}' : raw);
        asked = typeof parsed.dir === 'string' ? parsed.dir : '';
      } catch {
        sendJson(res, 400, { ok: false, restored: [], error: '请求体不是合法的 JSON。' });
        return;
      }
      const target = resolveBackupDir(asked, paths.backupsDir);
      if (!target.ok) {
        sendJson(res, 400, { ok: false, restored: [], error: target.error });
        return;
      }
      let outcome;
      try {
        outcome = restoreBackup({ backupDir: target.dir, profileDir: paths.profileDir });
      } catch (error) {
        const message = String(error && error.message ? error.message : error);
        sendJson(res, 500, { ok: false, restored: [], error: `回滚时出错：${message}` });
        return;
      }
      sendJson(res, outcome && outcome.ok === true ? 200 : 500, {
        ok: outcome && outcome.ok === true,
        restored: Array.isArray(outcome?.restored) ? outcome.restored : [],
        deferred: Array.isArray(outcome?.deferred) ? outcome.deferred : [],
        error: outcome && typeof outcome.error === 'string' ? outcome.error : '',
        dir: target.dir,
        profileDir: paths.profileDir,
      });
      return;
    }

    sendJson(res, 404, { ok: false, error: '没有这个接口。' });
  };
}

/**
 * Start the server.
 *
 * @param {{ paths: object, port?: number, token?: string }} [options]
 * @returns {Promise<{ server: http.Server, token: string, url: string, port: number, close: () => Promise<void> }>}
 */
export function startRescueServer(options = {}) {
  const paths = options.paths;
  const token = typeof options.token === 'string' && options.token !== ''
    ? options.token
    : randomBytes(TOKEN_BYTES).toString('hex');
  const server = http.createServer(createHandler({ paths, token }));
  const port = Number.isFinite(options.port) ? options.port : 0;
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, HOST, () => {
      server.removeListener('error', reject);
      const address = server.address();
      const realPort = address !== null && typeof address === 'object' ? address.port : port;
      resolve({
        server,
        token,
        port: realPort,
        url: `http://${HOST}:${realPort}/?t=${token}`,
        close: () => new Promise((done) => { server.close(() => done()); }),
      });
    });
  });
}

/**
 * Open the page in the default browser.
 *
 * Best effort: a machine without a browser (or a headless box) must still be
 * able to use the URL that was printed, so a failure here is never fatal.
 *
 * @param {string} url
 */
export function openInBrowser(url) {
  try {
    if (process.platform === 'win32') {
      const child = spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' });
      child.unref();
      return true;
    }
    const command = process.platform === 'darwin' ? 'open' : 'xdg-open';
    const child = spawn(command, [url], { detached: true, stdio: 'ignore' });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/**
 * Graceful shutdown.
 *
 * Ctrl+C (SIGINT) and a terminated window (SIGTERM) must close the server and
 * leave with exit code 0 — a rescue console that dies with an error code is
 * indistinguishable from a rescue console that crashed.
 *
 * The handlers are installed through a function (instead of inline in main) so
 * that the behaviour can be verified without signalling a real process: the
 * test drives `stop()` with a fake close and a fake exit.
 *
 * @param {{ close?: () => Promise<void>|void, exit?: (code: number) => void }} [options]
 * @returns {{ stop: () => void, dispose: () => void }}
 */
export function installShutdownHandlers(options = {}) {
  const close = typeof options.close === 'function' ? options.close : async () => {};
  const exit = typeof options.exit === 'function' ? options.exit : (code) => { process.exit(code); };
  let closing = false;
  const stop = () => {
    if (closing) return;
    closing = true;
    Promise.resolve()
      .then(() => close())
      .then(() => exit(0), () => exit(0));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  return {
    stop,
    dispose: () => {
      process.removeListener('SIGINT', stop);
      process.removeListener('SIGTERM', stop);
    },
  };
}

/**
 * The entry point.
 *
 * @param {string[]} argv
 * @returns {Promise<{ url: string, token: string, close: () => Promise<void> }>}
 */
export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.help) {
    process.stdout.write(`${helpText()}\n`);
    return { url: '', token: '', close: async () => {} };
  }
  const paths = resolvePaths({ argv });
  const started = await startRescueServer({ paths, port: args.port });
  process.stdout.write(`${started.url}\n`);
  if (paths.problems.length > 0) {
    for (const problem of paths.problems) {
      process.stdout.write(`警告：${problem.message}\n`);
    }
  }
  process.stdout.write('局外救援台已启动。关掉这个窗口就会停止服务。\n');
  if (args.open === true) openInBrowser(started.url);

  installShutdownHandlers({ close: started.close });
  return started;
}

const invokedDirectly = (() => {
  const entry = process.argv[1];
  if (typeof entry !== 'string' || entry === '') return false;
  try {
    return path.resolve(entry) === path.resolve(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (invokedDirectly) {
  main().catch((error) => {
    const message = String(error && error.message ? error.message : error);
    process.stderr.write(`局外救援台起不来：${message}\n`);
    process.exit(1);
  });
}
