# 1.2.7 收工关机一次性意愿 + 宿主双版本兼容 实测记录（2026-12-26）

## 日期

2026-12-26

## 版本与被测源码

- **版本**：1.2.7（发版前补记；代码已提交为 `b8b5120` 并合入主目录本地分支，随后由发布流程推远端、发版）。`package.json` 的 `version` 与 `index.js` 的 `PLUGIN_VERSION_FALLBACK` 都是 `1.2.7`，本批只抬了一次补丁号。
- **基线源码**：commit `f2eec2b`（当时的 `package.json` 是 1.2.6）。所有代码改动先在未提交工作树上验证，集成后提交为 `b8b5120`；本记录在发版前补记真机验证结果。
- **最终工作树**：相对 `f2eec2b` 共 **19 个路径**——12 个已跟踪文件修改 + 7 个新增文件，全部落在历次任务的授权写区内：
  - 插件主体与库：`index.js`、`lib/sleep.js`、`lib/checkpoint.js`、`lib/host-session.js`（新）、`lib/plugin-timer.js`（新）、`lib/agent-teams-recovery.js`；
  - 版本与说明：`package.json`、`CHANGELOG.md`、`README.md`、`docs/README.zh.md`；
  - 测试：`test/sleep-dispatch-gate.test.mjs`（新）、`test/sleep-intent-shape.test.mjs`（新）、`test/sleep-one-shot-intent.test.mjs`（新）、`test/host-compat.test.mjs`（新）、`test/schemastery-resolution.test.mjs`（新）、`test/sleep-intent.test.mjs`、`test/sleep-disarm-trace.test.mjs`、`test/_market-isolation.mjs`、`test/state-dir-guard.test.mjs`。
  - 本实测记录文档本身是集成阶段唯一新增的文件；未改任何源码、测试、配置、版本或既有文档。
- **最终版本口径**：`package.json` 版本 `1.2.7`、`engines.dsh` = `>=0.2.2-rc.2 <0.4.0-0 || >=0.4.0-alpha.1 <=0.4.0-alpha.2`；`CHANGELOG.md` 顶部 `## 1.2.7 — 2026-12-26`；`README.md` 声明 `Current version: **1.2.7**`，`docs/README.zh.md` 声明 `当前版本：**1.2.7**`，两处英文/中文支持范围与 manifest 的 `engines.dsh` 逐字一致。`git diff --check` 退出码 0。

## 环境

- **自动化测试宿主**：Windows 10（`os.release()` = `10.0.19045`，x64），插件自带 Node **v24.22.3**。测试全部在本机进程内用假 `ctx`（函数型 `interval`/`timeout`）或隔离的假模块副本运行；关机执行一律用假 spawner（EventEmitter 假子进程 / 无事件替身 / 故意抛错替身），**没有任何测试调用真实关机命令**。
- **源码工作树方式**：自动化测试直接加载工作树的源码；真实 Web 实测用 `link:<worktree>` 把工作树插件装进**隔离 profile**（符号链接指向源码），不碰生产桌面 profile。
- **真实 Web 实例（宿主兼容）**：
  - **0.4.0-alpha.2**：npm 安装到草稿目录（`added 666 packages`），用宿主自带 Node v24.22.3 启动隔离的 `dsh web`；独立 `DSH_HOME`、独立隔离 profile、独立回环端口（不记录具体端口与 token）。插件以 `link:` 装入隔离 profile，`dependencies: + dsh-autorestart 1.2.7`。
  - **0.3.0-rc.5**：本机 `dsh.cmd --version → 0.3.0-rc.5`，同样另起隔离 `DSH_HOME` + 隔离 profile + 独立回环端口的 `dsh web`，同样 `link:` 装入工作树。
  - 浏览器侧用 ego-browser 打开隔离实例页面、读无障碍树、页面内同源 `fetch` 两条只读路由并截图；真实实例**只做只读 GET**，没有点关机、没有 POST arm、没有触发重启/重载。隔离 profile 没有账号/API Key，宿主弹登录框，**设置页没有实际打开**（见限制）。
- **生产零污染**：真实桌面实例没有被重启、没有向生产 profile 安装或改写任何东西；生产 `profile-dir.json` 运行前后逐字节一致（130 字节，`sha256=e507d922…`，mtime 同为 `2026-12-26T07:14:29.783Z`），生产 `state.json` 的 `profileDir.dir` 始终是真实桌面 profile、`source=remembered`、`sleep=null`。

## 测什么与判据

| # | 场景 | 判据（怎么算对） | 结果 |
|---|---|---|---|
| 1 | **一次性票根：先消费、严格落盘成功、再发命令** | 门禁通过且非 dry-run 时，顺序必须是「取快照 → 清除意愿 `clearSleep` → 严格同步写盘 `persistStrict` 成功 → 写 `phase:'submitted'` 待确认记录 → 才 spawn」。submitted 记录 `confirmed:false, verdict:null`；spawn 回调发生的瞬间读磁盘，`state.json` 的 `sleep` 已是 `null`。 | **通过**（见原始读数 A1） |
| 2 | **严格落盘失败绝不发命令** | `persistStrict` 返回非 true 或抛错：spawner 调用次数必须为 **0**；磁盘上的 armed 记录原样仍在；不写任何 `last-sleep.json`「已清除/已完成」记录；内存回滚为 armed，控制器回 `waiting` 并保留意愿。 | **通过**（A2） |
| 3 | **命令发出即消费，结果未知不自动重关** | 退出码 0 → `executed`；被信号杀 / 仍在跑超过等待窗 / spawner 无事件 → `unknown`，`confirmed:false`、`error:null`，提示「已发出关机命令，结果未知；不会自动再关」，不试 fallback、不自动重开、再次挂载不再 spawn。仅明确未启动或非零退出记失败（`refused` 优先）。 | **通过**（A3） |
| 4 | **只在本系统开机会话内恢复** | 同一次系统开机内 DSH 重启/热重载：v2 票根 `version:2` + `hostSession` 匹配当前主机身份 ⇒ 恢复并等待/倒数。整机重启或主机身份变化/缺失/未知、旧版无 `version` 或 `version:1`、坏值 ⇒ 一律不武装；清掉记录并写 `phase:'stale'` 原因（`expired-host-session` / `legacy-version` / `host-session-unknown` / `unsupported-version` / `bad-value`），**零 spawn**。 | **通过**（A4） |
| 5 | **故障注入：spawn 后被强杀，二次挂载不重关** | 子进程挂载真实插件 + 临时 state 文件 + 假 spawner；父进程在 spawn 被记录后约 72ms 强杀子进程；用同一 state 文件重新挂载 ⇒ spawn 计数仍为 1（不再 spawn），`state.json` 无 armed 票根。对照：子进程活过 1500ms 再放行，同样不再 spawn。旧基线 `f2eec2b` 的隔离副本上，这条核心用例必须**行为性变红**（二次挂载又 spawn）。 | **通过**（A5） |
| 6 | **故意改坏必红（关机修复）** | 在隔离草稿副本里分别放宽恢复判据、忽略严格落盘失败、取消 beforeSpawn 确认关口；对应测试必须以断言失败（非导入/环境错误）变红，当前工作树零变异。 | **通过**（A6） |
| 7 | **宿主定时器双兼容（C-HOST-1）** | `inject` 不得包含 `timer` 或 `std:timer`；插件不直接调用 `ctx.interval(` / `ctx.timeout(`，不通过 `ctx.get('std:timer')` 挂宿主 fiber。适配器三态：读取是函数→原样使用；读取抛 `without inject` 类错误→插件本地 `setInterval`/`setTimeout`+`unref()`，全部归属**同一个** `ctx.effect`，卸载一次清空且之后不再 tick；读取为 `undefined/null`→抛明确错误，不静默降级。 | **通过**（B1） |
| 8 | **工作区存储 v2/v3 双读（C-HOST-2）** | v2 `row.path` 优先且顺序/去重不变；无可用 path 时用 `defaultEnvironmentId → tables.environments[id].resources` 中**第一个** `kind:'dir'` 且 `path` 非空字符串的项；workspaces 与 environments 的对象映射/数组都读；environments 缺失、id 不存在、resources 非数组、无 dir、path 坏值、row 非对象、坏 JSON 一律跳过不抛，其余行仍返回。 | **通过**（B2） |
| 9 | **engines 范围（C-HOST-3）** | `engines.dsh` 逐字为 C-HOST 合同范围；0.2.2-rc.2 / 0.3.0 / 0.3.9 / 0.4.0-alpha.1 / 0.4.0-alpha.2 满足；0.4.0-alpha.3 / 0.4.0 / 0.5.0 / 1.0.0 不满足。 | **通过**（B3） |
| 10 | **真实隔离 Web（alpha.2 与 0.3.0-rc.5）** | 两版都：插件 active（health 200、`version:1.2.7`、`phase:"idle"`、`indexTaps:1`）；页面出现「收工关机：等所有会话收工后关机」按钮并渲染欢迎卡；同源 GET `/__dsh_autorestart/sleep` 200（`phase:"idle"`、`armed:false`、`countdownSeconds:20`）；日志无 `without inject` / `std:timer` 报错；`configSchema:true` 且无「Config schema is unavailable」warn。alpha.2 还要能读回真实宿主写出的 v3 `workspace.json` 工作区主目录。 | **通过**（C） |
| 11 | **生产隔离与临时清理** | 真实实例只写隔离 `DSH_HOME`/profile；跑完停掉草稿宿主进程、删除草稿 npm 树/隔离 HOME/截图脚本；生产 memo/state/profile 只读核对前后一致。测试草稿目录清理后残留 0。 | **通过**（C4 / D） |
| 12 | **全量回归与工程收口** | `node --test "test/*.test.mjs"` 全绿；两路关机审查与宿主兼容审查 verdict=pass；`codekg_workflow finish` 用 t1 统一 run_id，图谱 `freshness=fresh`。Verdict 的实际情况见 D。 | **测试通过；CodeKG verdict 如实记录为 `truncated`（非 ok），见 D** |

## 怎么跑的（关键命令原文）

以下命令里的 `<...>` 是草稿区占位符，不代表任何固定本机私有路径。自动化测试均使用插件自带 Node v24.22.3，TEMP/TMP 指向 `~/.dsh-scratch/test-runs/dsh-autorestart/<run>`，跑完清理。

```powershell
# 关机修复：三条新测试（独立验证任务逐条复跑）
node --test test/sleep-one-shot-intent.test.mjs
node --test test/sleep-dispatch-gate.test.mjs
node --test test/sleep-intent-shape.test.mjs

# 旧代码对照：在 git archive f2eec2b 解出的隔离 1.2.6 副本里只复制新测试文件后运行
node --test test/sleep-one-shot-intent.test.mjs

# 关机 + 检查点/宽限：10 个既有睡眠相关文件
node --test test/sleep.test.mjs test/sleep-intent.test.mjs test/sleep-disarm-trace.test.mjs test/sleep-choice.test.mjs test/sleep-external-blockers.test.mjs test/sleep-plan-posix.test.mjs test/sleep-route-auth.test.mjs test/sleep-ui.test.mjs test/checkpoint.test.mjs test/grace.test.mjs

# 终点定向：关机最终回归 / 修复后睡眠核心
node --test test/sleep-one-shot-intent.test.mjs test/sleep-intent.test.mjs
node --test test/gate.test.mjs

# 宿主兼容定向（t22 / t28）
node --test test/host-compat.test.mjs
node --test test/schemastery-resolution.test.mjs test/host-compat.test.mjs
node --test test/sleep-dispatch-gate.test.mjs test/sleep.test.mjs
node --test test/agent-teams-recovery.test.mjs test/sleep.test.mjs test/gate.test.mjs
node --test test/sleep-one-shot-intent.test.mjs test/sleep-dispatch-gate.test.mjs test/sleep-intent-shape.test.mjs test/sleep-intent.test.mjs test/checkpoint.test.mjs

# 全量回归（最终工作树；注意 Node ≥24 用 glob，不要给目录）
node --test "test/*.test.mjs"
```

真实隔离 Web（alpha.2 与 0.3.0-rc.5，草稿安装/草稿 HOME，不写生产）：

```powershell
npm install --prefix <scratch>/alpha2 @deepseek-ai/dsh@0.4.0-alpha.2 --no-audit --no-fund
node <alpha2>/node_modules/@deepseek-ai/dsh/lib/bin.js --version                 # 0.4.0-alpha.2
# 隔离 DSH_HOME=<scratch>/alpha2-home：
node <alpha2>/node_modules/@deepseek-ai/dsh/lib/bin.js plugin --profile web add link:<worktree>
node <alpha2>/node_modules/@deepseek-ai/dsh/lib/bin.js --profile web --no-open --port <isolated-port>

# 当前 0.3 线：本机 dsh.cmd（--version → 0.3.0-rc.5），隔离 DSH_HOME=<scratch>/v03-home + 隔离 profile
dsh.cmd plugin --profile web add link:<worktree>
dsh.cmd --profile web --no-open --port <isolated-port>

# 页面侧：ego-browser 打开隔离实例，snapshot 找「收工关机」按钮 + 页面内同源 fetch：
#   GET /__dsh_autorestart/health
#   GET /__dsh_autorestart/sleep
# 日志只读扫描：Select-String 'Config schema is unavailable'（宿主 stdout + 隔离 HOME storages）
# alpha.2 真实 workspace v3：在隔离 DSH_HOME 下直接 import 工作树 lib/agent-teams-recovery.js，
#   调 registeredWorkspaceDirs() 读回隔离宿主写出的 storages/workspace.json
```

工程收口（唯一共享基线）：`codekg_workflow(action="finish", run_id="20261226-064322-7d2c66", repo=<worktree>, allow=<scratch>/allow.json)`；因工具层 120s 超时短于本次完整 diff 的实测耗时，finish 的同一 `kg_tools.py workflow --action finish` 先以长超时跑完并落盘结论，再调 `codekg_workflow` 取回同一张卡（`already_finished:true`）。授权清单在草稿区生成：318 条精确 scope key（`fn_added` 161 / `fn_removed` 10 / `callers_changed` 26 / `callees_changed` 121）+ 唯一通配 `intent:*`；草稿目录已删除，未入库。

## 原始读数

### A. 收工关机修复（C-SLEEP-2）

**A1/A3 新测试与端到端（t9 独立验证复跑，全部退出码 0）**

- `node --test test/sleep-one-shot-intent.test.mjs` → **tests 12 / pass 12 / fail 0 / duration_ms 8173.6758**，退出码 0。
- `node --test test/sleep-dispatch-gate.test.mjs` → **tests 22 / pass 22 / fail 0 / duration_ms 358.0996**，退出码 0。
- `node --test test/sleep-intent-shape.test.mjs` → **tests 28 / pass 28 / fail 0 / duration_ms 461.7512**，退出码 0。
- 独立探针（真实插件 `apply` + 假 spawner）实测：`CHILD_SAID_SPAWNED=true`；强杀后 `DISK_state_sleep=null`；磁盘 trace 原文关键字段 `{"phase":"submitted","reason":"shutdown-submitted","armedAt":…,"countdownSeconds":0,"hostSession":"…","command":"…","args":[…],"confirmed":false,"verdict":null}`；同一 state 文件二次挂载后 `REMOUNT_spawn_count=0`、`status armed=false/phase=idle`、trace 仍是 submitted 未被改写成已完成；探针退出码 0。全程假 spawner，未执行真实关机命令。

**A5 旧代码必红（t9，在 `git archive f2eec2b` 的隔离 1.2.6 副本上）**

- `node --test test/sleep-one-shot-intent.test.mjs` → **退出码 1，tests 12 / pass 1 / fail 11**。
- 核心用例失败原文：`AssertionError [ERR_ASSERTION]: BUG REPRODUCED: … remounting on the same state file spawned the shutdown command AGAIN`，`actual 1 !== expected 0`（行为性失败，非导入/环境错误）。这正是要修的原 bug：命令已发出但意图还没落盘清除时进程被杀，二次挂载会再次自动关机。

**A6 故意改坏必红（t11，隔离草稿副本，当前工作树全程只读）**

- 控制组：副本内 `sleep-intent-shape` 28/28 通过。
- 变异 A（`lib/host-session.js` 恢复判据放宽为只认 `armed:true`）→ `node --test test/sleep-intent-shape.test.mjs test/sleep-one-shot-intent.test.mjs`：**tests 40 / pass 27 / fail 13，退出码 1**；含 3 个端到端用例变红（跨开机旧票根 / 旧版无 version / 坏 hostSession 本应 0 spawn 却变红）。
- 变异 B（`index.js` beforeSpawn 忽略 `persistStrict` 失败，`persisted = true`）→ `node --test test/sleep-intent.test.mjs`：**tests 16 / pass 12 / fail 4，退出码 1**，含「a strict write failure spawns nothing, keeps the armed ticket on disk and waits」。
- 变异 D（`lib/sleep.js` 把 beforeSpawn 的 `{ok:true}` 确认改成恒真）→ `node --test test/sleep-dispatch-gate.test.mjs test/sleep-intent.test.mjs`：**tests 38 / pass 36 / fail 2，退出码 1**，含 beforeSpawn 拒绝/未确认两条 fail-closed 用例。
- 三次均为行为性断言变红；变异副本与运行根已删，工作树 `git status --short` 与开工一致。另：共享 `writeState`/`readState`/`clearSleep` 在 t11 按函数体比对的 sha256 与 HEAD 逐字节相同，只新增严格写入口与睡眠专用字段变化。

**测试隔离修复的收尾读数（t20 复验，verdict=pass，0 findings）**

- `node --test test/sleep-one-shot-intent.test.mjs test/sleep-intent.test.mjs` → **tests 29 / pass 29 / fail 0 / duration_ms 7998.498**，退出码 0。
- `node --test test/gate.test.mjs` → **tests 12 / pass 12 / fail 0 / duration_ms 337.9037**，退出码 0。
- 全量 `node --test "test/*.test.mjs"` → **tests 2161 / pass 2161 / fail 0 / duration_ms 23003.0081**，退出码 0；生产 memo 前后逐字节不变、`state.profileDir` 始终 desktop/remembered、`sleep=null`。
- 说明：此前验证中发现并修复了两个**测试侧**问题，不涉及生产行为——(1) 端到端测试把「记住的 profile 目录」memo 写进真实生产目录（F1）；(2) `state-dir-guard` 旧前缀断言把 `~/.dsh-scratch` 误判为 `~/.dsh`。修复后上述读数全绿；生产文件未被留下污染。

**审查**：关机修复两路独立审查 **t12 verdict=pass**（无 blocker/high，2 条 low 观察）与 **t13 verdict=pass**（无 blocker/high，3 条 low 观察）；均未阻断。

### B. 宿主双版本兼容（C-HOST）

**B1 自动化与故意改坏（t22 实现自测、t23 独立复跑、t28 复验）**

- `node --test test/host-compat.test.mjs` → **tests 23 / pass 23 / fail 0 / duration_ms 1598.861**，退出码 0（含 5 项故意改坏必红；工作树本身全绿）。
- t22 合同 verify 四文件：`node --test test/host-compat.test.mjs test/agent-teams-recovery.test.mjs test/sleep.test.mjs test/gate.test.mjs` → **tests 138 / pass 138 / fail 0 / duration_ms 3128.3163**，退出码 0。
- t23 分项：host-compat **23/23**；`agent-teams-recovery + sleep + gate` **115/115**；`sleep-one-shot-intent + sleep-dispatch-gate + sleep-intent-shape + sleep-intent + checkpoint` **106/106**；全量当时 **2184/2184**。
- t28 修复 schemastery 解析后的定向：`node --test test/schemastery-resolution.test.mjs test/host-compat.test.mjs` → **tests 36 / pass 36 / fail 0 / duration_ms 1593.7086**，退出码 0；`node --test test/sleep-dispatch-gate.test.mjs test/sleep.test.mjs` → **tests 99 / pass 99 / fail 0 / duration_ms 2962.9778**，退出码 0；10 个睡眠/检查点/宽限既有文件 → **tests 206 / pass 206 / fail 0 / duration_ms 3463.8458**，退出码 0。
- **最终全量** `node --test "test/*.test.mjs"` → **tests 2197 / pass 2197 / fail 0 / cancelled 0 / skipped 0 / todo 0 / duration_ms 22420.1787**，退出码 0（t26 独立复跑、t27 对照读数一致；t28 引用同一最终读数）。日志失败行 `✖ ` 计数 0。
- **五个隔离副本故意改坏必红（t22/t23/t26 复跑）**：删除 v2 `row.path` 分支 → v2 用例红；禁用 v3 分支 → v3 用例红；kind 检查改恒真（取首个有 path 的项而非首个 `kind:'dir'`）→ 资源顺序用例红；去掉逐行 `try/catch` → 坏值用例红；去掉 `ctx.effect` 清理回调里的 `clearAll()` → 卸载后不再 tick 用例红。每个变异子进程均退出码 1 且是该守护用例的断言失败；工作树零变异。
- **engines 独立 semver 实测**（t23 用真实 semver 包；t22 另在草稿区装 `semver@7.8.6` 复核，只装草稿、不进仓、已清）：范围逐字命中；plain 模式下 `0.2.2-rc.2=true, 0.3.0-rc.1=false, 0.3.0-rc.5=false, 0.3.0=true, 0.3.9=true, 0.4.0-alpha.1=true, 0.4.0-alpha.2=true, 0.4.0-alpha.3=false, 0.4.0=false, 0.5.0=false, 1.0.0=false`；`includePrerelease` 模式下仅 `0.3.0-rc.1/rc.5` 也为 true，其余同。即放行当前 0.3 稳定线与两个已验证 alpha，绝不放行未验证的 alpha.3/稳定 0.4.0/0.5.0/1.0.0。0.3.0-rc.x 的 plain 语义与合同记录一致，未因此放宽范围。

**审查**：宿主兼容独立审查 **t26 verdict=pass**（无 blocker/high，4 条 low 观察，均不阻断）。

### C. 真实隔离 Web 实测（alpha.2 与 0.3.0-rc.5）

**C1 alpha.2 首次实测（t24，只读）**

- 隔离安装 `@deepseek-ai/dsh@0.4.0-alpha.2`：`added 666 packages`；`--version` → `0.4.0-alpha.2`；隔离 profile `link:` 装入工作树，`dependencies: + dsh-autorestart 1.2.7`。
- health：`status=200`、`ok=true`、`plugin=dsh-autorestart`、`version=1.2.7`、`phase=idle`、`pageHeartbeat=true`、`indexTaps=1`；**无** engines 拒绝、**无** timer 注入不激活错误。
- 页面：title `DeepSeek Harness`；无障碍树命中 `button "收工关机：等所有会话收工后关机"`；同源 `GET /__dsh_autorestart/sleep` → `200`，关键字段原文 `{"ok":true,"phase":"idle","armed":false,"showSleepButton":true,"countdownSeconds":20,"remainingMs":0,"blockers":[],"dryRun":false,"message":"还没点「收工关机」：所有会话收工后倒数几秒，就关掉这台电脑。","lastRun":null}`；插件欢迎卡原文「新功能：收工关机后不再打扰你 … 想关，去「设置 → 自动重启与关机」。」页面无插件崩溃/错误条。
- **此时发现 F-1（medium）**：alpha.2 上 `configSchema=false`、`schemastery="unresolved"`——插件 config schema 拿不到，原因是在 alpha.2 的 npm 布局下 schemastery 被提升到兄弟目录，旧的两段解析路径落空；插件仍激活、路由与按钮正常，但设置项 schema 不可用。**未在文档里把这时写成已修复。**
- alpha.2 真实宿主写出的 `storages/workspace.json` 形态实测：`unit={"name":"workspace","version":3}`；`tables.workspaces` 为对象映射，行上只有 `defaultEnvironmentId` 没有 `path`；`tables.environments[id].resources` 含 `{"kind":"dir","path":"<隔离实例的工作区主目录>"}`。用工作树插件自己的导出函数读该隔离 HOME：`registeredWorkspaceDirs()` 正确返回该工作区主目录（v3 真实样例读回，非构造样例）。生产路径只是只读候选，未被写入。

**C2 0.3.0-rc.5 首次实测（t24，只读）**

- `dsh.cmd --version` → `0.3.0-rc.5`；隔离 `DSH_HOME` 初始化 profile `web`，同样 `link:` 装入工作树插件。
- health → `200`：`version=1.2.7`、`phase=idle`、`pageHeartbeat=true`、`indexTaps=1`、`configSchema=true`、`schemastery="asar-fallback"`。
- 页面同样命中 `button "收工关机：等所有会话收工后关机"`；同源 `GET /__dsh_autorestart/sleep` → `200`，同一形状负载（`phase:"idle"`, `armed:false`, `countdownSeconds:20`）；欢迎卡同样渲染。未重启、未触碰正在运行的桌面实例。

**C3 F-1 修复与真实复验（t27 修复 → t28 复验，verdict=pass）**

- t27 仅在 `index.js` 的 schemastery 解析处增加 alpha.2 npm 布局候选（从宿主入口所在 `node_modules/@deepseek-ai/dsh/` 推导嵌套/兄弟包，按包自身 `exports/main` 读入口，保留裸 import 与桌面 asar 旧路径），并新增 `test/schemastery-resolution.test.mjs`；真实 alpha.2 离线探针：`configDefined:true`，解析到 `…/node_modules/@deepseek-ai/schemastery/lib/index.mjs`（包版本 3.20.2-alpha.4）。
- t28 重建隔离安装（`added 666 packages`、npm 退出码 0、`…/schemastery/lib/index.mjs` 存在）后在 **真实 alpha.2 隔离 web** 复测：
  - health `status=200`、`ok=true`、`version=1.2.7`、`phase=idle`、`indexTaps=1`、**`configSchema=true`、`schemastery="npm-fallback"`**（不再是 unresolved）；页面内 `GET /__dsh_autorestart/sleep` → `200`，`phase:"idle"`、`armed:false`、`countdownSeconds:20`、`message` 同前；snapshot 命中 `button "收工关机：等所有会话收工后关机"`；截图已取；无插件崩溃、无 `without inject` / `std:timer` 报错。
  - 「Config schema is unavailable」warn 扫描：alpha.2 宿主 stdout 命中 **0**，隔离 HOME storages 全量扫描命中 **0**。
- t28 在 **真实 0.3.0-rc.5 隔离 web** 复测：health `status=200`、`version=1.2.7`、`phase=idle`、`configSchema=true`、`schemastery="asar-fallback"`（旧 asar 解析未被破坏）、`indexTaps=1`；页面按钮命中、同源 `GET /sleep` `200`（同一形状负载）；stdout「Config schema is unavailable」命中 **0**。

**C4 生产零污染与清理（t24/t28/t26/t23 前后只读核对）**

- 生产 `profile-dir.json` 前后逐字节一致：`bytes=130`、`sha256=e507d922fb29fb088afc27f68a121a504064df2d692c258cd43f2aae90231b7e`、`mtime=2026-12-26T07:14:29.783Z`、raw 原文含 `"source":"restored-after-verifier-run"`；生产 `state.json` 的 `profileDir.dir` 始终是真实桌面 profile、`source=remembered`（仅 `at` 由存活桌面宿主自己推进）、`sleep=null`；真实 desktop profile 的 `dsh-autorestart` 软链 mtime 仍是 `2026-12-06`（未被安装/改写）。
- 草稿宿主进程全部停止、不再监听；草稿 npm 树/隔离 HOME/截图/探针已整体删除（残留 0）；ego 浏览器任务空间关闭（`closedManagedLabels ["p1"]`，`preservedUnmanagedCount 0`）。未改真实 `~/.dsh` 生产状态。

**限制（宿主兼容真实实测）**：真实运行仅 Windows 上的**隔离托管 `dsh web`**（0.4.0-alpha.2 与 0.3.0-rc.5）；**没有做桌面客户端升级 alpha.2 的真机验证**；alpha.1 只有自动化覆盖，**没有独立真实实例**；隔离 profile 无账号/API Key 被登录框挡住，**设置页区块没有实际打开核对**，只核到侧栏关机按钮、欢迎卡片、只读路由与 health 的 schema 已加载；真实实例只做只读 GET，未点关机、未触发重启/热重载、未执行真实关机命令；0.2.2-rc.2 下界仅做了包源码机制核实（注入缺失即不激活、读取未注入的 mixin 会抛错），**没有在该版本真跑**。

### D. 工程收口（CodeKG）与范围/版本复核

- **唯一基线**：t1 在改动前拍的 `run_id=20261226-064322-7d2c66`（基线快照 `run-20261226-064322-7d2c66.json`，基线 commit `f2eec2b`，基线指纹 `51397003…`；基线时工作树干净）。全批并行改动共用这一条 run，最终由本集成任务收口，没有另开新 run。
- **finish 结论卡（原样，不美化）**：`freshness="fresh"`、`judged_on="full_change_set"`、`allow_checked=true`、`already_finished=true`、**`changes_total=1059`**、**`unexpected_count=0`**、`unexpected=[]`、`allowed_by_wildcard=741`、`wildcard_hits=[{"pattern":"intent:*","count":741,…}]`、**`verdict="truncated"`、`passed=false`、`exit_code=7`**。
  - 授权清单由实际 diff 生成：**318 条精确 scope key**（`fn_added` 161、`fn_removed` 10、`callers_changed` 26、`callees_changed` 121）+ 唯一通配 **`intent:*`** 覆盖 741 条意图变更；没有裸 `*`、没有 `*:*`、没有整类放行函数/调用边。表读删/写删、pattern、bug、redline 的 delta 均为 0。
  - 1059 条的构成（工具 `counts`/`intent_counts` 原文）：functions added 161、removed 10、callers_changed 26、callees_changed 121、intents 741；意图细分 `moved_unchanged=707`、`body_changed=30`、`signature_changed=4`、其余类别 0。改动量大的主因是 `index.js` 被多处改动导致同一文件内大量函数只是行号下移（`moved_unchanged`），加上新增的 5 个测试/库文件带来的符号与调用边；不是改到了无关源码。
  - **为什么 verdict 不是 ok**：工具规则是「全部命中 allow 但变更总量 >200 条 ⇒ `verdict=truncated`、退出码 7、`passed=false`」，即使 `unexpected_count=0` 也不会给 ok。因此本记录**不写 verdict=ok**；如实结论是「**freshness=fresh、越界 0；但因总量 1059>200 的工具阈值，verdict=truncated（exit 7），未取得 ok 卡**」。这是工具体量阈值限制，不是发现了越界改动；run 结论一旦给出不可重算。
  - 工具附注：4 个改动文件不在 JS 图谱覆盖范围（`CHANGELOG.md`、`README.md`、`docs/README.zh.md`、`package.json`）——「图里没有」不等于没改，由文档核对与全量测试兜底；另有 4 条签名契约提示（不参与 verdict）：`index.registerHealthRoute` 的 1 个调用方 `index.apply` 已同步改动；`index.schemasteryCandidates` 无内部调用方；`lib.checkpoint.armSleep` 的 2 个调用方中 `index.createSleepService.arm` 已跟改；测试辅助 `applyPlugin` 签名变化只有同文件调用。
  - **工具超时说明**：`codekg_workflow` 工具层默认 120s，而手动计时的同一套完整 diff 耗时约 165s、finish 落盘耗时约 93s；因此先用同一 `kg_tools.py workflow --action finish`（同一 run_id、同一 allow、同一图谱与数据目录）以长超时执行并落盘结论，再调用 `codekg_workflow(action="finish", …)` 读取，返回 `already_finished:true` 与上述同一张卡。没有手改 run 记录。
- **范围复核**：集成时 `git status --short` = 12 个修改 + 7 个新增（19 个路径，见「版本与被测源码」），全部是历次任务授权写区；没有 `client.js`、重启/备份/恢复/凭据/生成物等未授权改动；工作树无临时产物/草稿目录。`git diff --check` 退出码 0。集成交付时提交为 `b8b5120`；其后发版前只补记了实测文档与说明中的真机读数。
- **版本一致性复核**：`package.json` `version=1.2.7`、`engines.dsh=>=0.2.2-rc.2 <0.4.0-0 || >=0.4.0-alpha.1 <=0.4.0-alpha.2`；`index.js` 的 `PLUGIN_VERSION_FALLBACK = '1.2.7'`；`CHANGELOG.md` 顶部 `## 1.2.7 — 2026-12-26`；`README.md` `Current version: **1.2.7**` 与 `docs/README.zh.md` `当前版本：**1.2.7**`，两处支持范围与 manifest 逐字一致。未新增 1.2.8，未再抬号。

## 结论

- **收工关机修复：通过**。一次性票根先消费且必须严格同步落盘成功才允许 spawn；严格写盘失败零 spawn、不留假记录、保意愿；spawn 后无论结果未知/被杀/仍在跑都不自动重关；关机意愿只在同一系统开机会话内恢复，旧版无版本记录、跨开机、坏值一律不武装；有旧代码必红、故意改坏必红、实时强杀复挂不重关与生产零污染的实测读数；两路独立审查 verdict=pass。
- **宿主双版本兼容：通过（自动化 + Windows 隔离托管 web 实测）**。同一份 1.2.7 不注入任何 timer 键、插件自管可随 fiber 清理的计时器；workspace v2/v3 双读；engines 范围逐字符合合同；alpha.2 与 0.3.0-rc.5 隔离 web 都 active、health 200、`configSchema:true`（分别是 `npm-fallback` / `asar-fallback`）、页面出现关机按钮、`GET /sleep` 200；alpha.2 真实 v3 workspace 被插件读回；从 t24 发现的 alpha.2 schema 缺失经 t27 修复、t28 真实复验闭环。独立审查 t26 verdict=pass。
- **全量自动化回归：通过**。最终工作树 `node --test "test/*.test.mjs"` → **tests 2197 / pass 2197 / fail 0**，退出码 0；多路定向读数见上。
- **工程收口：未取得 `verdict=ok`，如实记录为 `verdict=truncated`（exit 7）**。`freshness=fresh`、`unexpected_count=0`、全部 1059 条变更均在授权清单内（318 条精确 key + `intent:*`），仅因总量超过工具 200 条展示阈值而无法给出 ok；无越界项，未伪装通过。
- **不夸大安全**：本结论是故障注入、单元/集成测试与隔离托管 web 只读实测的结论，不是「断电绝对安全」的证明。

## 证据位置

- 各验证/审查任务的**任务输出与结构化证据**（t1、t4–t13、t15–t28 的 output / acceptanceResults / commandsRun / verdict / findings）保存在团队任务账本中；**不入本仓库、不复制到版本库**。
- 真实隔离 web 的截图、snapshot 原文、宿主 stdout 日志、探针脚本只存在于当次草稿目录，**实测后已整体清理（残留 0），未入库**；本文件是唯一的入库归档。
- 隔离端口的 token/地址、本机用户名与私有路径、隔离 HOME 路径未写入本记录。CodeKG 的 allow.json、diff/finish 原始 JSON 在草稿区生成并用于收口，清理后不入库；结论数值已原文摘录于 D。

## 补记：真实整机关机后重开验收（2026-12-27）

在 `b8b5120` 合并到主目录本地分支、真实桌面宿主重启加载 1.2.7 之后，补做了真实关机再开机验收（Windows 桌面宿主 0.3.0-rc.5，同一份 1.2.7）：

- 真实「收工关机」意愿在 2026-12-26 23:05:57 武装（`armedAt=1798297557041`，`countdownSeconds=20`，`hostSession="boot:1798247740307"`）。
- 2026-12-26 23:48:19.498 Windows System Event 1074：`C:\Windows\system32\shutdown.exe` 发起正常关机一次；插件 `last-sleep.json` 于 23:48:19.501 写成 `phase:"final"`、`reason:"shutdown-completed"`、`confirmed:true`、`verdict:"executed"`、`exitCode:0`、`error:null`，并保留原 `armedAt` 与 `countdownSeconds`。
- Windows 随后正常完成关机（23:48:28 EventLog 6006、23:48:29 Kernel-Power 109、23:48:31 Kernel-General 13），无 Kernel-Power 41 / 6008 异常关机记录。
- 2026-12-27 07:15:26 Kernel-General 12 开机；07:21:01 DSH 启动，`boot-state.json` 为 `ok`，插件健康接口 200：版本 1.2.7、`pendingRestart:false`、`configSchema:true`。07:21:22 启动恢复记录 2 个中断会话均为 `already-live`、`failures=[]`。
- 开机后 `state.json` 的 `sleep` 为 `null`，没有第二次关机事件；`last-sleep.json` 保持 23:48 的 `final/shutdown-completed`，未被改写成过期；状态目录没有残留 `last-sleep.json.tmp-*`；07:00–07:30 期间 Application 日志无 level-2 错误。

结论：真实机只按预期关机一次，重新开机后没有二次关机；之前「没有真机整机关机后重开验收」的限制已由本轮补上（范围仅 Windows 桌面 0.3.0-rc.5；0.4.0-alpha.2 与其他平台未做真机关机验证）。

## 限制

- **真机整机关机后重开已补测**：见上一节（Windows 桌面 0.3.0-rc.5，一次正常关机、次日开机未二次关机）；没有在其他平台或 0.4.0-alpha.2 上做真实整机关机验证。自动化与故障注入（SIGKILL 子进程）仍是发布前的主要验证，不能把「模拟被杀」说成「真实断电验证」。
- **真实关机命令只在上述 Windows 桌面 0.3.0-rc.5 上验证过一次**：其余自动化仍用假 spawner，`unknown` 分支（被信号杀 / 仍在跑 / 无事件）只按分类与记录验证，不代表其他系统的真实关机行为。
- **平台边界**：Linux/WSL 的 `boot_id` 精确比对、Windows/macOS 的开机时刻由 uptime 推算（±120s 容差 + `armedAt` 第二道）只在单元/注入测试里覆盖；Windows/macOS 的估算是近似值，不是精确 boot id，存在极窄的误判窗口；其他平台没有真机跑过。macOS/Linux 未做真实关机验证。
- **真实宿主运行范围**：真实运行只在 **Windows 10 隔离托管 `dsh web`** 上做了 0.4.0-alpha.2 与 0.3.0-rc.5 两版只读实测；**没有把桌面客户端升级到 alpha.2 做真机验证**；**alpha.1 只有自动化覆盖，没有独立真实实例**；**0.2.2-rc.2 下界只做了包源码机制核实，没有在该版本真跑**。
- **设置页未被实测核对**：隔离 profile 没有账号/API Key，宿主弹登录框，设置面板打不开；两版只核到侧栏关机按钮、欢迎卡片、只读路由与 health 中 `configSchema:true`/schemastery 来源，未逐项核对设置页字段渲染。
- **隔离 web 实例仅只读 GET**：alpha.2 与 0.3 的隔离 web 实例没有点关机、arm、POST、重启或热重载；真机关机验证是独立在 Windows 桌面 0.3.0-rc.5 上经真实「收工关机」完成的（见补记）。alpha.2 的「真实 v3 workspace 读回」是直接调用工作树导出函数读取隔离宿主真实写出的 `workspace.json`，不是启动了完整恢复流程。
- **发布状态**：版本号 1.2.7，代码提交 `b8b5120` 已合入主目录本地分支；本记录在推远端与发布前补记，最终发布结果以 GitHub Release / npm 为准。
- **CodeKG 结论限制**：如上，`verdict=truncated`（exit 7）不是 ok，工具只保证「全部变更在 allow 内」不等于没坏；行为正确性以测试退出码、真实 Web 只读实测与独立审查为准。
