/**
 * dsh-autorestart - 局外救援台的测试。
 *
 * WHAT THIS FILE PROVES:
 *
 *   1. 救援服务在没有 DSH 运行时的情况下能自己起来（真的起一个进程，读它
 *      stdout 里打印的 URL）。
 *   2. 读接口（列快照、推荐目标、状态、页面）不写任何东西。
 *   3. 写接口（回滚）没有令牌就是 403，令牌错了也是 403 —— 校验失败时
 *      磁盘上一个字节都不动。
 *   4. 快照目录为空时，推荐接口照样回答「没有任何快照」，不是一个空的、看起来
 *      像成功的答案。
 *   5. 路径探不到时，报错文案必须说清「哪条路径不可达、当前试的是哪个、该改
 *      什么」——不许静默失败。
 *
 * WHERE THE FIXTURES GO:
 *
 * EVERY fixture goes into the system temp directory. The real DSH home and the
 * real profile are never touched by this file: every run points --state-dir and
 * --profile-dir at a fresh temp directory.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';

import {
  installShutdownHandlers,
  listSnapshots,
  recommendSnapshot,
  resolvePaths,
  startRescueServer,
} from '../tools/rescue/rescue-server.mjs';
import { writeBootStarting } from '../lib/boot-state.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');
const SERVER_FILE = path.join(REPO_ROOT, 'tools', 'rescue', 'rescue-server.mjs');
const PAGE_FILE = path.join(REPO_ROOT, 'tools', 'rescue', 'index.html');

/** Every temp directory this file creates, so the cleanup can remove them. */
const temporaries = [];

/**
 * A fresh temp directory.
 *
 * @param {string} label
 * @returns {string}
 */
function tempDir(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-rescue-${label}-`));
  temporaries.push(dir);
  return dir;
}

/**
 * Start the rescue server on a temp state dir.
 *
 * @param {{ stateDir?: string, profileDir?: string, env?: object }} [options]
 * @returns {Promise<{ server: object, token: string, url: string, port: number, paths: object, close: () => Promise<void> }>}
 */
async function startTempServer(options = {}) {
  const stateDir = options.stateDir !== undefined ? options.stateDir : tempDir('state');
  const profileDir = options.profileDir !== undefined ? options.profileDir : tempDir('profile');
  const argv = ['--state-dir', stateDir, '--profile-dir', profileDir];
  const paths = resolvePaths({ argv, env: options.env !== undefined ? options.env : {} });
  const started = await startRescueServer({ paths });
  return { ...started, paths };
}

/**
 * POST a rollback.
 *
 * @param {number} port
 * @param {string|null} token
 * @param {object} body
 * @returns {Promise<{ status: number, payload: object }>}
 */
async function postRollback(port, token, body) {
  const query = token === null ? '' : `?t=${encodeURIComponent(token)}`;
  const response = await fetch(`http://127.0.0.1:${port}/api/rollback${query}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, payload: await response.json() };
}

after(() => {
  for (const dir of temporaries) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* the OS will clean it up */ }
  }
});

test('GET /api/snapshots 返回 200 和一个数组', async () => {
  const server = await startTempServer();
  try {
    const response = await fetch(`http://127.0.0.1:${server.port}/api/snapshots`);
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.ok(Array.isArray(payload), '快照列表必须是数组');
    assert.equal(payload.length, 0, '临时目录里本来就没有快照');
  } finally {
    await server.close();
  }
});

test('GET /api/recommend 在没有任何快照时明说「没有任何快照」', async () => {
  const server = await startTempServer();
  try {
    const response = await fetch(`http://127.0.0.1:${server.port}/api/recommend`);
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.equal(payload.verified, false, '没有快照就不可能验证过');
    assert.equal(payload.target, null);
    assert.match(payload.reason, /没有任何快照/);
  } finally {
    await server.close();
  }
});

test('recommendSnapshot 在空的快照目录上直接回答「没有任何快照」', () => {
  const dir = tempDir('empty');
  const result = recommendSnapshot(path.join(dir, 'backups'));
  assert.equal(result.verified, false);
  assert.equal(result.target, null);
  assert.match(result.reason, /没有任何快照/);
});

test('POST /api/rollback 不带令牌 -> 403', async () => {
  const server = await startTempServer();
  try {
    const result = await postRollback(server.port, null, { dir: 'whatever' });
    assert.equal(result.status, 403);
    assert.equal(result.payload.ok, false);
    assert.match(result.payload.error, /令牌/);
  } finally {
    await server.close();
  }
});

test('POST /api/rollback 令牌错了 -> 403', async () => {
  const server = await startTempServer();
  try {
    const result = await postRollback(server.port, 'deadbeef', { dir: 'whatever' });
    assert.equal(result.status, 403);
    assert.equal(result.payload.ok, false);
  } finally {
    await server.close();
  }
});

test('POST /api/rollback 令牌错了也不会碰磁盘', async () => {
  const stateDir = tempDir('untouched');
  const profileDir = tempDir('profile-untouched');
  const server = await startTempServer({ stateDir, profileDir });
  try {
    const before = fs.readdirSync(profileDir);
    const result = await postRollback(server.port, 'not-the-token', { dir: 'x' });
    assert.equal(result.status, 403);
    assert.deepEqual(fs.readdirSync(profileDir), before, '校验失败时 profile 目录必须原样');
  } finally {
    await server.close();
  }
});

test('POST /api/rollback 不许回滚快照目录之外的路径', async () => {
  const server = await startTempServer();
  try {
    const outside = tempDir('outside');
    const result = await postRollback(server.port, server.token, { dir: outside });
    assert.equal(result.status, 400);
    assert.equal(result.payload.ok, false);
    assert.match(result.payload.error, /只允许回滚快照目录里的副本/);
  } finally {
    await server.close();
  }
});

test('路径探不到时，报错文案说清哪条路径、当前试的是哪个、该改什么', async () => {
  const missing = path.join(os.tmpdir(), 'dsh-rescue-not-here-12345');
  const paths = resolvePaths({
    argv: ['--state-dir', missing, '--profile-dir', missing],
    env: {},
  });
  assert.ok(paths.problems.length >= 2, '探不到的路径必须被报出来');
  const stateProblem = paths.problems.find((problem) => problem.key === 'stateDir');
  assert.ok(stateProblem !== undefined, '状态目录必须被报出来');
  assert.ok(stateProblem.message.includes(missing), '必须说清当前试的是哪个路径');
  assert.match(stateProblem.message, /--state-dir/);
  assert.match(stateProblem.message, /DSH_HOME/);
});

test('路径不可达时 /api/status 把问题带给页面', async () => {
  const missing = path.join(os.tmpdir(), 'dsh-rescue-not-here-67890');
  const server = await startTempServer({ stateDir: missing, profileDir: missing });
  try {
    const response = await fetch(`http://127.0.0.1:${server.port}/api/status`);
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.ok(Array.isArray(payload.problems));
    assert.ok(payload.problems.length > 0);
    assert.match(payload.problems[0].message, /不可达/);
    assert.match(payload.problems[0].message, /--state-dir|--backups-dir|--profile-dir/);
  } finally {
    await server.close();
  }
});

test('页面是自带的单文件页面，用原生 <dialog> 做回滚确认', async () => {
  const server = await startTempServer();
  try {
    const response = await fetch(`http://127.0.0.1:${server.port}/`);
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.match(html, /<dialog/);
    assert.match(html, /showModal\(\)/);
    assert.match(html, /method="dialog"/);
    assert.ok(!/role="dialog"/.test(html), '原生模态框不需要 role="dialog"');
    assert.ok(!/aria-modal/.test(html), '原生模态框不需要 aria-modal');
  } finally {
    await server.close();
  }
});

test('页面文件在磁盘上，没有外部依赖', () => {
  const html = fs.readFileSync(PAGE_FILE, 'utf8');
  assert.ok(!/<script[^>]+src=/.test(html), '不许引外部脚本');
  assert.ok(!/<link[^>]+href=/.test(html), '不许引外部样式');
});

test('listSnapshots 在目录不存在时返回空数组，不抛异常', () => {
  const dir = tempDir('missing');
  assert.deepEqual(listSnapshots(path.join(dir, 'nope')), []);
});

test('SIGINT / SIGTERM 会关掉服务并以退出码 0 结束', async () => {
  const calls = [];
  const handlers = installShutdownHandlers({
    close: async () => { calls.push('close'); },
    exit: (code) => { calls.push('exit:' + code); },
  });
  handlers.stop();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, ['close', 'exit:0'], '优雅退出必须先关服务再以 0 退出');
  handlers.stop();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 2, '重复的信号不许把服务关两遍');
  handlers.dispose();
});

test('启动记录（boot-state）被带到页面上', async () => {
  const stateDir = tempDir('boot-state');
  const server = await startTempServer({ stateDir });
  try {
    // 先看没有记录时怎么说
    let response = await fetch(`http://127.0.0.1:${server.port}/api/status`);
    let payload = await response.json();
    assert.equal(payload.bootState, null, '没有记录就不能编一个状态出来');
    assert.equal(payload.previousCrash.crashed, false);

    // 写一份「上次启动没走完」的记录（写在临时目录里，不碰真实状态目录）
    writeBootStarting(stateDir, { at: 1700000000000, bootId: 'test-boot' });
    response = await fetch(`http://127.0.0.1:${server.port}/api/status`);
    payload = await response.json();
    assert.ok(payload.bootState !== null);
    assert.equal(payload.bootState.state, 'starting');
    assert.match(payload.bootState.summary, /没有走完/);
    assert.equal(payload.previousCrash.crashed, true, '留着 starting 就是上一次没走完');
  } finally {
    await server.close();
  }
});

test('真实快照目录（只读）能列出全部快照，且目录里没有任何写入', () => {
  const realDir = path.join(
    typeof os.homedir() === 'string' ? os.homedir() : '',
    '.dsh', 'storages', 'dsh-autorestart', 'backups',
  );
  if (!fs.existsSync(realDir)) {
    // 这台机器上没有真实快照目录（容器/别人的机器）：这一条没有可验证的对象。
    return;
  }
  // 指纹：目录里每个条目的名字、大小、修改时间。跑完之后必须一模一样。
  //
  // 用 lstat，不跟随符号链接（2026-12-12）：快照里可能带着 LINUX 侧的符号
  // 链接（目标写成 /mnt/c/... ），Windows 解析不了，`statSync` 会抛
  // EACCES，整条只读检查直接崩掉——崩掉就没有指纹可比了。
  // 这不是把断言放宽：指纹要回答的是「这个目录里有没有被写过」，那就该看
  // 这个目录里的条目本身，而不是条目指向的地方。链接本身也是这个目录里的
  // 一个条目，它的大小和修改时间照样进指纹。
  const fingerprint = () => {
    const out = [];
    const walk = (dir, prefix) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : 1)) {
        const full = path.join(dir, entry.name);
        const stat = fs.lstatSync(full);
        out.push(`${prefix}${entry.name}:${stat.size}:${Math.round(stat.mtimeMs)}`);
        // readdir 的 isDirectory 对符号链接一律是 false，所以链接不会被跟进去。
        if (entry.isDirectory()) walk(full, `${prefix}${entry.name}/`);
      }
    };
    walk(realDir, '');
    return out.join('\n');
  };

  const before = fingerprint();
  const list = listSnapshots(realDir);
  // 期望值按 backup.js 自己的判据算（manifest/meta 里有时间戳才算一份快照）。
  const expected = fs.readdirSync(realDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .filter((entry) => {
      for (const name of ['manifest.json', 'meta.json']) {
        try {
          const parsed = JSON.parse(fs.readFileSync(path.join(realDir, entry.name, name), 'utf8'));
          if (parsed !== null && typeof parsed === 'object' && Number.isFinite(parsed.at)) return true;
        } catch { /* 没有这个文件，或者坏了 */ }
      }
      return false;
    }).length;
  assert.equal(list.length, expected, '真实目录里的每一份快照都要被列出来');
  assert.ok(list.every((item) => item.stamp !== '' && item.dir !== ''), '每一份都要有名字和路径');
  assert.equal(fingerprint(), before, '只读访问不许在真实目录里留下任何写入');
});

test('不启动 DSH，直接跑 rescue-server.mjs 能起来并打印 URL', async () => {
  const stateDir = tempDir('spawn-state');
  const profileDir = tempDir('spawn-profile');
  const child = spawn(process.execPath, [
    SERVER_FILE,
    '--state-dir', stateDir,
    '--profile-dir', profileDir,
    '--no-open',
  ], { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'] });

  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });

  const url = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`服务没有在 20 秒内打印 URL。stdout=${stdout} stderr=${stderr}`)), 20000);
    const check = () => {
      const match = stdout.match(/http:\/\/127\.0\.0\.1:\d+\/\?t=[0-9a-f]+/);
      if (match !== null) { clearTimeout(timer); resolve(match[0]); }
    };
    child.stdout.on('data', check);
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`服务提前退出了，退出码 ${code}。stdout=${stdout} stderr=${stderr}`));
    });
  });

  assert.ok(url.startsWith('http://127.0.0.1:'), 'stdout 必须给出本机 URL');
  const port = Number.parseInt(new URL(url).port, 10);
  const response = await fetch(`http://127.0.0.1:${port}/api/snapshots`);
  assert.equal(response.status, 200);
  assert.ok(Array.isArray(await response.json()));

  const closed = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  child.kill('SIGTERM');
  const outcome = await closed;
  if (process.platform === 'win32') {
    // Windows has no real SIGTERM: node terminates the child, so the exit event
    // carries a signal instead of a code. The graceful path itself is proved by
    // the installShutdownHandlers test above.
    assert.ok(outcome.signal !== null || outcome.code !== null, '进程必须真的停下来');
  } else {
    assert.equal(outcome.code, 0, '关窗（SIGTERM）必须优雅退出，退出码 0');
  }
});
