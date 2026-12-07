# 2026-12-07 · 仓库写入守卫与打包排除（1.2.0 收尾）

这一份记录覆盖 1.2.0 里**最后两处修改**的验证：测试不再往真实仓库写救援包装脚本；
带本机真实路径的包装脚本不再进版本库、也不再进发布包。

## 日期

2026-12-07

## 版本

1.2.0（**未发布**）。源码 commit：`9d31c47`（`fix: 测试不再往仓库写救援包装脚本，并堵住本机路径外泄的三条路`）。

## 环境

- 宿主：**Windows 桌面版 DSH**（不是托管 web）。
- 插件加载方式：`link:` 源码，装在 `~/.dsh/profiles/desktop`（软链指向本仓）。
- Node：随附运行时（`scripts/run-tests.ps1` 里写的那一个）。
- **没有**在 WSL、真实 Linux、macOS 上跑过这一份记录里的任何一条。

## 测什么

| # | 判据 | 怎么算对 |
|---|---|---|
| 1 | 跑完全量测试，仓库不被写脏 | `git status --porcelain` 与跑前**逐字相同**；`tools/rescue/` 不多出任何文件 |
| 2 | 守卫真能拦住「指向临时目录的包装脚本」 | 文件还在时跑守卫 → **红**，并点名文件与行号；删掉后 → **绿** |
| 3 | 带本机路径的包装脚本不再外泄 | 版本库清单里没有它；**打包清单里也没有它**；磁盘上那份内容一字未变 |
| 4 | 没把别的东西弄坏 | 全量测试 `fail 0`；忽略规则不误伤真启动器、救援页、安装器 |

## 怎么跑的

```bash
# 全量测试（仓库根目录）
node --test test/

# 仓库状态与救援目录
git status --porcelain
ls -l --time-style=full-iso tools/rescue/

# 只跑守卫
node --test test/repo-write-guard.test.mjs

# 打包清单（只列清单，不产生文件）
npm pack --dry-run

# 忽略规则是否命中（--no-index 绕开「已跟踪文件不参与忽略判定」）
git check-ignore -v --no-index tools/rescue/launch-rescue-desktop.bat
git check-ignore -v --no-index tools/rescue/launch-rescue.bat
```

## 原始读数

**1. 全量测试**

```
ℹ tests 1576
ℹ pass 1576
ℹ fail 0
ℹ skipped 0
```

（基线是 `1573 / 1573 / 0`；多出的 2 条是本轮新增的守卫用例。）

**2. 跑完仓库状态** —— 与跑前逐字相同；`tools/rescue/` 跑完仍是 7 个文件，大小与修改时间全部不变。

**3. 守卫先红后绿**

文件还在时：

```
✖ the repository has NO rescue wrapper pointing at a temporary directory (2.4747ms)
✔ the guard really catches a planted temporary wrapper (it is not a decoration) (1.8355ms)
ℹ tests 2   ℹ pass 1   ℹ fail 1
```

失败信息点名了文件、行号与命中的特征：

```
AssertionError: 仓库里出现了指向临时目录的救援台包装脚本。…
  tools/rescue/launch-rescue-profile.bat:17  命中「os.tmpdir() = C:\Users\Administrator\AppData\Local\Temp」
  「AppData\Local\Temp」「\Temp\」「dsh-ar-market-iso-」
  → call "%~dp0launch-rescue.bat" --profile-dir "C:\Users\Administrator\AppData\Local\Temp\dsh-ar-market-iso-utlP8P\profile"
```

删掉那个测试产物后：

```
✔ the repository has NO rescue wrapper pointing at a temporary directory (1.3364ms)
✔ the guard really catches a planted temporary wrapper (it is not a decoration) (1.9449ms)
ℹ tests 2   ℹ pass 2   ℹ fail 0
```

**4. 版本库清单**（已无那个包装脚本）

```
tools/rescue/index.html
tools/rescue/install-shortcut.mjs
tools/rescue/launch-rescue.bat
tools/rescue/launch-rescue.desktop
tools/rescue/launch-rescue.sh
tools/rescue/rescue-server.mjs
```

**5. 磁盘上那份还在、内容没变**

```
6565bb1a3c3f46c3b07bf0e8c0aa902e  tools/rescue/launch-rescue-desktop.bat
```

**6. 忽略规则**

```
$ git check-ignore -v tools/rescue/launch-rescue-desktop.bat
.gitignore:10:tools/rescue/launch-rescue-*.bat	tools/rescue/launch-rescue-desktop.bat
exit=0

$ git check-ignore -v tools/rescue/launch-rescue.bat
（无输出）
exit=1
```

`launch-rescue.sh`、`launch-rescue.desktop`、`index.html`、`rescue-server.mjs`、`install-shortcut.mjs` 同样 `exit=1`（不命中）。

**7. 打包清单**（排除前 → 排除后）

```
npm notice total files: 69        # 排除前，那个包装脚本仍在清单里
npm notice total files: 68        # 排除后
```

排除后 `tools/rescue/` 打进包的是：`index.html`、`install-shortcut.mjs`、`launch-rescue.bat`、
`launch-rescue.desktop`、`launch-rescue.sh`、`rescue-server.mjs` —— 真启动器与救援页都在。

**8. 改动范围（代码图谱严格校验）**

```
verdict: ok    unexpected_count: 0    changes_total: 156    freshness: fresh
```

## 结论

**过了。** 四条判据全部满足；两张施工单各由一名**独立只读验收员**逐条复核，全部通过，
其中验收员另外独立复现了「种入坏包装脚本 → 守卫变红」。

## 证据文件

- 守卫本身在版本库里：`test/repo-write-guard.test.mjs`（含阳性对照用例）。
- 本记录里的命令输出**未入库**（会话内产生，未另存文件）；重跑上面「怎么跑的」几条即可复现。

## 限制

- **只在 Windows 本机跑过**；WSL、真实 Linux、macOS 一律未验。
- 守卫只扫 `tools/rescue/` **顶层**，不递归子目录；符号链接会被跳过。目前该目录下没有子目录。
- **已知但本轮未处理**：仓库里 `tools/rescue/launch-rescue.sh` 在版本库中是 `100644`（不可执行），
  打包后的权限位实测为 `-rw-r--r--`；而 Linux 桌面图标的 `Exec=` 行**直接指向这个脚本**，
  安装器只给「桌面图标文件」加可执行位，没有给脚本本身加。
  **因此 Linux 用户双击救援按钮可能没有反应 —— 这一条没有在真实 Linux 上验证过。**
  macOS 不受此影响（它把脚本复制一份到桌面再赋权）。

---

## 补记：Linux 上 5 条红的修复（2026-12-07，commit `7a600c5`）

### 日期

2026-12-07

### 版本

1.2.0（**未发布**）。源码 commit：`7a600c5`。

### 环境

- Windows 桌面版 DSH（`link:` 装），Node v24.22.1。
- **Linux：WSL Ubuntu-22.04，Node v24.15.0**，在**全新的 `git clone` 检出**上跑（不是 `/mnt/c` 挂载）。
- CI 侧的环境是 GitHub Actions 的 `ubuntu-latest` + Node 24；本轮用 WSL 预演同一条命令 `node --test test/`。

### 测什么

| # | 判据 | 怎么算对 |
|---|---|---|
| 1 | 回归点定位 | 二分到具体 commit：上一个 commit 在 Linux 上全绿、下一个 commit 变红 |
| 2 | 修复后 Linux 全绿 | Linux 真检出 `fail 0` |
| 3 | Windows 不退步 | 本机 `fail 0`，且绝对路径那一路仍读盘 |
| 4 | 新用例真能拦住 | 拿掉守卫（变异）→ 新用例变红 |

### 怎么跑的

```bash
# Linux 侧：全新克隆后跑全量
node --test test/

# 二分：逐个 commit 检出后单跑受影响的两个文件
git checkout <commit>
node --test test/apply.test.mjs

# 变异验证：在 Linux 侧的临时克隆里删掉守卫那一行，单跑
node --test test/package-name-match.test.mjs
```

### 原始读数

**二分（Linux，`test/apply.test.mjs`）**

```
87fb04f  tests 17 / pass 17 / fail 0     # 合并自动路由
a67f972  tests 17 / pass 14 / fail 3     # 按磁盘包名认插件  ← 回归点
d3e9adf  tests 17 / pass 14 / fail 3     # 之后没有再加重
```

**Linux 全量**

```
修前（d3e9adf）: tests 1571 / pass 1557 / fail 5 / skipped 9
修后（7a600c5）: tests 1572 / pass 1563 / fail 0 / skipped 9
```

（1571 → 1572 是新增的那 1 条；1557 → 1563 是 5 条转绿 + 1 条新用例。）

**Windows 本机全量**

```
tests 1576 / pass 1576 / fail 0 / skipped 0
```

**变异验证（Linux 临时克隆，删掉守卫那一行）**

```
tests 14 / pass 13 / fail 1
✖ a file path that is not absolute on this platform never names the package that runs the suite
  AssertionError: the host word is the answer
  + actual   'the-suite-itself'
  - expected 'dsh-alpha'
```

**根因（实测）**：Windows 风格的 `C:/plugins/dsh-alpha/index.js`，按两种路径规则往上找的落点不同：

```
Windows 规则: C:/plugins/dsh-alpha → C:/plugins → C:/   最后读 C:\package.json（不存在）
Linux 规则  : C:/plugins/dsh-alpha → C:/plugins → C: → .  最后读 package.json（当前目录）
```

`path.isAbsolute()` 对这条路径：Linux = `false`，Windows = `true`。

### 结论

**过了。** 四条判据全部满足；独立只读验收员 8 条逐条核对全部通过，
并额外做了基线对照（独立复现「Linux 上 5 条红」）。

### 证据文件

- 守卫在版本库里：`lib/apply.js` 的 `packageNameOfFile` 开头 `if (!path.isAbsolute(file)) return ''`。
- 回归用例在版本库里：`test/package-name-match.test.mjs`。
- 本记录里的命令输出**未入库**（会话内产生）；重跑上面「怎么跑的」几条即可复现。

### 限制

- **没有在真实 Linux 宿主上验证过**「宿主会不会给出那种非本系统绝对路径的形状」—— 只验证了机制上这条路存在、现已堵上。
- Linux 侧是在 WSL（Ubuntu-22.04）里跑的；CI 的 `ubuntu-latest` 镜像与 WSL 不完全相同，**CI 本身要等推远端之后才算真正验过**。
- 变异验证是在**临时克隆**里做的，真实仓库没有被改动。
