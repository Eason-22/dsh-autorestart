# 实测记录：`continuum_apply` 自动路由（2026-12-07）

本文件是 **1.1.3** 这一版「让改动生效」自动路由能力的实测留档；
**1.2.0** 那一轮修的两处「认不出插件」的读数，补记在第 10 节。
README / CHANGELOG / 平台矩阵里凡是带读数的句子，都指向本文件。

## 1. 日期

2026-12-07

## 2. 版本

| 项 | 值 |
|---|---|
| 被测版本 | **1.1.3**（发版前的工作区状态，尚未发布到 npm）→ **1.2.0**（补记两处「认不出插件」的修复，读数见第 10 节） |
| 源码 commit | `87fb04f` —— `merge: continuum_apply 自动路由（重载/刷新/重启）`；补记轮次：`a67f972` —— `fix: 按磁盘真实包名认插件，不再靠 label 字符串猜` |

## 3. 环境

| 项 | 托管 web 端 | Windows 桌面端 |
|---|---|---|
| 宿主类型 | 托管 `dsh web`（WSL，端口 **5601**） | DeepSeek Harness 桌面客户端 |
| 重启模式 | `restartMode: command` | `restartMode: app` |
| OS | Ubuntu 22.04（WSL2，发行版 `Ubuntu-22.04`） | Windows 10（build 19045，x64） |
| Node 版本 | **v24.15.0** | **v24.22.1** |
| 插件加载方式 | `link:` 源码（指向工作区 `plugins/dsh-autorestart`） | `link:` 源码（指向工作区 `plugins/dsh-autorestart`） |

两端是**不同的代码路径**（桌面走 `app`、托管走 `command`），所以两端各测一次，不互相代替。

## 4. 测什么（判据逐条）

| # | 判据 | 预期什么 | 怎么算对 |
|---|---|---|---|
| ① | 宿主真的重载了插件 | 返回里有重载记录 | `action: reloaded`，且 `replaced` 里列出了被换掉的插件 |
| ② | 新代码真的生效 | 同一 pid、同一 bootId，探针字段从无到有 | 探针字段出现，且 pid / bootId 都没变 |
| ③ | 刷新后回到同一会话 | 页面刷新后仍是同一条会话 | 会话 id 未变 |
| ④ | 正在跑的回合没被打断 | 重载 / 刷新期间那一轮继续跑完 | 没有被打断的记录 |
| ⑤ | 路由判定正确 | 界面产物没变就不刷新 | 返回里明说「不用刷新」，且 `pending: []` |
| ⑥ | 重启路径仍然成立 | `mode: "restart"` 时四项自检全过 | `listener` / `routes` / `plugin` / `recovery` 全为 ok，`failedChecks: []` |
| ⑦ | 模型侧不再单独看到 `continuum_restart` | 工具清单里有 `continuum_apply`、没有 `continuum_restart` | 工具清单原文 |

## 5. 怎么跑的（别人照着能重跑）

**托管 web 端（WSL，端口 5601）**

1. 起隔离实例（工作区根目录 `docs/web-dev-instance.md` 那套，**不碰 Windows 桌面版**）：
   `dsh web --port 5601 --no-open`；插件以 `link:` 指向源码目录。
2. 在该实例的会话里让 agent 调用插件自己的工具 `continuum_apply`，**不填 `mode`**（走自动路由）。
3. 读工具返回的 `action` / `replaced` / `pending` / `reason` / `nextStep`。
4. 刷新浏览器页面，看会话 id 是不是同一条；看那一轮有没有跑完。

**Windows 桌面端**

1. 在桌面客户端的会话里让 agent 调用 `continuum_apply`，**不填 `mode`**。
2. 读返回的 `action` / `replaced` / `pending` / `restartReason`。
3. 读重启后的 `lastRestart` 记录（`result` / `mode` / `durationMs` / `checks` / `failedChecks`）与备份体积。
4. 读模型侧工具清单，确认 `continuum_apply` 在、`continuum_restart` 不在。

**测试与评测**

- 全量测试：`pwsh -NoProfile -File scripts/run-tests.ps1`
- 盲测：把「什么时候该用哪个工具」写成场景，判据写死、场景本身不含答案，两个模型各测一遍。
- 变异验证：把每条判据改坏一次，看对应的用例是不是真的变红。

## 6. 原始读数（贴原文）

### 6.1 托管 web 端（WSL，端口 5601）—— `continuum_apply` 的返回原文

```
action: reloaded
replaced: ["include:dsh-autorestart"]
pending: []
reason: 热重载换掉了这些插件：include:dsh-autorestart。… 页面要不要刷新：
        界面产物一个字节都没变，不用刷新——输入框里没发出去的草稿不会丢。
nextStep: 改动已经生效，不需要再做别的；页面不用刷新，输入框里没发出去的草稿还在。
```

四项读数（原文）：

```
① 宿主日志有重载 —— 部分（宿主返回里有完整重载记录，但 stdout 日志里没有那一行，因为宿主热重载记在 info 级而该实例不落 info 级日志）
② 新代码生效 ✅（同一 pid、同一 bootId，探针字段从无到有）
③ 刷新后停在同一会话 ✅
④ 正在跑的回合没被打断 ✅
```

### 6.2 Windows 桌面端（`restartMode: app`）—— 重启记录与 `continuum_apply` 的返回原文

```
lastRestart.result: "ok",  mode: "app",  durationMs: 58797
checks: listener ✅ / routes ✅ (16 route) / plugin ✅ / recovery ✅
failedChecks: []
备份：96,413,492 bytes / 16 files
continuum_apply 真跑通：
  action: reloaded,  replaced: [],  pending: [],  restartReason: null
  reason: 热重载没有换掉任何插件。… 界面产物一个字节都没变，不用刷新
工具清单：continuum_status / park_goal / recover_now / handoff / cancel_restart /
          abort_agent / supervisor / apply（continuum_restart 已不在模型侧）
```

### 6.3 全量测试

```
tests 1546 / pass 1531 / fail 15
```

那 **15 条是基线就红的**（闸门读了本机真实市场日志），**与本轮改动无关**。

> 这是 **1.1.3** 那一轮的读数。**1.2.0** 这一轮的最新读数（`tests 1573 / pass 1558 / fail 15`）见第 10.4 节。
>
> **后续补记（2026-12-07 收尾）**：那 15 条红已在本版内修掉；本版收尾时的读数是
> `tests 1575 / pass 1575 / fail 0`，记在 [`2026-12-07-repo-write-guard.md`](2026-12-07-repo-write-guard.md)。
> 本文件里的 `1573 / 1558 / 15` 保留为**那一轮**的原始读数，不改写。

### 6.4 盲测

```
A 组 6/6 全选 continuum_apply，偷懒 0 例（两个模型都测过）
```

### 6.5 变异验证

```
心跳脚本 4/4、刷新判定 4/4、continuum_apply 9/9、参数自检 4/4
```

## 7. 结论

| 判据 | 结论 |
|---|---|
| ① 宿主日志有重载 | **部分** —— 返回里有完整重载记录；stdout 日志那一行拿不到（宿主记在 info 级，该实例不落 info 级日志） |
| ② 新代码生效 | **过** |
| ③ 刷新后停在同一会话 | **过** |
| ④ 正在跑的回合没被打断 | **过** |
| ⑤ 路由判定正确 | **过** |
| ⑥ 重启路径四项自检 | **过** |
| ⑦ 模型侧工具清单 | **过** |

**总评：过了**（① 如实记为「部分」，不当成全过）。

## 8. 证据文件

- 本轮的证据（工具返回原文、宿主日志片段、工具清单、截图）**只存在于会话里，未入库** —— 本文件贴的是**原文抄录**，不是可点开的证据文件。
- 进版本库的只有本文件本身，以及它所指向的
  [`../platform-matrix.md`](../platform-matrix.md) 与 [`../../CHANGELOG.md`](../../CHANGELOG.md) 中的对应行。

## 9. 限制

- **只测了两端**：Windows 桌面端 + 托管 web（WSL）。**Windows web、真实 Linux、WSL 无 systemd 三档未验**，
  平台矩阵里写的是「未验」，不是「支持」。
- **① 只算「部分」**：宿主 info 级日志没有落盘，那一行拿不到。
- 测试里那 15 条失败**基线就红**，与本版无关；但**本版没有把基线跑绿**，不能说「全绿」。
- 盲测只有**两个模型、每组 6 个场景**，样本不大，**不能外推成「任何模型都会这么选」**。
- **「`package.json` 变了必须换进程」这条判定，现在对 bundle 加载的插件也能判了** ——
  修掉两处「认不出插件」的 bug 之后，判据不再靠 label 字符串猜插件，而是读磁盘上的真实包名，
  所以宿主给的名字是 `include:<配置行 id>`、配置行 id 又不等于包名的插件，也认得出来了。
  真机证据：**217 条 label 判定**，`dsh-agent-teams`（配置行 id `agent-teams`）与
  `dsh-better-sidebar`（配置行 id `better-sidebar`）从「认不出」变成「认得出」—— 读数见第 10 节。
  **仍未验**：没有在真机上真的改一个 bundle 插件的 `package.json`、再看它是否被提示换进程。
- **「安装副本与源目录漂移」这条判定，真机上仍然没撞到** —— 它只对本机 `link:` / `file:` 安装的插件有效，
  由测试与代码路径覆盖。
- **「副本漂移」这条判定只对本机 `link:` / `file:` 安装的插件生效**（你自己写的、或本机 link 的）——
  **从市场装的第三方插件（版本号规格）进不了这条判定**：它没有源目录，宿主跑的就是它自己装的那份。
  实测：托管 web profile（`/home/fg/.dsh/profiles/web`）的 7 个插件里，**5 个是 `link:`**、**1 个是版本号规格**、**1 个是 https 安装包**。
- **「重载没换掉实例 → 自动升级为排队重启」这条判定，现在对 bundle 加载的插件也能判了** ——
  同上：先认得出插件，才谈得上「文件变了但实例没换」。
  真机证据同上：**217 条 label 判定**，修前 **0 个**本地插件被认出，修后 **5 个**。
  **仍未验**：没有在真机上真的造出「重载换不掉实例」这个场景 —— 由变异测试覆盖。
- 刷新令牌与心跳脚本这一路，本轮在真机上只走到**「界面没变所以不刷新」**这一支；
  「界面变了要刷新」那一支**没有**在真机上撞到。

## 10. 补充：1.2.0 这一轮修的两处「认不出插件」

> 本节是 **1.2.0** 这一轮（commit `a67f972`）补记的读数；上面第 1–9 节记的是 **1.1.3** 那一轮。

### 10.1 修了什么

两处**同一种毛病**：插件认不出来，于是依赖「认得出插件」的判定**静默失效**——不报错、不提示，等于没做。

- **bug ①（已修）**：宿主把 bundle 加载的插件命名成 `include:<配置行 id>`，插件只认裸名 → **带前缀的全认不出**。
- **bug ②（已修）**：前缀后面那段是**配置行 id**，不保证等于包名 → `dsh-agent-teams`（配置行 id `agent-teams`）
  与 `dsh-better-sidebar`（配置行 id `better-sidebar`）**仍然认不出**。

**大白话后果**：改了这类插件的 `package.json`，插件**不会提示你换进程**；重载之后实例真的没换，
插件**也不会把它升级成排队重启**。用户被告知「已生效」，其实并没有生效。

**修法**：不再靠 label 字符串猜，改成读**磁盘事实**——

1. 包自己 `package.json` 里的 `name`（按宿主加载的模块名定位已安装的那个包）；
2. 退而求其次：宿主加载的模块名（`@scope/pkg/tools` → `@scope/pkg`）；
3. 最后才回退到 label 字符串。

读磁盘时**每个包只读一次**（有缓存）。

### 10.2 真机读数：217 条 label 判定

| 项 | 修前 | 修后 |
|---|---|---|
| 被认出的本地插件数（217 条 label 判定） | **0 个** | **5 个** |

两个关键例子：`dsh-agent-teams`（配置行 id `agent-teams`）、`dsh-better-sidebar`（配置行 id `better-sidebar`）
—— **修前认不出，修后认得出**。

### 10.3 为什么单测全绿却没发现

因为**测试环境和真实环境不是同一个环境**：

| | 宿主怎么给插件起名 | 老逻辑认不认得出 |
|---|---|---|
| **测试环境** | 插件用 `link:` 装，label 是**裸名**（`dsh-autorestart`） | **认得出** |
| **真实环境** | 插件由 **bundle** 加载，label 是 `include:<配置行 id>`（`include:agent-teams`） | **认不出** |

单测造的一直是 `link:` 那种 label，**从没造过 `include:` + 配置行 id 那种**；
老逻辑在测试里全对、在真机上全错，所以「单测全绿」给不了任何保证。

这一轮补了 **13 条**新测试（`test/include-label-match.test.mjs`、`test/package-name-match.test.mjs`），
专门覆盖「bundle 前缀」与「配置行 id ≠ 包名」这两种真机形状。

### 10.4 本轮全量测试

```
tests 1573 / pass 1558 / fail 15
```

那 **15 条是基线就红的**（闸门读了本机真实市场日志），**失败数没有变多**（修前也是 15 条）。
第 6.3 节记的 `1546 / 1531 / 15` 是 **1.1.3** 那一轮的读数，不是这一轮的。

