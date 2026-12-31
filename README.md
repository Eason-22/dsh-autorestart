# dsh-autorestart

Restart DeepSeek Harness without losing the work that is currently running.

[![npm version](https://img.shields.io/npm/v/dsh-autorestart?style=flat-square)](https://www.npmjs.com/package/dsh-autorestart)
[![license](https://img.shields.io/badge/license-MIT-blue?style=flat-square)](./LICENSE)
[![dsh-plugin](https://img.shields.io/github/topics/dsh-plugin?style=flat-square)](https://github.com/topics/dsh-plugin)
[![language](https://img.shields.io/badge/language-JavaScript-yellow?style=flat-square)](https://github.com/Eason-22/dsh-autorestart)

Chinese version: [README.zh.md](docs/README.zh.md)

Current version: **1.2.11**

Requires DSH **>=0.2.2-rc.2** — a lower bound only, with **no upper bound**. The version gate lives in the manifest's `engines.dsh` (`>=0.2.2-rc.2`) — there is no second place saying it. DSH's version matching includes prereleases, so from 0.2.2-rc.2 onward every host release is admitted: 0.3.x, 0.4.0-alpha.*, 0.4.0-rc.1, later beta/rc builds, 0.4.0 final and newer 0.5/1.0 releases will not be refused just because the version number moved ahead. Hosts below 0.2.2-rc.2 are still refused. Real runs this round: the **0.4.0-rc.1** host (an isolated hosted web instance loaded 1.2.8 — plugin active, health and sleep routes 200, config schema loaded, real page button visible, real v3 workspace read back). Earlier rounds ran for real on the desktop app **0.3.0-rc.1** and **0.3.0-rc.5**, a hosted `dsh web` on **0.2.2-rc.2**, and isolated `dsh web` instances on **0.4.0-alpha.2** and **0.3.0-rc.5**.

Why the range looks like that: the two host generations differ in what they can do. **From 0.3.0-rc.1 the desktop host has no `connection.requestRejection` and no `connection.authenticatedUrl`** — it authenticates a route itself, from the `auth` field the plugin declares, and it hands the signed access link over through the `webserver/entry-url` event. **0.2.2-rc.2 (the hosted `dsh web`) still has both methods**, but its web server ignores the `auth` field of a route, so the plugin keeps an admission of its own there. The plugin asks the running host which of the two it is and behaves accordingly.

On the 0.4.0-alpha line two more host contracts moved: the timer service key (`timer` on 0.3.x / 0.4.0-alpha.1, `std:timer` on 0.4.0-alpha.2) and workspace storage v3 (a workspace row names `defaultEnvironmentId`, and the directory lives among `tables.environments[id].resources`). Since 1.2.7 the plugin is compatible with both; see below.

**1.2.11 scopes team-pause return to this round: paused by this round, returned once, marked returned.** The 1.2.10 real-host restart (2026-12-30 20:43) verified the main chain — this round's paused `silkroad-ui-skill-plana` was returned through AgentTeams' own HTTP route (`resumed=1`, `failedTeams=[]`, team record `running` at revision 4 / epoch 2), and its members kept working — but exposed old-ledger cross-round waking: the old "previous generation also counts" window put the captain of the gen-1291 `mini-hr-realtime-sync` team (recorded by the recovery snapshot's `skippedTeams` as `settled`, i.e. settled with no pending work) into `bootWake.pausedTeamCaptainsAdded` alongside this round's captain and woke it one unnecessary extra round (no data changed); `pausedTeamsConsidered` also listed `silkroad-v023-packages-large-screen`, which is archived under `.agent-teams/archive/silkroad-v023-packages-large-screen` and no longer in the scanned layer. Per the user's decision, the ledger now counts only pauses confirmed for the current round and not yet returned, and `markPausedTeamsReturned` writes `returnedAt` / `returnedBootId` / `returnedReason` so no later round wakes them again. Boot recovery pins this round's generation and, after announcing, settles only the rows the AgentTeams participant actually attempted (its detail's `resumedTeams` + `failedTeams`; attempted-but-failed rows are settled too — the F4 trade-off: that team will not be woken automatically again and needs a manual resume — while rows it never attempted stay open; a missing detail counts as not attempted and marks nothing returned). With `resumeOnBoot=false` the boot announces first (the built-in AgentTeams participant still returns this round's teams), then `.finally()` settles the attempted rows as `recovery-disabled` and clears the pin (if the whole announcement fails, the fallback settles the whole pinned round); a hot reload never settles. A cancelled / withdrawn / failed / superseded round immediately returns the teams it paused through AgentTeams' own resume route and marks them returned (`cycle-abandoned: …`); a join and the boot's settlement of an inherited request release nothing. Goal ownership (disarm / re-arm, goal pause and return) is unchanged. Automated readings: T1's ledger three-suite is 85/85 on the current tree (`test/pause-ledger-cycle-scope.test.mjs` now has 24 cases; T1's own reading at the time was 81/81 on the earlier 20-case version before t11 added four concurrency cases, and its three deliberate-break readings 13/7, 11/9, 17/3 were measured on that 20-case version), T2's team files are 34/34 on the current tree (30 cases at T2's time; t15 added 4 lifecycle cases, lifecycle now 17 cases) and its reported four-file ledger / requester targeted run is 113/113 (root `20261230T140413Z-cb493d9c`, reproduced on the same four files), current verification command 61/61, related ledger / readme-parity / lifecycle suites 108/108, and the full suite 2377/2377, all exit 0; **1.2.11 was re-tested on a real host on 2026-12-31 00:13 (gen 1292→1293, host 1.2.11) and passed**: only this round's paused silkroad-v024-bing-copy was considered and returned over AgentTeams' own HTTP route (resumed=1, failedTeams=[], confirmedBy team-file), the old captains were not woken (old-ledger mini-HR captain e612fcfd had no new activity), this round's ledger row was marked returnedAt/returnedBootId/returnedReason=boot-returned while old rows stayed untouched, and the team record returned to running (rev 4, epoch 2) with members working. A hosted Web check on WSL Ubuntu-22.04 (`dsh web --port 5601`, profile `web`, plugin symlinked to 1.2.11, Node v24.15.0) also passed on 2026-12-31 08:28–08:31: page load, a real model call to `continuum_status` (ok:true, generation 80), the invalid-mode boundary (`not-a-real-mode` → `reloaded/did=reload`), and a plugin-initiated command restart (pid 18065→19366, bootId `05221398…`→`7706d0c3…`, generation 80→81, verdict ok) with the page usable and the original session woken afterwards. In that profile `dsh-agent-teams` does not activate (its import fails; pre-existing environment state), so the team-specific pause/return scenario was verified on the real desktop host only. See [the 1.2.11 release note](docs/releases/v1.2.11.md), [the 2026-12-30 measurement / implementation record](docs/measurements/2026-12-30-team-pause-round-scope.md) and [the 2026-12-31 Web/desktop record](docs/measurements/2026-12-31-release-1.2.11-web-and-desktop.md).

**1.2.10 makes teams that a restart paused come back automatically.** In the field case (gen 1291), the plugin softly paused two AgentTeams teams to let a restart through; the pause ended each captain's turn as a user cancel. Neither captain was the requester nor had a host goal, so going idle cleared its checkpoint entry. Boot recovery then only knew the requester, neither captain was woken, and the team-return participant recorded `captain-not-live` once and skipped the team for good. Now the captains of teams this boot confirmed-paused are added to the boot wake candidates from the pause ledger — no checkpoint entry, host goal or requester status required, while unconfirmed attempts, old generations, user-paused teams, handed-off / over-limit / child sessions stay out. The team-return participant waits, bounded, for each selected team's captain to come online (default 30 s, polling every 500 ms, concurrent waits, serial resumes through AgentTeams' own entry points, exactly once) and records `captain-not-live` only when the bound expires. With AgentTeams installed, the captain's continuation hint now says the restart plugin restores the team itself: the captain only checks `agent_teams_status`, continues if running, waits and re-checks if still paused, does not call `agent_teams_resume` by itself, and reports truthfully if still not restored; the ordinary-session prompt is unchanged and `continuationText` still overrides. Automated readings at release: the five version/core test files 59/59 pass and eight related team/recovery suites 120/120 pass, exit 0. **Follow-up real-host result:** the release-time note said no real-host restart was run in that round; the 1.2.10 real-host restart was then run on 2026-12-30 20:43 (gen 1291→1292): the main chain passed — this round's paused `silkroad-ui-skill-plana` was returned over AgentTeams' own HTTP route (`resumed=1`, `failedTeams=[]`, team record `running` rev 4 epoch 2) and its members kept working — but the old ledger's previous generation was also woken (`mini-hr-realtime-sync` captain got one unnecessary extra round, no data changed). 1.2.11 fixes that; **1.2.11 real-host re-verification passed on 2026-12-31 00:13**: only this round's paused silkroad-v024-bing-copy was considered and returned (resumed=1, failedTeams=[]), the old captains were not woken, this round's ledger row was marked returned and the team record returned to running (rev 4, epoch 2) with members working. See [the 1.2.10 release note](docs/releases/v1.2.10.md) and [the 2026-12-30 measurement record](docs/measurements/2026-12-30-team-pause-round-scope.md).

**1.2.9 fixes the restart loop and false success of issue #12.** One approved restart now sends its real command/helper/supervisor instruction at most once: a hot-reload re-mount, the recovery-error fallback, a new boot settling the inherited request, or another tick cannot execute it again, and the request ends in a terminal state (`issued` / `succeeded` / `failed` / `cancelled`). The plugin writes a one-shot exit intent bound to the dying boot's id, pid and profile before it kills the host, so its own restart is no longer mistaken for a crash and auto-rolled back; a real crash (no, prepared, void, expired, wrong-boot or wrong-profile credential) still rolls back. Boot self-verification now requires proof that the process changed: same-process or missing previous boot id is `failed`, never `ok`, never certified, never `succeeded`; a real new process with all four checks passing is still `ok`. Normal preparation retries stay (schedule retry once, late-helper confirmation window, helper refused by the gate, snapshot-then-busy deferral, manual rollback, apply hand-over), and a requester's own running turn still blocks the gate rather than being interrupted. On the supervisor path the requester first persists `issued` and returns a `restart-ack`; the supervisor kills only after receiving the ack, with a bounded 2-second fallback only when no ack arrives (an old plugin or a requester dying between reply and ack may leave the request `executing`, but the exit credential on disk makes the new boot treat it as already-issued). A current supervisor that refuses safely falls back to the restart command; a still-running old supervisor makes the restart end as `failed` with a readable "restart the supervisor" hint (no command fallback, no host restart), while the installed script copy is refreshed at plugin load for the next start. Once the supervised host exits, a supervisor that finds it already healthy only observes (about one loopback probe per second) and does not spawn a second host; `stop`/uninstall only records a stop request and never closes the host. The helper's two-window credential (60 s unconfirmed, 10 minutes after a confirmed kill) is also described in the [1.2.9 changelog entry](CHANGELOG.md) and [the 1.2.9 measurement record](docs/measurements/1.2.9-restart-loop-fix.md). Terminal states are now shown truthfully even when no live request remains in memory (`issued`/`failed`/`succeeded` are no longer reported as `none`; see below). The same 1.2.9 also hardens directory-tree cleanup: incomplete or failed backup staging, expired staging backups, pruning, rollback cleanup, failed-install rollback and supervisor-uninstall cleanup remove a symbolic link or junction only as the link itself — never following it into the target directory and never deleting or changing permissions of its files. Fresh install/reinstall/uninstall work as before; cleanup failures are reported instead of swallowed. Automated verification for 1.2.9: `tests 2310 / pass 2310 / fail 0` in the shared sandbox. Real-machine verification was completed in isolated environments: a WSL hosted web instance (dsh 0.2.2-rc.2) where the real model session requested the restart (pid 8512→9037, verdict `ok`/`processChanged:true`/`falseSuccess:false`, four checks passed, request `succeeded`, no rollback, requester resumed), a fake-failure case (`failed`, `attempts=1`, `oldProcessSurvived=true`, credential void, one command only) and a startup-window real crash that rolled back successfully; a Windows hosted web comparison on dsh CLI 0.2.2-rc.2 (`isDesktopApp=false`, command mode, ports 5714 old 1.2.6 / 5715 new 1.2.9, real model-initiated) where old 1.2.6 had 4 approved restarts = 4 commands = 4 process replacements (each succeeded/ok/no rollback/requester resumed) and did **not** reproduce the issue's 6-times-same-request loop, while new 1.2.9 replaced the process once (ok/processChanged:true/falseSuccess:false/request succeeded/no rollback/requester resumed); a deterministic timeline replay of old 1.2.6 vs new 1.2.9 (real node boot processes, kill-self.cmd by pid, key g17@1797673099322) sent the same request twice vs once, showed the old code's own exit rolled back + keep/re-execute + same-boot ok/falseSuccess/processChanged:false, and the new code's expected-exit/no-rollback, already-executed, not settling its own pending record, with a real-crash control still rolling back (3 boots, partial injection, not the original real host); a Windows isolated desktop client on 1.2.9 in command mode (pid 15928→13324, verdict `ok`, request `succeeded`, expected-exit with no rollback; fake failure `failed`/`attempts=1`; real crash rolled back `maxSessions: 77`→`2`; plugin page v1.2.9 running and settings rendered); and a real production desktop client **app-mode** restart on the merged 1.2.9: pid 9344→11736, bootId `c61dd1ee…`→`ea5d608c…`, generation 1287→1288, verdict `ok`/`mode:"app"`/`processChanged:true`/`falseSuccess:false` with all four checks passing (listener 52155 / 16 routes / plugin alive / recovery done), request `succeeded`, no automatic rollback, new host health `version:"1.2.9"`/`phase:"running"`, and the conversation resumed automatically in the new instance. Limits: FZ-12 A1 (issued → hot-reload re-mount), recovery-error fallback and new-boot aggregation were not triggered on a real host (the isolated host's reload replaced no plugin) and are covered by automated tests only; WSL without systemd and native Linux are untested; a real full-machine shutdown was not executed; the expanded backup list/history and in-desktop conversation cards were not captured; Web waiting/failure cards have only node text in shot-12/14/15 (no separate screenshots). Details and limits are in the [1.2.9 changelog entry](CHANGELOG.md) and [the 1.2.9 measurement record](docs/measurements/1.2.9-restart-loop-fix.md).

## Host compatibility: lower bound only, from 0.3 through 0.4.0-rc.1 and newer

**1.2.8 fixes the overly tight version gate.** The previous range stopped at `0.4.0-alpha.2`, so upgrading the desktop app to `0.4.0-rc.1` made the host refuse and disable the whole plugin even though its runtime surfaces were still present. From 1.2.8 `engines.dsh` is simply `>=0.2.2-rc.2`: no upper bound and no list of named previews to keep chasing. Because DSH lets prereleases take part in matching, this admits every newer stable or prerelease host (0.4.0-alpha.3, 0.4.0-rc.1, later rc/beta, 0.4.0 final, 0.5.x and beyond); only hosts below 0.2.2-rc.2 stay out. A future host can still contain a real API break; if one is found, it is fixed in a new patch instead of pre-emptively disabling the plugin on every version bump.

**Real 0.4.0-rc.1 run (2026-12-27).** Installed `@deepseek-ai/dsh@0.4.0-rc.1` (reported by the launcher as 0.4.0-rc.1), initialized an isolated `DSH_HOME` web profile, linked this 1.2.8 tree and started the real hosted web instance. The host accepted the manifest and activated the plugin: `GET /__dsh_autorestart/health` → 200 with `ok:true`, `plugin:"dsh-autorestart"`, `version:"1.2.8"`, `phase:"idle"`, `indexTaps:1`, `pageHeartbeat:true`, `configSchema:true`, `schemastery:"asar-fallback"`. The real page title is `DeepSeek Harness`; the full accessibility snapshot contains the sidebar button 「收工关机：等所有会话收工后关机」; `GET /__dsh_autorestart/sleep` → 200 with `phase:"idle"`, `armed:false`, `showSleepButton:true`, `gateOnSleep:true`, `countdownSeconds:20`, `dryRun:false`; the plugin's real timer ticking is visible in `indexTaps`/`pageHeartbeat`. The host's real `version: 3` workspace file (one workspace row with `defaultEnvironmentId`, one environment whose resources contain the directory) was read back by `registeredWorkspaceDirs()` to the workspace directory. The upgrade guides shipped with 0.4.0-rc.1 were checked entry by entry for the step away from alpha.2: the `## v0.4.0-alpha.2` section has 15 entries and `## v0.4.0-alpha.3` has 1. The surfaces used by this plugin are covered by the agents/timer items (already adapted: it uses the available `ctx.agents` APIs and injects no timer key, owning its own timers); the other entries concern client commands, scroll marks, Workspace Files, Forge, input trigger, Node PTC, session search, subagent forks, team menu, transcript width variables, CUA helper or multi-session stop and are not used by this plugin. The `v0.4.0-alpha.3` entry is a type-only `@deepseek-ai/dsh-llm/types` declaration move, which this JavaScript plugin does not use. Limits: this round exercised the isolated hosted web UI and read-only routes on 0.4.0-rc.1; it did not repeat the real power-off/reboot test on rc.1, and alpha.1/alpha.2/0.3.0-rc.5 remain historical measurements.

### 1.2.7 host compatibility details (still true in 1.2.8)

The 1.2.7 build introduced the compatibility work that 1.2.8 keeps: it declared `>=0.2.2-rc.2 <0.4.0-0 || >=0.4.0-alpha.1 <=0.4.0-alpha.2`, which covered 0.3 and 0.4.0-alpha.1 / alpha.2 but not newer versions. That upper bound is now removed in 1.2.8.

- **The timer service key moved; both sides are handled.** On 0.3.x and 0.4.0-alpha.1 the timer service is registered as `timer`; on 0.4.0-alpha.2 it is `std:timer`. Cordis `inject` is a hard dependency: declaring a key the host does not provide leaves the plugin inactive. 1.2.7 injects no timer key at all. When the context exposes `interval` / `timeout` as functions they are used directly; when a new host refuses that access without an injection, the plugin runs its own timers (`unref`, owned by one plugin-lifecycle effect and cleared together on unload or hot reload). The plugin therefore activates on both timer-key generations instead of silently failing to load on one of them.
- **Workspace storage v3 (environment-based) is read too.** Old `workspace.json` v2 rows carry the directory in `tables.workspaces[*].path`; 0.4.0-alpha v3 rows carry only `defaultEnvironmentId`, with the directory in the first `kind: "dir"` resource under `tables.environments[id].resources`. 1.2.7 reads both: a non-empty row `path` is used first, otherwise the environment id is resolved to its directory resource. `tables.workspaces` and `tables.environments` are accepted as object maps or arrays, and an unreadable row is skipped without hiding the other rows. Recovery after a restart therefore still finds the workspace directories registered by both the old and the new storage shape (including a WSL/UNC project no live conversation points at).
- **Config schema on the 0.4.0-alpha.2 npm layout is resolved again.** An npm install of 0.4.0-alpha.2 puts `@deepseek-ai/schemastery` beside the host package rather than inside a desktop `app.asar`. 1.2.7 now derives a trusted candidate from the running host entry under `node_modules/@deepseek-ai/dsh/` (the nested or sibling `@deepseek-ai/schemastery`, with its entry read from that package's own `exports` / `main`), while the bare-import path and the desktop `app.asar` / `app.asar.unpacked` paths stay in place. Real isolated web health reports `configSchema:true`, `schemastery:"npm-fallback"` on 0.4.0-alpha.2 and `configSchema:true`, `schemastery:"asar-fallback"` on 0.3.0-rc.5; the "Config schema is unavailable" warning was absent from both hosts' logs.

### What was actually run this round

All real-instance readings below come from **isolated hosted `dsh web` instances on Windows** (their own isolated host home and profile, with 1.2.7 linked from the worktree). They were read-only GET checks: no arm, no real shutdown, no desktop host was restarted, and no real desktop production data was touched.

| Isolated web instance | Readings |
|---|---|
| **0.4.0-alpha.2** | Plugin active. `GET /__dsh_autorestart/health` → 200 with `ok:true`, `plugin:"dsh-autorestart"`, `version:"1.2.7"`, `phase:"idle"`, `pageHeartbeat:true`, `indexTaps:1`, `configSchema:true`, `schemastery:"npm-fallback"`. Real page: title `DeepSeek Harness`; the accessibility snapshot contains the sidebar button 「收工关机：等所有会话收工后关机」; the plugin's welcome card rendered. Same-origin `GET /__dsh_autorestart/sleep` → 200 with `phase:"idle"`, `armed:false`, `showSleepButton:true`, `gateOnSleep:true`, `countdownSeconds:20`, `dryRun:false`. No engine/compatibility refusal, no timer-injection failure, and the host log contains no "Config schema is unavailable" warning. |
| **0.3.0-rc.5** (current 0.3 line regression) | Plugin active. `health` → 200 with the same `ok:true`, `plugin:"dsh-autorestart"`, `version:"1.2.7"`, `phase:"idle"`, `pageHeartbeat:true`, `indexTaps:1`, plus `configSchema:true`, `schemastery:"asar-fallback"`. The page snapshot hits the same 「收工关机：等所有会话收工后关机」 button and the welcome card renders; `GET /__dsh_autorestart/sleep` → 200 with the same-shaped payload (`phase:"idle"`, `armed:false`, `countdownSeconds:20`, ...). |

**Real workspace v3 reading.** The isolated 0.4.0-alpha.2 host actually wrote a `version: 3` `workspace.json` (`tables.workspaces` as an object map whose rows carry only `defaultEnvironmentId`; `tables.environments[id].resources` holds the `kind:"dir"` directory resource). The plugin's own `registeredWorkspaceDirs()` read that isolated host home and returned the test workspace's directory. The old v2 `path` shape is covered by automated tests; the live instance exercised the alpha.2 v3 shape.

**Automated readings (after the schema-resolution fix).** Host compatibility + schema-resolution suites: `tests 36 / pass 36 / fail 0`. Sleep executor + sleep tests: `tests 99 / pass 99 / fail 0`. Ten existing sleep/checkpoint/grace files: `tests 206 / pass 206 / fail 0`. Full suite: `tests 2197 / pass 2197 / fail 0`, exit code 0. Automated mounts also point `DSH_HOME`, `DSH_PROFILE_DIR` and `TEMP` at their own scratch sandbox; after the run the production `profile-dir.json` is byte-for-byte unchanged.

**Limits — what was not run or not verified:**
- Real instances were **isolated hosted `dsh web` on Windows only** (0.4.0-alpha.2 and current 0.3.0-rc.5). The desktop client was **not** upgraded to 0.4.0-alpha.2 on a real machine here; 0.4.0-alpha.1 is covered by the automated compatibility suite only, with no separate live instance.
- The isolated profiles had no account/API key, so the host showed its "get started" sign-in dialog and the account menu's Settings could not be opened: **the settings section's rendering was not checked on either host**. What was checked is the sidebar 「收工关机」 button, the plugin's welcome card and the read-only routes.
- The isolated web instances were read-only GETs only: no shutdown was clicked, no restart/hot reload was triggered and no real shutdown command was run. Separately, the real-machine shutdown-then-reboot round was done on the running Windows desktop host on 0.3.0-rc.5 through the actual countdown shutdown; see the countdown shutdown section for its readings. 0.4.0-alpha.2 was not checked with a real power-off.

## What it does

**One sentence: a change to the DSH configuration or to a plugin — installing, removing or editing one counts — and this plugin makes that change actually take effect, telling you honestly which gear it used.**

Restarting is no longer the main job: **it is the heaviest of three paths.** A light change only needs a hot reload; when the interface changed, the page refreshes itself; only when the process really has to be replaced does a restart get queued.

**1. One call makes a change to the DSH configuration or to a plugin take effect (`continuum_apply`).** You just say "make it take effect" and the plugin decides which gear applies:

| Gear | When it is used | What you see |
|---|---|---|
| **Reload** | Only plugin code changed, and the host can swap it in place | No restart; the change is live |
| **Reload + refresh the page** | Plugins were swapped and the interface artifacts changed too | The page refreshes itself, **you land back in the same conversation**, and an unsent draft survives |
| **Queued restart** | The manifest changed, the process has to be replaced, or the host says a module needs a new process | It waits until every conversation is idle, then brings the sessions back |

The answer carries a **`did`** key naming the gear that was really used. **`restart-queued` means it was queued, not that it happened.**

**2. The restart is queued.** An agent asks for a restart; the plugin does not cut off the conversations that are still running. It waits until every one of them is idle, restarts the host, and picks the interrupted work back up — the sessions resume and a goal is re-armed. When several conversations ask at once the requests are merged into one restart, and every requester is woken afterwards. A goal-carrying session cannot block the restart forever: once every session WITHOUT a goal has stopped, its goal is disarmed (the running round still finishes, nothing is lost) and re-armed after the restart. The session that asked for the restart is always woken afterwards, even when it carries no goal.

**3. It backs up before each restart.** The configuration and the local `link:` plugin directories are saved under `~/.dsh/storages/dsh-autorestart/backups/`. At most `maxBackups` copies are kept (default 2, range 2–10); old and incomplete ones are pruned. A snapshot that cannot be removed (for example because a file inside it is locked) is reported in `backupHygiene.error` rather than silently kept, so the count can briefly exceed the limit.

**4. It clears the login cookies.** Every launch leaves a `dsh-auth-*` entry behind; they pile up until the request header overflows (~16 KB), the server answers 431, and the client can only say `Web authentication failed`. The plugin clears those stale credentials before each restart and records the outcome in `last-cookie-clear.json`.

**5. Restart results are written down honestly, and a host that cannot restart says so up front.** Every restart leaves a record that includes **whether the process actually changed** — the `bootId` and pid are compared before and after, and the answer is kept in three states: changed / not changed / cannot tell. "Cannot tell" is never reported as "not changed". So a run that claimed success while nothing restarted can be found with one filter (`falseSuccess: true`).

The other half of that: on a host with **no way to restart at all**, the plugin used to promise "queued", discover only at execution time that there was no method, roll back, and do nothing. That check now happens **before** queueing — no method means no queue, an honest failure, and the missing setting named (a restart command, or a desktop program path).

There is also a **countdown shutdown**: a moon button at the bottom of the sidebar waits for every conversation to finish, counts down on screen, and powers the machine off. Its intent is a **one-shot ticket**: it is spent and confirmed on disk before the command goes out, it is never retried automatically once a command has started, and it is valid only within the same system boot. See [Countdown shutdown](#countdown-shutdown-a-one-shot-intent-valid-only-in-the-same-system-boot).

**4. It stops asking you questions once you have gone.** While that countdown shutdown is armed, the tools that ask you to decide something are held back: the model is told you are away, that the question belongs in the reply body, and that it should carry on with what you already approved. Turn the switch off and nothing is held back. Only the ask-type tools are affected — writing files, running commands and delegating work pass untouched — and it adds nothing permanent to a conversation: the only text is the one line a blocked question gets back.

**And it remembers the window of the desktop client.** The client opens its main window at a hard-coded 1280x820 every time and never writes the size you chose back. This plugin writes the position, the size and the maximized state down and puts them back on the next launch — on by default, nothing to configure. It runs in the **Windows desktop client only**: on Windows, inside the desktop client the shell starts. A hosted `dsh web` has no window to remember, and the macOS and Linux desktop clients are not Windows to begin with — in all of those cases the feature **does not register, writes no file and complains about nothing**. [The details](#the-window-of-the-desktop-client--position-size-and-maximized-state).

## What it does not do

- It does **not watch the host**: it writes down one record at the moment a restart settles (whether the process changed, how long it took) and then leaves it alone. Knowing the process did not change does **not** make it restart again by itself — that still takes you or the model asking.
- It does **not restore anything on its own**. The backup is never applied automatically; it is there for you to inspect or roll back by hand. The one exception is the start-at-login supervisor, if you installed it: that separate process rolls the last snapshot back when the host refuses to start.
- There is **nothing left to run by hand**. If the host will not start, use its own crash dialog or reinstall the plugin.

## Tools for the agent

| Tool | What it does |
|---|---|
| `continuum_apply` | Make a change to the DSH configuration or to a plugin take effect: the host reloads the changed plugins, and queues a graceful restart (waits for every conversation to be idle) when one is really needed. Leave `mode` empty — the host picks reload / refresh / restart, and you never name a gear yourself unless the user asked for one. Calling it needs no permission. The answer carries a **`did`** key saying which gear was really used — `reload` / `reload+refresh` / `restart-queued` / `nothing`. **`restart-queued` means it was queued, not that it happened**. While a restart is already queued, calling it **joins** that restart: this session is registered as one of the sessions it will wake, so it is woken up after the restart to check the result. **Reading** the state does not join — waiting for a restart is not the same as being woken by it. The answer also carries **`willResume`**: will THIS session be woken up after the restart? It is true only when this session is registered in the pending restart — a restart somebody else queued does not carry it, and the answer says so instead of promising a continuation |
| `continuum_status` | Phase, generation, queued requests, which sessions are blocking. Per session it also says **`youWillBeResumed`** (will the pending restart wake this session?) and `resumeHint` (what to do when it will not). Two more fields say what the PROCESS still owes and what the last call did: **`processNeeds`** (the ledger of pending work — one entry per plugin, with `kind` / `reason` / `firstSeen` / `reportedBy`) and **`lastApply`** (the conclusion of the last `continuum_apply`, with **`stale`** / `staleReason` telling you whether that record is still about the running instance) |
| `continuum_cancel_restart` | Withdraw a queued request (`scope: "mine"` or `"all"`) |
| `continuum_park_goal` | Disarm a goal so a queued restart can proceed |
| `continuum_recover_now` | Retry post-restart recovery immediately |
| `continuum_handoff` | Hand an over-limit session off to a fresh one |
| `continuum_abort_agent` | Abort the turn a session is running right now, through the host's own cancel API. The queued work of that session survives by default |
| `continuum_supervisor` | Inspect or install the self-starting supervisor |

## What gets routed where

`continuum_apply` with no `mode` picks the gear by itself. This is what it picks, and why:

| What you touched in DSH | Routed to | Why |
|---|---|---|
| The plugin's own host-side code (`index.js` / `lib/*.js`) | **Reload** (and **no refresh** when the interface artifacts did not change) | The host's hot reload can swap it, and if not one byte of the interface changed there is nothing to refresh |
| The plugin's interface code (`client.js`, styles) | **Reload + refresh the page** | The interface artifacts changed, so the page has to load the new ones |
| The plugin's `package.json` | **Queue a restart** | The loader reads the manifest once, at startup; a hot reload cannot pick up a new one |
| Installing or removing a plugin | **Reload + refresh the page** | The client graph gained or lost an entry |
| The host's own code | **Queue a restart** | The host says: this module is in the static dependency graph, a hot reload cannot swap it |
| A module that is not inside the plugin tree | **Queue a restart** | The host says: it is not inside the plugin tree |
| The host could not finish comparing the files | **Queue a restart** | The host says: it cannot tell which modules changed |
| A plugin package that was moved to another directory | **Queue a restart** | The host says: the package was moved |
| A host without hot reload | **Queue a restart** | No hot reload service can be found |
| The file changed but the instance did not, after the reload | **Reload** (the change is not live yet — no restart is queued) | The host replaces a package whose files changed on disk at the next recomposition; a restart would load the very same files, so it cannot help |
| The installed copy and the source directory do not match | **Reinstall first — no queued restart** | A restart would load the very same stale copy |
| The interface-artifact graph cannot be read | **Reload + a coarse refresh decision** (refresh if any plugin was swapped); the answer says it was a coarse one | Nothing is known about whether the artifacts changed, so it plays it safe |

Three rules sit behind the table:

1. **The reload always comes first.** A restart is only queued when the host says in so many words that it cannot swap the change.
2. **The page is only refreshed when the interface artifacts really changed.** That saves one flicker and one lost draft in the input box.
3. **You can ask for one gear by name.** `mode: "reload"` / `"refresh"` / `"restart"`; leave it out and the routing is automatic.

> **One limitation, said out loud:** the "the installed copy drifted from the source directory" check only works for plugins installed from a directory on this machine — a `link:` or a `file:` spec (the ones you wrote yourself, or that are linked locally). A third-party plugin installed from the market (a version spec) cannot be checked this way: it has no source directory, and the host is running exactly the copy it installed. Measured on the hosted web profile: of its 7 plugins, 5 are `link:`, 1 is a version spec and 1 is an https tarball.

### How a plugin is recognized

Two of the rows above need to know **which** plugin they are talking about — "is the `package.json` that changed this plugin's?" and "did the reload really swap the instance?". The host does not always call a plugin by its package name, so the plugin is recognized like this:

- **By the real package name on disk**: the `name` field of the plugin's own `package.json`, read from the directory the host loaded it from.
- The name the host uses (`include:<configuration line id>`) is only the **last fallback**. The line id is written by hand in the configuration, and it is not required to be the same as the package name.
- So **whatever you write as the `id` in the configuration, the plugin is still recognized** — an id that does not match the package name no longer makes a check quietly do nothing.

## Configuration

The settings page writes these; the defaults are the ones in the code.

| Key | Default | Meaning |
|---|---|---|
| `restartMode` | `app` | `app` = ask the desktop client to relaunch itself; `command` = run your own restart command |
| `restartCommand` | `''` | The command used when `restartMode` is `command`; supports the `{pid}`, `{ppid}` and `{app}` placeholders |
| `settleMs` | `2000` | How long the host must stay quiet before the restart may start |
| `restartGraceMs` | `0` | Extra wait after the last conversation went idle, before the host is really restarted — a dropdown: `0` / `5` / `10` / `20` / `30` / `60` seconds. `0` = no extra wait |
| `queuedGraceMs` | `60000` | How long a queued inbox message may sit before it stops blocking the restart. A **running** conversation always blocks |
| `marketStatusUrl` | `''` | Where the plugin market reports whether it is installing something. Empty = the status route of this host (`/dsh-market/status`). Read only — the probe never writes anything |
| `marketProbeTimeoutMs` | `800` | Upper bound of one market probe in milliseconds (a caller can shorten it, never extend it past 800) |
| `marketProbeIntervalMs` | `1500` | How often the market is asked while a restart is waiting (milliseconds) |
| `marketInstallCooldownMs` | `15000` | How long the restart still waits after the market reported that it finished, to bridge the gap between two operations of its queue (milliseconds) |
| `pluginFilesWatch` | `true` | Also wait while the profile's plugin files are being changed — `package.json`, `pnpm-lock.yaml`, `node_modules` and `node_modules-link`. This covers the installs that never go through the market: a manual `pnpm add`, or the host's own plugin manager |
| `pluginFilesStableMs` | `15000` | How long the plugin files must stay unchanged before the change counts as finished (milliseconds) — a dropdown in the settings page: `5` / `10` / `15` / `30` / `60` seconds. A false positive clears itself after this window |
| `pluginFilesMaxBlockMs` | `300000` | The longest a single file-change episode may hold a restart, so a stuck installation cannot pin the host shut (milliseconds) — a dropdown in the settings page: `5` / `10` / `30` / `60` minutes (the shortest wait is 5 minutes) |
| `forceRestartWhenBusy` | `false` | Interrupt a running conversation instead of waiting. The default never interrupts a session. An interruption is a real cut, not a hand-off: the conversations it cuts are recorded as interrupted (`continuum_status` reports them), but only the session that ASKED for the restart is resumed — the others wait for you to say a word |
| `deferPollMs` | `3000` | Poll interval while waiting for the conversations to go idle |
| `relaunchDelaySeconds` | `2` | How long the detached helper waits before it kills the app |
| `restartWindow` | `background` | How the restart command script is started: `background` = no window at all, and it never takes the focus (the default since this version); `foreground` = the visible console window. An existing profile that already says `foreground` keeps it — only a missing or unreadable value falls back to `background` |
| `maxCompareFiles` | `20000` | How many files one configuration comparison may look at before it gives up. It is a dropdown inside the backup group, below the copy limit, offering 10000 / 20000 / 30000 / 50000; above the ceiling the comparison is skipped to save time and the backup still runs |
| `backupOnRestart` | `true` | Take a copy before every restart. It compares first, so a copy is only written when something changed. Two copies are kept by default and the oldest is deleted when there are more. With the switch off nothing is compared and no copy is taken |
| `backupIncludePlugins` | `true` | The copy holds plugins too, in three kinds: the plugins **you wrote yourself** and online plugins you **downloaded and then changed on this machine** (localised ones) are copied with their files, so a rollback restores them exactly; the rest of the **online third-party plugins, installed as they came**, only get their name and version recorded — their authors keep them up to date, so if something breaks, install them once more (~117 MB here, ~3 s with the files) |
| `maxBackups` | `2` | How many copies to keep (2–10). Its dropdown is a row of its own under **Back up before a restart** — no longer inside the **Backup info** fold. Past that number the oldest copy is deleted; shrinking asks first how many copies will go |
| `restartCommandTimeoutMs` | `30000` | How long the restart command may run before the plugin stops waiting for it |
| `showSleepButton` | `true` | Show the countdown-shutdown button |
| `gateOnSleep` | `true` | While the countdown shutdown is armed, hold back the tools that ask the user a question. On by default; turn it off and no guard is registered at all |
| `sleepCountdownSeconds` | `10` | Countdown length before powering off — a dropdown: `0` / `10` / `20` / `30` / `60` seconds. `10` is only the default for an instance that never set it: a profile that already stores `20` (or `30`, or `60`) keeps that value — nothing is migrated or overwritten |
| `sleepCommand` | `''` | Override the power-off command |
| `resumeOnBoot` | `true` | Resume interrupted sessions after a restart |
| `recoveryParticipants.enabled` | `false` | Whether the plugins that registered as recovery participants are **called**. Off by default — the registration and the broadcast happen either way, so a plugin can be installed and ready before this is turned on. The built-in recovery of the third-party `@nanmicoder/dsh-agent-teams` plugin is not affected by it |
| `agentTeamsResume` | `interrupted-only` | Which teams of the third-party `@nanmicoder/dsh-agent-teams` plugin are resumed after a restart: `off` = never, `interrupted-only` (the default) = **only the teams this restart interrupted**, `always` = every paused team with unfinished work, **including the ones this restart did not interrupt**. A team you stopped by hand and a plan that was never approved are never touched, in every mode |
| `recoveryDelayMs` | `6000` | Wait before the first resume attempt |
| `maxResumeAttempts` | `2` | Resume attempts per session, counted across boots |
| `maxSessions` | `4` | How many sessions are resumed per boot |
| `continuationText` | `''` | Override the continuation prompt text |
| `stateFile` | `''` | Path of the checkpoint file. Empty = `<DSH_HOME>/storages/dsh-autorestart/state.json` |
| `autoReloadPage` | `true` | Reload the web page after a restart |
| `blockManualRestart` | `true` | Refuse an agent that tries to kill or relaunch DSH by hand, and point it at `continuum_apply` (empty arguments — the host decides whether a restart is needed) instead |
| `healthPath` | `/__dsh_autorestart/health` | Health check route: the boot id, the pid, the phase and the self-check flags |
| `enabled` | `true` | Turns the whole plugin off |
| `watchEnabled` | `true` | The **plugin watch**: after the host settles, compare what the loaded plugins provide with the previous reading and report what is no longer there. A report, not an automatic repair |
| `watchDelayMs` | `8000` | How long the watch waits after boot before it reads |
| `deferSoftMs`, `deferHardMs`, `deferPolicy` | `300000` / `900000` / `auto` | **Deprecated — read but completely ignored.** A pending restart has no deadline |

Four of the keys above — `restartWindow`, `pluginFilesWatch`, `pluginFilesStableMs` and `pluginFilesMaxBlockMs` —
have a control in the settings page, in the **More settings** block. The four `market*` keys are configuration
keys without a settings-page control; the **More settings** subsection below says which is which.

### The settings page

Every section is one row per thing: the title is on the left, the control is on the right, and the explanation
is folded behind **Show details** (`查看说明`) so the page stays readable. A row that is switched off in its own
title is a **sliding switch**, not a checkbox. The control column is wide enough (260 px, dropdowns at least
200 px) that a long choice such as *Background (no window at all, and it never takes the focus; the default)*
is shown in full instead of being squeezed.

A row that only means something while the row above it is on is drawn as that row's **subordinate**: indented
under it, behind a faint vertical line, and greyed out (its control cannot be used) when the parent is off.

| Section | What is in it |
|---|---|
| **Restart settings** | The wait before the restart, **Back up before a restart** with **two subordinate rows** — **Include the installed plugins in the backup** and **Copies kept** — and the **Backup info** fold (read-only) |
| **Shutdown settings** | The countdown of the graceful shutdown, and the row under it: **hold the questions while I am away** |
| **More settings** | A block of its own, **closed by default**: how the restart command script runs, and the plugin-folder watchdog |
| **Something is wrong** | The diagnostics and a **Report a problem** button that copies them and opens a pre-filled GitHub issue. The diagnostics carry no access token and no secrets |

**Back up before a restart** compares first, so it says what actually happens: your DSH settings and the plugins
covered by the two rows below it are compared; only when something changed is a new copy written, and when
nothing changed the most recent copy is reused. **Two copies are kept by default** and the oldest is deleted
when there are more — that number is changed under **Copies kept**, the third row of this group. With the
switch off nothing is compared and no copy is taken. A copy is **never restored by itself**: to roll back, press
the button in **Backup info**.

**Include the installed plugins in the backup** splits the plugins into three kinds:

- the plugins **you wrote yourself**, and the online plugins you **downloaded and then changed on this machine**
  (localised ones) — their files are copied, so a rollback restores them exactly as they were;
- the rest of the **online third-party plugins, installed as they came** — only their names and versions are
  recorded and no files are copied; their authors keep them up to date, so if something breaks, install them
  once more.

That split is not a figure of speech: `lib/backup.js` really does treat a hand-written `link`, a localised
`localized` and the remaining `thirdParty` separately, and the localised ones are copied with their files.

**Backup info** is the fold that shows what has been backed up: how many copies there are and what they take
on disk, when a copy is taken, the list with a button that rolls back to that one copy, and the path with a
copy button. Since this version it holds **read-only content only** — the **Copies kept** dropdown moved out of
it and became the third subordinate row of **Back up before a restart**, where the number is actually set. It is
**closed by default** — except on a boot the system had to restore, where it opens itself and says so on its
title, because an intervention is the one thing that must not be hidden.

The **last restart** row is gone from the page: which launcher really ran (`wscript`, the PowerShell fallback,
the foreground window) is still reported by the host — it is in the status payload and in the diagnostics — it
simply does not take up room on the settings page any more.

### More settings (「更多设置」)

A block of its own, after **Shutdown settings** and before **Something is wrong**, **closed by default** —
until you click the title you only see the title.

| Row (as it reads on the page) | Key | Control |
|---|---|---|
| **How the restart command script runs** | `restartWindow` | Dropdown: *Foreground (a window appears briefly)* / *Background (no window at all, and it never takes the focus; the default)* |
| **Do not restart or shut down while plugins are installing** | `pluginFilesWatch` | Sliding switch |
| **How many seconds without a file change mean the plugin is installed** | `pluginFilesStableMs` | Dropdown: 5 / 10 / 15 / 30 / 60 seconds |
| **How long to wait at most for the plugin install** | `pluginFilesMaxBlockMs` | Dropdown: 5 / 10 / 30 / 60 minutes |

The last two are **subordinate to the switch above them**: they are drawn indented under it, and they are
greyed out (their dropdown cannot be used) while that switch is off. Their own sentence says so as well —
"When the switch above is off, these two do nothing."

A value that is not one of the offered choices is not rewritten: it shows up in the dropdown as **Current
value**, so an existing profile keeps working and nothing changes until you pick a choice.

**Background is the default since this version.** The restart command script used to run in the foreground, in
a console window that stayed visible for the length of the grace delay. An existing profile that already says
`foreground` keeps the foreground — the default only fills in a missing or unreadable value. Nothing else about
the restart changed: the wait, the idle gate, the kill of the whole process tree, the cookie clear and the
relaunch happen in the same order. If this machine does not allow such little scripts to run, a hidden
PowerShell runs the same command instead and the reason is written into the restart report.

The four **market probe** keys — `marketStatusUrl`, `marketProbeTimeoutMs`, `marketProbeIntervalMs` and
`marketInstallCooldownMs` — have **no control in the settings page**. They are configuration keys: set them
in the profile row or through the configuration API. The defaults in the table above are the ones the probe
actually uses.

## Countdown shutdown: a one-shot intent, valid only in the same system boot

The moon button arms a **one-shot shutdown intent**. Since 1.2.7 the ticket is spent before the shutdown command is sent, and it only counts in the system boot in which it was armed.

- **Spent and confirmed on disk before the command goes out.** Once the countdown is over, the gate allows the shutdown and this is not a dry run, the plugin first clears the intent and saves the state with the strict synchronous writer (write, flush, rename, then read back and compare field by field). Only after that succeeds is the shutdown command started. If the strict write fails, **no shutdown command is started at all**: the intent stays armed on disk, the in-memory state is rolled back to armed and waiting, no "cleared" or "completed" record is written, and the status says the shutdown intent could not be written to disk, that no shutdown command was executed, and that it will continue once writing recovers.
- **Once a command has started, the ticket is gone.** Whether the command exits with code 0, is killed by a signal, is still running when the wait window ends, or gives no observable result at all, it counts as consumed: it is not sent again automatically, no fallback command is tried after a command has actually started, and no later DSH restart or reload brings it back. An unknown result is reported as "the shutdown command has been sent; the result is unknown; it will not shut down again automatically" — without telling you to press the button again. Only two cases count as failure: the command clearly could not be started (none of the primary or fallback commands started), or a shutdown command ran and was refused by the system (a non-zero exit code; a refusal stops the chain and wins over "not started"). Only these two say the machine is still on and you may press the moon button again — and they, too, never retry by themselves. A dry run sends nothing, reports only what would have run, and its ticket is spent by the controller with a `dry-run` record.
- **Only valid within the same system boot.** The saved intent carries a format version and the identity of the system boot in which it was armed. Within the same boot, after a normal DSH restart or a hot reload, an intent that has not been spent yet is restored and keeps waiting for every conversation to finish, and then shuts the machine down once. After a full reboot or power cycle, when the boot identity differs, or when it cannot be read, the intent is not restored: it is cleared with an expired/old-record trace. On Linux/WSL the identity comes from the kernel boot id. On Windows and macOS there is no boot id to read directly, so the boot time is derived from the system uptime and compared with a two-minute tolerance, together with a check that the intent was armed no earlier than this boot — an estimate, not a precise identifier. At worst a record from the same boot is judged as belonging to a different boot and is not restored; it never causes an extra shutdown.
- **Legacy records and bad values are never honoured.** An old armed record without a format version is never restored automatically, whatever it says: it is cleared and leaves an old-record trace. A record with an unrecognised version or invalid fields either is dropped outright or fails the restore check as unusable — it never arms anything.
- **The record tells "submitted, result not confirmed" apart from final and stale.** `last-sleep.json` is now written in phases; the exact fields are listed under [What `last-sleep.json` records](#what-last-sleepjson-records). The trace is only a witness, not a gate: once the ticket has been spent with the strict write, failing to write the submitted or final trace only logs a warning and never changes the safety decision.
- **Leftover temporary trace files of its own are cleaned up.** When the plugin activates, and before every new `last-sleep.json` record is written, it cleans only its own leftover temporary trace files at the top level of the state directory: plain files whose names match `last-sleep.json.tmp-` followed by exactly 12 lowercase hexadecimal digits. It does not recurse and never deletes directories, symbolic links, the official `last-sleep.json`, any `state.json.tmp-*`, or any other file. A cleanup that fails only logs a warning and does not affect the shutdown flow; when a trace write fails, its own just-created temporary file is removed on a best-effort basis.
- **The gate before the command is unchanged.** A blocked shutdown (a busy conversation, a plugin install in progress, a pending restart, a goal still running) keeps the intent: the ticket is not spent, nothing is started and no final record is written.

**What was verified this round.** Before release, automated tests and fault injection — fake spawners in an isolated sandbox, including killing the plugin process right after a fake command has started. After the committed 1.2.7 was loaded by the running Windows desktop host on 0.3.0-rc.5, a real machine was shut down once through the countdown shutdown at 23:48 on 2026-12-26: Windows event 1074 matches the plugin record (`phase:"final"`, `reason:"shutdown-completed"`, `confirmed:true`, `verdict:"executed"`, `exitCode:0`). It booted again at 07:15 on 2026-12-27; after DSH started at 07:21 the state read `sleep:null`, there was no second shutdown event, and boot recovery recorded zero failures. This real power-off check covers the Windows desktop 0.3.0-rc.5 host only; 0.4.0-alpha.2 was checked on isolated hosted web without a real power-off.

## What the restart waits for

A restart is queued, not cut through. The gate waits for the work that is still going on — and the graceful
shutdown (the moon button) waits for the same three things plus one more, because a shutdown cuts an
installation in half even more surely than a restart does.

| It waits for | How it is decided | What you see |
|---|---|---|
| **Every conversation to be idle** | The plugin asks the host which sessions are still running. A queued (unclaimed) inbox message blocks for at most `queuedGraceMs`; a **running** conversation always blocks | The restart stays queued; `continuum_status` names the sessions that block it, and **the panel of the restart capsule lists them as clickable items** — one click opens the conversation that holds the restart |
| **The plugin market to be done** | A read-only `GET` of the market's status route (`/dsh-market/status`): `busy` or `active` means "installing". An answer that cannot be read — a timeout, a 404, a non-2xx answer, a body that is not an object — means **"nothing is being installed"**, and the restart goes on exactly as it did before this feature existed | The restart capsule shows a pill ("waiting for the plugin market to finish installing"); the sidebar dot's tooltip says the same thing |
| **The plugin files to settle** | The profile's `package.json`, `pnpm-lock.yaml`, `node_modules` and `node_modules-link` are fingerprinted; while the fingerprint keeps moving, the restart waits. This catches the installs that never go through the market: a manual `pnpm add`, or the host's own plugin manager | The restart capsule shows a pill ("waiting for a plugin install to finish") |
| **A goal that is still going** (the shutdown only) | A goal counts as running while it is still **armed**, has not reached a terminal phase (`paused` / `blocked` / `complete` / `completed` / `done`) and still has rounds left. A paused goal, a disarmed goal and a finished goal never hold the machine | The shutdown is held and names the goal that is still working |

Both of the installation waits have an upper bound, so a broken signal cannot hold the host for ever:

- **The market**: an "installing" answer is remembered for at most `marketInstallCooldownMs` (15 s by default),
  and only while the market cannot be reached at all. Past that window the market counts as idle.
- **The plugin files**: one episode of file changes holds a restart for at most `pluginFilesMaxBlockMs`
  (5 minutes by default), and it only counts as "changing" while the last change is younger than
  `pluginFilesStableMs` (15 s by default).

Both probes are read-only: one `GET`, no body, no retry, nothing is written.

## Can other plugins join the recovery

**Yes — and they do not have to know this plugin.** When the recovery phase is over, the plugin announces it **exactly once per host start** on the event `continuum/recovered` — even when there was no session to recover, because "the phase is over" is a fact worth saying and a listener that waits for it must not wait for ever. The payload says which sessions were interrupted and which came back.

A plugin joins through the optional service `continuumRecovery`, with one method: `registerParticipant({name, order, recover})`. The participants are called in `order` (lower first), and **a participant that throws is only a warning** — the sessions are already back, so a plugin that cannot restore its own state does not unmake that. (Participants registered from outside are only called while `recoveryParticipants.enabled` is on; it is off by default.)

**The built-in recovery of the third-party `@nanmicoder/dsh-agent-teams` plugin is one of them.** By default it resumes only the teams **this** restart interrupted: a team you stopped by hand and a plan that was never approved are never touched. **Since 1.2.11 the team-pause return is scoped to this round:** only teams this restart confirmed-paused are candidates (the old "previous generation also counts" window is gone); the round returns them once after its restart completes and marks the ledger row returned (`returnedAt` / `returnedBootId` / `returnedReason`), so a later round — or a second boot of the same generation — never wakes them again. A round that is cancelled, withdrawn, failed or superseded by a new restart request returns the teams it paused immediately through AgentTeams' own resume route and marks them returned, so no team stays paused for ever; a join, a hot reload and the boot's own settlement of an inherited request release nothing. **Goal ownership — which goals this plugin disarmed or paused and gives back — is unchanged.** Since 1.2.10 the captains of teams this restart confirmed-paused are also boot wake candidates even without a checkpoint entry, a host goal or requester status; the team-return participant waits up to 30 s (polling every 500 ms) for each selected captain to come online, then resumes the team through AgentTeams' own entry points — a captain still offline at the bound is recorded as `captain-not-live`. When AgentTeams is installed, the captain's continuation prompt tells it the plugin restores the team itself: it only checks `agent_teams_status`, continues when running, waits and re-checks when still paused, does not call `agent_teams_resume` itself, and reports the team name and status truthfully if still not restored; the ordinary-session prompt is unchanged and `continuationText` still overrides.

**Workspace discovery knows both registry shapes (1.2.7).** When the recovery scan reads the registered workspaces it accepts the old v2 rows (`tables.workspaces[*].path`) and the 0.4.0-alpha v3 rows, where a workspace names an environment (`defaultEnvironmentId`) and the directory is the first `kind: "dir"` resource under `tables.environments[id].resources`; object maps and arrays are both read, and a row that cannot be understood is skipped without hiding the others. In the isolated 0.4.0-alpha.2 web run, the real v3 `workspace.json` written by the host was read back to that workspace's directory by the plugin's own reader.

## Where it writes

| Path | What |
|---|---|
| `~/.dsh/storages/dsh-autorestart/state.json` | Boot generation, phase, per-session restart state |
| `~/.dsh/storages/dsh-autorestart/backups/<stamp>/` | `config/` + `node_modules-link/` of one snapshot |
| `~/.dsh/storages/dsh-autorestart/last-cookie-clear.json` | How many credentials the last clear removed |
| `~/.dsh/storages/dsh-autorestart/access.json` | The loopback port and token the plugin listens on |
| `~/.dsh/storages/dsh-autorestart/last-sleep.json` | **The trace of the last shutdown intent**: a record submitted before the command (sent, result not confirmed yet), a final record with the outcome, or a stale record for an intent that was not restored after a boot. Phases, reasons and fields are listed under [What `last-sleep.json` records](#what-last-sleepjson-records) |
| `~/.dsh/storages/dsh-autorestart/last-restart-verdict.json` | The **most recent** restart verdict: whether it succeeded, how long it took, and whether the process changed (the `bootId` before and after) |
| `~/.dsh/storages/dsh-autorestart/restart-history.jsonl` | **The restart ledger**: one line per restart event, keeping at most 200 entries / 1 MB. Each line carries whether the process actually changed and which request it settles |
| `~/.dsh/storages/dsh-autorestart/desktop-window-state.json` | **The geometry of the desktop window**: position, size and maximized state (desktop client only) |
| `~/.dsh/storages/dsh-autorestart/last-apply.json` | **The conclusion of the last `continuum_apply`**: what it did, which plugins it replaced, which request it settles, and what it threw if anything. Written atomically (a temporary file and a rename), so a reader never sees half a record. Carries two generations — `bootId` (which process) and `pluginUid` (which instance of this plugin) |
| `~/.dsh/storages/dsh-autorestart/apply-history.jsonl` | **The apply ledger**: one line per `continuum_apply` call, appended. Capped at 200 lines / 512 KB — when it grows past the limit it is rewritten with its last lines, so it cannot eat the disk of a long-running host |
| `~/.dsh/storages/dsh-autorestart/last-recovery.json` | **The record of the last recovery**: which sessions were interrupted, which came back, which participants were called and which of them failed. Rewritten every time the recovery pass runs to the end (even when there was nothing to recover). If the process is killed before that write, the file still holds the previous record — compare its `bootId` and `generation` with the current boot before reading it as this boot's, and never mistake an old failure for a new one |

**Which of these may be deleted**: all three are runtime records, not state. `state.json` is the source of truth for the restart cycle — delete any of the three and the plugin simply recreates it (the next apply writes the conclusion again, the next boot writes the recovery again). What you lose is the history: `apply-history.jsonl` loses the record of the earlier calls, and the other two lose the conclusion of the last run. Nothing in the plugin decides on them — they exist to be READ by you.

**How to use the ledger**: to find any run that claimed success while the process never changed, look at `falseSuccess` on each line — `true` means exactly that. The three answers are kept apart: changed (`true`) / **not changed** (`false`) / **cannot tell** (`null`, e.g. still queued, or the host reported no pid). **"Cannot tell" is deliberately not "not changed"**: turning "don't know" into "didn't happen" would just manufacture a new false conclusion.

### What `last-sleep.json` records

`last-sleep.json` is the trace of the last shutdown intent — a witness, not a gate. Since 1.2.7 it is written in phases:

| Phase | When it is written | What it says |
|---|---|---|
| **`submitted`** — submitted, result not confirmed | Right after the strictly written clearance and before the shutdown command is started (best effort). | `reason: "shutdown-submitted"`, `at`, `armedAt`, `countdownSeconds`, `hostSession`, `command`, `args`, `confirmed: false`, `verdict: null`. It says the ticket has been spent and a command is about to be issued — never that it completed. If the process is killed now, the file stays at this phase: sent, result not confirmed. |
| **`final`** — the outcome | When the run's answer arrives (or when an unspent intent is cancelled or dry-run). | `reason`: `shutdown-completed` (exit code 0), `shutdown-unknown` (sent but result unknown: killed by a signal, still running, or not observable), `shutdown-failed` (clearly never started, or refused by the system), `dry-run`, or `cancelled`; plus `verdict` (`executed` / `unknown` / `refused` / `not-started` / `dry-run` / `cancelled`), `confirmed`, `exitCode`, `error`, `finishedAt`, `at`, the intent metadata (`armedAt`, `countdownSeconds`, `hostSession`), and `command` / `args` when a command was involved. `stillRunning: true` or `observed: false` is kept when the run reported it. |
| **`stale`** — not restored | When a recorded intent found at boot or reload is not honoured: another system boot, an unreadable identity, a legacy record, an unsupported version, a bad value. | `reason`: `expired-host-session` (a different boot, or the intent was not armed during this boot), `host-session-unknown` (no usable identity in the record or readable now), `legacy-version` (old record without a version), `unsupported-version`, or `bad-value`; plus the precise `cause` (`host-session-changed`, `missing-host-session`, `host-session-unknown`, `legacy-version`, `unsupported-version`, `bad-value`), `at`, `armedAt`, `countdownSeconds`, `hostSession`. It never says completed or cleared. |

- A file at `phase: "submitted"` (or a `final` record with `verdict: "unknown"`) does **not** mean the machine is still on: it means a command was sent and its result was not confirmed. In both cases the ticket is spent and nothing is sent again automatically.
- For an unspent intent (cancel or dry-run), a `final` record is written only after the clearance has been confirmed on disk; if that fails, the armed record stays and no cleared record is written.
- Older versions wrote a single record with only `at` / `reason` / `armedAt` / `countdownSeconds` (`shutdown-completed`, `shutdown-failed`, `dry-run`, `cancelled`). Those old files are history; whether an intent is restored is decided from `state.json`, never from this trace.

### The window of the desktop client — position, size and maximized state

The desktop client opens its main window at a hard-coded 1280x820 every time, and it never writes the size
you chose back. This plugin remembers it: **the position, the size and the maximized state come back the
next time the app starts.** There is nothing to configure — it is on by default, and no setting turns it
off or on.

**It runs in the Windows desktop client only.** Two things have to hold: the platform must be Windows, and
the host must be the one the desktop shell started — the signal is the IPC channel that shell gives the
Host it starts (`stdio: […, 'ipc']`). A hosted `dsh web` has no such channel: the desktop app's own CLI and
`dsh web` both start the Host in the same process, so there is no channel to give it and the answer is
false. The macOS and Linux desktop clients are not Windows to begin with. So a web instance, and a desktop
client that is not on Windows, neither register, nor write the helper, nor start it, and load exactly as
before. Nothing here is guessed from a port, an environment variable or a file name.

| | |
|---|---|
| **The file** | `desktop-window-state.json` in the plugin's state directory (`~/.dsh/storages/dsh-autorestart/` by default; a custom `stateFile` moves the whole directory with it) |
| **The format** | `{ "rect": { "x": 120, "y": 80, "width": 1600, "height": 1000 }, "maximized": false, "dpi": 96, "savedAt": "2026-12-09T02:58:10.732Z" }` |
| `rect` | the rectangle in screen pixels, or `null` when the window was only ever seen maximized |
| `maximized` | `true` when the window was maximized. It is restored **on its own**, even when there is no `rect` — a window you always keep maximized has no normal size to restore, and it still comes back maximized |
| `dpi` | the scale the rectangle was measured at (96 = 100 %) |
| `savedAt` | when the geometry was written (UTC) |
| **The helper** | `window-state-helper.ps1` in the same directory. It is written when it is missing, rewritten when it changes, and it goes away with the state directory |
| **How the window is watched** | one Windows PowerShell helper — Windows PowerShell 5.1 ships with Windows, so nothing is installed and nothing is compiled. It finds the window of the shell that started the Host (by its process id), applies the remembered geometry before the window is shown, and writes the geometry back whenever it changes |
| **When the helper leaves** | it watches the window of the host that started it, so it leaves when that host is gone (it is given the host's process id and asks on every round) — that is a normal end, exit code 0. When the window was missing 120 times in a row (the window is created a moment after the host starts, so a missing window is normal for a while) it gives up, and giving up exits with code 3, which the plugin reports as a warning carrying that code |

**It puts the window back as early as the module loads.** The Host imports this plugin's module at the start
of a boot — about 45 s before `apply` runs, because `apply` waits for services other plugins provide. So the
module restores the window once itself: a single-shot helper applies the remembered rectangle and the
maximized state, writes `window-state-restored.json` into the state directory, and exits. The long-lived
helper started later from `apply` sees that marker and only watches and saves; it does not apply the geometry
a second time (which would undo whatever you changed while the plugin was still loading). Two consequences
worth knowing: the one-shot restore runs **even when the plugin is disabled** in the config (the long-lived
helper still only starts from `apply`); and with a custom `stateFile` the one-shot restore still reads the
**default** state directory (it cannot know the config before `apply`), so the first seconds show the default
directory's geometry and the configured one follows when `apply` runs. Measured on a real Chromium window
with this helper: the window appears → rectangle applied in 770 ms → maximized in 1041 ms.

**The geometry of the old `dsh-window-state` plugin is taken over once.** That plugin kept the window in
the harness home (`~/.dsh/desktop-window-state.json`). On the first start of this plugin — when it has no
file of its own yet and the old one is there — the old file is read, written into the plugin's state
directory and then **renamed** to `desktop-window-state.json.migrated`. The old file is **not deleted**
(you may want it back); the rename is what keeps a second start from taking it over again. A file that
already carries the `.migrated` name is taken over from there — whichever step put it aside, the geometry
in it still comes over.

**Which file is the one that counts: the one in the plugin's state directory**
(`~/.dsh/storages/dsh-autorestart/desktop-window-state.json`). From then on this plugin writes and reads
only that file; the old one in the harness home is a leftover backup and is never read again. A maximized
window travels over as well: the old file may hold `rect: null` with `maximized: true`, and that state
still restores the maximized window on the next launch.

**When it cannot work, it says so and steps aside.** No state directory, no PowerShell, a helper that
cannot be written or started — each of those is reported in the log, and the plugin loads exactly as
before. A window that is not there yet is not an error either: the helper keeps looking until it shows
up.

**Measured on the real desktop client** (the window was watched by the helper, the readings are the
window's own bounds before and after):

| | Reading |
|---|---|
| The window before | `BOUNDS=300,200,900,650 ZOOMED=0 OWNER_PID=13400` |
| The remembered geometry (seeded `700x500` at `100,100`) | `{"rect":{"x":100,"y":100,"width":700,"height":608},"maximized":false,"dpi":96,"savedAt":"2026-12-09T03:07:30.8977930Z"}` |
| The window after | `BOUNDS=100,100,700,608 ZOOMED=0 OWNER_PID=13400` — the window really moved and was really sized (the height is the shell's own minimum of 600 plus the frame) |
| A small window (640 px wide, below the 900 px the image-name fallback needs) | found through the process id of the shell: `{"rect":{"x":50,"y":50,"width":640,"height":608},"maximized":true,"dpi":96,"savedAt":"2026-12-09T03:12:36.8040920Z"}` |
| The remembered maximized state | `ZOOMED=0` → `ZOOMED=1` — the window came back maximized |

The `OWNER_PID` is the pid of the Electron shell that owns the window, and it is the same pid the
plugin hands to the helper as `-ParentPid`: the Host runs as a child of that shell.

## About that backup

It holds the **configuration files** (`package.json`, `cordis.patch.yml`, `pnpm-lock.yaml`) and the **plugins that are copied with their files** — the ones you wrote yourself and the online ones you changed on this machine. The **online third-party plugins installed as they came are not in it**: the manifest only records their name and version, and they can be reinstalled from `package.json` + `pnpm-lock.yaml`. So it is good for "what did this look like before" and "put this one plugin version back", not a one-click reinstall.

### How big is a backup, and where does the size come from?

**Almost all of it is the plugins that are copied with their files.** The online third-party plugins only
contribute a name and a version to the manifest, so they cost nothing on disk.

Measured on this machine (2026-11-11, desktop client; read from the manifest and the disk):

> **Where these numbers come from.** The readings in this subsection were measured in the **0.9.6 session of
> 2026-11-11** — they are **not** from this release. Their raw output was **never filed** under
> [`docs/measurements/`](docs/measurements/), so it **cannot be back-filled**: that run did not happen in this
> round and its output is not in this repository. They are kept here to record the judgement made back then —
> **they are not readings this release re-verified.**
>
> The readings of the other older rounds in these files (0.9.6 / 0.9.7 / 0.9.9 / 0.9.14 / 1.0.1) are the same:
> none of them has a record in `docs/measurements/`.

| Backup | Size | Files | `links` | `localized` | `thirdParty` |
|---|---|---|---|---|---|
| `2026-11-11T06-36-48-336Z` | **132.1 MB** | **820** | 7 | 0 | 145 (name + version only) |
| `2026-11-11T04-13-04-262Z` | 129.2 MB | 820 | 7 | 0 | 145 (name + version only) |

`linkBytes` is **138,395,369** — essentially every byte of the copy. The two backups have the **same structure**;
only the byte count moved.

Where those 138 MB sit — the seven copied plugins:

| Plugin | Size |
|---|---|
| `dsh-codekg` | **118.7 MB** |
| `dsh-goal-guard` | 6.1 MB |
| `dsh-autorestart` | 5.1 MB |
| `dsh-secret-vault` | 1.2 MB |
| `dsh-github-guard` | 0.4 MB |
| `dsh-security-scan` | 0.3 MB |
| `dsh-web-fetch-fallback` | 0.1 MB |

**The copy carries SOURCE only (0.9.14).** What a backup is for is putting back a plugin whose *source* was
edited into a broken state — that is the only damage it has to undo. A dependency tree comes back with
`pnpm install`, a plugin's own `data/` is rebuilt the next time it runs, and `.git` comes back from the
remote, so none of them belongs in every pre-restart copy.

| Left out | Why | Measured here |
|---|---|---|
| `node_modules` | reinstallable from `package.json` / `pnpm-lock.yaml` | 585.6 MB / 35,406 files (`dsh-agent-teams`) |
| `data/` | the plugin writes it at runtime and rebuilds it | 615.8 MB / 11,666 files (`dsh-codekg` graphs) |
| `.git` | rebuildable (clone/fetch) | 56.8 MB / 2,955 files (12 plugins) |
| `.tmp*` work directories | scratch space by construction | 7.3 MB / 358 files |

**Measured on this machine (0.9.14): one full copy went from 1,151 MB to 58 MB.** The price is stated so it is
a choice rather than a surprise: restoring a linked plugin needs one `pnpm install` before it runs again, and a
plugin that keeps state in `data/` starts that state from empty. The plugin's own code, its manifest and the
profile configuration come back complete either way.

> **Where this number comes from.** The **1,151 MB → 58 MB** figure above, and the sizes in the "Left out" table
> above it, were measured in the **0.9.14 round of 2026-11-23** — they are **not** from this release. Their raw
> output was **never filed** under [`docs/measurements/`](docs/measurements/), so it **cannot be back-filled**:
> that run did not happen in this round and its output is not in this repository. The figure is kept here to record
> the judgement made back then — **it is not a reading this release re-verified.**

**The comparison that decides "did anything change?" uses the same list.** The two used to disagree — "nothing
changed" was decided on a smaller tree than the one the copy then walked — which is how a restart could skip the
copy and then still pay for it on the next one.

**The manifest records what was skipped** (`skipped: [{ plugin, name, files, bytes }]`), so every exclusion is
visible rather than implied.

## Platforms

| Platform | Status |
|---|---|
| Windows desktop client (`restartMode: app`) | Verified on the real machine |
| Hosted `dsh web` on WSL with systemd (`restartMode: command`) | Verified on a real instance |
| Hosted `dsh web` on Windows | Plugin activation, page entry and read-only plugin routes verified on isolated web instances (0.4.0-alpha.2 and 0.3.0-rc.5); restart/shutdown were not exercised there |
| WSL without systemd, native Linux | Not verified |

macOS, a remote SSH session without a graphical session and containers are **out of scope** — not
tested, and not supported. The per-capability matrix is in
[docs/platform-matrix.md](docs/platform-matrix.md).

### The floating overlay in hosted `dsh web` — read this before expecting it

The restart / sleep / plugin-failure surfaces are drawn in the **client** slot `shell.overlay` —
"a frame-wide floating layer, above every column and outside their scroll containers". Both facts
below were checked against the shipped packages and a live client, not assumed:

* The slot is declared by the shared workspace UI package
  (`dsh-client-ui-workspace/lib/types/client/contract/slots.d.ts`), which is what the hosted web UI
  mounts — so the slot itself is **not** desktop-only.
* On the desktop client all three of our entries are registered and `active: true`:
  `autorestart-plugin-failure` (order 9), `autorestart-restart-overlay` (order 55),
  `autorestart-sleep-overlay` (order 60). Verified through the live client Slot inspection.

**On hosted web the restart has fewer phases, and one of them does not exist at all.** Measured on
a real instance (0.9.5, `restartMode: command`), sampling `/health?state=1` every 300 ms across a
full restart — 121 frames:

```
waiting      17 frames (~4 s)
DOWN         1 frame          old process gone
restarting    1 frame
DOWN         4 frames         process swap
back          1 frame
DOWN         3 frames
```

**There is no `snapshotting` frame.** On the desktop the backup happens in the old process before it
quits, and that is what the overlay reports. Hosted web does it the other way round: the old process
only goes `waiting → restarting`, and the backup is written by the **new** process at boot, surfaced
as `firstInstallBackup`. So the "backing up, plugins included" sentence has **no phase to attach
to** on the web — it is not hidden, it does not happen there.

The backup itself is still real and still includes plugins on web — verified on the same run:

```
manifest.json  stamp: 2026-11-09T09-41-41-335Z  atLocal: 2026-11-09T17:41:41+08:00
               includePlugins: true   profileDir: /home/fg/.dsh/profiles/web
```

**Treat the restart overlay as a desktop-client feature** and do not plan around seeing it in a
browser. This is a property of "the page is not the host", not a defect fixable from the plugin
side. The restart stays fully visible in the HTTP surface on both platforms —
`GET /__dsh_autorestart/health?state=1` reports the live `restartPhase` and the finished
`firstInstallBackup` — so a scripted check observes what a browser tab cannot.

## Install

From npm:

```
dsh plugin install dsh-autorestart
```

From source:

```
git clone https://github.com/Eason-22/dsh-autorestart.git
cd dsh-autorestart
dsh plugin --profile desktop add /absolute/path/to/dsh-autorestart
```

Inside DSH the equivalent is the `plugin_manager` tool:

```
plugin_manager install_bundle  target = <absolute path to the package>
```

The plugin needs no configuration to work: the defaults queue restarts, take a snapshot before each
one, and clear the stale cookies.

## Uninstall

Remove the `dsh-autorestart` row from your profile's bundle list — in the Plugin Manager of the UI,
or with the `dsh plugin` CLI:

```
dsh plugin remove dsh-autorestart
```

The snapshots under `~/.dsh/storages/dsh-autorestart/backups/` are yours; they are not deleted for you.

## Tests

The plugin ships its own test suite in `plugins/dsh-autorestart/test/`. There is no `node` on `PATH` in the
desktop environment, so the repository ships a script that runs the suite with the bundled Node:

```
pwsh -NoProfile -File plugins/dsh-autorestart/scripts/run-tests.ps1
```

On Windows PowerShell the same thing is:

```
powershell -NoProfile -ExecutionPolicy Bypass -File plugins/dsh-autorestart/scripts/run-tests.ps1
```

**Do not hand a directory to `node --test`.** Node 24 and newer treat the positional arguments of `--test` as
glob patterns, so `node --test plugins/dsh-autorestart/test` fails with `MODULE_NOT_FOUND`. The script passes
the glob `plugins/dsh-autorestart/test/*.test.mjs` instead.

The suite was last run on 2026-12-09 with the bundled Node: `tests 1682 / pass 1682 / fail 0` — this round
adds `test/window-state.test.mjs`, and its raw output is **not filed** in `docs/measurements/`, so this
paragraph is where that reading comes from.
The round before it (2026-12-07) read `tests 1612 / pass 1612 / fail 0`, written down in
[`docs/measurements/2026-12-07-web-verify-did-history.md`](docs/measurements/2026-12-07-web-verify-did-history.md)
(the 1.2.0 closing round read `tests 1576 / pass 1576 / fail 0`, filed in
[`docs/measurements/2026-12-07-repo-write-guard.md`](docs/measurements/2026-12-07-repo-write-guard.md)).
An earlier round of the same day read `tests 1573 / pass 1558 / fail 15` — those 15 were red in the
baseline as well (that gate read the real marketplace log on this machine) and were fixed inside
this release; that round is filed in
[`docs/measurements/2026-12-07-continuum-apply.md`](docs/measurements/2026-12-07-continuum-apply.md),
which also carries the **217 label judgments** that measure how a plugin is recognized (0 local
plugins recognized before the fix, 5 after it — section 10 of that record).

## Measured readings

Every number this plugin claims is written down, one file per measurement, in `docs/measurements/`:

| Record | What it covers |
|---|---|
| [`docs/measurements/2026-12-07-continuum-apply.md`](docs/measurements/2026-12-07-continuum-apply.md) | `continuum_apply` on the Windows desktop app and on hosted `dsh web` (WSL): the routing, the "nothing changed, so do not refresh" decision, the session coming back after a refresh, the running turn not being interrupted; and how a plugin is recognized — 217 label judgments, 0 local plugins recognized before the fix and 5 after it |
| [`docs/measurements/2026-12-07-repo-write-guard.md`](docs/measurements/2026-12-07-repo-write-guard.md) | The two closing changes of 1.2.0: the tests no longer write a wrapper script into the repository, this machine's path is no longer tracked and no longer packed into the tarball, and the guard turning red and then green — `tests 1576 / pass 1576 / fail 0` |
| [`docs/measurements/2026-12-07-web-verify-did-history.md`](docs/measurements/2026-12-07-web-verify-did-history.md) | Hosted `dsh web` (WSL), four scenario classes on the last four changes: the new `did` key in the answer, the old tool name being gone, an unknown gear being reported honestly instead of faked, and **a real restart of the instance** — `pid 3383 → 11357`, `bootId beca5fd2 → a93f954b`, two history lines sharing one request key with `processChanged=true`, and the page usable again afterwards; that round's suite reading `tests 1612 / pass 1612 / fail 0` |

**Exception — the older rounds.** The readings of 0.9.6 / 0.9.7 / 0.9.9 / 0.9.14 / 1.0.1 are **not** in that
directory: their raw output was never filed and cannot be back-filled, because those runs did not happen in this
round. Each of them is marked where it appears — the rule is written down in
[`docs/measurements/README.md`](docs/measurements/README.md).

The template for a new record is [`docs/measurements/README.md`](docs/measurements/README.md) — it lists the
nine fields every record has to fill in: date, version, environment, what was measured, how it was run, the
raw readings, the verdict, the evidence files, and the limits of what was covered.

A reading that only exists in a chat transcript is marked as **not archived** in the record itself; it is
never presented as if it were in the repository.

## License

MIT

## Recently added (within 1.2.11)

- **Team-pause return counts only this round.** `confirmedForRound` (used by `confirmedPausedTeamCaptains` and `pausedByThisRestart`) accepts only confirmed pauses whose `confirmed.generation` equals the current round and that carry no `returnedAt`; previous generations, unconfirmed attempts, user-paused teams and returned rows are out. `markPausedTeamsReturned` writes `returnedAt` / `returnedBootId` / `returnedReason` onto this round's matching rows atomically and idempotently; a new confirmation never inherits an old return stamp. Goal-side ownership (`ourPauseIntents` / `pauseIntentInScope` / `ownTeamPauseOf`, goal disarm / re-arm) is unchanged.
- **Boot settles this round's ledger once.** `recoverAfterRestart` pins this round's generation at start (`runtime.bootRoundGeneration`); wake, the return participant's paused-team callback and settlement all read the pin. After announcing, only rows of teams the AgentTeams participant actually attempted (its detail's `resumedTeams` + `failedTeams`) are settled as `boot-returned`; rows it never attempted stay open; when the detail is missing nothing is marked returned. Attempted-but-failed rows are settled too (the F4 trade-off: not woken automatically again, a manual resume is needed). The recovery-error path does not settle. With `resumeOnBoot=false` the boot announces first (the built-in AgentTeams participant still returns this round's teams), then `.finally()` settles the attempted rows as `recovery-disabled` and clears the pin; if the whole announcement fails, the fallback settles the whole pinned round. A hot reload never settles. A second boot of the same generation wakes no captain and sends no resume POST.
- **Cancelled / withdrawn / failed / superseded rounds return this round's teams immediately.** `releaseAbandonedCycleTeams` resumes each team this round confirmed-paused (not yet returned) through AgentTeams' own `/plugins/dsh-agent-teams/resume` route (30 s per team), only warns on a single-team failure, and marks the attempted rows returned (`cycle-abandoned: …`). It is wired into `dropRestartRequest`, `finishRestartFailed`, the cancel tool (`mine` / `all`), the HTTP cancel route and every `start` entry via `requestRestartSuperseding`; `join` and the boot's settlement of an inherited request release nothing; cancel tools / routes do not await it.
- **1.2.10 real-host result and why 1.2.11 exists.** The 1.2.10 restart on 2026-12-30 20:43 passed its main chain (this round's paused `silkroad-ui-skill-plana` returned over HTTP, `resumed=1`, `failedTeams=[]`, team record `running` rev 4 epoch 2, members working) but woke the captain of the old-ledger gen-1291 `mini-hr-realtime-sync` (recorded as `settled`, no pending work) one unnecessary extra round (no data changed) because the team-side reader still allowed the g-1 window. The user decided: this round's paused teams are returned once by this round, no history window; cancelled / withdrawn rounds return them immediately.
- **Verified this round (automated; real-host re-test passed on 2026-12-31 00:13).** T1's ledger three-suite is 85/85 on the current tree (t11 added 4 concurrency cases: `test/pause-ledger-cycle-scope.test.mjs` now has 24 cases). T1's own reading at the time was 81/81 on the earlier 20-case version, and its three deliberate-break readings — g-1 window 13/7 red, no `returnedAt` filter 11/9 red, inherited `returned*` 17/3 red — were measured on that 20-case version before t11 added cases (not re-run on the 24-case version). T2: updated wake + return-flow + new `team-captain-round-lifecycle` (30 cases at T2's time; t15 added 4 lifecycle cases, now 17 cases and the three files measure 34/34 on the current tree); T2's deliberate-break readings (no boot settlement 22/8 red, no abandoned-return hook 24/6 red, no generation pin 12/1 red) were measured on that 30-case version before t15 added cases. T2's reported final targeted run 113/113 is reproduced on the current tree on the four files `test/pause-ledger.test.mjs test/pause-ledger-cycle-scope.test.mjs test/recovery-ownership.test.mjs test/requester-trace.test.mjs` (113/113, exit 0; T2 run root `20261230T140413Z-cb493d9c`). Current-tree runs through the shared sandbox launcher (T3 documentation repair rounds t13/t17): `node --test test/host-compat.test.mjs test/dual-host-compat.test.mjs test/continuation-teams-hint.test.mjs test/team-captain-return-flow.test.mjs test/team-captain-wake.test.mjs` → `tests 61 / pass 61 / fail 0`, exit 0; plus `readme-parity`, `pause-ledger`, `pause-ledger-cycle-scope`, `recovery-ownership`, `team-captain-round-lifecycle` → `tests 108 / pass 108 / fail 0`, exit 0; full suite `node --test "test/*.test.mjs"` → `tests 2377 / pass 2377 / fail 0 / cancelled 0 / skipped 0 / todo 0`, exit 0; `readme-parity` + `host-compat` → `tests 29 / pass 29 / fail 0`, exit 0. **1.2.11 real-host re-test (2026-12-31 00:13, host 1.2.11, gen 1292→1293, app mode) passed:** before the restart, at 00:09:04 the ledger recorded confirmed paused for silkroad-v024-bing-copy (gen 1293, captain fe4c132a); after boot, pausedTeamsConsidered contained only this round's team, returned once via HTTP (resumed=1, failedTeams=[], confirmedBy team-file); bootWake.pausedTeamCaptainsAdded held only fe4c132a; the old-ledger mini-HR captain e612fcfd was not woken (last activity still 2026-12-30 20:44:26); this round's row was marked returnedAt/returnedBootId/returnedReason=boot-returned at 00:14:10 while old rows stayed untouched; the team record returned to running rev 4 epoch 2 with implementer-4, reviewer-1 and reviewer-2 working. Details: [the 1.2.11 release note](docs/releases/v1.2.11.md) and [the 2026-12-30 measurement / implementation record](docs/measurements/2026-12-30-team-pause-round-scope.md).

## Recently added (within 1.2.10)

- **Captains of teams paused by this restart are woken.** `confirmedPausedTeamCaptains` reads only confirmed, in-scope pauses from the ledger; `withPausedTeamCandidates` adds those captains as boot recovery candidates even when their checkpoint entry is gone and they have no host goal or requester slot. Existing goals do not veto them; handed-off / over-limit / child sessions stay out. `bootRecoveryPlan` merges them, `recoverAfterRestart` injects and keeps them across batches, and `bootWake` records them.
- **Team return waits, bounded, for the captain.** Defaults `CAPTAIN_WAIT_MS=30000` / `CAPTAIN_POLL_MS=500` (injectable for tests); only `selection.chosen` teams are waited for, waits run concurrently and resumes stay serial through `resumeOne` exactly once; a timeout records `captain-not-live` with `waitedMs` / `checks` in the detail.
- **Captain's continuation hint now defers to the plugin.** With AgentTeams installed the captain is told the plugin resumes the team after it comes online, so it should not call `agent_teams_resume` itself: check `agent_teams_status`, continue if running, wait and re-check if still paused, report truthfully if still paused; user-paused / halted teams stay untouched. Ordinary sessions keep the old prompt.
- **Verified this round (automated only).** `node --test test/host-compat.test.mjs test/dual-host-compat.test.mjs test/continuation-teams-hint.test.mjs test/team-captain-wake.test.mjs test/team-return-retry.test.mjs` via the shared sandbox launcher → `tests 59 / pass 59 / fail 0`, exit 0; eight related team/recovery suites → `tests 120 / pass 120 / fail 0`, exit 0. New end-to-end test `test/team-captain-return-flow.test.mjs`: one boot from the confirmed pause ledger through the real plugin recovery, both goal-less / entry-less / non-requester captains woken, the built-in AgentTeams participant waiting until both come online and resuming each team exactly once over the authenticated HTTP door. Final full-suite run on the merged tree via the shared sandbox launcher (Windows PowerShell 5.1; this machine has no `pwsh`) → `tests 2336 / pass 2336 / fail 0 / cancelled 0 / skipped 0`, exit 0. At release no real-host restart had been run in this round; **follow-up real-host result:** the 1.2.10 restart on 2026-12-30 20:43 verified the main chain (this round's paused `silkroad-ui-skill-plana` returned over HTTP, `resumed=1`, `failedTeams=[]`, team record `running` rev 4 epoch 2, members working) but exposed old-ledger cross-round waking (the old gen-1291 `mini-hr-realtime-sync` captain was woken one unnecessary extra round, no data changed), fixed in 1.2.11; 1.2.11 real-host re-verification passed on 2026-12-31 00:13 (only this round's silkroad-v024-bing-copy returned; old captains not woken; ledger marked returned; team running with members working). Details and deliberate-break readings: [the 1.2.10 release note](docs/releases/v1.2.10.md) and [the 2026-12-30 measurement record](docs/measurements/2026-12-30-team-pause-round-scope.md).

## Recently added (within 1.2.9)

- **One approved restart is issued at most once.** `last-exit-intent.json` marks the dying boot's expected exit; `last-restart-request.json` moves to `issued` and stays terminal. Re-entering through a hot-reload re-mount, the recovery-error fallback, new-boot settling or another tick is a no-op; a surviving old process or a timed-out probe ends the request as `failed` with no second command.
- **Expected exit versus real crash.** An `issued`, unexpired credential matching the full boot id (`runtime.bootId@profileBinding`), pid and profile binding spares the automatic rollback once and is consumed; no/prepared/void/expired/wrong-identity/wrong-profile still rolls back. `detectPreviousCrash` and the rescue server's reading are unchanged.
- **No false success.** Boot self-verification uses only the pending verdict captured when the boot began, and requires a known, different process id plus all four checks passing. Same-process or unknown previous id (including old records without `previousBootId`) is `failed`, not certified and not `succeeded` — a conservative false negative for old records.
- **Supervisor: ack before kill, refusal falls back, old supervisor fails safely, one host only.** A current supervisor that refuses (cannot bind/write the credential) does not kill the host; the plugin voids the credential and falls back to the restart command, ending `failed` if that fails. Details are in `supervisor/last-restart-report.json` and `last-restart-request.json` → `supervisorExitIntent`. On a normal restart the supervisor replies first, the plugin synchronously persists `issued` and sends `restart-ack`, and only then does the supervisor send SIGTERM; a missing ack has a bounded 2-second fallback (an old plugin or a requester dying before ack may leave the request `executing`, but the on-disk exit credential prevents a repeat on the next boot). An old supervisor still running when the plugin loads is not killed: the restart request ends directly as `failed` with `restartSupervisorRequired` and a readable hint to restart the supervisor (reinstall it, sign out and sign back in, or restart the supervisor process); the host is not restarted and there is no fallback to a command that would kill it. The installed script copy is refreshed automatically at plugin load for the next supervisor start. After the supervised host exits, a supervisor that finds it already healthy only observes (about one loopback probe per second) and does not spawn another host. `stop`/uninstall only records a stop request and never closes the supervised host app.
- **Helper credential on a slow boot.** Unconfirmed credential expires 60 s after issue; after a successful `taskkill` the helper records `killConfirmedAt` and extends expiry to 10 minutes, so a slow new boot is still an expected exit while an unconfirmed later crash still rolls back.
- **Backup, rollback and supervisor cleanup never delete through a junction.** When cleanup removes incomplete/failed backup staging, expired staging backups, pruned backups, rollback trees, a failed supervisor install's rollback or the supervisor uninstall tree, a symbolic link or junction is removed only as the link itself — never followed into its target, whose files are neither deleted nor chmod'ed; cleanup failures are reported rather than silently swallowed, and normal install/reinstall/uninstall paths keep working. The same protection covers the host's Electron runtime where plain recursive removal follows junctions.
- **Terminal states are reported truthfully without a live request.** When no restart intent remains in memory but a request record is still on disk, `restartRequest.state` keeps `issued` / `failed` / `succeeded` / `cancelled` (never `none`), `pending:false`, with `reason`/`by`/`at`/`requestedAt` preserved and a note that matches (issued will not be sent again; failed points to its reason). `queued`/`deferred` stay pending; no record or unknown legacy result stays `none`. The tool schema is unchanged.
- **Compared against the issue #12 environment, with limits stated.** On an isolated Windows hosted web instance (plain dsh CLI 0.2.2-rc.2, `isDesktopApp=false`, command mode, old 1.2.6 port 5714 / new 1.2.9 port 5715, real model-initiated): old 1.2.6 had 4 approved restarts = 4 commands = 4 replacements, each succeeded/ok/no rollback/requester resumed, so the issue's 6-times-same-request loop was **not reproduced** in that environment; new 1.2.9 replaced the process once (ok/processChanged:true/falseSuccess:false/request succeeded/no rollback/requester resumed). FZ-12 A1 (issued → hot-reload re-mount re-executes), the recovery-error fallback and new-boot aggregation were **not triggered on a real host** (the isolated reload replaced no plugin) and are covered by automated tests only. A deterministic timeline replay (old 1.2.6 `0cd93b1` vs new 1.2.9, real node boot processes, kill-self.cmd by pid, key g17@1797673099322) sent the same request to the OS twice on old code vs once on new; old code rolled back its own arranged exit and re-executed after a `keep` settle and reported same-boot `ok + falseSuccess:true + processChanged:false`; new code had expected-exit/no rollback, `already-executed`, did not settle its own pending record, and still rolled back on a real-crash control. That replay is deterministic/partial injection, only 3 boots, did not reproduce 6 pending/4 rollbacks, and is not the original real host.
- **Verified in this round:** `node --test "test/*.test.mjs"` in the shared sandbox → `tests 2310 / pass 2310 / fail 0 / cancelled 0 / skipped 0`, exit 0. Real-machine runs covered isolated environments and a real production desktop restart: WSL hosted web on dsh 0.2.2-rc.2 (model-initiated normal restart, fake failure, startup-window crash rollback, settings/UI); Windows hosted web 1.2.9 (real model-initiated normal restart; old 1.2.6 comparison above); the Windows isolated desktop client on 1.2.9 in command mode (normal restart, fake failure, real crash rollback, settings/UI); and a real production desktop app-mode restart on the merged 1.2.9 (pid 9344→11736, bootId `c61dd1ee…`→`ea5d608c…`, generation 1287→1288, verdict `ok`/`mode:"app"`/`processChanged:true`/`falseSuccess:false`, all four checks passing, request `succeeded`, no automatic rollback, conversation resumed automatically). Limits: WSL without systemd and native Linux are untested; no real full-machine shutdown was executed; FZ-12 A1/recovery-error fallback/new-boot aggregation were not triggered on a real host (automated coverage only); the expanded backup list/history and in-desktop conversation cards were not captured; Web waiting/failure cards have only node-text evidence; the production window was not screenshotted. Isolation runs left production host processes/profile/state untouched; the production app-mode restart ran on the real desktop host and completed as above. Details and limits: [the measurement record](docs/measurements/1.2.9-restart-loop-fix.md).

## Recently added (within 1.2.8)

- **The version gate has a lower bound only.** `engines.dsh` is now `>=0.2.2-rc.2`; the old upper bound and enumerated alpha versions are gone. DSH includes prereleases in matching, so current 0.3 hosts, 0.4.0-rc.1, later beta/rc builds, 0.4.0 final and newer 0.5/1.0 releases are all admitted; only hosts older than 0.2.2-rc.2 are refused. [Host compatibility](#host-compatibility-lower-bound-only-from-03-through-040-rc1-and-newer) has the details.
- **0.4.0-rc.1 is verified instead of blocked by a static gate.** An isolated real hosted web instance on 0.4.0-rc.1 loaded 1.2.8, activated the plugin, served health and sleep routes with 200, loaded the config schema, showed the countdown-shutdown button in the real page, ticked its timers and read the host's real v3 workspace registry back to its directory. A host upgrade can still contain real API changes; those are fixed when found rather than guessed at from a version number.

## Recently added (within 1.2.7)

- **The countdown shutdown is a one-shot ticket.** The intent is cleared and strictly written to disk (read back and compared) before the command goes out; if that write fails nothing is started and the intent is kept. Once a command has started, the ticket is spent for good — exit code 0, killed by a signal, still running, or no observable result never cause another automatic shutdown or a fallback attempt. An unknown result says the command was sent and the outcome is unknown; only a command that never started or was refused by the system is reported as a failure.
- **The intent is valid only within the same system boot.** A normal DSH restart or reload in the same boot restores an unspent intent and keeps waiting; a full reboot or power cycle, a changed boot identity, or an unreadable identity clears it and records why. Legacy armed records without a version marker are never restored automatically, and bad values are discarded.
- **Records say which stage they are at.** `last-sleep.json` is written as a `submitted` stage record before the command (result not confirmed) and completed to `final` afterwards; records that are not restored are written as `stale`. [The shutdown section](#countdown-shutdown-a-one-shot-intent-valid-only-in-the-same-system-boot) has the details.
- **One 1.2.7 runs on current 0.3 and 0.4.0-alpha.1 / 0.4.0-alpha.2.** The timer service key moved on the 0.4.0-alpha line, so the plugin injects no timer key: it uses the host's timer functions when offered and owns its timers otherwise. Workspace recovery reads both v2 rows and the 0.4.0-alpha v3 environment-based rows. In 1.2.7 `engines.dsh` read `>=0.2.2-rc.2 <0.4.0-0 || >=0.4.0-alpha.1 <=0.4.0-alpha.2`; 1.2.8 removes that upper bound and leaves only `>=0.2.2-rc.2`. [Host compatibility details for 1.2.7](#127-host-compatibility-details-still-true-in-128) remain true in 1.2.8.
- **Real isolated web runs and their limits.** Isolated hosted `dsh web` instances on 0.4.0-alpha.2 and 0.3.0-rc.5 both activated 1.2.7, showed the sidebar sleep button and welcome card, and answered the read-only health/sleep routes with 200 (health: `configSchema:true` with `schemastery:"npm-fallback"` on alpha.2 and `"asar-fallback"` on 0.3.0-rc.5); alpha.2's real v3 workspace registry was read back to its workspace directory. Real runs were web-only and read-only: no desktop upgrade to alpha.2 was tested, alpha.1 has automated coverage only, and the settings section could not be opened behind the sign-in dialog. Separately, the real-machine shutdown-then-reboot round on the Windows desktop host 0.3.0-rc.5 is recorded under Countdown shutdown above. Automated: host compatibility + schema-resolution 36 passed; sleep executor + sleep 99 passed; full suite `tests 2197 / pass 2197 / fail 0`.
- **Config schema works on the alpha.2 npm layout.** The resolver finds `@deepseek-ai/schemastery` beside the host package under `node_modules/@deepseek-ai/dsh/` through that package's own `exports` / `main`, while keeping the bare-import and desktop `app.asar` / `app.asar.unpacked` paths; neither host logs "Config schema is unavailable".
- **Verification:** host compatibility ran on isolated hosted web instances. Shutdown was checked with automated tests and fault injection before release, and then with one real shutdown-then-reboot round on the Windows desktop host 0.3.0-rc.5 after the committed 1.2.7 was loaded (one shutdown at 23:48 on 2026-12-26, boot at 07:15 on 2026-12-27, state `sleep:null`, no second shutdown).

## Recently added (within 1.2.6)

- **Whoever stopped it gives it back.** After a restart the plugin gives back only what the restart itself took away: a goal it disarmed for the restart whose quiet came from the plugin's own team pause, and a team it paused itself. Something the user paused or stopped by hand stays exactly as the user left it.
- **Workspaces the plugin remembers.** The list of workspaces that ever held a team is kept in `team-workspaces.json`, and the workspaces registered by the desktop client are read too — so a WSL (UNC) project is scanned even when no live conversation points at it.
- **Every candidate leaves a trace.** `last-recovery.json` now carries a `results[]` list with one line per candidate (`already-live`, `prompt-continuation`, `resume-disarmed-goal`, `not-attempted`, `threw`, …), kept even when the conversation's own record is rebuilt by the next turn, and still written when the pass fails half-way. Each line carries the time of its action, not the time of the announcement.
Boundary for records written before this build (no snapshot): time is the only link, and the bound is the same 15 minutes for every such record — confirmed by the host or not. A wider window for confirmed records was tried and withdrawn: it let a user pause of the same goal 20–55 minutes after our attempt be claimed as ours and resumed (the user's pause revoked). Safety first: a goal that went quiet later than that — or with no timestamp at all — is the user's and is not given back, even if that means a very old record is never claimed. Within the fifteen minutes a user pause that happened right after our attempt cannot be told apart from our own flip; records with a snapshot are not bounded by time and use the revision check instead.
- **A snapshot taken at boot counts only in that boot.** The record of which sessions a restart asked to wake is stamped with the identity of the boot that took it: within the same boot it still protects the requester after the request is settled, and a later boot no longer inherits it — a settled or cancelled request does not keep a conversation's entry alive for an hour. A session that the host refused three times in a row as "not found" is dropped from the queue; a successful recovery resets that count, so it is three consecutive refusals, not three in a lifetime. The recovery's count of these sessions is computed in one place: the plan's candidates, the live requesters, and the boot's own snapshot only. A continuation message that went out while the goal lookup failed (`goal-lookup-failed`) now counts as a recovered session too.
- **A new boot's idle gate waits for the boot recovery.** The poller is not re-armed at activation of a new process: a persisted restart request of the earlier boot is carried by the boot recovery pass, which settles it at its end (a request queued, never executed and still fresh is kept and polling is re-armed by that pass; anything else is dropped with a record). While the pass is running — from its very first moment, while the plan is still being computed and before the recorded phase even says `recovering` — a tick, whatever armed it, does not disarm goals or pause teams: without that line the poller of the new process disarmed the captain's goal and paused the same team again eleven seconds after boot, on top of the recovery that was resuming it. Only after the pass has settled does the idle gate decide again. A hot reload (not a new boot) still re-arms polling at activation.
- **Resuming a team waits up to 30 s, and a timeout is verified from what the host wrote — not from timestamps.** The host's own resume route can take longer than the 5 s default of authenticated POSTs, so the recovery call asks for its own 30 s budget. After a call is aborted on the wire it is never re-sent: the participant reads `team.json` for up to 30 s and counts the team as resumed only when the file proves this call landed — `runtimeControl.status: running`, the `revision` strictly greater than the revision read before the attempt, and a non-empty `resume.requestId` different from the one before the attempt. Those are the fields the host itself changes when a resume starts (`resuming`, revision +1, a new requestId) and finishes (`running`, revision +1 again, the same new requestId — it keeps that record's `createdAt`, and a team already running is answered without writing anything). Neither `updatedAt` nor `createdAt` is ever proof: any runtime-control write refreshes the timestamps. An in-flight `resuming` record is waited through; only `running` with the new revision and the new requestId confirms. Still unconfirmed after the 30 s wait ⇒ reported as failed. (On the real host both teams were running and their tasks moving while the record said failed.)
- **A confirmed pause of this round is not turned back into `pausing`.** The ledger keeps the top-level status `paused` and the time of the confirmation; a later poll's `pausing` stamp for the same round is a no-op. A new round (a new generation) may start as `pausing` again, and an attempt that did not land still never erases the last confirmed pause.
- **A goal paused by our own pause is resumed.** When the adoption gives back a goal whose quiet came from the plugin's own team pause, the recovery pass no longer mistakes it for "the user stopped it": it resumes the paused goal through the host and reports it as a resumed action (`resume-paused-by-us-goal`). A goal the user paused is never resumed. The adoption's verdict is carried as evidence (which team of ours, when, which goal), and right before resuming, the recovery pass asks the pause ledger again whether that team is still one of our pause intents for this boot: a claim left over from an earlier boot — ledger gone or out of scope — is refused, the goal stays quiet, the pending flag is cleared and the reason is recorded (`pause-claim-expired`).
- **Recovery history is bounded.** The recovery ledger keeps at most 200 records and drops anything older than 7 days; only a recovery of the current boot keeps a conversation's entry from being housekept. In `results[]`, the time of a line is the moment its action happened; if an action came without a time, the time the recovery ledger recorded for the same action is used, and only then the announcement time.
