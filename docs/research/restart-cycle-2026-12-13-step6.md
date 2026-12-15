# 第 6 步实现说明：闸门可点击 + join/唤醒引导文案（2026-12-13）

> 合同：`docs/future/restart-cycle-2026-12-13.md` §第 6 步。
> 本文只写**实现说明**：改了什么、唯一的口径是哪一条、判据读数是多少、故意改坏会红在哪。
> 行号以本工作区当前文件为准。

---

## 0. 一句话结论

**闸门可以点了**：待重启药丸的面板里，占用重启的会话**一条一个可点条目**，点一下就跳到那个会话
（走宿主自己的 `uiWorkspace.openSession`）。**文案把三件一直混着的事讲清楚了**：
`continuum_apply` 在已有重启时**会 join**、**只读状态不会 join**、**等 ≠ 会被唤醒**（看
`continuum_status` 的 `youWillBeResumed`）。

---

## 1. 之前坏在哪

| # | 症状 | 后果 |
|---|---|---|
| 1 | 面板只说「还在等 2 个会话」，**不说是谁**（名字只在 tooltip 里，tooltip 又放不下） | 用户读到数字却没法去那个会话，只能自己一个一个找 |
| 2 | 工具说明里**没有 join** 这件事 | 模型在已有重启时调 `continuum_apply`，不知道这一调会**登记**它，于是它以为自己会被唤醒——而实际上早先那版 join 只是「推一句文案」，谁都没登记 |
| 3 | 工具说明里**没有「等 ≠ 会被唤醒」** | 模型把「重启在排队」读成「重启后我会自动继续」，这是两句不同的话 |
| 4 | `continuum_status` 的说明里**没有 `youWillBeResumed`** | 模型无从判断自己会不会醒，只能猜 |

第 2 条是第 2 步（`lib/apply.js` 的真 join）已经修掉的**行为**；本步补的是**说明**——
行为改了而说明没改，模型读到的还是旧规则。

---

## 2. 唯一口径（一个决定只留一条路）

| 事实 | 唯一实现 | 位置 |
|---|---|---|
| 「这次重启会不会唤醒我」 | `willBeResumed(state, sessionId)` | `lib/checkpoint.js`（第 2 步落的） |
| 「这一轮有哪些会话」 | `resumedSessionIds(state)` | `lib/checkpoint.js`（第 2 步落的） |
| 药丸的 `waiters` | `resumedSessionIds(live)` | `index.js` `?state=1` 路由（第 2 步落的） |
| 「这个会话的阻塞项叫什么、点开是谁」 | `blockerLinkEntries(entries, t)` | `client.js`（本步新增） |
| 「点一下打开会话」 | `openSessionById(sessionId)` → `workspaceService(ctx).openSession` | `client.js`（本步新增，复用已有的 `workspaceService`） |

**本步没有新增任何状态字段**：面板里「重启后本会话会自动继续进度」那一行是从**已有的**
`info.waiters` 推出来的（药丸只对**这一轮的登记会话**显示，而这一轮的名单就是会被唤醒的名单
——第 2 步定的「登记者 = 会被唤醒者」），所以这一行说得准，而且**没有一个新状态**跟着它走。

---

## 3. 改点清单

| # | 位置 | 改了什么 |
|---|---|---|
| 1 | `client.js` `blockerLinkEntries` | 新增导出：把 `blockedBy` 分组成**可点的条目**。**分组用计数用的那把钥匙**（`blockerTaskKeys`）：一个会话和它自己的子智能体是**一条**（一个任务 = 一个条目 = 一个数字），所以列表和上面的数字永远不会打架。名字取**宿主给的权威标题**（`describeBlocker` 读会话标题服务得来的 `label`），**不取子代理自报的名字** |
| 2 | `client.js` `blockerLinkEntries` | **子代理不是一次对话**：条目开的是**创建它的那条会话**（`parentSessionId`）。父会话读不到时（关机卡片只有标题没有 id）**这条不可点**——插件不提供一个自己兑现不了的点击 |
| 3 | `client.js` `openSessionById` | 新增：走宿主自己的 `uiWorkspace.openSession`（`client.js` 里本来就有的 `workspaceService`）。**从不抛错**：宿主没这个服务、或它拒绝，就什么都不做 |
| 4 | `client.js` `clientContext` | 新增：把宿主的 `ctx` 存一份，组件才能自己够到那个服务（`apply(ctx)` 时存下） |
| 5 | `client.js` `BLOCKER_LINK_STYLE` | 新增：条目**长得像链接**（宿主主题色 + 下划线），**不是按钮**——面板里仍然只有**一个**按钮（取消那个） |
| 6 | `client.js` `RestartPill` 面板 | 新增：阻塞项渲染成一条一个可点条目，带 `data-session-id`（它打开的会话）、`role="button"`、`tabIndex=0`，**回车/空格也能开** |
| 7 | `client.js` `RestartPill` 面板 | 新增一行「重启后本会话会自动继续进度」（复用已有的 `panelResume` 词条）——药丸只对这一轮的登记会话显示，所以这句话说得准 |
| 8 | `client.js` 词表 | 新增 `cancelBlockersTitle` / `cancelBlockerAria`（中英各一条） |
| 9 | `locale/zh.json`、`locale/en.json` | 同两个词条（镜像，词条测试逐字比对） |
| 10 | `index.js` `continuum_apply` 说明 | 新增：「队列里已有重启时，调用本工具会 **join**……**只读状态不会 join**，**等 ≠ 会被唤醒**」（impl-core 落的，本步的判据钉住它） |
| 11 | `index.js` `continuum_status` 说明 | 新增：「每个会话带 **`youWillBeResumed`**……看它判断自己会不会醒」（impl-core 落的） |
| 12 | `README.md`、`CHANGELOG.md` | 同一口径的第三、第四处说法（AGENTS.md §14「一处口径只有一种说法」） |

**没有新增状态字段、没有新增依赖、没有改设计语言**：新样式只用宿主已有的主题 token，
形状跟面板里已有的行一样。

---

## 4. 判据与读数（真实数量，不写死）

| 判据 | 怎么证 | 读数 |
|---|---|---|
| ① blockedBy 有条目时渲染出带 `data-session-id` 的可点节点 | `test/pill-cancel-panel.test.mjs`「every blocker of the gate is an item that carries the session it opens」 | `['sess-y','sess-z']`（两条，各带自己的 id） |
| ② 工具说明包含 `join` 与 `youWillBeResumed` 两个关键词 | `test/pill-cancel-panel.test.mjs`「the tool descriptions keep the join and the wake-up guidance」 | `continuum_apply` 命中 `/join/i`；`continuum_status` 命中 `/youWillBeResumed/` |
| ③ 语言一致性 | `test/locale-consistency.test.mjs` | 词条镜像逐字相同 |

**定向读数**（Windows）：

```
node --test test/pill-cancel-panel.test.mjs test/locale-consistency.test.mjs test/pill-count-source.test.mjs
⇒ status 0 :: tests 49 | pass 49 | fail 0
```

**全量回归**（Windows）：

```
node --test test/
⇒ status 0 :: tests 1777 | pass 1777 | fail 0
```

---

## 5. 故意改坏 ⇒ 必红（真跑过，不是注释）

| 改坏什么 | 结果 |
|---|---|
| 去掉条目上的 `data-session-id`（闸门不再可点） | **4 例红**：「every blocker of the gate…」「a click on a blocker opens THAT session…」「the keyboard opens a blocker too…」「a delegated child opens the session that CREATED it」 |
| 点击不再调 `openSessionById`（宿主没被要求打开会话） | **2 例红**：「a click on a blocker opens THAT session…」「a delegated child opens the session that CREATED it」 |
| 面板不再说「重启后本会话会自动继续进度」 | **1 例红**：「the panel says that this session will be woken up after the restart」 |
| 列表改按**原始会话 id** 分组（不再用任务键） | **1 例红**：「the list and the number above it count the SAME tasks」 |

改回来之后：49/49 绿。

---

## 6. 它扫了什么、扫了多少

| 东西 | 扫的是谁 | 数量 |
|---|---|---|
| `blockerLinkEntries` | 面板这一次要显示的阻塞项（`others`，已去掉本会话自己的） | 面板上有几条就是几条——本步的用例是 **2** 条（`sess-y` / `sess-z`），另有 1 条子代理（父会话 `sess-parent`）与 1 条读不到父会话的子代理 |
| `blockerTaskKeys` | 同一个阻塞项列表，分组成「一个会话 + 它的子智能体 = 一条」 | 与面板那个数字（`waitingTaskCount` → `countBlockerTasks`）**同一个函数**，所以列表和数字永远一致 |
| `openSessionById` | 宿主的服务 `uiWorkspace` | 每次点击问一次；宿主没有这个服务时返回 false，**不抛错** |

---

## 7. 留给下一步

- 第 4 步（reload 单入口 + 账本）与第 5 步（恢复参与方）改的是 `index.js`，**与本步的客户端改动没有交集**。
- 本步**没有新增状态字段**，所以第 4/5 步不必把客户端的任何一个键写进 `state.json` 的契约。
- 重启级实测（桌面端 + 托管 web）由验证者执行，证据写 `docs/measurements/`。
