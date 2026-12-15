# 第 1 步实现说明：重启的参与者只能是根会话（2026-12-13）

> 合同：`docs/future/restart-cycle-2026-12-13.md` §第 1 步。
> 本文只写**实现说明**：改了什么、唯一的口径是哪一条、判据读数是多少、故意改坏会红在哪。
> 行号以本工作区当前文件为准（`index.js` 18542 行 / `lib/checkpoint.js` 3221 行 / `lib/identity.js` 165 行）。

---

## 0. 一句话结论

**重启的参与者只能是根会话**：子代理会话（`session.header.origin === 'subagent'`）没有自己的 inbox，
宿主会用 `session/agent-busy: session "<id>" is owned by subagent routing` 拒绝它，所以子会话 id
**永远不许**出现在 `state.restart.requesters`、`state.sessions[*].pendingResume` 或可恢复名单里。
本步把"这个 agent 属于哪个根会话"收成**一个函数** `rootSessionIdOf(agent)`（`lib/identity.js:134`），
所有登记 requester 的地方都问它。

---

## 1. 唯一口径（一个决定只留一条路）

| 事实 | 唯一实现 | 位置 |
|---|---|---|
| 这个 agent 的 origin 是什么 | `sessionOriginOf(agent)` | `lib/identity.js:51` |
| 这个 agent 是不是根会话 | `isRootAgent(ctx, agent)` → `sessionOriginOf(agent) !== 'subagent'` | `index.js:4185` |
| 这个 agent 属于哪个根会话 | `rootSessionIdOf(agent, resolveSession?)` | `lib/identity.js:134` |
| 子会话的父会话是谁 | `subagentParentOf(agent)` | `lib/identity.js:75` |
| 这个会话是不是宿主按 subagent routing 拥有的 | `isSubagentSession(state, sessionId)` | `lib/checkpoint.js:1880` |

**删掉的旧路**：`index.js` 里那份本地 `subagentParentOf` 已删除，改为从 `lib/identity.js` 导入
（全仓搜 `subagentParentOf` 只剩一处定义 + 若干调用）。
`isRootAgent` 原先只读 `agent.session.header.origin`，而 `subagentParentOf` 先读 `agent.origin` ——
两条口径对"没有 header 的 agent"结论相反。现在两条都走 `sessionOriginOf`：**header 优先，
header 没写 origin 时才回落到 agent 自己**。

---

## 2. 改点清单

| # | 位置 | 改了什么 |
|---|---|---|
| 1 | `lib/identity.js`（新文件） | `rootSessionIdOf` / `sessionOriginOf` / `subagentParentOf` 三个函数，只有这里是"身份"的定义处 |
| 2 | `index.js:13031`（内部重启工具） | `sessionId = exec.agent.id` → `sessionId = rootSessionIdOf(agent, runtime.sessionIdentityOf)`；取不到根就是 `null`（**不回落到子会话 id**） |
| 3 | `index.js:13577`（`continuum_cancel_restart`，scope=mine） | 同样用根会话 id 去撤自己的请求；子代理撤的是**根会话**那一条 |
| 4 | `index.js:9608`（`handOverRestartToLiveInstance`） | 交接记录里的 sessionId 也是根会话 id |
| 5 | `index.js:5234`（`describeBlocker`） | kind 由 `isRootAgent` 决定（原来由"能不能读到父会话"决定）→ 没有父会话 id 的子代理**不再被当成会话** |
| 6 | `index.js:9656`（`markBystanderConversations`） | 判定换成同一个口径：`blocker.kind !== 'session'` 就跳过 |
| 7 | `index.js:5390` + `index.js:11112`（`runtime.sessionIdentityOf`） | 父链解析器：从 `ctx.agents.get(id)` 读 origin/parentSession，供 `rootSessionIdOf` 走链 |
| 8 | `lib/checkpoint.js:2470`（`requestRestart`） | 入口 assert：bySessionId 若是子会话 → **不算 requester**（`bySessionId=null`、requesters 不加它、不 markPendingResume）；上一轮遗留的子会话 requester 也不再被带进新一轮 |
| 9 | `lib/checkpoint.js:1483`（`beginBoot`） | ① 存量清理：`lastResumeError` 命中 `owned by subagent routing` 的 pending → `pendingResume=false` + `reasons` 加 `subagent-owner`；② requesters 里指向子会话的条目在算 `wakesUp()` **之前**被剔除（计数 `droppedSubagentRequesters`）；③ 子会话永不被唤醒（`wakesThis()`） |
| 10 | `index.js:4925`（boot 调用点） | 把两个计数写进日志：`dropped-subagent-requester` 与 `subagent-owner` |

**新增的状态字段**：没有。session entry 的形状是契约（`test/checkpoint.test.mjs` 钉住 key set），
所以子会话的标记写在**已有的 `reasons` 数组**里（`subagent-owner`），session entry 的 key set 一个没动。

---

## 3. 判据与读数（真实数量，不写死）

| 判据 | 怎么证的 | 读数 |
|---|---|---|
| ① 子代理请求重启 → requesters 只有根会话，子会话不 pending | `test/mark-interrupted-conversations.test.mjs`「a delegated child that asks for the restart registers its ROOT conversation, not itself」 | requesters = `['sess-root']`（**1 条**）；`sessions['sess-child'].pendingResume` ≠ true；`sessions['sess-root'].pendingResume` = true |
| ② beginBoot 遇到子会话 requester → 剔除且不重试 | `test/checkpoint.test.mjs`「beginBoot drops a requester that names a session the host refuses as subagent-owned」 | `droppedSubagentRequesters = 1`；requesters 剩 `['sess-root']`（**1 条**）；子会话 `resumeAttempts = 0` |
| ③ 存量 pending（`lastResumeError` 含 `owned by subagent routing`）→ 下次 boot 清零 | `test/checkpoint.test.mjs`「a pending session the host refused as subagent-owned is cleared instead of being retried」 | `clearedSubagentSessions = 1`；`pendingResume=false`、`pendingSince=null`、`reasons` 含 `subagent-owner` |
| ④ null 身份不算 requester | `test/mark-interrupted-conversations.test.mjs`「a child whose root cannot be told registers nobody」 | requesters = `[]`（**0 条**）、`bySessionId = null`、`willResume = false` |
| ⑤ 根会话 id 归一 | `test/checkpoint.test.mjs`「the root of an agent is the conversation the restart belongs to」 | 9 个断言：3 个根会话答自身、3 个子代理答根（含子代理的子代理）、3 个不可读答 `null` |
| ⑥ 闸门口径统一（子代理不是会话） | `test/checkpoint-stalled.test.mjs`「a delegated child is reported as a child, not as a conversation」 | 3 个 blocker：1 个 `kind='session'`、2 个 `kind='subagent'`（含 1 个**读不到父会话**的） |

**回归读数**：`node --test test/` → **1755 pass / 0 fail**（本步之前是 1746；新增 9 个用例）。

---

## 4. 「故意改坏 ⇒ 必红」（逐条实测过）

| 改坏的地方 | 红的用例 | 实测 |
|---|---|---|
| `rootSessionIdOf` 改成直接返回 `agent.id` | 判据 ① ④ ⑤ | **4 个用例红**（tests 46 / pass 42 / fail 4） |
| `beginBoot` 不再剔除子会话 requester | 判据 ② | **1 个用例红**（tests 27 / pass 26 / fail 1） |
| `beginBoot` 不再做存量清理 | 判据 ③ | **1 个用例红**（tests 27 / pass 26 / fail 1） |
| `describeBlocker` 的 kind 回退到旧口径（读父会话） | 判据 ⑥ | **2 个用例红**（tests 20 / pass 18 / fail 2） |

---

## 5. 这条机制"扫了什么、扫了多少"

- **扫的地方**：每次 boot 扫两处 —— `state.sessions` 的**每一条** entry（存量清理：找
  `lastResumeError` 含 `owned by subagent routing` 的）与 `state.restart.requesters` 的**每一条**条目
  （剔除指向子会话的）。两处都是**按条目数**扫，不是抽样；条目数由状态文件决定，读数写在日志里
  （`dropped-subagent-requester: N`、`subagent-owner: N`）。
- **扫的代价**：O(条目数)，无网络、无 IO；`beginBoot` 本来就要遍历 `state.sessions`。
- **不扫的地方（有意）**：不查宿主、不问网络、不猜 `agent.id` 的形状 —— 子会话只由
  **origin** 和**宿主的原话**（`owned by subagent routing`）认定。

---

## 6. 与其它步骤的关系（留给第 2 步）

- 第 2 步的 `willBeResumed` / `resumedSessionIds` 要读的就是 `state.restart.requesters` ——
  本步保证了这个列表里**只有根会话**，第 2 步不必再判身份。
- 第 5 步的恢复参与方广播里，`interruptedSessions` / `recoveredSessions` 也只会是根会话。
