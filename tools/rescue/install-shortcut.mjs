/**
 * dsh-autorestart - 桌面救援快捷方式安装器。
 *
 * WHY THIS FILE EXISTS:
 *
 * 真到了 DSH 起不来的那天，用户手上只有 `tools/rescue/launch-rescue.bat`
 * 这一个文件：得自己翻目录找它、记着它的路径、再双击。这个文件把这一步
 * 变成桌面上一个图标——双击就开救援页。Linux 和 macOS 也有自己的桌面
 * 图标（`.desktop` / `.command`，见 THE POSIX DESKTOP）；别的平台没有桌面
 * 图标，就把一条可直接复制的命令交给用户。
 *
 * THE TWO THINGS THAT ARE EASY TO GET WRONG HERE:
 *
 * 1. 桌面目录不在 `C:\Users\<user>\Desktop`。这台机器上它在 `G:\桌面`。
 *    唯一正确的读法是注册表
 *    `HKCU\Software\Microsoft\Windows\CurrentVersion\Explorer\User Shell Folders`
 *    的 `Desktop` 值（类型 REG_EXPAND_SZ）。猜路径 = 图标建到没人看得见的
 *    目录里，用户以为装好了，其实桌面上什么都没有。
 *
 * 2. `reg.exe` 的输出是**控制台代码页**的字节，不是 UTF-8。这台机器上是
 *    GBK（936）：`G:\桌面` 的字节是 `47 3a 5c d7 c0 c3 e6`。按 UTF-8 解码
 *    得到的是 `G:\����`，路径于是被判成「桌面不存在」，快捷方式又被建到
 *    猜出来的 C 盘目录里——这正是本仓历史踩过的坑（CHANGELOG 里「桌面
 *    定位」那一条）。所以这里按 GBK 解码。
 *
 *    两个细节：
 *    - `Buffer.toString('gbk')` 在这台机器的 Node（v24）里**不存在**
 *      （ERR_UNKNOWN_ENCODING）；`new TextDecoder('gbk')` 才可用。
 *    - REG_EXPAND_SZ 里可能有 `%USERPROFILE%` 这类变量，建快捷方式前
 *      必须先展开，否则拿到的是一个字面量路径。
 *
 * WHAT IT DOES NOT DO:
 *
 * - 它不覆盖桌面上任何已存在的文件。同名的快捷方式：指向同一个目标就
 *   跳过（什么都不写）；指向别的东西就换名另建（`DSH救援 (2).lnk`）。
 * - 它不写任何 .bat / .cmd。本仓的 .gitattributes 强制 LF 检出，cmd.exe
 *   按控制台代码页读批处理文件，中文会变成乱码甚至静默不出声。所以这里
 *   用 PowerShell 的 `-EncodedCommand`（base64 的 UTF-16LE），命令行上
 *   不出现任何非 ASCII 字符，中文路径也不会被转码。
 *
 * 3. The icon has to know WHICH profile it may roll back into. The shortcut
 *    used to point straight at `launch-rescue.bat`, so the rescue server fell
 *    back to its default profile - and on a machine that has both a desktop
 *    profile and a web profile, "the default" is a guess. Now the installer
 *    binds the icon to the profile it was installed from and the user is
 *    never asked anything. See "THE PROFILE BINDING" further down.
 *
 * THE CHOSEN SCHEME FOR THE PROFILE PATH (inline vs. sidecar):
 *
 * A .bat MUST stay pure ASCII (cmd.exe reads batch files with the console
 * code page - measured on this machine, one UTF-8 Chinese line came out as
 * "<garbage> is not recognized as an internal or external command"). So:
 *
 *   - the profile path is pure ASCII -> it is written straight into the
 *     wrapper .bat ("inline"). One file, nothing to keep in sync, and no code
 *     page is involved at all. This is the normal case.
 *   - the profile path contains non-ASCII characters -> it CANNOT go into
 *     the .bat. It is written into a UTF-8 file WITHOUT BOM next to the .bat,
 *     and the .bat reads it back with `for /f` and passes it on as an
 *     argument ("sidecar"). No BOM on purpose: `for /f` would otherwise put
 *     the BOM into the first token and the path would start with garbage.
 *
 * ESM only, Node builtins only. No DSH / npm imports.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** The directory this file lives in (the launcher and the server sit next to it). */
const HERE = path.dirname(fileURLToPath(import.meta.url));

/** The plugin root (this file lives in <root>/tools/rescue/). */
export const REPO_ROOT = path.resolve(HERE, '..', '..');

/** What a desktop shortcut points at: double-click it and the rescue page opens. */
export const LAUNCHER_FILE = path.join(REPO_ROOT, 'tools', 'rescue', 'launch-rescue.bat');

/** The POSIX launcher - the same job as launch-rescue.bat, but for /bin/sh. */
export const POSIX_LAUNCHER_FILE = path.join(REPO_ROOT, 'tools', 'rescue', 'launch-rescue.sh');

/** The .desktop template that gets copied onto the Linux desktop. */
export const DESKTOP_TEMPLATE_FILE = path.join(REPO_ROOT, 'tools', 'rescue', 'launch-rescue.desktop');

/** The rescue server itself - the command a non-Windows user gets instead. */
export const SERVER_FILE = path.join(REPO_ROOT, 'tools', 'rescue', 'rescue-server.mjs');

/** The shortcut's name on the desktop, without the extension. */
export const SHORTCUT_BASE_NAME = 'DSH救援';

/** Where the desktop directory really lives. NOT `C:\Users\<user>\Desktop`. */
export const REGISTRY_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders';

/** The value inside that key that holds the desktop path. */
export const REGISTRY_VALUE_NAME = 'Desktop';

/** What the shortcut's tooltip says. */
const SHORTCUT_DESCRIPTION = 'DSH 局外救援台（DSH 起不来时用这个）';

/**
 * Decode the bytes `reg.exe` printed.
 *
 * The order of the candidates is "whichever one is provably right wins": GBK
 * bytes are essentially never valid UTF-8, so a strict UTF-8 decode that
 * succeeds is trustworthy, and a strict UTF-8 decode that throws means the
 * bytes are GBK. A caller that knows what the value must look like (the
 * desktop directory has to EXIST) can still pick between them - see
 * `readRegistryDesktop` and `resolveDesktopDir`.
 *
 * @param {Buffer|Uint8Array|string} buffer The raw bytes `reg.exe` printed.
 * @returns {{ encoding: string, text: string }} The best single guess.
 */
export function decodeRegistryBytes(buffer) {
  const candidates = decodeRegistryCandidates(buffer);
  return candidates.length > 0 ? candidates[0] : { encoding: 'utf-8', text: '' };
}

/**
 * Every way the raw registry bytes can be read, best guess first.
 *
 * @param {Buffer|Uint8Array|string} buffer
 * @returns {Array<{ encoding: string, text: string }>}
 */
export function decodeRegistryCandidates(buffer) {
  const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer ?? '');
  const out = [];
  try {
    out.push({ encoding: 'utf-8', text: new TextDecoder('utf-8', { fatal: true }).decode(bytes) });
  } catch {
    /* not valid UTF-8 - so it is very likely GBK */
  }
  try {
    out.push({ encoding: 'gbk', text: new TextDecoder('gbk').decode(bytes) });
  } catch {
    /* this Node has no GBK decoder; the UTF-8 one above is all we have */
  }
  if (out.length === 0) out.push({ encoding: 'utf-8', text: bytes.toString('utf8') });
  return out;
}

/**
 * Expand `%NAME%` references (REG_EXPAND_SZ values may carry them).
 *
 * @param {string} value
 * @param {object} [env]
 * @returns {string}
 */
export function expandEnvVars(value, env) {
  const source = env !== null && typeof env === 'object' ? env : process.env;
  return String(value ?? '').replace(/%([^%]+)%/g, (whole, name) => {
    const found = source[name];
    return typeof found === 'string' ? found : whole;
  });
}

/**
 * Read the desktop directory out of the registry.
 *
 * Returns every reading of the value, one per encoding, so the caller can
 * pick the one that points at a directory that exists.
 *
 * @param {{ exec?: Function }} [options]
 * @returns {Promise<{ candidates: Array<{ encoding: string, type: string, value: string }> }>}
 */
export async function readRegistryDesktop(options = {}) {
  const run = typeof options.exec === 'function' ? options.exec : execFileAsync;
  const { stdout } = await run('reg.exe', ['query', REGISTRY_KEY, '/v', REGISTRY_VALUE_NAME], {
    windowsHide: true,
    encoding: 'buffer',
    maxBuffer: 1024 * 1024,
  });
  const pattern = new RegExp(`^\\s*${REGISTRY_VALUE_NAME}\\s+(REG_[A-Z_]+)\\s+(.*)$`, 'm');
  const candidates = [];
  for (const decoded of decodeRegistryCandidates(stdout)) {
    const match = pattern.exec(decoded.text);
    if (!match) continue;
    candidates.push({ encoding: decoded.encoding, type: match[1], value: match[2].trim() });
  }
  if (candidates.length === 0) {
    throw new Error(`reg.exe 的输出里没有 ${REGISTRY_VALUE_NAME} 这一行`);
  }
  return { candidates };
}

/**
 * Ask Windows where the desktop is: `[Environment]::GetFolderPath('Desktop')`.
 *
 * Why this is tried BEFORE the registry (机制来源：dsh-undo-savepoint v0.5.3
 * lib/core.mjs:1572 — it resolves the desktop the same way, and its note is
 * that this API handles the OneDrive desktop redirect, which the raw registry
 * value does NOT: the registry can hold `%USERPROFILE%\OneDrive\Desktop` while
 * the real folder lives somewhere else entirely).
 *
 * Returns the path, or `''` when it cannot be read — it NEVER throws, so a
 * machine where `powershell.exe` is unavailable falls through to the registry
 * instead of failing the whole install.
 *
 * @param {{ exec?: Function }} [options]
 * @returns {Promise<string>}
 */
export async function readDesktopFolderPath(options = {}) {
  const run = typeof options.exec === 'function' ? options.exec : execFileAsync;
  let stdout;
  try {
    // `encoding: 'buffer'` — PowerShell writes its output in the console
    // codepage, not UTF-8. On a Chinese Windows that is GBK: asking Node for a
    // string here yields `G:\????` and the path then looks non-existent, which
    // is exactly the failure this whole decoder dance exists to avoid. Read the
    // bytes, then try UTF-8 and GBK (the same order the registry path uses).
    const result = await run(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', "[Environment]::GetFolderPath('Desktop')"],
      {
        windowsHide: true,
        timeout: 15000,
        encoding: 'buffer',
        maxBuffer: 1024 * 1024,
      },
    );
    stdout = result?.stdout;
  } catch {
    return '';
  }

  for (const decoded of decodeRegistryCandidates(stdout)) {
    const value = decoded.text.replace(/\r?\n/g, '').trim();
    if (value !== '' && fs.existsSync(value)) {
      return value;
    }
  }
  return '';
}

/**
 * Where is the desktop?
 *
 * The answer always says WHERE it came from and WHY: a caller that gets
 * `fallback` knows the registry did not answer, and the reason says what was
 * tried and what went wrong.
 *
 * @param {{
 *   platform?: string, desktopDir?: string, homeDir?: string, env?: object,
 *   exec?: Function, readRegistry?: Function,
 * }} [options]
 * @returns {Promise<{ dir: string, source: string, reason: string, encoding: string|null }>}
 */
export async function resolveDesktopDir(options = {}) {
  const platform = typeof options.platform === 'string' ? options.platform : process.platform;
  const provided = typeof options.desktopDir === 'string' ? options.desktopDir.trim() : '';
  if (provided !== '') {
    return { dir: provided, source: 'provided', reason: '调用方直接指定了桌面目录', encoding: null };
  }

  const home = typeof options.homeDir === 'string' && options.homeDir !== '' ? options.homeDir : os.homedir();
  const fallbackDir = path.join(home, 'Desktop');
  const fallback = (reason) => ({ dir: fallbackDir, source: 'fallback', reason, encoding: null });

  if (platform !== 'win32') {
    return fallback(`当前系统是 ${platform}，没有 Windows 桌面目录这一说`);
  }

  // `GetFolderPath('Desktop')` FIRST, the registry as the fallback.
  //
  // 机制来源：dsh-undo-savepoint v0.5.3 lib/core.mjs:1572（其 resolveDesktopDir）
  // 它的实测结论（引用，不重复实测）：`GetFolderPath` 处理 OneDrive 桌面重定向，
  // 比 `USERPROFILE\Desktop` 可靠。
  //
  // 本插件适配（不许照搬）：它只拿 `GetFolderPath` 和硬拼路径比，**没有注册表这一路**。
  // 我们保留注册表读取，理由有两层：
  //   ① 我们的注册表读取带 GBK / UTF-16 解码，能处理中文用户名（本机桌面就在
  //      `G:\桌面`，纯 UTF-8 解出来是乱码，路径会被判成「不存在」）；
  //   ② 某些环境里 `powershell.exe` 根本起不来（被策略禁用、PATH 里没有），
  //      那时只有注册表可读。
  // 所以顺序是「先问系统、问不到再自己读」，不是「用新的换掉旧的」。
  const readDesktopFolder =
    typeof options.readDesktopFolder === 'function' ? options.readDesktopFolder : readDesktopFolderPath;

  try {
    const viaShell = await readDesktopFolder({ exec: options.exec });
    if (viaShell !== '' && fs.existsSync(viaShell)) {
      return {
        dir: viaShell,
        source: 'shell',
        reason: 'GetFolderPath(Desktop)（能处理 OneDrive 桌面重定向）',
        encoding: null,
      };
    }
  } catch {
    // 读不到就往下走注册表，不在这里失败：桌面目录拿不到不该让整个安装崩掉。
  }

  const read = typeof options.readRegistry === 'function' ? options.readRegistry : readRegistryDesktop;
  let found;
  try {
    found = await read({ exec: options.exec });
  } catch (error) {
    return fallback(`读不到注册表 ${REGISTRY_KEY} 的 ${REGISTRY_VALUE_NAME}（${errorText(error)}）`);
  }

  const candidates = Array.isArray(found?.candidates) ? found.candidates : [];
  if (candidates.length === 0) {
    return fallback(`注册表 ${REGISTRY_KEY} 里没有 ${REGISTRY_VALUE_NAME} 这一项`);
  }

  const tried = [];
  for (const candidate of candidates) {
    const value = expandEnvVars(candidate.value, options.env);
    tried.push(`${candidate.value}（按 ${candidate.encoding} 解码）`);
    if (value !== '' && fs.existsSync(value)) {
      return {
        dir: value,
        source: 'registry',
        reason: `注册表 ${REGISTRY_KEY} 的 ${REGISTRY_VALUE_NAME}（按 ${candidate.encoding} 解码）`,
        encoding: candidate.encoding,
      };
    }
  }
  return fallback(`注册表里的 ${REGISTRY_VALUE_NAME} 指向的目录都不存在：${tried.join('；')}`);
}

/**
 * The plugin's own icon, if the package ships one.
 *
 * The shipped file carries its content hash in its name (`icon-<hash>.ico`),
 * because Explorer caches icons per file path. There is no icon in the
 * package? Then the shortcut is created WITHOUT an icon - a broken icon path
 * is worse than no icon at all (Explorer falls back to a random program).
 *
 * @param {string} [assetsDir]
 * @returns {string|null}
 */
export function findIconFile(assetsDir = path.join(REPO_ROOT, 'assets')) {
  const plain = path.join(assetsDir, 'icon.ico');
  if (fs.existsSync(plain)) return plain;
  let names = [];
  try {
    names = fs.readdirSync(assetsDir);
  } catch {
    return null;
  }
  const hashed = names.filter((name) => /^icon-[0-9a-f]{8}\.ico$/i.test(name)).sort();
  if (hashed.length === 0) return null;
  return path.join(assetsDir, hashed[hashed.length - 1]);
}

/**
 * WHERE THE ICON LIVES ONCE IT HAS BEEN INSTALLED.
 *
 * THE MEASURED FAILURE (Windows, this machine): a `.lnk` whose IconLocation
 * points straight at the repository (`<repo>\assets\icon.ico`) shows a BLANK
 * SHEET. The very same file, copied to
 * `%LOCALAPPDATA%\dsh-autorestart\icon.ico` and pointed at THERE, shows the
 * DSH icon. The ico file is fine (`System.Drawing.Icon` reads it, seven
 * standard sizes, 32 bit) - the Shell simply will not load an icon out of
 * that deep path. So the installer copies the icon to a short, stable
 * location FIRST and writes THAT path into the shortcut.
 *
 * The copy's file name is fixed (`icon.ico`) on purpose: the shortcut points
 * at the copy, so a name that changed with every build would leave a trail
 * of dead copies behind (and Explorer caches icons per path).
 *
 * NOTE FOR THE POSIX PLATFORMS: the resolver knows all three platforms, but
 * only the Windows shortcut takes the copy. The Linux `.desktop` file needs a
 * PNG (GNOME cannot render an .ico at all) and the macOS `.command` uses the
 * system icon - neither has the blank-sheet problem this copy exists for.
 *
 * @param {{ platform?: string, env?: object, homeDir?: string }} [options]
 * @returns {string} The absolute path of the icon copy.
 */
export function resolveIconCopyPath(options = {}) {
  const platform = typeof options.platform === 'string' ? options.platform : process.platform;
  const env = options.env !== null && typeof options.env === 'object' ? options.env : process.env;
  const home = typeof options.homeDir === 'string' && options.homeDir !== '' ? options.homeDir : os.homedir();
  if (platform === 'win32') {
    const local = typeof env.LOCALAPPDATA === 'string' && env.LOCALAPPDATA.trim() !== ''
      ? env.LOCALAPPDATA.trim()
      : path.win32.join(home, 'AppData', 'Local');
    return path.win32.join(local, 'dsh-autorestart', 'icon.ico');
  }
  if (platform === 'darwin') {
    return path.posix.join(home, 'Library', 'Application Support', 'dsh-autorestart', 'icon.ico');
  }
  const xdg = typeof env.XDG_DATA_HOME === 'string' && env.XDG_DATA_HOME.trim() !== ''
    ? env.XDG_DATA_HOME.trim()
    : path.posix.join(home, '.local', 'share');
  return path.posix.join(xdg, 'dsh-autorestart', 'icon.ico');
}

/**
 * Put the icon where the shortcut can point at it.
 *
 * The directory is created when it is missing, the copy overwrites whatever
 * was there before (the icon in the package may have changed), and a failure
 * is REPORTED rather than thrown: a machine with a read-only %LOCALAPPDATA%
 * still deserves a working shortcut, even if the icon ends up wrong.
 *
 * @param {{ source?: string, destination?: string, platform?: string }} [options]
 * @returns {{ path: string, copied: boolean, existedBefore: boolean, error: string|null }}
 */
export function installIconCopy(options = {}) {
  const source = typeof options.source === 'string' ? options.source : '';
  const destination = typeof options.destination === 'string' ? options.destination : '';
  const platform = typeof options.platform === 'string' ? options.platform : process.platform;
  if (source === '' || destination === '') {
    return { path: destination, copied: false, existedBefore: false, error: null };
  }
  const existedBefore = fs.existsSync(destination);
  try {
    const dir = platform === 'win32' ? path.win32.dirname(destination) : path.posix.dirname(destination);
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(source, destination);
    return { path: destination, copied: true, existedBefore, error: null };
  } catch (error) {
    return { path: destination, copied: false, existedBefore, error: errorText(error) };
  }
}

/** A PowerShell single-quoted string literal. */
function psQuote(value) {
  return `'${String(value ?? '').replace(/'/g, "''")}'`;
}

/**
 * PowerShell arguments for a script.
 *
 * `-EncodedCommand` takes base64 of UTF-16LE, so the script may contain
 * Chinese and the command line stays pure ASCII. That is the whole point:
 * a Chinese path must never travel through a console code page.
 */
function psArgs(script) {
  return [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-EncodedCommand',
    Buffer.from(script, 'utf16le').toString('base64'),
  ];
}

/**
 * Create a Windows shortcut (`.lnk`).
 *
 * @param {{ path: string, target: string, icon?: string|null, description?: string, exec?: Function }} options
 * @returns {Promise<string>} The path that was written.
 */
export async function createWindowsShortcut(options = {}) {
  const run = typeof options.exec === 'function' ? options.exec : execFileAsync;
  const lines = [
    "$ErrorActionPreference='Stop'",
    "$ProgressPreference='SilentlyContinue'",
    '$s=New-Object -ComObject WScript.Shell',
    `$sc=$s.CreateShortcut(${psQuote(options.path)})`,
    `$sc.TargetPath=${psQuote(options.target)}`,
  ];
  if (typeof options.description === 'string' && options.description !== '') {
    lines.push(`$sc.Description=${psQuote(options.description)}`);
  }
  if (typeof options.icon === 'string' && options.icon !== '') {
    lines.push(`$sc.IconLocation=${psQuote(`${options.icon},0`)}`);
  }
  lines.push('$sc.Save()');
  await run('powershell.exe', psArgs(lines.join(';')), {
    windowsHide: true,
    encoding: 'utf8',
    maxBuffer: 1024 * 1024,
  });
  return options.path;
}

/**
 * Read the target of an existing shortcut.
 *
 * PowerShell prints the target as base64 of UTF-8, so the value comes back
 * byte-exact no matter what the console code page is.
 *
 * @param {{ path: string, exec?: Function }} options
 * @returns {Promise<string>} The target path, or '' when it has none.
 */
export async function readWindowsShortcutTarget(options = {}) {
  const run = typeof options.exec === 'function' ? options.exec : execFileAsync;
  const script = [
    "$ErrorActionPreference='Stop'",
    "$ProgressPreference='SilentlyContinue'",
    '$s=New-Object -ComObject WScript.Shell',
    `$sc=$s.CreateShortcut(${psQuote(options.path)})`,
    '$b=[System.Text.Encoding]::UTF8.GetBytes([string]$sc.TargetPath)',
    '[Console]::Out.Write([System.Convert]::ToBase64String($b))',
  ].join(';');
  const { stdout } = await run('powershell.exe', psArgs(script), {
    windowsHide: true,
    encoding: 'utf8',
    maxBuffer: 1024 * 1024,
  });
  const match = /[A-Za-z0-9+/]{8,}={0,2}/.exec(String(stdout ?? ''));
  if (!match) return '';
  return Buffer.from(match[0], 'base64').toString('utf8');
}

/**
 * Read the ICON LOCATION of an existing shortcut.
 *
 * Same trick as `readWindowsShortcutTarget`: the value comes back as base64
 * of UTF-8, so a Chinese path survives the console code page.
 *
 * WHY THIS EXISTS: "the shortcut is already there" is not "the shortcut is
 * right". The old installer compared the TARGET only, so a shortcut whose
 * IconLocation still pointed at the repository (a blank sheet on Windows)
 * was reported as "nothing to do" - forever. The icon has to be read back
 * and compared as well.
 *
 * @param {{ path: string, exec?: Function }} options
 * @returns {Promise<string>} The IconLocation string, or '' when it has none.
 */
export async function readWindowsShortcutIcon(options = {}) {
  const run = typeof options.exec === 'function' ? options.exec : execFileAsync;
  const script = [
    "$ErrorActionPreference='Stop'",
    "$ProgressPreference='SilentlyContinue'",
    '$s=New-Object -ComObject WScript.Shell',
    `$sc=$s.CreateShortcut(${psQuote(options.path)})`,
    '$b=[System.Text.Encoding]::UTF8.GetBytes([string]$sc.IconLocation)',
    '[Console]::Out.Write([System.Convert]::ToBase64String($b))',
  ].join(';');
  const { stdout } = await run('powershell.exe', psArgs(script), {
    windowsHide: true,
    encoding: 'utf8',
    maxBuffer: 1024 * 1024,
  });
  const match = /[A-Za-z0-9+/]{8,}={0,2}/.exec(String(stdout ?? ''));
  if (!match) return '';
  return Buffer.from(match[0], 'base64').toString('utf8');
}

/**
 * The real Windows implementation of the two shell operations.
 *
 * @param {{ exec?: Function }} [options]
 * @returns {{ readTarget: (shortcutPath: string) => Promise<string>, readIcon: (shortcutPath: string) => Promise<string>, create: (descriptor: object) => Promise<string> }}
 */
export function windowsShell(options = {}) {
  return {
    async readTarget(shortcutPath) {
      return readWindowsShortcutTarget({ path: shortcutPath, exec: options.exec });
    },
    async readIcon(shortcutPath) {
      return readWindowsShortcutIcon({ path: shortcutPath, exec: options.exec });
    },
    async create(descriptor) {
      return createWindowsShortcut({ ...descriptor, exec: options.exec });
    },
  };
}

/** Normalise a path for comparison (Windows paths are case-insensitive). */
function normalizeForCompare(value) {
  let text = String(value ?? '').trim();
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) text = text.slice(1, -1);
  text = text.replace(/\//g, '\\').replace(/\\+/g, '\\');
  if (text.length > 3) text = text.replace(/\\+$/, '');
  return text.toUpperCase();
}

/**
 * Are these two paths the same file?
 *
 * @param {string} left
 * @param {string} right
 * @returns {boolean}
 */
export function samePath(left, right) {
  const a = normalizeForCompare(left);
  const b = normalizeForCompare(right);
  return a !== '' && a === b;
}

/**
 * Split an IconLocation into its two parts.
 *
 * The Shell writes it as `<path>,<index>` - the index is the icon inside the
 * file (0 is the first one). The path may or may not be quoted.
 *
 * @param {string} value
 * @returns {{ path: string, index: string }}
 */
export function splitIconLocation(value) {
  const text = String(value ?? '').trim();
  if (text === '') return { path: '', index: '0' };
  const comma = text.lastIndexOf(',');
  if (comma === -1) return { path: text, index: '0' };
  const index = text.slice(comma + 1).trim();
  return { path: text.slice(0, comma).trim(), index: index === '' ? '0' : index };
}

/**
 * Do these two IconLocation values point at the same icon?
 *
 * The path is compared the way Windows compares paths (case-insensitively,
 * separators normalised); the index has to match as well, because `,0` and
 * `,1` are different icons out of the same file.
 *
 * @param {string} left
 * @param {string} right
 * @returns {boolean}
 */
export function sameIconLocation(left, right) {
  const a = splitIconLocation(left);
  const b = splitIconLocation(right);
  if (a.path === '' || b.path === '') return a.path === b.path && a.index === b.index;
  return samePath(a.path, b.path) && a.index === b.index;
}

/**
 * Ask the shell what icon an existing shortcut uses.
 *
 * Three answers are possible and they must NOT be confused:
 *   - `capable: false` - the shell has no `readIcon` at all (a test double).
 *     The caller then keeps the old behaviour and decides on the target alone.
 *   - `capable: true, readable: false` - the shell has the capability but the
 *     read failed. The icon is UNKNOWN, and unknown is not "correct".
 *   - `capable: true, readable: true` - the icon string was read back.
 *
 * @param {{ readIcon?: Function }} shell
 * @param {string} shortcutPath
 * @returns {Promise<{ capable: boolean, readable: boolean, value: string, error: string }>}
 */
async function readShellIcon(shell, shortcutPath) {
  if (!shell || typeof shell.readIcon !== 'function') {
    return { capable: false, readable: false, value: '', error: '' };
  }
  try {
    const value = await shell.readIcon(shortcutPath);
    return { capable: true, readable: true, value: String(value ?? ''), error: '' };
  } catch (error) {
    return { capable: true, readable: false, value: '', error: errorText(error) };
  }
}

/** An absolute path, without mangling a Windows path on a POSIX host. */
function absolutePath(value) {
  const text = String(value ?? '');
  if (text === '') return '';
  if (path.win32.isAbsolute(text)) return text;
  return path.resolve(text);
}

/** The first free `DSH救援 (n).lnk` in the desktop directory. */
function findFreeShortcutPath(dir, baseName) {
  for (let index = 2; index < 1000; index += 1) {
    const candidate = path.join(dir, `${baseName} (${index}).lnk`);
    if (!fs.existsSync(candidate)) return candidate;
  }
  throw new Error('桌面上已经有太多同名的快捷方式了');
}

/** The command a non-Windows user gets instead of a shortcut. */
export function copyableCommand() {
  return `node "${SERVER_FILE}"`;
}

/**
 * What to tell a user whose system has no desktop shortcuts.
 *
 * @param {string} platform
 * @returns {string}
 */
export function nonWindowsMessage(platform) {
  return `当前系统（${platform}）不提供桌面快捷方式，所以没有创建图标。`
    + `请在终端里直接运行下面这一条命令打开救援台：${copyableCommand()}`;
}

/* ------------------------------------------------------------------------- *
 * THE PROFILE BINDING.
 *
 * THE PROBLEM: the rescue page has to know WHICH profile it may roll back
 * into. The shortcut used to point straight at `launch-rescue.bat`, so the
 * rescue server fell back to its default profile - and on a machine that has
 * both a desktop profile and a web profile, "the default" is a guess.
 *
 * THE RULE: the icon is bound to the profile it was installed from, and the
 * user is never asked anything. The installer resolves that profile the same
 * way the plugin does (`DSH_PROFILE_DIR`, else `DSH_HOME`/`~/.dsh` +
 * `DSH_PROFILE`) and writes it into a tiny wrapper .bat next to the
 * launcher. The wrapper calls the launcher with `--profile-dir <dir>`.
 *
 * WHEN NO PROFILE CAN BE DETERMINED: nothing is guessed. The shortcut is
 * still created, but the installer says out loud that the icon may look at
 * the wrong copy.
 * ------------------------------------------------------------------------- */

/** The prefix of every generated wrapper. */
const WRAPPER_PREFIX = 'launch-rescue-';

/** The suffix of the sidecar file that holds a non-ASCII profile path. */
const WRAPPER_SIDECAR_SUFFIX = '.profile.txt';

/** What the user is told when no profile could be determined. */
export const UNKNOWN_PROFILE_NOTE = '没能确定要救哪一份，图标仍会建，但打开时可能看错';

/**
 * Is this text pure ASCII?
 *
 * A .bat must be: cmd.exe reads a batch file with the console code page, and
 * this repository checks text files out with LF endings. Measured on this
 * machine: one UTF-8 Chinese line in a batch file came out as
 * "<garbage> is not recognized as an internal or external command", and a
 * Chinese echo line produced NO output at all.
 *
 * @param {string} text
 * @returns {boolean}
 */
export function isPureAscii(text) {
  return !/[^\x00-\x7F]/.test(String(text ?? ''));
}

/**
 * The last segment of a path, whichever separator it uses.
 *
 * `path.basename` only knows the separator of the host it runs on, so a
 * Windows path read on Linux (the CI runs there) would come back whole.
 *
 * @param {string} value
 * @returns {string}
 */
export function pathBasename(value) {
  const text = String(value ?? '').replace(/[\\/]+$/, '');
  const parts = text.split(/[\\/]/);
  return parts.length > 0 ? parts[parts.length - 1] : '';
}

/**
 * A file-name-safe, ASCII-only name for one profile.
 *
 * Two profiles whose names only differ in non-ASCII characters would collide
 * after the sanitising, so a short hash of the full path is appended whenever
 * the name had to be changed.
 *
 * @param {string} profileName
 * @param {string} profileDir
 * @returns {string}
 */
export function profileSlug(profileName, profileDir) {
  const raw = String(profileName ?? '').trim();
  let slug = raw
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^[._-]+/, '')
    .replace(/[._-]+$/, '');
  if (slug === '') slug = 'profile';
  if (slug !== raw) {
    const hash = createHash('sha256').update(String(profileDir ?? '')).digest('hex').slice(0, 8);
    slug = `${slug}-${hash}`;
  }
  return slug;
}

/**
 * Which profile is this icon going to rescue?
 *
 * The order is the same as the rescue server's: an explicit answer beats the
 * environment, and the environment beats guessing. Guessing is exactly what
 * this task removes, so an unknown profile stays unknown - the caller says so
 * out loud instead of quietly picking one.
 *
 * @param {{ profileDir?: string, env?: object }} [options]
 * @returns {{ profileDir: string, profileName: string, source: string, reason: string }}
 */
export function resolveProfileBinding(options = {}) {
  const env = options.env !== null && typeof options.env === 'object' ? options.env : {};

  const explicit = typeof options.profileDir === 'string' ? options.profileDir.trim() : '';
  if (explicit !== '') {
    const dir = absolutePath(explicit);
    return {
      profileDir: dir,
      profileName: pathBasename(dir),
      source: '命令行 --profile-dir',
      reason: `命令行 --profile-dir（${explicit}）`,
    };
  }

  const envDir = typeof env.DSH_PROFILE_DIR === 'string' ? env.DSH_PROFILE_DIR.trim() : '';
  if (envDir !== '') {
    const dir = absolutePath(envDir);
    return {
      profileDir: dir,
      profileName: pathBasename(dir),
      source: '环境变量 DSH_PROFILE_DIR',
      reason: `环境变量 DSH_PROFILE_DIR（${envDir}）`,
    };
  }

  const envProfile = typeof env.DSH_PROFILE === 'string' ? env.DSH_PROFILE.trim() : '';
  if (envProfile !== '') {
    const home = typeof env.DSH_HOME === 'string' && env.DSH_HOME.trim() !== ''
      ? env.DSH_HOME.trim()
      : path.join(os.homedir(), '.dsh');
    return {
      profileDir: path.join(home, 'profiles', envProfile),
      profileName: envProfile,
      source: '环境变量 DSH_HOME/DSH_PROFILE',
      reason: `环境变量 DSH_PROFILE（${envProfile}）—— ${home} 下的 profiles/${envProfile}`,
    };
  }

  return {
    profileDir: '',
    profileName: '',
    source: 'none',
    reason: '没有 --profile-dir，也没有 DSH_PROFILE_DIR / DSH_PROFILE',
  };
}

/**
 * A path as cmd.exe will hand it over.
 *
 * Only `%` needs care: inside a batch file it starts a variable reference, so
 * a literal percent has to be doubled.
 *
 * @param {string} value
 * @returns {string}
 */
function escapeForBatch(value) {
  return String(value ?? '').replace(/%/g, '%%');
}

/**
 * Build the wrapper .bat that binds the icon to ONE profile.
 *
 * TWO SCHEMES - AND WHY (this is the choice the task asks to be written
 * down):
 *
 *   inline  - the profile path is pure ASCII, so it is written straight into
 *             the .bat. One file, nothing to keep in sync, and no code page
 *             can mangle it. This is the normal case.
 *   sidecar - the profile path contains non-ASCII characters. Then it CANNOT
 *             go into the .bat (cmd.exe reads batch files with the console
 *             code page: measured here, one UTF-8 Chinese line became
 *             "<garbage> is not recognized as an internal or external
 *             command"). The path goes into a UTF-8 file WITHOUT BOM next to
 *             the .bat, and the .bat reads it back with `for /f` and passes
 *             it on as an argument. Without a BOM on purpose: `for /f`
 *             would otherwise put the BOM into the first token and the path
 *             would start with invisible garbage.
 *
 * @param {{ profileDir: string, profileName?: string, launcherFile?: string }} options
 * @returns {{
 *   mode: 'inline'|'sidecar', batName: string, txtName: string,
 *   batContent: string, txtContent: string, batPath: string, txtPath: string,
 *   error: string|null,
 * }}
 */
export function buildProfileLauncher(options = {}) {
  const empty = {
    mode: 'inline', batName: '', txtName: '', batContent: '', txtContent: '',
    batPath: '', txtPath: '', error: null,
  };

  const profileDir = String(options.profileDir ?? '').trim();
  if (profileDir === '') return { ...empty, error: '没有 profile 目录' };

  const launcherFile = absolutePath(
    typeof options.launcherFile === 'string' && options.launcherFile !== ''
      ? options.launcherFile
      : LAUNCHER_FILE,
  );
  const outDir = path.dirname(launcherFile);
  const launcherName = pathBasename(launcherFile);

  // The wrapper calls the launcher by name, next to itself. A name (or a
  // whole path) that is not pure ASCII cannot be written into a .bat at all.
  let launcherRef = '';
  if (isPureAscii(launcherName)) launcherRef = `"%~dp0${launcherName}"`;
  else if (isPureAscii(launcherFile)) launcherRef = `"${launcherFile}"`;
  if (launcherRef === '') {
    return {
      ...empty,
      error: `启动脚本的名字或路径里有非 ASCII 字符，没法安全地写进 .bat：${launcherFile}`,
    };
  }

  const profileName = typeof options.profileName === 'string' && options.profileName !== ''
    ? options.profileName
    : pathBasename(profileDir);
  const slug = profileSlug(profileName, profileDir);
  const batName = `${WRAPPER_PREFIX}${slug}.bat`;
  const txtName = `${WRAPPER_PREFIX}${slug}${WRAPPER_SIDECAR_SUFFIX}`;

  const inline = isPureAscii(profileDir);
  const schemeNote = inline
    ? [
      'rem The profile path below is pure ASCII, so it is written straight into this',
      'rem file: one file, nothing to keep in sync, and no code page is involved.',
    ]
    : [
      'rem The profile path is NOT pure ASCII, so it does NOT go into this file. It',
      'rem lives in the UTF-8 file next to it (no BOM) and is read back below with',
      'rem "for /f". No BOM on purpose: "for /f" would put the BOM into the path.',
    ];
  const header = [
    '@echo off',
    'rem ---------------------------------------------------------------------------',
    'rem dsh-autorestart - the desktop shortcut wrapper, bound to ONE profile.',
    'rem',
    'rem THIS FILE MUST STAY PURE ASCII. cmd.exe reads a batch file with the',
    'rem console code page, and this repository checks text files out with LF',
    'rem endings. Measured on this machine: one UTF-8 Chinese line in a batch',
    'rem file came out as "<garbage> is not recognized as an internal or external',
    'rem command", and a Chinese echo line produced NO output at all.',
    'rem',
    ...schemeNote,
    'rem',
    'rem Generated by tools/rescue/install-shortcut.mjs - do not edit by hand.',
    'rem ---------------------------------------------------------------------------',
    'setlocal EnableExtensions',
  ];

  const lines = [...header];
  if (inline) {
    lines.push(`call ${launcherRef} --profile-dir "${escapeForBatch(profileDir)}"`);
    lines.push('exit /b %ERRORLEVEL%');
  } else {
    lines.push('rem "for /f" decodes a file with the console code page; switch to UTF-8');
    lines.push('rem first so the UTF-8 sidecar is read the way it was written.');
    lines.push('chcp 65001 >nul 2>&1');
    lines.push('set "PROFILE_DIR="');
    lines.push(`for /f "usebackq delims=" %%p in ("%~dp0${txtName}") do set "PROFILE_DIR=%%p"`);
    lines.push('if not defined PROFILE_DIR goto :noprofile');
    lines.push(`call ${launcherRef} --profile-dir "%PROFILE_DIR%"`);
    lines.push('exit /b %ERRORLEVEL%');
    lines.push(':noprofile');
    lines.push(`call ${launcherRef}`);
    lines.push('exit /b %ERRORLEVEL%');
  }

  return {
    mode: inline ? 'inline' : 'sidecar',
    batName,
    txtName,
    batContent: `${lines.join('\n')}\n`,
    txtContent: `${profileDir}\n`,
    batPath: path.join(outDir, batName),
    txtPath: path.join(outDir, txtName),
    error: null,
  };
}

/**
 * Write the wrapper (and, in sidecar mode, the file next to it) to disk.
 *
 * The .bat is written as UTF-8 without BOM, but its content is asserted to be
 * pure ASCII first: a .bat that is not pure ASCII is the failure this whole
 * scheme exists to prevent, so it must never reach the disk.
 *
 * @param {ReturnType<typeof buildProfileLauncher>} launcher
 * @returns {ReturnType<typeof buildProfileLauncher>}
 */
export function writeProfileLauncher(launcher) {
  if (!launcher || launcher.error) {
    throw new Error(launcher?.error || '没有可写的包装脚本');
  }
  if (!isPureAscii(launcher.batContent)) {
    throw new Error('包装脚本里有非 ASCII 字符，绝不能写进 .bat');
  }
  fs.writeFileSync(launcher.batPath, launcher.batContent, { encoding: 'utf8' });
  if (launcher.mode === 'sidecar') {
    fs.writeFileSync(launcher.txtPath, launcher.txtContent, { encoding: 'utf8' });
  }
  return launcher;
}

/**
 * The profile part of the answer: which copy this icon rescues, and - when
 * there is none - the sentence that says so out loud.
 *
 * @param {{ profileDir: string, profileName: string, source: string, reason: string }} binding
 * @param {ReturnType<typeof buildProfileLauncher>|null} wrapper
 * @param {boolean} bound
 * @returns {object}
 */
function profileFields(binding, wrapper, bound) {
  if (bound) {
    return {
      profileDir: binding.profileDir,
      profileName: binding.profileName,
      profileSource: binding.source,
      profileReason: binding.reason,
      profileNote: '',
      wrapperPath: wrapper.batPath,
      wrapperMode: wrapper.mode,
      wrapperSidecarPath: wrapper.mode === 'sidecar' ? wrapper.txtPath : '',
    };
  }
  const note = binding.profileDir !== '' && wrapper && wrapper.error
    ? wrapper.error
    : UNKNOWN_PROFILE_NOTE;
  return {
    profileDir: '',
    profileName: '',
    profileSource: binding.source,
    profileReason: binding.reason,
    profileNote: note,
    wrapperPath: '',
    wrapperMode: '',
    wrapperSidecarPath: '',
  };
}

/* ------------------------------------------------------------------------- *
 * THE POSIX DESKTOP (Linux and macOS).
 *
 * Windows gets a .lnk. There is no such thing on the other two platforms,
 * and each of them has its own standard:
 *
 * - Linux: a `.desktop` file (the freedesktop.org standard). The desktop
 *   shows it, and double-clicking it runs the `Exec=` line. GNOME refuses
 *   to launch a .desktop file it does not trust, so the file is also made
 *   executable and marked with `gio set <file> metadata::trusted true`.
 *   `gio` is not installed everywhere (and not at all on KDE), so that one
 *   call is allowed to fail - the icon is on the desktop either way, and
 *   the user is told what to do by hand.
 *
 * - macOS: a `.command` file (a shell script the Finder runs in Terminal).
 *   A file that came from somewhere else carries the quarantine attribute,
 *   so the installer removes it with `xattr -d com.apple.quarantine <file>`.
 *   That call is allowed to fail as well, for the same reason.
 *
 * WHERE THE DESKTOP DIRECTORY REALLY IS:
 *
 * - Linux: `~/.config/user-dirs.dirs` says so. The XDG spec puts the
 *   answer there, and the desktop may be called anything at all ("桌面",
 *   "Schreibtisch", "Bureau"...). Guessing `~/Desktop` is exactly what
 *   this whole file exists to avoid on Windows, so it is not done here
 *   either: the file is read, and only when it cannot be read does the
 *   installer fall back to `~/Desktop` - AND say so out loud.
 * - macOS: `~/Desktop`, always.
 *
 * WHEN THE DESKTOP DIRECTORY DOES NOT EXIST: nothing is created and
 * nothing is faked. The installer says which path it tried, why it picked
 * that path, and how to point it somewhere else (`--desktop-dir`, or
 * `xdg-user-dir DESKTOP` on Linux). A WSL install is the case this matters
 * for: there is no `~/.config/user-dirs.dirs` and no `~/Desktop` there,
 * but the Windows desktop is at `/mnt/c/Users/<user>/Desktop`. Writing the
 * icon into a directory nobody looks at and reporting "done" would be the
 * worst possible answer - so the installer says "it did not happen, and
 * here is what to do about it".
 * ------------------------------------------------------------------------- */

/** The marker every file this installer writes carries. */
const GENERATED_MARKER = 'Generated by tools/rescue/install-shortcut.mjs';

/**
 * The `$HOME`-prefixed value out of user-dirs.dirs, as a real path.
 *
 * The XDG file writes `$HOME/Desktop`; the literal `$HOME` has to become
 * the real home directory before the path means anything. The replacement
 * is textual on purpose: `path.join` is the HOST's join, so a POSIX path
 * read on a Windows host would be mangled into `C:\home\...`.
 *
 * @param {string} value
 * @param {string} home
 * @returns {string}
 */
export function expandXdgHome(value, home) {
  const text = String(value ?? '').trim();
  if (text === '') return '';
  if (text === '$HOME') return home;
  if (text.startsWith('$HOME/')) return path.join(home, text.slice('$HOME/'.length));
  return text;
}

/**
 * Where is the desktop on Linux?
 *
 * The answer always says WHERE it came from and WHY, exactly like the
 * Windows one does: a caller that gets `fallback` knows the XDG file did
 * not answer, and the reason says what was tried and what went wrong.
 *
 * @param {{ desktopDir?: string, homeDir?: string }} [options]
 * @returns {Promise<{ dir: string, source: string, reason: string, encoding: string|null }>}
 */
export async function resolveLinuxDesktopDir(options = {}) {
  const provided = typeof options.desktopDir === 'string' ? options.desktopDir.trim() : '';
  if (provided !== '') {
    return { dir: provided, source: 'provided', reason: '调用方直接指定了桌面目录', encoding: 'utf-8' };
  }

  const home = typeof options.homeDir === 'string' && options.homeDir !== '' ? options.homeDir : os.homedir();
  const fallbackDir = path.join(home, 'Desktop');
  const userDirsFile = path.join(home, '.config', 'user-dirs.dirs');

  let text = '';
  try {
    text = fs.readFileSync(userDirsFile, 'utf8');
  } catch (error) {
    return {
      dir: fallbackDir,
      source: 'fallback',
      reason: `读不到 ${userDirsFile}（${errorText(error)}），退回 ${fallbackDir}`,
      encoding: 'utf-8',
    };
  }

  const match = /XDG_DESKTOP_DIR\s*=\s*"([^"]+)"/.exec(text);
  if (!match) {
    return {
      dir: fallbackDir,
      source: 'fallback',
      reason: `${userDirsFile} 里没有 XDG_DESKTOP_DIR 这一项，退回 ${fallbackDir}`,
      encoding: 'utf-8',
    };
  }

  const raw = match[1];
  return {
    dir: expandXdgHome(raw, home),
    source: 'xdg',
    reason: `${userDirsFile} 里的 XDG_DESKTOP_DIR（${raw}）`,
    encoding: 'utf-8',
  };
}

/**
 * Where is the desktop on macOS?
 *
 * There is no configuration file to read: it is always `~/Desktop`.
 *
 * @param {{ desktopDir?: string, homeDir?: string }} [options]
 * @returns {{ dir: string, source: string, reason: string, encoding: string|null }}
 */
export function resolveMacDesktopDir(options = {}) {
  const provided = typeof options.desktopDir === 'string' ? options.desktopDir.trim() : '';
  if (provided !== '') {
    return { dir: provided, source: 'provided', reason: '调用方直接指定了桌面目录', encoding: 'utf-8' };
  }
  const home = typeof options.homeDir === 'string' && options.homeDir !== '' ? options.homeDir : os.homedir();
  const dir = path.join(home, 'Desktop');
  return { dir, source: 'fallback', reason: `macOS 的桌面目录固定是 ${dir}`, encoding: 'utf-8' };
}

/**
 * Quote one argument for the `Exec=` line of a .desktop file.
 *
 * The desktop entry spec: inside double quotes, the characters `"`, `` ` ``,
 * `$` and `\` have to be escaped with a backslash.
 *
 * @param {string} value
 * @returns {string}
 */
export function quoteDesktopExecArg(value) {
  const text = String(value ?? '');
  return `"${text.replace(/([\\"`$])/g, '\\$1')}"`;
}

/**
 * The `Exec=` line of the .desktop file.
 *
 * The profile is passed as an argument, because the launcher forwards its
 * own arguments to the rescue server (`launch-rescue.sh` ends with
 * `exec "$NODE" "$SERVER" "$@"`).
 *
 * @param {{ execPath?: string, profileDir?: string }} [options]
 * @returns {string}
 */
export function buildDesktopExecLine(options = {}) {
  const execPath = String(options.execPath ?? '');
  if (execPath === '') return '';
  const parts = [quoteDesktopExecArg(execPath)];
  const profileDir = String(options.profileDir ?? '').trim();
  if (profileDir !== '') {
    parts.push('--profile-dir', quoteDesktopExecArg(profileDir));
  }
  return parts.join(' ');
}

/**
 * The content of the .desktop file: the template with its placeholders
 * filled in.
 *
 * @param {{ templateFile?: string, execPath?: string, execLine?: string, profileDir?: string, iconPath?: string }} [options]
 * @returns {{ content: string, error: string|null }}
 */
export function buildDesktopEntry(options = {}) {
  const templateFile = typeof options.templateFile === 'string' && options.templateFile !== ''
    ? options.templateFile
    : DESKTOP_TEMPLATE_FILE;
  let template = '';
  try {
    template = fs.readFileSync(templateFile, 'utf8');
  } catch (error) {
    return { content: '', error: `读不了 .desktop 模板 ${templateFile}（${errorText(error)}）` };
  }

  const execLine = typeof options.execLine === 'string'
    ? options.execLine
    : buildDesktopExecLine(options);
  if (execLine === '') {
    return { content: '', error: '没有可执行的文件路径，写不出 .desktop 文件' };
  }
  const icon = typeof options.iconPath === 'string' ? options.iconPath : '';

  // ONLY the two key lines are replaced. The template also mentions the
  // two placeholders in its comment, and a blind "replace every occurrence"
  // would rewrite the comment as well - which is exactly what happened the
  // first time this ran on a real Linux desktop.
  let content = template.replace(/^Exec=.*$/m, `Exec=${execLine}`);
  if (icon === '') {
    // An empty Icon= line is worse than no Icon= line at all.
    content = content.replace(/^Icon=.*\r?\n?/m, '');
  } else {
    content = content.replace(/^Icon=.*$/m, `Icon=${icon}`);
  }
  if (!content.includes(GENERATED_MARKER)) {
    content = `${content.replace(/\s*$/, '')}\n# ${GENERATED_MARKER} - do not edit by hand.\n`;
  }
  return { content, error: null };
}

/**
 * A shell single-quoted string.
 *
 * @param {string} value
 * @returns {string}
 */
export function shQuote(value) {
  return `'${String(value ?? '').replace(/'/g, "'\\''")}'`;
}

/**
 * The content of the macOS .command file.
 *
 * It is a COPY of launch-rescue.sh with two things added at the top:
 *
 * - DSH_RESCUE_SERVER: the .command lives on the desktop, NOT next to
 *   rescue-server.mjs, so the copy cannot use "$(dirname "$0")".
 * - DSH_RESCUE_PROFILE_DIR: the Finder passes no arguments to a .command
 *   file, so the profile has to be baked in.
 *
 * @param {{ sourceFile?: string, serverFile?: string, profileDir?: string }} [options]
 * @returns {{ content: string, error: string|null }}
 */
export function buildCommandEntry(options = {}) {
  const sourceFile = typeof options.sourceFile === 'string' && options.sourceFile !== ''
    ? options.sourceFile
    : POSIX_LAUNCHER_FILE;
  let source = '';
  try {
    source = fs.readFileSync(sourceFile, 'utf8');
  } catch (error) {
    return { content: '', error: `读不了启动脚本 ${sourceFile}（${errorText(error)}）` };
  }

  const lines = source.split('\n');
  const hasShebang = lines[0] !== undefined && lines[0].startsWith('#!');
  const shebang = hasShebang ? lines[0] : '#!/bin/sh';
  const body = hasShebang ? lines.slice(1).join('\n') : source;

  const header = [`# ${GENERATED_MARKER} - do not edit by hand.`];
  const server = String(options.serverFile ?? '').trim();
  if (server !== '') {
    header.push(`DSH_RESCUE_SERVER=${shQuote(server)}`);
    header.push('export DSH_RESCUE_SERVER');
  }
  const profileDir = String(options.profileDir ?? '').trim();
  if (profileDir !== '') {
    header.push(`DSH_RESCUE_PROFILE_DIR=${shQuote(profileDir)}`);
    header.push('export DSH_RESCUE_PROFILE_DIR');
  }

  return { content: `${[shebang, ...header].join('\n')}\n${body}`, error: null };
}

/**
 * Is this file one of ours?
 *
 * A file that carries the marker was written by this installer, so it may
 * be refreshed. A file that does NOT carry it belongs to the user, and it
 * is never overwritten.
 *
 * @param {string} filePath
 * @returns {boolean}
 */
export function isGeneratedFile(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8').includes(GENERATED_MARKER);
  } catch {
    return false;
  }
}

/**
 * The first free `name (n).ext` in the desktop directory.
 *
 * @param {string} dir
 * @param {string} baseName
 * @param {string} extension
 * @returns {string}
 */
export function findFreeDesktopEntryPath(dir, baseName, extension) {
  for (let index = 2; index < 1000; index += 1) {
    const candidate = path.join(dir, `${baseName} (${index})${extension}`);
    if (!fs.existsSync(candidate)) return candidate;
  }
  throw new Error('桌面上已经有太多同名的文件了');
}

/**
 * The plugin's own icon as a PNG, for the Linux .desktop file.
 *
 * A .desktop file cannot use a .ico (GNOME cannot render it), so the PNG
 * is looked up separately. No PNG? Then the .desktop file simply has no
 * Icon= line - a broken icon path is worse than no icon at all.
 *
 * @param {string} [assetsDir]
 * @returns {string|null}
 */
export function findIconImage(assetsDir = path.join(REPO_ROOT, 'assets')) {
  const plain = path.join(assetsDir, 'icon.png');
  if (fs.existsSync(plain)) return plain;
  let names = [];
  try {
    names = fs.readdirSync(assetsDir);
  } catch {
    return null;
  }
  const hashed = names.filter((name) => /^icon-[0-9a-f]+\.png$/i.test(name)).sort();
  if (hashed.length === 0) return null;
  return path.join(assetsDir, hashed[hashed.length - 1]);
}

/**
 * The profile part of the answer for the POSIX platforms.
 *
 * @param {{ profileDir: string, profileName: string, source: string, reason: string }} binding
 * @param {boolean} bound
 * @returns {object}
 */
function posixProfileFields(binding, bound) {
  if (bound) {
    return {
      profileDir: binding.profileDir,
      profileName: binding.profileName,
      profileSource: binding.source,
      profileReason: binding.reason,
      profileNote: '',
      wrapperPath: '',
      wrapperMode: '',
      wrapperSidecarPath: '',
    };
  }
  return {
    profileDir: '',
    profileName: '',
    profileSource: binding.source,
    profileReason: binding.reason,
    profileNote: UNKNOWN_PROFILE_NOTE,
    wrapperPath: '',
    wrapperMode: '',
    wrapperSidecarPath: '',
  };
}

/**
 * Install the desktop icon on Linux or macOS.
 *
 * @param {{
 *   platform?: string, desktopDir?: string, target?: string, dryRun?: boolean,
 *   name?: string, icon?: string|null, homeDir?: string, env?: object,
 *   profileDir?: string, templateFile?: string, exec?: Function,
 * }} [options]
 * @returns {Promise<object>}
 */
export async function installPosixDesktopEntry(options = {}) {
  const platform = typeof options.platform === 'string' ? options.platform : process.platform;
  const baseName = typeof options.name === 'string' && options.name !== ''
    ? options.name
    : SHORTCUT_BASE_NAME;
  const launcher = absolutePath(
    typeof options.target === 'string' && options.target !== '' ? options.target : POSIX_LAUNCHER_FILE,
  );

  const binding = resolveProfileBinding({ profileDir: options.profileDir, env: options.env });
  const bound = binding.profileDir !== '';
  const profile = posixProfileFields(binding, bound);

  const desktop = platform === 'linux'
    ? await resolveLinuxDesktopDir({ desktopDir: options.desktopDir, homeDir: options.homeDir })
    : resolveMacDesktopDir({ desktopDir: options.desktopDir, homeDir: options.homeDir });

  const extension = platform === 'linux' ? '.desktop' : '.command';
  const entryPath = path.join(desktop.dir, `${baseName}${extension}`);
  const icon = platform === 'linux'
    ? (options.icon !== undefined ? options.icon : findIconImage())
    : null;

  const base = {
    ok: false,
    path: null,
    platform,
    error: null,
    desktopDir: desktop.dir,
    desktopSource: desktop.source,
    desktopReason: desktop.reason,
    desktopEncoding: desktop.encoding,
    target: launcher,
    icon,
    kind: platform === 'linux' ? 'desktop-entry' : 'command-file',
    warnings: [],
    ...profile,
  };

  if (options.dryRun === true) {
    return { ...base, ok: true, path: entryPath, dryRun: true };
  }

  // The desktop directory has to be there. It is NOT created: an icon in a
  // directory nobody looks at is not an icon, and saying "done" would be a
  // lie. The answer says which path was tried and how to point it elsewhere.
  if (!fs.existsSync(desktop.dir)) {
    return {
      ...base,
      error: `桌面目录不存在：${desktop.dir}（来源：${desktop.reason}）。图标没有创建。`
        + '请用 --desktop-dir <目录> 指定一个真实存在的桌面目录'
        + '（在 Linux 上可以先跑 "xdg-user-dir DESKTOP" 看真实路径）。'
        + `也可以直接在终端里运行：${copyableCommand()}`,
    };
  }

  const built = platform === 'linux'
    ? buildDesktopEntry({
      templateFile: options.templateFile,
      execPath: launcher,
      profileDir: bound ? binding.profileDir : '',
      iconPath: typeof icon === 'string' ? icon : '',
    })
    : buildCommandEntry({
      sourceFile: launcher,
      serverFile: SERVER_FILE,
      profileDir: bound ? binding.profileDir : '',
    });
  if (built.error) return { ...base, error: built.error };

  // 「存在」不等于「正确」。
  //
  // 机制来源：dsh-undo-savepoint v0.5.3 lib/core.mjs:1635（其 W59 修复）
  //
  // 它的实测结论（这里直接引用，不重复实测）：旧口径「.lnk 存在就跳过」让指向
  // 旧安装位置的快捷方式一直没人发现——图标还在，点下去却是坏的。现在读回
  // target 与当前安装位置比对：一致才跳过，不一致就重写。
  //
  // 本插件的适配（Linux/macOS 与 Windows 不同，不许照搬那套读 target 的做法）：
  // Windows 的 `.lnk` 是二进制，要 `readWindowsShortcutTarget` 读回它指向哪；
  // Linux 的 `.desktop` 和 macOS 的 `.command` 都是**纯文本**，直接读文件内容
  // 比对即可。比对的是「这次该写出来的内容」：Linux 是 buildDesktopEntry 的
  // 产物（Exec= 行里带着启动器绝对路径），macOS 是 buildCommandEntry 的产物
  // （DSH_RESCUE_SERVER= 带着路径）。路径变了（插件换过安装位置）就是不一致，
  // 必须重写。图标文件一个字节都不动。
  const existed = fs.existsSync(entryPath);
  let existing = '';
  let readable = true;
  try {
    existing = existed ? fs.readFileSync(entryPath, 'utf8') : '';
  } catch {
    // 读不回来（文件损坏 / 不是 UTF-8 文本）不是「跳过」的理由：重写它。
    readable = false;
  }
  const sameText = (text) => String(text).replace(/\r\n/g, '\n').replace(/\s+$/, '');
  const alreadyCorrect = existed && readable && sameText(existing) === sameText(built.content);
  // 是我们自己写的吗？有标记行算；旧版本写的可能没有标记行，但只要还认得出
  // 是救援入口（DSH_RESCUE_SERVER= / Exec= 指着 launch-rescue.sh），也算。
  const ours = !readable
    || isGeneratedFile(entryPath)
    || existing.includes('DSH_RESCUE_SERVER')
    || /^Exec=.*(launch-rescue\.sh|rescue-server\.mjs)/m.test(existing);

  let targetPath = entryPath;
  let renamedFrom = '';
  let refreshed = false;
  if (existed && !alreadyCorrect) {
    if (ours) {
      // 内容过期了（启动器换位置了）→ 就地重写同一个文件。
      refreshed = true;
    } else {
      // 用户自己的同名文件绝不覆盖：换个空名字另建。
      targetPath = findFreeDesktopEntryPath(desktop.dir, baseName, extension);
      renamedFrom = entryPath;
    }
  }

  if (!alreadyCorrect) {
    try {
      fs.writeFileSync(targetPath, built.content, { encoding: 'utf8' });
    } catch (error) {
      if (targetPath !== entryPath) {
        return { ...base, error: `写不了 ${targetPath}（${errorText(error)}）` };
      }
      // 就地重写也失败 → 才改名另建兜底（否则桌面上会越攒越多指向旧位置的图标）。
      const free = findFreeDesktopEntryPath(desktop.dir, baseName, extension);
      try {
        fs.writeFileSync(free, built.content, { encoding: 'utf8' });
      } catch (fallbackError) {
        return {
          ...base,
          error: `写不了 ${entryPath}（${errorText(error)}）；`
            + `改名另建 ${free} 也失败了（${errorText(fallbackError)}）`,
        };
      }
      targetPath = free;
      renamedFrom = entryPath;
      refreshed = false;
    }
  }

  // The executable bit. Without it, neither GNOME nor the Finder will run
  // the file. A chmod that fails is a warning, not a failure: the file is
  // on the desktop and the user can fix the bit by hand.
  let executable = true;
  try {
    fs.chmodSync(targetPath, 0o755);
  } catch (error) {
    executable = false;
    base.warnings.push(`没能给 ${targetPath} 加上可执行位（${errorText(error)}）。`);
  }

  // The two platform extras. Neither of them may fail the install.
  const run = typeof options.exec === 'function' ? options.exec : execFileAsync;
  if (platform === 'linux') {
    try {
      await run('gio', ['set', targetPath, 'metadata::trusted', 'true'], {
        windowsHide: true,
        encoding: 'utf8',
      });
    } catch (error) {
      base.warnings.push(`没能把 ${targetPath} 标记成「可信」（gio set metadata::trusted true 失败：${errorText(error)}）。`
        + 'GNOME 下双击可能不执行：右键这个图标，选「允许运行」。');
    }
  } else {
    try {
      await run('xattr', ['-d', 'com.apple.quarantine', targetPath], {
        windowsHide: true,
        encoding: 'utf8',
      });
    } catch (error) {
      base.warnings.push(`没能去掉 ${targetPath} 的隔离属性（xattr -d com.apple.quarantine 失败：${errorText(error)}）。`
        + '第一次双击如果被 Gatekeeper 拦住，去「系统设置 → 隐私与安全性」点「仍要打开」。');
    }
  }

  return {
    ...base,
    ok: true,
    path: targetPath,
    created: !existed || renamedFrom !== '',
    refreshed,
    // 已经存在，而且内容就是这次该写的内容 → 一个字节都没动（跟 Windows
    // 那条分支同一个口径：skipped）。
    alreadyCorrect,
    skipped: alreadyCorrect,
    // 内容过期 → 就地重写了同一个文件（不是改名另建）。
    rewritten: refreshed,
    renamedFrom,
    executable,
    warnings: readable
      ? base.warnings
      : [...base.warnings, '原来那个图标读不出内容（可能不是文本文件），已经重新写好了。'],
  };
}

/* ------------------------------------------------------------------------- *
 * THE WSL DESKTOP (a Linux install that lives inside WSL).
 *
 * A WSL install IS a Linux install, but it is NOT a Linux desktop:
 *
 *   - There is no `~/.config/user-dirs.dirs` and no `~/Desktop` (measured on
 *     Ubuntu-22.04: neither exists), so the POSIX branch honestly reports
 *     "the desktop directory does not exist, no icon was created". For a WSL
 *     user that reads exactly like "this does not work".
 *   - WSL interop may be off: `powershell.exe` / `cmd.exe` from inside WSL
 *     answer "Exec format error". So a .lnk CANNOT be created from the WSL
 *     side, no matter how clever the PowerShell one-liner is.
 *
 * But the OTHER direction works: from Windows, `wsl.exe -d <distro> -e sh -c
 * '...'` runs a command inside this very distro, and node is right there
 * (/usr/bin/node). Measured on this machine.
 *
 * So the WSL answer is: write a .bat ON THE WINDOWS DESKTOP, and let that
 * .bat start the rescue server INSIDE WSL. The .bat is the icon the user
 * double-clicks; the server still runs where the snapshots live.
 *
 * WHAT THE .BAT CONTAINS:
 *
 *   wsl.exe -d <distro> -e sh -c "cd <plugin dir> && <node> <server> --profile-dir <profile>"
 *
 * Every path in it is a WSL-side path (/home/..., /mnt/c/...), never a
 * Windows one: the Windows side only knows the distro name.
 *
 * WHERE THE WINDOWS DESKTOP IS: it is found through /mnt/c/Users. The
 * Windows user name is NOT guessed - the directories under /mnt/c/Users are
 * listed, the system ones (Public, Default, All Users, AppData, Default
 * User) are dropped, and if more than one real user is left the installer
 * says so and lists the candidates instead of picking one. `--desktop-dir`
 * overrides the whole search.
 *
 * NON-ASCII PATHS: a .bat must stay pure ASCII (see the header of this
 * file). A path that is not pure ASCII goes into a UTF-8 file WITHOUT BOM
 * next to the .bat, and the .bat reads it back with `for /f` - the very same
 * sidecar scheme the profile wrapper uses. Nothing else is invented here.
 * ------------------------------------------------------------------------- */

/** Where the Windows user directories are, seen from inside WSL. */
export const WSL_WINDOWS_USERS_ROOT = '/mnt/c/Users';

/** The directories under /mnt/c/Users that are NOT a user. */
export const WSL_EXCLUDED_WINDOWS_USERS = ['public', 'default', 'all users', 'appdata', 'default user'];

/** The names the desktop folder may have: the English one and the Chinese one. */
export const WSL_DESKTOP_FOLDER_NAMES = ['Desktop', '桌面'];

/**
 * Are we running inside WSL?
 *
 * Three independent signals, because none of them is guaranteed:
 *
 *   - `WSL_DISTRO_NAME` - set by WSL 1 and WSL 2.
 *   - `WSL_INTEROP`     - set by WSL 2 (it points at the interop socket).
 *   - `/proc/version`   - contains "microsoft" on every WSL kernel.
 *
 * The platform has to be `linux` as well: a Windows machine that happens to
 * have one of those variables set is still a Windows machine.
 *
 * @param {{ platform?: string, env?: object, readFile?: (file: string) => string }} [options]
 * @returns {boolean}
 */
export function isWsl(options = {}) {
  const platform = typeof options.platform === 'string' && options.platform !== ''
    ? options.platform
    : process.platform;
  if (platform !== 'linux') return false;

  const env = options.env !== null && typeof options.env === 'object' ? options.env : process.env;
  for (const key of ['WSL_DISTRO_NAME', 'WSL_INTEROP']) {
    const value = env[key];
    if (typeof value === 'string' && value.trim() !== '') return true;
  }

  const readFile = typeof options.readFile === 'function'
    ? options.readFile
    : (file) => fs.readFileSync(file, 'utf8');
  let version = '';
  try {
    version = String(readFile('/proc/version', 'utf8'));
  } catch {
    return false;
  }
  return /microsoft/i.test(version);
}

/**
 * Normalise what `readdir` gave back into `{ name, isDirectory }` records.
 *
 * `fs.readdirSync(dir, { withFileTypes: true })` gives Dirents; a test (or a
 * stub) may just give names. A plain name is taken for a directory - the
 * caller checks with `existsSync` anyway, and a FILE called "Desktop" would
 * never pass the "is there a desktop in here" probe.
 *
 * @param {unknown} entries
 * @returns {{ name: string, isDirectory: boolean }[]}
 */
function normalizeDirEntries(entries) {
  const list = Array.isArray(entries) ? entries : [];
  return list
    .map((entry) => {
      if (typeof entry === 'string') return { name: entry, isDirectory: true };
      const name = String(entry?.name ?? '');
      const isDirectory = typeof entry?.isDirectory === 'function' ? Boolean(entry.isDirectory()) : true;
      return { name, isDirectory };
    })
    .filter((entry) => entry.name !== '' && entry.name !== '.' && entry.name !== '..');
}

/**
 * Where is the WINDOWS desktop, seen from inside WSL?
 *
 * The Windows user name is found by listing the user directories, not by
 * guessing. More than one real user -> the installer refuses to pick and
 * says which ones it found, because writing the icon into the wrong user's
 * desktop is worse than not writing it at all.
 *
 * @param {{
 *   desktopDir?: string, usersRoot?: string,
 *   readDir?: (dir: string) => unknown, existsSync?: (p: string) => boolean,
 * }} [options]
 * @returns {Promise<{
 *   dir: string, source: string, reason: string, user: string,
 *   users: string[], candidates: string[], error: string|null,
 * }>}
 */
export async function resolveWslWindowsDesktopDir(options = {}) {
  const empty = {
    dir: '', source: 'none', reason: '', user: '', users: [], candidates: [], error: null,
  };

  const provided = typeof options.desktopDir === 'string' ? options.desktopDir.trim() : '';
  if (provided !== '') {
    return {
      ...empty,
      dir: provided,
      source: 'provided',
      reason: '调用方直接指定了桌面目录',
    };
  }

  const usersRoot = typeof options.usersRoot === 'string' && options.usersRoot !== ''
    ? options.usersRoot
    : WSL_WINDOWS_USERS_ROOT;
  const readDir = typeof options.readDir === 'function'
    ? options.readDir
    : (dir) => fs.readdirSync(dir, { withFileTypes: true });
  const existsSync = typeof options.existsSync === 'function' ? options.existsSync : fs.existsSync;

  let entries = [];
  try {
    entries = readDir(usersRoot);
  } catch (error) {
    return {
      ...empty,
      reason: `读不到 Windows 用户目录 ${usersRoot}`,
      error: `读不到 Windows 用户目录 ${usersRoot}（${errorText(error)}）。`
        + 'WSL 里看不到 Windows 的 C 盘：请确认 /mnt/c 已经挂上，'
        + '或者用 --desktop-dir <目录> 直接指定桌面目录。',
    };
  }

  const users = normalizeDirEntries(entries)
    .filter((entry) => entry.isDirectory)
    .map((entry) => entry.name)
    .filter((name) => !WSL_EXCLUDED_WINDOWS_USERS.includes(name.toLowerCase()))
    .sort();

  if (users.length === 0) {
    return {
      ...empty,
      reason: `${usersRoot} 下面没有找到像样的 Windows 用户目录`,
      error: `${usersRoot} 下面没有找到像样的 Windows 用户目录`
        + `（已排除 ${WSL_EXCLUDED_WINDOWS_USERS.join(' / ')}）。`
        + '请用 --desktop-dir <目录> 指定桌面目录。',
    };
  }

  // Every desktop directory that could belong to one of those users.
  const candidates = [];
  for (const user of users) {
    for (const name of WSL_DESKTOP_FOLDER_NAMES) {
      const candidate = path.join(usersRoot, user, name);
      if (existsSync(candidate)) candidates.push(candidate);
    }
  }

  if (users.length > 1) {
    return {
      ...empty,
      users,
      candidates,
      reason: `${usersRoot} 下面有多个 Windows 用户（${users.join('、')}）`,
      error: `Windows 用户目录不止一个（${users.join('、')}），没法替你猜是哪一位的桌面。`
        + (candidates.length > 0 ? `候选的桌面目录：${candidates.join('、')}。` : '')
        + '请用 --desktop-dir <目录> 指定要写哪一个。',
    };
  }

  const user = users[0];
  if (candidates.length > 0) {
    const dir = candidates[0];
    return {
      ...empty,
      dir,
      source: 'wsl-windows-desktop',
      reason: `${usersRoot} 下唯一的 Windows 用户 ${user} 的桌面目录（${path.basename(dir)}）`,
      user,
      users,
      candidates,
      error: null,
    };
  }

  const tried = WSL_DESKTOP_FOLDER_NAMES.map((name) => path.join(usersRoot, user, name));
  return {
    ...empty,
    users,
    candidates,
    reason: `${usersRoot}/${user} 下面没有桌面目录`,
    error: `在 ${usersRoot}/${user} 下面找不到桌面目录（试过 ${tried.join('、')}）。`
      + '请用 --desktop-dir <目录> 指定桌面目录（例如 /mnt/c/Users/<用户>/Desktop）。',
  };
}

/**
 * One path, quoted the way /bin/sh wants it.
 *
 * A single quote inside the path is closed, escaped and opened again - the
 * only way to put an arbitrary path into a single-quoted sh word.
 *
 * @param {string} value
 * @returns {string}
 */
function shSingleQuote(value) {
  return `'${String(value ?? '').replace(/'/g, `'\\''`)}'`;
}

/**
 * Build the .bat that lives on the Windows desktop and starts the rescue
 * server inside WSL.
 *
 * THE TWO SCHEMES - AND WHY (the same choice the profile wrapper makes):
 *
 *   inline  - the path is pure ASCII, so it is written straight into the
 *             .bat. One file, nothing to keep in sync.
 *   sidecar - the path contains non-ASCII characters. Then it CANNOT go
 *             into the .bat (cmd.exe reads batch files with the console
 *             code page). It goes into a UTF-8 file WITHOUT BOM next to the
 *             .bat, and the .bat reads it back with `for /f`. No BOM on
 *             purpose: `for /f` would put the BOM into the first token.
 *
 * @param {{
 *   distro?: string, pluginDir?: string, serverFile?: string,
 *   profileDir?: string, nodePath?: string, baseName?: string,
 * }} options
 * @returns {{
 *   batName: string, batContent: string, sidecars: { name: string, content: string }[],
 *   command: string, error: string|null,
 * }}
 */
export function buildWslRescueBatch(options = {}) {
  const distro = String(options.distro ?? '').trim();
  const pluginDir = String(options.pluginDir ?? '').trim();
  const serverFile = String(options.serverFile ?? '').trim();
  const profileDir = String(options.profileDir ?? '').trim();
  const nodePath = String(options.nodePath ?? '').trim() || 'node';
  const baseName = typeof options.baseName === 'string' && options.baseName !== ''
    ? options.baseName
    : SHORTCUT_BASE_NAME;
  const slug = profileSlug(distro === '' ? 'wsl' : distro, distro);

  const empty = { batName: '', batContent: '', sidecars: [], command: '', error: null };

  if (distro === '') {
    return {
      ...empty,
      error: '没有 WSL 发行版名字（环境变量 WSL_DISTRO_NAME 是空的）。'
        + '请用 --distro <名字> 指定要写进 .bat 的发行版。',
    };
  }
  if (!isPureAscii(distro)) {
    return { ...empty, error: `WSL 发行版名字里有非 ASCII 字符，写不进 .bat：${distro}` };
  }
  if (pluginDir === '' || serverFile === '') {
    return { ...empty, error: '不知道插件目录和救援服务在哪儿' };
  }

  const values = [
    { key: 'plugin', name: 'WSL_PLUGIN_DIR', value: pluginDir },
    { key: 'server', name: 'WSL_SERVER', value: serverFile },
    { key: 'node', name: 'WSL_NODE', value: nodePath },
    { key: 'profile', name: 'WSL_PROFILE', value: profileDir },
  ].filter((item) => item.value !== '');

  const sidecars = [];
  const body = [];
  let needsUtf8 = false;
  for (const item of values) {
    // The value is stored the way /bin/sh wants to read it back, so that
    // the command line below can use it without any quoting of its own.
    const quoted = shSingleQuote(item.value);
    if (isPureAscii(item.value)) {
      body.push(`set "${item.name}=${escapeForBatch(quoted)}"`);
      continue;
    }
    needsUtf8 = true;
    const sidecarName = `dsh-rescue-wsl-${slug}-${item.key}.txt`;
    sidecars.push({ name: sidecarName, content: `${quoted}\n` });
    body.push(`rem ${item.name} is NOT pure ASCII, so it does NOT go into this file.`);
    body.push('rem It lives in the UTF-8 file next to it (no BOM) and is read below.');
    body.push(`set "${item.name}="`);
    body.push(`for /f "usebackq delims=" %%p in ("%~dp0${sidecarName}") do set "${item.name}=%%p"`);
  }

  const profileIsSidecar = sidecars.some((sidecar) => sidecar.name.endsWith('-profile.txt'));
  const profileArg = profileDir === '' ? '' : ' --profile-dir %WSL_PROFILE%';
  const commandLine = (suffix) => 'wsl.exe -d "%DISTRO%" -e sh -c "'
    + 'cd %WSL_PLUGIN_DIR% && %WSL_NODE% %WSL_SERVER%'
    + `${suffix}"`;

  const header = [
    '@echo off',
    'rem ---------------------------------------------------------------------------',
    'rem dsh-autorestart - the WSL rescue launcher, sitting on the WINDOWS desktop.',
    'rem',
    'rem THIS FILE MUST STAY PURE ASCII. cmd.exe reads a batch file with the',
    'rem console code page, and this repository checks text files out with LF',
    'rem endings. Measured on this machine: one UTF-8 Chinese line in a batch',
    'rem file came out as "<garbage> is not recognized as an internal or external',
    'rem command", and a Chinese echo line produced NO output at all.',
    'rem',
    'rem The rescue server runs INSIDE WSL, not on Windows. So this file does',
    'rem the opposite of what it looks like: it does not start the server, it',
    'rem asks WSL to start it:',
    'rem     wsl.exe -d <distro> -e sh -c "cd ... && node ..."',
    'rem',
    'rem Every path below is a WSL-side path (/home/..., /mnt/c/...), never a',
    'rem Windows one. The Windows side only knows the distro name.',
    'rem',
    'rem Generated by tools/rescue/install-shortcut.mjs - do not edit by hand.',
    'rem ---------------------------------------------------------------------------',
    'setlocal EnableExtensions',
  ];

  const lines = [...header];
  if (needsUtf8) {
    lines.push('rem "for /f" decodes a file with the console code page; switch to UTF-8');
    lines.push('rem first so the UTF-8 sidecar is read the way it was written.');
    lines.push('chcp 65001 >nul 2>&1');
  }
  lines.push(`set "DISTRO=${escapeForBatch(distro)}"`);
  lines.push(...body);
  if (profileIsSidecar) {
    // The sidecar could be gone (the user moved it away). Then there is no
    // profile to rescue, and the server must not be handed an empty one.
    lines.push('if not defined WSL_PROFILE goto :noprofile');
    lines.push(commandLine(profileArg));
    lines.push('exit /b %ERRORLEVEL%');
    lines.push(':noprofile');
    lines.push(commandLine(''));
    lines.push('exit /b %ERRORLEVEL%');
  } else {
    lines.push(commandLine(profileArg));
    lines.push('exit /b %ERRORLEVEL%');
  }

  const displayCommand = `cd ${shSingleQuote(pluginDir)} && ${shSingleQuote(nodePath)} ${shSingleQuote(serverFile)}`
    + (profileDir === '' ? '' : ` --profile-dir ${shSingleQuote(profileDir)}`);

  return {
    batName: `${baseName}.bat`,
    batContent: `${lines.join('\n')}\n`,
    sidecars,
    command: displayCommand,
    error: null,
  };
}

/**
 * Install the desktop icon for a WSL install: a .bat on the WINDOWS desktop
 * that starts the rescue server inside WSL.
 *
 * @param {{
 *   platform?: string, desktopDir?: string, dryRun?: boolean, name?: string,
 *   env?: object, profileDir?: string, distro?: string, pluginDir?: string,
 *   serverFile?: string, nodePath?: string, windowsUsersRoot?: string,
 *   readDir?: Function, existsSync?: Function,
 * }} [options]
 * @returns {Promise<object>}
 */
export async function installWslDesktopShortcut(options = {}) {
  const baseName = typeof options.name === 'string' && options.name !== ''
    ? options.name
    : SHORTCUT_BASE_NAME;
  const env = options.env !== null && typeof options.env === 'object' ? options.env : process.env;
  const distro = String(
    typeof options.distro === 'string' && options.distro !== ''
      ? options.distro
      : (env.WSL_DISTRO_NAME ?? ''),
  ).trim();
  const pluginDir = typeof options.pluginDir === 'string' && options.pluginDir !== ''
    ? options.pluginDir
    : REPO_ROOT;
  const serverFile = typeof options.serverFile === 'string' && options.serverFile !== ''
    ? options.serverFile
    : SERVER_FILE;
  // The node that runs the rescue server is the node that runs this
  // installer - inside WSL that is a POSIX path. A Windows path would be
  // useless in the .bat, so that case falls back to whatever is on PATH.
  const nodePath = typeof options.nodePath === 'string' && options.nodePath !== ''
    ? options.nodePath
    : (String(process.execPath).startsWith('/') ? process.execPath : 'node');

  const binding = resolveProfileBinding({ profileDir: options.profileDir, env });
  const bound = binding.profileDir !== '';
  const profile = bound
    ? {
      profileDir: binding.profileDir,
      profileName: binding.profileName,
      profileSource: binding.source,
      profileReason: binding.reason,
      profileNote: '',
    }
    : {
      profileDir: '',
      profileName: '',
      profileSource: binding.source,
      profileReason: binding.reason,
      profileNote: UNKNOWN_PROFILE_NOTE,
    };

  const desktop = await resolveWslWindowsDesktopDir({
    desktopDir: options.desktopDir,
    usersRoot: options.windowsUsersRoot,
    readDir: options.readDir,
    existsSync: options.existsSync,
  });

  const built = buildWslRescueBatch({
    distro,
    pluginDir,
    serverFile,
    profileDir: bound ? binding.profileDir : '',
    nodePath,
    baseName,
  });

  const base = {
    ok: false,
    path: null,
    platform: 'linux',
    kind: 'wsl-desktop-batch',
    wsl: true,
    error: null,
    desktopDir: desktop.dir,
    desktopSource: desktop.source,
    desktopReason: desktop.reason,
    desktopEncoding: 'utf-8',
    target: null,
    icon: null,
    distro,
    windowsUser: desktop.user,
    wslPluginDir: pluginDir,
    wslServerFile: serverFile,
    wslNodePath: nodePath,
    wslCommand: built.command,
    sidecarPaths: [],
    warnings: [],
    ...profile,
  };

  if (desktop.error) return { ...base, error: desktop.error };
  if (built.error) return { ...base, error: built.error };

  const batPath = path.join(desktop.dir, built.batName);

  if (options.dryRun === true) {
    return {
      ...base,
      ok: true,
      path: batPath,
      target: batPath,
      dryRun: true,
      sidecarPaths: built.sidecars.map((sidecar) => path.join(desktop.dir, sidecar.name)),
    };
  }

  if (!fs.existsSync(desktop.dir)) {
    return {
      ...base,
      error: `桌面目录不存在：${desktop.dir}（来源：${desktop.reason}）。图标没有创建。`
        + '请用 --desktop-dir <目录> 指定一个真实存在的桌面目录。',
    };
  }

  // 「存在」不等于「正确」。
  //
  // 机制来源：dsh-undo-savepoint v0.5.3 lib/core.mjs:1635（其 W59 修复）
  //
  // 它的实测结论（这里直接引用，不重复实测）：旧口径「文件存在就跳过」让指向
  // 旧安装位置的入口一直没人发现——图标还在，点下去却是坏的。现在把文件读回来，
  // 与「这次该写出来的内容」比对：一致才跳过，不一致（或读不出来）就重写。
  //
  // 本插件的适配（WSL 形态跟 Windows 那一套不一样，不许照搬）：
  // - Windows 的 `.lnk` 是二进制，要 readWindowsShortcutTarget 读回它指向哪；
  //   WSL 形态在 WINDOWS 桌面上放的是**纯文本** `.bat`（内容是 wsl.exe 调起
  //   WSL 里的救援服务），所以比对的是 `.bat` 的**内容**。比对的对象是我们
  //   自己的 `.bat`，不是别的插件的 launch-undo.bat。
  // - 它用 `dsh-undo-savepoint.lnk` 命名；本插件沿用 `DSH救援` 命名规则。
  // - 图标文件（findIconFile / findIconImage 那一族）一个字节都不动。
  // - 路径不是纯 ASCII 时，真正的路径写在旁边的 sidecar `.txt` 里，`.bat` 只写
  //   那个文件名：`.bat` 一个字没变、`.txt` 里的路径过期了，一样是坏的。所以
  //   两边一起比、一起重写。
  const existed = fs.existsSync(batPath);
  let existing = '';
  let readable = true;
  try {
    existing = existed ? fs.readFileSync(batPath, 'utf8') : '';
  } catch {
    // 读不回来（文件被占 / 不是文本）不是「跳过」的理由：重写它。
    readable = false;
  }
  const sameText = (text) => String(text).replace(/\r\n/g, '\n').replace(/\s+$/, '');
  const sidecarPaths = built.sidecars.map((sidecar) => path.join(desktop.dir, sidecar.name));
  const sidecarsCorrect = built.sidecars.every((sidecar, index) => {
    try {
      return sameText(fs.readFileSync(sidecarPaths[index], 'utf8')) === sameText(sidecar.content);
    } catch {
      return false;
    }
  });
  const alreadyCorrect = existed
    && readable
    && sameText(existing) === sameText(built.batContent)
    && sidecarsCorrect;
  // 是我们自己写的吗？标记行算；旧版本写的可能没有标记行，但只要还认得出是
  // 这个 WSL 救援入口（wsl.exe + 我们自己那几个 WSL_ 变量），也算 ours ——
  // 那种文件正是「过期」的那一种，要就地重写，不能在桌面上越攒越多指向旧位置
  // 的图标。用户自己写的同名 .bat（认不出是我们的）永远不覆盖。
  const ours = !readable
    || existing.includes(GENERATED_MARKER)
    || (existing.includes('wsl.exe') && /WSL_(PLUGIN_DIR|SERVER|NODE|PROFILE)=/.test(existing));

  // A file the user owns is never overwritten: a same-named file that this
  // installer did not write gets a free name next to it instead.
  let targetPath = batPath;
  let renamedFrom = '';
  let refreshed = false;
  if (existed && !alreadyCorrect) {
    if (ours) {
      // 内容过期了（发行版换了 / 路径换了）→ 就地重写同一个文件。
      refreshed = true;
    } else {
      targetPath = findFreeDesktopEntryPath(desktop.dir, baseName, '.bat');
      renamedFrom = batPath;
    }
  }

  // The one thing this whole scheme exists to prevent.
  if (!isPureAscii(built.batContent)) {
    return { ...base, error: '生成的 .bat 里有非 ASCII 字符，绝不能写进 .bat' };
  }

  if (!alreadyCorrect) {
    try {
      fs.writeFileSync(targetPath, built.batContent, { encoding: 'utf8' });
      for (const sidecar of built.sidecars) {
        fs.writeFileSync(path.join(desktop.dir, sidecar.name), sidecar.content, { encoding: 'utf8' });
      }
    } catch (error) {
      if (targetPath !== batPath) {
        return { ...base, error: `写不了 ${targetPath}（${errorText(error)}）` };
      }
      // 就地重写也失败 → 才改名另建兜底（否则桌面上会越攒越多指向旧位置的图标）。
      const free = findFreeDesktopEntryPath(desktop.dir, baseName, '.bat');
      try {
        fs.writeFileSync(free, built.batContent, { encoding: 'utf8' });
        for (const sidecar of built.sidecars) {
          fs.writeFileSync(path.join(desktop.dir, sidecar.name), sidecar.content, { encoding: 'utf8' });
        }
      } catch (fallbackError) {
        return {
          ...base,
          error: `写不了 ${batPath}（${errorText(error)}）；`
            + `改名另建 ${free} 也失败了（${errorText(fallbackError)}）`,
        };
      }
      targetPath = free;
      renamedFrom = batPath;
      refreshed = false;
    }
  }

  return {
    ...base,
    ok: true,
    path: targetPath,
    target: targetPath,
    created: !existed || renamedFrom !== '',
    refreshed,
    // 已经存在，而且内容就是这次该写的内容 → 一个字节都没动（跟 Windows 和
    // POSIX 那两条分支同一个口径：skipped）。
    alreadyCorrect,
    skipped: alreadyCorrect,
    // 内容过期 → 就地重写了同一个文件（不是改名另建）。
    rewritten: refreshed,
    renamedFrom,
    sidecarPaths: built.sidecars.map((sidecar) => path.join(desktop.dir, sidecar.name)),
    warnings: readable
      ? base.warnings
      : [...base.warnings, '原来那个 .bat 读不出内容（可能不是文本文件），已经重新写好了。'],
  };
}

/**
 * Install the desktop shortcut.
 *
 * The rules it follows, in order:
 *
 * - Linux or macOS: their own icon (`.desktop` / `.command`), see THE POSIX
 *   DESKTOP.
 * - Not Windows: no file is created, and the answer carries a command the
 *   user can copy and run.
 * - Dry run: nothing is created; the answer says where the shortcut WOULD
 *   go and what it WOULD point at.
 * - A shortcut with the same name already exists and points at the same
 *   target: it is left alone (nothing is rewritten).
 * - A shortcut with the same name exists and points somewhere else, or
 *   cannot be read at all: the SAME file is rewritten, so the desktop does
 *   not collect one stale icon per install. Renaming it to `DSH救援 (2).lnk`
 *   is only the fallback for when the rewrite itself fails.
 *
 * @param {{
 *   platform?: string, desktopDir?: string, target?: string, dryRun?: boolean,
 *   name?: string, icon?: string|null, homeDir?: string, env?: object,
 *   profileDir?: string,
 *   exec?: Function, readRegistry?: Function, shell?: object,
 * }} [options]
 * @returns {Promise<{
 *   ok: boolean, path: string|null, platform: string, error: string|null,
 *   desktopDir?: string, desktopSource?: string, desktopReason?: string,
 *   desktopEncoding?: string|null, target?: string, icon?: string|null,
 *   dryRun?: boolean, skipped?: boolean, created?: boolean, renamedFrom?: string,
 *   existingTarget?: string, rewritten?: boolean, warnings?: string[],
 * }>}
 */
export async function installRescueShortcut(options = {}) {
  const platform = typeof options.platform === 'string' ? options.platform : process.platform;

  // THE WSL FORM. It is a Linux install, but the desktop it has to put an
  // icon on is the WINDOWS one, and the only way to start the server is
  // from the Windows side. See THE WSL DESKTOP.
  //
  // The detection is automatic ONLY when the caller did not fake the
  // platform: `--platform linux` means "show me what a plain Linux install
  // would do", so it must not suddenly answer "you are inside WSL".
  const wsl = options.wsl !== undefined
    ? Boolean(options.wsl)
    : (options.platform === undefined && platform === 'linux' && isWsl());

  if (wsl && platform === 'linux') {
    return installWslDesktopShortcut({ ...options, platform });
  }

  // Linux and macOS have their own kind of desktop icon, and their own
  // rules about where the desktop is. They do not go through the Windows
  // path at all.
  if (platform === 'linux' || platform === 'darwin') {
    return installPosixDesktopEntry({ ...options, platform });
  }

  const launcher = absolutePath(
    typeof options.target === 'string' && options.target !== '' ? options.target : LAUNCHER_FILE,
  );
  const baseName = typeof options.name === 'string' && options.name !== '' ? options.name : SHORTCUT_BASE_NAME;

  // WHICH PROFILE does this icon rescue? Never guessed: the explicit answer
  // wins, then the environment, then nothing - and nothing is said out loud.
  const binding = resolveProfileBinding({ profileDir: options.profileDir, env: options.env });
  const wrapper = binding.profileDir === ''
    ? null
    : buildProfileLauncher({
      profileDir: binding.profileDir,
      profileName: binding.profileName,
      launcherFile: launcher,
    });
  const bound = wrapper !== null && !wrapper.error;
  const target = bound ? wrapper.batPath : launcher;
  const profile = profileFields(binding, wrapper, bound);

  if (platform !== 'win32') {
    return {
      ok: false,
      path: null,
      platform,
      error: nonWindowsMessage(platform),
      target,
      ...profile,
      desktopDir: null,
      desktopSource: 'none',
      desktopReason: `当前系统是 ${platform}，没有桌面快捷方式`,
      desktopEncoding: null,
      icon: null,
    };
  }

  const desktop = await resolveDesktopDir({
    platform,
    desktopDir: options.desktopDir,
    homeDir: options.homeDir,
    env: options.env,
    exec: options.exec,
    readRegistry: options.readRegistry,
  });
  // THE ICON GOES TO A SHORT, STABLE PATH FIRST.
  //
  // Measured on this machine: a .lnk whose IconLocation points straight at
  // the repository (`<repo>\assets\icon.ico`) shows a BLANK SHEET; the very
  // same file, copied to `%LOCALAPPDATA%\dsh-autorestart\icon.ico`, shows the
  // DSH icon. So the copy is made FIRST and the shortcut points at the copy.
  const iconSource = options.icon !== undefined ? options.icon : findIconFile();
  const iconCopyPath = typeof options.iconCopyPath === 'string' && options.iconCopyPath !== ''
    ? options.iconCopyPath
    : resolveIconCopyPath({ platform, env: options.env, homeDir: options.homeDir });
  const iconCopy = options.dryRun === true
    ? { path: iconCopyPath, copied: false, existedBefore: fs.existsSync(iconCopyPath), error: null }
    : installIconCopy({
      source: typeof iconSource === 'string' ? iconSource : '',
      destination: iconCopyPath,
      platform,
    });
  // When the copy failed the shortcut still gets an icon - the one inside the
  // repository - but the user is told that it may show up blank.
  const icon = typeof iconSource === 'string' && iconSource !== ''
    ? (iconCopy.error === null ? iconCopy.path : iconSource)
    : '';
  const iconLocation = icon === '' ? '' : `${icon},0`;
  const shell = options.shell !== null && typeof options.shell === 'object'
    ? options.shell
    : windowsShell({ exec: options.exec });

  const base = {
    ok: false,
    path: null,
    platform,
    error: null,
    desktopDir: desktop.dir,
    desktopSource: desktop.source,
    desktopReason: desktop.reason,
    desktopEncoding: desktop.encoding,
    target,
    icon,
    iconSource: typeof iconSource === 'string' ? iconSource : '',
    iconCopyPath,
    iconCopyExists: fs.existsSync(iconCopyPath),
    iconLocation,
    ...profile,
    ...(iconCopy.error === null ? {} : {
      warnings: [
        `图标没能复制到 ${iconCopyPath}（${iconCopy.error}），快捷方式还是指向仓库里的 ${iconSource}，图标可能显示成白纸。`,
      ],
    }),
  };

  const shortcutPath = path.join(desktop.dir, `${baseName}.lnk`);

  if (bound && options.dryRun !== true) {
    try {
      writeProfileLauncher(wrapper);
    } catch (error) {
      return { ...base, error: `写不了包装脚本 ${wrapper.batPath}（${errorText(error)}）` };
    }
  }

  if (options.dryRun === true) {
    return { ...base, ok: true, path: shortcutPath, dryRun: true };
  }

  if (!fs.existsSync(desktop.dir)) {
    return { ...base, error: `桌面目录不存在：${desktop.dir}（来源：${desktop.reason}）` };
  }

  if (fs.existsSync(shortcutPath)) {
    // 「存在」不等于「正确」。
    //
    // 机制来源：dsh-undo-savepoint v0.5.3 lib/core.mjs:1635（其 W59 修复）
    //
    // 它的实测结论（这里直接引用，不重复实测）：旧口径「.lnk 存在就跳过」让指向
    // 旧安装位置的快捷方式一直没人发现 —— 图标还在，点下去却是坏的。现在读回
    // target 与当前安装位置比对：一致才跳过（用户自己改过的图标原样保留），
    // 不一致或目标失效就重写。
    //
    // 本插件的适配（口径不一样，不许照搬）：
    // - 它比对的是 `launch-undo.bat`；本插件比对的是自己的 `launch-rescue.bat`
    //   （绑了 profile 时是那个包装脚本）。
    // - 它用 `dsh-undo-savepoint.lnk` 命名；本插件沿用 `DSH救援.lnk` 命名规则。
    // - 图标文件（findIconFile / findIconImage 那一族）一个字节都不动。
    let existing = '';
    let readable = true;
    let readError = '';
    try {
      existing = await shell.readTarget(shortcutPath);
    } catch (error) {
      // 读不回来（文件损坏 / 不是合法的 .lnk）不是「跳过」的理由：重写它。
      readable = false;
      readError = errorText(error);
    }
    // THE ICON COUNTS AS WELL.
    //
    // The old code compared the TARGET only. That is why a shortcut whose
    // IconLocation still pointed at the repository (a blank sheet on
    // Windows) was reported as "there is already one, nothing to do" - and
    // re-running the installer could never fix the icon. The icon is read
    // back now, and it has to match as well.
    const existingIcon = await readShellIcon(shell, shortcutPath);
    const targetMatches = readable && samePath(existing, target);
    const iconMatches = !existingIcon.capable
      // The shell cannot report the icon at all (a test double without the
      // capability): fall back to the old behaviour - the target decides.
      ? true
      : existingIcon.readable
        ? sameIconLocation(existingIcon.value, iconLocation)
        // It could be read but the read failed: do NOT trust it. Rewrite.
        : false;

    if (targetMatches && iconMatches) {
      // 已存在且正确：一个字节都不动。
      return {
        ...base,
        ok: true,
        path: shortcutPath,
        skipped: true,
        existingTarget: existing,
        existingIcon: existingIcon.value,
      };
    }
    // 不一致，或者读不回来 → 重写同一个文件。
    // 改名另建（`DSH救援 (2).lnk`）只在重写也失败时兜底：否则桌面上会越攒越多
    // 指向旧安装位置的图标，每一个都像还能用。
    try {
      await shell.create({
        path: shortcutPath,
        target,
        icon,
        description: SHORTCUT_DESCRIPTION,
      });
    } catch (error) {
      const free = findFreeShortcutPath(desktop.dir, baseName);
      try {
        await shell.create({
          path: free,
          target,
          icon,
          description: SHORTCUT_DESCRIPTION,
        });
      } catch (fallbackError) {
        return {
          ...base,
          error: `写不了快捷方式 ${shortcutPath}（${errorText(error)}）；`
            + `改名另建 ${free} 也失败了（${errorText(fallbackError)}）`,
        };
      }
      return {
        ...base,
        ok: true,
        path: free,
        renamedFrom: shortcutPath,
        existingTarget: existing,
        existingIcon: existingIcon.value,
        iconRewritten: !iconMatches,
        targetRewritten: !targetMatches,
      };
    }
    return {
      ...base,
      ok: true,
      path: shortcutPath,
      rewritten: true,
      existingTarget: existing,
      existingIcon: existingIcon.value,
      iconRewritten: !iconMatches,
      targetRewritten: !targetMatches,
      warnings: [
        ...(base.warnings ?? []),
        ...(readable ? [] : [`原来那个快捷方式读不出指向哪个文件（${readError}），已经重新写好了。`]),
      ],
    };
  }

  await shell.create({
    path: shortcutPath,
    target,
    icon,
    description: SHORTCUT_DESCRIPTION,
  });
  return { ...base, ok: true, path: shortcutPath, created: true };
}

/**
 * The command line.
 *
 * @param {string[]} [argv]
 * @returns {{ dryRun: boolean, desktopDir: string, target: string, profileDir: string, help: boolean }}
 */
export function parseArgs(argv = []) {
  const out = {
    dryRun: false, desktopDir: '', target: '', profileDir: '', distro: '', platform: '', help: false,
  };
  const list = Array.isArray(argv) ? argv.map((value) => String(value ?? '')) : [];
  for (let index = 0; index < list.length; index += 1) {
    const arg = list[index];
    if (arg === '--dry-run') { out.dryRun = true; continue; }
    if (arg === '--help' || arg === '-h') { out.help = true; continue; }
    if (arg === '--desktop-dir') { out.desktopDir = list[index + 1] ?? ''; index += 1; continue; }
    if (arg.startsWith('--desktop-dir=')) { out.desktopDir = arg.slice('--desktop-dir='.length); continue; }
    if (arg === '--target') { out.target = list[index + 1] ?? ''; index += 1; continue; }
    if (arg.startsWith('--target=')) { out.target = arg.slice('--target='.length); continue; }
    if (arg === '--profile-dir') { out.profileDir = list[index + 1] ?? ''; index += 1; continue; }
    if (arg.startsWith('--profile-dir=')) { out.profileDir = arg.slice('--profile-dir='.length); continue; }
    // THE WSL DISTRO. Inside WSL the name comes from WSL_DISTRO_NAME; this
    // flag is the way out when that variable is empty (or when the icon has
    // to point at another distro than the one it was installed in).
    if (arg === '--distro') { out.distro = list[index + 1] ?? ''; index += 1; continue; }
    if (arg.startsWith('--distro=')) { out.distro = arg.slice('--distro='.length); continue; }
    // THE PLATFORM OVERRIDE. Without it, every branch below falls back to
    // process.platform and there is no way to see, from this machine, what the
    // Linux and macOS paths would actually do. That is not a testing nicety:
    // the first version of this flag was missing, and a dry run on all three
    // platforms printed the Windows answer three times.
    if (arg === '--platform') { out.platform = list[index + 1] ?? ''; index += 1; continue; }
    if (arg.startsWith('--platform=')) { out.platform = arg.slice('--platform='.length); continue; }
  }
  return out;
}

/** The help text. */
export function helpText() {
  return [
    '在桌面上放一个「DSH救援」图标，双击就能打开局外救援台。',
    '',
    '用法：node tools/rescue/install-shortcut.mjs [选项]',
    '',
    '  --dry-run            只打印「会建到哪个路径、指向哪个文件」，不创建任何文件',
    '  --desktop-dir <目录> 直接指定桌面目录（Windows 读注册表，Linux 读 XDG，macOS 用 ~/Desktop，',
    '                       WSL 用 Windows 桌面：在 /mnt/c/Users 下面找，找不到就如实报错）',
    '  --target <文件>      图标指向哪个文件（Windows 默认 launch-rescue.bat，Linux/macOS 默认 launch-rescue.sh）',
    '  --profile-dir <目录> 图标要救哪一份 profile（默认读 DSH_PROFILE_DIR / DSH_PROFILE）',
    '  --distro <名字>      WSL 形态：图标里 wsl.exe -d 用哪个发行版（默认读 WSL_DISTRO_NAME）',
    '  --platform <名字>    只在试运行里用：假装自己是 win32 / linux / darwin，看看那个平台会怎么做',
    '                       （这台机器上默认就是当前系统；改它只影响打印和建到哪个目录）',
    '  --help               显示这段说明',
  ].join('\n');
}

/**
 * Run it from the command line.
 *
 * @param {string[]} [argv]
 * @returns {Promise<number>} The exit code.
 */
export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.help) {
    console.log(helpText());
    return 0;
  }

  const result = await installRescueShortcut({
    dryRun: args.dryRun,
    desktopDir: args.desktopDir,
    target: args.target,
    profileDir: args.profileDir,
    distro: args.distro,
    // Only override when the caller actually named one; an empty string must
    // keep meaning "ask the running system".
    ...(args.platform === '' ? {} : { platform: args.platform }),
    env: process.env,
  });

  if (result.platform !== 'win32' && result.platform !== 'linux' && result.platform !== 'darwin') {
    console.log('当前系统不提供桌面快捷方式。');
    console.log('请在终端里直接运行下面这一条命令打开救援台：');
    console.log(`  ${copyableCommand()}`);
    if (!args.dryRun) console.log('（没有创建任何文件）');
    return args.dryRun ? 0 : 1;
  }

  if (args.dryRun) console.log('[试运行] 只打印计划，不会创建任何文件。');
  const pathLabel = result.platform === 'win32' ? '快捷方式路径' : '图标路径';
  if (result.path) {
    console.log(`${pathLabel}：${result.path}`);
  } else {
    console.log(`${pathLabel}：（没有创建）`);
  }
  console.log(`指向的文件：  ${result.target}`);
  if (result.wsl) {
    console.log('形态：        WSL（图标建在 Windows 桌面上，服务跑在 WSL 里）');
    console.log(`WSL 发行版：  ${result.distro || '（没有指定）'}`);
    console.log(`Windows 桌面：${result.desktopDir}`);
    console.log(`WSL 侧命令：  ${result.wslCommand}`);
  }
  if (result.profileDir !== '') {
    console.log(`绑定的 profile：${result.profileName}`);
    console.log(`profile 目录：  ${result.profileDir}`);
  } else {
    console.log(result.profileNote);
    console.log(`  （原因：${result.profileReason}）`);
  }
  if (result.platform === 'darwin') {
    console.log('图标：        （macOS 的 .command 用系统自带图标）');
  } else {
    console.log(`图标：        ${result.icon ?? '（包内没有图标文件，这个图标不写图标）'}`);
    if (result.iconCopyPath) {
      console.log(`图标来源：    ${result.iconSource || '（没有）'}`);
      console.log(result.iconCopyExists
        ? '              （这个图标副本已经在那儿了，会直接用它）'
        : '              （这个图标副本现在还不存在，正式跑的时候会自动创建）');
    }
  }
  console.log(`桌面来源：    ${result.desktopReason}`);
  for (const warning of result.warnings ?? []) {
    console.log(`提醒：${warning}`);
  }
  if (result.skipped) {
    console.log('桌面上已经有正确的快捷方式（目标对、图标也对），没有改动它。');
  } else if (result.renamedFrom) {
    console.log(`桌面上已有一个指向别处的同名快捷方式，没有覆盖它；新的建在：${result.path}`);
  } else if (result.rewritten) {
    if (result.iconRewritten && !result.targetRewritten) {
      console.log('桌面上已有一个同名快捷方式，图标不对，已经把它重写成当前的位置（指向的文件没变）。');
    } else {
      console.log('桌面上已有一个同名但指向不对的快捷方式，已经把它改写成指向当前的位置。');
    }
  } else if (result.refreshed) {
    console.log('已经更新了上一次建的那个图标。');
  } else if (result.created) {
    console.log('已创建。');
  }
  if (!result.ok && result.error) console.log(`没有做成：${result.error}`);
  if (args.dryRun) return 0;
  return result.ok ? 0 : 1;
}

/** A one-line description of a thrown thing. */
function errorText(error) {
  if (error === null || error === undefined) return '未知原因';
  if (typeof error === 'string') return error;
  const message = typeof error.message === 'string' ? error.message : String(error);
  return message === '' ? '未知原因' : message;
}

/** True when this file was started as a program (not imported). */
const startedDirectly = (() => {
  const entry = process.argv[1];
  if (typeof entry !== 'string' || entry === '') return false;
  try {
    return path.resolve(entry) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
})();

if (startedDirectly) {
  main().then(
    (code) => { process.exitCode = code; },
    (error) => {
      console.error(`安装桌面快捷方式时出错：${errorText(error)}`);
      process.exitCode = 1;
    },
  );
}
