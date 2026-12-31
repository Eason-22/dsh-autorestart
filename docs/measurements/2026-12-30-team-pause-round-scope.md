# 2026-12-30 团队暂停归还的轮次归属：1.2.10 真机读数、问题与 1.2.11 实施 / 测试记录

## 日期

2026-12-30（1.2.10 真机重启 20:43 前后；1.2.11 代码、测试与文档同日完成）

## 版本

- **真机被测版本：1.2.10**（源码提交 `0c97aa5`，主检出本地快进到该提交，未 push；宿主启动前后 health：`1.2.9` → `1.2.10`）。
- **本次实施版本：1.2.11**（工作树基于 `0c97aa5`，含 T1 / T2 / 修复轮次与 T3 的未提交改动；T3 不执行 git commit）。`package.json` `version` 与 `index.js` `PLUGIN_VERSION_FALLBACK` 均为 `1.2.11`。

## 环境

- Windows 桌面宿主（产品桌面客户端，app 模式）；插件以 `link:` 装入真实 profile。
- 真机读数来自 2026-12-30 20:31–20:43 对真实桌面宿主的两次快照（重启前 / 重启后）与同一时段的会话日志。
- 1.2.11 的自动化读数在本机普通 Node 下、经共享沙箱启动器 `support/dsh-test-sandbox/bin/dsh-sandbox.mjs run --owner dsh-autorestart` 运行；每个运行根由沙箱回收（`cleanup.ok:true`）。

## 测什么

### A. 1.2.10 真机重启（只写实际读到的）

1. 重启前插件对“本轮为放行重启而暂停的团队”写入暂停账本：预期 `status: paused`、`lastConfirmed.generation` 等于本轮 generation、带队长 sessionId。
2. 新宿主启动恢复应唤醒相关会话，并由内置 AgentTeams 归还程序把本轮暂停的团队恢复成 `running`：预期 `resumed`、`resumedTeams`、`failedTeams`、团队记录 `runtimeControl` 与 `resume.requestId` 可核对。
3. 同时观察启动唤醒名单与归还程序考虑过的团队，检查是否存在本轮以外的旧账本团队被唤醒 / 归还。

### B. 1.2.11 自动化

1. 账本只认本轮：`confirmedPausedTeamCaptains` / `pausedByThisRestart` 只取当前 generation、已确认且未归还的暂停；上一代、未确认尝试、用户自己暂停、已归还行都不算。`markPausedTeamsReturned` 只写本轮命中行，带 `returnedAt` / `returnedBootId` / `returnedReason`，幂等。
2. 启动结清（t15/F1、F3 口径）：恢复开头钉住本轮 generation；恢复正常播报后只把内置 AgentTeams 参与者实际尝试过的行（其明细的 `resumedTeams` + `failedTeams`）结清为 `boot-returned`，未尝试过的行保持打开（明细缺失按未尝试处理、不标已归还）；尝试过但失败的行也结清（以后不会自动再唤醒，需手动恢复）；恢复抛错不结清；同一个 generation 第二次启动零唤醒、零 resume POST。`resumeOnBoot=false` 的新启动**先播报、后结清**：先 `announceRecovery`（内置参与者仍归还本轮团队），播报结束后在 `.finally()` 里按 `recovery-disabled` 结清本轮实际尝试过的行并清掉钉住值；播报整体失败（无参与者明细）则整轮回退结清本轮 confirmed 行；热重载绝不结清。
3. 作废 / 被取代立即归还：取消工具（`mine` / `all`）、HTTP 取消路由、`dropRestartRequest`、失败收尾、新 `start` 请求取代旧轮时，本轮已确认暂停且未归还的团队经 AgentTeams 自己的认证路由归还并结清；失败只警告；`join` 不释放；启动自身结算旧请求不抢跑归还。目标归属（缴械 / 重新武装 / 目标暂停与恢复）零改动。
4. 版本与文档：`package.json` 无 BOM 严格 JSON 为 `1.2.11`、`engines.dsh` 仍为 `>=0.2.2-rc.2`；`index.js` 仅版本常量一行；`test/host-compat.test.mjs` 断言同步；中英文 README 的团队恢复口径与 1.2.11 摘要一致（`test/readme-parity.test.mjs`）。

## 怎么跑的

### A. 1.2.10 真机

真实宿主由用户会话经插件重启（app 模式），重启前后各读取一次 health、暂停账本 `paused-teams`、`last-recovery`、`last-restart-verdict`、本轮团队记录 `silkroad-ui-skill-plana` 的 `team.json` 与会话状态。原始快照当时保存在草稿区 `C:/Users/Administrator/.dsh-scratch/work/autorestart-realmachine-20261230-203145/`（`before-*` 为 20:31 侧、`after-*` 为 20:43 侧），**未入库**，长期只以本记录摘录的关键读数为准。

### B. 1.2.11 自动化（命令原文，cwd = 本工作树）

```bash
node "C:/Users/Administrator/Documents/deepseek-harness/default-workspace/support/dsh-test-sandbox/bin/dsh-sandbox.mjs" run --owner dsh-autorestart -- node --test test/host-compat.test.mjs test/dual-host-compat.test.mjs test/continuation-teams-hint.test.mjs test/team-captain-return-flow.test.mjs test/team-captain-wake.test.mjs

node "C:/Users/Administrator/Documents/deepseek-harness/default-workspace/support/dsh-test-sandbox/bin/dsh-sandbox.mjs" run --owner dsh-autorestart -- node --test test/readme-parity.test.mjs test/pause-ledger.test.mjs test/pause-ledger-cycle-scope.test.mjs test/recovery-ownership.test.mjs test/team-captain-round-lifecycle.test.mjs
```

另执行 JSON / 首个字节校验与范围核对（见下）。

## 原始读数

### A. 1.2.10 真机（重启前后）

**重启前 / 后 health（快照原文摘录）：**

```text
before-health: {"version":"1.2.9","bootId":"826e2519-e338-4255-9c33-2424c1b70256","pid":24992,"phase":"running","generation":1291}
after-health:  {"version":"1.2.10","bootId":"379cdae1-841b-4a9a-8dc1-ebcb2c2a0b27","pid":28664,"phase":"running","generation":1292}
```

**重启 verdict（`after-last-restart-verdict.json`）：** `result:"ok"`、`mode:"app"`、`generation:1292`、`bootId:"379cdae1-841b-4a9a-8dc1-ebcb2c2a0b27"`、`previousBootId:"826e2519-e338-4255-9c33-2424c1b70256"`、`durationMs:59888`；即 1.2.10 真机重启本身已成功。

**暂停账本（`after-paused-teams.json`，`updatedAt:1798634451634` = 本地 20:40:51.634）：**

```json
"silkroad-ui-skill-plana": {
  "lastConfirmed": { "generation": 1292, "at": 1798634451603, "sessionId": "session-fe4c132a-2704-49a2-ae7d-00d61ba3fb3b" },
  "generation": 1292, "at": 1798634451603, "status": "paused",
  "sessionId": "session-fe4c132a-2704-49a2-ae7d-00d61ba3fb3b"
}
```

同一账本里还留着更早的手动暂停：`silkroad-v023-packages-large-screen`（generation 1291，`sessionId` 同为 `fe4c132a…`；该团队目录实际已归档到其项目的 `.agent-teams/archive/silkroad-v023-packages-large-screen`，只是不在扫描层，扫描结果里看不到它并不表示目录缺失）与 `mini-hr-realtime-sync`（generation 1291，`sessionId: session-e612fcfd-2fe4-4ae0-92c1-f82f5a46d88f`，快照时 `status:"paused"`；恢复快照的 `skippedTeams` 记为 `{"teamId":"mini-hr-realtime-sync","reason":"settled"}`，即已结算、无待办；其 `team.json` 中 t12 状态为 `failed`，`settled` 只表示恢复程序把它按已结算跳过）。

**启动恢复（`after-last-recovery.json`）：**

```text
interruptedSessions: [session-f5728e53-…, session-fe4c132a-2704-49a2-ae7d-00d61ba3fb3b, session-e612fcfd-2fe4-4ae0-92c1-f82f5a46d88f]
recoveredSessions:   [session-fe4c132a-…, session-e612fcfd-…, session-f5728e53-…]
bootWake.pausedTeamCaptainsAdded: [session-fe4c132a-2704-49a2-ae7d-00d61ba3fb3b, session-e612fcfd-2fe4-4ae0-92c1-f82f5a46d88f]
participants.called[agent-teams].ok: true
detail: mode "interrupted-only", teamsConsidered 9, resumed 1, skipped 7,
        resumedTeams [{ teamId: "silkroad-ui-skill-plana", via: "http" }], failedTeams [],
        pausedTeamsConsidered: ["silkroad-v023-packages-large-screen", "mini-hr-realtime-sync", "silkroad-ui-skill-plana"]
        skippedTeams mini-hr-realtime-sync: { teamId: "mini-hr-realtime-sync", reason: "settled" }
```

**本轮团队记录（`after-art-team.json`）：** `silkroad-ui-skill-plana` 的 `runtimeControl` 为 `status:"running"`、`revision:4`、`epoch:2`、`resume.requestId:"deb365e3-af2d-4a1e-b4cc-ff256b4871f6"`（`createdAt:1798634600658` = 本地 20:43:20.658），`updatedAt:1798634605506`（20:43:25.506）。即本轮团队**确实被归还并恢复运行**，成员继续工作、新开任务。

**多唤醒的证据（同一时段会话日志）：** 本轮绘画团队长 `fe4c132a` 于 20:43:08 收到续跑提示（启动恢复在 20:43:20 完成的同一轮内）、20:43:29 首次调用 `agent_teams_status`，属正常续跑；**旧账本 `mini-hr-realtime-sync` 的队长 `e612fcfd` 也在 20:43:20 被唤醒**，20:43:50 查团队状态，20:44:22 又把此前修复的总结发了一遍，20:44:26 `turn/end completed`。恢复快照把 `mini-hr-realtime-sync` 记为 `skippedTeams` 的 `reason:"settled"`（已结算、无待办）；其 `team.json` 中 t12 状态为 `failed`，`settled` 只表示恢复程序把它按已结算跳过。这一轮多唤醒未改动任何数据。

**读数结论：** 1.2.10 主链路真机通过（本轮暂停团队被归还一次、恢复为 running）；同时确认副作用：旧账本的上一代团队（`mini-hr-realtime-sync`，generation 1291）被 `bootWake` 唤醒并多跑一轮。根因是团队侧暂停账本读取仍允许 g-1 旧窗口。

### B. 1.2.11 自动化读数

**T1 完成时带回（来源：T1 任务回报，在 t11 修复轮加例之前，经共享沙箱）：**

```text
node --test test/pause-ledger.test.mjs test/pause-ledger-cycle-scope.test.mjs test/recovery-ownership.test.mjs
→ tests 81 / pass 81 / fail 0 / exitCode 0（cleanup.ok=true）
```

当时新增 `test/pause-ledger-cycle-scope.test.mjs` 20 用例。以下三条必红是 T1 在 **t11 修复轮加例前、20 例版本上**测得（临时改动后已还原；未在 24 例版本上重测）：

```text
① 严格轮次回退为旧 g-1 窗口   → tests 20 / pass 13 / fail 7 / exit 1
② 去掉 returnedAt / 未归还过滤 → tests 20 / pass 11 / fail 9 / exit 1
③ 新确认继承旧 returned*       → tests 20 / pass 17 / fail 3 / exit 1
```

**T1 当前树实测（t11 修复轮新增 4 个并发 / 收敛用例后；来源：T3 文档修复轮（t13）运行，共享沙箱）：**

t11 给 `test/pause-ledger-cycle-scope.test.mjs` 新增 4 个用例（⑦ mark×stamp、stamp×stamp 交错；⑧ converge 保留 returned*、同轮二次暂停），该文件由 20 例变为 24 例，T1 三件套由 81 变为 85。T3 文档修复轮（t13）实跑：

```text
node --test test/pause-ledger.test.mjs test/pause-ledger-cycle-scope.test.mjs test/recovery-ownership.test.mjs
→ tests 85 / pass 85 / fail 0 / exitCode 0（root 20261230T141538Z-04be030f）

node --test test/pause-ledger-cycle-scope.test.mjs
→ tests 24 / pass 24 / fail 0 / exitCode 0（root 20261230T141603Z-cf3fe70e）
```

**T2 完成时带回（t15 修复轮加例前；来源：T2 任务回报，经共享沙箱）：**

```text
必红（team-captain-wake + team-captain-return-flow + team-captain-round-lifecycle 当时共 30 用例，均已还原）：
① 去掉启动结清调用     → 22 pass / 8 fail / exit 1
② 禁用作废归还钩子     → 24 pass / 6 fail / exit 1
③ 去掉恢复开始代际 pin → 13 用例 12 pass / 1 fail / exit 1
最终定向验证（t11 并发改动落地后）：113 tests / 113 pass / 0 fail / exit 0
（来源：T2 回报的最终定向运行，共享沙箱 root 20261230T140413Z-cb493d9c；T2 回报未列文件清单。
  注：中途新增并发用例曾偶发红一次，重跑全绿。）
```

**T2 / t15 后的当前树复核（来源：T3 文档修复轮（t17）运行，共享沙箱）：**

t15 修复轮把 `team-captain-round-lifecycle` 由 13 例加到 17 例（新增 F1/F2/F3 的断言），team 三文件由 30 例变为 34 例；T2 的必红读数（22/8、24/6、12/1）是 t15 加例前在 30 用例版本上测得的。

```text
node --test test/team-captain-wake.test.mjs test/team-captain-return-flow.test.mjs test/team-captain-round-lifecycle.test.mjs
→ tests 34 / pass 34 / fail 0 / exitCode 0（root 20261230T154941Z-d72ed0ec）

node --test test/pause-ledger.test.mjs test/pause-ledger-cycle-scope.test.mjs test/recovery-ownership.test.mjs test/requester-trace.test.mjs
→ tests 113 / pass 113 / fail 0 / exitCode 0（root 20261230T154923Z-1b89545a）
```

即 T2 的 113/113 对应的是“账本 / requester 四文件”这条定向（不是上面三个 team 文件；当前树三文件为 34/34），当前树复跑同为 113/113。

**T3 文档修复轮（t17）当前树实跑（含 t15 修正；来源：T3 文档修复轮（t17）运行，共享沙箱）：**

```text
Command 1: node --test test/host-compat.test.mjs test/dual-host-compat.test.mjs test/continuation-teams-hint.test.mjs test/team-captain-return-flow.test.mjs test/team-captain-wake.test.mjs
ℹ tests 61 / pass 61 / fail 0 / cancelled 0 / skipped 0 / todo 0（root 20261230T154908Z-f32b9590）

Command 2: node --test test/readme-parity.test.mjs test/pause-ledger.test.mjs test/pause-ledger-cycle-scope.test.mjs test/recovery-ownership.test.mjs test/team-captain-round-lifecycle.test.mjs
ℹ tests 108 / pass 108 / fail 0 / cancelled 0 / skipped 0 / todo 0（root 20261230T154919Z-a4d4c7e2）

Command 3: node --test test/readme-parity.test.mjs test/host-compat.test.mjs
ℹ tests 29 / pass 29 / fail 0 / cancelled 0 / skipped 0 / todo 0（root 20261230T154906Z-c880a069）

全量: node --test "test/*.test.mjs"
ℹ tests 2377 / pass 2377 / fail 0 / cancelled 0 / skipped 0 / todo 0（root 20261230T154952Z-3060d0de）
```

（历史上 T3 文档修复轮（t13）当时相关套件为 104/104；t15 给 lifecycle 增加 4 个用例后，当前树为 108/108。）

**最终整合验收（t10，提交前在最终整合树 `dsh-f5728e53-6bc1`；来源：t10 集成任务，共享沙箱）：**

```text
node "C:/Users/Administrator/Documents/deepseek-harness/default-workspace/support/dsh-test-sandbox/bin/dsh-sandbox.mjs" run --owner dsh-autorestart -- C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/run-tests.ps1
ℹ tests 2377 / suites 0 / pass 2377 / fail 0 / cancelled 0 / skipped 0 / todo 0
ℹ duration_ms 94247.1149
run-summary: exitCode 0, cleanup.ok true, root 20261230T155641Z-f5a5aed8
```

（本次提交前的最终全量读数与上面 t17 的 2377/2377 一致；t10 只更新了文档读数与署名，未改生产代码或用例。）

覆盖的作废 / 取代场景用例名（Command 2 输出原文节选）：热重载不结清；取消工具 `mine` / `all` 经认证 resume 路由归还本轮团队并结清且不阻塞回答；HTTP 取消路由同样归还并结清；`dropRestartRequest` 路径归还并结清、非有限 generation 不做任何事；新 `continuum_apply` 请求取代旧轮时归还旧轮暂停团队并结清、`join` 不释放；resume 路由失败只警告、取消回答成功且账本仍结清；pinned round（恢复期间 `state.generation` 推进仍用恢复开头钉住的一轮）；正常执行的启动结清记为 `boot-returned`、绝不走 abandoned 归还；attempted-only settlement（F3）：参与者归还真实团队，没碰过的 ghost 暂停行保持打开；参与者关闭（mode off）未尝试任何团队：账本行保持打开；`resumeOnBoot=false` 先播报，参与者归还团队（1 次 POST、team.json 回到 running）后再在 `.finally()` 结清（t15/F1）。

**版本与 JSON 校验（T3 文档修复轮（t13/t17））：**

- `package.json`：`JSON.parse` 通过，`version` 为 `1.2.11`，`engines.dsh` 仍为 `>=0.2.2-rc.2`，文件首 3 字节不是 `EF BB BF`（无 BOM）。
- `index.js` 版本相关改动仅 `PLUGIN_VERSION_FALLBACK` 一行（1.2.10 → 1.2.11）；其余 `index.js` 改动均为 T2 生产实现。
- `test/host-compat.test.mjs` 标题与断言为 `1.2.11`；`test/dual-host-compat.test.mjs` 无版本字面量，未改。

## 结论

- **1.2.10 真机：** 主链路通过（本轮暂停的 `silkroad-ui-skill-plana` 被归还一次、`running`、成员继续）；暴露旧账本跨轮次唤醒副作用（旧 generation 1291 的 `mini-hr-realtime-sync` 队长被多唤醒一轮，未改数据）。
- **1.2.11 实现：** 账本严格本轮 + 已归还留痕；启动恢复钉住本轮并结清（t15 修正为只结清参与者实际尝试的 `resumedTeams` + `failedTeams`；`resumeOnBoot=false` 先播报、后在 `.finally()` 结清）；作废 / 撤回 / 失败 / 被取代立即归还本轮团队；目标归属逻辑未动。自动化（T1 / T2 / t15 / T3 文档修复轮读数见上）全绿，当前全量 2377/2377。
- **1.2.11 真机复验（2026-12-31 00:13，Windows 桌面，app 模式）：通过。** 详见下方新增章节「1.2.11 真机复验（2026-12-31 00:13）」。

## 1.2.11 真机复验（2026-12-31 00:13）

- **环境与版本：** Windows 桌面 app 模式；重启前宿主 1.2.10（pid 28664、bootId `379cdae1-841b-4a9a-8dc1-ebcb2c2a0b27`、generation 1292），主检出本地快进到 `b90f752`；重启后宿主 **1.2.11**（pid 17920、bootId `7d26cdaf-db8a-460a-b6ea-2a2a608c7be2`、generation 1293）；启动自检四项全过，verdict `ok`（durationMs 213298）。
- **本轮暂停：** 2026-12-31 00:09:04 暂停账本对 `silkroad-v024-bing-copy` 写入 confirmed paused（generation 1293、captain `session-fe4c132a-2704-49a2-ae7d-00d61ba3fb3b`、at 1798646944135；重启前宿主 1.2.10 执行软暂停）。
- **只唤醒本轮：** 新启动 `state.bootWake.pausedTeamCaptainsAdded` 只含 `session-fe4c132a…`，`candidates` 只有发起者 `session-f5728e53…` 与该队长；旧账本记录（gen 1291 的 `mini-hr-realtime-sync`、gen 1291 的 `silkroad-v023-packages-large-screen`、gen 1292 的 `silkroad-ui-skill-plana`）均未被唤醒。`last-recovery.json` 的 `interruptedSessions`/`recoveredSessions` 只有 `session-f5728e53…` 与 `session-fe4c132a…`；旧 mini-HR 队长 `session-e612fcfd…` 不在其中，其会话日志在本次重启后零新增活动（最后一条仍是 2026-12-30 20:44:26 的 turn/end）。
- **只归还本轮（一次）：** `last-recovery.json` 的 AgentTeams 参与者明细：`teamsConsidered=9`、`resumed=1`、`skipped=7`、`pausedTeamsConsidered=["silkroad-v024-bing-copy"]`、`resumedTeams=[{teamId:"silkroad-v024-bing-copy", via:"http", confirmedBy:"team-file"}]`、`failedTeams=[]`；旧团队只出现在 `skippedTeams`（`mini-hr-realtime-sync` 为 `settled`），不进入考虑归还的集合。
- **账本已归还标记：** 重启后 `paused-teams.json` 中 `silkroad-v024-bing-copy` 条目新增 `returnedAt`（2026-12-31 00:14:10 本地）、`returnedBootId=7d26cdaf-db8a-460a-b6ea-2a2a608c7be2`、`returnedReason="boot-returned"`，status 仍为 paused、generation 1293；三条旧轮次行（1291/1291/1292）字段原样未动（没有 returned*）。
- **团队继续干活：** `silkroad-v024-bing-copy/team.json` 在归还后回到 `runtimeControl.status="running"`（revision 4、epoch 2、owner `bbf25784…`、新 resume `requestId=5a00814e-3c8e-42c4-b132-e70356d391ca`、startedMemberNames=[implementer-4, reviewer-1, reviewer-2]）；成员 implementer-4、reviewer-1、reviewer-2 处于 working；队列里仍有 unfinished=6。队长 `fe4c132a` 的会话日志在 00:13:03 收到新版团队续跑提示（原因为 captain of a team paused by this restart…），00:13:25 调用 `agent_teams_status`，00:14:50 给 implementer-4 发补充消息并于 00:14:52、00:15:00 新开任务，证明团队实际继续推进。
- **证据快照：** 草稿区 `C:/Users/Administrator/.dsh-scratch/work/autorestart-realmachine-1.2.11-20261231-000012/`（`before-health.json`、`before-paused-teams.json`、`before-art-team.json`、`after-health.json`、`after-last-restart-verdict.json`、`after-paused-teams.json`、`after-last-recovery.json`、`after-art-team.json`、`after-state.json` 等，未入库；本记录已摘录关键读数）。
- **本次未覆盖：** 取消 / 作废 / 被取代轮次在真机上的立即归还、恢复异常与 `resumeOnBoot=false` 先播报后结清、真实宿主上取消恰逢团队 `pausing`、同代次第二次启动零唤醒，均仍只有自动化覆盖；真机上只验证了「本轮暂停→本轮重启→归还一次→标记已归还、旧账不唤醒」主链路。

## 证据文件

- 1.2.10 真机原始快照：草稿区临时目录（`before-health.json`、`after-health.json`、`after-last-restart-verdict.json`、`before-paused-teams.json`、`after-paused-teams.json`、`after-last-recovery.json`、`after-art-team.json`、`after-state.json` 等），**未入库**；本记录已摘录关键读数。会话日志中的唤醒 / 结束时刻（20:43:08、20:43:20、20:43:29、20:43:50、20:44:22、20:44:26）出自同一时段的真实会话记录，同样未入库。
- 1.2.11 自动化读数：T3 文档修复轮多次共享沙箱运行的 `run-summary`（`exitCode:0`、`cleanup.ok:true`）：T3 文档修复轮（t13）当时为验证命令 61/61、相关套件 104/104、T1/T2 定向 85/85、24/24、30/30、113/113；t15 修正后由 T3 文档修复轮（t17）在当前树复跑为验证命令 61/61（root `20261230T154908Z-f32b9590`）、相关套件 108/108（root `20261230T154919Z-a4d4c7e2`）、`readme-parity` + `host-compat` 29/29（root `20261230T154906Z-c880a069`）、team 三文件 34/34（root `20261230T154941Z-d72ed0ec`）、四文件 113/113（root `20261230T154923Z-1b89545a`）、全量 2377/2377（root `20261230T154952Z-3060d0de`）；最终整合验收 t10 提交前在最终整合树重跑全量 2377/2377（root `20261230T155641Z-f5a5aed8`，`exitCode 0`、`cleanup.ok:true`）；另有 T1 / T2 回报的读数（已在上面标明来源与运行 root）。新增测试文件 `test/pause-ledger-cycle-scope.test.mjs`（T1，后由 t11 加至 24 用例）与 `test/team-captain-round-lifecycle.test.mjs`（T2，后由 t15 加至 17 用例）随仓库入库。
- 1.2.11 发布说明：[`docs/releases/v1.2.11.md`](../releases/v1.2.11.md)；变更日志 `CHANGELOG.md` 顶部 1.2.11 条目。

## 限制

- **1.2.11 已完成一次真机重启复验（2026-12-31 00:13）**；本次真机验证了主链路（旧账本记录不再唤醒队长、本轮暂停团队被归还一次并结清、团队回 running 且成员继续工作）。不得把 1.2.10 的 20:43 读数当成 1.2.11 已验证；1.2.11 只做了这一次真机，其余边界（作废 / 取消 / 恢复异常 / 同代二次启动等）仍为自动化覆盖。
- 作废 / 被取代轮次立即归还、恢复异常不结清、`resumeOnBoot=false` 先播报后结清、恢复期间代际被推进的 pin、以及“真实宿主上取消 / 作废恰逢团队仍 `pausing`”等边界，目前均为自动化覆盖，未在真机触发。
- **T16-N2（已裁决为可接受取舍，不作为缺陷修复承诺）：** 参与者关闭 / 跳过（未尝试）的团队行保持打开，但严格本轮口径下后续不同代轮次不会再读它。对已结算（`settled`）/ 未批准（`staged`）/ 用户叫停（`halted`）这些本就不该自动归还的团队，这是预期行为；对“自动归还被关闭（mode off）”则遵循用户关闭自动归还的选择，该团队需要用户手动恢复。
- **F4 取舍：** 本轮实际尝试过但归还失败的团队行也标记已归还，以后不会被自动再唤醒，需要手动恢复。
- 1.2.10 真机只覆盖 Windows 真实桌面 app 模式一次重启；未覆盖 WSL / 原生 Linux / 隔离桌面上的团队归还行为。
- 1.2.10 真机快照与会话日志未入库（草稿区临时产物），本记录只保留可核对的摘要 / 关键字段；不把临时路径作为长期依赖。
- T2 回报中提到新增并发用例曾偶发红一次、重跑全绿；T3 文档修复轮（t17）本次复跑（Command 1 / 2 / 3、全量及各定向复测）均为 0 fail。
- T1 的三条必红读数（13/7、11/9、17/3）是 T1 在 t11 修复轮加例前、20 例版本上测得的；t11 加例后的 24 例版本没有重测三条必红，只实跑了 24/24 与三件套 85/85。
- 已知低风险项（本轮未改）：`lib/agent-teams-recovery.js` 的 `recover()` 用 `Promise.all` 等待选中团队，若某个 `resumeOne` 抛错（正常路径已捕获并记入 `failedTeams`，仅异常路径可能）会丢失其它团队已恢复的结果。
