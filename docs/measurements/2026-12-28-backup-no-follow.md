# 1.2.9 备份/回滚目录树删除改为不跟随链接 + junction 负例（2026-12-28）

## 日期

2026-12-28

## 版本

**1.2.9**（工作树：`package.json` `version=1.2.9`、`index.js` `PLUGIN_VERSION_FALLBACK='1.2.9'`、`CHANGELOG.md` 顶部 `## 1.2.9`；基于 commit `243d66bf5a7c56d09d3707c224e1b607f9ae30a1` 的未提交改动，未 push）。

## 环境

- Windows 桌面宿主；插件以 `link:` 装入：`C:\Users\Administrator\.dsh\profiles\desktop\node_modules\dsh-autorestart` 是符号链接（`LinkType=SymbolicLink`），目标为源码目录 `C:\Users\Administrator\Documents\deepseek-harness\default-workspace\plugins\dsh-autorestart`。
- 普通 Node：`node 24.22.1`。
- 宿主 Electron 运行时：`ELECTRON_RUN_AS_NODE=1`，`C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\DeepSeek Harness.exe`，`electron 44.11.5 (node 24.22.3)`。
- 全部测试与对照脚本的临时夹具都由共享沙箱启动器 `support/dsh-test-sandbox/bin/dsh-sandbox.mjs run --owner dsh-autorestart` 托管在 `~/.dsh-scratch/` 运行根内，运行根已整体回收（`cleanup.ok:true`）；未触碰真实备份目录。

## 测什么

1. `removeDirectoryTree(tree)`：tree 内含指向 victim 目录的 junction，victim 中有 `sentinel.txt` 与 `nested/keep.txt`。预期：返回 `ok:true, removed:true, error:null`；tree 与链接条目消失；victim、`sentinel.txt`、`nested/keep.txt` 均存在且内容原样。
2. `removeDirectoryTree(link)`：根自身就是指向 victim 的 junction。预期：只删链接，victim 原样。
3. `removeTreeNoFollow(tree)`：不经 `clearReadOnlyAttributes`，直接删含只读文件的 tree。预期：靠自身 chmod + 重试成功，`errors:[]`。
4. 注入一个拒绝 `unlinkSync`/`chmodSync` 的假 fs：预期 `ok:false`，`errors` 点名拒绝的路径，该文件仍在、可删的兄弟文件已被删（错误不被吞掉）。
5. `cleanupStaleStaging(backups)`：`.staging-*` 目录内含指向 victim 的 junction。预期：staging 被报告删除，victim 原样。
6. 宿主 Electron 下旧实现对照：同一夹具直接调旧代码的 `fs.rmSync(tree, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })`。预期：sentinel 被删（复现缺陷）；普通 Node 下同一调用不跟随链接（解释为何 `node --test` 看不见）。
7. 无回归：备份相关测试文件与全量 `test/*.test.mjs`。

## 怎么跑的

命令原文（cwd = `C:\Users\Administrator\Documents\deepseek-harness\default-workspace\plugins\dsh-autorestart`）：

```powershell
# 1) 新负例测试，普通 Node（经共享沙箱）
node 'C:\Users\Administrator\Documents\deepseek-harness\default-workspace\support\dsh-test-sandbox\bin\dsh-sandbox.mjs' run --owner dsh-autorestart --task t3-autorestart -- node --test test/backup-safe-remove.test.mjs

# 2) 新负例测试，宿主 Electron 运行时（经共享沙箱）
$env:ELECTRON_RUN_AS_NODE='1'
node 'C:\Users\Administrator\Documents\deepseek-harness\default-workspace\support\dsh-test-sandbox\bin\dsh-sandbox.mjs' run --owner dsh-autorestart -- 'C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\DeepSeek Harness.exe' --test test/backup-safe-remove.test.mjs

# 3) 旧/新实现对照脚本（scratch 中，不属于仓库）
node 'C:\Users\Administrator\Documents\deepseek-harness\default-workspace\support\dsh-test-sandbox\bin\dsh-sandbox.mjs' run --owner dsh-autorestart --task t3-control -- node 'C:\Users\Administrator\.dsh-scratch\work\t3-autorestart-junction\20261228T0457-control\t3-junction-control.mjs'
$env:ELECTRON_RUN_AS_NODE='1'
node 'C:\Users\Administrator\Documents\deepseek-harness\default-workspace\support\dsh-test-sandbox\bin\dsh-sandbox.mjs' run --owner dsh-autorestart --task t3-control -- 'C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\DeepSeek Harness.exe' 'C:\Users\Administrator\.dsh-scratch\work\t3-autorestart-junction\20261228T0457-control\t3-junction-control.mjs'

# 4) 备份相关测试（15 个文件）
node 'C:\Users\Administrator\Documents\deepseek-harness\default-workspace\support\dsh-test-sandbox\bin\dsh-sandbox.mjs' run --owner dsh-autorestart -- node --test test/backup-safe-remove.test.mjs test/backup-staging.test.mjs test/backup.test.mjs test/backup-hygiene.test.mjs test/backup-completeness.test.mjs test/backup-exclusions.test.mjs test/backup-newest-survives-prune.test.mjs test/hosted-backup.test.mjs test/manual-rollback.test.mjs test/shell-backups.test.mjs test/restore-backup.test.mjs test/restore-backup-guard.test.mjs test/host-compat.test.mjs test/readme-parity.test.mjs test/repo-write-guard.test.mjs

# 5) 全量
node 'C:\Users\Administrator\Documents\deepseek-harness\default-workspace\support\dsh-test-sandbox\bin\dsh-sandbox.mjs' run --owner dsh-autorestart -- node --test 'test/*.test.mjs'
```

## 原始读数

### 1) 新负例测试，普通 Node

```text
✔ removeDirectoryTree: a junction inside the tree is removed as a link; the victim survives (6.9215ms)
✔ removeDirectoryTree: when the root is itself a junction, only the link goes (3.3027ms)
✔ removeTreeNoFollow clears a read-only file itself through chmod + retry (2.6415ms)
✔ removeTreeNoFollow returns errors instead of swallowing a failed delete (2.341ms)
✔ cleanupStaleStaging: a junction inside a leftover staging tree is removed as a link only (4.8221ms)
ℹ tests 5
ℹ suites 0
ℹ pass 5
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 93.1911
[dsh-sandbox] run-summary {"tool":"dsh-test-sandbox","event":"run-summary","root":"C:\\Users\\Administrator\\.dsh-scratch\\work\\t3-autorestart\\20261228T045627Z-7dabeccd","kind":"work","owner":"dsh-autorestart","task":"t3-autorestart","label":null,"runId":"20261228T045627Z-7dabeccd","isolateHome":false,"exitCode":0,"signal":null,"cleanup":{"ok":true,"errors":[]}}
```

### 2) 新负例测试，宿主 Electron 运行时

```text
✔ removeDirectoryTree: a junction inside the tree is removed as a link; the victim survives (7.7108ms)
✔ removeDirectoryTree: when the root is itself a junction, only the link goes (3.151ms)
✔ removeTreeNoFollow clears a read-only file itself through chmod + retry (2.556ms)
✔ removeTreeNoFollow returns errors instead of swallowing a failed delete (2.3069ms)
✔ cleanupStaleStaging: a junction inside a leftover staging tree is removed as a link only (3.5436ms)
ℹ tests 5
ℹ suites 0
ℹ pass 5
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 115.9234
[dsh-sandbox] run-summary {"tool":"dsh-test-sandbox","event":"run-summary","root":"C:\\Users\\Administrator\\.dsh-scratch\\test-runs\\dsh-autorestart\\20261228T050136Z-08248c44","kind":"test","owner":"dsh-autorestart","task":null,"label":null,"runId":"20261228T050136Z-08248c44","isolateHome":false,"exitCode":0,"signal":null,"cleanup":{"ok":true,"errors":[]}}
```

### 3) 旧/新实现对照（scratch 脚本原始输出）

```text
=== plain node ===
OLD {"runtime":"node 24.22.1","removed":"fs.rmSync({recursive:true,force:true,maxRetries:3,retryDelay:50})","error":null,"treeExists":false,"linkGone":true,"victimExists":true,"sentinelExists":true,"sentinelContent":"alive","nestedKeepExists":true}
OLD-cleanup {"runtime":"node 24.22.1","rootExists":false}
NEW {"runtime":"node 24.22.1","removed":"removeDirectoryTree(tree) -> {\"ok\":true,\"removed\":true,\"error\":null,\"readOnlyCleared\":3}","error":null,"treeExists":false,"linkGone":true,"victimExists":true,"sentinelExists":true,"sentinelContent":"alive","nestedKeepExists":true}
NEW-cleanup {"runtime":"node 24.22.1","rootExists":false}
=== host Electron (ELECTRON_RUN_AS_NODE=1) ===
OLD {"runtime":"electron 44.11.5 (node 24.22.3)","removed":"fs.rmSync({recursive:true,force:true,maxRetries:3,retryDelay:50})","error":null,"treeExists":false,"linkGone":true,"victimExists":true,"sentinelExists":false,"sentinelContent":null,"nestedKeepExists":false}
OLD-cleanup {"runtime":"electron 44.11.5 (node 24.22.3)","rootExists":false}
NEW {"runtime":"electron 44.11.5 (node 24.22.3)","removed":"removeDirectoryTree(tree) -> {\"ok\":true,\"removed\":true,\"error\":null,\"readOnlyCleared\":3}","error":null,"treeExists":false,"linkGone":true,"victimExists":true,"sentinelExists":true,"sentinelContent":"alive","nestedKeepExists":true}
NEW-cleanup {"runtime":"electron 44.11.5 (node 24.22.3)","rootExists":false}
```

读数要点：普通 Node 下旧 `fs.rmSync` 的 `sentinelExists:true`（不跟随链接，缺陷不显现）；宿主 Electron 下旧 `fs.rmSync` 的 `sentinelExists:false`、`nestedKeepExists:false`（victim 内文件被删，缺陷复现）；同一 Electron 下新 `removeDirectoryTree` 的 `sentinelContent:"alive"`、`nestedKeepExists:true`（victim 原样），且 `treeExists:false, linkGone:true`（tree 与链接已删）。

### 4) 备份相关测试（15 个文件）

```text
ℹ tests 185
ℹ suites 0
ℹ pass 185
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 3036.3363
[dsh-sandbox] run-summary {...,"root":"C:\\Users\\Administrator\\.dsh-scratch\\test-runs\\dsh-autorestart\\20261228T045722Z-9b2043cd","kind":"test","owner":"dsh-autorestart",...,"exitCode":0,"signal":null,"cleanup":{"ok":true,"errors":[]}}
```

### 5) 全量 `test/*.test.mjs`

```text
ℹ tests 2202
ℹ pass 2202
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 26971.0947
[dsh-sandbox] run-summary {"tool":"dsh-test-sandbox","event":"run-summary","root":"C:\\Users\\Administrator\\.dsh-scratch\\test-runs\\dsh-autorestart\\20261228T050136Z-3bf7b29a","kind":"test","owner":"dsh-autorestart","task":null,"label":null,"runId":"20261228T050136Z-3bf7b29a","isolateHome":false,"exitCode":0,"signal":null,"cleanup":{"ok":true,"errors":[]}}
launcherExit=0
```

## 结论

通过（pass）。旧实现在宿主 Electron 下确实删掉 junction 指向的 victim（sentinel 与 nested 文件消失），新实现在同一运行时下只删链接与 tree、victim 原样；普通 Node 与 Electron 下新负例 5/5 通过；备份相关 185/185 通过；全量 2202/2202 通过。

## 证据文件

- 实现：`lib/safe-remove.js`（新增）、`lib/backup.js`（`removeDirectoryTree`、`createBackup` 4 处 staging/回滚清理、`cleanupStaleStaging`）。
- 测试：`test/backup-safe-remove.test.mjs`（新增）；`test/backup-identity.test.mjs`（「删不掉要报出来」用例的故障注入改到 `unlinkSync`/`rmdirSync`，因为删除不再走 `fs.rmSync`）；`test/state-dir-guard.test.mjs`（`.dsh` 前缀判定改为路径边界判定，否则沙箱路径 `~/.dsh-scratch/...` 被误判为在真实 `.dsh` 内）；`test/host-compat.test.mjs`（版本断言 1.2.9）。
- 对照脚本与全量日志：`C:\Users\Administrator\.dsh-scratch\work\t3-autorestart-junction\20261228T0457-control\t3-junction-control.mjs`、`full-suite-2.log`（scratch 下，未入库）；原始读数已贴在上文。

## 限制

- 真机读数只覆盖这台 Windows 机器上的宿主 Electron 44.11.5；未在 Linux/macOS 或其它 Electron 版本上实测（POSIX 目录符号链接由普通 Node 测试覆盖，Electron 下只测了 NTFS junction）。
- junction 负例直接驱动了 `removeDirectoryTree` 与 `cleanupStaleStaging`；`createBackup` 内 4 处直接清理点改为调用同一 `removeTreeNoFollow` 助手，但没有在真实 staging 树里注入活 junction 逐点驱动。未对真实备份目录做任何删除测试。
- 未运行任何重启/关机/休眠命令，未 push，未发布 npm 包。
