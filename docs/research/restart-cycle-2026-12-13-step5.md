# 第 5 步实现说明：恢复参与方（continuum/recovered 事件 + 可选服务）（2026-12-13）

> 合同：`docs/future/restart-cycle-2026-12-13.md` §第 5 步。
> 本文只写**实现说明**：改了什么、唯一的口径是哪一条、判据读数是多少、故意改坏会红在哪。
> 行号以本工作区当前文件为准。

---

## 0. 一句话结论

**「恢复阶段结束后广播一次，别的插件自己决定要不要跟着恢复」**——
重启插件**不认识任何具体插件**：它广播一个事件、提供一个可选服务，谁想跟着恢复谁登记自己。

---

## 1. 之前坏在哪

恢复阶段结束时，**只有这个插件知道发生过什么**。别的插件（带自己状态的：记忆、任务板、客户端缓存）
要么自己猜「宿主是不是重启过」，要么就永远不知道该把自己理一遍。

---

## 2. 唯一口径（一个决定只留一条路）

| 事实 | 唯一实现 | 位置 |
|---|---|---|
| 事件的名字 | `RECOVERED_EVENT` = `'continuum/recovered'` | `lib/recovery-bus.js` |
| 服务的名字 | `RECOVERY_SERVICE` = `'continuumRecovery'` | `lib/recovery-bus.js` |
| 广播的载荷形状 | `recoveryPayload(input)` | `lib/recovery-bus.js` |
| 广播在哪里发生 | `recoveryBus.broadcast(payload)` | `lib/recovery-bus.js` |
| 参与者怎么登记 | `service.registerParticipant(spec)` | `lib/recovery-bus.js` |
| 参与者的形状 | `normalizeParticipant(spec)` | `lib/recovery-bus.js` |
| 参与者的次序 | `participantsInOrder(participants)` | `lib/recovery-bus.js` |
| 哪些会话算「回来了」 | `recoveredSessionIdsOf(results)` + `isRecoveredAction` | `lib/recovery-bus.js` |
| 失败的记录 | `<stateDir>/last-recovery.json` | `lib/recovery-bus.js` |
| 广播在哪一刻发生 | `announceRecovery(outcome)` | `index.js`（`apply()`） |

**没有第二套口径**：全仓只有 `lib/recovery-bus.js` 一处 `ctx.emit(RECOVERED_EVENT, …)`，
只有一处 `registerParticipant`，只有一处「哪些会话算回来了」的判断。

---

## 3. 改点清单

| # | 位置 | 改了什么 |
|---|---|---|
| 1 | **新增 `lib/recovery-bus.js`** | 契约 + 实现：`RECOVERED_EVENT`/`RECOVERY_SERVICE`/`LAST_RECOVERY_FILE`；`recoveryPayload`（五个字段，形状即契约）；`normalizeParticipant`；`participantsInOrder`（**稳定**排序，同 order 按登记顺序）；`isRecoveredAction`/`recoveredSessionIdsOf`（**「哪些会话算回来了」只有这一条规则**）；`createRecoveryBus`（广播 → 参与者 → 落记录） |
| 2 | `index.js` `DEFAULTS` | 新增 `recoveryParticipants: { enabled: false }` |
| 3 | `index.js` `buildConfigSchema()` | 新增 `recoveryParticipants`（`schemastery.object({enabled})`）；内层的开关单独建一个 schema（`recoveryParticipantsEnabled`），这样**外层的键和内层的开关各有一句自己的说明** |
| 4 | `index.js` `normalizeConfig()` | 显式校验 `recoveryParticipants.enabled`（只认 `=== true`，其它形状回落到默认的关） |
| 5 | `index.js` `apply()` | 建总线 → **发布服务** → 定义 `announceRecovery(outcome)` |
| 6 | `index.js` `recoverAfterRestart()` | 返回值多两个字段：`interruptedSessions` / `recoveredSessions` |
| 7 | `index.js` 启动路径 | 恢复跑完 ⇒ `await announceRecovery(outcome)`；**没有恢复流程**（恢复被关掉）⇒ 也广播一次；**热重载（不是新启动）⇒ 不广播**（宿主没启动，没有什么被打断，再广播只会让监听者恢复两遍） |

---

## 4. 判据与读数（真实数量，不写死）

### 判据 ①：无参与者时也 emit 一次（用假 ctx 捕获）

`test/recovery-bus.test.mjs`「the recovery is announced once - even with no participant at all」
+「the announcement happens even when there was nothing to recover」
+「the real plugin publishes the service and announces the recovery once」（走**真的插件**）

```
host.events.length === 1
host.events[0].event === 'continuum/recovered'
payload 的键 === ['at','bootId','generation','interruptedSessions','recoveredSessions']
```

### 判据 ②：参与者抛错 ⇒ 会话恢复结果不变、boot 判决仍 ok、失败被记录

`test/recovery-bus.test.mjs`「a participant that throws does not break the recovery and is recorded」
+「a participant that throws does not stop the other participants」
+「a participant that throws leaves the boot verdict ok」（走**真的插件**）

```
runtime.recovery.ran === true
runtime.recovery.ok  === true          （参与者抛错不改判决）
last-recovery.json 的 failures.length === 1
failures[0].name === 'broken'
广播照发（announcements.length === 1）
```

### 判据 ③：`order` 生效（两个参与者按序调用）

`test/recovery-bus.test.mjs`「the participants are called in their order - lower first」
+「two participants with the same order keep the order they registered in」

```
登记顺序 third(20) / first(1) / second(10) ⇒ 调用顺序 ['first','second','third']
同一个 order ⇒ 保持登记顺序（稳定排序）
```

### 必红实测（真改坏跑过）

**改法**：把 `announceRecovery` 里的广播删掉（`return null`——事件不再发）。

**读数**：

```
node --test test/recovery-bus.test.mjs
  ⇒ status 1 :: tests 16 | pass 14 | fail 2

✖ the real plugin publishes the service and announces the recovery once
  AssertionError: the recovery was announced exactly once
  + actual: 0
  - expected: 1
✖ a participant that throws leaves the boot verdict ok
```

改回来 ⇒ 16/16 全绿。

### 定向读数

```
node --test test/lifecycle.test.mjs test/boot-state-wiring.test.mjs test/boot-verdict.test.mjs
         test/recovery-bus.test.mjs test/checkpoint-stalled.test.mjs test/goal-rearm-after-restart.test.mjs
  ⇒ tests 88 | pass 88 | fail 0

node --test test/backup-choice.test.mjs test/sleep-intent.test.mjs test/recovery-bus.test.mjs
  ⇒ tests 43 | pass 43 | fail 0
```

### 全量回归（显式文件列表，125 个文件）

```
$files = Get-ChildItem test\*.test.mjs | % { $_.FullName }; node --test @files
  ⇒ tests 1832 | pass 1832 | fail 0 | cancelled 0 | skipped 0
```

### 宿主侧证据（AGENTS.md §6）

```
C:/Users/Administrator/.dsh/profiles/desktop/node_modules/dsh-autorestart
  → symlink → C:\...\default-workspace\plugins\dsh-autorestart
index.js            host=6d0dd79c2b25158c  src=6d0dd79c2b25158c  identical=true
lib/recovery-bus.js host=b53e4ab8f3fc94d6  src=b53e4ab8f3fc94d6  identical=true
lib/apply.js        host=9880898567262918 src=9880898567262918 identical=true
```

### codekg 闸（AGENTS.md §4）

```
codekg_workflow start  → run_id=20261213-151334-0e9c41（baseline_freshness=fresh）
codekg_diff(check)     → verdict=ok, unexpected_count=0, allowed_count=51, exit 0
```

清单里 `client.*` / `test.pill-cancel-panel.*` 是**诚实豁免**（impl-ui 并发改 client.js，第6步 t6 已完成），
`scripts.check-stray-artifacts.*` 是**队长的 t10 卫生脚本**——diff 跑在同一个共享工作树上；
本步只动 `index.js`、`lib/**`、`test/**`、`docs/**`、`CHANGELOG.md`。
清单文件：`plugins/dsh-codekg/data/allow-step5-recovery-bus.json`。

---

## 5. 与合同字面表述的偏离（如实记录）

### 5.1 `ctx.set` ⇒ `ctx.provide`

合同写「可选服务 `ctx.set('continuumRecovery', {registerParticipant(…)})`」。
查了宿主里的 cordis（`@deepseek-ai/cordis` 0.x，`lib/index.js`）：
`ctx.set(name, value)` 是**覆盖一个已经 provide 过的服务**，
没有 provide 过就抛 `cannot set property "continuumRecovery" without provide`。
所以服务用 **`ctx.provide('continuumRecovery', service)`** 发布——
**名字和形状与合同一字不差**，门是 Cordis 自己的那一扇。

### 5.2 「每次启动恰好一次」的边界

合同的判据是「无参与者时也 emit 一次」。本步的实现：

| 情况 | 广播？ | 为什么 |
|---|---|---|
| 新启动 + 有恢复 | **是**（恢复跑完后） | 阶段结束了，会话已经回来了 |
| 新启动 + 什么都没有可恢复 | **是** | 「阶段结束了」本身值得说，等它的人不该永远等 |
| 新启动 + 恢复被关掉 | **是** | 同上：宿主真的启动了 |
| **热重载**（不是新启动） | **否** | 宿主没启动，没有什么被打断；再广播一次只会让监听者恢复两遍 |

热重载那一条是**唯一**没按字面「每次启动」的——「启动」在这里指**宿主启动**，
不是「插件实例被加载」。载荷里带 `bootId`，监听者本来就能分辨。

### 5.3 广播的时机

广播在**恢复之后**（会话已经回来），并且在**恢复的判决之前**完成——
参与者失败不改判决（参与者抛错在总线里被吃掉并记进 `last-recovery.json`）。
`restoreSleepIntent()`（恢复关机意图）**排在广播之前**，和这一步之前的位置一模一样：
机器什么时候关，不该取决于参与者花了多久。

---

## 6. 遗留与边界

- **`last-recovery.json` 每次广播都写**（不只在失败时写）：文件永远描述**这一次启动**，
  读的人不会把上一次启动的失败当成现在的。
- **参与者是在广播那一刻被叫的**：广播之后才登记的参与者会错过这一轮
  （下一次启动才会被叫到）——这是广播的语义，不是 bug。
- **本步没有改 `client.js` / `locale/**`**（属 impl-ui），没有抬 `package.json` 版本号，没有发版。
- **CHANGELOG 的第 5 步条目**按队长的口径加在 `### 五、` 下（中文在前、英文在后），
  没有另开一个 `## 1.2.5` 标题。
