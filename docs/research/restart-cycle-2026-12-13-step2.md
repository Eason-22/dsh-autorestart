# 第 2 步实现说明：重启周期的唯一名单（join / willBeResumed / status 一套口径）（2026-12-13）

> 合同：`docs/future/restart-cycle-2026-12-13.md` §第 2 步。
> 本文只写**实现说明**：改了什么、唯一的口径是哪一条、判据读数是多少、故意改坏会红在哪。
> 行号以本工作区当前文件为准。

---

## 0. 一句话结论

**「登记者 = 会被唤醒者」**。一个重启周期只有一份名单（`state.restart.requesters`），
名单上的人会被唤醒，名单外的人不会被——不管他还带着什么别的标记（`pendingResume`、在可恢复名单里）。
本步把这个"谁会被唤醒"收成**一个函数**（`willBeResumed` / `resumedSessionIds`，`lib/checkpoint.js`），
并把 join 从「只推一句文案」改成**真登记**。

---

## 1. 之前坏在哪（两个半的问题）

### 1.1 join 是空话：说了「重启之后接着说」，却没登记

`lib/apply.js` 的 already-queued 分支（合同点名的那段）原来只往答案里 push 一句
「重启之后接着说」，**没有把调用方写进 pending 周期、也没有 markPendingResume**。
后果：重启真的来了，被承诺「接着说」的那个会话**永远不醒**——用户看到的是一句谎话。

### 1.2 「谁会被唤醒」有三套读法

| 读法 | 位置 | 读的是什么 |
|---|---|---|
| ① 启动恢复 | `lib/checkpoint.js` `beginBoot` 的 `wakesUp` | 自己读 `requesters` |
| ② 药丸浮层 | `index.js` `?state=1` 路由的 `waiters` | 自己收 `requesters` **再加 `bySessionId`** |
| ③ 状态报告 | `index.js` `continuum_status` | **没有这一项**（读者无从知道） |

三套读法 = 三个答案。同一个文件里「等待重启的会话数」在不同地方能数出不同的数。

---

## 2. 唯一口径（一个决定只留一条路）

| 事实 | 唯一实现 | 位置 |
|---|---|---|
| 这个会话会不会被当前周期唤醒 | `willBeResumed(state, sessionId)` | `lib/checkpoint.js:2515` |
| 当前周期会唤醒哪些会话 | `resumedSessionIds(state)` | `lib/checkpoint.js:2532` |
| 把调用方登记进已有周期 | `joinRestart(state, {...})` | `lib/checkpoint.js:2563` |
| 周期参与者是谁 | `cycleParticipants(state)`（`willBeResumed`/`resumedSessionIds` 共同底座） | `lib/checkpoint.js:2477` |

**三处旧读法全部删掉，改为问上面那一个函数**：

- `beginBoot` 的 `wakesUp` → `willBeResumed(state, sessionId)`（`lib/checkpoint.js:1582`）
- 药丸的 `waiters` → `resumedSessionIds(live)`（`index.js` `?state=1` 路由）
- `continuum_status` 每个会话 → `youWillBeResumed` / `resumeHint`（`index.js` `resumeFacts`）

**顺带删掉的两处「同义第二读」**（同一步里发现，一起收口）：

- `lib/checkpoint.js` `markIdle` 里那句 `requesters.some(...)`（自己读名单第二遍）：
  改为 `willBeResumed(state, key)`。差别有两处——旧读法把 `resume:false` 的 requester 也算进去
  （它明明说了「不要唤醒我」），又漏掉老格式 checkpoint 的 owner。
- `index.js` `continuum_cancel_restart` 里的 `requesterCount()`（自己收名单第二遍，还额外加 `bySessionId`）：
  改为 `resumedSessionIds(state).length`。

---

## 3. 改点清单

| # | 位置 | 改了什么 |
|---|---|---|
| 1 | `lib/checkpoint.js:2477` `cycleParticipants` | 名单的**唯一底座**：requesters 为空时，回落到老格式 checkpoint 的 `bySessionId`（那份文件里它就是唯一一份名单） |
| 2 | `lib/checkpoint.js:2515` `willBeResumed` | 新增导出：命中且 `resume !== false` 才 true；没有周期 ⇒ false |
| 3 | `lib/checkpoint.js:2532` `resumedSessionIds` | 新增导出：同一份数据的数组形态 |
| 4 | `lib/checkpoint.js:2563` `joinRestart` | 新增导出：join 的真身。**不 bump generation、不动 `requestedAt`/`bySessionId`**；把 joiner unshift 进名单头部、去重、剔除子会话、上限 16；`resume !== false` 时 markPendingResume |
| 5 | `lib/checkpoint.js:2634` `requestRestart` | 新增 `mode` 参数：`'start'`（默认，行为不变）/ `'join'`（转调 `joinRestart`，无周期时返回 `null`） |
| 6 | `lib/checkpoint.js:1582` `beginBoot.wakesUp` | 改为问 `willBeResumed`；**判定依据从「有没有 requesters 数组」改成「有没有周期」**（老格式 checkpoint 也有周期，不该被当成崩溃恢复去唤醒所有人） |
| 7 | `lib/checkpoint.js:1750` `markIdle` | 「这个会话是不是周期要唤醒的人」改为问 `willBeResumed` |
| 8 | `lib/apply.js` | 新增 `NOT_RESUMED_TEXT`、`APPLY_ACTIONS.restart-queued-elsewhere`、`restartQueuedAnswer()`；`answer()` 的 key 从 7 个变 8 个（多 `willResume`）；already-queued 分支改为**真 join** |
| 9 | `lib/apply.js` `joinPendingRestart` | 新增：`queueRestart({mode:'join'})` ⇒ `{joined, willResume, reason}` |
| 10 | `index.js` `joinPendingRestart` | 新增：取根会话 id ⇒ `requestRestart(state, {mode:'join'})` ⇒ disarm 队列目标 ⇒ persist |
| 11 | `index.js` `continuum_apply` output schema | `required` 与 `properties` 都加 `willResume: {type:'boolean'}` |
| 12 | `index.js` `resumeFacts` | 新增：`continuum_status` 每个会话多 `youWillBeResumed` / `resumeHint` |
| 13 | `index.js` 内部重启工具 | `willResume` 从「`resume && Boolean(sessionId)`」改为 `willBeResumed(state, sessionId)` |
| 14 | `index.js` `continuum_cancel_restart` | `requesterCount()` 改为 `resumedSessionIds(state).length` |

**新增的状态字段**：没有。`willResume` / `youWillBeResumed` / `resumeHint` 都是**派生字段**，
不写进 `state.json`；`requestRestart` 的 `mode` 是新增的**可选**参数（默认 `'start'`），
旧调用方不受影响 —— 老 checkpoint 读进来也不会抛错（向后兼容）。

---

## 4. 判据与读数（真实数量，不写死）

| 判据 | 怎么证的 | 读数 |
|---|---|---|
| ① apply 返回 `restart-queued` ⇒ 调用方在 requesters 内且 `pendingResume=true` | `test/apply.test.mjs`「the join really registers the caller…」+ `test/restart-cycle-join.test.mjs`「the join registers the caller and does not move the cycle」 | `node --test test/apply.test.mjs` ⇒ 28 tests / 28 pass / 0 fail；`node --test test/restart-cycle-join.test.mjs` ⇒ 13 tests / 13 pass / 0 fail |
| ② 不在 requesters 的会话 `willBeResumed` 为 false，且 `continuum_status.youWillBeResumed` **与之相等**（同一函数产出） | `test/restart-cycle-join.test.mjs`「the status report and the function agree about every session」（断言 `entry.youWillBeResumed === willBeResumed(state, sessionId)`，逐个会话比） | 同上 13/13 pass |
| ③ 必红：把 join 改回「只 push 文案不登记」 ⇒ 判据 1 必须失败 | 真实改坏跑过（把 `lib/checkpoint.js` 的 `joinRestart` 改成不写名单、不 markPendingResume） | 必红：`✖ the join really registers the caller: the promise "重启之后接着说" rests on the registration` + `✖ the join registers the caller and does not move the cycle`（2 fail）；改回来 ⇒ 全绿 |

**全量回归**：`node --test test/` ⇒ **1770 tests / 1770 pass / 0 fail**（exit 0）。

---

## 5. 老格式 checkpoint 怎么办（向后兼容）

老版本的 checkpoint 只写 `restart.bySessionId`，没有 requesters 列表。那份文件里 `bySessionId`
**就是**它唯一的名单，所以 `cycleParticipants` 在 requesters 为空时回落到它。

这一条回落是**读**老文件的口径，不是"新的优先、旧的兜底"：
同一个文件从头到尾只由 `cycleParticipants` 读，三处表面（药丸 / 启动恢复 / 状态报告）拿到的是同一份名单。

顺带修掉一个老 bug：老格式 checkpoint 在 `beginBoot` 里原本走的是"崩溃恢复"分支（唤醒所有人）——
因为判据写的是"有没有 requesters 数组"。现在判据是"有没有周期"，老格式 checkpoint 也有周期，
所以它只唤醒自己的 owner（这正是 2026-11-23 那个 bug 的正解）。

---

## 6. 遗留与边界

- **`restart-queued-elsewhere` 这条文案分支在生产 seam 里目前不可达**：生产 seam 的 `queueRestart`
  从不返回 `already-queued`（它自己就是排队的那一方）。它留着是因为 seam 是可替换的
  （`test/apply.test.mjs` 用自造 seam 覆盖了它），而且合同明确要求 join 失败时如实说。
- **`continuum_status` 的 `resumeHint` 文案**：true 时说「重启之后这个会话会自动继续。」，
  false 时说「这次重启不会自动继续这个会话：重启之后要接着说，请重新发一条消息。」
- **本步没有改 `client.js` / `locale/**`**（属 impl-ui），没有抬版本号，没有发版。
