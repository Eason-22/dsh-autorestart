# t15：修 t14 诊断出的重启请求路径缺陷（2026-12-13）

> 上游：t14 诊断（只读）结论 —— 托管端「重启没有排上队」来自 `requestRestart()` 的
> `catch(errored)`：内部重启工具抛了异常，而这条分支把现场销毁了。
> 本文是**实现说明**：四条修法各改了什么、唯一口径在哪、必红读数是多少。

---

## 0. 一句话

**异常不再冒充「队列忙」，不再吃掉已经开出的周期，代号不再跑在周期前面，phase 不再比周期活得久。**

---

## 1. 四条修法

### F-A（可诊断）：`refusalOf()` 不再吞异常原文

**改法**
- `lib/apply.js` 的 `refusalOf()` 多一条分支：`result.errored === true` ⇒
  `reason` = `内部错误：<原文>。这次重启没有排上队——这是插件内部的异常，不是队列忙，也不是这台宿主不能重启。`，
  `nextStep` 指向「把原文报给维护者 + 手动重启」。
- 异常原文同时进账本：`createApplyService` 里的 `noteApplyError()` 写进一个槽，
  `apply()` **每次调用开始先清空**、结束时写进 `facts.error`，
  `lib/apply-ledger.js` 的记录多一个 `error` 字段（没抛异常的调用是空串）。

**唯一口径**：`errored` 的措辞只由 `refusalOf()` 这一处决定；`error` 字段只由 `noteApplyError` / `apply()` 这一对写读。

**必红**：把 `if (result && result.errored === true)` 改成 `if (false)` ⇒
`test/restart-request-faults.test.mjs` ⇒ **10 tests / pass 9 / fail 1**，
`AssertionError: the answer carries the error text`。

### F-B（周期不被异常吞掉）：`restartTool.execute` 的「周期开出之后」逐段围栏

**改法**：`index.js` 内部重启工具的 `execute()` 里，`requestRestart(state, …)` **之后**的每一步
（disarm 目标的 goal / 标 pendingResume / 记旁观者 / 写第一段 stage（含 `gate()`）/ persist /
写 fate 记录 / 起轮询）各自包进一个 `step(what, run)`：
异常只 `log.warn`，下一步照跑，**结尾永远是 `accepted: true`**（周期是真的开出来了）。

**必红**：把 `step` 改成 `(_what, run) => run()` ⇒ **10 / pass 8 / fail 2**，
`AssertionError: the restart IS queued (nobody registered, so not "for you")`。

### F-C（代号不孤儿）：generation 只在周期落下之后才前进

**改法**：`lib/checkpoint.js` 的 `requestRestart()` 里，`state.generation = generation` 与
`state.phase = 'deferred'` 从函数**开头**挪到 `state.restart = {…}` **之后、紧挨着**。
构造 requester 名单那一整段（`normalizeRequester` / `isSubagentSession` / 数组操作）
现在跑在代号还没动的时候：那里一旦抛，代号不动。

**唯一口径**：`state.generation` 全仓只有这一处赋值（`normalizeState` 的读入除外），
所以「代号变了」现在只有一种含义：**周期在记录里**。

**必红**：把 `state.generation = generation` 挪回开头 ⇒ **10 / pass 9 / fail 1**，
`AssertionError: the generation did NOT run ahead of the cycle`。

### F-D（phase 不越权）：`restart === null` 时 phase 不得是 `deferred`

**改法**：`lib/checkpoint.js` 新增 `settleOrphanPhase(state)`（一条规则），
**两个方向都问它**：
- `writeState()` 落盘之前问一次 —— 文件永远不可能说「deferred 却没有周期」；
- `normalizeState()` 读盘之后问一次 —— 旧版本写出来的这种文件被读成 `idle`，
  并且 `repaired = true`（读的人知道修过）。

**必红**：把 `writeState` 里那句 `settleOrphanPhase(state);` 删掉 ⇒ **10 / pass 9 / fail 1**，
`AssertionError: the file itself never says "deferred" about nothing`。

---

## 2. 队长追加的检查：`last-restart-request.json` 的名单是不是第二读？

### 判断：**是历史快照，不是第二读** —— 选「写死语义 + 加一条用例」，不改行为。

**代码事实（可复核）**

| 事实 | 位置 | 说明 |
|---|---|---|
| 记录里的 `requesters` 来自**写记录那一刻**的 `state.restart` | `buildRestartRequestRecord`（index.js） | `request.restart.requesters.map(…sessionId)` |
| 有活周期时，`continuum_status` 的 `requesters` 读的是**活周期**，不读记录 | `summarizeRestartRequest`（index.js `if (live !== null)` 分支） | `requesters: live.requesters…`；记录只用来回答「有没有被推迟、为什么」 |
| 撤销的choke point 是**先写记录、后释放** | `dropRestartRequest`（index.js） | `recordRestartRequestFate(CANCELLED)` → `clearRestartStage()` → `releaseRequesters()` → `cancelRestart()` |
| `scope=all` 清空的是**整条周期** | `dropRestartRequest` → `cancelRestart` | `state.restart = null`，名单跟着没了 |

**所以观测到的「00:25 两个 / 00:35 一个」是预期行为，而且能一步步还原**：
因为 `scope=all` 是「先写记录、后释放」，单次 `scope=all` 一定记下**两个**。
记下**一个**说明**撤销之前已经有一次 `scope=mine`** 把 `session-89e492c7` 拿掉了 ——
`cancelOwnRestart()` 会把它从 `requesters` 里删掉，并把 `bySessionId` **转给剩下那个**
（`restart.bySessionId === id` 时 `restart.bySessionId = kept[0].sessionId`，正是 5d7a6a7d）。
之后 `scope=all` 写记录时，周期里就真的只剩 5d7a 了。

**「撤销之后 requesters 只剩 1 个」不是「没清空」**：清空发生在 `state.restart`，
而那个 1 活在**历史记录**里 —— 它记的是「撤销那一刻还在等的人」，这是它该记的。
它留下的也不是「不该留的人」：5d7a6a7d 是真正的 requester（00:25 那份 `state.restart`
的 `requesters` 里就有它），不是旁观者被写成 requester。**⇒ 不是 F-B/F-C 同类问题，不需要改行为。**

**做了什么**
- `buildRestartRequestRecord` 的文档注释写死语义：**冻结快照，不是登记册的第二份**，
  并明确「不要把它和 `cycleParticipants` 同步」；
- 一条用例钉住方向：join 之后**活名单变长、冻结记录不变**，且 `continuum_status` 的
  `requesters` 读的是活名单。

---

## 3. 读数

```
定向（本次动的文件）
  node --test test/restart-request-faults.test.mjs test/checkpoint.test.mjs
            test/apply.test.mjs test/apply-ledger.test.mjs
            test/restart-cycle-join.test.mjs test/verdict-isolation.test.mjs
  ⇒ tests 106 | pass 106 | fail 0

全量（显式文件列表，128 个文件）
  $files = Get-ChildItem test\*.test.mjs | % { $_.FullName }; node --test @files
  ⇒ tests 1858 | pass 1858 | fail 0 | cancelled 0 | skipped 0

守卫
  node scripts/check-stray-artifacts.mjs
  ⇒ stray artifacts: 0

codekg
  run_id   = 20261213-163707-e31d59（baseline_freshness: fresh，rebuild 后重拍）
  finish   ⇒ exit 0，verdict=unexpected（1 条：我自己新加的 `index.execute.step` 没先写进 allow）
  codekg_diff(check) 用同一张基线 + 补全后的 allow
           ⇒ verdict=ok, unexpected_count=0, allowed_count=40, exit 0, freshness=fresh

宿主侧证据
  index.js / lib/apply.js / lib/checkpoint.js / lib/apply-ledger.js / test/restart-request-faults.test.mjs
  ⇒ 宿主侧与源码侧 sha256 五份都相同
```

**关于 finish 的那 1 条 unexpected（如实记）**：`index.execute.step` 是 F-B 新加的 `step()` 助手，
我猜的 qualname 是 `index.apply.createRuntime.restartTool.execute.step`，图谱记的是
`index.execute.step`。finish 是幂等的（同一 run 再 finish 返回同一结论），所以我没有重跑它，
而是用同一张基线快照 + 补全的 allow 走 `codekg_diff(check)` 复核 ⇒ **verdict=ok**。
这不是范围外改动，是我漏写了一个 key。

---

## 4. 边界

- **没有去猜「异常到底从哪抛的」**（队长明确不做）：F-A 落地后，下一次失败会自己把原文写进
  `reason` 和 `last-apply.json` 的 `error`，一次性定位。
- **没有动能力判定**：t14 已用 generation 读数排除「能力/配置」。
- **没有抬版本号、没有发版、没有动 CHANGELOG**（1.2.5 未发布，条目描述最终行为）。
- **`error` 字段是新增字段**：`normalizeLedgerRecord` 给它默认空串，所以旧账本读进来仍然合法。
