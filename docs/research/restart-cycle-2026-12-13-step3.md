# 第 3 步实现说明：判决隔离（本次调用 vs 全局待办 / needsProcess）（2026-12-13）

> 合同：`docs/future/restart-cycle-2026-12-13.md` §第 3 步。
> 本文只写**实现说明**：改了什么、唯一的口径是哪一条、判据读数是多少、故意改坏会红在哪。
> 行号以本工作区当前文件为准（合同里写的是 git HEAD 的行号）。

---

## 0. 一句话结论

**「判决说的是这次调用做了什么；整个进程还欠什么是另一本账（`needsProcess`）」。**
以前 leftover（宿主报的 `pending` / `restartReason` / 改过的 manifest）**一律**算在这次调用头上：
别的会话排过一次重启，另一个会话升级过插件，这次调用就被判成 `failed` / `nothing`。
本步把 leftover 拆成**两堆**——「本次调用造成的」与**既有的**——
只有前者改 `action`/`did`，后者只在 `reason` 里**独立成句**，不碰这次调用的结论。

---

## 1. 之前坏在哪（两个半的问题）

### 1.1 leftover 判决：别人的账算在我头上

`lib/apply.js` 的 leftover 分支（合同点名的 `2409-2425`）原来只看三件事：
`pending.length > 0 || restartReason !== null || manifestChanged.length > 0`。
这三个值都是**宿主报的事实**，里面混着别人的东西。后果：

- A 会话已经排了一次重启（`state.restart` 非空）；
- B 会话改了自己的插件，调 `continuum_apply(mode=reload)`，B 的插件**真的被换掉了**；
- 宿主顺带报了一个它换不掉的模块（那是 A 那次升级留下的）；
- ⇒ B 拿到 `action='failed'`、`did='nothing'`，尽管 B 要求的重载**做成了**。

### 1.2 manifest→重启的升级：无条件抢别人的周期

`lib/apply.js` 的 `preManifestChanged.length > 0` 分支（合同点名的 `2079-2085`）原来**无条件**
排队重启。只要进程里有任何一个 manifest 是启动后改过的，**任何**一次 `continuum_apply`
都会直接排队重启——包括另一个人升级插件留下的那个。

### 1.3 「这个进程还欠什么」没有账

没有任何地方记着「这个进程还欠一次新进程」。宿主报的 leftover 是**瞬时**的：
下一次调用看不到上一次调用留下了什么，于是每一次调用都把**全部** leftover 当成自己的。

---

## 2. 唯一口径（一个决定只留一条路）

| 事实 | 唯一实现 | 位置 |
|---|---|---|
| leftover 归谁 | `attributeLeftover(input)` | `lib/apply.js`（新增导出） |
| 这个进程还欠什么 | `processNeedsOf(state)` | `lib/checkpoint.js` |
| 记一笔欠账 | `recordProcessNeeds(state, {entries, reportedBy, now})` | `lib/checkpoint.js` |
| 一笔欠账是不是同一笔 | `processNeedKey(entry)` = `plugin::kind` | `lib/checkpoint.js` |
| 需要什么账的种类 | `PROCESS_NEED_KINDS` = `manifest` / `code` / `drift` | `lib/checkpoint.js` |
| 本次调用窗口内磁盘写了什么 | `writtenDuring({changed, urls, since})` | `lib/apply.js` |
| 宿主事实 → 账目条目 | `processNeedsFrom({pending, restartReason, manifestChanged, drifted})` | `lib/apply.js` |
| 宿主报的那些插件名字 | `HOST_WIDE_NEED` = `'*'`（宿主级原因只有一个条目） | `lib/apply.js` |

**归属规则（只有这一条，写在 `attributeLeftover` 的注释里）**：

- **pending 模块**：进程**还没欠**它（账本里没有 `plugin::code`）⇒ 是本次的；
  账本里已经有了 ⇒ 是既有的。
- **宿主级原因（`restartReason`）**：进程还没欠它 **且** 本次调用自己的改动没生效
  （重载什么也没换掉，而磁盘确实变了）⇒ 是本次的；否则是既有的。
- **manifest**：进程还没欠它 **且** 本次调用与这个插件有关
  （重载换掉了它 / 它的文件在本次窗口内被写过 / 它的源目录在 play）⇒ 是本次的；否则是既有的。

**账本只在一个地方写、只在一个地方读**：
写=`recordProcessNeeds`（`lib/checkpoint.js`），读=`processNeedsOf`（`lib/checkpoint.js`）；
`lib/apply.js` 只通过 `createApplyService` 的 `readProcessState` seam 拿它，
通过 `reportNeeds` seam 写它——**没有第二套口径**。

---

## 3. 改点清单

| # | 位置 | 改了什么 |
|---|---|---|
| 1 | `lib/checkpoint.js` `RESTART_KEYS` | 加 `'needsProcess'`（读老 checkpoint 时不丢） |
| 2 | `lib/checkpoint.js` 新增 `PROCESS_NEED_KINDS` / `PROCESS_NEEDS_LIMIT` | 三种账：manifest / code / drift；上限 32 |
| 3 | `lib/checkpoint.js` 新增 `processNeedKey` | 去重键 `plugin::kind` 的**唯一**实现 |
| 4 | `lib/checkpoint.js` 新增 `normalizeProcessNeed(s)` | 丢弃非法项与重复项（私有） |
| 5 | `lib/checkpoint.js` 新增 `processNeedsOf` | 账本的数组形态（读） |
| 6 | `lib/checkpoint.js` 新增 `recordProcessNeeds` | 去重写入，返回**本次新增**的条目；**有才写 key**，空则 `delete` |
| 7 | `lib/checkpoint.js` `normalizeRestart` | `needsProcess` 非法或长度变化 ⇒ `changed = true`（写回修复） |
| 8 | `lib/checkpoint.js` `joinRestart` | join 记账（**不动** generation / `requestedAt` / `bySessionId`） |
| 9 | `lib/checkpoint.js` `requestRestart` | `mode='start'`：上一周期的账本**随周期带走**（新周期不settle旧债）+ 记本次带来的账；`mode='join'` ⇒ 转调 `joinRestart` |
| 10 | `lib/apply.js` 新增 `HOST_WIDE_NEED` / `writtenDuring` / `attributeLeftover` / `processNeedsFrom` | 归属规则与账目形状（唯一实现） |
| 11 | `lib/apply.js` `inspectPluginInstalls` | 记录形状多两个字段：`manifestAt` / `touchedAt`（**什么时候**发生的，不是只有「变了没有」） |
| 12 | `lib/apply.js` `apply()` | 记下本次调用开始的时刻 `callStartedAt`；读一次 `processState`（周期是否在、账本内容） |
| 13 | `lib/apply.js` leftover 分支 | 判定条件从「宿主报了什么」改成「**本次调用造成的**是什么」（`minePending` / `mineReason` / `mineManifest`） |
| 14 | `lib/apply.js` 答案组装 | 结构化字段（`pending` / `restartReason`）只带**本次的** leftover；既有的在 `reason` 里**独立成句** |
| 15 | `lib/apply.js` manifest→重启分支 | 只有**本次调用涉及的** manifest 才排队重启；既有的在 `reason` 里独立成句 |
| 16 | `lib/apply.js` `requestRestart` | 新增 `mode` / `needsProcess` 两个可选参数；**有周期在 ⇒ join**（不动周期身份），没周期 ⇒ 开新周期 |
| 17 | `lib/apply.js` `joinedWords` | join 的三句话**只有一处**（原来 already-queued 分支里散着两句） |
| 18 | `lib/apply.js` `createApplyService` | 新增两个 seam：`readProcessState`（读周期与账本）、`reportNeeds`（记一笔账而不开周期） |
| 19 | `index.js` `queueRestart` seam | 转发 `needsProcess`；`mode==='join'` ⇒ `joinPendingRestart` |
| 20 | `index.js` `joinPendingRestart` | 接受并转发 `needsProcess`（join 不擦掉周期已有的账） |
| 21 | `index.js` 内部重启工具 | `requestRestart(..., {needsProcess, reportedBy})`；参数表加 `needsProcess` |
| 22 | `index.js` `handOverRestartToLiveInstance` / `consumeApplyEscalation` | 账随请求过手；接管时**先试 join、没有才开新周期** |
| 23 | `index.js` `continuum_status` | 输出 `processNeeds`（**并在 strict output schema 里声明**——不声明整条工具会失效） |
| 24 | `index.js` `continuum_apply` output schema | `pending` 的注释改口径：它是**事实**，不是判决 |

**新增的状态字段**：`state.restart.needsProcess`（可选数组）。老 checkpoint 没有它 ⇒ 不报错、不补写。

---

## 4. 判据与读数（真实数量，不写死）

### 判据 ①：A 排队时，B 的 `mode=reload` 真的被换掉 ⇒ B 得到 `reloaded`，不是 `failed`

`test/verdict-isolation.test.mjs`「A queued a restart; B calls mode=reload and B's plugin really is swapped ⇒ B is "reloaded", not "failed"」

**实测读数（本步实现后）**：

```
action = 'reloaded'
did    = 'reload'
replaced = ['dsh-b']
queued.length = 0        （B 没有排重启）
```

**改坏前（今天的写法）**：同一场景拿到 `action='failed'`——见 §5 的必红实测。

### 判据 ②：B 的 reason 里出现 A 的待办，但 B 的 `did` 不受影响；周期身份不动

`test/verdict-isolation.test.mjs`「B's reason mentions A's leftover, but B's did is not affected and the cycle keeps its identity」

```
answer.reason  匹配 /dsh-test:\/\/module/   （A 的 leftover 被说出来了）
answer.reason  匹配 /跟这次调用无关/          （并说清它不是这次的）
answer.did     = 'reload'
answer.action  = 'reloaded'
state.generation      不变（join 不开第二个周期）
state.restart.bySessionId = 'session-a'    （周期还是 A 的）
```

### 判据 ③：`needsProcess` 去重且 `continuum_status` 能读到

`test/verdict-isolation.test.mjs`「the ledger is de-duplicated and `continuum_status` can read it」
+「`continuum_status` reports the ledger as `processNeeds`」

```
同一笔账报两次 ⇒ 账本里 1 条（recordProcessNeeds 返回的 added.length === 2，因为三条里两条不同）
continuum_status.processNeeds.length === 2
continuum_status 的 strict output schema 里有 processNeeds（不声明 ⇒ 整条工具失效）
```

### 定向读数

```
node --test test/verdict-isolation.test.mjs
  ⇒ tests 13 / pass 13 / fail 0

node --test test/apply.test.mjs test/apply-refresh.test.mjs
         test/restart-capability-upfront.test.mjs test/apply-escalation-handoff.test.mjs
         test/restart-internal-params.test.mjs test/checkpoint.test.mjs test/coalesce.test.mjs
         test/verdict-isolation.test.mjs test/restart-cycle-join.test.mjs
  ⇒ tests 134 / pass 134 / fail 0
```

### 全量回归（显式文件列表，123 个文件）

```
$files = Get-ChildItem test\*.test.mjs | % { $_.FullName }; node --test @files
  ⇒ tests 1791 | pass 1791 | fail 0 | cancelled 0 | skipped 0
```

> 注：`node --test test/` 在这台机器上只报 `tests 1 / pass 1`（目录被当 glob），
> 所以全量一律用**显式文件列表**。

### 宿主侧证据（AGENTS.md §6：改完生效只认宿主侧证据）

```
C:/Users/Administrator/.dsh/profiles/desktop/node_modules/dsh-autorestart
  → symlink → C:\...\default-workspace\plugins\dsh-autorestart
lib/apply.js      host=290cd1018eab8321  src=290cd1018eab8321  identical=true
lib/checkpoint.js host=737c2ba4881e9b38  src=737c2ba4881e9b38  identical=true
index.js          host=5b95eabdbcd6eb26  src=5b95eabdbcd6eb26  identical=true
```

⇒ 宿主加载的就是这份源码（软链 + 哈希相同），改动即刻生效。

### codekg 闸（AGENTS.md §4）

```
codekg_workflow start  → run_id=20261213-134736-81bc85（baseline_freshness=fresh）
codekg_workflow finish → freshness=fresh, unexpected_count=0, allowed_count=397
```

`unexpected_count=0`：本次改动的**每一条**都在授权清单里。
清单里 `client.*` / `test.pill-cancel-panel.*` 是**诚实的豁免**——
那是 impl-ui 并发改 `client.js`（第 6 步，t6 已完成）的改动，
diff 跑在**同一个共享工作树**上，所以它们的改动出现在本步的变更集里；
本步只动了 `index.js`、`lib/**`、`test/**`、`docs/**`。
清单文件：`plugins/dsh-codekg/data/allow-step3-verdict-isolation.json`。

---

## 5. 必红实测（真的改坏跑过）

**改法**：把 `attributeLeftover` 的返回改成「全部算本次的」（= 今天的写法）：

```js
return { mine: { pending, restartReason, manifest }, theirs: { pending: [], restartReason: null, manifest: [] } }
```

**读数**：

```
node --test test/verdict-isolation.test.mjs
  ⇒ tests 13 / pass 10 / fail 3

✖ the attribution rule: a leftover the process already owes is not this call's
✖ A queued a restart; B calls mode=reload and B's plugin really is swapped ⇒ B is "reloaded", not "failed"
✖ B's reason mentions A's leftover, but B's did is not affected and the cycle keeps its identity

判据 ① 的失败原文：
  AssertionError: B's call did what B asked for
  + actual - expected
  + 'failed'
  - 'reloaded'
```

**改回来 ⇒ 全绿**（13/13）。

---

## 6. 顺带收口的第二套口径（AGENTS.md §14）

- **`requestRestart` 的 `mode='start'` 仍然是「开一个新周期」**（bump generation）。
  本步**没有**把它改成「只有发起才 bump」：合同第 3 步说的「join 不 bump」由 `joinRestart` 满足，
  而 `start` 路径的既有语义（`test/coalesce.test.mjs`「three restart requests coalesce…」、
  `test/checkpoint.test.mjs`）都钉着它。改它属于第 4 步「两段式代次」的范围。
- **join 的语义只有一处**：`joinRestart`（`lib/checkpoint.js`）。
  `index.js` 的 `joinPendingRestart`、`consumeApplyEscalation`、`lib/apply.js` 的
  `joinPendingRestart` seam 全都走它，没有第二份「把调用方写进名单」的代码。
- **already-queued 的三句话只有一处**：`lib/apply.js` 的 `joinedWords()`。

---

## 7. 遗留与边界

- **`restartReason` 的归属证据偏弱**：宿主级原因没有对应的文件，写入时间也拿不到，
  所以它的归属靠「本次调用自己的改动没生效」（重载什么也没换掉 + 磁盘变了）来判。
  判不出就归「既有」——**宁可不说这次失败，也不冤枉这次调用**。
- **`manifestChanged` 的 `touched` 口径**：`inspectPluginInstalls` 的 `touched` 是
  「源目录里有文件在进程启动后被写过」，比「本次窗口内」宽。宽口径会把「本次之前就改好、
  这次才被换掉」的 manifest 算成本次的——这正是它该算的（本次换掉了它 ⇒ 本次的）。
- **账本跟着周期走**：新周期不settle旧债（`requestRestart` 把上一周期的账本带过去）。
  真正的settle（一次新进程落地后清账）不在本步范围。
- **本步没有改 `client.js` / `locale/**`**（属 impl-ui），没有抬 `package.json` 版本号，没有发版。
- **`index.js` 的 `continuum_apply` / `continuum_status` 文案**按第 6 步（impl-ui）的要求
  补了两句 join / `youWillBeResumed` 的说明；`youWillBeResumed` / `resumeHint` 的**语义**没动。
