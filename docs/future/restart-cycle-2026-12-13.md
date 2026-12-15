# 重启周期机制改造（2026-12-13，六步）

- 状态：**已开工**（用户 2026-12-13 拍板「六步全做」）
- 背景：五个问题的根因调查结论见会话记录；本文是**实现合同**，实现者按节执行，判据必须是可跑的命令或可读的读数。
- 一句话原则：**一个决定只有一条路**。「谁算重启的参与者」「谁会被唤醒」「这次 reload 做了什么」各自只允许有一个权威函数/字段，禁止多处各算一遍。

## 全局约束

1. 只改 `index.js`、`lib/*.js`、`client.js`、`locale/*.json`、`test/*`、`docs/*`；不动 `package.json` 的依赖。
2. 每个机制都必须带一条「**故意改坏 ⇒ 必红**」的用例，并在实现说明里写清「它扫了什么、扫了多少（真实数量，不写死）」。
3. 所有新状态字段都要**向后兼容**：读到旧 state.json 不得抛错（缺字段 = 旧行为）。
4. 不允许新增第二套口径。若发现旧字段与新字段语义重叠，**删旧字段**并把读到旧字段的路径改成迁移。
5. 测试命令：`node --test test/<file>.test.mjs`；回归：`node --test test/`。

---

## 第 1 步 身份归一：重启的参与者只能是根会话

**机制**：重启是全宿主事件，但它**属于一个根会话**（`conversation`）。子代理会话（`session.header.origin === 'subagent'`）没有自己的 inbox，宿主的 `sessionController.resolveAgent` 会以 `session/agent-busy: … is owned by subagent routing` 拒绝它。因此子会话 id **永远不许**出现在 `state.restart.requesters`、`state.sessions[*].pendingResume`、可恢复名单里。

**改点**
- `index.js:12981-13018`（内部重启工具）：`sessionId = exec.agent.id` 改为 `rootSessionIdOf(exec.agent)`。
- 新增唯一函数 `rootSessionIdOf(agent)`：`origin==='subagent'` ⇒ 走父链（已有 `subagentParentOf`，`index.js:5201-5218`）直到根；否则返回 `agent.id`；取不到根时返回 `null`（**不许**回落到子会话 id）。
- `index.js:9631-9661 markBystanderConversations`：既有子代理跳过保留；把判定换成同一个 `isRootAgent` 口径。
- `lib/checkpoint.js:1483-1577 beginBoot`：`wakesUp()` 之前先剔除「非根会话」的 requester 条目（并记一条日志 `dropped-subagent-requester`），不参与重试预算。
- `lib/checkpoint.js:2359-2435 requestRestart`：入口处 assert 身份是根会话；`null` 身份不算 requester（`resume:false` 语义）。
- 存量清理：`beginBoot` 里对 `lastResumeError` 命中 `owned by subagent routing` 的 pending 条目 → `pendingResume=false` + `reasons` 加 `subagent-owner`，日志计数。

**判据**
1. 单测：伪造 `agent{id:'session-child', session:{header:{origin:'subagent', parentSession:'session-root'}}}` 调内部重启工具 ⇒ `state.restart.requesters` 只含 `session-root`，`state.sessions['session-child'].pendingResume` 不为 true。
2. 单测：`beginBoot` 遇到 requester 里混入子会话 id ⇒ 被剔除且不重试。
3. 存量：给 state.json 塞一条 `lastResumeError:'…owned by subagent routing'` 的 pending ⇒ 下次 boot 清零。
4. 必红用例：把 `rootSessionIdOf` 改成直接返回 `agent.id` ⇒ 判据 1 必须失败。

---

## 第 2 步 周期模型：join / willResume / status

**机制**：`RestartCycle` 是唯一模型：`{generation, requesters:[{sessionId, requestedAt, reason, resume}], requestedAt, bySessionId}`。**「登记者 = 会被唤醒者」**，委员不再有第二种「等」。

**改点**
- `lib/apply.js:2100-2131`（already-queued 分支）：调用 `requestRestart({mode:'join', bySessionId: rootSessionIdOf(exec.agent)})`，**真的把调用方写进 requesters 并 markPendingResume**，然后才允许输出「重启之后接着说」；join 失败（身份不明）时改为如实说「这次重启不是为你排的，重启后本会话不会自动继续」。
- `lib/checkpoint.js` 新增/导出 `willBeResumed(state, sessionId)` 与 `resumedSessionIds(state)`，**唯一实现**；`index.js:17153-17170` 的 waiters、`beginBoot` 的 wakesUp、`continuum_status` 全部改用它。
- `continuum_status` 每个会话增加字段 `youWillBeResumed: boolean` 与 `resumeHint`（false 时的下一步）。
- `restart-request` 工具返回新增 `willResume`（内部工具 `index.js:13066-13070` 已有 `willResume`，apply 的 schema 补上同名字段）。

**判据**
1. 单测（seam 已有 `test/apply.test.mjs:862` 的 `already-queued` 伪造）：apply 返回 `restart-queued` ⇒ 调用方在 `requesters` 内且 `pendingResume=true`。
2. 单测：不在 requesters 的会话，`willBeResumed` 返回 false，`continuum_status` 的 `youWillBeResumed` 同为 false（**同一函数**产出，测试里断言两者相等）。
3. 必红用例：把 join 改回「只 push 文案不登记」⇒ 判据 1 必须失败。

---

## 第 3 步 判决隔离：本次调用 vs 全局待办

**机制**：一次 `continuum_apply` 的判决（`action/did/replaced`）只说**这次调用做了什么**；「整个进程还欠什么」是另一份账（`needsProcess`），不得把别人的 leftover 判成我的失败。

**改点**
- `lib/apply.js:2409-2425`：leftover 拆两堆——「本次调用造成的」（`replaced` 为空且本次窗口内磁盘变化 / 本次 manifest 变了 / 本次新增 pending）与「既有」。只有前者改 `action/did`；后者只在 `reason` 里独立成句，`action` 保持本次真实结果。
- `lib/apply.js:2079-2085`：升级到重启前加归属判定——只有 `preManifestChanged` 里存在**本次调用涉及的插件**时才「直接排队重启」；否则照常 reload 并如实报 `reloaded`。
- `state.restart.needsProcess: [{plugin, kind:'manifest'|'code'|'drift', reason, firstSeen, reportedBy}]`：`join` 与升级都往里记（去重），`continuum_status` 输出 `processNeeds`。
- `lib/checkpoint.js:2359-2435` coalesce：**join 不改 identity**（不 bump generation、不改 requestedAt/bySessionId）；只有新的「发起」才 bump。

**判据**
1. 单测：A 已排队，B 调 `mode=reload` 且 B 的插件本次真的被换掉 ⇒ `B.action='reloaded'`、`did='reload'`、`replaced` 非空（当前会得到 `failed/nothing`）。
2. 单测：B 的 reason 里出现 A 的待办，但 `B.did` 不受影响；`state.restart.generation` 不变；`bySessionId` 仍是 A。
3. 单测：`needsProcess` 去重且 `continuum_status` 能读到。
4. 必红用例：把 leftover 归属判断去掉（恢复今天的写法）⇒ 判据 1 必须失败。

---

## 第 4 步 reload 单入口 + 账本 + 两段式代次

**机制**：所有 reload 都走一个队列，且**发起上下文里没有宿主 HMR 事务的 AsyncLocalStorage store**（宿主的 `runExclusive` 用 ALS 检测嵌套，嵌套必然再失败；宿主自己用 `executing.exit()` 示范了「从没有 store 的上下文发起」）。

**改点**
- 新增 `lib/reload-queue.js`：单槽 FIFO `{key, run}`；`requestReload(fn)` 入队；drain 由**插件加载时**创建的 `setInterval`（无 store 上下文）触发；`nested` 错误分类为「重投」，最多 N 次，超时给出「排队超时」而不是失败；幂等键 = `key`。
- `lib/apply.js:2145` 改为 `await requestReload(() => hmr.runExclusive(() => hmr.reconcileProfile()))`；禁止其他位置裸调 `runExclusive`（全仓只允许 reload-queue 内一处）。
- 新增账本：`<stateDir>/last-apply.json` + `apply-history.jsonl`，字段：`{at, action, did, reason, target, replaced[], pending[], manifestChanged[], kind:'manifest'|'code'|'drift', bootId, pluginUid, loaderEntries[]}`；原子写。
- `pluginUid`：把 loader entry uid（`apply.js:598-634` 的读法）落盘，与 `bootId` 一起写进 access record（`index.js:782-784` 扩字段）；读到 uid 与当前不一致 ⇒ 诊断判「陈旧快照」。
- `kind` 三值口径与 `continuum_status`/账本同一来源。

**判据**
1. 单测：连点两次 reload（第二次在第一次未结束时）⇒ 第二次排队并在第一次结束后执行，**不报 nested**；`apply-history.jsonl` 有两条记录。
2. 单测：伪造 `runExclusive` 抛 `HMR transactions cannot be nested` ⇒ 队列重投一次后成功（或超时并落盘 `nested-timeout`），**不得**直接返回 `failed`。
3. 账本：一次 reload 后 `last-apply.json` 有本次结论 + `loaderEntries`（非空，条数=真实 loader 条目数）。
4. 必红用例：把 drain 改成从调用栈直接执行（不经过插件加载期 timer）⇒ 判据 1/2 必须失败。

---

## 第 5 步 恢复参与方：事件 + 可选服务

**机制**：恢复阶段结束后**广播一次**，别的插件自己决定要不要跟着恢复；重启插件不认识任何具体插件。

**改点**
- 新增 `lib/recovery-bus.js`：`declare module` 注释形式的契约，运行时用 `ctx.emit` 广播 `'continuum/recovered'`（每次启动恰好一次，即使没有可恢复会话）；payload `{bootId, generation, at, interruptedSessions[], recoveredSessions[]}`。
- 可选服务 `ctx.set('continuumRecovery', {registerParticipant({name, order, recover})})`；participant 抛错只 warn，不阻塞会话恢复，失败落 `last-recovery.json`。
- 调用点：`index.js:12092` 之后（phase 变 running 之后），保证在会话恢复完成之后。
- 配置项 `recoveryParticipants: { enabled: boolean }`（默认 false，保持现状）。**注意**：服务注册与广播本身不受开关影响（开关只影响是否调用参与者），避免「装了没注册」。

**判据**
1. 单测：无参与者时也 emit 一次（用假 ctx 捕获）。
2. 单测：参与者抛错 ⇒ 会话恢复结果不变、boot 判决仍 ok、失败被记录。
3. 单测：`order` 生效（两个参与者按序调用）。
4. 必红用例：去掉 emit ⇒ 判据 1 必红。

---

## 第 6 步 闸门可点击 + 引导文案

**改点**
- `client.js:4386-4394`、`4243-4292`：blockedBy 每条渲染成可点条目，复用 `client.js:10421 service.openSession(sessionId)`；标题取会话标题服务（权威值），不取子代理自报。
- `index.js:13935-14000`（`continuum_apply` 说明）：补两句——「队列里已有重启时，调用本工具会 join（你会在重启后被唤醒来检查结果）；只读状态不会 join，等 ≠ 会被唤醒」。
- `index.js` 的 `continuum_status` 说明：补「看 `youWillBeResumed` 判断自己会不会醒」。
- `locale/*.json` 同步新增词条（中英都要）。

**判据**
1. 单测（client 渲染断言，现有 `test/pill-cancel-panel.test.mjs` 同款手法）：blockedBy 有条目时渲染出带 `data-session-id` 的可点节点。
2. 单测：工具说明包含 `join` 与 `youWillBeResumed` 两个关键词（防止以后被改掉）。
3. 语言一致性测试通过（`test/locale-consistency.test.mjs`）。

---

## 实测计划（验证者执行）

1. **每步**：`node --test test/<relevant>.test.mjs` + 该步判据；全量回归 `node --test test/` 在每步合入后跑一次，读数进记录。
2. **重启级**（第 3 步后一次、第 6 步后一次）：真机做一次重启，验证 ①join 的会话被唤醒、②旁观者不被唤醒、③子代理没进名单、④AgentTeams 若开启策略则恢复。
3. **两端**（第 6 步后）：桌面宿主 + 托管 web 实例，各做一次「改 lib/js → apply(reload) → 看到新行为」。
4. 每条读数写进 `docs/measurements/2026-12-13-重启周期机制改造.md`（九字段格式见 `docs/measurements/README.md`）。
