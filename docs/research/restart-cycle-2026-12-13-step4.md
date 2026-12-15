# 第 4 步实现说明：reload 单入口 + 账本 + 两段式代次（2026-12-13）

> 合同：`docs/future/restart-cycle-2026-12-13.md` §第 4 步。
> 本文只写**实现说明**：改了什么、唯一的口径是哪一条、判据读数是多少、故意改坏会红在哪。
> 行号以本工作区当前文件为准（合同里写的是 git HEAD 的行号）。

---

## 0. 一句话结论

**「所有 reload 都走一个队列，而且队列是在工具调用里懒创建的」**；
**「这次调用做了什么」写在答案里，「上一次的结论」写在账本里**（`last-apply.json` + `apply-history.jsonl`）。

---

## 1. 之前坏在哪（三个问题）

### 1.1 裸调 `runExclusive`：嵌套必失败

宿主 `runExclusive` 用 AsyncLocalStorage 存事务，**嵌套必抛**
（"HMR transactions cannot be nested"）。旧代码在工具自己的调用栈上
`hmr.runExclusive(() => hmr.reconcileProfile())`——一旦这个调用发生在另一个事务里，就必失败。
宿主自己的做法是 `executing.exit()`（从一个没有 store 的上下文发起），那是私有字段，插件拿不到。

### 1.2 「busy」把请求扔了

`lib/apply.js` 原来有一把**串行锁**：上一次重载没结束，第二次调用直接答
`action='busy'`，请求**被丢掉**。那不是排队，那是拒绝。

### 1.3 「上次做了什么」没地方查

答案只说**这一次**做了什么。宿主重启之后、上一次调用之后，磁盘上什么都没有。

---

## 2. 唯一口径（一个决定只留一条路）

| 事实 | 唯一实现 | 位置 |
|---|---|---|
| reload 怎么发起 | `reloadQueue.requestReload({key, run})` | `lib/reload-queue.js` |
| 宿主的锁在哪进 | `runExclusive`（**全仓唯一一处**） | `lib/reload-queue.js` |
| 队列什么时候建 | `getReloadQueue()`（**懒**，第一次 requestReload 时） | `lib/apply.js` |
| 嵌套算不算失败 | `isNestedError(error)` | `lib/reload-queue.js` |
| 上一次的结论 | `writeApplyLedger` / `readLastApply` | `lib/apply-ledger.js` |
| 历史 | `readApplyHistory` | `lib/apply-ledger.js` |
| 记录是不是陈旧的 | `staleSnapshotOf(record, current)` | `lib/apply-ledger.js` |
| 这次是什么性质 | `applyKindOf({manifestChanged, drifted})` | `lib/apply.js` |
| 三种 kind 的名字 | `PROCESS_NEED_KINDS` | `lib/checkpoint.js`（第3步的账本同一份） |
| 实例的 uid | `pluginUidOf(snapshot, name)` | `lib/apply.js` |

**删掉的旧口径（AGENTS.md §14）**：

- **`busy` 这个 action 整个删了**（`APPLY_ACTIONS` 里没有了，`DID_BY_ACTION` 里没有了）。
  排队不是拒绝——第二次调用**等自己的那一轮**，然后执行。
- **`lib/apply.js` 里的串行锁（`let running = false`）删了**。
  一把锁**和**一个队列是两套机制；现在只剩队列。
- **`lib/apply.js` 里那处裸 `hmr.runExclusive(...)` 删了**。
  全仓现在只有 `lib/reload-queue.js` 一处进入宿主的锁
  （`test/reload-queue.test.mjs` 用结构断言钉住这条）。

---

## 3. 改点清单

| # | 位置 | 改了什么 |
|---|---|---|
| 1 | **新增 `lib/reload-queue.js`** | 单槽 FIFO `{key, run}`；`requestReload` 入队并返回 promise；drain 由 `setInterval` 触发（**插件加载后创建**）；一次只跑一个槽；`nested` 错误**重投**（回到队首），最多 N 次；耗尽 ⇒ `kind='nested-timeout'`（**不是** failed）；同一 `key` 是同一个请求（幂等）；`stats()`；`stop()` |
| 2 | **新增 `lib/apply-ledger.js`** | `last-apply.json`（**原子写**：临时文件 + rename）+ `apply-history.jsonl`（每调用一行，超限裁剪）；记录字段 `{at, action, did, reason, target, replaced[], pending[], manifestChanged[], kind, bootId, pluginUid, loaderEntries[], status}`；`staleSnapshotOf` 判陈旧快照 |
| 3 | `lib/apply.js` `getReloadQueue()` | **懒创建**队列（见 §5 的「按代次才坏」那条）；`options.createQueue` 是 seam，测试可替换 |
| 4 | `lib/apply.js` reload 路径 | `hmr.runExclusive(...)` ⇒ `getReloadQueue().requestReload({key, meta})`；nested 耗尽 ⇒ 答 `timeout` + 「重载排队超时」；队列的结果 `outcome` 取用 |
| 5 | `lib/apply.js` `apply()` | 拆成 `runApply`（干活）+ `apply`（**门**：跑完写账本再返回）；`recordApply` seam |
| 6 | `lib/apply.js` 新增 `applyKindOf` / `packageNameOfPath` / `pluginUidOf` / `loaderEntriesOf` | kind 的判定、路径里的包名、实例的 uid、loader 条目的列表 |
| 7 | `lib/access.js` `writeAccessRecord` | 多一个字段 `pluginUid`（**第二代号**） |
| 8 | `index.js` | `runtime.pluginUid()`（**本实例加载时的 uid**，见 §5）；三处 `writeAccessRecord` 都带上它；`recordApply` seam 把 `{bootId, pluginUid}` 写进账本；`continuum_status` 多输出 `lastApply`（含 `stale` / `staleReason`） |
| 9 | `test/apply.test.mjs` | 两条「busy」用例改成队列语义（第二次**等自己的那一轮**） |
| 10 | **新增 `test/reload-queue.test.mjs`** | 队列的 12 条用例（含 ALS 守卫与结构断言） |
| 11 | **新增 `test/apply-ledger.test.mjs`** | 账本的 13 条用例（含真实工具走一遍） |

**新增的状态字段**：没有。`last-apply.json` / `apply-history.jsonl` 是**新文件**，
不在 `state.json` 的契约里；`access.json` 多一个 `pluginUid`（老文件读到没有这个键 ⇒ `null`，不抛错）。

---

## 4. 判据与读数（真实数量，不写死）

### 判据 ①：连点两次 reload ⇒ 第二次排队并在第一次结束后执行，不报 nested；`apply-history.jsonl` 有两条记录

`test/reload-queue.test.mjs`「a second request waits for the first one and runs after it - without nesting」
+「the second request is not answered while the first one is still running」
+ `test/apply.test.mjs`「the second call waits its turn: it is queued and runs after the first one」

```
host.nested.length = 0        （宿主一次都没被要求嵌套）
host.calls.length  = 2        （宿主被请了两次，一次一个）
第二次调用在第一次结束前没有答案（secondAnswer === null）
```

### 判据 ②：伪造 `runExclusive` 抛 `HMR transactions cannot be nested` ⇒ 重投一次后成功；耗尽落盘 `nested-timeout`，**不得**直接 `failed`

`test/reload-queue.test.mjs`「a nested error is posted again and then succeeds - it is never a failure」
+「when the retries are used up the queue gives up as "nested-timeout", not as a failure」

```
重投后成功：result.ok === true, result.kind === 'done', result.attempts >= 2
耗尽：result.ok === false, result.kind === 'nested-timeout', result.attempts === 3
      queue.stats().nestedTimeouts === 1
非嵌套的错：result.kind === 'error', attempts === 1（不重投）
```

### 判据 ③：一次 reload 后 `last-apply.json` 有本次结论 + `loaderEntries`（非空，条数=真实 loader 条目数）

`test/apply-ledger.test.mjs`「a reload through the real tool leaves a record with the loader entries of the moment」

```
lastApply.action       = 'reloaded'
lastApply.kind         = 'code'
lastApply.bootId       ≠ ''
lastApply.pluginUid    = 42（真实工具走一遍：写出的是写它的那个实例的 uid）
lastApply.loaderEntries.length = 2（= 宿主 loader 里真实的条目数）
apply-history.jsonl    = 1 行（一次调用一行）
```

### 必红实测（真改坏跑过）

**改法**：把 drain 从**队列自己的 timer** 改成**调用栈直接执行**（`requestReload` 里 push 完就 `void drain()`），
并且去掉「一次只跑一个槽」的守卫（`if (running !== null) return`）——这就是「从调用栈直接执行」的真实样子。

**读数**：

```
node --test test/reload-queue.test.mjs test/apply.test.mjs
  ⇒ status 1 :: tests 40 | pass 38 | fail 2

✖ a second request waits for the first one and runs after it - without nesting
  AssertionError: the host was never asked for a nested transaction
  + actual: 1
  - expected: 0
✖ the second request is not answered while the first one is still running
```

改回来 ⇒ `test/reload-queue.test.mjs` 12/12 全绿。

### 定向读数

```
node --test test/reload-queue.test.mjs test/apply-ledger.test.mjs test/apply.test.mjs
  ⇒ tests 52 | pass 52 | fail 0

node --test test/apply.test.mjs test/apply-refresh.test.mjs test/fast-path-compare.test.mjs
         test/restart-capability-upfront.test.mjs test/apply-escalation-handoff.test.mjs
         test/restart-internal-params.test.mjs test/verdict-isolation.test.mjs
         test/checkpoint.test.mjs test/coalesce.test.mjs test/restart-cycle-join.test.mjs
         test/tool-output-schema.test.mjs
  ⇒ tests 110 | pass 110 | fail 0
```

### 全量回归（显式文件列表，123 个文件）

```
$files = Get-ChildItem test\*.test.mjs | % { $_.FullName }; node --test @files
  ⇒ tests 1816 | pass 1816 | fail 0 | cancelled 0 | skipped 0
```

### 宿主侧证据（AGENTS.md §6：改完生效只认宿主侧证据）

```
C:/Users/Administrator/.dsh/profiles/desktop/node_modules/dsh-autorestart
  → symlink → C:\...\default-workspace\plugins\dsh-autorestart
lib/apply.js        host=9880898567262918  src=9880898567262918  identical=true
lib/reload-queue.js host=08a8d729791913ff  src=08a8d729791913ff  identical=true
lib/apply-ledger.js host=5f613648266609cd  src=5f613648266609cd  identical=true
lib/access.js       host=05c0e48a97b42c8f  src=05c0e48a97b42c8f  identical=true
index.js            host=66bba055231e006e  src=66bba055231e006e  identical=true
```

⇒ 宿主加载的就是这份源码（软链 + 哈希相同），改动即刻生效。

### codekg 闸（AGENTS.md §4）

```
codekg_workflow start  → run_id=20261213-144257-711cf0（baseline_freshness=fresh）
codekg_diff(check)     → verdict=ok, unexpected_count=0, allowed_count=125, exit 0
```

清单里 `client.*` / `test.pill-cancel-panel.*` 是**诚实豁免**（impl-ui 并发改 client.js，第6步 t6 已完成），
`scripts.check-stray-artifacts.*` 是**队长 t10 卫生脚本**——diff 跑在同一个共享工作树上；
本步只动 `index.js`、`lib/**`、`test/**`、`docs/**`。
清单文件：`plugins/dsh-codekg/data/allow-step4-reload-queue.json`。

### 仓库卫生守卫（队长的 t10 脚本）

```
node scripts/check-stray-artifacts.mjs --clean   ⇒ 把全量跑出来的 %SystemDrive% 目录移出仓库
node scripts/check-stray-artifacts.mjs            ⇒ stray artifacts: 0
```

**如实记录**：**全量跑一次就会重新长出 `%SystemDrive%/`**（Windows Installer 的注册表缓存
写到了 cwd=仓库根，值是未展开的 `%ProgramData%`）。这不是本步引入的（第3步时的
`git status` 里已经有了），根因在 `supervisorEnv()` 没丢弃未展开的环境值——
那是 **t10** 的活（队长的口径：值里含 `/%[A-Za-z_][A-Za-z0-9_]*%/` 就不交给子进程）。
本步只负责把跑出来的残留**移出仓库**（`--clean`，移出而不是删）。

---

## 5. 按代次才发生的坏（队长 2026-12-13 指出，已堵）

**原写法**：队列在 `createApplyService()` 里创建（插件加载时）。
**问题**：插件被热重载时，宿主就是在自己的 HMR 事务里 import + apply 我们的新代码——
那时的 `setInterval` 会**继承 ALS store**，于是这个队列的每一次 tick 都在 store 里，
`runExclusive` 每次都抛 nested → 重投耗尽 → **队列永久超时**。
首启正常、热重载一次就废——这类「按代次才发生的坏」最难查。

**改法**：队列**懒创建**，第一次 `requestReload()`（工具调用栈）时才建，之后进程内复用；
**模块顶层不建、`apply()` 里也不建**。

**三条防回归用例**（`test/reload-queue.test.mjs`，用 `new AsyncLocalStorage()` 造假 ALS）：

1. 「the queue is created by the tool call, not by the plugin load」——
   插件在 `als.run(store, …)` 里「加载」⇒ 断言**工厂未被调用**（`created === 0`）；
   随后在事务外走工具调用 ⇒ `created === 1` 且 `nested.length === 0`。
2. 「the queue is born from the tool call, not from the module or the factory」——
   **结构断言**：`lib/apply.js` 里 `createReloadQueue` 只出现两处（import + 懒 getter 的默认值），
   `createQueue(` 只被调用一次且在懒 getter 内，`getReloadQueue` 只在 reload 路径被用一次。
3. 「a reload still works after the plugin was loaded inside a transaction」——
   `als.run(store, …)` 模拟一次热重载之后，第二次 reload 仍然 `reloaded`、`nested.length === 0`。

**顺带按「代号」口径修的一处**：账本里的 `pluginUid` 必须是**写它的那个实例**的 uid，
不是「写记录那一刻 loader 里的 uid」——reload 可能把本插件自己换掉，那时 loader 里已经是**新实例**的 uid，
记下来就等于说「这是新实例写的」，陈旧快照永远判不出来。
`runtime.pluginUid()` 因此返回**本实例加载时**的 uid（`loadSnapshot`）。

---

## 6. 与合同字面表述的唯一偏离（如实记录）

合同写「drain 由**插件加载时**创建的 `setInterval` 触发」。
按 §5 的分析，这个字面写法**不安全**：插件加载时可能在宿主的 HMR 事务里，
那时创建的 timer 会继承 ALS store，队列会被自己的事务锁死。

本步按**「drain 必须在一个没有 store 的上下文里发生」这个目的**实现：
队列在**第一次工具调用**时创建（工具调用是唯一保证无 store 的上下文），
它的 timer 在创建之后**不再**被任何事务包住。
这是与合同字面表述的**唯一偏离**，理由如上，判据三条如上。

---

## 7. 遗留与边界

- **`kind` 的三值口径与第3步的账本同一来源**（`PROCESS_NEED_KINDS`）：
  `manifest`（清单被写过，要新进程）/ `drift`（副本与源不一致，要重装）/ `code`（其余）。
  `continuum_status` 的 `processNeeds` 与账本的 `kind` 用的是同一份名字。
- **`last-apply.json` / `apply-history.jsonl` 在 state 目录里**，不在 `state.json` 契约里；
  旧的 state.json 读进来不抛错。
- **账本写失败不影响判决**：账本是记账，不是那次调用；写不成就 warn，答案照常。
- **历史文件有上限**（512 KB / 200 行），超了裁剪，不会吃磁盘。
- **本步没有改 `client.js` / `locale/**`**（属 impl-ui），没有抬 `package.json` 版本号，没有发版。
- **`continuum_status` 多输出 `lastApply`**（含 `stale` / `staleReason`）；
  `youWillBeResumed` / `resumeHint` 的**语义**没动（第6步的机制没碰）。
