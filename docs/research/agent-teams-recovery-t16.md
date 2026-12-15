# t16：重启后自动恢复被这次重启打断的 AgentTeams 团队（2026-12-13）

> 上游：用户实测 —— 重启后 AgentTeams 团队仍然要**手动恢复**。第 5 步只建了插座
> （`continuum/recovered` 广播 + `continuumRecovery.registerParticipant`），**没有任何人插上**，
> 而且开关默认关。本文是**实现说明**。

---

## 0. 一句话

**第 5 步的插座现在插上了**：本插件内置一个恢复参与方，只读扫团队文件，**只走 AgentTeams 自己的入口**
把它拉起来；默认只恢复「**这次重启打断的**」那些。

---

## 1. 边界（最要紧的三条）

| 允许 | 禁止 |
|---|---|
| 读 `<workspace>/.agent-teams/*/team.json` | **改写/伪造 `team.json`** |
| 调它的 `agent_teams_resume` 工具 | 冒充成它的某个成员 |
| 调它的 `POST /plugins/dsh-agent-teams/resume` 路由 | 依赖它提供某个服务 |
| 记日志与证据 | 在两者都不可用时硬来 |

`lib/agent-teams-recovery.js` **不 import AgentTeams**，也不要求它暴露任何服务 ——
两个入口都是「它自己的门」。

---

## 2. 改点

| # | 位置 | 改了什么 |
|---|---|---|
| 1 | **新增 `lib/agent-teams-recovery.js`** | 扫描 / 选择 / 恢复三层；`scanTeams`、`selectTeams`、`createAgentTeamsParticipant`、`normalizeAgentTeamsResume` |
| 2 | `index.js` `DEFAULTS` + schema + `normalizeConfig` | 新配置 `agentTeamsResume: 'off'\|'interrupted-only'\|'always'`，**默认 `interrupted-only`** |
| 3 | `index.js` `apply()` | 建总线之后**注册内置参与方**；`mode` 与 `origin` 都用**函数**传，读到的是**恢复那一刻**的值 |
| 4 | `lib/recovery-bus.js` | ① `normalizeParticipant` 认 `always`；② 广播循环里 `always` 的参与方**不受 `recoveryParticipants.enabled` 约束**；③ `called[]` 记录参与方**返回的 detail** |

### 为什么要有 `always`（而不是把 `recoveryParticipants.enabled` 打开）

那个开关是给**外部插件**的：本插件不知道陌生人准备好了没有，所以默认关。
内置参与方是**本插件自己的代码**，它的开关是 `agentTeamsResume`。
一个概念（"我自己带开关"）比"把别人的默认改掉"更小，也不会顺带把第三方参与方叫起来。

---

## 3. 唯一口径

| 事实 | 唯一实现 |
|---|---|
| 配置值是什么意思 | `normalizeAgentTeamsResume`（未知值回落到**默认**，不是 `off`） |
| 哪些团队存在 | `scanTeams`（只读，坏文件进 `unreadable` 不抛） |
| 该不该恢复 | `selectTeams`（halted → staged → 状态 → 未完成 → 是否被打断，**每个团队只落一个桶**） |
| 怎么恢复 | `createAgentTeamsParticipant().recover`（工具 → 路由 → 只记录） |
| 参与方次序 | `AGENT_TEAMS_PARTICIPANT_ORDER = 1000` |

**为什么是 1000（最后一个）**：团队是通过**队长会话**恢复的，而队长会话是**本插件的 boot 恢复**
拉起来的、广播是在恢复**之后**发的。参与方之间再排一次序是为了让「依赖别的参与方先恢复状态」的
情况有位置可放 —— 内置这一条没有可依赖的，所以它排在最后，绝不在会话回来之前去叫一个还没活的队长。

---

## 4. 判据与必红读数

| 判据 | 用例 | 必红（真改坏跑过） |
|---|---|---|
| paused + 未完成 ⇒ 恢复**一次**，参数是队长会话 id | `a paused team with unfinished work is resumed exactly once, as its captain` | — |
| halted ⇒ 不调用 | `a halted team is NOT resumed` | 去掉 halted 判断 ⇒ **17 / pass 15 / fail 2** |
| staged ⇒ 不调用 | `a staged plan is NOT resumed` | 去掉 staged 判断 ⇒ **15 / fail 2** |
| 全终态 ⇒ 不调用 | `a team whose tasks are all terminal is NOT resumed` | 去掉未完成判断 ⇒ **15 / fail 2** |
| 工具不可用 ⇒ 走路由 | `the second entry point is used when the first one is not there` | 只试工具 ⇒ **14 / fail 3** |
| 两者都失败 ⇒ 只记录、不抛、不阻塞 | `when neither entry point works the attempt is reported and NOTHING throws` | 同上 |
| 参与方抛错也适用 | `a participant that throws is NOT what happens here` | 同上 |
| 开关在**恢复那一刻**读 | `the switch is read at recovery time, and off still prints the line` | 把 mode 在构造时定死 ⇒ **16 / fail 1** |
| N 由扫描得出，不写死；N=0 也有行 | `N is whatever the scan found - including zero` | 把 `teamsConsidered=${detail.teamsConsidered}` 写成 `0` ⇒ **16 / fail 1** |

**证据行**（每次运行都打，`N=0` 也打）：

```
agent-teams recovery: teamsConsidered=N / resumed=M / skipped=K / excludedHalted=H / excludedStaged=S (mode=…)
```

这五个数**加起来等于 N**（用例 `the selection honours … each in ONE bucket` 钉住），
并且整行连同每个团队的处理结果写进 `last-recovery.json` 的 `called[]`（参与方那条的 `detail`）。

---

## 5. 读数

```
定向 test/agent-teams-recovery.test.mjs  ⇒ tests 17 | pass 17 | fail 0
定向 test/recovery-bus.test.mjs          ⇒ tests 16 | pass 16 | fail 0
定向 test/backup-choice.test.mjs         ⇒ 配置键都有说明（新键也带说明）
全量（显式文件列表，129 个文件）          ⇒ tests 1875 | pass 1875 | fail 0
守卫 node scripts/check-stray-artifacts.mjs ⇒ stray artifacts: 0

codekg
  run_id = 20261213-202641-c90511（baseline_freshness: fresh）
  finish  ⇒ exit 0，verdict=unexpected，unexpected_count=6，changes_total=36
           那 6 条全是我自己新增的闭包（external.dirsOf/modeOf/originOf/reader、index.apply.mode/origin）
  codekg_diff(check) 用同一张基线 + 补全的 allow
          ⇒ verdict=ok, unexpected_count=0, allowed_count=36, exit 0, freshness=fresh
```

**关于 finish 的 6 条（如实记）**：`createAgentTeamsParticipant` 里的闭包与 `index.js` 里两个
内联箭头函数被图谱记成 `external.*` / `index.apply.mode`，我第一版 allow 没写这四个 `external.*`
和两个 `index.apply.*`。finish 幂等，故用同一张基线走 `codekg_diff(check)` 复核 ⇒ ok。
**不是范围外改动，是 allow 清单漏 key。**

---

## 6. 边界与遗留

- **workspace 是怎么找的**：`resolveWorkspaceDirs` 依次问 workspace 服务的 `list()`/`roots()`、
  `ctx.workspace.path`、`process.cwd()`。四个门都试，因为宿主在版本之间挪过这个事实。
- **队长会话不在本进程** ⇒ 跳过并记 `captain-not-live`（不猜、不硬来）。
- **`agent_teams_resume` 的工具调用**用的是宿主 `ctx.tools.execute({calls, agent})`；
  这个 API 的形状随宿主版本变过，所以**任何异常都被当成"这个门不可用"**并落到路由，
  路由也失败就只记录 —— 这条链路永远不抛。
- **没有抬版本号、没有发版**；CHANGELOG 在 1.2.5 段各补一句（中英）。
