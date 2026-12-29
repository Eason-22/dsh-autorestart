# 1.2.9 补漏：supervisor 两处递归清理改不跟随链接 + junction 负例（2026-12-28）

## 日期

2026-12-28

## 版本

**1.2.9**（同批改动，未抬到 1.2.10；工作树基于 commit `243d66bf5a7c56d09d3707c224e1b607f9ae30a1`，含 t3 的未提交改动 + 本次 `lib/supervisor.js`；未 push、未 commit）。`package.json` `version` 与 `index.js` `PLUGIN_VERSION_FALLBACK` 保持 `1.2.9`。

## 环境

- Windows 桌面宿主；插件以 `link:` 装入：`~/.dsh/profiles/desktop/node_modules/dsh-autorestart` 为指向源码目录的符号链接。
- 普通 Node：`node 24.22.1`。
- 宿主 Electron 运行时：`ELECTRON_RUN_AS_NODE=1`，`C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\DeepSeek Harness.exe`，`electron 44.11.5 (node 24.22.3)`。
- 全部夹具与对照脚本的临时目录由共享沙箱启动器 `support/dsh-test-sandbox/bin/dsh-sandbox.mjs run --owner dsh-autorestart` 托管在 `~/.dsh-scratch/` 运行根内并回收（`cleanup.ok:true`）；未触碰真实 supervisor 目录（`~/.dsh/storages/dsh-autorestart/supervisor`）或真实备份。

## 测什么

1. `uninstallSupervisor`（原 `lib/supervisor.js:1082`）：scratch stateDir 的 `supervisor/` 目录内有真实文件、真实子目录和一条指向 victim 目录的 junction。预期：返回 `ok:true`，`cleanup` 步骤 `ok:true, error:null`，`supervisor/` 与 junction 条目消失，victim 的 `sentinel.txt` 与 `nested/keep.txt` 存在且内容原样。
2. `installSupervisor` 失败回滚（原 `lib/supervisor.js:957`）：同一含 junction 的 scratch `supervisor/` 目录；假执行器让 `schtasks /Create` 成功而 `/Query` 抛错，触发安装失败回滚。预期：返回 `ok:false` 且 `error` 含 `cannot be queried`；`steps` 含 `rollback-cleanup` 且 `ok:true, error:null`；`supervisor/` 与 junction 消失，victim 原样；不写 `UNINSTALL-PENDING.json`。
3. 清理失败不静默（卸载）：把 `fs.unlinkSync` 对 `supervisor/` 下路径改为抛 `EPERM`。预期：`ok:false`；`cleanup` 步骤 `ok:false` 且 `error` 含 `simulated unlink refusal`；返回 `pending` 并写出 `UNINSTALL-PENDING.json`；`error` 含 `pending cleanup was written`；victim 原样。
4. 清理失败不静默（安装回滚）：同一拒绝 `fs.unlinkSync` 注入 + 安装失败触发。预期：`steps` 中 `rollback-cleanup` 为 `ok:false` 且 `error` 含 `simulated unlink refusal`；`log` 收到 `could not be removed after the failed installation` 一行；写出 `UNINSTALL-PENDING.json` 且其 `reason:"install-rollback-incomplete"`、`failed` 含该步骤；victim 原样。
5. 旧/新对照：同一 supervisor 形状夹具，旧代码的裸 `fs.rmSync(supervisorDir, { recursive: true, force: true })` 对比新 `removeTreeNoFollow(supervisorDir)`，分别在普通 Node 与宿主 Electron 下跑。
6. 无回归：supervisor/备份相关测试与最终全量 `test/*.test.mjs`。

## 怎么跑的

命令原文（cwd = `C:\Users\Administrator\Documents\deepseek-harness\default-workspace\plugins\dsh-autorestart`）：

```powershell
# 1) 新负例测试，普通 Node（经共享沙箱）
node 'C:\Users\Administrator\Documents\deepseek-harness\default-workspace\support\dsh-test-sandbox\bin\dsh-sandbox.mjs' run --owner dsh-autorestart -- node --test test/supervisor-safe-remove.test.mjs

# 2) 新负例测试，宿主 Electron 运行时（经共享沙箱）
$env:ELECTRON_RUN_AS_NODE='1'
node 'C:\Users\Administrator\Documents\deepseek-harness\default-workspace\support\dsh-test-sandbox\bin\dsh-sandbox.mjs' run --owner dsh-autorestart -- 'C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\DeepSeek Harness.exe' --test test/supervisor-safe-remove.test.mjs

# 3) 旧/新对照脚本（scratch，不属于仓库）
node 'C:\Users\Administrator\Documents\deepseek-harness\default-workspace\support\dsh-test-sandbox\bin\dsh-sandbox.mjs' run --owner dsh-autorestart --task t19-control -- node 'C:\Users\Administrator\.dsh-scratch\work\t19-autorestart-supervisor\20261228T0507-control\t19-supervisor-control.mjs'
$env:ELECTRON_RUN_AS_NODE='1'
node 'C:\Users\Administrator\Documents\deepseek-harness\default-workspace\support\dsh-test-sandbox\bin\dsh-sandbox.mjs' run --owner dsh-autorestart --task t19-control -- 'C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\DeepSeek Harness.exe' 'C:\Users\Administrator\.dsh-scratch\work\t19-autorestart-supervisor\20261228T0507-control\t19-supervisor-control.mjs'

# 4) supervisor / 备份相关 8 个文件
node 'C:\Users\Administrator\Documents\deepseek-harness\default-workspace\support\dsh-test-sandbox\bin\dsh-sandbox.mjs' run --owner dsh-autorestart -- node --test test/supervisor-safe-remove.test.mjs test/supervisor-env.test.mjs test/autostart-advice.test.mjs test/startup-mode.test.mjs test/restart-record.test.mjs test/backup-safe-remove.test.mjs test/backup.test.mjs test/host-compat.test.mjs

# 5) 最终全量
node 'C:\Users\Administrator\Documents\deepseek-harness\default-workspace\support\dsh-test-sandbox\bin\dsh-sandbox.mjs' run --owner dsh-autorestart -- node --test 'test/*.test.mjs'
```

## 原始读数

### 1) 新负例测试，普通 Node

```text
✔ uninstallSupervisor removes the supervisor tree link-safely; the junction target survives (37.5395ms)
✔ installSupervisor rollback removes the supervisor tree link-safely; the junction target survives (19.7869ms)
✔ uninstallSupervisor reports a supervisor directory it could not remove instead of swallowing it (1416.0544ms)
✔ installSupervisor rollback reports a supervisor directory it could not remove (1555.2163ms)
ℹ tests 4
ℹ pass 4
ℹ fail 0
ℹ duration_ms 3413.6322
[dsh-sandbox] run-summary {"tool":"dsh-test-sandbox","event":"run-summary","root":"C:\\Users\\Administrator\\.dsh-scratch\\test-runs\\dsh-autorestart\\20261228T050710Z-4010171e","kind":"test","owner":"dsh-autorestart","task":null,"label":null,"runId":"20261228T050710Z-4010171e","isolateHome":false,"exitCode":0,"signal":null,"cleanup":{"ok":true,"errors":[]}}
```

### 2) 新负例测试，宿主 Electron 运行时

```text
✔ uninstallSupervisor removes the supervisor tree link-safely; the junction target survives (40.2411ms)
✔ installSupervisor rollback removes the supervisor tree link-safely; the junction target survives (20.2334ms)
✔ uninstallSupervisor reports a supervisor directory it could not remove instead of swallowing it (1332.8639ms)
✔ installSupervisor rollback reports a supervisor directory it could not remove (1542.3056ms)
ℹ tests 4
ℹ pass 4
ℹ fail 0
ℹ duration_ms 5401.4799
[dsh-sandbox] run-summary {"tool":"dsh-test-sandbox","event":"run-summary","root":"C:\\Users\\Administrator\\.dsh-scratch\\test-runs\\dsh-autorestart\\20261228T050719Z-8199c131","kind":"test","owner":"dsh-autorestart","task":null,"label":null,"runId":"20261228T050719Z-8199c131","isolateHome":false,"exitCode":0,"signal":null,"cleanup":{"ok":true,"errors":[]}}
```

### 3) 旧/新对照（scratch 脚本原始输出）

```text
=== plain node ===
OLD {"runtime":"node 24.22.1","how":"fs.rmSync(supervisorDir, { recursive: true, force: true })","error":null,"supervisorDirExists":false,"linkGone":true,"victimExists":true,"sentinelExists":true,"sentinelContent":"alive","nestedKeepExists":true}
NEW {"runtime":"node 24.22.1","how":"removeTreeNoFollow(supervisorDir) -> {\"ok\":true,\"errors\":[]}","error":null,"supervisorDirExists":false,"linkGone":true,"victimExists":true,"sentinelExists":true,"sentinelContent":"alive","nestedKeepExists":true}
=== host Electron ===
OLD {"runtime":"electron 44.11.5 (node 24.22.3)","how":"fs.rmSync(supervisorDir, { recursive: true, force: true })","error":null,"supervisorDirExists":false,"linkGone":true,"victimExists":true,"sentinelExists":false,"sentinelContent":null,"nestedKeepExists":false}
NEW {"runtime":"electron 44.11.5 (node 24.22.3)","how":"removeTreeNoFollow(supervisorDir) -> {\"ok\":true,\"errors\":[]}","error":null,"supervisorDirExists":false,"linkGone":true,"victimExists":true,"sentinelExists":true,"sentinelContent":"alive","nestedKeepExists":true}
```

读数要点：普通 Node 下旧 `fs.rmSync` 的 `sentinelExists:true`（不跟随链接，缺陷不显现）；宿主 Electron 下旧 `fs.rmSync` 的 `sentinelExists:false`、`nestedKeepExists:false`（victim 内文件被删，缺陷复现），同一 Electron 下新 `removeTreeNoFollow` 的 `sentinelContent:"alive"`、`nestedKeepExists:true`，且 `supervisorDirExists:false, linkGone:true`。

### 4) supervisor / 备份相关 8 个文件

```text
ℹ tests 105
ℹ pass 105
ℹ fail 0
ℹ duration_ms 2677.6664
[dsh-sandbox] run-summary {"root":"C:\\Users\\Administrator\\.dsh-scratch\\test-runs\\dsh-autorestart\\20261228T050745Z-b7b821b5","kind":"test","owner":"dsh-autorestart","exitCode":0,"signal":null,"cleanup":{"ok":true,"errors":[]}}
```

### 5) 最终全量 `test/*.test.mjs`

```text
launcherExit=0
ℹ tests 2206
ℹ pass 2206
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 41488.4237
[dsh-sandbox] run-summary {"tool":"dsh-test-sandbox","event":"run-summary","root":"C:\\Users\\Administrator\\.dsh-scratch\\test-runs\\dsh-autorestart\\20261228T050822Z-18d0f2d6","kind":"test","owner":"dsh-autorestart","task":null,"label":null,"runId":"20261228T050822Z-18d0f2d6","isolateHome":false,"exitCode":0,"signal":null,"cleanup":{"ok":true,"errors":[]}}
```

（全量从 t3 的 2202 条增至 2206 条：新增 `test/supervisor-safe-remove.test.mjs` 的 4 条。）

### 6) 工作区 host-safe-delete-gate 检查（§16）

命令（cwd = `C:\Users\Administrator\Documents\deepseek-harness\default-workspace`）：`node support/host-safe-delete-gate/check.mjs`

```text
[host-safe-delete-gate] root: C:\Users\Administrator\Documents\deepseek-harness\default-workspace
[host-safe-delete-gate] allowlist: C:\Users\Administrator\Documents\deepseek-harness\default-workspace\support\host-safe-delete-gate\allowlist.json
[host-safe-delete-gate] 扫描插件数: 26
[host-safe-delete-gate] 生产文件数: 428
[host-safe-delete-gate] 命中总数: 11
[host-safe-delete-gate] allowlist 数: 10
[host-safe-delete-gate] allowlist 覆盖数: 11
[host-safe-delete-gate] 未授权命中: 0
[host-safe-delete-gate] OK: no unauthorized recursive delete in production code
gateExit=0
```

读数：扫描 26 个插件 / 428 个生产文件，命中总数 11（全部在 allowlist，覆盖 11），**未授权命中 0**，退出码 0；dsh-autorestart 的 `lib/backup.js` / `lib/supervisor.js` 已不在命中列表里，也没有为本插件新增 allowlist 条目。

## 结论

通过（pass）。旧实现在宿主 Electron 下确实删除 junction 指向的 victim（sentinel 与 nested 文件消失），新实现删除 `supervisor/` 与链接、victim 原样；`uninstallSupervisor` 与 `installSupervisor` 回滚均走链接安全删除且清理失败可见（`steps` / `pending` / 日志）；普通 Node 与宿主 Electron 下新测试各 4/4 通过；supervisor/备份相关 105/105 通过；最终全量 2206/2206 通过；`host-safe-delete-gate` 未授权命中 0、退出码 0。

## 证据文件

- 实现：`lib/supervisor.js`（import `removeTreeNoFollow`；安装失败回滚的 `paths.dir` 清理与 `uninstallSupervisor` 的 `paths.dir` 清理）。
- 测试：`test/supervisor-safe-remove.test.mjs`（新增 4 条）。
- 文档：`README.md`、`docs/README.zh.md`、`CHANGELOG.md` 的 1.2.9 段追加 supervisor 两处说明。
- 对照脚本与全量日志：`C:\Users\Administrator\.dsh-scratch\work\t19-autorestart-supervisor\20261228T0507-control\t19-supervisor-control.mjs`、`full-suite-t19.log`（scratch 下，未入库）；原始读数已贴在上文。
- `docs/future/sentry/source/lib/sentry-install.js:419`、`:634` 的同型 `fs.rmSync(..., { recursive: true, force: true })` 位于 docs 存档、运行时不会加载，本任务按要求未改。

## 限制

- 真机读数只覆盖这台 Windows 机器上的宿主 Electron 44.11.5；未在 Linux/macOS 或其它 Electron 版本上实测（POSIX 目录符号链接由普通 Node 测试覆盖，Electron 下只测了 NTFS junction）。
- junction 负例用 `win32` 平台分支与假执行器驱动真实 `installSupervisor` / `uninstallSupervisor`，未在真机安装/卸载任何 supervisor 服务，未触碰真实 supervisor 目录；`installSupervisor` 的其它失败分支与 `windows-startup` / systemd 分支未逐一注入 junction。
- 清理失败注入用的是直接替换 `fs.unlinkSync`（进程内），非 OS 级权限拒绝；`removeTreeNoFollow` 在 EPREM 下会做 chmod+重试（测试中耗时约 1.4–1.6 秒），真实被占用/权限拒绝场景的耗时可能不同。
- 未 push、未 commit，未发布 npm 包；版本保持 1.2.9。
