# 1.2.8 宿主版本范围改为只保留下限 + 0.4.0-rc.1 实测（2026-12-27）

## 日期

2026-12-27（Asia/Shanghai）

## 版本与被测源码

- 版本：**1.2.8**；`package.json` 的 `version` 与 `index.js` 的 `PLUGIN_VERSION_FALLBACK` 都是 `1.2.8`。
- `engines.dsh`：**`>=0.2.2-rc.2`**（只有下限，没有任何 `<` / `<=` 上限，也没有版本白名单）。
- 基线：`199f97a`（1.2.7 加发版说明后的主目录本地提交）；本轮改动只涉及 `package.json`、`index.js` 版本常量、`test/host-compat.test.mjs`、README / 中文 README / CHANGELOG、新增发布说明与本实测记录。1.2.7 的关机与宿主兼容代码未改。
- `git diff --check` 退出码 0；未改运行中的真实桌面 profile、未重启桌面宿主、未发布、未 commit/push（由后续发版流程完成）。

## 为什么改

1.2.7 的 `engines.dsh` 为 `>=0.2.2-rc.2 <0.4.0-0 || >=0.4.0-alpha.1 <=0.4.0-alpha.2`，只声明到 `0.4.0-alpha.2`。用户把真实桌面宿主升级到 **0.4.0-rc.1** 后，宿主在加载前按版本闸拒绝整个插件并停用（截图提示要求同一旧范围）。运行时接口并未被证明有问题；问题是上限与白名单写得过死。用户要求：以后只写“大于等于某个有完整功能的版本”，不要写上限，以免宿主每次更新就被整体判不兼容。

## 宿主版本匹配依据

- 读取运行中 0.4.0-rc.1 安装内的 `dsh-doc/references/dsh-version.md`：`engines.dsh` 是 SemVer range；**预发布版参与匹配**（例子：`^0.2.2-alpha.2` 接受 `0.2.2-rc.1`、`0.2.2`、`0.2.9`，不接受 `0.3.0`）；声明了 `engines.dsh` 就只看它；非法/空范围拒绝所有版本。
- 用本机 semver 7 对 `>=0.2.2-rc.2` 实测：`includePrerelease:true` 时 0.2.2-rc.1=false；0.2.2-rc.2、0.2.2、0.3.0-rc.1、0.3.0-rc.5、0.3.0、0.3.9、0.4.0-alpha.1/2/3、0.4.0-rc.1、0.4.0、0.4.1、0.5.0-alpha.1、0.5.0、1.0.0 全为 true。宿主实际匹配规则允许预发布版参与，因此这个不带上限的范围放行所有 >=0.2.2-rc.2 的稳定版与预发布版。
- 0.4.0-rc.1 安装内 `docs/upgrade-guide/README.md` 的表头规定「`v<T>` 一节列出从 vT 升级到下一个版本要改什么」，所以 `## v0.4.0-alpha.2` 节正是离开 alpha.2 时要看的清单，而不是 alpha.2 之前的历史。按指引逐条核对：`## v0.4.0-alpha.2` 共 **15 条**（ctx.agents.create、client-commands 顺序、Conversation scroll marks、std:timer、CUA helper 构建、Workspace Files 的 WorkspaceLocation、Forge 服务分域、input trigger、Node PTC 运行时收敛、session/searchStream、sessionSearch 服务、子代理 fork、团队模式菜单、正文宽度变量、多会话 stop），`## v0.4.0-alpha.3` 共 **1 条**（在 `@deepseek-ai/dsh-llm/types` 上声明 LLM 映射表条目，仅 TypeScript 类型检查、运行时不变）。与本插件实际使用面相关的只有 agents（插件使用可用的 `ctx.agents` 能力）与 timer（插件不注入任何 timer 键，未注入访问失败时用本地计时器）两项，均已适配；其余 13 条涉及的服务/客户端插槽/工具本插件未使用。`v0.4.0-alpha.3` 的纯类型声明本 JavaScript 插件也不使用。真实 0.4.0-rc.1 宿主激活与运行读数（下方）从行为上印证了这一点。

## 怎么跑与原始读数

### 1) 真实 0.4.0-rc.1 隔离托管 web

- `dsh.cmd --version` → **0.4.0-rc.1**（安装程序版本同为 0.4.0-rc.1）。
- 隔离根 `~/.dsh-scratch/work/rc1-compat-20261227/web`；`DSH_HOME=<root>/home`；`dsh plugin --profile web add link:<主目录插件>` → `dependencies: + dsh-autorestart 1.2.8`，profile `node_modules/dsh-autorestart` 为 SymbolicLink 指向源码。
- 独立端口 57321 启动 `dsh --profile web --port 57321 --no-open`（真实 0.4.0-rc.1 宿主进程）。
- 启动后 `GET http://127.0.0.1:57321/__dsh_autorestart/health` → **200**：`ok:true`、`plugin:"dsh-autorestart"`、`version:"1.2.8"`、`phase:"idle"`、`pid:17684`、`configSchema:true`、`schemastery:"asar-fallback"`、`indexTaps:1`、`pageHeartbeat:true`。
- ego-browser 打开带当前 token 的真实页面（只读，不点关机）：标题 `DeepSeek Harness`；完整无障碍快照 1570 字符，命中 `button "收工关机：等所有会话收工后关机"`；页面内同源 `GET /__dsh_autorestart/sleep` → **200**：`ok:true`、`phase:"idle"`、`armed:false`、`showSleepButton:true`、`gateOnSleep:true`、`countdownSeconds:20`、`dryRun:false`；截图取得（72KB 级 PNG，实测时为 1 张）。
- `indexTaps` 从初始 0 增到 1、`pageHeartbeat:true`：插件自己的定时器在真实 rc.1 宿主上运行。
- 真实 rc.1 写出的隔离 `storages/workspace.json`：`workspaceVersion=3`、`workspaces=1`、`environments=1`；用插件自己的 `registeredWorkspaceDirs()` 读回 `["C:\\Users\\Administrator\\Documents\\deepseek-harness\\default-workspace"]`（该隔离 home 的登记主目录）。
- 没有版本拒绝，没有 timer 注入失败，没有 schema 不可用警告；真实桌面宿主未被改动。

### 2) 自动化

- 定向 `host-compat.test.mjs` + `schemastery-resolution.test.mjs`：**tests 36 / pass 36 / fail 0**，exit 0。
- 全量（Windows，隔离草稿临时目录）`node --test "test/*.test.mjs"`：**tests 2197 / pass 2197 / fail 0**，exit 0。
- WSL Ubuntu-22.04（node v24.15.0）全量：**tests 2193 / pass 2184 / fail 0 / skipped 9**，exit 0。
- 环境备注：在共享沙箱里直接裸跑全量、且不加 `--isolate-home` 时，旧的 `test/state-dir-guard.test.mjs` 那条 `startsWith(home/.dsh)` 前缀断言会把路径 `…/.dsh-scratch/…` 误判成真实 `.dsh`，出现 1 条环境假红（基线同样存在，非本轮回归）；加 `--isolate-home` 或使用隔离的草稿别名即 2197/2197。独立复核用 `--isolate-home` 跑全量也是 2197/2197。
- `host-compat` 的 engines 断言现在要求 `package.json` 的 `engines.dsh` 逐字等于 `>=0.2.2-rc.2`、不含 `<`/`<=`、版本 `1.2.8`、fallback `1.2.8`；版本矩阵覆盖下限以下拒绝（0.2.2-rc.1、0.2.1、0.2.0、0.1.9、0.0.1）和下限及以上全部接受（含 0.2.2-rc.2、0.2.2、0.2.3-alpha.4、0.3.0-rc.1、0.3.0-rc.5、0.3.0、0.3.9、0.4.0-alpha.1/2/3、0.4.0-rc.1、0.4.0、0.4.1、0.5.0-alpha.1、0.5.0、1.0.0、2.0.0-rc.1）。

### 3) 清理

- 隔离 rc1 web 宿主进程已停止，端口不再监听；隔离 `DSH_HOME`（`~/.dsh-scratch/work/rc1-compat-20261227/web`）已整体删除。发版证据原件（截图、无障碍快照、读数）在证据闸提交/发布核对期间保留在 `~/.dsh-scratch/work/rc1-compat-20261227/evidence`，发布完成后清理。真实生产 `~/.dsh` 的状态与 profile 未由本轮测试改写。

## 结论

- 问题根因确认：不是 1.2.7 运行时代码在 rc.1 上坏掉，而是它的 `engines.dsh` 上有只到 `0.4.0-alpha.2` 的上限/白名单，rc.1 不在其中，被宿主按版本闸整体拒绝。
- 1.2.8 改为只保留下限 `>=0.2.2-rc.2`，真实 0.4.0-rc.1 宿主接受此声明并成功加载、激活、提供真实页面入口与路由；自动化全量通过。后续版本不会再仅因版本号更新而被整体停用。

## 限制

- 本轮 0.4.0-rc.1 的实测范围是 Windows 上隔离托管 `dsh web` 的只读页面、路由、配置 schema 与工作区读取；没有在 rc.1 上重复真实关机/重启验收，真机关机后重开验收仍是 1.2.7 于 0.3.0-rc.5 上完成的那次。
- 0.4.0-alpha.1 仅有既有自动化覆盖；0.2.2-rc.2 下界仍只有源码机制核实，没有在该版本里重新真跑。更早的 1.2.7 实测限制见 `2026-12-26-sleep-one-shot-intent.md`。
- 开放的版本范围不会预先拦截未来宿主的真实接口破坏；发现后需用新补丁修复。本次没有在测试里使用真实关机命令、没有改真实桌面 profile、没有手动重启桌面宿主。
