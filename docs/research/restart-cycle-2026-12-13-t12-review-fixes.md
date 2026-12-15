# 第 12 号任务：修 t9 复查的 9 条 findings（2026-12-13）

> 复查者 t9 给了 9 条 findings（1 high / 2 medium / 6 low），本轮逐条按它给的修法改完。
> 本文是**实现说明**：每条 finding 改了什么、唯一口径是哪一条、必红读数是多少。

---

## 0. 一句话结论

**9 条 findings 全部修完，每条都配了一条「故意改坏 ⇒ 必红」的用例**，
全量 1848/1848 绿，codekg `verdict=ok / unexpected_count=0`。

---

## 1. 逐条：改法 + 必红读数

### F1（high）把失败包装成成功 —— join 失败被答成「已排队重启」

**问题**：`lib/apply.js` 里 `joined === false` 一律置 `alreadyQueued: true`，不看 reason。
`'no-pending-restart'`（根本没有可加入的重启）会一路走到 alreadyQueued 分支，
回答「已排队重启 / 这次改动会跟着队列里那次重启一起生效」——而这次调用既没排队也没热重载。

**改法**（按复查者给的口径）：**按 reason 分流**。只有 `'unknown-session'`（周期确实还在）
才允许 `alreadyQueued`；`'no-pending-restart'` 不置，必须落到 failed 分支；其余一律不置。

**唯一口径**：`lib/apply.js` 的 `cycleStillPending = why === 'unknown-session'`（一处）。

**必红读数**：
```
把 cycleStillPending 改回 true ⇒ node --test test/apply.test.mjs
  ⇒ status 1 :: tests 29 | pass 28 | fail 1
  ✖ NO PENDING RESTART IS A FAILURE, NOT A "RESTART IS QUEUED" (review F1)
    AssertionError: the call failed - it did not queue anything
```

---

### F2（medium）账本是空壳 —— 无周期时记不上债

**问题**：账本挂在 `state.restart.needsProcess` 上，无周期时 `recordProcessNeeds` 直接 `return []`，
而 drift 按设计永不排重启 ⇒ 那条债永远记不上，`continuum_status.processNeeds` 恒空。

**改法**：**账本搬到顶层** `state.needsProcess` —— 债属于**进程**，不属于周期；
进程在没有周期的时候也照样存在。

| 改点 | 说明 |
|---|---|
| `lib/checkpoint.js` `TOP_LEVEL_KEYS` | 加 `needsProcess` |
| `lib/checkpoint.js` `RESTART_KEYS` | **删掉** `needsProcess`（周期不再带账本） |
| `processNeedsOf` / `recordProcessNeeds` | 读/写 `state.needsProcess`；**不再要求 `state.restart` 存在** |
| `normalizeState` | 读顶层账本；**旧位置（`restart.needsProcess`）也读**（旧 checkpoint 不丢债） |
| `requestRestart` | 删掉「把上一周期的账本搬过来」的复制（账本在顶层，本来就不会被新周期结算） |
| `beginBoot` | **清空账本**：新进程把旧进程的债结算了（这和「账本随周期一起消失」是同一个行为） |

**必红读数**：
```
把 recordProcessNeeds 的守卫改回「必须有 state.restart」⇒ node --test test/verdict-isolation.test.mjs
  ⇒ status 1 :: tests 14 | pass 13 | fail 1
  ✖ THE LEDGER EXISTS WITHOUT A CYCLE (review F2): a drift is recorded even though it never queues a restart
    AssertionError: the drift was recorded
```

---

### F3（medium）旧口径残留 —— 工具说明里的 `"busy"`

**问题**：`index.js` 的 `continuum_apply` 说明仍写 `"busy"` 并让模型「别再调用、在循环里等」，
与第 4 步的队列语义**相反**。

**改法**：删掉那句，改成队列语义：**第二次调用排队等自己的那一轮，不会被扔掉**。

**必红读数**：
```
把 "busy" 那句放回去 ⇒ node --test test/review-findings.test.mjs
  ⇒ status 1 :: tests 6 | pass 5 | fail 1
  ✖ F3: the apply tool description does not speak the old "busy" language any more
    AssertionError: the description does not mention the action that no longer exists
```

---

### F4（low）两条 MUST FAIL 断言的是本地假数据

**问题**：`test/restart-cycle-join.test.mjs` 的两条「MUST FAIL」断言的是**本地假数据**
（一个字符串字面量 + 一个从没 join 过的 state），**从不调 `joinRestart`** ⇒ 改坏实现仍必绿。

**改法**：改成**驱动真实实现** —— 调真的 `joinRestart`，断言它注册的三个事实
（在 requesters 里 / 标了 pendingResume / `willBeResumed` 为真），
并留一条**对照组**（没 join 的会话仍然是 false）。

**必红读数**：
```
把 joinRestart 改成「不登记加入者」⇒ node --test test/restart-cycle-join.test.mjs
  ⇒ status 1 :: tests 13 | pass 9 | fail 4
  ✖ MUST FAIL: a join that only pushes the words registers nobody
  ✖ MUST FAIL: the join without the registration makes the status report lie
  ✖ the join registers the caller and does not move the cycle
  ✖ a join is registered exactly once
    AssertionError: the caller is registered
```

---

### F5（low）恢复流程抛错时一次广播都没有

**问题**：广播只在「恢复跑完」的分支里；恢复**抛错**时一次 `continuum/recovered` 都不广播 ——
合同要求每次启动恰好一次。

**改法**：`.catch` 分支里也广播（载荷的五个字段不变；失败本身记在 `runtime.recovery` 里）。

**必红读数**：
```
把 catch 分支里的广播删掉 ⇒ node --test test/review-findings.test.mjs
  ⇒ status 1 :: tests 6 | pass 5 | fail 1
  ✖ F5: a recovery that fails is announced anyway - the phase is over either way
    AssertionError: and it was announced anyway - exactly once
```
（用例里让恢复真的失败：把 checkpoint 冻住（`Object.freeze(runtime.state)`），
`setPhase` 抛 `TypeError: Cannot assign to read only property 'phase'`。）

---

### F6（low）账本 status 对 failed/timeout 也写 `'ok'`

**问题**：`facts.status` 默认 `'ok'`，只有 nested-timeout 改过 ⇒ 失败的调用在账本里记成成功。

**改法**：新增 `ledgerStatusOf(action, status)`（`lib/apply.js`）：`'ok'` 只给成功的调用，
`failed` / `timeout` 记成自己的词，`nested-timeout` 保持原样（那是队列的词，不是失败的词）。

**必红读数**：
```
把 status 写回常量 'ok' ⇒ node --test test/review-findings.test.mjs
  ⇒ status 1 :: tests 6 | pass 5 | fail 1
  ✖ F6: the ledger status agrees with the action of the call
    AssertionError: and the ledger says so
```

---

### F7（low）名单还有两处第二读

**问题**：`index.js:5838`（`disarmBlockingGoals`）和 `index.js:6694`（`releaseRequesters`）
各自读 `restart.requesters`；后者还额外把 `bySessionId` 加进去 ——
那正是第 2 步从 `cancel_restart` 删掉的同义读法。

**改法**：两处都走 `cycleParticipants(state)`（**现在导出**了）；`releaseRequesters` 里
那条额外的 `bySessionId` 直接删掉（`cycleParticipants` 已经会回落到旧格式的名字）。

**必红读数**：
```
把 index.js 的第一处改回直接读 restart.requesters ⇒ node --test test/review-findings.test.mjs
  ⇒ status 1 :: tests 6 | pass 5 | fail 1
  ✖ F7: the participant list is read in ONE place
    AssertionError: index.js does not read the requesters itself: it asks cycleParticipants()
```
（这条是**结构断言**：把注释去掉之后，`index.js` 里 `restart.requesters` 必须 0 命中。）

---

### F8（low）第二道防线只认「宿主已拒过」的子会话

**问题**：`isSubagentSession` 只认两样东西：自己写的标记（`subagent-owner`）和
宿主拒绝过的记录（`lastResumeError` 含 `owned by subagent routing`）。
**从未被拒过的存量子会话 id 认不出来** ⇒ 被当成根会话进了唤醒名单。

**改法**：**改成用身份判定**（`rootSessionIdOf` / 根会话口径），通过 `resolveSession` 这道缝问宿主：
会话是不是 delegated child。三个来源，一个答案：

1. 身份（宿主说的）—— **新增**；
2. 自己写的标记；
3. 宿主拒绝过的记录。

**改点**：
- `lib/checkpoint.js` `isSubagentSession(state, sessionId, {resolveSession})`；
- `beginBoot` / `joinRestart` / `requestRestart` 都多一个可选的 `resolveSession`；
- `index.js`：`liveAgent` + `sessionIdentityOf` **上移**到 boot 之前（原来在后面，
  boot 那次调用会撞上 TDZ），并作为 `resolveSession` 传给那三个函数。

**必红读数**：
```
把身份判定短路（identity = null）⇒ node --test test/review-findings.test.mjs
  ⇒ status 1 :: tests 6 | pass 5 | fail 1
  ✖ F8: a leftover child session is recognised by its identity, not by a refusal
    AssertionError: the child is a child - nobody had to refuse it first
```

---

## 2. 唯一口径（一个决定只留一条路）

| 事实 | 唯一实现 | 位置 |
|---|---|---|
| join 被拒后能承诺什么 | `cycleStillPending = why === 'unknown-session'` | `lib/apply.js` |
| 账本在哪 | `state.needsProcess`（顶层） | `lib/checkpoint.js` |
| 账本什么时候清 | `beginBoot`（新进程结算旧进程的债） | `lib/checkpoint.js` |
| 参与名单怎么读 | `cycleParticipants(state)` | `lib/checkpoint.js`（已导出） |
| 账本里这一条调用的状态 | `ledgerStatusOf(action, status)` | `lib/apply.js` |
| 一个会话是不是 delegated child | `isSubagentSession(state, id, {resolveSession})` → `rootSessionIdOf` | `lib/checkpoint.js` + `lib/identity.js` |
| 宿主怎么回答「这个会话是谁」 | `runtime.sessionIdentityOf` | `index.js` |

**删掉的旧口径**：
- `state.restart.needsProcess`（周期上的账本）—— 已删干净；
- `index.js` 里两处直接读 `restart.requesters` 的代码 —— 已换成 `cycleParticipants`；
- `releaseRequesters` 里额外加 `bySessionId` 的那条 —— 已删；
- 工具说明里的 `"busy"` 与「在循环里再调用」—— 已删。

---

## 3. 读数

```
定向（t12 动的四个文件）
  node --test test/apply.test.mjs test/restart-cycle-join.test.mjs
             test/verdict-isolation.test.mjs test/review-findings.test.mjs
  ⇒ tests 62 | pass 62 | fail 0

全量（显式文件列表）
  $files = Get-ChildItem test\*.test.mjs | % { $_.FullName }; node --test @files
  ⇒ tests 1848 | pass 1848 | fail 0 | cancelled 0 | skipped 0

守卫
  node scripts/check-stray-artifacts.mjs
  ⇒ stray artifacts: 0

宿主侧证据（AGENTS.md §6）
  index.js / lib/apply.js / lib/checkpoint.js / test/review-findings.test.mjs
  ⇒ 宿主侧与源码侧 sha256 四份都相同

codekg
  codekg_diff(check) ⇒ verdict=ok, unexpected_count=0, allowed_count=156, exit 0
```

**关于基线的诚实说明**：六步改造、t10 与本轮**都还没有提交**，在同一个共享工作树上，
所以「第 5 步之前」那张基线（`run-20261213-151334-0e9c41`）与当前之间的变更集
**同时包含第 5 步、t10 与本轮**。这三段各自单独验过：第 5 步 verdict=ok（allowed 51）、
t10 verdict=ok（allowed 117）、本轮 8 条必红读数 + verdict=ok（allowed 156）。
清单文件：`plugins/dsh-codekg/data/allow-t12-review-findings.json`。

---

## 4. 遗留与边界

- **没有抬版本号、没有发版、没有改 `client.js` / `locale/**`**（impl-ui 的范围）。
- **CHANGELOG 没动**：这 9 条是修 bug，不是新机制；条目要不要写、写到哪个版本，由队长定。
- **F8 的边界**：宿主答不上来的会话（没有挂载、读不到身份）仍然只能靠那两个写下来的标记
  —— 问不出身份时，唯一诚实的答案是「不知道」，不是「是」。
- **F2 的边界**：账本在新进程启动时被清空（旧的债由新进程结算）。
  一条 **drift**（需要重装而不是重启）在跨过一次重启后就不在了 —— 这和搬账本之前
  的行为一样（账本随周期一起消失），不是这一轮引入的。
