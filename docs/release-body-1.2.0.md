中文 / English

## 这一版把「让改动生效」做成了一句话

你改了 DSH 本体的配置、或者装了、卸了、改了插件之后，只要说一句「让改动生效」，插件自己判断该走哪一档：

- **重载**——只是插件代码变了，宿主能就地换掉，不用重启；
- **重载 + 刷新页面**——界面产物也变了，页面自己刷新，**回到原来那个会话**，输入框里没发出去的草稿不丢；
- **排队重启**——清单变了、要换进程，或者重载后发现「文件变了但实例没换」，就排队等所有会话空闲再动手，完事把会话接回来。

返回里多了一个 `did`，写明这次**真正**走的是哪一档。**排队的重启不算完成**——只有进程真的换了，才叫重启成功。

## 还修了三处「说了但没做到」

1. 同一个会话**第二次**请求重启时，它的目标可能没被停，重启就一直等下去；
2. 重启结果以前只留最近一条、也分不出是哪次请求的，于是「说成功、其实没重启」查不出来。现在每次结果都会连**进程到底换没换**一起写进一份账，一条过滤就能捞出「疑似假成功」；**判不出来就写「判不出来」，不冒充「没换」**；
3. 宿主**根本没有重启手段**时，以前会先答应「已排队」然后永远没动静。现在在排队**之前**就拒绝，并点名缺哪个设置。

## 测试与实测

- **测试**：`tests 1612 / pass 1612 / fail 0`。
- **实测**：Windows 桌面端与托管 web（WSL）都真机跑过；其中 web 端让插件**真的重启了一次实例**——进程 `pid 3383 → 11357`、`bootId beca5fd2 → a93f954b`，重启后页面用新 token 打开无错误、能新建会话。
- 读数逐条记在 `docs/measurements/`：`2026-12-07-web-verify-did-history.md`（本版最后四处改动）、`2026-12-07-continuum-apply.md`（自动路由与两端）、`2026-12-07-repo-write-guard.md`（仓库写入守卫）。

## 本版未验（如实写）

- Windows 宿主上的 web、无 systemd 的 WSL、原生 Linux 三档**没有跑过**；
- 「没能力就拒绝」这条**在 web 端造不出来**（那台实例配了可执行的重启命令），只在桌面端与单测里覆盖。

---

## This release turns "make the change take effect" into one sentence

After you change the DSH configuration, or install, remove or edit a plugin, you just say "make it take effect" and the plugin decides which gear applies:

- **Reload** — only plugin code changed and the host can swap it in place, no restart needed;
- **Reload + refresh the page** — the interface artifacts changed too, so the page refreshes itself, **you land back in the same conversation**, and an unsent draft survives;
- **Queued restart** — the manifest changed, the process has to be replaced, or the reload proved "the file changed but the instance did not"; it waits until every conversation is idle, then brings the sessions back.

The answer carries a `did` key naming the gear that was **really** used. **A queued restart is not a finished one** — only a new process counts as a restart.

## Three places that used to talk but not deliver

1. when the same session asked for a restart a **second** time, its goals might not be stopped, so the restart waited forever;
2. a restart result used to be one record with no way to tell which request it belonged to, which is how "it restarted" got said when nothing had. Now every result records **whether the process actually changed**, so "looks like a false success" can be found with one filter; **"cannot tell" is kept apart from "did not change"**;
3. on a host with **no way to restart at all**, it used to promise "queued" and then never move. It now refuses **before** queueing, naming the missing setting.

## Tests and measurements

- **Tests**: `tests 1612 / pass 1612 / fail 0`.
- **Measured**: on the Windows desktop client and on a hosted web instance (WSL); on web the plugin **really restarted the instance** — `pid 3383 → 11357`, `bootId beca5fd2 → a93f954b`, and afterwards the page opened with a fresh token, with no error, and could start a new session.
- Every number is filed under `docs/measurements/`: `2026-12-07-web-verify-did-history.md` (the last four changes of this release), `2026-12-07-continuum-apply.md` (the routing, both ends), `2026-12-07-repo-write-guard.md` (the repository write guard).

## Unverified in this release (stated plainly)

- Windows-hosted web, WSL without systemd, and native Linux were **not run**;
- the "refuse when there is no restart method" path **cannot be produced on web** (that instance has an executable restart command), so it is covered on the desktop side and by unit tests only.
