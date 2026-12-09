# 1.2.0 托管 web 端补测记录（Linux 修复之后）

## 日期

2026-12-07

## 版本

1.2.0（**未发布**）。源码 commit：`74b17bb`（含 Linux 修复 `7a600c5`）。

## 环境

- **托管 web 实例**：WSL Ubuntu-22.04，`dsh web --port 5601`，pid `301026`（12:02 启动，跑的是当前代码）。
- **插件安装方式**：`/home/fg/.dsh/profiles/web/node_modules/dsh-autorestart` 是**软链**，
  指向 `/mnt/c/.../plugins/dsh-autorestart`（`lrwxrwxrwx`，已核对）。
- 浏览器：ego-browser（Windows 侧直连 `127.0.0.1:5601`，WSL2 的 `wslrelay` 自动桥接）。
- Node（宿主内）：随实例自带。

**为什么补这一轮**：上次真机实测之后又改过运行时代码（`index.js`、`lib/apply.js`），
其中 `lib/apply.js` 那处是「按磁盘真实包名认插件」—— 正是这一版要验的那条链路。
实例在 08:51 启动时跑的还是旧代码，所以先重启（用配置里的 `restartCommand: /home/fg/restart-web.sh`）再测。

## 测什么

| # | 判据 | 怎么算对 |
|---|---|---|
| 1 | 页面打得开、插件在宿主里加载着 | 没有 `authentication required` / `cannot get required service` / 红色错误条 |
| 2 | **插件自己动起来**（主角原则） | 宿主真的调用了 `continuum_apply` 这个插件自己的工具，并返回 JSON |
| 3 | 改动前：插件不虚报 | 文件没变时 `action` 是 `reloaded`、`replaced` 为空 |
| 4 | **改动后：插件认出被改的是自己** | 文件真变之后，返回的 `reason` 里**点名 `dsh-autorestart`**，`action` 是 `restart-queued` |
| 5 | 痕迹层 | 返回的 JSON 是插件自己写的原文（不是宿主的通用响应） |

**判据 4 是这一轮的核心**：宿主以 `include:` 前缀的 bundle 名加载这个插件，
认不出它就会**漏报**（`replaced` / 清单检查都看不见它）。1.2.0 修的正是这条。

## 怎么跑的

脚本都在 [`shots/`](shots/) 里，别人照着能重跑：

```bash
# 环境检查三步（skill 要求）
wsl.exe -d Ubuntu-22.04 -- ls -ld /home/fg/.dsh/profiles/web/node_modules/dsh-autorestart   # 必须是 l 开头
wsl.exe -d Ubuntu-22.04 -- cat /home/fg/.dsh/storages/dsh-autorestart/access.json           # 现读 token
wsl.exe -d Ubuntu-22.04 -- bash -c "pgrep -f 'dsh web --port 5601'; sleep 6; pgrep -f 'dsh web --port 5601'"

# 实测：每轮一个脚本
ego-browser nodejs -e "await import('file:///C:/.../docs/measurements/shots/round-08.mjs')"
```

`round-08.mjs` 做的事：在页面里新建会话 → 让宿主只调用 `continuum_apply`
（`changes: ["config"]`、`files` 指向本插件自己的 `package.json`）→ 从 DOM 里取出工具返回的 JSON 原文。

**为触发宿主变更检测临时改过一次 `package.json`**（`keywords` 里加一个探针词），
测完立刻用 `git checkout -- package.json` 还原：还原后 sha256 与改前一致（`23371f728a14d5af`、2378 字节），
探针词已不存在，仍可严格解析。**这一处改动没有进版本库。**

## 原始读数

**改动前（文件没变）—— 插件自己返回的原文：**

```json
{
  "action": "reloaded",
  "replaced": [],
  "pending": [],
  "restartReason": null,
  "reason": "热重载没有换掉任何插件。 你报告的改动：config（这一项不参与判断，只用来对照）。 宿主没有检测到任何变化；这类改动常常要重启才生效。 页面要不要刷新：界面产物一个字节都没变，不用刷新——输入框里没发出去的草稿不会丢。",
  "nextStep": "改动已经生效，不需要再做别的；页面不用刷新，输入框里没发出去的草稿还在。接着验证一下新行为。"
}
```

> 注：上面 `reason` 里「宿主没有检测到任何变化」那半句，2026-12-07 当时还跟着一句劝人重启的话；这句劝重启的文案已于 2026-12-09 删除（现行文案只说「这次没有可换的东西……不需要重启」）；此处保留原文不改写，现行行为见 `CHANGELOG` 1.2.1 与 `lib/apply.js`。

**改动后（`package.json` 真变了）—— 插件自己返回的原文：**

```json
{
  "action": "restart-queued",
  "replaced": [],
  "pending": [],
  "restartReason": null,
  "reason": "热重载没有换掉任何插件。 你报告的改动：config（这一项不参与判断，只用来对照）。 宿主没有检测到任何变化；这类改动常常要重启才生效。 页面要不要刷新：界面产物一个字节都没变，不用刷新——输入框里没发出去的草稿不会丢。 这些插件的 package.json 在这个进程启动之后被改过：dsh-autorestart。加载器只在启动时读一次清单，并把 dsh.client 和 exports[\"./client\"] 记一辈子，热重载换不掉它，必须换进程。 已排队重启，将在所有会话空闲时执行。",
  "nextStep": "已排队重启，将在所有会话空闲时执行；这一轮先把话说完，重启之后接着说。"
}
```

> 注：上面 `reason` 里「宿主没有检测到任何变化」那半句，2026-12-07 当时还跟着一句劝人重启的话；这句劝重启的文案已于 2026-12-09 删除（现行文案只说「这次没有可换的东西……不需要重启」）；此处保留原文不改写，现行行为见 `CHANGELOG` 1.2.1 与 `lib/apply.js`。

**环境三个数**：pid `301026`、端口 `5601`、token 取自 `access.json`（每次重启都换，已现读）。

**截图**：[`shots/web-01-home.png`](shots/web-01-home.png)（首屏）、
[`shots/web-08-changed.png`](shots/web-08-changed.png)（改动后那次工具返回）。

## 结论

| # | 判据 | 结果 |
|---|---|---|
| 1 | 页面打得开、插件加载着 | **过** —— 无认证错误、无错误条 |
| 2 | 插件自己动起来 | **过** —— 宿主调用了 `continuum_apply` 并返回 JSON |
| 3 | 改动前不虚报 | **过** —— `reloaded` / `replaced: []` |
| 4 | 改动后认出自己 | **过** —— `reason` 里点名 `dsh-autorestart`，`action` 是 `restart-queued` |
| 5 | 痕迹层 | **过** —— 原文是插件自己写的措辞（清单检查那一段） |

**五条全过。**

**收尾必答那句**：「如果现在把插件卸掉，这次贴的证据里有哪几条会消失？」
→ `continuum_apply` 这个工具、它返回的 JSON、以及 `reason` 里那段清单检查的措辞，**全部会消失**。
所以这一轮验到的确实是插件本身，不是宿主。

## 限制

- **没有真的执行重启**（返回是 `restart-queued`，按纪律只看了路由判定，没点任何重启按钮）。
  所以「重启之后会话能不能续上」这一条**本轮没测**，它由上一轮的实测记录覆盖
  （[`2026-12-07-continuum-apply.md`](2026-12-07-continuum-apply.md)）。
- **只在托管 web 端测了**；桌面客户端这一轮没测（上一轮测过，本轮之后运行时代码又改过两处）。
- 触发检测用的临时改动已还原，未进版本库。
- 截图与脚本放在 [`shots/`](shots/) 里，随记录一起入库。
