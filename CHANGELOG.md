中文 / English

## 1.2.11 — 2026-12-30

修复团队暂停归还的轮次归属：只认本轮重启暂停的团队，本轮回来归还一次并在账本标记已归还；去掉“上一代也算”的旧窗口与跨轮次重复唤醒；补齐轮次取消 / 撤回 / 失败 / 被取代时对本轮暂停团队的立即归还；目标归属逻辑不动。

### 团队暂停归还只认本轮：本轮暂停、本轮归还一次、已归还落账

- **1.2.10 真机验证结果与暴露的问题（2026-12-30 20:43，宿主 1.2.10，generation 1291→1292）。** 真机主链路通过：重启前 20:40:51 的暂停账本为本轮暂停的 `silkroad-ui-skill-plana` 写下 confirmed paused（gen 1292，队长 `session-fe4c132a-2704-49a2-ae7d-00d61ba3fb3b`）；新宿主启动后 `resumed=1`、`resumedTeams=[{teamId:"silkroad-ui-skill-plana", via:"http"}]`、`failedTeams=[]`，团队记录回到 `running`（revision 4、epoch 2、新 resume `requestId`），成员继续工作并新开任务。但同一份读数暴露旧账本跨轮次唤醒：`bootWake.pausedTeamCaptainsAdded` 同时含本轮绘画团队长 `fe4c132a` 与**旧账本** `mini-hr-realtime-sync`（gen 1291；恢复快照 `skippedTeams` 记为 `settled`，即已结算、无待办）的队长 `e612fcfd`，`pausedTeamsConsidered` 也列着旧的 `silkroad-v023-packages-large-screen`（已归档到 `.agent-teams/archive/silkroad-v023-packages-large-screen`，不在扫描层）、旧的 `mini-hr-realtime-sync` 与本轮团队；旧队长因此于 20:43:20 被多唤醒一轮（20:43:50 查团队状态、20:44:22 又把此前修复的总结发了一遍、20:44:26 `turn/end completed`，只空转一轮，未改数据）。根因是团队侧读取仍沿用“上一代（g-1）也算”的旧窗口。正式读数与限制见 [2026-12-30 实测 / 实施记录](docs/measurements/2026-12-30-team-pause-round-scope.md)。
- **用户拍板的新口径。** 本轮重启时本轮缴械 / 暂停的团队，本轮重启回来就归还，一次性，不看历史（不再用“上一代也算”的窗口）；归还后账本标记已归还，以后任何一轮都不再唤醒它。本轮重启请求被取消 / 撤回 / 失败 / 被新请求取代时，也要立即归还本轮已暂停的团队，防永远暂停。目标归属逻辑保持不动。
- **账本严格本轮 + 已归还留痕（T1）。** `lib/pause-ledger.js` 新增内部判定 `confirmedForRound`：`isConfirmedPause`、`confirmed.generation` 严格等于当前轮、且未带 `returnedAt`；`confirmedPausedTeamCaptains` 与 `pausedByThisRestart` 改用它，去掉旧 g-1 窗口。新增导出 `markPausedTeamsReturned(stateFile, { generation, bootId, reason, teamIds, now })`：只给本轮已确认、命中 `teamIds`、尚未归还的行写 `returnedAt` / `returnedBootId` / `returnedReason`，原子落盘、幂等（二次 `changed:false` 不写盘）；`readPauseLedger` 保留 `returned*` 字段，新确认不继承旧归还戳。`ourPauseIntents` / `pauseIntentInScope` / `ownTeamPauseOf` 等目标侧逻辑与既有写入接口未动。
- **启动后结清本轮账本（T2；顺序与结清范围按 t15/F1、F3 修正）。** `recoverAfterRestart` 开头一次性取定本轮 generation 并钉在 `runtime.bootRoundGeneration`，唤醒候选、归还程序的暂停团队回调与账本结清都读这份 pin。恢复流程正常播报结束（`announceRecovery` 返回非 null）后，只把内置 AgentTeams 参与者实际尝试过的团队行（其明细的 `resumedTeams` + `failedTeams`）标记 `boot-returned` / 已归还；参与者未尝试过的行（未选中 / 未扫描到 / 关闭或跳过）保持打开，明细缺失时按未尝试处理、不标已归还。尝试过但失败的行也结清（F4 取舍）：该团队以后不会再被自动唤醒，需要手动恢复。恢复抛错路径不结清。`resumeOnBoot=false` 的新启动改为**先播报、后结清**：先 `announceRecovery`（内置 AgentTeams 参与者仍会归还本轮团队），播报结束后在 `.finally()` 里按 `recovery-disabled` 结清本轮实际尝试过的行（同上：仅 `resumedTeams` + `failedTeams`），并清掉钉住值；播报整体失败（无参与者明细）则整轮回退结清本轮 confirmed 行，避免卡死。热重载（非新启动）绝不结清。同一 generation 的第二次启动零唤醒、零重复 resume POST。
- **取消 / 撤回 / 失败 / 被取代立即归还本轮团队（T2）。** 新增 `releaseAbandonedCycleTeams({ generation, reason })`：只读本轮已确认暂停且未归还的团队，逐队经 AgentTeams 自己的认证路由 `POST /plugins/dsh-agent-teams/resume`（`sessionId` / `teamId` / `reason`，每队 30 秒预算）归还；单队失败只记警告、不抛错、不阻断其余团队；随后把本轮实际尝试过的行标记已归还（`reason: 'cycle-abandoned: …'`，失败的也记，防止未来再被唤醒）。接入所有出口：`dropRestartRequest`、失败收尾 `finishRestartFailed`、取消工具（`mine` / `all`）、HTTP 取消路由，以及包装所有 `start` 入口的 `requestRestartSuperseding`（`continuum_apply` / apply 服务、手动回滚、交接、停泊 / 缴械路由）；`join` 不开新轮、不释放；启动自身对旧请求的结算显式 `releaseTeams:false`（真正跑过的重启由启动恢复归还，未执行的旧请求由本轮恢复处理，不在会话回来前抢跑）。取消工具 / 路由不 await 归还，不阻塞响应。目标缴械 / 重新武装、目标暂停与恢复逻辑零改动。
- **测试与必红读数（均经共享沙箱启动器，标明带回来源）。** **T1 带回（t11 修复轮加例前）：** `pause-ledger` + `pause-ledger-cycle-scope`（当时 20 用例）+ `recovery-ownership` → **tests 81 / pass 81 / fail 0 / exit 0**；三条必红（临时改动已还原；**均系 t11 修复轮加例前、在 20 例版本上测得**）：① 严格轮次回退 g-1 窗口 → 新用例 **13 pass / 7 fail / exit 1**；② 去掉 `returnedAt` 过滤 → **11 pass / 9 fail / exit 1**；③ 新确认继承旧 `returned*` → **17 pass / 3 fail / exit 1**。**T1 当前实测（t11 修复轮新增 4 个并发用例后，T3 文档修复轮（t13）实跑）：** `pause-ledger` + `pause-ledger-cycle-scope`（24 用例）+ `recovery-ownership` → **tests 85 / pass 85 / fail 0 / exit 0**。**T2 带回（t15 修复轮加例前）：** 更新后 `team-captain-wake` + `team-captain-return-flow` + 新增 `team-captain-round-lifecycle`（当时 13 用例）共 30 用例；必红（已还原；均为 t15 加例前、30 用例版本上测得）：① 去掉启动结清调用 → **22 pass / 8 fail / exit 1**；② 禁用作废归还钩子 → **24 pass / 6 fail / exit 1**；③ 去掉恢复开头代际 pin → **12 pass / 1 fail / exit 1**；T2 回报的最终定向验证 **tests 113 / pass 113 / fail 0 / exit 0** 来自其 t11 并发改动落地后的最终运行（共享沙箱 root `20261230T140413Z-cb493d9c`，T2 回报未列文件清单），T3 在当前树按四文件 `test/pause-ledger.test.mjs test/pause-ledger-cycle-scope.test.mjs test/recovery-ownership.test.mjs test/requester-trace.test.mjs` 复跑同为 **113 / 113**（期间新增并发用例曾偶发红一次，重跑全绿）。**当前实测（T3 文档修复轮（t17）当前树实跑，含 t15 修正）：** team 三文件（lifecycle 现 17 用例）→ **tests 34 / pass 34 / fail 0 / exit 0**；验证命令 `node --test test/host-compat.test.mjs test/dual-host-compat.test.mjs test/continuation-teams-hint.test.mjs test/team-captain-return-flow.test.mjs test/team-captain-wake.test.mjs` → **tests 61 / pass 61 / fail 0 / cancelled 0 / skipped 0 / todo 0，exit 0**；另跑 `readme-parity`、`pause-ledger`、`pause-ledger-cycle-scope`、`recovery-ownership`、`team-captain-round-lifecycle` → **tests 108 / pass 108 / fail 0，exit 0**；全量 `node --test "test/*.test.mjs"` → **tests 2377 / pass 2377 / fail 0 / cancelled 0 / skipped 0 / todo 0，exit 0**。**最终整合验收（t10，提交前在最终整合树 `dsh-f5728e53-6bc1` 经共享沙箱重跑验证命令）：** `scripts/run-tests.ps1` 全量 → **tests 2377 / pass 2377 / fail 0 / cancelled 0 / skipped 0 / todo 0，exitCode 0，cleanup.ok:true**（root `20261230T155641Z-f5a5aed8`）。**真机复验（2026-12-31 00:13，宿主 1.2.11，generation 1292→1293，app 模式）：通过。** 重启前 00:09:04 暂停账本对 `silkroad-v024-bing-copy` 写下确认暂停（gen 1293、队长 `session-fe4c132a-2704-49a2-ae7d-00d61ba3fb3b`）；重启后 `pausedTeamsConsidered` 只有本轮这一支团队，经 AgentTeams 自己的 HTTP 入口归还一次（`resumed=1`、`resumedTeams=[{teamId:"silkroad-v024-bing-copy", via:"http", confirmedBy:"team-file"}]`、`failedTeams=[]`）；`bootWake.pausedTeamCaptainsAdded` 只含 `fe4c132a`，旧账本里的 mini-HR 队长 `e612fcfd` 没有被唤醒（会话最后活动仍是 2026-12-30 20:44:26），上一支绘画队与更早归档的历史行未被读取；本轮账本行在 00:14:10 写入 `returnedAt`、`returnedBootId=7d26cdaf…`、`returnedReason=boot-returned`，旧轮次行原样未动；团队记录回到 `running`（revision 4、epoch 2、新 resume `requestId`），成员 implementer-4、reviewer-1、reviewer-2 处于 working、队长继续派活；启动自检四项全过（verdict `ok`）。以上自动化读数是复验前的发布前读数；作废 / 被取代立即归还、恢复抛错不结清、`resumeOnBoot=false` 先播报后结清等新路径仍只有自动化覆盖，真实宿主中“取消 / 作废恰逢团队处于 `pausing`”的边界未真机触发，同代次二次启动零唤醒由自动化覆盖。已知低风险项（本轮未改）：`lib/agent-teams-recovery.js` 的 `recover()` 用 `Promise.all` 等待选中团队，异常路径可能丢失其它团队已恢复的结果。
- **版本与文档。** `package.json` 版本 1.2.10 → 1.2.11（无 BOM 严格 JSON），`index.js` 仅改 `PLUGIN_VERSION_FALLBACK` 一行，`test/host-compat.test.mjs` 标题与断言同步到 1.2.11；`test/dual-host-compat.test.mjs` 无版本字面量未改；中英文 README、1.2.11 发布说明与本实测记录新增 / 更新，1.2.10 发布说明与 README 中“未做真机重启验证”的旧限制按实际时间线更正；未删除任何历史版本记录；不执行 git commit。

### Team-pause return is scoped to this round: paused by this round, returned once, marked returned

- **1.2.10 real-host result and the problem it exposed (2026-12-30 20:43, host 1.2.10, generation 1291→1292).** The main chain passed on the real host: at 20:40:51 before the restart the pause ledger recorded confirmed paused for the team this round paused, `silkroad-ui-skill-plana` (gen 1292, captain `session-fe4c132a-2704-49a2-ae7d-00d61ba3fb3b`); after the new host started, `resumed=1`, `resumedTeams=[{teamId:"silkroad-ui-skill-plana", via:"http"}]`, `failedTeams=[]`, the team record returned to `running` (revision 4, epoch 2, new resume `requestId`), and members kept working and opened new tasks. But the same readings exposed cross-round waking from the old ledger: `bootWake.pausedTeamCaptainsAdded` contained both this round's art-team captain `fe4c132a` and the captain of the **old-ledger** `mini-hr-realtime-sync` (gen 1291; recorded in the recovery snapshot's `skippedTeams` as `settled` — settled, no pending work), `e612fcfd`; `pausedTeamsConsidered` also listed old `silkroad-v023-packages-large-screen` (archived under `.agent-teams/archive/silkroad-v023-packages-large-screen`, no longer in the scanned layer), old `mini-hr-realtime-sync` and this round's team. The old captain was therefore woken one unnecessary extra round at 20:43:20 (checked team status at 20:43:50, summarised its earlier fix again at 20:44:22, `turn/end completed` at 20:44:26 — one idle turn, no data changed). The cause was the old "previous generation (g-1) also counts" window still used by the team-side reader. Formal readings and limits: [2026-12-30 measurement / implementation record](docs/measurements/2026-12-30-team-pause-round-scope.md).
- **The user's decision.** A team this restart round disarmed / paused is returned by this round once the restart comes back — once only, never looking at history (no more "previous generation also counts" window); after the return the ledger row is marked returned so no later round ever wakes it again. When this round's restart request is cancelled, withdrawn, failed or superseded by a new request, the teams this round paused must also be returned immediately so no team stays paused for ever. Goal-ownership logic stays untouched.
- **Strict ledger round + returned marks (T1).** `lib/pause-ledger.js` adds internal `confirmedForRound`: `isConfirmedPause`, `confirmed.generation` exactly equal to this round, and no `returnedAt`; `confirmedPausedTeamCaptains` and `pausedByThisRestart` now use it, removing the old g-1 window. New export `markPausedTeamsReturned(stateFile, { generation, bootId, reason, teamIds, now })` writes `returnedAt` / `returnedBootId` / `returnedReason` only onto rows confirmed by this round, matching `teamIds` and not yet returned; it writes atomically and is idempotent (a second call gives `changed:false` and writes nothing); `readPauseLedger` preserves `returned*` fields and a new confirmation never inherits an old return stamp. Goal-side logic (`ourPauseIntents` / `pauseIntentInScope` / `ownTeamPauseOf`, etc.) and existing write APIs are unchanged.
- **Boot settles this round's ledger (T2; order and settlement scope corrected per t15/F1 and F3).** At its start `recoverAfterRestart` takes this round's generation once and pins it in `runtime.bootRoundGeneration`; wake candidates, the return participant's paused-team callback and the ledger settlement all read that pin. After the recovery pass announces normally (`announceRecovery` returns non-null), only rows of teams the built-in AgentTeams participant actually attempted (its detail's `resumedTeams` + `failedTeams`) are marked `boot-returned` / returned; rows it never attempted (not selected / not scanned / switched off or skipped) stay open, and when the participant detail is missing nothing is marked returned. Attempted-but-failed rows are settled too (the F4 trade-off): that team will never be woken automatically again and needs a manual resume. The recovery-error path does not settle. A new boot with `resumeOnBoot=false` now announces first and settles after: `announceRecovery` runs first (the built-in AgentTeams participant still returns this round's teams), and in `.finally()` after the announcement the round is settled with `recovery-disabled` for the rows actually attempted (same rule: only `resumedTeams` + `failedTeams`) and the pinned value is cleared; if the whole announcement fails (no participant detail), the fallback settles the whole round's confirmed rows so it never stays stuck. A hot reload (not a new boot) never settles. A second boot of the same generation wakes no captain and sends no duplicate resume POST.
- **Cancel / withdrawal / failure / supersede returns this round's teams immediately (T2).** New `releaseAbandonedCycleTeams({ generation, reason })` reads only teams confirmed-paused by this round and not yet returned, returns each through AgentTeams' own authenticated route `POST /plugins/dsh-agent-teams/resume` (`sessionId` / `teamId` / `reason`, 30 s budget per team); a single team's failure only logs a warning, does not throw and does not block the others; afterwards the rows this round actually attempted are marked returned (`reason: 'cycle-abandoned: …'`, failed ones included so they can never be woken later). It is wired into every exit: `dropRestartRequest`, failure finalisation `finishRestartFailed`, the cancel tool (`mine` / `all`), the HTTP cancel route, and the `requestRestartSuperseding` wrapper around every `start` entry (`continuum_apply` / apply service, manual rollback, hand-over, park / disarm routes); `join` opens no round and releases nothing; the boot's own settlement of an inherited request passes `releaseTeams:false` explicitly (a restart that really ran is returned by boot recovery, a never-executed stale request is handled by this boot's own recovery, never prematurely before sessions are back). Cancel tools / routes do not await the return and do not block their answer. Goal disarm / re-arm and goal pause / return are unchanged.
- **Tests and deliberate-break evidence (through the shared sandbox launcher; sources labelled).** **Reported by T1 (before t11 added cases):** `pause-ledger` + `pause-ledger-cycle-scope` (20 cases at the time) + `recovery-ownership` → **tests 81 / pass 81 / fail 0 / exit 0**; all three deliberate breaks (temporary, restored; **measured before t11 added cases, on the 20-case version**): ① strict round reverted to the g-1 window → new cases **13 pass / 7 fail / exit 1**; ② `returnedAt` filter removed → **11 pass / 9 fail / exit 1**; ③ new confirmation inherits old `returned*` → **17 pass / 3 fail / exit 1**. **Current T1 reading (after t11 added 4 concurrency cases; run by the T3 documentation repair round (t13)):** `pause-ledger` + `pause-ledger-cycle-scope` (24 cases) + `recovery-ownership` → **tests 85 / pass 85 / fail 0 / exit 0**. **Reported by T2 (before t15 added cases):** updated `team-captain-wake` + `team-captain-return-flow` + new `team-captain-round-lifecycle` (13 cases at the time), 30 cases; deliberate breaks (restored; **all measured before t15 added cases, on the 30-case version**): ① boot settlement call removed → **22 pass / 8 fail / exit 1**; ② abandoned-return hook disabled → **24 pass / 6 fail / exit 1**; ③ generation pin at recovery start removed → **12 pass / 1 fail / exit 1**; T2's reported final targeted run **tests 113 / pass 113 / fail 0 / exit 0** is its final run after t11's concurrent changes landed (shared sandbox root `20261230T140413Z-cb493d9c`; T2's report did not list files); T3 re-ran the four files `test/pause-ledger.test.mjs test/pause-ledger-cycle-scope.test.mjs test/recovery-ownership.test.mjs test/requester-trace.test.mjs` on the current tree with the same result **113 / 113** (a newly added concurrency case failed once transiently during the work, passed on re-run). **Current readings (run by the T3 documentation repair round (t17) on the current tree, with t15's corrections):** team three files (lifecycle now 17 cases) → **tests 34 / pass 34 / fail 0, exit 0**; verification command `node --test test/host-compat.test.mjs test/dual-host-compat.test.mjs test/continuation-teams-hint.test.mjs test/team-captain-return-flow.test.mjs test/team-captain-wake.test.mjs` → **tests 61 / pass 61 / fail 0 / cancelled 0 / skipped 0 / todo 0, exit 0**; additionally `readme-parity`, `pause-ledger`, `pause-ledger-cycle-scope`, `recovery-ownership`, `team-captain-round-lifecycle` → **tests 108 / pass 108 / fail 0, exit 0**; full suite `node --test "test/*.test.mjs"` → **tests 2377 / pass 2377 / fail 0 / cancelled 0 / skipped 0 / todo 0, exit 0**. **Final integration check (t10, re-running the verification command through the shared sandbox on the final integrated tree `dsh-f5728e53-6bc1` before committing):** `scripts/run-tests.ps1` full suite → **tests 2377 / pass 2377 / fail 0 / cancelled 0 / skipped 0 / todo 0, exitCode 0, cleanup.ok:true** (root `20261230T155641Z-f5a5aed8`). **Real-host re-verification (2026-12-31 00:13, host 1.2.11, generation 1292→1293, app mode): passed.** Before the restart, at 00:09:04 the pause ledger recorded confirmed paused for `silkroad-v024-bing-copy` (gen 1293, captain `session-fe4c132a-2704-49a2-ae7d-00d61ba3fb3b`); after boot, `pausedTeamsConsidered` contained only this round's team, returned once through AgentTeams' own HTTP route (`resumed=1`, `resumedTeams=[{teamId:"silkroad-v024-bing-copy", via:"http", confirmedBy:"team-file"}]`, `failedTeams=[]`); `bootWake.pausedTeamCaptainsAdded` held only `fe4c132a`, the old-ledger mini-HR captain `e612fcfd` was not woken (its session's last activity is still 2026-12-30 20:44:26), and the earlier painting team and older archived rows were not read; this round's ledger row was marked at 00:14:10 with `returnedAt`, `returnedBootId=7d26cdaf…`, `returnedReason=boot-returned`, while old-generation rows stayed untouched; the team record returned to `running` (revision 4, epoch 2, a new resume `requestId`), with members implementer-4, reviewer-1 and reviewer-2 working and the captain dispatching new work; all four boot checks passed (verdict `ok`). The automated readings above are the pre-verification readings; immediate return on cancel / supersede, no settlement on the recovery-error path and announce-first-then-settle for `resumeOnBoot=false` still have automated coverage only, the real-host edge where a cancel / withdrawal lands while a team is still `pausing` was not triggered, and the same-generation second boot zero-wake behaviour remains covered by automated tests. Known low-risk item (unchanged): `recover()` in `lib/agent-teams-recovery.js` waits with `Promise.all`; an exceptional `resumeOne` throw could lose other teams' already-resumed results.
- **Version and docs.** `package.json` moves 1.2.10 → 1.2.11 (strict JSON without BOM), `index.js` changes only the one `PLUGIN_VERSION_FALLBACK` line, and the title and assertions in `test/host-compat.test.mjs` move to 1.2.11; `test/dual-host-compat.test.mjs` has no version literal and is unchanged; both READMEs, the 1.2.11 release note and this measurement record are added / updated, and the old "no real-host restart was run" limits in the 1.2.10 release note and READMEs are corrected to the actual timeline; no historical version record is deleted; no git commit is made.

## 1.2.10 — 2026-12-30

修复现场 gen 1291 两支 AgentTeams 团队被重启插件软暂停后，重启完成却未自动归还给队长的问题。

### 重启插件暂停的团队，重启后自动归还给队长

- **根因（现场 gen 1291）。** 重启前插件为放行重启软暂停了挡住重启的两支团队；暂停把队长的当前轮按 user 取消结束。队长既不是本次重启的发起者，也没有宿主目标，暂停后会话空闲触发 `markIdle`，把它的检查点条目清掉了。于是启动恢复的候选名单里只剩发起者，两位队长都没有被唤醒；归还程序在队长不在线时只记一次 `captain-not-live` 就永久跳过，两支团队一直停在暂停状态。
- **被本次重启确认暂停的团队队长并入启动唤醒名单。** 新增 `confirmedPausedTeamCaptains(pause-ledger)`，只取账本中 `isConfirmedPause` 且 `pauseIntentInScope`（属于本次启动 generation 作用域）的记录所指的队长 sessionId；未确认的 `pausing`、旧 generation、用户自己暂停的团队都不算。新增 `withPausedTeamCandidates(checkpoint)` 作为启动恢复的第四类候选：不要求队长有检查点条目、有宿主目标或是重启发起者，候选会置 `pendingResume` 并带上原因（`RESTART_PAUSED_TEAM_REASON`）；已有 goal 的会话不会被请求者规则否决；已交接、超上下文上限或子会话仍排除。`bootRecoveryPlan` 接收 `pausedTeamCaptains` 并合并候选；`recoverAfterRestart` 通过 `runtime.pausedTeamCaptainsForWake` 注入并跨批次保留候选，`bootWake` 记录新增的队长。
- **归还程序等队长上线，有界重试后再决定。** `lib/agent-teams-recovery.js` 新增默认上限 `CAPTAIN_WAIT_MS = 30000`、轮询间隔 `CAPTAIN_POLL_MS = 500`，测试可注入 `captainWaitMs` / `captainPollMs` / `sleep` / `now`。只对本次选中的团队（`selection.chosen`）等待：各队并发等待队长上线，轮数与时钟双上限，`sleep` 抛错不冒泡；队长上线后按原 `resumeOne` 路径串行恢复恰好一次。只有等满上限仍未上线才在 `failedTeams` 记 `captain-not-live`，detail 写明等待超时、`waitedMs` 与检查次数 `checks`。用户暂停或手动叫停、staged、不在本次范围的团队照旧不查询、不等待、不恢复。
- **装有 AgentTeams 时，队长专用续跑提示改为插件自动恢复。** 提示改为：重启前为放行重启，重启插件软暂停了挡住重启的团队；插件会在队长上线后自动恢复团队（沿用原任务与上下文），队长不需要自己调用 `agent_teams_resume`。开始前用 `agent_teams_status` 查看状态：已回到运行中就直接继续原任务并正常派活；仍显示已暂停就先别派活，几秒后再确认一次，不要自行恢复；仍未恢复就如实告诉用户团队名称和看到的状态。用户自己暂停或手动叫停（halted）的团队保持原样。普通会话的续跑提示不变，`continuationText` 覆盖仍优先。
- **自动化测试与必红证据。** **本任务 T3 实跑：** `node --test test/host-compat.test.mjs test/dual-host-compat.test.mjs test/continuation-teams-hint.test.mjs test/team-captain-wake.test.mjs test/team-return-retry.test.mjs`（经共享沙箱启动器，退出码 0）→ **tests 59 / pass 59 / fail 0 / cancelled 0 / skipped 0**；另跑 `agent-teams-recovery`、`teams-message-and-door`、`pause-ledger`、`team-pause`、`team-interruption`、`team-doors`、`boot-wake-rule`、`recovery-ownership` 8 个相关套件（经共享沙箱启动器，退出码 0）→ **tests 120 / pass 120 / fail 0 / cancelled 0 / skipped 0**。**T1 完成时带回的读数：** 新增 `test/team-captain-wake.test.mjs` 6 个用例全过；把 `index.js` 的暂停团队队长注入临时改为空数组后 `tests 6 / pass 3 / fail 3 / exit 1`（候选只剩 `session-requester`，缺 `session-cap-alpha` / `session-prev`），还原后 6/6 通过；其定向测试 121 tests pass / 0 fail。**T2 完成时带回的读数：** 新增 `test/team-return-retry.test.mjs` 9 个用例（晚到上线、默认 30 s / 500 ms 上限、注入上限与冻结时钟、零等待、`sleep` 抛错、非候选不查询不等待、并发等待 / 串行续跑）；定向（含 `teams-message-and-door`）85 tests / 85 pass / 0 fail / exit 0；必红：去掉等待逻辑后 `team-return-retry` 4/8 红；改回旧续跑提示后 `continuation-teams-hint` 5/6 红；删掉「不要自行恢复」后同样 5/6 红，均已还原并通过。**T10 集成验证实跑（最终整合树）：** 新增端到端用例 `test/team-captain-return-flow.test.mjs`（1/1 通过，连跑 3 次稳定）：从暂停账本 confirmed 记录出发，真实插件 `apply` 启动恢复 → 两支队的队长（无检查点条目、无宿主目标、非发起者）进入唤醒名单并收到续跑提示 → 内置 AgentTeams 归还程序在模拟宿主的回环 HTTP 入口上等待两位队长异步上线后各恢复一次（`resumed=2`、`failedTeams=[]`、每个团队恰好一次带 cookie 的 resume POST）。经共享沙箱启动器跑全量回归（`powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/run-tests.ps1`；本机无 `pwsh`）→ **tests 2336 / pass 2336 / fail 0 / cancelled 0 / skipped 0 / todo 0，exit 0**。**限制：** 本轮（1.2.10）没有在真实宿主上执行重启验证，以上全部是自动化测试读数。
- **版本与文档。** `package.json` 版本 1.2.9 → 1.2.10，`index.js` 的 `PLUGIN_VERSION_FALLBACK` 与 `test/host-compat.test.mjs` 的版本断言同步到 1.2.10；README / 中文 README 的团队恢复口径与发布说明同步更新。版本抬高只改 `PLUGIN_VERSION_FALLBACK` 这一行，未改任何生产逻辑。**后续真机补记（2026-12-30 20:43，1.2.10 宿主）：** 本条发布时的“未做真机重启验证”限制按实际时间线更正为——发布时只有自动化读数 → 20:43 真机重启验证主链路通过（本轮暂停的 `silkroad-ui-skill-plana` 经 AgentTeams 自己的 HTTP 入口归还，`resumed=1`、`failedTeams=[]`，团队记录回 `running` rev 4 epoch 2、成员继续工作）→ 同一次真机暴露旧账本跨轮次唤醒（旧 gen 1291 的 `mini-hr-realtime-sync` 队长 `e612fcfd` 被多唤醒一轮、未改数据，`pausedTeamsConsidered` 混入旧团队）→ 1.2.11 修复（严格本轮 + 已归还标记 + 取消 / 作废 / 被取代立即归还）。**1.2.11 真机复验已于 2026-12-31 00:13 完成并通过（见 1.2.11 条目）**；详见 [1.2.11 条目](#1211--2026-12-30) 与 [正式实测记录](docs/measurements/2026-12-30-team-pause-round-scope.md)。

### Teams this restart paused come back to their captains after the restart

- **Root cause (field case gen 1291).** Before the restart the plugin softly paused two AgentTeams teams that were holding the restart up; the pause ended each captain's turn as a user cancel. Neither captain was the restart requester and neither had a host goal, so going idle made `markIdle` clear its checkpoint entry. Boot recovery therefore only knew the requester; neither captain was woken. The team-return participant saw `captain-not-live` once and skipped the team permanently, so both teams stayed paused.
- **Captains of teams this restart confirmed-paused join the boot wake list.** New `confirmedPausedTeamCaptains(pause-ledger)` returns only the captain sessionIds of records that are `isConfirmedPause` and `pauseIntentInScope` for this boot's generation; unconfirmed `pausing` attempts, old generations and teams the user paused are excluded. New `withPausedTeamCandidates(checkpoint)` is the fourth boot-recovery candidate source: it does not require a checkpoint entry, a host goal or requester status; the candidate gets `pendingResume` and a readable reason (`RESTART_PAUSED_TEAM_REASON`), an existing goal does not veto it, and handed-off / over-context-limit / child sessions stay excluded. `bootRecoveryPlan` accepts `pausedTeamCaptains` and merges the candidates; `recoverAfterRestart` injects them through `runtime.pausedTeamCaptainsForWake`, keeps them across batches, and `bootWake` records the captains that were added.
- **The team-return participant waits, bounded, for the captain to come online.** `lib/agent-teams-recovery.js` adds defaults `CAPTAIN_WAIT_MS = 30000` and `CAPTAIN_POLL_MS = 500`, injectable as `captainWaitMs` / `captainPollMs` / `sleep` / `now`. Only teams in `selection.chosen` are waited for: each waits concurrently, bounded both by rounds and by the clock, and a throwing `sleep` does not bubble; a captain that comes online is resumed exactly once through the existing serial `resumeOne` path. Only a captain still offline at the bound is recorded in `failedTeams` as `captain-not-live`, with a detail naming the wait timeout, `waitedMs` and `checks`. User-paused / halted, staged and out-of-scope teams are still never queried, waited for or resumed.
- **With AgentTeams installed, the captain's continuation hint now says the plugin restores the team itself.** The hint says the restart plugin softly paused teams to let the restart through and will resume the team itself once the captain is online (keeping its tasks and context), so the captain does not need to call `agent_teams_resume`. It should check `agent_teams_status` first: if running, continue the original task and dispatch normally; if still paused, do not dispatch yet, check again in a few seconds and do not resume it by hand; if still not restored, report the team name and status it sees to the user. Teams the user paused or halted stay as they are. The ordinary-session continuation prompt is unchanged, and a `continuationText` override still wins.
- **Automated tests and deliberate-break evidence.** **Run by T3:** `node --test test/host-compat.test.mjs test/dual-host-compat.test.mjs test/continuation-teams-hint.test.mjs test/team-captain-wake.test.mjs test/team-return-retry.test.mjs` (through the shared sandbox launcher, exit code 0) → **tests 59 / pass 59 / fail 0 / cancelled 0 / skipped 0**; eight related suites (`agent-teams-recovery`, `teams-message-and-door`, `pause-ledger`, `team-pause`, `team-interruption`, `team-doors`, `boot-wake-rule`, `recovery-ownership`, same launcher, exit code 0) → **tests 120 / pass 120 / fail 0 / cancelled 0 / skipped 0**. **Readings reported by T1:** new `test/team-captain-wake.test.mjs` passes 6/6; temporarily replacing the paused-team-captain injection in `index.js` with an empty array gives `tests 6 / pass 3 / fail 3 / exit 1` (candidates only `session-requester`, missing `session-cap-alpha` / `session-prev`), and restoring it gives 6/6; its targeted run: 121 tests pass / 0 fail. **Readings reported by T2:** new `test/team-return-retry.test.mjs` has 9 cases (late captain, default 30 s / 500 ms bound, injected bound with a frozen clock, zero wait, throwing `sleep`, non-candidates never queried or waited for, concurrent waits / serial resumes); targeted run (including `teams-message-and-door`): 85 tests / 85 pass / 0 fail / exit 0; deliberate breaks: removing the wait makes `team-return-retry` red 4/8; restoring the old continuation hint makes `continuation-teams-hint` red 5/6; deleting "do not resume by yourself" also makes it red 5/6 — all restored and passing. **T10 integration run (final merged tree):** new end-to-end test `test/team-captain-return-flow.test.mjs` (1/1 passing, stable across 3 consecutive runs): starting from the confirmed pause-ledger record, the real plugin `apply` boot recovery wakes both teams' captains (no checkpoint entry, no host goal, not the requester) with continuation prompts, and the built-in AgentTeams return participant waits on a loopback stand-in for the host's HTTP routes until both captains come online asynchronously, then resumes each team exactly once (`resumed=2`, `failedTeams=[]`, one cookie-carrying resume POST per team). Full suite through the shared sandbox launcher (`powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/run-tests.ps1`; this machine has no `pwsh`) → **tests 2336 / pass 2336 / fail 0 / cancelled 0 / skipped 0 / todo 0, exit 0**. **Limits:** this 1.2.10 round did not run a restart on a real host — every reading above is automated tests.
- **Version and docs.** `package.json` moves 1.2.9 → 1.2.10; `PLUGIN_VERSION_FALLBACK` in `index.js` and the version assertion in `test/host-compat.test.mjs` move to 1.2.10; both READMEs and the release note now describe the new team-return behaviour. The version bump changes only the one `PLUGIN_VERSION_FALLBACK` line in `index.js`; no production logic was changed by this task. **Follow-up real-host note (2026-12-30 20:43, host 1.2.10):** the "no real-host restart verification" limit written at release time is corrected to the actual timeline — automated readings at release → the 20:43 real-host restart verified the main chain (`silkroad-ui-skill-plana`, paused by this round, returned through AgentTeams' own HTTP route; `resumed=1`, `failedTeams=[]`; team record back to `running`, rev 4, epoch 2; members kept working) → the same run exposed old-ledger cross-round waking (the captain of old gen 1291 `mini-hr-realtime-sync`, `e612fcfd`, was woken one unnecessary extra round with no data changed; `pausedTeamsConsidered` mixed in old teams) → fixed in 1.2.11 (strict this-round scope + returned marks + immediate return on cancel / withdrawal / supersede). **Real-host re-verification of 1.2.11 was completed and passed on 2026-12-31 00:13 (see the 1.2.11 entry)**; see the [1.2.11 entry](#1211--2026-12-30) and the [formal measurement record](docs/measurements/2026-12-30-team-pause-round-scope.md).

## 1.2.9 — 2026-12-29

修复 issue #12（#12）：重启连环重复与假成功。

Fixes #12

### 一次批准的重启不再连环重复；自己安排的重启不再被误判为崩溃

- **一次批准的重启，只发一次真正的重启指令（issue #12）。** 一旦命令、桌面独立助手或自管监督者已经真正接到「重启/杀进程」指令，本次请求就进入 `issued` 并保持终态：同一轮询再 tick、热重载后新实例重新挂载、启动恢复流程抛错后的兜底、新 boot 聚合旧请求、甚至再次显式执行重启，都不会再发第二次指令（直接返回已发出/已结束，不取快照、不调用命令/助手/探活）。请求记录 `last-restart-request.json` 会如实落为 `issued` / `succeeded` / `failed` / `cancelled` 之一，不再停在中间态，也不会从 `issued` 退回 `queued` 或 `deferred`。
- **命令已发出但旧进程还活着、或探活超时：如实记失败并停止。** 不再重试第二次：请求终态为 `failed`，失败的退出凭据被作废，`state.restart` 结束；即使随后进程才死，也不会被当成「预期退出」来免除真崩溃的回滚。
- **插件自己安排的重启，不再被当作崩溃而自动回滚。** 三条杀进程路径在真正交付指令前写入一次性「预期退出凭据」`last-exit-intent.json`，绑定完整启动编号（`runtime.bootId@profileBinding`）、宿主 pid、profile 绑定与请求编号。下一个 boot 读到上一次启动未收尾时，只有在凭据为 `issued`、未过期且身份全部对得上时才算 `expected-exit`：不执行自动回滚、不改动 profile、写 `last-auto-rollback.json` 记录（`classification: "expected-exit"`、`rolledBack: false`、`expectedExit: true`），并立即消费该凭据（只生效一次）。启动编号现在与重启记录、实例记录、探活预期共用同一来源。
- **真崩溃仍然自动回滚（崩溃的定义是「上一次启动未走完」）。** 没有凭据、凭据仍在 `prepared`、已 `void`、已过期、`bootId` 不符或 profile 绑定不符时，都按真实崩溃走原有的「保存坏配置 → 恢复最近可用副本 → 写回滚记录」流程。所谓崩溃是 `boot-state.json` 的启动标记仍为 `starting`（启动窗口内异常结束，隔离实测为 6 秒内被杀）；已经正常完成启动（marker 为 `ok`）的健康宿主之后被杀**不会**自动回滚，这是设计如此，不是“杀掉宿主就一定回滚”。`lib/boot-state.js` 的 `detectPreviousCrash` / `summaryOf` 与救援台读取的「上次启动是否走完」语义保持不变。
- **启动自验必须证明「换了进程」，不再有 `processChanged: false` 的 ok。** 自验只认本次启动开始时已经存在的那条 `pending` 记录，不再在自验时重读磁盘；旧进程编号等于本进程编号（同进程）、缺失或无法判断时一律 `failed`，不认证备份、不把请求写成 `succeeded`，请求记为 `failed`。本 boot 自己新写的 `pending` 记录不归本 boot 结算，原样保留。正常换了进程且 listener / routes / plugin / recovery 四项启动检查全部通过时仍为 `ok`，历史行 `restart-history.jsonl` 的 `processChanged: true`、`falseSuccess: false`，才允许给快照盖「已验证能启动」的章。旧进程探活新实例的成功路径仍保留，但必须先证明应答者是新进程。
- **正常准备阶段的重试与等待照旧。** 调度失败仍退避重试一次，第二次失败仍保留请求等待迟到的助手（90 秒确认窗）；桌面助手被空闲闸门拒绝时作废本次凭据、请求退回 `deferred` 并在下一次安静窗口重试；快照之后会话变忙仍退回等待且不发指令；手动回滚、apply 交接、宽限与安静窗口语义不变。发起重启的会话自己正在跑的那一轮仍会让重启闸门等待它自然结束（不打断当前对话），本版不采纳「发起会话免阻塞」的放宽。
- **监督者路径：请求方先落盘 `issued` 并回执，监督者收到 ack 才杀；拒绝可回退，旧监督者安全拒绝。** 自管监督者在写不出退出凭据（身份绑不上、pid 不符、缺启动标记或写盘失败）时不再杀宿主，而是明确拒绝（`ok:false`、`refused:true`、`code:"supervisor-exit-intent-unavailable"` 与可读原因）；插件作废凭据并回退到重启命令（仅当前监督者明确拒绝时），回退命令成功才记 `issued`，失败则请求终态 `failed`。失败同时写入 `<stateDir>/supervisor/last-restart-report.json`，并把可读的 `supervisorExitIntent` 字段合并进 `last-restart-request.json`。监督者重启正常路径是协议级两步：监督者预检并写凭据后先答复 `{ ok:true, kind:'supervisor' }`（带 `scriptVersion:2` 与 `capabilities`），插件收到响应后先把请求记录同步落盘为 `issued`，再向监督者回执 `{ action:'restart-ack' }`；监督者收到 ack 才向被监管宿主发 SIGTERM。只有收不到 ack 时才有 **2 秒有界兜底**（不会发 ack 的旧插件，或在答复与 ack 之间死亡的请求方）：此时监督者仍会杀宿主，请求记录可能停在 `executing`（`issued` 未写下），但退出凭据已经在盘上，新 boot 判 `already-issued`、不会重复下发——并非「总是先落盘 issued 再被杀」。存量已安装的旧监督者脚本在插件加载时自动原子刷新（不改配置/开机项、不杀正在运行的监督者或宿主；新脚本下次监督者启动生效；刷新失败只 warn 并保持 stale）。仍在运行的旧监督者没有新能力标记：**重启请求会直接以 `failed` 结束**（记录 `staleSupervisor`、`restartSupervisorRequired`、`supervisorScriptOutdated`），作废凭据、**不回退到会杀宿主的重启命令**、宿主不会被重启，并在失败原因、状态与日志中明确提示需重启监督者（重新安装、退出后重新登录、或重启监督者进程）；`supervisorStatus` 暴露 `scriptStale` / `detail.script` 与可读提示。**单实例修正：** 被监管宿主退出后，若健康探针发现它自己已经回来，监督者进入只观察状态、不再另起一个宿主（约每秒一次本机探活，直到健康路由不再应答才重新拉起）；相对 1.2.8「宿主自己回来仍会再拉一个」这是行为修正。控制通道的 `stop`（包括卸载监督者）现在只记录停止请求、不向被监管宿主发任何信号，**卸载监督者不会关闭宿主应用**。
- **桌面独立助手的预期退出凭据分两段计时，慢启动不再误伤。** 助手在 `taskkill` 前一刻写入凭据后，若 60 秒内没有成功确认（未杀成或被杀失败），凭据过期，此后真崩溃仍会回滚；`taskkill` 成功后助手立即写入 `killConfirmedAt` 并把 `expiresAt` 延到确认后 10 分钟，被杀的进程启动较慢时新 boot 仍能判为 `expected-exit`。身份校验（启动编号 / pid / profile 绑定 / requestKey）与一次性消费不变。显式传入的 `ttlMs` 仅作为调用方收紧条件（从 `issuedAt` 起算），插件自身不传，只以记录里的 `expiresAt` 为准。
- **旧记录缺「上一进程编号」时按未证处理（保守假阴性）。** 旧版本写下的 `pending` 记录若没有 `previousBootId`，新 boot 无法证明换了进程：会记为 `failed`、不认证备份、不把请求写成 `succeeded`。这可能让一次实际成功的旧版重启被保守地报成失败（需要时手动重启一次即可），但不会假成功，也不会因此触发自动回滚。旧历史记录仍按原样可读，仅作诊断。
- **终态显示如实（无内存活请求时不再报成 `none`）。** 重启意图已清、磁盘上仍留有请求记录时，状态/健康输出的 `restartRequest.state` 对终态 `issued` / `failed` / `succeeded` / `cancelled`（以及无活请求的 `executing`）如实返回对应状态、`pending:false`，并保留 `reason` / `by` / `at` / `requestedAt` / `waitedMs` / `requesters` 等字段；`note` 与状态一致（`issued` 说明已发出、不会再发；`failed` 指向本记录 `reason` 中的失败原因）。`queued`/`deferred` 仍为 `pending:true`；无记录或旧版未知 `result` 仍为 `none`。工具输出 schema 未变（无 `enum`/`additionalProperties:false`），`client.js` 未改。
- **与 issue #12 现场对照的实测（t31/t32，如实标注范围）。** **① Windows hosted web 精确环境对照（t31）：** 在 Windows 隔离 hosted web（普通 npm 装的 dsh CLI **0.2.2-rc.2**，`isDesktopApp=false`、command 模式，独立 home/profile，旧 1.2.6 端口 5714 / 新 1.2.9 端口 5715，真实模型在已登录会话中自己调 `continuum_apply(mode:'restart')`）：旧 **1.2.6** 共 4 次模型发起批准重启 = 4 次命令 = 4 次进程替换，每次 `succeeded`/`ok`/四检全过/无回滚/会话续跑——**没有复现 issue 的 6 次同请求连环**（4 次请求各只执行一次）；新 **1.2.9** 同步骤只替换 1 次，history `ok`/`processChanged=true`/`falseSuccess=false`/`checksOk=true`/四检全过、request `succeeded`、无回滚、会话续跑。**限制：** FZ-12 A1（已发出 → 热重载复挂再发）、恢复流程抛错兜底、新 boot 聚合旧请求三条重入路径**真机未触发**（隔离宿主的热重载返回「没有换掉任何插件」），目前只有自动化覆盖，不是已真机复现。**② 确定性时间线回放（t32）：** 旧 1.2.6（git `0cd93b1` 导出 scratch）vs 新 1.2.9，同一套脚本，每个 boot 是真 node 进程，`kill-self.cmd` 按 pid 真杀，请求 key `g17@1797673099322`：旧码同一请求真正发到 OS **2 次**、新码 **1 次**；旧码新 boot 把自己安排的退出误判为崩溃并回滚（`rolledBack=true`）、结算 `never-executed-and-fresh`（keep）后轮询再执行、同一 boot 自验 `ok + falseSuccess=true + processChanged=false`；新码 `expectedExit=true → rolledBack=false`、结算 `already-executed`、不结算自己写的 pending（verdict 仍 pending/falseSuccess=false）、boot C 真崩溃对照仍回滚（恢复 `cordis.patch.yml`/`package.json`）。**如实标注：** 这是确定性回放/部分注入，只跑到 3 个 boot，**未复现 issue 的 6 次 pending/4 次回滚具体次数**，不是原 Windows 真实宿主（真实隔离桌面实测见 t29）。
- **验证范围与真机实测。** 自动化测试在共享草稿沙箱中运行 `node --test "test/*.test.mjs"`：**tests 2310 / pass 2310 / fail 0 / cancelled 0 / skipped 0**，退出码 0；新增回归与负例覆盖一次性事务、恢复异常兜底、新 boot 结算、探活失败终态、预期退出/真崩溃对照、启动自验身份与认证守卫、监督者 ack 协议（先落盘 issued 再回执才杀、无 ack 2 秒有界兜底）、当前监督者拒绝回退、旧监督者安全拒绝与可读提示、监督者单实例只观察不重拉、存量监督者副本刷新、助手凭据双窗口、无内存活请求的终态显示等（详见 `docs/measurements/1.2.9-restart-loop-fix.md`）。**真机实测（隔离环境）也已完成：** Web 端（WSL Ubuntu-22.04 隔离 hosted web，dsh 0.2.2-rc.2）由真实模型会话发起重启：pid 8512→9037、bootId 更换、verdict `ok`/`processChanged:true`/`falseSuccess:false`/四检全过、request `succeeded`、无自动回滚、发起会话被新实例唤醒续跑；假失败场景 verdict/request `failed`、attempts=1、oldProcessSurvived=true、凭据 void、命令只发 1 次；启动窗口内（6 秒内）marker 仍 starting 的真崩溃由下一实例自动回滚成功（`ok:true, verified:true`，恢复 3 个配置文件并另存坏副本）；设置页与侧栏收工关机按钮只读通过。桌面端（Windows 隔离桌面客户端，command 模式自定义安全重启命令，全程未用 `taskkill /IM`）：旧 pid 15928→新 13324、verdict `ok`/`processChanged:true`/`falseSuccess:false`/四检全过、request `succeeded`、凭据 consumed、expected-exit 无回滚、health version=1.2.9；假失败 verdict/request `failed`、attempts=1、凭据 void、旧 pid 11092 仍活、无连环、只读 `restartRequest.state=failed`+reason；真崩溃（worker 删退出凭据后宿主异常结束）回滚 `ok:true, verified:true, classification:unknown`，坏配置 maxSessions 77 另存、隔离 profile 还原 maxSessions 2；欢迎页免登录、插件页 v1.2.9 运行中、设置区块完整、侧栏收工关机按钮在位。**真实生产桌面客户端（app 模式）真机重启成功：** 运行合并后 1.2.9（issue #12 + junction 安全删除）的桌面宿主 pid 9344 / bootId c61dd1ee-96b1-443e-8761-5cc6e3403098 / generation 1287，由真实会话调用 `continuum_apply(mode:'restart')` 排队（requestedAt 1798554967951、generation 1288、willResume:true）：verdict `ok`/`mode:"app"`/processChanged:true/falseSuccess:false/durationMs 35512（startedAt 1798555024410、verifiedAt 1798555059922）、bootId ea5d608c-3c96-494e-93fa-e24896d25d58 / previousBootId c61dd1ee-96b1-443e-8761-5cc6e3403098，四检全过（listener 52155 / 16 routes / plugin alive / recovery done）；请求终态 `succeeded`（requesters 含当前会话、by boot-recovery、waitedMs 91974）；`last-exit-intent.json` kind=desktop-helper/gated=true/state=issued（完整 bootId@binding、pid 9344）；`last-auto-rollback.json` 未新增（mtime 仍 2026-12-01，无回滚）；新宿主 health version 1.2.9、pid 11736、bootId ea5d608c…、phase running；会话被新实例自动唤醒继续（收到 `<continuum_resume>`）。**未实测限制**：无 systemd 的 WSL / 原生 Linux 未实测、具体备份信息展开后的列表/历史、隔离桌面会话内等待/失败卡片、生产窗口截图、未真正执行整机关机（Web 按钮只读）、Web 等待/失败卡片仅有 shot-12/14/15 节点原文无单独截图流；WSL hosted web 与 Windows hosted web 1.2.9 均已实测（Windows hosted 旧 1.2.6 未复现 6 次连环，见上条 t31，三条重入路径真机未触发仅自动化覆盖）。

### 备份/回滚目录树删除不再跟随 junction（并入同一 1.2.9）

- **根因与修复。** 在 Electron 桌面运行时下，`fs.rmSync(path, { recursive: true, force: true })` 会跟随 NTFS junction：清理含链接的备份树、staging 或不完整备份壳时，会把链接指向的活目录里的文件一起删掉（普通 Node 不跟随，所以 `node --test` 看不出来）。新增 `lib/safe-remove.js` 的 `removeTreeNoFollow`：逐项 `lstat`；符号链接/junction 只按链接本身删除（`unlink`，目录重解析点改用 `rmdir`），绝不列举、`chmod` 或删除目标；真正的目录逐项递归、文件 `unlink`；只读文件/目录先 chmod 可写再重试；删不掉的路径收集进返回的 `errors`，`ok` 仅在目标确实不存在且无错误时为 true。
- **覆盖范围（仅 `lib/backup.js`）。** `removeDirectoryTree`（供裁剪、遗留壳清理、不完整备份清理、回滚清理使用）保留原返回 `{ok, removed, error, readOnlyCleared}` 语义与日志，内部由 `fs.rmSync` 改为 `removeTreeNoFollow`，删除后用 `lstat` 复核是否真的消失；`createBackup` 里 4 处直接 `fs.rmSync(dir, { recursive: true, force: true })`（缺失目录、写入文件数不足、完整性自检失败、发布 rename 失败）全部改用 `removeTreeNoFollow`，清理失败会追加到返回的 error 里不再被吞；`cleanupStaleStaging` 同样改为链接安全删除，删除失败写进 `reason` 并仍不抛错。`clearReadOnlyAttributes` 保持不变。余下 3 处 `fs.rmSync(file, { force: true })` 只删单个锁/报告文件，不递归遍历目录树，保持原样。
- **junction 负例与宿主 Electron 实测。** 新增 `test/backup-safe-remove.test.mjs`（5 条）：tree 内放指向 victim 的 junction，victim 放 `sentinel.txt` 与 `nested/keep.txt`，调用 `removeDirectoryTree(tree)` 后 tree 与链接消失、victim 两个文件内容原样；另覆盖根自身为 junction、只读文件（不经 `clearReadOnlyAttributes` 的 chmod 重试）、拒绝删除的假 fs 必须返回 `ok:false` 并在 `errors` 点名路径、`cleanupStaleStaging` 中的 junction。同一夹具在宿主 Electron 运行时（`ELECTRON_RUN_AS_NODE=1`，Electron 44.11.5 / Node 24.22.3）下对照旧实现：旧 `fs.rmSync` 读到 `sentinelExists:false`、`nestedKeepExists:false`（victim 被删）；新 `removeDirectoryTree` 读到 `ok:true, removed:true, error:null`、`sentinelContent:"alive"`、`nestedKeepExists:true`。普通 Node 下旧调用 `sentinelExists:true`（不跟随链接）。新负例在普通 Node 与宿主 Electron 下各 `tests 5 / pass 5 / fail 0`；备份相关 15 个文件 `tests 185 / pass 185 / fail 0`；全量 `tests 2202 / pass 2202 / fail 0`（`launcherExit=0`；这是合入 issue #12 修复前的阶段读数）。完整原始读数见 `docs/measurements/2026-12-28-backup-no-follow.md`。
- **测试随实现口径同步。** `test/backup-identity.test.mjs` 的「删不掉要报出来」原先靠把 `fs.rmSync` 改成抛错来制造失败；删除改走 `unlinkSync`/`rmdirSync` 后改为拒绝这两个调用，继续钉住同一失败路径。`test/state-dir-guard.test.mjs` 把「是否在真实 `.dsh` 内」的前缀判断改成路径边界判断，否则共享沙箱路径 `~/.dsh-scratch/...` 会因同前缀被误判。`test/host-compat.test.mjs` 的版本断言与 `index.js` 的 `PLUGIN_VERSION_FALLBACK` 同步到 1.2.9。
- **supervisor 两处递归清理同批加固（仍为 1.2.9，不另抬号）。** `lib/supervisor.js` 的安装失败回滚（原 L957）与 `uninstallSupervisor` 清理 `paths.dir`（原 L1082）两处 `fs.rmSync(paths.dir, { recursive: true, force: true })` 改调 `lib/safe-remove.js` 的 `removeTreeNoFollow`。安装回滚新增 `rollback-cleanup` 步骤，清理失败时记日志、写明失败路径并触发 `install-rollback-incomplete` 待清理清单；卸载的 `cleanup` 步骤继续在失败时带原因并写 `UNINSTALL-PENDING.json`；余下 3 处单文件 `fs.rmSync(..., { force: true })`（自启记录、待清理清单）不是递归，保留。新增 `test/supervisor-safe-remove.test.mjs`（4 条）：在 scratch supervisor 目录放指向 victim 的 junction，分别驱动真实的 `installSupervisor` 失败回滚与 `uninstallSupervisor`，tree 与链接消失、victim 的 `sentinel.txt` / `nested/keep.txt` 原样；另两条用拒绝 `unlinkSync` 的假 fs 证明清理失败会进 `steps`、写待清理清单并记日志而非静默。对照读数：宿主 Electron 44.11.5 下裸 `fs.rmSync(supervisorDir,{recursive:true,force:true})` 读到 `sentinelExists:false`、`nestedKeepExists:false`，`removeTreeNoFollow` 读到 `ok:true, errors:[]`、`sentinelContent:"alive"`；普通 Node 下旧调用 `sentinelExists:true`。新测试普通 Node 4/4 通过、宿主 Electron 4/4 通过；supervisor/备份相关 8 个文件 `tests 105 / pass 105 / fail 0`（阶段读数；完整读数见 `docs/measurements/2026-12-28-supervisor-no-follow.md`）。`docs/future/sentry/source/lib/sentry-install.js` 的同型代码只是 docs 存档、运行时不加载，未改。

### One approved restart no longer loops; a restart the plugin arranged is no longer mistaken for a crash

- **One approved restart sends the real restart instruction exactly once (issue #12).** Once the command, the detached desktop helper, or the self-managed supervisor has really been handed the restart/kill instruction, the request enters `issued` and stays terminal: another tick, a hot-reload re-mount, the error fallback of the boot recovery pass, a new boot settling the inherited request, or even an explicit second execute call will not send a second instruction (it returns already-issued/already-finished without taking a snapshot or calling the command/helper/probe). `last-restart-request.json` ends as `issued`, `succeeded`, `failed`, or `cancelled`, never left in a transient state and never moved back from `issued` to `queued`/`deferred`.
- **Command issued but the old process still alive, or the probe times out: recorded as failed and stopped.** There is no automatic second attempt: the request ends as `failed`, the exit credential is voided, and `state.restart` is finished. A later death of that process is not treated as an expected exit that would excuse a real crash.
- **A restart the plugin arranged is no longer treated as a crash and auto-rolled back.** Before a real kill instruction is delivered, the three kill paths write a one-shot exit credential to `last-exit-intent.json`, bound to the full boot id (`runtime.bootId@profileBinding`), host pid, profile binding and request key. On the next boot, a previous boot that did not finish is judged `expected-exit` only when the credential is `issued`, unexpired and every identity field matches: no automatic rollback runs, the profile is left untouched, `last-auto-rollback.json` records `classification: "expected-exit"`, `rolledBack: false`, `expectedExit: true`, and the credential is consumed at once (valid once only). Boot ids now come from the same source in the boot marker, restart records, instance records and probe expectations.
- **Real crashes are still rolled back (a crash means the previous boot did not finish).** No credential, a credential still `prepared`, `void` or expired, a different `bootId` or a different profile binding all keep the existing real-crash flow: save the broken configuration, restore the latest usable copy, and record the rollback. A crash is the `boot-state.json` marker still being `starting` when the next boot reads it (an abnormal exit inside the startup window; the isolated real-machine test killed it within 6 seconds). A host that has finished startup normally (marker `ok`) and is killed afterwards is **not** rolled back — that is by design, not "killing the host always rolls back". The public meaning of `detectPreviousCrash` / `summaryOf` in `lib/boot-state.js` and the rescue server's "did the last boot finish?" reading are unchanged.
- **Boot self-verification must prove the process was replaced; no `ok` with `processChanged: false`.** Verification trusts only the `pending` record captured when this boot started, never a re-read of the file at verification time. A previous boot id equal to this boot's (same process), missing, or otherwise unknown is `failed`: no snapshot certification, no `succeeded` request (it is recorded as `failed`). A pending record written by this very boot is left untouched and not settled by it. A genuine new process with all four startup checks (listener / routes / plugin / recovery) passing is still `ok`, and only then may the snapshot be stamped as booted; the history line carries `processChanged: true`, `falseSuccess: false`. The old-process health-probe path still works for a new instance, but only after the responder is proven to be a new process.
- **Normal preparation retries and waiting stay as they were.** A failed schedule is still retried once after a backoff; the second failure keeps the request waiting for a late helper in the 90-second confirmation window. A detached helper refused by the idle gate voids its credential, returns the request to `deferred`, and retries at the next quiet window. A conversation that becomes busy right after the snapshot defers the restart without a command. Manual rollback, apply hand-over, grace and quiet-window behaviour are unchanged. A requester's own running turn still makes the restart gate wait for it to finish naturally (the current turn is not interrupted); this release does not adopt the "requester is exempt from blocking" relaxation.
- **Supervisor path: the requester persists `issued` and acknowledges before the supervisor kills; a refusal falls back, an old supervisor refuses safely.** When the self-managed supervisor cannot write the exit credential (identity cannot be bound, pid mismatch, missing boot marker, write failure) it does not kill the host and answers clearly (`ok:false`, `refused:true`, `code:"supervisor-exit-intent-unavailable"` with a readable reason). The plugin voids the credential and falls back to the restart command only when the current supervisor explicitly refuses; an accepted fallback command becomes `issued`, while a failed command/probe ends the request as `failed`. The failure is recorded in `<stateDir>/supervisor/last-restart-report.json` and merged into `last-restart-request.json` as the readable `supervisorExitIntent` field. The normal supervisor restart path is a protocol-level two-step handshake: after the pre-check and writing the credential the supervisor replies `{ ok:true, kind:'supervisor' }` (with `scriptVersion:2` and `capabilities`); the plugin then synchronously persists the request record as `issued` and sends `{ action:'restart-ack' }`; only after receiving the ack does the supervisor send SIGTERM to the supervised host. Only when no ack arrives is there a **bounded 2-second fallback** (an old plugin that never sends an ack, or a requester that dies between the reply and the ack): the supervisor then still kills the host and the request record may remain `executing` (`issued` not written), but the exit credential is already on disk and the new boot judges it `already-issued`, so nothing is sent twice — it is not "always persisted as issued before the kill". An already-installed older supervisor script is refreshed atomically when the plugin loads (configuration/autostart are untouched and neither a running supervisor nor the host is killed; the new script takes effect the next time the supervisor starts; a failed refresh only warns and stays stale). A still-running old supervisor carries no new capability marker: **the restart request ends directly as `failed`** (with `staleSupervisor`, `restartSupervisorRequired`, `supervisorScriptOutdated`), voids the credential, **does not fall back to the restart command**, does not restart the host, and states in the failure reason, status and logs that the supervisor must be restarted (reinstall it, sign out and sign back in, or restart the supervisor process); `supervisorStatus` exposes `scriptStale` / `detail.script` with a readable hint. **Single-instance fix:** after the supervised host exits, if the health probe finds it has already come back on its own, the supervisor only observes and does not spawn another host (an about once-per-second loopback probe, until the health route stops answering, when it spawns again); this corrects the 1.2.8 behaviour where a host returning by itself still caused another one to be spawned. The control channel's `stop` (including uninstalling the supervisor) now only records a stop request and sends no signal to the supervised host: **uninstalling the supervisor does not close the host application**.
- **The detached desktop helper's exit credential uses two clocks, so a slow boot is not punished.** After the helper writes the credential just before `taskkill`, an unconfirmed credential expires after 60 seconds (if the kill did not happen or failed, a later real crash still rolls back). Once `taskkill` succeeds the helper records `killConfirmedAt` and extends `expiresAt` to 10 minutes after that confirmation, so a killed process that takes longer to come back is still judged `expected-exit` by the new boot. Identity checks (boot id / pid / profile binding / request key) and one-shot consumption are unchanged. An explicitly passed `ttlMs` only tightens the check for that caller (counted from `issuedAt`); the plugin itself does not pass it and relies on the record's `expiresAt`.
- **Old records without a previous process id are treated as unproven (a conservative false negative).** If an old build left a `pending` record without `previousBootId`, the new boot cannot prove the process changed: it records `failed`, does not certify the snapshot and does not mark the request `succeeded`. A genuinely successful restart recorded by an old version may therefore be reported as failed (restarting once by hand is enough when needed); it cannot become a false success and does not trigger an automatic rollback. Old history records remain readable unchanged for diagnosis.
- **Terminal states are shown truthfully (no more `none` when no live request exists in memory).** Once the restart intent is cleared but the request record remains on disk, the status/health `restartRequest.state` reports `issued` / `failed` / `succeeded` / `cancelled` (and `executing` when there is no live request) with `pending:false`, preserving `reason` / `by` / `at` / `requestedAt` / `waitedMs` / `requesters`; the `note` matches the state (`issued` says it was already issued and will not be sent again; `failed` points to the failure reason in `reason`). `queued`/`deferred` stay `pending:true`; no record or an unknown legacy `result` stays `none`. The tool output schema is unchanged (no `enum`/`additionalProperties:false`) and `client.js` is untouched.
- **Real-machine comparison against the issue #12 environment (t31/t32, with honest scope).** **① Windows hosted web comparison (t31):** on an isolated Windows hosted web instance (plain npm-installed dsh CLI **0.2.2-rc.2**, `isDesktopApp=false`, command mode, separate home/profile, old 1.2.6 on port 5714 vs new 1.2.9 on port 5715, a real model session calling `continuum_apply(mode:'restart')` itself): old **1.2.6** had 4 model-initiated approved restarts = 4 commands = 4 process replacements, each `succeeded`/`ok`/all four checks passing/no rollback/requester resumed — **the issue's 6-times-same-request loop was NOT reproduced** (each of the 4 requests ran once); new **1.2.9** in the same steps replaced the process once, history `ok`/`processChanged=true`/`falseSuccess=false`/`checksOk=true`, all four checks passing, request `succeeded`, no rollback, requester resumed. **Limit:** FZ-12 A1 (issued → hot-reload re-mount re-executes), the recovery-error fallback and new-boot aggregation were **not triggered on a real host** (the isolated host's reload reported "no plugin was replaced"), so those three paths have automated coverage only and must not be described as reproduced on a real machine. **② Deterministic timeline replay (t32):** old 1.2.6 (git `0cd93b1` exported to scratch) vs new 1.2.9, the same script, each boot a real node process, `kill-self.cmd` killing by pid, request key `g17@1797673099322`: the old code sent the same request to the OS **twice**, the new code **once**; the old code's new boot misjudged its own arranged exit as a crash and rolled back (`rolledBack=true`), settled `never-executed-and-fresh` (keep) and re-executed in the poll, and its same-boot self-verification produced `ok + falseSuccess=true + processChanged=false`; the new code had `expectedExit=true → rolledBack=false`, settled `already-executed`, did not settle the pending record it wrote itself (verdict stayed pending, falseSuccess=false), and still rolled back on the real-crash control at boot C (restoring `cordis.patch.yml`/`package.json`). **Honest scope:** this is a deterministic replay with partial injection, only 3 boots, it did **not** reproduce the issue's 6 pending records / 4 rollbacks, and it is not the original Windows real host (the real isolated desktop run is t29).
- **Test scope and real-machine verification.** The automated suite was run in the shared scratch sandbox with `node --test "test/*.test.mjs"`: **tests 2310 / pass 2310 / fail 0 / cancelled 0 / skipped 0**, exit code 0. New regressions and negative cases cover the one-shot transaction, recovery-error fallback, new-boot settling, probe-failure terminal state, expected-exit versus real-crash controls, boot identity and certification guards, the supervisor ack protocol (persist issued and acknowledge before kill; 2-second bounded fallback without ack), current-supervisor refusal fallback, safe refusal by an old supervisor with a readable remediation hint, the supervisor's observe-only single-instance behaviour, installed supervisor refresh, the helper's two-window credential, and terminal-state reporting without a live request (see `docs/measurements/1.2.9-restart-loop-fix.md`). **Real-machine verification in isolated environments was also completed:** Web (WSL Ubuntu-22.04 isolated hosted web, dsh 0.2.2-rc.2), a restart requested by the real model session: pid 8512→9037, new bootId, verdict `ok` with `processChanged:true`, `falseSuccess:false`, all four checks passing, request `succeeded`, no automatic rollback, and the requester resumed in the new instance; the fake-failure case ended verdict/request `failed`, `attempts=1`, `oldProcessSurvived=true`, credential void, one command only; a real crash inside the startup window (killed within 6 seconds while the marker was still `starting`) was rolled back by the next instance (`ok:true, verified:true`, three config files restored, broken copy saved); settings page and the read-only sidebar shutdown button passed. Desktop (Windows isolated desktop client, command mode with a custom safe restart command, never `taskkill /IM`): old pid 15928→new 13324, verdict `ok` with `processChanged:true`, `falseSuccess:false`, all four checks passing, request `succeeded`, credential consumed, expected-exit with no rollback, health version=1.2.9; fake failure ended verdict/request `failed`, `attempts=1`, credential void, old pid 11092 still alive, no loop, read-only `restartRequest.state=failed` with its reason; a real crash (the worker deleted the exit credential before the host ended) rolled back with `ok:true, verified:true, classification:unknown`, the broken `maxSessions: 77` saved first and the isolated profile restored to `maxSessions: 2`; sign-in could be skipped, the plugin page showed v1.2.9 running, the settings block rendered completely and the sidebar shutdown button was present. **Real production desktop client (app mode) restart succeeded:** a desktop host running the merged 1.2.9 (issue #12 + junction-safe deletion) with pid 9344 / bootId c61dd1ee-96b1-443e-8761-5cc6e3403098 / generation 1287 had a restart queued by a real conversation's `continuum_apply(mode:'restart')` (requestedAt 1798554967951, generation 1288, willResume:true): verdict `ok`/`mode:"app"`/processChanged:true/falseSuccess:false/durationMs 35512 (startedAt 1798555024410, verifiedAt 1798555059922), bootId ea5d608c-3c96-494e-93fa-e24896d25d58 / previousBootId c61dd1ee-96b1-443e-8761-5cc6e3403098, all four checks passing (listener 52155 / 16 routes / plugin alive / recovery done); request ended `succeeded` (requesters include the current session, by boot-recovery, waitedMs 91974); `last-exit-intent.json` kind=desktop-helper/gated=true/state=issued (full bootId@binding, pid 9344); `last-auto-rollback.json` was not added (mtime stayed 2026-12-01, no rollback); new host health version 1.2.9, pid 11736, bootId ea5d608c…, phase running; the conversation was automatically resumed in the new instance (received `<continuum_resume>`). **Not covered:** WSL without systemd and native Linux, the expanded backup list/history under "specific backup information", in-conversation waiting/failure cards on the isolated desktop (no session there; covered on Web), a screenshot of the production window, a real full-machine shutdown (the Web button was read-only), and separate screenshots of Web waiting/failure cards (evidence exists only as node text in shot-12/14/15). Both WSL hosted web and Windows hosted web were verified on 1.2.9 (on Windows hosted web old 1.2.6 did not reproduce the 6-loop, and the three re-entry paths were not triggered on a real machine — automated coverage only; see t31 above).

### Backup / rollback tree deletion no longer follows a junction (same 1.2.9)

- **Root cause and fix.** Under the Electron desktop runtime, `fs.rmSync(path, { recursive: true, force: true })` follows an NTFS junction: cleaning a backup tree, staging directory or incomplete backup shell that held a link could delete files in the live directory behind it (plain Node does not follow the link, so `node --test` never saw it). New `lib/safe-remove.js` exports `removeTreeNoFollow`: every entry is inspected with `lstat`; a symbolic link or junction is removed only as a link (`unlink`, or `rmdir` for a directory reparse point) and its target is never listed, `chmod`'ed or removed; real directories are emptied child by child, real files unlinked; a read-only file or directory is made writable and retried; paths that cannot be removed are collected in the returned `errors`, and `ok` is true only when the target is really gone with no error recorded.
- **Coverage (inside `lib/backup.js` only).** `removeDirectoryTree` (used by pruning, leftover shells, incomplete backups and rollback cleanup) keeps its `{ok, removed, error, readOnlyCleared}` return contract and logging, but now calls `removeTreeNoFollow` instead of `fs.rmSync` and re-checks with `lstat` that the target is really gone. The four direct `fs.rmSync(dir, { recursive: true, force: true })` calls in `createBackup` (missing directories, too few files written, integrity self-check failure, publish rename failure) also use `removeTreeNoFollow`; a cleanup failure is appended to the returned error instead of being swallowed. `cleanupStaleStaging` deletes link-safely too and records failures in `reason` without throwing. `clearReadOnlyAttributes` is unchanged. The remaining three `fs.rmSync(file, { force: true })` calls remove a single lock or report file — not recursive, no tree walk — and are left as they are.
- **Junction negative test and real host Electron reading.** New `test/backup-safe-remove.test.mjs` (5 tests): a tree holds a junction to a victim directory containing `sentinel.txt` and `nested/keep.txt`; after `removeDirectoryTree(tree)` the tree and link are gone and both victim files still hold their contents. It also covers a root that is itself a junction, a read-only file (chmod retry inside the helper, without `clearReadOnlyAttributes`), a refusing fake fs that must return `ok:false` and name the path in `errors`, and a junction inside `cleanupStaleStaging`. On the host Electron runtime (`ELECTRON_RUN_AS_NODE=1`, Electron 44.11.5 / Node 24.22.3) the same fixture with the old implementation read `sentinelExists:false`, `nestedKeepExists:false` (victim deleted); the new `removeDirectoryTree` read `ok:true, removed:true, error:null`, `sentinelContent:"alive"`, `nestedKeepExists:true`. Under plain Node the old call read `sentinelExists:true` (it does not follow the link). New negative tests: `tests 5 / pass 5 / fail 0` under both plain Node and host Electron; backup-related 15 files `tests 185 / pass 185 / fail 0`; full suite `tests 2202 / pass 2202 / fail 0` (`launcherExit=0`; stage reading before the issue #12 changes were merged). Raw readings: `docs/measurements/2026-12-28-backup-no-follow.md`.
- **Tests follow the new deletion surface.** The "a prune that cannot delete anything says so" test in `test/backup-identity.test.mjs` used to make `fs.rmSync` throw; deletion now goes through `unlinkSync`/`rmdirSync`, so it refuses those two instead and keeps pinning the same failure path. `test/state-dir-guard.test.mjs` now checks the real `.dsh` boundary instead of a bare prefix, because the shared sandbox path `~/.dsh-scratch/...` shares that prefix. The version assertion in `test/host-compat.test.mjs` and `PLUGIN_VERSION_FALLBACK` in `index.js` are updated to 1.2.9.
- **The two recursive supervisor cleanups are hardened in the same 1.2.9 (no version bump).** In `lib/supervisor.js`, the install-failure rollback (old L957) and `uninstallSupervisor`'s removal of `paths.dir` (old L1082) — both `fs.rmSync(paths.dir, { recursive: true, force: true })` — now call `removeTreeNoFollow` from `lib/safe-remove.js`. The install rollback records a `rollback-cleanup` step; when cleanup fails it logs the failure, names the paths and triggers the `install-rollback-incomplete` pending-cleanup list. The uninstall's `cleanup` step still carries the reason on failure and writes `UNINSTALL-PENDING.json`. The remaining three single-file `fs.rmSync(..., { force: true })` calls (autostart records and the pending list) are not recursive and stay. New `test/supervisor-safe-remove.test.mjs` (4 tests): a junction to a victim directory is placed inside a scratch supervisor directory and the real `installSupervisor` rollback and `uninstallSupervisor` are driven; the tree and link go while the victim's `sentinel.txt` / `nested/keep.txt` survive. Two more tests use a fake fs that refuses `unlinkSync` to prove a cleanup failure lands in `steps`, writes the pending-cleanup list and is logged instead of swallowed. Control readings: under host Electron 44.11.5 the bare `fs.rmSync(supervisorDir,{recursive:true,force:true})` read `sentinelExists:false`, `nestedKeepExists:false`, while `removeTreeNoFollow` read `ok:true, errors:[]`, `sentinelContent:"alive"`; under plain Node the old call read `sentinelExists:true`. New tests pass 4/4 under plain Node and 4/4 under host Electron; supervisor/backup-related 8 files `tests 105 / pass 105 / fail 0` (stage reading; full-suite reading in `docs/measurements/2026-12-28-supervisor-no-follow.md`). The same-shaped code under `docs/future/sentry/source/lib/sentry-install.js` is documentation only, not loaded at runtime, and is unchanged.

## 1.2.8 — 2026-12-27

### 宿主版本范围只保留下限；补上 0.4.0-rc.1 兼容验证

- **不再给宿主版本封顶，也不再用一张只列到 `0.4.0-alpha.2` 的白名单。** `engines.dsh` 从 `>=0.2.2-rc.2 <0.4.0-0 || >=0.4.0-alpha.1 <=0.4.0-alpha.2` 改为 `>=0.2.2-rc.2`。DSH 的版本匹配包含预发布版，所以从 0.2.2-rc.2 起：0.3.x、0.4.0-alpha.*、0.4.0-rc.1、后续 beta/rc、0.4.0 正式版以及更新的 0.5/1.0 等版本都满足声明，不会仅仅因为宿主更新到较新的版本号就被判为不兼容并把整个插件停用；低于 0.2.2-rc.2 的宿主仍会被拒绝。未来宿主若真有接口变化，会在发现时通过新补丁修复，而不是提前按版本号封死。
- **在真实 0.4.0-rc.1 宿主上验证 1.2.8。** 先逐条核对宿主自带的升级指引中离开 alpha.2 这一步：`## v0.4.0-alpha.2` 节 15 条、`## v0.4.0-alpha.3` 节 1 条；与本插件实际使用面相关的是 agents / timer 两项（均已适配：使用可用的 `ctx.agents` 能力，不注入任何 timer 键而用插件自管计时器），其余涉及客户端命令、滚动标记、Workspace Files、Forge、input trigger、Node PTC、会话搜索、子代理 fork、团队菜单、正文宽度变量、CUA helper、多会话 stop，本插件未使用；`v0.4.0-alpha.3` 那一条是 `@deepseek-ai/dsh-llm/types` 的纯类型声明迁移（仅 TypeScript 类型，不影响运行时），本插件是 JavaScript、不使用该类型声明。把 1.2.8 以 link 装入隔离 profile，在真实的 `0.4.0-rc.1` 宿主上启动隔离托管 `dsh web`：插件成功激活，`GET /__dsh_autorestart/health` → 200（`ok:true`、`version:"1.2.8"`、`phase:"idle"`、`indexTaps:1`、`pageHeartbeat:true`、`configSchema:true`、`schemastery:"asar-fallback"`）；真实页面标题 `DeepSeek Harness`，完整无障碍快照命中侧栏「收工关机：等所有会话收工后关机」按钮；同源 `GET /__dsh_autorestart/sleep` → 200（`phase:"idle"`、`armed:false`、`showSleepButton:true`、`gateOnSleep:true`、`countdownSeconds:20`、`dryRun:false`）。宿主真实写出的 `version: 3` 工作区文件（工作区行只带 `defaultEnvironmentId`，环境 `resources` 含目录项）被 `registeredWorkspaceDirs()` 读回其工作区目录。1.2.7 的收工关机一次性修复与宿主兼容实现保持不变；本轮只改版本范围与版本号，没有在 rc.1 上重复真实关机/重启验收。
- **自动化验证。** 更新 `host-compat`：新的范围逐字断言、不带任何 `<`/`<=` 上限；下限以下拒绝（0.2.2-rc.1、0.2.1 等），下限及以上放行（含 0.2.2-rc.2、0.3.0-rc.1/rc.5/0.3.9、0.4.0-alpha.1/alpha.2/alpha.3、0.4.0-rc.1、0.4.0、0.4.1、0.5.0-alpha.1、0.5.0、1.0.0、2.0.0-rc.1）。测试里的版本匹配按 DSH 文档的“预发布版参与匹配”规则实现（与宿主内置 semver `includePrerelease` 实测一致）。全量测试与发布核对见实测记录。

### Lower-bound-only host range; 0.4.0-rc.1 checked for real

- **The host version has no upper cap and no whitelist that stops at `0.4.0-alpha.2`.** `engines.dsh` changes from `>=0.2.2-rc.2 <0.4.0-0 || >=0.4.0-alpha.1 <=0.4.0-alpha.2` to `>=0.2.2-rc.2`. DSH's matching includes prereleases, so from 0.2.2-rc.2 onward: 0.3.x, 0.4.0-alpha.*, 0.4.0-rc.1, later beta/rc builds, 0.4.0 final and newer 0.5/1.0 releases all satisfy the declaration and will not be refused and disabled merely because the host moved to a newer version number; hosts below 0.2.2-rc.2 are still refused. A future host with a real API change will be fixed in a new patch when found, rather than fenced off in advance by a version number.
- **1.2.8 was checked on a real 0.4.0-rc.1 host.** The upgrade guides shipped with that host were checked entry by entry for the step away from alpha.2: `## v0.4.0-alpha.2` has 15 entries and `## v0.4.0-alpha.3` has 1. The surfaces used by this plugin are covered by the agents/timer items (already adapted: it uses the available `ctx.agents` APIs and injects no timer key, owning its own timers); the other entries concern client commands, scroll marks, Workspace Files, Forge, input trigger, Node PTC, session search, subagent forks, team menu, transcript width variables, CUA helper and multi-session stop, which this plugin does not use. The `v0.4.0-alpha.3` entry is the type-only `@deepseek-ai/dsh-llm/types` declaration move (TypeScript only, no runtime change); this is a JavaScript plugin and uses none of those declarations. Linked 1.2.8 into an isolated profile and started an isolated hosted `dsh web` on the real `0.4.0-rc.1` host: the plugin activated; `GET /__dsh_autorestart/health` → 200 (`ok:true`, `version:"1.2.8"`, `phase:"idle"`, `indexTaps:1`, `pageHeartbeat:true`, `configSchema:true`, `schemastery:"asar-fallback"`); the real page title is `DeepSeek Harness`, its full accessibility snapshot contains the sidebar 「收工关机：等所有会话收工后关机」 button; same-origin `GET /__dsh_autorestart/sleep` → 200 (`phase:"idle"`, `armed:false`, `showSleepButton:true`, `gateOnSleep:true`, `countdownSeconds:20`, `dryRun:false`). The host's real `version: 3` workspace file (workspace row has only `defaultEnvironmentId`, environment resources contain the directory) was read back to its workspace directory by `registeredWorkspaceDirs()`. The 1.2.7 one-shot shutdown and host-compatibility code is unchanged; this round only changes the version range and version number, and no real power-off/reboot test was repeated on rc.1.
- **Automated verification.** `host-compat` now asserts the new range literally with no `<`/`<=` upper-bound token; below the lower bound is refused (0.2.2-rc.1, 0.2.1, ...), while the lower bound and everything above it is admitted (0.2.2-rc.2, 0.3.0-rc.1/rc.5/0.3.9, 0.4.0-alpha.1/alpha.2/alpha.3, 0.4.0-rc.1, 0.4.0, 0.4.1, 0.5.0-alpha.1, 0.5.0, 1.0.0, 2.0.0-rc.1). The test matcher follows DSH's documented prerelease-inclusive matching, matching the host's bundled semver with `includePrerelease` measured locally. Full test and release verification readings are in the measurement record.

## 1.2.7 — 2026-12-26

### 收工关机：一次性意愿、同次开机有效、旧记录隔离

- **先作废、确认写盘，再发关机命令。** 收工关机的意愿现在是一次性票根。倒数结束、门禁放行、且不是试运行时，插件先把意愿从状态里清掉，用严格同步写入（落盘并读回逐字段核对）确认成功，然后才发关机命令。严格写盘失败时宁可不关机：一条命令都不发，磁盘上的意愿保持原样，内存回滚为「仍武装、等待中」，不写「已清除 / 已完成」这类记录；状态会说明没能把关机意愿落盘、未执行关机命令（附原因），等落盘恢复后会继续。门禁挡下时不花票根、不写最终记录。
- **命令发出即作废，结果未知不自动重关。** 命令一旦启动，退出码 0、被系统信号杀掉、等待窗口内没有退出、或者观察不到结果，都按已消费处理：不自动重发，命令已经发出就不再试备用命令，之后 DSH 重启或重载也不会再兑现。结果未知只提示「已发出关机命令，结果未知；不会自动再关」，不提示重点重试。只有两类记失败并提示电脑还开着、可以再点一次月亮按钮：明确没启动（主命令与所有备用命令都没起来），或关机命令跑起来后被系统拒绝（非零退出码；一旦被拒绝就不再试备用命令，拒绝优先于未启动）。失败同样不自动重试。试运行（dry-run）不发命令，由控制器作废票根并记 `dry-run`。
- **意愿只在同一次系统开机内有效。** 票根带格式版本和武装时的开机会话身份。同一次开机内，DSH 正常重启或热重载后，未执行的意愿照旧恢复、继续等所有会话收工，然后关一次；整机重启或关机再开、开机身份变了或读不到身份，就直接清掉、不恢复，并留下过期记录。Linux/WSL 用内核开机 ID；Windows/macOS 用系统运行时长反推开机时刻并留 2 分钟容差，还核对武装时间不早于本次开机（留 2 秒余量）。这是估算而不是精确标识——最坏只是同一次开机内的意愿被误判成过期而不恢复，不会多关。
- **旧版无版本标记的记录不再自动兑现，坏值不会导致误关。** 旧版留下的 armed 记录没有格式版本，不再自动武装：只清掉并记旧记录原因（`legacy-version`）。版本不认识或关键字段非法的记录不会武装：要么整条丢弃，要么按身份不可用拒绝恢复；绝不据此关机。
- **记录文件分得清「已提交、结果待确认」与最终结果、过期。** `last-sleep.json` 在发命令前先写 `phase: "submitted"`（`reason: "shutdown-submitted"`、`confirmed: false`、`verdict: null`）的阶段记录——已提交、结果待确认；结果出来后写成 `phase: "final"`，带 `verdict`、`confirmed`、`exitCode`、`error`、`finishedAt`，原因有 `shutdown-completed` / `shutdown-unknown` / `shutdown-failed` / `dry-run` / `cancelled`；没恢复的跨开机、旧版或坏值记录写 `phase: "stale"`（`expired-host-session` / `host-session-unknown` / `legacy-version` / `unsupported-version` / `bad-value`，并带精确的 `cause`）。已提交的记录绝不会被改写成已完成。这份记录只是旁证：已消费之后，记录写失败只告警，不改变「票根已作废」的安全结论。
- **顺手清理自家遗留的临时记录文件。** 插件激活时、以及每次写新的 `last-sleep.json` 记录之前，只清理状态目录顶层的自家临时记录：名称精确匹配 `last-sleep.json.tmp-` 后跟 12 位小写十六进制的普通文件。不递归，不删目录、符号链接、正式的 `last-sleep.json`、`state.json.tmp-*` 或任何别的文件；清理失败只告警，不影响关机流程；记录写入失败时也会尽力清掉自己刚建的那个临时文件。
- **验证范围：** 自动化测试与故障注入（隔离沙箱、假 spawner、假命令启动后强杀插件进程）在提交前完成；提交并加载 1.2.7 后，又于 2026-12-26 23:48 在真实 Windows 机器（桌面宿主 0.3.0-rc.5）上经「收工关机」正常关机一次，Windows 事件 1074 与插件记录吻合（`phase:"final"`、`reason:"shutdown-completed"`、`confirmed:true`、`verdict:"executed"`、`exitCode:0`）；2026-12-27 07:15 重新开机、07:21 DSH 启动后状态 `sleep:null`，没有第二次关机事件，启动恢复记录失败 0 条。

### Countdown shutdown: a one-shot intent, valid only in the same system boot

- **Spent and confirmed on disk before the command goes out.** A countdown-shutdown intent is now a one-shot ticket. Once the countdown is over, the gate allows the shutdown and this is not a dry run, the plugin first clears the intent from the state and saves it with the strict synchronous writer (write, flush, rename, read back and compare field by field). Only when that succeeds is the shutdown command started. If the strict write fails, it would rather not shut down at all: no command is started, the intent on disk is left as it was, the in-memory state is rolled back to "still armed, waiting", and no "cleared" or "completed" record is written; the status says the shutdown intent could not be written to disk, that no shutdown command was executed (with the reason), and that it will continue once writing recovers. When the gate holds the shutdown back, the ticket is not spent and no final record is written.
- **Once a command has started the ticket is gone; an unknown result never triggers another automatic shutdown.** After the command has really started — exit code 0, killed by a system signal, still running when the wait window ends, or no observable result at all — it counts as consumed: it is not sent again automatically, no fallback is tried once a command has started, and no later DSH restart or reload brings it back. An unknown result only says "the shutdown command has been sent; the result is unknown; it will not shut down again automatically" and does not tell you to retry. Only two cases are failures, reported as "the machine is still on; you may press the moon button again": the command clearly never started (none of the primary or fallback commands started), or a shutdown command ran and was refused by the system (a non-zero exit code; a refusal stops the chain and wins over "not started"). Failures are not retried automatically either. A dry run sends nothing; the controller spends its ticket and records `dry-run`.
- **The intent is valid only within the same system boot.** A saved ticket carries its format version and the system-boot session identity it was armed in. Within the same boot, after a normal DSH restart or hot reload, an unspent intent is restored and keeps waiting for every conversation to finish, then shuts down once. After a full reboot or power cycle, when the boot identity differs or cannot be read, the intent is cleared and not restored, leaving an expired trace. Linux/WSL uses the kernel boot id; Windows/macOS derives the boot time from the system uptime with a two-minute tolerance and also checks that the intent was armed no earlier than this boot (with a two-second margin). It is an estimate, not a precise identifier. At worst an intent from the same boot is judged expired and not restored; it never causes a second shutdown.
- **Legacy records without a version marker no longer fire automatically; bad values cannot cause a shutdown.** An armed record left by an older version carries no format version and is never re-armed: it is only cleared and an old-record reason is recorded (`legacy-version`). Records with an unrecognised version or invalid key fields never arm anything: they are either dropped outright or fail the restore check as unusable — the machine is never shut down on their account.
- **The record tells "submitted, result not confirmed" apart from final results and expiry.** Before the command is sent, `last-sleep.json` is first written as a `phase: "submitted"` stage record (`reason: "shutdown-submitted"`, `confirmed: false`, `verdict: null`) — submitted, result not confirmed; when the result arrives it is written as `phase: "final"` with `verdict`, `confirmed`, `exitCode`, `error`, `finishedAt`, under `shutdown-completed` / `shutdown-unknown` / `shutdown-failed` / `dry-run` / `cancelled`; a record not restored across boots, a legacy record or a bad value is written as `phase: "stale"` (`expired-host-session` / `host-session-unknown` / `legacy-version` / `unsupported-version` / `bad-value`, with the precise `cause`). A submitted record is never rewritten as completed. This record is only a witness: once the ticket has been consumed, failing to write it only logs a warning and does not change the safety conclusion that the ticket is spent.
- **Leftover temporary trace files of its own are cleaned up.** When the plugin activates, and before every new `last-sleep.json` record is written, it cleans only its own leftover temporary trace files at the top level of the state directory: plain files whose names match `last-sleep.json.tmp-` followed by exactly 12 lowercase hexadecimal digits. It does not recurse and never deletes directories, symbolic links, the official `last-sleep.json`, any `state.json.tmp-*`, or any other file. A cleanup that fails only logs a warning and does not affect the shutdown flow; when a trace write fails, its own just-created temporary file is removed on a best-effort basis.
- **Scope of verification:** automated tests and fault injection (isolated sandbox, fake spawners, killing the plugin process right after a fake command has started) were completed before the commit. After 1.2.7 was committed and loaded by the real Windows desktop host on 0.3.0-rc.5, a real machine was shut down once through the countdown shutdown at 23:48 on 2026-12-26: Windows event 1074 matches the plugin record (`phase:"final"`, `reason:"shutdown-completed"`, `confirmed:true`, `verdict:"executed"`, `exitCode:0`). It booted again at 07:15 on 2026-12-27; after DSH started at 07:21 the state read `sleep:null`, there was no second shutdown event, and boot recovery recorded zero failures.

### 同一版 1.2.7 的宿主兼容：当前 0.3 与 0.4.0-alpha.1 / 0.4.0-alpha.2

- **版本号不动，同一份 1.2.7 同时兼容 0.3 与 0.4.0-alpha 线。** `engines.dsh` 更新为 `>=0.2.2-rc.2 <0.4.0-0 || >=0.4.0-alpha.1 <=0.4.0-alpha.2`：当前 0.3 宿主线（这一轮回归的是 0.3.0-rc.5）与 0.4.0-alpha.1 / 0.4.0-alpha.2 共用这份 1.2.7；范围外的 0.4.0-alpha.3、0.4.0 正式版和 0.5 不在声明支持内。
- **0.4.0-alpha 的定时器服务键迁移（`timer` → `std:timer`）做了双向适配。** 0.3.x 与 0.4.0-alpha.1 的定时器服务注册名是 `timer`，0.4.0-alpha.2 改成 `std:timer`；cordis 的 `inject` 是硬依赖，继续声明任意一个键都会让另一版整棵插件不激活。1.2.7 不再把定时器键写进注入：上下文直接提供 `interval` / `timeout` 函数就沿用宿主的，新宿主不允许未注入访问时改用插件自管计时器（`unref`，归一个生命周期 effect，卸载或热重载时统一清理）。两代定时器键上插件都能激活，定时器也确实在跑（health 路由可答、页面心跳与 indexTaps 有计数）。
- **0.4.0-alpha 的工作区存储 v3（环境化）也兼容。** 0.3 的 v2 把目录写在 `tables.workspaces[*].path`；alpha 的 v3 行上只带 `defaultEnvironmentId`，目录在 `tables.environments[id].resources` 的第一个 `kind: "dir"` 资源。两种行都读（行上有非空 `path` 先用它，没有才按环境 ID 找目录），对象映射或数组的表结构都认，坏行跳过不连累其他行；所以重启恢复仍能读到旧/新存储登记的工作区主目录（包括没有活会话指向的 WSL/UNC 项目）。隔离 alpha.2 真实宿主写出的 v3 `workspace.json` 已被插件自己的读取函数读回其工作区目录；v2 形态由自动化用例覆盖。
- **0.4.0-alpha.2 的 npm 安装布局下，配置 schema 也重新解析到了。** 0.4.0-alpha.2 从 npm 安装时，`@deepseek-ai/schemastery` 在宿主包旁边的 `node_modules` 里，而不是桌面的 `app.asar` 内。1.2.7 现在从正在运行的宿主入口（位于 `node_modules/@deepseek-ai/dsh/` 下）推导可信候选：嵌套的或提升到兄弟目录的 `@deepseek-ai/schemastery`，入口按该包自己的 `exports` / `main` 读取；裸 `import` 路径与桌面 `app.asar` / `app.asar.unpacked` 旧路径都保留。真实隔离 web 的 health：0.4.0-alpha.2 为 `configSchema:true`、`schemastery:"npm-fallback"`；0.3.0-rc.5 仍为 `configSchema:true`、`schemastery:"asar-fallback"`；两版宿主日志里「Config schema is unavailable」警告命中数均为 0。
- **自动化读数（schema 解析修复后）：** 宿主兼容 + schema 解析专项 `tests 36 / pass 36 / fail 0`；睡眠执行器 + 睡眠测试 `tests 99 / pass 99 / fail 0`；既有 10 个睡眠/检查点/宽限测试文件 `tests 206 / pass 206 / fail 0`；全量 `tests 2197 / pass 2197 / fail 0`，退出码 0。自动化挂载把 `DSH_HOME` / `DSH_PROFILE_DIR` / `TEMP` 指向各自的草稿沙箱，跑完后生产 `profile-dir.json` 逐字节不变。
- **真实实例读数（只在 Windows 上隔离的托管 `dsh web` 上做只读 GET）：** 0.4.0-alpha.2 隔离 web 激活插件 1.2.7，`GET /__dsh_autorestart/health` → 200，含 `ok:true`、`version:"1.2.7"`、`phase:"idle"`、`pageHeartbeat:true`、`indexTaps:1`、`configSchema:true`、`schemastery:"npm-fallback"`；真实页面标题 `DeepSeek Harness`，可访问性树命中侧栏「收工关机：等所有会话收工后关机」按钮，欢迎卡渲染；同源 `GET /__dsh_autorestart/sleep` → 200，`phase:"idle"`、`armed:false`、`showSleepButton:true`、`gateOnSleep:true`、`countdownSeconds:20`。当前 0.3.0-rc.5 的隔离 web 同样激活，health → 200（`version:"1.2.7"`、`phase:"idle"`、`indexTaps:1`、`configSchema:true`、`schemastery:"asar-fallback"`），页面命中同一按钮并渲染欢迎卡，`/sleep` → 200。隔离 alpha.2 宿主真实写出的 v3 `workspace.json` 被读出其工作区主目录。全程无引擎/兼容拒绝、无定时器注入失败、无 schema 不可用警告。
- **未覆盖与限制：** 真实运行只在 Windows 上隔离的托管 `dsh web` 上做过（0.4.0-alpha.2 与当前 0.3.0-rc.5）；没有在真实机器上把桌面客户端升级到 0.4.0-alpha.2 验证；0.4.0-alpha.1 只有自动化兼容用例覆盖，没有单独起真实实例。隔离 profile 没有账号/API Key，宿主弹出「开始使用」登录框，账号菜单里的设置打不开：**设置区块的渲染在两版上都没有实测核对**，只核到侧栏「收工关机」按钮、欢迎卡、只读路由与 health。隔离 web 实例只做只读 GET：没点关机、没触发重启或热重载、没执行真实关机命令；**未触碰真实桌面生产数据。** 真机关机后重开验证是在 Windows 桌面宿主 0.3.0-rc.5 上经真实「收工关机」完成一次（见上），0.4.0-alpha.2 没有做真机关机验证。

### Host compatibility in the same 1.2.7: current 0.3 and 0.4.0-alpha.1 / 0.4.0-alpha.2

- **The version stays put; this one 1.2.7 build is compatible with both 0.3 and the 0.4.0-alpha line.** `engines.dsh` is now `>=0.2.2-rc.2 <0.4.0-0 || >=0.4.0-alpha.1 <=0.4.0-alpha.2`: the current 0.3 host line (regressed here on 0.3.0-rc.5) and 0.4.0-alpha.1 / 0.4.0-alpha.2 share this 1.2.7 build. 0.4.0-alpha.3, 0.4.0 final and 0.5 are outside the declared support range.
- **The 0.4.0-alpha timer service-key migration (`timer` → `std:timer`) is handled both ways.** On 0.3.x and 0.4.0-alpha.1 the timer service is registered as `timer`; on 0.4.0-alpha.2 it is `std:timer`. Cordis `inject` is a hard dependency: declaring either key leaves the whole plugin inactive on the other line. 1.2.7 injects no timer key at all: when the context offers `interval` / `timeout` as functions they are used directly; when a new host refuses un-injected access the plugin runs its own timers (`unref`, owned by one lifecycle effect and cleared together on unload or hot reload). The plugin activates on both timer-key generations, and its timers really run (health route answers, page heartbeat and indexTaps count).
- **Workspace storage v3 (environment-based) on 0.4.0-alpha is compatible too.** 0.3's v2 rows put the directory in `tables.workspaces[*].path`; alpha's v3 rows carry only `defaultEnvironmentId`, with the directory in the first `kind: "dir"` resource under `tables.environments[id].resources`. Both row shapes are read (a non-empty `path` wins; otherwise the environment id is resolved), object-map and array tables are both accepted, and a bad row is skipped without hiding the other rows. Recovery after a restart therefore still finds the workspace directories registered by the old and the new storage shape (including a WSL/UNC project no live conversation points at). The real v3 `workspace.json` written by the isolated alpha.2 host was read back to its workspace directory by the plugin's own reader; the v2 shape is covered by automated tests.
- **Config schema is resolved again on the 0.4.0-alpha.2 npm layout.** An npm install of 0.4.0-alpha.2 puts `@deepseek-ai/schemastery` beside the host package in `node_modules` rather than inside a desktop `app.asar`. 1.2.7 now derives a trusted candidate from the running host entry under `node_modules/@deepseek-ai/dsh/` — the nested or sibling `@deepseek-ai/schemastery`, with its entry read from that package's own `exports` / `main` — while keeping the bare-import path and the desktop `app.asar` / `app.asar.unpacked` paths. Real isolated web health: 0.4.0-alpha.2 reports `configSchema:true`, `schemastery:"npm-fallback"`; 0.3.0-rc.5 still reports `configSchema:true`, `schemastery:"asar-fallback"`; neither host log contains a "Config schema is unavailable" warning.
- **Automated readings (after the schema-resolution fix):** host compatibility + schema-resolution suites `tests 36 / pass 36 / fail 0`; sleep executor + sleep tests `tests 99 / pass 99 / fail 0`; ten existing sleep/checkpoint/grace test files `tests 206 / pass 206 / fail 0`; full suite `tests 2197 / pass 2197 / fail 0`, exit code 0. Automated mounts point `DSH_HOME`, `DSH_PROFILE_DIR` and `TEMP` at their own scratch sandbox; after the run the production `profile-dir.json` is byte-for-byte unchanged.
- **Real-instance readings (isolated hosted `dsh web` instances on Windows, read-only GETs only):** the isolated 0.4.0-alpha.2 web instance activated plugin 1.2.7; `GET /__dsh_autorestart/health` → 200 with `ok:true`, `version:"1.2.7"`, `phase:"idle"`, `pageHeartbeat:true`, `indexTaps:1`, `configSchema:true`, `schemastery:"npm-fallback"`; the real page title is `DeepSeek Harness`, its accessibility tree contains the sidebar 「收工关机：等所有会话收工后关机」 button and the welcome card rendered; same-origin `GET /__dsh_autorestart/sleep` → 200 with `phase:"idle"`, `armed:false`, `showSleepButton:true`, `gateOnSleep:true`, `countdownSeconds:20`. The current 0.3.0-rc.5 isolated web instance activated too: health → 200 (`version:"1.2.7"`, `phase:"idle"`, `indexTaps:1`, `configSchema:true`, `schemastery:"asar-fallback"`), the page hits the same button and renders the welcome card, `/sleep` → 200. The real v3 `workspace.json` written by the isolated alpha.2 host was read back to its workspace directory. No engine/compatibility refusal, no timer-injection failure and no schema-unavailable warning occurred.
- **Not covered / limits:** real runs happened only on isolated hosted `dsh web` instances on Windows (0.4.0-alpha.2 and current 0.3.0-rc.5); the desktop client was not upgraded to 0.4.0-alpha.2 on a real machine here, and 0.4.0-alpha.1 has automated compatibility coverage only with no separate live instance. The isolated profiles had no account/API key, so the host showed its "get started" sign-in dialog and Settings in the account menu could not be opened: **the settings section's rendering was not checked on either line** — only the sidebar 「收工关机」 button, the welcome card, the read-only routes and health were checked. The isolated web instances used read-only GETs only: no shutdown was clicked, no restart or hot reload was triggered, no real shutdown command was run; **no real desktop production data was touched.** The real-machine shutdown-then-reboot check was done once on the Windows desktop host 0.3.0-rc.5 through the actual countdown shutdown (see above); 0.4.0-alpha.2 was not checked with a real power-off.

## 1.2.6 — 2026-12-17

### 恢复归属、扫描范围与稳定性修复

- **谁停的谁归还。** 重启后只归还这次重启自己拿走的东西：因本次重启被缴械、且变安静紧跟着插件自己暂停其队长团队的目标，以及插件自己暂停的团队。用户手动暂停或叫停的目标与团队（含已停用、暂存中的）一律保持原样。
- **扫描范围覆盖所有工作区。** 插件记得有过团队的工作区，也会读桌面客户端登记的工作区——指向 WSL 的（UNC）项目即使没有活会话指向它也能被扫到；不可读的工作区安静跳过并列入名单。
- **每个候选都留痕，发起者不再丢。** `last-recovery.json` 增加 `results[]`：每个候选一行（已活、续跑、重新武装目标、未处理、抛错等），会话记录被重建后仍在，恢复中途抛错时也照写已处理部分；发起重启的会话名单不再被清空；每行的时间是动作发生的时刻，而不是公告时刻。
- **归属判定有证据、有边界。** 暂停发生时给队长目标拍快照（版本号）；带快照的记录按版本号判断用户是否又动过，`updatedAt` 漂移不算；没有快照的旧记录一律 15 分钟上界（不因宿主确认过而放宽），完全没有时间戳的不认领。恢复前重新核对本次启动的暂停账本，过期或越界就拒绝并记清原因（`pause-claim-expired`）。用户自己暂停的目标永远不恢复。
- **团队侧只认宿主确认停成的暂停。** 没有回执的尝试（`pausing` / `stale-pausing`）只作为目标侧的线索，不再被当成「我们停过」而绕过用户自己暂停的团队；最近一次已确认的暂停保留为历史，后来的失败尝试不覆盖它。被我们暂停的团队靠正路回来：目标被归还 → 队长进入被打断名单 → 团队被选中恢复。
- **被我们自己的暂停停下的目标会被真正恢复。** 采纳环节的归属结论带证据传递；恢复流程不再把它当成「用户停的」，而是经宿主 `goals.resume` 恢复暂停的目标并记 `resume-paused-by-us-goal`，成功后清 pending、关闭缴械记录；宿主拒绝时记 `goal-rearm-failed` 并保留重试资格。
- **新启动先等启动恢复跑完，空闲闸不抢跑。** 新进程激活时不再拉起上一次留下的重启请求轮询；恢复流程从第一步起（计划还在计算）就挡住 tick，恢复期间不缴械、不暂停团队；恢复结束后空闲闸才重新决策。排队但从未执行、仍然新鲜的请求由启动恢复接管并继续执行；热重载仍激活即起轮询。
- **恢复团队最多等 30 秒，超时不再误记成失败。** 恢复团队的请求单独申请 30 秒预算；超时或被中止后绝不重发，改为核对团队文件里宿主真正写下的「这次恢复落地」证据：状态回到运行中、版本号严格大于尝试前、恢复请求号是新的。时间戳不再作为证据（仅被刷新过会被误判成功）；等满仍无法确认才记失败。
- **已确认的暂停不会再被显示回「暂停中」。** 同一轮里后续轮询的 `pausing` 记录不再覆盖已确认的状态与时刻；新一轮可以正常重新记录，不挡下一轮。
- **恢复记录有界、计数有意义。** 恢复账本最多保留 200 条、超过 7 天丢弃；记录带启动标识，只有本次启动的恢复才保护会话条目不被清理。连续三次被宿主以「找不到该会话」拒绝的会话才被丢弃；任何一次成功恢复都会把计数清零（是连续三次，不是一辈子三次）。
- **顺带修掉的老毛病。** 旧状态文件里多段恢复记录读不回来（缺括号导致只有带某字段的旧文件才执行）；启动记录的字段每次被当未知项丢掉并误报「需要 checkpoint 修复」；跳过原因的重复行合并为一条且不丢不同原因；子代理会话的「被打断」残留标记会被清理；「续跑消息已发出但目标查询失败」现在计入已恢复。
- **`ourPauseIntents` 每行带 `confirmed` 布尔。** 它表示这一笔是否真的确认过暂停；与顶层状态（可能是之后的 `failed/stale-pausing`）分开看，调用方不再拿状态误读。

### Recovery ownership, scan scope and stability

- **Whoever stopped it gives it back.** After a restart the plugin returns only what the restart itself took: a goal disarmed for it whose quiet came right after the plugin paused its captain's team, and a team the plugin paused itself. Goals and teams the user paused or halted by hand (including halted and staged ones) stay exactly as the user left them.
- **Every workspace is scanned.** The plugin remembers workspaces that ever held a team and also reads the workspaces registered by the desktop client — so a WSL (UNC) project is scanned even when no live conversation points at it. Unreadable roots are skipped quietly and listed.
- **Every candidate leaves a trace, and requesters are no longer lost.** `last-recovery.json` gains `results[]`: one line per candidate (already live, continuation queued, goal re-armed, not attempted, threw, ...), kept even after a conversation's entry is rebuilt and written even when the pass fails half-way. The requester list is no longer wiped. Each line's time is the moment its action happened, not the time of the announcement.
- **Ownership is decided on evidence and with bounds.** When a pause happens, the captain's goal is snapshotted (revision). Records with a snapshot use the revision to tell whether the user touched the goal again; a mere `updatedAt` drift does not count. Old records without a snapshot share one 15-minute bound (not widened for confirmed ones); a record with no timestamp at all is not claimed. Right before resuming, the pass re-checks this boot's pause ledger and refuses stale or out-of-scope evidence with a readable reason (`pause-claim-expired`). A goal the user paused is never resumed.
- **The team side only counts pauses the host confirmed.** Unconfirmed attempts (`pausing` / `stale-pausing`) remain clues for the goal side only and no longer bypass a team the user paused. The most recent confirmed pause is kept as history and is not overwritten by later failed attempts. A team paused by us comes back through the regular path: its goal is given back, the captain enters the interrupted list, and the team is selected for resume.
- **A goal paused by our own pause is really resumed.** The adoption verdict carries evidence forward; the recovery pass no longer treats such a goal as "stopped by the user" and resumes the paused goal through the host's `goals.resume`, recording `resume-paused-by-us-goal`; on success the pending flag is cleared and the disarm record closed. When the host refuses, the pass records `goal-rearm-failed` and keeps the retry.
- **A new boot lets the boot recovery finish; the idle gate does not race ahead.** A new process no longer starts polling the restart request an earlier boot left behind; from the very first step of the recovery pass (while the plan is still being computed) a tick is held off — it does not disarm goals or pause teams — and the idle gate decides again only after the pass settles. A request queued but never executed and still fresh is taken over and carried on by the boot recovery; a hot reload still re-arms polling at activation.
- **Resuming a team waits up to 30 seconds, and a timeout is not reported as failure.** The resume call asks for its own 30-second budget; after a timeout or abort it is never re-sent. Instead the pass checks what the host itself wrote to the team file to prove this resume landed: status back to running, revision strictly greater than before the attempt, and a new resume request id. Timestamps are no longer evidence (a mere refresh could make it a false success); only still-unconfirmed after the full wait is reported as failed.
- **A confirmed pause is not shown as pausing again.** A later poll's `pausing` stamp in the same round no longer overwrites the confirmed state and time; a new round can still record freshly and is never blocked by the previous one.
- **Bounded recovery history, meaningful counters.** The recovery ledger keeps at most 200 records and drops anything older than 7 days; records carry a boot id and only this boot's recovery protects a conversation's entry from housekeeping. A session is dropped only after three consecutive "not found" refusals from the host, and any successful recovery resets that count (three in a row, not three in a lifetime).
- **Older bugs fixed along the way.** Several blocks of recovery records in older state files could not be read back (a missing brace made them run only for files carrying a certain field); boot-record fields were dropped as unknown on every boot with a false "checkpoint needs repair" warning; duplicate skip-reason lines are merged into one without losing different reasons; stale "interrupted" marks on subagent sessions are cleared; and "the continuation message went out but the goal lookup failed" now counts as recovered.
- **Every `ourPauseIntents` row carries a `confirmed` boolean.** It says whether that pause was really confirmed, separate from the top-level status (which may since say `failed/stale-pausing`), so callers no longer misread the state.

## 1.2.5 — 2026-12-13

### 一、子代理发起的重启，现在算在它所属的那条会话头上

以前：一个子代理（队员、子助手）请求重启，插件把**它自己**写进「重启后会被唤醒」的名单。重启之后，要么去唤醒一个**已经干完活**的子代理，要么永远唤不醒（宿主的会话控制器不接受子代理名下的恢复），而真正该继续的主会话反而被当成旁观者、放着不管。

现在：重启的参与者**只能是根会话**。子代理请求重启，登记的是它所属的那条主会话；重启之后由主会话决定要不要再派一次活。这也正是宿主自己的口径：**子代理的会话从不被标记恢复，因为它的父会话决定要不要重新委派**。

顺带：历史上混进名单的子代理条目，在下次启动时被**自动剔出**，并记一行日志（剔掉了几个、清掉了多少条遗留），不再无限重试。

### 二、登记过的才会被唤醒，「等」不再等于「会被唤醒」

以前：某个会话看到队列里已经有一次重启，工具会回答「你的改动搭着这次重启一起生效，重启之后接着说」——**但它并没有真的登记**。重启之后那个会话不会被唤醒，用户得自己回来补一句「我刚才那个改动看下」。

现在：一个重启周期只有**一份名单**，**登记者 = 会被唤醒者**。已有重启在排队时调用「应用」，会**真的加入**这一轮（登记 + 标记重启后继续）；加不进去（身份不明）就如实说「这次重启不是为你排的，本会话不会自动继续」。如果**根本没有可加入的重启**（已被取消或已经结束），这次调用**直接判失败**并明说「重启没有排上队，这次改动还没有生效」——不把失败说成成功。

状态里每个会话都带 **`youWillBeResumed`**（这次重启会不会唤醒它）和 **`resumeHint`**（不会时下一步怎么办），一眼看出自己会不会醒。

### 三、别人排的重启，不再把你的重载判成失败

以前：A 会话排了一次重启，B 会话这时做重载——即使 B 的插件**真的被换掉了**，B 拿到的结论也是「失败 / 什么都没生效」。原因是宿主报告的那些「换不掉」的模块是 A 那次升级留下的，被算到了 B 头上。

现在：一次调用的结论只说**这次调用做了什么**；整台机器还欠什么，单独记在「待处理」账上。别人的待办会作为一句附注出现（并标明「跟这次调用无关」），**不再改你的结论**。加入别人的重启周期也**不会**改掉那一轮的身份（发起者、时间、编号都不动）。

### 四、连续两次「应用」不再有一次被扔掉；每次重载都留账

以前：上一次重载还没结束时再点一次，第二次直接回「上一次还没结束，这一轮没开始」——**请求被扔掉**，用户只能再点一次。

现在：重载走**一个队列**，第二次**排队**，等前一轮结束后自己跑，不丢请求。

并且**每次尝试都落一条账**：什么时候、什么结果、换掉了哪些插件、为什么没换掉。账本带「哪个实例写的」标记，读到的如果是上一代实例写的记录，会被明确标成**陈旧**——G 盘那份文档里「诊断写着已注册、实际 404」的误导，就是因为分不清旧代次的快照。

### 五、重启之后，别的插件也能跟着恢复——而且不必认识这个插件

以前：主机重启之后，**只有**这个插件知道发生了什么。别的插件（带自己状态的那种：记忆、任务板、客户端缓存）要么自己猜「宿主是不是重启过」，要么就永远不知道该把自己理一遍。

现在：恢复阶段结束后，插件**广播一次** `continuum/recovered`（带本次启动的编号、代次、被打断的会话、真正回来的会话）。**哪怕一个会话都没有，广播也照发**——「恢复阶段结束了」本身就是一件值得说的事，等它的人不该永远等下去。

另外提供一个**可选服务** `continuumRecovery`：别的插件可以 `registerParticipant({name, order, recover})` 登记自己，宿主恢复完就按 `order` 叫它。**参与者抛错只是一条警告**：会话已经恢复了，参与者自己恢复不了不改变这件事；失败会被记进 `last-recovery.json`。

开关 `recoveryParticipants.enabled`（默认关）**只决定「叫不叫参与者」**——服务和广播都不受它影响，免得「装了却没登记上」。

**重启后的续跑消息会提示先恢复团队**：装了第三方插件 `@nanmicoder/dsh-agent-teams` 时，续跑消息多一段「团队可能已暂停，先调 `agent_teams_resume` 恢复再派活；用户手动停掉的不要恢复；恢复失败要写进回复」；没装时消息与原来逐字一致。

**重启之后第三方插件 `@nanmicoder/dsh-agent-teams` 的团队会自动恢复**：默认只恢复**被这次重启打断**的那些（`agentTeamsResume: 'interrupted-only'`），只走 AgentTeams 自己的入口（它的 `agent_teams_resume` 工具，其次它的 HTTP 路由），**绝不改写 `team.json`**；用户手动叫停的（halted）和还没批准的计划（staged）不碰。

### 六、重启的闸门可以点了，工具说明把「join」和「会被唤醒」讲清楚

（第 6 步：界面与文案。重启周期机制改造的其余步骤另立条目。）

**闸门可点**：待重启药丸的面板里，占用重启的会话**一条一个可点条目**（`data-session-id` 标着它打开的会话），点一下就跳到那个会话——用的是宿主自己的 `uiWorkspace.openSession`。条目的名字取**会话标题服务给的权威标题**，不取子代理自报的名字；**一个子代理不是一次对话**：它归到创建它的那个会话名下，点击打开的也是那个父会话。

**文案说清楚三件事**（工具说明每一轮都会重发，所以这两句不能被改短）：

- `continuum_apply`：**队列里已经有重启时，调用本工具会 join**——把调用方登记进这一轮重启，重启之后它会被唤醒来检查结果。
- **只读状态不会 join**：`continuum_status` 只是读，等 ≠ 会被唤醒。
- `continuum_status`：每个会话带 **`youWillBeResumed`**（这次重启会不会唤醒它）和 `resumeHint`（不会时下一步怎么办）。

面板同时补一句**「重启后本会话会自动继续进度」**：药丸只对**这一轮的登记会话**显示，而这一轮的名单就是会被唤醒的名单（登记者 = 会被唤醒者），所以它在面板里说得准。

### 七、重启之后，什么会被带回来：被这次打断的团队，和开着但被收起的目标

以前：第三方插件 `@nanmicoder/dsh-agent-teams` 的团队要不要被恢复，看的是它**存下来的状态**。真机上那个值恒是「运行中」——因为「暂停」是运行时算出来的，从来不会写回存储文件。结果是这个功能**在现场永远不触发**：被打断的团队停在暂停状态，用户得自己回来点一下。

现在：不再看那个存下来的状态，改问两件靠得住的事——**这个团队还有没有没干完的活**，以及**它的记录是不是早于这次启动**。于是每个被跳过的团队都会写明理由：「活已经干完了」（`settled`）、「不是这次打断的」（`not-interrupted`）；用户手动叫停的（`halted`）和还没批准的计划（`staged`）照旧不碰。恢复记录里逐个列出团队被跳过的理由。

另外：**开着但被暂时收起的目标，会在重启后被重新武装**——不是把它关掉，是还回队列继续跑。这一条在真机上有样本：桌面端 40 条会话的恢复记录写着「目标又被武装起来了」，最新一条正好落在 2026-12-14 08:19:10 那次真机重启的恢复时刻。

### 八、被宿主先救回来的会话，也会留下记录

以前：请求重启的那条会话，如果宿主比恢复流程**快**——它先把这会话叫醒了——恢复流程再去看时，它已经不在「待恢复」的名单里，于是被记成「什么都没恢复」。用户手里明明握着续跑消息，记录却说什么都没发生。

现在：属于这次重启的会话，恢复流程**必须给个说法**。宿主已经把它救活了，就记「已经活着」并**算进**「真正回来的会话」名单；确实找不到了，就记一条看得懂的失败。只有与这次重启无关的会话，才轮到「与这次无关」。

### 九、重启时先暂停 `@nanmicoder/dsh-agent-teams` 的团队，回来再恢复；调度命令慢时不再误报「已撤销」

装了第三方插件 `@nanmicoder/dsh-agent-teams` 时，它的调度器会一直派活，重启只能干等。现在重启排队后，**真正挡住重启的团队会被先软暂停**（不取消任务、不丢成员的对话），它当前这一轮跑完就停；重启回来再按「本轮被我们暂停过」的记录自动恢复。还没批准的计划、用户手动停掉的团队永远不碰；同一轮只暂停一次，暂停的请求先落盘，重启执行前等它落地（最多 3 秒）。

修复：以前只要有一个没有目标的会话在跑，带目标的挡路会话就永远不被缴械，重启能卡一小时——现在按「谁在挡路」缴械。调度命令慢时也不再立刻写「已撤销」：先进 90 秒确认窗口，晚到的重启帮手成功了就记为「成功」，过了窗口还没起来才撤销并归还目标。

---

**A restart requested by a subagent now belongs to the conversation it was delegated from.** A subagent used to register *itself* as a participant, so the restart either woke a subagent whose work was already finished or could not restore anything at all (the host refuses to restore a session owned by subagent routing), while the conversation that should have continued was left quiet as a bystander. Participants are root conversations only now: a subagent's request is registered on the conversation that owns it, and the parent decides after the restart whether to delegate again — the host's own rule, since a subagent session is never marked for resumption. Entries left behind by earlier builds are dropped on the next start, with one log line reporting how many were dropped and cleared.

**Only registered sessions are woken; waiting is no longer the same as being woken.** A session that saw a queued restart used to be told "your change rides along with it, continue after the restart" without being registered at all — so it was never woken and the user had to come back and ask again. One cycle has one list now, and registered = woken: calling apply while a restart is queued really joins that cycle, and a request whose identity cannot be established is told the truth ("this restart is not yours; this session will not continue automatically"). A call that finds **no cycle to join** (the restart was cancelled or already finished) is reported as a **failure** — "nothing was queued, the change is not applied" — never as a success. The state carries `youWillBeResumed` and `resumeHint` for every session.

**Someone else's queued restart no longer turns your reload into a failure.** When session A had a restart queued, session B's reload was reported as `failed` / `nothing` even when B's plugin really was swapped, because the modules the host could not swap had been left behind by A. A call's verdict now says only what THAT call did; what the machine still owes is kept in a separate ledger, mentioned as one sentence that says it is unrelated to this call. Joining another cycle does not change that cycle's identity either.

**A second "apply" is no longer dropped, and every reload leaves a record.** A second call made while a reload was running used to be answered "the previous reload has not finished, this round did not start" — the request was thrown away. Reloads go through one queue now: the second call waits its turn and runs when the one in front of it is done. Every attempt also writes a record — when, what happened, which plugins were swapped, why something was not — tagged with the instance that wrote it, so a record written by an earlier generation is reported as stale instead of being read as the current truth.

**The continuation message now tells the model to resume its teams first**: when the third-party `@nanmicoder/dsh-agent-teams` plugin is installed, the message adds "a team may be paused — call `agent_teams_resume` before dispatching; never resume one the user halted; report a failed resume instead of pretending"; without AgentTeams the message is byte-for-byte unchanged.

**Teams of the third-party `@nanmicoder/dsh-agent-teams` plugin come back automatically after a restart now**: by default only the teams **this restart interrupted** (`agentTeamsResume: 'interrupted-only'`), always through AgentTeams' own entry points (its `agent_teams_resume` tool, then its HTTP route) and **never by rewriting `team.json`**; a team the user halted and a plan that was never approved are left alone.

The gate is clickable now, and the tool descriptions say what "join" and "being woken up" mean.

**Other plugins can recover with the host now — without knowing this plugin.** After the recovery phase the plugin broadcasts `continuum/recovered` once, carrying the boot id, the generation, the sessions that were interrupted and the ones that really came back. The broadcast happens **even when there was nothing to recover**: "the phase is over" is a fact worth saying, and a listener that waits for it must not wait for ever. An optional service, `continuumRecovery`, lets a plugin register itself (`registerParticipant({name, order, recover})`); the participants are called in `order` after the broadcast. **A participant that throws is a warning** — the sessions are already back, and a participant that cannot restore its own state does not unmake that; the failure is recorded in `last-recovery.json`. The switch `recoveryParticipants.enabled` (off by default) says **whether the participants are called** and nothing else: the service and the broadcast happen either way, so a plugin that is installed can be ready before anybody turns it on.

**The gate is clickable.** The panel of the pending-restart capsule lists every conversation that holds the restart as an item of its own — it carries the session it opens (`data-session-id`) and one click goes there, through the host's own `uiWorkspace.openSession`. The name of an item is the **authoritative title from the session title service**, never a name a subagent reports about itself. **A delegated child is not a conversation of its own**: it belongs to the session that created it, and the click opens that parent.

**The descriptions say the three things that were being mixed up.** A tool description is re-sent on every turn, so the sentences stay put:

- `continuum_apply`: **when a restart is already queued, calling it JOINS that restart** — the caller is registered as one of the sessions it will wake, and it is woken up after the restart to check the result.
- **Reading the state does not join**: `continuum_status` only reads, and waiting for a restart is not the same as being woken by it.
- `continuum_status`: every session carries **`youWillBeResumed`** (will the pending restart wake it?) and `resumeHint` (what to do when it will not).

The panel also says **"This session resumes its progress automatically after the restart"**: the capsule only shows for a session that is REGISTERED in the pending cycle, and that list is the list of the sessions it wakes (a registrant IS a session that gets woken), so the line is true.

**What comes back after a restart: the `@nanmicoder/dsh-agent-teams` teams this restart interrupted, and the goals that were parked.** Which teams get resumed used to be decided by their **stored status** — and on a real machine that value is always "running", because "paused" is worked out at runtime and never written back to the file. The feature therefore **never fired in the field**: an interrupted team stayed paused and the user had to resume it by hand. It now asks two questions that hold up: **does the team still have unfinished work**, and **is its record older than this boot**. Every team it leaves alone says why — "the work is finished" (`settled`), "this restart did not interrupt it" (`not-interrupted`) — while a team the user halted (`halted`) and a plan that was never approved (`staged`) are still left alone, and the recovery record lists the reason for each team.

**A goal that was parked comes back too**: it is **re-armed** after the restart — not closed, handed back to the queue so it keeps running. That one has a real-machine sample: 40 conversations on the desktop carry a recovery record saying the goal was armed again, and the newest one lands exactly on the recovery moment of the real restart at 2026-12-14 08:19:10.

**When the third-party `@nanmicoder/dsh-agent-teams` plugin is installed, a restart first softly pauses the teams that hold it up and brings them back afterwards.** Its scheduler keeps dispatching, so the restart would otherwise wait for ever: the blocking teams are paused without cancelling tasks or losing member conversations, their current round finishes and the host goes quiet, and after the restart they are resumed through the plugin's own entry points (its `agent_teams_resume` tool, or its HTTP route authenticated with the host's login cookie) — never by rewriting `team.json`. A plan that was never approved and a team the user halted are never touched, and one cycle pauses a team at most once; the pause request is written to disk first and waited for (at most 3 seconds) before the restart runs. Fixed too: a restart no longer deadlocks behind a running goal (the blockers are disarmed, whatever goal-less conversations are doing), and a slow scheduling command no longer reports "cancelled" when the late helper still brings the host back — there is a 90-second confirm window, and the request becomes "succeeded" when the new instance comes up.

**A session the host revived first now leaves a record too.** When the host was quicker than the recovery pass — it woke the requesting conversation first — the pass used to find it no longer pending and record "nothing was recovered", even though the user was holding the continuation message. The sessions this restart is about now always get an answer: if the host had already revived the session, that is recorded and **counted among the sessions that really came back**; if it is nowhere to be found, a readable failure is recorded; only a session that had nothing to do with this restart falls through to "not related".

## 1.2.4 — 2026-12-12

### 一、根会话的判定不再调用已经没了的 `ctx.agents.roots()`

DSH **v0.2.1-rc.3** 移除了 `ctx.agents.roots()`。插件拿它判定「这是不是根会话」——**这个调用每次都抛错**，判定落空，于是**所有 agent 都被当成了根会话**。

现在改成读 Session header 的 `origin`：**`origin !== 'subagent'` 就是根会话**。

### 二、路由的鉴权按宿主能力分两条路

两代宿主在「谁来放行」这件事上不一样：

- **DSH v0.2.2-rc.2（托管 `dsh web`）仍然带着** `ctx.connection.requestRejection`——但它的 webserver **不认路由上的 `auth` 字段**，所以插件必须自己问宿主「你是谁」。
- **DSH v0.3.0-rc.1（桌面端）已经没有**这个接口了：它自己读 `auth`，在 handler 之前完成鉴权。

插件按「这台宿主有没有连接服务」分两条路：

- **新宿主**（没有连接服务）：`required` 路由**恒放行**（宿主已经鉴权完），`anonymous` 路由**只放行本机**。
- **旧宿主**（有连接服务）：**本机放行，或者宿主认可就放行**——与 1.2.3 同一条规则，`required` 和 `anonymous` 都是这一条。其中 `POST /sleep` 标了 `strictAdmission`：**必须宿主认可**，本机也不例外——「来自 127.0.0.1」证明不了什么，本机任何进程都够得着回环地址。**这道严格门只管 `POST`**：`GET /sleep` 只是读状态，1.2.3 是在问准入之前就回答的，客户端靠它轮询「待关机」状态，本机进程没有 cookie、老宿主会拒绝它——所以它沿用 1.2.3 的口径。

路由仍然**显式声明 `auth`**（新宿主读它）：

- 被本机进程轮询的**只读**路由 → `anonymous`
- **变更类**路由 → `required`

在新宿主上，**远程已认证的浏览器不再被 403**（此前这些路由没有显式声明 `auth`，而那条探测又已经失效）。

**7 条只读路由的内层检查与这道准入同口径**（2026-12-13）：每条 `anonymous` 路由在自己的 handler 里还会再问一次同一个问题（`routeAllowed(ctx, req, 'anonymous')`），所以两处永远不会给出不同的答案。老宿主上一个**已登录的远程浏览器**读得到 `/health`、`/announcements`、`/plugin-inventory` 这些路由——托管端界面靠它们。

### 三、签名 URL 两条路都留着

`ctx.connection.authenticatedUrl` 在 **DSH v0.3.0-rc.1**（桌面端）**没有了**，在 **DSH v0.2.2-rc.2**（托管 `dsh web`）**还有**。

所以两条路都留着：**宿主自己签**（旧宿主，`connection.authenticatedUrl`）→ 写进实例记录；**订阅宿主的 `webserver/entry-url` 事件**（新宿主，Token provider 的签名 URL）→ 写进实例记录。**两个都没有就写 plain origin**，宿主签名时抛异常也**退回 plain origin**，不崩。

### 四、清单第一次有版本闸

此前 `package.json` 既没有 `engines.dsh` 也没有 `peerDependencies`，等于**任何 DSH 版本都放行**——插件装到哪个版本上都会被当成可加载。

现在写上：

```json
"engines": { "dsh": ">=0.2.2-rc.2 <0.4.0-0" }
```

下界不是随便定的：**0.2.2-rc.2 是插件仍然要支持的那一版托管 `dsh web`**——它带着 `requestRejection` / `authenticatedUrl`，但它的 webserver 不认路由的 `auth` 字段，所以插件要按宿主能力分两条路；**从 0.3.0-rc.1 起桌面端不再有这两个接口**。下界挡住比它更老的宿主（语义不同），上界挡住未来的 `0.4.0`。**这个范围的两端都真机跑过**：桌面端 `0.3.0-rc.1`、托管 `dsh web` `0.2.2-rc.2`。

同时**删掉 `dsh.compatibility.dshReleases` 整块**：全安装搜索 `dshReleases` 是 **0 命中**——宿主和 dshmarket 都不读它。留着它等于同一个版本闸有两处说法，其中一处还写着过期的 `0.2.1-rc.2`。现在**版本闸只有 `engines.dsh` 一处**。

---

This release makes the plugin use the APIs the running host actually has, and gives the manifest a version gate for the first time.

1. **The root session is no longer detected through an API the host removed.** DSH **v0.2.1-rc.3** removed `ctx.agents.roots()`, and the plugin called it to decide "is this the root session" — **the call threw every time**, so the decision never produced an answer and **every agent was treated as a root session**. The plugin now reads the Session header instead: **`origin !== 'subagent'` means root session**.

2. **The route authentication follows what the running host can do.** The two host generations differ in who admits a request: **DSH 0.2.2-rc.2** (the hosted `dsh web`) **still has** `ctx.connection.requestRejection`, but its web server **IGNORES** the `auth` field of a route — so the plugin has to ask the host who is talking. **DSH 0.3.0-rc.1** (the desktop app) **no longer has** that API: it reads `auth` itself and authenticates the caller before the handler runs. The plugin therefore asks one question — "does this host have a connection service?" — and answers it two ways: on the new host a `required` route is always served (the host authenticated it) and an `anonymous` route is served from this machine only; on the old host the rule of 1.2.3 holds — the loopback, or a request the host's connection service admits — with one exception: `POST /sleep` is marked `strictAdmission`, so the **host must admit it even for a local caller** ("it came from 127.0.0.1" proves nothing: every process on this machine can reach the loopback address). **The strict gate covers the `POST` only**: `GET /sleep` only reads the state, and 1.2.3 answered it before the admission question was asked at all — the client polls it for the pending-shutdown state, and that poll has to keep working when the host refuses a caller without credentials. The routes still **declare `auth` explicitly** for the host that reads it: the **read-only** routes polled by a local process stay `anonymous`, the **mutating** routes use `required`. On the new host, **a remote, already authenticated browser is no longer refused with 403**.

**The inner check of the seven read-only routes asks the SAME question** (2026-12-13): every `anonymous` route asks `routeAllowed(ctx, req, 'anonymous')` again inside its handler, so the two gates can never disagree about who may pass. A signed-in **remote** browser therefore still reads `/health`, `/announcements` and `/plugin-inventory` on the old host — the hosted interface needs them.

3. **The signed URL has two paths, one per host generation.** `ctx.connection.authenticatedUrl` is **gone in DSH 0.3.0-rc.1** (the desktop app) and **still there in DSH 0.2.2-rc.2** (the hosted `dsh web`), so both paths are kept: the host signs it itself (old host) and the plugin **subscribes to the host's `webserver/entry-url` event** (new host, the Token provider's signed URL), and **both write it into the instance record**. A host that can do neither keeps the plain origin, and a host that throws while signing falls back to the plain origin instead of crashing.

4. **The manifest has a version gate for the first time.** `package.json` had neither `engines.dsh` nor `peerDependencies`, which meant **every DSH version was let in** — the plugin was treated as loadable on whatever host it was installed on. It now declares `"engines": { "dsh": ">=0.2.2-rc.2 <0.4.0-0" }`. The lower bound is not arbitrary: **0.2.2-rc.2 is the hosted `dsh web` the plugin still has to work on** — it carries `requestRejection` / `authenticatedUrl`, but its web server ignores the `auth` field of a route, so the plugin needs both paths; **from 0.3.0-rc.1 the desktop host no longer has those two APIs**. The lower bound keeps an older host (a different meaning) out, the upper bound keeps a future `0.4.0` out. **Both ends were run for real**: the desktop app on `0.3.0-rc.1` and a hosted `dsh web` on `0.2.2-rc.2`. The whole `dsh.compatibility.dshReleases` block is **deleted**: a search over the whole installation returns **0 hits** for `dshReleases` — neither the host nor dshmarket reads it. Keeping it would mean two statements of the same version gate, one of them stale (`0.2.1-rc.2`). The version gate now lives in **one** place: `engines.dsh`.

## 1.2.3 — 2026-12-09

### 只修一条跨平台测试（功能无变化）

窗口记忆的「接线」用例把「为什么没启用」写死成了 Windows 上的那个值。Linux 上平台判断先返回，答案本来就不一样，于是这条用例在 Linux 跑必失败——1.2.2 的 npm 发布流水就是被它卡红的。

现在用例接受「平台对应的原因」，Windows 与 Linux 都全绿；插件在两种平台上的实际行为一个字节都没改。

---

Only one cross-platform test was fixed; the behaviour is unchanged.

The wiring test for the window memory had the "why it is off" reason written down as the Windows value. On Linux the platform check answers first, so the answer is legitimately different and the test could only fail there - that is what turned the npm publish run of 1.2.2 red. The test now accepts the reason that belongs to the platform, and both Linux and Windows pass; nothing in what the plugin actually does has changed.

## 1.2.2 — 2026-12-09

### 一、并入「记住上次窗口大小」（Windows 桌面客户端独有）

桌面客户端每次都按写死的 1280x820 打开主窗口，从不把你选好的尺寸写回去。这个能力从 `dsh-window-state` 并进本插件：**窗口位置、尺寸、最大化状态**在下次启动时照旧回来。

**窗口立即恢复，不再延迟**：以前要等插件自身启动完成才恢复，现在模块加载的那一刻就一次性恢复；之后 `apply` 起的常驻 helper 凭标记只做观察和保存，不会把你后来手动调整的尺寸再改回去。

- **默认开启、零配置**：没有新增任何配置项，也没有开关能把它关掉。
- **只有 Windows 桌面客户端有**：判定要同时满足两件事——平台是 Windows，且宿主是桌面壳拉起来的那个（IPC 通道 `process.send`）。托管 `dsh web` 没有这条通道，macOS / Linux 的桌面客户端平台就不是 Windows。**这两种情况下不注册、不写文件、不报错。**
- **旧插件写的记录自动迁移**：老 `dsh-window-state` 把窗口记在 harness home（`~/.dsh/desktop-window-state.json`）。本插件第一次启动、自己还没有文件而老文件在时，读它、写进自己的 state 目录，然后把老文件**改名**成 `desktop-window-state.json.migrated`（**不删除**；改名是为了第二次启动不再重复迁移）。已经叫 `.migrated` 的那份也会被读进来。
- **哪份是准的**：插件 state 目录里的那一份 —— `desktop-window-state.json`（默认 `~/.dsh/storages/dsh-autorestart/`，自定义 `stateFile` 会带着走）。从那以后只读写这一份，老 home 里那份成了备份，不再被读。
- **存的是什么**：`desktop-window-state.json` 记 `{"rect":{"x","y","width","height"},"maximized":bool,"dpi":int,"savedAt":iso}`（`rect` 为 `null` 表示只见过最大化状态）；`window-state-helper.ps1` 是旁挂的观测 helper，用的是 Windows 自带的 PowerShell 5.1，不用装任何东西。
- **起不来时不挡路**：没有 state 目录、写不出 helper、起不来 helper、没有 PowerShell —— 各记一条日志，插件照常加载。

### 二、热重载什么都没换掉时，不再劝重启，也不再谎报「已生效」

这一档的回答以前会加一句「这类改动常常要重启才生效」，调用方照着又排了一次重启（那次重启后来被撤回了）。现在回答按**检查结果**说话：

- **磁盘上的文件比跑着的代码新**：改动**还没生效**，但宿主会在**下一次重新组合**时把它换上（原地改过的包就是这么生效的），所以**不需要重启**。
- **检查跑不起来**（这台宿主的 profile 目录问不出来之类）：明说「**这一轮没有检查**改动是不是已经在跑」，不再假装改动已经生效。
- **检查跑了、没发现问题**：才说「改动已经生效」。

这里还藏着一个真缺陷，一并修掉：那个「改动是不是真的换掉了」的检查**从来没有真的跑过**——调用时没有告诉它宿主加载了哪些插件，它在第一个守卫就退回来了，于是「磁盘上没变」是照一个没跑过的检查下的结论。现在它拿得到插件名单，检查真的跑起来了。

### 三、删掉「文件变了、实例没换 → 排队重启」这个第二入口

以前这一条会**升级成排队重启**，而同一段话里还写着「不需要重启」——两句话互相打架，调用方没法照做。

按宿主自己的文档（`dsh-hmr`）：**原地改过的包会在下一次重新组合时生效，不需要重启**；重启只会加载同一批文件，帮不上忙。所以这条排队逻辑整条删掉，**路由只剩一处判定**：要不要换进程由宿主说（`pending` / `restartReason` / 清单在本进程启动后被改过），插件不再自己加一条。

README 里对外写的两条旧规则也同步改了（齿轮表与路由表各一处）。

---

This release folds the window memory into this plugin, and it makes the answer of "make it take effect" tell the truth in the case where the hot reload swapped nothing.

1. **The window of the desktop client is remembered now — on Windows only.** The client opens its main window at a hard-coded 1280x820 every time and never writes the size you chose back. This plugin writes the position, the size and the maximized state down and puts them back on the next launch — **on by default, nothing to configure**.

   **The window is restored immediately, with no delay**: it used to come back only after the plugin itself had started, and now it is restored once, the moment the module is loaded, while the long-lived helper started by `apply` sees the marker and only watches and saves, so a size you adjust afterwards is not put back.
   - **Windows desktop client only**: two things have to hold — the platform is Windows, and the host is the one the desktop shell started (the IPC channel `process.send`). A hosted `dsh web` has no such channel, and the macOS and Linux desktop clients are not Windows to begin with. **In both cases the feature does not register, writes no file and complains about nothing.**
   - **The old plugin's record is taken over once**: the old `dsh-window-state` kept the window in the harness home (`~/.dsh/desktop-window-state.json`). On the first start of this plugin — when it has no file of its own yet and the old one is there — the old file is read, written into the plugin's state directory, and then **renamed** to `desktop-window-state.json.migrated` (**not deleted**; the rename is what keeps a second start from taking it over again). A file that already carries the `.migrated` name is read as well.
   - **Which file is the one that counts**: the one in the plugin's state directory — `desktop-window-state.json` (by default `~/.dsh/storages/dsh-autorestart/`; a custom `stateFile` moves the whole directory with it). From then on only that file is read and written; the old one in the harness home is a leftover backup and is never read again.
   - **What is stored**: `desktop-window-state.json` holds `{"rect":{"x","y","width","height"},"maximized":bool,"dpi":int,"savedAt":iso}` (`rect` is `null` when the window was only ever seen maximized), and `window-state-helper.ps1` is the side-car helper that watches the window — it uses the PowerShell 5.1 that ships with Windows, so nothing is installed and nothing is compiled.
   - **When it cannot work, it steps aside**: no state directory, a helper that cannot be written or started, no PowerShell — each of those is reported in the log, and the plugin loads exactly as before.
2. **A reload that swapped nothing no longer urges a restart, and no longer claims the change took effect.** The answer used to add "这类改动常常要重启才生效" (changes like this often need a restart to take effect), and the caller queued a second restart that was later withdrawn. Now the answer follows the check:
   - **the files on disk are newer than the code that runs**: the change is **not live yet**, and the host puts it in place at the **next recomposition** (that is how a package edited in place takes effect), so **no restart is needed**;
   - **the check could not run** (this host's profile directory could not be asked): the answer says that **this round did not check** whether the change is live, instead of claiming that it took effect;
   - **the check ran and found nothing**: only then does it say the change took effect.

   A real defect went with it: the "did the reload really swap the instance" check **had never run** — it was not told which plugins the host had loaded, so it returned at its first guard, and "the disk did not change" was a conclusion drawn from a check that had never run. It gets the plugin list now, and the check really runs.
3. **The second restart entry is gone: "the file changed but the instance did not" no longer becomes a queued restart.** The same answer used to say both that no restart was needed and that one was queued — the caller could not act on that. The host's own document says it straight (`dsh-hmr`): a package that was edited in place takes effect at the **next recomposition, no restart**, and a restart would load the very same files, so it cannot help. That queueing logic is deleted, and **the routing decides in one place**: a new process is needed when the host says so (`pending` / `restartReason` / a manifest written under this process). The two places in the README that still wrote the old rule were corrected as well (the gear table and the routing table).

## 1.2.1 — 2026-12-08

### 一、删掉「每回合注入」的那段系统提示

这段提示 95% 的内容跟工具说明重复（工具说明本来就是每轮都发给模型的），剩下那句不是重复的，恰恰是错的：「单独要重启 → 调 `continuum_apply` 并写 `mode: "restart"`」。而同一个插件的工具说明写的是「别自己选档位，`mode` 留空」。

两句话打架，模型每回合看到的是错的那句 —— 这就是 2026-12-08「代理自己决定重启、自己填了 restart」的来源。

现在这段提示整段删除，**工具说明是唯一出处**，不会再出现两份话互相矛盾。

### 二、工具说明补一句：调用它不用先征求意见

「让改动生效」不是不可逆动作，不需要先问用户能不能调。这句话原先写在记忆里，现在挪进工具说明（记忆里那条已删除）。

### 三、拦住手工重启时的话术改了

代理试图用命令杀掉/重启 DSH 会被拦下；以前回给它的话是「要重启就调工具并指定 restart」，现在改成「调工具、参数留空，由宿主判断要不要重启」。

### 四、说明文档同步

中/英文 README 里「要重启就用 `mode: "restart"`」的写法全部改掉。

### 五、路由改成「先判断、再动手」

改动需要换进程（清单在本进程启动之后被改过）时，不再先热重载一遍再升级：**预检直接排队重启，一次调用就到位**，不会再出现「做了一半、请你再调一次」。

安装副本与源码真不一致时（重载和重启都换不掉这份旧副本）如实报「先重装」，不再假装改动已经生效——包括只改了插件入口文件的情况。

### 六、排队中的重启不再冻结

插件被热重载换掉后，排队中的重启请求由**新加载的实例**接回；重载把自己换掉、还需要升级为重启时，交给活着的实例接手，不再由已被换掉的旧实例写一半就崩。

「不知道宿主是不是重启过」不再被当成「确定重启过」：没有记录时保留新鲜请求，只有确定是上一轮残留才清理。

### 七、不再教任何人自己指定重启档位

工具返回里「请调用并指定 restart / 再调一次」的说法全部删掉，五处提示改成「请让用户手动重启宿主」，且只在真的排不上队时出现。历史事故记录里的那句原话改成转述，并注明已于 2026-12-08 删除。

---

This release removes the per-turn system-prompt section and leaves the tool description as the only place these rules live.

1. **The per-turn prompt is gone.** 95% of it duplicated the `continuum_apply` tool description, which is sent with every request anyway. The one line that was not a duplicate was wrong — "a restart on its own → `continuum_apply` with `mode: "restart"`" — while the description says "do not pick a gear yourself, leave `mode` empty". An agent followed the wrong copy and restarted the host on its own (2026-12-08).
2. **The description now says that applying a change needs no permission.** That sentence used to live in a memory entry, which was removed.
3. **The manual-restart refusal no longer tells the model to name a gear.** It points at the tool with empty arguments and lets the host decide.
4. **Both READMEs updated**: no more "restart with `mode: "restart"`".
5. **The routing decides before it acts.** A change that needs a new process (a manifest written under this process) is queued for a restart straight away — the reload never runs first, so one call is enough and there is nothing left to "call again". A copy that really drifted from its source is reported as a reinstall, never as "the change took effect" (including when only the plugin's entry file was edited).
6. **A queued restart no longer freezes.** When a hot reload replaces this plugin, the new instance takes the queued request over; when the reload replaces the plugin and a restart is still needed, the escalation is handed to the live instance instead of dying with the old one. "Unknown whether the host restarted" is no longer read as "it did": a fresh request is kept when there is no record.
7. **Nothing tells anyone to name a gear any more.** Every "call it again with mode=restart" is gone from the answers; the five places now say "ask the user to restart the host", and only when the queue really could not be entered. The quoted line in a historical incident record was rewritten as a paraphrase with a note that it was removed on 2026-12-08.

## 1.2.0 — 2026-12-07

这一版给「让 DSH 本体配置或插件的改动生效」这件事装了一个总入口：装插件、卸插件、改插件、改配置都算：模型只要说一句「让改动生效」，插件自己判断该重载、该刷新页面，还是该排队重启。

### 一、新增 `continuum_apply`：一句话，插件自己判断该走哪一档

以前要让 DSH 本体配置或插件的改动生效，模型得自己分清三种情况：重载一下、刷新一下页面、还是干脆重启。现在多了一个工具 `continuum_apply`——模型只说「让改动生效」，**走哪一档由插件判断**。

- 页面不用人按 F5：插件可以让页面自己刷新；
- 刷新完回到**原来那个会话**，不用自己再点回来。

### 二、「我要重启」也走同一个入口

以前模型要重启，调的是 `continuum_restart`。现在这个入口不再单独给模型用了，改成 `continuum_apply` 带 `mode: "restart"`。

**内部实现一个字都没改**：`reason` / `resume` / `defer_seconds` / `parkGoals` 四个参数都还在，行为与原来逐字节一致。变的只是「模型从哪个名字调它」。

### 三、多了一个 `mode` 参数，不填就是自动路由

四档：`auto`（默认）/ `reload` / `refresh` / `restart`。不填 `mode` 就是 `auto`，也就是「插件自己判断」。

### 四、路由多了三条判断条件

- `package.json` 改了 → **必须换进程**（加载器只在启动时读一次清单，热重载读不到新的那份）；
- 安装副本与源目录内容不一致 → **先重装，不排队重启**（重启起来的还是旧副本）；
- 硬链接还是拷贝 → 作为**证据**写进返回里，模型看得见，不用猜。

### 五、重载之后自己验一次：文件变了但实例没换，就升级成排队重启

有些改动热重载**根本换不掉**。插件在重载后自验证一次，发现「文件确实变了、但当前实例没换」，就自动升级为排队重启。**只升级一次，不会来回循环。**

### 六、界面产物一个字节都没变，就不刷新

刷新会闪屏，也会把输入框里没发出去的草稿弄丢。现在插件会比对界面产物：**一个字节都没变就不刷新**，草稿留着。

### 七、每回合都给模型一份「什么时候该用哪个工具」的判据

每回合注入触发判据（394 码点），模型不用凭印象猜该调哪个工具。

### 八、路由规则写清楚了：什么改动走哪一档

以前只说「插件自己判断走哪一档」，没写清**什么情况走哪一档**。这一版把整张路由规则表写进两份 README，这里也记一份：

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

**一条限制，明说：**「副本漂移」这条判定**只对本机 `link:` / `file:` 安装的插件有效**（你自己写的、或本机 link 的）。**从市场装的第三方插件（版本号规格）进不了这条判定** —— 它没有源目录，宿主跑的就是它自己装的那份。实测：托管 web profile 的 7 个插件里，5 个是 `link:`、1 个是版本号规格、1 个是 https 安装包。

### 九、修了两处「认不出插件」导致判定静默失效的问题

这一版同时修掉了两处**同一种毛病**：插件认不出来，于是依赖「认得出插件」的判定**静默失效** —— 不报错、不提示，判定等于没做。

- **bug ①（已修）**：宿主把 bundle 加载的插件命名成 `include:<配置行 id>`，插件只认裸名 → **带前缀的全认不出**。
- **bug ②（已修）**：前缀后面那段是**配置行 id**，不保证等于包名 → `dsh-agent-teams`（配置行 id `agent-teams`）与 `dsh-better-sidebar`（配置行 id `better-sidebar`）**仍然认不出**。

**大白话后果**：改了这类插件的 `package.json`，插件**不会提示你换进程**；重载之后实例真的没换，插件**也不会把它升级成排队重启**。用户被告知「已生效」，其实并没有生效。

**怎么修的**：不再靠 label 字符串猜，改成读**磁盘事实** ——

1. 包自己 `package.json` 里的 `name`（按宿主加载的模块名定位已安装的那个包）；
2. 退而求其次：宿主加载的模块名（`@scope/pkg/tools` → `@scope/pkg`）；
3. 最后才回退到 label 字符串。

**所以**：**配置里的 `id` 写什么都不影响认插件**，id 跟包名不一致也不会漏判。

**真机读数**：**217 条 label 判定** —— 修前 **0 个**本地插件被认出，修后 **5 个**（含 `dsh-agent-teams` 与 `dsh-better-sidebar`）。

### 十、测试不再往仓库里写东西；本机路径不再外泄

这一版收尾时修了两处「跑测试会弄脏仓库」的问题：

- **跑测试不再往仓库里写文件。** 以前每跑一次全量测试，仓库里就多出一个指向临时目录的包装脚本；现在测试把它自己的输出写进系统临时目录，跑完仓库一个字节都不变。
- **本机真实路径不再外泄。** 1.1.1 那次提交把一个写着本机 profile 路径的包装脚本带进了版本库。现在它不再被版本库跟踪（磁盘上那份原样留着，本机照常能用）、不再被提交、**也不再被打进发布包**。
- **多了一道守卫。** 以后仓库里只要再出现指向临时目录的那类文件，测试立刻变红并点名是哪个文件、哪一行 —— 它自带一条自我检验，不是永远绿的摆设。

### 十一、修了一处「在 Linux 上会把插件认错」的问题

这一版里「按磁盘真实包名认插件」的实现，在 Linux 上有一个缺陷：从宿主给的文件路径往上找 `package.json` 时**没有边界**。Windows 风格的路径（例如 `C:/plugins/dsh-alpha/index.js`）在 Linux 上不是绝对路径，往上找会一路走到**当前目录**，把「正在运行的那个目录里的包」认成这个插件 —— 结果是「哪些插件被替换了」这个判定在 Linux 上会报出错误的插件名。

- **修法**：路径不是本系统的绝对路径 → 不读磁盘，退回用宿主给的模块名。
- **影响**：Windows 上的行为不变（那条路径本来就是绝对路径）；Linux 上不再认错。
- **补了一条跨平台回归用例**：不碰真实磁盘，钉住「非本系统绝对路径不许读盘」。

> 这一处是在**发版前的 Linux 预演**里抓到的：本机（Windows）全绿，Linux 上 5 条红。真实 Linux 宿主会不会触发同样的路径形状，**没有验证过** —— 只确认了机制上这条路存在、现已堵上。

### 十二、返回值多了一个 `did`：这次到底是重载、刷新还是重启

以前模型答不上来用户最关心的那个问题——「我的改动生效了没有？是靠刷新生效的，还是靠重启生效的？」——因为返回值里只有一个「动作」字段，它只说明**成没成功**，从来不说**发生了什么**：页面明明刷新了，它仍然只回「重载了」，刷新这件事只写在一段中文解释里。模型要么去啃那段话，要么只能猜。

现在返回值里多一个 `did`，一句话说清这一档是哪个：

| 取值 | 意思 |
|---|---|
| `reload` | 换了插件，页面没刷新 |
| `reload+refresh` | 换了插件，并且页面确实被刷新了 |
| `restart-queued` | 还没生效，要等排队的那次重启跑完 |
| `nothing` | 这次什么都没生效（上一次还没完 / 超时 / 出错 / 磁盘没变） |

`reload+refresh` 跟在宿主的**实际结果**后面：宿主没有刷新开关就回 `reload`，因为那儿确实什么都没刷新——不会为了好看说成刷新过。

同一批改动里，工具描述也按「怎么用」重写了，并把一句话写了进去：**这个界面没有刷新按钮，刷新是模型的活，不要让用户去刷新。**


### 十三、同一个会话第二次请求重启，目标也会被停

以前有个洞：一个会话在重启已经排队之后**再请求一次重启**，插件靠内存里那张「已经停过了」的表把它跳过去——于是这个会话的目标不会被停，重启就一直等它，看起来像卡住。

现在改成：不管第几次请求，**都按目标当时的真实状态重新判断一次**。目标还活着就停掉它，每次停都留一笔新记录。这是回到 0.9.6 的行为。

### 十四、重启结果留了一份账，能翻出「说成功但进程没换」的那次

以前盘上只留最近一次结果，而且分不出「这条是这次重启的，还是上一次的」——于是模型（和人）只能拿最近一条顶替，出现过「说重启成功、其实没重启」。

现在多两份东西：

- **一份历史账**（同目录的 `restart-history.jsonl`，一行一次，最多留 200 条 / 1 MB）：每条带**「进程到底换没换」**和**「结算的是哪次请求」**；
- **一个「疑似假成功」标记**：`result` 是成功、但进程没换的那条会被标出来，**一条过滤就能全部捞出来**。

三种答案分开记：换了 / **没换** / **判不出来**。「判不出来」故意不等于「没换」——把不知道说成没发生，就是造一个新的假结论。

认不出来的请求**返回空**，不会退回「最新那条」。

### 十五、这台机器根本没能力重启时，当场说做不到

以前的做法：先答应你「已排队」，等到真要执行那一刻才发现没有重启手段，于是回滚、什么也没发生——你被告知排队了，然后永远不会有动静。

现在把这道判断**提前到排队之前**：没有重启手段就不排队，直接说做不到，并**点名缺哪个设置**（该配重启命令、还是该给桌面程序路径）。有手段的宿主（桌面版、配好命令的托管版）行为不变。

### 十六、每回合都告诉模型：排队的重启不算完成

防误报的话原来只写在工具说明里——模型只有在**正要调这个工具**时才看得到，而谎是**做完事回头汇报**时编的。

现在把它写进每回合都在场的那段提示：报哪一档要先看清、**排队的重启不算完成**、**重载不等于重启**、只有进程真的换了才能说重启成功。

### 实测记录

本版所有读数都记在三份记录里：
[`docs/measurements/2026-12-07-continuum-apply.md`](docs/measurements/2026-12-07-continuum-apply.md)（自动路由与两端实测）、
[`docs/measurements/2026-12-07-repo-write-guard.md`](docs/measurements/2026-12-07-repo-write-guard.md)（仓库写入守卫那两处修改）与
[`docs/measurements/2026-12-07-web-verify-did-history.md`](docs/measurements/2026-12-07-web-verify-did-history.md)（第十三～十六节这四处：托管 web 端四类场景实测，含一次真重启）：

- **Windows 桌面端**（`restartMode: app`）：重启成功（`result: "ok"`、`mode: "app"`、耗时 **58,797 ms**），四项启动检查全过（`listener` / `routes`（**16** 条）/ `plugin` / `recovery`，`failedChecks: []`），重启前备份 **96,413,492 bytes / 16 files**，会话恢复；`continuum_apply` 真跑通。
- **托管 web（WSL）**（`restartMode: command`）：`continuum_apply` 真跑通、路由判定正确、刷新后停在同一会话、正在跑的回合没被打断。
- **测试**：`tests 1612 / pass 1612 / fail 0`（**本版最终读数**；本版收尾那一轮是 `1576 / 1576 / 0`，见 `2026-12-07-repo-write-guard.md`。第十三～十六节新增 **36** 条用例后到 1612，读数见 `2026-12-07-web-verify-did-history.md`；更早一轮的 `1573 / 1558 / 15` 记在 `2026-12-07-continuum-apply.md`，那 15 条红已在本版内修掉）。
- **托管 web 端四类场景**（正常 / 边界与非法输入 / 失败 / 回归）：全绿。其中失败路径是**让插件真的重启一次托管实例**——进程 `pid 3383 → 11357`、`bootId beca5fd2 → a93f954b`，重启后页面能正常新建会话；同一次重启在历史账里写出**两行、同一请求键**，结算那行 `processChanged=true`、`falseSuccess=false`。
- **本版未验的一格（如实写）**：这台托管实例配了可执行的重启命令，属于「有能力」的宿主，所以「没能力就当场拒绝」那条路**在 web 端造不出来**——它在桌面端与本机单测里覆盖过，web 端未验。
- **认插件的真机读数**：**217 条 label 判定** —— 修前 **0 个**本地插件被认出，修后 **5 个**（含 `dsh-agent-teams` 与 `dsh-better-sidebar`）。
- **盲测**：A 组 **6** 个场景全选 `continuum_apply`，偷懒 **0** 例（两个模型都测过）。
- **变异验证**：心跳脚本 **4/4**、刷新判定 **4/4**、`continuum_apply` **9/9**、参数自检 **4/4**。

---

This release gives "make a change to the DSH configuration or to a plugin take effect" a single entry point: installing, removing or changing a plugin, and changing the configuration: the model says "make it take effect" and the plugin decides whether to reload, to refresh the page, or to queue a graceful restart.

### 1. A new `continuum_apply` tool: one sentence, and the plugin picks the path

To make a change to the DSH configuration or to a plugin take effect, the model used to have to tell three cases apart by itself: reload the plugin, refresh the page, or restart everything. There is now a tool called `continuum_apply` — the model only says "make it take effect", and **the plugin decides which path to take**.

- Nobody has to press F5: the plugin can refresh the page by itself;
- after the refresh the page is back **on the same session**, so nobody has to click their way back to it.

### 2. "I want a restart" goes through the same entry point

The model used to ask for a restart with `continuum_restart`. That entry point is no longer registered for the model on its own; it is now `continuum_apply` with `mode: "restart"`.

**The implementation did not change by one byte**: the four parameters `reason` / `resume` / `defer_seconds` / `parkGoals` are all still there, and the behaviour is byte-for-byte the same. What changed is only the name the model calls it by.

### 3. A new `mode` parameter — leave it out and the routing is automatic

Four values: `auto` (the default) / `reload` / `refresh` / `restart`. Leaving `mode` out means `auto`, which means "the plugin decides".

### 4. Three more conditions the routing looks at

- `package.json` changed → **the process has to be replaced** (the loader reads the manifest once, at startup, so a hot reload cannot pick up the new one);
- the installed copy and the source directory do not match → **reinstall first, do not queue a restart** (a restart would bring the old copy back up);
- hard link or copy → written into the answer as **evidence**, so the model can see it instead of guessing.

### 5. After a reload the plugin checks itself: the file changed but the instance did not, so it becomes a queued restart

Some changes a hot reload simply cannot pick up. The plugin verifies once after the reload and, when it finds "the file really did change, but the running instance did not", it upgrades the request to a queued restart. **It upgrades once — it never loops.**

### 6. If not one byte of the interface changed, the page is not refreshed

A refresh flickers and it throws away the draft you typed but did not send. The plugin now compares the interface artifacts: **if not one byte changed, it does not refresh**, and the draft stays where it is.

### 7. The model gets the "which tool for what" rules every turn

The trigger criteria are injected every turn (**394 code points**), so the model does not have to guess which tool to call.

### 8. The routing rules, written down: which change goes to which gear

The release notes used to say only that the plugin picks the gear by itself, without saying **which case goes to which gear**. This release puts the whole routing table into both READMEs, and records it here as well:

| What you changed | Routed to | Why |
|---|---|---|
| The plugin's own host-side code (`index.js` / `lib/*.js`) | **Reload** (and **no refresh** when the interface artifacts did not change) | The host's hot reload can swap it, and if not one byte of the interface changed there is nothing to refresh |
| The plugin's interface code (`client.js`, styles) | **Reload + refresh the page** | The interface artifacts changed, so the page has to load the new ones |
| The plugin's `package.json` | **Queue a restart** | The loader reads the manifest once, at startup; a hot reload cannot pick up a new one |
| Installing or removing a plugin | **Reload + refresh the page** | The client graph gained or lost an entry |
| The host's own code | **Queue a restart** | The host says: this module is in the static dependency graph, a hot reload cannot swap it |
| A module that is not inside the plugin tree | **Queue a restart** | The host says: it is not inside the plugin tree |
| The host could not finish comparing the files | **Queue a restart** | The host says: it cannot tell which modules changed |
| A plugin package that was moved to another directory | **Queue a restart** | The host says: the package was moved |
| A host without hot reload | **Queue a restart** | No hot reload service can be found |
| The file changed but the instance did not, after the reload | **Upgraded to a queued restart** (upgraded once only) | The hot reload did not really swap it; only a restart can |
| The installed copy and the source directory do not match | **Reinstall first — no queued restart** | A restart would load the very same stale copy |
| The interface-artifact graph cannot be read | **Reload + a coarse refresh decision** (refresh if any plugin was swapped); the answer says it was a coarse one | Nothing is known about whether the artifacts changed, so it plays it safe |

Three rules sit behind the table:

1. **The reload always comes first.** A restart is only queued when the host says in so many words that it cannot swap the change.
2. **The page is only refreshed when the interface artifacts really changed.** That saves one flicker and one lost draft in the input box.
3. **You can ask for one gear by name.** `mode: "reload"` / `"refresh"` / `"restart"`; leave it out and the routing is automatic.

**One limitation, said out loud:** the "the installed copy drifted from the source directory" check only works for plugins installed from a directory on this machine — a `link:` or a `file:` spec (the ones you wrote yourself, or that are linked locally). A third-party plugin installed from the market (a version spec) cannot be checked this way: it has no source directory, and the host is running exactly the copy it installed. Measured on the hosted web profile: of its 7 plugins, 5 are `link:`, 1 is a version spec and 1 is an https tarball.

### 9. Two bugs where a plugin could not be recognized, so the checks silently did nothing

This release also fixes two problems of the same kind: the plugin could not be recognized, and every check that depends on recognizing it **silently did nothing** — no error, no hint, the check was simply skipped.

- **The old bug ① (fixed)**: the host names a plugin it loaded from a bundle `include:<configuration line id>`, and the plugin only knew the bare name → **everything with the prefix went unrecognized**.
- **The old bug ② (fixed)**: the part behind the prefix is the **configuration line id**, which is not required to be the package name → `dsh-agent-teams` (line id `agent-teams`) and `dsh-better-sidebar` (line id `better-sidebar`) **were still unrecognized**.

**In plain words, what it cost you**: change the `package.json` of such a plugin and the plugin **did not tell you that the process has to be replaced**; and when the reload really did not swap the instance, the plugin **did not upgrade it to a queued restart**. You were told "it has taken effect" while it had not.

**How it is fixed**: no more guessing from the label string — the plugin reads the **fact on disk** instead:

1. the `name` in the package's own `package.json` (the installed copy is located through the module the host loaded);
2. failing that, the module the host loaded (`@scope/pkg/tools` → `@scope/pkg`);
3. and only as the last resort the label string.

**So**: **whatever you write as the `id` in the configuration, the plugin is still recognized** — an id that does not match the package name no longer makes a check miss.

**Measured on the real host**: **217 label judgments** — before the fix **0** local plugins were recognized, after it **5** (including `dsh-agent-teams` and `dsh-better-sidebar`).

### 10. Tests no longer write into the repository; this machine's path no longer leaks

Two problems where "running the tests dirties the repository" were fixed while closing this release:

- **Running the tests no longer writes files into the repository.** Before, every full run left a wrapper script in the repository that pointed at a temporary directory. Now the tests write their own output into the system temporary directory, and the repository does not change by a single byte.
- **This machine's real path no longer leaks.** Release 1.1.1 committed a wrapper script that contained this machine's profile path. It is no longer tracked by the repository (the copy on disk stays exactly as it is, so this machine keeps working), it can no longer be committed, and it is **no longer packed into the published tarball** either.
- **A guard was added.** From now on, as soon as such a file pointing at a temporary directory shows up in the repository again, the tests turn red and name the file and the line — and the guard carries its own self-check, so it is not a decoration that is always green.

### 11. Fixed a problem where a plugin could be misidentified on Linux

The "recognize a plugin by the real package name on disk" part of this release had a defect on
Linux: walking up from the file path the host gave to find `package.json` had **no boundary**. A
Windows-shaped path (say `C:/plugins/dsh-alpha/index.js`) is not absolute on Linux, so the walk
ended in the **current directory** and named whatever package lives there as the plugin — which made
"which plugins were replaced" report the wrong plugin name on Linux.

- **The fix**: a path that is not absolute on this platform reads nothing from the disk; the host's
  own word is the answer.
- **Impact**: behaviour on Windows is unchanged (that path was absolute there all along); Linux no
  longer misidentifies the package.
- **A cross-platform regression test was added**: it touches no real disk and pins "a path that is
  not absolute on this platform must not read the disk".

> This was caught by a **pre-release rehearsal on Linux**: green on this machine (Windows), five red
> on Linux. Whether a real Linux host ever hands over a path of that shape has **not been verified** —
> only that the route existed in the mechanism and is now closed.

### 12. A new `did` key in the answer: reload, refresh or restart

An agent could not answer the one question the user actually asks — "did my change take effect, and did it take effect after a refresh or only after a restart?" — because the answer carried a single "action" word, and that word only said whether the call SUCCEEDED, never what happened. A reload that had refreshed the page still came back as a plain `reloaded`; the refresh itself lived only inside a prose sentence. So the agent either parsed the prose or guessed.

The answer now carries `did`, one word that names the gear:

| Value | Meaning |
|---|---|
| `reload` | plugins swapped, the page was not refreshed |
| `reload+refresh` | plugins swapped and the page really was refreshed |
| `restart-queued` | not live yet; it takes effect after the queued restart runs |
| `nothing` | nothing took effect (previous reload still running, timeout, failure, or no change on disk) |

`reload+refresh` follows what the host ACTUALLY did: a host with no refresh switch reports `reload`, because nothing was refreshed there — it never claims a refresh it did not perform.

In the same change the tool description was rewritten around "how to use it", and it now says plainly: **the page has no refresh button — refreshing is the model's job, never the user's.**


### 13. When the same session asks for a restart a second time, its goals are stopped too

There used to be a hole: if a session asked for a restart **again** while one was already queued, the
plugin skipped it based on an in-memory "already stopped" table — so that session's goals were never
stopped, the restart kept waiting for them, and it looked stuck.

Now: no matter how many times it asks, the plugin **re-reads the goal's real state** and stops it if it
is still alive, leaving a fresh record every time. This is the 0.9.6 behaviour, restored.

### 14. Restart results now keep a ledger, so a "said ok but the process never changed" run can be found

The disk used to keep only the most recent result, with no way to tell whether it belonged to *this*
restart or a previous one — so a model (or a person) could only present the newest record as if it were
this run, which is how "the restart succeeded" got said when nothing had restarted.

There are now two extra things:

- **a history ledger** (`restart-history.jsonl` in the same directory, one line per event, keeping at
  most 200 entries / 1 MB): every line carries **whether the process actually changed** and **which
  request it settles**;
- **a "looks like a false success" flag**: a line whose `result` is a success while the process did not
  change is marked, so **one filter finds all of them**.

The three answers are kept apart: changed / **not changed** / **cannot tell**. "Cannot tell" is
deliberately not the same as "not changed" — turning "don't know" into "didn't happen" would just
manufacture a new false conclusion.

A request the plugin cannot identify **gets an empty result** — it never falls back to "the newest line".

### 15. On a host that has no way to restart, it now says so up front

The old behaviour: promise you "queued", then discover at execution time that there is no restart
method, roll back, and do nothing — you were told it was queued and then nothing ever happened.

That check now happens **before queueing**: no restart method means no queue, an honest failure, and
the missing setting named (either a restart command or a desktop program path). Hosts that *do* have a
method (the desktop app, a hosted setup with a command) behave exactly as before.

### 16. The model is told every turn: a queued restart is not a finished one

The anti-misreport wording used to live only in the tool description — visible only when the model was
**about to call that tool**, while the false claim is made **after the work, when summarising**.

It now sits in the prompt that is present every turn: say which gear was really used, **a queued
restart is not a finished restart**, **a reload is not a restart**, and only a new process counts as
"restarted".

### Measured readings

Every reading of this release is written down in two records:
[`docs/measurements/2026-12-07-continuum-apply.md`](docs/measurements/2026-12-07-continuum-apply.md) (the automatic routing and the two ends) and
[`docs/measurements/2026-12-07-repo-write-guard.md`](docs/measurements/2026-12-07-repo-write-guard.md) (the two changes in this section):

- **Windows desktop** (`restartMode: app`): the restart succeeded (`result: "ok"`, `mode: "app"`, **58,797 ms**), all four boot checks passed (`listener` / `routes` (**16** routes) / `plugin` / `recovery`, `failedChecks: []`), the pre-restart backup was **96,413,492 bytes / 16 files**, the session came back, and `continuum_apply` really ran.
- **Hosted web (WSL)** (`restartMode: command`): `continuum_apply` really ran, the routing decision was right, the refresh left the page on the same session, and the round that was running was not interrupted.
- **Tests**: `tests 1612 / pass 1612 / fail 0` (**the final reading of this release**; the closing round of this release read `1576 / 1576 / 0`, see `2026-12-07-repo-write-guard.md`. Sections 13–16 added **36** cases, which brought it to 1612 — see `2026-12-07-web-verify-did-history.md`; the earlier `1573 / 1558 / 15` is filed in `2026-12-07-continuum-apply.md` — those 15 red tests were fixed inside this release).
- **Hosted web, four scenario classes** (normal / boundary and invalid input / failure / regression): all green. The failure path is **the plugin really restarting the hosted instance**: `pid 3383 → 11357`, `bootId beca5fd2 → a93f954b`, and the page could open a new session afterwards; that same restart wrote **two lines sharing one request key** into the history ledger, with the settling line carrying `processChanged=true` and `falseSuccess=false`.
- **One cell this release did not verify (stated plainly)**: this hosted instance has an executable restart command, i.e. it *has* a restart method, so the "refuse up front when there is no method" path **cannot be produced on web**. It is covered on the desktop side and by unit tests; on web it is unverified.
- **Real-host reading of plugin recognition**: **217 label judgments** — before the fix **0** local plugins were recognized, after it **5** (including `dsh-agent-teams` and `dsh-better-sidebar`).
- **Blind test**: in group A all **6** scenarios chose `continuum_apply`, with **0** lazy answers (two models were tested).
- **Mutation checks**: heartbeat script **4/4**, refresh decision **4/4**, `continuum_apply` **9/9**, parameter self-check **4/4**.

## 1.1.2 — 2026-12-03

这一版只修重启流程里的三个问题，没有新功能。

### 一、重启等待期间，不再提前把有目标的会话停掉

以前只要重启在排队，插件就会立刻把「有目标的会话」缴械——重启可能还要等很久，这些会话看起来像被停住了，用户不知道发生了什么。

现在改成：先等**所有没有目标的会话跑完**，再缴械有目标的会话；缴械只禁止开始下一轮，**正在跑的那一轮一定会跑完**（不打断、不丢进度）。重启完成后，目标自动归还。

### 二、发起重启的会话，重启后一定能回来

以前有个漏洞：发起重启的会话如果自己没有目标，它这一轮结束后记录就被清掉了，重启时插件根本看不见它——它能回来纯属宿主兜底，插件的记录里查不到。

现在：重启等待期间，发起者的记录会一直留着；重启后由插件主动接回来，并留下恢复记录。

### 三、用户手动「拿回」过的目标，只在本次重启周期内受保护

用户把目标重新打开（拿回）之后，以前这个状态会一直生效，导致之后的新重启再也不会缴械它。现在只保护**当前这一次**重启；新的一次重启会重新判断。

---

This release fixes three problems in the restart flow; there are no new features.

### 1. A session with a goal is no longer stopped ahead of time while a restart waits

The plugin used to disarm goal-driven sessions the moment a restart was queued. A restart can wait for a long time, so those sessions looked stopped for no visible reason.

Now the plugin waits until every session WITHOUT a goal has finished before disarming the ones with a goal. Disarming only prevents the NEXT round; the round that is running always finishes (no interruption, no lost progress). Goals are handed back automatically after the restart.

### 2. The session that asked for the restart always comes back

There was a hole: when the session that asked for the restart had no goal of its own, its record was deleted as soon as its turn ended, so the restart recovery never saw it — the session came back only because the host did it, and nothing in the plugin's records said so.

Now the requester's record is kept for the whole wait, and the plugin itself brings the session back and notes the recovery.

### 3. A goal the user took back is protected only for the current restart cycle

After the user re-armed a goal, that state used to stick for ever, so later restarts never disarmed it. It is now protected only for the restart in progress; a new request makes its own decision.

## 1.1.1 — 2026-11-30

这一版**只修上一版没做好的地方**，没有新功能。

### 一、桌面上的救援图标不再显示成一张白纸

上一版在 Windows 上装出来的图标是白纸。原因不在图标文件本身——文件是好的、能正常读取——而在**路径太深**：Windows 的资源管理器读不到仓库目录深处那个图标。现在安装时会把图标复制到家目录下一个短路径，再让快捷方式指向那里。

顺带修好另一半：图标已经装过、但指向旧位置的，再装一次会**就地改正**（以前是当「没问题」跳过，或者另建一个带 `(2)` 的新文件）。指向正确时一个字节都不动。

### 二、「要不要放救援按钮」这张卡，答过之后不再问

上一版有对称的两个毛病：答过之后换个浏览器、或者清一次缓存，这张卡又冒出来；反过来，后台记录被清掉、本该重新问的时候，卡却不出现。

现在改成**以插件后台的记录为准**：答过就不再问，没答过就会问。浏览器里那份只作参考，不再能单独把卡否掉。

### 三、设置页可以重新生成桌面图标

图标被自己删掉了、或者换了电脑没带过去，进「设置 → 自动重启与关机 → 重启前备份」，点一下「在桌面放一个救援按钮」就重新生成。

### 四、第一次安装只问一次

以前装完会连着问三四个问题（要不要连插件一起备份、关机按钮留不留、要不要装守护进程）。这些**要么后台已经有默认值、要么本来就不该出现在这里**，全都撤掉了。

现在第一次打开**只问一件事**：要不要在桌面放一个救援按钮。被撤掉的那几个开关在设置页随时能改。

### 五、设置页的位置理顺

- 「在桌面放一个救援按钮」放在「保留份数」下面，跟它同级
- 「重启命令脚本运行方式」收进「更多设置」折叠区，不再占顶层版面

### 六、修了自动测试在 Linux 上必然失败的毛病

上一版新加的几条测试只能在 Windows 上跑（要真的建快捷方式、读注册表），但没写「不是 Windows 就跳过」。结果是本机怎么跑都绿、GitHub 上的自动检查（Linux）每次都红。

现在这些测试在非 Windows 上会跳过，两个系统都能过。

## English

### 1.1.1 — 2026-11-30

Fixes only; no new features.

1. **The desktop rescue icon is no longer a blank page on Windows.** The icon file was fine — Windows could not read it from a path that deep inside the repository. The installer now copies it to a short path under the home directory and points the shortcut there. A shortcut that already exists but points at the old location is corrected in place; one that is already correct is left untouched.
2. **The rescue-button question is asked once and then stops.** The previous version could ask it again after a browser change or a cache clear, and could also fail to ask it when the host record was gone. The host record now decides; the browser copy is only a fallback.
3. **The settings page can recreate the desktop icon** — Settings → Automatic restart and shutdown → Before restarting, backup → "Put a rescue button on the desktop".
4. **A fresh installation asks exactly one question** — whether to put the rescue button on the desktop. The other first-run questions were removed; their switches remain on the settings page.
5. **Settings layout tidied** — the rescue button row sits below "Keep this many backups", and "How to run the restart command" moved into the "More settings" fold.
6. **The test suite no longer fails on Linux.** The Windows-only tests now skip on other platforms.

## 1.1.0 — 2026-11-30

中文 / English

### 一、DSH 起不来时也能打开救援页

新增一个独立的本地网页，**不启动 DSH 也能打开**：页面上看得到全部快照，哪一份被标为推荐回滚一眼能看出来，回滚也能一键点。

- 这个网页只监听本机地址，外部访问不到。
- 每次打开都带一个一次性令牌，用过就作废。

### 二、每次启动都留一条「这次成功」的记录

新增 `boot-state.json`：启动开始时先写一条「开始」，正常启动完成后写一条「成功」。下次启动时如果发现上一次只写了「开始」、没写「成功」，就**判定上一次是崩着退出的**。

### 三、上次没起来，会自动回滚

判定上一次崩溃后，插件**自动把 profile 配置回滚到最近一份快照的内容**。

- 回滚前的坏配置另存一份，不会悄悄丢掉。

### 四、任意一份历史快照都能回滚

不再只认「最近一份」：**旧的快照格式也会被列出来**，可以选中任意一份回滚。

### 五、桌面救援图标在三个平台上都能正确安装

Windows `.lnk`、Linux `.desktop`、macOS `.command`、WSL `.bat` 四种桌面救援图标都能正确安装。

- 图标已存在但指向旧位置时，**就地改写成新位置**（以前是视而不见，或者另建一个带 `(2)` 的新文件）；指向正确时一个字节都不动。
- Windows 上桌面目录改成优先问系统（`GetFolderPath`），OneDrive 把桌面同步走的情况也能找到，读不到才回退读注册表；中文系统下按 GBK 解码，否则中文用户名、中文桌面路径会被当成「不存在」。

## English

### 1. The rescue page opens even when DSH cannot start

A new standalone local web page opens **even when DSH itself cannot start**: every snapshot is listed there, the one recommended for rollback is marked, and the rollback itself is one click away.

- The page listens on the local machine only, so nothing outside can reach it.
- Every visit carries a one-time token, which is spent on first use.

### 2. Every boot leaves a record of "this one succeeded"

A new `boot-state.json` records "starting" when the boot begins and "succeeded" after a normal start completes. If the next start finds only "starting" and no "succeeded" for the previous run, the previous run is **judged to have crashed**.

### 3. If the last boot never came up, it rolls back automatically

Once that crash is detected, the plugin **automatically rolls the profile configuration back** to the content of the most recent snapshot.

- The bad configuration from before the rollback is saved to a separate copy instead of being dropped silently.

### 4. Any historical snapshot can be rolled back to

It is no longer limited to the most recent snapshot: **older snapshot formats are listed too**, and any one of them can be rolled back to.

### 5. The desktop rescue shortcut installs correctly on all three platforms

All four desktop rescue shortcut flavours install correctly: Windows `.lnk`, Linux `.desktop`, macOS `.command` and WSL `.bat`.

- When a shortcut already exists but still points at an old location, it is **rewritten in place** to the new one (it used to be ignored, or a second file with a `(2)` suffix was created); when it already points at the right location, not a single byte is touched.
- On Windows the desktop folder is now asked of the system first (`GetFolderPath`), so a desktop redirected through OneDrive is found as well, and the registry is only consulted when the system cannot answer; on Chinese systems the value is decoded as GBK, otherwise Chinese user names and Chinese desktop paths would be treated as "not there".

## 1.0.2 — 2026-11-27

中文 / English

### 一、关机挂起期间，任何来源的提问卡都拦得住

你点了「收工关机」以后，插件会让**所有来源**的提问卡都不再弹到界面上。

以前这道闸只认三个提问工具的名字，所以别的插件自己弹出来的确认卡（来源不是那三个）能绕过去，照样弹到你面前。现在它改挂在宿主的提问请求这道缝上：**关机挂起期间，任何来源的提问请求都走不通**——不放行，也不会替你编一个答案。

- 没有挂起（平时）时行为一个字都不变，提问照旧弹到你面前。
- 这道闸自己出错时一律放行（fail-open），绝不会把正常的提问卡死。

## English

### 1. While the shutdown is armed, question cards from any source are held back

After you arm the countdown shutdown, the plugin holds back question cards from **every** source.

The gate used to recognise only three ask-type tool names, so a confirmation card raised by another plugin — a source outside those three — slipped past and still reached the screen. It now listens on the host's question-request seam instead: **while the shutdown is armed, no question request from any source gets through** — it is neither let through nor answered on your behalf.

- When nothing is armed (the normal case) the behaviour is unchanged: questions still reach you.
- If the gate itself fails it lets the request through (fail-open), so an ordinary question can never be deadlocked.

## 1.0.1 — 2026-11-25

中文 / English

### 一、插件市场正在下载 / 安装时，不再重启

以前有个坑：你在插件市场点了更新，市场发现有会话在跑，就把它排进队列等空闲；可重启闸看到的也是「会话空闲」，于是立刻重启——页面一刷新队列没了，更新永远装不完整。这一版让重启闸直接读市场自己的日志：**市场里有更新在排队、或者正在装，都算忙碌**，等它装完再重启。

- 不用配置，默认开；日志读不到、解析失败、设置异常时一律当作「不阻塞」，绝不会因此把重启卡死。
- 排队超过 30 分钟还没动静的，视为过期，不再挡着重启。

### 二、目标是「谁缴的谁还」

重启前插件会把正在自动续跑的目标临时收起来，好让会话空闲。以前它靠时间戳猜这笔账是谁记的，猜错两个方向都会出事：

- **插件缴的，可能不还**：真实发生过一次（会话 `534dee38`），目标被松开后再也没被武装回来。
- **你手动停的，可能被它自作主张拉起来**：只要停的时点落在某次重启周期里，就会被当成「重启缴的」。

这一版记录里写清「为什么缴的」，归还只认这个字段：**插件为重启缴的，插件一定还；你手动停的，插件一律不碰；来历不明、判断不了的旧记录，不主动恢复。**

另外「还不上」这件事以前是静默的，现在会明说（哪个会话、哪个目标、什么原因）。

### 三、气泡上的「已停泊 N 个 goal」只数插件停的

那句话里的数字以前把你自己停的也算进去了，读起来像插件替你保管着。现在只数插件自己停的目标。文案一个字没改。

### 四、清掉两处从来没起作用的残留代码

设置页里曾有两个「折叠开关」的变量——一个本该管「技术细节」折叠，一个本该管备份组的明细折叠。**从写进代码那天起，没有任何地方读过或写过它们**，所以它们从来没有控制过任何东西。

现在页面上的折叠都是浏览器原生的：备份那块由「备份详情」这一个折叠负责，其余折叠点一下就能开。所以问题不是「折叠坏了」，而是旧做法的残留——该删的是那两个变量，而不是给它们接上点击。

这一版把它们删掉，连同两条没人读到的文字（「技术细节」「以下是插件实际会执行的命令」）。**页面一个字都不会变**，区别只在于：以后不会有人（或自动扫描）再指着这两行说「这里有个打不开的折叠」。

## English

### 1. No restart while the plugin market is downloading or installing

When you updated a plugin from the market, the market saw an active session and queued the install. The restart gate saw "idle sessions" instead and restarted right away — the page reloaded, the queue was gone, and the update never finished. The gate now reads the market's own log: **a queued update, or an install in progress, counts as busy**.

- No configuration; on by default. If the log is missing, unreadable or malformed, it is treated as "not blocking" — it can never stall a restart.
- An entry that has been queued for more than 30 minutes is stale and no longer blocks.

### 2. A disarmed goal is given back by whoever disarmed it

Before a restart the plugin disarms goals that keep driving themselves, so their sessions can go idle. It used to guess who took a goal away from a timestamp, and guessing wrong broke both ways:

- **A goal the plugin took could stay taken**: this really happened (session `534dee38`) — the goal was never armed again.
- **A goal you stopped by hand could be re-armed against your wish**, whenever the stop fell inside a restart cycle.

The record now says why the goal was taken away, and only that field decides: **what the plugin took for a restart it always gives back; what you stopped by hand it never touches; a record whose origin cannot be determined is not restored on its own.**

"Could not give it back" used to be silent; it now names the session, the goal and the reason.

### 3. The pill counter "N goals parked" now counts only the plugin's own

That number used to include goals you stopped yourself, which read as if the plugin was holding them for you. It now counts only the goals the plugin parked. The wording is unchanged.

### 4. Two leftovers that never controlled anything are gone

The settings page carried two "fold switch" variables — one meant for a "technical details" fold, one for a per-copy list inside the backup group. **No code ever read or wrote them**, so they never controlled anything.

Every fold on the page is native `<details>`: the backup block is driven by the single "Backup details" fold, and the rest open on their own. Nothing was broken, then — those two variables were leftovers of an older design, and the right fix was to delete them rather than wire a click into them.

They are removed here, together with two labels nobody read ("Technical details" / "What the plugin would actually run"). **The page renders exactly the same**; the only difference is that nobody — person or scanner — will point at those lines again and call the fold broken.

## 1.0.0 — 2026-11-25

中文 / English

### 一、点了「收工关机」之后，不再弹卡问你

你点了收工关机去睡觉，插件却还在弹卡等你回答——没人答，会话就停在那儿。这一版加了一道闸：**收工关机生效期间，那些「要你拍板」的卡会被拦下来**，模型收到一句提示（用户已经离开、把要问的写进正文、先做已经点头过的事），于是它继续干已经批准过的活，而不是停下来等一个不在电脑前的人。

几件要说清的事：

- **默认开**，开关在设置页「关机相关设置」里、就在倒数秒数下面；关掉它，闸连注册都不做，一切照旧。
- **只拦「提问」这一类工具**，别的工具一概不碰（写文件、跑命令、派活都不受影响）。
- **点取消立刻恢复**，不需要重启。
- **不往对话里加任何常驻内容**：没有注入、没有「你已经离开」的常驻提示；只有卡被拦下时那一句拒绝文案。上一版内部试验过那种注入，它会影响同机上**别的**会话（它们以为自己该收尾），这一版彻底删掉了。

### 二、设置页按方案 A 重排

- 三组，顺序固定：**重启相关设置**（含折叠的「更多设置」）→ **关机相关设置** → **遇到问题**。
- **「开机自启」整组撤掉**：插件会按你用的是桌面客户端还是网页来自己判断，摆出来只会让人选错。相关能力仍在诊断信息与首次安装卡里。
- **页面顶部的运行状态区撤掉**：主界面已经有「空闲 / 待重启」，设置页不重复。
- 所有说明文字**沿用原有文案**，没有另写一套。

### 三、升级到 1.0.0 的一次性说明卡

从旧版本升上来的用户，启动后会看到一次「这一版多了什么」的卡，点「知道了」不再出现；**全新安装不会看到它**（首次安装即视为已读的逻辑没有动）。

### 四、看门狗脚本残留：根治 + 存量清理

上一版排查出的根因（脚本在成功分支提前退出、跳过了自删）已修：

- 成功分支在退出前**先删掉自己的脚本**；失败分支原来的「自删 + 放锁」保持不变；
- **万一脚本根本没被执行到**（例如桌面版那种不需要外部守护的重启方式），它会在**下一次启动时**被清理扫描一并清掉——本机实测：3 个没自删的脚本，下一次启动后变 0 个；
- 通用的清理扫描**收编**了 `restart-<n>-watch.ps1`：只删 10 分钟以前的，正在跑的那一个不动；
- 判据放宽到能认出老格式脚本（此前只认带 `param(` 的新格式，因此 33/34 个老脚本没被扫到）。

**存量清理只在升级时跑一次**（启动前已有存档的老用户），全新安装**一个文件都不删**。本机实测：状态目录里的残留从 **431 个降到 0**（重启后新写入的那一个「正在跑」的脚本按设计保留）。

### 版本号说明

本版按你的指定发 **1.0.0**（工作区规则第 12 条「只抬最小一档」这次被明确覆盖）。功能范围与 0.9.x 连续：新增的是那道闸与设置页重排，没有破坏性改动。

## English

### 1. No more ask-cards after you press the countdown shutdown

You press the countdown shutdown and go to sleep; the plugin keeps showing cards that wait for an answer — nobody answers, and the conversation sits there. This version adds a gate: **while the countdown shutdown is armed, the tools that ask you to decide something are held back.** The model gets one line (the user is away, write the question into the reply body, do what has already been approved) and carries on with the approved work instead of waiting for someone who is not at the desk.

Worth stating plainly:

- **On by default**, with a switch in **Shutdown settings**, right under the countdown seconds. Turn it off and the gate is not even registered — everything behaves as before.
- **Only the ask-type tools are held back.** Nothing else is touched: writing files, running commands, delegating work all pass untouched.
- **Cancelling restores it immediately**, with no restart.
- **Nothing is added to the conversation.** No injection, no permanent "the user is away" note — only the refusal text when a card is actually blocked. An earlier internal build injected such a note; it leaked into *other* sessions on the same machine (they concluded they should wrap up), and it is gone in this version.

### 2. The settings page, rearranged (plan A)

- Three groups in a fixed order: **Restart settings** (with the folded **More settings**) → **Shutdown settings** → **Something is wrong**.
- **The whole "Start at login" group is gone**: the plugin works out on its own whether you run the desktop client or the web page, and showing it only invited the wrong choice. The capability is still in the diagnostics and the first-install card.
- **The status block at the top of the page is gone**: the main window already says whether everything is idle.
- Every explanation reuses the **existing copy**; no second set of words was written.

### 3. A one-time note when upgrading to 1.0.0

Users upgrading from an older version see one card about what this version adds; pressing "Got it" makes it go away for good. **A fresh install never sees it** — the first-install-is-already-read logic is untouched.

### 4. Watchdog script leftovers: root cause fixed, existing files cleaned once

The root cause found in the previous version (the script exited on its success path before deleting itself) is fixed:

- the success path now **deletes its own script** before exiting; the failure path keeps its original delete-and-release;
- **should a script never be executed at all** (the desktop build needs no external watcher), the cleanup scan takes it at the **next start** — measured locally: 3 that did not delete themselves became 0 after the next start;
- the general sweep now **adopts** `restart-<n>-watch.ps1`: it deletes only files older than ten minutes, so the one still running is left alone;
- the predicate was widened so the old-format scripts are recognised (it used to require `param(`, so 33 of 34 old scripts were never swept).

**The cleanup of existing files runs once, on upgrade** (only for a user whose state file already existed before start-up); a fresh install **deletes nothing**. Measured on this machine: the leftovers in the state directory went from **431 to 0** (the one script written by the restart that just ran is kept by design).

### About the version number

This release is **1.0.0** at your explicit request (workspace rule 12, "only the smallest step", is overridden for this one). The scope continues from 0.9.x: the gate and the settings rearrangement are the new parts, and there is no breaking change.

## 0.9.14 — 2026-11-23

中文 / English

### 一、备份范围剔除依赖和数据，备份体积大幅下降

重启前的备份只保**可能被改坏的源码**：配置 + 插件源码。插件目录下的 `node_modules`（依赖，能从 `package.json` 重装）、`data/`（插件运行时自己写、下次运行会重建）、`.git`、`.tmp*` 都不再拷进备份。

实测（本机）：一份全量备份从 **1,151 MB 降到 58 MB**，耗时同步大幅下降。代价说清楚：还原一份本地链接安装的插件后需要先跑一次 `pnpm install`；把状态放在 `data/` 里的插件会从空状态重新开始。插件自身的代码、清单与 profile 配置始终完整。

判断「配置有没有变」的那份比对现在与拷贝使用**同一份排除清单**。此前两者不一致：比对时已排除依赖和数据，拷贝时却全拷——于是「没变化」是在一棵更小的树上判定的，而真正拷的却是另一棵。

### 二、只叫醒发起重启的会话（缺陷修复）

0.9.10 合入的外部修复「重启前把每个正在运行的会话都写成待恢复」，在**默认路径**上会误唤醒旁观者：重启要等所有人空闲，等真正执行时那些会话早已正常收工，但标记没人清除，于是重启后它们被自动叫醒一轮（实测：会话 13:07 收工 → 13:09 被叫醒 → 白跑一分钟）。现在：

- 重启时被波及的会话只记成「被打断」（`continuum_status` 里可见），**不进续接队列**；
- 宿主启动时只有**发起者**转为待续接；不是发起者的，就算当时真在跑也只记录、不唤醒；
- 0.9.10–0.9.13 写坏的待续接标记，第一次启动时自动清掉；
- 没有重启记录的崩溃启动仍按老逻辑恢复当时在跑的会话（2026-11-11 的「切断后再没醒」没有回退）。

### 三、设置页补上「单次比对文件上限」下拉框

`maxCompareFiles` 自 0.9.12 起就是正式配置项（schema / 默认值 / 校验 / 路由 / 持久化都通），但页面没有入口，只能手改 profile。现在它就在「重启前备份」那一组的缩进框里，排在「备份包含已安装插件」和「保留份数」之后——因为它同样是「查一遍配置有没有变」这件事的上限，跟备份开关一起生效。四档：10000 / 20000（默认）/ 30000 / 50000。值来自配置本身（`compareFilesLimitOf`），保存走 `/choice` 路由。

**原来的数字输入框存不进去，这一版修掉了**：它把 `maxCompareFiles` POST 到 `/backup-limit`——那是「保留几份备份」的路由，body 只认 `maxBackups`，于是每次保存都被服务端顶回「the copy limit must be a number」，输入框随即弹回原值。同时 `/choice` 的 no-choice 闸漏列了这个 key，只带它也会被拒。两处都修了；换成下拉框之后也没有「填一个没人要的数」这种可能。

说明文字也改了：原来只写「超过就算放弃」，读起来像「不备份了」。现在写明**超过上限只是不做比对（省时间），备份照常进行**。

### 四、备份护栏的拒绝要说清出口

恢复一份「不是从当前 profile 拷出来的」备份时，报错结尾补了一句出口：确实搬过家或改过名，就用 `verifyTarget: false` 手动恢复。自动回滚被拒时，同样的建议写进 `last-restart-verdict.json`，并在返回值里带 `hint`——否则人手只看得到一句「refusing to restore」。

### 五、文档

README 的 `forceRestartWhenBusy` 补上一句：打断是真的切断，被打断的会话只记录、不自动续接。

### 1. The backup leaves out dependencies and data, and gets much smaller

A pre-restart backup now carries **source only**: the configuration plus the plugins' own code. A plugin's `node_modules` (reinstallable from `package.json`), its `data/` (written at runtime, rebuilt on next use), `.git` and `.tmp*` are no longer copied into every backup.

Measured on this machine: one full copy went from **1,151 MB to 58 MB**, and the time spent copying dropped with it. The price, stated plainly: after restoring a locally linked plugin you need one `pnpm install`, and a plugin that keeps state in `data/` starts from empty. The plugin's own code, its manifest and the profile configuration always come back complete.

The comparison that decides "did anything change?" now uses the **same exclusion list** as the copy. The two used to disagree — dependencies and data were already excluded from the comparison but copied anyway — so "nothing changed" was decided on a smaller tree than the one actually copied.

### 2. Only the session that asked is woken

The external fix in 0.9.10 marked EVERY running conversation for recovery. On the default path (a restart waits for idle) those conversations have long finished before the restart actually happens, yet the mark was never cleared, so they were woken afterwards for a turn nobody asked for. Now bystanders are only recorded as interrupted, boot recovery wakes requesters alone, marks written by 0.9.10-0.9.13 are pruned, and crash boots still recover what was running.

### 3. A settings dropdown for `maxCompareFiles`

The key has been real since 0.9.12 (schema, default, validation, route, persistence) but the page had no control for it. It is a dropdown inside the 「back up before a restart」 group now, indented after 「include installed plugins」 and 「how many copies to keep」 — it is the same "how much work may the change check do" ceiling, so it lives with the backup switch. It offers 10000 / 20000 (default) / 30000 / 50000, seeded from the configuration itself and saved through `/choice`.

**The number box it replaced could not save at all, and this release fixes that**: it posted `maxCompareFiles` to `/backup-limit` — the route for **how many copies to keep**, whose body only carries `maxBackups` — so every save was answered "the copy limit must be a number" and the box snapped back to its old value. The `/choice` route had the mirror problem: its no-choice gate did not list this key, so a body carrying only it was refused too. Both are fixed; a short list also removes the chance of setting a value nobody wants.

The explanation changed as well: it used to say only that the comparison "gives up", which reads like "no backup". It now says plainly that **going over the ceiling only skips the comparison to save time — the backup still runs**.

### 4. The backup guard names the way out

A copy taken from another profile is still refused, but the message (and `last-restart-verdict.json` when the automatic rollback hits it) now names the way out: `verifyTarget: false`.

# Changelog

中文 / English

## 0.9.13 — 2026-11-23

中文 / English

**没发起过重启的会话，不再显示「待重启」气泡。**

中文：输入框下方那条「待重启 · 等待 N 个…」原本只看一件事——本会话在不在插件给出的「等待者」名单里。而这份名单除了真正的请求者，还把「被这次重启打断、等着重启之后自动续接」的会话一起算了进去，于是两类完全不同的事被混成了一件：**请求了重启**（所以它在等）和**被重启打断**（所以它要恢复）。后果是：重启请求那一刻正在干活、却从没请求过重启的会话，也会看到这条气泡，用户会以为是自己发起的；去点取消又被拒绝（它确实不是请求者），看起来就像气泡卡住了。本版让这份名单只包含真正的请求者。**被重启打断的会话照旧会被自动续接**——那是另一件事，记在检查点里，读的不是这份名单，所以恢复行为一点没变。

English: The "pending restart · waiting for N" pill under the composer used to depend on a single thing — whether the current session was in the "waiters" list the plugin reports. That list held not only the real requesters but also every conversation the restart had *interrupted* and would resume afterwards, merging two very different things: **asked for the restart** (so it is waiting) and **was interrupted by it** (so it will be resumed). The consequence: a conversation that happened to be working when someone else requested the restart — and never asked for anything — also saw the pill, so its user assumed they had requested it; cancelling was then refused (it is not a requester), which made the pill look stuck. This release makes the list hold the requesters only. **An interrupted conversation is still resumed automatically** — that is a different fact, recorded in the checkpoint and not read from this list, so the resume behaviour is unchanged.

## 0.9.12 — 2026-11-22

中文 / English

**重启不再每次都做一份约 972 MB 的全量备份。**

中文：重启前会先比对「配置和插件有没有变」，没变化就跳过备份、直接重启。这一步要数文件，超过上限就放弃比对、改为直接备份——而一旦放弃，就会**每次重启都全量备份**。真机上插件的依赖目录（`node_modules`）占了 22,397 个文件里的绝大部分，于是比对每次都放弃、每次重启都要复制约 972 MB、耗时约 100 秒。本版让**比对**只看插件的源码与配置（依赖是能从 `package.json` 重装的，不算「用户改动」），要数的文件降到约 1,900 个，比对恢复正常：没变化的重启不再备份，有变化的重启照常备份。比对同样不看插件运行时自己写的 `data/` 目录（dsh-codekg 往那里写检索产物）——实测中正是这样一个文件让「用户什么都没动」被判成有变化。**这里说的是每个插件自己那层依赖；profile 顶层的 `node_modules` 是 DSH 宿主自己的依赖树，它从来不在比对范围内**，所以这条豁免不可能掩盖宿主依赖的变化。**备份本身一点没缩水**——插件依赖仍然备份在内，还原后不需要再装一遍。同时新增配置项 `maxCompareFiles`（比对的文件数上限，默认 20000，可设 1000–1000000），并把浮窗那句「无法比对」改成说清原因与出路的说法。

English: A restart no longer takes a roughly 972 MB full backup every single time. Before copying, the restart compares whether the configuration and plugins changed, and skips the copy when nothing did. That comparison has to walk files and gives up above a ceiling, falling back to copying — and giving up meant a full backup on **every** restart. On the real machine a plugin's dependency directory (`node_modules`) accounted for most of the 22,397 files, so the comparison always gave up and every restart copied about 972 MB in roughly 100 seconds. This release makes the **comparison** look only at a plugin's own source and configuration (dependencies can be reinstalled from `package.json`, so they are not a user change), which brings the walk down to about 1,900 files and lets the comparison answer again: an unchanged restart skips the copy, a changed one still backs up. The comparison also ignores a plugin's own runtime `data/` directory (dsh-codekg writes its search output there) — on the real machine one such file was exactly what made an untouched profile read as changed. **"A plugin's own dependencies" is what is skipped; the profile-level `node_modules` is the HOST's own dependency tree and was never part of this comparison**, so this exemption cannot hide a change in the host's dependencies. **The backup itself is unchanged** — plugin dependencies are still included, so a restored profile needs no reinstall. A new setting `maxCompareFiles` (the file ceiling of the comparison, default 20000, settable from 1000 to 1000000) and a clearer "could not compare" card that states the reason and where to change the ceiling come with it.

## 0.9.11 — 2026-11-22

中文 / English

**修复三个干扰 DSH 自更新的机制**（Issue #1）。

中文：插件的三个机制在 DSH 自更新时会造成干扰——重启门禁把更新触发的重启拦住、重启前备份与更新器的文件替换冲突、`blockManualRestart` 把更新器的命令当成手动重启拦下。本版逐一修复：重启门禁增加 `hostUpdate` 参数在 DSH 自更新时直接放行；备份在检测到更新器缓存时跳过插件树备份；`detectManualRestart` 增加 DSH 更新器命令白名单。这三处修复确保 DSH 自更新不再被插件干扰。

English: Three plugin mechanisms could interfere with DeepSeek Harness self-updates (Issue #1): the restart gate deferred update-triggered restarts, the pre-restart backup conflicted with the updater's file replacement, and `blockManualRestart` blocked updater commands as manual restarts. This release fixes all three: the restart gate now accepts a `hostUpdate` parameter that passes immediately during self-updates; the backup skips the plugin tree when an updater cache is detected; and `detectManualRestart` gains a DSH updater command whitelist. These fixes ensure DSH self-updates are no longer disrupted by the plugin.

## 0.9.10 — 2026-11-21

中文 / English

这一版把**外部贡献者发来的四个修复**合了进来，并补上其中缺的那一半（护栏的测试）与一处会误导人的脚本默认值。

### 一、四个修复

| 缺陷 | 症状 | 修复 |
|---|---|---|
| 托管 web 上实例记录的端口是 0 | 重启其实已经成功，看门狗却判它失败，然后把重启前的快照覆盖回配置 | 宿主不提供 `getOrigin()` 时退回 `webServer.port`；宿主真的报告 0 时不编造 |
| `forceRestartWhenBusy` 从不生效 | 配了「忙碌时强制重启」，重启照样干等几分钟 | 去掉「必须已经处在 deferred 阶段」这个前置条件；强制重启在门禁记录里记 `allow` 而不是 `wait` |
| 重启只标记发起会话 | 被这次重启打断的其它会话，永远等不到自动恢复，只能手动救 | 重启前把**每个正在运行的会话**都写成待恢复；subagent 与已交接的会话不碰；`resume:false` 仍然保护其它会话 |
| 备份恢复不核对来源 | 一份合成备份可以被恢复进任何 profile（就是 2026-11-13 那次真实配置被写成三行的事故） | 恢复前比对备份 manifest 里记的来源目录，不同就拒绝，并在报错里点名两个路径 |

### 二、补上缺的那一半

- `test/restore-backup-guard.test.mjs`（新，7 项）：外来 profile 被拒绝且目标目录一个字都没写、拒绝时点名两个路径、同一 profile 照常恢复、`verifyTarget:false` 逃生门还在、没有 manifest 的老备份仍然可恢复、manifest 里没有 `profileDir` 也只有「放行」这一种结果、大小写与斜杠噪声视为同一目录。
- `guard-live-config.ps1` 不再写死某个人机器上的路径：两个参数留空时按 `DSH_PROFILE_DIR` → `DSH_HOME`+`DSH_PROFILE` → `~/.dsh/profiles/desktop` 解析，快照默认落系统临时目录。

### 三、Issue #5 剩下的两条（也收在这一版）

#6 的护栏只挡住「写回去」，报告里的另两条更根本的没修，这一版一起补上：

| 缺陷 | 症状 | 修复 |
|---|---|---|
| 记忆缓存排在环境变量前面 | 测试即使设了 `DSH_PROFILE_DIR`，读到的仍是这台机器真实的 profile——2026-11-13 那次「72 KB 配置被写成三行」就是这么发生的 | `resolveProfileDirDetailed` 改成「显式来源优先」：`DSH_PROFILE_DIR` → `DSH_HOME`+`DSH_PROFILE` → `--profile` → 记忆（缓存）→ 扫描 |
| 只给 `stateFile` 时记忆落到共享的真实目录 | 一份测试会读到这台机器的记忆，并往真实状态目录写 | `profileDirStateDir` 在只给 `stateFile` 时取它的目录，记忆跟着测试走 |

- `test/profile-dir-precedence.test.mjs`（新，4 项）：环境变量压过陈旧记忆、`DSH_HOME`+`DSH_PROFILE` 同样压过、没有显式来源时记忆仍然当缓存命中（且不扫描）、只给 `stateFile` 时记忆落在那份文件旁边。

### 四、行为变化（要知道的那一条）

恢复一份**来自别的 profile** 的备份，现在会失败并说明原因（以前是静默覆盖）。确实需要跨 profile 恢复时，传 `verifyTarget: false`。

### 1. Four external fixes

| Defect | Symptom | Fix |
|---|---|---|
| The instance record published port 0 on hosted web | The restart had actually worked, but the watchdog judged it failed and restored the pre-restart snapshot over the config | Fall back to `webServer.port` when the host does not provide `getOrigin()`; never invent a port when the host really reports 0 |
| `forceRestartWhenBusy` never took effect | Even with "force restart while busy" configured, the restart kept waiting for minutes | Drop the "must already be in the deferred phase" precondition; a forced restart is recorded as `allow` in the gate record instead of `wait` |
| Only the requesting session was marked for recovery | Other sessions interrupted by the same restart waited forever and had to be rescued by hand | Before restarting, every running session is written as pending-resume; subagents and already handed-off sessions are left alone; `resume:false` still protects other sessions |
| Backup restore did not check its source | A synthetic backup could be restored into any profile (this is the 2026-11-13 incident where a real config was overwritten with three lines) | Before restoring, compare the source directory recorded in the backup manifest; refuse when it differs and name both paths in the error |

### 2. The missing half

- `test/restore-backup-guard.test.mjs` (new, 7 checks): a foreign profile is refused and not a single byte is written to the target directory, the refusal names both paths, a same-profile restore still works, the `verifyTarget:false` escape hatch is still there, old backups without a manifest still restore, a manifest without `profileDir` only ever results in "allowed", and case / separator noise counts as the same directory.
- `guard-live-config.ps1` no longer hardcodes paths from one person's machine: when both parameters are empty it resolves the profile via `DSH_PROFILE_DIR` → `DSH_HOME`+`DSH_PROFILE` → `~/.dsh/profiles/desktop`, and the snapshot defaults to the system temp directory.

### 3. Issue #5: the remaining two (also in this version)

The guard from #6 only stops the "restore" step. The other two points from the report were more fundamental and are fixed here:

| Defect | Symptom | Fix |
|---|---|---|
| The remembered path outranked the environment variable | Even with `DSH_PROFILE_DIR` set, a test still read this machine's real profile — that is how the 2026-11-13 "72 KB config reduced to three lines" happened | `resolveProfileDirDetailed` now prefers explicit sources: `DSH_PROFILE_DIR` → `DSH_HOME`+`DSH_PROFILE` → `--profile` → memo (cache) → scan |
| Supplying only `stateFile` put the memo in a shared real directory | A test read this machine's memo and wrote into the real state directory | `profileDirStateDir` now derives the memo directory from `stateFile` when that is all it gets, so the memo follows the test |

- `test/profile-dir-precedence.test.mjs` (new, 4 checks): the environment variable outranks a stale memo, `DSH_HOME`+`DSH_PROFILE` outranks it too, the memo still works as a cache (without scanning) when no explicit source exists, and with only `stateFile` the memo lands next to that file.

### 4. Behaviour change (the one to know about)

Restoring a backup that came from a **different profile** now fails with an explanation (it used to overwrite silently). Pass `verifyTarget: false` when a cross-profile restore is genuinely intended.

## 0.9.9 — 2026-11-21

中文 / English

这一版只改**备份该拷什么**：只排除两类「能重建的」和「草稿」，其余一律照拷。

### 一、剩下的排除项：`.git` 与 `.tmp*`

| 不拷什么 | 为什么 | 本机实测 |
|---|---|---|
| `.git` | 能重新拉回来（clone/fetch） | 56.8 MB / 2955 文件（12 个插件合计） |
| `.tmp*` 工作目录 | 天生是草稿区 | 7.3 MB / 358 文件 |

### 二、依赖与运行数据留在备份里

**插件的 `node_modules` 和 `data/` 是拷的。** 本机实证：`node_modules-link/dsh-agent-teams/node_modules`
（558.5 MB / 32,253 文件）与 `node_modules-link/dsh-codekg/data`（317.0 MB / 1,022 文件）都在副本里，
而 `.git` 与 `.tmp*` 都不在——两边的判据都写进了测试。

**为什么这样定**（用户 2026-11-21 拍板）：这一版最初的草稿把这两类也排除了，一份备份降到 50.9 MB / 1839 文件；
但代价是恢复后要先跑一次 `pnpm install` 插件才能起来、`dsh-codekg` 还要重建图谱。用户明确否决了这个取舍：
**备份要能开箱即用，不是只要小**。所以一份备份回到 **928.1 MB / 35,187 文件**。

### 三、清单会说出跳过了什么

`manifest.json` 的 `skipped: [{ plugin, name, files, bytes }]` 逐条给出被排除的目录名、文件数、字节数
（是度量，不是估计——测试断言了精确值）。排除项写在明面上，不是暗示。

测试 **1253 全绿**（`test/backup-exclusions.test.mjs` 三条：判定表、副本里两棵树都在且两类都不在、
清单的条目与数字准确）。

### English

This release changes only **what a backup copies**: two buildable or scratch kinds are excluded; everything else is copied.

**1. What is left out.** `.git` (rebuildable) — 56.8 MB / 2,955 files across 12 plugins — and `.tmp*` work directories — 7.3 MB / 358 files.

**2. Dependencies and running data stay IN.** A plugin's `node_modules` and its `data/` are copied. Measured on this machine: `node_modules-link/dsh-agent-teams/node_modules` (558.5 MB / 32,253 files) and `node_modules-link/dsh-codekg/data` (317.0 MB / 1,022 files) are both in the copy, while `.git` and `.tmp*` are not — both halves are asserted in the tests.

**3. Why** (user decision, 2026-11-21): an earlier draft of this version excluded those two as well, bringing one copy down to 50.9 MB / 1,839 files — but a restore then needs a `pnpm install` before a plugin runs, and `dsh-codekg` has to rebuild its graphs on first use. The user rejected that trade outright: **a backup has to come back USABLE, not merely small.** One copy is therefore **928.1 MB / 35,187 files**.

**4. The manifest says what was skipped**: `skipped: [{ plugin, name, files, bytes }]` with real measurements (the tests assert exact values), so the exclusions are visible rather than implied.

Tests: **1253 pass** (3 in `test/backup-exclusions.test.mjs`: the predicate table, both kept trees present plus both exclusions absent in the copy, and exact manifest counts).

---

## 0.9.8 — 2026-11-18

中文 / English

这一版收了三处判据。胶囊那行的「已停泊 {n} 个 goal」原来把历史上早就恢复过、乃至你自己收回的目标也算进去（同一时刻旧口径 16 条、新口径 0 条）；「收工关机」的意图被清掉时不留任何痕迹，过了一夜就说不清是谁、什么时候、为什么清掉的；`POST {prefix}/sleep` 的 arm / cancel 只看「来自本机就放行」，本机上任何一个程序都能替你按下关机。三处都只改判据——界面文案一个字节没动，GET 与成功回包的形状也没动。

### 一、胶囊计数：只数「这一轮真的被本插件停掉、至今还没恢复」的目标

**原来错在哪**：胶囊那行 `· 已停泊 {n} 个 goal，重启后自动继续` 的 n 统计的是「历史上被停过的一切」，其中两类根本不该算：已经恢复过的（`resumedAt` 非空）、以及你自己收回的（`tookBackAt`）。实测同一时刻旧口径 16 条、新口径 0 条——屏幕上写着 16，真实待续的却是 0。

**现在**：只数「本进程这一轮被本插件停掉、且至今还没恢复」的目标。

**边界**：文案与 locale key 一律未变，还是 `· 已停泊 {n} 个 goal，重启后自动继续`（n 可以为 0）；变的是 n 的取数口径，不是这句话本身。

### 二、关机留痕：关机意图被清掉时留一条 last-sleep.json

**原来错在哪**：「收工关机」的意图被清掉后什么都不留，第二天只能猜：是谁清掉的、什么时候清掉的、当时那个倒计时还剩几秒。

**现在**：意图被清掉时，向宿主状态目录写一条 `last-sleep.json`，四个字段：`at`（什么时候）、`reason`（为什么）、`armedAt`（什么时候布防的）、`countdownSeconds`（当时设的倒计时）。写留痕是在「清除意图」之后单独一步做的。

**边界**：写留痕失败只记一条 warn，**不影响「清除意图」这条主流程**——意图照样被清掉，绝不会因为留痕写不进去就把用户的关机意图留在那里。

### 三、关机接口鉴权：POST /sleep 的 arm / cancel 必须由宿主连接服务认可

**原来错在哪**：`POST {prefix}/sleep` 的 arm 与 cancel 靠「来自本机就放行」判断。本机上任何一个程序都能调到这个接口，等于让它替你按下关机。

**现在**：arm 与 cancel 改为「必须由宿主连接服务认可」。连接服务明确拒绝 → `403`，body 是 `{"ok":false,"error":"not-admitted"}`。

**边界**：没有连接服务的旧部署降级为本机放行，并写一条含 `connection` 的 warn——这是刻意的兼容降级，不是鉴权通过。GET 的行为、405 + `allow: GET, POST`、JSON content-type 校验、`unknown-action` 的 400、成功回状态载荷，全部不变。

测试数 **1241 → 1250**（新增 9 条），全部通过（1250 通过 / 0 失败 / 0 跳过，退出码 0）。

### English

This release tightens three decisions. The capsule line counted goals that had already been resumed — and goals you took back yourself — so it read 16 while nothing was actually pending. Clearing a shutdown intent wrote nothing down at all, so the next morning nobody could say who cleared it, when, or why. And `POST {prefix}/sleep` admitted `arm` / `cancel` from any local program, because "it came from this machine" was the only test. All three change the decision only: no wording of the UI changed, and neither did the shape of the GET response or of a successful reply.

#### 1. The capsule counted goals that were already back

**What was wrong**: the `n` in `· 已停泊 {n} 个 goal，重启后自动继续` counted "everything this plugin ever stopped", including goals that had already been resumed (`resumedAt` set) and goals you took back yourself (`tookBackAt`). Measured at one instant: 16 by the old rule, 0 by the new one — the screen said 16 while nothing was actually pending.

**Now**: it counts only the goals that **this process stopped in this round and that have not been resumed since**.

**Boundary: the wording and the locale key did not change.** The line is still `· 已停泊 {n} 个 goal，重启后自动继续` and `n` may still be 0; only the way `n` is counted changed.

#### 2. Clearing a shutdown intent left no trace

**What was wrong**: when the "wrap up and shut down" intent was cleared, nothing was written down — the next morning there was no way to tell who cleared it, when it was cleared, or how many seconds the countdown had left.

**Now**: clearing the intent writes one `last-sleep.json` into the host state directory with four fields: `at` (when), `reason` (why), `armedAt` (when it was armed) and `countdownSeconds` (the countdown that was set). The trace is written after the intent has been cleared, as its own separate step.

**Boundary: a failed trace write never blocks the main flow.** If the file cannot be written, only a warn is logged; the intent is still cleared — a shutdown intent is never left in place because the trace could not be saved.

#### 3. The sleep route now needs the host's connection service

**What was wrong**: `arm` and `cancel` on `POST {prefix}/sleep` were admitted by the "it came from this machine" rule, so any local program could press the shutdown button for you.

**Now**: both actions must be admitted by the host's connection service. When the connection service explicitly refuses, the route answers `403` with `{"ok":false,"error":"not-admitted"}`.

**Boundary: old deployments without a connection service keep the loopback rule.** They are admitted as before and a warn containing `connection` is logged — a deliberate compatibility fallback, not a passed authentication check. The GET behaviour, the 405 with `allow: GET, POST`, the JSON content-type check, the 400 `unknown-action` and the successful status payload are all unchanged.

Tests **1241 → 1250** (9 new), all passing (1250 passed / 0 failed / 0 skipped, exit code 0).

---

## 0.9.7 — 2026-11-13

这一版重做了「谁该被缴械 / 谁该被唤醒 / 什么相位算什么状态」这一整套判据：把依据从**过程量**（可变时间戳、活目标的瞬时态）换成**归属量**（这条记录是哪一轮写的、后来谁把它 arm 回去的）。它修掉三个各自独立的真机 bug，补上审计查出的五处覆盖空洞，并把「恢复尝试预算」从按会话终生计改成按开机周期计。

### 一、重启后目标被缴械却不恢复（修正）

**原来错在哪**：开机认领时用 `restart.requestedAt` 当「本轮重启周期」的身份（`if (at < requestAt) continue`）。这个字段会被后来的请求者整体替换 `state.restart`、也会被 `defer_seconds` 推到未来，于是**先发生的缴械被判成历史旧账**，进不了恢复队列——开机连恢复都不尝试。现场反证：若该字段还是首个请求者的时间，同一条记录就会被认领。

**现在**：周期身份改用**归属量** `restartCycleStartedAt`（每次新周期写一次，谁都不许改写），时间戳只留 24 小时兜底。

### 二、排队期每 3 秒把已被重新 arm 的目标再缴一次（修正）

**原来错在哪**：`disarmBlockingGoals` 每 3000ms 扫一遍忙会话，而 `selectGoalDisarms` 按设计只看活目标、显式不让 checkpoint 记录否决；被重新 arm 的目标下一个 tick 又挨一刀，覆盖写时还把 `reason` 抹掉、`resumedAt` 清成 null，界面上永远显示「已暂停」。

**现在**：记录里写 `reason` / `cycle` / `goalRevision` / `tookBackAt`；**用户手动 arm 回来的目标记为「夺回」**，本轮排队不再缴它。

### 三、目标已完成的会话每次开机都被叫醒（修正）

**原来错在哪**：`GOAL_STOPPED_PHASES` 少了 `complete`，于是「目标做完了」被当成「还有待办」，每次开机都排一条续跑消息。真机证据：一个会话跑到第 176 轮。

**现在**：`complete` 归入「停住」。但**不一刀切**——另加 `pendingSource` 区分待办来历：

| 待办来历 | 目标 complete 时 |
|---|---|
| `boot-interrupted` / `restart-requested`（**用户那一轮被打断**） | **仍然续跑**：目标没活儿不等于用户那条消息有答案 |
| `adoption` / `disposed`（目标侧，没有东西可给回） | 保持安静 |

老状态文件没有这个标记时按记录推导：有缴械/停放记录 ⇒ `adoption`，否则 ⇒ `boot-interrupted`。

### 四、恢复尝试预算改为按开机周期计（修正）

**原来错在哪**：`resumeAttempts` 只在 `markPendingResume` 与 `recoverNow(force)` 里重置。一个**开机时没在跑、之后也没有新待办**的会话永远拿不到重置机会，一次临时故障（别的插件崩了一次）就把它的恢复能力永久废掉——代码自己的注释却写着 `At-most-once per boot`。真机证据：一个会话两次尝试都撞在别的插件的 `read_image` 重复注册错误上，之后两天再没被尝试过。

**现在**：`beginBoot` 给每个会话一份新预算；预算用光时**不再清 `pendingResume`**（清了的话下一个开机的新预算无处可用）。代价是有意选的：**永久坏掉的会话每次开机再试最多 2 次，代价有界、失败原因一直可见；而永久丢弃一个可恢复的会话是静默的数据丢失。**

### 五、人工恢复的目标不再被二次缴械（修正）

**原来错在哪**：`isGoalTakenBackByUser` 见到 `resumedAt` 就返回 false（注释写着「插件自己还回去的目标可以被再次缴械」）。可人工恢复（`continuum_recover_now`）只写 `resumedAt`、不写 `tookBackAt`，于是**人点的恢复 3 秒后就被打回**。真机证据：09:19:41 恢复成功，09:22:14 又被缴械。

**现在**：人工入口成功后补写 `tookBackAt` ⇒ 立刻被认成「人的介入」⇒ 重启前不再被缴械。开机自动恢复仍只写 `resumedAt` ⇒ 新周期照常可以再缴。

界面上：胶囊出现「· 目标被手动恢复，不再停止」，tooltip 说明「被停止的目标已被人工恢复，插件不再二次停止，需人工停止」。

### 六、缴械时机：请求者还没停就不缴别人（修正）

**原来错在哪**：重启排队期间，3 秒轮询对**所有正在跑的会话**缴械。可发起重启的会话自己还在跑时，重启根本不可能执行，这时候缴别人**一点用都没有**——只会让没发起重启的会话白等（现场等了 28 分钟）。

**现在**：从 `restart.requesters` 取请求者集合，**只要还有请求者在跑就一条都不缴**（返回 `skipped: 'requesters-still-running'`）；等它们全停了才开始缴「没发起重启」的会话。请求者自己「请求那一刻当场缴械」的行为**不变**——那是主代理自己控制何时停。

界面上：废弃「· 被某个自动续跑的 goal 占着」，统一用「· 已停泊 {n} 个 goal，重启后自动继续」（n 可以为 0，覆盖从 0 到全部停泊的全过程）。

### 七、历史遗留被锁死的 goal 可以被人工解锁（新增）

**原来错在哪**：24 小时年龄上限把老记录挡在自动认领之外（这是对的），但**手动恢复也一起被挡住了**——`recoverNow` 只认 `pendingResume`，而这些记录早被清成 false ⇒ 用户点了没反应，返回 `no-pending-recovery`。

**现在**：手动点名恢复时，只要该会话有一条**插件自己写的**缴械记录（`restart-queued` / `restart-blocking`、未 resumed、当前不在跑），就当作待恢复处理。

**三条边界**（一条都不越）：

- **插件绝不主动恢复**：自动认领路径与 24 小时上限一个字没改。
- **不碰用户主动暂停的**（`parkedGoals`）：那是用户停的，不是插件锁的。
- **不解锁没有 `reason` 的上一代记录**：那不是插件锁的。

### 八、覆盖补齐与文案（新增）

审计（只读）把「相位 × 来源」5×5 表摊平后发现的空洞，逐格补上行为用例：`U1`（complete × restart-requested 仍续跑）、`U2`（complete × disposed 仍续跑，两处自相矛盾的注释改成同一口径）、`U3`（相位快照陈旧时的取舍，只钉现状不改行为）、`U4`（老文件的来源推导改成「更近者胜出」）、`U5`（blocked 走恢复层保持安静、phase 缺失仍 fail-closed）。

测试数 **1191 → 1232**，全部通过。

### 九、自己发起重启的会话，不该被暂停的目标一起憋死（修正）

**原来错在哪**：`shouldStayQuiet()` 第一条就是 `if (isGoalStopped(goal)) return true`——目标 `paused` / `blocked` 就一律安静，**把「这次重启是谁要求的」这个已有的信息整个盖掉了**。可 `PENDING_SOURCES` 里早就写着 `restart-requested` 的含义是「**这个会话自己**要求了重启」：一个会话不会无缘无故在干活干到一半时要求重启，它要求重启，就是希望重启完继续。

真机证据：`session-0cde21f1` 的 `pendingSource` 正是 `restart-requested`，但它的目标处于 `paused`，于是开机判成 `goal-stopped` / 「the user stopped this goal: the session stays quiet」，把它要求重启去继续的活吞了。

**现在**：`shouldStayQuiet()` 先看来源——`restart-requested` 直接返回「不必安静」，不再因目标相位短路；其余来源（`boot-interrupted` / `adoption` / `disposed` / 缺失）行为**一个字没变**。

**边界：唤醒 ≠ 继续目标。** 这条只让会话能接着说话，**不会**把暂停的目标重新武装——重新武装的三个分支都要求 `phase === 'active'`，`paused` 目标永远走不到那里，不会产生新的目标轮。**用户自己暂停的目标仍然是暂停的。**

| 目标相位 | 谁发起这次重启 | 结果 |
|---|---|---|
| `paused` / `blocked` | **它自己** | **会话被唤醒**（目标仍暂停） |
| `paused` / `blocked` | 别人 | 保持安静（原行为） |
| `active` | 任何人 | 恢复/重新武装（原行为） |
| `complete` | 看来源（U1/U2 的既有口径） | 不变 |

测试数 **1232 → 1241**（新增 9 条），全部通过。

### English

This release reworks the whole "who gets disarmed / who gets woken / which phase counts as stopped" set of judgements: it moves the evidence from **process quantities** (mutable timestamps, the momentary state of a live goal) to **ownership quantities** (which restart cycle wrote this record, and who armed the goal back afterwards). It fixes three independent real-machine bugs, closes five coverage holes found by an audit, and changes the resume-attempt budget from "once per session, for ever" to "once per boot cycle".

#### 1. A goal disarmed by a restart was never resumed (fix)

**What was wrong**: boot adoption used `restart.requestedAt` as the identity of "this restart cycle" (`if (at < requestAt) continue`). That field is replaced wholesale when a later requester rewrites `state.restart`, and `defer_seconds` can push it into the future, so a disarm that happened *earlier* was judged an old leftover and never entered the resume queue — boot did not even try.

**Now**: the cycle identity is the ownership quantity `restartCycleStartedAt` (written once per cycle, rewritten by nobody); the timestamp survives only as a 24-hour fallback.

#### 2. The 3-second loop disarmed a goal again right after it had been re-armed (fix)

**What was wrong**: `disarmBlockingGoals` scans busy sessions every 3000 ms, and `selectGoalDisarms` deliberately looks only at live goals and never lets a checkpoint record veto it — so a goal the user had armed back was disarmed again on the next tick, and the overwrite wiped `reason` and nulled `resumedAt`, leaving the UI saying "paused" for ever.

**Now**: records carry `reason` / `cycle` / `goalRevision` / `tookBackAt`; **a goal armed back by hand is recorded as taken back** and is not disarmed again during that queueing round.

#### 3. Sessions whose goal was complete were woken on every boot (fix)

**What was wrong**: `GOAL_STOPPED_PHASES` lacked `complete`, so "this goal is done" read as "there is still work pending" and every boot queued a continuation. Real-machine evidence: one session reached round 176.

**Now**: `complete` counts as stopped — but not blindly. `pendingSource` decides:

| Where the pending work came from | Goal complete |
|---|---|
| `boot-interrupted` / `restart-requested` (**the user's own turn was interrupted**) | **still resumes** — a finished goal does not mean that message got an answer |
| `adoption` / `disposed` (goal side, nothing to hand back) | stays quiet |

Old state files without that marker derive it from the records: a disarm/park record means `adoption`, otherwise `boot-interrupted`.

#### 4. The resume-attempt budget is now counted per boot cycle (fix)

**What was wrong**: `resumeAttempts` was reset only by `markPendingResume` and `recoverNow(force)`. A session that was not running at boot and had no new pending work never got a reset — one transient failure (another plugin crashing once) permanently destroyed its ability to recover, while the code's own comment claimed `At-most-once per boot`.

**Now**: `beginBoot` hands every session a fresh budget; an exhausted budget **no longer clears `pendingResume`**. The cost is deliberate: **a permanently broken session is retried at most twice per boot — bounded, with the reason always visible; permanently dropping a recoverable session is silent data loss.**

#### 5. A goal recovered by hand is no longer disarmed again (fix)

**What was wrong**: `isGoalTakenBackByUser` returned false as soon as `resumedAt` was set (its comment said a goal the plugin handed back may be disarmed again). But a manual recovery (`continuum_recover_now`) wrote only `resumedAt`, never `tookBackAt`, so **a human recovery was undone 3 seconds later**. Real-machine evidence: recovered at 09:19:41, disarmed again at 09:22:14.

**Now**: the manual entry also writes `tookBackAt`, so the recovery is read as "a human intervened" and the goal is not disarmed before the restart. The automatic boot recovery still writes only `resumedAt`, so a new cycle may disarm it as before.

UI: the capsule shows "· 目标被手动恢复，不再停止", and the tooltip explains that the goal was recovered by hand and the plugin will not stop it a second time.

#### 6. Disarm timing: nobody is disarmed while a requester is still running (fix)

**What was wrong**: while a restart was queued, the 3-second loop disarmed **every running session**. But while the requesting sessions themselves are still running the restart cannot execute at all, so disarming anybody else achieves nothing except making sessions that never asked wait (28 minutes on the real machine).

**Now**: the requester set comes from `restart.requesters`; **as long as one requester is still running nothing is disarmed** (`skipped: 'requesters-still-running'`), and only once they have all stopped does the plugin start disarming sessions that did not ask. The requester's own "disarm at the moment it asks" is **unchanged** — that is the main agent deciding when to stop by itself.

UI: "· 被某个自动续跑的 goal 占着" is gone; one sentence covers everything, "· 已停泊 {n} 个 goal，重启后自动继续" (n may be 0).

#### 7. A legacy locked goal can be unlocked by hand (new)

**What was wrong**: the 24-hour age cap correctly keeps old records out of automatic adoption, but it blocked **manual** recovery too — `recoverNow` only looked at `pendingResume`, which those records had long been cleared to false, so a user clicking recover got `no-pending-recovery`.

**Now**: a named manual recovery accepts a disarm record **written by the plugin itself** (`restart-queued` / `restart-blocking`, not resumed, not currently running) and treats it as pending.

**Three boundaries**, none crossed:

- **The plugin never recovers on its own**: the automatic adoption path and the 24-hour cap are untouched.
- **Goals the user paused themselves** (`parkedGoals`) are not touched — those were stopped by the user, not locked by the plugin.
- **Records without `reason` from the previous generation are not unlocked** — those were not locked by the plugin either.

#### 8. Coverage and wording (new)

The audit (read-only) flattened the 5×5 "phase × source" table and filled the holes with behaviour cases: `U1` (complete × restart-requested still resumes), `U2` (complete × disposed still resumes; two contradictory comments now say the same thing), `U3` (what wins when the phase snapshot is stale — pinned as-is, behaviour unchanged), `U4` (deriving the source for old files now takes the nearer of the two), `U5` (blocked stays quiet through the resume layer; a missing phase still fails closed).

Tests **1191 → 1232**, all passing.

#### 9. A session that asked for the restart is not held hostage by its own paused goal (fix)

**What was wrong**: the first line of `shouldStayQuiet()` was `if (isGoalStopped(goal)) return true` — a `paused` / `blocked` goal meant "stay quiet" regardless of **who asked for this restart**, even though `PENDING_SOURCES` has always said `restart-requested` means "**this** session asked for the restart itself". A session does not ask for a restart halfway through its work for no reason; asking means it wants to continue afterwards.

Real-machine evidence: `session-0cde21f1` had `pendingSource` = `restart-requested` while its goal was `paused`, so boot judged it `goal-stopped` ("the user stopped this goal: the session stays quiet") and swallowed the work it had asked to continue.

**Now**: `shouldStayQuiet()` looks at the source first — `restart-requested` means "no need to stay quiet" and no longer short-circuits on the goal phase; every other source (`boot-interrupted` / `adoption` / `disposed` / missing) behaves exactly as before.

**Boundary: waking the session is not continuing the goal.** This only lets the session talk again; it does **not** re-arm a paused goal — all three re-arm branches require `phase === 'active'`, so a `paused` goal never reaches them and no new goal round is produced. **A goal the user paused stays paused.**

| Goal phase | Who asked for this restart | Result |
|---|---|---|
| `paused` / `blocked` | **itself** | **the session wakes** (the goal stays paused) |
| `paused` / `blocked` | somebody else | stays quiet (unchanged) |
| `active` | anyone | resume / re-arm (unchanged) |
| `complete` | by source (the U1/U2 rule) | unchanged |

Tests **1232 → 1241** (9 new), all passing.

---

## 0.9.6 — 2026-11-11

这一版给「重启前等什么」补上了两个**装插件**的信号（市场在装、插件目录在动），并修掉了它们带来的四处判据缺陷：
关机闸的目标判定、市场阻塞的上限、设置页三个新键存不下、开机时被缴的目标收不回来。另有两处小修、两轮设置页重排
（默认改成后台运行）、关机倒计时默认值 20 → 10 秒，以及文档对齐。

### 一、市场安装探测：重启与关机都等市场装完（新增）

**问题**：市场（`dshmarket`）装/升级插件时，它的 pnpm 还在跑、后面还有重定向与校验——此时把宿主重启了，留下的是**装了一半的插件**。以前的闸门根本不知道有这回事。

**现在**：闸门会问市场一句「你在装东西吗」。

- 一次**只读**的 `GET`（本宿主自己的状态路由 `/dsh-market/status`；`marketStatusUrl` 可以指到别处）。不带头、不重试、不写任何东西。
- `busy` 或 `active` 就是「在装」；**读不到的答复一律算「没在装」**——超时、404（市场压根没装）、非 2xx、body 不是一个对象，全都按「没在装」处理，重启照旧往下走。**看不见的探针绝不能拿宿主当人质。**
- 一次探针最多 **800 毫秒**（`marketProbeTimeoutMs`：可以调短，不能调过 800）；等待期间每 **1500 毫秒**问一次（`marketProbeIntervalMs`）。
- 市场说「装完了」之后**还再等 15 秒**（`marketInstallCooldownMs`），跨过它队列里两次操作之间的空档。
- **收工关机用同一套判据**：关机把一次安装拦腰截断，比重启还狠。
- 界面上：重启胶囊上出现一颗药丸「· 等插件市场装完插件后再重启」，侧栏小圆点的 tooltip 说同一句话（两处读的是同一个字段，不会各说各话）。

### 二、插件目录看门狗：不走市场的安装也看得见（新增）

**问题**：市场探针只知道市场自己报告什么。手工装的插件（终端里 `pnpm add`、或宿主自己的插件管理器）**从不碰市场的 busy 标志**，闸门于是看着「没在装」把那次安装拦腰切断——2026-11-10 丢掉 dsh-mnemon 就是这么来的。

**现在**：第二个信号，与市场无关。插件盯住 profile 目录里**装一次一定碰、日常使用不会碰**的东西：

- `package.json`（加/删依赖）、`pnpm-lock.yaml`（几乎每次安装都会重写它）、`node_modules`（它自己的 mtime 加上条目数）。
- 判据是「**指纹还在动**」：最后一次变动距今不到 `pluginFilesStableMs`（默认 15 秒）就算「还在变」。这不是滑动的「最近有人改过」窗口，所以误报会在最后一次真实变动之后自己消失。
- 一段变动最多挡 `pluginFilesMaxBlockMs`（默认 5 分钟），**卡死的安装不会把宿主永远钉住**。
- 状态**只在内存里**：重启后重新取一次基线。持久化反而会误报——宿主自己启动时也会动 `node_modules`（本地插件是热挂载的），存下来就会变成「新进程拿旧指纹比」的自锁。
- 界面上：重启胶囊上出现一颗药丸「· 等插件装完再重启」。

### 三、关机闸的目标判定：只拦真正在跑的目标（修正）

**原来错在哪**：`goalBusySessions` 读的是 `goal.activated === false` / `goal.active === false`——宿主**从来不设这两个布尔量**，判据恒为 false，于是**暂停的（`paused`）与被缴的（`disarmed`）目标全被当成「在跑」**，关机永远关不成。

**还有一处更硬的**：`apply()` 直接引用了不在它作用域里的 `goalBusySessions`（那个闭包在 `createRuntime()` 内部），每次调用抛 `ReferenceError: goalBusySessions is not defined`，被 `sleepGate` 的 try/catch 吞掉 → 目标列表永远是空的 → **关机闸的目标分支是死代码**。真症状不是「永远拦死」，而是**「拦不住」**：机器会在目标跑到一半时直接关掉。列表现在挂在 runtime 上（`runtime.busyGoals`），`apply` 通过 runtime 取。

**现在怎么判**（`lib/lifecycle.js` 新增两个纯函数 `isGoalRunning` / `selectBusyGoals`，按**真实字段**判）：

| 条件 | 算不算「在跑」 |
|---|---|
| `phase` ∈ {`paused`, `blocked`, `complete`, `completed`, `done`} | 不算 |
| `activation !== 'armed'`（被缴了） | 不算 |
| `roundsStarted >= maxGoalRounds`（轮次用完） | 不算 |
| 其余（武装着、没到终态、还有轮次） | 算，挡住关机 |

探测抛错仍然 **fail-open**（不拦）——判不出来的时候不拿机器开玩笑。

### 四、市场阻塞有了上限：读不到市场不再无限期挡路（修正）

**原来错在哪**：`applyMarketSample` 在探针不可达时**保留**上一次的 busy，而 `marketInstallStatus` 见到 `busy === true` 就返回「正在安装」而且**没有时限**——市场答过一次 busy 之后不再答，重启与关机就被一个**早就结束**的安装永久挡住。这与本模块自己的口径（「看不见的探针不能拿宿主当人质」）正好相反。

**现在**：`marketInstallStatus` 先看 `current.reachable`。最后一次采样不可达时，这个 busy 只是「**记忆**」，只在本轮冷却窗口（`INSTALL_COOLDOWN_MS`，默认 15 秒）内保留，超出即按「没在装」处理（reason `idle`）。窗口从**最后一次市场说 busy 的时刻**算——**沉默不会延长它**。

### 五、设置页的三个新键现在能存下（修正）

**原来错在哪**：`pluginFilesWatch` / `pluginFilesStableMs` / `pluginFilesMaxBlockMs` 三个控件一直画在设置页里、也确实 POST 到 `/choice`，但后端**三处都不认它们**：

- 路由白名单没有它们 → body 里只有它们时落 `400 no-choice`；
- `changes` 组装没有它们 → 就算路由认了也不往下带；
- `persistConfigChoice` 没有它们的分支 → **路由收到了也在这里被丢掉**。

**现在**：三处都补上，并加上与 schema 一致的校验——开关必须是布尔，两个时长必须是**有限且不小于 0** 的毫秒数。非法值回 400，而且**一行都不写**（profile 行零写入）。`normalizeConfig` 也加了钳制：手改过的 profile 行不能把看门狗改坏（非布尔 → true；非有限或负数 → 默认值；否则取整）。

**顺带**：这四个「设一次就不再改」的选项（三个新键 + `restartWindow`）从原来那组里搬出来，进了设置页的**「更多设置」**块（**默认收起**），免得上面那组越来越长。界面这一轮的完整变化见第八节。

### 六、开机时被缴的目标会被收养回来（修正）

**原来错在哪**（三处）：

- `adoptDisarmedGoals` 读 `state.lastRestart.requestedAt` 兜底，而那个字段不在 `TOP_LEVEL_KEYS` 里——**读盘即丢、也从没写过**，是一条永远不可能成立的分支。现在只认 `state.restart.requestedAt`。
- `entry.contextOverflow === true` 改成对象判断（实际存的是 `{ over: true, … }` 对象，旧判据恒为假）。
- 最要紧的是**顺序**：开机流程原来**先算计划、后收养**，而计划只看**已经带着 `pendingResume`** 的会话——`plan.recover === false` 会在收养有机会跑之前就结束开机。一个「唯一待办是被这次重启缴掉的目标」的会话**根本不会被恢复**，只能等谁手敲 `recover_now`。现在收养在前、计划在后（新增 `bootRecoveryPlan`），开机自己就把这种会话恢复起来。

### 七、两处小修

- **链接型插件也看得见**：`readFingerprint` 的指纹原来只有 `package.json` / `pnpm-lock.yaml` / `node_modules` 三项，而用 `link:`（或 junction）装的插件只碰 profile 旁边的 `node_modules-link`，那三个被看路径**全都不变**——看门狗对这类安装**完全失明**。指纹现在把 `node_modules-link` 也算进去。
- **装完一段就清标记**：`sampleFingerprint` 的 `firstChangeAt` 原来**永不清零**（上限放行之后，那条「这一段的起点」在进程余生命里一直有效），于是**上限一旦放行，后面每一次安装都拿那个旧时间戳比、一秒起就超上限**——看门狗从此不再管事。现在这一段结束（静默超过 `stableMs`，或被上限放行）就清零，下一次变动是**全新的一段**。

### 八、设置页重排 + 默认改成后台运行（界面）

这一轮只动界面与默认值，不碰重启/关机的判定。

**一行一件事。** 每一节都改成「**标题在左、控件在右**」，标题不再和控件挤在同一行里当说明；每行原本那一长串解释统一收进**「查看说明」**折叠，不点就只看标题和控件——页面从一堵字墙变成能扫的清单。凡是「开 / 关」的行，控件是**滑动开关**（勾选框仍是真正的控件，键盘和空格照旧能用），不再是勾选框的样子。

**「更多设置」独立成块。** 它原来是「重启相关设置」组最下面的一段，现在是自己的一节，位置在**「关机相关设置」之后、「遇到问题」之前**，**默认收起**。里面四行：重启命令脚本运行方式、插件目录看门狗开关、以及看门狗的两个时长。

**两个时长从输入框改成下拉。** 让人手打毫秒数是个坏主意：

| 行 | 选项 |
|---|---|
| 等待插件没有文件改动多少秒，就算装完（`pluginFilesStableMs`） | 5 / 10 / 15 / 30 / 60 秒 |
| 最多等插件安装多久（`pluginFilesMaxBlockMs`） | 5 / 10 / 30 / 60 分钟 |

一个**不在选项里**的值不会被悄悄改写：它会作为**「当前值」**出现在下拉框里，老配置照旧生效，直到你自己选一个。

**两项标题带上主语，两项成了从属项。** 标题从「安静多久才算装完」这种没主语的写法，改成「等待插件没有文件改动多少秒，就算装完」「最多等插件安装多久」；开关那行是「装插件时先不重启、不关机」。两个时长**缩进画在开关下面**、并画一条淡竖线，一眼看出它们归上面那个开关管；开关关掉时两项**变灰、下拉不可用**，开关那行自己也写着「关掉上面那个开关时，这两项不起作用。」

**「上次重启」那一行撤掉了。** 后台模式是无声的，所以以前专门有一行显示上次真正用的是哪个拉起方式（`wscript`、PowerShell 回落、前台窗口）。它现在不占设置页的地方了——**信息没有消失**：宿主照旧在状态数据和诊断信息里报 `lastLaunch`，只是不在页面上单开一行。

**重启命令脚本的运行方式默认改成后台。** 那行标题也从「辅助脚本的运行方式」改成「**重启命令脚本运行方式**」，选项写清后果：*前台运行（会短暂出现一个窗口）* ／ *后台运行（不出现窗口，也不抢焦点，默认）*。默认值从 `foreground` 变成 `background`（`index.js` 的 schema 与 `DEFAULTS` 都是 `background`，`normalizeConfig` 只把**显式的 `foreground`** 留在前台，缺键或读不懂才回落到后台）——**老配置里已经显式选过前台的仍然保持前台**。重启的其它环节一处没动：宽限等待、空闲闸、杀整棵进程树、清 cookie、拉起、看门狗的先后与错误码语义都不变；这台机器不让运行这类小脚本时，照旧改用隐藏的 PowerShell 并写进重启报告。

### 九、设置页第三轮：备份信息、从属关系、分钟档位（界面）

**「备份说明」有了自己的名字：「备份信息」（`settings.backup.section`）。** 它以前和页面上其它每一行的说明一样也叫「查看说明」——同一个页面上十几处「查看说明」，点开一个是这一行的解释、点开另一个是一整块备份列表，读的人没法从标题知道会展开什么。折叠里的内容一字没动：几份、占多少空间、什么时候会备份、每份带时间与「回退到这一份」按钮、备份路径。它仍然**默认收起**，只有「这次启动是系统回滚过」时自己展开并在标题上写明——回滚是唯一不能藏起来的事。

**「备份包含已安装插件」成了「重启前备份」的从属行。** 它只在上面那个开关开着时才有意义，所以现在画成那个开关的子项：缩进在它下面、跟一道和看门狗两档同样的淡竖线；「重启前备份」关掉时它**变灰、开关不可用**（宿主也不会去读它），它自己也写着「关掉上面那个开关（重启前备份）时，这一项不起作用。」

**「最多等插件安装多久」的档位改成 5 / 10 / 30 / 60 分钟**（`PLUGIN_FILES_MAX_CHOICES` 只剩这四个值，原来那档 1 与 3 分钟删掉——最短就是 5 分钟）。秒那一行仍是 5 / 10 / 15 / 30 / 60 秒。一个**不在档位里**的旧值不会被改写：它以「当前值」出现在下拉框里，照旧生效，直到你自己选一个。

**控件列加宽了。** 行栅格从 `… 220px` 改成 `… 260px`，下拉最小宽 200 px——「后台运行（不出现窗口，也不抢焦点，默认）」这类长选项因此完整显示，不再被旁边的标题挤断成两行。

### 十、关机倒计时默认值 20 → 10 秒（默认值）

**只改默认值**：`DEFAULT_COUNTDOWN_SECONDS`（`lib/sleep.js`）20 → 10，档位 `0 / 10 / 20 / 30 / 60` 与「0 = 立即关机」的语义一个字没动，`/choice` 的取值校验也没变。

**它只决定「从没设置过这一项」的实例拿到什么。** 三处消费点（schema 的 `.default(...)`、`DEFAULTS`、控制器兜底）都只读这一个常量，没有第二处硬编码 20；profile 里已经显式存过 `20` / `30` / `60` 的实例，读到的仍是自己的值——**这里不做迁移、也不覆写**。`snapCountdownChoice` 的四个回落分支（非数字、空串、null/undefined、NaN）跟着从 20 变 10。

**降级环境里选过的秒数以前读不回来（修缺陷）。** `configEditor` 服务不可用时，`persistConfigChoice` 会把选中的秒数写进 `install-choice.json`，`readInstallChoice` 也读得出来——但**没有任何 resolver 把它接进生效值**，于是「选过、写进了文件、重启后又变回默认」。现在照备份三项的写法新增 `resolveCountdownSeconds(rawConfig, stateDir)`：**profile 行 > `install-choice.json` > 内置默认**，返回 `source` 标明来源。两处刻意的不对称：行里的旧值仍按老规则就近取档（`15` → `20`），文件里的值**只认档位**（手可改的 JSON，`"30"` / `NaN` / `15` / `-5` 一律忽略、回落到下一级，不猜也不抛）。设置页浏览器端的兜底常量也同步改成 10，并加了一条「浏览器兜底必须等于 `lib/sleep.js` 的默认值」的测试，防止两处各说各话。

### 十一、备份两组说明重写 + 「保留份数」挪成从属项（界面）

这一轮只动文案与行的位置：备份怎么做、超出怎么删、回退怎么点，判定一处没改。

**「重启前备份」的说明改成说清它实际怎么干活**：每次重启前先比对 DSH 配置和它下面两行覆盖的插件，**有变化才新建一份存档、没变化就沿用最近那份**；**默认保留 2 份**，超出自动删最旧的；份数在下面的**「保留份数」**里改；**关掉这个开关时不做比对，也不产生存档**；存档**不会自动还原**，要回退去**「备份信息」**里点。

**「备份包含已安装插件」的说明分成三类**，因为这三类在代码里本来就是分开处理的：

| 这一类 | 怎么处理 |
|---|---|
| **你自己写的插件**（`lib/backup.js` 里的 `link`：手写在本地目录、以链接方式装） | **连文件一起拷**，回退时能原样还原 |
| 从线上下载后**又本地改过（做过本地化）**的插件（`localized`：其实是 npm 插件，但在这台机器上改过、带 `.git`） | **连文件一起拷**，回退时能原样还原 |
| 其余**原样安装的线上第三方插件**（`thirdParty`） | **只记下名字和版本，不拷文件**；这些由插件作者维护，出问题重装一次即可 |

这不是把三类「说成」分开：`lib/backup.js` 里 `localized` 与 `link` 都会被拷进各自的目录，而 `thirdParty` 在 manifest 里只有 `name` 与 `version` 两个字段。

**「保留份数」从「备份信息」折叠里挪出来了**，现在是**「重启前备份」下的第三行从属项**——与「备份包含已安装插件」同组、同缩进、同一道淡竖线，父开关「重启前备份」关掉时它跟着变灰、不可用。「备份信息」折叠因此**只剩只读内容**：份数与占用空间、每份的时间与「回退到这一份」按钮、备份路径与复制按钮。把份数调小仍会先弹一次确认、问你要删掉几份，这一步没变。

### 文档

- `README.md` 与 `docs/README.zh.md` 补上这一版新增的 8 个配置键（`restartWindow`、`marketStatusUrl`、`marketProbeTimeoutMs`、`marketProbeIntervalMs`、`marketInstallCooldownMs`、`pluginFilesWatch`、`pluginFilesStableMs`、`pluginFilesMaxBlockMs`），写明哪四个在设置页的「更多设置」里（默认收起）、哪四个是纯配置键（设置页没有控件），并新增一节讲「重启前会等什么」。
- 两份 README 里的设置项说明按第八、九节的界面重写：一行一件事、说明收进「查看说明」、开关是滑动开关、从属行（看门狗两档、备份包含插件）缩进且父开关关闭时不可用、两个时长是下拉（档位写全）、备份折叠叫「备份信息」、控件列 260 px、`restartWindow` 默认后台且显式前台的老配置不受影响、「更多设置」独立成块、`上次重启` 一行已从页面移除（信息仍在状态与诊断里）。
- 两份 README 的配置表按第十节更新：`sleepCountdownSeconds` 默认 `10`，并写明「只影响从没设置过这一项的实例，显式存过的值不被迁移或覆写」。
- 两份 README 里原来的跑法 `node --test plugins/dsh-autorestart/test` **是错的**：Node 24 起把 `--test` 的位置参数当 glob，传目录会以 `MODULE_NOT_FOUND` 失败。改成仓库实际提供的 `scripts/run-tests.ps1` 用法。

### 验证

- 全量测试：`tests 1191 / pass 1191 / fail 0 / exit 0`（2026-11-11 本机，随附的 Node，`scripts/run-tests.ps1`）。
- 每一处都补了「**改前红、改后绿**」的用例：把 5 个源文件 stash 掉、只留测试，跑 6 个相关测试文件 → `tests 61 / fail 12`（红）；恢复后同一批全绿。
- 逐条断言：`test/sleep-external-blockers.test.mjs`（真实插件：apply → POST /sleep arm → sleep controller tick → sleepGate → 关机命令桩 → sleepSpawn；paused / disarmed / complete 三个用例 `status.blockers` 为空且 `shutdowns === 1`——机器真的发出了关机命令，armed 用例 `status.phase === 'waiting'` 且 `shutdowns === 0`）、`test/lifecycle.test.mjs`（`isGoalRunning` / `selectBusyGoals` 单元口径）、`test/goal-rearm-after-restart.test.mjs`（旧 checkpoint → 真实开机恢复定时器 → 该会话回到 `pendingResume`）、`test/sleep-choice.test.mjs`（三个键落盘 + 宿主回读新值 + 非法值 400 且零写入 + `normalizeConfig` 钳制）、`test/market-probe.test.mjs`（先 busy 再持续不可达：窗口内仍挡、超窗放行、沉默不延长窗口）、`test/plugin-files.test.mjs`（一段结束清零、下一次安装重新被看见、`node_modules-link` 进入指纹）。

---

This release gives "what a restart waits for" two **plugin-installation** signals (the market is installing, the plugin folder is moving) and fixes the four judgement defects they exposed: the shutdown gate's goal test, the missing upper bound of the market block, the three settings keys that could not be saved, and the goals that were never adopted after a boot. It also carries two small fixes, two rounds of settings-page work (background becomes the default), a shutdown-countdown default of 20 → 10 seconds, and the documentation brought in line.

### 1. Market install probe: a restart and a power-off both wait for the market (new)

**The problem**: while the market (`dshmarket`) installs or upgrades a plugin its pnpm run is still going, followed by retargeting and validation. Restarting the host at that moment leaves a **half-installed plugin** behind. The gate knew nothing about it.

**Now** the gate asks the market one question: "are you installing something?"

- One **read-only** `GET` (this host's own status route, `/dsh-market/status`; `marketStatusUrl` can point elsewhere). No body, no retry, nothing is written.
- `busy` or `active` means "installing"; **an answer that cannot be read always means "nothing is installing"** — a timeout, a 404 (the market is not installed at all), a non-2xx answer, a body that is not an object. The restart proceeds exactly as it did before. **A probe that cannot see must never hold the host hostage.**
- One probe takes at most **800 ms** (`marketProbeTimeoutMs`: it can be shortened, never extended past 800); while waiting, the market is asked every **1500 ms** (`marketProbeIntervalMs`).
- After the market says it finished, the gate still waits **another 15 seconds** (`marketInstallCooldownMs`), to bridge the gap between two operations of its queue.
- **The graceful shutdown uses the same test**: a power-off cuts an installation in half even more surely than a restart does.
- In the interface: the restart capsule shows a pill ("· waiting for the plugin market to finish installing") and the sidebar dot's tooltip says the same sentence — both read the same field, so they cannot contradict each other.

### 2. Plugin-folder watchdog: installs that skip the market are seen too (new)

**The problem**: the market probe only knows what the market itself reports. A plugin installed by hand (a `pnpm add` in a terminal, or the host's own plugin manager) **never touches the market's busy flag**, so the gate saw "nothing is installing" and cut that install in half — that is exactly how dsh-mnemon was lost on 2026-11-10.

**Now** there is a second, market-independent signal. The plugin watches what an install always touches in the profile directory and ordinary use never does:

- `package.json` (adding or removing a dependency), `pnpm-lock.yaml` (almost every install rewrites it), `node_modules` (its own mtime plus the number of entries).
- The test is "**the fingerprint is still moving**": less than `pluginFilesStableMs` (15 seconds by default) since the last change counts as "still changing". This is not a sliding "somebody changed a file recently" window, so a false positive clears itself right after the last real change.
- One episode of changes blocks for at most `pluginFilesMaxBlockMs` (5 minutes by default), so **a stuck installation cannot pin the host for ever**.
- The state lives **in memory only**: a fresh baseline after every restart. Persisting it would produce false positives — the host itself touches `node_modules` while it boots (local plugins are hot-mounted), so a stored fingerprint would mean "the new process compares against the old one" and lock itself.
- In the interface: the restart capsule shows a pill ("· waiting for a plugin install to finish").

### 3. The shutdown gate's goal test: only goals that are really running block (fix)

**What was wrong**: `goalBusySessions` read `goal.activated === false` / `goal.active === false` — the host **never sets either boolean**, so the test was constantly false and **both a paused (`paused`) and a disarmed (`disarmed`) goal counted as "running"**: the machine could never be shut down.

**There was a harder one too**: `apply()` referenced `goalBusySessions` although it is not in its scope (that closure lives inside `createRuntime()`), so every call threw `ReferenceError: goalBusySessions is not defined`, `sleepGate`'s try/catch swallowed it, the goal list stayed empty and **the goal branch of the shutdown gate was dead code**. The real symptom was not "always blocked" but "**never blocked**": the machine was switched off in the middle of a goal. The list now hangs on the runtime (`runtime.busyGoals`) and `apply` reads it from there.

**How it is decided now** (`lib/lifecycle.js` has two new pure functions, `isGoalRunning` / `selectBusyGoals`, which read the **real fields**):

| Condition | Counts as "running" |
|---|---|
| `phase` ∈ {`paused`, `blocked`, `complete`, `completed`, `done`} | no |
| `activation !== 'armed'` (disarmed) | no |
| `roundsStarted >= maxGoalRounds` (round budget spent) | no |
| everything else (armed, not terminal, rounds left) | yes, holds the shutdown |

A probe that throws is still **fail-open** (it does not block) — when the answer cannot be worked out, the machine is not gambled on.

### 4. The market block has an upper bound: an unreadable market no longer blocks for ever (fix)

**What was wrong**: `applyMarketSample` **keeps** the previous busy flag when the probe is unreachable, and `marketInstallStatus` returned "installing" for `busy === true` with **no time limit** — once the market had answered busy and then stopped answering, a restart and a shutdown were blocked by an install that had **ended long ago**. That is the opposite of this module's own rule ("a probe that cannot see must never hold the host hostage").

**Now** `marketInstallStatus` looks at `current.reachable` first. When the last sample was unreachable, that busy flag is only a **memory** and is kept inside this round's cooldown window (`INSTALL_COOLDOWN_MS`, 15 seconds by default); past it the market counts as "not installing" (reason `idle`). The window is measured from **the last moment the market said it was busy** — **silence does not extend it**.

### 5. The three new settings keys are really saved now (fix)

**What was wrong**: the three controls `pluginFilesWatch` / `pluginFilesStableMs` / `pluginFilesMaxBlockMs` were drawn in the settings page and did POST to `/choice`, but the backend **did not know them in three places**:

- the route's whitelist did not list them → a body that carried only them got `400 no-choice`;
- the `changes` assembly did not carry them → even a route that accepted them stopped there;
- `persistConfigChoice` had no branch for them → **the route received the value and dropped it here**.

**Now** all three are in place, with validation that matches the schema: the switch must be a boolean and both durations must be **finite millisecond numbers that are not negative**. An illegal value answers 400 and **not a single line is written** (zero writes to the profile row). `normalizeConfig` clamps as well, so a hand-edited profile row cannot break the watchdog (a non-boolean → true; a non-finite or negative duration → the default; otherwise rounded to an integer).

**Along the way**: those four "set once and forget" options (the three new keys plus `restartWindow`) moved out of the group they were in and into the settings page's **More settings** block (**closed by default**), so the group above it stops growing. The full set of interface changes of that round is in section 8.

### 6. A goal disarmed by a restart is adopted on boot (fix)

**What was wrong** (three places):

- `adoptDisarmedGoals` fell back to `state.lastRestart.requestedAt`, a field that is not in `TOP_LEVEL_KEYS` — **it is dropped the moment the file is read and was never written either**, so that branch could never be true. Only `state.restart.requestedAt` counts now.
- `entry.contextOverflow === true` became an object test (what is really stored is an `{ over: true, … }` object, so the old test was always false).
- The most important one is the **order**: the boot pass used to **compute the plan first and adopt afterwards**, and the plan only looks at sessions that **already carry `pendingResume`** — so `plan.recover === false` ended the boot before the adoption could ever run. A session whose only pending work was a goal this restart disarmed **was never recovered** and waited for someone to type `recover_now`. Adoption now comes first and the plan second (new `bootRecoveryPlan`), so the boot itself recovers that session.

### 7. Two small fixes

- **A linked plugin is seen as well**: the `readFingerprint` fingerprint had only `package.json` / `pnpm-lock.yaml` / `node_modules`, while a plugin installed with `link:` (or a junction) only touches `node_modules-link` next to the profile — so all three watched paths stayed **exactly the same** and the watchdog was **completely blind** to that kind of install. The fingerprint includes `node_modules-link` now.
- **The marker is cleared when an episode ends**: `sampleFingerprint` never cleared `firstChangeAt` (once the cap had released an episode, the "start of this episode" stayed valid for the rest of the process), so **after the cap released once, every later install was compared against that old timestamp and was over the cap from the first second** — the watchdog stopped working for good. Now the marker is cleared when the episode ends (the files have been quiet for longer than `stableMs`, or the cap released it), and the next change is a **fresh episode**.

### 8. Settings page rework + background running becomes the default (interface)

This round only touches the interface and defaults; it does not change how a restart or a shutdown is decided.

**One row per thing.** Every section is now "**title on the left, control on the right**"; the title no longer shares a line with the control to serve as its explanation, and the long explanation each row used to carry moved into a **Show details** fold — without opening it you see only the title and the control, which turns the page from a wall of text into a list you can scan. Every "on / off" row is a **sliding switch** (the checkbox is still the real control, so the keyboard and the space bar keep working), no longer styled like a checkbox.

**More settings is a block of its own.** It used to be the bottom part of the Restart settings group; it is its own section now, placed **after Shutdown settings and before Something is wrong**, **closed by default**. It holds four rows: how the restart command script runs, the plugin-folder watchdog switch, and the watchdog's two durations.

**The two durations turned from input fields into dropdowns.** Asking people to type milliseconds by hand is a bad idea:

| Row | Choices |
|---|---|
| How many seconds without a file change mean the plugin is installed (`pluginFilesStableMs`) | 5 / 10 / 15 / 30 / 60 seconds |
| How long to wait at most for the plugin install (`pluginFilesMaxBlockMs`) | 5 / 10 / 30 / 60 minutes |

A value that is **not one of the choices** is never rewritten behind your back: it appears in the dropdown as **Current value**, and the existing configuration keeps working until you pick one yourself.

**Two titles name their subject, and two rows became subordinates.** The titles changed from a subject-less "quiet for how long counts as done" to "How many seconds without a file change mean the plugin is installed" and "How long to wait at most for the plugin install"; the switch row reads "Do not restart or shut down while plugins are installing". The two durations are **drawn indented under the switch** behind a faint vertical line, so it is obvious at a glance that they belong to the switch above; while the switch is off both **go grey and their dropdowns cannot be used**, and the switch row says so itself: "When the switch above is off, these two do nothing."

**The "last restart" row is gone.** Background mode is silent, so there used to be a row showing which launcher really ran (`wscript`, the PowerShell fallback, the foreground window). It no longer takes up room on the settings page — **the information did not disappear**: the host still reports `lastLaunch` in the state data and in the diagnostics, it simply no longer has a row of its own.

**How the restart command script runs now defaults to background.** That row's title also changed, from "how the helper script runs" to "**How the restart command script runs**", and the choices spell out the consequences: *Foreground (a window appears briefly)* / *Background (no window at all, and it never takes the focus; the default)*. The default went from `foreground` to `background` (both the schema in `index.js` and `DEFAULTS` say `background`, and `normalizeConfig` keeps only an **explicit `foreground`** in the foreground; a missing or unreadable value falls back to background) — **an existing configuration that explicitly chose the foreground stays in the foreground**. Nothing else about the restart changed: the grace wait, the idle gate, killing the whole process tree, clearing the cookies, the relaunch and the watchdog keep the same order and the same error-code semantics; when this machine does not allow such little scripts to run, the hidden PowerShell is used as before and the reason is written into the restart report.

### 9. Third settings round: Backup info, subordinate rows, minute tiers (interface)

**"Backup explanation" has a name of its own: "Backup info" (`settings.backup.section`).** It used to be called "Show details" like the explanation of every other row — a dozen "Show details" on one page, one of them opening this row's explanation and another opening a whole backup list, so a reader could not tell from the title what would unfold. The contents did not change by a single character: how many copies, how much space they take, when a copy is taken, each with its time and a "roll back to this one" button, and the backup path. It is still **closed by default** and opens itself only when "this boot was restored by the system", saying so in its title — a restore is the one thing that must not be hidden.

**"Include the installed plugins in the backup" became a subordinate row of "Back up before a restart".** It only means something while that switch above is on, so it is drawn as that switch's child: indented under it, behind the same faint vertical line as the watchdog's two durations; while "Back up before a restart" is off it **goes grey and its switch cannot be used** (the host does not read it either), and it says so itself: "When the switch above (back up before a restart) is off, this one does nothing."

**The tiers of "How long to wait at most for the plugin install" became 5 / 10 / 30 / 60 minutes** (`PLUGIN_FILES_MAX_CHOICES` holds only these four values; the old 1- and 3-minute tiers are gone — the shortest wait is 5 minutes). The seconds row is still 5 / 10 / 15 / 30 / 60 seconds. An old value that is **not one of the tiers** is never rewritten: it shows up in the dropdown as "Current value" and keeps working until you pick one yourself.

**The control column is wider.** The row grid went from `… 220px` to `… 260px`, and a dropdown is at least 200 px wide — so a long choice such as "Background (no window at all, and it never takes the focus; the default)" is shown in full instead of being squeezed into two lines by the title next to it.

### 10. Shutdown countdown default 20 → 10 seconds (default)

**Only the default changed**: `DEFAULT_COUNTDOWN_SECONDS` (`lib/sleep.js`) 20 → 10. The tiers `0 / 10 / 20 / 30 / 60` and the meaning of "0 = shut down immediately" did not change by a single character, and neither did the value check of `/choice`.

**It only decides what an instance that never set this option gets.** All three consumers (the schema's `.default(...)`, `DEFAULTS`, and the controller's fallback) read this one constant; there is no second hardcoded 20; an instance whose profile already stores `20` / `30` / `60` still reads its own value — **nothing is migrated and nothing is overwritten**. The four fallback branches of `snapCountdownChoice` (not a number, empty string, null/undefined, NaN) follow from 20 to 10.

**A countdown chosen in a degraded environment could not be read back (defect fixed).** When the `configEditor` service is unavailable, `persistConfigChoice` writes the chosen seconds into `install-choice.json` and `readInstallChoice` can read it — but **no resolver fed it into the effective value**, so "you chose it, it was written to the file, and after a restart you were back to the default". Following the pattern of the three backup keys there is now `resolveCountdownSeconds(rawConfig, stateDir)`: **profile row > `install-choice.json` > built-in default**, with a `source` telling which one applied. Two deliberate asymmetries: an old value in the row is still snapped to the nearest tier by the old rule (`15` → `20`), while a value in the file **must be a tier** (it is hand-editable JSON: `"30"` / `NaN` / `15` / `-5` are all ignored and fall through to the next level — nothing is guessed and nothing is thrown). The browser-side fallback constant of the settings page moved to 10 as well, and a test now pins that "the browser fallback must equal the default in `lib/sleep.js`", so the two cannot drift apart.

### 11. The two backup explanations rewritten, and "Copies kept" becomes a subordinate row (interface)

This round only moves wording and the position of a row: how a copy is made, how the oldest is deleted and how you roll back did not change anywhere.

**The "Back up before a restart" explanation now says what it really does**: before every restart it compares your DSH settings and the plugins covered by the two rows below it — a new copy is written **only when something changed**, and when nothing changed the most recent copy is reused; **two copies are kept by default** and the oldest is deleted when there are more; that number is changed under **Copies kept** below; **with the switch off nothing is compared and no copy is taken**; a copy is **never restored by itself** — to roll back, press the button in **Backup info**.

**The "Include the installed plugins in the backup" explanation splits the plugins into three kinds**, because the code already treats them separately:

| Kind | What happens |
|---|---|
| **the plugins you wrote yourself** (`link` in `lib/backup.js`: written by hand in a local directory and installed as a link) | **copied with their files**, so a rollback restores them exactly |
| the ones you **downloaded and then changed on this machine** (`localized`: really an npm plugin, but edited here and carrying a `.git`) | **copied with their files**, so a rollback restores them exactly |
| the rest of the **online third-party plugins, installed as they came** (`thirdParty`) | **only their name and version are recorded, no files are copied**; their authors keep them up to date, so if something breaks, install them once more |

That is not the wording inventing a split: in `lib/backup.js` both `localized` and `link` are copied into their own directories, while a `thirdParty` entry carries only `name` and `version` in the manifest.

**"Copies kept" moved out of the "Backup info" fold** and is now the **third subordinate row of "Back up before a restart"** — same group, same indentation and the same faint vertical line as "Include the installed plugins in the backup", and it goes grey and unusable when the parent switch is off. The **Backup info** fold therefore holds **read-only content only**: how many copies there are and what they take on disk, each copy's time with a "roll back to this one" button, and the path with its copy button. Shrinking the number still asks first how many copies will go — that step did not change.

### Documentation

- `README.md` and `docs/README.zh.md` gained the 8 configuration keys this release adds (`restartWindow`, `marketStatusUrl`, `marketProbeTimeoutMs`, `marketProbeIntervalMs`, `marketInstallCooldownMs`, `pluginFilesWatch`, `pluginFilesStableMs`, `pluginFilesMaxBlockMs`), say which four live in the settings page's More settings (closed by default) and which four are pure configuration keys (no control in the settings page), and gained a section about "what the restart waits for".
- The settings descriptions in both READMEs were rewritten for the interface of sections 8 and 9: one row per thing, explanations folded behind Show details, switches are sliding switches, subordinate rows (the watchdog's two durations, include-plugins-in-the-backup) are indented and unusable while the parent switch is off, both durations are dropdowns (with every tier listed), the backup fold is called "Backup info", the control column is 260 px, `restartWindow` defaults to background while an explicit foreground is unaffected, More settings is a block of its own, and the "last restart" row is gone from the page (the information is still in the state and the diagnostics).
- The configuration tables in both READMEs were updated for section 10: `sleepCountdownSeconds` defaults to `10`, with the sentence "it only affects an instance that never set this option; an explicitly stored value is neither migrated nor overwritten".
- The way to run the suite that both READMEs gave, `node --test plugins/dsh-autorestart/test`, **was wrong**: since Node 24 the positional arguments of `--test` are glob patterns, so passing a directory fails with `MODULE_NOT_FOUND`. It now points at the `scripts/run-tests.ps1` the repository actually ships.

### Verification

- Full suite: `tests 1191 / pass 1191 / fail 0 / exit 0` (2026-11-11 on this machine, the bundled Node, `scripts/run-tests.ps1`).
- Every fix came with a "**red before, green after**" case: stashing the 5 source files and running the 6 related test files gave `tests 61 / fail 12` (red); the same batch was green again after restoring them.
- Case by case: `test/sleep-external-blockers.test.mjs` (the real plugin: apply → POST /sleep arm → sleep controller tick → sleepGate → shutdown-command stub → sleepSpawn; the paused / disarmed / complete cases assert an empty `status.blockers` and `shutdowns === 1` — the machine really issued the shutdown command — while the armed case asserts `status.phase === 'waiting'` and `shutdowns === 0`), `test/lifecycle.test.mjs` (the unit level of `isGoalRunning` / `selectBusyGoals`), `test/goal-rearm-after-restart.test.mjs` (an old checkpoint → the real boot-recovery timer → that session comes back with `pendingResume`), `test/sleep-choice.test.mjs` (the three keys are saved + the host reports the new values back + an illegal value answers 400 with zero writes + the `normalizeConfig` clamp), `test/market-probe.test.mjs` (busy first and then continuously unreachable: blocked inside the window, released past it, and silence does not extend the window), `test/plugin-files.test.mjs` (an episode clears its marker when it ends, the next install is seen again, `node_modules-link` is part of the fingerprint).

## 0.9.5

这一版除了两处边角修复，还给重启加了一个可选的低打扰模式：
两个工具脚本的 **state-dir 覆写加了一道 DRILL 闸**；文档里**引用的安检脚本路径**改成真实存在的那一份；
设置页新增 **`restartWindow`**（重启辅助脚本可后台无窗口运行，默认仍是原来的前台）；并补上了
**每次启动清理过期助手文件**——真机实测状态目录里堆了 **351 个** `restart-<gen>.cmd`。

### 一、两个脚本的 state-dir 覆写加 DRILL 闸

`scripts/clear-dsh-auth-cookies.mjs` 与 `scripts/cleanup-shell-backups.mjs` 的 `stateDirOf()` 此前只要读到
`DSH_AUTORESTART_STATE_DIR` 就跟着走。问题不在于「读环境变量」，而在于**这两个变量能被同用户的任意进程设置**，
而 `cleanup-shell-backups.mjs` 的职责就是**删目录**（清 `backups/` 下的旧备份与空壳）——不设闸，等于「谁设了变量，
就能让它去删谁指的那棵树」。

现在两个脚本共用同一条判据：

- 只有 `DSH_AUTORESTART_DRILL` 的 `trim()` 后值**正好等于 `1`** 时，才认 `DSH_AUTORESTART_STATE_DIR`；
- 其余一切情况（未设、`0`、`true`、`yes`、空串、纯空白）一律回落到插件自己的状态目录
  `~/.dsh/storages/dsh-autorestart`；
- 即使 DRILL 已开，`DSH_AUTORESTART_STATE_DIR` 为空（或只有空白）仍然回落默认，不把空路径当合法目标。

四种环境组合的实测结果：

| 环境 | `stateDirOf()` 的结果 |
| --- | --- |
| 只设 `DSH_AUTORESTART_STATE_DIR` | 回落插件默认状态目录（覆写不生效） |
| `DSH_AUTORESTART_DRILL=1` + `DSH_AUTORESTART_STATE_DIR` | 覆写生效，落在指定目录 |
| `DSH_AUTORESTART_DRILL=true` + `DSH_AUTORESTART_STATE_DIR` | 回落默认（只认 `1`） |
| `DSH_AUTORESTART_DRILL=1` + 空的 `DSH_AUTORESTART_STATE_DIR` | 回落默认（空路径不算覆写） |

### 二、文档里失效的安检脚本路径已修正

工作区 `docs/` 下 6 份文档共 **12 处**仍指着 `plugins/dsh-codekg/security_scan.mjs`——该位置已经不存在，
照旧路径抄的人/单子会直接 `ENV_ERROR`。已全部改为真实存在的 `plugins/dsh-security-scan/security_scan.mjs`：

- `dsh-autorestart-security-handoff.md`（6 处）
- `security-negative-cases.md`（2 处）
- `handoff-goal-guard.md`、`security-scan-handoff.md`、`security-scan-rule-fix-handoff.md`、`spawn-sink-check-handoff.md`（各 1 处）

其中 `handoff-goal-guard.md` 那处是「**旧**：…（已不存在）／**新**：…」的迁移对照，属于历史事实：
只把「新」那一行指向真实路径，旧路径原样保留——不机械替换，免得把「当初错在哪」一起抹掉。

### 三、`restartWindow`：重启辅助脚本可后台无窗口运行（设置页「重启相关设置」组最下面）

重启时那个 `.cmd` 辅助脚本是个控制台程序：它被 WMI / `schtasks` / `cmd.exe /c` 拉起，`ping -n N` 的等待让窗口
停留好几秒。现在「重启相关设置」组的最下面（备份说明与手动备份操作之后）多了一个下拉，默认是原来的行为：
**前台运行**（默认，行为与以前完全一样）／**后台运行**（不出现窗口，也不抢焦点），改完在下次重启生效。

后台模式选的不是「把 `.cmd` 包进 `powershell -WindowStyle Hidden`」，而是**方案 B：wscript + VBS 垫片**——
写一个 `restart-<gen>-window.vbs`，用 `wscript.exe //B <垫片>` 拉起，垫片里
`CreateObject("WScript.Shell").Run "<命令行>", 0, False`：

- `0` = 隐藏窗口，`False` = 不等待。`wscript.exe` 是 GUI 子系统进程，**连控制台都不分配**，
  所以不存在「闪一下」；`Run` 也不激活任何窗口，**全屏游戏不会被切走**——用户提的就是这两条。
- 垫片跑完**立即自删**；万一删不掉（文件被短暂占用）或留下别的助手文件，启动时的清理会兜底（见下一节）。
- 机器的安全策略禁用 Windows Script Host 时允许回落：垫片写失败、或 `wscript` 经 WMI + `schtasks` 都拉不起来，
  就改用 `powershell -NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand …`（内部 `CreateNoWindow=$true`）
  跑**同一条命令行**；`launcher` 与 `fallbackReason` 写进重启报告，设置页「上次重启」一行会显示用了哪条、为什么回落。

`foreground` 仍然**逐字节等于**改动前的拉起命令（有测试用字面量固定）：两种模式只在「怎么被拉起来」上不同，
`宽限等待 → 空闲门 → taskkill 整棵树 → 等 3 拍 → 清 cookie → 拉起 → 起看门狗` 的顺序与错误码语义一字未动。

### 五、重启浮窗在「正在备份」阶段漏报插件范围

用户开了「备份包含已装插件」，浮窗却只说「**配置**有变化，正在备份」，没提插件——而他当初要的就是「配置和插件」。
这条修了两次都没见效，**真正的原因是阶段记录的白名单**：

- 客户端决定文案时看的是阶段记录里的「这次备份含不含插件」；而这个字段原先**写在记录旁边**，不是记录的一部分。
- `lib/checkpoint.js` 的 `setRestartPhase` 用白名单重建阶段记录，`setRestartProgress` 每拍进度又整条替换一次，
  磁盘恢复时的 `normalizeRestartPhase` 也是重建——**写进去的字段当场就被丢掉**。
- 字段一丢，客户端只能退回字符串后缀判断（`reason` 里的 `+plugins`），而那个后缀本来就只有比对阶段写过，
  本机又走链接安装，于是稳定降级成「只有配置」。

修复分两层：

1. **字段进 checkpoint 层**：`setRestartPhase` 接受并写入 `includePlugins`（`boolean` 或 `null`），
   同一轮重启内阶段切换时**原样带过**；`setRestartProgress` 每拍重建时**原样带过**；
   `normalizeRestartPhase` 从磁盘读回时**保留**它，非法值归一为 `null`、旧状态文件缺这个键也是 `null`（不报错、不算损坏）。
2. **客户端优先读显式字段**，只有字段确实不存在（更老的宿主）才回退到 `+plugins` 后缀；
   「正在备份」「没有变化，跳过备份」「无法比对」三句都按真实范围选文案。

测试补了链路级用例：阶段写入 → `state.restartPhase` → `restartStageInfo()` → 一次进度刷新之后，
字段都还在；带 `includePlugins` 的状态写成 JSON 再读回来，字段仍在；旧状态文件缺这个键读成 `null`。
一条把这个缺陷写成预期的断言改成「含插件必须出现插件字样」，另加「显式 `false` 才用配置文案」的用例。

同时删掉了一条**永远不可能显示的死链路**：`'comparing'` 从来不在 `RESTART_PHASES` 里（只有
`waiting / snapshotting / restarting / back`），所以 `markRestartStage('comparing', …)` 一直被
`setRestartPhase` 拒绝，前端那张「正在比对配置和插件有没有变化…」的卡片永远出不来。
现在整条已删除——宿主的调用点、`restartBackupCard` 的 `comparing` 字段、覆盖层里对应分支、
`RESTART_OVERLAY_KEYS` 里的键、中英两份文案以及只验证这条死分支的断言。
决策追踪里的 `noteBranch('comparing', …)` 保留：它只是日志标签，不参与阶段状态机。

### 六、后台模式不再闪一个控制台小窗

用户开了「后台运行」，DSH 窗口关掉之后仍会有一个小窗一闪而过。原因在**拉起宿主那一步**：
辅助 `.cmd` 里写的是 `start "" powershell.exe -WindowStyle Hidden -NoProfile -Command Start-Process …`——
`-WindowStyle Hidden` 是 **powershell 先创建控制台、再把它隐藏**，所以那一下必然可见。
拉起看门狗（回滚脚本）的那一行也是同样的形状，于是会闪两次。

后台模式现在把这两步都交还给 VBS 垫片，用参数区分三种角色（同一个文件，不新增临时文件）：

- 无参数：把辅助 `.cmd` 隐藏着跑起来（这条不变）；
- `launch`：用 `Shell.Application.ShellExecute(exe, "", "", "open", 1)` 直接拉起宿主。
  `wscript.exe` 是 GUI 子系统进程，**连控制台都不分配**，因此没有任何窗口可闪；
- `watch`：用 `shell.Run …, 0, False` 隐藏着启动回滚看门狗，同样不再创建控制台。

**回落是真实可执行的、并且写进报告**：`ShellExecute` 被安全策略拒绝时，垫片立刻退回原来的
`powershell -WindowStyle Hidden -NoProfile -Command Start-Process -FilePath '<exe>'`（去掉 `start ""`，
垫片里没有 cmd 内建命令），那条会闪一下——所以重启报告里多两个字段：
`relaunch` 取 `shell-execute`（无控制台）或 `powershell-hidden`（会闪、并且说明为什么），
`relaunchFallback` 写明垫片回落时用的是什么。`launcher` 仍是 `wscript` / `powershell-hidden` / `foreground`
（设置页「上次重启」读的就是它，取值不变）。

前台模式**逐字节不变**（既有字面量测试仍过）：它照旧用 `start "" powershell.exe -WindowStyle Hidden …`。
垫片也不再在第一次运行时自删了——`launch` 步几秒后还要重新进入同一个文件；`launch`/`watch` 结束时自删，
被空闲门取消的那次留下的文件由启动清理兜底（报告里的 `shimLeftBehind` 会点名）。

### 已知限制：没有「重启后窗口最小化」选项

本打算再加一个「重启后新窗口最小化出现」的选项，**真机实测无效，已整条移除**，不把无效开关发出去：

- 命令确实带上了 `-WindowStyle Minimized`（`.cmd` 原文可证），但 DSH 是 Electron 应用，**窗口怎么显示由它自己决定**，
  实测仍然正常弹出，没有被最小化；
- 官方 CLI 也没有可用的窗口参数：launcher 只有 `-V / --patch / --dump-config / --dump-default-config / --help`，
  web 只有 `--host / --port / --trusted-host`，**没有任何「最小化 / 隐藏启动」的开关**。

所以本版只提供经过验证有效的 `restartWindow`（辅助脚本后台无窗口），**不提供**「重启后窗口最小化」。
若以后宿主补上窗口参数，再单独加回来。

### 四、启动清理补上 `restart-<数字>.cmd`（真机 351 个残留）

每次走空闲门的重启都会写一份 `restart-<数字>.cmd`，**从来没有谁删它**。真机实测：状态目录里躺着
**351 个**（373 KB，从 10-22 攒到 11-09），这正是发版前「残留文件数 = 0」一直过不去的原因。

启动清理（`sweepRestartHelpers`，旧名 `sweepWindowShims` 保留为同一套行为的别名）现在同时覆盖两类：

- `restart-<数字>.cmd`（新的）与 `restart-<数字>-window.vbs`（已有的）；两者都要**文件名严格匹配 + 内容像我们的**；
- **60 秒内刚写的文件一律不动**（调度器可能正把它交给 `cmd.exe`，垫片的 wscript 也可能还在读）；
- 清理的数量（`.cmd` / `.vbs` 分别计数）与失败原因写进重启报告与插件状态，**不抛错、不阻断启动**。

### 验证

- 加闸后全量测试 `tests 1080 / pass 1080 / fail 0`；
- `restartWindow` 与助手清理加入后全量测试 `tests 1088 / pass 1088 / fail 0`；
- 移除「重启后窗口最小化」后全量测试 `tests 1089 / pass 1089 / fail 0`；
- 两个脚本的 `stateDirOf()` 在四种环境组合下逐条实测，结果见上表；
- 助手清理的用例覆盖：匹配文件被删、名字像但内容不是我们的保留、60 秒内的新文件保留、计数正确
  （`removedCmd` / `removedVbs` / `scanned`）、旧别名仍同时清两类。

## 0.9.4

这一版把「重启前备份」从「每次都拷一份」改成「**真变了才拷**」：判据从**文件时间**换成**文件内容（sha256）**，
并加了一层免费的快速排除。同时修掉了只有真机才会暴露的几个坑：回退无法恢复 link 型插件、单插件失败被整体吞掉、
判 changed 时说不出理由。版本号仍是 0.9.4。

### 一、内容没变就不备份（真机读数在前）

真机现象：两份备份逐文件对比 **新增 0 / 消失 0 / 大小变 0**，判定却是 `changed`，于是又白拷了一份
**309,194,944 字节**（gen 528）。原因不是判断逻辑写错，而是判据里混进了**文件时间**——同样的字节被重写一次，
时间就变，判据就翻脸。

修复：备份写入时把每个文件的 sha256 记进清单（`fileHashes`，包含三个配置文件），比对时用**内容哈希**决定
`unchanged` / `changed`。对照证据（真机）：活文件 sha1 `58226AE5` @ 17:18:05 vs 副本 sha1 `58226AE5` @ 17:01:46
—— **内容相同，时间相差 16 分钟**，旧版本判 `changed`，新版本判 `unchanged`。

修复后连续三代读数：gen 531 / 532 / 533 全部 `skipped=unchanged`、`compareReason=content-equal-mtime-differs`，
备份数保持 2，不再膨胀。

判 `changed` 时不再是「沉默的 null」，而是给出可读理由：
`config-differs`（配置半段）／`plugin-tree-differs`（插件树，附 ≤5 条 `path + kind`）／`no same-scope copy`（没有同范围基准）／
`hash-budget-exceeded`（预算用尽，保守判有变化并写明）／`content-unreadable`（读不到，不能当作相等）。

### 二、快速排除层：三样全等就零内容读

内容哈希可靠，但每次重启读全量约 300 MB。因此在内容裁决**之前**加一层元数据比较（borg files cache / rsync
quick check 的做法）：清单里记录每个活文件的 `{size, mtimeMs, ino}`，**三者全等即判该文件未变、不读一个字节**。

- 全等 → `compareReason=metadata-equal`（真机 gen 536 实测：零内容读，备份数保持 2）；
- 任一项不等 → 回落内容裁决，所以「**只 touch 不改内容**」仍然是 `unchanged`；
- 三元组里的时间用**原始毫秒**，不取整到秒：秒级粗化会放过「同一秒内原地重写」这种真实改动。

**冷启动回填**：升级用户的旧副本只有 `fileHashes`、没有 `fileStats`（真机 gen 534：`fileHashes=861 / fileStats=0`），
而内容不变就永远不写新副本——这类副本会永久停在慢路径。现在只要本轮判 `unchanged`，就把当前活文件的三元组
回填进**该副本自己的 manifest**：只增加 `fileStats` 一个字段，其余字段原样保留；回填失败（只读、被占用）不致命，
结论不受影响，原因记在 `backfillReason`。

### 三、浮窗两张卡

重启浮层拆成两张：进行中的进度卡 + 结束后的结果卡（成功/跳过/失败各自一句话），跳过时明确说「没变化，直接用上一份」，
并显示用了哪一份副本。

### 四、设置页说明

设置页把「什么时候会备份、什么时候会跳过、跳过意味着什么」写成一句人话，跳过的判定依据（`compareReason`）也一并展示，
不再需要翻日志才知道为什么没备份。

### 五、回退能恢复 link 型插件（真机实验）

此前回退只处理配置文件与普通插件目录，`link:` 安装的插件（`node_modules-link/`）被漏掉，等于「回退成功但插件没回去」。

修复后真机实验（gen 519 前后）：先加探针注释 → 备份 B4（含探针，14,117 字节 / `FE95702E`）→ 删探针 →
`rollback-to B4`，结果：**6 个插件的 index.js 被写回**（mtime 16:49:05–16:49:07）、探针回来、用户自己的
`only-live2.md` 保留、`.git` 下 55 个文件完好、链接仍是 `SymbolicLink`。

### 六、单插件失败可见 + 重启后自动补做（deferred）

回退时若某个插件正被占用（最典型的就是**本插件自己的文件**），以前整次回退会被判失败或静默跳过。现在：

- 该插件单独失败 → 进 `deferred`，回执与健康状态里**看得见**（哪个插件、什么错、来自哪份备份）；
- 下一次启动自动补做（`resumeDeferredRestore`），补做成功即清除记录。

### 七、已知限制（必须知道）

1. **运行中的插件（尤其本插件自身）在回退时仍可能被占用**：此时它进 `deferred`，回执可见，重启后自动补做
   —— 也就是说「回退立刻完全生效」对这类插件不成立，需要一次重启。
2. **`prune` 不保护被 `deferred` 引用的备份**：如果补做还没发生而保留策略先跑，那份备份可能被清掉，补做就无从做起
   （已记欠账，尚未修）。
3. **首次安装的种子判定仍可能误触发**：极端情况下仍会种下一份其实不必要的副本（已记欠账，尚未修）。

### 验证

- 全量测试 1071 / 1071 通过；
- 真机读数见上（gen 528 → gen 531/532/533 → gen 536；回退实验读数）。
## 0.9.3

这一版把用户在真机上反馈的几件事一起收了：**重启前备份有时候根本没做**、**备份目录里堆着空壳把份数预算撑爆**、**拷贝进度永远停在 0%**、**一次性残留卡片要刷新才出现、点「清理掉」还没反应**。改动落在 `d85af1e`（修复批），版本号在 `8fe39b8` 单独 bump。

### 修正：重启前备份保不住 / 空壳把保留份数撑爆 / 进度永远停在 0%（2026-11-07）

1. **最新一份不再被 first-install 种子抢占。** 种子（第一次安装时留下的那份）不再参与「最新」的候选，
   只取最新的、非种子的完整备份——否则保护位会被一份老种子占住，真正的滚动备份被当成「多出来的」删掉。

2. **删除失败不再静默。** 删除前先清只读属性、删完再校验目录确实不存在；失败逐条进 `failures`
   （不再是一个静默的 `catch {}`），回执里能说清「哪一份没删掉、为什么」。

3. **保留份数只统计带 manifest 的完整备份。** 空壳（没有清单的残留目录）单独计数、单独处理，
   不再占用保留份数的预算——份数从此是「真正可回滚的备份」的份数。

4. **`node_modules-link/<name>` 的拷贝补上了 `onProgress`，进度分母改成这次真正要拷的量。**
   原先只统计 3 个配置文件，于是目标很大、进度条却永远停在 0%——那次真机上进度采样 46 条
   从 0 走到 100%，末条 bytes 与 total 完全相等。

### 修正：一次性残留「要刷新才出现」「点了清理掉没反应」（2026-11-07）

1. **就自己出来。** 一次性残留卡片挂在 composer 上方，挂载即查 + 每 5 秒轮询，切到后台暂停，
   答过即停——用户不用再刷新页面才看到它。

2. **点下去当场有反馈。** 点击的那一帧就把按钮置灰并显示「正在清理，请稍候」/「正在记下来，请稍候」，
   不 await 任何往返；失败时显示一句可读的错误（走 locale，中英各一套），渲染或轮询抛错也不再静默。

3. **说完就收。** 成功回执 3 秒后自动消失，错误文案留 10 秒（要读完），两者消失后都不再发任何请求；
   清理进行中不计时、不提前消失。

4. **修掉 t10 遗留的作用域缺陷。** 卡片的 helper 与 React 工厂原本在两个互不可见的 IIFE 里，
   于是在真机上点「清理掉」取回执时抛 `ReferenceError`——**这就是「点了没反应」的根因**，
   而不只是少了一句文案。

### 修正：profile 目录定位把备份「静默跳过」（2026-11-07，那次真机事故的根因）

1. **先问，再记，最后才扫。** 顺序是 `DSH_PROFILE_DIR` → `DSH_HOME`+`DSH_PROFILE` → `--profile`
   → 扫描；能问到时**一次都不读 `profiles/` 目录**。解析成功一次就把路径记进 `state/profile-dir.json`，
   下次启动先读它（目录还在就直接用，被删才重新解析）。

2. **扫描排除了残留与拷贝。** `_backup-*`、`*.broken-*`、`*.partial-*`、以 `_` 开头的目录一律不参与；
   扫描只在问不到时兜底，且**候选唯一才采用**，多于一概判 `ambiguous`，不许猜。
   那次事故里另一个会话把整个 profile 复制成 `profiles/_backup-before-fetch-fallback-…`（也声明本插件），
   扫描到两个候选 → `ambiguous` → 备份没做。

3. **跳过备份不再只是日志里的一句 warn。** 重启结果与设置页都会显示
   「这次没有备份：没找到你的配置目录（发现 N 个候选）」——`N` 是扫描真实看到的候选数。

### 其它

- **先把话答回去，再去删。** `POST` 立刻返回「已受理」，后台每批 8 个目录分批删除，回执随下一次 `GET` 取回。
- **旧宿主不再无限「清理中」**：应答里没有 `cleanup` 字段时，直接用应答自带的 `removed`/`failures` 出回执；
  轮询另有 60 秒上限，到点给一句明确的文案。
- `scripts/cleanup-shell-backups.mjs` 只支持 `--dry-run` 报数，拒绝路径参数（免得被当成删除工具）。
- `lib/legacy-cleanup.js`：`execFileSync` 的程序名改成常量映射，消掉既有的 dynamic-program blocker。

### 读数

- 测试：`node --test plugins/dsh-autorestart/test/` → **1040 项全绿**（pass 1040 / fail 0）。
- 安检：`plugins/dsh-security-scan/security_scan.mjs` → **0 blocker**（medium 2 / info 6）。
- 真机：重启前备份 **taken=true**，**274.5 MB** 完整备份（配置 + 7 个插件 + 清单）；进度采样 46 条 0→100%，
  末条 bytes 与 total 完全相等。

## 0.9.2

### 修正：「这次启动少东西了」浮窗的三处自相矛盾（2026-11-05）

用户在真机上看到的卡面是：标题「有两件事要你看一下」→「这些功能这次没起来」→
`@deepseek-ai/dsh-experimental-client-ui-forge`→「这个插件是第三方安装的，备份里没有它的文件。
**要还原就用下面那条命令**，它会装回原来的那个版本（不是最新版）：」→**（空行，下面没有命令）**→
「备份里查不到它的精确版本，只能按插件名重新安装。」

1. **没有命令就不承诺命令。** 「要还原就用下面那条命令」这句话和它下面那条命令现在在**同一个分支**里：
   真的构造出了命令（`dsh plugin --profile <p> add <name>@<version>`）才输出这句话 + 命令；
   没有命令时只说一句实话（新增词条 `pluginFailure.noCommandHint`），旧的 `pluginFailure.noVersion`
   文案（本身就是一句「只能按插件名重新安装」的自相矛盾）连同词条一起删掉。

2. **插件清单里查不到的包不再算「没起来的插件」。** 清单是本 profile 插件的名单；名单里没有的包
   （例如宿主自带的 `@deepseek-ai/dsh-experimental-client-ui-forge`）不是用户装的插件，
   备份里没有它的文件、也没有可重装的版本——列出来等于让用户去做一件做不到的事。
   现在 `buildPluginFailureModel` 直接跳过这类包。**前提**：只有清单真的读到了（rows 非空）才启用这条过滤；
   清单读不到时保持原样，不把整张卡静音。

3. **标题不再声称件数。** 「有两件事要你看一下」/「Two things worth a look」换成中性说法
   （中文「启动后有东西没起来」，英文「Something did not come up after the start」）——
   这张卡只有一份列表，列表里可能有一个名字，也可能有几个。

### 修正：浮窗里的还原命令写着 `<profile>` 占位符；命令旁补一句「回插件页重装」（2026-11-05）

用户在托管 web 实例上看到的是 `dsh plugin --profile <profile> add dsh-better-sidebar@0.28.2`——
`<profile>` 是原样占位符，这条命令复制出去根本跑不了。

1. **命令里写真实的配置名。** 宿主健康载荷里的 `profile` 是配置目录的绝对路径
   （托管 web：`/home/fg/.dsh/profiles/web`；桌面版：`…\.dsh\profiles\desktop`），
   取最后一段就是配置名（`web` / `desktop`）。新增工具函数 `pluginFailureProfileName`
   负责这件事，`/` 与 `\` 两种分隔符都处理；取不到时仍回落成 `<profile>`
   （不崩、不显示 undefined/null）。

2. **命令旁边补一句「不习惯用命令可以回「插件」页重装」。** 新增词条
   `pluginFailure.reinstallHint`，并写明**从界面重装拿到的是最新版，不是备份里这个版本**
   （上面那条命令装的是备份里的那个版本，两者不是一回事，读者必须知道自己将要拿到哪一个）。
   这句只在真的有命令的分支里出现；没有命令的分支（`pluginFailure.noCommandHint`）不出现，
   免得又变成一句没有下文的承诺。

## 0.9.1

- 安全修复（外部报告，已私下协调披露）：会话 id 传 `__proto__` 时，读取会话状态的代码会落到 `Object.prototype`，
  于是后续字段写入会污染宿主进程里每个普通对象。现在状态表一律只认自有属性，并对 `__proto__` / `constructor` /
  `prototype` 这三个 id 在工具与 HTTP 路由两侧统一拒绝。
- 会改状态的 HTTP 路由现在要求 `Content-Type: application/json`：跨站页面无法再用简单请求触发它们。
- 新增 13 条回归测试；同一批断言在修复前的代码上有 9 条会失败。

## 0.9.0

- 收窄到「重启」本身：删除看门狗自动救援与手动救援脚本，出事后交给 DSH 自己的崩溃对话框或重装
- 保留：排队重启、重启前快照、登录 cookie 清理、会话续接、托管端按命令重启、关机倒计时
- 文档与插件描述同步改写，不再宣称任何自动还原能力
- 设置页文案同步：备份说明从「起不来会自动回退」改成「存档，插件不会自动用，要回退自己点」；
  唯一例外是你自己装的「开机自启」守护，它仍会在宿主起不来时回滚上次快照
- 升级清理：从 0.8.x 升级后首次启动会删掉旧看门狗留下的计划任务与 5 个状态文件

## 0.8.6 — 2026-11-03

本版把 2026-10-30 的首批改动与之后累积的六批改动一并发布（0.8.6 在此之前只写进过 CHANGELOG，一直没有对外发布过）。逐批见下。

### 修正：重启一直没触发、重启「截止时间」概念拆除、备份清单如实记账（2026-11-02）

这一轮全部围绕「界面/日志说了假话」和「等不到的重启」两件事。

#### 1. 重启永不触发：目标驱动的会话把安静窗口无限重置

**症状**：`/health?state=1` 显示 `allowRestart: false`、`quietForMs` 一直很小、`blockedBy` 里挂着一条**目标驱动**的会话，重启等了几十分钟也没发生。

**根因**：目标驱动的会话每跑完一轮就立刻起下一轮，于是「最后一次活动时间」被无限推后，安静窗口永远凑不满；闸门就一直不放行，而**没有任何地方把这个原因说出来**——用户只看到「重启没发生」。

**修法**：新增两个诊断字段（`restartGate` / `quietResetBy`），把「闸为什么没开、安静窗口是被谁重置的」直接写进 `state` 载荷：一眼能看出是「有人在跑」还是「跑完又立刻起下一轮」。行为不变，可见性补齐。

#### 2. 重启等待不再有「截止时间」（按用户口径：一直等，直到所有会话空闲）

**症状**：状态里出现 `deadlineAt` / `deadlineInMs` / `deadlineCutsTheRequest`，页面/日志里出现「截止时间已过」。读者（包括维护者本人）一律理解为「请求作废了」——**但它从来没作废过**：默认配置下这些数字一个都不影响结果，只是把人吓一跳。

**修法**（代码侧已随本轮改动落地，文档同步更新）：

- `restartRequest` / `state` 载荷**不再输出** `deadlineAt` / `deadlineInMs` / `deadlineCutsTheRequest`，改为 `waitsUntilIdle: true`；
- 闸里删掉软/硬期限与「到点告警」分支：只要有会话在跑就是 `long-wait`（`reason: waiting-for-conversations`），**没有任何计时器、超时或默认值能让请求结束**；请求只有两种结局——闸门放行，或用户显式撤回；
- 「等很久」也不再等某个阈值才显示：请求一被挡住就报「已等多久 + 谁在挡」，日志与胶囊同步；
- `deferSoftMs` / `deferHardMs` / `deferPolicy` **读入但完全无效**，仅为兼容旧配置文件保留（建议下一版删除）；
- `forceRestartWhenBusy` 保留、默认关闭，语义明确为「**会打断正在运行的会话**」，不再被当作截止时间。

#### 3. 急救开关在「只剩一个 bundle 的 profile」上写坏 JSON（Windows 救援路径不可用）

**症状**：`emergency-toggle.ps1 -Action enable` 在单 bundle 场景下拼出的 JSON 多/少一个逗号，脚本自校验失败 → 自己回滚 → `exit 1`。也就是「Windows 上出事了想急救，开关根本打不开」。

**修法**：修正逗号插入位置；并把它钉成断言（修好之前那条断言是红的），避免再次悄悄回归。

#### 4. 备份清单没记账 → 界面误报「备份里没有」

**症状**：`dsh-codekg` 的文件明明在 `node_modules-link/dsh-codekg` 里，界面却说「备份里没有这个插件」。

**根因**：判断「副本里有没有它」用的是**活档的安装形态**（`node_modules/<name>` 是不是符号链接），而活档形态会和备份时刻不一致。

**修法**：manifest 新增 `plugins: [{ name, version, install }]`（只记真正拷进 `node_modules-link/` 的成功项，版本取副本自己的 `package.json`）；读取端顺序改成 **manifest → 扫目录 → 活档标志**，老副本没有该字段时扫目录兜底。真机实测：同一份备份上，`dsh-codekg` 由「备份里没有」变成「跟备份不一样」。

#### 5. 插件列表收敛：只列自研，内置/第三方各一句（文案纠正）

- 逐条列出的只有**能真正回退的**插件（链接安装的，或副本里确实有文件的），各自带「已在备份里 / 跟备份不一样 / [只恢复 X]」；
- **内置插件**：「另有 N 个内置插件：DSH 自带，不需要备份」；
- **第三方插件**：「另有 N 个第三方插件：**我们没有备份它们**，真出事时需要重新安装」；
- 删掉「备份里只有名字和版本」这类**暗示备份里有东西**的说法（中英都改）。

#### 6. 桌面快捷方式图标与设置页同源

`.lnk` 的 `IconLocation` 与设置页显示的图标现在来自**同一个** host 字段（`rescue.iconPath`，同一次存在性校验）；取不到图标时两边都明说「没有」，`.lnk` 省略图标而不是失败。同时修好了桌面定位：优先读注册表 `User Shell Folders\Desktop`，并按 GBK 解码 `reg.exe` 输出（否则桌面在 `G:\桌面` 这类中文路径上会被判成「找不到」而回落到猜的 C 盘目录）。

#### 7. 桌面救援快捷方式图标改用插件自带 icon（不再借用 DSH 可执行文件）

桌面救援快捷方式的图标现在是插件随包的 `assets/icon.ico`，**不再拿 DSH 自己的可执行文件顶替**——桌面上看到的是「救援工具」，不是那个已经坏掉的程序。包内没有这个图标文件时，`.lnk` 仍然会创建，只是不写 `IconLocation`（也就没有「图标路径不存在 → `Save()` 抛异常 → 快捷方式建不出来」这条风险）；运行期不会生成图标，也不回退到别的程序的脸。非 Windows 平台不提供桌面快捷方式，设置页给的是可复制的还原脚本命令。

#### 8. 排队重启在会话静默后永不触发（轮询器把自己停了）

**症状**：点了重启，界面说「已排队」；后来所有会话确实静默了，重启却一直没发生。`/health?state=1` 里 `restartGate.at` **冻在某一刻不再前进**（真机读数：`at` 停在 `23:09:21`、`waitedMs ≈ 719640`，也就是 12 分钟没再评估过一次），而重启请求的记录文件一直写着 `pending`。

**根因**：`tick()` 的停止条件把「还有没有排队中的请求」判给了**内存里的意图**。会话静默后内存意图被清掉 → `queuedRestartRecord()` 答 `null` → 轮询器认为「没有在等的请求」→ `stopPolling()` 自己退出 → **闸门从此再没被评估过**。记录文件还在说 pending，但已经没有人去读它了。

**修法**（两处，各自只认事实）：
- `queuedRestartRecord()` 直接读 `readRestartRequestRecord(stateDirOf())`，把 `queued` / `deferred` 当作 pending，**不再去问 `restartRequestInfo()`**——那个函数是给界面**汇报**用的，不该承担「现在该不该继续轮询」的判据；
- `summarizeRestartRequest()` 在内存意图已消失（`live === null`）但记录仍是非终态时回 `pending: true`：状态载荷不会因为意图没了，就把「还在排队」说成「没有请求」。

**可观测性（用户明确要求）**：闸门的判定结果（`allowRestart` / `quietForMs` / `blockedBy` / `reason`）被写进状态，下次打开 `?state=1` 就能看见「为什么还没放行、是谁在挡」，不再只留在日志里。

> 附一条测试侧结论（见 `docs/real-machine-verification-0.8.6.md` 的证伪实验）：上面第二处修法被回归测试钉住（把它回退掉，断言立刻变红）；**第一处没有被任何测试覆盖**——因为第二处让「汇报函数」自己也能答 pending，旧写法的第一处照样工作。第一处仍然保留：它的价值不是「再算一遍同一件事」，而是**不让轮询器依赖一个汇报用的函数**（当初的 bug 恰恰就是轮询器去问汇报器、汇报器答错）。

#### 9. 删掉「某个插件起不来？退回它的上一个版本 / 立即检查」入口

**为什么删**（用户决定，2026-11-02，原话意思是「没法定位具体哪个插件坏了」）：这个入口只能按「跟备份不一样」把插件列出来，那是一个**线索**，不是**诊断**。留一个做不到的承诺，比没有这个入口更糟。

**删了什么**：客户端与 web 端挂的是同一块，所以删一次两端都没了——整块 `pluginRecoveryItems`（标题、`立即检查` 按钮、「还没检查。点『立即检查』看看每个插件现在的状态。」空态、逐插件行与「只恢复 X」按钮、「另有 N 个内置/第三方插件」两句）、驱动它的 `usePluginRecovery` 钩子、`pluginInventoryRows` 与 `SETTINGS_STATUS_KEY`，`client.js` 净减 **214 行**；两个挂载点（设置页的备份折叠区、插件配置页）一并删除。

**词典同步收口**：12 个键 × 中英两份 = 22 条，镜像键数 **406 → 394**（两份逐键一致）；另删掉两处指向它的「引子」——折叠标题下的「内含：某个插件起不来？退回上一个版本」，以及桌面救援说明里「只想摘某个插件，请用上面『某个插件起不来』」这半句（英文镜像同步改）。删完在 `client.js` 与两份镜像里 grep，全部 0 命中。

**没有动后端**：浮动故障卡自己的恢复路径（`pluginInventoryUrlFor` / `restorePluginOnce` / `PluginFailurePanel` / `pluginFailure.restore`）全部保留且仍在调用——删掉的只是「在设置页/配置页列出所有插件并逐个回退」这个入口。

#### 10. 桌面快捷方式的图标从来自愈不了（重启多少次都还是旧图标），顺带修掉「跑测试会改写用户真桌面」

**真机症状**：`.lnk` 的 `IconLocation` 一直停在旧图标 `…\shortcut-icon-9c245e5b.ico`，写入时间是 `2026-11-02 23:02:33`——**宿主已经重启、新代码已经加载之后，它仍然指着旧图标**。也就是说「图标改用插件自带 icon」这件事，只对**当时点过按钮**的人成立。

**根因**：`createDesktopShortcut` 在全仓只有一个调用点（`index.js` 里 `POST action === 'shortcut'` 那条路由）。启动路径**从不写 `.lnk`**，所以旧快捷方式不会随着版本更新被纠正——重启一百次也不会自愈。

**修法**：`lib/rescue-paths.js` 新增 `readShortcutLink()` 与 `syncShortcutIcon()`：读回 `.lnk` 的 `TargetPath` / `IconLocation`，与「本版本应该用的图标」比较，**只有不同才写**；写完用 `SHChangeNotify` 让壳刷新图标缓存；`TargetPath` 原样保留（快捷方式仍然指向 `restore-profile.cmd`）。`index.js` 启动路径加一次校准，整段用 `try/catch` 包住——校准失败绝不拖累启动。图标文件名按内容哈希算，代码里没有硬编码 sha。

**真机读数**：修后 `IconLocation = …\storages\dsh-autorestart\shortcut-icon-1902bb15.ico,0`，`TargetPath` 仍是 `restore-profile.cmd`；第二次 sync 返回 `already-current`（幂等，不重复写）。

**顺带修掉的更糟问题**：在加这层 guard 之前，**跑一遍全量测试会把用户真实桌面上的 `.lnk` 改写**成 `%TEMP%` 里的图标——实测读到 `…\Temp\dsh-autorestart-it-recover-now-idle-…\shortcut-icon-1902bb15.ico`。测试环境的东西跑到用户桌面上去了。已加 `isInsideTempDir()`：**临时目录里的图标永远不会被写进真快捷方式**。

#### 11. 排队重启被作废之后，用户完全看不见发生了什么

**真机症状**：`2026-11-02 23:04:38` 请求的重启一直排队，等了 `8473292 ms`（约 **2 小时 21 分**）从未执行；宿主重启后，新实例的 boot-recovery 把它判成 `cancelled`（理由含 `stale-never-executed`）。而**设置页上什么都没有**——用户看到的是「没有排队重启」，就好像他从来没点过。

**修法**：设置页顶部加一条可见提示（`role=status`，标记 `data-dsh-autorestart-restart="cancelled-note"`，文本节点 `cancelled-text`），只有当最近一次请求 `state === 'cancelled' && by === 'boot-recovery'` 时出现。内容三件事：请求时间（`2026-11-02 23:04:38`）、人话时长（`约 2 小时 21 分`；≥60 分说「约 N 小时 M 分」、<60 秒说「几秒」）、以及「想重启再点一次就行」。

**不漏内部标识符**：`reason` 字段根本不参与渲染；测试逐串断言页面上不出现 `boot-recovery` / `stale-never-executed` / `deferred` / `queued` / `attempts`。**也不常驻**：从未请求、仍在排队、正常完成、用户自己取消、被别人取消——五种情形各有断言，都不画。

#### 12. `health.backups.available` **恒为 0**（不是偶尔算错，是永远算不出别的数）

**真机症状**：`health` 报 `backups.available: 0`，而磁盘上两份备份都在，其中一份 `intervention: false` + `certifiedBy: full-checks` 的那份**确实可还原**。

**根因**：`available` 是在一份**给页面看的投影**上判资格，而那份投影里**没有 `boot`、也没有 `trigger`** 这两个键（键不出现，不是 `null`）。资格判据要的正是一份副本「启动记录」是否证明它起来过、内容是否匹配——投影把证据裁掉了，所以判据永远拿不到料，结果**常数 0，永远不会变成别的数**。而真正的证据一直在读路径里（`readBackupMeta` 会翻译旧记录：旧 seed → `first-install`，旧签 + 指纹匹配 → 一段可用的启动事实），`listBackupIdentities` 也带着这两个字段。

**修法**：先取完整记录 `identities`，投影 `items` 仍由它派生（**投影字段一个都没增**），`available` 改在 `identities` 上统计——与看门狗、回退助手**同一个函数**，不再是两套尺子。

**为什么长期没被发现**：**没有任何一条测试断言过 `available` 的取值**。已补 4 条：根因复现（投影喂判据必为假）、三份同形副本的逐份计数、与 selector 同判据（两集合必须一致）、seed 靠 `trigger` 仍算可用；并做了证伪——把实现改回旧写法，其中 3 条立刻变红。

#### 13. 测试套件把临时目录漏在 `%TEMP%` 里（跑了几个月，攒下 13 万个目录）

**症状**：本机 `%TEMP%` 下的可用空间在慢慢变少，但没有任何一处报错——因为每次测试都"成功"。

**真实规模**（先把估算纠对）：先前只数了一个前缀，得到 `34448 个 / 4.17 GB`，**那是低估**。按本插件实际用到的**六种前缀**统计——`dsh-autorestart-*`、`dsh-restart-request-*`、`dsh-ar-*`、`dsh-ledger-*`、`dsh watchdog <label> `（含空格）、`ar-*`——实测共 **131,151 个目录 / 1,219,987 个文件 / 14,350 MB**。

**根因**：测试里到处 `fs.mkdtempSync(path.join(os.tmpdir(), <前缀>))`，但**没有任何一处负责删**。测试成功也漏、失败也漏；`node --test` 跑一次就多一批，几个月下来就是这个量级。

**修法**：新增 `test/_tmp-guard.mjs`——包装 `fs.mkdtempSync` / `fs.mkdtemp`，把落在 `os.tmpdir()` 下、且带本插件前缀的结果记进**本进程的集合**，在 `process.on('exit')` 里逐个删；同时导出 `cleanupTempDirsNow()` 供需要提前清的地方兜底。67 个测试文件首行加一行 `import './_tmp-guard.mjs'`。

**证据（干净窗口）**：`131151 → 跑完全量 → 131151`，**新增 = 0**；失败场景同样清——在一份副本里加一条必失败的测试，跑完 delta 仍为 **0**（说明守卫不靠"测试成功"这条路生效）。

**历史残留已清理**：两轮共删约 **12.9 万个**目录（123,788 + 5,215 + 2），**失败 0**；可用空间 **92.7 GB → 108.17 GB（释放 15.5 GB）**；`%TEMP%` 顶层目录 **5,942 → 725**；本插件六种前缀剩余 **0**。


### 修正：恢复插件后的可用性没有被验证

旧版本在恢复插件时，只把备份里的文件拷回原位，**不检查恢复出来的插件能不能正常加载**；恢复完成后即记为成功。实测中出现过「报告成功、插件仍是坏的」以及「把一份本来就坏的备份当成可以回滚的那份」两种情况。

0.8.6 起：
- 备份的身份需要证据——只有**当前正在运行、且四项启动检查全部通过**的那一份才会被写成 `known-good`；
- 恢复目标只在这类 `known-good` 备份里选；**一份都没有时不动手**，并在报告里写明原因；
- 每个备份记录它**凭什么**被写成 `known-good`（比对内容指纹），拿不出这份记录的旧备份一律不采信。

### 修掉测试的「墙上时钟依赖」

**症状**：同一份代码，08:56 全量 999/999 绿，09:01 变三条红（`integration.test.mjs` 的「boot pass restores…」、`plugin-recover.test.mjs` 的「THE BOOT PASS ONLY LOOKS…」与「a clean previous boot writes no report at all」）。

**根因**（不在实现，在 fixture）：`lib/plugin-recover.js` 的 `findLatestStartupLog` 用 `log.mtime <= cutoff` 判断"这是上一轮已结束启动的日志"——这是被测行为，**一行没动**。而这几处测试把 `bootAt` 写死成 `2026-11-01T01:00:00Z`（北京 09:00），它们写出的启动日志却是 `writeFile` 落的盘，**mtime 是运行时真实时钟**。于是真实时间一越过 09:00，日志就被判为"本次启动写的"，查找返回 `null`，三个用例同时红。

**修法**：把日志的 mtime **钉死到它自己描述的那一刻**（`fs.utimesSync`），让测试与墙上时钟彻底解耦；同时把两个 fixture 的"日志时刻 / 启动时刻"提成命名常量（`LOG_AT` / `BOOT_AT`、`RECOVERY_LOG_AT` / `RECOVERY_BOOT_AT`），避免有人把 `bootAt` 推到未来去"修"它——那等于改掉被测语义。

- `test/plugin-recover.test.mjs`：新增 `pinLogTime()`，`writeStartupLog` 与另外两处直接写日志的用例（clean boot、sinceMs guard）全部走它。
- `test/integration.test.mjs`：`pluginRecoveryFixture` 写完日志即钉 mtime（早于它用到的两个 `bootAt`）；「只读更早启动的日志」那条用例仍然在之后把 mtime 顶到 `01:00:04Z`，语义不变。
- **新增 2 条守卫断言**：`the boot-pass fixture pins its log strictly BEFORE the boot under test` / `the plugin-recovery fixture pins its log strictly BEFORE the boot under test` —— 断言 `logMtime < bootAt`、盘上 mtime 约等于钉死值（容忍文件系统取整）、且钉死之后 `findLatestStartupLog` 仍然找得到这份日志。以后谁再引入"靠 now 决定"的 fixture，会当场红。
- 实测：修复前 09:01 三条红 → 修复后 **09:04 全量 1001/1001 绿（exit 0）**；拷问脚本显示钉死后 mtime = `2026-11-01T00:00:01.100Z`，距 bootAt 恒 +3598.9 秒，与真实时间无关。
- 断言**一条没删、一条没放宽**，只是把 fixture 的时间来源从"现在"换成"它描述的那一刻"。

### 收敛：启动只提示不改文件、按需恢复单个插件、守夜人全部删除

> **这一节取代下面「报错型插件故障：自动换回好版本、只重启一次、写出可读报告」那节里的自动恢复部分。** 那节的检测、纯函数和报告格式都还在用；被拿掉的是「启动时自己动手 + 自己请求重启」。

#### 用户拍板（2026-11-01）

三件事，两件是"少做"，一件是"补上缺的那半"：

1. **不要再自动修** —— 实测证明 DSH 自己就能剔除坏插件并照常起来：桌面版 22 秒正常启动、坏插件路由 404、配置不动；WSL 托管版 2.0–2.6 秒起来、`package.json` md5 五次一致、守护脚本 62.9 秒内只 +1 次启动。插件再插一手自动恢复，等于在启动路径上多一个改文件的写者 + 多一次自动重启。
2. **把提醒搬到前台** —— 原来"检测到了"这件事只落在 health 字段和日志里，用户看不见。现在弹出来：哪个插件坏了、报了什么错，并给**一个**选项「只把这一个插件恢复到上一个备份版本」。
3. **守夜人（sentry）全部删掉** —— 与「关就是关」冲突，不再维护。

#### ① 启动路径：只读、只写报告，不动文件、不请求重启

- 启动时改调新函数 `detectPluginRecovery()`（`lib/plugin-recover.js`）：读**上一次启动**的日志 → `findPluginFailures` 解析 → `mergeFailuresByPlugin` 归并 → 写 `<stateDir>/last-plugin-recovery.json` → 暴露 health 字段。
- **启动路径不再调用 `applyPluginRecovery`，也不再调用 `requestRestart`**（单测钉住：恢复前后 profile 里每个文件的 sha256 不变、没有 `<plugin>.broken-*` 证据目录、`state.restart === null`）。
- 报告里的 `actions` **恒为空**：什么都没做，就不能写"overwrite"假装恢复过。`backupKind` / `restoredAt` 仍然填（回答"有没有备份可恢复、恢复到哪个时点"），弹窗据此决定按钮是否可用。
- `plugin-recovery.json`（attempt 预算 / handled 指纹）**启动路径也不再写**：自动恢复没了，这两个记账就没有读者了。
- `runPluginRecovery()` / `collectPluginRecovery()` 保留导出（现有集成测试直接驱动它们，且逻辑本身没错），但**启动流程不再调用**。

#### ② 新增按需入口：只恢复一个插件

- `POST /__dsh_autorestart/plugin-restore`，body `{ "plugin": "<name>" }`。
- 返回 `{ ok, plugin, mode, restoredFrom, restoredAt, backupKind, needsRestart }`（另带 `changed` / `evidence` / `at` / `reason`）。
- 只恢复**被点名的那一个**：真副本 → `overwrite`（现场目录先改名为 `<name>.broken-<ts>` 留证据，绝不删除）；链接安装 → `replace-link`（软链同样改名留证据，备份内容顶替）。
- **幂等**：现场已等于备份 → `already-consistent`，不写任何文件，`needsRestart: false`。
- **失败也是 HTTP 200**：`ok:false` + `reason`（"没有备份" / "拷不进去"）。500 会让浏览器分不清"没有备份"和"宿主崩了"。
- 每次尝试写 `<stateDir>/plugin-restore-history.json`（最多 20 条，最新在前）；health 新增 `pluginRestore` 字段带最近一条。`pluginRecovery` 的形状**保持不变**（`continuum_status` 的严格 output schema 也没动）。
- 这一条路径**跳过**自动恢复的两个循环守卫（`duplicate` / `needs-human`）：那两条是"机器该不该自己动手"，人再点一次不是循环；幂等检查仍在保护磁盘。

#### ③ 前台弹窗（`client.js`）

- 新增 `PluginFailurePanel`，挂在 `conversation.input.dock`（和安装提问、新功能公告同一个位置：不盖界面、不碰倒计时）。
- 显示：标题「有插件没加载成功」、每个插件的名字 + 它报的错（最多 3 条，其余只报数量）、备份时间、以及每个插件一个按钮「只恢复 <plugin>」。没有可用备份时按钮不出现，直接说"只能手动处理"。
- 点完就地显示结果：恢复成功（重启后生效）/ 已经和备份一致 / 恢复失败的原因。
- 新增中英词条 12 条（`pluginFailure.*`）。

#### ④ 守夜人删除

- 删除 `lib/sentry.js`、`lib/sentry-install.js`、`supervisor/sentry.js`、`test/sentry.test.mjs`、`test/sentry-install.test.mjs`、`docs/sentry.md`（共 6 份）。
- `README.md` / `docs/README.zh.md` 的"未接线备用件"段落改写成「已移除（2026-11-01，用户拍板：与『关就是关』冲突，不再维护）」。
- 源码里**没有任何 import 引用**过它（这几份文件本来就是未接线的备用件），所以删掉不影响任何加载路径。
- **清理守夜人残留引用**（3 处，都指向已删除的文件/概念，删完才不留悬空指针）：
  - `package.json` 的 `files` 数组删掉 `"supervisor/sentry.js"` —— 那个文件已经不存在了，留着只会让打包清单指空；
  - `lib/watchdog.js` 里"用尽次数"的失败文案由「rely on the sentry」改成「no further rollback will be attempted」，如实描述现在的行为：看门狗是**最后一道自动步骤**，它放弃之后就得人来看报告（同时把该处注释补上这个理由）；
  - `test/watchdog.test.mjs` 里那条 `/sentry/` 断言不再是「指向谁接手」，改成**正向断言新文案** + **反向断言旧词已不存在**（`doesNotMatch(/sentry/i)`）——断言没有删，只是跟着文案走。

### 报错型插件故障：自动换回好版本、只重启一次、写出可读报告

#### 缺口

「坏法」有两种，原来只接住了其中一种：

- **进程级**（宿主根本起不来，比如 `EADDRINUSE`）——已有看门狗 + 重启前快照负责，这次不动；
- **报错型**（宿主起来了，但某个插件 entry **静默没激活**，功能直接 404）——原来**没有任何人管**：日志里明明写着 `<plugin>: failed to import: <error>`，界面却一切正常，用户只会看到某个功能"莫名其妙没了"。

#### 现在

- **检测**（新增 `lib/plugin-failure.js`，纯函数）：`findPluginFailures(text, { sinceMs, logAt })` 认得四种真实日志行 —— `dsh: warning: N entry did not activate`（总括行，不点名）、`<plugin>: failed to import: <err>`、`<plugin>: import failed ...`、`- <plugin>: loading`（审计时还停在 loading，等于没激活）。**不认识的行一律忽略**：尤其**故意不认**进程级启动失败那段 `startup failed: ... / Failed plugins (1): ... / Error: EADDRINUSE` 转储 —— 那是看门狗的活，两个机制抢同一件事只会互相打。
- **恢复**（新增 `lib/plugin-recover.js`）：拿最近一次身份为 `known-good` 的备份里该插件换回现场。
  - 备份有 `node_modules/<name>` 真副本 → `overwrite`：现场目录**改名**为 `<name>.broken-<ts>`（**留证据，绝不删除**），副本拷回去；
  - 备份只有 `node_modules-link/<name>`（链接安装的内容）→ `replace-link`：现场软链同样**改名留证据**，备份内容顶替（与既有 force 语义一致）；
  - 备份里没有 / 插件不在本 profile 启用清单里 → `no-backup`：**不动**，写清原因。
- **幂等**：拷贝前先比现场与副本（相对路径 + 大小 + sha256）；一致就 **不拷、不重启**，决策记 `already-consistent`。
- **防循环（硬要求）**：
  1. 同一份旧日志不许被当成新故障 —— 只读**上一次启动**那份日志（本次启动写的那份还不可能有自己的审计结论），行时间早于该次启动的一律不算，再用「插件 + 错误首行 + 日志时间」做**指纹**，指纹进 `plugin-recovery.json` 的 `handled` 后只能处理一次（再遇到记 `duplicate`）；
  2. 根因不在插件（缺 peer 依赖、缺宿主能力）时换回也没用 —— **同一插件一个周期内只动手一次**，第二次只报不动、`needs-human`，且**不请求重启**。一次没有任何插件故障的启动会把周期清零。理由更正确：恢复是拿好版本顶替现场，恢复完现场就是好代码，所以**不存在"越修越坏"的循环**，真正的循环只有上面两个。
- **只改过文件才重启**：`no-backup` / `duplicate` / `already-consistent` / `needs-human` 四种情况的 `restartRequested` **恒为 false**（有单测钉住）。重启走**现有入口** `requestRestart`（同一个 gate / 快照 / 续跑），**没有第二套重启机制**。
- **接入启动流程**（`index.js`）：启动后、写 ready 标记之前跑一次 —— 读日志 → 检测 → 计划 → 恢复 → 写 `<stateDir>/last-plugin-recovery.json`（`{ at, atIso, failures[], actions[{plugin,mode,restoredFrom,restoredAt,backupKind}], restartRequested, needsHuman }`，其中 `restoredAt` / `backupKind` **取备份自己的 meta**，回答"恢复到了哪个时点"）。
- **可见**：health 路由新增 `pluginRecovery` 字段（没发生过就是 `null`），`continuum_status` 工具同样返回它，并**同步写进工具 output schema**（严格 schema 下漏声明一个字段会让整个工具报废）。

#### 分工（写进 README 与中文 README）

| 故障 | 谁负责 |
|---|---|
| 进程级：宿主起不来 | 重启前快照 + 看门狗（`lib/watchdog.js` / `lib/restart.js`），回滚 + 拉起 |
| 报错型：宿主起来了、某个插件没激活 | 本条：检测 + 换回好版本 + 一次重启 + 报告 |

两条路径不共享状态、不互相触发：`pluginRecovery` 只描述"报错型"的事。

#### 验证

- `node --test plugins/dsh-autorestart/test/*.test.mjs` → **1067 / 1067 全绿**（基线 1017，本次 +50）。
- 新增单测：`test/plugin-failure.test.mjs`（四种行、无关文本 → 空数组、进程级转储 → 空数组、`sinceMs` 窗口、指纹稳定/去重、超长截断）、`test/plugin-recover.test.mjs`（四条分支、改名参数断言、幂等、attempt=1 允许 / attempt=2 拒绝、报告字段与 meta 来源、日志挑选）、`test/integration.test.mjs` 追加 10 条（端到端恢复与报告、四种"不重启"、只读上一轮日志、health 字段与工具 schema）。

### 链接安装的插件现在也进备份、也能被还原

#### 缺口（实测发现的真问题，不是为实验造的）

profile 的 `node_modules` 里有 **5 个插件是符号链接/联接**（`dsh-autorestart`、`dsh-codekg`、`dsh-github-guard`、`dsh-release-board`、`dsh-secret-vault`，都指向 `Documents\deepseek-harness\default-workspace\plugins\<name>`），而身份为 `known-good` 的备份里 **118 个真副本、0 个链接插件**：备份把链接本身记下来了，链接**背后的内容一个字节都没有**。后果是**负责救命的 dsh-autorestart 自己也救不回来**。

#### 现在

- **备份**（`lib/backup.js`）：新增 `collectLinkedPlugins`（只收 `dsh.profile.bundles` 里启用的、指向目录的 reparse point），`manifest.json` 新增 `links: [{name, target, kind, exists, readable, copied, files, bytes}]` + `linkFiles` / `linkBytes`，链接的**内容**另存 `node_modules-link/<name>/`（不和真副本混在一起）。本机实测 5 个插件 1216 个文件 / 69.5 MB。清单只加字段、不改名 —— 三个读者（还原脚本、看门狗、`lib/rescue.js`）都不受影响。
- **还原**（`scripts/restore-profile.ps1`，仍是纯 ASCII 无 BOM）：新增 `-ForceLinkPlugins` 开关；**默认档**保留健康的链接（开发目录继续“改完即生效”），**force 档**用备份内容顶替。每个链接插件都打印一行结论 `kept` / `replaced` / `target-missing` / `no-backup`（**不许静默跳过**），顶替原因写进 `links-restore.txt`。
- **看门狗**（`lib/watchdog.js`）：和脚本共用同一套判定（`decideLinkRestore`）——目标不存在/读不了 → 顶替；**第一次给链接一次机会，`attempts >= 2` 就顶替**；没有副本 → 不动它（**绝不删掉放不回去的东西**）。
- **顺手修掉两个真机踩到的坑**：
  - `fs.cpSync` 往一个**带死链接**的 `node_modules` 里写会直接把 Node 进程打死（Windows，`0xC0000409`，无栈无消息），而 `fs.existsSync` 对死链接返回 **false** —— 现在先按 `lstat` 认出死链接、清掉再复制；
  - `rescue-strings.zh.json` 的 `restore.snapshotSuffix` 有 2 个占位符、调用只传 1 个参数 → 快照配置坏了的时候脚本不是报「这份快照不是 profile」而是格式化报错直接挂掉。

### 2026-11-03 桌面档演练失败与三处修正

**演练失败读数（12:49:19 → 12:51:51，原样）**：12:49:19 的 `last-watchdog-report.json` = `result: armed`、`tier: none`、`arbiter: v1`、`armOutcome: failed`、`armError: null`、`armFailedSteps: []`；`watchdog-pending.json` **从未出现**；12:49:25 新宿主读坏清单崩溃（**崩溃日志本机找不到**：`.dsh` 全树按 12:45–12:55 扫描只看到 `clear-cookies.log` 与 `last-cookie-clear.json`（均 12:49:24）、`restart-276.cmd` 与 `restart-gate.json`（均 12:49:19），`.dsh\logs` 里最新的启动日志停在 10-31）；12:51:51 兜底计划任务 `LastResult = 1`、**脚本一行没跑**；之后两次手工跑 `restore-profile` **只还原了 `config/`**，`node_modules` 没还原 → 插件全丢。

**三处修正**：

- **布防不再依赖清单**（t65 → 收口 t66）：布防阶段不再需要读那份可能已经坏掉的清单。全量 **1451 / 1451**；新增测试 **3** 条；证伪 A / B / C / D；CodeKG `diff ok`、verify **70 / 70**。
- **体检 → 按需修复**（t67 + t69）：`lib/profile-health.js` 给出**三种答案**；**只补缺的**，改完**回读**，**幂等**；还原脚本支持 `-CheckOnly`；看门狗判定 fine 时**不还原**；补 parity 测试，证伪「只改一边 → parity 必红」。自跑 verify **64 / 63 / 0 / 1 skip，exit 0**。
- **报告不再说假话**（t60–t62）：看门狗**每落地一个事实就写一次进度报告**，撤防按「是否真的救过」判 `recovered` / `disarmed`，不再把 `restored` / `relaunched` 抹成 `false`。

**一条纪律（写下来，别再犯）**：**在用户正在使用的 profile 上做「注入坏清单」演练本身不成立**——故障材料与布防材料是同一份文件，注入故障等于把布防材料一起弄坏。以后**只许在隔离实例上做**，且**故障必须出现在布防之后**。

### 2026-11-03 隔离 WSL 实例上的复验（t71–t74）：布防 → 还原 → 拉起走通了

桌面档演练失败之后，同一天在**隔离的 WSL 实例**上重做了这件事（WSL `Ubuntu-22.04` / 用户 `fg`；profile `~/.dsh/profiles/web`，链接安装；状态目录 `~/.dsh/storages/dsh-autorestart`；守护循环 `~/supervise-web.sh`；布防入口 `POST /__dsh_autorestart/park`，**body 必须带 `{"sessionId":"…","restart":true}`**，否则只答 `restartRequested: false`）。

- **布防成功（t71 → t73）**：坏清单下 `watchdog-pending.json` **出现了**（t+10s…t+240s 每次采样 `pending=YES`），报告 `result: "armed"` / `armOutcome: "armed"` / `armError: null` / `armFailedSteps: []`（旧代码是 `armOutcome: failed` / `tier: none` / `armFailedSteps: ['there is no profile directory to restore into']`）。
- **布防要拿 profileDir，而 profileDir 也是从清单推出来的（t72 + t73）**：真机读数 `error: the profile directory is unknown` → 宿主每次**成功启动并确定 profileDir 之后**把它作为**事实**持久化（复用既有 `state.json`，带 `at` 与来源）；布防按 **运行时内存 > 持久化记录 > 快照** 三条取路，三条都失败时把**各自的原因**逐条写进 `armFailedSteps`。修完：`state.json` 里出现 `"profileDir": { "dir": "/home/fg/.dsh/profiles/web", "at": 1793690696061, "source": "profile bundles scan" }`（旧代码没有这项），布防 `armOutcome: "armed"`。
- **快照失败不再关掉还原点（t74）**：快照失败时仍然对既有副本调用 `selectRestoreTarget`，挑不到时把**拒因逐条写清**并给下一步。真机读数（15:43:00–15:47:29）：`restored: true`、`restoreTarget: /home/fg/.dsh/storages/dsh-autorestart/backups/2026-11-03T04-16-19-152Z`（磁盘上 `intervention=false`、`boot={started:true, contentMatched:true}` 的那份）、`restoreBlocked: false`、`restores: 1`、`error: null`、`restoreCandidates: [{name: "2026-11-03T04-17-07-466Z", exclusion: "intervened"}]`；**t+250s：`listening=1`、`manifest=3120c71a90877bfc…`、新 bootId `bb888192-b3c3-40c2-88a3-b8a1e45a1bef`**；清单 sha 回到原件、**不需要手工放回**、health `{"ok":true,…}` → **实例已恢复正常**。
- **两处口径如实说明**：报告里的 `restoredFrom` 仍是 `null`（这份报告用 `restoreTarget` 承载「还原自哪一份」）；`relaunched: false` —— 宿主是**自己回来的**（守护循环在它起来后把看门狗撤防了）。
- **全量**：**1475 / 1474 pass / 0 fail / exit 0**；CodeKG `diff ok`（27 处改动全部在 allow 内）。

**本轮未实测 / 未观察到的（如实列出）**：`@goodandready/dsh-goal@0.2.33`、`dsh-dispatch-guard@0.2.1` 本轮**未实测**（证据库里没有它们的记录）；**POSIX parity 在本机被 skip**（本机没有 POSIX shell）。

**文档**：两份实测文档合成一份 —— 看门狗各轮真机读数（R1–R55）**全文并入** `docs/real-machine-verification-0.8.6.md`，原文读数逐条保留，原来标着「未验」的仍然标着未验；`npm` 描述里那句「起不来就还原」也收窄成「**这次重启**没回来才还原」。

### 2026-10-30 的首批改动

#### 看门狗：修掉「只许跑一次 / 拉起前不通行证 / 报告不落盘」三个毛病（用户拍板：只改看门狗，守夜人不进主线）

- **① 看门狗任务用真 node 启动，不再拿客户端当解释器。** 注册一次性任务时原来是手拼命令：`'"' + process.execPath + '" "…watchdog.mjs" …'`。在桌面版里 `process.execPath` 就是 `DeepSeek Harness.exe`（Electron 客户端），于是这个"看门狗"每次都会**再开一整个客户端**，看门狗根本没跑过。现在统一走 `buildWatchdogTaskCommand`（`lib/watchdog-schedule.js`）：解析到**真 node**（进程本身是 node → 安装目录自带的 runtime node → PATH），解析不到就**拒绝注册**并把原因写进日志，**绝不退回 exe**。Windows 计划任务把程序与参数交给 XML 的 `<Command>` / `<Arguments>`（不再 `cmd /c` 套壳，引号不会被吃掉）；systemd 那档拿 `[node, script, --state-dir, …]` 数组；detached 那档拿按 `CommandLineToArgvW` 规则加引号的命令行。
- **② 每一轮拉起之前先清 `dsh-auth-*` 通行证 cookie。** 清理顺序固定在 `lib/watchdog.js` 里：还原快照 → **清 cookie** → 拉起 → 等 ready。带着 71 个过期 cookie 拉起来就是再死一次（Cookie 头撑过 16 KB → 431 → 客户端报 "Web authentication failed"）。清理脚本永不阻塞救援（自己 exit 0），但**结果一定写进报告**：清不掉绝不能看起来像清过。
- **③ 失败也一定落报告。** 无论 recovered / not-needed / abandoned / decided / failed / 次数用尽，每一轮都写 `<stateDir>/last-watchdog-report.json`（哪一档、`healthCheck`、试了几次、每次的 `restored` / `cookieClear` / `relaunched` / `ready` / 退避、以及为什么停）。
- **可在有上限的次数内重试，不再"只许一次"**：`maxAttempts`（默认 **3** 次，硬上限 **10** 次 —— `lib/watchdog.js` 的 `DEFAULT_MAX_ATTEMPTS` / `MAX_ATTEMPTS_CEILING`）声明在 pending 标记里；每轮开始前重新问那三个问题（ready / 有实例活着 / health 应答），两次尝试之间的退避是 **15s → 45s**（封顶 45s，`DEFAULT_BACKOFF_MS = [15000, 45000]`；尝试次数更多时沿用最后一档）。快照只在第一轮还原（同一快照再拷一遍改变不了什么），**cookie 每次拉起前都清**。

#### cookie 清理：可覆盖 / 可观测 / 可自证

- **删除条件放宽**：`host_key = '127.0.0.1' AND name LIKE 'dsh-auth-%'`，**不再要求 `path = '/'`**。官方代码总是写 `Path=/`，但漏删一个 cookie 它照样会发到 127.0.0.1、照样占满 16 KB 头；多删一个的代价只是一次重新登录。
- **可观测**：清理脚本把结果写成 `<stateDir>/last-cookie-clear.json`（`{at, atIso, ok, removed, reason}`，`.tmp` + rename 原子写），插件健康路由新增 `cookieClear` 字段暴露「上次清理结果」。**不谎报当前 cookie 张数**：运行中的浏览器锁着 cookie 库，所以 `live` 恒为 `null`，`liveNote` 写明原因；"还没清理过"和"清理失败"是两个不同答案，都不当成成功。
- **可自证**：版本号升到 **0.8.6**；`health` 的 `version` 与 `package.json` 一致（`pluginVersion()` / `PLUGIN_VERSION_FALLBACK` / 包版本三者对齐，有单测钉住），真机上一眼能看出新代码是否真的被加载。

#### 覆盖边界（这次也写进 README 与中文 README）

看门狗是一个**窗口**，不是常驻保安：它只在**我们自己要重启宿主**的那一刻布防，宿主起来后立刻撤掉。**窗口之外没有任何人看着** —— 凌晨被系统杀掉的宿主、手动双击启动即崩的客户端、早上发现 0 进程，都不会被拉回来（插件随宿主一起死了，也没有一次性项被注册过）；那时只剩 `scripts/restore-profile.cmd` 可以手动双击。看门狗也只还原一份快照 + 拉起宿主，修不了宿主自己的 bug。

> 覆盖"窗口之外"的常驻守夜人（0 进程 + profile 被 `sanitizeProfile` 清空）在本仓库里是一份**未接线的备用件**（`lib/sentry.js` / `lib/sentry-install.js` / `supervisor/sentry.js`，见 `docs/sentry.md`）：**不注册任何工具、不会自动安装、没有 clean-exit 钩子**，启用需要另开任务。

## 0.8.5 — 2026-10-30

### 备份

- **每份备份都有身份，自动回滚只认其中一种**（用户决定，2026-10-30）：备份目录里多了一张 `meta.json`，把每份拷贝标成 `known-good`（这份是在一次重启之前拍的，而那次重启的健康检查后来应答了）/ `snapshot`（本次快照）/ `unknown`（旧备份，身份层之前的）。身份记的是「拍完之后发生了什么」，不是对插件可用性的评价。第一次安装时种子一份 `known-good`；每次启动后健康检查应答时，把这次重启前拍的那份提升为 `known-good`；重启失败时只回到最新的 `known-good`——**本次快照永远不会被当成回滚目标**，因为它可能正是坏掉的那一份（改坏插件再点重启就是这个场景）。
- **没有可回滚的身份就不动任何文件**：回滚前先找 newest `known-good`，找不到就零还原，报告里写 `no-known-good: <原因>`，看门狗也不 arm（没有可还原的目标，挂上去只会再写一遍坏配置）。
- **保留 3 份，其中一种身份不参与 prune**：默认 `maxBackups = 3`，超出删最旧的那份，但 `known-good` 不会被 prune 掉。
- **旧备份不会被自动回滚**：没有 `meta.json` 的拷贝（身份层之前的版本）标成 `unknown`，只展示、不参与自动回滚。
- **设置页看得见身份**：备份列表每行先写「身份 · 版本」（`known-good` / `snapshot` / `unknown`），下面是原有的时间与大小；列表上方加一段中文说明，讲清三种身份各自记录了什么、看门狗只还原 `known-good`、第一次安装会种子一份、最多保留 3 份、`unknown` 不会被自动回滚、手动回退会先二次确认再重启。`?state=1` 与 `health?state=1` 的 `backups.items[]` 因此多了 `kind` 与 `version` 两个字段。（0.8.6 起备份列表的行上**不再显示**身份与版本，也不再显示每份的大小——用户决定 2026-11-02，理由是不由插件判定哪一份安全；一行就是「备份时间 + 回退到这一份」，总占用改成列表上方的一句汇总「实际占用 {size}，当前 {n} 份」。`kind` / `version` 仍由宿主给出、仍供自动回滚读取。）
- **可以手动回退到任意一份备份**（含更早、后面没有启动记录的那份）：列表每行多一个「回退到这一份」按钮，点了先弹二次确认（写清还原哪一份、当前状态会被覆盖、还原后会自动重启），**确认后才动**；取消则什么都不发。服务端新增 `POST /__dsh_autorestart/rollback-to`，只接受**备份目录名**（必须是本机列表里的那一份，路径 / 路径穿越直接拒绝），顺序是：①先把当前状态存一份快照（`reason: before-manual-rollback`，所以这次回退本身还能再退回来）②还原选中的那份 ③写 `last-manual-rollback.json` 回执（何时 / 哪一份 / 结果 / 第 ① 步存下的那份快照）④走既有重启流程请求一次重启（插件自己绝不 kill 进程）。当前状态存不下来、或看门狗正持有回滚锁时直接拒绝（409），不会出现「还原了一半」。

### 现场

三次真机反馈说的是同一件事：**浮层说的不是真话**。先是重启被打断、备份早就结束了，「DSH 重启前备份中」却一直挂着不消失；修完这个，又出现备份做完后**整整 25 秒**界面（浮层和底部胶囊）一起说「正在重启…」而实际什么都没在重启——宿主把重启交给了 detached helper，helper 还在等自己的空闲复查，被拒之后才把阶段改回等待；再后来是「被打断之后我还有大活要干，一直悬浮很烦人」。

### 修复

- **阶段必须有去有回**：新增 `deferRestartStage()`，把「重启被推迟」的每一条路径都写成 `waiting`：闸门回收（又有会话忙）、detached helper 拒绝杀进程、重排重试、helper 调度失败；记录里带 `reason`（`deferred: conversation-active` 之类），事后能看出是推迟而不是在跑。放弃重启时一并清掉阶段。
- **`snapshotting` 只在真拷贝期间存在**：备份函数一返回（拷完 / 取消 / 抛错），阶段立刻离开 `snapshotting`——拷完就标 `restarting`，取消就清空，抛错就走推迟。以前从拷贝结束到真正执行重启之间那一整段（arm watchdog、写判定记录、调度 helper）都还挂着 `snapshotting`，一旦推迟就再也回不来。
- **`restarting` 只表示「即将 / 正在杀进程」**：备份一结束、标记它**之前**先当场复查一次空闲门，被挡就在同一次 tick 退回等待（`deferred: conversation-active after snapshot: …`），命令行不跑、watchdog 不 arm；进入 `restarting` 之后（等 helper / 等调度）**每 350ms** 复查一次，一有会话忙立刻降级回等待（`deferred: conversation-active while restarting`）并重新排上——几十秒的假 `restarting` 窗口没有了。
- **残留中间态不许跨进程继承**：启动时读到 `snapshotting` / `restarting` 一律改写——新进程起来是 `back`，同一进程里插件重载则是 `waiting`（`reason: boot: …`）。
- **同一次重启请求不重复备份**：快照是这次重启的回滚点，不因为重启要等待就作废。请求里记下本次已完成快照（`state.restart.snapshot`：请求时刻 + 目录 + 体积/文件数），重试时三个条件都满足就直接复用——**同一请求**、**目录还在**、**manifest 体积对得上**；任一不满足才重新拷贝。请求被取消 / 完成，标记随请求对象一起消失，下次重新备份。用户那次 205 MB 白拷一遍的事故不会再有。
- 新增 `restartPhase.reason`（状态路由与 health 简报都带）。

### 界面

- **被暂缓就说被暂缓，绝不说「正在重启」**：`waiting` 且 `reason` 以 `deferred:` 开头时，浮层文案是「**有新会话在跑，重启已暂缓**」+ 小字「等它结束会自动继续 · 已等 N 个会话」（英文 `A conversation just started — restart postponed` / `It will retry automatically when idle`）；渲染优先级最高，同一次渲染里阶段还写着 `restarting` 也直接画暂缓文案，旧词一帧不留。「正在重启…」只在真的进入杀进程阶段才出现。
- **暂缓卡片是通知，不是进度条**：显示 **4 秒**后自动收起（胶囊继续显示「待重启 · 等待 N 个会话」），新的暂缓（新的阶段时间戳）会再通知 4 秒；「备份中」「正在重启…」不受影响，活儿还在就一直显示。
- **陈旧保护**：`snapshotting` 必须 10 秒内有过更新（拷贝期间每个进度 tick 都刷新 `at`），任何中间阶段 15 秒内 `at` 没变就当过期，**直接不画**。
- **状态轮询跟着状态提速**：重启进行中（`pendingRestart` 且阶段是等待 / 备份中 / 正在重启）时，共享轮询从 2 秒临时降到 **500ms**，被新会话打断这件事一秒内就能反映到浮层；重启结束立刻恢复 2 秒。页面隐藏时不轮询，可见性恢复立刻补查一次；同一时刻只允许一个在途请求。

### 文档

- **npm 一句话描述换成新口径**（`package.json` 的 `description`）：原来只讲「等空闲→重启→续跑」，现在把「重启前快照 + 起不来自动还原 + 倒计时关机 + Windows 桌面 / 托管 dsh web（Windows / WSL / Linux）都可用」一起讲清；这句是 npm 搜索结果那一行，**必须随新版本发布才生效**。
- **README（英）/ docs/README.zh.md 补行为说明**：被打断时显示「重启已暂缓」而不是「正在重启」、暂缓卡片 4 秒后收起、阶段超过 15 秒无更新视为过期不再显示（胶囊仍显示等待数）。

### 验证

- `node --test plugins/dsh-autorestart/test/*.test.mjs` → **全绿**（细节见本次提交说明）。
- 宿主侧新增用例：拷完被拒的重启最终是 `waiting` 且 arm watchdog 那一刻已是 `restarting`；helper 门禁拒绝后阶段回到 `waiting`；另一进程残留的 `snapshotting` 不带进新进程；同进程重载残留的 `restarting` 被重置；备份完成后会话立刻变忙 → 同一次 tick 就是等待；`restarting` 期间会话变忙 → 守卫回调一触发即降级（复查周期断言落在 300–500ms）；备份完成 → 暂缓 → 重试**不产生第二个快照目录**且 `snapshotBytes` 不变；取消后重新请求 → 重新备份；快照目录被删 → 重新备份。
- 界面侧新增用例：15 秒 / 10 秒陈旧边界；`snapshotting` 15 秒无更新不渲染、3 秒内有更新正常渲染；`waiting` + `deferred:` 渲染「重启已暂缓」且不含「正在重启」（中英各一条）；真 `restarting` 仍「正在重启…」；降级后下一次渲染即改口；暂缓卡片 4 秒后收起、再暂缓再出现；运行中的卡片不会被收起；轮询 500ms / 2000ms 切换、隐藏页不发请求、慢响应单飞。
- 真机复现路径由主会话验证（打断一次重启，看浮层是否立刻改口、是否 4 秒后收起、重试是否不再拷一遍）。

## 0.8.4 — 2026-10-29

**只改文档与版本号，行为没有变化。**

### 文档

- **README（英）/ docs/README.zh.md 补齐 0.8.3 的真实界面行为**（npm 页面上原来还是 0.8.2 时代的旧描述）：
  - 重启阶段显示在**主界面居中浮层**（centered overlay card），**只排队等空闲时不出现**，只在真的备份 / 重启时出现，回来显示 1.5 秒后消失；
  - 胶囊只有**一句短话**（≤12 字），长句降级为 tooltip，详情在点开的面板里；
  - 备份进度是**真进度**（MB + 百分比），单位自适应（`92 KB` / `156 MB`），**备份快就一闪而过、不人为拉长**；
  - 设置改动有回执：保存成功后**设置在面板内部顶部**（面板自己的 sticky 条）显示绿色「已生效 / Saved」+ 时间，3 秒淡出；失败红色「没保存成功 / Not saved」并保留宿主给的原因；
  - 备份列表改成两行：`备份时间 / Backup time 2026-10-29 22:08`、`备份大小 / Backup size 156 MB（含已装插件 / plugins included）`，**不显示时区偏移**。
  - 槽位表补上 `shell.overlay` 里的重启阶段浮层，并说明保存回执渲染在设置面板内部（不占窗口级浮层）。

### 版本号

- `package.json` 与 `index.js` 的 `PLUGIN_VERSION_FALLBACK` 同步到 **0.8.4**，两份 README 的「当前版本」同步。

## 0.8.3 — 2026-10-29

**重启阶段搬到界面正中：不再挤在输入框那一行被截断，靠数字说话，也不是常驻。**

### 现场（真机截图）

阶段那行字挤在输入框工具行的小胶囊里（22px 高、一行宽）。窗口不宽时「正在等待所有会话空闲…（还有 1 个会话在忙）」被省略号吃掉，用户看不出卡在哪、还要不要等。另一次截图里浮层上的「等待会话空闲」挂了十分钟不消失——那笔重启只是在**排队等空闲**，其实什么动作都没在跑。

### 改

- **阶段改为主界面居中浮层**（`shell.overlay` 槽位，id `autorestart-restart-overlay`）：320px 固定宽、水平垂直居中、圆角、半透明，`pointer-events: none`——点哪里都照样点到下面的界面，不挡输入。
  - `snapshotting`：「DSH 重启前备份中」+ **真实进度条** + 「12.3 / 40 MB」+ 百分比（数字来自拷贝循环的实测字节，没测到就一个数字都不写）；
  - `restarting`：「正在重启…」，一直挂着，直到宿主真的退出；
  - `back`：「已回来」，**1.5 秒**后自动消失；
  - `waiting`：**浮层不出现**——只是排队等空闲，没有任何动作在跑，会话数交给胶囊去说；
  - state.json 里残留的旧阶段（`pendingRestart === false`）和页面的第一帧，都**不画**。
- **窄窗按字号缩放，不截断**：浮层里没有 `text-overflow`、没有省略号、不换行；窗口不够宽时用 `clamp()` 缩字号，数字永远完整可读。
- **底部胶囊恢复短句**（≤12 字、单行）：等空闲时「待重启 · 空闲后自动重启」/「待重启 · 等待 N 个会话」；备份中 / 重启中 / 回来时整行换成「重启前备份中」/「正在重启…」/「已回来」。长句只留 tooltip，细节全部交给浮层。
- **胶囊与面板的数字同源**：修掉「胶囊说还有 1 个会话、点开面板却说等 0 个任务」。两处现在读同一个 `blocking` 数字——Host 在 `restartPhase.blocking` 里单独报出它，不再只藏在句子中。
- **设置修改有回执**：改完设置，面板里给回执——成功是绿色「已生效」+ 时间；失败是红色并保留原因、不自动消失。
- **回执贴在设置面板内部顶部**（`position:sticky` + `top:0`，往下滚动设置内容也一直可见；条高 30px，覆盖不挤压表单），不再浮到窗口层——`shell.overlay` 上那条注册已删，提示只出现在本插件的设置页里，关掉设置页即清空。
- **口径统一**：悬停提示里的「任务」改成「会话」（英文 session(s)），和胶囊、面板保持一致。
- **体积按大小自动选单位**：一份 92 KB 的 profile（Web/WSL）如果按 MB 印就是「0 MB」甚至「0.0 MB」，等于把一次真的备份说成什么都没干。现在 `92 KB` / `156 MB` / `12.3 MB` / `0 B` 各按大小选单位，进度行两侧也各带单位（`12.3 MB / 40 MB`）。浮层**没有任何保底显示时长**：备份快就一闪而过，慢就一直在，出现与消失完全跟随真实阶段（用户拍板：「浮层不用保底时间，短就算了，不用硬加长」）。Host 侧 `restartPhase.snapshotBytes` 仍跨阶段记录真实体积，供界面与诊断使用。
- **说清是什么备份**：光看「正在备份」看不出备份的是什么，所以浮层改成「DSH 重启前备份中」、胶囊改成「重启前备份中」（英文 "Backing up before DSH restart" / "Backing up…"），进度条与 MB 数字不变。设置页与 tooltip 那句长句也一起改成同一个说法：「DSH 重启前备份中（预计 X 秒，已完成 Y MB）…」（英文 "Backing up before DSH restart (about Xs, Y MB done)…"），「慢就明说」那条也把主语补成「DSH 重启前备份比预期慢…」，全产品不再出现孤立的「正在备份」。

### 验证

- 单元测试 **760 → 801 项全绿**（新增 `test/restart-overlay.test.mjs` 19 条、`test/settings-save-notice.test.mjs`、`test/pill-count-source.test.mjs`）。
- 两个演练仍是 exit 0：`node scripts/drill-watchdog.mjs`、`powershell -File scripts/drill-rescue.ps1`。
- 客户端 bundle 仍是整文件一个 IIFE（`test/client-bundle-isolation.test.mjs` 守着）。

## 0.8.2 — 2026-10-29

**线上缺陷修复：宿主起来之后没有撤销看门狗，会把好环境回滚掉。**

### 事故现场（真机，19:19–19:21）

触发重启 → `watchdog-pending.json` 写入、`dsh-autorestart-watchdog` 计划任务注册成功、报告写 `armed`；新宿主 19:20:20 起来，health 连打 3 次都是 200；**但 `watchdog-ready.json` 从头到尾没出现**，`watchdog-pending.json` 还在、计划任务还在 `Ready`。当时是人工 `Unregister-ScheduledTask` 拆掉的——没人管的话，90 秒后它会还原快照并再拉起一个实例，**把一个健康的环境回滚掉**。

### 根因（已复现）

health 路由里那段"写 marker + 撤看门狗"的代码读的是 `stateDirOf()`——那是 runtime 工厂内部的闭包变量，**模块级函数根本看不见它**。所以每次请求都在第一行就抛 `ReferenceError: stateDirOf is not defined`，外面那个 `catch {}` 把异常吞了：路由照样回 200，marker 没写、pending 没清、计划任务没删，任何地方都没有痕迹。

- 复现方式：用测试上下文调真实的 health 路由，断言 marker 出现——旧代码失败（`ready written: false`）。
- 同源的第二个坑：`clearPending` / `readPending` 当时也没被 import，`armWatchdog` 注册失败的回滚分支同样会抛 `ReferenceError`。

### 修

- **health 路由不再靠闭包**：状态目录改由 `runtime.stateDir` 提供（`runtime` 上新增 `stateDir` / `pluginVersion`）。这类"路由看不见工厂内部变量"的错误从此没机会重演。
- **撤销拆成独立模块**（`lib/watchdog-disarm.js`），三件事分开做、都留痕：
  1. **先写 ready marker**（同步、read-back 校验）——它是唯一能阻止回滚的东西，绝不再依赖计划任务是否删成功；
  2. 清 `watchdog-pending.json`；
  3. 按 pending 自己写的 tier/taskName 删调度项（不再硬编码名字），删完**回查**（`schtasks /Query`）确认真的没了。
- **失败必须重试并留痕**：默认 3 次、退避 120ms/240ms；每次失败都带 `error.name` + `message`，写进 `watchdog-disarm.json`、health 响应、诊断文本（"报告一个问题"），不再静默。
- **开机就撤销，不等任何人来问**：`apply()` 里注册完路由立刻跑一次 disarm。即使一次 health 都没人打，宿主起来就会把看门狗撤掉；health 路由仍是第二道保险（后台清理，不拖慢响应）。
- **兜底（最要紧的一条）：看门狗回滚前必须自己问一次 health**。`runWatchdogFlow` 新增 3b 步：直接 HTTP 问 `127.0.0.1:<port>`（端口依次取实例记录 `access.json`、pending 里的 port、旧 `healthUrl`），**只要有一台在应答就绝不回滚**（`result: not-needed`）；一个端口都问不到时，额外再等一轮、复查 ready marker 与 pending，仍然没动静才允许回滚。
- **顺手修掉的版本号 bug**：runtime 里那份 `pluginVersion()` 读的是 `../package.json`（插件目录的上一层），永远返回 `unknown`；health 于是把 `unknown` / 硬编码常量当版本报出来。现在统一走模块级读取，`health.version` 是真正加载的版本。

### 演练

`node scripts/drill-watchdog.mjs` 从三个场景扩到**四个**，新增：

- **场景 ④「宿主起来了但没写 ready marker」**（就是这次事故）：假宿主只应答 health、绝不写 marker，并且**真实注册一个 Windows 计划任务**；断言 watchdog `result: not-needed`、`healthCheck: healthy`、**一次还原都没有**、pending 已消失、**计划任务真的被删掉**（`schtasks /Query` 查不到）。

### 重启阶段化 UI（同版发布：点下去 1 秒内就有反馈，备份有真实进度）

用户反馈："点『0 秒后重启』之后十几秒什么都不动，其实在备份 156MB，我会以为按钮没反应 / 0 秒是假的 / 有 bug。"

- **四个阶段立刻可见**：`waiting`「正在等待所有会话空闲…」→ `snapshotting`「正在备份配置和插件（预计 X 秒，已完成 Y MB）…」（0.8.3 起改为「DSH 重启前备份中（预计 X 秒，已完成 Y MB）…」）→ `restarting`「正在重启，稍后自动继续…」→ `back`「已回来，接着干」。阶段写在 checkpoint（`restartPhase`）里，点击的**同一次调用**就把 `waiting` 落盘并 persist，界面下一次轮询（2 秒一次，且点击后立即再拉一次）就能看到。
- **备份进度是真的**：`createBackup` 改成**文件级拷贝循环**（原来是 `fs.cpSync` 一次性拷完，既没进度也不能取消），边拷边报 `{ files, bytes, total }`，`total` 是拷之前量出来的真实总量；拷贝过程**每 120ms / 每 40 个文件让出一次事件循环**，所以取消请求能在拷贝途中被服务，进度也能在拷贝途中到界面。
- **备份阶段可取消**：取消后拷贝在下一个文件处停下，**半成品快照目录被删掉**（不留一个看着能还原的假备份），请求被撤回、宿主不重启；**进入 `restarting` 后取消被拒绝**（HTTP 409 + `reason: not-cancellable` + 原因），界面按钮置灰并说明"正在重启，已经不能取消了"。
- **两处都能读到**：`/__dsh_autorestart/health?state=1` 与 `/health` 都带 `restartPhase`（阶段、双语文字、可取消性、`slow`）和 `progress`（files/bytes/total/percent/ageMs）。
- **慢就明说**：备份超过 300 秒，或字节数 60 秒没动 → 显示「备份比预期慢（可能磁盘很忙），还在继续…」，绝不假装正常进度。
- **界面**：composer 那颗 pill 多一行阶段文字（含进度），设置页「重启设置」组标题下常驻一行同样的状态（pill 只在有待办重启时出现，设置页那行一直都在）。

### 验证

- 单元测试 **740 → 753 项全绿**（新增 `test/watchdog-disarm.test.mjs`：事故复现、开机自动撤销、marker 读写与 read-back、失败/重试/留痕、按 pending 选调度项、诊断文本、流程里"健康就不回滚"、问不到端口多等一轮）。
- 阶段化 UI 再加 **`test/restart-phase.test.mjs`（6 项，累计 760 项全绿）**：①点击后 1 秒内可读到 `phase='waiting'`（含 state 文件与 state 路由两处）②备份中 `progress.bytes` 单调增长且等于最终写入量 ③备份中取消 → 半成品目录消失、宿主没重启、请求被撤回 ④`restarting` 阶段取消被 409 拒绝并给出原因 ⑤慢拷贝两种文案 ⑥里程碑：健康拷贝报真实 MB 与预计秒数、没有测量前不报任何数字。
- 演练四场景 + 三档调度真机触发全部 exit 0。

## 0.8.1 — 2026-10-29

**修复打包遗漏**：0.8.0 的 npm 包按 `package.json` 的 `files` 白名单打包，而那份白名单只收了 `scripts/*.ps1` 与 `scripts/*.cmd`——**三个 POSIX 自救脚本（`restore-profile.sh` / `emergency-disable.sh` / `drill-rescue.sh`）、`scripts/README.md`、`scripts/rescue-strings.zh.json` 全都没进包**。Linux / WSL 用户装完 0.8.0 后，文档让他去双击/运行 `scripts/restore-profile.sh`，那个文件却不存在。

现在把白名单补齐（`.sh`、`.mjs`、`scripts/README.md`、`scripts/rescue-strings.zh.json`、`CHANGELOG.md`），并用 `npm pack --dry-run` 逐项确认：**54 → 61 个文件**，三个 `.sh` 都在。单元测试 740 项仍全绿。

0.8.0 的内容与行为没有其它变化；只是那个包缺文件。

## 0.8.0 — 2026-10-29

这一版把"出事之后怎么办"做成真正的闭环：**起不来就自动还原、再拉起、留下报告**，并且桌面端与各种 Web 托管端（Windows / Linux / WSL）都覆盖。

### 新增

- **看门狗（watchdog v2）**：重启前登记一个一次性监护者；新实例按约定报到就算过关，否则**先复查一次**（防误判），确认真的没起来才**自动还原重启前的快照 → 再自动拉起一次 → 把结果写进报告**。最多还原一次、拉起一次，绝不死循环；回滚前先探活，绝不双开。
- **三档调度，跨环境都可用**：Windows 一次性计划任务 → Linux/WSL 的 systemd-run → 自建后台进程（setsid nohup）。都没有时**明确告知"没有自动回滚"**，绝不假装有保护。
- **同一时刻只有一个监护者**：v2 可用时不启动旧的 v1；v2 不可用时才回落 v1；报告里记 arbiter 字段，出事能一眼看出当时是谁在监护。
- **POSIX 版自救包**：restore-profile.sh / emergency-disable.sh / drill-rescue.sh（与 Windows 的 .cmd/.ps1 同一套规则：先把坏的那份挪走留证、还原后回读校验、路径闸门、不自动重启）。
- **设置页「出事了怎么办」**：按平台显示对应的救命脚本绝对路径，可复制、可打开文件夹；Windows 还能一键在桌面放一个快捷方式（只有你点才创建）。
- **装上就告诉你有没有兜底**：第一次启用时真的建一个空计划任务验证能力（建 → 回读校验 → 删 → 再确认删掉），不能用就直接说清"会丢失：重启后起不来时不会自动恢复"。
- **平台能力矩阵**：docs/platform-matrix.md 列出 13 条能力 × 5 个平台，逐格标清能用、有前提（并写明用户会看到什么）与做不到。

### 修复

- **同一次重启出现两个看门狗会互相废掉**：旧的 PowerShell 看门狗只还原不拉起，若它先抢到锁，新的看门狗会放弃 → 结果是"配置回滚了却没有任何东西在运行"。已改成仲裁者，同一时刻只允许一个。
- **集成测试会往真实机器注册计划任务**（留下空壳任务）。测试改为注入，不再碰系统。
- 计划任务的触发时间曾写成 UTC，导致**任务会晚 8 小时才触发**；改为本地时间。
- 看门狗里一个忘记 await 的探活判断让 Promise 恒为真，看门狗每次都"放弃"；已修并加回归用例。

### 文档

- 讲清**关机倒数会关掉哪台机器**：Windows 桌面 / Windows web → 关这台 Windows；**WSL 里的 web → 关掉整台 Windows**（不是关 WSL）；容器里没有可靠的关机方式（界面会这么说）。
- 自救包补齐"Windows 用哪个、Linux/WSL 用哪个"，并写明 restore-profile 与 emergency-disable 的分工与选择口诀。
- 记录写 POSIX 脚本踩过的三个坑（dash 数单引号里的括号、双引号里的 sed 转义被吃、嵌套 JSON 平铺 grep 找不到）。

### 验证

- 单元测试 **740 项全绿**（node --test plugins/dsh-autorestart/test/*.test.mjs）。
- 看门狗演练（三档都真触发）+ Windows 自救演练 + **WSL 里的 POSIX 自救演练** 全部 exit 0。
- 全部脚本字节级纯 ASCII（rescue-strings.zh.json 无 BOM），机器上无残留计划任务。
- 未真关电：POSIX 的关机链路只验证到"计划层"（用户决定不为一条常识证据断开会话），矩阵里如实标注。

## 0.7.0 — 2026-10-29

这一版的主题是**认得出自己在什么环境里、并且永远不双开**，外加一个用户真能点到的问题反馈入口。
### 八、重启记录不再撒谎（2026-11-07）

**问题**：备份真做了，记录却说没做。gen 539 那一次，快照 319,549,069 字节、7.9 秒、`snapshot.taken=true`，
而同一份 verdict 里写着 `executionEntered: false`、`branch` 为空、`compareDifferences` 为空 ——
读这份记录的人只会得出一个结论：这次没备份。

**四处一起改**：

- **诊断可查**：每次重启的每个分支都写下 `branch` / `branchReason` / `branchTrail`（比对中、跳过、已备份、
  备份失败、被门延后、取消……），并把 `executionEntered` 与 `settledBy`（`main-flow` / `boot-recovery`）
  写进记录 —— 谁做的事、谁收的口，都写在纸上，不用再从 `attempts` 反推。
- **内容差异不再被丢**：`compareDifferences` 的白名单漏了 `kind: 'content'`（t34/t36 早就开始产出它），
  于是每一处**真实内容差异都被静默丢弃**，原因只剩一句泛泛的 `plugin-tree-differs`。已补上。
- **收尾不擦记录**：新实例起来收口时，不再重写主流程已经写下的事实，只补齐缺失字段并标记 `settledBy`；
  `branchGeneration` 也不再把这个空值伪造成 `0`。
- **轮询不停死 + 早退补快照**：`executeRestart` 的早退路径（无重启方式、异常）都会把轮询装回去，再也不会
  「门放行后没有人再执行」；而在任何一次尝试结束之前，若请求还没有快照，就先比对、按需备份，再结束
  ——「被门延后一次」不再等于「这次没备份」。

**真机读数（gen 540，修复后）**：`snapshot.taken=true`、**319,556,747 字节**、`executionEntered=true`、
`branch=changed-backed-up`、`branchGeneration=540`（不再是 0）、`settledBy=boot-recovery`、`result=ok`，
`compareDifferences` 首条点名到文件：
`{ path: "node_modules-link/dsh-autorestart/test/boot-verdict.test.mjs", kind: "added", live: { size: 5586 }, copy: null }`
—— 这正是这次重启真正多出来的那个文件。

**上一代反例（gen 539）**：同一台机器、同样做成了备份，记录却显示「没进入执行」。两代之间的差别就是上面四处。

