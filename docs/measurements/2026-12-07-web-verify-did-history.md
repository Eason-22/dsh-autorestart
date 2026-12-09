# 1.2.0 托管 web 端实测记录（今天的四处修复）

## 日期

2026-12-07

## 版本

1.2.0（**未发布**）。源码 commit：`abb1d02`（本版最后一次改动）。

## 环境

- **托管 web 实例**：WSL Ubuntu-22.04，`dsh web --port 5601`。
  实测期间进程真的重启过一次：pid `3383` → `11357`，bootId `beca5fd2` → `a93f954b`。
- **插件安装方式**：`/home/fg/.dsh/profiles/web/node_modules/dsh-autorestart` 是**软链**，
  指向 `/mnt/c/.../plugins/dsh-autorestart`（`lrwxrwxrwx`，已核对）⇒ 宿主跑的就是这份源码。
- **该实例的重启配置**：`restartMode: command`、`restartCommand: /home/fg/restart-web.sh`（脚本可执行）。
- 浏览器：ego-browser（Windows 侧直连 `127.0.0.1:5601`，WSL2 的 `wslrelay` 自动桥接）。
- Node（宿主内）：随实例自带。

**为什么补这一轮**：上次 web 端实测（`2026-12-07-web-verify-after-linux-fix.md`，pid 301026）
验的是「自动路由」那批代码。之后本版又落了四处改动（缴械语义、重启结果留历史 + 可分辨是哪次请求、
没能力就别答应、汇报口径写进每回合提示），这四处**此前一次都没在 web 端跑过**。

## 测什么

四类场景各一条，判据都可判定：

| # | 场景 | 判据 | 怎么算对 |
|---|---|---|---|
| 1 | **正常路径** | `continuum_apply` 的返回里有今天新加的 `did` 字段 | `did` 存在，且值属于 `reload` / `reload+refresh` / `restart-queued` / `nothing` |
| 2 | **回归** | `continuum_status` 报的重启入口工具名 | 必须是 `continuum_apply`（旧名 `continuum_restart` 已不存在） |
| 3 | **边界与非法输入** | 传一个根本不存在的档位 | 插件要**说明**它不认识这个档位并降级处理，不许假装成功、不许崩 |
| 4 | **失败/副作用路径** | 让插件**真的**重启一次托管实例 | 进程真换（pid 变化）、历史文件写出两行且同属一次请求、`processChanged` 判定正确、页面之后能正常用 |

## 怎么跑的

脚本都在 [`shots/`](shots/) 里，别人照着能重跑（每轮一个文件，不覆盖旧的）：

```bash
# 环境检查三步（skill 要求）
wsl.exe -d Ubuntu-22.04 -- ls -ld /home/fg/.dsh/profiles/web/node_modules/dsh-autorestart   # 必须是 l 开头
wsl.exe -d Ubuntu-22.04 -- cat /home/fg/.dsh/storages/dsh-autorestart/access.json           # 现读 token
wsl.exe -d Ubuntu-22.04 -- bash -c "pgrep -f 'dsh web --port 5601'; sleep 6; pgrep -f 'dsh web --port 5601'"

# 四轮实测
ego-browser nodejs -e "await import('file:///C:/.../docs/measurements/shots/round-09.mjs')"  # 用例 1+2+页面健康
ego-browser nodejs -e "await import('file:///C:/.../docs/measurements/shots/round-10.mjs')"  # 用例 3 非法输入
ego-browser nodejs -e "await import('file:///C:/.../docs/measurements/shots/round-11.mjs')"  # 用例 4 发起真重启
ego-browser nodejs -e "await import('file:///C:/.../docs/measurements/shots/round-12.mjs')"  # 重启后页面 + 收尾关空间
```

**主角原则**（这是本 skill 最要紧的一条）：四轮里所有动作都由**宿主调用插件自己的工具**发起，
没有一轮是手敲 `restart-web.sh`、也没有改状态文件伪造结果。

## 原始读数

**用例 1（正常路径）— 插件自己返回的原文：**

```json
{
  "action": "reloaded",
  "did": "reload",
  "replaced": [],
  "pending": [],
  "restartReason": null,
  "reason": "热重载没有换掉任何插件。 你报告的改动：config（这一项不参与判断，只用来对照）。 宿主没有检测到任何变化；这类改动常常要重启才生效。 页面要不要刷新：界面产物一个字节都没变，不用刷新——输入框里没发出去的草稿不会丢。",
  "nextStep": "改动已经生效，不需要再做别的；页面不用刷新，输入框里没发出去的草稿还在。接着验证一下新行为。"
}
```

> 注：上面 `reason` 里「宿主没有检测到任何变化」那半句，2026-12-07 当时还跟着一句劝人重启的话；这句劝重启的文案已于 2026-12-09 删除（现行文案只说「这次没有可换的东西……不需要重启」）；此处保留原文不改写，现行行为见 `CHANGELOG` 1.2.1 与 `lib/apply.js`。

判定：**`did="reload"`，属于合法四值之一 ⇒ 通过。**

**用例 2（回归）— `continuum_status` 原文片段：**

```
"restartNowTool": "continuum_apply",
"summary": "no restart is queued"
```

判定：**重启入口报的是现名 ⇒ 旧名确实不存在了，通过。**

**用例 3（非法输入）— 传 `mode: "not-a-real-mode"`，插件自己返回的原文：**

```json
{
  "action": "reloaded",
  "did": "reload",
  "replaced": [],
  "pending": [],
  "restartReason": null,
  "reason": "档位 not-a-real-mode 不是已知的档位，按 auto（自动路由）处理。 热重载没有换掉任何插件。 …",
  "nextStep": "改动已经生效，不需要再做别的；…"
}
```

判定：**插件如实说明了「这个档位不认识、按 auto 处理」，没有假装成功、没有崩 ⇒ 通过。**

**用例 4（真重启）— 三层证据齐：**

① 发起时插件返回：

```json
{
  "action": "restart-queued",
  "did": "restart-queued",
  "reason": "档位：restart（你指定的）：跳过重载，直接排队重启。 … 已排队重启，将在所有会话空闲时执行。 …"
}
```

② 外部可观测（进程真的换了）：

```
pid     3383      → 11357
bootId  beca5fd2  → a93f954b
```

③ 插件自己写下的历史（`restart-history.jsonl`，本次新出现）：

```
结果=pending | 进程换了=None | 疑似假成功=False | 请求键=g70@1796657071875
结果=ok      | 进程换了=True | 疑似假成功=False | 请求键=g70@1796657071875
```

判定文件 `last-restart-verdict.json`：`result=ok`、`mode=command`、`durationMs=44531`。

**这一栏是今天这版的核心**：同一次重启写出**两行**，靠 `requestKey` 对得上号；
「排队中」那行 `processChanged=None`（如实说判不出来，不冒充「没换」）；
结算那行判成 `True`；`falseSuccess=False`。**判定：通过。**

④ 重启后页面：用新 token 打开**无任何错误文案**（`authentication required` /
`cannot get required service` / `is not a declared property` 三条全未命中），
且能新建会话、拿到输入框 ⇒ **页面重新可用，通过。**

**环境三个数**：端口 `5601`、重启前 pid `3383` / 重启后 `11357`、
token 每次重启都换（实测期间现读两次，均取自 `access.json`）。

## 结论

> **web 端：用例 4 条全绿（正常 1 / 边界 1 / 失败 1 / 回归 1）｜本版动作的副作用读数：
> pid 3383→11357、bootId beca5fd2→a93f954b、`restart-history.jsonl` 从「不存在」→「2 行且同属请求
> `g70@1796657071875`」、`falseSuccess=false`｜页面重新可用：是｜
> 证据：截图 5 张 + snapshot/工具返回原文（上文逐段贴）+ 读数。**

## 证据文件

截图（进版本库，相对路径）：

- [`shots/web-09-home.png`](shots/web-09-home.png) — 首页打开、无错误文案
- [`shots/web-09-result.png`](shots/web-09-result.png) — 用例 1+2 的结果页
- [`shots/web-10-failpath.png`](shots/web-10-failpath.png) — 用例 3 非法输入
- [`shots/web-11-restart-queued.png`](shots/web-11-restart-queued.png) — 用例 4 发起重启
- [`shots/web-12-after-restart.png`](shots/web-12-after-restart.png) — 重启后新 token 打开
- [`shots/web-12-new-session.png`](shots/web-12-new-session.png) — 重启后能新建会话

探针脚本（进版本库，可重跑）：`shots/round-09.mjs` … `shots/round-12.mjs`。

## 限制（这次没覆盖什么）

1. **「没能力就别答应」那条在 web 端造不出来**：这台实例配了可执行的 `restartCommand`，
   属于「有能力」的宿主，所以 `action: failed` / `did: nothing` 那条路这次没跑到。
   它在桌面端与本机单测里覆盖过，但**web 端的这一格本版未验**。
2. **「旧 token 失效」这一条没能严格证实**：用旧 token 打开后页面仍显示了上次的会话内容，
   无法排除是浏览器侧已登录状态（cookie）而不是 token 仍有效。**本版不据此下结论。**
3. **只测了 WSL + systemd 这一档托管 web**。Windows 宿主的 `dsh web`、真实 Linux、
   WSL 无 systemd 三档**本版未验**（`docs/platform-matrix.md` 已按此标注）。
4. **被中断的会话「自己回来」这一条，本版只做到「消息投递 + 记录结案」**：
   实测中会话在重启后约 3 分钟才真正开始新一轮（靠目标驱动或后续事件带走）。
   插件在投递那一刻就把记录关成「已恢复」，**不等确认真开跑**。
   这一格按实测如实记录：**「投递成功」已验；「一定立刻开跑」未验、且不是本版承诺**。
