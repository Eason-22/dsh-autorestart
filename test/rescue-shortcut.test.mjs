/**
 * dsh-autorestart - 桌面救援快捷方式安装器的测试。
 *
 * WHAT THIS FILE PROVES:
 *
 *   1. 试运行（dry-run）只报计划：报出「会建到哪个路径、指向哪个文件」，
 *      一个字节都不写。
 *   2. 桌面上已有同名、且指向同一个目标的快捷方式 → 不重写（skipped）。
 *   3. 桌面上已有同名、但指向别处的快捷方式 → 不覆盖它，改名另建。
 *   4. 没有桌面图标的平台 → 不建图标，把一条可复制的命令交给用户。
 *      （这条用例原来用的是 'linux'。Linux 现在有自己的桌面图标了，所以
 *      它换成了 'freebsd'——要证明的事情一个字都没变。）
 *   5. `reg.exe` 打印的 GBK 字节解码出来是「桌面」，不是乱码——按 UTF-8 解
 *      码会得到 `G:\����`，于是路径被误判成「桌面不存在」。
 *   6. REG_EXPAND_SZ 里的 `%USERPROFILE%` 会被展开成一个真的路径。
 *   7. 读不到注册表时退回 `<home>/Desktop`，并且说清退回了哪条路、为什么。
 *   8. Windows 上真的能建出 `.lnk`，并且真的不覆盖用户已有的文件。
 *   9. 图标自动绑到「装它的那一份 profile」：包装脚本里确实带着那个路径，
 *      而且是以 `--profile-dir` 的形式传下去的。
 *  10. 说不清是哪一份时**不猜**：图标照样建，但会大声说「可能看错」。
 *  11. profile 路径含中文时，生成的 `.bat` **仍然是纯 ASCII**（路径落到旁边
 *      的 UTF-8 `.txt` 里，`.bat` 用 `for /f` 读出来再传参）。
 *
 * WHERE THE FIXTURES GO:
 *
 * EVERY fixture goes into the system temp directory. The real desktop of the
 * machine running this test is NEVER written to: every case that creates a
 * file passes an explicit `desktopDir` that is a fresh
 * `fs.mkdtempSync(os.tmpdir())`, and the last case proves that the real
 * desktop directory is not among them.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import {
  buildCommandEntry,
  buildDesktopEntry,
  buildProfileLauncher,
  buildWslRescueBatch,
  decodeRegistryBytes,
  expandXdgHome,
  installRescueShortcut,
  isWsl,
  parseArgs,
  POSIX_LAUNCHER_FILE,
  readWindowsShortcutTarget,
  resolveDesktopDir,
  resolveLinuxDesktopDir,
  resolveMacDesktopDir,
  resolveWslWindowsDesktopDir,
  samePath,
  SHORTCUT_BASE_NAME,
  writeProfileLauncher,
} from '../tools/rescue/install-shortcut.mjs';

/** Every temp directory this file creates, so the cleanup can remove them. */
const temporaries = [];

/** Every directory this file ever passed as a desktop directory. */
const usedDesktops = [];

/**
 * A fresh temp directory, used as the "desktop" in a test.
 *
 * @param {string} label
 * @returns {string}
 */
function tempDesktop(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-shortcut-${label}-`));
  temporaries.push(dir);
  usedDesktops.push(dir);
  return dir;
}

/**
 * A fresh temp directory for the launcher and the wrapper beside it.
 *
 * The wrapper is written NEXT TO the launcher, so the launcher has to live in
 * a temp directory too - never in the repository, never on the real desktop.
 *
 * @param {string} label
 * @returns {string}
 */
function tempWorkspace(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-shortcut-${label}-`));
  temporaries.push(dir);
  return dir;
}

/**
 * A shell that pretends to be Windows, so the decision logic can be tested
 * on any platform.
 *
 * @param {{ target: string, create?: (descriptor: object) => void }} options
 * @returns {{ readTarget: (p: string) => Promise<string>, create: (d: object) => Promise<string>, created: object[] }}
 */
function fakeShell(options) {
  const created = [];
  return {
    created,
    async readTarget() {
      return options.target;
    },
    async create(descriptor) {
      created.push(descriptor);
      if (typeof options.create === 'function') options.create(descriptor);
      else fs.writeFileSync(descriptor.path, 'FAKE-SHORTCUT');
      return descriptor.path;
    },
  };
}

after(() => {
  for (const dir of temporaries) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* a leftover temp directory is not worth failing the run over */
    }
  }
});

test('试运行只报计划：路径和目标都对，一个字节都不写', async () => {
  const desktop = tempDesktop('dry-run');
  const target = path.join(desktop, 'launch-rescue.bat');
  fs.writeFileSync(target, '@echo off\r\n');
  const shell = fakeShell({ target });

  const result = await installRescueShortcut({
    platform: 'win32',
    desktopDir: desktop,
    target,
    dryRun: true,
    shell,
  });

  assert.equal(result.ok, true);
  assert.equal(result.platform, 'win32');
  assert.equal(result.path, path.join(desktop, `${SHORTCUT_BASE_NAME}.lnk`));
  assert.equal(result.target, target);
  assert.equal(result.dryRun, true);
  assert.equal(shell.created.length, 0, '试运行不许创建任何文件');
  assert.deepEqual(fs.readdirSync(desktop).sort(), ['launch-rescue.bat']);
});

test('同名且指向同一个目标 → 不重写', async () => {
  const desktop = tempDesktop('same-target');
  const shortcut = path.join(desktop, `${SHORTCUT_BASE_NAME}.lnk`);
  const target = path.join(desktop, 'launch-rescue.bat');
  fs.writeFileSync(shortcut, 'THE-SHORTCUT-THAT-WAS-ALREADY-THERE');
  const shell = fakeShell({ target });

  const result = await installRescueShortcut({
    platform: 'win32',
    desktopDir: desktop,
    target,
    shell,
  });

  assert.equal(result.ok, true);
  assert.equal(result.skipped, true);
  assert.equal(result.path, shortcut);
  assert.equal(shell.created.length, 0, '指向同一个目标时不该重写');
  assert.equal(
    fs.readFileSync(shortcut, 'utf8'),
    'THE-SHORTCUT-THAT-WAS-ALREADY-THERE',
    '已有的快捷方式必须一个字节都不动',
  );
});

test('同名但指向别处 → 不覆盖它，改名另建', async () => {
  const desktop = tempDesktop('other-target');
  const shortcut = path.join(desktop, `${SHORTCUT_BASE_NAME}.lnk`);
  const target = path.join(desktop, 'launch-rescue.bat');
  const somewhereElse = path.join(desktop, 'something-else.bat');
  fs.writeFileSync(shortcut, 'THE-USERS-OWN-SHORTCUT');
  const shell = fakeShell({ target: somewhereElse });

  const result = await installRescueShortcut({
    platform: 'win32',
    desktopDir: desktop,
    target,
    shell,
  });

  assert.equal(result.ok, true);
  assert.equal(result.path, path.join(desktop, `${SHORTCUT_BASE_NAME} (2).lnk`));
  assert.equal(result.renamedFrom, shortcut);
  assert.equal(
    fs.readFileSync(shortcut, 'utf8'),
    'THE-USERS-OWN-SHORTCUT',
    '用户已有的文件绝不许被覆盖',
  );
  assert.equal(shell.created.length, 1);
  assert.equal(shell.created[0].path, path.join(desktop, `${SHORTCUT_BASE_NAME} (2).lnk`));
  assert.equal(shell.created[0].target, target);
});

// The platform here used to be 'linux', because Linux had no desktop icon
// at all. Linux DOES have one now (a .desktop file), so this case moved to
// a platform that still has none - what is being proven is unchanged: a
// system without a desktop icon gets no file, and a command it can copy.
test('没有桌面图标的平台 → 不建图标，给一条可复制的命令', async () => {
  const desktop = tempDesktop('not-windows');
  const shell = fakeShell({ target: '' });

  const result = await installRescueShortcut({
    platform: 'freebsd',
    desktopDir: desktop,
    shell,
  });

  assert.equal(result.ok, false);
  assert.equal(result.path, null);
  assert.equal(result.platform, 'freebsd');
  assert.ok(result.error, '必须有一句说明');
  assert.match(result.error, /node\s+.*rescue-server\.mjs/, '错误文案里要有一条能直接复制的命令');
  assert.equal(shell.created.length, 0);
  assert.deepEqual(fs.readdirSync(desktop), [], '别的平台上不许创建任何文件');
});

test('注册表的 GBK 字节解码成「桌面」，按 UTF-8 解就成乱码', () => {
  // These are the bytes `reg.exe` really printed on this machine for the
  // desktop path `G:\桌面` (console code page 936, not UTF-8).
  const raw = Buffer.from('473a5cd7c0c3e60d0a', 'hex');

  const decoded = decodeRegistryBytes(raw);
  assert.equal(decoded.encoding, 'gbk');
  assert.equal(decoded.text.trim(), 'G:\\桌面');

  const asUtf8 = new TextDecoder('utf-8').decode(raw);
  assert.notEqual(asUtf8.trim(), 'G:\\桌面', '按 UTF-8 解码会得到乱码，这正是那个坑');
  assert.ok(asUtf8.includes('�'));
});

test('REG_EXPAND_SZ 里的 %USERPROFILE% 会被展开成一个真的路径', async () => {
  const home = tempDesktop('expand');
  const realDesktop = path.join(home, 'Desktop');
  fs.mkdirSync(realDesktop);

  const result = await resolveDesktopDir({
    platform: 'win32',
    env: { USERPROFILE: home },
    readRegistry: async () => ({
      candidates: [
        { encoding: 'gbk', type: 'REG_EXPAND_SZ', value: '%USERPROFILE%\\Desktop' },
      ],
    }),
  });

  assert.equal(result.source, 'registry');
  assert.equal(result.dir, realDesktop);
  assert.ok(!result.dir.includes('%'), '变量必须被展开，不能留下字面量');
});

test('读不到注册表 → 退回 <home>/Desktop，并且说清为什么', async () => {
  const home = path.join(os.tmpdir(), 'dsh-shortcut-home');

  const result = await resolveDesktopDir({
    platform: 'win32',
    homeDir: home,
    readRegistry: async () => {
      throw new Error('reg.exe: 系统找不到指定的注册表项或值');
    },
  });

  assert.equal(result.source, 'fallback');
  assert.equal(result.dir, path.join(home, 'Desktop'));
  assert.ok(result.reason.includes('注册表'), '要说清退回到了哪条路');
  assert.ok(result.reason.includes('系统找不到指定的注册表项或值'), '要说清为什么');
});

test('不指定桌面目录时，桌面来源和原因都答得出来', async () => {
  const result = await installRescueShortcut({ platform: 'win32', dryRun: true });

  assert.equal(result.ok, true);
  assert.ok(result.path.endsWith(`${SHORTCUT_BASE_NAME}.lnk`));
  assert.ok(['registry', 'fallback'].includes(result.desktopSource));
  assert.ok(result.desktopReason.length > 0, '必须说清桌面是怎么找到的');
});

test(
  'Windows 上真的能建出 .lnk，而且真的不覆盖用户已有的文件',
  { skip: process.platform === 'win32' ? false : '这个用例要真的调 WScript.Shell，只能在 Windows 上跑' },
  async () => {
    const desktop = tempDesktop('real-lnk');
    const launcher = path.join(desktop, 'launch-rescue.bat');
    const other = path.join(desktop, 'other.bat');
    fs.writeFileSync(launcher, '@echo off\r\n');
    fs.writeFileSync(other, '@echo off\r\n');

    // 1) 桌面上还没有同名快捷方式 → 建一个真的 .lnk
    const created = await installRescueShortcut({
      platform: 'win32',
      desktopDir: desktop,
      target: launcher,
    });
    assert.equal(created.ok, true);
    assert.equal(created.path, path.join(desktop, `${SHORTCUT_BASE_NAME}.lnk`));
    assert.equal(fs.existsSync(created.path), true);
    assert.ok(
      samePath(await readWindowsShortcutTarget({ path: created.path }), launcher),
      '读回来的 TargetPath 必须就是那个 .bat',
    );

    // 2) 再跑一次 → 指向同一个目标，不重写（字节和修改时间都不变）
    await new Promise((resolve) => { setTimeout(resolve, 30); });
    const before = fs.readFileSync(created.path);
    const beforeStat = fs.statSync(created.path);
    const again = await installRescueShortcut({
      platform: 'win32',
      desktopDir: desktop,
      target: launcher,
    });
    assert.equal(again.ok, true);
    assert.equal(again.skipped, true);
    assert.deepEqual(fs.readFileSync(created.path), before);
    assert.equal(fs.statSync(created.path).mtimeMs, beforeStat.mtimeMs);

    // 3) 换个目标 → 原来的一个字节都不动，新的另建为 (2)
    const changed = await installRescueShortcut({
      platform: 'win32',
      desktopDir: desktop,
      target: other,
    });
    assert.equal(changed.ok, true);
    assert.equal(changed.path, path.join(desktop, `${SHORTCUT_BASE_NAME} (2).lnk`));
    assert.deepEqual(fs.readFileSync(created.path), before, '原来的快捷方式必须原封不动');
    assert.ok(
      samePath(await readWindowsShortcutTarget({ path: changed.path }), other),
      '新 shortcut 指向的是新的目标',
    );
  },
);

test('测试用的每个桌面目录都在临时目录里，绝不碰真桌面', async () => {
  const tempRoot = fs.realpathSync(os.tmpdir());
  for (const dir of usedDesktops) {
    assert.ok(
      dir.startsWith(tempRoot) || dir.startsWith(os.tmpdir()),
      `这个目录不在临时目录里：${dir}`,
    );
  }

  if (process.platform === 'win32') {
    const real = await resolveDesktopDir({ platform: 'win32' });
    assert.ok(
      !usedDesktops.includes(real.dir),
      `真桌面（${real.dir}）不许出现在测试用的目录里`,
    );
  }
});

test('带 --profile-dir：图标绑到这一份，包装脚本里确实带着那个路径', async () => {
  const desktop = tempDesktop('profile-bound');
  const workspace = tempWorkspace('profile-bound');
  const launcher = path.join(workspace, 'launch-rescue.bat');
  fs.writeFileSync(launcher, '@echo off\r\n');
  const profileDir = 'C:/Users/Administrator/.dsh/profiles/desktop';
  const shell = fakeShell({ target: '' });

  const result = await installRescueShortcut({
    platform: 'win32',
    desktopDir: desktop,
    target: launcher,
    profileDir,
    env: {},
    shell,
  });

  assert.equal(result.ok, true);
  assert.equal(result.profileDir, profileDir);
  assert.equal(result.profileName, 'desktop');
  assert.equal(result.profileNote, '', '绑上了就不该有「可能看错」的提示');
  assert.ok(
    result.wrapperPath.endsWith('launch-rescue-desktop.bat'),
    '包装脚本按 profile 命名：' + result.wrapperPath,
  );
  assert.equal(result.target, result.wrapperPath, '图标指向包装脚本，不直接指向 launcher');

  const bat = fs.readFileSync(result.wrapperPath, 'utf8');
  assert.ok(bat.includes(profileDir), '包装脚本里必须带着那个 profile 路径');
  assert.ok(bat.includes('--profile-dir'), '包装脚本必须把路径作为 --profile-dir 传下去');
  assert.equal(bat.match(/[^\x00-\x7F]/g), null, '包装脚本必须是纯 ASCII');
});

test('不传 --profile-dir：退化成默认，图标照样建得出来，而且说清楚没绑定', async () => {
  const desktop = tempDesktop('no-profile');
  const workspace = tempWorkspace('no-profile');
  const launcher = path.join(workspace, 'launch-rescue.bat');
  fs.writeFileSync(launcher, '@echo off\r\n');
  const shell = fakeShell({ target: '' });

  const result = await installRescueShortcut({
    platform: 'win32',
    desktopDir: desktop,
    target: launcher,
    env: {},
    shell,
  });

  assert.equal(result.ok, true);
  assert.equal(result.profileDir, '', '没绑定就不能报一个 profile');
  assert.ok(
    result.profileNote.includes('没能确定要救哪一份'),
    '必须说清楚没绑定：' + result.profileNote,
  );
  assert.equal(result.target, launcher, '没绑定时图标直接指向 launcher');
  assert.deepEqual(fs.readdirSync(workspace), ['launch-rescue.bat'], '没绑定时不该多写任何文件');
});

test('profile 路径含中文：生成的 .bat 仍然是纯 ASCII，路径落在旁边的 .txt 里', () => {
  const workspace = tempWorkspace('chinese-profile');
  const launcher = path.join(workspace, 'launch-rescue.bat');
  fs.writeFileSync(launcher, '@echo off\r\n');
  const profileDir = 'C:/Users/管理员/.dsh/profiles/网页版';

  const wrapper = buildProfileLauncher({ profileDir, launcherFile: launcher });
  assert.equal(wrapper.error, null);
  assert.equal(wrapper.mode, 'sidecar', '含中文的路径必须走 .txt 兜底');
  writeProfileLauncher(wrapper);

  const bat = fs.readFileSync(wrapper.batPath, 'utf8');
  assert.equal(
    bat.match(/[^\x00-\x7F]/g),
    null,
    '.bat 必须保持纯 ASCII：cmd.exe 按控制台代码页读批处理文件，中文会变成乱码甚至静默不出声',
  );
  assert.ok(!bat.includes(profileDir), '中文路径不许直接写进 .bat');
  assert.ok(bat.includes('for /f'), '.bat 必须用 for /f 读旁边的 .txt');
  assert.ok(bat.includes('--profile-dir'), '.bat 必须把路径作为 --profile-dir 传下去');

  const txt = fs.readFileSync(wrapper.txtPath, 'utf8');
  assert.ok(txt.includes(profileDir), '路径落在 UTF-8 的 .txt 里');
  assert.notEqual(txt.charCodeAt(0), 0xfeff, '.txt 不能有 BOM，否则 for /f 会把 BOM 读进路径里');
});

test('试运行带 --profile-dir：一个字节都不写（连包装脚本也不写）', async () => {
  const desktop = tempDesktop('profile-dry-run');
  const workspace = tempWorkspace('profile-dry-run');
  const launcher = path.join(workspace, 'launch-rescue.bat');
  fs.writeFileSync(launcher, '@echo off\r\n');
  const shell = fakeShell({ target: '' });

  const result = await installRescueShortcut({
    platform: 'win32',
    desktopDir: desktop,
    target: launcher,
    profileDir: 'C:/Users/Administrator/.dsh/profiles/desktop',
    env: {},
    dryRun: true,
    shell,
  });

  assert.equal(result.ok, true);
  assert.equal(result.profileDir, 'C:/Users/Administrator/.dsh/profiles/desktop');
  assert.deepEqual(fs.readdirSync(workspace), ['launch-rescue.bat'], '试运行不许写包装脚本');
  assert.deepEqual(fs.readdirSync(desktop), [], '试运行不许在桌面上写任何东西');
});

test('--profile-dir 的两种写法都认（空格和等号）', () => {
  assert.equal(
    parseArgs(['--profile-dir', 'C:/Users/Administrator/.dsh/profiles/desktop']).profileDir,
    'C:/Users/Administrator/.dsh/profiles/desktop',
  );
  assert.equal(
    parseArgs(['--profile-dir=C:/Users/Administrator/.dsh/profiles/web']).profileDir,
    'C:/Users/Administrator/.dsh/profiles/web',
  );
  assert.equal(parseArgs([]).profileDir, '', '不传就没有 profile');
});

test('环境变量 DSH_PROFILE_DIR 也能绑到那一份', async () => {
  const desktop = tempDesktop('profile-env');
  const workspace = tempWorkspace('profile-env');
  const launcher = path.join(workspace, 'launch-rescue.bat');
  fs.writeFileSync(launcher, '@echo off\r\n');
  const shell = fakeShell({ target: '' });

  const result = await installRescueShortcut({
    platform: 'win32',
    desktopDir: desktop,
    target: launcher,
    env: { DSH_PROFILE_DIR: 'C:/Users/Administrator/.dsh/profiles/web' },
    shell,
  });

  assert.equal(result.profileDir, 'C:/Users/Administrator/.dsh/profiles/web');
  assert.equal(result.profileName, 'web');
  assert.ok(result.wrapperPath.endsWith('launch-rescue-web.bat'), result.wrapperPath);
});

/* ------------------------------------------------------------------------- *
 * THE POSIX DESKTOP (Linux and macOS).
 *
 *  12. Linux 的桌面目录从 `~/.config/user-dirs.dirs` 里读，`$HOME` 被换成
 *      真的 home；文件里写的是绝对路径就原样用（WSL 的 /mnt/c/... 就是这样）。
 *  13. 没有 user-dirs.dirs → 退回 `~/Desktop`，并且说清退回到哪、为什么。
 *  14. 桌面目录根本不存在（WSL 就是这样）→ **如实报告没建成**，不假装成功。
 *  15. Linux 生成的 `.desktop` 是纯文本，`Exec=` 是启动脚本的绝对路径。
 *  16. `gio` 不存在 → 照样装成功，只多一条提醒（图标还在桌面上）。
 *  17. macOS 生成 `.command`，可执行位被设上，里面是启动脚本的副本。
 *  18. 桌面上用户自己的同名文件不被覆盖（Linux / macOS 一样）。
 *  19. 图标绑到指定的那一份 profile（Linux 的 `Exec=` 里带着 --profile-dir）。
 *  20. 试运行一个字节都不写（Linux）。
 *
 * EVERY fixture still goes into the system temp directory. The real desktop
 * of the machine running this test is NEVER written to.
 * ------------------------------------------------------------------------- */

/** A POSIX-looking absolute path, the way a real Linux install looks. */
const POSIX_LAUNCHER = '/opt/dsh-autorestart/tools/rescue/launch-rescue.sh';

/**
 * A home directory that has a fake `~/.config/user-dirs.dirs` in it.
 *
 * @param {string} label
 * @param {string} desktopValue The raw value of XDG_DESKTOP_DIR.
 * @returns {string} The home directory.
 */
function linuxHomeWithUserDirs(label, desktopValue) {
  const home = tempWorkspace(label);
  const configDir = path.join(home, '.config');
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(
    path.join(configDir, 'user-dirs.dirs'),
    [
      '# This file is written by xdg-user-dirs-update',
      `XDG_DESKTOP_DIR=${desktopValue}`,
      'XDG_DOWNLOAD_DIR="$HOME/Downloads"',
      '',
    ].join('\n'),
    'utf8',
  );
  return home;
}

/**
 * An `exec` that pretends the command is not installed on this machine.
 *
 * @returns {(command: string, args: string[]) => Promise<never>}
 */
function missingCommand() {
  return async (command) => {
    const error = new Error(`spawn ${command} ENOENT`);
    error.code = 'ENOENT';
    throw error;
  };
}

test('linux：桌面目录从 user-dirs.dirs 里读，$HOME 被换成真的 home', async () => {
  const home = linuxHomeWithUserDirs('xdg', '"$HOME/桌面"');

  const result = await resolveLinuxDesktopDir({ homeDir: home });

  assert.equal(result.source, 'xdg');
  assert.equal(result.dir, path.join(home, '桌面'));
  assert.ok(result.reason.includes('user-dirs.dirs'), '要说清是从哪儿读到的');
  assert.ok(result.reason.includes('XDG_DESKTOP_DIR'), '要说清读的是哪一项');
});

test('linux：user-dirs.dirs 里写的是绝对路径就原样用（WSL 的 /mnt/c/... 就是这样）', async () => {
  const home = linuxHomeWithUserDirs('xdg-absolute', '"/mnt/c/Users/Administrator/Desktop"');

  const result = await resolveLinuxDesktopDir({ homeDir: home });

  assert.equal(result.source, 'xdg');
  assert.equal(result.dir, '/mnt/c/Users/Administrator/Desktop');
  assert.ok(!result.dir.includes('$HOME'), '不能把字面量 $HOME 留在路径里');
});

test('linux：没有 user-dirs.dirs → 退回 ~/Desktop，并且说清退回到哪、为什么', async () => {
  const home = tempWorkspace('no-user-dirs');

  const result = await resolveLinuxDesktopDir({ homeDir: home });

  assert.equal(result.source, 'fallback');
  assert.equal(result.dir, path.join(home, 'Desktop'));
  assert.ok(result.reason.includes('user-dirs.dirs'), '要说清退回到了哪条路');
  assert.ok(
    result.reason.includes(path.join(home, 'Desktop')),
    '要说清退回到的是哪个目录：' + result.reason,
  );
});

test('linux：桌面目录根本不存在 → 如实报告没建成，不假装成功（WSL 就是这样）', async () => {
  const home = tempWorkspace('wsl-no-desktop');
  // 这个 home 里既没有 .config/user-dirs.dirs，也没有 ~/Desktop。
  const result = await installRescueShortcut({
    platform: 'linux',
    homeDir: home,
    env: {},
    exec: missingCommand(),
  });

  assert.equal(result.ok, false, '桌面目录不存在时不能报成功');
  assert.equal(result.path, null);
  assert.ok(
    result.error.includes(path.join(home, 'Desktop')),
    '要说清试的是哪个目录：' + result.error,
  );
  assert.ok(result.error.includes('--desktop-dir'), '要说清怎么改：' + result.error);
  assert.ok(result.error.includes('图标没有创建'), '要说清它没有建：' + result.error);
});

test('linux：生成的 .desktop 是纯文本，Exec= 是启动脚本的绝对路径', async () => {
  const desktop = tempDesktop('linux-entry');

  const result = await installRescueShortcut({
    platform: 'linux',
    desktopDir: desktop,
    target: POSIX_LAUNCHER,
    env: {},
    exec: missingCommand(),
  });

  assert.equal(result.ok, true);
  const entry = path.join(desktop, `${SHORTCUT_BASE_NAME}.desktop`);
  assert.equal(result.path, entry);
  assert.equal(fs.existsSync(entry), true);

  const content = fs.readFileSync(entry, 'utf8');
  // The desktop entry spec allows comment lines BEFORE a group, but not
  // inside one - so the first meaningful line has to be the group header.
  const firstMeaningful = content
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line !== '' && !line.startsWith('#'));
  assert.equal(firstMeaningful, '[Desktop Entry]', '第一个有效行必须是 [Desktop Entry]');
  assert.ok(content.includes('Type=Application'), '必须是 Application 类型');
  const execLine = content.split('\n').find((line) => line.startsWith('Exec='));
  assert.ok(execLine, '必须有 Exec 行');
  assert.ok(execLine.includes(POSIX_LAUNCHER), `Exec= 必须指向启动脚本的绝对路径：${execLine}`);
  assert.ok(execLine.includes('"'), '路径必须被引号包起来，否则带空格的路径会散架');
});

test('linux：gio 不存在 → 照样装成功，只多一条提醒', async () => {
  const desktop = tempDesktop('linux-no-gio');
  const calls = [];

  const result = await installRescueShortcut({
    platform: 'linux',
    desktopDir: desktop,
    target: POSIX_LAUNCHER,
    env: {},
    exec: async (command, args) => {
      calls.push([command, ...(args ?? [])]);
      const error = new Error(`spawn ${command} ENOENT`);
      error.code = 'ENOENT';
      throw error;
    },
  });

  assert.equal(result.ok, true, 'gio 缺失不能把整个安装判成失败');
  assert.equal(result.warnings.length, 1, '只多一条提醒');
  assert.ok(result.warnings[0].includes('gio'), '提醒里要说清是 gio 的问题：' + result.warnings[0]);
  assert.ok(calls.some(([command]) => command === 'gio'), '确实试过 gio');
  assert.ok(
    calls.some(([, , , value]) => value === 'metadata::trusted'),
    'gio set 的参数必须是 metadata::trusted true',
  );
  assert.equal(
    fs.existsSync(path.join(desktop, `${SHORTCUT_BASE_NAME}.desktop`)),
    true,
    'gio 失败也不能把图标从桌面上撤掉',
  );
});

test('macOS：生成 .command，可执行位被设上，里面是启动脚本的副本', async () => {
  const desktop = tempDesktop('mac-command');

  const result = await installRescueShortcut({
    platform: 'darwin',
    desktopDir: desktop,
    env: {},
    exec: missingCommand(),
  });

  assert.equal(result.ok, true);
  const command = path.join(desktop, `${SHORTCUT_BASE_NAME}.command`);
  assert.equal(result.path, command);
  assert.equal(fs.existsSync(command), true);
  assert.equal(result.executable, true, '必须设置可执行位');

  const content = fs.readFileSync(command, 'utf8');
  assert.ok(content.startsWith('#!/bin/sh'), '必须还是一份 shell 脚本');
  assert.ok(content.includes('exec "$NODE" "$SERVER" "$@"'), '必须还是启动脚本的副本');
  assert.ok(content.includes('DSH_RESCUE_SERVER='), '桌面上那份要知道去哪儿找 rescue-server.mjs');

  if (process.platform !== 'win32') {
    assert.ok((fs.statSync(command).mode & 0o111) !== 0, '文件必须真的可执行');
  }
});

test('桌面上用户自己的同名文件不被覆盖（Linux）', async () => {
  const desktop = tempDesktop('linux-user-file');
  const entry = path.join(desktop, `${SHORTCUT_BASE_NAME}.desktop`);
  fs.writeFileSync(entry, 'THE-USERS-OWN-FILE', 'utf8');

  const result = await installRescueShortcut({
    platform: 'linux',
    desktopDir: desktop,
    target: POSIX_LAUNCHER,
    env: {},
    exec: missingCommand(),
  });

  assert.equal(result.ok, true);
  assert.equal(result.path, path.join(desktop, `${SHORTCUT_BASE_NAME} (2).desktop`));
  assert.equal(fs.readFileSync(entry, 'utf8'), 'THE-USERS-OWN-FILE', '用户已有的文件一个字节都不许动');
});

test('linux：图标绑到指定的那一份 profile（Exec= 里带着 --profile-dir）', async () => {
  const desktop = tempDesktop('linux-profile');

  const result = await installRescueShortcut({
    platform: 'linux',
    desktopDir: desktop,
    target: POSIX_LAUNCHER,
    profileDir: '/home/tester/.dsh/profiles/desktop',
    env: {},
    exec: missingCommand(),
  });

  assert.equal(result.ok, true);
  assert.equal(result.profileDir, '/home/tester/.dsh/profiles/desktop');
  const content = fs.readFileSync(result.path, 'utf8');
  assert.ok(content.includes('--profile-dir'), 'Exec= 里必须把 profile 传下去');
  assert.ok(
    content.includes('/home/tester/.dsh/profiles/desktop'),
    'Exec= 里必须带着那个 profile 路径',
  );
});

test('linux：试运行一个字节都不写', async () => {
  const desktop = tempDesktop('linux-dry-run');

  const result = await installRescueShortcut({
    platform: 'linux',
    desktopDir: desktop,
    target: POSIX_LAUNCHER,
    env: {},
    dryRun: true,
  });

  assert.equal(result.ok, true);
  assert.equal(result.dryRun, true);
  assert.equal(result.path, path.join(desktop, `${SHORTCUT_BASE_NAME}.desktop`));
  assert.deepEqual(fs.readdirSync(desktop), [], '试运行不许写任何东西');
});

test('$HOME 会被换成真的 home，绝对路径原样不动', () => {
  assert.equal(expandXdgHome('$HOME/Desktop', '/home/tester'), path.join('/home/tester', 'Desktop'));
  assert.equal(expandXdgHome('$HOME', '/home/tester'), '/home/tester');
  assert.equal(
    expandXdgHome('/mnt/c/Users/Administrator/Desktop', '/home/tester'),
    '/mnt/c/Users/Administrator/Desktop',
  );
});

test('macOS：桌面目录固定是 ~/Desktop', () => {
  const result = resolveMacDesktopDir({ homeDir: '/Users/tester' });

  assert.equal(result.dir, path.join('/Users/tester', 'Desktop'));
  assert.ok(result.reason.includes('Desktop'), '要说清桌面是怎么找到的');
});

test('.desktop 模板里的占位符会被换成真的路径，没有图标时那一行被去掉', () => {
  const withIcon = buildDesktopEntry({
    execPath: '/opt/dsh/launch-rescue.sh',
    profileDir: '/home/tester/.dsh/profiles/desktop',
    iconPath: '/opt/dsh/assets/icon.png',
  });
  assert.equal(withIcon.error, null);
  assert.ok(withIcon.content.includes('Exec="/opt/dsh/launch-rescue.sh" --profile-dir "/home/tester/.dsh/profiles/desktop"'));
  assert.ok(withIcon.content.includes('Icon=/opt/dsh/assets/icon.png'));

  const withoutIcon = buildDesktopEntry({
    execPath: '/opt/dsh/launch-rescue.sh',
    iconPath: '',
  });
  assert.equal(withoutIcon.error, null);
  assert.deepEqual(
    withoutIcon.content.split('\n').filter((line) => line.startsWith('Icon=')),
    [],
    '没有图标时不能留一条空的 Icon 行',
  );
  assert.ok(withoutIcon.content.includes('Exec="/opt/dsh/launch-rescue.sh"'));
});

test('模板注释里对占位符的说明不会被改写（只替换 Exec=/Icon= 两行）', () => {
  const built = buildDesktopEntry({
    execPath: '/opt/dsh/launch-rescue.sh',
    iconPath: '/opt/dsh/assets/icon.png',
  });

  assert.equal(built.error, null);
  const execLines = built.content.split('\n').filter((line) => line.startsWith('Exec='));
  assert.equal(execLines.length, 1, 'Exec= 行只能有一行');
  assert.equal(execLines[0], 'Exec="/opt/dsh/launch-rescue.sh"');
  assert.ok(
    built.content.includes('__DSH_RESCUE_EXEC__'),
    '模板注释里对占位符的说明必须原样保留，不能被改写',
  );
  assert.equal(
    built.content.split('/opt/dsh/launch-rescue.sh').length - 1,
    1,
    '真实路径只能出现在 Exec= 这一行里，不许被塞进注释',
  );
});

test('.command 是启动脚本的副本，服务路径和 profile 都被写进去', () => {
  const built = buildCommandEntry({
    sourceFile: POSIX_LAUNCHER_FILE,
    serverFile: '/opt/dsh/tools/rescue/rescue-server.mjs',
    profileDir: '/home/tester/.dsh/profiles/desktop',
  });

  assert.equal(built.error, null);
  assert.ok(built.content.startsWith('#!/bin/sh'));
  assert.ok(built.content.includes("DSH_RESCUE_SERVER='/opt/dsh/tools/rescue/rescue-server.mjs'"));
  assert.ok(built.content.includes("DSH_RESCUE_PROFILE_DIR='/home/tester/.dsh/profiles/desktop'"));
  assert.ok(built.content.includes('exec "$NODE" "$SERVER" "$@"'), '副本必须还是那份启动逻辑');
});

/* ------------------------------------------------------------------------- *
 * THE WSL FORM.
 *
 * WHAT THIS BLOCK PROVES:
 *
 *  21. isWsl() 对 Windows / 真 Linux / WSL 三种输入判定正确（环境变量和
 *      /proc/version 都是打桩的）。
 *  22. WSL 分支**不**走 POSIX 那一套：桌面上不会多出一个 .desktop。
 *  23. 生成的 .bat 是纯 ASCII（而且没有 BOM）。
 *  24. .bat 里同时有 wsl.exe、发行版名和 WSL 侧的服务路径。
 *  25. Windows 用户不止一个时**如实报错并列出候选**，不瞎选一个。
 *  26. 返回值里看得出「这是 WSL 形态、图标建在哪个 Windows 桌面、用的哪个
 *      发行版」。
 *  27. profile 路径含中文时 .bat 仍然纯 ASCII，路径落在旁边的 .txt 里。
 *  28. 试运行一个字节都不写。
 *
 * WHERE THE FIXTURES GO:
 *
 * EVERY fixture is a `fs.mkdtempSync(os.tmpdir())` tree that pretends to be
 * `C:\Users`. The REAL Windows desktop is never written to - not even the
 * one of the machine running this test.
 * ------------------------------------------------------------------------- */

/** The WSL-side paths a real install looks like. */
const WSL_PLUGIN_DIR = '/home/u/.dsh/plugins/dsh-autorestart';
const WSL_SERVER_FILE = '/home/u/.dsh/plugins/dsh-autorestart/tools/rescue/rescue-server.mjs';
const WSL_PROFILE_DIR = '/home/u/.dsh/profiles/web';
const WSL_NODE_PATH = '/usr/bin/node';

/**
 * A fake Windows tree: <tmp>/Users/<user>/<Desktop|桌面>/.
 *
 * @param {string} label
 * @param {[string, string][]} users One [user name, desktop folder name] per user.
 * @returns {{ root: string, usersRoot: string, desktops: string[] }}
 */
function fakeWindowsUsers(label, users) {
  const root = tempWorkspace(label);
  const usersRoot = path.join(root, 'Users');
  fs.mkdirSync(usersRoot, { recursive: true });
  const desktops = [];
  for (const [user, desktopName] of users) {
    const dir = path.join(usersRoot, user, desktopName);
    fs.mkdirSync(dir, { recursive: true });
    desktops.push(dir);
    // This IS the "desktop" of this test - it has to be in the list the
    // "never touch the real desktop" case checks.
    usedDesktops.push(dir);
  }
  return { root, usersRoot, desktops };
}

/**
 * The options every WSL install shares.
 *
 * @param {string} usersRoot
 * @param {object} [extra]
 * @returns {object}
 */
function wslOptions(usersRoot, extra = {}) {
  return {
    platform: 'linux',
    wsl: true,
    windowsUsersRoot: usersRoot,
    env: { WSL_DISTRO_NAME: 'Ubuntu-22.04' },
    distro: 'Ubuntu-22.04',
    pluginDir: WSL_PLUGIN_DIR,
    serverFile: WSL_SERVER_FILE,
    nodePath: WSL_NODE_PATH,
    profileDir: WSL_PROFILE_DIR,
    ...extra,
  };
}

test('isWsl()：Windows 上不是 WSL，真 Linux 也不是 WSL', () => {
  assert.equal(isWsl({ platform: 'win32', env: {} }), false, 'Windows 永远不是 WSL');
  assert.equal(
    isWsl({ platform: 'linux', env: {}, readFile: () => 'Linux version 5.15.0-generic' }),
    false,
    '没有 WSL 标记的真 Linux 不是 WSL',
  );
  if (process.platform === 'win32') {
    assert.equal(isWsl(), false, '这台机器上真跑一遍也必须是 false');
  }
});

test('isWsl()：WSL 的三个信号都能认出来', () => {
  assert.equal(
    isWsl({ platform: 'linux', env: { WSL_DISTRO_NAME: 'Ubuntu-22.04' } }),
    true,
    'WSL_DISTRO_NAME 就是 WSL',
  );
  assert.equal(
    isWsl({ platform: 'linux', env: { WSL_INTEROP: '/run/WSL/8_interop' } }),
    true,
    'WSL_INTEROP 就是 WSL',
  );
  assert.equal(
    isWsl({
      platform: 'linux',
      env: {},
      readFile: () => 'Linux version 5.15.146.1-microsoft-standard-WSL2 (root@build) #1 SMP',
    }),
    true,
    '/proc/version 里有 microsoft 就是 WSL',
  );
});

test('WSL 形态：走 WSL 分支，不走 POSIX 那一套（桌面上没有 .desktop）', async () => {
  const fake = fakeWindowsUsers('wsl-branch', [['Administrator', 'Desktop']]);

  const result = await installRescueShortcut(wslOptions(fake.usersRoot));

  assert.equal(result.ok, true, result.error ?? '');
  assert.equal(result.kind, 'wsl-desktop-batch');
  assert.equal(result.wsl, true);
  const files = fs.readdirSync(fake.desktops[0]);
  assert.equal(
    files.filter((name) => name.endsWith('.desktop')).length,
    0,
    'WSL 分支不许生成 .desktop：' + files.join(','),
  );
  assert.equal(
    files.filter((name) => name.endsWith('.bat')).length,
    1,
    '只应该有一个 .bat：' + files.join(','),
  );
});

test('WSL 形态：生成的 .bat 是纯 ASCII（而且没有 BOM）', async () => {
  const fake = fakeWindowsUsers('wsl-ascii', [['Administrator', 'Desktop']]);

  const result = await installRescueShortcut(wslOptions(fake.usersRoot));

  assert.equal(result.ok, true, result.error ?? '');
  const bat = fs.readFileSync(result.path, 'utf8');
  assert.equal(bat.match(/[^\x00-\x7F]/g), null, '.bat 里不能出现非 ASCII 字符');
  const bytes = fs.readFileSync(result.path);
  assert.notEqual(bytes[0], 0xef, '.bat 不能有 BOM');
  assert.notEqual(bytes[1], 0xbb, '.bat 不能有 BOM');
});

test('WSL 形态：.bat 里同时有 wsl.exe、发行版名和 WSL 侧的服务路径', async () => {
  const fake = fakeWindowsUsers('wsl-content', [['Administrator', 'Desktop']]);

  const result = await installRescueShortcut(wslOptions(fake.usersRoot));

  assert.equal(result.ok, true, result.error ?? '');
  const bat = fs.readFileSync(result.path, 'utf8');
  assert.ok(bat.includes('wsl.exe'), '.bat 必须靠 wsl.exe 回 WSL：' + bat);
  assert.ok(bat.includes('Ubuntu-22.04'), '.bat 必须带着发行版名：' + bat);
  assert.ok(
    bat.includes(WSL_SERVER_FILE),
    '.bat 必须带着 WSL 侧的服务路径：' + bat,
  );
  assert.ok(bat.includes('--profile-dir'), '.bat 必须把 profile 传下去：' + bat);
});

test('WSL 形态：Windows 用户不止一个 → 如实报错并列出候选，不瞎选', async () => {
  const fake = fakeWindowsUsers('wsl-multi', [['Administrator', 'Desktop'], ['bob', '桌面']]);

  const result = await installRescueShortcut(wslOptions(fake.usersRoot));

  assert.equal(result.ok, false, '用户不止一个时不能报成功');
  assert.equal(result.path, null);
  assert.ok(
    result.error.includes('Administrator'),
    '要把候选的用户都列出来：' + result.error,
  );
  assert.ok(result.error.includes('bob'), '要把候选的用户都列出来：' + result.error);
  assert.ok(result.error.includes('--desktop-dir'), '要说清怎么改：' + result.error);
  for (const dir of fake.desktops) {
    assert.deepEqual(fs.readdirSync(dir), [], '没有建成就一个文件都不许留');
  }
});

test('WSL 形态：返回值里看得出形态、图标建在哪、用的哪个发行版', async () => {
  const fake = fakeWindowsUsers('wsl-answer', [['Administrator', 'Desktop']]);

  const result = await installRescueShortcut(wslOptions(fake.usersRoot));

  assert.equal(result.wsl, true, '这是 WSL 形态');
  assert.equal(result.kind, 'wsl-desktop-batch');
  assert.equal(result.distro, 'Ubuntu-22.04', '用的是哪个发行版');
  assert.equal(result.desktopDir, fake.desktops[0], '图标建在哪个 Windows 桌面');
  assert.equal(result.windowsUser, 'Administrator', '用的是哪一个 Windows 用户');
  assert.equal(
    result.path,
    path.join(fake.desktops[0], `${SHORTCUT_BASE_NAME}.bat`),
    '图标文件就叫 DSH救援.bat',
  );
  assert.ok(result.wslCommand.includes(WSL_SERVER_FILE), '要看得见 WSL 侧跑的是哪条命令');
});

test('WSL 形态：profile 路径含中文 → .bat 仍然纯 ASCII，路径落在旁边的 .txt 里', async () => {
  const fake = fakeWindowsUsers('wsl-chinese', [['Administrator', '桌面']]);

  const result = await installRescueShortcut(wslOptions(fake.usersRoot, {
    profileDir: '/home/u/.dsh/profiles/网页版',
  }));

  assert.equal(result.ok, true, result.error ?? '');
  const bat = fs.readFileSync(result.path, 'utf8');
  assert.equal(bat.match(/[^\x00-\x7F]/g), null, '.bat 里不能出现非 ASCII 字符');
  assert.ok(bat.includes('for /f'), '要用 for /f 读旁边的 .txt：' + bat);
  assert.equal(result.sidecarPaths.length, 1, '中文路径要落到一个 .txt 里');
  const sidecar = fs.readFileSync(result.sidecarPaths[0], 'utf8');
  assert.ok(
    sidecar.includes('/home/u/.dsh/profiles/网页版'),
    '中文路径要落在 .txt 里：' + sidecar,
  );
  const bytes = fs.readFileSync(result.sidecarPaths[0]);
  assert.notEqual(bytes[0], 0xef, '.txt 不能有 BOM（for /f 会把它带进路径里）');
});

test('WSL 形态：试运行一个字节都不写', async () => {
  const fake = fakeWindowsUsers('wsl-dry-run', [['Administrator', 'Desktop']]);

  const result = await installRescueShortcut(wslOptions(fake.usersRoot, { dryRun: true }));

  assert.equal(result.ok, true, result.error ?? '');
  assert.equal(result.dryRun, true);
  assert.deepEqual(fs.readdirSync(fake.desktops[0]), [], '试运行不许写任何文件');
});

test('WSL 形态：Windows 桌面目录的找法（排除系统目录，中文桌面目录也认）', async () => {
  const fake = fakeWindowsUsers('wsl-desktop-dir', [['Administrator', '桌面']]);
  // These are the directories that live in every C:\Users - none of them is
  // a user, so none of them may be mistaken for one.
  for (const system of ['Public', 'Default', 'All Users', 'AppData', 'Default User']) {
    fs.mkdirSync(path.join(fake.usersRoot, system, 'Desktop'), { recursive: true });
  }

  const found = await resolveWslWindowsDesktopDir({ usersRoot: fake.usersRoot });

  assert.equal(found.error, null, found.error ?? '');
  assert.equal(found.user, 'Administrator', '只有一个真用户时用它');
  assert.equal(found.dir, fake.desktops[0], '桌面目录要认得中文那个');
  assert.ok(found.reason.includes('Administrator'), '要说清是哪一个用户的桌面');
});
