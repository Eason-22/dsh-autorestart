# 跨环境能力矩阵

这张表只回答一个问题：**「我这台机器到底能做什么，哪一格会缺？」**

插件装在哪台机器上，就只有那台机器的答案 —— 所以每一行能力都按环境分开写，
每一格要么能在代码里找到对应实现（带文件名），要么明确写「不支持 / 查不到」。

**本表只写插件真正有的能力**（每一行都标着它是哪一版加上的）：排队重启、重启前快照、清登录 cookie、
会话续接、关机倒计时、窗口记忆（1.2.2 起，仅 Windows 桌面客户端）。
0.9.0 **删掉**了自动救场与手工救场那一整条线，所以表里没有那一类格子 —— 「插件不做什么」
写在第六节。

> ⚠️ **先读这一条：本表里没有入库记录的读数，出自当时的会话，原始输出没有入库。**
>
> - 本表**有入库记录**的包括 2026-12-07 那一轮（1.1.3 与 1.2.0，记在
>   [`docs/measurements/2026-12-07-continuum-apply.md`](measurements/2026-12-07-continuum-apply.md)）与 **2026-12-29 的 1.2.9 真机实测**
>   （[`docs/measurements/1.2.9-restart-loop-fix.md`](measurements/1.2.9-restart-loop-fix.md)：WSL hosted web t20、Windows 隔离桌面 command 模式 t29、Windows hosted web 对照 t31、确定性时间线回放 t32）；1.2.9 的验证范围与未验项见下面「1.2.9 验证状态」。
> - **更早轮次（0.9.6 / 0.9.7 / 0.9.9 / 0.9.14 / 1.0.1）的真机读数没有入库**：`generation` 53 → 54、
>   pid 95091 → 103723、15 条路由、备份体积 132.1 MB、1,151 MB → 58 MB 这些数字，都出自**当时那几轮会话**，
>   **原始输出没有入库到 [`docs/measurements/`](measurements/)，无法补录** —— 那些实测没有在本轮发生，
>   原始输出不在本仓里；事后照着文档里的数字补一份「记录」，那是伪造证据，不是留档。
> - 写这些数字，是为了**说明当时的历史判断**。标着「沿用 0.9.6 / 0.9.7 的读数，本版没有重跑」的格子，
>   **本版没有重跑，不代表本版验过**。
> - **有真机读数入库的包括 1.2.0 与 1.2.9 两块（以及 1.2.8 等文中所引记录）；1.2.9 哪些格验过、哪些没验，以「1.2.9 验证状态」为准。**

**0.9.7 的真机读数**（2026-11-13 / 2026-11-14，只写真的跑过的）：

- **Windows 桌面**（`restartMode: app`）：别的会话发起重启时，它的目标被缴械、重启后按 `resume-disarmed-goal` 归还；
  自己发起重启的会话即使目标已暂停，拿到的也是 `prompt-continuation` 而不是 `goal-stopped`，且目标相位一个字没被改写。
- **WSL web**（`restartMode: command`，托管在 `dsh web --port 5601`）：发起重启的会话还在跑时，另一个带 active
  目标的会话 12 秒内**缴械记录零新增**、目标相位一字未变；宿主自己在 `restart-gate.json` 里写下了两个会话都还在跑
  （`blockedBy` 两条、`reason: running`）。
- 表里其余「0.9.6 已验」的格子沿用 0.9.6 的读数，本版没有重跑。

> 为什么不加 0.9.7 专属的列：本版没有新增或删掉任何环境 —— 改的全是「谁该被缴械 / 谁该被唤醒」那套判据，
> 六个环境共用同一条代码路径。

**0.9.14 的真机读数**（2026-11-23，只写真的跑过的）：

- **Windows 桌面**（`restartMode: app`）：设置页「重启前备份」组里的「单次比对文件上限」下拉框
  能选 30000、出现「已保存：单次比对最多 30000 个文件。」、刷新整页后仍是 30000，
  `cordis.patch.yml` 里真的写成 `maxCompareFiles: 30000`；再选回 20000 同样落盘。
- **WSL web**（`restartMode: command`，`dsh web --port 5601`）：同一个控件在托管端读到 20000、
  选 30000 后 `POST /__dsh_autorestart/choice` 返回 `200 {"ok":true,"applied":"config"}`、
  页面出现同样的成功提示、刷新后仍 30000，profile 与 health 都是 30000。
- **备份范围**本机实测：一份全量备份 `2026-11-23T05-45-51-652Z` **1,151 MB** →
  同配置下 `2026-11-23T06-58-15-092Z` **58 MB**；manifest 的 `skipped` 里逐条记着被排除的
  `node_modules` 与 `data/`（含文件数与字节数），不是「悄悄少拷」。
- 表里其余格子沿用 0.9.6 / 0.9.7 的读数，本版没有重跑。

**1.0.1 的真机读数**（2026-11-25，只写真的跑过的）：

- **Windows 桌面**（`restartMode: app`）：第 961 代重启（19:33）之后，插件自己的状态工具返回的**每一条**停泊记录都带 `reason` 字段（取值 `restart-queued` / `restart-blocking` / `null`）——旧代码里没有这个键，所以这本身就是「新代码进了宿主进程」的证据。
- **归还真的发生了**：同一次开机里，`session-5dd230e3` 的记录写下了 `resumedAt = 2026-11-25T11:33:37.754Z`（本地 19:33:37），即「插件为重启缴的目标被还回并盖章」；`recovery` 里另有一批 `resume-disarmed-goal`，detail 为 `goal … is armed again`。
- **还不上会说**：本版把「缴了还不回去」从静默改成留痕（`goal-rearm-failed`），并用一条回归用例钉住「目标已被宿主重新武装时，会话仍被唤醒、记录不被当 stale 关掉」。
- **本次重启自身的读数**：四项启动检查全过（端口在听 / 15 条路由 / 插件存活于新 boot / 开机恢复跑完），重启前备份 29.9 MB。
- **插件市场排队这条没能造出真机场景**：本机 `.dsh-market/log.ndjson` 当时 125 行、解析结果 `queued=[]`（确实没有排队中的更新），所以「排队时挡住重启」这一格是**场景化验证**（排队 / 装完 / 过期 / 日志缺失 / 日志坏 / 日志读不了 / 开关关 / 空日志 共 8 种）覆盖的，**不是**在真机上撞到一次真实排队。写真机读数时不把它说成「已实测」。
- 表里其余格子沿用 0.9.6 / 0.9.7 / 0.9.14 的读数，本版没有重跑。

- **WSL web**（`restartMode: command`，Ubuntu-22.04 上 `dsh web --port 5601 --no-open`，插件以软链装进该 profile）：插件详情页徽标读作 `v1.0.1`，插件自己注册的 health 路由返回 `"version":"1.0.1"`，且**3 个独立 bootId 上都是 1.0.1**（证明读到的是加载中的代码，不是常量）；气泡两档文案都取到原文——空闲档 `"待重启" + "· 空闲后自动重启"`、忙碌档 `"· 已等 0 秒 · 1 项任务在跑"`。
- **气泡计数没有误报（本条是反证）**：触发空闲档那一刻，插件状态文件里 `parkedGoals` 为空、park 路由返回 `disarmed: []`（`reason: "no-goal"`），所以气泡**没有**出现「· 已停泊 N 个 goal」——说明「只数插件自己停的」这条在托管端没有被误触发。
- **托管端的重启路径也真跑过**：该实例自己的 agent 调用了插件自己的重启工具，插件做了 16 MB 备份并真把实例重启了一次，重启后按 `resume=true` 恢复了发起会话（会话正文原话记录了 `accepted, generation 61, queued` 与随后的重启）。
- **托管端未验的一格（如实写）**：插件的**设置表单页**没能打开（当时侧边栏拿不到「设置」入口），所以判据 3「没坏」是按详情页取的证（标题 + `v1.0.1` + 详细介绍 region + 已知控件 + 6 项报错扫描全过），**不是**按设置表单页。这一格本版没有验证。

**1.2.0 最后四处改动的读数**（2026-12-07，托管 web 端四类场景，记在
[`2026-12-07-web-verify-did-history.md`](measurements/2026-12-07-web-verify-did-history.md)）：

- **托管 web（WSL，端口 5601）**（`restartMode: command`、`restartCommand: /home/fg/restart-web.sh`）：
  - 正常路径：`continuum_apply` 返回里出现新的 **`did`** 键，值 `reload`（四种合法值之一）；
  - 回归：`continuum_status` 报的重启入口是 `continuum_apply`，旧名 `continuum_restart` 已不存在；
  - 非法输入：传 `mode: "not-a-real-mode"`，插件**如实说明**「档位不是已知的档位，按 auto 处理」，没有假装成功、没有崩；
  - **真重启**：进程 `pid 3383 → 11357`、`bootId beca5fd2 → a93f954b`；历史账写出**两行、同一请求键**
    （`g70@1796657071875`），排队那行 `processChanged=null`（判不出来，不冒充「没换」），结算那行
    `processChanged=true`、`falseSuccess=false`；重启后页面用新 token 打开无错误文案、能新建会话。
  - **未验的一格**：这台实例配了可执行的重启命令，属于「有能力」的宿主，所以「没能力就当场拒绝」
    （`action: failed` / `did: nothing`）在 web 端**造不出来**——桌面端与单测覆盖过，web 端未验。

**1.1.3 的真机读数**（2026-12-07，只写真的跑过的）：

- **Windows 桌面**（`restartMode: app`）：重启真的成功——`lastRestart.result: "ok"`、`mode: "app"`、耗时 **58,797 ms**；
  四项启动检查全过（`listener` / `routes`（**16** 条）/ `plugin` / `recovery`，`failedChecks: []`）；重启前备份 **96,413,492 bytes / 16 files**；会话恢复成功。
  `continuum_apply` 真跑通：返回 `action: reloaded`、`replaced: []`、`pending: []`、`restartReason: null`；
  模型侧的工具清单里已看不到 `continuum_restart`（换成了 `continuum_apply`）。
- **托管 web（WSL，端口 5601）**（`restartMode: command`）：`continuum_apply` 真跑通，路由判定正确——返回 `action: reloaded`、
  `replaced: ["include:dsh-autorestart"]`、`pending: []`，`reason` 里明说「界面产物一个字节都没变，不用刷新——输入框里没发出去的草稿不会丢」，
  `nextStep` 是「改动已经生效，不需要再做别的；页面不用刷新，输入框里没发出去的草稿还在」。
  刷新后停在**同一会话**；正在跑的回合**没被打断**。
  ⚠️ **有一项只算「部分」**：宿主返回里有完整的重载记录，但 stdout 日志里没有那一行——宿主把热重载记在 info 级，而这个实例不落 info 级日志。
  所以「宿主日志里有重载」这一条**不算全过**，如实记作部分。
- **未验**：Windows web、真实 Linux（`dsh web`）、WSL **无 systemd** 三档**本版没有跑过**，表里写「未验」；
  「代码路径一致」不算「验过」。
- 表里其余格子沿用 0.9.6 / 0.9.7 / 0.9.14 / 1.0.1 的读数，本版没有重跑。
- 本版的完整读数（含测试条数、盲测、变异验证）记在
  [`docs/measurements/2026-12-07-continuum-apply.md`](measurements/2026-12-07-continuum-apply.md)。

**1.2.0 的真机读数**（2026-12-07，只写真的跑过的）：

- **认插件的真机读数**：**217 条 label 判定** —— 修前 **0 个**本地插件被认出，修后 **5 个**。
  `dsh-agent-teams`（配置行 id `agent-teams`）与 `dsh-better-sidebar`（配置行 id `better-sidebar`）
  从「认不出」变成「认得出」。
- 这一轮修的是两处**「认不出插件 → 判定静默失效」**的 bug：宿主把 bundle 加载的插件命名成
  `include:<配置行 id>`，而配置行 id **不保证等于包名**。修完按**磁盘上的真实包名**认插件，
  所以配置里的 `id` 写什么都不影响。
- **测试**：`tests 1576 / pass 1576 / fail 0`（收尾这一轮的读数；更早一轮的 `1573 / 1558 / 15` 已在本版内修掉）。
- 本版的完整读数记在
  [`docs/measurements/2026-12-07-continuum-apply.md`](measurements/2026-12-07-continuum-apply.md) 的第 10 节，
  以及收尾这一轮的 [`docs/measurements/2026-12-07-repo-write-guard.md`](measurements/2026-12-07-repo-write-guard.md)。

**本表的环境列只覆盖 4 类被支持的环境。** macOS、远程 SSH 无图形、容器**不在支持范围内**，
单独放在第四节的「范围外」里 —— 那里写清为什么不做、你会失去什么。

## 1.2.11 验证状态（2026-12-30）

> 这一节只记录 1.2.11「团队暂停归还只认本轮」修复的验证状态；**1.2.11 已于 2026-12-31 00:13 在 Windows 桌面 app 模式完成真机重启复验（主链路通过：只唤醒/归还本轮暂停团队，账本写已归还标记，旧账本记录不唤醒），托管 Web（WSL Ubuntu-22.04，dsh web --port 5601，profile web，插件软链到 1.2.11）也于 2026-12-31 08:28–08:31 实测通过：页面无错、真实模型调 continuum_status 返回 ok:true、非法 mode 如实降级 did=reload、真实 command 重启 pid 18065→19366 / bootId 05221398…→7706d0c3… / generation 80→81 / verdict ok、重启后页面可用且原会话自动续接；该 profile 的 dsh-agent-teams 导入失败未激活，团队暂停/归还场景只在桌面真机验；其余平台能力沿用 1.2.9 / 1.2.10 的历史读数，不把旧版本读数当成 1.2.11 已验证。完整读数与限制见 [`docs/measurements/2026-12-30-team-pause-round-scope.md`](measurements/2026-12-30-team-pause-round-scope.md)。

| 范围 | 1.2.11 状态 | 实测 / 测试读数（只写实际跑过的） |
|---|---|---|
| **团队暂停归还（1.2.10 真机基线）** | ✅ 1.2.10 真机主链路通过；⚠️ 暴露旧账本跨轮次唤醒，已由 1.2.11 修复 | 2026-12-30 20:43，Windows 桌面真实宿主（app 模式），宿主 1.2.10，generation 1291→1292，verdict `ok`：本轮暂停的 `silkroad-ui-skill-plana` 经 AgentTeams 自己的 HTTP 入口归还（`resumed=1`、`failedTeams=[]`），团队记录回 `running`（revision 4、epoch 2、新 resume `requestId`），成员继续工作；同时旧账本 gen 1291 `mini-hr-realtime-sync` 队长 `e612fcfd` 被多唤醒一轮（未改数据）。**这是 1.2.10 的读数，不是 1.2.11 的。** |
| **1.2.11 轮次归属修复**（严格本轮 + 已归还标记 + 启动结清（先播报后结清，只结清参与者实际尝试的 `resumedTeams` + `failedTeams`）+ 取消 / 撤回 / 失败 / 取代立即归还） | ✅ 自动化通过；✅ **真机复验通过（2026-12-31 00:13，Windows 桌面 app 模式，宿主 1.2.11，gen 1292→1293）** | T1 账本三件套当前实测 85/85（`pause-ledger-cycle-scope` 24 用例；T1 完成时 81/81 / 20 用例为 t11 加例前旧读数，三条必红 13/7、11/9、17/3 在 20 例版本上测得）；T2 team 三文件当前 34/34（T2 时 30 用例；t15 新增 4 例后 lifecycle 17 用例），另 T2 最终定向 113/113（四文件账本 / requester，root `20261230T140413Z-cb493d9c`，当前树复跑一致）；当前验证命令 61/61、相关账本 / readme-parity / lifecycle 套件 108/108、全量 2377/2377，均 exit 0。**1.2.11 真机复验通过：pausedTeamsConsidered 只有本轮 silkroad-v024-bing-copy，resumed=1（via http、confirmedBy team-file）、failedTeams=[]；pausedTeamCaptainsAdded 只含 fe4c132a，旧 mini-HR 队长 e612fcfd 未被唤醒（会话最后活动仍是 2026-12-30 20:44:26）；本轮账本行 00:14:10 写入 returnedAt/returnedBootId/returnedReason=boot-returned，旧行原样未动；团队记录回 running rev 4 epoch 2、成员 implementer-4/reviewer-1/reviewer-2 working、队长继续派活；启动自检四项全过（verdict ok）**；作废 / 被取代立即归还等新路径目前只有自动化覆盖；参与者关闭 / 跳过的未尝试行保持打开（T16-N2 已裁决为可接受取舍，见发布说明限制）。 |
| **1.2.11 托管 Web（WSL Ubuntu-22.04，dsh web --port 5601，profile web，插件软链到 1.2.11）** | ✅ 页面 / 真实工具调用 / 边界 / command 重启与会话恢复通过；⚠️ 团队暂停/归还的 AgentTeams 特定场景在 Web 端未触发（该 profile 的 dsh-agent-teams 导入失败未激活，既有环境状态） | 2026-12-31 08:28–08:31，WSL Node v24.15.0，页面模型 DeepSeek V4.1 Flash/Low（profile 默认）：round-01 页面 snapshot 5,893 字符、hasError=false；round-02 真实模型调 continuum_status → `ok:true`、`summary=phase=running generation=80 pending=1 [session-f4cf5f4f…]`、WSL stateFile，无 invalid output；round-03 continuum_apply(mode:"not-a-real-mode") → `reloaded/did=reload` 并说明按 auto；round-04 continuum_apply(mode:"restart") → 插件发起 command 重启，pid 18065→19366、bootId `05221398…`→`7706d0c3-b81a-4550-b027-7bcef782cbde`、generation 80→81、verdict ok/mode command/durationMs 32004，重启后页面 title 正常、hasError=false、原会话续跑确认 80→81；round-05 页面可重开、ego 空间关闭。证据在草稿区 `~/.dsh-scratch/work/autorestart-release-1.2.11/web/`，记录见 [2026-12-31 Web/桌面实测](measurements/2026-12-31-release-1.2.11-web-and-desktop.md)。 |
| **其他平台 / 能力** | 沿用 1.2.9 / 1.2.10 历史读数 | 1.2.11 只改团队暂停账本轮次归属与归还出口、版本文档；目标归属逻辑未动；WSL 无 systemd / 原生 Linux 未实测。 |

## 1.2.9 验证状态（2026-12-29 定稿）

> 这一节只记录 **1.2.9** 这一版真正跑过的环境与读数；旧版本的记录保留在下面并标清版本，
> **不要把旧版本的真机记录当成 1.2.9 已验证**，也不要把没跑过的写成支持。
> 完整读数、原始证据位置与限制见 [`docs/measurements/1.2.9-restart-loop-fix.md`](measurements/1.2.9-restart-loop-fix.md)。

| 环境 | 1.2.9 状态 | 实测读数（只写跑过的） |
|---|---|---|
| **Windows hosted web** | ✅ **1.2.9 已验（t31，隔离实例）** | 普通 npm 安装的 dsh CLI **0.2.2-rc.2**，`isDesktopApp=false`、command 模式、独立 home/profile；旧 1.2.6 端口 5714 / 新 1.2.9 端口 5715；真实模型在已登录会话里自己调 `continuum_apply(mode:'restart')`。**旧 1.2.6：4 次模型发起批准重启 = 4 次命令 = 4 次进程替换**，每次 `succeeded`/`ok`/四检全过/无回滚/会话续跑——**没有复现 issue 的 6 次同请求连环**（4 次请求各只执行一次）。**新 1.2.9：同步骤只替换 1 次**（stop pid 13736），history `ok`/`processChanged:true`/`falseSuccess:false`/`checksOk:true`/四检全过、request `succeeded`、无回滚、发起会话续跑。**限制**：FZ-12 A1（已发出→热重载复挂再发）、恢复抛错兜底、新 boot 聚合三条重入路径真机未触发（隔离宿主热重载返回「没有换掉任何插件」），目前只有自动化覆盖。 |
| **WSL hosted web（有 systemd 档）** | ✅ **1.2.9 已验（t20，隔离实例）** | WSL Ubuntu-22.04，node v24.15.0，dsh **0.2.2-rc.2**，独立 profile `t20web`，插件 link 工作树 1.2.9，`watch-host.sh` 扮演 systemd 拉起宿主；真实模型会话发起重启：pid 8512→9037、新 bootId、verdict `ok`/`processChanged:true`/`falseSuccess:false`/checksOk/四检全过、request `succeeded`、无回滚、发起会话续跑；假失败 verdict/request `failed`、attempts=1、oldProcessSurvived=true、凭据 void、命令只发 1 次；启动窗口内（6 秒内）marker 仍 `starting` 的真崩溃由下一 boot 自动回滚 `ok:true, verified:true`（恢复 3 个配置文件并另存坏副本；已正常完成启动的健康宿主被杀不回滚，属设计）。设置页与侧栏收工关机按钮只读通过。**限制**：t20 仅 WSL/Linux 一侧（Windows hosted web 由 t31 单独实测）；未真正执行整机关机；等待/失败卡片页面证据仅 shot-12/14/15 节点原文、无单独截图流。 |
| **Windows 桌面客户端 · command 模式** | ✅ **1.2.9 已验（t29，隔离桌面实例）** | 独立 `--user-data-dir`/`DSH_HOME`/`DSH_PROFILE_DIR`，插件 link 工作树 1.2.9，command 模式自定义安全重启命令（**全程未用 `taskkill /IM`**）：正常重启 pid 15928→13324、新 bootId、boot-state `bootId@binding`、verdict `ok`/`processChanged:true`/`falseSuccess:false`/四检全过、request `succeeded`、凭据 consumed、`expected-exit/rolledBack=false` 无回滚、health version=1.2.9；假失败 verdict/request `failed`、attempts=1、凭据 void、旧 pid 11092 仍活、无连环、`restartRequest.state=failed`+reason；真崩溃（worker 删退出凭据后宿主异常结束）回滚 `classification:unknown, verified:true, ok:true`、坏配置 `maxSessions:77` 另存、隔离 profile 还原 `maxSessions:2`；欢迎页免登录、插件页 v1.2.9/运行中、设置区块完整、侧栏按钮在位。**未覆盖**：具体备份信息展开列表/历史（cua `NATIVE_EXITED` 窗口消失）、隔离桌面会话内等待/失败卡片（无会话；Web 已覆盖）、生产窗口截图。生产宿主 21 进程全程存活、真实 profile/state 零改动。 |
| **Windows 桌面客户端 · app 模式** | ✅ **1.2.9 已验（真实生产桌面，app 模式）** | 运行合并后 1.2.9（issue #12 + junction 安全删除）的真实生产桌面宿主由真实会话调用 `continuum_apply(mode:'restart')` 排队（requestedAt 1798554967951、generation 1288、willResume:true）：旧 pid **9344** / bootId c61dd1ee-96b1-443e-8761-5cc6e3403098 / generation 1287 → 新 pid **11736** / bootId ea5d608c-3c96-494e-93fa-e24896d25d58 / generation 1288；verdict `ok`/`mode:"app"`/processChanged:true/falseSuccess:false/durationMs 35512（startedAt 1798555024410、verifiedAt 1798555059922）、四检全过（listener 52155 / 16 routes / plugin alive / recovery done）；request `succeeded`（requesters 含当前会话、by boot-recovery、waitedMs 91974）；`last-exit-intent.json` kind=desktop-helper/gated=true/state=issued（完整 bootId@binding、pid 9344）；`last-auto-rollback.json` 未新增（mtime 仍 2026-12-01，无自动回滚）；新宿主 health `version:"1.2.9"`/pid 11736/新 bootId/phase running；会话被新实例自动唤醒续接（收到 `<continuum_resume>`）。下面 0.9.6 / 1.1.3 / 1.2.4 / 1.2.6 的桌面真机记录是**旧版本**历史读数。 |
| **WSL web · 无 systemd** | ⚠️ **1.2.9 未验** | 本版没有跑过；与有 systemd 档共用重启代码路径不构成实测。 |
| **Linux web · 原生（有/无 systemd）** | ⚠️ **1.2.9 未验** | 本版没有在原生 Linux 上跑过；更早轮次也没有 1.2.9 读数。 |
| **整机关机** | ⚠️ **1.2.9 未真执行** | 1.2.9 真机里「收工关机」按钮只读在位、未点击，未真正执行整机关机；历史整机关电读数属于 1.2.7 Windows 0.3.0-rc.5，不是 1.2.9。 |
| **确定性时间线回放（非真机宿主）** | ✅ 回放通过（t32，不是环境验证） | 旧 1.2.6（`0cd93b1`）vs 新 1.2.9，同一脚本，每 boot 真 node 进程，`kill-self.cmd` 按 pid 真杀，key `g17@1797673099322`：旧码同请求向 OS 发 2 次/新码 1 次；旧码自身退出被误判崩溃回滚+结算 keep 再执行+同 boot 自验 `ok+falseSuccess=true+processChanged=false`；新码 expected-exit 不回滚、`already-executed`、不结算自写 pending、真崩溃对照仍回滚。**这是确定性回放/部分注入，只 3 个 boot，未复现 6 次/4 回滚，不是原 Windows 真实宿主**。 |

**1.2.9 修复说明（详见 [CHANGELOG](../CHANGELOG.md) 与 [实测归档](measurements/1.2.9-restart-loop-fix.md)）：** 一次批准的重启最多发一次真正的重启指令，已发出不可重入；旧进程存活/探活失败记 `failed` 不重发；自己安排的重启用一次性预期退出凭据免回滚（真崩溃仍回滚，口径为上一次启动未走完即 marker 仍 `starting`）；启动自验只认启动时快照的 pending 并要求换了进程（同进程/未知一律 `failed`、不认证不 `succeeded`）；监督者改 ack 握手、当前拒绝才回退命令、旧运行中监督者直接 `failed` 并提示重启监督者（不回退命令、不杀宿主），单实例只观察不重拉，`stop`/卸载不关宿主；旧控制路径已删除；无内存活请求时终态显示如实；正常准备阶段重试保持。同一 1.2.9 还包含 junction 安全删除修复：备份/回滚清理、安装失败回滚与卸载监督者清理遇到符号链接或 junction 时只删除链接本身，不删除目标里的文件（实测归档 [2026-12-28-backup-no-follow.md](measurements/2026-12-28-backup-no-follow.md)、[2026-12-28-supervisor-no-follow.md](measurements/2026-12-28-supervisor-no-follow.md)；新增测试 `backup-safe-remove.test.mjs`、`supervisor-safe-remove.test.mjs`）。自动化全量 **2310/2310** 通过（含 junction 安全删除新测试）。Windows 桌面 **app 模式 1.2.9 已在真实生产桌面由真实会话发起重启验证成功**：pid 9344→11736、generation 1287→1288、verdict ok/mode app/processChanged true/falseSuccess false/四检全过/request succeeded/无自动回滚/会话自动续接。

## 一、被支持的 4 类环境（6 列）

| 列 | 是什么 | 关键前提 |
|---|---|---|
| **Windows 桌面** | DeepSeek Harness 桌面客户端 | `restartMode: app`（默认值） |
| **Windows web** | 托管在 Windows 上的 `dsh web` | 必须 `restartMode: command` + 一条真能重启这个进程的 `restartCommand` |
| **Linux web · 有 systemd** | 托管在真实 Linux 上的 `dsh web`，有 `systemd --user` | 同上 |
| **Linux web · 没有 systemd** | 精简镜像 / Alpine 等没有 systemd 的 Linux | 同上 |
| **WSL web · 有 systemd** | WSL 里跑 `dsh web`，发行版里开了 systemd | 同上 |
| **WSL web · 没有 systemd** | WSL 里跑 `dsh web`，没开 systemd | 同上 |

> 「有 / 没有 systemd」只影响**开机自启怎么建议**（见第三节「开机自启建议」一行）；
> 其它能力在两边一样。

## 二、图例（四选一，每格都必须落在这四种里）

| 记号 | 含义 |
|---|---|
| ✅ | **有实现，且有测试覆盖**（测试文件名写在最后一列） |
| ⚠️ | **有实现，但只到计划层 / 单测层，没有真机验证**，或者有条件才成立（条件写在格子里） |
| ❓ | **查不到或不确定**（代码里找不到对应实现，或行为依赖外部系统回答不了） |
| ❌ | **明确不支持**，格子（或说明）里写原因 |

## 三、能力矩阵

「实现与测试」一列是**同一行所有格子共用的证据**；格子里只写这一环境特有的差异。

| 能力 | Windows 桌面 | Windows web | Linux web · 有 systemd | Linux web · 无 systemd | WSL web · 有 systemd | WSL web · 无 systemd | 实现与测试 |
|---|---|---|---|---|---|---|---|
| **重启**（把 DSH 自己重启起来） | ✅ 插件用一条**脱离进程树**的命令 kill + 重新 start 应用（WMI 主、`schtasks` 兜底）；**1.2.9：app 模式真实生产桌面真机已验（pid 9344→11736、generation 1287→1288、verdict ok/mode app/processChanged true/falseSuccess false/四检全过/request succeeded/无回滚/会话自动续接）；command 模式隔离真机也已验（t29，pid 15928→13324、verdict ok/request succeeded/无回滚）**（旧 0.9.6 的 app 模式真机只是历史记录，见下面那一节） | ✅ 走 `restartCommand`；**没配就什么都不拉起**，只留检查点并如实报告。**1.2.9 已验（t31）**：Windows 隔离 hosted web（dsh CLI 0.2.2-rc.2）真实模型发起只替换 1 次、ok/processChanged=true/falseSuccess=false/request succeeded/无回滚/会话续跑（旧 1.2.6 同环境 4 请求=4 替换、未复现 6 次连环；详见「1.2.9 验证状态」） | ⚠️ 走 `restartCommand` + POSIX 脱离守护（`setsid`）：单测覆盖，**真实 Linux 实例未验** | ⚠️ 同左 | ✅ 走 `restartCommand`（只杀不拉起的 `/home/fg/restart-web.sh`）+ WSL 里的 `supervise-web.sh` 守护；**真机验过（2026-11-11）**：`generation` **53 → 54**、pid **95091 → 103723**、约 **40 秒**后页面重新可用，健康路由 `phase: restarting → idle`，日志只有**一条** `relaunching in 2s`（早一轮读数：2026-11-03，`generation` 29 → 30、pid 73512 → 114454） | ⚠️ 同左（本机 WSL 开着 systemd，无 systemd 那一档未验） | **1.2.9 已验（t20，WSL Ubuntu-22.04 隔离 hosted web，watch-host.sh 扮演 systemd）：真实模型发起正常重启 pid 8512→9037、verdict ok/processChanged=true/falseSuccess=false/四检全过/request succeeded/无回滚/续跑；假失败 failed/attempts=1/oldProcessSurvived/void/只发一次；启动窗口内真崩溃自动回滚 verified=true；未真正整机关机。WSL 无 systemd 与原生 Linux 的 1.2.9 未验。** `lib/restart.js`（命令拼装、WMI、POSIX 脱离守护、Windows 调度、执行 `restartCommand`）、`lib/supervisor.js`、`lib/restart-phase.js`、`lib/restart-verdict.js`。测试：`restart.test.mjs`、`restart-phase.test.mjs`、`restart-safety.test.mjs` |
| **DSH 本体配置或插件的改动生效**（自动路由：重载 / 刷新 / 排队重启） | ✅ 真机验过（**2026-12-07**）：`continuum_apply` 真跑通，返回 `action: reloaded`、`replaced: []`、`pending: []`；`mode: "restart"` 那条路也真跑过一次（重启成功、四项自检全过） | ⚠️ 旧版完整路由未验；**1.2.9 t31 已验 `continuum_apply(mode:'restart')` 排队重启路径**（reload/refresh 未在 Windows web 重跑） | ⚠️ **未验**（本版没跑过） | ⚠️ **未验**（本版没跑过） | ✅ 真机验过（**2026-12-07**）：路由判定正确（`replaced: ["include:dsh-autorestart"]`）、刷新后停在同一会话、正在跑的回合没被打断 | ⚠️ 同左（本版没跑过） | `lib/apply.js`（路由判定、重载后自验证、刷新令牌与心跳脚本）、`index.js`（`continuum_apply` 的注册与 `mode` 参数）、`client.js`（界面产物比对与页面刷新）。测试：`apply.test.mjs`、`apply-refresh.test.mjs`、`heartbeat-inject.test.mjs`、`session-restore.test.mjs`、`restart-internal-params.test.mjs` |
| **会话续接**（重启后接着干） | ✅ 真机验过（**2026-12-07**）：重启后会话恢复；页面刷新后回到同一会话 | ✅ | ✅ | ✅ | ✅ 真机验过（**2026-12-07**）：页面刷新后停在同一会话，正在跑的回合没被打断 | ✅ | 检查点 `lib/checkpoint.js`、启动恢复 `index.js`、`lib/lifecycle.js`（`bootPlan` 与续接提示）。**前提**：宿主真的被拉起来了（桌面靠自带重启，其余靠你的 `restartCommand` / 守护）。测试：`checkpoint.test.mjs`、`lifecycle.test.mjs`、`integration.test.mjs` |
| **重启前备份**（profile 快照） | ✅ | ✅ | ✅ | ✅ | ✅ 真机验过（**2026-11-11**）：新备份目录 `2026-11-11T05-33-49-351Z`；manifest 里 **三类插件口径真的成立** —— `link` 安装的 `dsh-autorestart 0.9.6` → `copied: true`、**156 文件 / 5,339,766 字节**，`link` 安装的 `dsh-release-board 0.1.0` → **22 文件 / 568,298 字节**；`thirdParty` 列表**约 180 项只有 name 与 version，没有任何文件**；总 `bytes` **5,958,563**（早一轮读数：2026-11-03，`snapshot.taken: true`，`<stateDir>/backups/2026-11-03T00-09-28-780Z`，6 756 009 字节，含 `node_modules-link/dsh-autorestart`） | ✅ | `lib/backup.js`（`createBackup`、`<stateDir>/backups/`）；默认 **2 份**、可设 **2–10** 份（`backupLimitInfo` 的 `BACKUP_LIMIT`，配置项 `maxBackups`）。**三类插件分开处理**：手写的 `link` 与本地化的 `localized` **连文件一起拷**（回退能原样还原），其余 `thirdParty` **只记 name + version、不拷文件**。**体积浮动的原因见下面那一节**（体积跟着插件自己的运行数据走，判据是文件数与插件清单，不是字节数）。测试：`backup.test.mjs`、`hosted-backup.test.mjs`、`backup-hygiene.test.mjs` |
| **备份完整性把关**（半份快照不许冒充备份） | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | `lib/backup.js` 的 `backupIsComplete`（要有可读 manifest **且**至少一个配置文件）；发布前校验，不完整就删掉、不给正式名字。测试：`backup-completeness.test.mjs`、`backup-identity.test.mjs` |
| **备份目录清扫**（启动时） | ⚠️ 只清插件自己留下的 | ⚠️ 同左 | ⚠️ 同左 | ⚠️ 同左 | ⚠️ 同左 | ⚠️ 同左 | 启动时有一次备份目录清扫 `removeIncompleteBackups`（`index.js` 调用、`lib/backup.js` 实现），扫掉「既无 manifest 又无配置文件」的空壳目录；但它**按设计跳过所有 `.` 开头的目录**，所以真正的「半份快照」`*.staging-*` 残留**不会被启动清掉** —— `cleanupStaleStaging` 已经写好，但**没有任何生产代码调用它**（只有测试调用）。手动删掉这类残留是安全的。测试：`backup-hygiene.test.mjs`、`backup-staging.test.mjs`。**1.2.9 加固：目录树删除不跟随符号链接/junction，只删链接本身、不删目标里的文件（宿主 Electron 实测旧行为删掉 victim、新行为保留），见 [实测归档](measurements/2026-12-28-backup-no-follow.md)** |
| **登录 cookie 清理**（重启前清掉过期凭证） | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | `lib/cookie-clear.js` + `scripts/clear-dsh-auth-cookies.mjs`；结果写进 `<stateDir>/last-cookie-clear.json`（清掉几枚、成功与否）。清不掉**不阻拦**重启，但会如实报出来。测试：`cookie-clear.test.mjs` |
| **关机倒数**（收工关机） | ✅ 真关过电 | ✅ 真关过电 | ⚠️ `systemctl poweroff`（退 `shutdown -h now`）：**POSIX 没真关过电**（用户决定不真关） | ⚠️ `systemctl` 通常不存在 → 只剩 `shutdown -h now`，**两条都可能失败**，而界面仍说「关闭这台 Linux 主机」 | ⚠️ 走 `/mnt/c/Windows/System32/shutdown.exe`，**关的是整台 Windows**（Windows 侧真关电已验，WSL 分支只到计划层） | ⚠️ 同左 | `lib/sleep.js`（`detectShutdownPlan`、WSL / Linux 分支）、`lib/host-kind.js`；`index.js` 的 `buildSleepRoute`（`/sleep` 路由）与 `sleepMutationAdmission`（改动状态的准入）、`writeSleepTraceRecord`（关机意图留下的痕迹）。**`POST /sleep`（`arm` 与 `cancel`）只接受宿主连接服务认可的请求**：连接服务在、但不认这个请求 → 拒绝，**403**，body 是 `{"ok":false,"error":"not-admitted"}`；**没有连接服务的部署降级为「回环放行 + 一条 warn」**（日志里明说这是降级、不是一次真正的鉴权）；**`GET /sleep` 行为不变**（回环或连接服务认可即可读状态）。**关机意图被清掉时**（`onDisarm`）写一份痕迹到宿主状态目录 `~/.dsh/storages/dsh-autorestart/last-sleep.json`（默认 `DSH_HOME` 下的 `storages/dsh-autorestart/`），含 `at` / `reason` / `armedAt` / `countdownSeconds` 四个字段，`reason` 取 `cancelled` / `dry-run` / `shutdown-completed` / `shutdown-failed`；**写失败只 warn，不影响主流程**。测试：`sleep-plan-posix.test.mjs`、`sleep.test.mjs`、`sleep-choice.test.mjs`、`sleep-intent.test.mjs`、`sleep-external-blockers.test.mjs`、`sleep-disarm-trace.test.mjs`、`sleep-route-auth.test.mjs` |
| **窗口记忆**（桌面窗口的位置、尺寸、最大化状态） | ✅ **1.2.2 起**：宿主由桌面壳拉起（IPC 通道 `process.send`）时记下几何，下次启动照旧恢复；默认开启、零配置 | ❌ 网页实例没有桌面壳拉起的 IPC 通道：**不注册、不写文件、不报错**，加载和以前一样 | ❌ 平台不是 Windows，**不注册、不写文件、不报错** | ❌ 同左 | ❌ 同左 | ❌ 同左 | `lib/window-state.js`（平台与宿主判定、`desktop-window-state.json` 的读写、`window-state-helper.ps1`、老 `dsh-window-state` 记录的一次性接管迁移）、`index.js`（启动时调用）。**macOS 桌面客户端同样不生效**（平台不是 Windows），见 4.1。测试：`window-state.test.mjs` |
| **开机自启建议** | ✅ 桌面版自带重启，页面直接说「这里不用装守护」 | ✅ 建议 + 可安装（计划任务；「任务被拒时退启动文件夹」只到单测） | ✅ systemd user unit | ✅ 只给两条出路（在 WSL 里打开 systemd / 让 Windows 拉起发行版），**不替用户改系统** | ✅ 真装真卸过 | ✅ 同左（无 systemd 的那两条出路） | `lib/autostart-advice.js`（`planAutostartAdvice`）、`lib/supervisor.js`（`planSupervisorInstall` / `installSupervisor` / `uninstallSupervisor`）、`lib/supervisor-config.js`（容器与无 init 的处理）、`lib/startup-mode.js`。测试：`autostart-advice.test.mjs`、`supervisor-systemd.test.mjs`、`startup-mode.test.mjs`。**1.2.9 加固：安装失败回滚与卸载监督者清理 supervisor 状态目录不跟随 junction/符号链接，只删链接本身（见 [实测归档](measurements/2026-12-28-supervisor-no-follow.md)）** |
| **设置页可见性**（四组） | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | 四组：**重启相关设置 / 关机相关设置 / 开机自启 / 遇到问题**（`client.js` 的 `settings.groups.*`）。备份的两个开关、备份份数上限与备份列表在「重启相关设置」组里；清 cookie 没有单独分组（每次重启前自动做，结果在 `last-cookie-clear.json`）。全部走普通 HTTP 路由，浏览器在哪台机器上看都一样。测试：`settings-save-notice.test.mjs`、`settings-startup-backup.test.mjs` |
| **单插件回退**（某个插件起不来） | ✅ 从备份里挑**一个**插件退回上一个版本 | ✅ | ✅ | ✅ | ✅ | ✅ | `lib/plugin-recover.js`（`restoreOnePlugin` 等）、`lib/plugin-compare.js`（`detectPluginRecovery`）。**注意**：启动时的自动检测**已经被拿掉**（宿主拒绝 boot 期工具调用），现在只有「磁盘上的报告」+「手动回退」。测试：`plugin-recover.test.mjs`、`manual-rollback.test.mjs`、`plugin-compare.test.mjs` |
| **一次性告知**（升级 / 首装弹一次） | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | 新功能公告按**功能版本**而不是包版本记账（`index.js` 的 `SLEEP_FEATURE_VERSION` 等常量），首装提问与插件失败面板同属这一层。测试：`announcement.test.mjs`、`onboarding-card.test.mjs`、`plugin-failure-panel.test.mjs` |
| **诊断信息**（报告问题） | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | `lib/diagnostics.js`（`buildDiagnostics`）；**不含访问令牌、不含密钥**。测试：`diagnostics.test.mjs`、`tool-output-schema.test.mjs` |

> **为什么这一列不写行号**：0.9.0 删掉了自动救场那一整条线（一整套模块与脚本），代码行号整体位移，
> 任何写死的行号都会指错地方。**文件名与测试文件名才是稳定的**，改完代码请回来同步这一列。

### Windows 桌面端 0.9.6 的真机确认（2026-11-11）

用户在 **DSH 桌面版**打开「**设置 → 自动重启与关机**」，逐项目视确认（**人工看截图确认**，不是跑自动化测试）：

| 项 | 确认到的 |
|---|---|
| ① 「重启前备份」说明 | 是新的**整段**：比对什么、**默认保留 2 份**、份数在下方「保留份数」里改、关掉不比对也不产存档、存档不自动还原 |
| ② 「备份包含已安装插件」 | **三行三类口径**，**缩进在「重启前备份」下面、左侧有淡竖线** |
| ③ 「保留份数」 | 显示 **2**，与「备份包含已安装插件」在**同一个缩进组**里（**已不在「备份信息」折叠内**） |
| ④ 「备份信息」折叠 | **只剩只读内容** |
| ⑤ 关机倒数秒数 | 显示 **10 秒** |

用户原话：「设置页面我看了觉得没有问题了」。

> 这一节只覆盖**设置页界面**的目视确认；Windows 桌面端**重启本身**的行为仍由上表「重启」那一行的实现与测试列负责。

### 备份体积从哪来、为什么会浮动（桌面端实测，2026-11-11）

**体积几乎全来自「连文件一起拷」的那几类插件**；线上第三方插件只往 manifest 里记名字和版本，**在磁盘上不占空间**。

桌面端实测（读数来自 `backups/<stamp>/manifest.json` 与磁盘 stat）：

| 备份 | 体积 | 文件数 | `links` | `localized` | `thirdParty` |
|---|---|---|---|---|---|
| `2026-11-11T06-36-48-336Z` | **132.1 MB** | **820** | 7 | 0 | 145（只记名字 + 版本） |
| `2026-11-11T04-13-04-262Z` | 129.2 MB | 820 | 7 | 0 | 145（只记名字 + 版本） |

`linkBytes` 是 **138,395,369** ≈ 整份副本的字节；两份备份的**结构完全一致**，只有字节数动了。

被连文件拷的 7 个插件各占多少：

| 插件 | 体积 |
|---|---|
| `dsh-codekg` | **118.7 MB** |
| `dsh-goal-guard` | 6.1 MB |
| `dsh-autorestart` | 5.1 MB |
| `dsh-secret-vault` | 1.2 MB |
| `dsh-github-guard` | 0.4 MB |
| `dsh-security-scan` | 0.3 MB |
| `dsh-web-fetch-fallback` | 0.1 MB |

**`dsh-codekg` 一个占约 86%**，它内部几乎全是自己的 `data/`（**114.0 MB**）：`snapshots/` **99.6 MB**
（108 个文件，绝大多数是工具自己写的 `run-*.json` 基线）、`graphs/` 11.4 MB、`runs/` 2.9 MB。

> **体积浮动的原因**：备份体积跟着插件**自己的运行数据**涨落（这里是 codekg 的图谱与基线）。
> **体积浮动不代表备份出错、也没漏插件**——判据是**文件数与插件清单**，不是字节总数。

### WSL web · 有 systemd 的真机验收（2026-11-11）

隔离实例（按 `docs/web-dev-instance.md` 搭起，**没碰 Windows 桌面版**）：

| 项 | 实测 |
|---|---|
| 端口 / profile | `5601` / `/home/fg/.dsh/profiles/web` |
| 加载的版本 | manifest 里是 `dsh-autorestart 0.9.6` |
| ① 页面与鉴权 | 不带 token 访问 `/` → **401**；用日志里的 token 换 cookie → **303**；带 cookie 访问 `/` → **200** |
| ② 命令模式重启 | 重启前 `generation=53`、`pid=95091`；经 `POST /__dsh_autorestart/park` 入队一次重启；约 **40 秒**后 `pid=103723`、`generation=54`，健康路由 `phase: restarting → idle`，页面重新 **200**；日志里只有**一条** `relaunching in 2s` |
| ③ 重启前备份 | 新备份目录 `2026-11-11T05-33-49-351Z`，总 `bytes` **5,958,563**。三类插件口径真的成立：`dsh-autorestart 0.9.6`（`link`）→ `copied: true`、**156 文件 / 5,339,766 字节**；`dsh-release-board 0.1.0`（`link`）→ **22 文件 / 568,298 字节**；`thirdParty` 列表**约 180 项只有 name 与 version，没有任何文件** |
| 未验 | Windows web、真实 Linux、WSL **无 systemd** 三档仍为 ⚠️（没跑过，不用推断冒充） |

#### 踩到的坑：`restartCommand` 指向「自己拉起新进程」的脚本

实例曾把 `restartCommand` 指向 `restart-web-self.sh`：那个脚本 `pkill` 之后**自己 `setsid` 拉起一个新进程**，
而 `supervise-web.sh` 守护循环在子进程退出后**也会**拉起一个。两套同时拉：一个先抢到 5601，另一个撞
`listen EADDRINUSE: address already in use 127.0.0.1:5601` 秒退，守护循环每 ~10 秒重试一次——
日志里刷出一串失败，**看起来像「插件在无限重启」，其实插件只重启了一次**（`generation` 一直停在 53）。

**正确配对**：`restartCommand` 指向**只杀不拉起**的 `restart-web.sh`，拉起完全交给 `supervise-web.sh`。
判据：重启一次后 `pgrep -af "dsh web --port 5601"` 只有 **1 个**进程、`pgrep -c -f supervise-web.sh` 只有 **1 个**
循环，日志里每次重启只有**一条** `relaunching in 2s` —— 改成这样之后，这次实测就是**一次重启、一条 relaunch、
gen 53 → 54**。完整写法见 [`docs/web-dev-instance.md`](../../docs/web-dev-instance.md)（工作区根目录那份）。

### WSL web · 有 systemd 的真机验收（2026-11-03，早一轮读数）

隔离实例（按 `docs/web-dev-instance.md` 搭起，**没碰 Windows 桌面版**）：

| 项 | 实测 |
|---|---|
| 端口 / profile / 状态目录 | `5601` / `/home/fg/.dsh/profiles/web` / `/home/fg/.dsh/storages/dsh-autorestart` |
| 加载的代码 | 插件以软链指向工作区 `plugins/dsh-autorestart`（不是 npm 旧版）；`health.version = 0.8.6`（**这一行是 0.8.6 那次验收的读数**，0.9.0 尚未在该实例上复验） |
| 重启模式 | `restartMode: command`、`restartCommand: /home/fg/restart-web.sh`（+ `supervise-web.sh` 守护） |
| ① 重启真的发生 | `generation` **29 → 30**；pid **73512 → 114454**；守护日志 `dsh web exited at 2026-11-03T08:09:31+08:00, relaunching in 2s`，随后打印新 token |
| ② 版本 | `version = 0.8.6`（同上，是那次的读数） |
| ③ 残留 | systemd user unit **0**、timer **0**、cron **0**、`*.lock` **0**；`supervise-web.sh` 1 个、`dsh web` 1 个（守护本来就该在跑，属预期值） |
| ④ 记录 | `last-restart-verdict.json`：`result: "ok"`、`mode: "command"`、四项自检 `listener` / `routes`(15 条) / `plugin` / `recovery` 全部 `ok: true`；`last-restart-request.json`：`snapshotTaken: true`、`snapshotDir: /home/fg/.dsh/storages/dsh-autorestart/backups/2026-11-03T00-09-28-780Z` |
| 未验 | Windows web、真实 Linux、WSL **无 systemd** 三档仍为 ⚠️（没跑过，不用推断冒充） |

## 四、范围外：macOS / 远程 SSH 无图形 / 容器

**这一节是结论，不是待办。** 用户已裁定：插件只对上面 4 类环境负责；
下面三种环境**未实测、不在支持范围**，装上去可能「看着能跑」，但没有任何一项承诺。

为什么不做：这三种环境缺的是**同一个东西** —— 一台「插件能自己动、且承诺会回来」的机器。
macOS 上没有任何一处代码做过真机验证；远程 SSH 无图形环境里没有桌面；
容器里「谁把宿主拉回来」由编排器说了算，插件连承诺的资格都没有。

### 4.1 macOS（`process.platform === 'darwin'`）

- 代码里只认得出它（`lib/host-kind.js`），关机计划里有一条 `osascript` 分支（`lib/sleep.js`）——
  **这条分支从未在真机上跑过**，也没有任何测试覆盖真机行为。
- **你会失去什么**：
  - 关机倒数不可靠：那条 `osascript` 分支未经真机验证；
  - **窗口记忆不生效**：它只在 Windows 桌面客户端里有（平台必须是 Windows，且宿主由桌面壳拉起），
    macOS 上**不注册、不写文件、不报错**；
  - 会话续接、备份、诊断这些与平台无关的部分理论上照常工作，但**没有任何人验证过**。

### 4.2 远程 SSH 无图形环境

- 插件不检测「我在 SSH 里」，也没有为它做任何分支。它看到的只是「一个不是桌面客户端的宿主进程」。
- **你会失去什么**：
  - 没有桌面；
  - 「开机自启建议」给出的 systemd unit 在断线后会继续存在，但**它拉起的是宿主，不是你的 SSH 会话**，
    别把它当「登录后自动接上」；
  - 会话续接仍然会发生（新宿主起来后会恢复会话），但**什么时候起来取决于你或你的守护**，不取决于有人登录。

### 4.3 容器（Docker / Compose / Kubernetes）

- 插件**只在一个地方**认容器：开机自启的推导（`lib/supervisor-config.js` 的 `detectContainer`、
  `lib/startup-mode.js` 与 `lib/autostart-advice.js`），答案是「由编排器负责，这里没有『登录时自启』」。
- **关机倒数不认识容器**：`lib/sleep.js` 只按 `platform === 'linux'` 分支，
  所以容器里拿到的计划和一台普通 Linux 一模一样（`systemctl poweroff`，退 `shutdown -h now`）。
  **早期文档写的「容器里命令是空的、什么都不会执行」与代码不符** —— 实际是「会真的去关这台 Linux」，
  在容器里可能只是失败，也可能连带影响宿主的 init 进程，**没有验证过，不要依赖**。
- **你会失去什么**：
  - 没有「开机自启」这回事：容器由编排器拉起来，插件只会在页面上这么写；
  - 关机倒数不可靠（见上），**别在容器里按那个按钮**；
  - 容器重建后，`<DSH_HOME>/storages/dsh-autorestart/` 下的检查点与备份可能一起消失 —— 那是卷挂载的事，不是插件能保证的。

> 一句话：**在这三种环境里装它，等于自己承担全部风险。**

## 五、关机：会关掉哪台机器？

这一格必须说清楚 —— 猜错了代价太大。原话来自 `lib/sleep.js` 的 `host.label`。

| 你在哪 | 关机倒数按下去会关掉什么 | 界面上的原话 | 代码 |
|---|---|---|---|
| Windows 桌面 | **这台 Windows 电脑** | 「关掉这台 Windows 电脑」 | `lib/sleep.js` |
| Windows 上的 `dsh web` | **这台 Windows 电脑** | 「关掉这台 Windows 电脑」 | `lib/sleep.js` |
| Linux 主机上的 `dsh web` | **那台 Linux 主机** | 「关闭这台 Linux 主机」 | `lib/sleep.js` |
| **WSL 里的 `dsh web`** | **整台 Windows 主机**（不是那个 WSL 小环境！） | 「WSL 里的 DSH → 关掉整台 Windows」 | `lib/sleep.js` |
| 容器 | 按 Linux 分支执行（**不是空命令**） | 「关闭这台 Linux 主机」 | `lib/sleep.js`（容器不检测，见 4.3） |
| macOS | 那条 `osascript` 分支（未真机验） | 「关闭这台 Mac」 | `lib/sleep.js` |

> ⚠️ **在 WSL 里看到关机倒数，意味着你的整台机器会关机** —— 不是只停这个 Web 服务。
> WSL 是 Windows 里的一个 Linux 小环境，关掉它只会停掉那个发行版；要让**主机**关机，
> 插件走的是挂载盘里的 `shutdown.exe`，备选是 `powershell.exe -Command "Stop-Computer -Force"` 和
> `cmd.exe /c shutdown.exe /s /f /t 0`。也就是说：**关的是主机**。
>
> WSL 的判定是**有证据的**：`WSL_DISTRO_NAME` / `WSL_INTEROP` / `/proc/version` 里有 "microsoft" / 挂载盘可读
> （`lib/host-kind.js`）。只靠挂载盘认出来时，界面会明说「疑似 WSL（仅凭 /mnt/c 探测）」而不是假装确定
> —— 因为一台手工挂了 C: 盘的真实 Linux 看起来一模一样。

**验到什么程度**：计划层有单测覆盖（`test/sleep-plan-posix.test.mjs`：WSL 的计划必须走「关整台 Windows」那条分支、
纯 Linux 的计划里不许出现任何 Windows 命令、不支持的平台命令为空且**什么都不执行**）。
**Windows 真关电在本机跑过**；**POSIX 没有真关电** —— 用户决定不真关：为一条常识证据把所有人的会话都断掉不划算。

## 六、0.9.6 明确不做的事

这一节是**承诺的反面**：写清楚插件**不会**替你做什么，免得把「有备份」听成「有人救」。

- **不监视宿主。** 没有任何常驻的监护进程，也不会在宿主崩溃后自己起来把它拉起来。
  它只在**你自己发起的那一次重启**里做事。
- **它自己不会把备份放回去。** 重启前拍的那份快照**只是存档**：不会有人在你不知情的时候把它放回去。
  想回退，你在设置页里点「回退到这一份」，自己确认。
- **没有要手工跑的东西。** 0.9.0 把旧的手工还原脚本与桌面快捷方式一起删掉了，
  出事后请用 DSH 自己的崩溃对话框，或者卸载这个插件。
- **不替你改系统配置。** 开机自启只给建议与可复制的命令，要不要用由你决定。
- **不保证第三方插件可恢复。** 备份里**连文件一起拷**的只有**你自己写的插件**与**你在本机改过的插件**
  （`link` 与 `localized` 两类）；其余**原样安装的线上第三方插件**只记名字和版本、**不拷文件**
  （它们的版本由 `pnpm-lock.yaml` 钉死，重装即可）。
- **备份有明确的排除清单（0.9.9 起）。** 只有两类不进拷贝：`.git`（可重新拉回）和 `.tmp*` 工作目录（草稿区）。
  **插件的依赖（`node_modules`）与运行数据（`data/`）在备份里**——用户 2026-11-21 拍板：恢复后要开箱即用，
  不接受「补一次 `pnpm install` + 重建图谱」。本机实测：一份备份 **928.1MB / 35,187 文件**
  （`dsh-agent-teams` 依赖 558.5MB、`dsh-codekg` 图谱 317.0MB），排除掉的是 `.git` 56.8MB 与 `.tmp*` 7.3MB。
  **清单会记下跳过了什么**（`skipped: [{plugin,name,files,bytes}]`）。
  仍然**不提供设置项让用户逐个挑**——当前是写死的默认口径。

## 七、旧版本文档里已经订正的说法

| 旧说法 | 实际行为 | 依据 |
|---|---|---|
| 「重启前备份默认留 2 份」 | **默认 2 份**，可在设置页设为 **2–10** 份（`maxBackups`） | `lib/backup.js` 的 `backupLimitInfo`、`index.js` 的 `maxBackups` schema |
| 「容器里关机命令是空的、什么都不会执行」 | 容器**不被识别**，走普通 Linux 分支（`systemctl poweroff` → 退 `shutdown -h now`） | `lib/sleep.js` |

**1.2.4 的真机读数**（2026-12-12 ~ 13，两端都真跑过）：

- **桌面端（DSH 0.3.0-rc.1）**：`GET /__dsh_autorestart/health` → **200**，`{"ok":true,"version":"1.2.4","phase":"running","pendingRestart":false}`；全量测试 `1746 / 1746 / fail 0`（exit 0）。
- **托管 `dsh web`（DSH 0.2.2-rc.2，WSL Ubuntu-22.04，端口 5601）**：同一健康路由 **200**，`version 1.2.4`、`bootId c76d27af…`；实例记录 `access.json` **带 token**（`hasToken: true`，这正是恢复 `connection.authenticatedUrl` 后的效果）；`POST /sleep {"action":"cancel"}` **无凭据** → **403 `not-admitted`**、**真实 cookie 会话**（`?token=` 换 cookie，303 + 4 个 cookie）→ **200** 且处理器真的返回了状态；`GET /sleep` 无凭据 → **200**（只读状态，不受严格门影响）。
- **版本闸**：`engines.dsh = ">=0.2.2-rc.2 <0.4.0-0"`。下界 = 插件仍要支持的托管 `dsh web`；上界挡未来的 0.4.0。实测 `0.2.2-rc.2` 与 `0.3.0-rc.1` 都 SATISFIED，`0.4.0` 不满足（宿主自带 semver 7.8.6 + `includePrerelease`）。
- **两代宿主的分工**（本版的核心）：`0.2.2-rc.2` **仍带** `requestRejection` / `authenticatedUrl`，但它的 webserver **完全不认路由的 `auth`**（`authorize/authPolicy` 命中 0）→ 插件必须自己问宿主；`0.3.0-rc.1` 这两个接口**没了**，改由宿主读 `auth` 在 handler 之前鉴权，签名 URL 走 `webserver/entry-url` 事件。
- **未验（如实写）**：托管 web 的**设置页里「插件条目可见」**这一层本轮没抓到（设置页入口的 selector 两次匹配失败）；WSL 无 systemd / 原生 Linux 两栏本版未验。

## 八、怎么自己验一遍

插件自带测试套件，在包目录下跑：

```sh
node --test
```

想确认「这台机器被认成什么」：打开设置页看「开机自启」那一组，它与 `GET <healthPath>` 报的是同一份答案。

---

**事实核对日期**：2026-11-11（对照 0.9.6 的源码逐个函数核对）。
**这一版不再写行号**：0.9.0 删掉了一整套自动救场模块，行号整体位移，写死行号会指错地方；
文件名与测试文件名是稳定的，改完代码请回来同步这一列。

## 九、已知限制：Linux 桌面救援按钮可能点不动（2026-12-07 记）

**现象。** Linux 上装出来的桌面救援图标，它的启动行（`.desktop` 的 `Exec=`）**直接指向插件目录里的
`tools/rescue/launch-rescue.sh`**；而这个脚本在版本库里是 `100644`（不可执行），打包后的权限位实测是
`-rw-r--r--`。安装器只给「桌面图标文件」加可执行位，**没有给脚本本身加**。

**因此。** Linux 用户双击救援按钮**可能没有反应**。

**没有验证过（如实写）。** 这一条**没有在真实 Linux 桌面上验证过**。本机有 WSL（Ubuntu-22.04），
能验的只是机制层（权限位、启动行指向谁、直接执行会不会被拒）；**验不了**的是真实桌面上「双击图标」
那一步 —— WSL 没有桌面环境，也没有真实桌面会话。

**macOS 不受影响。** 它把脚本复制一份到桌面再赋权。

**当前处置。** 用户决定**先不修**，如实记在这里。发版流程第 1 步里「`.sh` 在版本库中必须是可执行位」
这一项目前**不满足**。

**要修的话。** 给版本库里的脚本标上可执行位，并让安装器装的时候也给脚本补一次，再加一条测试钉住。

## 十、1.2.6 的真机读数（2026-12-17）

- **Windows 桌面端（`restartMode: app`）**：gen 1272 重启成功（新进程号 21044、新启动标识 9d3551a4…、新端口 61928）。两支正在跑的 AgentTeams 团队被宿主确认暂停，重启后恢复运行、任务继续推进（`goal-create-reminder` 未完成任务清零，`mini-hr-n3-cleanup` 继续减少）；被缴械的目标由插件重新武装（`resume-disarmed-goal`）；发起者被续跑消息叫醒并留痕（`results[]` 两行）；`scannedDirs` 9 个根，含 `\\wsl.localhost\Ubuntu-22.04\home\fg\mini-hr\.agent-teams`。
- **同一轮真机暴露并随后修复的稳定性问题（t59 / t61）**：新启动在恢复跑完之前又执行旧重启的轮询（缴械时间比新进程启动晚 11 秒）、恢复团队 5 秒超时把已成功记成失败、已确认的暂停被后续轮询戳回 `pausing`。修法（新启动不抢跑轮询；恢复团队 30 秒预算 + 按版本号严格增与新恢复请求号核验；同轮已确认不再被覆盖）由自动化必红与只读探针验证，**尚未经过随后一次真机新启动复核**。
- **WSL Ubuntu-22.04 托管 web 端（`restartMode: command`，`dsh web --port 5601`，2026-12-17 18:08–18:28）**：插件以软链加载；`continuum_status` 正常返回（`ok:true`、`phase:running`、`generation:79`、`stateFile` 在 `/home/fg/.dsh/storages/dsh-autorestart/state.json`）；非法 `mode:"not-a-real-mode"` 被说明并按 auto 处理（`action/did = reloaded/reload`）；由工具发起真重启后，pid 40862→64561、bootId 3139cabf→2be042de、generation 79→80，`last-restart-verdict` 的 `result:ok`（listener / routes / plugin / recovery 四项全 true），`last-recovery.json` 的 `interruptedSessions`/`recoveredSessions` 均为 `session-6a9a98d7-…`，`results[0].action="goal-lookup-failed"`（续跑消息已入队），该会话自动续接；用新 token 重开页面 title 正常、`hasError:false`。详见 [`docs/measurements/2026-12-17-1.2.6-web端实测.md`](measurements/2026-12-17-1.2.6-web端实测.md)。
- **未验（如实写）**：因我们暂停团队导致目标暂停、再由插件经宿主恢复（`resume-paused-by-us-goal`）在真机上仍没有读数，只有全链路自动化用例；web profile 的 AgentTeams 插件本身导入失败（既有环境问题，非本版改动），web 端未覆盖团队恢复路径。
