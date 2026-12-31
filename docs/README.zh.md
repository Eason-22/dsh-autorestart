# dsh-autorestart

中文说明 · [English](../README.md)

![dsh-autorestart 图标](../assets/icon-180.png)

当前版本：**1.2.11**

需要 DSH **>=0.2.2-rc.2** —— **只有下限、没有上限**。版本闸只有一处：清单里的 `engines.dsh`（`>=0.2.2-rc.2`）—— 别处不再重复这句话。DSH 的版本匹配把预发布版也算在内，所以从 0.2.2-rc.2 起所有宿主版本都放行：0.3.x、0.4.0-alpha.*、0.4.0-rc.1、后续 beta/rc、0.4.0 正式版和更晚的 0.5/1.0 都不会再因为版本号往前走就被整个判为不兼容。低于 0.2.2-rc.2 的宿主仍然拒绝。本轮真实运行：**0.4.0-rc.1** 上的隔离托管 web 加载了 1.2.8 —— 插件激活、health/sleep 路由 200、配置 schema 正常加载、真实页面显示「收工关机」按钮、真实 v3 工作区能被读回。更早的实测：桌面端 **0.3.0-rc.1** 与 **0.3.0-rc.5**、托管 `dsh web` **0.2.2-rc.2**、隔离 `dsh web` **0.4.0-alpha.2** 与 **0.3.0-rc.5**。

**1.2.11 把团队暂停归还收口到本轮：本轮暂停、本轮归还一次、已归还落账。** 1.2.10 真机重启（2026-12-30 20:43）验证了主链路——本轮暂停的 `silkroad-ui-skill-plana` 经 AgentTeams 自己的 HTTP 入口归还（`resumed=1`、`failedTeams=[]`，团队记录回到 `running` rev 4 / epoch 2），成员继续工作——但暴露旧账本的跨轮次唤醒：旧的“上一代也算”窗口把已结算、无待办（恢复快照 `skippedTeams` 记为 `settled`）的 gen 1291 `mini-hr-realtime-sync` 队长塞进 `bootWake.pausedTeamCaptainsAdded`，与本轮队长一起被多唤醒一轮（未改数据）；`pausedTeamsConsidered` 还列着已归档到 `.agent-teams/archive/silkroad-v023-packages-large-screen`、不在扫描层的旧 `silkroad-v023-packages-large-screen`。按用户拍板：账本只认本轮已确认且未归还的暂停，`markPausedTeamsReturned` 落 `returnedAt` / `returnedBootId` / `returnedReason`，以后任何一轮都不再唤醒。启动恢复在开头钉住本轮 generation，播报结束后只结清内置 AgentTeams 参与者实际尝试过的行（其明细的 `resumedTeams` + `failedTeams`；尝试过但失败的行也结清，该团队以后不会再被自动唤醒、需要手动恢复；未尝试过的行保持打开）；`resumeOnBoot=false` 的新启动改为先播报（内置参与者仍会归还本轮团队），播报结束后在 `.finally()` 里按 `recovery-disabled` 结清实际尝试过的行并清掉钉住值，播报整体失败则整轮回退结清；热重载不结清；取消 / 撤回 / 失败 / 被取代的轮次立即经 AgentTeams 自己的 resume 路由归还本轮暂停团队并标记已归还（`cycle-abandoned: …`）；`join` 与启动自身对旧请求的结清不释放任何团队。目标归属（缴械 / 重新武装、目标暂停与归还）不变。自动化读数：T1 账本三件套当前实测 85/85（`test/pause-ledger-cycle-scope.test.mjs` 现 24 用例；T1 完成时带回的是 t11 加例前 20 例版本的 81/81，三条必红 13/7、11/9、17/3 也是在那份 20 例版本上测得）；T2 团队三文件当前 34/34（T2 时 30 用例；t15 新增 4 个 lifecycle 用例后为 17 用例），其回报的四文件账本 / requester 定向 113/113（root `20261230T140413Z-cb493d9c`，按同四文件复跑一致）；当前验证命令 61/61、相关账本 / readme-parity / lifecycle 套件 108/108、全量 2377/2377，退出码均 0；**1.2.11 真机复验已于 2026-12-31 00:13 通过（宿主 1.2.11，generation 1292→1293，app 模式）：** 重启前 00:09:04 账本对 `silkroad-v024-bing-copy` 记下确认暂停（gen 1293，队长 `session-fe4c132a-2704-49a2-ae7d-00d61ba3fb3b`）；重启后 `pausedTeamsConsidered` 只有本轮这一支团队，经 AgentTeams 自己的 HTTP 入口归还一次（`resumed=1`、`failedTeams=[]`、`confirmedBy=team-file`）；`bootWake.pausedTeamCaptainsAdded` 只含 `fe4c132a`，旧账本 mini-HR 队长 `e612fcfd` 未被唤醒（会话最后活动仍是 2026-12-30 20:44:26）；本轮账本行 00:14:10 写入 `returnedAt` / `returnedBootId=7d26cdaf…` / `returnedReason=boot-returned`，旧轮次行原样未动；团队记录回到 `running`（revision 4、epoch 2、新 resume requestId），成员 implementer-4、reviewer-1、reviewer-2 处于 working、队长继续派活；启动自检四项全过（verdict ok）。托管 Web 端（WSL Ubuntu-22.04，`dsh web --port 5601`，profile `web`，插件软链到 1.2.11，Node v24.15.0）也于 2026-12-31 08:28–08:31 实测通过：页面加载正常；真实模型调用 `continuum_status` 返回 `ok:true`、generation 80；非法档位 `not-a-real-mode` 如实降级为 `reloaded/did=reload`；插件发起 command 重启，pid 18065→19366、bootId `05221398…`→`7706d0c3…`、generation 80→81、verdict `ok`，重启后页面可用、原会话被唤醒续接。限制：该 profile 的 `dsh-agent-teams` 导入失败未激活（既有环境状态），团队暂停/归还的 AgentTeams 特定场景只在桌面真机验证。详见 [1.2.11 发布说明](releases/v1.2.11.md)、[2026-12-30 实测 / 实施记录](measurements/2026-12-30-team-pause-round-scope.md) 与 [2026-12-31 实测记录](measurements/2026-12-31-release-1.2.11-web-and-desktop.md)。

**1.2.10 让被重启暂停的团队在重启后自动归还。** 现场 gen 1291 中，插件为放行重启软暂停了两支 AgentTeams 团队；暂停把队长的当前轮按 user 取消结束，而队长既不是发起者也没有宿主目标，空闲时被 `markIdle` 清掉了检查点条目。启动恢复只剩发起者，两位队长都没被唤醒，归还程序记一次 `captain-not-live` 就永久跳过。新版把本次启动确认暂停的团队队长从暂停账本并入启动唤醒候选（不要求检查点条目、宿主目标或发起者身份；未确认尝试、旧 generation、用户自己暂停的团队、已交接 / 超上下文上限 / 子会话都排除）；归还程序对本次选中的每个团队有界等待队长上线（默认 30 秒、每 500 ms 轮询，并发等待、串行经 AgentTeams 自己的入口恢复恰好一次），等满上限仍不在线才记 `captain-not-live`。装有 AgentTeams 时，队长续跑提示改为插件自动恢复团队：队长只需用 `agent_teams_status` 确认，运行中就直接继续派活，仍暂停就等几秒再确认、不要自行调用 `agent_teams_resume`，仍未恢复就如实报告；普通会话提示不变，`continuationText` 覆盖仍优先。自动化读数（发布时）：五个版本/核心测试文件 59/59 通过，八个相关团队/恢复套件 120/120 通过，退出码 0。**后续真机结果：** 发布时写的“本轮未做真机重启验证”按实际时间线更正为：2026-12-30 20:43 在真实宿主上完成 1.2.10 真机重启（gen 1291→1292）——主链路通过（本轮暂停的 `silkroad-ui-skill-plana` 经 AgentTeams 自己的 HTTP 入口归还，`resumed=1`、`failedTeams=[]`，团队记录回 `running` rev 4 epoch 2，成员继续工作），但旧账本的上一代也被唤醒（`mini-hr-realtime-sync` 队长被多唤醒一轮，未改数据）；1.2.11 修复该问题，**1.2.11 真机复验已于 2026-12-31 00:13 通过**（旧账本记录不再唤醒队长，仅本轮暂停的 `silkroad-v024-bing-copy` 被归还并标记已归还，团队回 `running`、成员继续工作）。详见 [1.2.10 发布说明](releases/v1.2.10.md) 与 [2026-12-30 实测记录](measurements/2026-12-30-team-pause-round-scope.md)。

**1.2.9 修复 issue #12 的重启连环与假成功。** 一次批准的重启最多只发出一次真正的重启指令：热重载重挂、恢复流程抛错兜底、新 boot 结算继承请求或再次 tick 都不会再执行，请求以终态（`issued` / `succeeded` / `failed` / `cancelled`）结束。插件在杀宿主前写入一次性预期退出凭据，绑定启动编号、pid 与 profile，因此自己安排的重启不再被误判为崩溃而自动回滚；真正的崩溃（无凭据、未发出、作废、过期、身份不符）仍会回滚。启动自验必须证明进程已更换：同进程或未知上一进程编号一律 `failed`、不认证备份、不写成 `succeeded`；正常新进程且 listener / routes / plugin / recovery 四项检查全过仍为 `ok`。正常准备阶段的重试保留（调度失败重试一次、迟到助手确认窗、助手被闸门拒绝后重试、快照后变忙退回等待、手动回滚、apply 交接），发起重启的会话自己 running 时闸门仍等当前轮自然结束、不打断对话。监督者路径为先落盘 `issued` 并回执、监督者收到 ack 才发 SIGTERM；只有无 ack 时有 2 秒有界兜底。仅当前监督者明确拒绝时才安全回退重启命令；仍在运行的旧监督者直接以 `failed` 结束并提示需重启监督者（重新安装、退出后重新登录、或重启监督者进程），不回退到会杀宿主的命令、不重启宿主；已安装脚本副本在插件加载时自动刷新供下次监督者启动生效。监督者发现宿主自己回来只观察、不再另起一个宿主（约每秒一次本机探活）；`stop`/卸载只记录停止请求、不关宿主应用。助手预期退出凭据未确认 60 秒过期，`taskkill` 确认成功后延至 10 分钟；显式 `ttlMs` 仅调用方收紧。无内存活请求时终态显示如实（`issued`/`failed`/`succeeded`/`cancelled`/`executing` 不再报成 `none`，保留原因与发起者）。自动化测试 **2310 / 2310** 通过。隔离环境真机实测：**WSL hosted web 1.2.9**（真实模型发起正常重启 pid 8512→9037、verdict `ok`/`processChanged:true`/`falseSuccess:false`/四检全过/request `succeeded`/无回滚/发起会话续跑；假失败 `failed`/`attempts=1`/旧进程存活/凭据 void/只发一次命令；启动窗口内真崩溃自动回滚 `ok:true, verified:true`）；**Windows hosted web 1.2.9**（t31：旧 1.2.6 同环境 4 次模型发起批准重启 = 4 次命令 = 4 次进程替换、每次 succeeded/ok/无回滚/续跑——**没有复现** issue 的 6 次同请求连环；新 1.2.9 同步骤只替换 1 次、ok/processChanged:true/falseSuccess:false/request succeeded/无回滚/续跑；确定性时间线回放 t32 旧码同请求向 OS 发 2 次/新码 1 次，但只 3 个 boot、部分注入，不是原 Windows 真实宿主）；**Windows 隔离桌面客户端 command 模式 1.2.9**（pid 15928→13324、verdict `ok`/四检全过/request `succeeded`/凭据 consumed/expected-exit 无回滚；假失败 `failed`/`attempts=1`/旧 pid 存活/无连环；真崩溃回滚 `maxSessions:77→2`；设置区块与侧栏按钮回归）。**真实生产桌面客户端（app 模式）真机重启成功：** 运行合并后 1.2.9 的桌面宿主由真实会话调用 `continuum_apply(mode:'restart')` 发起重启：pid 9344→11736、bootId `c61dd1ee…`→`ea5d608c…`、generation 1287→1288，verdict `ok`/`mode:"app"`/`processChanged:true`/`falseSuccess:false`、四检全过（listener 52155 / 16 routes / plugin alive / recovery done），请求终态 `succeeded`，无自动回滚（`last-auto-rollback.json` 未新增），新宿主 health `version:"1.2.9"`/`phase:"running"`，会话被新实例自动唤醒续接。**未实测**：无 systemd 的 WSL、原生 Linux；未真正执行整机关机；FZ-12 A1（已发出→热重载复挂）、恢复抛错兜底、新 boot 聚合三条重入路径真机未触发（仅自动化覆盖）。同一 1.2.9 还加固了目录树删除：备份创建失败或不完整的暂存目录清理、过期暂存备份清理、备份裁剪、回滚清理、安装失败回滚以及卸载监督者清理遇到符号链接或 junction 时只删除链接本身，绝不跟随进入目标目录，不删除也不改动目标目录里任何文件的权限；新安装/重装/卸载监督者路径照常工作，清理失败会如实报告（错误/原因/待清理记录）而不是静默吞掉。详见 [CHANGELOG](../CHANGELOG.md) 与 [1.2.9 实测归档](measurements/1.2.9-restart-loop-fix.md)。

为什么是这个范围：两代宿主能做的事不一样。**从 0.3.0-rc.1 起，桌面端宿主没有 `connection.requestRejection`、也没有 `connection.authenticatedUrl`**——它自己按插件声明的 `auth` 字段鉴权，签名访问链接改由 `webserver/entry-url` 事件交给插件。**0.2.2-rc.2（托管 `dsh web`）这两个接口都还在**，但它的 webserver 不认路由上的 `auth` 字段，所以插件在那一代保留自己的准入。插件问宿主它属于哪一代，然后按那一代的规则做事。

0.4.0-alpha 线上又移了两处宿主契约：定时器服务键（0.3.x / 0.4.0-alpha.1 叫 `timer`，0.4.0-alpha.2 叫 `std:timer`）和工作区存储 v3（工作区行只给 `defaultEnvironmentId`，目录在 `tables.environments[id].resources` 里）。自 1.2.7 起插件对两处都做了兼容，详见下文。


## 宿主兼容：只保留下限，从 0.3 一直到 0.4.0-rc.1 及更新版本

**1.2.8 修掉了写得太死的版本闸。** 之前的范围停在 `0.4.0-alpha.2`，所以桌面端升级到 `0.4.0-rc.1` 后，宿主直接拒绝并停用了整个插件——哪怕它要用的运行时接口都还在。从 1.2.8 起 `engines.dsh` 就是简单的 `>=0.2.2-rc.2`：没有上限，也不用维护一张“已验证预览版”的白名单。因为 DSH 的版本匹配会让预发布版参与，这个范围放行所有更新的稳定版或预发布版（0.4.0-alpha.3、0.4.0-rc.1、后续 rc/beta、0.4.0 正式版、0.5.x 及以后）；只有低于 0.2.2-rc.2 的宿主被挡在外面。未来宿主仍可能有真正的接口变化——真发现了就在补丁版里修，而不是一遇到版本号更新就把整个插件预先停掉。

**0.4.0-rc.1 真实实测（2026-12-27）。** 安装 `@deepseek-ai/dsh@0.4.0-rc.1`（启动器报告 0.4.0-rc.1），在隔离的 `DSH_HOME` 中初始化 web profile，以 link 装入这份 1.2.8，启动真实托管 web 实例。宿主接受了清单并激活插件：`GET /__dsh_autorestart/health` → 200，含 `ok:true`、`plugin:"dsh-autorestart"`、`version:"1.2.8"`、`phase:"idle"`、`indexTaps:1`、`pageHeartbeat:true`、`configSchema:true`、`schemastery:"asar-fallback"`。真实页面标题 `DeepSeek Harness`；完整无障碍快照命中侧栏按钮「收工关机：等所有会话收工后关机」；`GET /__dsh_autorestart/sleep` → 200，含 `phase:"idle"`、`armed:false`、`showSleepButton:true`、`gateOnSleep:true`、`countdownSeconds:20`、`dryRun:false`；插件定时器确实在跑（`indexTaps` 有计数、`pageHeartbeat:true`）。宿主真实写出的 `version: 3` 工作区文件（一行工作区只带 `defaultEnvironmentId`，一个环境的 resources 里是目录）被 `registeredWorkspaceDirs()` 读回其工作区目录。已逐条核对 0.4.0-rc.1 自带的升级指引中离开 alpha.2 这一步：`## v0.4.0-alpha.2` 节有 15 条、`## v0.4.0-alpha.3` 节有 1 条。与本插件实际使用面相关的是 agents / timer 两项（均已适配：使用可用的 `ctx.agents` 能力；不注入任何 timer 键、用插件自管计时器）；其余条目涉及客户端命令、滚动标记、Workspace Files、Forge、input trigger、Node PTC、会话搜索、子代理 fork、团队菜单、对话正文宽度变量、CUA helper、多会话 stop，本插件未使用。`v0.4.0-alpha.3` 那一条是 `@deepseek-ai/dsh-llm/types` 的纯类型声明迁移，本 JavaScript 插件不使用。限制：本轮在 0.4.0-rc.1 上验证的是隔离托管 web 界面与只读路由，没有在 rc.1 上重复真实关机/重启验收；alpha.1/alpha.2/0.3.0-rc.5 仍是历史实测。

### 1.2.7 的宿主兼容细节（1.2.8 仍保留）

1.2.7 首次做了这些兼容工作，1.2.8 全部保留：当时声明的是 `>=0.2.2-rc.2 <0.4.0-0 || >=0.4.0-alpha.1 <=0.4.0-alpha.2`，覆盖 0.3 与 0.4.0-alpha.1 / alpha.2，但不覆盖更新的版本。这个上限现在已在 1.2.8 移除。

- **定时器服务键迁移，两边都适配。** 0.3.x 与 0.4.0-alpha.1 的定时器服务注册名是 `timer`，0.4.0-alpha.2 改成 `std:timer`。cordis 的 `inject` 是硬依赖：声明一个宿主没有的键，插件会保持未激活。1.2.7 完全不注入定时器键：上下文能把 `interval` / `timeout` 作为函数提供，就直接沿用；新宿主不允许未注入访问时，插件改用自己的计时器（`unref`，归一个插件生命周期 effect 所有，卸载或热重载时一起清掉）。所以两代定时器键上都能激活，不会因为键名不同在其中一版静默不加载。
- **工作区存储 v3（环境化）也认。** 旧版 `workspace.json` v2 把目录写在 `tables.workspaces[*].path`；0.4.0-alpha 的 v3 行上只带 `defaultEnvironmentId`，目录在 `tables.environments[id].resources` 里第一个 `kind: "dir"` 的资源。1.2.7 两种都读：行上有非空 `path` 先用它，没有才按环境 ID 找目录资源；`tables.workspaces` 与 `tables.environments` 是对象映射或数组都认，读不懂的行跳过、不影响其余行。于是重启后的恢复扫描仍能读到旧版与 v3 登记的工作区主目录（包括没有活会话指向它的 WSL/UNC 项目）。
- **0.4.0-alpha.2 的 npm 安装布局下，配置 schema 也重新解析到了。** 0.4.0-alpha.2 用 npm 安装时，`@deepseek-ai/schemastery` 放在宿主包旁边的 `node_modules` 里，而不是桌面的 `app.asar` 内。1.2.7 现在会从正在运行的宿主入口（位于 `node_modules/@deepseek-ai/dsh/` 下）推导出可信候选：嵌套的或提升到兄弟目录的 `@deepseek-ai/schemastery`，入口按该包自己的 `exports` / `main` 读取；裸 `import` 路径与桌面 `app.asar` / `app.asar.unpacked` 旧路径都保留。真实隔离 web 的 health 读数：0.4.0-alpha.2 为 `configSchema:true`、`schemastery:"npm-fallback"`；0.3.0-rc.5 仍为 `configSchema:true`、`schemastery:"asar-fallback"`；两版宿主日志里都没有「Config schema is unavailable」警告。

### 这一轮真实实例上实际跑了什么

下面的真实读数全部来自 **Windows 上隔离的托管 `dsh web` 实例**（各自独立的隔离宿主目录与 profile，以 link 装入工作树的 1.2.7），只做只读 GET：没有 arm、没有真关机、没有重启桌面宿主，也没有写真实桌面生产数据。

| 隔离 web 实例 | 读数 |
|---|---|
| **0.4.0-alpha.2** | 插件激活。`GET /__dsh_autorestart/health` → 200，含 `ok:true`、`plugin:"dsh-autorestart"`、`version:"1.2.7"`、`phase:"idle"`、`pageHeartbeat:true`、`indexTaps:1`、`configSchema:true`、`schemastery:"npm-fallback"`。真实页面标题 `DeepSeek Harness`；可访问性快照命中侧栏按钮「收工关机：等所有会话收工后关机」；插件欢迎卡正常渲染。同源 `GET /__dsh_autorestart/sleep` → 200，含 `phase:"idle"`、`armed:false`、`showSleepButton:true`、`gateOnSleep:true`、`countdownSeconds:20`、`dryRun:false`。没有引擎/兼容拒绝，没有定时器注入失败，宿主日志里没有「Config schema is unavailable」警告。 |
| **0.3.0-rc.5**（当前 0.3 线回归） | 插件激活。`health` → 200，同样含 `ok:true`、`plugin:"dsh-autorestart"`、`version:"1.2.7"`、`phase:"idle"`、`pageHeartbeat:true`、`indexTaps:1`，以及 `configSchema:true`、`schemastery:"asar-fallback"`。页面快照命中同一个「收工关机：等所有会话收工后关机」按钮，欢迎卡正常渲染；`GET /__dsh_autorestart/sleep` → 200，负载同形（`phase:"idle"`、`armed:false`、`countdownSeconds:20` ……）。 |

**工作区 v3 的真实读数：** 隔离的 0.4.0-alpha.2 宿主实际写出了 `version: 3` 的 `workspace.json`（`tables.workspaces` 为对象映射，行上只带 `defaultEnvironmentId`；`tables.environments[id].resources` 里是 `kind:"dir"` 的目录资源）。用插件自己的 `registeredWorkspaceDirs()` 读那个隔离宿主目录，返回了这个测试工作区的主目录。旧版 v2 的 `path` 形态由自动化用例覆盖；真实实例读到的是 alpha.2 的 v3 形态。

**自动化读数（schema 解析修复后）：** 宿主兼容 + schema 解析专项 `tests 36 / pass 36 / fail 0`；睡眠执行器 + 睡眠测试 `tests 99 / pass 99 / fail 0`；既有 10 个睡眠/检查点/宽限测试文件 `tests 206 / pass 206 / fail 0`；全量 `tests 2197 / pass 2197 / fail 0`，退出码 0。自动化挂载还会把 `DSH_HOME`、`DSH_PROFILE_DIR`、`TEMP` 指向各自的草稿沙箱；跑完后生产 `profile-dir.json` 逐字节不变。

**限制——哪些没跑或没验到：**
- 真实实例只在 **Windows 上隔离的托管 `dsh web`** 上跑过（0.4.0-alpha.2 与当前 0.3.0-rc.5）；这里**没有**在真实机器上把桌面客户端升级到 0.4.0-alpha.2 验证；0.4.0-alpha.1 只有自动化兼容用例覆盖，没有单独起真实实例。
- 隔离 profile 没有账号/API Key，宿主弹出「开始使用」登录框，账号菜单里的设置打不开：**设置区块在两个宿主上都没有实测渲染**；已核对的是侧栏「收工关机」按钮、插件的欢迎卡和只读路由。
- 隔离 web 实例只做了只读 GET：没有点关机、没有触发重启或热重载、没有执行真实关机命令。另外，真机关机再开的一轮是在运行中的 Windows 桌面宿主 0.3.0-rc.5 上经真实「收工关机」完成的，读数见上文「收工关机」一节；0.4.0-alpha.2 没有做真正断电关机验证。

## 它做什么

**一句话：DSH 本体配置或插件的改动（装、卸、改都算）——它让那次改动真正生效，并如实告诉你走的是哪一档。**

这个插件的正事已经不是「重启」了：**重启只是它三条路里最重的一条**。轻的改动热重载一下就行，界面变了让页面自己刷，只有真需要换进程时才排队重启。

**一、一句话让 DSH 本体配置或插件的改动生效（`continuum_apply`）。** 你只说「让改动生效」，插件自己判断该走哪一档：

| 档 | 什么时候走 | 你会看到 |
|---|---|---|
| **重载** | 只是插件代码变了，宿主能就地换掉 | 不用重启，改动立刻生效 |
| **重载 + 刷新页面** | 插件换了、界面产物也变了 | 页面自己刷，**回到原来那个会话**，输入框里的草稿不丢 |
| **排队重启** | 清单变了、要换进程、或重载后验出「文件变了但实例没换」 | 等所有会话空闲才动手，完事把会话接回来 |

返回里有一个 **`did`**，就是这次真正走了哪一档。**`restart-queued` 只表示排进队了，不表示已经重启完。**

**二、重启排成队。** 有会话要求重启时，插件不会立刻掐断还在跑的对话：它等所有会话都空闲了才动手，重启完再把被打断的活接着做完——会话自动恢复，目标（goal）重新上链。多个会话同时要求重启会合并成一次，且每个请求者都会被唤醒。带 goal 的会话不会把重启卡死：等所有**不带 goal** 的会话都停下来后，才解除它的 goal（当前那一轮照常跑完，什么都不丢），重启后自动重新武装。发起重启的会话即使自己没有 goal，重启后也一定会被接回来。

**三、重启前自动备份。** 每次重启前把配置和本地 `link:` 装的插件目录存到 `~/.dsh/storages/dsh-autorestart/backups/`，最多保留 `maxBackups` 份（默认 2，范围 2–10），旧的和不完整的会被清理。某个旧快照删不掉时（例如里面有文件被占用），会在 health 的 `backupHygiene.error` 里如实报出来，不会假装已清掉——所以份数可能暂时超过上限。

**四、清掉登录 cookie。** 桌面客户端每启动一次就多一枚 `dsh-auth-*` 通行证，攒多了请求头超过约 16 KB，服务器回 431，客户端只报 `Web authentication failed`。插件在每次重启前把这些过期凭证清掉，结果写进 `last-cookie-clear.json`。

**五、重启结果如实记账，没能力就当场说做不到。** 每次重启都会留下一行记录，连**「进程到底换没换」**一起记：`bootId`/pid 前后对照，换成「换了 / 没换 / 判不出来」三档之一。结算不了就写「判不出来」，**不冒充「没换」**。于是「说重启成功、其实没重启」这种事，一条过滤就能捞出来（`falseSuccess: true`）。

反过来也修了：这台机器**根本没有重启手段**时，以前会先答应你「已排队」，等到真要执行才发现没手段，于是回滚、什么也没发生。现在这道判断**提前到排队之前**——没手段就不排队，直接说做不到，并点名缺哪个设置（该配重启命令，还是该给桌面程序路径）。

另外还有**收工关机**：左侧栏底部的月亮按钮，等所有会话收工后在屏幕上倒数，然后关掉整台电脑。它的意愿是一张**一次性票根**：发关机命令之前先作废并确认写盘，命令一旦发出就不再自动重关，而且只认同一次系统开机。详见下文[「收工关机：一次性意愿，只在同一次系统开机内有效」](#收工关机一次性意愿只在同一次系统开机内有效)。

**4. 你走了以后，它不再弹卡问你。** 收工关机的倒数期间，那些「要你拍板」的工具会被拦下来：模型会被告知你已经离开、问题该写进回复正文、继续做你已点头的事。把设置页里的开关关掉就一切照旧。它只影响「提问」这一类工具——写文件、跑命令、派活都不受任何影响——也不会往对话里加任何常驻内容：唯一的文字就是一张被拦下的卡换回来的那一句。

**而且它记住了桌面客户端的窗口。** 客户端每次都按写死的 1280x820 打开主窗口，从不把你选好的尺寸写回去。这个插件把窗口**位置、尺寸和最大化状态**记下来，下次启动时照旧放回去——**默认开启，不用配置**。它**只在 Windows 桌面客户端里生效**：平台是 Windows，且宿主是桌面壳拉起来的那个（IPC 通道 `process.send`）。托管的 `dsh web` 没有这条通道，macOS 和 Linux 的桌面客户端平台就不是 Windows——**这两种情况下它不注册、不写文件、也不报错**。[细节](#窗口记忆桌面客户端的窗口位置尺寸与最大化状态)。

## 它不做什么

- **不监视宿主**：它不会在后台一直盯着宿主，只在**重启结束那一刻**记一笔（进程换没换、耗了多久），记完就不管了；也不会因为记到「没换」就自己再重启一次——那要你或模型再发话；
- **它自己不会把备份放回去**：备份只给你手工查看或回滚，插件绝不会在你不知情时改写配置或插件（唯一例外是你自己装了「开机自启」守护——那个独立进程会在宿主起不来时回滚上次快照）；
- **没有需要手工跑的东西**：起不来就用 DSH 自己的崩溃对话框，或重装插件。

## 给 agent 用的工具

| 工具 | 作用 |
|---|---|
| `continuum_apply` | 让磁盘上的改动生效：宿主重载换掉的插件，确实需要时才排队一次优雅重启（等所有会话空闲）；**档位留空**，重载/刷新/重启由宿主判断，自己不要指定（只有用户明确要求某一档时才填）。调用它不需要先征求同意。返回里有一个 **`did`**：这次到底走了哪一档——`reload` / `reload+refresh` / `restart-queued` / `nothing`。**`restart-queued` 只是排进队了，不是重启完成**。队列里已经排着一次重启时，调用它会 **join** 那一轮：把本会话登记进这一轮重启要唤醒的会话里，重启后它会被唤醒来检查结果。**只读状态不会 join**——等一次重启 ≠ 被它唤醒。返回里还有 **`willResume`**：这次重启之后**本会话**会不会被唤醒。只有本会话登记在这一轮里才是 `true`；别人排的重启不带着它，这时答案是「不会」，不会给你一个兑现不了的承诺 |
| `continuum_status` | 看阶段、代号、排队中的请求、被哪个会话挡住。每个会话还带 **`youWillBeResumed`**（这次重启会不会唤醒它）和 `resumeHint`（不会时下一步怎么办）。另有两个字段说「这个进程还欠什么」和「上一次调用做了什么」：**`processNeeds`**（待办账本，每个插件一条，带 `kind` / `reason` / `firstSeen` / `reportedBy`）与 **`lastApply`**（上一次 `continuum_apply` 的结论，带 **`stale`** / `staleReason`，告诉你那份记录还是不是当前这个实例写的） |
| `continuum_cancel_restart` | 撤回排队中的请求（`scope: "mine"` 或 `"all"`） |
| `continuum_park_goal` | 解除 goal，让排队中的重启能过闸 |
| `continuum_recover_now` | 立刻重试重启后的恢复 |
| `continuum_handoff` | 把超上下文的会话交接给新会话 |
| `continuum_abort_agent` | 中止某个会话**正在跑的这一轮**（走宿主自己的取消接口）。该会话排队中的活默认保留 |
| `continuum_supervisor` | 查看或安装「开机自启」的守护 |

## 什么改动路由到哪一档

`continuum_apply` 不填 `mode` 时，档位由插件自己判断。下面是判断的全部规则，以及每一条的依据：

| 你动了 DSH 的什么 | 路由到 | 为什么 |
|---|---|---|
| 插件的宿主代码（`index.js` / `lib/*.js`） | **重载**（界面产物没变就**不刷新**） | 宿主热重载能换掉；界面产物一个字节没变就不必刷 |
| 插件的界面代码（`client.js`、样式） | **重载 + 刷新页面** | 界面产物变了，页面要重新加载才能拿到新的 |
| 插件的 `package.json` | **排队重启** | 加载器只在启动时读一次清单，热重载换不掉 |
| 装了 / 卸了插件 | **重载 + 刷新页面** | 客户端图有条目新增或消失 |
| 宿主自己的代码 | **排队重启** | 宿主报告「这个模块在静态依赖图里，热重载换不掉」 |
| 不在插件树里的模块 | **排队重启** | 宿主报告「不在插件树内」 |
| 宿主比文件没比完，说不准哪些模块变了 | **排队重启** | 宿主报告「文件比较没能完成」 |
| 插件包被挪到别的目录 | **排队重启** | 宿主报告「包被挪了」 |
| 这台宿主没有热重载 | **排队重启** | 探测不到热重载服务 |
| 重载后文件变了但实例没换 | **升级为排队重启**（只升级一次） | 热重载没真的换掉，重启才能换 |
| 安装副本与源目录内容不一致 | **先重装，不排队重启** | 重启装的还是旧副本 |
| 读不到界面产物图 | **重载 + 粗判刷新**（有插件被换就刷），返回里明说是粗判 | 不知道产物变没变，保守处理 |

这张表背后有三条：

1. **重载永远先做** —— 重启只在宿主明确说「换不掉」时才排上。
2. **刷新只在界面产物真的变了才做** —— 省掉一次闪屏和输入框草稿丢失。
3. **想要某一档可以直接指定** —— `mode: "reload"` / `"refresh"` / `"restart"`，不填就是自动路由。

> **一条限制，明说：**「副本漂移」这条判定**只对本机 `link:` / `file:` 安装的插件有效**（你自己写的、或本机 link 的）。**从市场装的第三方插件（版本号规格）进不了这条判定** —— 它没有源目录，宿主跑的就是它自己装的那份。实测：托管 web profile 的 7 个插件里，5 个是 `link:`、1 个是版本号规格、1 个是 https 安装包。

### 插件是怎么被认出来的

上面那张表里有两条要先知道**说的是哪个插件**才判得了：「改的 `package.json` 是不是这个插件的？」「重载到底有没有把实例换掉？」
宿主给插件起的名字不总是包名，所以插件是这样被认出来的：

- **按磁盘上的真实包名认**：读宿主加载它那个目录里的 `package.json`，取里面的 `name`。
- 宿主给的名字（`include:<配置行 id>`）只作为**最后的兜底** —— 配置行 id 是人手写的，不保证等于包名。
- 所以**配置里的 `id` 写成什么都能认出来** —— id 跟包名对不上，不会再让某条判定静默失效。

## 配置项

设置页写的就是这些，默认值取自代码。

| 键 | 默认 | 含义 |
|---|---|---|
| `restartMode` | `app` | `app` = 让桌面客户端自己重开；`command` = 执行你给的重启命令 |
| `restartCommand` | `''` | `restartMode` 为 `command` 时用的命令，支持 `{pid}` `{ppid}` `{app}` 占位符 |
| `settleMs` | `2000` | 宿主必须安静多久才允许开始重启 |
| `restartGraceMs` | `0` | 最后一个会话空闲后额外等多久才真正重启——**下拉框：0 / 5 / 10 / 20 / 30 / 60 秒**；`0` = 不额外等 |
| `queuedGraceMs` | `60000` | 排队中的收件箱消息最多挡多久；**正在跑的会话在任何设置下都照样挡路** |
| `marketStatusUrl` | `''` | 插件市场在哪里报告「我正在装东西」。空 = 本宿主自己的状态路由（`/dsh-market/status`）。只读——探针从不写任何东西 |
| `marketProbeTimeoutMs` | `800` | 一次市场探针最多花多久（毫秒；可以调短，绝不能调过 800） |
| `marketProbeIntervalMs` | `1500` | 等待重启期间多久问一次市场（毫秒） |
| `marketInstallCooldownMs` | `15000` | 市场说「装完了」之后还要再等多久，用来跨过它队列里两次操作之间的空档（毫秒） |
| `pluginFilesWatch` | `true` | 插件目录在变的时候也等——`package.json`、`pnpm-lock.yaml`、`node_modules` 和 `node_modules-link`。这覆盖了根本不走市场的安装：手工 `pnpm add`，或宿主自己的插件管理器 |
| `pluginFilesStableMs` | `15000` | 插件文件要多久不动才算「装完了」（毫秒）——设置页是下拉框：**5 / 10 / 15 / 30 / 60 秒**；误报会在这个窗口之后自己消失 |
| `pluginFilesMaxBlockMs` | `300000` | 一次文件变动最多能挡住重启多久，免得卡死的安装把宿主钉住（毫秒）——设置页是下拉框：**5 / 10 / 30 / 60 分钟**（最短就是 5 分钟） |
| `forceRestartWhenBusy` | `false` | 不等空闲、直接打断正在跑的对话；默认永不打断任何会话 |
| `deferPollMs` | `3000` | 等会话空闲时的轮询间隔 |
| `relaunchDelaySeconds` | `2` | 脱离的 helper 在杀掉应用之前等几秒 |
| `restartWindow` | `background` | 重启命令脚本怎么拉起：`background` = 不出窗口、不抢焦点（**这一版起是默认**）；`foreground` = 那个可见的控制台窗口。老配置里已经显式写着 `foreground` 的仍然保持前台——只有缺这个键或值读不懂时才回落到 `background` |
| `backupOnRestart` | `true` | 每次重启前先比对，有变化才存一份存档；默认保留 2 份，超出自动删最旧的；关掉这个开关既不比对、也不产生存档 |
| `backupIncludePlugins` | `true` | 存档里也包含插件，分三类：**你自己写的插件**、以及从线上下载后**又本地改过（做过本地化）**的插件——连文件一起拷，回退时能原样还原；其余**原样安装的线上第三方插件**只记下名字和版本，不拷文件，它们由插件作者维护，出问题重装一次即可（本机带文件约 117 MB、多约 3 秒） |
| `maxBackups` | `2` | 保留几份存档（2–10）。下拉框现在是**「重启前备份」下的第三行从属项**，不再在「备份信息」折叠里；超出这个份数就删最旧的，把份数调小会先问你要删掉几份 |
| `restartCommandTimeoutMs` | `30000` | 重启命令最多让插件等多久（毫秒） |
| `showSleepButton` | `true` | 显示收工关机按钮 |
| `gateOnSleep` | `true` | 收工关机的倒数期间，拦住「向用户提问」这类工具。默认开；关掉它连闸都不注册 |
| `sleepCountdownSeconds` | `10` | 关机前倒数几秒——**下拉框：0 / 10 / 20 / 30 / 60 秒**。`10` 只是「从没设置过这一项」的实例拿到的默认值：profile 里已经存着 `20`（或 `30`、`60`）的，读到的仍是自己的值，**不做迁移、也不覆写** |
| `sleepCommand` | `''` | 覆盖默认的关机命令 |
| `resumeOnBoot` | `true` | 重启后恢复被打断的会话 |
| `recoveryParticipants.enabled` | `false` | 是否**叫**那些登记成恢复参与方的插件。默认关——登记与广播照常发生，所以别的插件可以先装好、先登记，等你打开这个开关。不影响内置的第三方插件 `@nanmicoder/dsh-agent-teams` 恢复 |
| `agentTeamsResume` | `interrupted-only` | 重启后恢复第三方插件 `@nanmicoder/dsh-agent-teams` 的哪些团队：`off` = 完全不碰；`interrupted-only`（默认）= **只恢复被这次重启打断的团队**；`always` = 所有有未完成工作的暂停团队，**连不是这次重启打断的也试**。三个档里，你手动停掉的团队、还没批准的计划都永远不碰 |
| `recoveryDelayMs` | `6000` | 第一次恢复前等多久 |
| `maxResumeAttempts` | `2` | 每个会话最多尝试几次恢复（跨重启累计） |
| `maxSessions` | `4` | 一次启动最多恢复几个会话 |
| `continuationText` | `''` | 覆盖默认的续接提示文本 |
| `stateFile` | `''` | 检查点文件路径；空 = `<DSH_HOME>/storages/dsh-autorestart/state.json` |
| `autoReloadPage` | `true` | 重启后自动刷新页面 |
| `blockManualRestart` | `true` | 拦下 agent 用命令手动杀掉/重启 DSH，并引导它改用 `continuum_apply`（不填档位，由宿主判断要不要重启）|
| `healthPath` | `/__dsh_autorestart/health` | 健康检查路由：启动代号、pid、阶段、自检标志 |
| `enabled` | `true` | 关掉整个插件 |
| `watchEnabled` | `true` | **插件清单监听**：宿主稳定后比对一次插件提供的工具/界面模块/包，报告这次没起来的那些——它只报告，不自动修 |
| `watchDelayMs` | `8000` | 监听在启动后等多久再读 |
| `deferSoftMs`、`deferHardMs`、`deferPolicy` | `300000` / `900000` / `auto` | **已弃用——读入但完全无效。** 待重启没有截止时间；仅为兼容旧配置文件保留 |

上面八个键里，`restartWindow`、`pluginFilesWatch`、`pluginFilesStableMs`、`pluginFilesMaxBlockMs` 四个在设置页
有对应控件，位置在**更多设置**块里；四个 `market*` 键是纯配置键、设置页没有控件，见下面的「更多设置」。

### 设置页

整页一行一件事：**标题在左、控件在右**，说明统一折进**「查看说明」**里，页面才不至于变成一堵字墙。凡是
「开 / 关」这类行，控件都是**滑动开关**，不是勾选框。控件列足够宽（260 px，下拉最小 200 px），像
*后台运行（不出现窗口，也不抢焦点，默认）* 这种长选项会完整显示，不会被挤断。

只在上面那一行开着时才有意义的行，会画成那一行的**从属项**：缩进在它下面、跟一道淡竖线，上面那行关掉时
**变灰、控件不可用**。

| 分组 | 里面有什么 |
|---|---|
| **重启相关设置** | 重启前的等待、**重启前备份**（它下面有**两行从属项**：**备份包含已安装插件**、**保留份数**），以及**「备份信息」**折叠（只读） |
| **关机相关设置** | 收工关机的倒数秒数，以及它下面那一行：**我不在的时候，别弹卡问我** |
| **更多设置** | 独立成块、**默认收起**：重启命令脚本运行方式，以及插件目录看门狗 |
| **遇到问题** | 诊断信息，以及一个「报告问题」按钮：复制诊断并打开预填好的 GitHub issue —— 不含访问令牌、不含密钥 |

**「重启前备份」说的是它实际怎么干活**：每次重启前先比对 DSH 配置和它下面两行覆盖的插件，**有变化才新建一份存档，没变化就沿用最近那份**。**默认保留 2 份**，超出自动删最旧的——这个份数在**「保留份数」**里改，也就是这一组的第三行。关掉这个开关时**不做比对，也不产生存档**。存档**不会自动还原**：要回退，去**「备份信息」**里点那个按钮。

**「备份包含已安装插件」把插件分成三类**：

- **你自己写的插件**，以及从线上下载后**又本地改过（做过本地化）**的插件——**连文件一起拷**，回退时能原样还原；
- 其余**原样安装的线上第三方插件**——只记下**名字和版本**，不拷文件；它们由插件作者维护，出问题重装一次即可。

这个分法不是文案发明：`lib/backup.js` 确实把手写的 `link`、本地化的 `localized` 与其余 `thirdParty` 分开处理，而 `localized` 是连文件一起拷的。

**「备份信息」** 是展示「备份了什么」的那个折叠：现在有几份、占多少空间、什么时候会备份、每份带时间与一个「回退到这一份」的按钮、备份路径与复制按钮。这一版起它**只剩只读内容**——**「保留份数」下拉框已经从折叠里挪出去**，变成**「重启前备份」下的第三行从属项**，份数在那边改。它**默认收起**——只有「这次启动是系统回滚过」的时候会自己展开，并在标题上写明，因为回滚是唯一不能藏起来的事。

**「上次重启」那一行已经从页面上撤掉了**：上次真正用的是哪个拉起方式（`wscript`、PowerShell 回落、前台窗口）宿主照旧报出来——它在状态数据里、也在诊断信息里——只是不再占设置页的地方。

### 更多设置（「更多设置」）

独立成块，位置在**「关机相关设置」之后、「遇到问题」之前**，**默认收起**——不点标题就只看得到标题本身。

| 页面上的标题 | 键 | 控件 |
|---|---|---|
| **重启命令脚本运行方式** | `restartWindow` | 下拉框：*前台运行（会短暂出现一个窗口）* ／ *后台运行（不出现窗口，也不抢焦点，默认）* |
| **装插件时先不重启、不关机** | `pluginFilesWatch` | 滑动开关 |
| **等待插件没有文件改动多少秒，就算装完** | `pluginFilesStableMs` | 下拉框：5 / 10 / 15 / 30 / 60 秒 |
| **最多等插件安装多久** | `pluginFilesMaxBlockMs` | 下拉框：5 / 10 / 30 / 60 分钟 |

后两项是上面那个开关的**从属项**：它们缩进画在开关下面，开关关掉时**变灰、下拉不可用**；开关那一行自己也
写着这句话——「关掉上面那个开关时，这两项不起作用。」

一个不在选项里的值不会被改写：它会作为**「当前值」**出现在下拉框里，老配置照旧能用，直到你自己选一个。

**这一版起默认是后台运行。** 重启命令脚本以前是前台跑的，那个控制台窗口会在宽限等待期间一直亮着。老配置里
已经显式写着 `foreground` 的仍然保持前台——默认值只负责补上缺失或读不懂的值。重启的其它部分一处没动：
等待、空闲闸、杀整棵进程树、清 cookie、重新拉起，顺序和语义都一样。这台电脑不让运行这类小脚本时，会改用
隐藏的 PowerShell 跑同一条命令，并把原因写进重启报告。

四个**市场探针**键——`marketStatusUrl`、`marketProbeTimeoutMs`、`marketProbeIntervalMs`、
`marketInstallCooldownMs`——在设置页**没有控件**：它们是配置键，写在 profile 行里、或走配置接口改。上表里的
默认值就是探针真正用的值。

## 收工关机：一次性意愿，只在同一次系统开机内有效

月亮按钮武装的是一张**一次性的关机票根**。从 1.2.7 起，票根在发关机命令之前就先花掉，而且只在武装它的那一次系统开机里算数。

- **先作废并确认写盘，再发命令。** 倒数结束、门禁放行、并且不是试运行（dry-run）时，插件先把「要关机」的意愿清掉，用严格同步写入（写入、落盘、改名，再读回来逐字段核对）确认成功，然后才发关机命令。严格写盘失败时**一条关机命令都不会发**：磁盘上的意愿保持原样，内存里的意愿回滚成仍然武装、回到等待，也不写「已清除 / 已完成」这类记录；状态会说明没能把关机意愿落盘、未执行关机命令，等落盘恢复后会继续。
- **命令一旦发出，票根就作废；结果未知也不自动再关。** 命令真的启动之后，不管是正常退出（退出码 0）、被系统信号杀掉、等了一会儿还在跑，还是根本观察不到结果，都按已消费处理：不自动重发，命令已经发出就不再试备用命令，之后 DSH 重启或重载也不会让它复活。结果未知只提示「已发出关机命令，结果未知；不会自动再关」，不会让你再点一次。只有两类算失败：明确没能启动（主命令和它后面所有备用命令都起不来），或者关机命令跑起来后被系统拒绝（非零退出码；一旦被拒绝就不再试备用命令，拒绝优先于未启动）。只有这两类会提示电脑还开着、可以再点一次月亮按钮，而且同样不会自动重试。试运行（dry-run）一条命令都不发，只报告本来会执行什么；它的票根由控制器作废，并记一条 `dry-run` 记录。
- **只在同一次系统开机内有效。** 存下来的意愿带着格式版本和武装时的开机会话身份。同一次系统开机内，DSH 正常重启或热重载之后，还没花掉的意愿照旧恢复、继续等所有会话收工，然后关一次；整机重启或关机再开、开机会话身份变了，或者读不到身份，就不恢复：清掉意愿，记一条过期 / 旧记录原因。Linux/WSL 上这个身份来自内核的开机 ID；Windows 和 macOS 上没有可直接读取的开机 ID，用系统运行时长反推开机时刻，比较时留 2 分钟容差，并核对武装时间不早于本次开机（留 2 秒余量）——它是估算，不是精确标识。最坏的情况只是把同一次开机内的记录误判成「换了开机」而不恢复，不会造成多关。
- **旧记录和坏值不再自动兑现。** 旧版留下的、没有格式版本标记的「已武装」记录，无论写的是什么，都不会被自动恢复成待执行的关机，只会被清掉并留一条旧记录原因；版本不认识、关键字段非法的记录要么整条丢弃、要么按身份不可用拒绝恢复，都不会武装。
- **记录文件分得清「已提交、结果待确认」与最终结果、过期。** `last-sleep.json` 现在分阶段写，具体字段见下文[「`last-sleep.json` 里记了什么」](#last-sleepjson-里记了什么)。这份记录只是旁证，不是闸门：票根已经用严格写入花掉之后，已提交 / 最终记录写失败只记告警，不会改变安全结论。
- **顺手清理自家遗留的临时记录文件。** 插件激活时、以及每次写新的 `last-sleep.json` 记录之前，只清理状态目录顶层的自家临时记录：名称精确匹配 `last-sleep.json.tmp-` 后跟 12 位小写十六进制的普通文件。不递归，不删目录、符号链接、正式的 `last-sleep.json`、`state.json.tmp-*` 或任何别的文件；清理失败只告警，不影响关机流程；记录写入失败时也会尽力清掉自己刚建的那个临时文件。
- **命令前的门禁没有变。** 还有人没忙完、插件正在安装、有待执行的重启、或者还有目标在跑时，关机被挡下：意愿保留、票根不花、什么都不启动、也不写最终记录。

**本轮验证过的内容：** 发布前用自动化测试和故障注入验证过——在隔离沙箱里用假 spawner，包括假关机命令刚启动就强杀插件进程。提交后的 1.2.7 被运行中的 Windows 桌面宿主（0.3.0-rc.5）加载后，又于 2026-12-26 23:48 经「收工关机」在真实机器上正常关机一次：Windows 事件 1074 与插件记录吻合（`phase:"final"`、`reason:"shutdown-completed"`、`confirmed:true`、`verdict:"executed"`、`exitCode:0`）。2026-12-27 07:15 重新开机、07:21 DSH 启动后状态读到 `sleep:null`，没有第二次关机事件，启动恢复记录失败 0 条。真机关机验证只覆盖 Windows 桌面 0.3.0-rc.5 宿主；0.4.0-alpha.2 只在隔离托管 web 上验证过，没有做真机关机验证。

## 重启前会等什么

重启是排队，不是硬切。闸门会等还在进行的活——**收工关机**（月亮按钮）等的是同样这三样，外加一样，因为关机把
一次安装拦腰截断，比重启还狠。

| 等什么 | 怎么判 | 你会看到 |
|---|---|---|
| **所有会话都空闲** | 插件问宿主哪些会话还在跑。排队中（没人认领）的收件箱消息最多挡 `queuedGraceMs`；**正在跑的会话**任何情况下都照样挡 | 重启继续排队；`continuum_status` 会点名挡住它的会话，**待重启面板把它们列成可点条目**——点一下就跳到那个会话 |
| **插件市场装完** | 只读一次 `GET` 市场的状态路由（`/dsh-market/status`）：`busy` 或 `active` 就是「在装」。读不到的答复——超时、404、非 2xx、body 不是一个对象——一律算**「没在装东西」**，重启照旧往下走 | 重启胶囊上出现一颗药丸（「等插件市场装完插件后再重启」）；侧栏小圆点的 tooltip 说同一句话 |
| **插件目录安静下来** | profile 里的 `package.json`、`pnpm-lock.yaml`、`node_modules`、`node_modules-link` 会被取指纹；指纹还在动，重启就等。这能抓住根本不走市场的安装：手工 `pnpm add`，或宿主自己的插件管理器 | 重启胶囊上出现一颗药丸（「等插件装完再重启」） |
| **还在跑的目标**（只对关机） | 目标算「在跑」的条件是：仍然**武装着**、没到终态（`paused` / `blocked` / `complete` / `completed` / `done`）、轮次还没用完。暂停的、被缴的、做完的目标都不会挡住机器 | 关机被挡住，并点名是哪个目标还在做 |

两个「安装」类的等待都有上限，所以坏掉的信号不会把宿主永远钉住：

- **市场**：一次「在装」的答复最多只记 `marketInstallCooldownMs`（默认 15 秒），而且**只在市场完全联系不上的时候**
  才保留；超过这个窗口，市场就算空闲。
- **插件文件**：一次文件变动最多挡 `pluginFilesMaxBlockMs`（默认 5 分钟），而且只有「最后一次变动距今不到
  `pluginFilesStableMs`（默认 15 秒）」才算「还在变」。

两个探针都是只读的：一次 `GET`、不带 body、不重试、什么都不写。

## 别的插件能一起恢复吗

**能——而且不需要认识这个插件。** 恢复阶段结束时，插件会在事件 `continuum/recovered` 上**每次宿主启动恰好广播一次**——哪怕这次没有会话需要恢复：「阶段结束了」本身就是一件值得说的事，等这个事件的人不能永远等下去。载荷里写着哪些会话被打断、哪些接了回来。

别的插件通过可选服务 `continuumRecovery` 参与，只有一个方法：`registerParticipant({name, order, recover})`。参与者按 `order` 排，**小的先跑**；**参与者抛错只是一条警告**——会话已经接回来了，一个恢复不了自己状态的插件不会把这件事抹掉。（从外面注册的参与者要等 `recoveryParticipants.enabled` 打开才被叫；它默认是关的。）

**内置的第三方插件 `@nanmicoder/dsh-agent-teams` 恢复走的就是这条。** 默认只恢复**被这一次重启打断**的团队：你手动停掉的团队、还没批准的计划，永远不碰。**自 1.2.11 起，团队暂停归还收口到本轮：** 只有本轮确认暂停的团队才是候选（旧的“上一代也算”窗口已删除）；本轮重启回来后归还一次并把这行账本标记已归还（`returnedAt` / `returnedBootId` / `returnedReason`），以后新一轮或同一代第二次启动都不会再唤醒它。本轮被取消 / 撤回 / 失败 / 被新请求取代时，立即经 AgentTeams 自己的 resume 路由归还本轮暂停的团队并标记已归还，防止永远暂停；`join`、热重载与启动自身对旧请求的结清不释放团队。**目标归属——本插件缴械 / 暂停了哪些目标、又如何归还——完全不变。** 自 1.2.10 起，本次重启确认暂停的团队队长即使没有检查点条目、没有宿主目标、也不是发起者，也会进入启动唤醒候选；归还程序对每个选中的队长最多等 30 秒（每 500 ms 轮询一次）上线，再经 AgentTeams 自己的入口恢复团队，等满上限仍不在线才记 `captain-not-live`。装有 AgentTeams 时，给队长的续跑提示改为插件自动恢复团队：队长只用 `agent_teams_status` 确认，运行中就继续，仍暂停就等几秒再看，不要自行调用 `agent_teams_resume`，仍未恢复就如实报告团队名称和状态；普通会话提示不变，`continuationText` 覆盖仍优先。

**工作区发现同时认两种登记格式（1.2.7）。** 恢复扫描读已登记的工作区时，既认旧版 v2 的行（`tables.workspaces[*].path`），也认 0.4.0-alpha 的 v3 行：工作区行只给环境 ID（`defaultEnvironmentId`），目录在 `tables.environments[id].resources` 里第一个 `kind: "dir"` 的资源；对象映射和数组两种表结构都读，读不懂的行跳过、不影响其余行。在隔离的 0.4.0-alpha.2 web 实测里，宿主真实写出的 v3 `workspace.json` 被插件自己的读取函数读回该工作区目录。

## 它把文件写在哪

| 路径 | 内容 |
|---|---|
| `~/.dsh/storages/dsh-autorestart/state.json` | 启动代号、阶段、每个会话的重启状态 |
| `~/.dsh/storages/dsh-autorestart/backups/<时间戳>/` | 一份快照的 `config/` + `node_modules-link/` |
| `~/.dsh/storages/dsh-autorestart/last-cookie-clear.json` | 上次清掉了几枚凭证 |
| `~/.dsh/storages/dsh-autorestart/access.json` | 插件监听的本地端口与令牌 |
| `~/.dsh/storages/dsh-autorestart/last-sleep.json` | **收工关机的意愿记录**：发命令前先写的已提交记录（已发出、结果待确认）、带最终结果的记录，或者跨开机 / 旧记录 / 坏值没有恢复的过期记录。阶段、原因与字段见下文[「`last-sleep.json` 里记了什么」](#last-sleepjson-里记了什么) |
| `~/.dsh/storages/dsh-autorestart/last-restart-verdict.json` | **最近一次**重启的结论：成没成、耗了多久、进程换没换（`bootId` 前后对照） |
| `~/.dsh/storages/dsh-autorestart/restart-history.jsonl` | **重启账本**：一次重启一行，最多留 200 条 / 1 MB。每行带「进程到底换没换」和「结算的是哪次请求」 |
| `~/.dsh/storages/dsh-autorestart/desktop-window-state.json` | **桌面窗口的几何**（窗口记忆）：位置、尺寸和最大化状态（仅桌面客户端） |
| `~/.dsh/storages/dsh-autorestart/last-apply.json` | **上一次 `continuum_apply` 的结论**：做了什么、换掉了哪些插件、结算的是哪次请求、抛错时抛了什么。**原子写**（先写临时文件再改名），所以读的人不会读到半条记录。带两代身份——`bootId`（哪个进程）和 `pluginUid`（这个插件的哪个实例） |
| `~/.dsh/storages/dsh-autorestart/apply-history.jsonl` | **应用账本**：一次 `continuum_apply` 一行，追加写。最多留 200 条 / 512 KB——超了就用最后几行重写一遍，所以长跑的宿主不会把它撑爆 |
| `~/.dsh/storages/dsh-autorestart/last-recovery.json` | **上一次恢复的记录**：哪些会话被打断、哪些接回来了、叫了哪些参与方、哪些参与方失败了。恢复流程正常跑完就会重写（哪怕这次没什么要恢复）。如果进程在写之前就被杀，留下的还是上一次的记录——读的时候按里面的 `bootId` 和 `generation` 跟当前这一次启动对一下，不要把上一次的失败当成这次的 |

**这三份能删吗**：能，它们是运行记录，不是状态。`state.json` 才是重启周期的权威——删掉任何一份，插件会在下一次调用时自己写回来（下一次 apply 写结论，下一次启动写恢复）。删掉丢的是历史：`apply-history.jsonl` 丢的是以前那些次调用的记录，另外两份丢的是上一次运行的结论。插件自己**不拿它们做判断**——它们是给你读的。

**账本怎么用**：想知道有没有哪次「说成功、其实进程没换」，看每行的 `falseSuccess` 字段——`true` 就是。三种答案分开记：换了（`true`）/ **没换**（`false`）/ **判不出来**（`null`，例如还在排队、或宿主没报 pid）。**判不出来故意不等于没换**：把不知道说成没发生，等于又造一个假结论。

### `last-sleep.json` 里记了什么

`last-sleep.json` 是收工关机意愿的旁证记录，不是闸门。从 1.2.7 起它分阶段写：

| 阶段 | 什么时候写 | 写了什么 |
|---|---|---|
| **`submitted`** —— 已提交、结果待确认 | 严格写盘确认意愿已清掉之后、关机命令启动之前（最佳努力）。 | `reason: "shutdown-submitted"`，`at`、`armedAt`、`countdownSeconds`、`hostSession`、`command`、`args`、`confirmed: false`、`verdict: null`。它只表示票根已经花掉、命令即将发出，绝不表示已完成。如果进程此刻被杀，文件就停在这个阶段：已发出、结果待确认。 |
| **`final`** —— 最终结果 | 命令的结果回来时（或未消费的意愿被取消、试运行时）。 | `reason`：`shutdown-completed`（退出码 0）、`shutdown-unknown`（已发出但结果未知：被信号杀、仍在跑、观察不到结果）、`shutdown-failed`（明确没启动，或被系统拒绝）、`dry-run`、`cancelled`；并带 `verdict`（`executed` / `unknown` / `refused` / `not-started` / `dry-run` / `cancelled`）、`confirmed`、`exitCode`、`error`、`finishedAt`、`at`，意愿元数据（`armedAt`、`countdownSeconds`、`hostSession`），涉及命令时带 `command` / `args`；运行结果报告了的话还保留 `stillRunning: true` 或 `observed: false`。 |
| **`stale`** —— 没有恢复 | 开机或重载时读到已武装的意愿，但不兑现：换了系统开机、身份读不到、旧版记录、版本不认识、坏值。 | `reason`：`expired-host-session`（换了开机，或武装时间早于本次开机）、`host-session-unknown`（记录里或当前读不到可用身份）、`legacy-version`（旧版无版本标记的记录）、`unsupported-version`、`bad-value`；并带精确的 `cause`（`host-session-changed`、`missing-host-session`、`host-session-unknown`、`legacy-version`、`unsupported-version`、`bad-value`）、`at`、`armedAt`、`countdownSeconds`、`hostSession`。它绝不写成已完成或已清除。 |

- 文件停在 `phase: "submitted"`（或 `final` 记录的 `verdict: "unknown"`）**不代表电脑还开着**：它只表示命令已发出、结果没有确认。这两种情况下票根都已作废，不会自动再发。
- 未消费的意愿（取消或试运行）只有在清意愿写盘确认成功后才写 `final` 记录；确认失败就保留 armed 记录，不写已清除类记录。
- 旧版留下的只有一段 `at` / `reason` / `armedAt` / `countdownSeconds` 的旧式记录（`shutdown-completed`、`shutdown-failed`、`dry-run`、`cancelled`）只是历史；要不要恢复看的是 `state.json`，不看这份旁证。

### 窗口记忆：桌面客户端的窗口位置、尺寸与最大化状态

桌面客户端每次都按写死的 1280x820 打开主窗口，从不把你选好的尺寸写回去。这个插件替你记住：
**窗口位置、尺寸和最大化状态，下次启动时照旧回来。** 没有什么要配的——它**默认开启**，也没有任何
设置能把它关掉或打开。

**它只在 Windows 桌面客户端里生效。** 要同时满足两件事：平台是 Windows，且宿主是桌面壳拉起来的那个
——信号是那个壳交给它启动的 Host 的 IPC 通道（`process.send`）。托管的 `dsh web` 没有这条通道：
桌面 app 自己的 CLI 和 `dsh web` 都是在**同一个进程**里把宿主启动起来的，没有通道可以交给它，
所以答案就是 false。而 macOS 和 Linux 的桌面客户端，平台就不是 Windows。所以网页版实例、
以及不在 Windows 上的桌面客户端，
**既不注册、也不写 helper、也不启动它**，加载行为和以前一模一样。这里没有任何东西是拿端口、环境变量
或文件名猜出来的。

| | |
|---|---|
| **文件** | 插件 state 目录里的 `desktop-window-state.json`（默认 `~/.dsh/storages/dsh-autorestart/`；自定义 `stateFile` 会带着整个目录一起走） |
| **格式** | `{ "rect": { "x": 120, "y": 80, "width": 1600, "height": 1000 }, "maximized": false, "dpi": 96, "savedAt": "2026-12-09T02:58:10.732Z" }` |
| `rect` | 屏幕像素下的矩形；只见过最大化状态时为 `null` |
| `maximized` | 窗口当时被最大化就是 `true`。它**单独**恢复——即使没有 `rect` 也照样恢复：一个你一直保持最大化的窗口没有「普通尺寸」可恢复，但下次它仍然是最大化着回来 |
| `dpi` | 测这个矩形时的缩放（96 = 100%） |
| `savedAt` | 几何是什么时候写下的（UTC） |
| **helper** | 同一目录下的 `window-state-helper.ps1`。缺了就写、变了就重写；state 目录没了，它也跟着没 |
| **怎么盯窗口** | 一个 Windows PowerShell helper——Windows 自带 PowerShell 5.1，所以不用装任何东西、不用编译任何东西。它按进程号找到启动 Host 的那个壳的窗口，在窗口显示之前把记住的几何套上去，窗口一变就把几何写回去 |
| **helper 什么时候退** | 它盯着启动它那个宿主的窗口，宿主没了它就退（它拿到宿主的进程号，每一轮都问一次）——窗口连续 120 次没找到也退（窗口比宿主晚一点出现，一开始找不到是正常的） |

**窗口在模块加载时就先放回去一次。** 宿主在启动一开始就 import 本插件的模块——比 `apply` 早约 45 秒，因为
`apply` 要等别的插件提供的服务。所以模块自己先恢复一次：一个一次性 helper 把记住的矩形和最大化状态套上去，
在 state 目录写 `window-state-restored.json` 后退出。之后 `apply` 起的常驻 helper 看到这个 marker，只观察/
保存，不会第二次应用几何（否则会把你在插件还没加载完时做的改动覆盖掉）。有两点要知道：插件在配置里**被禁用
时也会早恢复一次**（常驻 helper 仍然只在 `apply` 里启动）；自定义 `stateFile` 时，早恢复读的仍是**默认**
state 目录（它在 `apply` 之前拿不到配置），所以头几秒是默认目录的几何，`apply` 之后再换成配置目录的几何。
在真实 Chromium 窗口上用这个 helper 实测：窗口出现 → 矩形应用 770ms → 最大化 1041ms。

**老 `dsh-window-state` 插件的几何，被接管一次。** 那个插件把窗口记在 harness home
（`~/.dsh/desktop-window-state.json`）。本插件第一次启动——自己还没有文件、而老文件在的时候——读它、
写进插件自己的 state 目录，然后把老文件**改名**成 `desktop-window-state.json.migrated`。老文件
**不删**（你可能还想要回来）；改名是为了第二次启动不再重复接管。已经叫 `.migrated` 的那份也会被读进来
——不管是哪一步把它挪走的，里面的几何都照样过来。

**哪份是准的：插件 state 目录里的那一份**
（`~/.dsh/storages/dsh-autorestart/desktop-window-state.json`）。从那以后本插件只读写这一份；harness home
里那份成了备份，不再被读。最大化状态也一起过来：老文件可能是 `rect: null` 配 `maximized: true`，
那个状态下次启动照样把窗口恢复成最大化。

**做不成的时候，它会说一声并让开。** 没有 state 目录、没有 PowerShell、helper 写不出来或起不来——
每一种都记进日志，插件照常加载。窗口还没出现也不算错：helper 会一直找，直到它出现。

## 关于那份备份

它包含**配置文件**（`package.json`、`cordis.patch.yml`、`pnpm-lock.yaml`）和**连文件一起拷的那些插件**——你自己写的、以及你在本机改过的线上插件。**原样安装的线上第三方插件不在里面**：manifest 只记下它们的名字和版本，它们可以用 `package.json` + `pnpm-lock.yaml` 重新装回来。所以它适合「看看以前是怎么配的」「把某个插件版本翻回去」，不是一键重装。

### 备份有多大、体积从哪来

**体积几乎全来自「连文件一起拷」的那几类插件。** 线上第三方插件只往 manifest 里记一个名字和版本，
在磁盘上不占空间。

本机实测（2026-11-11，桌面版；读数来自 manifest 与磁盘）：

> **这些数字的出处**：这一小节的读数出自 **2026-11-11 那一轮的 0.9.6 会话** —— **不是本版测的**。
> **它们的原始输出没有入库到 [`docs/measurements/`](measurements/)，无法补录**：那次实测没有在本轮发生，
> 原始输出也不在本仓里。留下这些数字，是为了说明当时的历史判断，**不是本版复验过的结论**。
>
> 这几个文件里更早轮次（0.9.6 / 0.9.7 / 0.9.9 / 0.9.14 / 1.0.1）的读数同理：`docs/measurements/` 里
> **一份记录都没有**。

| 备份 | 体积 | 文件数 | `links` | `localized` | `thirdParty` |
|---|---|---|---|---|---|
| `2026-11-11T06-36-48-336Z` | **132.1 MB** | **820** | 7 | 0 | 145（只记名字 + 版本） |
| `2026-11-11T04-13-04-262Z` | 129.2 MB | 820 | 7 | 0 | 145（只记名字 + 版本） |

`linkBytes` 是 **138,395,369**——差不多就是这份副本的全部字节。两份备份的**结构完全一样**，只有字节数动了。

那 138 MB 落在哪 —— 被连文件拷的 7 个插件：

| 插件 | 体积 |
|---|---|
| `dsh-codekg` | **118.7 MB** |
| `dsh-goal-guard` | 6.1 MB |
| `dsh-autorestart` | 5.1 MB |
| `dsh-secret-vault` | 1.2 MB |
| `dsh-github-guard` | 0.4 MB |
| `dsh-security-scan` | 0.3 MB |
| `dsh-web-fetch-fallback` | 0.1 MB |

**`dsh-codekg` 一个就占整份备份的约 86%**，而它里面几乎全是它自己的 `data/` 目录（**114.0 MB**）：
`snapshots/` **99.6 MB**（108 个文件，绝大多数是工具自己写的 `run-*.json` 基线）、`graphs/` 11.4 MB、
`runs/` 2.9 MB。那是**工具跑出来的运行数据**，会随使用与工具自己的保留策略涨落。

所以**备份体积会浮动，这是正常的**——它不代表备份出了问题，也不代表漏了插件：体积跟着插件自己的运行数据走。
**要看的是文件数与插件清单**，不是字节总数。

**有两类东西不进备份（0.9.9，2026-11-21）。** 两类都是「能重建的」或「草稿」——恢复后要**跑起来**所需的东西一样不少：

> **这些数字的出处**：这一块的读数（56.8 MB / 2,955 文件、7.3 MB / 358 文件、下面那份 **928.1 MB / 35,187 个文件**，
> 以及初稿那份 50.9 MB）出自 **0.9.9 那一轮（2026-11-21）** —— **不是本版测的**。
> **它们的原始输出没有入库到 [`docs/measurements/`](measurements/)，无法补录**：那次实测没有在本轮发生，
> 原始输出也不在本仓里。留下这些数字，是为了说明当时的历史判断，**不是本版复验过的结论**。

| 不拷什么 | 为什么 | 本机实测 |
|---|---|---|
| `.git` | 能重新拉回来（clone/fetch） | 56.8 MB / 2955 文件（12 个插件合计） |
| `.tmp*` 工作目录 | 天生就是草稿区 | 7.3 MB / 358 文件 |

**其余一律逐文件照拷**——配置、插件源码，**以及插件自己的依赖和运行数据**（`node_modules`、`data/`）。
本机实测一份备份 **928.1 MB / 35,187 个文件**，其中 558.5 MB 是 `dsh-agent-teams` 的依赖、
317.0 MB 是 `dsh-codekg` 的图谱。

**为什么依赖和数据在备份里**（用户 2026-11-21 拍板）：这一版最初的草稿也把它们排除了，一份降到 50.9 MB——
但那样恢复后要先跑一次 `pnpm install` 插件才能起来，`dsh-codekg` 还要重建图谱。用户看到这个代价后明确否决：
**备份要能开箱即用，不是只要小。** 所以体积就是「恢复后直接能跑」的代价。

**清单会如实记下跳过了什么**（`skipped: [{ plugin, name, files, bytes }]`），排除项是写在明面上的，不是暗示。

插件需要保留、但又不是代码的东西，应当放在状态目录（`~/.dsh/storages/<插件名>/`）；那从来不在任何插件树里，
所以在插件层排除 `data/` 碰不到它。

## 平台

| 平台 | 状态 |
|---|---|
| Windows 桌面客户端（`restartMode: app`） | 真机验过 |
| WSL 上的托管 `dsh web`，有 systemd（`restartMode: command`） | 真机验过 |
| Windows 上的托管 `dsh web` | 在隔离 web 实例上验过插件激活、页面入口与插件只读路由（0.4.0-alpha.2 与 0.3.0-rc.5）；没有在那里实测重启/关机 |
| 无 systemd 的 WSL、原生 Linux | 未验 |

macOS、无图形环境的远程 SSH、容器**不在支持范围内** —— 未实测、不支持。逐项能力矩阵见
[platform-matrix.md](platform-matrix.md)。

### 托管版 `dsh web` 里的浮层——指望它之前先读这段

重启 / 关机 / 插件故障这几个界面画在**客户端**槽位 `shell.overlay` 上——「一个横跨整帧的浮层，在每一列之上、
在它们的滚动容器之外」。下面两条事实是对着已发布的包和一个活客户端核对过的，不是推测：

- 那个槽位由共享的 workspace UI 包声明（`dsh-client-ui-workspace/lib/types/client/contract/slots.d.ts`），
  而托管版 web UI 挂的就是它——所以**槽位本身不是桌面版专属**。
- 在桌面客户端上，我们的三项注册都是 `active: true`：`autorestart-plugin-failure`（order 9）、
  `autorestart-restart-overlay`（order 55）、`autorestart-sleep-overlay`（order 60）。这一点是通
  活客户端的 Slot 检查确认的。

**在托管版 web 上，重启的阶段更少，其中一个根本不存在。** 在一个真实例上实测（0.9.5，`restartMode: command`），
每 300 毫秒采一次 `/health?state=1`，覆盖一整次重启——121 帧：

```
waiting      17 frames (~4 s)
DOWN         1 frame          old process gone
restarting    1 frame
DOWN         4 frames         process swap
back          1 frame
DOWN         3 frames
```

**没有 `snapshotting` 这一帧。** 桌面版上备份发生在旧进程退出之前，浮层报的就是它。托管版 web 正好反过来：
旧进程只走 `waiting → restarting`，备份由**新**进程在启动时写，体现在 `firstInstallBackup` 上。所以「正在备份，
含插件」这句话在 web 上**没有任何阶段可以挂靠**——它不是被藏起来了，是那里根本不做这件事。

备份本身在 web 上照样是真的、照样含插件——同一次运行里核对过：

```
manifest.json  stamp: 2026-11-09T09-41-41-335Z  atLocal: 2026-11-09T17:41:41+08:00
               includePlugins: true   profileDir: /home/fg/.dsh/profiles/web
```

**把重启浮层当成桌面客户端的功能**，别把计划建立在「浏览器里也能看到它」之上。这是「页面不是宿主」这条
性质决定的，不是插件这边能修的缺陷。重启在两个平台的 HTTP 面上都照样看得见——
`GET /__dsh_autorestart/health?state=1` 会报当前的 `restartPhase` 与已完成的 `firstInstallBackup`——
所以脚本化检查能观察到浏览器标签页看不到的东西。

## 安装

从 npm：

```
dsh plugin install dsh-autorestart
```

从源码：

```
git clone https://github.com/Eason-22/dsh-autorestart.git
cd dsh-autorestart
dsh plugin --profile desktop add /绝对路径/dsh-autorestart
```

在 DSH 里面，等价的是 `plugin_manager` 工具：

```
plugin_manager install_bundle  target = <包的绝对路径>
```

装上就能用，不需要额外配置：默认就会排队重启、每次重启前拍快照、并清掉过期 cookie。

## 卸载

把 profile 的 bundle 列表里 `dsh-autorestart` 那一行去掉 —— 用界面里的 Plugin Manager，或
`dsh plugin` 命令行：

```
dsh plugin remove dsh-autorestart
```

`~/.dsh/storages/dsh-autorestart/backups/` 下的快照是你自己的，卸载不会替你删。

## 测试

插件自带测试套件，在 `plugins/dsh-autorestart/test/`。桌面环境里 `PATH` 上没有 `node`，所以仓库自带一个脚本，
用随附的 Node 跑它：

```
pwsh -NoProfile -File plugins/dsh-autorestart/scripts/run-tests.ps1
```

Windows PowerShell 下同一条：

```
powershell -NoProfile -ExecutionPolicy Bypass -File plugins/dsh-autorestart/scripts/run-tests.ps1
```

**别把目录交给 `node --test`。** Node 24 起把 `--test` 的位置参数当成 glob，
`node --test plugins/dsh-autorestart/test` 会以 `MODULE_NOT_FOUND` 失败；脚本传的是 glob
`plugins/dsh-autorestart/test/*.test.mjs`。

**1682** 个用例，**1682 通过 / 0 失败**——2026-12-09 本机用随附的 Node 实测（**本版最终读数**；这一轮新增了
`test/window-state.test.mjs`，原始输出**没有入库**到 `docs/measurements/`，本段就是它的出处）。
2026-12-07 那一轮是 **1612 个用例、1612 通过 / 0 失败**，记在
[`docs/measurements/2026-12-07-web-verify-did-history.md`](measurements/2026-12-07-web-verify-did-history.md)
（1.2.0 收尾那一轮是 **1576 通过 / 0 失败**，记在
[`docs/measurements/2026-12-07-repo-write-guard.md`](measurements/2026-12-07-repo-write-guard.md)）。
同一天更早一轮是 **1573 个用例、1558 通过 / 15 失败**：那 15 条**基线就红**（闸门读了本机真实市场日志），
已在本版内修掉，读数记在
[`docs/measurements/2026-12-07-continuum-apply.md`](measurements/2026-12-07-continuum-apply.md)。
另有 **217 条 label 判定**的读数（修前 0 个本地插件被认出、修后 5 个），记在同一份记录的第 10 节。

## 实测记录

这个插件对外说过的每一个数字，都写在 `docs/measurements/` 里，一次实测一个文件：

| 记录 | 覆盖什么 |
|---|---|
| [`docs/measurements/2026-12-07-continuum-apply.md`](measurements/2026-12-07-continuum-apply.md) | `continuum_apply` 在 Windows 桌面端与托管 web（WSL）上的实测：路由判定、「界面没变就不刷新」的判定、刷新后会话回来、正在跑的回合没被打断；以及「插件是怎么被认出来的」——217 条 label 判定，修前 0 个本地插件被认出、修后 5 个 |
| [`docs/measurements/2026-12-07-repo-write-guard.md`](measurements/2026-12-07-repo-write-guard.md) | 1.2.0 收尾的两处修改：测试不再往仓库写包装脚本、本机路径不再进版本库也不再进发布包、守卫先红后绿 —— `tests 1576 / pass 1576 / fail 0` |
| [`docs/measurements/2026-12-07-web-verify-did-history.md`](measurements/2026-12-07-web-verify-did-history.md) | 托管 web（WSL）四类场景实测（覆盖最后四处改动）：返回里新的 `did` 键、旧工具名已不存在、不认识的档位如实说明而不是假装成功、以及**让插件真的重启一次实例** —— `pid 3383 → 11357`、`bootId beca5fd2 → a93f954b`、历史账两行同属一个请求键且 `processChanged=true`、重启后页面可正常使用；该轮测试读数 `tests 1612 / pass 1612 / fail 0` |

**例外：更早的轮次。** 0.9.6 / 0.9.7 / 0.9.9 / 0.9.14 / 1.0.1 那些读数**不在这个目录里** —— 它们的原始输出
没有入库、无法补录（那些实测没有在本轮发生）。它们出现的地方都已如实标注，规矩写在
[`docs/measurements/README.md`](measurements/README.md) 里。

新记录的模板是 [`docs/measurements/README.md`](measurements/README.md)：九个字段一个都不能少——
日期、版本、环境、测什么、怎么跑的、原始读数、结论、证据文件、这次没覆盖什么。

只存在于会话里的证据，在记录里会如实标成「**未入库**」，不会冒充成仓库里已有的东西。

## 许可

MIT

## 最近新增（1.2.11）

- **团队暂停归还只认本轮。** `confirmedForRound`（`confirmedPausedTeamCaptains` 与 `pausedByThisRestart` 使用）只接受 `confirmed.generation` 严格等于当前轮、且不带 `returnedAt` 的已确认暂停；上一代、未确认尝试、用户自己暂停、已归还行都不算。`markPausedTeamsReturned` 给本轮命中行原子写入 `returnedAt` / `returnedBootId` / `returnedReason` 且幂等；新确认不继承旧归还戳。目标侧归属（`ourPauseIntents` / `pauseIntentInScope` / `ownTeamPauseOf`、目标缴械 / 重新武装）不变。
- **启动后结清本轮账本一次。** `recoverAfterRestart` 开头钉住本轮 generation（`runtime.bootRoundGeneration`），唤醒、归还程序的暂停团队回调与结清都读这份 pin。恢复播报结束后只把内置 AgentTeams 参与者实际尝试过的行（其明细的 `resumedTeams` + `failedTeams`）结清为 `boot-returned`；未尝试过的行保持打开，明细缺失按未尝试处理、不标已归还；尝试过但失败的也结清（以后不会自动再唤醒，需手动恢复）；恢复抛错路径不结清。`resumeOnBoot=false` 的新启动改为**先播报、后结清**：先播报（内置参与者仍归还本轮团队），播报结束后在 `.finally()` 里按 `recovery-disabled` 结清实际尝试过的行并清掉钉住值；播报整体失败则整轮回退结清。热重载绝不结清。同一 generation 的第二次启动零唤醒、零 resume POST。
- **取消 / 撤回 / 失败 / 被取代的轮次立即归还本轮团队。** `releaseAbandonedCycleTeams` 把本轮已确认暂停且未归还的团队逐队经 AgentTeams 自己的 `/plugins/dsh-agent-teams/resume` 路由归还（每队 30 秒），单队失败只警告，随后把本轮尝试过的行标记已归还（`cycle-abandoned: …`）。接入 `dropRestartRequest`、`finishRestartFailed`、取消工具（`mine` / `all`）、HTTP 取消路由，以及经 `requestRestartSuperseding` 包装的所有 `start` 入口；`join` 与启动自身对旧请求的结清不释放任何团队；取消工具 / 路由不 await 归还。
- **1.2.10 真机结果与 1.2.11 的由来。** 2026-12-30 20:43 的 1.2.10 重启主链路通过（本轮暂停的 `silkroad-ui-skill-plana` 经 HTTP 归还，`resumed=1`、`failedTeams=[]`，团队记录 `running` rev 4 epoch 2，成员继续工作），但因团队侧读取仍允许 g-1 窗口，旧账本中已结算、无待办（恢复快照 `skippedTeams` 记为 `settled`）的 gen 1291 `mini-hr-realtime-sync` 队长被多唤醒一轮（未改数据）。用户拍板：本轮暂停的本轮归还一次、不看历史；取消 / 作废轮次立即归还本轮团队。
- **本轮验证（自动化；1.2.11 真机复验已于 2026-12-31 00:13 通过）。** T1 账本三件套当前实测 85/85（t11 修复轮给 `test/pause-ledger-cycle-scope.test.mjs` 新增 4 个并发用例，现 24 用例）；T1 完成时带回的是 t11 加例前 20 例版本的 81/81，三条必红——回退 g-1 窗口 13/7 红、去掉 `returnedAt` 过滤 11/9 红、继承旧 `returned*` 17/3 红——也是在那份 20 例版本上测得（未在 24 例版本上重测）。T2：更新后的 wake + return-flow + 新增 `team-captain-round-lifecycle`（T2 时 30 用例；t15 新增 4 例后 lifecycle 为 17 用例，三文件当前实测 34/34）；T2 的必红（去掉启动结清 22/8 红、禁用作废归还钩子 24/6 红、去掉代际 pin 12/1 红）是在 t15 加例前那份 30 用例版本上测得；T2 回报的最终定向 113/113 已在当前树按四文件 `test/pause-ledger.test.mjs test/pause-ledger-cycle-scope.test.mjs test/recovery-ownership.test.mjs test/requester-trace.test.mjs` 复跑一致（113/113，退出码 0；T2 运行 root `20261230T140413Z-cb493d9c`）。当前树经共享沙箱启动器实跑（T3 文档修复轮 t13/t17）：`node --test test/host-compat.test.mjs test/dual-host-compat.test.mjs test/continuation-teams-hint.test.mjs test/team-captain-return-flow.test.mjs test/team-captain-wake.test.mjs` → `tests 61 / pass 61 / fail 0`，退出码 0；另跑 `readme-parity`、`pause-ledger`、`pause-ledger-cycle-scope`、`recovery-ownership`、`team-captain-round-lifecycle` → `tests 108 / pass 108 / fail 0`，退出码 0；全量 `node --test "test/*.test.mjs"` → `tests 2377 / pass 2377 / fail 0 / cancelled 0 / skipped 0 / todo 0`，退出码 0；`readme-parity` + `host-compat` → `tests 29 / pass 29 / fail 0`，退出码 0。**1.2.11 真机复验（2026-12-31 00:13，宿主 1.2.11，gen 1292→1293，app 模式）通过：** 重启前 00:09:04 账本对 `silkroad-v024-bing-copy` 记下确认暂停（gen 1293，队长 fe4c132a…）；重启后 `pausedTeamsConsidered` 只有本轮这一支团队，经 HTTP 归还一次（`resumed=1`、`failedTeams=[]`、`confirmedBy=team-file`）；`pausedTeamCaptainsAdded` 只含其队长 `fe4c132a`，旧账本 mini-HR 队长 `e612fcfd` 未被唤醒（最后活动仍是 2026-12-30 20:44:26）；本轮账本行 00:14:10 写入 returnedAt/returnedBootId/returnedReason=boot-returned，旧行原样未动；团队记录回到 running rev 4 epoch 2、成员 implementer-4、reviewer-1、reviewer-2 处于 working、队长继续派活；启动自检四项全过。托管 Web 端（WSL Ubuntu-22.04，`dsh web --port 5601`，profile `web`，插件软链到 1.2.11，Node v24.15.0）也于 2026-12-31 08:28–08:31 实测通过：页面加载正常；真实模型调用 `continuum_status` 返回 `ok:true`、generation 80；非法档位 `not-a-real-mode` 如实降级为 `reloaded/did=reload`；插件发起 command 重启，pid 18065→19366、bootId `05221398…`→`7706d0c3…`、generation 80→81、verdict `ok`，重启后页面可用、原会话被唤醒续接。限制：该 profile 的 `dsh-agent-teams` 导入失败未激活（既有环境状态），团队暂停/归还的 AgentTeams 特定场景只在桌面真机验证。详见 [1.2.11 发布说明](releases/v1.2.11.md)、[2026-12-30 实测 / 实施记录](measurements/2026-12-30-team-pause-round-scope.md) 与 [2026-12-31 实测记录](measurements/2026-12-31-release-1.2.11-web-and-desktop.md)。

## 最近新增（1.2.10）

- **被本次重启暂停的团队，其队长会被唤醒。** `confirmedPausedTeamCaptains` 只从暂停账本取已确认且属于本次启动作用域的暂停所指向的队长；`withPausedTeamCandidates` 把这些队长作为启动恢复候选，即使检查点条目已被清掉、没有宿主目标、也不是发起者。已有 goal 不被否决；已交接 / 超上限 / 子会话排除。`bootRecoveryPlan` 合并候选，`recoverAfterRestart` 注入并跨批次保留，`bootWake` 记录新增的队长。
- **归还程序有界等待队长上线。** 默认 `CAPTAIN_WAIT_MS=30000` / `CAPTAIN_POLL_MS=500`（测试可注入）；只等待 `selection.chosen` 中的团队，等待并发、恢复仍经既有 `resumeOne` 串行且恰好一次；超时才记 `captain-not-live`，detail 带 `waitedMs` / `checks`。
- **队长续跑提示改为插件自动恢复。** 装有 AgentTeams 时提示队长：插件会在你上线后自动恢复团队，你不需要调用 `agent_teams_resume`；用 `agent_teams_status` 确认状态，运行中就继续并正常派活，仍已暂停就先别派活、几秒后再确认一次、不要自行恢复，仍未恢复就如实报告团队名称和状态；用户自己暂停或手动叫停的团队保持原样。普通会话提示不变。
- **本轮验证（仅自动化）。** 经共享沙箱启动器运行 `node --test test/host-compat.test.mjs test/dual-host-compat.test.mjs test/continuation-teams-hint.test.mjs test/team-captain-wake.test.mjs test/team-return-retry.test.mjs` → `tests 59 / pass 59 / fail 0`，退出码 0；另跑 8 个相关团队/恢复套件 → `tests 120 / pass 120 / fail 0`，退出码 0。新增端到端用例 `test/team-captain-return-flow.test.mjs`：一次启动从已确认暂停账本贯穿真实插件恢复，两位无目标、无检查点条目、非发起者的队长都被唤醒，内置 AgentTeams 归还程序等到两位队长上线后经带认证的 HTTP 入口各恢复团队恰好一次。最终整合树经共享沙箱启动器跑全量回归（Windows PowerShell 5.1；本机无 `pwsh`）→ `tests 2336 / pass 2336 / fail 0 / cancelled 0 / skipped 0`，退出码 0。发布时未在真实宿主上执行重启验证；**后续真机结果：** 1.2.10 于 2026-12-30 20:43 真机重启通过主链路（本轮暂停的 `silkroad-ui-skill-plana` 经 HTTP 归还，`resumed=1`、`failedTeams=[]`，团队记录回 `running` rev 4 epoch 2，成员继续工作），但暴露旧账本跨轮次唤醒（旧 gen 1291 `mini-hr-realtime-sync` 队长被多唤醒一轮、未改数据），由 1.2.11 修复；1.2.11 真机复验已于 2026-12-31 00:13 通过（旧账本记录不再唤醒队长，仅本轮暂停的 silkroad-v024-bing-copy 被归还并标记已归还，团队回 running、成员继续工作）。详细读数与必红证据见 [1.2.10 发布说明](releases/v1.2.10.md) 与 [2026-12-30 实测记录](measurements/2026-12-30-team-pause-round-scope.md)。

## 最近新增（1.2.8）

- **版本闸只保留下限。** `engines.dsh` 现在是 `>=0.2.2-rc.2`；旧的上限和逐个枚举的 alpha 版本都删掉了。DSH 的匹配包含预发布版，所以当前 0.3 宿主、0.4.0-rc.1、后续 beta/rc、0.4.0 正式版以及更新的 0.5/1.0 都会被放行；只有低于 0.2.2-rc.2 的宿主仍被拒绝。详见上文[宿主兼容](#宿主兼容只保留下限从-03-一直到-040-rc1-及更新版本)。
- **0.4.0-rc.1 不再被静态版本闸挡住，而是真实验证。** 隔离的真实 0.4.0-rc.1 托管 web 实例加载了 1.2.8：插件激活，health 与 sleep 路由 200，配置 schema 正常加载，真实页面显示收工关机按钮，定时器在计数，宿主真实写出的 v3 工作区登记被读回主目录。宿主未来仍可能有真正接口变化——发现了就在补丁版里修，而不是靠猜版本号预先停用。

## 最近新增（1.2.7）

- **收工关机变成一次性票根。** 意愿先清掉并用严格同步写入确认落盘，然后才发关机命令；落盘失败一条命令都不发、意愿保留。命令一旦启动，票根就作废：退出码 0、被信号杀、超时仍在跑、结果观察不到，都不会自动再关或再试备用命令；结果未知只如实说已发出、结果未知，只有没启动或被系统拒绝才记失败。
- **意愿只在同一次系统开机内有效。** 同一次开机内 DSH 正常重启或重载会恢复未执行的意愿继续等；整机重启或关机再开、开机身份变了或读不到，就清掉并记原因。旧版无版本标记的 armed 记录不再自动恢复，坏值一律丢弃。
- **记录分阶段。** `last-sleep.json` 发命令前先写 `submitted` 阶段记录（已提交、结果待确认），结果出来补成 `final`，没恢复的写 `stale`；详见上文[收工关机](#收工关机一次性意愿只在同一次系统开机内有效)一节。
- **同一份 1.2.7 跑在当前 0.3 与 0.4.0-alpha.1 / 0.4.0-alpha.2 上。** 0.4.0-alpha 线迁移了定时器服务键，插件不再注入任何定时器键：上下文能提供宿主计时函数就沿用，否则由插件自管计时器。工作区恢复同时读 v2 行与 0.4.0-alpha 的 v3 环境化行。1.2.7 时 `engines.dsh` 是 `>=0.2.2-rc.2 <0.4.0-0 || >=0.4.0-alpha.1 <=0.4.0-alpha.2`；1.2.8 已移除这个上限，只保留 `>=0.2.2-rc.2`。详见上文[1.2.7 的宿主兼容细节](#127-的宿主兼容细节128-仍保留)（1.2.8 仍保留）。
- **隔离 web 的真实实测与限制。** 0.4.0-alpha.2 与 0.3.0-rc.5 的隔离托管 `dsh web` 实例都激活了 1.2.7，都显示侧栏收工关机按钮与欢迎卡，只读 health/sleep 路由都返回 200（health：`configSchema:true`，alpha.2 的 `schemastery:"npm-fallback"`、0.3.0-rc.5 的 `"asar-fallback"`）；alpha.2 真实写出的 v3 工作区登记被插件读回其工作区目录。真实运行只限 web、只做只读 GET：没测桌面客户端升级到 alpha.2，alpha.1 只有自动化覆盖，设置区块因登录框未能打开。另外，真机关机再开的一轮是在 Windows 桌面宿主 0.3.0-rc.5 上经真实「收工关机」完成的，见上文。自动化：宿主兼容 + schema 解析 36 项通过；睡眠执行器 + 睡眠 99 项通过；全量 `tests 2197 / pass 2197 / fail 0`。
- **alpha.2 的 npm 安装布局下配置 schema 也能加载了。** 解析器从宿主包旁的 `node_modules/@deepseek-ai/dsh/` 位置按该包自己的 `exports` / `main` 找到 `@deepseek-ai/schemastery`，同时保留裸 `import` 与桌面 `app.asar` / `app.asar.unpacked` 旧路径；两版宿主日志里都没有「Config schema is unavailable」警告。
- **验证范围：** 宿主兼容在隔离的托管 web 实例上实测。关机修复发布前用自动化测试与故障注入验证；提交后的 1.2.7 被运行中的 Windows 桌面宿主 0.3.0-rc.5 加载后，于 2026-12-26 23:48 经真实「收工关机」正常关机一次，2026-12-27 07:15 开机、07:21 DSH 启动后 `sleep:null`，没有再出现第二次关机。

## 最近新增（1.2.6 周期内）

- **谁停的谁归还。** 重启之后，插件只归还「这次重启自己拿走的东西」：因本次重启被缴械、且变安静紧跟着插件自己暂停其队长团队的目标，以及插件自己暂停的团队。用户手动暂停或叫停的，一律保持不动。
- **插件记得的工作区。** 曾经有过团队的工作区记在 `team-workspaces.json` 里；桌面客户端登记的工作区也会被读到——所以即使没有活会话指向它，指向 WSL 的（UNC）项目也会被扫到。
- **每个候选都留痕。** `last-recovery.json` 新增 `results[]`：每个候选一行（`already-live`、`prompt-continuation`、`resume-disarmed-goal`、`not-attempted`、`threw` 等）；即使会话自己的记录被下一轮重建，这份结果仍在；恢复流程中途报错时也照写。每一行带的是那个动作发生的时间，不是公告的时间。
本版之前写下的旧记录（没有快照）的边界：时间成了唯一的联系，而且所有这类记录同一条 15 分钟上界——无论宿主是否确认过。曾把已确认的记录放宽到 1 小时，后来撤销：那会让用户在 20–55 分钟后手动暂停同一目标被当作我们的暂停并真的恢复（用户的暂停被撤销）。安全优先：比这更晚才安静的目标、或者完全没有时间戳的，都算用户的，不归还——宁可极旧的记录不被认领。在这 15 分钟之内，用户恰好在我们的尝试之后立刻手动暂停，仍与「我们那次翻转」无法区分；带快照的记录不受时间限制，走版本号门槛。
- **启动时拍的手递交快照只在这一次启动里算数。** 「重启请求要唤醒哪些会话」的每次启动快照都带着拍它的那次启动的身份：同一次启动内，请求结算后它仍护着请求方的条目；下一次启动不再继承它——已结算或已撤销的请求不会把某个会话的条目多护住一小时。连续三次被宿主以「找不到该会话」拒绝的会话会从队列里丢弃；一次成功的恢复会把该计数清零，所以算的是「连续三次拒绝」，不是「一辈子三次」。 「本次启动要回答哪些会话」只在一个地方算出来：计划的候选、还活着的请求者、以及本次启动自己拍的快照。续跑消息已经发出、只是目标查询失败的那一类（`goal-lookup-failed`）现在也计入已恢复的会话。
- **新启动的空闲闸先等启动恢复。** 新进程激活时不会重新拉起轮询：上一次启动留下的重启请求由本次启动恢复流程接管，并在恢复末尾结算（排队、从未执行、仍然新鲜的请求被保留，由那一趟把轮询重新拉起；其余记一条记录后丢弃）。恢复进行中时——从恢复的第一步起，计划还在计算、记录里的 phase 还没变成 `recovering` 也算——无论谁拉起的 tick 都不得缴械目标或暂停团队：没有这道防线，新进程的轮询会在启动后 11 秒把恢复正在恢复的同一支团队的队长目标再次缴械、把团队再次暂停。只有恢复结算之后空闲闸才重新决策。热重载（不是新启动）仍在激活时重新拉起轮询。
- **恢复团队最多等 30 秒，超时按宿主自己写入的字段核验——不看时间戳。** 宿主自己的恢复路由可能超过认证 POST 默认的 5 秒，所以恢复调用单独申请 30 秒预算。调用在网络上被中止后绝不重发：参与者最多读 30 秒的 `team.json`，只有文件能证明这次调用确实落地才算恢复成功——`runtimeControl.status: running`、`revision` 严格大于尝试前读到的值、且非空的 `resume.requestId` 与尝试前的不同。这正是宿主自己在恢复开始（`resuming`、revision +1、新 requestId）与结束（`running`、revision 再 +1、同一个新 requestId；它沿用该记录的 `createdAt`，而对已在运行的团队直接答复、什么都不写）时改动的字段。`updatedAt` / `createdAt` 永远不算证据：任何 runtime-control 写入都会刷新时间戳。在途的 `resuming` 会继续等；只有 `running` 且 revision 与 requestId 都是新的才确认。等满 30 秒仍无法确认才报失败。（真机上两支团队都在跑、任务在推进，记录却写着失败。）
- **本轮已确认的暂停不会被后续 tick 戳回 `pausing`。** 账本保持顶层状态 `paused` 以及确认时刻；同一个轮次里之后轮询再写的 `pausing` 一律不生效。新一轮（新 generation）可以重新从 `pausing` 开始；没落地的尝试仍然绝不抹掉上一次确认的暂停。
- **被我们自己的暂停停下的目标会被恢复。** 当采纳环节判定一个目标的安静来自插件自己的团队暂停时，恢复流程不再把它当成「用户停的」：它会经宿主把这个暂停的目标恢复起来，并记一条恢复类动作（`resume-paused-by-us-goal`）。用户自己暂停的目标永远不会被恢复。采纳的结论是带着证据传递的（我们哪支团队、什么时候、哪个目标），真正恢复之前恢复流程会再向暂停账本问一次：这支团队在本次启动看来是否仍是我们作用域内的暂停意图。上一次启动残留的结论（账本已空或已出作用域）会被拒绝——目标保持安静，pending 清掉，并记下可读的原因（`pause-claim-expired`）。
- **恢复历史有界。** 恢复账本最多保留 200 条、超过 7 天的直接丢弃；只有本次启动的恢复才会让一个会话条目免于清理。`results[]` 里每一行的时间是那个动作发生的时刻；动作没带时间时取恢复账本中同一动作记录的时间，最后才用公告时间。
