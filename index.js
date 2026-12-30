/**
 * dsh-autorestart —cross-restart continuation for DeepSeek Harness.
 *
 * The plugin keeps a small durable checkpoint under `<DSH_HOME>/storages/dsh-autorestart/`
 * describing which sessions were in flight. After a host restart it:
 *   1. resumes the interrupted session's agent through `ctx.sessionController.resolveAgent`,
 *   2. re-arms a durable goal when the session had one (the goal round driver then
 *      starts the next round automatically), or
 *   3. injects one clearly-marked continuation prompt so the agent picks the work back up.
 *
 * It also registers tools the agent can call to make a change on disk take effect
 * (`continuum_apply`, which is also how a restart is asked for), inspect the lifecycle
 * (`continuum_status`) and cancel a pending restart (`continuum_cancel_restart`).
 *
 * Deliberately dependency-free: only Node builtins and relative modules, so a
 * profile-installed bundle resolves without any `@deepseek-ai/*` package links.
 *
 * @module dsh-autorestart
 */

import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { collectCapabilities, compareCapabilities, listDisappearances } from './lib/plugin-watch.js'
import {
  PLUGIN_FILES_MAX_BLOCK_MS,
  PLUGIN_FILES_STABLE_MS,
  describeFilesEpisode,
  emptyFilesState,
  filesBlocker,
  readFingerprint,
  sampleFingerprint,
} from './lib/plugin-files.js'
import { abortAgentSession } from './lib/agent-abort.js'
import {
  rootSessionIdOf,
  sessionOriginOf,
  subagentParentOf,
} from './lib/identity.js'

import {
  armSleep,
  beginBoot,
  bootRecoveryPlan,
  withRequesterCandidates,
  withPausedTeamCandidates,
  recordPausedTeamWake,
  setBootWake,
  snapshotBootHandover,
  looksLikeSessionGone,
  ZOMBIE_PENDING_ATTEMPTS,
  SESSION_GONE_REASON,
  pushReason,
  cancelOwnRestart,
  cancelRestart,
  clearSleep,
  cycleParticipants,
  disarmedRecord,
  disarmedGoalEntry,
  entryFor,
  handoffRecord,
  isForbiddenSessionId,
  isGoalTakenBackByUser,
  markGoalTookBack,
  markIdle,
  markPendingResume,
  recordInterruptedByRestart,
  RESTART_BYSTANDER_REASON,
  markRunning,
  noteSessionEvent,
  bootInvolvedOf,
  parkedRecord,
  pauseClaimOf,
  pauseClaimStillValid,
  pendingSourceOf,
  pruneSessions,
  processNeedsOf,
  readState,
  recordOnboarding,
  recordProcessNeeds,
  RESTART_DISARM_REASONS,
  recoverableSessions,
  requestRestart,
  resumedSessionIds,
  sessionEntry,
  setContextOverflow,
  setDisarmedGoal,
  setGoal,
  setHandoff,
  setRecoveryOutcome,
  setPhase,
  setRestartPhase,
  setRestartProgress,
  clearRestartPhase,
  stalledBlockerDetails,
  stalledSummary,
  SUBAGENT_OWNED_MARKER,
  SUBAGENT_OWNER_REASON,
  stampResumedGoal,
  willBeResumed,
  writeState,
  writeStateStrict,
} from './lib/checkpoint.js'
import {
  currentHostSession,
  isRestorableSleepIntent,
} from './lib/host-session.js'
import { createPluginTimer } from './lib/plugin-timer.js'
import {
  cancelRefusalReason,
  describeRestartPhase,
  RESTART_PHASES,
} from './lib/restart-phase.js'
import {
  composeHandoff,
  contextOverflow,
  continuationPrompt,
  describeState,
  GOAL_BLOCK_REASONS,
  HANDOFF_DEFAULT_MAX_CHARS,
  PENDING_SOURCES,
  restartDecision,
  restartGate,
  selectBusyGoals,
  selectGoalDisarms,
  shouldStayQuiet,
} from './lib/lifecycle.js'
import {
  applyMarketSample,
  describeMarketInstall,
  emptyMarketState,
  INSTALL_COOLDOWN_MS,
  marketInstallStatus,
  marketStatusUrl,
  PROBE_TIMEOUT_MS,
  UNREACHABLE_MAX_BLOCK_MS,
  probeMarketStatus,
} from './lib/market-probe.js'
// THE MARKET QUEUE (2026-11-25): the market's own log is the only witness of an
// update that waits in the BROWSER's queue — the server-side status route
// answers "idle" while the queue is not idle (see lib/market-queue.js).
import {
  MARKET_LOG_RELATIVE_PATH,
  MARKET_QUEUE_STALE_MS,
  marketQueueDecision,
  parseMarketLogTail,
  readMarketLogTail,
} from './lib/market-queue.js'
import {
  backupsRoot,
  backupPluginDirIn,
  BACKUP_LIMIT_MAX,
  BACKUP_LIMIT_MIN,
  backupLimitInfo,
  // WHAT PUT A COPY ON DISK, AND WHAT THE BOOT AFTER IT REPORTED (2026-11-02):
  // the fact vocabulary that replaced the old "is this copy safe" register. The
  // call sites below state these instead of a stamp.
  BACKUP_TRIGGERS,
  BOOT_OBSERVATIONS,
  CERTIFIED_BY,
  claimRollbackLock,
  manifestPluginsOf,
  clearRollbackReport,
  CONFIG_DIR,
  CONFIG_FILES,
  contentFingerprintOf,
  contentScopeOf,
  countIncompleteBackups,
  createBackup,
  cleanupShellBackups,
  DEFAULT_MAX_BACKUPS,
  enabledBundlesOf,
  isRestoreEligible,
  findUnchangedBackup,
  isUsableRestorePoint,
  KIND_KNOWN_GOOD,
  KIND_SNAPSHOT,
  latestKnownGood,
  LEGACY_RESTORE_REFUSAL,
  markShellBackupsHandled,
  normalizeRestoreRefusal,
  RESTORE_REFUSAL,
  LINKS_DIR,
  listBackupIdentities,
  listBackups,
  markKnownGood,
  PLUGINS_DIR,
  planBackupLimit,
  pruneBackups,
  readBackupMeta,
  readManifest,
  readRollbackReport,
  releaseRollbackLock,
  removeIncompleteBackups,
  restoreBackup,
  restoreLinkedPlugin,
  ROLLBACK_LOCK_NAME,
  scanShellBackups,
  shellBackupsHandled,
  shellBackupsMayBeSwept,
  sweepIncompleteBackups,
  ROLLBACK_REPORT_NAME,
  validateBackupLimit,
  validateCompareLimit,
  COMPARE_LIMIT_MIN,
  COMPARE_LIMIT_MAX,
} from './lib/backup.js'
import {
  accessFilePath,
  readAccessRecord,
  resolveAccessUrl,
  writeAccessRecord,
} from './lib/access.js'
import {
  acknowledgeSupervisorRestart,
  detectInitSystems,
  detectSupervisor,
  installSupervisor,
  planSupervisorInstall,
  pickSupervisorEnv,
  readSupervisorConfig,
  refreshSupervisorScript,
  requestSupervisorAction,
  supervisorPaths,
  supervisorStatus,
  uninstallSupervisor,
  writeRollbackRequest,
} from './lib/supervisor.js'
import { classifyStartup } from './lib/startup-mode.js'
import { detectHostKind } from './lib/host-kind.js'
import { planAutostartAdvice } from './lib/autostart-advice.js'
import { buildDiagnostics, ISSUE_URL_BASE, SUPPORT_EMAIL } from './lib/diagnostics.js'
import { countBlockerTasks } from './lib/blockers.js'
import {
  buildDryRunPlan,
  composeRestartFragment,
  deriveStartCommand,
  detectContainer,
  detectExternalSupervisor,
  inspectExternalSupervisor,
  pickFreePort,
} from './lib/supervisor-config.js'
import {
  buildRestartVerdict,
  buildSnapshotRecord,
  decideBootCertification,
  decideBootVerification,
  decideProbeCertification,
  evaluateRestartChecks,
  localIsoTime,
  readRestartVerdict,
  RESTART_RESULTS,
  shortFingerprint,
  summarizeRestartVerdict,
  writeRestartVerdict,
} from './lib/restart-verdict.js'
import {
  EXIT_INTENT_KINDS,
  EXIT_INTENT_STATES,
  clearExitIntent,
  consumeExitIntent,
  exitIntentPath,
  issueExitIntent,
  judgeExpectedExit,
  prepareExitIntent,
  readExitIntent,
  voidExitIntent,
} from './lib/exit-intent.js'
import { waitForHealthyInstance } from './lib/health.js'
import { findPluginFailures, mergeFailuresByPlugin } from './lib/plugin-failure.js'
import { inventory as pluginInventory, pluginDetail as pluginInventoryDetail, comparePlugin, PLUGIN_STATUS } from './lib/plugin-compare.js'
import {
  applyPluginRecovery,
  buildRecoveryReport,
  detectPluginRecovery,
  findLatestStartupLog,
  markHandled,
  planPluginRecovery,
  readRecoveryReport,
  readRecoveryState,
  readRestoreHistory,
  recordAttempt,
  resetRecoveryCycle,
  restoreOnePlugin,
  summarizeRecoveryReport,
  summarizeRestoreHistory,
  writeRecoveryReport,
  writeRecoveryState,
} from './lib/plugin-recover.js'
import {
  BOOT_STATES,
  STARTUP_OK_DELAY_MS,
  classifyStartupFailure,
  detectPreviousCrash,
  readBootState,
  writeBootOk,
  writeBootStarting,
} from './lib/boot-state.js'
import {
  APPLY_ACTIONS,
  APPLY_CHANGE_KINDS,
  APPLY_DIDS,
  APPLY_MODES,
  createApplyService,
  describeRestartCapability,
  pluginUidOf,
  readLoaderSnapshot,
  replacedPlugins,
  RESTART_QUEUED_TEXT,
  serviceOf,
} from './lib/apply.js'
import { readLastApply, staleSnapshotOf, writeApplyLedger } from './lib/apply-ledger.js'
import {
  createRecoveryBus,
  RECOVERY_SERVICE,
  RECOVERED_EVENT,
  recoveredSessionIdsOf,
  recoveryPayload,
} from './lib/recovery-bus.js'
import {
  createAgentTeamsParticipant,
  normalizeAgentTeamsResume,
  resolveWorkspaceDirs,
  workspaceKey,
  knownTeamWorkspaces,
  rememberTeamWorkspaces,
  TEAM_WORKSPACES_FILE,
} from './lib/agent-teams-recovery.js'
import { detectAgentTeams } from './lib/agent-teams-presence.js'
import { pauseBlockingTeams, describeTeamShape, readTeamsUnder } from './lib/team-pause.js'
import { createHostAuth, tokenFromAccessFile } from './lib/host-auth.js'
import {
  PAUSE_STATES,
  confirmedPausedTeamCaptains,
  convergePauseLedger,
  ourPauseIntents,
  pausedByThisRestart,
  stampPausedTeam,
  waitForPauseWork,
} from './lib/pause-ledger.js'
import {
  buildCustomCommand,
  buildWatchScript,
  confirmWatcherAlive,
  DEFAULT_COMMAND_TIMEOUT_MS,
  DEFAULT_ROLLBACK_COPY_TIMEOUT_MS,
  DEFAULT_ROLLBACK_TIMEOUT_MS,
  detectEnvironment,
  isProcessAlive,
  launchDetachedWatcher,
  readProcessChain,
  runCommandNow,
  scheduleDetachedRestart,
  sweepLegacyWatcherScripts,
  sweepRestartHelpers,
  writeTextFileAtomic,
} from './lib/restart.js'
import {
  UNKNOWN_PREVIOUS_VERSION,
  WATCH_RESIDUE_MIGRATION_ID,
  migrateWatchResidue,
  readMigrationRecord,
  writeMigrationRecord,
} from './lib/watch-residue.js'
import { compareSemver } from './lib/semver.js'
import { buildCookieClearCommand, readCookieClearReport, summarizeCookieClear } from './lib/cookie-clear.js'
import { cleanupLegacyWatchdogArtifacts } from './lib/legacy-cleanup.js'
import { isWorkSessionEvent } from './lib/activity.js'
import { startWindowState } from './lib/window-state.js'
import {
  createQueuedTracker,
  DEFAULT_QUEUED_GRACE_MS,
  normalizeQueuedGraceMs,
} from './lib/queued.js'
import {
  createSleepController,
  COUNTDOWN_CHOICES,
  DEFAULT_COUNTDOWN_SECONDS,
  detectShutdownPlan,
  planInvocation,
  runShutdown,
  snapCountdownChoice,
} from './lib/sleep.js'

/**
 * THE PLUGIN DIRECTORY — where this very file lives.
 *
 * The rescue scripts (restore-profile.cmd, emergency-disable.cmd) sit next to
 * it. The settings page shows the user that REAL path, so the path is taken
 * from here and never guessed: nothing assumes `node_modules/dsh-autorestart`
 * and nothing assumes a profile layout.
 */
const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url))

/**
 * THE NAME OF THIS PACKAGE, read from the manifest next to this file.
 *
 * It is the name the loader knows this plugin by, so the question "was THIS
 * plugin replaced by the hot reload?" can be answered by name instead of by
 * guesswork. A bundled build without a readable manifest falls back to the
 * name this package has always had.
 *
 * @type {string}
 */
const SELF_PACKAGE_NAME = (() => {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'package.json'), 'utf8'))
    if (parsed && typeof parsed.name === 'string' && parsed.name.trim() !== '') return parsed.name.trim()
  } catch {}
  return 'dsh-autorestart'
})()

/**
 * HOW LONG THE DYING INSTANCE WAITS FOR THE HAND-OVER (2026-12-08).
 *
 * The instance that was replaced writes the hand-over and then waits a
 * little: the instance that is still alive usually takes it over within a
 * second. The wait is SHORT on purpose - the answer to the model must not
 * hang - and it never decides anything: whether the hand-over was taken
 * over or not, the request is on the disk and nobody has to ask again.
 */
const ESCALATION_WAIT_MS = 3000

/**
 * HOW OFTEN THE LIVING INSTANCE LOOKS FOR A HAND-OVER (2026-12-08).
 *
 * One cheap file check per second. The living instance cannot wait for the
 * restart gate to run - the gate only runs while a restart is pending, and
 * the hand-over is usually the reason why none is pending yet.
 */
const ESCALATION_WATCH_MS = 1000

/**
 * HOW OFTEN THE DYING INSTANCE CHECKS WHETHER THE HAND-OVER IS GONE.
 */
const ESCALATION_POLL_MS = 50

/**
 * HOW LONG A HAND-OVER RECORD IS STILL A REQUEST (2026-12-08, review F2a).
 *
 * TEN MINUTES. A hand-over is written seconds after the hot reload that
 * replaced the instance, and the instance that is still alive picks it up
 * within a second. A record that is older than this is a LEFTOVER: the change
 * it was about has long since been applied (or the machine restarted since),
 * and queueing a restart for it now would restart the host for nothing.
 *
 * The age gate is what makes the record safe to leave on the disk: without
 * it, a record written an hour ago (or before the last restart of the host)
 * would be carried out by whoever comes up next.
 */
const ESCALATION_MAX_AGE_MS = 10 * 60 * 1000

/**
 * The RESTART reserve: how long the host waits after the LAST conversation
 * finished before it is really restarted.
 *
 * This plugin can only see the DSH agents. Other plugins (a memory plugin
 * that writes its notes a few seconds after the conversation ended, a summary,
 * an MCP callback) queue their work with a timer of their own — work that is
 * invisible here. A short, configurable reserve window is left for it.
 *
 * The reserve belongs to the RESTART only: a restart is a daily operation, so
 * it should happen as soon as the conversations are done. Default: none.
 *
 * The graceful shutdown has NO reserve of its own: it has a VISIBLE countdown
 * (`sleepCountdownSeconds`), and that countdown IS the wait before the
 * machine goes off. A second, invisible window next to it would only say the
 * same thing twice — so there is none.
 *
 * The values are the ones the settings page offers (in milliseconds).
 */
const GRACE_CHOICES_MS = Object.freeze([0, 5000, 10000, 20000, 30000, 60000])

/** The RESTART reserve that is used when nothing was configured. */
const DEFAULT_RESTART_GRACE_MS = 0

/**
 * How often the "the restart is waiting for a long time" line may be logged.
 *
 * The restart gate polls every few seconds, so an unthrottled line would
 * flood the log with the same sentence. Once a minute is enough to say that
 * the wait is still going on.
 */
const LONG_WAIT_LOG_INTERVAL_MS = 60000
/**
 * HOW LONG A QUEUED RESTART MAY GO UNMENTIONED (user decision, 2026-11-02:
 * "this is a silent failure, and last time I could not even find out why").
 *
 * Past this, every tick logs ONE line naming the gate decision, the sessions
 * that still hold the restart and what keeps resetting the quiet window - at
 * most once a minute per request, so a 3 s poll does not flood the log. Silence
 * is what cost the user two rounds last time; a repeated line is the lesser
 * evil, and the interval keeps it readable.
 */
const RESTART_QUEUE_SILENCE_MS = 60000
/** At most one queue diagnostic per minute per request (see `queueDiagLog`). */
const RESTART_QUEUE_DIAG_INTERVAL_MS = 60000

/**
 * The marker the plugin writes when it has decided the restart ITSELF.
 *
 * The rollback watcher is the fallback for the case that the plugin dies
 * with the host (a hosted restart kills the very process the plugin runs in).
 * When the plugin survives the restart command, it decides alone — and writes
 * this marker, so the watcher stands down instead of rolling back a restart
 * that was fine.
 */
const RESTART_OUTCOME_FILE = 'restart-outcome.json'

/**
 * The name of the rollback report of a restart that the plugin decided itself.
 *
 * It is the same file the detached watcher writes (`last-rollback.json`), so
 * the interface shows the rollback either way.
 */
const RESTART_REPORT_NAME = ROLLBACK_REPORT_NAME

/* ------------------------------------------------------------------------- *
 * THE ADMISSION OF A REQUEST — TWO HOST GENERATIONS, TWO RULES (2026-12-12).
 *
 * The host changed under this plugin, and the two generations differ in WHO
 * admits a request:
 *
 *   - DSH 0.2.2-rc.2 (the hosted `dsh web`): the host IGNORES the `auth`
 *     field of a route. It does have a CONNECTION SERVICE — the part of the
 *     host that knows who is talking to it — and that service answers a
 *     refusal (`requestRejection`) when the request is not an authenticated
 *     browser request. THAT is the gate of a request on such a host, so the
 *     plugin has to ask for it: without it every route that changes state is
 *     open to every process on the machine.
 *
 *   - DSH 0.3.0-rc.1 (the desktop app): the host READS the `auth` field and
 *     authenticates the caller ITSELF, before the handler runs. It has no
 *     connection service any more, and it hands its signed entry URLs
 *     (`authenticatedUrl`) over through the `webserver/entry-url` event.
 *
 * So the plugin asks ONE question — "does this host have a connection
 * service?" — and the host answers it. Everything below is built on that one
 * answer, and NOTHING here ever calls a host method it has not found first:
 * a method that is not there is never called.
 *
 * WHO IS LET THROUGH ON THE OLD HOST (0.2.2-rc.2) — the one thing a reader
 * of this file must not get wrong:
 *   - a request from the LOOPBACK address (this machine; every local process
 *     can reach it, so it proves nothing about WHO is calling);
 *   - a request the host's connection service ADMITS — that is a signed-in
 *     browser of the hosted interface, and it is what the interface needs for
 *     the read-only routes (/health, /announcements, /plugin-inventory, …);
 *   - and NOTHING else on a route that arms or cancels the shutdown: that one
 *     route is `strictAdmission`, so the loopback buys it nothing and the host
 *     must admit the request (see `routeAllowed`).
 * ------------------------------------------------------------------------- */

/**
 * The host's CONNECTION SERVICE, when this host has one.
 *
 * It is found either as a property of the context (`ctx.connection`) or as a
 * service of the context (`ctx.get('connection')`). The service itself is not
 * judged here: what matters is the two methods it may carry, and those are
 * looked at by the callers below.
 *
 * NEVER THROWS: a context without a `get`, a `get` that throws, a service that
 * is not there — all of them answer "no service".
 *
 * @param {unknown} ctx the plugin context
 * @returns {unknown} the service, or null when this host has none
 */
function resolveConnectionService(ctx) {
  try {
    if (ctx && ctx.connection && typeof ctx.connection === 'object') return ctx.connection
  } catch {}
  try {
    if (ctx && typeof ctx.get === 'function') {
      const service = ctx.get('connection')
      if (service && typeof service === 'object') return service
    }
  } catch {}
  return null
}

/**
 * Does THIS host authenticate the route itself?
 *
 * TRUE on DSH 0.3.0-rc.1 and later: the route object carries `auth`, and the
 * host refuses an unauthenticated request before the handler runs — so the
 * plugin has nothing to judge on a `required` route.
 *
 * FALSE on DSH 0.2.2-rc.2 and earlier: the host ignores `auth`, so the plugin
 * keeps an admission of its own — the host's connection service decides.
 *
 * @param {unknown} ctx the plugin context
 * @returns {boolean}
 */
function hostUsesRouteAuth(ctx) {
  const service = resolveConnectionService(ctx)
  if (service === null) return true
  return typeof service.requestRejection !== 'function'
}

/**
 * Is this request admitted by the host's connection service?
 *
 * The three answers are NOT the same:
 *   - the service admits the request (it answers nothing to refuse) → true;
 *   - the service refuses it → false;
 *   - there is no service, or it throws → false: a host that cannot tell must
 *     not let a request through on a guess.
 *
 * @param {unknown} ctx the plugin context
 * @param {unknown} req the incoming request
 * @returns {boolean}
 */
function admittedByConnection(ctx, req) {
  const service = resolveConnectionService(ctx)
  if (service === null) return false
  // THE METHOD IS TAKEN OFF THE SERVICE AND CALLED WITH AN EXPLICIT RECEIVER:
  // the static guard (test/host-api-guard.test.mjs) refuses every blind member
  // call of the two host methods that the newer host removed, so the only call
  // this file may contain is the call of a PROBED method.
  const probe = service.requestRejection
  if (typeof probe !== 'function') return false
  try {
    const rejection = probe.call(service, req)
    return rejection === undefined || rejection === null
  } catch {
    return false
  }
}

/**
 * Is this request from the loopback interface?
 *
 * THE ONE RULE about where a request comes from: the loopback address, and
 * the loopback address of the host seen as an IPv4-mapped IPv6 address. A
 * request whose peer is unknown counts as loopback, because that is what the
 * host hands to an anonymous route: it authenticates nothing there, so it
 * hands no peer either.
 *
 * @param {unknown} req the incoming request
 * @returns {boolean}
 */
function isLoopbackRequest(req) {
  const remote = req && req.socket ? req.socket.remoteAddress : undefined
  return remote === undefined
    || remote === '127.0.0.1'
    || remote === '::1'
    || remote === '::ffff:127.0.0.1'
}

/**
 * THE ADMISSION OF ONE REQUEST — the rule every route of this plugin goes
 * through (see `guardRoute`).
 *
 * NEW HOST (0.3.0-rc.1): the host authenticates the route itself.
 *   - 'anonymous' → the host does NOT authenticate it (the callers are local
 *     processes that carry no cookie) → the plugin keeps its loopback rule;
 *   - 'required' → the host already authenticated the caller → the plugin has
 *     nothing to judge, and the answer is YES.
 *   - 'strict' → the same as 'required' here: the host authenticated it.
 *
 * OLD HOST (0.2.2-rc.2): the host IGNORES `auth`, so the plugin keeps an
 * admission of its own. TWO RULES, and the difference matters:
 *   - 'required' / 'anonymous' → the request is served when it comes from the
 *     loopback OR when the host's connection service admits it. That is the
 *     rule of 1.2.3, and it is why a signed-in remote browser can read the
 *     read-only routes of a hosted `dsh web` (the interface needs them).
 *   - 'strict' → the request must be ADMITTED BY THE HOST, and the loopback
 *     buys it nothing. "It came from 127.0.0.1" proves nothing: every process
 *     on this machine can reach the loopback address. A route that arms or
 *     cancels the shutdown is served only to a caller the host itself
 *     recognizes (1.2.3 answered such a request with 403 `not-admitted`).
 *     The strict rule covers the request that CHANGES something — a `GET`
 *     only reads the state and is judged by the route's own policy (see
 *     `guardRoute`).
 *
 * THE ANONYMOUS BRANCH IS ALSO THE RULE OF THE INNER CHECKS: every anonymous
 * route asks this very question again inside its handler, so the two can never
 * disagree about who may pass (2026-12-13).
 *
 * @param {unknown} ctx the plugin context
 * @param {unknown} req the incoming request
 * @param {'anonymous'|'required'|'strict'} policy what the route declared
 * @returns {boolean} whether the request may be served
 */
function routeAllowed(ctx, req, policy) {
  if (hostUsesRouteAuth(ctx)) {
    if (policy === 'anonymous') return isLoopbackRequest(req)
    return true
  }
  if (policy === 'strict') return admittedByConnection(ctx, req)
  return isLoopbackRequest(req) || admittedByConnection(ctx, req)
}

/**
 * Wrap a route so that every request of it passes through `routeAllowed`.
 *
 * ONE place for the gate of all sixteen routes: the route object keeps its
 * `auth` field (the newer host reads it), and the handler is wrapped so that a
 * request the plugin does not admit is refused with 403 BEFORE the handler
 * runs. The handler itself is untouched — it still does its own method check,
 * its own content-type check and its own business.
 *
 * THE ANSWER SAYS WHICH RULE REFUSED IT: a route that the host must admit
 * answers 403 `not-admitted` (the rule of 1.2.3), every other route answers
 * 403 `loopback-only`.
 *
 * THE STRICT RULE COVERS THE REQUEST THAT CHANGES SOMETHING (2026-12-13): a
 * `GET` only READS the state, and 1.2.3 answered it before the admission
 * question was even asked — the client polls `GET /sleep` for the status of
 * the pending shutdown, and that poll must keep working on a host whose
 * connection service refuses a caller without credentials (a local process
 * carries no cookie). So a `GET` is judged by the route's own policy
 * ('required' for a route that changes state), and the strict rule is for the
 * `POST` that arms or cancels the shutdown.
 *
 * @param {unknown} ctx the plugin context
 * @param {object} route the route object as the route builder made it
 * @returns {object} the route to register
 */
function guardRoute(ctx, route) {
  if (!route || typeof route.handler !== 'function') return route
  const strict = route.strictAdmission === true
  const basePolicy = route.auth === 'anonymous' ? 'anonymous' : 'required'
  const handler = route.handler
  return {
    ...route,
    handler: (req, res, peer) => {
      // A GET only reads the state — it does not change anything, so it is
      // judged by the route's own policy (the rule of 1.2.3). Everything else
      // that changes state goes through the strict rule.
      const method = req && typeof req.method === 'string' ? req.method.toUpperCase() : 'GET'
      const policy = strict && method !== 'GET' ? 'strict' : basePolicy
      if (!routeAllowed(ctx, req, policy)) {
        res.statusCode = 403
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.end(policy === 'strict'
          ? '{"ok":false,"error":"not-admitted"}'
          : '{"ok":false,"error":"loopback-only"}')
        return
      }
      return handler(req, res, peer)
    },
  }
}

/**
 * Ask the host to sign the access link of this instance.
 *
 * The OLD host can do this itself; the NEW host cannot (it hands its signed
 * entry URLs over through the `webserver/entry-url` event instead). Both are
 * used — see `publishInstanceRecord`.
 *
 * Returns null when this host cannot sign, and null when the host throws: a
 * missing token must never cost the plain origin.
 *
 * @param {unknown} ctx the plugin context
 * @param {string} origin the origin of this instance
 * @returns {string|null} the signed URL, or null
 */
function askHostForSignedUrl(ctx, origin) {
  const service = resolveConnectionService(ctx)
  if (service === null) return null
  const sign = service.authenticatedUrl
  if (typeof sign !== 'function') return null
  const base = typeof origin === 'string' ? origin.trim().replace(/\/+$/, '') : ''
  if (base === '') return null
  try {
    const signed = sign.call(service, base)
    return typeof signed === 'string' && signed.trim() !== '' ? signed.trim() : null
  } catch {
    return null
  }
}

/**
 * Pick the signed entry URL that belongs to THIS instance, or null.
 *
 * The host collects the entry URLs of the running server and every provider
 * (the token provider among them) appends its own. Only the entry of THIS
 * instance is the link of this instance — an entry of another address is not.
 *
 * TWO STEPS, and only two:
 *
 *   1. the ORIGIN matches: the entry names exactly this instance's origin
 *      (`http://127.0.0.1:50188`);
 *   2. the PORT matches: the entry names another address of the SAME instance
 *      — a hosted `dsh web` advertises `http://192.168.x.x:50188` while this
 *      instance knows itself as `http://127.0.0.1:50188`, and the port is
 *      what tells the two apart.
 *
 * A SINGLE entry is never taken on trust: an entry of a different port is a
 * different instance.
 *
 * @param {unknown} entries the collected entry URLs
 * @param {string} origin the origin of this instance
 * @returns {string|null} the signed URL, or null when there is none
 */
function pickSignedEntryUrl(entries, origin) {
  if (!Array.isArray(entries)) return null
  const local = typeof origin === 'string' ? origin.trim().replace(/\/+$/, '') : ''
  if (local === '') return null
  let localPort = ''
  try {
    localPort = new URL(local).port
  } catch {
    // An origin that is not a URL has no port: only the exact match can work.
  }
  let byPort = null
  for (const entry of entries) {
    const url = entry && typeof entry.url === 'string' ? entry.url.trim() : ''
    if (url === '') continue
    let parsed
    try {
      parsed = new URL(url)
    } catch {
      // An entry that is not a URL is not this instance's link.
      continue
    }
    if (parsed.origin === local) return url
    if (byPort === null && localPort !== '' && parsed.port === localPort) byPort = url
  }
  return byPort
}

/**
 * Rewrite the instance record with the SIGNED access link, when the host has one.
 *
 * The host contributes its signed entry URLs through the `webserver/entry-url`
 * event — the connection service that signed them directly was removed from
 * the host in DSH v0.3.0-rc.1 (the hosted `dsh web` of DSH v0.2.2-rc.2 still
 * has it, and the plugin asks that one for its link as well). The record is
 * rewritten with that link, so the user finds a working link after a restart
 * instead of being locked out by a 401.
 *
 * NOTHING HERE THROWS: a host without that event, an empty entry list or an
 * unparsable URL simply leaves the plain-origin record in place. The record
 * exists either way, and a missing token is not worth an error in the log.
 *
 * @param {any} ctx the plugin context
 * @param {any} runtime the runtime of this plugin
 * @param {string} origin the origin of this instance
 * @param {string} stateDir the directory the record lives in
 */
function subscribeSignedAccessUrl(ctx, runtime, origin, stateDir) {
  try {
    if (!ctx || typeof ctx.on !== 'function') return
    ctx.on('webserver/entry-url', (baseUrl, entries) => {
      try {
        const signed = pickSignedEntryUrl(entries, origin)
        if (signed === null) return
        const { url, token } = resolveAccessUrl({ origin, signedUrl: signed })
        if (token === null) return
        const written = writeAccessRecord({
          stateDir,
          bootId: runtime.bootId,
          pid: process.pid,
          port: runtime.webPort,
          url,
          token,
          pluginUid: runtime.pluginUid(),
        })
        if (!written.ok) return
        runtime.log.info('the instance record now carries the signed access link', {
          path: written.path,
          hasToken: true,
        })
      } catch {
        // The plain-origin record stays: it is already there, and it is enough
        // for everything that does not need the boot token.
      }
    })
  } catch {
    // A host without that event never signs a link: the plain origin stays.
  }
}

/**
 * The access link of the running instance, or null.
 *
 * @param {any} runtime
 * @returns {string|null}
 */
function accessUrlOf(runtime) {
  try {
    const record = runtime.accessRecord
    if (record && typeof record.url === 'string' && record.url !== '') return record.url
  } catch {}
  return null
}

/**
 * Publish the instance record of the running host.
 *
 * The record carries three things that nobody else knows:
 *
 *   - the PORT this instance listens on (the desktop app uses a random one,
 *     so the port of the previous instance is worthless);
 *   - the BOOT ID of this instance, so a watcher can tell "the new instance"
 *     from "the old one";
 *   - the ACCESS LINK with the boot token, so the user finds the working link
 *     after a restart instead of being locked out by a 401.
 *
 * The file is written with the mode 0600: it holds a secret.
 *
 * THE RECORD IS WRITTEN TWICE: first with the plain origin, so the record
 * ALWAYS exists (the port and the boot id are known right now), and then
 * again with the signed link as soon as the host hands one over.
 *
 * @param {any} ctx the plugin context
 * @param {any} runtime the runtime of this plugin
 * @param {object} config the normalized config
 * @param {string} origin the origin of the web server (`protocol//host:port`)
 * @returns {{ ok: boolean, path: string|null, url: string|null, error: string|null }}
 */
function publishInstanceRecord(ctx, runtime, config, origin) {
  const stateDir = path.dirname(runtime.stateFile)
  try {
    // THE SIGNED LINK HAS TWO PATHS (2026-12-12): the host of the older
    // generation signs the link itself, the host of the newer generation hands
    // it over through the `webserver/entry-url` event below. Both are used,
    // and a host that can do neither simply keeps the plain origin.
    const signedUrl = askHostForSignedUrl(ctx, origin)
    const { url, token } = resolveAccessUrl({ origin, signedUrl })
    const written = writeAccessRecord({
      stateDir,
      bootId: runtime.bootId,
      pid: process.pid,
      port: runtime.webPort,
      url,
      token,
      pluginUid: runtime.pluginUid(),
    })
    if (!written.ok) {
      runtime.log.warn('could not publish the instance record:', written.error)
      return { ok: false, path: written.path, url, error: written.error }
    }
    runtime.log.info('the instance record was published', {
      path: written.path,
      port: runtime.webPort,
      // The token itself is a secret: the record carries it, the log only
      // says that there is one.
      hasToken: Boolean(token),
    })
    // THE SIGNED LINK MAY COME LATER: the host decides when it exists, and it
    // hands it over through the `webserver/entry-url` event.
    subscribeSignedAccessUrl(ctx, runtime, origin, stateDir)
    return { ok: true, path: written.path, url, error: null }
  } catch (error) {
    runtime.log.warn('could not publish the instance record:', String(error))
    return { ok: false, path: null, url: null, error: String(error) }
  }
}

/**
 * Snap a reserve value onto the nearest offered choice.
 *
 * A profile that carries a value that is not offered (a hand-edited row, an
 * older build) must not break the boot: the value is snapped onto the
 * nearest choice, exactly like the countdown length is.
 *
 * @param {unknown} value
 * @param {number} [fallback] the value used when the input is not a number
 * @returns {number} one of {@link GRACE_CHOICES_MS}
 */
function snapGraceChoice(value, fallback = DEFAULT_RESTART_GRACE_MS) {
  const raw = Number(value)
  if (!Number.isFinite(raw) || raw < 0) return fallback
  let best = GRACE_CHOICES_MS[0]
  let bestDistance = Math.abs(raw - best)
  for (const choice of GRACE_CHOICES_MS) {
    const distance = Math.abs(raw - choice)
    if (distance < bestDistance) {
      best = choice
      bestDistance = distance
    }
  }
  return best
}

/**
 * The version of this plugin, as a fallback.
 *
 * The real version is read from the plugin's own package.json (see
 * `pluginVersion()`), but a bundled installation may not ship that file — so
 * the constant below is the last resort. A test keeps the two in sync.
 */
const PLUGIN_VERSION_FALLBACK = '1.2.10'

/**
 * The version of the graceful-shutdown FEATURE, not the version of the package.
 *
 * The one-time announcement is bound to this constant. It used to follow the
 * version in package.json, and that made every release resurrect the card the
 * user had already answered (0.5.0 -> 0.6.1 brought "收工关机" back). A release
 * is not news about the feature, so the two are decoupled.
 *
 * WHEN TO RAISE IT: only when the feature itself changed so much that the
 * user has to hear about it again (the shutdown became a completely different
 * thing, the button moved to another place, ...). Any new value works: the
 * recorded version no longer matches, so the announcement is shown once more.
 *
 * WHEN NOT TO RAISE IT: a release, a bug fix, a small addition, a new option
 * that the documentation explains. None of those deserve a card that
 * interrupts the user a second time.
 */
const SLEEP_FEATURE_VERSION = '0.5.0'

/**
 * The version of the self-starting supervisor ("开机自启守护").
 *
 * The one-time question about it is bound to this version: a release never
 * brings an answered question back.
 */
const SUPERVISOR_FEATURE_VERSION = '0.7.0'

/**
 * The version of the away gate ("关机时不再弹卡问人").
 *
 * The one-time announcement is bound to this constant, exactly like the two
 * above: a release never brings the card back, only a change of the feature
 * itself does.
 */
const GATE_FEATURE_VERSION = '1.0.0'

/** The cached version of this plugin (read once per process). */
let pluginVersionCache = null

/**
 * The version of this plugin (the PACKAGE version).
 *
 * It says which release is installed - not what the user has been told about.
 * The feature announcements are bound to `SLEEP_FEATURE_VERSION`, so a release
 * never brings an answered announcement back.
 *
 * @returns {string}
 */
function pluginVersion() {
  if (pluginVersionCache !== null) return pluginVersionCache
  let version = PLUGIN_VERSION_FALLBACK
  try {
    const raw = fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8')
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed.version === 'string' && parsed.version.trim() !== '') {
      version = parsed.version.trim()
    }
  } catch {
    // The package.json is not readable (a bundled build): the fallback is the
    // version that was shipped with this build.
  }
  pluginVersionCache = version
  return version
}

/**
 * The features that are announced ONCE, after an upgrade.
 *
 * The install prompt only ever reaches a fresh installation, so an
 * installation that already existed would never learn about a new feature.
 * Every entry of this list is therefore announced once per FEATURE version:
 * the announcement is shown until the user presses "知道了", and the Host
 * records the feature version it has shown, so it never comes back.
 *
 * The version of an entry is the version of the FEATURE, never the version of
 * the package - see `SLEEP_FEATURE_VERSION`.
 *
 * @returns {{ feature: string, version: string }[]}
 */
function featureAnnouncements() {
  return [
    // The graceful shutdown ("收工关机") and its moon button.
    { feature: 'sleep', version: SLEEP_FEATURE_VERSION },
    // The self-starting supervisor ("开机自启守护").
    { feature: 'supervisor', version: SUPERVISOR_FEATURE_VERSION },
    // The away gate: while the graceful shutdown is armed the user has left
    // the desk, so a question card would wait for a human who is not there.
    { feature: 'gate', version: GATE_FEATURE_VERSION },
  ]
}

/**
 * Whether the user has already seen the announcement of one feature.
 *
 * The record is the version that was announced when the user answered. It
 * counts as seen as soon as it is NOT OLDER than the current feature version
 * - not only when it is exactly that version:
 *
 *   - the announcement used to carry the version of the PACKAGE, so a user
 *     who answered it on the release 0.6.1 recorded "0.6.1" while the feature
 *     itself stands at "0.5.0". With an equality check that record would
 *     look stale, and the very same card would be shown to a user who already
 *     dismissed it;
 *   - a record that is not a version at all counts as seen as well: a broken
 *     record must not make the card come back for ever.
 *
 * A missing record counts as NOT seen: a missing record must never swallow an
 * announcement.
 *
 * @param {unknown} recorded the version in the state file
 * @param {string} current the current feature version
 * @returns {boolean} true when the user has seen it
 */
function isFeatureSeen(recorded, current) {
  if (typeof recorded !== 'string' || recorded.trim() === '') return false
  const order = compareSemver(recorded, current)
  if (order === null) return true
  return order >= 0
}

/**
 * `@deepseek-ai/schemastery` resolves inside modules that live in the dsh installation,
 * but NOT from this bundle: a profile-installed bundle is a symlink into the user's
 * workspace, so Node resolves bare specifiers against the workspace realpath and never
 * finds the Host's `node_modules`. Load it dynamically, with the running installation
 * as an explicit fallback, so `Config` is still a real schema (and the tests, which run
 * under a plain `node`, still import this module).
 */
let schemastery
let schemasterySource = 'unresolved'
// Which trusted fallback family supplied the schema: the desktop asar bundle
// (`app.asar` / `app.asar.unpacked`) or the npm-installed host's own
// node_modules. The health route reports this coarse label, never a path.
let schemasteryFallbackKind = 'asar-fallback'
try {
  schemastery = (await import('@deepseek-ai/schemastery')).default
  schemasterySource = 'bare-specifier'
} catch {
  schemastery = undefined
}
if (schemastery === undefined) {
  for (const candidate of schemasteryCandidateEntries()) {
    try {
      const loaded = await import(candidate.url)
      schemastery = loaded.default ?? loaded
      schemasterySource = candidate.url
      schemasteryFallbackKind = candidate.kind
      break
    } catch {}
  }
}

/**
 * The trusted places where the running host keeps `@deepseek-ai/schemastery`,
 * as `{ url, kind }` entries in the order they are tried. Nothing here throws:
 * a missing or unreadable place simply contributes no candidate, and the
 * caller's per-candidate `try/catch` keeps a failed load from breaking boot.
 *
 * 1. Desktop asar layout (unchanged since 1.2.x): the plugin lives under the
 *    host's resources directory, so try
 *      <resources>/app.asar/dsh/node_modules/@deepseek-ai/schemastery/lib/index.mjs
 *      <resources>/app.asar.unpacked/dsh/node_modules/@deepseek-ai/schemastery/lib/index.mjs
 *    and the same path below any `app.asar` segment seen in argv.
 * 2. npm-installed host (0.4.0-alpha.2 measured): the CLI main script is
 *    <prefix>/node_modules/@deepseek-ai/dsh/lib/bin.js and npm hoists the
 *    dependency to <prefix>/node_modules/@deepseek-ai/schemastery. From the
 *    real main entry (process.argv[1], plus execPath if it ever lives in the
 *    package) derive the host package and ask the sibling package's own
 *    package.json (`exports` → `module` → `main`) for its ESM entry. Only the
 *    two dependency locations of that host package are probed — first its
 *    nested node_modules, then the hoisted sibling; no disk-wide scan.
 */
function schemasteryCandidateEntries({
  resourcesPath = process.resourcesPath,
  argv = process.argv,
  execPath = process.execPath,
} = {}) {
  const out = []
  const seen = new Set()
  const add = (url, kind) => {
    if (typeof url !== 'string' || url === '' || seen.has(url)) return
    seen.add(url)
    out.push({ url, kind })
  }
  const addFile = (file, kind) => {
    if (typeof file !== 'string' || file.trim() === '') return
    try { add(pathToFileURL(file).href, kind) } catch {}
  }

  // 1. Desktop asar / asar.unpacked (the original candidates, in the original order).
  const rel = ['dsh', 'node_modules', '@deepseek-ai', 'schemastery', 'lib', 'index.mjs']
  try {
    if (resourcesPath) {
      addFile(path.join(resourcesPath, 'app.asar', ...rel), 'asar-fallback')
      addFile(path.join(resourcesPath, 'app.asar.unpacked', ...rel), 'asar-fallback')
    }
  } catch {}
  for (const arg of Array.isArray(argv) ? argv.slice(1) : []) {
    if (typeof arg !== 'string') continue
    const index = arg.indexOf('app.asar')
    if (index < 0) continue
    addFile(path.join(arg.slice(0, index + 'app.asar'.length), ...rel), 'asar-fallback')
  }

  // 2. npm-installed host: entries derived from where the host's main script lives.
  for (const file of schemasteryNpmEntries({ argv, execPath })) addFile(file, 'npm-fallback')
  return out
}

/**
 * Candidate schemastery entry files for an npm-installed host, derived ONLY
 * from trusted filesystem positions: the main script (and execPath) must sit
 * inside `<...>/node_modules/@deepseek-ai/dsh/`. Both the raw path and its
 * realpath are considered (a global bin symlink or pnpm store path still lands
 * inside a node_modules tree). Anything else — a plain test runner, a user
 * script, a random CLI argument — yields no candidate.
 */
function schemasteryNpmEntries({ argv = process.argv, execPath = process.execPath } = {}) {
  const out = []
  const seenPackages = new Set()
  const visit = (entry) => {
    if (typeof entry !== 'string' || entry.trim() === '') return
    let absolute = ''
    try { absolute = path.resolve(entry) } catch { return }
    const variants = [absolute]
    try {
      const real = fs.realpathSync(absolute)
      if (typeof real === 'string' && real !== '' && real !== absolute) variants.push(real)
    } catch { /* a path that does not exist on disk (a pure call) is still checked lexically */ }
    for (const variant of variants) {
      const parts = variant.split(path.sep)
      let match = -1
      // The last `node_modules/@deepseek-ai/dsh` wins (pnpm's nested store path).
      for (let i = parts.length - 4; i >= 0; i -= 1) {
        if (parts[i].toLowerCase() === 'node_modules'
          && parts[i + 1].toLowerCase() === '@deepseek-ai'
          && parts[i + 2].toLowerCase() === 'dsh') {
          match = i
          break
        }
      }
      if (match < 0) continue
      const modulesDir = parts.slice(0, match + 1).join(path.sep)
      if (modulesDir === '') continue
      const hostDir = path.join(modulesDir, '@deepseek-ai', 'dsh')
      for (const schemasteryDir of [
        path.join(hostDir, 'node_modules', '@deepseek-ai', 'schemastery'),
        path.join(modulesDir, '@deepseek-ai', 'schemastery'),
      ]) {
        if (seenPackages.has(schemasteryDir)) continue
        seenPackages.add(schemasteryDir)
        const file = schemasteryEntryOf(schemasteryDir)
        if (file !== '') out.push(file)
      }
    }
  }
  try { visit(Array.isArray(argv) ? argv[1] : undefined) } catch {}
  try { visit(execPath) } catch {}
  return out
}

/**
 * The ESM entry file of one schemastery package directory, read from its own
 * package.json (`exports` for the import condition, then `module`, then
 * `main`; `lib/index.mjs` is the conventional last resort). Returns '' when
 * the directory does not exist; never throws.
 */
function schemasteryEntryOf(packageDir) {
  let exists = false
  try { exists = fs.existsSync(packageDir) } catch { exists = false }
  if (!exists) return ''
  const pick = (value) => {
    if (typeof value === 'string') return value
    if (Array.isArray(value)) {
      for (const item of value) {
        const hit = pick(item)
        if (hit !== '') return hit
      }
      return ''
    }
    if (value && typeof value === 'object') {
      // Import-condition preference order; nested conditions are followed recursively.
      for (const key of ['import', 'node', 'default', 'module']) {
        if (Object.prototype.hasOwnProperty.call(value, key)) {
          const hit = pick(value[key])
          if (hit !== '') return hit
        }
      }
    }
    return ''
  }
  let target = ''
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8'))
    if (pkg && typeof pkg === 'object' && !Array.isArray(pkg)) {
      if (pkg.exports !== undefined) {
        if (typeof pkg.exports === 'string' || Array.isArray(pkg.exports)) {
          target = pick(pkg.exports)
        } else if (pkg.exports && typeof pkg.exports === 'object') {
          if (Object.prototype.hasOwnProperty.call(pkg.exports, '.')) {
            target = pick(pkg.exports['.'])
          } else if (!Object.keys(pkg.exports).some((key) => key.startsWith('.'))) {
            // `exports` is a bare condition map: { import, require, default, ... }.
            target = pick(pkg.exports)
          }
        }
      }
      if (target === '') target = pick(pkg.module)
      if (target === '') target = pick(pkg.main)
    }
  } catch { /* unreadable/invalid package.json: try the conventional file below */ }
  if (target === '') target = path.join('lib', 'index.mjs')
  try { return path.resolve(packageDir, target) } catch { return '' }
}

/** Absolute file URLs where the running dsh installation keeps schemastery. */
function schemasteryCandidates(options) {
  return schemasteryCandidateEntries(options).map((entry) => entry.url)
}

/** Loader row id for this plugin. */
export const name = 'dsh-autorestart'

/** How many recovery batches (maxSessions sessions each) one boot may run. */
const RECOVERY_MAX_BATCHES = 5

/** Default pause between two recovery batches (ms). */
const DEFAULT_RECOVERY_BATCH_DELAY_MS = 1200

/** How many extra `resolveAgent` attempts one boot makes per session. */
const RESOLVE_RETRY_ATTEMPTS = 2

/** Default pause between two `resolveAgent` attempts (ms). */
const DEFAULT_RESUME_RETRY_DELAY_MS = 1000

/**
 * THE ACTIONS THAT MEAN "THE GOAL WAS GIVEN BACK" (bug, 2026-11-13).
 *
 * They are the three ways the recovery puts a goal back: the goal this plugin
 * disarmed before the restart, the goal the previous (pause-based) build
 * paused, and the goal the host disarmed on its own.
 */
const MANUAL_RESUME_ACTIONS = new Set(['resume-disarmed-goal', 'resume-paused-goal', 'rearm-goal'])

/**
 * WHY A GOAL WAS DISARMED BY THE USER (2026-11-25).
 *
 * A goal the USER parked belongs to the user: the plugin must never hand it
 * back on its own after a restart. The record has to say WHO took the goal
 * away, so the boot can tell a user's park from the plugin's own disarms
 * (`restart-queued` / `restart-blocking`) — an empty reason cannot.
 */
export const MANUAL_DISARM_REASON = 'manual-park'

/**
 * How long a session-title lookup stays cached (ms).
 *
 * The client polls the health route every 2s; the session list is read at
 * most every 5s so a poll storm never turns into a session-list storm.
 */
const SESSION_TITLE_CACHE_MS = 5000

/** Sleep for `ms`; never rejects. */
function delay(ms) {
  const wait = typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? ms : 0
  if (wait === 0) return Promise.resolve()
  return new Promise((resolve) => {
    setTimeout(resolve, wait)
  })
}

/**
 * Hard dependencies. `sessionController` is declared as a dependency because a
 * session that is NOT live in this process can only be resumed through it
 * (`resolveAgent`) or, as a fallback, through `prompt` (which resumes the cold
 * session and admits the message in one step). It is still looked up
 * defensively so a composition that provides it late still resumes.
 *
 * NO TIMER KEY IS INJECTED (C-HOST-1, 2026-12-26): `inject` is a hard
 * dependency, and the host's timer service moved from `'timer'` (0.3) to
 * `'std:timer'` (0.4.0-alpha.2) — injecting either key, or both, leaves the
 * plugin silently inactive on the other host. The plugin owns its timers via
 * `lib/plugin-timer.js` instead (see `createPluginTimer`).
 */
export const inject = ['agents', 'goals', 'tools', 'sessionController']

/**
 * Validated loader row config. Exported so the Plugin Manager / config editor can show
 * the real schema and project defaults; `normalizeConfig` still re-applies the same
 * defaults for direct `apply()` calls in tests.
 *
 * Every key carries a one-sentence description, so the settings page explains what
 * each knob does instead of showing a bare name.
 *
 * Construction is guarded: a wrong/foreign schemastery fallback must never turn a
 * missing schema into a failed plugin activation, and the coarsened `schemasterySource`
 * is reported by the health route instead of an absolute install path.
 */
function buildConfigSchema() {
  if (schemastery === undefined) return undefined
  try {
    // THE SWITCH OF THE RECOVERY PARTICIPANTS (2026-12-13, restart cycle,
    // step 5).
    //
    // It is a schema of its own, so the switch carries a sentence of its own
    // - and the outer key carries one too. (The switch is built here, inside
    // the builder, because `schemastery` may be missing in a build without it.)
    const recoveryParticipantsEnabled = schemastery.boolean().default(false)
      .description('Call the plugins that registered as recovery participants after the recovery phase. Off by default: the registration and the broadcast happen either way, so a plugin that is installed can be ready before anybody turns this on.')
    return schemastery.object({
      enabled: schemastery.boolean().default(true)
        .description('Master switch: when false the plugin loads but does nothing.'),
      stateFile: schemastery.string().default('')
        .description('Absolute path of the durable checkpoint file; empty means <DSH_HOME>/storages/dsh-autorestart/state.json.'),
      resumeOnBoot: schemastery.boolean().default(true)
        .description('Resume interrupted sessions automatically after the host starts again.'),
      // THE RECOVERY PARTICIPANTS (2026-12-13, restart cycle, step 5).
      //
      // The switch says whether the participants are CALLED. The service and
      // the broadcast are NOT affected by it: a plugin that is installed can
      // register itself and be ready before the switch is turned on.
      recoveryParticipants: schemastery.object({
        enabled: recoveryParticipantsEnabled,
      })
        .default({ enabled: false })
        .description('The optional recovery participants of other plugins: the switch says whether they are CALLED - the registration and the broadcast happen either way.'),
      // THE BUILT IN AGENT-TEAMS RECOVERY (2026-12-13, t16).
      //
      // A paused team used to stay paused after a restart: step 5 built the
      // socket and nobody plugged anything in. This switch is the ONE decision
      // about it, and it is read when the recovery is announced, so an edited
      // row works without a restart.
      agentTeamsResume: schemastery.union(['off', 'interrupted-only', 'always']).default('interrupted-only')
        .description('Resume AgentTeams teams that this restart interrupted: off = never, interrupted-only (default) = only the teams whose captain conversation this restart cut off, always = every paused team with unfinished work.'),
      recoveryDelayMs: schemastery.number().min(0).default(6000)
        .description('Milliseconds the plugin waits after boot before it recovers interrupted sessions.'),
      maxSessions: schemastery.number().step(1).min(1).default(4)
        .description('How many interrupted sessions one recovery pass resumes.'),
      maxResumeAttempts: schemastery.number().step(1).min(1).default(2)
        .description('How often a single session is retried before the recovery gives up on it.'),
      deferPollMs: schemastery.number().min(250).default(3000)
        .description('Milliseconds between two restart-gate checks.'),
      // KEPT FOR CONFIGURATION COMPATIBILITY, NO LONGER USED (user decision,
      // 2026-11-02). A pending restart has NO deadline: it waits until every
      // conversation is idle. These two numbers used to announce a "long wait"
      // and then look like an expiry date; both are now ignored, and they stay
      // in the schema only so existing configuration files keep loading.
      deferSoftMs: schemastery.number().min(0).default(300000)
        .description('No longer used: a pending restart has no deadline. Kept so existing configuration files stay valid.'),
      deferHardMs: schemastery.number().min(0).default(900000)
        .description('No longer used: a pending restart has no deadline and never gives up. Kept so existing configuration files stay valid.'),
      deferPolicy: schemastery.union(['auto', 'wait']).default('auto')
        .description('How a pending restart treats a busy conversation: auto waits for it, wait blocks until every conversation is idle.'),
      // forceRestartWhenBusy INTERRUPTS a running conversation — it is not a
      // deadline and must never be described as one (user decision, 2026-11-02).
      forceRestartWhenBusy: schemastery.boolean().default(false)
        .description('Restart even while a conversation is still running: the running conversations are interrupted. Off by default.'),
      restartMode: schemastery.union(['app', 'command']).default('app')
        .description('How the host is restarted: app relaunches the desktop app, command runs restartCommand.'),
      restartCommand: schemastery.string().default('')
        .description('Shell command used when restartMode is "command"; empty means there is no custom command.'),
      // HOW THE RESTART HELPER IS STARTED (user decision, 2026-11-09; the
      // DEFAULT became BACKGROUND on 2026-11-11): the helper `.cmd` is a
      // console program, so its window is visible while the grace delay runs.
      // `background` starts the SAME helper through a VBScript shim
      // (`wscript.exe //B`, `Run …, 0, False`): no window at all and no focus
      // steal, which matters when a full-screen app is running. From this
      // version on the background mode is what a machine that never chose
      // anything gets; a row that already stored `foreground` keeps it.
      restartWindow: schemastery.union(['foreground', 'background']).default('background')
        .description('How the restart helper is started: background = a hidden window that never takes the focus (the default since 2026-11-11; it starts the helper through a VBScript shim and falls back to a hidden PowerShell, saying so in the report), foreground = the visible console window of the helper (what this plugin always did).'),
      // NO WINDOW-STYLE OPTION FOR THE RELAUNCHED HOST (measured, 2026-11-09):
      // `-WindowStyle Minimized` really is on the command line, but DSH is an
      // Electron app and decides for itself how its window shows up — on the
      // real machine it came up in front anyway, and the host has no window flag
      // of its own. A switch that does nothing is not shipped.
      relaunchDelaySeconds: schemastery.number().min(0).default(2)
        .description('Seconds between the kill of the old host and the relaunch of the new one.'),
      // quiet window that must pass after the last conversation activity
      settleMs: schemastery.number().min(0).default(2000)
        .description('Milliseconds the host must stay quiet after the last conversation activity before a restart may fire.'),
      // The grace window: the extra wait after the last conversation finished.
      // Other plugins queue work with timers of their own (a memory plugin
      // writing its notes, a summary, an MCP callback) and that work is
      // invisible here — so a short, configurable grace window is left for it.
      // The RESTART reserve: the extra wait after the last conversation
      // finished, before the host is really restarted. A restart is a daily
      // operation, so the default is none (0 / 5 / 10 / 20 / 30 / 60 seconds).
      restartGraceMs: schemastery.number().min(0).default(DEFAULT_RESTART_GRACE_MS)
        .description('Milliseconds to wait after the last conversation finished before the host is really RESTARTED: the reserve for work other plugins queue with a timer (0 / 5 / 10 / 20 / 30 / 60 seconds, default 0 = no extra wait).'),
      // The graceful shutdown has no reserve of its own: the visible countdown
      // (sleepCountdownSeconds) IS the wait before the machine goes off.
      // The upper bound of a QUEUED inbox message: a message that nobody
      // claims within this window is stuck, and it stops blocking the restart.
      // Without it a single unclaimed message kept the restart pending for
      // ever (the "the restart never happens" defect).
      queuedGraceMs: schemastery.number().min(0).default(DEFAULT_QUEUED_GRACE_MS)
        .description('Milliseconds an unclaimed (queued) inbox message may block the restart: a message that is still unclaimed after this window is treated as stuck and no longer blocks the restart (0 = no upper bound, the old behaviour; default 60000).'),
      marketStatusUrl: schemastery.string().default('')
        .description('Where the plugin market reports whether it is installing something (empty = the status route of this host, /dsh-market/status). Read only: the probe never writes anything.'),
      marketProbeTimeoutMs: schemastery.number().min(0).default(800)
        .description('Upper bound of one market probe in milliseconds (never more than 800).'),
      marketProbeIntervalMs: schemastery.number().min(0).default(1500)
        .description('How often the market is asked while a restart is waiting (milliseconds).'),
      marketInstallCooldownMs: schemastery.number().min(0).default(15000)
        .description('How long the restart still waits after the market reported that it finished, to bridge the gap between two operations of its queue (milliseconds).'),
      marketUnreachableMaxBlockMs: schemastery.number().min(0).default(300000)
        .description('How long a remembered "the market is installing" answer keeps the restart waiting while the market status route cannot be reached (milliseconds). After this bound the market counts as NOT installing, so a silent market can never hold the host for ever. Default 300000 (5 minutes).'),
      // THE MARKET QUEUE (2026-11-25). The market refuses to install while an
      // agent is running and keeps the operation in a queue that lives in the
      // BROWSER. The server-side status route answers "busy: false" in that
      // window — the SERVER is idle, the QUEUE is not — so the probe above
      // cannot see the operation and a restart would drop it on the floor. This
      // switch turns on the second witness: the market's own log.
      marketQueueWatch: schemastery.boolean().default(true)
        .description('Also wait while the plugin market holds an update in its queue: the queue lives in the browser, so the market status route reports "idle" while an update waits, and the market log is the only witness of it.'),
      marketQueueStaleMs: schemastery.number().min(0).default(MARKET_QUEUE_STALE_MS)
        .description('How long a queued market update may hold the restart before it counts as abandoned (milliseconds). After this bound the entry no longer blocks, so a queue that never settles can never pin the host shut.'),
      pluginFilesWatch: schemastery.boolean().default(true)
        .description('Also wait while the profile plugin files are being changed (package.json, pnpm-lock.yaml, node_modules), which covers installs that never go through the market: a manual pnpm add, or the host plugin manager.'),
      pluginFilesStableMs: schemastery.number().min(0).default(15000)
        .description('How long the plugin files must stay unchanged before the change counts as finished (milliseconds). A false positive clears itself after this window.'),
      pluginFilesMaxBlockMs: schemastery.number().min(0).default(300000)
        .description('The longest a single file-change episode may hold a restart, so a stuck installation cannot pin the host shut (milliseconds).'),
      autoReloadPage: schemastery.boolean().default(true)
        .description('Reload the web page automatically when the host boot token changes.'),
      blockManualRestart: schemastery.boolean().default(true)
        .description('Block shell commands that would kill or relaunch DeepSeek Harness by hand.'),
      healthPath: schemastery.string().default('/__dsh_autorestart/health')
        .description('HTTP path of the read-only health route used by the client UI and by verification scripts.'),
      continuationText: schemastery.string().default('')
        .description('Custom text injected as the continuation message; empty means the built-in notice.'),
      // pause between two recovery batches (each batch resumes maxSessions sessions)
      recoveryBatchDelayMs: schemastery.number().min(0).default(1200)
        .description('Milliseconds between two recovery batches.'),
      // pause between two resolveAgent attempts inside one boot
      resumeRetryDelayMs: schemastery.number().min(0).default(1000)
        .description('Milliseconds between two resolveAgent attempts inside one boot.'),
      // pre-restart snapshot + automatic rollback when the host never comes back
      backupOnRestart: schemastery.boolean().default(true)
        .description('Take a snapshot of the profile configuration before every restart, so you always have a copy to roll back to by hand.'),
      // include the installed plugin tree in the snapshot (bigger, but it makes a
      // rollback of "a plugin upgrade broke the boot" possible)
      backupIncludePlugins: schemastery.boolean().default(true)
        .description('Include the installed plugin tree in that snapshot: about 117 MB and roughly 3 extra seconds, so a broken plugin upgrade can be rolled back by hand as well.'),
      // THE COMPARISON BUDGET (2026-11-22). The pre-restart comparison asks
      // "did the configuration or the plugins change" BEFORE copying, so an
      // unchanged restart copies nothing. It walks the file tree and stops at
      // this many files, because a walk that takes minutes would slow the
      // restart down for no benefit. It never blocks the restart: over the
      // budget the restart simply copies, which is what it always did.
      maxCompareFiles: schemastery.number().step(1000).min(1000).default(20000)
        .description('File budget for the pre-restart comparison: over this many files the comparison gives up and the restart copies anyway (it never blocks the restart).'),
      watchEnabled: schemastery.boolean().default(true)
        .description('After boot, record what the loaded plugins provide and compare it with the previous record'),
      watchDelayMs: schemastery.number().step(1).min(0).default(8000)
        .description('How long the watch waits after boot so plugins that load late are not reported as gone'),
      // THE RANGE AND THE DEFAULT COME FROM ONE PLACE (2026-11-02): this line used
      // to say `.min(1)` with a default of 2 while its own description said
      // "default 3", the validator refused anything below 2 and the dropdown
      // offered 2..10 - four numbers, one setting. `BACKUP_LIMIT` in lib/backup.js
      // is the only source now, and a test pins that changing it moves all of them.
      maxBackups: schemastery.number().step(1)
        .min(BACKUP_LIMIT_MIN)
        .max(BACKUP_LIMIT_MAX)
        .default(DEFAULT_MAX_BACKUPS)
        .description('How many snapshots are kept (2 by default, 2 to 10 allowed). Older ones are deleted automatically, except the newest one and the one whose restart record says the instance came up with matching content; the first-install snapshot is kept only while there is room.'),
      rollbackTimeoutMs: schemastery.number().min(1000).default(90000)
        .description('Milliseconds the detached watcher waits for the relaunched host before it restores the snapshot.'),
      // The self-starting supervisor: a separate process that brings the host
      // back when it dies. See the "开机自启" section of the settings.
      supervisorMode: schemastery.union(['auto', 'installed', 'external', 'off']).default('auto')
        .description('Who starts this host: auto = nobody decided yet, installed = the supervisor of this plugin, external = your own way, off = no automatic start.'),
      supervisorKind: schemastery.union([
        schemastery.const(''),
        schemastery.const('windows-schtasks'),
        schemastery.const('windows-startup'),
        schemastery.const('systemd-user'),
        schemastery.const('systemd-system'),
      ]).default('')
        .description('Which form of the self-start record was installed (empty = the default of this platform).'),
      supervisorRestartDelayMs: schemastery.number().min(0).default(3000)
        .description('Milliseconds the supervisor waits before it starts the host again after it died.'),
      supervisorRestartDelayMaxMs: schemastery.number().min(0).default(30000)
        .description('The upper bound of that delay: the supervisor backs off further with every failed start, but never longer than this.'),
      supervisorStartTimeoutMs: schemastery.number().min(1000).default(90000)
        .description('Milliseconds the supervisor waits for the host to answer its health route before it restores the snapshot.'),
      supervisorKillGraceMs: schemastery.number().min(0).default(15000)
        .description('Milliseconds the supervisor waits between asking the host to stop and killing it.'),
      supervisorPort: schemastery.number().min(0).default(0)
        .description('The port the supervisor waits for to become free before it starts the host (0 = the port of the current instance).'),
      supervisorAutoInstall: schemastery.boolean().default(false)
        .description('Whether the one-time question may install the supervisor without asking again.'),
      // graceful shutdown ("收工关机"): wait for every conversation, count down, then
      // switch the REAL host machine off (a WSL host shuts Windows down, not the distro)
      showSleepButton: schemastery.boolean().default(true)
        .description('是否在左侧栏最底部、设置按钮旁边显示「收工关机」按钮：关掉之后界面上不再有这个按钮，关机接口也不再被界面调用。'),
      // THE AWAY GATE: while the graceful shutdown is armed the user has left
      // the desk, so a question card would wait for a human who is not there.
      gateOnSleep: schemastery.boolean().default(true)
        .description('收工关机已启动时，拦住「向用户提问」这类工具：把要拍板的问题写进回复正文（标「待你拍板」），不要弹卡等他。关掉之后照常弹卡。'),
      // The countdown length is a DROPDOWN: a union of the offered choices
      // projects into an enum (the settings page renders a select, not a
      // number field). `loose()` keeps an old profile value from breaking
      // the boot — the value is snapped onto a choice in normalizeConfig.
      sleepCountdownSeconds: schemastery.union(COUNTDOWN_CHOICES.map((value) => schemastery.const(value)))
        .default(DEFAULT_COUNTDOWN_SECONDS)
        .loose()
        .description('收工关机的倒计时秒数（下拉框：0 / 10 / 20 / 30 / 60 秒，默认 20；0 表示不倒数、立即关机，但仍会先等所有会话收工）。'),
      sleepCommand: schemastery.string().default('')
        .description('自定义关机命令：留空表示按系统自动识别（Windows / WSL / Linux / macOS），填了就用这条命令代替自动识别。'),
    })
  } catch (error) {
    schemasterySource = `construction-failed: ${String(error)}`
    return undefined
  }
}

export const Config = buildConfigSchema()

/** Every config key and its default; a partial row config is merged over this. */
const DEFAULTS = {
  enabled: true,
  stateFile: '',
  resumeOnBoot: true,
  recoveryDelayMs: 6000,
  maxSessions: 4,
  maxResumeAttempts: 2,
  deferPollMs: 3000,
  deferSoftMs: 300000,
  deferHardMs: 900000,
  deferPolicy: 'auto',
  // default false: never force a restart over a running conversation
  forceRestartWhenBusy: false,
  restartMode: 'app',
  restartCommand: '',
  // The restart helper runs in the BACKGROUND by default since 2026-11-11: no
  // window, no focus steal. A row that already stored `foreground` keeps it.
  restartWindow: 'background',
  relaunchDelaySeconds: 2,
  settleMs: 2000,
  restartGraceMs: DEFAULT_RESTART_GRACE_MS,
  // The upper bound of a queued (unclaimed) inbox message: after this time it
  // is treated as stuck and stops blocking the restart. 0 switches the
  // protection off (the old behaviour: a queued message blocks for ever).
  queuedGraceMs: DEFAULT_QUEUED_GRACE_MS,
  // THE PLUGIN MARKET (2026-11-10): while the market installs or updates a plugin
  // the restart must wait — a half-installed plugin is worse than a late restart.
  marketStatusUrl: '',
  marketProbeTimeoutMs: PROBE_TIMEOUT_MS,
  marketProbeIntervalMs: 1500,
  marketInstallCooldownMs: INSTALL_COOLDOWN_MS,
  marketUnreachableMaxBlockMs: UNREACHABLE_MAX_BLOCK_MS,
  // THE MARKET QUEUE (2026-11-25): the market's own log is the only witness of
  // an update that waits in the browser's queue — the server-side status route
  // reports "idle" while the queue is not idle.
  marketQueueWatch: true,
  marketQueueStaleMs: MARKET_QUEUE_STALE_MS,
  pluginFilesWatch: true,
  pluginFilesStableMs: PLUGIN_FILES_STABLE_MS,
  pluginFilesMaxBlockMs: PLUGIN_FILES_MAX_BLOCK_MS,
  autoReloadPage: true,
  blockManualRestart: true,
  healthPath: '/__dsh_autorestart/health',
  continuationText: '',
  // Pre-restart snapshot + automatic rollback. The plugin copies the profile
  // configuration (and, unless disabled, the installed plugin tree) before every
  // restart; when the relaunched host never answers its health route, the
  // detached watcher puts the snapshot back and launches the host again.
  backupOnRestart: true,
  backupIncludePlugins: true,
  // The file budget of the pre-restart comparison (see the schema above). The
  // comparison leaves a plugin's own `node_modules` out, so a real profile sits
  // around a thousand files; this ceiling only matters for a profile far bigger
  // than that.
  maxCompareFiles: 20000,
  maxBackups: DEFAULT_MAX_BACKUPS,
  // THE PLUGIN WATCH (2026-11-01): after the host has settled, take one reading
  // of what the loaded plugins actually provide (tools, interface modules,
  // registered packages) and compare it with the previous reading. It reports
  // only what is NO LONGER there - a new plugin is not news.
  watchEnabled: true,
  watchDelayMs: 8000,
  rollbackTimeoutMs: 90000,
  // How long the restart command may run before the plugin stops waiting for
  // it, and how long ONE restore step may take before the watcher gives up.
  restartCommandTimeoutMs: DEFAULT_COMMAND_TIMEOUT_MS,
  rollbackCopyTimeoutMs: DEFAULT_ROLLBACK_COPY_TIMEOUT_MS,
  // The self-starting supervisor.
  supervisorMode: 'auto',
  supervisorKind: '',
  supervisorRestartDelayMs: 3000,
  supervisorRestartDelayMaxMs: 30000,
  supervisorStartTimeoutMs: 90000,
  supervisorKillGraceMs: 15000,
  supervisorPort: 0,
  supervisorAutoInstall: false,
  // Graceful shutdown ("收工关机"): the button at the foot of the left sidebar,
  // the countdown before the machine is switched off and the optional custom
  // shutdown command (empty = the host is detected automatically).
  showSleepButton: true,
  // The away gate: while the shutdown is armed the user is away, so a card
  // would wait for a human who is not there.
  gateOnSleep: true,
  sleepCountdownSeconds: DEFAULT_COUNTDOWN_SECONDS,
  sleepCommand: '',
  // THE RECOVERY PARTICIPANTS (2026-12-13, restart cycle, step 5).
  //
  // The switch says whether the participants are CALLED - and nothing else.
  // The service (`continuumRecovery`) is registered and the broadcast
  // (`continuum/recovered`) happens either way, so a plugin that is installed
  // can register itself long before anybody turns the switch on. A switch
  // that also unregistered the service would make "installed" mean
  // "invisible".
  recoveryParticipants: { enabled: false },
  // THE BUILT-IN AGENT-TEAMS RECOVERY (2026-12-13, t16). The default is the
  // middle mode: resume what the restart broke, and nothing else. `off` keeps
  // the old manual behaviour; `always` would undo a pause the user asked for.
  agentTeamsResume: 'interrupted-only',
}

/** Merge a loader row config over {@link DEFAULTS}, dropping wrong-typed values. */
function normalizeConfig(raw) {
  const config = { ...DEFAULTS }
  if (raw === null || typeof raw !== 'object') return config
  for (const key of Object.keys(DEFAULTS)) {
    const value = raw[key]
    if (value === undefined) continue
    if (typeof value === typeof DEFAULTS[key]) config[key] = value
  }
  // Optional recovery knobs: they are not part of the published default set,
  // so they only appear when the row config sets them.
  for (const key of ['recoveryBatchDelayMs', 'resumeRetryDelayMs']) {
    const value = raw[key]
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) config[key] = value
  }
  if (config.deferPolicy !== 'auto' && config.deferPolicy !== 'wait') config.deferPolicy = 'auto'
  if (config.restartMode !== 'app' && config.restartMode !== 'command') config.restartMode = 'app'
  // THE RECOVERY PARTICIPANTS (2026-12-13, step 5).
  //
  // The row may set the object as a whole or only its switch; a wrong shape
  // falls back to the documented default (off) instead of breaking the boot.
  const participants = raw.recoveryParticipants
  config.recoveryParticipants = {
    enabled: participants !== null
      && typeof participants === 'object'
      && participants.enabled === true,
  }
  // THE BUILT-IN AGENT-TEAMS RECOVERY (2026-12-13, t16). ONE normalizer
  // (lib/agent-teams-recovery.js) decides what a value means; a typo falls back
  // to the DEFAULT, not to `off` - a row that names the feature must not be
  // read as "turn it off".
  config.agentTeamsResume = normalizeAgentTeamsResume(raw.agentTeamsResume)
  // THE WINDOW MODE FALLS BACK, IT NEVER THROWS (user decision, 2026-11-09;
  // the fallback became BACKGROUND on 2026-11-11): only an explicitly stored
  // `foreground` keeps the visible window — anything else (a hand-edited row,
  // a missing value) is the background behaviour, so a restart is never
  // launched by accident.
  config.restartWindow = config.restartWindow === 'foreground' ? 'foreground' : 'background'
  const watchDelay = Number(config.watchDelayMs)
  config.watchDelayMs = Number.isFinite(watchDelay) && watchDelay >= 0 ? Math.trunc(watchDelay) : 8000
  const maxBackups = Number(config.maxBackups)
  config.maxBackups = Number.isFinite(maxBackups) && maxBackups >= 1 ? Math.trunc(maxBackups) : DEFAULT_MAX_BACKUPS
  const rollbackTimeout = Number(config.rollbackTimeoutMs)
  config.rollbackTimeoutMs =
    Number.isFinite(rollbackTimeout) && rollbackTimeout >= 1000 ? Math.trunc(rollbackTimeout) : 90000
  // How long the restart command may run, and how long ONE restore step may
  // take. Both are bounded, so neither a hung command nor a hung `robocopy`
  // can hold the restart for ever.
  const commandTimeout = Number(config.restartCommandTimeoutMs)
  config.restartCommandTimeoutMs =
    Number.isFinite(commandTimeout) && commandTimeout >= 1000 ? Math.trunc(commandTimeout) : DEFAULT_COMMAND_TIMEOUT_MS
  const copyTimeout = Number(config.rollbackCopyTimeoutMs)
  config.rollbackCopyTimeoutMs =
    Number.isFinite(copyTimeout) && copyTimeout >= 1000 ? Math.trunc(copyTimeout) : DEFAULT_ROLLBACK_COPY_TIMEOUT_MS
  // The supervisor knobs: a wrong value must not break the boot, it falls back
  // to the documented default.
  if (!['auto', 'installed', 'external', 'off'].includes(config.supervisorMode)) config.supervisorMode = 'auto'
  if (!['', 'windows-schtasks', 'windows-startup', 'systemd-user', 'systemd-system'].includes(config.supervisorKind)) {
    config.supervisorKind = ''
  }
  const supervisorDelay = Number(config.supervisorRestartDelayMs)
  config.supervisorRestartDelayMs = Number.isFinite(supervisorDelay) && supervisorDelay >= 0 ? Math.trunc(supervisorDelay) : 3000
  const supervisorDelayMax = Number(config.supervisorRestartDelayMaxMs)
  config.supervisorRestartDelayMaxMs =
    Number.isFinite(supervisorDelayMax) && supervisorDelayMax >= 0 ? Math.trunc(supervisorDelayMax) : 30000
  const supervisorStartTimeout = Number(config.supervisorStartTimeoutMs)
  config.supervisorStartTimeoutMs =
    Number.isFinite(supervisorStartTimeout) && supervisorStartTimeout >= 1000 ? Math.trunc(supervisorStartTimeout) : 90000
  const supervisorKillGrace = Number(config.supervisorKillGraceMs)
  config.supervisorKillGraceMs =
    Number.isFinite(supervisorKillGrace) && supervisorKillGrace >= 0 ? Math.trunc(supervisorKillGrace) : 15000
  const supervisorPort = Number(config.supervisorPort)
  config.supervisorPort = Number.isFinite(supervisorPort) && supervisorPort >= 0 ? Math.trunc(supervisorPort) : 0
  if (typeof config.supervisorAutoInstall !== 'boolean') config.supervisorAutoInstall = false
  // The countdown of the graceful shutdown is one of the offered choices: a
  // profile that still carries an old value (15, 45, …) is snapped onto the
  // nearest one instead of breaking, and 0 means "no countdown at all".
  config.sleepCountdownSeconds = snapCountdownChoice(config.sleepCountdownSeconds)
  // The restart reserve is one of the offered choices as well: a hand-edited
  // profile value is snapped onto the nearest one instead of breaking.
  config.restartGraceMs = snapGraceChoice(config.restartGraceMs, DEFAULT_RESTART_GRACE_MS)
  // The upper bound of a queued message is a plain number: a wrong or negative
  // value falls back to the default, and 0 switches the protection off.
  config.queuedGraceMs = normalizeQueuedGraceMs(config.queuedGraceMs)
  if (typeof config.marketStatusUrl !== 'string') config.marketStatusUrl = ''
  config.marketStatusUrl = config.marketStatusUrl.trim()
  const probeTimeout = Number(config.marketProbeTimeoutMs)
  config.marketProbeTimeoutMs = Number.isFinite(probeTimeout) && probeTimeout > 0
    ? Math.min(Math.trunc(probeTimeout), PROBE_TIMEOUT_MS)
    : PROBE_TIMEOUT_MS
  const probeInterval = Number(config.marketProbeIntervalMs)
  config.marketProbeIntervalMs = Number.isFinite(probeInterval) && probeInterval >= 0
    ? Math.trunc(probeInterval)
    : 1500
  const installCooldown = Number(config.marketInstallCooldownMs)
  config.marketInstallCooldownMs = Number.isFinite(installCooldown) && installCooldown >= 0
    ? Math.trunc(installCooldown)
    : INSTALL_COOLDOWN_MS
  // THE SILENT MARKET (2026-11-11): how long a remembered "the market is
  // installing" answer may hold the host while the status route cannot be
  // reached. It is an UPPER BOUND, never a blank cheque: after it the market
  // counts as not installing.
  const unreachableMax = Number(config.marketUnreachableMaxBlockMs)
  config.marketUnreachableMaxBlockMs = Number.isFinite(unreachableMax) && unreachableMax >= 0
    ? Math.trunc(unreachableMax)
    : UNREACHABLE_MAX_BLOCK_MS
  // THE MARKET QUEUE (2026-11-25). A hand-edited profile row must not be able
  // to break the watch: the switch falls back to "watch", and the bound falls
  // back to the default — the same rule the schema states. A broken value can
  // therefore never turn into a blocker that never ends.
  if (typeof config.marketQueueWatch !== 'boolean') config.marketQueueWatch = true
  const queueStale = Number(config.marketQueueStaleMs)
  config.marketQueueStaleMs = Number.isFinite(queueStale) && queueStale >= 0
    ? Math.trunc(queueStale)
    : MARKET_QUEUE_STALE_MS
  // THE PLUGIN-FILES WATCHDOG (2026-11-11). A hand-edited profile row must not
  // be able to break the watchdog: the switch falls back to "watch", and the two
  // durations are clamped to whole milliseconds that are not negative — the
  // same rule the schema states.
  if (typeof config.pluginFilesWatch !== 'boolean') config.pluginFilesWatch = true
  const filesStable = Number(config.pluginFilesStableMs)
  config.pluginFilesStableMs = Number.isFinite(filesStable) && filesStable >= 0
    ? Math.trunc(filesStable)
    : PLUGIN_FILES_STABLE_MS
  const filesMaxBlock = Number(config.pluginFilesMaxBlockMs)
  config.pluginFilesMaxBlockMs = Number.isFinite(filesMaxBlock) && filesMaxBlock >= 0
    ? Math.trunc(filesMaxBlock)
    : PLUGIN_FILES_MAX_BLOCK_MS
  if (typeof config.sleepCommand !== 'string') config.sleepCommand = ''
  if (typeof config.showSleepButton !== 'boolean') config.showSleepButton = true
  // The away gate is ON unless it is explicitly switched off: a wrong value
  // must never open the gate by accident.
  if (typeof config.gateOnSleep !== 'boolean') config.gateOnSleep = true
  return config
}

/** Resolve the health-route path (shared by the route and the restart gate URL). */
function resolveHealthPath(config) {
  return typeof config.healthPath === 'string' && config.healthPath.startsWith('/')
    ? config.healthPath
    : '/__dsh_autorestart/health'
}

/**
 * Resolve the park-route path: a sibling of the health route, under the same
 * prefix (the health path without its last segment).
 *
 * @param {object} config
 * @returns {string}
 */
function resolveParkPath(config) {
  const healthPath = resolveHealthPath(config)
  const index = healthPath.lastIndexOf('/')
  const prefix = index > 0 ? healthPath.slice(0, index) : '/__dsh_autorestart'
  return `${prefix}/park`
}

/**
 * Resolve the recovery-route path: a sibling of the health route, under the same
 * prefix (`POST /recover` retries the boot recovery for the pending sessions).
 *
 * @param {object} config
 * @returns {string}
 */
function resolveRecoverPath(config) {
  const healthPath = resolveHealthPath(config)
  const index = healthPath.lastIndexOf('/')
  const prefix = index > 0 ? healthPath.slice(0, index) : '/__dsh_autorestart'
  return `${prefix}/recover`
}

/**
 * Resolve the handoff-route path: a sibling of the health route, under the same
 * prefix (`POST /handoff` hands an over-limit session off to a fresh session).
 *
 * @param {object} config
 * @returns {string}
 */
function resolveHandoffPath(config) {
  const healthPath = resolveHealthPath(config)
  const index = healthPath.lastIndexOf('/')
  const prefix = index > 0 ? healthPath.slice(0, index) : '/__dsh_autorestart'
  return `${prefix}/handoff`
}

/**
 * Resolve the manual-rollback route path: a sibling of the health route, under
 * the same prefix (`POST /rollback-to` restores ONE backup the user picked).
 *
 * @param {object} config
 * @returns {string}
 */
function resolveManualRollbackPath(config) {
  const healthPath = resolveHealthPath(config)
  const index = healthPath.lastIndexOf('/')
  const prefix = index > 0 ? healthPath.slice(0, index) : '/__dsh_autorestart'
  return `${prefix}/rollback-to`
}

/**
 * Resolve the single-plugin restore path: a sibling of the health route, under
 * the same prefix (`POST /plugin-restore` puts ONE failed plugin back from the
 * last known-good backup — the button in the popup).
 *
 * @param {object} config
 * @returns {string}
 */
function resolvePluginRestorePath(config) {
  const healthPath = resolveHealthPath(config)
  const index = healthPath.lastIndexOf('/')
  const prefix = index > 0 ? healthPath.slice(0, index) : '/__dsh_autorestart'
  return `${prefix}/plugin-restore`
}

/**
 * The read-only inventory route: `GET <prefix>/plugin-inventory`.
 *
 * Same prefix as the health and restore routes, so the browser has one base to
 * remember. It writes nothing — the settings page reads it, the human decides,
 * and `POST <prefix>/plugin-restore` performs the one write.
 *
 * @param {object} config
 * @returns {string}
 */
const PLUGIN_WATCH_FILE = 'plugin-watch.json'

function resolvePluginWatchPath(config) {
  const healthPath = resolveHealthPath(config)
  const index = healthPath.lastIndexOf('/')
  const prefix = index > 0 ? healthPath.slice(0, index) : '/__dsh_autorestart'
  return prefix + '/plugin-watch'
}

function readPluginWatchReport(stateDir) {
  try {
    const raw = fs.readFileSync(path.join(stateDir, PLUGIN_WATCH_FILE), 'utf8')
    const parsed = JSON.parse(raw)
    return parsed !== null && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

/**
 * ONE READING: compare what is visible now with the previous reading, then
 * OVERWRITE it. Only one history entry is kept on purpose - this is a
 * "what changed since last boot" question, not a time series.
 *
 * Returns the comparison, or null when the watch is switched off.
 * Never throws: this runs on the boot path.
 */
function runPluginWatchOnce(ctx, runtime, config) {
  try {
    if (config.watchEnabled !== true) return null
    const stateDir = resolveStateDir(config)
    const previous = readPluginWatchReport(stateDir)
    // Every service is handed over as it is; the collector turns a missing one
    // into null for THAT layer only, so one absent service never hides the rest.
    const current = collectCapabilities(ctx, { now: Date.now() })
    const comparison = compareCapabilities(previous, current)
    try {
      fs.mkdirSync(stateDir, { recursive: true })
      fs.writeFileSync(
        path.join(stateDir, PLUGIN_WATCH_FILE),
        JSON.stringify({ ...current, comparison, disappeared: listDisappearances(comparison) }),
        'utf8',
      )
    } catch (error) {
      runtime.log.warn('the plugin watch could not save its reading:', String(error))
    }
    return comparison
  } catch (error) {
    // The watch is a convenience; it must never take the plugin down with it.
    try {
      runtime.log.warn('the plugin watch failed to run:', String(error))
    } catch {}
    return null
  }
}

/**
 * Run the watch once, LATE. Plugins load in an arbitrary order, so reading
 * immediately would report "not loaded yet" as "disappeared".
 *
 * The timer is unref'ed: without that the process cannot exit while it waits,
 * which would hang the host and every test run.
 */
function schedulePluginWatch(ctx, runtime, config) {
  try {
    if (config.watchEnabled !== true) return null
    const delay = Number(config.watchDelayMs)
    const waitMs = Number.isFinite(delay) && delay >= 0 ? Math.trunc(delay) : 8000
    const timer = setTimeout(() => { runPluginWatchOnce(ctx, runtime, config) }, waitMs)
    if (timer && typeof timer.unref === 'function') timer.unref()
    return timer
  } catch (error) {
    try {
      runtime.log.warn('the plugin watch could not be scheduled:', String(error))
    } catch {}
    return null
  }
}

/**
 * GET <prefix>/plugin-watch - the last reading, as plain facts.
 *
 * The payload describes WHAT IS NO LONGER VISIBLE. It never says a plugin is
 * broken or that something failed: this layer cannot know that, and saying it
 * would be a guess dressed up as a finding.
 */
function buildPluginWatchRoute(ctx, runtime, config) {
  const routePath = resolvePluginWatchPath(config)
  return {
    kind: 'exact',
    path: routePath,
    // ANONYMOUS: this route is read-only and is read by LOCAL processes that
    // carry no cookie. The check below is the second line of defence, and it
    // asks the same question as `routeAllowed` (2026-12-13).
    // THE HOST GIVES AN ANONYMOUS ROUTE NO PEER: an 'anonymous' request is
    // never authenticated (dsh-client-connection/lib/index.js:394), so the
    // peer is undefined (dsh-host-webserver/lib/index.js:663) and a peer
    // branch would be dead code.
    // THE RULE DIFFERS BY HOST (2026-12-12): on the NEW host (0.3.0-rc.1) the
    // web server reads `auth` and does NOT authenticate an anonymous route, so
    // the check below is the WHOLE gate — only this machine may read it. On the
    // OLD host (0.2.2-rc.2) the web server IGNORES `auth`, so the rule is the
    // one of 1.2.3: the loopback OR a request the host's connection service
    // admits — a signed-in remote browser is let through, because the hosted
    // `dsh web` interface reads these routes from the browser. See
    // `routeAllowed`.
    // THE CHECK BELOW IS THE SECOND LINE OF DEFENCE, AND IT USES THE SAME RULE
    // AS `routeAllowed` (2026-12-13): the gate of the registration wraps every
    // request of this route first, and this check asks the very same question
    // again — so the two can never disagree about who may pass. A check that
    // only knew the loopback would refuse a remote browser the host had
    // already admitted, which is what 1.2.3 did NOT do.
    auth: 'anonymous',
    handler: (req, res) => {
      if (!routeAllowed(ctx, req, 'anonymous')) {
        res.statusCode = 403
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.end('{"ok":false,"error":"loopback-only"}')
        return
      }
      const answer = (payload, status = 200) => {
        res.statusCode = status
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.setHeader('cache-control', 'no-store')
        res.end(JSON.stringify(payload))
      }
      if (req && req.method && req.method !== 'GET') {
        res.statusCode = 405
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.setHeader('allow', 'GET')
        res.end('{"ok":false,"error":"method-not-allowed"}')
        return
      }
      try {
        if (config.watchEnabled !== true) {
          answer({ ok: true, available: false, reason: 'watch-disabled' })
          return
        }
        const saved = readPluginWatchReport(resolveStateDir(config))
        if (saved === null || !Number.isFinite(Number(saved.at))) {
          answer({ ok: true, available: false, reason: 'no-reading-yet' })
          return
        }
        const comparison = saved.comparison !== null && typeof saved.comparison === 'object'
          ? saved.comparison
          : { at: Number(saved.at), layers: {}, removedTotal: 0, hasDisappearances: false }
        answer({
          ok: true,
          available: true,
          at: Number(saved.at),
          atLocal: new Date(Number(saved.at)).toISOString(),
          layers: comparison.layers !== null && typeof comparison.layers === 'object' ? comparison.layers : {},
          disappeared: Array.isArray(saved.disappeared) ? saved.disappeared : [],
          removedTotal: Number.isFinite(Number(comparison.removedTotal)) ? Number(comparison.removedTotal) : 0,
          hasDisappearances: comparison.hasDisappearances === true,
        })
      } catch (error) {
        answer({ ok: true, available: false, reason: 'unreadable' })
      }
    },
  }
}

function resolvePluginInventoryPath(config) {
  const healthPath = resolveHealthPath(config)
  const index = healthPath.lastIndexOf('/')
  const prefix = index > 0 ? healthPath.slice(0, index) : '/__dsh_autorestart'
  return `${prefix}/plugin-inventory`
}

/**
 * The answer of one restore attempt, in the wire shape the popup reads.
 *
 * Every failure is an HTTP 200 with `ok:false` and a `reason`: "no backup for
 * this plugin" is an ANSWER, not a server error, and a browser that gets a 500
 * cannot tell it apart from a crashed host.
 *
 * @param {object} result
 * @returns {object}
 */
export function pluginRestorePayload(result) {
  const source = result && typeof result === 'object' ? result : {}
  return {
    ok: source.ok === true,
    plugin: typeof source.plugin === 'string' ? source.plugin : null,
    mode: typeof source.mode === 'string' ? source.mode : null,
    restoredFrom: typeof source.restoredFrom === 'string' ? source.restoredFrom : null,
    restoredAt: Number.isFinite(Number(source.restoredAt)) ? Math.trunc(Number(source.restoredAt)) : null,
    backupKind: typeof source.backupKind === 'string' ? source.backupKind : null,
    needsRestart: source.needsRestart === true,
    changed: source.changed === true,
    evidence: source.evidence && typeof source.evidence === 'object'
      ? {
        renamedFrom: typeof source.evidence.renamedFrom === 'string' ? source.evidence.renamedFrom : null,
        renamedTo: typeof source.evidence.renamedTo === 'string' ? source.evidence.renamedTo : null,
      }
      : null,
    at: Number.isFinite(Number(source.at)) ? Math.trunc(Number(source.at)) : null,
    atIso: typeof source.atIso === 'string' ? source.atIso : null,
    reason: typeof source.reason === 'string' ? source.reason : '',
  }
}

/**
 * Resolve the choice-route path: a sibling of the health route, under the same
 * prefix (`POST /choice` persists the one-time install choice of the user).
 *
 * @param {object} config
 * @returns {string}
 */
function resolveChoicePath(config) {
  const healthPath = resolveHealthPath(config)
  const index = healthPath.lastIndexOf('/')
  const prefix = index > 0 ? healthPath.slice(0, index) : '/__dsh_autorestart'
  return `${prefix}/choice`
}

/**
 * Resolve the backup-limit-route path: a sibling of the health route, under the
 * same prefix (`POST /backup-limit` writes the "how many copies to keep" answer
 * and applies it immediately).
 *
 * @param {object} config
 * @returns {string}
 */
function resolveBackupLimitPath(config) {
  const healthPath = resolveHealthPath(config)
  const index = healthPath.lastIndexOf('/')
  const prefix = index > 0 ? healthPath.slice(0, index) : '/__dsh_autorestart'
  return `${prefix}/backup-limit`
}

/**
 * Resolve the supervisor-route path: a sibling of the health route, under the
 * same prefix (`POST /supervisor` installs, uninstalls and reports the
 * self-starting supervisor).
 *
 * @param {object} config
 * @returns {string}
 */
function resolveSupervisorPath(config) {
  const healthPath = resolveHealthPath(config)
  const index = healthPath.lastIndexOf('/')
  const prefix = index > 0 ? healthPath.slice(0, index) : '/__dsh_autorestart'
  return `${prefix}/supervisor`
}

/**
 * Resolve the rescue-icon-route path: a sibling of the health route, under the
 * same prefix (`POST /rescue-icon` records the answer of the one-time question
 * about the rescue button on the desktop, and installs it on demand).
 *
 * @param {object} config
 * @returns {string}
 */
function resolveRescueIconPath(config) {
  const healthPath = resolveHealthPath(config)
  const index = healthPath.lastIndexOf('/')
  const prefix = index > 0 ? healthPath.slice(0, index) : '/__dsh_autorestart'
  return `${prefix}/rescue-icon`
}

/**
 * Resolve the sleep-route path: a sibling of the health route, under the same
 * prefix (`GET /sleep` reports the state of the graceful sleep, `POST /sleep`
 * arms or cancels it).
 *
 * @param {object} config
 * @returns {string}
 */
function resolveSleepPath(config) {
  const healthPath = resolveHealthPath(config)
  const index = healthPath.lastIndexOf('/')
  const prefix = index > 0 ? healthPath.slice(0, index) : '/__dsh_autorestart'
  return `${prefix}/sleep`
}

/**
 * Resolve the cancel-route path: a sibling of the health route, under the same
 * prefix (`POST /cancel` withdraws ONE session's own restart request).
 *
 * @param {object} config
 * @returns {string}
 */
function resolveCancelPath(config) {
  const healthPath = resolveHealthPath(config)
  const index = healthPath.lastIndexOf('/')
  const prefix = index > 0 ? healthPath.slice(0, index) : '/__dsh_autorestart'
  return `${prefix}/cancel`
}

/**
 * Resolve the announcements-route path: a sibling of the health route, under
 * the same prefix (`GET /announcements` reports the feature announcements the
 * user has not seen yet, `POST /announcements` records that it saw one).
 *
 * @param {object} config
 * @returns {string}
 */
function resolveAnnouncementsPath(config) {
  const healthPath = resolveHealthPath(config)
  const index = healthPath.lastIndexOf('/')
  const prefix = index > 0 ? healthPath.slice(0, index) : '/__dsh_autorestart'
  return `${prefix}/announcements`
}

/**
 * Resolve the path of the ONE-TIME LEFTOVER ROUTE: a sibling of the health
 * route, under the same prefix.
 *
 * `GET /shell-backups` reports how many leftovers there are (and whether the
 * user has to be asked at all), `POST /shell-backups` carries out one of the
 * two answers: clean them up, or "I will handle them myself".
 *
 * @param {object} config
 * @returns {string}
 */
function resolveShellBackupsPath(config) {
  const healthPath = resolveHealthPath(config)
  const index = healthPath.lastIndexOf('/')
  const prefix = index > 0 ? healthPath.slice(0, index) : '/__dsh_autorestart'
  return `${prefix}/shell-backups`
}

/**
 * The blocking sessions with the reason each one blocks: a session that is
 * held by an armed goal reports `goal-active` (that goal can be disarmed), a
 * goal whose round budget is spent reports `goal-exhausted`, and the original
 * busy reason is kept as `busyReason`.
 *
 * Never throws: a goal lookup must never break a status report.
 *
 * @param {object} runtime
 * @param {any} blockedBy
 * @returns {any[]}
 */
function goalAwareBlockingDetails(runtime, blockedBy) {
  const list = Array.isArray(blockedBy) ? blockedBy : []
  const reasons = new Map()
  try {
    const { disarms, reported } = selectGoalDisarms(list, {
      getGoal: (sessionId) => runtime.goalFor(sessionId),
      disarmedGoals: runtime.disarmedGoalRecords(),
      parkedGoals: runtime.parkedGoalRecords(),
    })
    for (const item of disarms) reasons.set(item.sessionId, GOAL_BLOCK_REASONS.ACTIVE)
    for (const item of reported) reasons.set(item.sessionId, item.reason)
  } catch {
    // A goal lookup must never break the status report.
  }
  return list.map((entry) => {
    if (!entry || typeof entry !== 'object') return entry
    const reason = reasons.get(entry.sessionId)
    if (!reason) return entry
    return { ...entry, busyReason: entry.reason, reason }
  })
}

/**
 * The goal records this plugin keeps, in both shapes: the current disarmed-goal
 * records (`goalId` / `disarmedAt` / `resumedAt`, written by
 * `ctx.goals.disarm`) and the LEGACY parked-goal records written by the
 * previous pause-based build (`goalId` / `parkedAt` / `resumedAt`).
 *
 * The status field is still called `parkedGoals` so an older client keeps
 * working; `kind` tells the two shapes apart.
 *
 * `thisBoot` says that THIS run produced the record. The records live for
 * ever in the state file, so the client cannot tell them apart on its own:
 * the client has no boot time, the Host has one (the state carries
 * `bootStartedAt`). The flag is read-only — it changes no record, writes
 * nothing and touches no state field.
 *
 * @param {object} runtime
 * @returns {{sessionId: string, kind: 'disarmed'|'parked', goalId: string|null, disarmedAt: number|null, parkedAt: number|null, resumedAt: number|null, resumed: boolean, tookBackAt: number|null, reason: string|null, thisBoot: boolean}[]}
 */
function parkedGoalList(runtime) {
  const out = []
  // WHEN THIS RUN STARTED. The state carries it (`beginBoot` writes it), and
  // a record made at or after that moment belongs to this run.
  const bootStartedAt = runtime && runtime.state && Number.isFinite(runtime.state.bootStartedAt)
    ? runtime.state.bootStartedAt
    : null
  const collect = (records, kind, atKey) => {
    for (const [sessionId, record] of Object.entries(records || {})) {
      if (!record || typeof record !== 'object') continue
      // WHEN the record was made: the disarmed-goal records carry `disarmedAt`,
      // the legacy ones the `parkedAt` of their own shape.
      const madeAt = kind === 'disarmed'
        ? (Number.isFinite(record.disarmedAt) ? record.disarmedAt : null)
        : (Number.isFinite(record[atKey]) ? record[atKey] : null)
      out.push({
        sessionId,
        kind,
        goalId: record.goalId != null ? String(record.goalId) : null,
        disarmedAt: kind === 'disarmed' && Number.isFinite(record.disarmedAt) ? record.disarmedAt : null,
        parkedAt: kind === 'parked' && Number.isFinite(record[atKey]) ? record[atKey] : null,
        resumedAt: record.resumedAt != null ? record.resumedAt : null,
        resumed: record.resumedAt != null,
        // THE USER GAVE THE GOAL BACK (bug, 2026-11-13): the plugin does not
        // take such a goal away a second time in this cycle, and the interface
        // says so.
        tookBackAt: record.tookBackAt != null ? record.tookBackAt : null,
        // WHO DISARMED THE GOAL. The plugin disarms a goal for the restart
        // ('restart-queued' / 'restart-blocking'), the user stops it by hand
        // ('manual-park'), and the records of the old builds carry no reason at
        // all (null). The interface counts only the goals the plugin parked, so
        // this field has to travel with the record all the way out.
        reason: record.reason != null ? String(record.reason) : null,
        // THIS RUN parked it (the capsule counts only these).
        thisBoot: bootStartedAt != null && madeAt != null && madeAt >= bootStartedAt,
      })
    }
  }
  collect(runtime.disarmedGoalRecords(), 'disarmed', 'disarmedAt')
  collect(runtime.parkedGoalRecords(), 'parked', 'parkedAt')
  return out
}

/**
 * The self-reported outcome of the last recovery attempt, per session, plus the
 * sessions that can still be recovered. Used by `continuum_status` and by the
 * `?state=1` route so a stuck recovery is visible without reading the log.
 *
 * @param {object} state
 * @returns {{sessionId: string, action: string|null, detail: string|null, pending: boolean, attempts: number, error: string|null}[]}
 */
function recoveryList(state) {
  const out = []
  try {
    const sessions = state && typeof state === 'object' && state.sessions && typeof state.sessions === 'object'
      ? state.sessions
      : {}
    for (const [sessionId, entry] of Object.entries(sessions)) {
      if (!entry || typeof entry !== 'object') continue
      if (entry.lastRecoveryAction == null && entry.pendingResume !== true) continue
      out.push({
        sessionId: typeof entry.sessionId === 'string' && entry.sessionId ? entry.sessionId : sessionId,
        action: entry.lastRecoveryAction != null ? String(entry.lastRecoveryAction) : null,
        detail: entry.lastRecoveryDetail != null ? String(entry.lastRecoveryDetail) : null,
        pending: entry.pendingResume === true,
        attempts: Number.isFinite(entry.resumeAttempts) ? entry.resumeAttempts : 0,
        error: entry.lastResumeError != null ? String(entry.lastResumeError) : null,
      })
    }
  } catch {}
  return out
}

/**
 * The per-session handoff / context-overflow diagnostics of the checkpoint.
 *
 * Both records are the durable "this session outgrew the model window" markers:
 * a handed-off session was replaced by a fresh one, an over-limit session is
 * refused by the automatic resume path. `recoverableSessions` skips both, so the
 * status has to report them from the raw entries or they would be invisible.
 *
 * @param {object} state
 * @param {{ limit?: number }} [options]
 * @returns {{sessionId: string, handedOffTo: string|null, handoffAt: number|null, carriedChars: number|null, handedOff: boolean, overContextLimit: boolean, contextOverflow: object|null, lastRecoveryAction: string|null, lastRecoveryDetail: string|null}[]}
 */
function diagnosticSessions(state, { limit = 50 } = {}) {
  const out = []
  try {
    const sessions = state && typeof state === 'object' && state.sessions && typeof state.sessions === 'object'
      ? state.sessions
      : {}
    for (const [sessionId, entry] of Object.entries(sessions)) {
      if (!entry || typeof entry !== 'object') continue
      const handoff = entry.handoff && typeof entry.handoff === 'object' ? entry.handoff : null
      const overflow = entry.contextOverflow && typeof entry.contextOverflow === 'object'
        && entry.contextOverflow.over === true
        ? entry.contextOverflow
        : null
      if (handoff === null && overflow === null) continue
      out.push({
        sessionId: typeof entry.sessionId === 'string' && entry.sessionId ? entry.sessionId : sessionId,
        handedOff: handoff !== null,
        handedOffTo: handoff && typeof handoff.handedOffTo === 'string' ? handoff.handedOffTo : null,
        handoffAt: handoff && Number.isFinite(handoff.handoffAt) ? handoff.handoffAt : null,
        carriedChars: handoff && Number.isFinite(handoff.carriedChars) ? handoff.carriedChars : null,
        overContextLimit: overflow !== null,
        contextOverflow: overflow === null ? null : {
          inputTokens: Number.isFinite(overflow.inputTokens) ? overflow.inputTokens : null,
          contextWindow: Number.isFinite(overflow.contextWindow) ? overflow.contextWindow : null,
          detail: typeof overflow.detail === 'string' ? overflow.detail : null,
          detectedAt: Number.isFinite(overflow.detectedAt) ? overflow.detectedAt : null,
        },
        lastRecoveryAction: entry.lastRecoveryAction != null ? String(entry.lastRecoveryAction) : null,
        lastRecoveryDetail: entry.lastRecoveryDetail != null ? String(entry.lastRecoveryDetail) : null,
      })
      if (out.length >= limit) break
    }
  } catch {}
  return out
}

/** Resolve the durable checkpoint path. */
function resolveStateFile(config) {
  if (typeof config.stateFile === 'string' && config.stateFile.trim() !== '') {
    return path.resolve(config.stateFile)
  }
  const home = process.env.DSH_HOME && process.env.DSH_HOME.trim() !== ''
    ? process.env.DSH_HOME
    : path.join(os.homedir(), '.dsh')
  const resolved = path.join(home, 'storages', 'dsh-autorestart', 'state.json')
  assertNotTheRealUserStateFileUnderTest(resolved)
  return resolved
}

/**
 * REFUSE TO LET A TEST RUN WRITE INTO THE REAL USER STATE DIRECTORY (2026-11-03).
 *
 * A test that forgot to pass `stateFile` fell through to the default above and wrote
 * the machine's own `access.json` / `watchdog-ready.json` - with the test's fake port
 * (1234) in them. The watchdog reads that port to decide whether the host is alive, so
 * a test run could leave it probing a port that does not exist. Same class of accident
 * as the desktop shortcut one (`isInsideTempDir` in lib/rescue-paths.js).
 *
 * This is LOUD on purpose: a silent skip would hide the missing `stateFile` for ever.
 *
 * @param {string} resolved the state file the default rules produced
 */
function assertNotTheRealUserStateFileUnderTest(resolved) {
  if (!process.env.NODE_TEST_CONTEXT) return
  // READ ONCE AT MODULE LOAD, NOT NOW: a test is allowed to redirect the home
  // directory (`USERPROFILE` / `HOME`) to imitate another machine, and reading that
  // redirect here would move BOTH sides of the comparison to the test's own fake
  // home - the guard would then fire on a harmless write. The value below is
  // captured when this module is imported, before any test body can change it.
  const homedir = REAL_USER_HOME_AT_LOAD
  if (homedir === '') return
  const real = path.join(homedir, '.dsh', 'storages', 'dsh-autorestart', 'state.json')
  const normal = (value) => path.resolve(value).replace(/[\\/]+$/, '').toLowerCase()
  if (normal(resolved) !== normal(real)) return
  throw new Error(
    'refusing to use the REAL user state directory while running tests: '
    + real
    + ' - pass an explicit stateFile (a temporary directory) instead. '
    + 'Writing here would overwrite the user\'s access.json / watchdog-ready.json '
    + 'with the fake port a test uses, and the watchdog would then probe the wrong port.',
  )
}

/** The real user home as it was when this module loaded (see the guard above). */
const REAL_USER_HOME_AT_LOAD = (() => {
  try {
    return typeof os.homedir === 'function' ? os.homedir() : ''
  } catch {
    return ''
  }
})()

/**
 * The directory the plugin owns its durable state in.
 *
 * It is the directory of the checkpoint file, so a custom `stateFile` moves the
 * whole state directory with it (the backups live next to it as well).
 *
 * @param {object} config
 * @returns {string}
 */
function resolveStateDir(config) {
  return path.dirname(resolveStateFile(config))
}

/**
 * The file the DEGRADED choice path writes to.
 *
 * It is only used when the official `configEditor` service is unavailable: the
 * profile configuration stays the single source of truth, and this file is the
 * last-resort record of a choice the Host could not persist yet.
 */
const INSTALL_CHOICE_FILE = 'install-choice.json'

/**
 * THE ONE-TIME QUESTION ABOUT THE RESCUE BUTTON ON THE DESKTOP (2026-11-30).
 *
 * The user asked for it in one sentence: 「弹窗问用户要不要用这个功能，要的话，
 * 就会在桌面放一个救援按钮」. The answer has to be remembered, so that the
 * question is asked ONCE.
 *
 * WHY THIS RECORD HAS A FILE OF ITS OWN AND DOES NOT LIVE IN
 * `state.onboarding`:
 *
 * `state.onboarding` holds exactly ONE answer - `recordOnboarding()` writes
 * `state.onboarding = record`, so the next answer overwrites the previous one.
 * The only question that uses that record today is the one about the
 * supervisor: both `onboardingChoice` and `supervisorOffer` look at
 * `record.feature === 'supervisor'`. Writing the rescue icon into the same
 * record would ERASE the supervisor answer, and the supervisor card would
 * come back on the next boot.
 *
 * A record of its own cannot do that. It lives next to the other records of
 * the state directory (`install-choice.json`, `last-sleep.json`,
 * `restart-gate.json`), it survives a restart, and it does not touch the
 * answer of any other question.
 */
const RESCUE_ICON_CHOICE_FILE = 'rescue-icon-choice.json'

/**
 * The id of the question. It is the same id the interface and the record use,
 * so a record written by one build is read by the next one.
 */
const RESCUE_ICON_FEATURE = 'rescueIcon'

/**
 * The version of THAT question (not the version of the package): a question
 * that changes its wording gets a new version, and the answer is kept.
 */
const RESCUE_ICON_FEATURE_VERSION = '1'

/**
 * The two answers the user can give.
 */
const RESCUE_ICON_CHOICES = ['install', 'skip']

/**
 * The platforms that can build a desktop shortcut at all. On every other
 * platform the question is not asked and the route says so out loud.
 */
const RESCUE_ICON_PLATFORMS = ['win32', 'linux', 'darwin']

/**
 * Read the recorded install choice from the fallback file.
 *
 * @param {string} stateDir
 * @returns {{ includePlugins: boolean|null, backupOnRestart: boolean|null, showSleepButton: boolean|null, gateOnSleep: boolean|null, sleepCountdownSeconds: number|null, restartGraceMs: number|null }|null}
 */
function readInstallChoice(stateDir) {
  try {
    const raw = fs.readFileSync(path.join(stateDir, INSTALL_CHOICE_FILE), 'utf8')
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return null
    return {
      includePlugins: typeof parsed.includePlugins === 'boolean' ? parsed.includePlugins : null,
      backupOnRestart: typeof parsed.backupOnRestart === 'boolean' ? parsed.backupOnRestart : null,
      showSleepButton: typeof parsed.showSleepButton === 'boolean' ? parsed.showSleepButton : null,
      gateOnSleep: typeof parsed.gateOnSleep === 'boolean' ? parsed.gateOnSleep : null,
      sleepCountdownSeconds: typeof parsed.sleepCountdownSeconds === 'number'
        ? parsed.sleepCountdownSeconds
        : null,
      restartGraceMs: typeof parsed.restartGraceMs === 'number' ? parsed.restartGraceMs : null,
      restartWindow: typeof parsed.restartWindow === 'string' ? parsed.restartWindow : null,
      askedForPluginVersion: typeof parsed.askedForPluginVersion === 'string'
        ? parsed.askedForPluginVersion
        : null,
    }
  } catch {
    return null
  }
}

/**
 * Write the install choice into the fallback file.
 *
 * The file is written ADDITIVELY: a choice about the sleep button must not
 * erase the recorded backup scope (and the other way round).
 *
 * @param {string} stateDir
 * @param {{ includePlugins?: boolean, backupOnRestart?: boolean, showSleepButton?: boolean, gateOnSleep?: boolean, sleepCountdownSeconds?: number, restartGraceMs?: number }} values
 * @returns {string} the file that was written
 */
function writeInstallChoice(stateDir, values) {
  const file = path.join(stateDir, INSTALL_CHOICE_FILE)
  const current = readInstallChoice(stateDir) || {
    includePlugins: null,
    backupOnRestart: null,
    showSleepButton: null,
    gateOnSleep: null,
    sleepCountdownSeconds: null,
    restartGraceMs: null,
    restartWindow: null,
    askedForPluginVersion: null,
  }
  const payload = {
    includePlugins: typeof values.includePlugins === 'boolean' ? values.includePlugins : current.includePlugins,
    backupOnRestart: typeof values.backupOnRestart === 'boolean' ? values.backupOnRestart : current.backupOnRestart,
    showSleepButton: typeof values.showSleepButton === 'boolean' ? values.showSleepButton : current.showSleepButton,
    gateOnSleep: typeof values.gateOnSleep === 'boolean' ? values.gateOnSleep : current.gateOnSleep,
    sleepCountdownSeconds: typeof values.sleepCountdownSeconds === 'number'
      ? values.sleepCountdownSeconds
      : current.sleepCountdownSeconds,
    restartGraceMs: typeof values.restartGraceMs === 'number'
      ? values.restartGraceMs
      : current.restartGraceMs,
    restartWindow: typeof values.restartWindow === 'string'
      ? values.restartWindow
      : current.restartWindow,
    askedForPluginVersion: typeof values.askedForPluginVersion === 'string'
      ? values.askedForPluginVersion
      : current.askedForPluginVersion,
    at: new Date().toISOString(),
  }
  fs.mkdirSync(stateDir, { recursive: true })
  fs.writeFileSync(file, JSON.stringify(payload, null, 2), 'utf8')
  return file
}

/**
 * Read the recorded answer of the one-time question about the rescue button
 * on the desktop.
 *
 * A record that cannot be read is DROPPED: the question is asked again. That
 * is much better than a card that never comes back because of a half-written
 * file. A record that belongs to ANOTHER question is dropped as well - this
 * file holds the answer of this question and of nothing else.
 *
 * @param {string} stateDir
 * @returns {{ feature: string, version: string, choice: string, answeredAt: number }|null}
 */
function readRescueIconChoice(stateDir) {
  try {
    const raw = fs.readFileSync(path.join(stateDir, RESCUE_ICON_CHOICE_FILE), 'utf8')
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return null
    const feature = typeof parsed.feature === 'string' ? parsed.feature : ''
    const choice = typeof parsed.choice === 'string' ? parsed.choice : ''
    if (feature !== RESCUE_ICON_FEATURE) return null
    if (!RESCUE_ICON_CHOICES.includes(choice)) return null
    const answeredAt = Number(parsed.answeredAt)
    return {
      feature,
      version: typeof parsed.version === 'string' && parsed.version !== ''
        ? parsed.version
        : RESCUE_ICON_FEATURE_VERSION,
      choice,
      answeredAt: Number.isFinite(answeredAt) ? answeredAt : 0,
    }
  } catch {
    return null
  }
}

/**
 * Write the answer of the one-time question about the rescue button on the
 * desktop.
 *
 * The record has the SAME shape as the onboarding record of the checkpoint
 * (`feature` / `version` / `choice` / `answeredAt`), but it lives in a file of
 * its own, so it cannot overwrite the answer of another question.
 *
 * @param {string} stateDir
 * @param {{ choice?: string, version?: string, now?: number }} values
 * @returns {{ feature: string, version: string, choice: string, answeredAt: number }}
 */
function writeRescueIconChoice(stateDir, { choice, version = RESCUE_ICON_FEATURE_VERSION, now = Date.now() } = {}) {
  const picked = typeof choice === 'string' && RESCUE_ICON_CHOICES.includes(choice) ? choice : 'skip'
  const record = {
    feature: RESCUE_ICON_FEATURE,
    version: typeof version === 'string' && version !== '' ? version : RESCUE_ICON_FEATURE_VERSION,
    choice: picked,
    answeredAt: Number.isFinite(Number(now)) ? Number(now) : Date.now(),
  }
  fs.mkdirSync(stateDir, { recursive: true })
  fs.writeFileSync(
    path.join(stateDir, RESCUE_ICON_CHOICE_FILE),
    JSON.stringify(record, null, 2),
    'utf8',
  )
  return record
}

/**
 * The version of THIS plugin, for "did it change since we asked?".
 */
function pluginVersionNow() {
  try {
    const parsed = JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8'))
    return parsed && typeof parsed.version === 'string' ? parsed.version : ''
  } catch {
    return ''
  }
}


/**
 * Resolve the file budget of the pre-restart comparison.
 *
 * The ceiling exists so a walk can never slow a restart down for minutes: over
 * it the comparison gives up and the restart copies, exactly as it always did.
 * It is a SETTING (2026-11-22) because the right number depends on the profile:
 * the walk leaves a plugin's own `node_modules` out, so a real profile sits
 * around a thousand files, but a profile far bigger than that would otherwise
 * get 「无法比对」 on every single restart with nothing the user could do.
 *
 * A value below 1000 is refused rather than accepted: it would make the budget
 * smaller than a normal profile and turn the comparison off silently.
 *
 * @param {object|null|undefined} rawConfig the loader row config, as received
 * @returns {number}
 */
export function compareFilesLimitOf(rawConfig) {
  const raw = rawConfig && typeof rawConfig === 'object' ? rawConfig.maxCompareFiles : undefined
  const value = Number(raw)
  if (Number.isFinite(value) === true && value >= 1000) return Math.floor(value)
  return DEFAULTS.maxCompareFiles
}

/**
 * Resolve the effective `backupIncludePlugins` value and where it came from.
 *
 * The profile row config always wins: it is the single source of truth (the
 * settings page and the one-time install prompt write the same key). Only when
 * the row config does not set the key at all does the degraded fallback file
 * get a say, and only when it does not exist does the built-in default apply.
 *
 * @param {object|null|undefined} rawConfig the loader row config, as received
 * @param {string} stateDir
 * @returns {{ includePlugins: boolean, source: 'config'|'fallback-file'|'default' }}
 */
export function resolveBackupIncludePlugins(rawConfig, stateDir) {
  if (rawConfig && typeof rawConfig === 'object'
    && Object.prototype.hasOwnProperty.call(rawConfig, 'backupIncludePlugins')
    && typeof rawConfig.backupIncludePlugins === 'boolean') {
    return { includePlugins: rawConfig.backupIncludePlugins, source: 'config' }
  }
  const fallback = typeof stateDir === 'string' && stateDir !== '' ? readInstallChoice(stateDir) : null
  if (fallback !== null && fallback.includePlugins !== null) {
    return { includePlugins: fallback.includePlugins, source: 'fallback-file' }
  }
  return { includePlugins: DEFAULTS.backupIncludePlugins, source: 'default' }
}

/**
 * Resolve the effective `backupOnRestart` value and where it came from.
 *
 * The same rule as the backup scope: the profile row config wins, the degraded
 * fallback file fills the gap, and the built-in default applies when neither
 * says anything.
 *
 * @param {object|null|undefined} rawConfig the loader row config, as received
 * @param {string} stateDir
 * @returns {{ backupOnRestart: boolean, source: 'config'|'fallback-file'|'default' }}
 */
export function resolveBackupOnRestart(rawConfig, stateDir) {
  if (rawConfig && typeof rawConfig === 'object'
    && Object.prototype.hasOwnProperty.call(rawConfig, 'backupOnRestart')
    && typeof rawConfig.backupOnRestart === 'boolean') {
    return { backupOnRestart: rawConfig.backupOnRestart, source: 'config' }
  }
  const fallback = typeof stateDir === 'string' && stateDir !== '' ? readInstallChoice(stateDir) : null
  if (fallback !== null && fallback.backupOnRestart !== null) {
    return { backupOnRestart: fallback.backupOnRestart, source: 'fallback-file' }
  }
  return { backupOnRestart: DEFAULTS.backupOnRestart, source: 'default' }
}

/**
 * Resolve the effective `showSleepButton` value and where it came from.
 *
 * The same rule as the backup scope: the profile row config wins, the degraded
 * fallback file fills the gap, and the built-in default applies when neither
 * says anything.
 *
 * @param {object|null|undefined} rawConfig the loader row config, as received
 * @param {string} stateDir
 * @returns {{ showSleepButton: boolean, source: 'config'|'fallback-file'|'default' }}
 */
export function resolveShowSleepButton(rawConfig, stateDir) {
  if (rawConfig && typeof rawConfig === 'object'
    && Object.prototype.hasOwnProperty.call(rawConfig, 'showSleepButton')
    && typeof rawConfig.showSleepButton === 'boolean') {
    return { showSleepButton: rawConfig.showSleepButton, source: 'config' }
  }
  const fallback = typeof stateDir === 'string' && stateDir !== '' ? readInstallChoice(stateDir) : null
  if (fallback !== null && fallback.showSleepButton !== null) {
    return { showSleepButton: fallback.showSleepButton, source: 'fallback-file' }
  }
  return { showSleepButton: DEFAULTS.showSleepButton, source: 'default' }
}

/**
 * Resolve the effective `gateOnSleep` value and where it came from.
 *
 * The same rule as the sleep button: the profile row config wins, the degraded
 * fallback file fills the gap, and the built-in default applies when neither
 * says anything. Without the fallback leg a choice made while the
 * `configEditor` service was unavailable would be recorded and then lost —
 * the very bug the countdown resolver was written for.
 *
 * @param {object|null|undefined} rawConfig the loader row config, as received
 * @param {string} stateDir
 * @returns {{ gateOnSleep: boolean, source: 'config'|'fallback-file'|'default' }}
 */
export function resolveGateOnSleep(rawConfig, stateDir) {
  if (rawConfig && typeof rawConfig === 'object'
    && Object.prototype.hasOwnProperty.call(rawConfig, 'gateOnSleep')
    && typeof rawConfig.gateOnSleep === 'boolean') {
    return { gateOnSleep: rawConfig.gateOnSleep, source: 'config' }
  }
  const fallback = typeof stateDir === 'string' && stateDir !== '' ? readInstallChoice(stateDir) : null
  if (fallback !== null && fallback.gateOnSleep !== null) {
    return { gateOnSleep: fallback.gateOnSleep, source: 'fallback-file' }
  }
  return { gateOnSleep: DEFAULTS.gateOnSleep, source: 'default' }
}

/**
 * Resolve the effective `sleepCountdownSeconds` value and where it came from.
 *
 * The same rule as the backup scope: the profile row config wins, the degraded
 * fallback file fills the gap, and the built-in default applies when neither
 * says anything.
 *
 * THE FALLBACK FILE USED TO BE WRITTEN AND NEVER READ (bug, 2026-11-11):
 * `persistConfigChoice` writes the countdown into `install-choice.json` when
 * the configEditor service is unavailable, but no resolver ever read it back —
 * the choice was recorded and then silently lost. This is the missing link.
 *
 * Two deliberate differences from the three boolean choices above:
 *
 *   - the ROW value is snapped onto an offered length instead of being taken
 *     verbatim: a profile may still carry a length the dropdown no longer
 *     offers (15), and `normalizeConfig` snaps exactly that way — the resolver
 *     must not undo it;
 *   - the FILE value is only honoured when it is one of the offered lengths.
 *     The row went through the config schema, the file did not: it is
 *     hand-editable ("any JSON"), so a string, `NaN`, `15` or `-5` is ignored
 *     and the next level decides instead of guessing.
 *
 * @param {object|null|undefined} rawConfig the loader row config, as received
 * @param {string} stateDir
 * @returns {{ countdownSeconds: number, source: 'config'|'fallback-file'|'default' }}
 */
export function resolveCountdownSeconds(rawConfig, stateDir) {
  if (rawConfig && typeof rawConfig === 'object'
    && Object.prototype.hasOwnProperty.call(rawConfig, 'sleepCountdownSeconds')
    && typeof rawConfig.sleepCountdownSeconds === 'number'
    && Number.isFinite(rawConfig.sleepCountdownSeconds)) {
    return { countdownSeconds: snapCountdownChoice(rawConfig.sleepCountdownSeconds), source: 'config' }
  }
  const fallback = typeof stateDir === 'string' && stateDir !== '' ? readInstallChoice(stateDir) : null
  if (fallback !== null
    && typeof fallback.sleepCountdownSeconds === 'number'
    && COUNTDOWN_CHOICES.indexOf(fallback.sleepCountdownSeconds) !== -1) {
    return { countdownSeconds: fallback.sleepCountdownSeconds, source: 'fallback-file' }
  }
  return { countdownSeconds: DEFAULT_COUNTDOWN_SECONDS, source: 'default' }
}

/**
 * Resolve the profile directory the running host was started from.
 *
 * The host process does NOT necessarily carry `DSH_PROFILE_DIR` / `DSH_PROFILE`
 * (those are injected into shell commands, not into the host environment), so this
 * walks four independent sources and reports which one answered:
 *
 *   1. `DSH_PROFILE_DIR` — the host exported it.
 *   2. `DSH_HOME` + `DSH_PROFILE`.
 *   3. `--profile <name>` / `--profile=<name>` on the host command line.
 *   4. the only profile whose `dsh.profile.bundles` lists this plugin.
 *
 * "I CANNOT TELL" IS NOT "THERE IS NO PROFILE" (2026-11-02): when MORE THAN ONE
 * profile lists this plugin, nothing is picked and the source says `ambiguous`
 * (with the count) — the page must then say «多个 profile，备份和回滚已暂停»
 * instead of claiming there is nothing to back up.
 *
 * @returns {{ dir: string|null, source: string, candidates: number }}
 */
/** The file that remembers the profile directory inside the state dir. */
const PROFILE_DIR_MEMO_FILE = 'profile-dir.json'

/**
 * IS THIS DIRECTORY NAME A LEFTOVER OR A COPY — never "the profile"?
 *
 * A copy of the profile keeps the SAME package.json, so it lists this plugin
 * exactly like the real one does. The scan must ignore it by shape:
 * `_backup-…` (what that other session made), `.broken-…` / `.partial-…` (what
 * the rescue keeps), and anything starting with `_` or `.`.
 *
 * @param {string} value the directory name
 * @returns {boolean}
 */
function isResidualProfileName(value) {
  const raw = typeof value === 'string' ? value.trim() : ''
  if (raw === '') return true
  if (raw.startsWith('_')) return true
  if (raw.startsWith('.')) return true
  if (raw.includes('.broken-')) return true
  if (raw.includes('.partial-')) return true
  return false
}

/**
 * THE PATH WE REMEMBER (2026-11-07): `<state>/profile-dir.json`.
 *
 * @param {string} stateDir
 * @param {object} fsLike
 * @returns {string|null}
 */
function readProfileDirMemo(stateDir, fsLike) {
  if (typeof stateDir !== 'string' || stateDir.trim() === '') return null
  try {
    const parsed = JSON.parse(fsLike.readFileSync(path.join(stateDir.trim(), PROFILE_DIR_MEMO_FILE), 'utf8'))
    const dir = parsed !== null && typeof parsed === 'object' && typeof parsed.dir === 'string'
      ? parsed.dir.trim()
      : ''
    return dir !== '' ? dir : null
  } catch {
    return null
  }
}

/**
 * @param {string} stateDir
 * @param {string} dir the directory that answered
 * @param {string} source which question answered it
 * @param {object} fsLike
 * @returns {boolean} whether it was written
 */
function writeProfileDirMemo(stateDir, dir, source, fsLike) {
  if (typeof stateDir !== 'string' || stateDir.trim() === '') return false
  if (typeof dir !== 'string' || dir === '') return false
  try {
    fsLike.mkdirSync(stateDir.trim(), { recursive: true })
    fsLike.writeFileSync(
      path.join(stateDir.trim(), PROFILE_DIR_MEMO_FILE),
      JSON.stringify({ dir, source, at: Date.now() }, null, 2) + '\n',
      'utf8',
    )
    return true
  } catch {
    return false
  }
}

/**
 * THE SCAN — the last resort, and it only counts REAL candidates.
 *
 * @param {string} profilesDir
 * @param {object} fsLike
 * @param {string} pluginName
 * @returns {{ matches: string[], scanned: number }}
 */
function scanProfilesForPlugin(profilesDir, fsLike, pluginName) {
  const matches = []
  let scanned = 0
  let entries = []
  try {
    entries = fsLike.readdirSync(profilesDir, { withFileTypes: true })
  } catch {
    return { matches, scanned }
  }
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (entry === null || typeof entry !== 'object') continue
    const entryName = typeof entry.name === 'string' ? entry.name : ''
    if (isResidualProfileName(entryName) === true) continue
    if (typeof entry.isDirectory === 'function' && entry.isDirectory() !== true) continue
    scanned += 1
    const candidate = path.join(profilesDir, entryName)
    try {
      const manifest = JSON.parse(fsLike.readFileSync(path.join(candidate, 'package.json'), 'utf8'))
      const bundles = manifest && manifest.dsh && manifest.dsh.profile
        && Array.isArray(manifest.dsh.profile.bundles)
        ? manifest.dsh.profile.bundles
        : []
      if (bundles.includes(pluginName)) matches.push(candidate)
    } catch {}
  }
  return { matches, scanned }
}

/**
 * WHERE THE MEMO LIVES: the state dir the caller named, else the one this
 * plugin uses by itself.
 *
 * @param {object} settings
 * @returns {string}
 */
function profileDirStateDir(settings) {
  if (typeof settings.stateDir === 'string' && settings.stateDir.trim() !== '') return settings.stateDir.trim()
  // A CALLER THAT NAMES ONLY A `stateFile` MEANS ITS OWN STATE DIRECTORY (issue #5).
  // Before 0.9.10 this fell through to the REAL state dir, so a test could read the
  // memo of the machine it ran on — and then restore a fixture over the live profile.
  if (typeof settings.stateFile === 'string' && settings.stateFile.trim() !== '') {
    return path.dirname(path.resolve(settings.stateFile.trim()))
  }
  try {
    const dir = resolveStateDir({})
    return typeof dir === 'string' ? dir : ''
  } catch {
    return ''
  }
}

/**
 * THE PROFILE DIRECTORY, ASKED — NOT GUESSED (2026-11-07).
 *
 * A REAL BUG THIS FIXES: the pre-restart backup was skipped in silence. The
 * host did not carry `DSH_PROFILE_DIR`, and ANOTHER SESSION had copied the
 * whole profile to `profiles/_backup-before-fetch-fallback-…` (which also lists
 * this plugin). The scan then found TWO candidates, said `ambiguous`, and the
 * backup was not taken — the page said nothing at all.
 *
 * SO THE ORDER IS: ASK, REMEMBER, AND ONLY THEN LOOK — and since 0.9.10 an
 * EXPLICIT answer outranks the memo (issue #5: the remembered path used to win,
 * so a test that set `DSH_PROFILE_DIR` still read the machine's real profile and
 * restored its three-line fixture over it).
 *
 *   0. `DSH_PROFILE_DIR`; 1. `DSH_HOME` + `DSH_PROFILE`; 2. `--profile` —
 *      anything the caller SAID outranks anything we once saw;
 *   3. the directory we remembered in the state dir (`profile-dir.json`) — a
 *      CACHE, consulted only when nothing explicit was given;
 *   4. the scan — the LAST resort, and it only accepts ONE candidate. Two
 *      candidates is `ambiguous` (with the count), never a guess.
 *
 * The scan ignores leftovers and copies by NAME SHAPE (`_backup-…`,
 * `.broken-…`, `.partial-…`, anything starting with `_` or `.`), so the same
 * accident cannot turn "which profile am I" into "I cannot tell" again.
 *
 * @param {{
 *   stateDir?: string, env?: object, argv?: string[], fsLike?: object,
 *   pluginName?: string, homeDir?: string
 * }} [options] everything a test may replace; production passes nothing
 * @returns {{ dir: string|null, source: string, candidates: number, scanned: boolean }}
 */
export function resolveProfileDirDetailed(options = {}) {
  const settings = options !== null && typeof options === 'object' ? options : {}
  const env = settings.env !== null && typeof settings.env === 'object' ? settings.env : process.env
  const argv = Array.isArray(settings.argv)
    ? settings.argv
    : (Array.isArray(process.argv) ? process.argv : [])
  const fsLike = settings.fsLike !== null && typeof settings.fsLike === 'object' ? settings.fsLike : fs
  const pluginName = typeof settings.pluginName === 'string' && settings.pluginName !== ''
    ? settings.pluginName
    : name
  const homeDir = typeof settings.homeDir === 'string' && settings.homeDir !== ''
    ? settings.homeDir
    : os.homedir()
  const stateDir = profileDirStateDir(settings)
  /** Remember a directory that ANSWERED, so the next boot does not have to ask again. */
  const finish = (result) => {
    if (result.dir !== null && stateDir !== '') writeProfileDirMemo(stateDir, result.dir, result.source, fsLike)
    return result
  }

  // STEP 1..3 — ASK FIRST. An EXPLICIT answer beats a cache (issue #5): a remembered
  // path must never outrank `DSH_PROFILE_DIR`, or a test that points the plugin at a
  // fixture profile keeps reading the machine's real one and restores into it.
  const explicit = env.DSH_PROFILE_DIR
  if (typeof explicit === 'string' && explicit.trim() !== '') {
    const dir = path.resolve(explicit.trim())
    if (fsLike.existsSync(dir)) return finish({ dir, source: 'DSH_PROFILE_DIR', candidates: 1, scanned: false })
  }
  const home = env.DSH_HOME && env.DSH_HOME.trim() !== '' ? env.DSH_HOME.trim() : ''
  const profile = env.DSH_PROFILE && env.DSH_PROFILE.trim() !== '' ? env.DSH_PROFILE.trim() : ''
  if (home !== '' && profile !== '') {
    const dir = path.join(home, 'profiles', profile)
    if (fsLike.existsSync(dir)) return finish({ dir, source: 'DSH_HOME/DSH_PROFILE', candidates: 1, scanned: false })
  }
  // The host may have been started with an explicit --profile flag instead.
  let fromArgv = ''
  for (let index = 0; index < argv.length; index += 1) {
    const arg = String(argv[index] ?? '')
    if (arg === '--profile' && index + 1 < argv.length) fromArgv = String(argv[index + 1] ?? '')
    else if (arg.startsWith('--profile=')) fromArgv = arg.slice('--profile='.length)
  }
  const root = home !== '' ? home : path.join(homeDir, '.dsh')
  if (fromArgv.trim() !== '') {
    const dir = path.join(root, 'profiles', fromArgv.trim())
    if (fsLike.existsSync(dir)) return finish({ dir, source: 'host --profile flag', candidates: 1, scanned: false })
  }

  // THE PATH WE REMEMBERED LAST TIME. One stat, no scan — but a CACHE, never an
  // answer: it is consulted only after every explicit source stayed silent. Until
  // 0.9.10 it ran FIRST, so a stale memo silently beat `DSH_PROFILE_DIR` — that is
  // exactly how a rollback test restored its three-line fixture over a live profile
  // (issue #5). A normal boot still gets the one-stat fast path.
  const remembered = readProfileDirMemo(stateDir, fsLike)
  if (remembered !== null && fsLike.existsSync(remembered) === true) {
    return { dir: remembered, source: 'remembered', candidates: 1, scanned: false }
  }

  // THE SCAN, THE LAST RESORT. One candidate or nothing.
  const scan = scanProfilesForPlugin(path.join(root, 'profiles'), fsLike, pluginName)
  if (scan.matches.length === 1) {
    return finish({ dir: scan.matches[0], source: 'profile bundles scan', candidates: 1, scanned: true })
  }
  // MORE THAN ONE: the "must not guess" case, and it SAYS so — with the count.
  if (scan.matches.length > 1) {
    return { dir: null, source: 'ambiguous', candidates: scan.matches.length, scanned: true }
  }
  return { dir: null, source: 'unknown', candidates: 0, scanned: true }
}

/** The profile directory, or null when it cannot be resolved. */
function resolveProfileDir() {
  return resolveProfileDirDetailed().dir
}

/**
 * The profile of this host, in the shape the health payload reports.
 *
 * EXPORTED so a test can prove the three cases (resolved / ambiguous / none)
 * without starting a host: the page's «多个 profile» warning depends on the
 * difference between "ambiguous" and "none", and a difference nobody tests is a
 * difference that quietly disappears.
 *
 * @returns {{ profile: string|null, profileDirSource: string, profileCandidates: number }}
 */
export function profileDirInfo(options = {}) {
  try {
    const info = resolveProfileDirDetailed(options)
    return {
      profile: info.dir,
      profileDirSource: info.source,
      profileCandidates: info.candidates,
      // WHY THERE IS NO DIRECTORY — the page must be able to say it.
      profileDirReason: info.dir === null ? (info.source === 'ambiguous' ? 'ambiguous' : 'unknown') : '',
    }
  } catch {
    return { profile: null, profileDirSource: 'unknown', profileCandidates: 0, profileDirReason: 'unknown' }
  }
}

/**
 * THE BACKUPS DIRECTORY.
 *
 * It is built in exactly ONE place: the snapshot writes here, and the
 * settings page reads here. Two places would mean two answers to "where do
 * the backups live".
 *
 * @param {string} dir the state directory
 * @returns {string}
 */
function backupsDirFor(dir) {
  return backupsRoot(typeof dir === 'string' ? dir : '')
}

/* ------------------------------------------------------------------------- *
 * THE BOOT MARKER AND THE AUTOMATIC ROLLBACK (task T3).
 *
 * WHY THIS EXISTS: "the last boot did not finish" is the one fact that decides
 * whether an automatic rollback may run. The checkpoint knows about sessions,
 * not about the host process, so it cannot answer it. `lib/boot-state.js` keeps
 * that answer on disk: the plugin writes 'starting' when it comes up and 'ok'
 * when the startup really finished. The next boot that still finds 'starting'
 * knows that the previous one died.
 *
 * TWO RULES THAT ARE NOT NEGOTIABLE:
 *
 *   ① NOTHING IN HERE MAY THROW. The plugin has to load even when the disk is
 *      broken — a crash during the rescue is worse than the crash it rescues.
 *      Every step is therefore wrapped and every failure is reported.
 *   ② THE BROKEN CONFIGURATION IS SAVED BEFORE THE ROLLBACK. An automatic
 *      rollback replaces the live profile; if the judgement was wrong, the only
 *      way back is a copy of what was there. Saving it first is what makes the
 *      rollback reversible — and if saving it FAILS, the rollback does not run
 *      at all: without a way back, a wrong judgement would be unrecoverable.
 * ------------------------------------------------------------------------- */

/** The record of the last automatic rollback (in the state directory). */
export const AUTO_ROLLBACK_RECORD_FILE = 'last-auto-rollback.json'

/** Where the broken configuration is copied before an automatic rollback. */
export const PRE_AUTO_ROLLBACK_DIR = 'pre-auto-rollback'

/** The message of a thrown value, as a plain string. */
function bootErrorText(error) {
  if (error === null || error === undefined) return 'unknown error'
  if (typeof error === 'object' && typeof error.message === 'string' && error.message !== '') return error.message
  return String(error)
}

/** A fresh id for one boot of this host. */
function newBootId() {
  try {
    if (crypto && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  } catch { /* the timestamp below is good enough */ }
  return String(Date.now()) + '-' + String(process.pid)
}

/**
 * WHICH PROFILE A BOOT BELONGS TO, AS A SHORT FINGERPRINT.
 *
 * WHY IT TRAVELS IN THE BOOT ID: the boot marker lives in the state directory,
 * and ONE state directory serves every profile of one DSH_HOME. Without this
 * fingerprint the crash of profile A would make profile B roll back — a
 * rollback into a profile nobody asked about. The fingerprint rides inside the
 * boot id because that is the one free-form field of the record, and that
 * record is exactly what the next boot reads to decide "did the previous boot
 * die".
 *
 * The profile DIRECTORY is what is fingerprinted, never an environment
 * variable: the directory says where the write actually lands, while the
 * environment can name a different profile than the one in use.
 *
 * @param {string} profileDir the profile directory of this host
 * @returns {string} 16 hex characters, or '' when the profile is unknown
 */
export function profileBindingOf(profileDir) {
  if (typeof profileDir !== 'string' || profileDir.trim() === '') return ''
  try {
    const normalized = path.resolve(profileDir.trim()).replace(/[\\/]+$/, '').toLowerCase()
    return crypto.createHash('sha1').update(normalized).digest('hex').slice(0, 16)
  } catch {
    return ''
  }
}

/** The profile fingerprint a boot id carries (its last '@' section). */
function bindingOfBootId(bootId) {
  if (typeof bootId !== 'string' || bootId === '') return ''
  const at = bootId.lastIndexOf('@')
  if (at < 0) return ''
  return bootId.slice(at + 1)
}

/**
 * IS THIS DIRECTORY INSIDE THE TEMPORARY DIRECTORY?
 *
 * The automatic rollback writes into the LIVE profile. A test run that pointed
 * it at the machine's real profile would overwrite what the user is working
 * with — the accident this repository has been bitten by before. The answer is
 * used to refuse the rollback, loudly, DURING A TEST RUN ONLY: a real host
 * (the desktop one included) rolls back as it is asked to.
 */
function isInsideTempDir(dir) {
  if (typeof dir !== 'string' || dir.trim() === '') return false
  try {
    const normal = (value) => path.resolve(value).replace(/[\\/]+$/, '').toLowerCase()
    const base = normal(os.tmpdir())
    const full = normal(dir)
    return full === base || full.startsWith(base + path.sep) || full.startsWith(base + '/')
  } catch {
    return false
  }
}

/**
 * THE TAIL OF THE PREVIOUS BOOT'S LOG.
 *
 * It is only used to CLASSIFY the failure. When the log cannot be found the
 * classification is 'unknown' — a guess would send the reader to the wrong
 * file, which is worse than saying "I do not know".
 *
 * @param {string} logsDir where the startup logs live
 * @param {object} fsImpl the filesystem to read with
 * @param {number} before only logs older than this describe the previous boot
 * @returns {string}
 */
function readStartupLogTail(logsDir, fsImpl, before) {
  if (typeof logsDir !== 'string' || logsDir.trim() === '') return ''
  try {
    const log = findLatestStartupLog(logsDir.trim(), { before, fs: fsImpl })
    if (log === null || log === undefined || typeof log.path !== 'string') return ''
    const text = String(fsImpl.readFileSync(log.path, 'utf8'))
    return text.slice(-64_000)
  } catch {
    return ''
  }
}

/**
 * COPY THE BROKEN CONFIGURATION SOMEWHERE IT CAN BE FOUND AGAIN.
 *
 * The three configuration files are what a rollback replaces, so they are what
 * has to survive one. The copy is read back before the rollback is allowed:
 * a copy that cannot be read is no copy at all, and without a copy there is no
 * way back.
 *
 * @param {string} stateDir the state directory
 * @param {string} profileDir the profile that is about to be overwritten
 * @param {object} fsImpl the filesystem to work with
 * @param {number} at the moment of the rollback (the folder name)
 * @returns {{ ok: boolean, dir: string, saved: string[], error: string|null }}
 */
function saveBrokenConfigBeforeRollback(stateDir, profileDir, fsImpl, at) {
  if (profileDir === '') {
    return {
      ok: false,
      dir: '',
      saved: [],
      error: 'the profile directory is unknown, so the broken configuration cannot be saved',
    }
  }
  const dir = path.join(stateDir, PRE_AUTO_ROLLBACK_DIR, String(at))
  try {
    fsImpl.mkdirSync(dir, { recursive: true })
  } catch (error) {
    return {
      ok: false,
      dir,
      saved: [],
      error: 'the broken configuration could not be saved: ' + bootErrorText(error),
    }
  }
  const saved = []
  for (const name of CONFIG_FILES) {
    const from = path.join(profileDir, name)
    let exists = false
    try { exists = fsImpl.existsSync(from) === true } catch { exists = false }
    if (!exists) continue
    try {
      fsImpl.copyFileSync(from, path.join(dir, name))
    } catch (error) {
      return {
        ok: false,
        dir,
        saved,
        error: 'the broken configuration could not be saved (' + name + '): ' + bootErrorText(error),
      }
    }
    saved.push(name)
  }
  if (saved.length === 0) {
    // NOTHING WAS SAVED, SO THERE IS NO WAY BACK. A rollback that cannot be
    // undone must not run: a wrong judgement would then be unrecoverable.
    return {
      ok: false,
      dir,
      saved,
      error: 'the profile holds none of the three configuration files, so there is no way back',
    }
  }
  for (const name of saved) {
    let size = -1
    try { size = fsImpl.statSync(path.join(dir, name)).size } catch { size = -1 }
    if (size < 0) {
      return {
        ok: false,
        dir,
        saved,
        error: 'the saved copy of ' + name + ' could not be read back',
      }
    }
  }
  return { ok: true, dir, saved, error: null }
}

/**
 * THE COPY THE ROLLBACK USES.
 *
 * A copy a boot has already proven comes first. When there is none, the newest
 * copy is used — and the answer says `verified: false`, because "newest" is
 * not "good": it may well be the very copy that broke.
 *
 * @param {string} backupsDir the backups root
 * @param {object} log the logger
 * @returns {{ dir: string, verified: boolean }}
 */
function chooseRollbackTarget(backupsDir, log) {
  try {
    const knownGood = latestKnownGood(backupsDir)
    if (knownGood !== null && knownGood !== undefined && typeof knownGood.dir === 'string' && knownGood.dir !== '') {
      return { dir: knownGood.dir, verified: true }
    }
  } catch (error) {
    log.warn('the proven copy could not be looked up:', bootErrorText(error))
  }
  try {
    const backups = listBackups(backupsDir)
    const newest = Array.isArray(backups) ? backups[0] : null
    if (newest !== null && newest !== undefined && typeof newest.dir === 'string' && newest.dir !== '') {
      return { dir: newest.dir, verified: false }
    }
  } catch (error) {
    log.warn('the copies could not be listed:', bootErrorText(error))
  }
  return { dir: '', verified: false }
}

/**
 * WRITE DOWN WHAT THE AUTOMATIC ROLLBACK DID.
 *
 * Atomic (the same writer the restart verdict uses): a half-written record
 * would be read as "the rollback did not happen", which is the wrong answer.
 *
 * @param {string} stateDir the state directory
 * @param {object} record the record to write
 * @returns {{ ok: boolean, error: string|null }}
 */
function writeAutoRollbackRecord(stateDir, record) {
  const target = path.join(stateDir, AUTO_ROLLBACK_RECORD_FILE)
  try {
    fs.mkdirSync(stateDir, { recursive: true })
  } catch { /* the write below reports the real problem */ }
  try {
    return writeTextFileAtomic(target, JSON.stringify(record, null, 2) + '\n')
  } catch (error) {
    return { ok: false, error: bootErrorText(error) }
  }
}

/**
 * THE BOOT MARKER, AND THE AUTOMATIC ROLLBACK THAT FOLLOWS A CRASHED BOOT.
 *
 * EXPORTED so a test can drive the whole thing without a host: the clock, the
 * timer, the filesystem and the boot-state calls can all be replaced.
 *
 * THE CONTRACT: this function NEVER THROWS. It answers what it did, and every
 * failure is in the answer (`error`) and in the log.
 *
 * @param {{
 *   stateDir?: string,
 *   profileDir?: string,
 *   backupsDir?: string,
 *   logsDir?: string,
 *   isNewBoot?: boolean,
 *   bootId?: string,
 *   log?: { info: Function, warn: Function, error: Function },
 *   fs?: object,
 *   bootState?: object,
 *   setTimeout?: Function,
 *   now?: () => number,
 * }} [options]
 * @returns {object} the outcome
 */
export function runBootStateWiring(options = {}) {
  const settings = options !== null && typeof options === 'object' ? options : {}
  const stateDir = typeof settings.stateDir === 'string' ? settings.stateDir.trim() : ''
  const fsImpl = settings.fs !== null && typeof settings.fs === 'object' ? settings.fs : fs
  const log = settings.log !== null && typeof settings.log === 'object'
    ? settings.log
    : { info: () => {}, warn: () => {}, error: () => {} }
  const boot = {
    detectPreviousCrash,
    readBootState,
    writeBootStarting,
    writeBootOk,
    classifyStartupFailure,
    ...(settings.bootState !== null && typeof settings.bootState === 'object' ? settings.bootState : {}),
  }
  const setTimer = typeof settings.setTimeout === 'function' ? settings.setTimeout : setTimeout
  const now = typeof settings.now === 'function' ? settings.now : () => Date.now()
  const profileDir = typeof settings.profileDir === 'string' ? settings.profileDir.trim() : ''
  const backupsDir = typeof settings.backupsDir === 'string' && settings.backupsDir.trim() !== ''
    ? settings.backupsDir.trim()
    : backupsDirFor(stateDir)
  const logsDir = typeof settings.logsDir === 'string' && settings.logsDir.trim() !== ''
    ? settings.logsDir.trim()
    : resolveStartupLogsDir()
  const outcome = {
    ok: false,
    skipped: null,
    stateDir,
    bootId: null,
    profileBinding: profileBindingOf(profileDir),
    crashed: false,
    crashedSince: null,
    classification: 'unknown',
    rolledBack: false,
    verified: false,
    target: null,
    savedBrokenTo: null,
    restored: [],
    error: null,
    // ISSUE #12: the previous boot's death was the restart THIS plugin asked for.
    expectedExit: false,
    exitIntentKind: null,
    exitIntentWhy: null,
    // ID-2: true when the caller bound the boot id to the runtime's own boot id.
    bootIdBound: false,
  }
  if (stateDir === '') {
    outcome.error = 'there is no state directory, so the boot cannot be recorded'
    return outcome
  }
  // THE MARKER ON DISK THAT BELONGS TO THIS PROCESS.
  //
  // WHY (2026-12-06, the host hot reload): the host stops the plugin and
  // applies it again IN THE SAME PROCESS. The marker of that boot is then still
  // on the disk — and the next REAL boot would read a 'starting' marker as
  // "the last boot never finished" and roll a profile that is perfectly fine
  // back (a false crash is worse than no crash: it costs the user a good
  // configuration). This process is alive and the plugin loaded again: that is
  // the proof that this boot did not crash.
  //
  // THE EXEMPTION LIVES HERE, NOT IN `detectPreviousCrash` (2026-12-06):
  // the public function answers "did the last boot finish?" and it has to
  // answer that from OUTSIDE a process — the rescue server
  // (tools/rescue/rescue-server.mjs) is exactly such an outside observer, and
  // it must still report another process's 'starting' marker as a crash. So
  // the rule "a marker of THIS process is not a crash" is scoped to THIS
  // plugin's own judgement, right here; the public function stays untouched.
  //
  // THE PID IS THE WHOLE TEST (gap A, 2026-12-06) — THE STATE DOES NOT MATTER:
  // by the time the host reloads the plugin the 30-second timer may already
  // have written 'ok'. A marker of THIS process is still a marker of THIS boot,
  // and it must never become the seed of a second 'starting' window: a crash
  // inside that window would be read as a crash by the next real boot, and a
  // perfectly good profile would be rolled back.
  const ownBootMarker = () => {
    let record = null
    try { record = boot.readBootState(stateDir) } catch { record = null }
    if (record === null || record === undefined) return null
    // ONLY THE MARKER OF THIS PROCESS: the marker of another process is that
    // process's business (and its crash is still a crash).
    if (record.pid !== process.pid) return null
    return record
  }
  /**
   * Close the boot marker of THIS process: 'starting' becomes 'ok'.
   *
   * @param {object|null} record the marker of this process (see ownBootMarker)
   * @returns {boolean} true when the marker really was closed
   */
  const closeOwnBootMarker = (record) => {
    if (record === null || record === undefined) return false
    // ALREADY 'ok': there is nothing to close — but the marker is still OURS,
    // and the caller must know that (no second 'starting' window may open).
    if (record.state !== BOOT_STATES.STARTING) return false
    try {
      const written = boot.writeBootOk(stateDir, { at: now(), bootId: record.bootId })
      return written !== null && written !== undefined && written.ok === true
    } catch (error) {
      log.warn('the boot marker of this process could not be closed:', bootErrorText(error))
      return false
    }
  }
  const own = ownBootMarker()
  // A RELOAD IS NOT A BOOT. The marker of this process is already on disk, and
  // reading it as a crash would roll back a perfectly good profile.
  if (settings.isNewBoot === false) {
    // THE MARKER MUST NOT SURVIVE THE RELOAD AS 'starting' (see above).
    closeOwnBootMarker(own)
    outcome.ok = true
    outcome.skipped = 'this is not a new boot (the plugin was reloaded in the same process)'
    return outcome
  }
  // THE MARKER ON DISK BELONGS TO THIS PROCESS: this apply is another apply of
  // the SAME boot (the host reloaded the plugin without saying so). A second
  // 'starting' window is exactly what makes the next real boot roll a good
  // profile back — so the marker is closed here and this apply opens none.
  if (own !== null) {
    closeOwnBootMarker(own)
    outcome.ok = true
    outcome.skipped = 'the boot marker on disk was written by this very process'
    return outcome
  }

  // (1) THE PREVIOUS BOOT.
  let previous = null
  try {
    previous = boot.detectPreviousCrash(stateDir)
  } catch (error) {
    previous = { crashed: false }
    log.warn('the previous boot could not be read:', bootErrorText(error))
  }
  if (previous !== null && previous !== undefined && previous.crashed === true) {
    outcome.crashed = true
    outcome.crashedSince = Number.isFinite(previous.since) ? previous.since : null
    // THE CRASH MUST BELONG TO THIS PROFILE. One state directory serves every
    // profile of one DSH_HOME, so a crash of profile A must not make profile B
    // roll back.
    if (bindingOfBootId(previous.bootId) !== outcome.profileBinding) {
      outcome.crashed = false
      outcome.skipped = 'the crash on disk belongs to another profile'
    }
  }
  if (outcome.crashed) {
    // THE SAME PROCESS IS NOT A CRASH. A reload in a running host leaves the
    // marker of THIS process on the disk; reading that as a crash would undo a
    // profile that is perfectly fine.
    let record = null
    try { record = boot.readBootState(stateDir) } catch { record = null }
    if (record !== null && record !== undefined && record.pid === process.pid) {
      outcome.crashed = false
      outcome.skipped = 'the marker on disk was written by this very process'
    }
  }
  // (1b) WAS THIS DEATH EXPECTED? (issue #12 — EXPECT-1..4, INV-2/INV-3).
  //
  // A 'starting' marker of ANOTHER process normally means the last boot never
  // finished, and the profile is rolled back. But when THIS plugin asked the
  // host to die (command issued by runCommandNow's onSpawn, the desktop helper
  // right before taskkill, or the supervisor right before killing the child),
  // the marker still says 'starting' while the exit was the planned step of a
  // restart. The issued exit-intent credential is the proof. It must match the
  // EXACT boot that died (full boot-state id, pid, profile binding), be issued,
  // and be unexpired. Anything else — prepared, void, consumed, missing, bad
  // JSON, another boot/profile, expired — is NOT proof: the rollback below runs
  // exactly as before. The public crash detector is not changed; the exemption
  // lives here, like ownBootMarker above.
  if (outcome.crashed) {
    let intent = null
    let injectedIntent = false
    const supplied = settings.exitIntent
    try {
      if (typeof supplied === 'function') {
        intent = supplied({ stateDir, now: now() })
        injectedIntent = true
      } else if (supplied !== null && typeof supplied === 'object' && typeof supplied.state === 'string') {
        intent = supplied
        injectedIntent = true
      } else if (supplied !== null && typeof supplied === 'object' && typeof supplied.read === 'function') {
        intent = supplied.read({ stateDir, now: now() })
        injectedIntent = true
      } else {
        intent = readExitIntent(stateDir)
      }
    } catch (error) {
      intent = null
      log.warn('the exit intent could not be read; the previous boot is treated as a crash:', bootErrorText(error))
    }
    let markerOnDisk = null
    try { markerOnDisk = boot.readBootState(stateDir) } catch { markerOnDisk = null }
    outcome.exitIntentKind = intent && typeof intent === 'object' && typeof intent.kind === 'string' ? intent.kind : null
    // R4-03: NO `ttlMs` is passed here on purpose. For the desktop helper the
    // stored `expiresAt` is already the authoritative window: 60 s while the
    // kill is only imminent, then `killConfirmedAt + 600000` once the helper
    // confirmed a successful taskkill (so a slow new boot is still expected).
    // An optional `ttlMs` is measured from `issuedAt` and would OVERRIDE that
    // confirmed window — callers must not pass it on this path.
    const judged = judgeExpectedExit(intent, {
      bootId: typeof previous.bootId === 'string' && previous.bootId !== '' ? previous.bootId : null,
      pid: markerOnDisk && Number.isFinite(markerOnDisk.pid) ? markerOnDisk.pid : null,
      profileBinding: outcome.profileBinding === '' ? null : outcome.profileBinding,
      now: now(),
    })
    outcome.exitIntentWhy = judged.why
    if (judged.expected === true) {
      // ONE-SHOT: issued -> consumed immediately, bound to the very record that
      // was judged, so a second boot can never use the same credential again.
      const consumed = injectedIntent
        ? { state: EXIT_INTENT_STATES.CONSUMED }
        : consumeExitIntent(stateDir, {
          at: now(),
          requestKey: intent.requestKey,
          bootId: intent.bootId,
          pid: intent.pid,
          profileBinding: intent.profileBinding,
        })
      if (consumed !== null) {
        outcome.expectedExit = true
        outcome.classification = 'expected-exit'
        const record = {
          at: now(),
          crashedSince: outcome.crashedSince,
          classification: 'expected-exit',
          rolledBack: false,
          expectedExit: true,
          verified: false,
          target: null,
          savedBrokenTo: null,
          restored: [],
          ok: true,
          error: null,
          intentKind: intent.kind,
          requestKey: intent.requestKey,
        }
        writeAutoRollbackRecord(stateDir, record)
        log.warn('the previous boot ended as the restart this plugin issued; no automatic rollback is performed', {
          bootId: previous.bootId,
          pid: markerOnDisk ? markerOnDisk.pid : null,
          intentKind: intent.kind,
          requestKey: intent.requestKey,
        })
      } else {
        outcome.exitIntentWhy = 'consume-failed'
      }
    } else if (intent !== null) {
      log.warn('the previous boot did not finish and its exit is not proven to be the issued restart:', {
        why: judged.why,
        intentState: intent.state ?? null,
        intentKind: intent.kind ?? null,
      })
    }
  }

  // (2) THE MARKER OF THIS BOOT.
  outcome.bootIdBound = typeof settings.bootId === 'string' && settings.bootId !== ''
  const baseBootId = outcome.bootIdBound ? settings.bootId : newBootId()
  const bootId = baseBootId + '@' + outcome.profileBinding
  outcome.bootId = bootId
  let started = null
  try {
    started = boot.writeBootStarting(stateDir, { at: now(), bootId, pid: process.pid })
  } catch (error) {
    started = { ok: false, error: bootErrorText(error) }
    log.warn('the boot could not be recorded:', bootErrorText(error))
  }
  const markerWritten = started !== null && started !== undefined && started.ok === true
  if (!markerWritten) {
    outcome.error = started && started.error ? String(started.error) : 'the boot marker could not be written'
    log.warn('the boot marker could not be written:', outcome.error)
  } else {
    // (3) THE TIMER: THIRTY SECONDS LATER THE BOOT IS 'ok'.
    // It is armed ONLY after the 'starting' marker really landed: a timer that
    // wrote 'ok' over a record this boot never wrote would be a lie.
    let timer = null
    try {
      timer = setTimer(() => {
        try {
          const written = boot.writeBootOk(stateDir, { at: now(), bootId })
          if (written === null || written === undefined || written.ok !== true) {
            log.warn('the boot could not be marked as finished:', written && written.error ? String(written.error) : 'unknown')
          }
        } catch (error) {
          log.warn('the boot could not be marked as finished:', bootErrorText(error))
        }
      }, STARTUP_OK_DELAY_MS)
    } catch (error) {
      log.warn('the boot timer could not be armed:', bootErrorText(error))
      timer = null
    }
    // THE TIMER MUST NOT HOLD THE PROCESS. A referenced 30-second timer keeps a
    // finished process alive for half a minute, and the host has to be able to
    // leave the moment it is done.
    if (timer !== null && timer !== undefined && typeof timer.unref === 'function') {
      try { timer.unref() } catch { /* a timer without unref is not a reason to fail the boot */ }
    }
  }

  if (!outcome.crashed || outcome.expectedExit) {
    outcome.ok = markerWritten
    return outcome
  }

  // (4) THE AUTOMATIC ROLLBACK.
  const record = {
    at: now(),
    crashedSince: outcome.crashedSince,
    classification: 'unknown',
    target: null,
    verified: false,
    savedBrokenTo: null,
    restored: [],
    ok: false,
    error: null,
  }
  // (4a) THE CLASSIFICATION — what the log says, never a guess.
  const tail = readStartupLogTail(logsDir, fsImpl, now())
  try {
    record.classification = boot.classifyStartupFailure(tail)
  } catch (error) {
    record.classification = 'unknown'
    log.warn('the startup failure could not be classified:', bootErrorText(error))
  }
  outcome.classification = record.classification

  // (4b) THE BROKEN CONFIGURATION IS SAVED FIRST.
  // A TEST RUN NEVER WRITES INTO A DIRECTORY OUTSIDE THE TEMPORARY DIRECTORY:
  // the live profile of the machine is not a test fixture. A real host — the
  // desktop one included — rolls back as it is asked to.
  if (process.env.NODE_TEST_CONTEXT && !isInsideTempDir(profileDir)) {
    record.error = 'a test run may not roll back into a directory outside the temporary directory'
    outcome.error = record.error
    writeAutoRollbackRecord(stateDir, record)
    log.error(record.error)
    return outcome
  }
  const saved = saveBrokenConfigBeforeRollback(stateDir, profileDir, fsImpl, record.at)
  if (!saved.ok) {
    record.error = saved.error
    outcome.error = saved.error
    writeAutoRollbackRecord(stateDir, record)
    log.error('the broken configuration could not be saved, so nothing was rolled back:', saved.error)
    return outcome
  }
  record.savedBrokenTo = saved.dir
  outcome.savedBrokenTo = saved.dir

  // (4c) THE COPY THE ROLLBACK USES.
  const target = chooseRollbackTarget(backupsDir, log)
  record.target = target.dir === '' ? null : target.dir
  record.verified = target.verified
  outcome.target = record.target
  outcome.verified = target.verified
  if (target.dir === '') {
    record.error = 'there is no copy to roll back to'
    outcome.error = record.error
    writeAutoRollbackRecord(stateDir, record)
    log.error('the previous boot did not finish and there is no copy to roll back to')
    return outcome
  }

  // (4d) THE ROLLBACK.
  let restored = null
  try {
    restored = restoreBackup({ backupDir: target.dir, profileDir })
  } catch (error) {
    restored = { ok: false, restored: [], error: bootErrorText(error) }
  }
  record.restored = restored !== null && restored !== undefined && Array.isArray(restored.restored)
    ? restored.restored
    : []
  record.ok = restored !== null && restored !== undefined && restored.ok === true
  record.error = record.ok ? null : (restored && restored.error ? String(restored.error) : 'the restore failed')
  writeAutoRollbackRecord(stateDir, record)
  outcome.rolledBack = record.ok
  outcome.restored = record.restored
  outcome.error = record.error
  outcome.ok = true
  if (record.ok) {
    log.warn('the previous boot did not finish: the profile was rolled back', {
      target: record.target,
      verified: record.verified,
      restored: record.restored,
      savedBrokenTo: record.savedBrokenTo,
    })
  } else {
    log.error('the previous boot did not finish and the profile could not be rolled back:', record.error)
  }
  return outcome
}

/**
 * THE REPORTED KIND OF PLUGIN FAILURE (user decision, 2026-11-01).
 *
 * A plugin that fails to IMPORT does not keep the host from booting: the entry
 * silently never activates and the feature behind it 404s. The startup log says
 * so (`<plugin>: failed to import: …`). This pass reads that verdict, puts the
 * plugin back to the copy of the newest KNOWN-GOOD backup and asks for ONE
 * restart so the restored copy is what the next boot loads.
 *
 * IT DOES NOT TAKE OVER THE PROCESS-LEVEL FAILURE. A boot that does not come up
 * at all is the pre-restart snapshot plus the watchdog (lib/watchdog.js,
 * lib/restart.js); this pass only runs inside a host that IS up, and it never
 * arms a second restart mechanism — it asks through `requestRestart`, the same
 * entry the tool and the routes use.
 *
 * THE ONE RESTART BUDGET: only a pass that really changed files asks for a
 * restart. `no-backup`, `duplicate`, `already-consistent` and `needs-human` all
 * change nothing, so they ask for nothing (a restart that cannot change the
 * outcome only costs the user another boot).
 *
 * @param {{
 *   stateDir?: string,
 *   profileDir?: string,
 *   backupsDir?: string,
 *   logsDir?: string,
 *   bootAt?: number,
 *   now?: number,
 *   fs?: object,
 *   enabledPlugins?: string[]|null,
 *   copy?: Function|null,
 *   attemptLimit?: number,
 *   logPath?: string|null,
 *   requestRestart?: Function|null,
 * }} [options]
 * @returns {object|null} the outcome of the pass (null when it could not run)
 */
export function runPluginRecovery(options = {}) {
  const stateDir = typeof options.stateDir === 'string' ? options.stateDir.trim() : ''
  if (stateDir === '') return null
  const fsImpl = options.fs && typeof options.fs === 'object' ? options.fs : fs
  const now = Number.isFinite(Number(options.now)) ? Math.trunc(Number(options.now)) : Date.now()
  const bootAt = Number.isFinite(Number(options.bootAt)) ? Math.trunc(Number(options.bootAt)) : now
  const outcome = collectPluginRecovery({ ...options, stateDir, fs: fsImpl, now, bootAt })
  if (!outcome || outcome.ran !== true) return outcome
  if (outcome.changed !== true) return outcome
  // ONE RESTART, THROUGH THE EXISTING ENTRY. Never a second mechanism: the
  // caller supplies the same `requestRestart` the tool and the routes use.
  let requested = false
  if (typeof options.requestRestart === 'function') {
    const changedPlugins = outcome.actions
      .filter((action) => action && action.changed === true)
      .map((action) => action.plugin)
    try {
      requested = options.requestRestart({
        reason: 'a plugin failed to load, so the copy whose restart record says it came up with matching content was put back: '
          + changedPlugins.join(', '),
        plugins: changedPlugins,
      }) !== false
    } catch {
      requested = false
    }
  }
  const report = { ...outcome.report, restartRequested: requested === true }
  if (writeRecoveryReport(stateDir, report, { fs: fsImpl })) outcome.report = report
  outcome.restartRequested = requested === true
  return outcome
}

/**
 * The detection + restore + bookkeeping half of {@link runPluginRecovery}.
 *
 * Split out on purpose: this half never asks for a restart, so a test can drive
 * every decision without registering anything on the machine.
 *
 * @param {object} [options] see {@link runPluginRecovery}
 * @returns {object|null}
 */
export function collectPluginRecovery(options = {}) {
  const stateDir = typeof options.stateDir === 'string' ? options.stateDir.trim() : ''
  if (stateDir === '') return null
  const fsImpl = options.fs && typeof options.fs === 'object' ? options.fs : fs
  const profileDir = typeof options.profileDir === 'string' ? options.profileDir.trim() : ''
  const backupsDir = typeof options.backupsDir === 'string' ? options.backupsDir.trim() : ''
  const logsDir = typeof options.logsDir === 'string' && options.logsDir !== ''
    ? options.logsDir
    : resolveStartupLogsDir()
  const now = Number.isFinite(Number(options.now)) ? Math.trunc(Number(options.now)) : Date.now()
  const bootAt = Number.isFinite(Number(options.bootAt)) ? Math.trunc(Number(options.bootAt)) : now
  const attemptLimit = Number.isFinite(Number(options.attemptLimit)) && Number(options.attemptLimit) >= 1
    ? Math.trunc(Number(options.attemptLimit))
    : 1
  const recoveryState = readRecoveryState(stateDir, { fs: fsImpl })

  // (1) WHICH LOG: the PREVIOUS boot's own log. The log of the boot that is
  // looking for failures cannot hold its own audit verdict yet, and an older
  // one would dig up an already handled incident.
  const log = typeof options.logPath === 'string' && options.logPath !== ''
    ? { name: path.basename(options.logPath), path: options.logPath, at: null, mtime: 0, size: 0 }
    : findLatestStartupLog(logsDir, { before: bootAt, fs: fsImpl })
  if (log === null) {
    return {
      ran: false,
      found: false,
      changed: false,
      needsHuman: false,
      restartRequested: false,
      report: null,
      log: null,
      actions: [],
      failures: [],
      reason: 'no finished boot log was found, so there is nothing to judge',
    }
  }
  let text = ''
  try {
    text = String(fsImpl.readFileSync(log.path, 'utf8'))
  } catch (error) {
    return {
      ran: false,
      found: false,
      changed: false,
      needsHuman: false,
      restartRequested: false,
      report: null,
      log: log.path,
      actions: [],
      failures: [],
      reason: 'the startup log could not be read: ' + (error && error.message ? error.message : String(error)),
    }
  }

  // (2) DETECT. Lines stamped before the boot this log belongs to are not new
  // information: they are the loop guard against reading the same verdict
  // forever.
  const sinceMs = Number.isFinite(Number(log.at)) ? Number(log.at) : null
  const failures = findPluginFailures(text, {
    sinceMs,
    logAt: Number.isFinite(Number(log.mtime)) && log.mtime > 0 ? Math.trunc(log.mtime) : null,
    now,
  })
  const named = mergeFailuresByPlugin(failures)

  if (named.length === 0) {
    // ONE CLEAN BOOT ENDS THE CYCLE: the plugin that failed before now loads, so
    // the attempt budget and the handled fingerprints start over.
    const reset = resetRecoveryCycle(recoveryState, { now })
    if (reset.reset) writeRecoveryState(stateDir, recoveryState, { fs: fsImpl })
    return {
      ran: true,
      found: false,
      changed: false,
      needsHuman: false,
      restartRequested: false,
      report: null,
      log: log.path,
      actions: [],
      failures: [],
      reset,
      reason: 'the previous boot reported no plugin failure',
    }
  }

  // (3) PLAN: the newest backup that has PROVEN it can boot is the only source.
  const knownGood = backupsDir === '' ? null : latestKnownGood(backupsDir)
  const enabledPlugins = options.enabledPlugins === undefined
    ? readEnabledPlugins(profileDir)
    : options.enabledPlugins
  const plan = planPluginRecovery({
    failures: named,
    backupDir: knownGood && typeof knownGood.dir === 'string' ? knownGood.dir : null,
    profileDir,
    backupMeta: null,
    enabledPlugins,
    recovery: recoveryState,
    attemptLimit,
    fs: fsImpl,
  })

  // (4) APPLY: the evidence rename and the copy, nothing else.
  const applied = applyPluginRecovery({
    plan,
    profileDir,
    now,
    fs: fsImpl,
    copy: typeof options.copy === 'function' ? options.copy : null,
  })

  // (5) BOOKKEEPING. An ATTEMPT is spent only by a restore that really happened
  // (that is the plugin-level loop guard), and the failure is marked HANDLED
  // only when files were really changed: a decision that changed nothing has to
  // stay visible on the next boot instead of disappearing behind "handled".
  for (const action of applied.actions) {
    if (action && action.changed === true) {
      recordAttempt(recoveryState, action.plugin, { now })
      markHandled(recoveryState, { fingerprint: action.fingerprint, plugin: action.plugin, now })
    }
  }

  const report = buildRecoveryReport({
    at: now,
    log: log.path,
    failures: named,
    actions: applied.actions,
    restartRequested: false,
    needsHuman: applied.needsHuman === true,
    backupDir: plan.backupDir,
    backupKind: plan.backupKind,
    restoredAt: plan.restoredAt,
  })
  writeRecoveryReport(stateDir, report, { fs: fsImpl })
  writeRecoveryState(stateDir, recoveryState, { fs: fsImpl })

  return {
    ran: true,
    found: true,
    changed: applied.changed === true,
    needsHuman: applied.needsHuman === true,
    restartRequested: false,
    report,
    log: log.path,
    plan,
    actions: applied.actions,
    failures: named,
    state: recoveryState,
    reason: applied.changed === true
      ? 'the failed plugin was restored from the backup whose restart record says it came up with matching content'
      : 'the failure was recognised but nothing was changed',
  }
}

/**
 * Where this machine writes its startup logs (`<DSH_HOME>/logs`).
 *
 * @returns {string}
 */
export function resolveStartupLogsDir() {
  try {
    return path.join(dshHomeDir({ env: process.env }), 'logs')
  } catch {
    return ''
  }
}

/**
 * The plugins this profile enables: the dependencies of its package.json, the
 * bundles the profile turns on, and what is really installed.
 *
 * WHY THE INSTALLED TREE IS INCLUDED: a startup log names ENTRY ids, which are
 * not always package names, so a list built only from package.json would call a
 * perfectly installed plugin "unknown" and refuse to restore it. The installed
 * tree is the honest answer to "is this plugin part of this profile?".
 *
 * @param {string} profileDir
 * @returns {string[]|null} null when nothing could be read (no filtering then)
 */
export function readEnabledPlugins(profileDir) {
  const dir = typeof profileDir === 'string' ? profileDir.trim() : ''
  if (dir === '') return null
  const names = new Set()
  try {
    const raw = fs.readFileSync(path.join(dir, 'package.json'), 'utf8')
    const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw
    const parsed = JSON.parse(text)
    for (const key of ['dependencies', 'devDependencies', 'optionalDependencies']) {
      const block = parsed && typeof parsed === 'object' ? parsed[key] : null
      if (block && typeof block === 'object') {
        for (const name of Object.keys(block)) names.add(name)
      }
    }
    for (const name of enabledBundlesOf(text)) names.add(name)
  } catch {}
  for (const sub of [PLUGINS_DIR, LINKS_DIR]) {
    const root = path.join(dir, sub)
    let entries = []
    try {
      entries = fs.readdirSync(root)
    } catch {
      continue
    }
    for (const entry of entries) {
      const name = String(entry)
      if (name.startsWith('.')) continue
      if (name.startsWith('@')) {
        // A scope directory is not a plugin: the packages inside it are.
        try {
          for (const scoped of fs.readdirSync(path.join(root, name))) {
            names.add(name + '/' + String(scoped))
          }
        } catch {}
        continue
      }
      names.add(name)
    }
  }
  return names.size === 0 ? null : [...names]
}

/**
 * THE FIRST-INSTALL BACKUP (user decision, 2026-10-30).
 *
 * A machine that has never restarted has no backup at all, so a boot that fails
 * after the plugin is installed has nothing to roll back to. The FIRST boot of a
 * NEW host process therefore seeds one known-good copy of the profile.
 *
 * Two rules keep it honest:
 *   - a plugin RELOAD is not an installation: `runtime.isNewBoot` must be true,
 *     and nothing is written on a reload;
 *   - a machine that already has a known-good copy gets no second seed.
 *
 * A failure is NOT silent: it is recorded on `runtime.firstInstallBackup` (and
 * in the checkpoint, so it survives the next boot) and the health route reports
 * it, because a machine with no backup must be able to say so.
 *
 * @param {object} runtime
 * @param {object} [config]
 * @param {{ profileDir?: string }} [overrides] the profile to copy (tests pass it)
 * @returns {Promise<object|null>} the record that was written (null = nothing to do)
 */
export async function seedFirstInstallBackup(runtime, config = {}, overrides = {}) {
  const state = runtime && runtime.state && typeof runtime.state === 'object' ? runtime.state : null
  if (state === null) return null
  if (runtime.isNewBoot !== true) return null
  // NO BACKUPS AT ALL: the user switched the pre-restart snapshot off, so a
  // backup is not wanted either.
  if (config.backupOnRestart === false) return null
  const stateDir = path.dirname(String(runtime.stateFile ?? ''))
  const backupsDir = backupsDirFor(stateDir)
  // BOOT-TIME SWEEP (2026-11-02). The sweep inside `createBackup` runs only when
  // a backup is WRITTEN, so a machine whose pre-restart backup path itself fails
  // never cleans up after itself: the real machine kept 24 complete-looking
  // directories that held no manifest and no configuration, 1.78 GB in total.
  // The boot is the one moment that always happens, so the sweep belongs here as
  // well. A refusal is recorded, never fatal: the host coming up does not depend
  // on deleting stale directories.
  let bootHygiene = null
  try {
    // THE LEFTOVERS BELONG TO THE CARD (2026-11-06). This sweep must NOT
    // delete them before the user was asked: on most machines the leftovers
    // are fewer than 32 and smaller than 2 GB — so this ONE call would have
    // deleted all of them on the first boot after the upgrade, the card would
    // have had nothing left to count, and the user would never have been
    // asked. Only after the user said "清理掉" may the plugin take them.
    bootHygiene = removeIncompleteBackups(backupsDir, {
      skipShells: shellBackupsMayBeSwept(stateDir) !== true,
    })
  } catch (error) {
    bootHygiene = {
      removed: [],
      bytes: 0,
      error: error && error.message ? String(error.message) : String(error),
    }
  }
  state.bootHygiene = bootHygiene
  if (bootHygiene && Array.isArray(bootHygiene.removed) && bootHygiene.removed.length > 0) {
    try {
      runtime.log.warn('removed backup directories that were not backups', {
        count: bootHygiene.removed.length,
        bytes: bootHygiene.bytes,
        names: bootHygiene.removed.slice(0, 10),
      })
    } catch {}
  }
  /**
   * Record the outcome where the interface can see it.
   *
   * @param {object} value
   * @returns {object}
   */
  const record = (value) => {
    state.firstInstallBackup = value
    runtime.firstInstallBackup = value
    persistSafely(runtime)
    return value
  }
  const existing = latestKnownGood(backupsDir)
  if (existing !== null) {
    return record({ result: 'present', at: Date.now(), dir: existing.dir, bytes: null, error: null })
  }
  /**
   * Report that this machine has NO backup, with the reason.
   *
   * @param {string} error
   * @returns {object}
   */
  const failed = (error) => {
    const value = { result: RESTORE_REFUSAL.NO_USABLE_BACKUP, at: Date.now(), dir: null, bytes: null, error: String(error) }
    try {
      runtime.log.warn('the first-install backup could not be written: this machine has nothing to roll back to', { error: String(error) })
    } catch {}
    return record(value)
  }
  const profileDir = typeof overrides.profileDir === 'string' && overrides.profileDir !== ''
    ? overrides.profileDir
    : resolveProfileDir()
  if (profileDir === null) return failed('the profile directory could not be resolved')
  // A COPY THAT MATCHES THIS BOOT IS NOT A FIRST INSTALL (real machine,
  // 2026-11-07). The copy `08-19-18-328Z` (842 files / 296,859,493 B, 7 plugins)
  // was written before the restart; the instance that came up at 16:20:23 asked
  // `latestKnownGood()`, got null — the boot check only stamped
  // `boot.contentMatched` on that copy at 16:20:33, TEN SECONDS LATER — and wrote
  // a 92 KB configuration-only seed beside it, every single boot.
  //
  // WHAT IS ASKED HERE INSTEAD: does the newest COMPLETE copy already hold the
  // content this boot is running? That is a fact about bytes (the same digest the
  // comparison uses), not a grade — CERTIFICATION IS UNTOUCHED: a copy still only
  // becomes `known-good` when a boot proves it came up with matching content, so
  // the seed's own `present` answer says "there is a copy", never "that copy is
  // safe".
  const matchingDir = (() => {
    try {
      const compared = findUnchangedBackup(profileDir, backupsDir, { includePlugins: true })
      return compared && compared.state === 'unchanged' && typeof compared.dir === 'string' && compared.dir !== ''
        ? compared.dir
        : null
    } catch {
      // A comparison that cannot be made must never block the seed: the machine
      // still needs a copy of what it is running.
      return null
    }
  })()
  if (matchingDir !== null) {
    try {
      runtime.log.info('a complete copy already holds what this boot loaded; no first-install seed', {
        dir: matchingDir,
        certified: false,
      })
    } catch {}
    return record({ result: 'present', at: Date.now(), dir: matchingDir, bytes: null, error: null })
  }
  const maxBackups = Number(config.maxBackups)
  let result = null
  try {
    result = await createBackup({
      profileDir,
      backupsDir,
      // CONFIGURATION ONLY. The seed exists so a fresh installation has
      // something to roll back to at once; the plugin tree (the 117 MB part)
      // comes with the snapshot of the first restart, which is promoted to
      // known-good as soon as that restart proves it boots.
      includePlugins: false,
      maxBackups: Number.isFinite(maxBackups) && maxBackups >= 1 ? Math.trunc(maxBackups) : DEFAULT_MAX_BACKUPS,
      kind: KIND_KNOWN_GOOD,
      // WHAT PUT THIS COPY THERE, as a fact (2026-11-02): the fresh installation.
      // The old `reason: 'first-install'` free-text field is gone from the record;
      // this is the field a reader can compare against, and it is also what makes
      // the seed restorable without ever calling it "safe".
      trigger: BACKUP_TRIGGERS.FIRST_INSTALL,
      version: runtime.pluginVersion ?? PLUGIN_VERSION_FALLBACK,
      bootId: runtime.bootId ?? null,
    })
  } catch (error) {
    return failed(error && error.message ? error.message : String(error))
  }
  if (!result || result.ok !== true || typeof result.dir !== 'string' || result.dir === '') {
    return failed(result && result.error ? result.error : 'the first-install backup was not written')
  }
  return record({
    result: 'seeded',
    at: Date.now(),
    dir: result.dir,
    bytes: Number.isFinite(result.bytes) ? result.bytes : null,
    error: null,
  })
}

/**
 * RETRY THE PLUGINS A ROLLBACK COULD NOT WRITE (real machine, 2026-11-07).
 *
 * WHAT HAPPENED: the rollback to `2026-11-07T08-49…` restored three configuration
 * files and six plugins, and silently skipped the seventh — `dsh-autorestart`
 * itself. The write really failed, and the reason is a hard Windows fact:
 *
 *   fs.cpSync(B4/node_modules-link/dsh-autorestart, <workspace>/plugins/dsh-autorestart,
 *             { recursive: true, force: true })
 *   → EIO, Access is denied. …\plugins\dsh-autorestart\assets
 *
 * — the running host holds its own plugin files. That cannot be forced, but it is
 * exactly the case that healing can wait for: the same write succeeds once the
 * process that held the files is gone.
 *
 * SO: a rollback records what it deferred (`deferredRestore` in the state file),
 * and the NEXT boot retries those entries ONE PLUGIN AT A TIME. Success clears the
 * record; a failure keeps it with the error it really got (and the health route
 * shows it), so "one plugin did not come back" is a fact somebody can read
 * instead of an absence.
 *
 * A reload is not a boot: nothing is retried in the same process, because the
 * files are held by that very process.
 *
 * @param {object} runtime
 * @param {object} [config]
 * @param {{ profileDir?: string }} [overrides]
 * @returns {Promise<{ restored: string[], remaining: Array<object> }|null>}
 */
export async function resumeDeferredRestore(runtime, config = {}, overrides = {}) {
  const state = runtime && runtime.state && typeof runtime.state === 'object' ? runtime.state : null;
  if (state === null) return null;
  if (runtime.isNewBoot !== true) return null;
  const pending = Array.isArray(state.deferredRestore) ? state.deferredRestore : [];
  if (pending.length === 0) return null;
  const profileDir = typeof overrides.profileDir === 'string' && overrides.profileDir !== ''
    ? overrides.profileDir
    : resolveProfileDir();
  if (profileDir === null) return null;
  const restored = [];
  const remaining = [];
  for (const entry of pending) {
    const name = entry && typeof entry.name === 'string' ? entry.name : '';
    const backupDir = entry && typeof entry.backupDir === 'string' ? entry.backupDir : '';
    if (name === '' || backupDir === '') continue;
    let attempt = { ok: false, error: null };
    try {
      attempt = restoreLinkedPlugin({ backupDir, profileDir, name });
    } catch (error) {
      attempt = { ok: false, error: error && error.message ? String(error.message) : String(error) };
    }
    if (attempt.ok === true) {
      restored.push(name);
      continue;
    }
    remaining.push({
      ...entry,
      error: attempt.error || 'the copy failed again',
      retriedAt: Date.now(),
      attempts: (Number.isFinite(Number(entry.attempts)) ? Math.trunc(Number(entry.attempts)) : 0) + 1,
    });
  }
  state.deferredRestore = remaining;
  runtime.deferredRestoreInfo = { restored, remaining, at: Date.now() };
  persistSafely(runtime);
  try {
    runtime.log.info('the plugins a rollback could not write were retried at boot', {
      restored,
      remaining: remaining.map((entry) => entry.name),
    });
  } catch {}
  return { restored, remaining };
}

/**
 * The pre-restart snapshot: copy the profile into `<stateDir>/backups/<stamp>/`
 * and clear the rollback report an older boot may have left behind.
 *
 * This is the ONE backup entry of the plugin. EVERY restart mode takes its
 * snapshot through this function — the desktop app relaunch AND the custom
 * restart command — so a hosted host that is restarted by a command is just as
 * recoverable as the desktop app. The configuration files decide whether every
 * bundle loads, so a snapshot is what makes a "the host does not come back"
 * rollback possible at all.
 *
 * A failing backup never blocks the restart: the reason is logged and the
 * caller continues without a rollback point. It is NOT silent though: the
 * facts of the snapshot (was one asked for, was one taken, which directory,
 * how long it took, which older snapshots were pruned) travel with the answer,
 * so the restart record can tell the operator what the rollback net is.
 *
 * @param {{
 *   config?: object,
 *   stateDir?: string,
 *   log?: { warn: Function },
 *   profile?: { dir?: string|null, source?: string },
 *   createBackup?: Function,
 * }} [options]
 * @returns {{
 *   backup: object|null,
 *   profileDir: string|null,
 *   profile: { dir: string|null, source: string },
 *   requested: boolean,
 *   durationMs: number,
 *   error: string|null,
 * }}
 */
export async function takePreRestartSnapshot({
  config = {},
  stateDir = '',
  log = console,
  profile = null,
  createBackup: createBackupFn = createBackup,
  // The REAL progress of the copy, and the way out of it: both are handed to
  // the backup itself, so the numbers on screen are the numbers on disk.
  onProgress = null,
  shouldCancel = null,
  // Slim by default; pass false to snapshot the whole plugin tree.
  slimBackup = true,
} = {}) {
  const startedAt = Date.now()
  const info = profile && typeof profile === 'object'
    ? {
      dir: profile.dir ?? null,
      source: profile.source ?? 'unknown',
      candidates: Number.isFinite(Number(profile.candidates)) ? Number(profile.candidates) : (profile.dir ?? null ? 1 : 0),
    }
    : { dir: null, source: 'unknown', candidates: 0 }
  const profileDir = typeof info.dir === 'string' && info.dir.trim() !== '' ? info.dir : null
  // The snapshot is optional: the operator can turn it off entirely.
  if (config.backupOnRestart !== true) {
    return { backup: null, profileDir, profile: info, requested: false, durationMs: 0, error: null }
  }
  if (profileDir === null) {
    // THE USER MUST SEE THIS (2026-11-07): a skipped backup that only reaches
    // the log is a backup the user believes was taken. The verdict carries
    // WHY and HOW MANY candidates were seen; the page says it in words.
    log.warn('no profile directory is known; skipping the pre-restart backup', {
      source: info.source,
      candidates: info.candidates,
    })
    return {
      backup: null,
      profileDir: null,
      profile: info,
      requested: true,
      durationMs: Math.max(0, Date.now() - startedAt),
      error: 'no profile directory is known',
      // THE REASON ON THE RECORD, so the page can say it instead of the log.
      skipReason: info.source === 'ambiguous' ? 'ambiguous' : 'profile-dir-unknown',
      candidates: info.candidates,
    }
  }
  let backup = null
  try {
    backup = await createBackupFn({
    slimBackup,
      profileDir,
      backupsDir: backupsDirFor(stateDir),
      includePlugins: config.backupIncludePlugins !== false,
      maxBackups: config.maxBackups,
      onProgress: typeof onProgress === 'function' ? onProgress : null,
      shouldCancel: typeof shouldCancel === 'function' ? shouldCancel : null,
    })
  } catch (error) {
    // A backup that throws must not take the restart down with it.
    backup = { ok: false, error: String(error) }
  }
  const durationMs = Math.max(0, Date.now() - startedAt)
  if (backup && backup.cancelled === true) {
    // The user called it off: the half-written snapshot was already removed by
    // the copy loop, and there is nothing to report as a rollback point.
    log.warn('the pre-restart backup was cancelled by the user', { durationMs })
    return {
      backup,
      profileDir,
      profile: info,
      requested: true,
      durationMs,
      cancelled: true,
      error: null,
    }
  }
  if (backup && backup.ok === true) {
    log.warn('pre-restart backup written', {
      dir: backup.dir,
      stamp: backup.stamp,
      at: backup.at,
      atLocal: backup.atLocal,
      durationMs,
      bytes: backup.bytes,
      includePlugins: backup.includePlugins,
      pruned: backup.pruned,
      profileDirSource: info.source,
    })
    // WHERE THE DISK SPACE WENT (2026-11-01): the sweep that removes directories
    // holding neither a manifest nor a configuration reports what it did, so a
    // 1.78 GB pile cannot quietly grow back.
    if (backup.hygiene && Array.isArray(backup.hygiene.removed) && backup.hygiene.removed.length > 0) {
      log.warn('removed incomplete backup directories', {
        removed: backup.hygiene.removed.length,
        bytes: backup.hygiene.bytes,
        names: backup.hygiene.removed.slice(0, 10),
        capped: backup.hygiene.capped === true,
        skipped: Array.isArray(backup.hygiene.skipped) ? backup.hygiene.skipped.length : 0,
      })
    }
    // A report from an older boot must not be mistaken for this one.
    clearRollbackReport(stateDir)
  } else {
    log.warn('the pre-restart backup failed; continuing without a rollback point', {
      error: backup && backup.error ? backup.error : 'unknown error',
    })
  }
  return {
    backup,
    profileDir,
    profile: info,
    requested: true,
    durationMs,
    error: backup && backup.ok === true ? null : (backup && backup.error ? backup.error : 'unknown error'),
  }
}

/** A logger that never throws and never requires a particular Cordis logger shape. */
function createLogger(ctx) {
  const logger = ctx.logger
  const pick = (level) => {
    if (logger && typeof logger[level] === 'function') return logger[level].bind(logger)
    if (typeof logger === 'function') {
      try {
        const scoped = logger('dsh-autorestart')
        if (scoped && typeof scoped[level] === 'function') return scoped[level].bind(scoped)
      } catch {}
      return (...parts) => logger('dsh-autorestart', ...parts)
    }
    return level === 'error' ? console.error : level === 'warn' ? console.warn : console.log
  }
  const emit = (level, parts) => {
    let message
    try {
      message = parts.map((part) => (typeof part === 'string' ? part : JSON.stringify(part))).join(' ')
    } catch {
      message = parts.map(String).join(' ')
    }
    try {
      pick(level)(`[dsh-autorestart] ${message}`)
    } catch {}
  }
  return {
    info: (...parts) => emit('info', parts),
    warn: (...parts) => emit('warn', parts),
    error: (...parts) => emit('error', parts),
  }
}

/**
 * Whether this agent is a root session (subagent sessions are not resumed on boot).
 *
 * `AgentRegistry.roots()` was REMOVED from the host in DSH v0.2.1-rc.3, so the
 * root is recognized by its session header instead: a subagent session carries
 * `origin: 'subagent'`, a root session carries no origin (or another one).
 *
 * ONE RULE (2026-12-13, restart cycle, step 1): the header is read through
 * `sessionOriginOf`, the one function that knows where the origin lives. Every
 * place that asks "is this a conversation?" asks it, so the answer cannot be
 * one thing here and another there.
 */
function isRootAgent(ctx, agent) {
  try {
    return sessionOriginOf(agent) !== 'subagent'
  } catch {
    // WHY TRUE: without the header we cannot tell a root from a subagent.
    // Restoring ONE session too many is harmless (the subagent resumes and
    // finds its parent); skipping every session would silently drop every
    // resume. So the uncertain case answers "root".
    return true
  }
}

/**
 * Resolve the official `configEditor` service, or null when it is unavailable.
 *
 * The service is optional: the plugin must load in a composition that does not
 * provide it, and the one-time install choice then falls back to a file.
 *
 * @param {object} ctx
 * @returns {any|null}
 */
function resolveConfigEditor(ctx) {
  try {
    if (ctx && ctx.configEditor && typeof ctx.configEditor.edit === 'function') return ctx.configEditor
  } catch {}
  try {
    if (ctx && typeof ctx.get === 'function') {
      const service = ctx.get('configEditor')
      if (service && typeof service.edit === 'function') return service
    }
  } catch {}
  return null
}

/**
 * Find this plugin's own row among the profile entries.
 *
 * The service hands out the LOADER's own entries, so the row id lives in
 * `entry.options.id` (the id the bundle layer inserts: `dsh-autorestart`).
 * A projected entry (the shape the settings UI shows) carries the same id as
 * `patchId` or `id`, so both are accepted as well.
 *
 * @param {any} editor the configEditor service
 * @returns {any|null} the entry, or null when this plugin has no row
 */
function findOwnEntry(editor) {
  let entries = []
  try {
    entries = typeof editor.entries === 'function' ? editor.entries() : []
  } catch {
    return null
  }
  if (!Array.isArray(entries)) return null
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue
    const options = entry.options && typeof entry.options === 'object' ? entry.options : null
    const candidates = [
      options ? options.id : undefined,
      entry.patchId,
      entry.id,
    ]
    for (const candidate of candidates) {
      if (candidate === undefined || candidate === null) continue
      if (String(candidate) === name) return entry
    }
  }
  return null
}

/**
 * THE FATE OF THE LAST RESTART REQUEST — one durable record, one vocabulary.
 *
 * WHY THIS EXISTS (real-host report, hosted `dsh web` on WSL/5601): `POST /park`
 * answered `pendingRestart: true, restartRequested: true`, and afterwards
 * `state.restart` was `null`, the generation had not moved, no restart had
 * happened and `last-restart-verdict.json` had no new record. Nothing anywhere
 * said what had become of that request — the operator could only observe that
 * the request was gone.
 *
 * The request is dropped in exactly six places in this file (see
 * `dropRestartRequest`, which every one of them now calls). Before this record
 * existed, four of them wrote only a log line and two wrote nothing at all — and
 * a log line is not a record: it rotates, it is not in the state directory, and
 * the UI/health surfaces never see it.
 *
 * The verdict file (`last-restart-verdict.json`) is NOT reused for this: its
 * `result` vocabulary is `pending` / `ok` / `failed` — it describes a restart
 * that HAPPENED, and a cancellation is not one. Writing `pending` there would
 * claim a restart is in flight that never was.
 */
export const RESTART_REQUEST_FILE = 'last-restart-request.json'

/** What can happen to a restart request. */
export const RESTART_REQUEST_STATES = Object.freeze({
  /** Accepted, nobody has executed it yet (the gate is waiting). */
  QUEUED: 'queued',
  /** The gate postponed it; the request is STILL ALIVE (never a cancel). */
  DEFERRED: 'deferred',
  /** The restart is being carried out (snapshot / arm / command). */
  EXECUTING: 'executing',
  /**
   * ISSUE #12, PHASE-2/PHASE-5: the kill/restart instruction has REALLY been
   * handed to the OS or scheduler (command spawned with a pid; desktop helper
   * scheduled; supervisor accepted). From here the SAME requestKey can never be
   * issued again — no second command, no second schedule, no re-execution.
   */
  ISSUED: 'issued',
  /** The request ended in failure (`reason` + `by` say why). Terminal. */
  FAILED: 'failed',
  /** The request was withdrawn; `reason` + `by` + `at` say why, who, when. */
  CANCELLED: 'cancelled',
  /**
   * THE NEW INSTANCE CAME UP AND VERIFIED THE RESTART (2026-12-15, t44).
   *
   * A scheduling command that TIMED OUT was never proof that nothing was
   * scheduled: the real machine showed `cancelled` at 08:19:52 and `verdict ok`
   * at 08:21:50 for the same generation. Once the boot verifies itself, the
   * request record says so — `cancelled` and `ok` must never coexist.
   */
  SUCCEEDED: 'succeeded',
})

/**
 * HOW LONG A REQUEST WAITS FOR A LATE SCHEDULING HELPER BEFORE IT IS WITHDRAWN
 * (2026-12-15, t44).
 *
 * A scheduling command that did not answer in twenty seconds was treated as
 * "never ran" and the request was withdrawn on the second failure — while the
 * command really had been dispatched and fired the restart two minutes later.
 * The withdrawal is therefore HELD for this window: the request stays queued,
 * nothing is scheduled again, and only when the window passes with this process
 * still alive is the request really withdrawn.
 */
export const RESTART_SCHEDULE_CONFIRM_WINDOW_MS = 90_000

/**
 * @param {string} stateDir
 * @returns {string} where the record of the last restart request lives
 */
export function restartRequestPath(stateDir) {
  return path.join(String(stateDir ?? ''), RESTART_REQUEST_FILE)
}

/** @param {unknown} value */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * The record of one restart request, normalized.
 *
 * Every field is deliberately flat and nullable: this file is read by a human
 * with `cat`, by the health route and by `continuum_status`, and none of them
 * should have to know the internals of the checkpoint.
 *
 * WHAT ITS `requesters` IS — AND WHAT IT IS NOT (2026-12-13, t15).
 *
 * THIS RECORD IS A FROZEN SNAPSHOT OF ONE MOMENT, NOT A SECOND COPY OF THE
 * REGISTER. `requesters` / `bySessionId` here say WHO WAS IN THE CYCLE WHEN ITS
 * FATE WAS DECIDED (and `requestedAt` / `waitedMs` / `attempts` / `snapshotDir`
 * say what the request was by then). The LIVE register is
 * `state.restart.requesters`, and its one reading is `cycleParticipants()`.
 *
 * SO THE TWO ARE ALLOWED TO DISAGREE, AND THEY MUST:
 *
 *   - a cycle that is joined later lists the newcomer; this record does not
 *     (it was written before the join), and rewriting it would destroy the
 *     answer to "what happened to MY request?";
 *   - a record written when the last requester withdrew names ONE session even
 *     though the cycle had two a minute earlier — because the other one had
 *     already withdrawn, and that is the truth of that moment.
 *
 * A record that followed the live list would be no record at all: it would
 * change after the fact, and the next reader could never tell what was true
 * when the decision was made. Do NOT sync it with `cycleParticipants`.
 *
 * @param {{
 *   result?: string,
 *   reason?: string|null,
 *   by?: string|null,
 *   restart?: object|null,
 *   now?: number,
 *   extra?: object,
 * }} [input]
 * @returns {object}
 */
export function buildRestartRequestRecord({
  result = RESTART_REQUEST_STATES.QUEUED,
  reason = null,
  by = null,
  restart = null,
  now = Date.now(),
  extra = {},
} = {}) {
  const known = Object.values(RESTART_REQUEST_STATES)
  const request = isPlainObject(restart) ? restart : {}
  const requestedAt = Number.isFinite(request.requestedAt) ? Number(request.requestedAt) : null
  const at = Number.isFinite(now) ? Number(now) : Date.now()
  const requesters = Array.isArray(request.requesters)
    ? request.requesters
      .map((entry) => (isPlainObject(entry) && typeof entry.sessionId === 'string' ? entry.sessionId : null))
      .filter((id) => typeof id === 'string' && id !== '')
    : []
  return {
    version: 1,
    // WHICH REQUEST this is about: the generation of the checkpoint request.
    generation: Number.isFinite(request.generation) ? Math.trunc(request.generation) : null,
    result: known.includes(result) ? result : RESTART_REQUEST_STATES.QUEUED,
    // WHY it was postponed / cancelled — the sentence the operator needs.
    reason: typeof reason === 'string' && reason !== '' ? reason : null,
    // WHO did it: 'tool', 'route', 'boot', 'gate', 'rollback', 'snapshot-cancel', …
    by: typeof by === 'string' && by !== '' ? by : null,
    // WHEN (epoch + the wall clock the operator reads).
    at,
    atLocal: localIsoTime(at),
    requestedAt,
    requestedAtLocal: localIsoTime(requestedAt),
    // HOW LONG the request was alive before this record was written.
    waitedMs: requestedAt === null ? null : Math.max(0, at - requestedAt),
    attempts: Number.isFinite(request.attempt) ? Math.trunc(request.attempt) : 0,
    snapshotTaken: Boolean(request.snapshot),
    // WHICH DIRECTORY that snapshot is (2026-11-02). A bare `true` cannot be
    // checked later, and a copy CAN disappear after it was written — the prune
    // used to delete the newest one. With the name on record, a reader can say
    // "the copy that restart took is gone now" instead of repeating "taken".
    snapshotDir: isPlainObject(request.snapshot) && typeof request.snapshot.dir === 'string' && request.snapshot.dir !== ''
      ? request.snapshot.dir
      : null,
    requesters,
    bySessionId: typeof request.bySessionId === 'string' && request.bySessionId !== '' ? request.bySessionId : null,
    ...extra,
  }
}

/**
 * Write the record (atomically: temporary file + rename, so a half-written
 * record is never read).
 *
 * @param {string} stateDir
 * @param {object} record
 * @param {{ writeFile?: Function, rename?: Function, mkdir?: Function }} [io]
 * @returns {{ ok: boolean, path: string, error: string|null }}
 */
export function writeRestartRequestRecord(stateDir, record, {
  writeFile = (target, content) => fs.writeFileSync(target, content, 'utf8'),
  rename = (from, to) => fs.renameSync(from, to),
  mkdir = (dir) => fs.mkdirSync(dir, { recursive: true }),
} = {}) {
  const dir = typeof stateDir === 'string' ? stateDir.trim() : ''
  if (dir === '') return { ok: false, path: '', error: 'there is no state directory to write the request record into' }
  const target = restartRequestPath(dir)
  const temporary = target + '.tmp-' + crypto.randomBytes(6).toString('hex')
  try {
    mkdir(dir)
    writeFile(temporary, JSON.stringify(record, null, 2) + '\n')
    rename(temporary, target)
    return { ok: true, path: target, error: null }
  } catch (error) {
    return { ok: false, path: target, error: String(error && error.message ? error.message : error) }
  }
}

/**
 * Read the record of the last restart request. Never throws: a missing or
 * corrupt file is `null` (there is nothing to report).
 *
 * @param {string} stateDir
 * @returns {object|null}
 */
export function readRestartRequestRecord(stateDir) {
  const dir = typeof stateDir === 'string' ? stateDir.trim() : ''
  if (dir === '') return null
  try {
    let text = fs.readFileSync(restartRequestPath(dir), 'utf8')
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
    const parsed = JSON.parse(text)
    return isPlainObject(parsed) ? parsed : null
  } catch {
    return null
  }
}

/**
 * THE HAND-OVER RECORD (2026-12-08).
 *
 * WHAT IT IS: the note one plugin instance leaves behind when the hot reload
 * replaced it and the rest of the work - "upgrade this to a queued restart" -
 * cannot be done by an instance that is about to disappear.
 *
 * WHY A FILE AND NOT A CALL: the instance that was replaced is DEAD by the
 * time the work reaches that point. Everything it still holds in memory dies
 * with it: the request it was building, the queue it was about to fill, the
 * timers it had armed. The only thing that outlives an instance is a file on
 * the disk - so the request is written down and the instance that is still
 * alive picks it up at its next check point.
 *
 * WHAT IT IS NOT: it is not a restart request (that is
 * `last-restart-request.json`), and it is not a verdict (that is
 * `last-restart-verdict.json`). It is a HAND-OVER: "a restart is needed, and
 * the instance that has to queue it is not me".
 *
 * THE FIELDS:
 *   - `reason`    - why the restart is needed (the sentence the operator reads).
 *   - `sessionId` - the conversation that asked for it, so the live instance
 *                   resumes that one after the restart.
 *   - `at`        - when it was written (epoch milliseconds).
 *   - `writer`    - which instance wrote it, so an instance never takes over
 *                   its OWN hand-over.
 *   - `takenOverBy` - the instance that already carried it out. It is written
 *                   BEFORE the record is deleted, so a record that could not
 *                   be deleted still says "this one is done" (review F2b).
 */
export const APPLY_ESCALATION_FILE = 'apply-escalation.json'

/**
 * @param {string} stateDir
 * @returns {string} where the hand-over record lives
 */
export function applyEscalationPath(stateDir) {
  return path.join(String(stateDir ?? ''), APPLY_ESCALATION_FILE)
}

/**
 * The hand-over record, normalized.
 *
 * Every field is flat and nullable, like every other record of this plugin:
 * this file is read by a human with `cat` as well as by the plugin itself.
 *
 * @param {{
 *   reason?: string|null,
 *   sessionId?: string|null,
 *   at?: number,
 *   writer?: string|null,
 *   extra?: object,
 * }} [input]
 * @returns {object}
 */
export function buildApplyEscalationRecord({
  reason = null,
  sessionId = null,
  at = Date.now(),
  writer = null,
  takenOverBy = null,
  takenOverAt = null,
  extra = {},
} = {}) {
  const when = Number.isFinite(at) ? Number(at) : Date.now()
  return {
    version: 1,
    reason: typeof reason === 'string' && reason !== '' ? reason : null,
    sessionId: typeof sessionId === 'string' && sessionId !== '' ? sessionId : null,
    at: when,
    atLocal: localIsoTime(when),
    writer: typeof writer === 'string' && writer !== '' ? writer : null,
    // WHO ALREADY CARRIED THIS ONE OUT (2026-12-08, review F2b): the marker
    // is written before the record is deleted, so a record that could not be
    // deleted still says that it is done.
    takenOverBy: typeof takenOverBy === 'string' && takenOverBy !== '' ? takenOverBy : null,
    takenOverAt: Number.isFinite(takenOverAt) ? Number(takenOverAt) : null,
    ...extra,
  }
}

/**
 * Write the hand-over record (atomically: a temporary file and a rename, so a
 * half-written record is never read).
 *
 * It NEVER throws: a record that cannot be written must not break the caller
 * - the caller gets `{ ok: false, error }` and decides what to do.
 *
 * @param {string} stateDir
 * @param {object} record
 * @param {{ writeFile?: Function, rename?: Function, mkdir?: Function }} [io]
 * @returns {{ ok: boolean, path: string, error: string|null }}
 */
export function writeApplyEscalationRecord(stateDir, record, {
  writeFile = (target, content) => fs.writeFileSync(target, content, 'utf8'),
  rename = (from, to) => fs.renameSync(from, to),
  mkdir = (dir) => fs.mkdirSync(dir, { recursive: true }),
} = {}) {
  const dir = typeof stateDir === 'string' ? stateDir.trim() : ''
  if (dir === '') {
    return { ok: false, path: '', error: 'there is no state directory to write the hand-over record into' }
  }
  const target = applyEscalationPath(dir)
  const temporary = target + '.tmp-' + crypto.randomBytes(6).toString('hex')
  try {
    mkdir(dir)
    writeFile(temporary, JSON.stringify(record, null, 2) + '\n')
    rename(temporary, target)
    return { ok: true, path: target, error: null }
  } catch (error) {
    return { ok: false, path: target, error: String(error && error.message ? error.message : error) }
  }
}

/**
 * Read the hand-over record. Never throws: a missing or corrupt file is
 * `null` (there is nothing to hand over).
 *
 * @param {string} stateDir
 * @returns {object|null}
 */
export function readApplyEscalationRecord(stateDir) {
  const dir = typeof stateDir === 'string' ? stateDir.trim() : ''
  if (dir === '') return null
  try {
    let text = fs.readFileSync(applyEscalationPath(dir), 'utf8')
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
    const parsed = JSON.parse(text)
    return isPlainObject(parsed) ? parsed : null
  } catch {
    return null
  }
}

/**
 * Delete the hand-over record - the living instance does this once it has
 * taken the request over.
 *
 * @param {string} stateDir
 * @param {{ unlink?: Function, exists?: Function }} [io]
 * @returns {{ ok: boolean, removed: boolean, error: string|null }}
 */
export function clearApplyEscalationRecord(stateDir, {
  unlink = (target) => fs.unlinkSync(target),
  exists = (target) => fs.existsSync(target),
} = {}) {
  const dir = typeof stateDir === 'string' ? stateDir.trim() : ''
  if (dir === '') return { ok: false, removed: false, error: 'there is no state directory' }
  const target = applyEscalationPath(dir)
  try {
    if (!exists(target)) return { ok: true, removed: false, error: null }
    unlink(target)
    return { ok: true, removed: true, error: null }
  } catch (error) {
    return { ok: false, removed: false, error: String(error && error.message ? error.message : error) }
  }
}

/**
 * THE TRACE OF THE LAST DISARMED SHUTDOWN INTENT.
 *
 * The user armed a "shut the machine down when the work is done" intent and
 * the next morning the intent was gone — with nothing but one log line that
 * is never written down. This file is the trace: WHEN the intent was
 * cleared, WHY it was cleared, and what the intent looked like before it
 * went away.
 *
 * It lives in the state directory, next to `last-restart-request.json`.
 */
export const SLEEP_TRACE_FILE = 'last-sleep.json'

/**
 * The path of the sleep trace file.
 *
 * @param {string} stateDir
 * @returns {string}
 */
export function sleepTracePath(stateDir) {
  return path.join(String(stateDir ?? ''), SLEEP_TRACE_FILE)
}

/**
 * The EXACT name of a sleep-trace temporary file:
 * `last-sleep.json.tmp-` + 12 lowercase hex characters (the 6 random bytes
 * `writeSleepTraceRecord` appends). Nothing else is ever touched by the sweep.
 */
const SLEEP_TRACE_TEMP_NAME = /^last-sleep\.json\.tmp-[0-9a-f]{12}$/

/**
 * Sweep ONLY this plugin's own orphaned sleep-trace temporary files.
 *
 * A trace is written as `last-sleep.json.tmp-<12 hex>` and then renamed over
 * `last-sleep.json`. A process killed between the two leaves the temporary
 * file behind for ever; this sweep removes those orphans and nothing else.
 *
 * The rules are deliberately narrow:
 *   - only the TOP LEVEL of `stateDir` is read (never recursive);
 *   - only a name that EXACTLY matches `last-sleep.json.tmp-[0-9a-f]{12}` is a
 *     candidate (not `.tmp-` of the checkpoint, not another prefix, not
 *     uppercase hex, not a longer suffix, not `last-sleep.json` itself);
 *   - only an entry whose `lstat` says "regular file, not a symbolic link" is
 *     unlinked — a directory wearing the same name, a symlink, a junction or
 *     any other kind of entry is left alone (lstat never follows a link);
 *   - a failure (readdir / lstat / unlink) is reported through `log.warn` and
 *     the sweep moves on: it NEVER throws and never blocks the sleep flow.
 *
 * @param {string} stateDir
 * @param {{
 *   readdir?: (dir: string) => string[],
 *   lstat?: (target: string) => fs.Stats,
 *   unlink?: (target: string) => void,
 *   log?: { warn?: Function }|null,
 * }} [io]
 * @returns {{ scanned: number, candidates: number, removed: string[], failed: string[] }}
 */
export function sweepSleepTraceTemps(stateDir, {
  readdir = (dir) => fs.readdirSync(dir),
  lstat = (target) => fs.lstatSync(target),
  unlink = (target) => fs.unlinkSync(target),
  log = null,
} = {}) {
  const report = { scanned: 0, candidates: 0, removed: [], failed: [] }
  const dir = typeof stateDir === 'string' ? stateDir.trim() : ''
  if (dir === '') return report
  const warn = (message, detail) => {
    if (log && typeof log.warn === 'function') log.warn(message, detail)
  }
  let names
  try {
    names = readdir(dir)
  } catch (error) {
    // A state directory that cannot be read (missing, unreadable, ...) simply
    // has nothing swept this time: warn and carry on, never throw.
    warn('could not read the state directory to sweep orphaned sleep trace temp files:', String(error))
    return report
  }
  if (!Array.isArray(names)) return report
  for (const name of names) {
    if (typeof name !== 'string') continue
    report.scanned += 1
    if (!SLEEP_TRACE_TEMP_NAME.test(name)) continue
    report.candidates += 1
    const target = path.join(dir, name)
    try {
      const stats = lstat(target)
      if (!stats
        || typeof stats.isFile !== 'function'
        || stats.isFile() !== true
        || (typeof stats.isSymbolicLink === 'function' && stats.isSymbolicLink() === true)) continue
      unlink(target)
      report.removed.push(name)
    } catch (error) {
      report.failed.push(name)
      warn('could not remove an orphaned sleep trace temp file:', `${name}: ${String(error)}`)
    }
  }
  return report
}

/**
 * Write the trace of the last disarmed shutdown intent (atomically: a
 * temporary file + a rename, so a half-written trace is never read).
 *
 * Before writing, the orphaned temporary files of earlier trace writes are
 * swept (`sweepSleepTraceTemps`: only this plugin's own
 * `last-sleep.json.tmp-<12 hex>` regular files in this directory). After a
 * failed write or rename, the temporary file THIS call created is removed on
 * a best-effort basis.
 *
 * It NEVER throws: a trace that cannot be written must not break the
 * shutdown flow — the caller gets `{ ok: false, error }` instead.
 *
 * @param {string} stateDir
 * @param {object} record
 * @param {{
 *   writeFile?: Function,
 *   rename?: Function,
 *   mkdir?: Function,
 *   unlink?: Function,
 *   readdir?: Function,
 *   lstat?: Function,
 *   log?: { warn?: Function }|null,
 * }} [io]
 * @returns {{ ok: boolean, path: string, error: string|null }}
 */
export function writeSleepTraceRecord(stateDir, record, {
  writeFile = (target, content) => fs.writeFileSync(target, content, 'utf8'),
  rename = (from, to) => fs.renameSync(from, to),
  mkdir = (dir) => fs.mkdirSync(dir, { recursive: true }),
  unlink = (target) => fs.unlinkSync(target),
  readdir = (dir) => fs.readdirSync(dir),
  lstat = (target) => fs.lstatSync(target),
  log = null,
} = {}) {
  const dir = typeof stateDir === 'string' ? stateDir.trim() : ''
  if (dir === '') return { ok: false, path: '', error: 'there is no state directory to write the sleep trace into' }
  // Housekeeping first: remove only our own orphaned trace temps. Best effort:
  // the sweep never throws and never blocks the write below.
  sweepSleepTraceTemps(dir, { readdir, lstat, unlink, log })
  const target = sleepTracePath(dir)
  const temporary = target + '.tmp-' + crypto.randomBytes(6).toString('hex')
  try {
    mkdir(dir)
    writeFile(temporary, JSON.stringify(record, null, 2) + '\n')
    rename(temporary, target)
    return { ok: true, path: target, error: null }
  } catch (error) {
    // Best effort: the temp file THIS call just created must not be left behind.
    try {
      unlink(temporary)
    } catch {}
    return { ok: false, path: target, error: String(error && error.message ? error.message : error) }
  }
}

/**
 * The trace of the last disarmed shutdown intent, as it is on disk.
 *
 * @param {string} stateDir
 * @returns {object|null}
 */
export function readSleepTraceRecord(stateDir) {
  const dir = typeof stateDir === 'string' ? stateDir.trim() : ''
  if (dir === '') return null
  try {
    let text = fs.readFileSync(sleepTracePath(dir), 'utf8')
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
    const parsed = JSON.parse(text)
    return isPlainObject(parsed) ? parsed : null
  } catch {
    return null
  }
}

/**
 * The trace reason of a persisted shutdown intent that was NOT restored.
 *
 * `isRestorableSleepIntent` answers with the precise CAUSE
 * (`legacy-version`, `missing-host-session`, `host-session-changed`, ...).
 * The stale trace keeps that cause in `cause` and uses the C-SLEEP-2 §4
 * vocabulary for `reason`: an intent from another boot is an EXPIRED one, an
 * identity that could not be established is UNKNOWN, and a v1 record stays
 * named as the legacy shape it is.
 *
 * @param {unknown} cause
 * @returns {string}
 */
function staleSleepTraceReason(cause) {
  switch (cause) {
    case 'legacy-version':
      return 'legacy-version'
    case 'unsupported-version':
      return 'unsupported-version'
    case 'host-session-changed':
      return 'expired-host-session'
    case 'host-session-unknown':
    case 'missing-host-session':
      return 'host-session-unknown'
    default:
      return 'bad-value'
  }
}

/**
 * THE HONEST ANSWER about the restart request: what the park response, the
 * health route and `continuum_status` report.
 *
 * The three answers are deliberately different words, because they are three
 * different situations:
 *
 *   - `queued`    — accepted, waiting for the idle gate;
 *   - `deferred`  — the gate postponed it, and it is STILL waiting (there is no
 *                   end time: it waits until every conversation is done);
 *   - `cancelled` — it will not happen; `reason`/`by`/`at` say why, who, when.
 *
 * @param {{ restart?: object|null, record?: object|null, now?: number }} [input]
 * @returns {object}
 */
export function summarizeRestartRequest({ restart = null, record = null, now = Date.now() } = {}) {
  const live = isPlainObject(restart) ? restart : null
  const last = isPlainObject(record) ? record : null
  const at = Number.isFinite(Number(now)) ? Number(now) : Date.now()
  if (live !== null) {
    // A live request: the RECORD tells whether it was ever postponed, and for
    // which reason. A record about a different request is stale and ignored.
    const sameRequest = last !== null
      && (last.requestedAt === null || last.requestedAt === live.requestedAt)
    // ISSUE #12: a request that was really ISSUED (or already ended) is not
    // "queued". The record is the truth; reporting it as pending would claim a
    // restart is waiting to be sent when it has already been sent.
    const terminalFates = [
      RESTART_REQUEST_STATES.ISSUED,
      RESTART_REQUEST_STATES.FAILED,
      RESTART_REQUEST_STATES.SUCCEEDED,
      RESTART_REQUEST_STATES.CANCELLED,
    ]
    if (sameRequest && terminalFates.includes(last.result)) {
      return {
        state: last.result,
        pending: false,
        reason: typeof last.reason === 'string' ? last.reason : null,
        by: typeof last.by === 'string' ? last.by : null,
        at: Number.isFinite(last.at) ? last.at : null,
        atLocal: typeof last.atLocal === 'string' ? last.atLocal : null,
        requestedAt: Number.isFinite(live.requestedAt) ? live.requestedAt : null,
        requestedAtLocal: Number.isFinite(live.requestedAt) ? localIsoTime(live.requestedAt) : null,
        waitedMs: Number.isFinite(live.requestedAt) && Number.isFinite(last.at)
          ? Math.max(0, last.at - live.requestedAt)
          : null,
        waitsUntilIdle: false,
        requesters: Array.isArray(live.requesters)
          ? live.requesters.map((entry) => (isPlainObject(entry) ? entry.sessionId : null)).filter(Boolean)
          : [],
        note: last.result === RESTART_REQUEST_STATES.ISSUED
          ? 'the restart instruction has been issued; it will not be sent a second time'
          : 'this restart request has ended',
      }
    }
    const deferred = sameRequest && last.result === RESTART_REQUEST_STATES.DEFERRED
    const requestedAt = Number.isFinite(live.requestedAt) ? Number(live.requestedAt) : null
    return {
      state: deferred ? RESTART_REQUEST_STATES.DEFERRED : RESTART_REQUEST_STATES.QUEUED,
      pending: true,
      reason: deferred ? last.reason : null,
      by: deferred ? last.by : null,
      at: deferred ? last.at : null,
      atLocal: deferred ? last.atLocal : null,
      requestedAt,
      requestedAtLocal: requestedAt === null ? null : localIsoTime(requestedAt),
      // How long the user has been waiting ALREADY.
      waitedMs: requestedAt === null ? null : Math.max(0, at - requestedAt),
      // NO DEADLINE, ON PURPOSE (user decision, 2026-11-02): a pending restart has
      // no expiry. It waits until the idle gate allows it or the user withdraws
      // it — nothing else ends it, and nothing pretends to.
      waitsUntilIdle: true,
      requesters: Array.isArray(live.requesters)
        ? live.requesters.map((entry) => (isPlainObject(entry) ? entry.sessionId : null)).filter(Boolean)
        : [],
      note: deferred
        ? 'the gate postponed this restart; the request is kept and retried until the conversations are done — there is no deadline'
        : 'the request is queued; it runs as soon as the idle gate allows it, however long that takes',
    }
  }
  if (last === null) {
    return { state: 'none', pending: false, reason: null, by: null, at: null, atLocal: null, note: 'no restart was ever requested' }
  }
  // THE REQUEST IS STILL QUEUED EVEN THOUGH THE INTENT IS GONE (t26).
  //
  // A record that says `queued` or `deferred` is the user's request, and the
  // interface must keep saying so after the in-memory intent has been lost - that
  // is exactly when the page said "nothing is queued" and the user believed it.
  const recordedFate = typeof last.result === 'string' ? last.result : ''
  if (recordedFate === RESTART_REQUEST_STATES.QUEUED || recordedFate === RESTART_REQUEST_STATES.DEFERRED) {
    const deferred = recordedFate === RESTART_REQUEST_STATES.DEFERRED
    const requestedAt = Number.isFinite(last.requestedAt) ? last.requestedAt : null
    return {
      state: recordedFate,
      pending: true,
      reason: deferred && typeof last.reason === 'string' ? last.reason : null,
      by: deferred && typeof last.by === 'string' ? last.by : null,
      at: deferred && Number.isFinite(last.at) ? last.at : null,
      atLocal: deferred && typeof last.atLocal === 'string' ? last.atLocal : null,
      requestedAt,
      requestedAtLocal: requestedAt === null ? null : localIsoTime(requestedAt),
      waitedMs: requestedAt === null ? null : Math.max(0, at - requestedAt),
      waitsUntilIdle: true,
      requesters: Array.isArray(last.requesters) ? last.requesters : [],
      note: deferred
        ? 'the gate postponed this restart and the request is kept; it is retried until the conversations are done'
        : 'this restart is still queued; it runs as soon as the idle gate allows it',
    }
  }
  // No live request: the record of the LAST one is the whole answer.
  //
  // ISSUE #12 follow-up (desktop field gap): the terminal fates are NOT "none".
  // Once the in-memory request is gone, the durable record still knows that the
  // restart was issued, failed, succeeded, was cancelled, or is executing — the
  // state label must say the same thing, or the page/health shows "no request"
  // for a restart that really happened (or really failed). `queued`/`deferred`
  // were handled above (they are still pending); an unknown/legacy result or no
  // record at all stays `none`.
  const terminalState = [
    RESTART_REQUEST_STATES.CANCELLED,
    RESTART_REQUEST_STATES.EXECUTING,
    RESTART_REQUEST_STATES.ISSUED,
    RESTART_REQUEST_STATES.FAILED,
    RESTART_REQUEST_STATES.SUCCEEDED,
  ].includes(last.result)
    ? last.result
    : 'none'
  const terminalNote = {
    [RESTART_REQUEST_STATES.ISSUED]: 'this restart was already issued; it will not be sent again',
    [RESTART_REQUEST_STATES.FAILED]: 'this restart request failed; the failure reason is in reason of this record',
    [RESTART_REQUEST_STATES.SUCCEEDED]: 'this restart request succeeded; the new instance verified it',
    [RESTART_REQUEST_STATES.CANCELLED]: 'this restart request was withdrawn; reason, who and when are in this record',
    [RESTART_REQUEST_STATES.EXECUTING]: 'this restart request is still being carried out',
  }[terminalState] ?? 'the last restart request is no longer pending'
  return {
    state: terminalState,
    pending: false,
    reason: typeof last.reason === 'string' ? last.reason : null,
    by: typeof last.by === 'string' ? last.by : null,
    at: Number.isFinite(last.at) ? last.at : null,
    atLocal: typeof last.atLocal === 'string' ? last.atLocal : null,
    requestedAt: Number.isFinite(last.requestedAt) ? last.requestedAt : null,
    requestedAtLocal: typeof last.requestedAtLocal === 'string' ? last.requestedAtLocal : null,
    waitedMs: Number.isFinite(last.waitedMs) ? last.waitedMs : null,
    requesters: Array.isArray(last.requesters) ? last.requesters : [],
    note: terminalNote,
  }
}

/**
 * DID THIS BOOT CONSUME THE PENDING RESTART, OR IS IT STILL WAITING FOR ONE?
 *
 * The boot recovery pass used to clear a pending restart unconditionally ("a
 * restart requested before the last shutdown has been consumed by this boot").
 * That is true only when the old instance had really STARTED the restart. A
 * request that was merely QUEUED (deferred by the idle gate, nothing executed:
 * `attempt === 0`, no snapshot) was never consumed by anything — dropping it on
 * the next boot is exactly the silent disappearance this change removes.
 *
 * The rule, in one place:
 *
 *   - the old instance executed it (`attempt > 0` or a snapshot was taken) →
 *     this boot replaced that instance: the request is CONSUMED, drop it with a
 *     record;
 *   - never executed and still FRESH → keep it, it is still what the user asked
 *     for;
 *   - never executed and older than `freshMs` → do not restart the host for a
 *     request from another day: drop it WITH a record.
 *
 * @param {{ restart?: object|null, now?: number, freshMs?: number }} [input]
 * @returns {{ action: 'none'|'keep'|'drop', why: string, detail: string }}
 */
export function decidePendingRestartOnBoot({
  restart = null,
  now = Date.now(),
  freshMs = RESTART_VERDICT_FRESH_MS,
  durable = null,
} = {}) {
  const request = isPlainObject(restart) ? restart : null
  if (request === null) {
    return { action: 'none', why: 'no-restart-pending', detail: 'nothing was pending' }
  }
  const at = Number.isFinite(Number(now)) ? Number(now) : Date.now()
  const requestedAt = Number.isFinite(request.requestedAt) ? Number(request.requestedAt) : 0
  const attempts = Number.isFinite(request.attempt) ? Math.trunc(request.attempt) : 0
  const executed = attempts > 0 || Boolean(request.snapshot)
  // ISSUE #12, C-3: DURABLE EVIDENCE FIRST. The checkpoint alone cannot tell
  // "never executed" from "issued by an old build that did not bump attempt".
  // The exit-intent credential and the pending verdict are the facts; when they
  // name THIS request, they decide before the in-memory shape does.
  const evidence = isPlainObject(durable) ? durable : {}
  const intent = isPlainObject(evidence.exitIntent) ? evidence.exitIntent : null
  const verdict = isPlainObject(evidence.verdict) ? evidence.verdict : null
  const restartKey = (() => {
    const generation = Number.isFinite(request.generation) ? Math.trunc(request.generation) : null
    const asked = Number.isFinite(request.requestedAt) ? Math.trunc(request.requestedAt) : null
    if (generation === null && asked === null) return null
    return `g${generation === null ? '?' : generation}@${asked === null ? '?' : asked}`
  })()
  const namesThisRequest = (record) => {
    if (record === null || restartKey === null) return false
    if (typeof record.requestKey === 'string' && record.requestKey !== '') return record.requestKey === restartKey
    const generation = Number.isFinite(record.generation) ? Math.trunc(record.generation) : null
    const asked = Number.isFinite(record.requestedAt) ? Math.trunc(record.requestedAt) : null
    if (generation === null && asked === null) return false
    return `g${generation === null ? '?' : generation}@${asked === null ? '?' : asked}` === restartKey
  }
  if (intent !== null && namesThisRequest(intent)) {
    if (intent.state === 'issued') {
      return {
        action: 'drop',
        why: 'already-issued',
        detail: 'this request was already issued to the OS/scheduler; a boot never sends it again',
      }
    }
    if (intent.state === 'prepared') {
      return {
        action: 'drop',
        why: 'died-while-preparing',
        detail: 'the previous boot died while the restart was only being prepared; it was never issued',
      }
    }
  }
  if (verdict !== null && namesThisRequest(verdict)
    && verdict.result === 'pending' && verdict.executionEntered === true) {
    return {
      action: 'drop',
      why: 'already-executed',
      detail: 'the durable verdict says the main flow already entered this restart; a boot never executes it again',
    }
  }
  if (executed) {
    return {
      action: 'drop',
      why: 'consumed-by-boot',
      detail: 'the previous instance had already started this restart (attempts ' + attempts + ')',
    }
  }
  const age = at - requestedAt
  const window = Number.isFinite(freshMs) ? Number(freshMs) : RESTART_VERDICT_FRESH_MS
  if (age <= window) {
    return {
      action: 'keep',
      why: 'never-executed-and-fresh',
      detail: 'queued ' + Math.max(0, age) + ' ms ago and never executed; this boot carries it out',
    }
  }
  return {
    action: 'drop',
    why: 'stale-never-executed',
    detail: 'queued ' + Math.max(0, age) + ' ms ago (> ' + window + ' ms) and never executed',
  }
}

/**
 * The plugin's whole runtime state.
 *
 * @param {object} ctx
 * @param {object} config the normalized config
 * @param {{
 *   backupChoiceSource?: string,
 *   env?: object,
 *   snapshot?: Function,
 *   runCommand?: Function,
 *   scheduleDetached?: Function,
 *   launchWatcher?: Function,
 *   probeInstance?: Function,
 * }} [options] `env` replaces parts of the detected environment and the
 *   functions replace the side-effecting primitives of the restart path. They
 *   exist so a restart can be exercised without spawning a process or touching
 *   the real profile; production never passes them.
 */
export function createRuntime(ctx, config, options = {}) {
  const log = createLogger(ctx)
  // C-HOST-1: every timer in this plugin goes through the plugin-owned adapter
  // (lib/plugin-timer.js). `apply` builds ONE adapter per plugin instance and
  // passes it in; a direct `createRuntime` call (tests, tools) gets its own.
  // `ctx.interval` / `ctx.timeout` are never called directly any more: the host
  // moved its timer service key between releases, and timers taken from the
  // host service would outlive this plugin's fiber after a hot reload.
  const timer = options.timer
    && typeof options.timer.interval === 'function'
    && typeof options.timer.timeout === 'function'
    ? options.timer
    : createPluginTimer(ctx)
  const env = {
    ...detectEnvironment(),
    ...(options.env && typeof options.env === 'object' ? options.env : {}),
  }
  // The ONE pre-restart snapshot entry: every restart mode uses it.
  const snapshotFn = typeof options.snapshot === 'function' ? options.snapshot : takePreRestartSnapshot
  const runCommandFn = typeof options.runCommand === 'function' ? options.runCommand : runCommandNow
  const scheduleDetachedFn = typeof options.scheduleDetached === 'function'
    ? options.scheduleDetached
    : scheduleDetachedRestart
  // The rollback watcher is started OUTSIDE the host process, so it survives the
  // death of the host — which is what a hosted restart does.
  const launchWatcherFn = typeof options.launchWatcher === 'function'
    ? options.launchWatcher
    : launchDetachedWatcher
  // The health confirmation of the new instance (in-process; the detached
  // watcher has its own, outside the host).
  const probeInstanceFn = typeof options.probeInstance === 'function'
    ? options.probeInstance
    : waitForHealthyInstance
  const stateFile = resolveStateFile(config)
  // BOOT-1 (issue #12): the pending verdict as it was when this runtime came to
  // life. apply() re-takes this exact snapshot after createRuntime and before
  // runBootStateWiring; taking it here as well keeps a directly-built runtime
  // (tests, tools) on the same rule: a record written LATER is never settled by
  // the boot that wrote it.
  let pendingVerdictAtBoot = null
  try {
    pendingVerdictAtBoot = readRestartVerdict(path.dirname(stateFile))
  } catch {
    pendingVerdictAtBoot = null
  }

  // THE ID OF THIS INSTANCE (2026-12-08).
  //
  // The hand-over record says which instance wrote it, so an instance never
  // takes over its OWN hand-over: the instance that wrote it is gone, and
  // this one is not it.
  const instanceId = crypto.randomBytes(6).toString('hex')

  // THE LOADER AS IT LOOKED WHEN THIS INSTANCE STARTED (2026-12-08).
  //
  // This is the only way to tell "the hot reload replaced ME" from "the hot
  // reload replaced somebody else": the host gives every new instance a new
  // uid, so a changed uid for THIS plugin means this instance is the one
  // that was replaced. The snapshot is taken here, at the last moment before
  // anything can be edited - the same rule the apply router follows.
  const loadSnapshot = readLoaderSnapshot(serviceOf(ctx, 'loader'))

  // HOW LONG THE DYING INSTANCE WAITS FOR THE HAND-OVER (2026-12-08). A test
  // shortens it; production waits three seconds at most.
  const escalationWaitMs = Number.isFinite(options.escalationWaitMs) && options.escalationWaitMs >= 0
    ? Math.trunc(options.escalationWaitMs)
    : ESCALATION_WAIT_MS

  // THE FILE OPERATIONS OF THE HAND-OVER RECORD. They are injectable so a
  // test can make the disk misbehave - a record that CANNOT be deleted is
  // exactly the case review F2b is about, and it cannot be produced any other
  // way without breaking the disk of the machine the suite runs on.
  const escalationIo = options.escalationIo !== null && typeof options.escalationIo === 'object'
    ? options.escalationIo
    : {}

  // THE LEFTOVERS OF 0.8.6 (2026-11-03): a machine that upgraded from 0.8.6
  // still carries the watchdog's one-off scheduled task (a systemd user unit
  // on Linux) and its state files. The 0.9.0 code does not know them, so it
  // cleans them up ONCE - here, where the state directory is known and before
  // anything else reads or writes it.
  try {
    const legacy = cleanupLegacyWatchdogArtifacts({
      stateDir: path.dirname(stateFile),
      platform: env.platform,
    })
    if (legacy.removedFiles.length > 0 || legacy.removedUnits.length > 0) {
      log.warn('the leftovers of the 0.8.6 watchdog were removed: '
        + legacy.removedFiles.join(', ')
        + (legacy.removedUnits.length > 0 ? ' / ' + legacy.removedUnits.join(', ') : ''))
    }
  } catch (error) {
    // The cleanup never throws; this is only the belt to that pair of braces.
    log.warn('the legacy cleanup could not run:', String(error))
  }

  const loaded = readState(stateFile, Date.now())
  if (loaded.corrupt) {
    log.warn(`checkpoint ${stateFile} is unreadable (${loaded.error || 'parse error'}); starting from a fresh state`)
  } else if (loaded.repaired) {
    log.warn(`checkpoint ${stateFile} needed repair; unknown or invalid fields were dropped`)
  }
  let state = loaded.state
  // THE IDENTITY SEAM (2026-12-13, review F8).
  //
  // It is defined HERE, before the boot, because the boot has to ask it too:
  // the checkpoint asks "is this session a delegated child?" through this
  // resolver, and the answer comes from the host - not from the fact that
  // somebody was refused once.
  //
  // `liveAgent` and `sessionIdentityOf` used to live further down; they are
  // the same two functions, only earlier.
  const liveAgent = (sessionId) => {
    if (!sessionId) return undefined
    try {
      if (ctx.agents && typeof ctx.agents.get === 'function') {
        const agent = ctx.agents.get(sessionId)
        if (agent) return agent
      }
    } catch {}
    return undefined
  }

  /**
   * WHAT THE HOST KNOWS ABOUT A SESSION (2026-12-13, restart cycle, step 1).
   *
   * This is the resolver `rootSessionIdOf` walks the parent chain with: it
   * answers "is this session a delegated child, and which session created
   * it". A session that is not attached cannot be read, and the chain stops
   * there.
   *
   * @param {string} sessionId
   * @returns {{ origin: string|null, parentSession: string|null }|null}
   */
  const sessionIdentityOf = (sessionId) => {
    const agent = liveAgent(sessionId)
    if (!agent) return null
    return {
      origin: sessionOriginOf(agent),
      parentSession: subagentParentOf(agent),
    }
  }

  // THE PID OF THE BOOT BEFORE THIS ONE (2026-12-08, review R1).
  //
  // It is read HERE, because `beginBoot` overwrites it with the pid of this
  // process - and because it is the only fact that tells a real host restart
  // from a plugin reload:
  //
  //   - a bootPid that is THERE and is NOT this process → the host really
  //     restarted, and a hand-over record of that boot is a leftover.
  //   - a bootPid that IS this process → the plugin was hot-reloaded, and a
  //     hand-over written a moment ago is the one of the instance that was
  //     replaced.
  //   - NO bootPid (the checkpoint was never written, or it cannot be read)
  //     → NOTHING IS KNOWN. That is not the same thing as "the host
  //     restarted": a plugin that is hot-reloaded before its first write has
  //     no checkpoint either, and throwing its hand-over away is exactly the
  //     accident of 2026-12-08.
  const rawBootPid = state !== null && typeof state === 'object' ? state.bootPid : null
  const numericBootPid = typeof rawBootPid === 'number'
    ? rawBootPid
    : (typeof rawBootPid === 'string' && rawBootPid.trim() !== '' ? Number(rawBootPid) : Number.NaN)
  // `null` means "the checkpoint does not say" - NOT "pid 0" (which is what
  // `Number(null)` would say, and which would look like another process).
  const previousBootPid = Number.isFinite(numericBootPid) ? numericBootPid : null
  const boot = beginBoot(state, { pid: process.pid, now: Date.now(), resolveSession: sessionIdentityOf })
  state = boot.state
  const bootId = state.bootId

  // THE LEFTOVERS OF A BUILD THAT DID NOT KNOW THE RULE (2026-12-13, restart
  // cycle, step 1). The checkpoint counts them; the log says how many there
  // were, because a number nobody can see is a number nobody can check.
  if (boot.droppedSubagentRequesters > 0) {
    log.warn(
      `dropped-subagent-requester: ${boot.droppedSubagentRequesters} requester(s) named a delegated child session; the host refuses those for ever, so they are not woken`,
      { dropped: boot.droppedSubagentRequesters },
    )
  }
  if (boot.clearedSubagentSessions > 0) {
    log.warn(
      `subagent-owner: ${boot.clearedSubagentSessions} pending session(s) were owned by subagent routing; they are cleared instead of being retried`,
      { cleared: boot.clearedSubagentSessions },
    )
  }

  // THE INSTANCE RECORD exists from the first moment of this boot: it carries
  // the boot id (which tells the rollback watcher that this instance is the
  // one being replaced). As soon as the web server is known, the record is
  // written again — with the port of this instance and its access link.
  try {
    writeAccessRecord({
      stateDir: path.dirname(stateFile),
      bootId,
      pid: process.pid,
      // THE SECOND GENERATION (2026-12-13, step 4): the boot id says which
      // process, the uid says which instance of this plugin.
      pluginUid: pluginUidOf(loadSnapshot, SELF_PACKAGE_NAME),
    })
  } catch (error) {
    log.warn('could not write the instance record:', String(error))
  }

  let pollTimer
  let recoverTimer
  let disposed = false
  let lastPersistError
  /**
   * The tool registrations that failed. A failed registration is recorded and
   * logged, never thrown: the plugin still loads and the other tools still work.
   */
  const toolErrors = []
  /**
   * The routes of this plugin that the web server accepted, and the ones it
   * refused. The boot check of the restart record reports them.
   */
  const registeredRoutes = []
  const routeErrors = []

  const persist = () => {
    try {
      writeState(stateFile, writeProfileDirFact(state, resolveProfileDirDetailed(), Date.now()), Date.now())
      lastPersistError = undefined
    } catch (error) {
      if (lastPersistError !== String(error)) {
        lastPersistError = String(error)
        log.warn(`could not write checkpoint ${stateFile}:`, String(error))
      }
    }
  }

  /**
   * THE STRICT CHECKPOINT WRITE (C-SLEEP-2 §5).
   *
   * Used only for the one-time shutdown ticket: the ticket may only be spent
   * when the cleared checkpoint is DURABLY on disk before the shutdown command
   * is spawned. `persist` above keeps its forgiving behaviour (swallow + warn)
   * for every other caller; this one answers the caller synchronously:
   *
   *   true   the atomic write, fsync, rename and read-back verification all
   *          succeeded — the sleep section on disk is what was written;
   *   false  anything failed (the caller must roll back its own ticket state
   *          and must not spawn anything).
   *
   * The failure is recorded in `lastPersistError` and logged, exactly like a
   * failing ordinary persist, but it is never swallowed silently.
   *
   * @returns {boolean}
   */
  const persistStrict = () => {
    try {
      writeStateStrict(stateFile, writeProfileDirFact(state, resolveProfileDirDetailed(), Date.now()), Date.now())
      lastPersistError = undefined
      return true
    } catch (error) {
      lastPersistError = String(error)
      log.warn(`could not strictly write checkpoint ${stateFile}:`, String(error))
      return false
    }
  }

  const stopPolling = () => {
    if (typeof pollTimer === 'function') {
      try {
        pollTimer()
      } catch {}
      pollTimer = undefined
    }
  }

  const startPolling = () => {
    if (pollTimer !== undefined) return
    pollTimer = timer.interval(() => {
      try {
        tick()
      } catch (error) {
        log.warn('defer tick failed:', String(error))
      }
    }, Math.max(250, config.deferPollMs))
  }

  /** When the last conversation activity was observed; the settle window starts here. */
  let lastActivityAt = Date.now()

  /**
   * When a busy conversation was seen for the last time.
   *
   * The quiet window measures the time since the last REAL work: a running
   * turn or a queued message. The host polls the agent list every few
   * seconds, so this marker follows the work exactly — and it is NOT reset by
   * the routine session events the interface produces while it synchronises
   * (those used to reset the window every 2-3 seconds, so a window longer
   * than that interval could never fill and the restart never fired).
   */
  let lastBusyAt = 0

  /**
   * When the "the restart is waiting for a long time" line was logged last.
   *
   * The gate polls every few seconds, so the line is rate limited: at most one
   * per minute for the SAME restart request. A new request (`requestedAt`
   * changed) logs right away.
   */
  let longWaitLog = { at: 0, requestedAt: 0 }
/** The last "this restart is still queued" line: one per minute per request. */
let queueDiagLog = { at: 0, requestedAt: 0 }

  /**
   * When the diagnostic line of the restart gate was logged last.
   *
   * The gate is evaluated every few seconds, so the line is rate limited to
   * once a minute: it says what the gate decided and why, which is the first
   * thing to look at when "the restart never happens" is reported.
   */
  let lastDecisionLogAt = 0

  /**
   * WHO reset the quiet window last — DIAGNOSTICS ONLY (2026-11-02).
   *
   * `lastActivityAt` is what the settle window counts from. Until now nothing
   * recorded WHICH event moved it, so "the restart never fires" could only be
   * guessed at: a member's status report, the interface syncing, a queued
   * message — all three look identical from the outside.
   *
   * This records the source of the last reset. It changes NO decision: the
   * callers below were already calling `noteActivity()`, and they still call it
   * exactly where they did before. The only new thing is the label.
   */
  let quietReset = { by: 'none', at: 0, sessionId: null, isSubagent: false }

  /** The reset source as the payloads expose it (flat keys, easy to read). */
  const quietResetInfo = () => ({
    quietResetBy: quietReset.by,
    quietResetAt: quietReset.at,
    quietResetSessionId: quietReset.sessionId,
    quietResetIsSubagent: quietReset.isSubagent,
  })

  /**
   * THE LAST GATE DECISION, as it was written down.
   *
   * `null` means no decision has been recorded on this machine yet. It is never
   * invented: an absent record is reported as absent.
   *
   * WHY ITS OWN FILE (`restart-gate.json` next to the state file): the state
   * document is rebuilt from a whitelist on every boot, so any extra key put
   * there is dropped — and it also marks the state as "repaired", which is a
   * false alarm. A separate file keeps the two concerns apart.
   */
  let lastGateRecord = null

  /** Where the gate record lives. */
  const gateRecordPath = () => path.join(path.dirname(stateFile), 'restart-gate.json')

  /** The record of the previous boots; null when there is none (or it is broken). */
  const readGateRecordFile = () => {
    try {
      const parsed = JSON.parse(fs.readFileSync(gateRecordPath(), 'utf8'))
      return isPlainObject(parsed) ? parsed : null
    } catch {
      return null
    }
  }

  /** Write the record down. A failure is logged, never thrown: this is diagnostics. */
  const writeGateRecordFile = (record) => {
    try {
      fs.writeFileSync(gateRecordPath(), `${JSON.stringify(record, null, 2)}\n`, 'utf8')
      return true
    } catch (error) {
      log.warn('could not write the restart-gate record:', String(error))
      return false
    }
  }

  /**
   * The last gate decision: what it was, why, who blocked it, how long the
   * request had waited and how many attempts there were — plus the reset source
   * AS IT WAS at that decision (the live one is reported separately, next to it,
   * so the two are never confused).
   *
   * `null` when the gate has not decided anything on this machine yet.
   */
  const restartGateInfo = () => {
    const recorded = lastGateRecord !== null ? lastGateRecord : readGateRecordFile()
    return recorded === null ? null : { ...recorded }
  }

  /**
   * Record REAL conversation activity (a turn that started or ended, a message
   * that was queued, a session event that says work happened).
   *
   * The routine session events of the interface do NOT go through here: they
   * would keep the quiet window from ever filling.
   *
   * @param {'agent-status'|'session-event'|'inbox-inserted'} [source] where the
   *   activity came from (diagnostics only — the window moves either way)
   * @param {{ sessionId?: string|null, isSubagent?: boolean }} [detail] what it
   *   was about, when the caller knows
   */
  const noteActivity = (source = 'session-event', detail = {}) => {
    const now = Date.now()
    // A ROUTINE HEARTBEAT IS NOT WORK (2026-11-02). The host pulses
    // `agent/status` every few seconds per session; the docstring above always
    // claimed those pulses do not reach here, and they did (see the
    // `agent/status` hook: `runtime.noteActivity('agent-status', ...)`). Since
    // `quietSince()` reads this marker, every pulse re-armed the settle window -
    // a 10 s window could never fill against a 2-3 s heartbeat, so the restart
    // never fired. The heartbeat is still recorded for the diagnostics (who
    // reset the window, and when); it just does not count as work.
    if (source === 'agent-status') {
      quietReset = {
        by: source,
        at: now,
        sessionId: detail.sessionId === undefined || detail.sessionId === null ? null : String(detail.sessionId),
        isSubagent: detail.isSubagent === true,
      }
      return
    }
    lastActivityAt = now
    quietReset = {
      by: source,
      at: lastActivityAt,
      sessionId: detail.sessionId === undefined || detail.sessionId === null ? null : String(detail.sessionId),
      isSubagent: detail.isSubagent === true,
    }
  }

  /** Queued inbox messages an agent still has to process (nextTurn / nextStep). */
  const pendingInboxCount = (agent) => {
    let count = 0
    try {
      const inbox = agent && agent.inbox
      if (!inbox) return 0
      for (const key of ['nextTurn', 'nextStep']) {
        const queue = inbox[key]
        if (Array.isArray(queue) && queue.length > 0) count += queue.length
      }
      if (count === 0 && inbox.hasPending === true) count = 1
    } catch {}
    return count
  }

  /**
   * A short human-readable duration for the log ("45s", "2m 5s", "1h 3m").
   *
   * @param {number} ms
   * @returns {string}
   */
  const describeWait = (ms) => {
    const total = Math.max(0, Math.round(Number(ms) || 0))
    const seconds = Math.floor(total / 1000)
    if (seconds < 60) return `${seconds}s`
    const minutes = Math.floor(seconds / 60)
    if (minutes < 60) {
      const rest = seconds % 60
      return rest === 0 ? `${minutes}m` : `${minutes}m ${rest}s`
    }
    const hours = Math.floor(minutes / 60)
    const restMinutes = minutes % 60
    return restMinutes === 0 ? `${hours}h` : `${hours}h ${restMinutes}m`
  }

  /**
   * The readable names of the sessions that hold the restart.
   *
   * A session without a title falls back to its id: the log has to say WHO
   * holds the restart, and an empty name would say nothing.
   *
   * @param {any[]} blockedBy
   * @returns {string}
   */
  const describeBlockers = (blockedBy) => {
    const list = Array.isArray(blockedBy) ? blockedBy : []
    const names = []
    for (const entry of list) {
      if (!entry || typeof entry !== 'object') continue
      const name = typeof entry.name === 'string' && entry.name.trim() !== ''
        ? entry.name.trim()
        : (typeof entry.label === 'string' && entry.label.trim() !== ''
          ? entry.label.trim()
          : String(entry.sessionId || ''))
      if (name === '') continue
      names.push(name)
    }
    if (names.length === 0) return 'another conversation'
    if (names.length === 1) return names[0]
    return names.join(', ')
  }

  /**
   * The readable identity of one blocker: WHAT it is (a session or a
   * subagent) and HOW it is called.
   *
   * A subagent has no title of its own, so it is named after the session that
   * created it ("<that session>'s subagent"). A raw session id never reaches
   * the interface: an unknown name is a generic one.
   *
   * @param {string} sessionId
   * @param {any} agent
   * @returns {{ kind: 'session'|'subagent', label: string|null, name: string, parentTitle: string|null, parentSessionId: string|null }}
   */
  const describeBlocker = (sessionId, agent) => {
    // ONE 口径 for "is this a conversation" (2026-12-13): the session header
    // the host writes down. A delegated child is a child even when its parent
    // cannot be read -- the old rule (`subagentParentOf`) answered "it is a
    // conversation" for a child without a readable parent, and a child was then
    // treated as a conversation that could be woken.
    const isRoot = agent ? isRootAgent(ctx, agent) : true
    const parent = agent ? subagentParentOf(agent) : null
    if (isRoot) {
      let title = null
      try { title = sessionTitle(sessionId) } catch { /* a missing title is not a problem */ }
      const label = title ? String(title) : null
      return {
        kind: 'session',
        // The label is the title of the session itself.
        label,
        // The full name of the blocker: its title — or NOTHING when it has no
        // title. A generic name ("会话") says nothing and would end up in the
        // interface as "会话「会话」" or as a list of three identical
        // entries; the client decides what to write when the name is empty.
        name: label || '',
        parentTitle: null,
        parentSessionId: null,
      }
    }
    let parentTitle = null
    try { parentTitle = sessionTitle(parent) } catch { /* a missing title is not a problem */ }
    const title = parentTitle ? String(parentTitle) : null
    return {
      kind: 'subagent',
      // The label is the title of the session that created it: the UI shows
      // "子智能体（<that title>）".
      label: title,
      // The full name of the blocker: "<that session>'s subagent".
      name: title ? `${title}的子智能体` : '子智能体',
      parentTitle: title,
      parentSessionId: parent,
    }
  }

  /**
   * The tracker of the QUEUED messages.
   *
   * It remembers for how long a session has had an unclaimed inbox message, so
   * a message that nobody claims stops blocking the restart instead of
   * blocking it for ever. A session that is RUNNING is never judged here: a
   * live turn always blocks, under every grace setting.
   */
  const queuedTracker = createQueuedTracker()

  /** The sessions the tracker saw in the last round (for the cleanup). */
  const queuedSessions = new Set()

  /**
   * Every conversation that is still working, subagents and teammates included.
   * 'running' is a live turn; 'queued' is inbox work that has not started yet.
   *
   * A queued message only blocks the restart until the grace window
   * (`queuedGraceMs`) is over: after that it is stuck — nobody will ever claim
   * it — so it stops blocking the restart and is named in the log. A running
   * conversation ALWAYS blocks.
   *
   * Every entry carries the kind of the blocker and a readable name, so the
   * interface can tell a session from a subagent and never has to show a raw
   * session id.
   */
  const busyAgents = () => {
    const out = []
    let agents = []
    try {
      agents = ctx.agents.list() || []
    } catch {
      agents = []
    }
    const seen = new Set()
    for (const agent of agents) {
      try {
        if (!agent || !agent.id) continue
        const sessionId = String(agent.id)
        seen.add(sessionId)
        const described = describeBlocker(sessionId, agent)
        if (agent.status === 'running') {
          // A live turn ALWAYS blocks the restart — under every grace
          // setting. The queued timer of that session is dropped: the work is
          // being done, so it is not a stuck queue.
          queuedTracker.forget(sessionId)
          out.push({ sessionId, reason: 'running', ...described })
        } else if (pendingInboxCount(agent) > 0) {
          const observed = queuedTracker.observe(sessionId, true, config.queuedGraceMs)
          if (observed.becameStale) {
            // The message has been waiting longer than the grace window and
            // nobody claimed it: it is stuck. The session is named here, so
            // the user can see WHICH conversation holds the queue.
            log.warn(
              `the queued message of session ${sessionId} has been waiting ${describeWait(observed.ageMs)} and nobody claimed it; it no longer blocks the restart`,
              {
                sessionId,
                ageMs: observed.ageMs,
                queuedGraceMs: config.queuedGraceMs,
              },
            )
          }
          if (observed.blocking) out.push({ sessionId, reason: 'queued', ...described })
        } else {
          // No queued work any more: the timer of that session is dropped, so
          // a NEW queue starts counting from zero.
          queuedTracker.observe(sessionId, false, config.queuedGraceMs)
        }
      } catch {}
    }
    // A session that is gone (closed) drops its record as well.
    for (const sessionId of queuedSessions) {
      if (!seen.has(sessionId)) queuedTracker.forget(sessionId)
    }
    queuedSessions.clear()
    for (const sessionId of seen) queuedSessions.add(sessionId)
    // Real work is still going on: the quiet window starts over. This is the
    // marker that makes the quiet window measure "since the last real work"
    // instead of "since the last session event of any kind".
    if (out.length > 0) lastBusyAt = Date.now()
    return out
  }

  /**
   * The disarmed-goal records of the checkpoint: one entry per session whose
   * goal this plugin disarmed and has not re-armed yet.
   */
  const disarmedGoalRecords = () => (
    state.disarmedGoals && typeof state.disarmedGoals === 'object' ? state.disarmedGoals : {}
  )

  /**
   * The LEGACY (pause-based) parked-goal records of the checkpoint. They are
   * still read so a goal the previous build paused can be resumed once.
   */
  const parkedGoalRecords = () => (
    state.parkedGoals && typeof state.parkedGoals === 'object' ? state.parkedGoals : {}
  )

  /**
   * SESSIONS THAT STILL HAVE A GOAL TO FINISH (bug, 2026-11-11).
   *
   * WHY (user report, verbatim): "有一个目标在跑，但是呢，他自己停了下来，然后
   * 直接就关机了". A goal drives itself one round at a time, and between two
   * rounds the session has NO running turn — so `busyAgents()` called it idle
   * and the power-off path took the machine down in the middle of the work.
   *
   * The restart does not need this: it parks the goal first on purpose. The
   * power-off path cannot park anything (the machine is about to be gone), so
   * it must WAIT while an armed goal still has work to do.
   *
   * @returns {{ sessionId: string, goal: object }[]}
   */
  const goalBusySessions = () => {
    const out = []
    let agents = []
    try {
      agents = ctx.agents.list() || []
    } catch {
      agents = []
    }
    for (const agent of agents) {
      try {
        if (!agent || !agent.id) continue
        const sessionId = String(agent.id)
        const goal = goalFor(sessionId, agent)
        if (!goal || typeof goal !== 'object') continue
        // THE REAL FIELDS (bug, 2026-11-11). A goal carries `phase` and
        // `activation` — NOT the booleans `activated` / `active` the old check
        // read, so a paused or a disarmed goal could never be recognised as
        // "not running". `selectBusyGoals` reads the fields the host really
        // sets, and only an armed goal that still has rounds left is work in
        // progress.
        out.push({ sessionId, goal })
      } catch {}
    }
    return selectBusyGoals(out)
  }

  /** The live goal of a session, or undefined when it has none. */
  const goalFor = (sessionId, agent) => {
    const target = agent || liveAgent(sessionId)
    if (!target) return undefined
    try {
      return ctx.goals.get(target)
    } catch {
      return undefined
    }
  }

  /**
   * Disarm the goal of one session so a pending restart can proceed.
   *
   * `ctx.goals.disarm(agent)` removes the process-local continuation authority
   * WITHOUT touching the durable goal: the goal stays `active`, the round that
   * is running right now still finishes normally (no turn is cancelled and
   * nothing is lost), but the goal round driver will not start another round.
   * That is what lets the session go idle so the restart can proceed; after the
   * boot the goal is re-armed through `ctx.goals.resume(...)`.
   *
   * Never throws: a failed disarm is reported instead of propagated, so it can
   * never break the restart gate.
   */
  const disarmGoal = (sessionId, agent, { reason } = {}) => {
    // A session id like `__proto__` would land on the prototype of the
    // session map: it is refused, and NOTHING is written.
    if (isForbiddenSessionId(sessionId)) {
      return { sessionId, disarmed: false, reason: 'invalid-session-id', error: 'invalid-session-id' }
    }
    const target = agent || liveAgent(sessionId)
    if (!target) {
      return { sessionId, disarmed: false, reason: GOAL_BLOCK_REASONS.NO_AGENT, error: 'session-not-live' }
    }
    const goal = goalFor(sessionId, target)
    if (!goal || typeof goal !== 'object') return { sessionId, disarmed: false, reason: 'no-goal' }
    const goalId = goal.id == null ? null : String(goal.id)
    // THE OWNERSHIP OF THE DISARM (bug, 2026-11-12).
    //
    // The revision is read BEFORE the disarm: the write of `ctx.goals.disarm`
    // may land later, and the record has to carry the revision the goal had
    // when this plugin took it away — that is the revision the boot compares
    // the live goal with to see whether somebody armed it again.
    const goalRevision = Number.isFinite(goal.revision) ? goal.revision : null
    // Which restart cycle this disarm belongs to.
    const cycle = Number.isFinite(state.restart?.generation) ? state.restart.generation : null
    const { disarms, reported } = selectGoalDisarms([{ sessionId }], {
      getGoal: () => goal,
      disarmedGoals: disarmedGoalRecords(),
      parkedGoals: parkedGoalRecords(),
    })
    if (disarms.length === 0) {
      const blockReason = reported.length > 0 ? reported[0].reason : 'goal-not-disarmable'
      return { sessionId, disarmed: false, goalId, reason: blockReason }
    }
    const goals = ctx.goals
    if (!goals || typeof goals.disarm !== 'function') {
      return { sessionId, disarmed: false, goalId, reason: 'disarm-unavailable', error: 'goals.disarm is not available' }
    }
    let outcome
    try {
      outcome = goals.disarm(target)
    } catch (error) {
      return { sessionId, disarmed: false, goalId, reason: 'disarm-failed', error: describeError(error) }
    }
    const onDisarmed = () => {
      // WHY, WHICH CYCLE AND WHICH REVISION, all in one write: the record is
      // the OWNERSHIP of this disarm, and the boot has to be able to tell it
      // apart from the disarms of days ago without reading a clock.
      setDisarmedGoal(state, sessionId, { goalId, disarmedAt: Date.now(), reason, cycle, goalRevision })
      persist()
      log.info(`disarmed goal ${goalId} of session ${sessionId}; the running round still finishes and the goal is re-armed after the restart`)
    }
    if (outcome && typeof outcome.then === 'function') {
      outcome.then(onDisarmed, (error) => {
        log.warn(`could not disarm goal ${goalId} of session ${sessionId}:`, describeError(error))
      })
      return { sessionId, disarmed: true, goalId, reason: GOAL_BLOCK_REASONS.ACTIVE, pending: true }
    }
    onDisarmed()
    return { sessionId, disarmed: true, goalId, reason: GOAL_BLOCK_REASONS.ACTIVE }
  }

  /**
   * The live SESSION of a session id: the readable conversation surface
   * (`deriveMessages` / `requestHeader` / `requestContext` / `snapshotEvents`).
   * Falls back to the live agent's session when the sessions service is absent.
   */
  const liveSession = (sessionId) => {
    if (!sessionId) return undefined
    try {
      const sessions = ctx.get('sessions')
      if (sessions && typeof sessions.get === 'function') {
        const session = sessions.get(String(sessionId))
        if (session) return session
      }
    } catch {}
    const agent = liveAgent(sessionId)
    return agent && agent.session ? agent.session : undefined
  }

  /** Read the readable surface of one live session. Never throws. */
  const readSession = (sessionId) => {
    const session = liveSession(sessionId)
    if (!session) return { session: undefined, messages: undefined, header: undefined, requestContext: undefined, events: undefined }
    const read = (fn) => {
      try {
        return typeof session[fn] === 'function' ? session[fn]() : undefined
      } catch {
        return undefined
      }
    }
    return {
      session,
      messages: read('deriveMessages'),
      header: read('requestHeader'),
      requestContext: read('requestContext'),
      events: read('snapshotEvents'),
    }
  }

  /**
   * The context-overflow verdict of a session, from its LIVE surface only.
   *
   * Evidence: the newest assistant message `usage.inputTokens` versus the
   * session's `contextWindow`, or a recent turn / event that failed with a
   * context-window error. Unknown numbers never mean overflow, so an unknown
   * session keeps the normal resume path. Never throws.
   */
  const overflowFor = (sessionId) => {
    const unknown = { over: false, inputTokens: null, contextWindow: null, detail: null }
    try {
      const read = readSession(sessionId)
      if (!read.session) return unknown
      const info = read.requestContext
      const contextWindow = info && typeof info === 'object' && Number.isFinite(info.contextWindow) ? info.contextWindow : null
      return contextOverflow({ messages: read.messages, contextWindow, events: read.events })
    } catch {
      return unknown
    }
  }

  /**
   * Hand an over-limit session off to a fresh, usable session.
   *
   * A session whose conversation outgrew the model window can neither continue
   * nor be compacted: every request fails with "context window exceeds limit",
   * and the compaction request needs the same oversized context. The handoff
   * carries what still fits — the goal objective, the checkpoint reasons and a
   * bounded tail of the conversation — into a NEW live agent/session, then marks
   * the old session and disarms its goal so it stops issuing doomed requests.
   *
   * Nothing is created when the source cannot be read.
   *
   * @param {{ sessionId?: string, maxChars?: number, callerAgent?: object }} [options]
   * @returns {Promise<object>} `{ ok, sessionId, carriedChars, instruction }`
   */
  const handoff = async ({ sessionId, maxChars, callerAgent } = {}) => {
    const requested = typeof sessionId === 'string' && sessionId.trim() !== '' ? sessionId.trim() : null
    const sourceId = requested !== null ? requested : (callerAgent && callerAgent.id ? String(callerAgent.id) : null)
    if (sourceId === null) {
      return { ok: false, error: 'no-session', instruction: 'No source session: pass sessionId, or call this tool from the session that should be handed off.' }
    }
    // A session id like `__proto__` would land on the prototype of the
    // session map: it is refused, and NOTHING is written.
    if (isForbiddenSessionId(sourceId)) {
      return {
        ok: false,
        error: 'invalid-session-id',
        sourceSessionId: sourceId,
        detail: `"${sourceId}" is not a usable session id.`,
      }
    }
    const read = readSession(sourceId)
    if (!read.session) {
      return {
        ok: false,
        error: 'source-session-not-live',
        sourceSessionId: sourceId,
        instruction: `Session ${sourceId} is not live in this process, so its conversation cannot be read and no handoff was created.`,
      }
    }
    if (read.messages === undefined) {
      return {
        ok: false,
        error: 'source-unreadable',
        sourceSessionId: sourceId,
        instruction: `Session ${sourceId} did not expose its messages, so no handoff was created.`,
      }
    }
    const header = read.header
    const cwd = header && typeof header.cwd === 'string' && path.isAbsolute(header.cwd) ? header.cwd : null
    if (cwd === null) {
      return {
        ok: false,
        error: 'source-cwd-unknown',
        sourceSessionId: sourceId,
        instruction: `Session ${sourceId} has no absolute working directory in its header, so a new session could not be created for the handoff.`,
      }
    }

    const goal = goalFor(sourceId)
    const objective = goal && typeof goal === 'object'
      ? [goal.objective, goal.title, goal.description].find((value) => typeof value === 'string' && value.trim() !== '') ?? null
      : null
    const entry = sessionEntry(state, sourceId)
    const goalLabel = entry && entry.goal && entry.goal.goalId != null
      ? String(entry.goal.goalId)
      : (goal && goal.id != null ? String(goal.id) : null)
    const budget = Number.isFinite(maxChars) && maxChars > 0 ? Math.trunc(maxChars) : HANDOFF_DEFAULT_MAX_CHARS
    const composed = composeHandoff({
      sessionId: sourceId,
      objective,
      goalLabel,
      reasons: entry && Array.isArray(entry.reasons) ? entry.reasons : [],
      messages: read.messages,
      maxChars: budget,
    })

    const newSessionId = 'session-' + crypto.randomUUID()
    let created
    try {
      created = await ctx.agents.create({
        sessionId: newSessionId,
        meta: { cwd, parentSession: sourceId, createdAt: Date.now() },
      })
    } catch (error) {
      const detail = describeError(error)
      log.warn(`could not create the handoff session for ${sourceId}:`, detail)
      return {
        ok: false,
        error: 'create-failed',
        sourceSessionId: sourceId,
        detail,
        instruction: `The new session could not be created (${detail}); session ${sourceId} is unchanged.`,
      }
    }
    let newAgent = created && typeof created === 'object' ? (created.agent ?? created.handle ?? created) : undefined
    if (!newAgent || typeof newAgent.followup !== 'function' || newAgent.id === undefined) newAgent = liveAgent(newSessionId)
    if (!newAgent || typeof newAgent.followup !== 'function') {
      return {
        ok: false,
        error: 'handoff-agent-unavailable',
        sourceSessionId: sourceId,
        sessionId: newSessionId,
        instruction: `The new session ${newSessionId} exposes no agent to deliver the handoff text to; session ${sourceId} is unchanged.`,
      }
    }
    const continueId = newAgent.id === undefined || newAgent.id === null ? newSessionId : String(newAgent.id)
    try {
      newAgent.followup(createContinuationMessage(composed.text, {
        summary: 'handoff of a session that exceeded the model context window',
      }))
    } catch (error) {
      const detail = describeError(error)
      log.warn(`the handoff text was rejected for ${continueId}:`, detail)
      return {
        ok: false,
        error: 'deliver-failed',
        sourceSessionId: sourceId,
        sessionId: continueId,
        detail,
        instruction: `The handoff text could not be delivered to ${continueId} (${detail}); session ${sourceId} is unchanged.`,
      }
    }

    const at = Date.now()
    setHandoff(state, sourceId, { handedOffTo: continueId, handoffAt: at, carriedChars: composed.carriedChars })
    setRecoveryOutcome(state, sourceId, { action: 'handed-off', detail: `handed off to ${continueId}`, now: at })
    persist()

    // (e) the over-limit session must stop issuing doomed requests.
    let disarmedGoal = false
    try {
      // A HANDOFF IS NOT A RESTART: the record must not say that a restart
      // took this goal away, or the boot would give it back.
      // WHY: the USER parked this goal, so the record must name the user as the one who disarmed it — a parked goal belongs to the user and is never handed back.
      const result = disarmGoal(sourceId, requested === null ? callerAgent : undefined, { reason: MANUAL_DISARM_REASON })
      disarmedGoal = result.disarmed === true
    } catch (error) {
      log.warn(`could not disarm the goal of the handed-off session ${sourceId}:`, describeError(error))
    }
    log.info(`handed session ${sourceId} off to ${continueId} (${composed.carriedChars} characters carried)`)
    return {
      ok: true,
      sourceSessionId: sourceId,
      sessionId: continueId,
      carriedChars: composed.carriedChars,
      carriedTailChars: composed.tailChars,
      disarmedGoal,
      instruction: `Continue the work in the new session ${continueId}. The old session ${sourceId} is kept and marked as handed off: its goal is disarmed and it is never auto-resumed again.`,
    }
  }

  /**
   * Disarm the goals of the sessions that block the pending restart.
   *
   * A goal-driven session keeps its own agent busy (the goal round driver
   * starts the next round within milliseconds), so the restart gate would never
   * open. Disarming removes that authority: the CURRENT round finishes
   * normally, no new round starts, the session goes idle and the next poll sees
   * a quiet host. Goals are never paused and no turn is ever cancelled.
   */
  /**
   * DID THE USER ARM THIS GOAL AGAIN WHILE THE RESTART WAS WAITING?
   *
   * The record of the session says a restart took the goal away, and the live
   * goal says it is armed again and newer than the disarm: somebody armed it.
   * The plugin did not (it stamps `resumedAt` when it gives a goal back), so
   * it was the user.
   *
   * @param {string} sessionId
   * @returns {boolean}
   */
  const goalTakenBackByUser = (sessionId) => {
    const record = disarmedGoalEntry(state, sessionId)
    if (!record || typeof record !== 'object') return false
    const goal = goalFor(sessionId)
    if (!goal || typeof goal !== 'object') return false
    // A takeover belongs to the restart cycle that saw it (2026-12-03): the
    // same record must not silence the disarms of the NEXT request.
    const cycle = Number.isFinite(state.restart?.generation) ? state.restart.generation : null
    return isGoalTakenBackByUser(record, goal, { cycle })
  }

  /**
   * WHAT THIS RESTART CYCLE HAS ALREADY TAKEN AWAY (2026-12-14, t38).
   *
   * THE USER'S RULE: one session, one disarm, per cycle. The tick runs every
   * three seconds; without this the same goal was taken away again and again,
   * the record rewritten every time, and the notification fired on each poll.
   *
   * IT IS KEYED BY THE CYCLE'S GENERATION, never by "this session was disarmed
   * once in the past" - that older rule (bug, 2026-12-07) made a SECOND request
   * of the same session unable to disarm at all.
   */
  const disarmedForCycle = new Map()
  /** THE SAME RULE FOR TEAMS (2026-12-14, t40): one pause per team per cycle. */
  const pausedTeamsForCycle = new Map()
  // THE ADMISSION (2026-12-14, t42): every call to AgentTeams' own routes carries
  // the host's session cookie. The token comes from the runtime when it offers
  // one and from this plugin's own access.json when it does not.
  // BUILT ON FIRST USE, NOT AT CREATE TIME (2026-12-14, t42): the origin comes
  // from `runtime.webPort`, and `runtime` is not assigned yet where this sits —
  // reading it eagerly is a TDZ crash that takes the whole plugin down.
  let hostAuthCache = null
  const hostAuth = () => {
    if (hostAuthCache !== null) return hostAuthCache
    const port = Number(runtime.webPort)
    hostAuthCache = createHostAuth({
      origin: Number.isFinite(port) && port > 0 ? `http://127.0.0.1:${port}` : '',
      tokenOf: () => {
        const fromRuntime = (() => {
          try {
            const value = typeof runtime.token === 'string' ? runtime.token : ''
            if (value !== '') return value
          } catch {}
          return ''
        })()
        return fromRuntime !== '' ? fromRuntime : tokenFromAccessFile(path.join(path.dirname(stateFile), 'access.json'))
      },
    })
    return hostAuthCache
  }
  // The third argument is the per-call budget of ONE route (t59, B): the team
  // resume route can take longer than the 5 s default, and the caller says so.
  const hostPost = (routePath, body, options) => hostAuth().post(routePath, body, options)
  /** THE IN-FLIGHT PAUSE (t41): awaited before the process is replaced. */
  // THE TEAMS THIS PLUGIN PAUSED ITSELF, WITH THEIR CAPTAINS (2026-12-15, t46):
  // a goal the host flipped to `paused` moments after OUR pause is ours to give
  // back; a `paused` goal with no such pause behind it is the user's. One
  // definition, shared by the boot recovery and the manual one.
  const pausedTeamsForOwnership = () => {
    try {
      // THE ONE INTENT READER, SCOPED TO THIS BOOT (t53, M6): the intents of this
      // boot's generation and of the one right before it (the cycle whose restart
      // this boot performs - field: intent gen 1265, boot gen 1266). The goal side
      // and the team side both read from here.
      return ourPauseIntents(stateFile, { generation: Number.isFinite(runtime.state.generation) ? runtime.state.generation : null })
        // OLD RECORDS CARRY NO CAPTAIN (t51, M4): the pausing stamp used to write
        // only the team id. The team file still knows who its captain is - the
        // ledger says WE paused it, the team says whose goal that pause flipped.
        .map((item) => (item.sessionId !== '' ? item : { ...item, sessionId: captainOfTeamUnderAny(item.teamId) ?? '' }))
        .filter((item) => item.sessionId !== '')
    } catch {
      return []
    }
  }
  // THE CAPTAINS THE BOOT MUST WAKE BECAUSE THIS RESTART CONFIRMED-PAUSED THEIR
  // TEAMS (2026-12-30): confirmed + in-scope pauses only, never an unconfirmed
  // attempt, an old generation or a team the user paused themselves. The ledger
  // names the captain; older records without one are enriched from the team
  // file, exactly like the ownership intents above.
  const pausedTeamCaptainsForWake = () => {
    try {
      // THE WHOLE CONFIRMED RECORD TRAVELS (2026-12-30, T4-F1): the captain,
      // the team, the pause time/generation AND the goal snapshot our pause took
      // — the ownership evidence the boot writes into the captain's entry.
      return confirmedPausedTeamCaptains(stateFile, { generation: Number.isFinite(runtime.state.generation) ? runtime.state.generation : null })
        .map((item) => ({ ...item, sessionId: item.sessionId !== '' ? item.sessionId : (captainOfTeamUnderAny(item.teamId) ?? '') }))
        .filter((item) => item.sessionId !== '')
    } catch {
      return []
    }
  }
  let pendingPauseWork = null
  // ALL THE WORKSPACES THIS PLUGIN KNOWS (2026-12-15, t45): the live sources —
  // the workspace service's roots and the conversations that are running now —
  // PLUS the workspaces a team file was ever found in (on disk, so it survives
  // the restart that takes the conversations away). The scan is bounded by
  // construction: one `<ws>/.agent-teams/*/team.json` read per root.
  const teamWorkspaceFile = path.join(path.dirname(stateFile), TEAM_WORKSPACES_FILE)
  const allWorkspaceDirs = () => {
    const out = []
    const seen = new Set()
    for (const dir of [...resolveWorkspaceDirs(ctx), ...knownTeamWorkspaces(teamWorkspaceFile)]) {
      const key = workspaceKey(dir)
      if (key === '' || seen.has(key)) continue
      seen.add(key)
      out.push(dir)
    }
    return out
  }
  const rememberWorkspacesWithTeams = (dirs) => {
    const found = []
    for (const dir of Array.isArray(dirs) ? dirs : []) {
      try {
        if (readTeamsUnder(dir).length > 0) found.push(dir)
      } catch {
        /* a workspace that cannot be read now is not remembered now */
      }
    }
    if (found.length > 0) rememberTeamWorkspaces(teamWorkspaceFile, found)
  }
  // WHO CAPTAINS THIS TEAM (t51, M4): readTeamsUnderAny returns ids only, and the
  // pausing stamp needs the captain's session id (ownership of a paused goal).
  const captainOfTeamUnderAny = (teamId) => {
    for (const dir of allWorkspaceDirs()) {
      for (const team of readTeamsUnder(dir)) {
        const shape = describeTeamShape(team)
        if (shape.teamId === String(teamId)) return shape.captainSessionId !== '' ? shape.captainSessionId : null
      }
    }
    return null
  }
  // THE CAPTAIN'S GOAL AS IT IS RIGHT NOW, WHEN WE PAUSE ITS TEAM (t53, M8).
  // The host's goal revision counts every durable mutation (dsh-goal GoalRef);
  // this snapshot is what lets the boot later tell "the host refreshed the
  // timestamp" (same revision) from "the user paused it again" (more revisions
  // than our pause can explain).
  const goalSnapshotFor = (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId === '') return null
    try {
      const live = liveGoalOf(ctx, sessionId)
      const recorded = state.sessions && state.sessions[sessionId] && state.sessions[sessionId].goal
      const src = isPlainObject(live) && typeof live.phase === 'string' ? { goal: live, source: 'live' } : (isPlainObject(recorded) ? { goal: recorded, source: 'recorded' } : null)
      if (src === null) return null
      const g = src.goal
      const goalId = typeof g.id === 'string' ? g.id : (typeof g.goalId === 'string' ? g.goalId : null)
      const revision = Number.isFinite(Number(g.revision)) ? Number(g.revision) : (Number.isFinite(Number(g.goalRevision)) ? Number(g.goalRevision) : null)
      const snap = { at: Date.now(), source: src.source }
      if (goalId !== null) snap.goalId = goalId
      if (typeof g.phase === 'string') snap.phase = g.phase
      if (revision !== null) snap.revision = revision
      if (Number.isFinite(Number(g.updatedAt))) snap.updatedAt = Number(g.updatedAt)
      return snap
    } catch {
      return null
    }
  }
  const readTeamsUnderAny = (blockingIds) => {
    const blocking = new Set(blockingIds.map(String))
    const found = []
    for (const dir of allWorkspaceDirs()) {
      for (const team of readTeamsUnder(dir)) {
        const shape = describeTeamShape(team)
        if (shape.teamId !== '' && blocking.has(shape.captainSessionId) && !shape.halted && shape.phase !== 'staged') found.push(shape.teamId)
      }
    }
    return found
  }
  const cycleGeneration = () => (Number.isFinite(state.restart?.generation) ? state.restart.generation : null)
  const alreadyDisarmedThisCycle = (sessionId) => {
    const generation = cycleGeneration()
    if (generation === null) return false
    return disarmedForCycle.get(String(sessionId)) === generation
  }
  const noteDisarmedThisCycle = (sessionId) => {
    const generation = cycleGeneration()
    if (generation === null) return
    disarmedForCycle.set(String(sessionId), generation)
  }

  const disarmBlockingGoals = (busy) => {
    const restart = state.restart
    if (!restart) return { disarmed: [], reported: [] }
    if (restart.parkGoals === false) return { disarmed: [], reported: [], skipped: 'park-goals-disabled' }
    const list = Array.isArray(busy) ? busy : []
    if (list.length === 0) return { disarmed: [], reported: [] }
    // THE REQUESTERS ARE STILL RUNNING — NOTHING ELSE IS TOUCHED (bug, 2026-11-13).
    //
    // While a session that ASKED for the restart is still running, the restart
    // cannot happen at all. Disarming the goals of the sessions that did NOT ask
    // for it does not bring the restart any closer — it only makes THOSE
    // sessions wait for nothing (field report: 28 minutes of waiting for a
    // restart that could not start anyway).
    //
    // The requesters are the OWNERS of this cycle (`restart.requesters`), not a
    // timestamp: a requester that is not here any more counts as stopped. Only
    // the sessions that did NOT ask for the restart are spared — the requesters
    // disarm their OWN goal when they ask (reason `restart-queued`), and that
    // path is untouched.
    const requesterIds = new Set(
      // THE PARTICIPANTS OF THE CYCLE (2026-12-13, review F7): ONE reading.
      // The old code read `restart.requesters` on its own, which is the same
      // second reading that step 2 removed elsewhere - and it could not see
      // the legacy `bySessionId` at all.
      cycleParticipants(state)
        .map((participant) => (participant && participant.sessionId != null ? String(participant.sessionId) : ''))
        .filter((sessionId) => sessionId !== ''),
    )
    if (requesterIds.size > 0) {
      // ONLY A RUNNING REQUESTER HOLDS THE OTHER DISARMS (bug, 2026-12-03).
      //
      // A requester that is merely IDLE BETWEEN TWO ROUNDS does not hold the
      // restart — the goal round driver has not started its next turn yet. The
      // old loop treated every listed requester as running, and the goal list
      // now also carries round-idle sessions, so a requester's own idle goal
      // would have blocked the disarm of every other session for minutes.
      const stillRunning = list.filter((entry) => {
        const sessionId = entry && entry.sessionId != null ? String(entry.sessionId) : ''
        return sessionId !== '' && requesterIds.has(sessionId)
      })
      if (stillRunning.length > 0) {
        log.info(
          `the sessions that asked for the restart are still running: the goals of the other sessions are left alone`,
          { requesters: [...requesterIds] },
        )
        return { disarmed: [], reported: [], skipped: 'requesters-still-running' }
      }
    }
    // THE GOALS THE USER TOOK BACK (bug, 2026-11-12).
    //
    // The user armed the goal again while the restart was waiting: that goal
    // belongs to the user now. The old code took it away again on the very
    // next poll (every three seconds), and the disarm OVERWROTE the record —
    // so the reason was gone and the interface showed "paused" for ever.
    //
    // The takeover is therefore written down ONCE, and the goal is left alone
    // from then on: the restart waits for it.
    const takenBack = []
    const blockers = []
    for (const entry of list) {
      const sessionId = entry && entry.sessionId != null ? String(entry.sessionId) : ''
      // ONE DISARM PER CYCLE (t38): the three-second tick must not take the same
      // goal away twice, rewrite the record twice or notify twice.
      if (sessionId !== '' && alreadyDisarmedThisCycle(sessionId)) continue
      if (sessionId !== '' && goalTakenBackByUser(sessionId)) {
        takenBack.push(sessionId)
        continue
      }
      blockers.push(entry)
    }
    const { disarms, reported } = selectGoalDisarms(blockers, {
      getGoal: (sessionId) => goalFor(sessionId),
      disarmedGoals: disarmedGoalRecords(),
      parkedGoals: parkedGoalRecords(),
    })
    const disarmed = []
    for (const item of disarms) {
      try {
        const result = disarmGoal(item.sessionId, undefined, { reason: 'restart-blocking' })
        if (result.disarmed) {
          disarmed.push(result)
          noteDisarmedThisCycle(item.sessionId)
          // THE TICK'S DISARMS ARE TRACKED TOO (2026-12-14, t38 — the other
          // half of the field report: `session-89e492c7` was disarmed in cycle
          // 1256, the cycle was superseded by 1257/1258, and the goal was never
          // given back because this path never wrote the record).
          queuedGoalDisarms.set(String(item.sessionId), {
            goalId: result.goalId ?? null,
            disarmedAt: Date.now(),
            reason: 'restart-blocking',
            cycle: cycleGeneration(),
          })
        }
        else log.warn(`could not disarm the goal of session ${item.sessionId}: ${result.reason}${result.error ? ` (${result.error})` : ''}`)
      } catch (error) {
        log.warn(`disarming the goal of session ${item.sessionId} failed:`, describeError(error))
      }
    }
    for (const sessionId of takenBack) {
      // STAMP THE TAKEOVER ONCE, NOT ON EVERY POLL (bug, 2026-12-03). Refreshing
      // it every three seconds made the interface say "just taken back" for
      // ever and kept the fact alive past the restart it belonged to.
      const record = disarmedGoalEntry(state, sessionId)
      if (record && record.tookBackAt != null) continue
      const at = Date.now()
      // The goal is the user's again: the record says so (the interface shows
      // the goal as resumed), and the takeover is remembered — together with
      // the cycle that saw it — so the next poll does not take the goal away
      // again and the NEXT restart cycle owns its goals anew.
      stampResumedGoal(state, sessionId, { resumedAt: at })
      const cycle = Number.isFinite(state.restart?.generation) ? state.restart.generation : null
      markGoalTookBack(state, sessionId, { at, cycle })
      log.info(`session ${sessionId} armed its goal again (the user restored it): the goal is not taken away a second time; the restart waits for it`)
    }
    if (takenBack.length > 0) persist()
    // THE OTHER HALF OF THE LOG (t38): "waiting for the requesters" and "these
    // are disarmed now" are two different states, and both are said out loud.
    if (disarmed.length > 0) {
      log.info('disarmed the goals that block this restart', {
        disarmed: disarmed.map((item) => String(item.sessionId)),
        generation: cycleGeneration(),
      })
    }
    return { disarmed, reported }
  }

  /**
   * The goals THIS queued restart disarmed, so withdrawing the request can put
   * them back (sessionId → { goalId, disarmedAt, reason }).
   */
  const queuedGoalDisarms = new Map()

  /** What the queued restarts took away, for the status surfaces. */
  const queuedGoalDisarmList = () => [...queuedGoalDisarms.entries()].map(([sessionId, entry]) => ({
    sessionId,
    goalId: entry.goalId,
    disarmedAt: entry.disarmedAt,
    reason: entry.reason,
  }))

  /**
   * CAN THE GOAL OF THIS SESSION STILL BE TAKEN AWAY?
   *
   * The question is asked of the LIVE goal and of nothing else: the very same
   * authority (`selectGoalDisarms`) that `disarmGoal` asks decides here, so
   * the answer here and the decision there can never disagree.
   *
   * WHY (bug, 2026-12-07, the 0.9.6 semantics): the queued restart used to
   * answer "has this session been disarmed before?" — and the answer was YES
   * for ever, because it came from a record in memory. So the SECOND request
   * of the SAME session never disarmed the goal again, even when the goal had
   * been armed again in between (real reading, session `e1bce9a6`: the first
   * request at 13:05:07 wrote the record, the second at 15:19:01 wrote none,
   * and the goal was still running).
   *
   * The record is REPORTING MATERIAL ONLY — the same rule `selectGoalDisarms`
   * already follows for the checkpoint records: it says what happened, it must
   * never decide what happens next.
   *
   * @param {string} sessionId
   * @returns {boolean} true when the goal may be taken away right now
   */
  const goalCanBeDisarmedNow = (sessionId) => {
    const { disarms } = selectGoalDisarms([{ sessionId }], {
      getGoal: (id) => goalFor(id),
      disarmedGoals: disarmedGoalRecords(),
      parkedGoals: parkedGoalRecords(),
    })
    return disarms.length > 0
  }

  /**
   * DISARM THE GOAL OF THE SESSION THAT ASKED FOR THE RESTART — AT ONCE.
   *
   * Real reading (restart-gate.json, 2026-11-02): a restart asked for by a
   * goal-driven session waited 39 minutes with `attempts: 0`. The gate was fine
   * — `action: "allow", reason: "no-agent-running", quietForMs: 12412` the
   * moment the root session really stopped. The deadlock was elsewhere: the goal
   * round driver starts the next round a few seconds after the last one ended,
   * so the 10-second settle window never filled. Waiting for "the busy session
   * to go idle" cannot work: between two rounds it IS idle, and the next round
   * starts first.
   *
   * So the disarm happens when the request is QUEUED, not when the gate finally
   * opens (by then the request has been waiting forever):
   *   - the round that is running right now still finishes normally;
   *   - no new round starts;
   *   - the quiet window fills, the gate allows, the restart happens;
   *   - after the restart the existing boot recovery re-arms the goal.
   *
   * A session WITHOUT a goal is untouched: `disarmGoal` answers `no-goal` and
   * nothing is written.
   *
   * @param {string|string[]} sessionIds the requester(s)
   * @param {{ reason?: string }} [options]
   */
  const disarmQueuedRestartGoals = (sessionIds, { reason = 'restart-queued' } = {}) => {
    const list = Array.isArray(sessionIds) ? sessionIds : [sessionIds]
    const disarmed = []
    const reported = []
    for (const raw of list) {
      const sessionId = raw === undefined || raw === null ? '' : String(raw)
      if (sessionId === '') continue
      // 'settings' is the page itself, not a conversation: it has no goal.
      if (sessionId === 'settings') continue
      // THE RECORD IS NOT A VETO (bug, 2026-12-07; the 0.9.6 semantics).
      //
      // The old line was `if (queuedGoalDisarms.has(sessionId)) continue`: the
      // memory record answered "has this session been disarmed before?", and
      // the answer stayed YES for ever — so the SECOND request of the SAME
      // session never disarmed the goal again, even when the goal had been
      // armed again in between (real reading, session `e1bce9a6`: the first
      // request at 13:05:07 wrote the record, the second at 15:19:01 wrote
      // none, and the goal was still running).
      //
      // What decides now is the LIVE goal: a goal that is still disarmed has
      // nothing left to take away (nothing is written, nothing is reported,
      // nothing is logged), and a goal that was armed again is taken away
      // again — with a FRESH record (`setDisarmedGoal` overwrites), so the
      // record says which cycle owns the goal now.
      if (queuedGoalDisarms.has(sessionId) && !goalCanBeDisarmedNow(sessionId)) continue
      try {
        // WHY this goal is disarmed is written INTO THE RECORD, together with
        // the timestamp and the ownership of the disarm (bug, 2026-11-12): it
        // used to be patched into the record afterwards, so a later disarm
        // wiped it and the interface could no longer tell a restart from a
        // rescue.
        const result = disarmGoal(sessionId, undefined, { reason })
        if (result.disarmed === true) {
          queuedGoalDisarms.set(sessionId, {
            goalId: result.goalId === undefined ? null : result.goalId,
            disarmedAt: Date.now(),
            reason,
          })
          disarmed.push(result)
        } else {
          reported.push(result)
        }
      } catch (error) {
        reported.push({ sessionId, disarmed: false, reason: 'disarm-failed', error: describeError(error) })
      }
    }
    if (disarmed.length > 0) persist()
    return { disarmed, reported }
  }

  /**
   * PUT BACK THE GOALS A QUEUED RESTART TOOK AWAY (the withdraw path).
   *
   * A cancelled restart must not leave the session standing still for ever: the
   * goal is re-armed here, immediately, with the revision it has NOW (a stale
   * revision is refused loudly, never silently).
   *
   * @param {{ reason?: string }} [options]
   */
  const rearmQueuedRestartGoals = ({ reason = 'restart-cancelled' } = {}) => {
    const resumed = []
    const failed = []
    for (const [sessionId, entry] of [...queuedGoalDisarms.entries()]) {
      const target = liveAgent(sessionId)
      const goal = target ? goalFor(sessionId, target) : null
      if (!target || !goal || typeof goal !== 'object' || !ctx.goals || typeof ctx.goals.resume !== 'function') {
        // Nothing to resume (the session is gone, or it never had a goal): the
        // record goes, so it cannot be reported as pending for ever.
        queuedGoalDisarms.delete(sessionId)
        failed.push({ sessionId, goalId: entry.goalId, reason: target ? 'no-goal' : 'session-not-live' })
        continue
      }
      try {
        ctx.goals.resume(target, { id: goal.id, revision: goal.revision })
        stampResumedGoal(state, sessionId, { resumedAt: Date.now() })
        queuedGoalDisarms.delete(sessionId)
        resumed.push({ sessionId, goalId: goal.id, reason })
        log.info(`re-armed goal ${goal.id} of session ${sessionId}: the restart was withdrawn (${reason})`)
      } catch (error) {
        failed.push({ sessionId, goalId: goal.id, reason: 'resume-failed', error: describeError(error) })
        log.warn(`could not re-arm goal ${goal.id} of session ${sessionId} after the restart was withdrawn:`, describeError(error))
      }
    }
    if (resumed.length > 0) persist()
    return { resumed, failed }
  }

  const anyAgentRunning = () => busyAgents().length > 0

  /**
   * Whether a restart is still pending.
   *
   * A pending restart goes FIRST: the graceful shutdown waits for it — and for
   * the sessions that resume with it. The shutdown intent survives the
   * restart, so the machine goes off after everything is done.
   *
   * @returns {boolean}
   */
  const pendingRestart = () => state.restart !== null && state.restart !== undefined

  /**
   * The moment the quiet window started.
   *
   * It is the LATER of the two markers:
   *   - `lastActivityAt`: the last real activity signal (a turn that started
   *     or ended, a message that was queued);
   *   - `lastBusyAt`: the last moment a conversation was seen working (a
   *     running turn or a queued message).
   *
   * The routine session events of the interface (a title, a projection, a
   * context request) are NOT activity: they arrive every two to three
   * seconds, so counting them would keep the quiet window from ever filling
   * — and the restart would never fire.
   *
   * @returns {number} a timestamp in milliseconds
   */
  const quietSince = () => Math.max(lastActivityAt, lastBusyAt)

  /** How long the host has been quiet (no real conversation activity at all). */
  const quietForMs = () => Math.max(0, Date.now() - quietSince())

  /**
   * The RESTART reserve: how much longer the host waits after the last
   * conversation finished before it is really restarted.
   *
   * A restart is a daily operation, so the default is none: the host restarts
   * as soon as the conversations are done and the settle window has passed.
   */
  const graceMs = () => config.restartGraceMs

  /**
   * The quiet window the restart gate really uses.
   *
   * It is the settle window, but never shorter than the grace window: the
   * grace is the *extra* wait on top of the settle, not a replacement.
   */
  const effectiveSettleMs = () => Math.max(config.settleMs, config.restartGraceMs)

  /* ------------------------------------------------------------------ *
   * THE PLUGIN MARKET (2026-11-10)
   *
   * `dshmarket` installs and updates plugins and holds one operation lock for the
   * whole operation (pnpm AND the retarget/validate/hot-mount after it). The gate
   * is synchronous and pure, the probe is an HTTP GET — so the answer is CACHED
   * and refreshed in the background, and the gate only ever reads the cache. An
   * unknown or unreadable answer never blocks (a probe that cannot see must not
   * hold the host hostage).
   * ------------------------------------------------------------------ */
  let marketProbeState = emptyMarketState()
  let marketProbeAt = 0
  let marketProbeInFlight = false
  let marketProbeLast = null
  /** Whether the log already announced the market episode that is running now. */
  let marketEpisodeLogged = false

  /** The host's own web port, or 0 when this host has no web server. */
  const hostWebPort = () => {
    try {
      const port = Number(runtime && runtime.webPort)
      return Number.isFinite(port) && port > 0 ? Math.trunc(port) : 0
    } catch {
      return 0
    }
  }

  /** Where the market's status route is, or null when there is nothing to ask. */
  const marketProbeUrl = () => {
    const explicit = typeof config.marketStatusUrl === 'string' ? config.marketStatusUrl.trim() : ''
    if (explicit !== '') return explicit
    return marketStatusUrl(hostWebPort())
  }

  /** Ask the market once, detached: the gate never waits for a socket. */
  const refreshMarketProbe = (now = Date.now()) => {
    if (marketProbeInFlight) return
    const url = marketProbeUrl()
    if (url === null || url === '') return
    marketProbeInFlight = true
    marketProbeAt = now
    const settle = (sample) => {
      marketProbeLast = sample
      marketProbeState = applyMarketSample(marketProbeState, sample, { now: Date.now() })
    }
    try {
      const pending = probeMarketStatus({ url, timeoutMs: config.marketProbeTimeoutMs })
      void Promise.resolve(pending)
        .then(settle)
        .catch(() => settle(null))
        .finally(() => { marketProbeInFlight = false })
    } catch (error) {
      marketProbeInFlight = false
      log.warn('could not ask the plugin market whether it is installing a plugin:', describeError(error))
    }
  }

  /** The market's own answer, from the cache (a stale cache is refreshed late). */
  const marketInstallNow = (now = Date.now()) => {
    if (now - marketProbeAt >= config.marketProbeIntervalMs) refreshMarketProbe(now)
    try {
      return marketInstallStatus(marketProbeState, {
        now,
        cooldownMs: config.marketInstallCooldownMs,
        maxBlockMs: config.marketUnreachableMaxBlockMs,
      })
    } catch {
      return marketInstallStatus(emptyMarketState(), {
        now,
        cooldownMs: config.marketInstallCooldownMs,
        maxBlockMs: config.marketUnreachableMaxBlockMs,
      })
    }
  }

  /* ------------------------------------------------------------------ *
   * THE MARKET QUEUE (2026-11-25)
   *
   * THE PROBLEM: the market refuses to install while an agent is running and
   * puts the operation into a queue that lives in the BROWSER. Until the
   * session goes idle the browser keeps that request, and the market's own
   * server-side status route reports `busy: false` — the SERVER is idle, the
   * QUEUE is not. A restart in that window drops the queued operation on the
   * floor, so the probe above cannot see it and the gate must look somewhere
   * else.
   *
   * THE ONLY WITNESS is the market's own persistent NDJSON log
   * (`<profileDir>/.dsh-market/log.ndjson`, see lib/market-queue.js): a package
   * whose LAST known event is a refusal (`update-blocked`, `install-blocked`,
   * `uninstall-blocked`) is still waiting, and a package whose last known
   * event is a settlement (`update-start`, `update`, `install`, ...) has left
   * the queue.
   *
   * FAIL OPEN: every failure mode here means "we cannot see", and a probe that
   * cannot see must NEVER hold a restart hostage — the same rule the market
   * probe follows. A missing log, an unreadable log, a line we cannot parse, a
   * broken configuration: all of them answer "nothing is queued", and the
   * restart proceeds exactly as it did before this block existed.
   * ------------------------------------------------------------------ */
  let marketQueueSampledAt = 0
  let marketQueueText = null
  /** Whether the log already announced the queue episode that is running now. */
  let marketQueueEpisodeLogged = false

  /**
   * The market's log, next to the profile it belongs to, or null when unknown.
   *
   * WHY THE PROFILE DIRECTORY: the market writes its log beside the profile it
   * serves, and `resolveProfileDir()` is the one resolver this file already
   * uses for the profile's plugin files — so the path can never point at a
   * second, different answer than the watchdog above uses.
   *
   * NEVER THROWS: a profile this host cannot resolve answers null, and null
   * means "there is nothing to read".
   */
  const marketQueueLogPath = () => {
    try {
      const dir = resolveProfileDir()
      return typeof dir === 'string' && dir !== ''
        ? dir.replace(/[\\/]+$/, '') + '/' + MARKET_LOG_RELATIVE_PATH
        : null
    } catch {
      return null
    }
  }

  /**
   * The queue decision, from a log tail.
   *
   * EVERY FAILURE ANSWERS "NOTHING IS QUEUED": a parser that throws, a
   * decision that throws, a bound that is not a number — all of them mean "we
   * cannot see", and a probe that cannot see must never hold the host hostage.
   *
   * WHY THE BOUND IS CHECKED HERE AND NOT ONLY AT LOAD TIME: the config is
   * normalized when it is read, so the bound is a finite number there. But a
   * bound that is not a number would mean "no upper bound" to the decision,
   * and a blocker without an upper bound is exactly the "the restart never
   * happens" defect. So a bound that is not usable answers "nothing is
   * queued" here too — the watch simply does not block.
   */
  const marketQueueDecisionOf = (text, now) => {
    const staleAfterMs = Number(config.marketQueueStaleMs)
    if (!Number.isFinite(staleAfterMs) || staleAfterMs < 0) {
      return marketQueueDecision([], { now })
    }
    try {
      return marketQueueDecision(parseMarketLogTail(text).queued, {
        now,
        staleAfterMs,
      })
    } catch {
      return marketQueueDecision([], { now })
    }
  }

  /**
   * The queue decision, from a cached tail.
   *
   * WHY THE CACHE: the gate is asked on every tick, and the log only changes
   * when the market writes a line. Reading a tail on every tick would be a
   * small disk-read storm for a file that is quiet most of the time.
   */
  const marketQueueNow = (now = Date.now()) => {
    // The watch is off: the market queue is not a reason to wait.
    if (config.marketQueueWatch !== true) return marketQueueDecision([], { now })
    if (marketQueueText !== null && now - marketQueueSampledAt < 2000) {
      return marketQueueDecisionOf(marketQueueText, now)
    }
    marketQueueSampledAt = now
    let text = ''
    try {
      const file = marketQueueLogPath()
      text = file === null ? '' : readMarketLogTail(file)
    } catch {
      // A log we cannot read is a log we cannot see: nothing is queued.
      text = ''
    }
    marketQueueText = text
    return marketQueueDecisionOf(text, now)
  }

  /**
   * The market queue as an EXTERNAL blocker.
   *
   * It blocks the gate, but it is not a conversation — `blockedBy` stays
   * conversation-only, so the task count of the bubble can never count the
   * market queue as a session.
   */
  const marketQueuedExternalBlockers = (now = Date.now()) => {
    let decision = null
    try {
      decision = marketQueueNow(now)
    } catch {
      decision = marketQueueDecision([], { now })
    }
    if (decision === null || decision.blocking !== true) {
      // The episode is over: the next one logs its own line again.
      marketQueueEpisodeLogged = false
      return []
    }
    // ONE LINE PER EPISODE (2026-11-25). The gate says "the market has a
    // queued update"; the log says WHICH package and how long it has been
    // waiting. It is written when the episode STARTS, not on every tick.
    if (!marketQueueEpisodeLogged) {
      marketQueueEpisodeLogged = true
      try {
        const name = typeof decision.packageName === 'string' && decision.packageName !== ''
          ? decision.packageName
          : 'an unnamed package'
        log.info('the plugin market holds a queued update; the restart and the power-off wait for it:', `${name} has been waiting ${Math.round(decision.waitedMs / 1000)}s`)
      } catch {
        // A log that cannot be written is not a reason to hold the host hostage.
      }
    }
    return [{
      sessionId: null,
      kind: 'market-queued',
      reason: 'plugin-install',
      label: '插件市场',
      name: '插件市场有一个更新在排队，等会话空闲就开始装',
      packageName: decision.packageName,
      phase: null,
      cooldown: false,
    }]
  }

  /**
   * The market as an EXTERNAL blocker: it blocks the gate, but it is not a
   * conversation — `blockedBy` stays conversation-only, so the task count of the
   * bubble can never count the market as a session.
   */
  /**
   * THE PLUGIN-FILES EPISODE — memory only, never persisted.
   *
   * WHY (user question, 2026-11-10): the market probe only knows what a market
   * plugin reports. An install done by hand (`pnpm add` in a terminal) or by the
   * host's own plugin manager never sets that flag, so a restart used to cut it
   * in half — how dsh-mnemon was lost. These three files change for every real
   * installation and for nothing else the harness does during the day.
   *
   * The first sample after a start is a baseline, so a restart never blocks
   * itself (the host touches node_modules while it boots); that is also why a
   * persisted fingerprint would be worse than none.
   */
  let pluginFilesState = emptyFilesState()
  let pluginFilesSampledAt = 0
  /** Whether the log already announced the episode that is running now. */
  let pluginFilesEpisodeLogged = false

  const samplePluginFiles = (now = Date.now()) => {
    if (config.pluginFilesWatch !== true) {
      pluginFilesState = emptyFilesState()
      return
    }
    // Three stats and one readdir: cheap, but not worth doing on every timer
    // tick when the same second has already looked.
    if (pluginFilesSampledAt !== 0 && now - pluginFilesSampledAt < 1000) return
    pluginFilesSampledAt = now
    let dir = null
    try {
      dir = resolveProfileDir()
    } catch {
      dir = null
    }
    pluginFilesState = sampleFingerprint(pluginFilesState, readFingerprint(dir), {
      now,
      stableMs: config.pluginFilesStableMs,
      maxBlockMs: config.pluginFilesMaxBlockMs,
    })
  }

  const pluginFilesExternalBlockers = (now = Date.now()) => {
    if (config.pluginFilesWatch !== true) return []
    samplePluginFiles(now)
    const blocker = filesBlocker(pluginFilesState, {
      now,
      stableMs: config.pluginFilesStableMs,
      maxBlockMs: config.pluginFilesMaxBlockMs,
    })
    if (blocker === null) {
      // The episode is over: the next one logs its own line again.
      pluginFilesEpisodeLogged = false
      return []
    }
    // ONE LINE PER EPISODE (2026-11-11). The gate only says "the plugin files
    // are moving"; the log says WHEN they last moved, so a user who wonders
    // why the restart waits can read it there. It is written when the episode
    // STARTS, not on every tick.
    if (!pluginFilesEpisodeLogged) {
      pluginFilesEpisodeLogged = true
      log.info('the plugin files are moving; the restart and the power-off wait for them:', describeFilesEpisode(pluginFilesState, {
        now,
        stableMs: config.pluginFilesStableMs,
        maxBlockMs: config.pluginFilesMaxBlockMs,
      }))
    }
    return [{
      sessionId: null,
      kind: blocker.kind,
      reason: blocker.reason,
      label: '插件文件',
      name: '插件文件正在变动',
      packageName: null,
      phase: null,
      cooldown: false,
    }]
  }

  /**
   * Every external blocker: the market queue first (it is the one the probe
   * cannot see), then the market install, then the plugin files.
   */
  const externalBlockersNow = (now = Date.now()) => [
    ...marketQueuedExternalBlockers(now),
    ...marketExternalBlockers(now),
    ...pluginFilesExternalBlockers(now),
  ]

  /** The plugin-files block for the state payload. */
  const pluginFilesInfo = (now = Date.now()) => {
    samplePluginFiles(now)
    const watched = config.pluginFilesWatch === true
    const blocker = watched
      ? filesBlocker(pluginFilesState, { now, stableMs: config.pluginFilesStableMs, maxBlockMs: config.pluginFilesMaxBlockMs })
      : null
    return {
      watched,
      changing: blocker !== null,
      stableMs: config.pluginFilesStableMs,
      maxBlockMs: config.pluginFilesMaxBlockMs,
      quietForMs: pluginFilesState.lastChangeAt === 0 ? null : Math.max(0, now - pluginFilesState.lastChangeAt),
    }
  }

  const marketExternalBlockers = (now = Date.now()) => {
    const status = marketInstallNow(now)
    if (status.installing !== true) {
      marketEpisodeLogged = false
      return []
    }
    // ONE LINE PER EPISODE (2026-11-11). The gate says "the plugin market is
    // installing"; the log says WHICH plugin and how long the cooldown still
    // runs. It is written when the episode STARTS, not on every tick.
    if (!marketEpisodeLogged) {
      marketEpisodeLogged = true
      log.info('the plugin market is busy; the restart and the power-off wait for it:', describeMarketInstall(status))
    }
    return [{
      sessionId: null,
      kind: 'market-install',
      reason: 'plugin-install',
      label: '插件市场',
      name: status.reason === 'cooldown' ? '插件市场刚装完，等它把队列走完' : '插件市场正在安装插件',
      packageName: status.packageName,
      phase: status.phase,
      cooldown: status.reason === 'cooldown',
    }]
  }

  /** The market block for the state payload, the tools and the diagnostics. */
  const marketInstallInfo = (now = Date.now()) => {
    const status = marketInstallNow(now)
    return {
      installing: status.installing === true,
      reason: status.reason,
      packageName: status.packageName,
      phase: status.phase,
      cooldownUntil: status.cooldownUntil,
      cooldownRemainingMs: status.cooldownRemainingMs,
      cooldownMs: config.marketInstallCooldownMs,
      probedAt: status.sampledAt,
      url: marketProbeUrl(),
      lastError: marketProbeLast && typeof marketProbeLast.error === 'string' ? marketProbeLast.error : null,
      // The `summary` line was here for years and NOTHING ever read it: the
      // client builds its own sentence in the user's language, so this field
      // was a dead payload. The sentence it carried now lives in the log,
      // where an operator reads it (see `marketExternalBlockers`).
    }
  }

  /** The two-layer restart gate: no busy conversation AND a quiet window. */
  const gate = () => restartGate(state, {
    busyAgents: busyAgents(),
    externalBlockers: externalBlockersNow(),
    lastActivityAt: quietSince(),
    now: Date.now(),
    settleMs: effectiveSettleMs(),
  })

  /**
   * The description of a LONG wait, or null when nothing holds the restart.
   *
   * THERE IS NO THRESHOLD (user decision, 2026-11-02). The old version only called
   * the wait "long" once a hard deadline had passed — which made the user wait in
   * silence for fifteen minutes before the page admitted anything, and made the
   * plugin look like it had given up. A restart that is held by a conversation is
   * a wait from the first second: the page shows how long it has been waiting,
   * why, and who holds it.
   *
   * @param {number} [now]
   * @returns {{ since: number, reason: string, waitedMs: number, blockedBy: any[] }|null}
   */
  const longWaitInfo = (now = Date.now()) => {
    const restart = state.restart
    if (!restart || typeof restart !== 'object') return null
    const requestedAt = Number.isFinite(restart.requestedAt) ? restart.requestedAt : 0
    if (requestedAt <= 0) return null
    const verdict = gate()
    if (verdict.allow) return null
    const blockedBy = goalAwareBlockingDetails(runtime, verdict.blockedBy)
    if (blockedBy.length === 0) return null
    return {
      since: requestedAt,
      reason: 'waiting-for-conversations',
      waitedMs: Math.max(0, now - requestedAt),
      blockedBy,
    }
  }

  /**
   * Cached session titles, used to label the blocking sessions in the
   * client's "pending restart" details panel.
   *
   * This is strictly best effort: the health route is a read-only probe that
   * must never fail, so a missing session controller, a rejected list call or
   * a session without a title simply means "no title" (the field is omitted).
   * The list is read at most every SESSION_TITLE_CACHE_MS, and the refresh
   * runs detached (the route handler is synchronous and never blocks on it).
   */
  const titleCache = { at: 0, titles: new Map(), inFlight: false }

  /**
 * The title of one row of the session list.
 *
 * The title is a PROJECTION: the summary row carries it under
 * `projections.values.title` (the same place `dsh-session-reference` reads it
 * from), not under a `title` field of its own. A plain `title`/`name` is
 * accepted too, so a list with a different shape still works.
 *
 * @param {any} item one row of the session list
 * @returns {string} the title, or '' when the row carries none
 */
const titleOfSummary = (item) => {
  try {
    if (!item || typeof item !== 'object') return ''
    const projections = item.projections && typeof item.projections === 'object'
      ? item.projections
      : null
    const values = projections && projections.values && typeof projections.values === 'object'
      ? projections.values
      : null
    const candidates = [
      values ? values.title : undefined,
      item.title,
      item.name,
    ]
    for (const candidate of candidates) {
      if (typeof candidate !== 'string') continue
      const title = candidate.trim()
      if (title !== '') return title
    }
    return ''
  } catch {
    return ''
  }
}

/** Store the titles of one session-list answer. Never throws. */
  const applySessionTitles = (payload) => {
    const items = payload && Array.isArray(payload.items)
      ? payload.items
      : (Array.isArray(payload) ? payload : [])
    const titles = new Map()
    for (const item of items) {
      if (!item || typeof item !== 'object') continue
      // The session list names its rows `sessionId` (`id` is an older shape).
      const rawId = item.sessionId !== undefined && item.sessionId !== null
        ? item.sessionId
        : item.id
      const id = rawId === undefined || rawId === null ? '' : String(rawId)
      if (!id) continue
      const title = titleOfSummary(item)
      if (title) titles.set(id, title)
    }
    titleCache.titles = titles
  }

  /** Kick off one session-list read. Never throws and never blocks the caller. */
  const refreshSessionTitles = () => {
    if (titleCache.inFlight) return
    titleCache.at = Date.now()
    let controller
    try {
      controller = ctx.get('sessionController')
    } catch {
      return
    }
    if (!controller || typeof controller.list !== 'function') return
    titleCache.inFlight = true
    const settle = (payload) => {
      titleCache.inFlight = false
      try {
        applySessionTitles(payload)
      } catch {
        // A malformed answer is ignored; the panel simply shows no title.
      }
    }
    let payload
    try {
      payload = controller.list({})
    } catch {
      titleCache.inFlight = false
      return
    }
    if (payload && typeof payload.then === 'function') {
      payload.then(settle, () => { titleCache.inFlight = false })
      return
    }
    settle(payload)
  }

  /** The cached title of one session, or undefined when it is unknown. */
  const sessionTitle = (sessionId) => {
    try {
      if (sessionId === undefined || sessionId === null) return undefined
      const id = String(sessionId)
      if (!id) return undefined
      if (Date.now() - titleCache.at >= SESSION_TITLE_CACHE_MS) refreshSessionTitles()
      const title = titleCache.titles.get(id)
      return title ? title : undefined
    } catch {
      return undefined
    }
  }

  const flushSessions = async () => {
    const sessions = ctx.get('sessions')
    if (!sessions || typeof sessions.flush !== 'function') {
      log.warn('sessions.flush is unavailable; the pre-restart durability flush is skipped')
      return
    }
    for (const agent of ctx.agents.list()) {
      try {
        await sessions.flush(agent.session)
      } catch (error) {
        log.warn(`sessions.flush failed for ${agent.id}:`, String(error))
      }
    }
  }

  /**
   * Release the continuation request of the sessions that asked for the current
   * restart (cancel / give-up paths). Requests are coalesced into ONE restart, so
   * releasing only the last requester would leave the others pinned as pending.
   *
   * `only` releases EXACTLY those sessions — that is how one session withdraws
   * its own request without touching the requests of the other sessions.
   *
   * @param {string[]|null} [only] the sessions to release; null = every requester
   */
  const releaseRequesters = (only = null) => {
    const ids = new Set()
    if (Array.isArray(only)) {
      for (const sessionId of only) {
        if (typeof sessionId === 'string' && sessionId) ids.add(sessionId)
      }
    } else {
      // THE PARTICIPANTS OF THE CYCLE (2026-12-13, review F7): ONE reading.
      // The old code read `restart.requesters` AND added the legacy
      // `bySessionId` on top - the same second reading that step 2 removed
      // from `continuum_cancel_restart`. `cycleParticipants` already falls
      // back to the legacy name when there is no requester list.
      for (const participant of cycleParticipants(state)) {
        if (participant && typeof participant.sessionId === 'string' && participant.sessionId) ids.add(participant.sessionId)
      }
    }
    for (const sessionId of ids) {
      const entry = sessionEntry(state, sessionId)
      if (!entry) continue
      entry.pendingResume = false
      entry.interrupted = false
      // releaseRequester: the request is being withdrawn — keepRequester would
      // put the session straight back into the recovery it is being released from.
      markIdle(state, sessionId, { now: Date.now(), releaseRequester: true })
    }
  }

  /** Roll back a scheduled restart: back off, and give up instead of looping forever. */
  const rollbackRestart = (reason) => {
    if (!state.restart) return
    state.restart.failedAttempts = (Number(state.restart.failedAttempts) || 0) + 1
    if (state.restart.failedAttempts >= 2) {
      // A TIMEOUT IS NOT A PROOF THAT NOTHING WAS SCHEDULED (2026-12-15, t44).
      //
      // The real machine: last-restart-request.json said `cancelled` at 08:19:52
      // ("ETIMEDOUT" twice) and last-restart-verdict.json said `ok` with a new
      // bootId at 08:21:50 — the command the timeout had written off fired the
      // restart two minutes later. So the withdrawal WAITS: the request is kept,
      // nothing is scheduled again, and a boot inside the window records
      // `succeeded` instead.
      const nowMs = Date.now()
      const windowUntil = Number(state.restart.scheduleConfirmUntil)
      if (!Number.isFinite(windowUntil) || nowMs >= windowUntil) {
        state.restart.scheduleConfirmUntil = nowMs + RESTART_SCHEDULE_CONFIRM_WINDOW_MS
        state.restart.scheduleFailureReason = String(reason)
        state.restart.notBefore = nowMs + RESTART_SCHEDULE_CONFIRM_WINDOW_MS
        deferRestartStage(String(reason))
        recordRestartRequestFate(RESTART_REQUEST_STATES.DEFERRED, {
          reason: 'the scheduling command timed out or failed; waiting for the late restart helper to confirm: ' + String(reason),
          by: 'rollback',
          extra: { failedAttempts: state.restart.failedAttempts, confirmUntil: state.restart.scheduleConfirmUntil },
        })
        setPhase(state, 'deferred')
        persist()
        startPolling()
        log.warn('the scheduling command failed twice; the request is kept while the late helper is given time to confirm', {
          confirmWindowMs: RESTART_SCHEDULE_CONFIRM_WINDOW_MS,
          reason: String(reason),
        })
        return
      }
      log.error('restart could not be scheduled twice; cancelling the pending restart instead of retrying forever:', reason)
      // THE REQUEST IS GONE, SO IT SAYS SO: reason + who + when go into
      // last-restart-request.json (this used to be a log line and nothing else).
      dropRestartRequest({
        reason: 'the restart could not be scheduled twice: ' + String(reason),
        by: 'rollback',
        extra: { failedAttempts: state.restart.failedAttempts },
      })
      return
    }
    // A retry is scheduled: the stage goes back to waiting, WITH the reason, so
    // no surface keeps showing the step that already ended.
    deferRestartStage(String(reason))
    recordRestartRequestFate(RESTART_REQUEST_STATES.DEFERRED, {
      reason: 'the restart could not be scheduled (retrying once): ' + String(reason),
      by: 'rollback',
      extra: { failedAttempts: state.restart.failedAttempts },
    })
    setPhase(state, 'deferred')
    if (state.restart.attempt > 0) state.restart.attempt -= 1
    // Back off before the next attempt: no tight retry loop on a broken scheduler.
    state.restart.notBefore = Date.now() + Math.max(5000, config.deferPollMs * 4)
    persist()
    startPolling()
    log.error('restart could not be scheduled; retrying once after a short backoff:', reason)
  }

  /**
   * Recovery timer for a scheduled restart. If this process is still alive after the
   * helper's delay, the helper refused to kill (the idle gate denied it): roll back
   * to 'deferred' and poll again instead of leaving the phase stuck at 'restarting'.
   */
  const armGateRecoveryTimer = () => {
    try {
      timer.timeout(() => {
        if (disposed || !state.restart || state.phase !== 'restarting') return
        const aborts = (Number(state.restart.gateAborts) || 0) + 1
        state.restart.gateAborts = aborts
        if (state.restart.attempt > 0) state.restart.attempt -= 1
        // KEEP-3 EXCEPTION (captain ruling, issue #12): the helper did NOT kill
        // this process — the delay + grace has passed and we are still alive.
        // The issued credential is therefore void, and the request returns to
        // deferred for the existing retry path (and >20 aborts → UNGATED). This
        // is the ONE explicit rollback of a scheduled-issued request: it has
        // been PROVEN that nothing was executed. A helper that did kill already
        // wrote its own issued credential right before taskkill; this old
        // process no longer runs then.
        try { voidExitIntent(stateDirOf(), { reason: 'the detached helper was denied by the idle gate', at: Date.now() }) } catch {}
        restartTransaction.issuedKey = null
        // The helper refused to kill this process (a conversation is active): the
        // restart is postponed, so the stage must say 'waiting' — this is the
        // exact path that left the backup card on screen for ever.
        deferRestartStage('detached helper denied the idle gate', {
          blocked: countBlockerTasks(gate().blockedBy),
        })
        recordRestartRequestFate(RESTART_REQUEST_STATES.DEFERRED, {
          reason: 'the detached helper denied the idle gate (the request is kept)',
          by: 'gate-recovery',
          extra: { gateAborts: aborts, helperDenied: true },
        })
        setPhase(state, 'deferred')
        if (aborts > 20) {
          log.error('the detached helper aborted on the idle gate more than 20 times; the next attempt is scheduled UNGATED:', { gateAborts: aborts })
        } else {
          log.warn('the detached restart helper did not kill this process (idle gate denied); waiting for the next quiet window', { gateAborts: aborts })
        }
        persist()
        startPolling()
      }, Math.max(1000, (config.relaunchDelaySeconds + 20) * 1000))
    } catch (error) {
      log.warn('could not arm the restart gate recovery timer:', String(error))
    }
  }

  /** The loopback URL the detached helper re-checks immediately before killing. */
  const restartGateUrl = () => {
    const port = runtime.webPort
    if (!Number.isFinite(port) || port <= 0) return null
    return 'http://127.0.0.1:' + port + resolveHealthPath(config) + '?gate=1'
  }

  /** The plain health URL the rollback watcher polls after the relaunch. */
  const restartHealthUrl = () => {
    const port = runtime.webPort
    if (!Number.isFinite(port) || port <= 0) return null
    return 'http://127.0.0.1:' + port + resolveHealthPath(config)
  }

  /**
   * The state directory of this plugin (the checkpoint, the backups, the
   * instance record and the helper scripts live next to each other).
   */
  const stateDirOf = () => path.dirname(stateFile)

  /**
   * THE STAGE LINE of a restart ("waiting / backing up / restarting / back").
   *
   * It is written ONCE per stage change and persisted IMMEDIATELY, because the
   * whole point of it is the first second after the click: a stage that reaches
   * the interface only after the 156 MB snapshot would tell the user nothing
   * about the ten seconds they spent wondering whether the button worked.
   *
   * @param {string} phase one of RESTART_PHASES
   * @param {{ blocked?: number, now?: number }} [options]
   * @returns {object|null} the recorded stage
   */
  /**
   * HOW OFTEN THE IDLE GATE IS RE-CHECKED WHILE THE HOST WAITS TO BE KILLED.
   *
   * THE REPORT (user, 2026-10-30): after the backup the card said "正在重启…" for
   * 25 s while nothing was restarting — the helper was still waiting for its own
   * idle re-check, and only THEN did the stage go back to 'waiting'. 300–500 ms
   * is the window the owner asked for: a restart that is not going to happen must
   * be downgraded before anybody reads the old word.
   */
  const RESTART_BUSY_CHECK_MS = 350
  let restartBusyTimer = null

  /** Stop the re-check of the idle gate (idempotent). */
  const stopRestartBusyWatch = () => {
    if (restartBusyTimer === null) return
    try {
      restartBusyTimer()
    } catch {
      // The timer belongs to a disposed fiber already.
    }
    restartBusyTimer = null
  }

  /**
   * WHILE THE STAGE SAYS 'restarting', NOBODY MAY BECOME BUSY UNNOTICED.
   *
   * 'restarting' is a CLAIM: from here on the only thing left is the process
   * being killed. A conversation that starts while the helper waits makes that
   * claim false, so it is withdrawn at once (the gate is re-checked four times a
   * second) instead of being discovered by the helper half a minute later.
   */
  const armRestartBusyWatch = () => {
    stopRestartBusyWatch()
    restartBusyTimer = timer.interval(() => {
      if (disposed) return stopRestartBusyWatch()
      const record = state.restartPhase
      // Only a stage that still claims 'restarting' is watched: every other
      // stage already says the truth.
      if (!record || typeof record !== 'object' || record.phase !== 'restarting') {
        return stopRestartBusyWatch()
      }
      if (!state.restart) return stopRestartBusyWatch()
      let verdict
      try {
        verdict = gate()
      } catch {
        return undefined
      }
      if (verdict && verdict.allow === true) return undefined
      log.warn('a conversation became active while the restart was being carried out; the stage goes back to waiting', {
        reason: verdict ? verdict.reason : null,
        blockedBy: verdict ? verdict.blockedBy : null,
      })
      deferRestartStage('conversation-active while restarting', {
        blocked: verdict && Array.isArray(verdict.blockedBy) ? countBlockerTasks(verdict.blockedBy) : 0,
      })
      // The stage may fall back to "waiting", but a request that has really
      // been issued is NOT rewritten to deferred here: the helper itself checks
      // the gate and refuses; armGateRecoveryTimer then proves the non-kill and
      // performs the explicit void → deferred retry (KEEP-3).
      const issuedAlready = state.restart && requestKeyOfRestart(state.restart) !== null
        && (restartTransaction.issuedKey === requestKeyOfRestart(state.restart)
          || readDurableRestartEvidence().request?.result === RESTART_REQUEST_STATES.ISSUED)
      if (!issuedAlready) {
        recordRestartRequestFate(RESTART_REQUEST_STATES.DEFERRED, {
          reason: 'a conversation became active while the restart was being carried out (the request is kept)',
          by: 'busy-watch',
        })
      }
      setPhase(state, 'deferred')
      persist()
      if (!issuedAlready) startPolling()
      return stopRestartBusyWatch()
    }, RESTART_BUSY_CHECK_MS)
    return restartBusyTimer
  }

  /**
   * Record the stage AND, for the backup stages, WHAT THIS BACKUP COVERS.
   *
   * THE BUG THIS FIXES (user report, 2026-11-09): the overlay decided the scope
   * from the `+plugins` suffix inside `reason` — and no stage of a real restart
   * ever carried it, so «备份中…» and «没有变化，跳过备份» fell back to the
   * configuration-only wording even with `backupIncludePlugins: true`. The scope
   * travels as its OWN boolean now; the suffix is only left for a reader of a state
   * written by 0.9.4 and older.
   *
   * `includePlugins` is only written when the caller states it: no stage invents
   * a scope it does not know (undefined = "carry whatever the record has").
   *
   * @param {string} phase
   * @param {{ blocked?: number, now?: number, reason?: string|null, snapshotBytes?: number|null, includePlugins?: boolean }} [options]
   */
  const markRestartStage = (phase, { blocked = 0, now = Date.now(), reason = null, snapshotBytes, includePlugins } = {}) => {
    if (!RESTART_PHASES.includes(phase)) return null
    // The scope goes INTO the checkpoint layer (2026-11-09): that record is what
    // every surface reads, and a field written next to it instead of inside it
    // was dropped the moment the record was rebuilt.
    const record = setRestartPhase(state, { phase, blocked, now, reason, snapshotBytes, includePlugins })
    persist()
    return record
  }

  /**
   * REMEMBER THE SNAPSHOT THIS REQUEST ALREADY TOOK.
   *
   * THE REPORT (user, 2026-10-30): the copy finished, a conversation postponed the
   * restart, and the retry started copying the whole 205 MB again. The snapshot is
   * the rollback point of THIS restart; it does not get stale because the restart
   * had to wait. It is stored on the request, so withdrawing or carrying out the
   * request throws it away by itself.
   *
   * @param {object} snapshot the value the snapshot entry returned
   */
  const rememberSnapshot = (snapshot) => {
    if (!state.restart || typeof state.restart !== 'object') return
    const backup = snapshot && typeof snapshot === 'object' && snapshot.backup && typeof snapshot.backup === 'object'
      ? snapshot.backup
      : null
    if (!backup || backup.ok !== true || typeof backup.dir !== 'string' || backup.dir === '') return
    const number = (value) => (Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0)
    state.restart.snapshot = {
      // The request this copy belongs to: a different request must start over.
      requestedAt: Number.isFinite(state.restart.requestedAt) ? state.restart.requestedAt : 0,
      dir: backup.dir,
      profileDir: typeof snapshot.profileDir === 'string' && snapshot.profileDir !== '' ? snapshot.profileDir : null,
      files: number(backup.files),
      bytes: number(backup.bytes),
      total: number(backup.totalBytes) || number(backup.bytes),
      at: Date.now(),
    }
    persist()
    log.info('the pre-restart snapshot of this request is remembered; a retry reuses it', {
      dir: backup.dir,
      bytes: state.restart.snapshot.bytes,
    })
  }

  /**
   * THE SNAPSHOT THIS REQUEST ALREADY PAID FOR, if it is still usable.
   *
   * All three conditions must hold, or the restart copies again:
   *   1. it belongs to THE SAME request (same `requestedAt`),
   *   2. the backup directory is still there,
   *   3. its manifest is readable and reports the size that was recorded — a
   *      half-deleted or replaced directory never passes for a rollback point.
   *
   * @returns {object|null}
   */
  const reusableSnapshot = () => {
    const request = state.restart
    if (!request || typeof request !== 'object') return null
    const saved = request.snapshot
    if (!saved || typeof saved !== 'object') return null
    if (!Number.isFinite(saved.requestedAt) || !Number.isFinite(request.requestedAt)) return null
    if (saved.requestedAt !== request.requestedAt) return null
    if (typeof saved.dir !== 'string' || saved.dir === '') return null
    try {
      if (!fs.existsSync(saved.dir)) return null
      const manifest = readManifest(saved.dir)
      if (!manifest || typeof manifest !== 'object') return null
      if (Number.isFinite(manifest.bytes) && Number.isFinite(saved.bytes) && manifest.bytes !== saved.bytes) return null
    } catch {
      return null
    }
    return saved
  }

  /** The size this request's snapshot already has, for the stage record. */
  const knownSnapshotBytes = () => {
    const saved = state.restart && state.restart.snapshot
    return saved && typeof saved === 'object' && Number.isFinite(saved.bytes) ? saved.bytes : null
  }

  /**
   * Send the stage BACK TO WAITING — the one way a postponed restart is recorded.
   *
   * WHY (user report, 2026-10-29): a restart that had already written
   * 'snapshotting' and was then postponed (a conversation became active again,
   * the detached helper refused to kill this process, a retry was scheduled)
   * left that stage on disk. The interface drew a card for a copy that had long
   * finished, and the card never went away. Every deferral now goes through
   * here, so the stage always says the truth: waiting.
   *
   * @param {string} reason why the restart was postponed
   * @param {{ blocked?: number }} [options]
   * @returns {object|null} the recorded stage
   */
  const deferRestartStage = (reason, { blocked = 0 } = {}) => {
    const text = typeof reason === 'string' && reason !== '' ? 'deferred: ' + reason : 'deferred'
    const count = Number.isFinite(blocked) ? blocked : 0
    // A request that already took its snapshot keeps saying how big it is: the
    // number is a fact of this restart and does not expire while it waits.
    return markRestartStage('waiting', { blocked: count, reason: text, snapshotBytes: knownSnapshotBytes() })
  }

  /**
   * Record the REAL progress of the running snapshot (files and bytes).
   *
   * The copy loop calls this between files; the checkpoint is written with a
   * small throttle, because a state write per copied file would slow the copy
   * down for no gain. The in-memory record is always current, so a `state=1`
   * poll that arrives between two writes still sees the newest numbers.
   *
   * @param {{ files?: number, bytes?: number, total?: number, filesTotal?: number, now?: number }} progress
   */
  let lastProgressPersist = 0
  const recordSnapshotProgress = (progress) => {
    const now = Date.now()
    // `setRestartProgress` carries `includePlugins` itself now (2026-11-09), so
    // the copy stage keeps the scope without a second, easy-to-forget copy here.
    const record = setRestartProgress(state, { ...progress, now })
    if (now - lastProgressPersist >= 250) {
      lastProgressPersist = now
      persist()
    }
    return record
  }

  /** Forget the stage (cancel, or a restart that could not be started). */
  const clearRestartStage = () => {
    if (clearRestartPhase(state)) persist()
  }

  /**
   * THE COPY A RECORD NAMES, CHECKED AGAINST THE DISK (user report, 2026-11-02).
   *
   * A restart really did write its snapshot (161 MB, manifest, under `backups/`)
   * and a later prune deleted it — the records then still said "taken" while the
   * list showed the copies from the day before. `pruneBackups` no longer deletes
   * the newest copy, but a record must not go on claiming a rollback point that
   * is not there any more either: a rollback point the user is told about and
   * cannot use is worse than being told there is none.
   *
   * @returns {boolean|null} true/false, or null when the record names no directory
   */
  const snapshotStillOnDisk = (dir) => {
    const target = typeof dir === 'string' ? dir.trim() : ''
    if (target === '') return null
    try {
      return fs.existsSync(target) === true
    } catch {
      return false
    }
  }

  /**
   * The record of the fate of the LAST restart request (see RESTART_REQUEST_FILE
   * at the top of this file). It is read lazily, so a request that was cancelled
   * by an EARLIER instance is still visible after a reload.
   */
  let lastRestartRequest = null
  const restartRequestPathOf = () => restartRequestPath(stateDirOf())
  const restartRequestOutcome = () => {
    if (lastRestartRequest === null) lastRestartRequest = readRestartRequestRecord(stateDirOf())
    const record = lastRestartRequest
    if (!record || typeof record !== 'object' || record.snapshotTaken !== true) return record
    // The record says a copy was taken. Is it still there? A record from an
    // older build names no directory (`null`) — then there is nothing to check.
    if (snapshotStillOnDisk(record.snapshotDir) !== false) return record
    return { ...record, snapshotTaken: false, snapshotMissing: true }
  }

  /**
   * THE QUEUED RESTART AS A STANDING STATE, NOT A TOAST (user decision, 2026-11-02:
   * "the bubble disappears when the page refreshes, so I thought it was not queued
   * at all").
   *
   * Re-derived on every read, so a page that remounts tomorrow still shows it. The
   * field names are the contract with the settings page (ui-dev renders them; this
   * file only promises them):
   *   pending        true while a request is queued
   *   since          when it was asked for (ms epoch) | null
   *   waitedMs       how long ago that was
   *   overThreshold  waitedMs >= thresholdMs: show it loudly
   *   thresholdMs    60000 - sent so the page does not hard-code it
   *   gateAction     allow | wait | none (what the gate last decided)
   *   gateReason     the gate's own reason word
   *   waitingReason  waiting-for-conversations | waiting-for-quiet | plugin-install | restarting | no-restart-pending
   *   marketInstall  { installing, reason, packageName, cooldownRemainingMs } - the plugin market
   *                  (2026-11-10): NOT a conversation, so it is never in `blockedBy`
   *   blockedBy      [{ sessionId, reason, label }]
   *   blockedByName  ["<label> (running)"] - ready for a sentence
   *   quietResetBy   what last reset the quiet window ('agent-status' = heartbeat)
   *   quietResetAt   when it last happened
   *   quietForMs     how quiet it is right now
   *   settleMs       how quiet it has to be
   *   canRestartNow  the page may offer "restart now"
   *   restartNowTool the tool that bypasses the gate
   *   summary        ONE human sentence for logs and for the page
   */
  const restartQueueStatus = (now = Date.now()) => {
    const info = restartRequestInfo()
    const market = marketInstallInfo(now)
    const pending = !!(info && info.pending === true)
    const since = info && Number.isFinite(info.requestedAt) ? info.requestedAt : null
    const waitedMs = since === null ? 0 : Math.max(0, now - since)
    const record = lastGateRecord
    const gateAction = record && typeof record.action === 'string' ? record.action : 'none'
    const blocked = record && Array.isArray(record.blockedBy) ? record.blockedBy : []
    const blockedBy = blocked.map((entry) => ({
      sessionId: entry && entry.sessionId !== undefined ? entry.sessionId : null,
      reason: entry && typeof entry.reason === 'string' ? entry.reason : 'busy',
      label: entry && typeof entry.label === 'string' ? entry.label : ((entry && entry.sessionId) || null),
    }))
    const blockedByName = blockedBy.map((entry) => (entry.label || entry.sessionId || '?') + ' (' + entry.reason + ')')
    let waitingReason = 'no-restart-pending'
    if (pending) {
      if (state.phase === 'restarting') waitingReason = 'restarting'
      else if (market.installing === true) waitingReason = 'plugin-install'
      else if (blockedBy.length > 0) waitingReason = 'waiting-for-conversations'
      else waitingReason = 'waiting-for-quiet'
    }
    const overThreshold = pending && waitedMs >= RESTART_QUEUE_SILENCE_MS
    const summary = pending
      ? 'the restart has been queued for ' + describeWait(waitedMs)
        + (market.installing === true
          ? ' and is waiting for the plugin market to finish installing'
          : (blockedByName.length > 0
            ? ' because ' + blockedByName.join(', ') + ' has not finished'
            : ' and is waiting for ' + Math.max(0, effectiveSettleMs() - Math.max(0, now - quietSince())) + ' ms of quiet'))
      : 'no restart is queued'
    return {
      pending,
      since,
      waitedMs,
      overThreshold,
      thresholdMs: RESTART_QUEUE_SILENCE_MS,
      gateAction,
      gateReason: record && typeof record.reason === 'string' ? record.reason : null,
      waitingReason,
      // THE PLUGIN MARKET (2026-11-10): whether it is installing something, which
      // package, and the ONE sentence a surface may show about it.
      marketInstall: market,
      blockedBy,
      blockedByName,
      quietResetBy: quietReset.by,
      quietResetAt: quietReset.at,
      quietForMs: Math.max(0, now - quietSince()),
      settleMs: effectiveSettleMs(),
      canRestartNow: pending,
      restartNowTool: 'continuum_apply',
      summary,
    }
  }

  /** The honest answer about the restart request (queued / deferred / cancelled). */
  const restartRequestInfo = () => summarizeRestartRequest({
    restart: state.restart,
    record: restartRequestOutcome(),
    now: Date.now(),
  })

  /**
   * HOW the idle gate treats a busy conversation — and, above all, the fact that
   * there is NO deadline (user decision, 2026-11-02).
   *
   * The old shape of this answer carried `deadlineAt` / `deadlineInMs` /
   * `deadlineCutsTheRequest`, and every reader of it (including the captain)
   * understood "the deadline has passed" as "the request is void". It never was:
   * a waiting restart has no expiry. The name is kept so no caller changes, but
   * the answer now says only what is true: how the wait behaves.
   */
  const restartDeadlineInfo = (restart) => ({
    policy: typeof config.deferPolicy === 'string' ? config.deferPolicy : 'auto',
    // The ONE thing that can act on a busy conversation, and it interrupts it.
    forceRestartWhenBusy: config.forceRestartWhenBusy === true,
    // There is no soft window and no hard deadline any more.
    waitsForever: true,
    requestedAt: restart !== null && isPlainObject(restart) && Number.isFinite(restart.requestedAt)
      ? Number(restart.requestedAt)
      : Date.now(),
  })

  /**
   * Write down what happened to the restart request — the ONE place that writes
   * `last-restart-request.json`.
   *
   * @param {string} result one of RESTART_REQUEST_STATES
   * @param {{ reason?: string|null, by?: string|null, extra?: object, restart?: object|null }} [options]
   *   `restart` defaults to the request that is pending RIGHT NOW; a caller that
   *   drops the request first (the "withdraw my own" paths, where `cancelOwnRestart`
   *   clears it) passes the request it saw before.
   */
  const recordRestartRequestFate = (result, { reason = null, by = null, extra = {}, restart = undefined } = {}) => {
    const request = restart === undefined ? state.restart : restart
    const record = buildRestartRequestRecord({
      result,
      reason,
      by,
      restart: request,
      now: Date.now(),
      extra: { ...restartDeadlineInfo(request), ...extra },
    })
    const written = writeRestartRequestRecord(stateDirOf(), record)
    lastRestartRequest = record
    if (written.ok !== true) {
      log.warn('could not write the restart-request record:', written.error)
    }
    return { record, written }
  }

  // ---------------------------------------------------------------------------
  // ISSUE #12: ONE RESTART TRANSACTION — prepared → issued → terminal.
  //
  // The durable evidence lives in three files next to the checkpoint:
  //   last-restart-request.json  (what became of the request)
  //   last-exit-intent.json      (may the dying process's exit be expected?)
  //   last-restart-verdict.json  (the verdict written by the dying/grown process)
  // Every re-entry path (a poll tick, a hot-reloaded instance, a boot whose
  // recovery threw, another executeRestart call) asks the SAME questions below
  // before it is allowed to send anything again.
  // ---------------------------------------------------------------------------
  const restartTransaction = { inFlight: false, issuedKey: null }

  /** `g<generation>@<requestedAt>` — the same key the verdict/exit-intent use. */
  const requestKeyOfRestart = (request) => {
    if (!isPlainObject(request)) return null
    const generation = Number.isFinite(request.generation) ? Math.trunc(request.generation) : null
    const requestedAt = Number.isFinite(request.requestedAt) ? Math.trunc(request.requestedAt) : null
    if (generation === null && requestedAt === null) return null
    return `g${generation === null ? '?' : generation}@${requestedAt === null ? '?' : requestedAt}`
  }

  /** Does a durable record (request record or exit intent) name this key? */
  const durableRecordIsForRequest = (record, key) => {
    if (!isPlainObject(record) || typeof key !== 'string' || key === '') return false
    if (typeof record.requestKey === 'string' && record.requestKey !== '') return record.requestKey === key
    const generation = Number.isFinite(record.generation) ? Math.trunc(record.generation) : null
    const requestedAt = Number.isFinite(record.requestedAt) ? Math.trunc(record.requestedAt) : null
    if (generation === null && requestedAt === null) return false
    return `g${generation === null ? '?' : generation}@${requestedAt === null ? '?' : requestedAt}` === key
  }

  /** Durable evidence of the current request, read fresh (never cached). */
  const readDurableRestartEvidence = () => {
    const dir = stateDirOf()
    let verdict = null
    try { verdict = readRestartVerdict(dir) } catch { verdict = null }
    return { exitIntent: readExitIntent(dir), request: readRestartRequestRecord(dir), verdict }
  }

  /**
   * MAY THIS REQUEST BE SENT (AGAIN)? The ONE authoritative check shared by
   * executeRestart, tick, the reload re-arm and the recovery fallback.
   * @returns {{ blocked: boolean, why: string|null }}
   */
  const restartSendDecision = (request = undefined, { ignoreInFlight = false } = {}) => {
    const target = request === undefined ? state.restart : request
    if (!isPlainObject(target)) return { blocked: false, why: null }
    const key = requestKeyOfRestart(target)
    if (key === null) return { blocked: false, why: null }
    if (restartTransaction.inFlight === true && ignoreInFlight !== true) return { blocked: true, why: 'execution-in-flight' }
    if (restartTransaction.issuedKey === key) return { blocked: true, why: 'already-issued' }
    const evidence = readDurableRestartEvidence()
    if (evidence.exitIntent && evidence.exitIntent.state === EXIT_INTENT_STATES.ISSUED
      && evidence.exitIntent.requestKey === key) {
      return { blocked: true, why: 'already-issued' }
    }
    if (evidence.request && durableRecordIsForRequest(evidence.request, key)) {
      if (evidence.request.result === RESTART_REQUEST_STATES.ISSUED) return { blocked: true, why: 'already-issued' }
      if (evidence.request.result === RESTART_REQUEST_STATES.SUCCEEDED
        || evidence.request.result === RESTART_REQUEST_STATES.FAILED) {
        return { blocked: true, why: 'already-finished' }
      }
    }
    return { blocked: false, why: null }
  }

  /** The profile binding this runtime's boot-state id carries. */
  const exitIntentBinding = () => profileBindingOf(runtimeProfileDirFor(options).dir ?? '')

  /** The exit-intent description for one kill path. bootId is the full boot-state id. */
  const exitIntentTarget = (kind, request = undefined, { gated = undefined } = {}) => {
    const target = request === undefined ? state.restart : request
    const binding = exitIntentBinding()
    return {
      stateDir: stateDirOf(),
      kind,
      generation: isPlainObject(target) && Number.isFinite(target.generation) ? Math.trunc(target.generation) : null,
      requestedAt: isPlainObject(target) && Number.isFinite(target.requestedAt) ? Math.trunc(target.requestedAt) : null,
      requestKey: requestKeyOfRestart(target),
      bootId: bootId + '@' + binding,
      pid: process.pid,
      profileBinding: binding,
      reason: isPlainObject(target) && typeof target.reason === 'string' ? target.reason : null,
      ...(gated === undefined ? {} : { gated }),
    }
  }

  /** Record the request as ISSUED (once) and remember the key in memory too. */
  const markRestartIssued = (reason, { by = 'execute-restart', extra = {}, request = undefined } = {}) => {
    const target = request === undefined ? state.restart : request
    const key = requestKeyOfRestart(target)
    if (key !== null) restartTransaction.issuedKey = key
    return recordRestartRequestFate(RESTART_REQUEST_STATES.ISSUED, {
      reason: typeof reason === 'string' && reason !== '' ? reason : 'the restart instruction was issued',
      by,
      extra,
      restart: target,
    }).record
  }

  /**
   * End the request in the terminal `failed` state. No second instruction is
   * ever sent after this. The exit-intent credential (if any) is voided FIRST,
   * so a process that survives its own issued command can never be mistaken for
   * an expected exit by a later boot.
   */
  const finishRestartFailed = (reason, { by = 'execute-restart', extra = {}, request = undefined, voidIntent = true, keepState = false } = {}) => {
    const target = request === undefined ? state.restart : request
    const text = typeof reason === 'string' && reason !== '' ? reason : 'the restart failed'
    if (voidIntent) {
      try { voidExitIntent(stateDirOf(), { reason: text, at: Date.now() }) } catch {}
    }
    restartTransaction.issuedKey = null
    if (isPlainObject(target)) {
      recordRestartRequestFate(RESTART_REQUEST_STATES.FAILED, { reason: text, by, extra, restart: target })
    }
    if (!keepState && state.restart) {
      try { clearRestartStage() } catch {}
      try { releaseRequesters() } catch {}
      cancelRestart(state, { now: Date.now() })
      try { rearmQueuedRestartGoals({ reason: 'the restart request failed (' + text + ')' }) } catch {}
      try { persist() } catch {}
    }
    stopPolling()
    log.error('the restart request has ended as FAILED: ' + text, { by, reason: text })
    return { ok: false, error: 'already-issued', reason: text }
  }

  /**
   * THE ONE WAY A RESTART REQUEST IS DROPPED — and it always leaves a record.
   *
   * WHY ONE CHOKE POINT (real-host report, hosted `dsh web` on 5601): a request
   * answered by `POST /park` disappeared — no restart, no bumped generation, no
   * verdict, no reason. The request was cleared in six different places, and not
   * one of them wrote a record of it:
   *
   *   1. the boot recovery pass, "nothing to recover" (index.js:recoverAfterRestart);
   *   2. the boot recovery pass, end of the batch loop (same function);
   *   3. `rollbackRestart` giving up after two failed scheduling attempts;
   *   4. `tick` on the gate's `give-up` answer;
   *   5. the snapshot cancelled while the profile was being copied;
   *   6. the explicit cancels (the tool, the `/cancel` route).
   *
   * They all come through here now: clear the stage, release the waiters,
   * cancel, persist, stop polling — and WRITE DOWN reason + who + when, so the
   * question "what happened to my restart?" has an answer after the fact.
   *
   * @param {{ reason?: string, by?: string, extra?: object }} options
   * @returns {{ dropped: boolean, record: object|null }}
   */
  const dropRestartRequest = ({ reason = '', by = '', extra = {}, result = undefined } = {}) => {
    const restart = state.restart
    if (!restart) return { dropped: false, record: null }
    const text = typeof reason === 'string' && reason !== '' ? reason : 'no reason was given'
    const who = typeof by === 'string' && by !== '' ? by : 'unknown'
    // A request that was already ISSUED keeps that terminal-for-this-boot fate;
    // the boot verification that follows decides succeeded / failed. Every other
    // drop keeps recording `cancelled`, exactly as before.
    const { record } = typeof result === 'string' && result !== '' && result !== RESTART_REQUEST_STATES.CANCELLED
      ? recordRestartRequestFate(result, { reason: text, by: who, extra })
      : recordRestartRequestFate(RESTART_REQUEST_STATES.CANCELLED, { reason: text, by: who, extra })
    // The stage of a request that is gone must not draw a card for it.
    clearRestartStage()
    releaseRequesters()
    cancelRestart(state, { now: Date.now() })
    // THE GOALS THE WAITING RESTART TOOK AWAY COME BACK NOW. A withdrawn
    // request must not leave a session standing still: the disarm exists only
    // for the duration of the wait.
    const rearmed = rearmQueuedRestartGoals({ reason: 'the restart request was withdrawn (' + text + ')' })
    for (const item of rearmed.failed) {
      log.warn(`could not re-arm the goal of session ${item.sessionId} after the withdrawal: ${item.reason}`)
    }
    persist()
    stopPolling()
    log.warn('the restart request is withdrawn: ' + text, {
      by: who,
      generation: record.generation,
      waitedMs: record.waitedMs,
      record: restartRequestPathOf(),
    })
    return { dropped: true, record }
  }

  /**
   * Read the whole record in one line (used by the diagnostics surfaces).
   *
   * @returns {object} the summary of the restart request
   */
  const restartRequestSummary = () => restartRequestInfo()

  /**
   * The stage as every surface shows it (state route, health route, client).
   *
   * @returns {object} the described stage (always an object, never null)
   */
  const restartStageInfo = () => {
    const record = state.restartPhase
    const blocked = (() => {
      try {
        return countBlockerTasks(gate().blockedBy)
      } catch {
        return 0
      }
    })()
    const info = describeRestartPhase({
      phase: record && typeof record === 'object' ? record.phase : 'idle',
      startedAt: record && typeof record === 'object' ? record.startedAt : null,
      at: record && typeof record === 'object' ? record.at : null,
      progress: record && typeof record === 'object' ? record.progress : null,
      blocking: record && typeof record === 'object' && Number.isFinite(record.blocked) ? record.blocked : blocked,
      // The measured size of the pre-restart snapshot: it survives the stage
      // change, so a page that missed the copy can still report it.
      snapshotBytes: record && typeof record === 'object' ? record.snapshotBytes : null,
      // WHY the stage is what it is ("deferred: conversation-active", "snapshot
      // done", …), so a postponed restart can be told from a running one.
      reason: record && typeof record === 'object' ? record.reason : null,
      now: Date.now(),
    })
    // WHAT THIS BACKUP COVERS, as its own field (2026-11-09): the overlay must
    // not have to read the scope out of a `+plugins` string suffix — no stage of a
    // real restart writes one any more. `null` means "the record does not know", and
    // it travels as null rather than as a missing key so a reader can tell it from
    // "this Host is too old to have the field at all".
    if (record !== null && typeof record === 'object'
      && (typeof record.includePlugins === 'boolean' || record.includePlugins === null)) {
      info.includePlugins = record.includePlugins
    }
    return info
  }

  /**
   * A cancel request that arrived while the snapshot was being written.
   *
   * The backup loop asks this between files: the copy stops, its half-written
   * directory is removed, and the host never restarts. A flag (not a thrown
   * error) because the loop is synchronous and must finish its bookkeeping.
   */
  let snapshotCancelRequested = false
  const requestSnapshotCancel = () => {
    snapshotCancelRequested = true
    return true
  }
  const snapshotCancelled = () => snapshotCancelRequested === true
  const resetSnapshotCancel = () => {
    snapshotCancelRequested = false
  }


  /**
   * The durable record of the last restart: the snapshot that was taken, the
   * verdict of the new instance and its four boot checks.
   *
   * @returns {object|null} the summary (null when no restart happened yet)
   */
  const lastRestartVerdict = () => {
    const raw = readRestartVerdict(stateDirOf())
    const verdict = summarizeRestartVerdict(raw)
    if (!verdict) return verdict
    // WHEN THAT RESTART HAPPENED, IN LOCAL TIME (user decision, 2026-11-07):
    // the record stores UTC, the settings page shows the operator's clock — so
    // the trace of a skipped copy can say "上次重启（2026-11-07 16:20）：…" with
    // the same formatting the backup list already uses.
    const skippedAt = raw && typeof raw.verifiedAt === 'string'
      ? raw.verifiedAt
      : (raw && typeof raw.startedAt === 'string' ? raw.startedAt : null)
    const trace = {
      // WHY THE COMPARISON WROTE NO NEW COPY: `unchanged` plus the directory it
      // reused. `null` for every restart that copied (or never compared).
      skipped: typeof verdict.skipped === 'string' ? verdict.skipped : null,
      backupDir: typeof verdict.backupDir === 'string' ? verdict.backupDir : null,
      skippedAtLocal: skippedAt === null ? null : localIsoTime(Date.parse(skippedAt)),
    }
    if (!isPlainObject(verdict.snapshot) || verdict.snapshot.taken !== true) {
      return { ...verdict, ...trace }
    }
    // THE COPY IT NAMES MAY BE GONE (see `snapshotStillOnDisk`): then this
    // report must not offer it as a rollback point. `missing` is an addition,
    // not a rewrite — the directory and its time stay readable.
    if (snapshotStillOnDisk(verdict.snapshot.dir) !== false) {
      return { ...verdict, ...trace }
    }
    return {
      ...verdict,
      ...trace,
      snapshot: { ...verdict.snapshot, taken: false, missing: true },
    }
  }

  /**
   * The version of THIS plugin (the one the user runs).
   *
   * It delegates to the module-level reader ON PURPOSE: a local copy used to
   * look for `../package.json`, which is one directory ABOVE the plugin, so
   * every answer was `unknown` — and the health route reported that instead of
   * the version that is really loaded.
   *
   * @returns {string}
   */
  const ownVersion = () => pluginVersion()

  /**
   * Write (or update) the durable record of the restart.
   *
   * The record is written by BOTH halves of a restart: the instance that is
   * replaced writes the `pending` half (with the snapshot), the instance that
   * replaces it writes the final verdict. `skipIfFinalized` keeps the older
   * instance from overwriting a verdict that the new one already wrote.
   *
   * @param {object} [patch] the fields to change
   * @param {{ skipIfFinalized?: boolean }} [options]
   * @returns {object|null} the record that is on disk now
   */
  const recordRestartVerdict = (patch = {}, options = {}) => {
    const dir = stateDirOf()
    let current = null
    try {
      current = readRestartVerdict(dir)
    } catch {
      current = null
    }
    if (options.skipIfFinalized === true
      && current !== null
      && current.bootId !== null
      && current.result !== RESTART_RESULTS.PENDING) {
      return current
    }
    const merged = buildRestartVerdict({ ...(current ?? {}), ...patch })
    const written = writeRestartVerdict(dir, merged)
    if (!written.ok) log.warn('could not write the restart record:', written.error)
    // THE VERDICT IS FINAL, AND SO IS THE REQUEST (2026-12-15, t44).
    //
    // `last-restart-request.json` said `cancelled` while `last-restart-verdict.json`
    // said `ok` for the same generation — two records of one restart telling
    // opposite stories. When the verdict is OK the request record is rewritten
    // as `succeeded`, whatever it said before: the new instance is the proof.
    if (merged && merged.result === RESTART_RESULTS.OK) {
      try {
        const onDisk = (() => { try { return readRestartRequestRecord(stateDirOf()) } catch { return null } })()
        const raw = state.restart || lastRestartRequest || onDisk || null
        const request = isPlainObject(raw)
          ? {
              ...raw,
              requesters: Array.isArray(raw.requesters)
                ? raw.requesters.map((item) => (typeof item === 'string' ? { sessionId: item } : item)).filter((item) => isPlainObject(item) && typeof item.sessionId === 'string')
                : [],
            }
          : null
        recordRestartRequestFate(RESTART_REQUEST_STATES.SUCCEEDED, {
          reason: 'the new instance came up and verified the restart',
          by: 'boot-recovery',
          restart: request,
        })
      } catch (error) {
        log.warn('could not record the restart request as succeeded:', String(error))
      }
    }
    return merged
  }

  /**
   * WHICH MACHINE IS THIS?
   *
   * The same answer the graceful shutdown uses (`lib/host-kind.js`): Windows,
   * WSL, a real Linux, a macOS. It matters for the autostart: inside WSL the
   * "start at login" is a different thing (a systemd user unit + the linger,
   * or a task on the Windows side), and the Docker/Compose answer of a
   * container is simply wrong there.
   *
   * @returns {object} the host (kind, evidence, suspect, distro)
   */
  const hostKindOf = () => detectHostKind({ platform: env.platform, env: process.env })

  /**
   * THE PLATFORM GUIDE: how "start at login" works on THIS machine.
   *
   * Windows (a scheduled task, with the startup folder as the fallback),
   * Linux (a systemd user unit + the linger hint), WSL (the same, or the two
   * ways out when there is no systemd), a container (the orchestrator) and the
   * unknown host (nothing, and no guessing). The answer is computed ONCE
   * (the machine does not change while the host runs) and the settings page
   * reads it.
   *
   * @returns {object} the advice (kind, reason, notes, commands, options)
   */
  let cachedAutostart = null
  const autostartAdviceOf = () => {
    if (cachedAutostart !== null) return cachedAutostart
    const host = hostKindOf()
    const init = detectInitSystems({ platform: env.platform, homeDir: os.homedir() })
    cachedAutostart = planAutostartAdvice({
      host,
      platform: env.platform,
      hasSystemd: init.systemdUser,
      container: detectContainer({ env: process.env }).container,
      user: typeof process.env.USER === 'string' ? process.env.USER : '',
      distro: host.distro,
    })
    return cachedAutostart
  }

  /**
   * WHAT IS ON DISK RIGHT NOW: the backups of this host.
   *
   * The settings page shows it ("what is backed up right now"), so the facts
   * have to come from the disk and not from the browser: the browser may not
   * even see the disk. Only the DIRECTORY is read — the manifest of every
   * copy — because one copy can be 150 MB and its contents are never walked.
   *
   * WHAT EACH COPY IS travels with it (user decision, 2026-10-30): only a copy
   * a boot has proven is a rollback target (`known-good`), the snapshot of a
   * restart is not (`snapshot`), and a copy without an identity file was never
   * proven (`unknown`). The browser cannot read `meta.json`, so the identity is
   * resolved HERE and handed to the interface with the numbers.
   *
   * @returns {{ dir: string, max: number, count: number, items: Array<object> }}
   */
  const backupsInfo = () => {
    const dir = backupsDirFor(stateDirOf())
    // THE FULL RECORDS, KEPT APART FROM THE PROJECTION (2026-11-03).
    //
    // `available` used to be counted on the PROJECTED items below, which carry the
    // fields the settings page needs and nothing else - no `boot`, no `trigger`. The
    // qualifier (`isUsableRestorePoint`) needs exactly those two, so it could never
    // say yes on a projection: the number was a constant 0 no matter how many
    // restorable copies were on disk. The projection stays as it is (the health
    // payload does not grow internal facts); the COUNT is taken from these records.
    const identities = listBackupIdentities(dir)
    const items = identities.map((item) => ({
      name: item.name,
      dir: item.dir,
      at: item.at,
      atLocal: item.atLocal,
      bytes: item.bytes,
      files: item.files,
      includePlugins: item.includePlugins,
      // 'known-good' | 'snapshot' | 'unknown' — never a guess: it is the
      // identity the copy itself carries.
      kind: item.kind,
      version: item.version,
      // WHY THIS COPY COUNTS AS SAFE (2026-11-01): the evidence travels inside
      // the copy (`meta.json`), and the settings page cannot read that file — so
      // the facts are resolved HERE and handed over with the numbers. An old copy
      // that has none of these fields arrives as `'none'` / `null` — not as an
      // error, and above all not as "safe": the interface shows "not certified".
      certifiedBy: item.certifiedBy,
      // WHICH CRITERION BACKED IT (2026-11-01), so the settings page can show the
      // one difference the user must be able to see: a copy proven by the
      // fingerprint comparison vs. a copy stamped by the OLD criterion, whose seal
      // cannot be checked any more (and is therefore not used as a restore point).
      certificationEvidence: item.certificationEvidence,
      certifiedAt: item.certifiedAt,
      contentScope: item.contentScope,
      // true / false / null — `null` means "not recorded", and the interface has
      // to show exactly that instead of guessing.
      intervention: item.intervention,
      certified: item.certified === true,
      // THE COPY'S OWN PLUGIN LIST (user report, 2026-11-02): what really went
      // into `node_modules-link/` of THIS copy. `null` = the copy is too old to
      // say (the page then scans the directory instead of believing a number),
      // `[]` = it holds no plugin files at all, which is the honest answer for a
      // config-only or slim copy.
      plugins: manifestPluginsOf(item.dir),
      // WHAT IS AND IS NOT INSIDE THIS COPY (user decision, 2026-11-02):
      // `localized` = plugins that were edited here and are therefore complete
      // in the copy; `thirdParty` = plugins installed as published, named but
      // not copied, because a reinstall brings back exactly those versions.
      localized: manifestPluginsOf(item.dir) === null
        ? null
        : manifestPluginsOf(item.dir).filter((entry) => entry.source === 'localized').length,
      thirdParty: (() => {
        const manifest = readManifest(item.dir)
        return manifest !== null && Array.isArray(manifest.thirdParty) ? manifest.thirdParty.length : null
      })(),
    }))
    return {
      dir,
      max: config.maxBackups,
      // THE COMPARISON BUDGET (2026-11-23): the settings page shows a number
      // input for it, so it has to know the number in force before the user
      // changes it — the same reason the copy limit is sent above instead of
      // keeping its own copy. Resolved through the one function that also feeds
      // the comparison itself, so page and behaviour cannot drift apart.
      maxCompareFiles: compareFilesLimitOf(config),
      // TWO COUNTED THINGS, NAMED SEPARATELY (2026-11-02): the page printed
      // "current N copies" from the copies that have a manifest, while the prune
      // counted EVERY directory in the backups root - so a machine with an
      // unfinished directory showed one number and behaved like another. `count`
      // keeps its old meaning (readable copies); the two numbers a sentence may
      // quote are now here, named:
      //   available   - copies that can be restored right now, i.e. the ones the
      //                 system may act on (`isUsableRestorePoint`); "how many
      //                 fallbacks do I have" must count this one;
      //   directories - everything in the backups root, unfinished included;
      //                 this is what the prune counts against the limit.
      // COUNTED ON THE FULL RECORDS, NOT ON THE PROJECTION (2026-11-03).
      //
      // This line used to read `items.filter(...)`. `items` is the projection the
      // settings page reads, and it carries neither `boot` nor `trigger` - the two
      // facts `isUsableRestorePoint` needs - so the number was a constant 0 on every
      // machine, however many restorable copies it held. Same qualifier as the
      // watchdog (`lib/watchdog.js`) and the rollback helper (`lib/backup.js`), now
      // fed the records that actually contain the evidence.
      available: identities.filter((entry) => isUsableRestorePoint(entry) === true).length,
      directories: items.length + countIncompleteBackups(dir).incomplete,
      count: items.length,
      // THE RANGE AND THE DEFAULT, SENT INSTEAD OF HARD-CODED (2026-11-02): the
      // page must not carry its own copy of 2..10 - that is how the numbers
      // drifted apart in the first place. It reads this block.
      limit: backupLimitInfo(),
      // HOW MANY DIRECTORIES ARE NOT COPIES (2026-11-02): without this a machine
      // with three directories and two copies looks like a broken count. It is
      // not — one directory never finished, and this number names it.
      incomplete: countIncompleteBackups(dir).incomplete,
      // The same two counts for the NEWEST copy: that is the one a user rolls
      // back to, and the one the settings page talks about.
      localized: items.length > 0 ? items[0].localized : 0,
      thirdParty: items.length > 0 ? items[0].thirdParty : 0,
      items,
    }
  }

  /** The receipt of the last manual rollback, next to the checkpoint. */
  const MANUAL_ROLLBACK_RECEIPT = 'last-manual-rollback.json'

  /**
   * RESTORE ONE BACKUP THE USER PICKED (user decision, 2026-10-30).
   *
   * The automatic rollback only ever restores the newest PROVEN copy — but the
   * user may know better ("the version from last week worked"). So they may pick
   * any copy in the list, and the plugin restores exactly that one. Three rules
   * keep that safe:
   *
   *   1. THE INPUT IS A NAME, NOT A PATH. It has to match a name this host
   *      reports from `listBackupIdentities()`, so `../`, a drive letter or any
   *      separator is refused before anything is read — a traversal never even
   *      becomes a lookup.
   *   2. THE CURRENT STATE IS SAVED FIRST. A snapshot of the profile as it is
   *      right now is written before anything is overwritten, so a manual
   *      rollback is itself undoable. Without that snapshot nothing is restored.
   *   3. THE RESTART IS THE NORMAL ONE. The plugin never kills the host itself:
   *      it writes the receipt and requests a restart, exactly like the pill.
   *
   * @param {{ name?: string }} [request]
   * @returns {Promise<{ ok: boolean, status: number, error?: string|null, receipt?: object }>}
   */
  const manualRollback = async ({ name } = {}) => {
    // THIS PATH DOES NOT CHECK WHETHER THE COPY IS A GOOD RESTORE POINT, AND THAT
    // IS A PRODUCT DECISION, NOT AN OVERSIGHT (user decision, 2026-11-02).
    //
    // Every other restore path asks the system's own question first - "does this
    // copy's record say the instance came up with matching content, and was no
    // rescue needed" (`isUsableRestorePoint` in lib/backup.js) - because nobody is
    // choosing, so the system must choose safely. Here somebody IS choosing: the
    // user, looking at the list with the facts written next to each copy, saying
    // "put that one back". Refusing because a stamp is missing, or because that
    // copy's own boot failed, would be the plugin overriding the person who can see
    // the situation. The user picked: which copy is restored is their call and
    // their consequence.
    //
    // SO: no eligibility gate, no "are you sure" duplication of the page's own
    // confirmation, and no quiet upgrade of this path to the automatic rule. It is
    // pinned by a test (`test/manual-rollback-exemption.test.mjs`) that an
    // intervened-on copy is still accepted here - if somebody adds a gate, that test
    // goes red and this comment is the argument they have to answer.
    //
    // WHAT IT DOES KEEP: the plain-name check below (the listing is the allow-list,
    // so a name from outside it cannot walk the filesystem), and the undo copy taken
    // before anything is overwritten (see the `pruneEnabled: false` snapshot below -
    // taking the undo copy must not prune, or the copy it exists to protect could be
    // deleted by its own creation).
    const requested = typeof name === 'string' ? name.trim() : ''
    if (requested === '') {
      return { ok: false, status: 400, error: 'a backup name is required' }
    }
    // ① A PLAIN NAME, on purpose: the list is the allow-list.
    if (
      requested.includes('/')
      || requested.includes('\\')
      || requested.includes('..')
      || path.isAbsolute(requested)
      || requested !== path.basename(requested)
    ) {
      log.warn('the manual rollback was refused: the name is not a plain backup name:', requested)
      return { ok: false, status: 400, error: 'the name is not a backup name' }
    }
    const backupsDir = backupsDirFor(stateDirOf())
    const target = listBackupIdentities(backupsDir).find((entry) => entry.name === requested)
    if (!target || typeof target.dir !== 'string' || target.dir === '') {
      log.warn('the manual rollback was refused: there is no such backup:', requested)
      return { ok: false, status: 404, error: 'there is no such backup' }
    }
    const profile = resolveProfileDirDetailed()
    const profileDir = typeof profile.dir === 'string' ? profile.dir : ''
    if (profileDir === '') {
      log.warn('the manual rollback was refused: the profile directory is unknown')
      return { ok: false, status: 409, error: 'the profile directory is unknown' }
    }
    // ② THE WAY BACK, taken first. A manual rollback that cannot save the
    // current state is not offered at all.
    let safety = null
    try {
      safety = await createBackup({
      slimBackup: true,
        profileDir,
        backupsDir,
        includePlugins: config.backupIncludePlugins !== false,
        maxBackups: config.maxBackups,
        // NO TRIMMING HERE (2026-11-02): this copy is written in the MIDDLE of a
        // rollback, and a prune at this moment can delete the very copy the user
        // picked — measured on the real fixtures: the undo copy pushed the list
        // over the limit, the picked copy was the only unprotected one, and the
        // restore then failed with "the backup directory does not exist". The
        // next regular backup trims the list as usual.
        pruneEnabled: false,
        kind: KIND_SNAPSHOT,
        // WHAT PUT THIS COPY THERE, as a fact (2026-11-02): the undo copy of a
        // manual rollback. The old `reason: 'before-manual-rollback'` said the same
        // thing in a free-text field, which is the field that used to be read as a
        // label of quality.
        trigger: BACKUP_TRIGGERS.MANUAL_ROLLBACK,
        version: ownVersion(),
        bootId,
      })
    } catch (error) {
      safety = { ok: false, error: String(error) }
    }
    if (!safety || safety.ok !== true) {
      const reason = safety && safety.error ? safety.error : 'unknown error'
      log.error('the manual rollback was refused: the current state could not be saved first:', reason)
      return { ok: false, status: 409, error: 'the current state could not be saved first: ' + reason }
    }
    // ONE restore at a time: the detached watchdog takes the same lock.
    const lock = claimRollbackLock(stateDirOf())
    if (!lock.ok) {
      log.warn('the manual rollback stands down: another rollback is already running:', lock.error)
      return { ok: false, status: 409, error: 'another rollback is already running' }
    }
    let restored = null
    try {
      // ③ THE COPY THE USER PICKED — not the newest, not the proven one.
      restored = restoreBackup({ backupDir: target.dir, profileDir })
    } catch (error) {
      restored = { ok: false, restored: [], error: String(error) }
    } finally {
      releaseRollbackLock(stateDirOf())
    }
    const ok = Boolean(restored && restored.ok === true)
    const receipt = {
      at: new Date().toISOString(),
      name: target.name,
      dir: target.dir,
      kind: target.kind,
      version: target.version ?? null,
      restored: restored && Array.isArray(restored.restored) ? restored.restored : [],
      // WHAT COULD NOT BE WRITTEN (2026-11-07). The rollback of the real machine
      // restored six plugins and silently lost the seventh — its own — because
      // Windows refuses to overwrite files the running process holds
      // (`EIO, Access is denied. …\plugins\dsh-autorestart\assets`). The rest of
      // the rollback is still a success (`ok` stays true), but the remainder is
      // named here, and the next boot retries it.
      deferred: restored && Array.isArray(restored.deferred) ? restored.deferred : [],
      ok,
      error: ok ? null : ((restored && restored.error) || 'the restore failed'),
      // The copy taken right before the restore: the manual rollback can be
      // undone with it, even if the picked one was older than the hardware.
      safetySnapshot: typeof safety.dir === 'string' ? safety.dir : null,
      restartRequested: false,
    }
    // THE REMAINDER GOES INTO THE STATE FILE, so a boot can finish the job the
    // running process could not. Only the plugin that failed — the rest is done.
    try {
      const pending = Array.isArray(receipt.deferred) ? receipt.deferred : []
      if (pending.length > 0) {
        runtime.state.deferredRestore = pending.map((entry) => ({
          name: String(entry.name),
          error: String(entry.error ?? 'the copy failed'),
          backupDir: target.dir,
          at: Date.now(),
          attempts: 0,
        }))
        log.warn('the rollback could not write every plugin; the rest is retried at the next boot:', {
          deferred: pending.map((entry) => entry.name),
        })
      } else {
        runtime.state.deferredRestore = []
      }
      persistSafely(runtime)
    } catch (error) {
      log.warn('could not record the deferred plugins of the rollback:', String(error))
    }
    const writeReceipt = () => {
      try {
        fs.writeFileSync(
          path.join(stateDirOf(), MANUAL_ROLLBACK_RECEIPT),
          JSON.stringify(receipt, null, 2),
          'utf8',
        )
      } catch (error) {
        log.warn('could not write the manual rollback receipt:', String(error))
      }
    }
    // ④ THE RECEIPT, before anything else happens: the next boot reads it.
    writeReceipt()
    if (!ok) {
      log.error('the manual rollback could not restore the copy:', receipt.error)
      return { ok: false, status: 500, error: receipt.error, receipt }
    }
    // ⑤ A NORMAL RESTART (the same request the pill makes). The plugin does not
    // kill anything itself; the restored profile is what comes back up.
    //
    // WITHOUT A SNAPSHOT OF ITS OWN (user decision, 2026-11-02): the state this
    // restart brings back up is the copy the user just picked, and ② above has
    // already written the undo copy of the live state. Copying the profile again
    // here produced a duplicate of the restored state and pushed the older, still
    // useful copies out of the list — the user said no to exactly that. So this
    // request carries `skipBackup`, and the executor honours it.
    requestRestart(state, {
      reason: 'manual rollback to ' + target.name,
      bySessionId: 'settings',
      resume: false,
      skipBackup: true,
      now: Date.now(),
      // THE IDENTITY SEAM (2026-12-13, review F8).
      resolveSession: sessionIdentityOf,
    })
      markRestartStage('waiting')
      persist()
      // A request that was accepted says so, with the policy the gate uses:
      // the record is what makes "queued / deferred / cancelled" answerable.
      recordRestartRequestFate(RESTART_REQUEST_STATES.QUEUED, {
        reason: 'manual rollback to ' + target.name,
        by: 'manual-rollback',
      })
      startPolling()
    receipt.restartRequested = true
    writeReceipt()
    log.warn('the manual rollback was done; a restart was requested', {
      name: target.name,
      kind: target.kind,
      restored: receipt.restored,
      safetySnapshot: receipt.safetySnapshot,
    })
    return { ok: true, status: 200, receipt }
  }

  /**
   * THE LAST COOKIE CLEANUP, as the health route and the settings page see it.
   *
   * WHY IT IS A RECORD AND NOT A COUNT. The stale `dsh-auth-*` cookies are what
   * make the desktop app die on startup (71 of them -> a 16559-byte Cookie
   * header -> 431 -> "Web authentication failed" -> the official recovery
   * wipes the profile). The cleanup runs BETWEEN the kill and the relaunch,
   * inside its own process, and it is the only thing that knows how many rows
   * it deleted — so it WRITES that down (`last-cookie-clear.json`) and this
   * function reads it back.
   *
   * The live number of cookies is NOT reported, and must not be: the jar is an
   * open SQLite database of a RUNNING browser. Reading it would either fail or
   * report a number that is stale before it reaches the browser. "No cleanup
   * has run yet" is its own answer, never a fake success.
   *
   * @returns {object} `{at, atIso, ok, removed, reason, live, liveNote, source}`
   */
  const cookieClearInfo = () => {
    const read = readCookieClearReport(stateDirOf())
    return summarizeCookieClear(read.report, { readError: read.ok === true ? null : read.error })
  }

  /**
   * THE DIAGNOSTICS of "report a problem".
   *
   * One generator, on the host: the browser copies the text it gets, so the
   * two can never drift. It carries the facts a bug report needs — and NOT
   * the access token of this instance (the generator only copies the fields
   * it knows, and everything it copies is redacted again).
   *
   * @returns {string}
   */
  const diagnosticsText = () => buildDiagnostics({
    version: ownVersion(),
    platform: env.platform,
    hostKind: hostKindOf().kind,
    isDesktopApp: env.isDesktopApp === true,
    startup: startupModeOf(),
    supervisor: supervisorStatusOf(),
    restartMode: config.restartMode,
    lastRestart: lastRestartVerdict(),
    stateDir: stateDirOf(),
  })

  /**
   * HOW THIS HOST WAS STARTED (the startup matrix).
   *
   * The answer decides what the plugin may do: only a `bare` host (nobody
   * manages it) may get the supervisor of this plugin or a self-replay
   * command. Everything else — an external supervisor, a container, the
   * desktop app, or a host whose starter cannot be established — must not
   * lead to a second host.
   *
   * @returns {object} the classification (mode, kind, evidence, …)
   */
  const startupModeOf = () => classifyStartup({
    platform: env.platform,
    env: process.env,
    ppid: process.ppid,
    isDesktopApp: env.isDesktopApp === true,
    supervised: detectSupervisor({ env: process.env, stateDir: stateDirOf() }).supervised,
    container: detectContainer({ env: process.env }).container,
    argv: process.argv,
    execPath: process.execPath,
    readChain: readProcessChain,
  })

  /**
   * What the plugin knows about the supervisor.
   *
   * The parent chain of this very process is part of the answer: a host that
   * somebody ELSE supervises (systemd, pm2, a `supervise-*.sh` script) must
   * not be restarted by a self-replay — the supervisor starts it again, and a
   * second host on the same port is a double start.
   *
   * @returns {object} the status (mode, kind, installed, running, restartCapable)
   */
  const supervisorStatusOf = () => supervisorStatus({
    stateDir: stateDirOf(),
    env: process.env,
    platform: env.platform,
    mode: config.supervisorMode,
    ppid: process.ppid,
    // The desktop app brings ITSELF back up (`restartMode: app`): it is not
    // "nobody knows", and the restart is available.
    isDesktopApp: env.isDesktopApp === true,
    // HOW this host was started (the startup matrix), with its evidence.
    startup: startupModeOf(),
    // THE PLATFORM GUIDE: how "start at login" works here (Windows / Linux /
    // WSL / container), with the commands the user can copy.
    autostart: autostartAdviceOf(),
  })

  /**
   * The start command the supervisor would use.
   *
   * This is the PLAIN command line of this very process: the interpreter, its
   * own arguments and the script it runs. The full derivation (with the
   * refusal rules) belongs to the "E" step; this is the honest minimum the
   * supervisor needs to be able to start the host again.
   *
   * @returns {{ execPath: string, execArgv: string[], argv: string[], cwd: string }}
   */
  const supervisorStartCommand = () => ({
    execPath: process.execPath,
    execArgv: Array.isArray(process.execArgv) ? process.execArgv.map(String) : [],
    argv: Array.isArray(process.argv) ? process.argv.slice(1).map(String) : [],
    cwd: process.cwd(),
  })

  /**
   * The environment the supervisor hands to the host it starts.
   *
   * THE RULE LIVES IN `lib/supervisor.js` (`pickSupervisorEnv`) - the
   * whitelist AND the "an unexpanded value is never handed to a child" rule
   * are one decision with one implementation.
   *
   * @returns {Record<string, string>}
   */
  const supervisorEnv = () => pickSupervisorEnv(process.env || {}, {
    // The two variables that say WHICH profile this host belongs to.
    extra: ['DSH_HOME', 'DSH_PROFILE'],
    // A value that still carries a `%NAME%` is a TEMPLATE, not a path: a
    // child that reads it as a path writes into its own working directory.
    // The drop is reported once per key.
    onDrop: (key, value) => {
      log.warn(`the environment variable ${key} was not handed to the supervisor: its value is an unexpanded template`, { value })
    },
  })

  /**
   * Install the supervisor.
   *
   * @param {{ confirmed?: boolean, dryRun?: boolean }} [options]
   * @returns {object} the outcome (ok, kind, steps, error, plan)
   */
  const installSupervisorNow = (options = {}) => {
    const stateDir = stateDirOf()
    const profile = resolveProfileDirDetailed()
    const start = supervisorStartCommand()
    const result = installSupervisor({
      stateDir,
      profileDir: profile.dir,
      platform: env.platform,
      confirmed: options.confirmed === true,
      dryRun: options.dryRun === true,
      // The desktop app manages itself: a login record would start a SECOND
      // client at every login, so the installation is refused there.
      isDesktopApp: env.isDesktopApp === true,
      // The startup matrix: only a `bare` host (nobody manages it) may get
      // the supervisor of this plugin.
      startup: startupModeOf(),
      // WHICH MACHINE IS THIS? (WSL is not a Linux: the autostart there is a
      // different thing, and the Docker/Compose answer is a wrong one.)
      host: hostKindOf(),
      nodePath: process.execPath,
      execPath: start.execPath,
      execArgv: start.execArgv,
      argv: start.argv,
      cwd: start.cwd,
      env: supervisorEnv(),
      profileEnv: {
        ...(process.env.DSH_HOME ? { DSH_HOME: process.env.DSH_HOME } : {}),
        ...(process.env.DSH_PROFILE ? { DSH_PROFILE: process.env.DSH_PROFILE } : {}),
      },
      port: config.supervisorPort > 0 ? config.supervisorPort : (runtime.webPort || 0),
      healthUrl: restartHealthUrl() ?? '',
      ownerUser: typeof process.env.USER === 'string' ? process.env.USER : (typeof process.env.LOGNAME === 'string' ? process.env.LOGNAME : ''),
      timings: {
        restartDelayMs: config.supervisorRestartDelayMs,
        restartDelayMaxMs: config.supervisorRestartDelayMaxMs,
        startTimeoutMs: config.supervisorStartTimeoutMs,
        killGraceMs: config.supervisorKillGraceMs,
      },
      kind: config.supervisorKind,
      // The previous way of starting the host: the uninstall puts it back.
      previous: { restartMode: config.restartMode, restartCommand: config.restartCommand },
      log: (message) => log.warn(message),
    })
    if (result.ok) {
      log.warn('the supervisor was installed', { kind: result.kind, degraded: result.degraded })
    } else {
      log.error('the supervisor was not installed:', result.error)
    }
    return result
  }

  /**
   * Uninstall the supervisor and give the machine back to the user.
   *
   * @returns {Promise<object>} the outcome (ok, steps, error, pending, previous)
   */
  const uninstallSupervisorNow = async () => {
    const result = await uninstallSupervisor({
      stateDir: stateDirOf(),
      platform: env.platform,
      log: (message) => log.warn(message),
    })
    if (result.ok) {
      log.warn('the supervisor was uninstalled', { previous: result.previous })
    } else {
      log.error('the supervisor could not be removed completely:', result.error)
    }
    return result
  }

  /**
   * Record the answer of the one-time question about the supervisor.
   *
   * @param {string} choice 'install' | 'external' | 'dismissed'
   * @param {object} [previous] the values that were in effect before
   * @returns {object} the recorded answer
   */
  const recordSupervisorChoice = (choice, previous = null) => {
    const record = recordOnboarding(state, {
      feature: 'supervisor',
      version: SUPERVISOR_FEATURE_VERSION,
      choice,
      previous,
      now: Date.now(),
    })
    persist()
    return record
  }

  /**
   * Derive the command that starts this host again — or say why there is
   * none. Nothing is written: this is the dry run (B).
   *
   * @param {{ fixedPort?: number }} [options]
   * @returns {Promise<object>} the derivation (the plan of what WOULD be written)
   */
  const deriveStartCommandNow = async (options = {}) => {
    const detected = detectSupervisor({ env: process.env, stateDir: stateDirOf() })
    const external = detectExternalSupervisor({
      ppid: process.ppid,
      env: process.env,
      platform: env.platform,
    })
    const container = detectContainer({ env: process.env })
    const init = detectInitSystems({ platform: env.platform, homeDir: os.homedir() })
    // A random port has to be FIXED, or the cookie of the browser dies with
    // every restart. The port is picked once and then written down.
    let fixedPort = Number(options.fixedPort) > 0 ? Number(options.fixedPort) : 0
    if (fixedPort === 0 && config.supervisorPort > 0) fixedPort = config.supervisorPort
    if (fixedPort === 0 && Number(runtime.webPort) > 0 && config.supervisorPort === 0) {
      // The port of the running instance is the best candidate: it is the one
      // the browser knows.
      fixedPort = Number(runtime.webPort)
    }
    const derivation = deriveStartCommand({
      execPath: process.execPath,
      execArgv: process.execArgv,
      argv: process.argv,
      cwd: process.cwd(),
      platform: env.platform,
      env: process.env,
      pid: process.pid,
      isDesktopApp: env.isDesktopApp === true,
      webPort: runtime.webPort || 0,
      supervised: detected.supervised === true,
      externalSupervisor: external,
      container: container.container,
      // THE STARTUP MATRIX: it decides whether a self-replay is possible at
      // all (and whether the command must be detached from its session).
      startup: startupModeOf(),
      hasInit: env.platform === 'win32' ? true : init.systemdUser,
      fixedPort,
      currentRestartMode: config.restartMode,
      currentRestartCommand: config.restartCommand,
      healthPath: resolveHealthPath(config),
    })
    const plan = buildDryRunPlan(derivation)
    return {
      ...plan,
      derivation,
      externalSupervisor: external,
      container: container.container,
      initReason: init.reason,
      // The fragment a container needs (there is no "at login" there).
      compose: derivation.reason === 'container-no-init' && derivation.argv
        ? composeRestartFragment(derivation.argv)
        : null,
    }
  }

  /**
   * Write the derived command into the profile configuration — only after the
   * user confirmed the dry run.
   *
   * @param {{ derivation?: object }} [options]
   * @returns {Promise<object>} the outcome
   */
  const applyDerivedCommand = async (options = {}) => {
    const derivation = options.derivation && typeof options.derivation === 'object'
      ? options.derivation
      : await deriveStartCommandNow()
    if (!derivation || derivation.ok !== true || !derivation.writes) {
      return {
        ok: false,
        error: 'nothing-to-write',
        reason: derivation ? derivation.reason : 'unknown',
      }
    }
    const previous = {
      restartMode: config.restartMode,
      restartCommand: config.restartCommand,
    }
    try {
      await runtime.applyConfigChoice({
        restartMode: derivation.writes.restartMode,
        restartCommand: derivation.writes.restartCommand,
      })
    } catch (error) {
      return { ok: false, error: describeError(error), reason: derivation.reason }
    }
    // The values that were in effect are kept, so the undo can put them back.
    recordSupervisorChoice('external', previous)
    log.warn('the derived restart command was written', {
      mode: derivation.writes.restartMode,
      reason: derivation.reason,
    })
    return { ok: true, writes: derivation.writes, previous, reason: derivation.reason }
  }

  /**
   * Put the previous start command back (the undo).
   *
   * @returns {Promise<object>} the outcome
   */
  const revertDerivedCommand = async () => {
    const record = state.onboarding
    const previous = record && typeof record === 'object' ? record.previous : null
    if (!previous || typeof previous.restartMode !== 'string') {
      return { ok: false, error: 'nothing-to-revert' }
    }
    try {
      await runtime.applyConfigChoice({
        restartMode: previous.restartMode,
        restartCommand: previous.restartCommand === null ? '' : previous.restartCommand,
      })
    } catch (error) {
      return { ok: false, error: describeError(error) }
    }
    log.warn('the previous restart command was put back', previous)
    return { ok: true, previous }
  }

  /**
   * Write the marker that tells the rollback watcher "the plugin has decided
   * on its own — stand down".
   *
   * The watcher is the fallback for the case that the plugin dies with the
   * host. When the plugin SURVIVES the restart command it decides alone, and
   * this marker keeps the watcher from rolling back a restart that was fine.
   *
   * @param {{ decided: boolean, ok?: boolean, reason?: string }} outcome
   * @returns {boolean} whether the marker was written
   */
  const writeRestartOutcome = (outcome) => {
    const file = path.join(stateDirOf(), RESTART_OUTCOME_FILE)
    try {
      fs.writeFileSync(file, JSON.stringify({
        decided: true,
        ok: outcome && outcome.ok === true,
        reason: outcome && typeof outcome.reason === 'string' ? outcome.reason : '',
        at: new Date().toISOString(),
        bootId,
      }, null, 2), 'utf8')
      return true
    } catch (error) {
      log.warn('could not write the restart outcome marker:', String(error))
      return false
    }
  }

  /**
   * Write the rollback report of a restart that FAILED, so the interface can
   * say what happened.
   *
   * The report has the same shape as the one the detached watcher writes, so
   * there is exactly ONE place that reads it.
   *
   * @param {{ rolledBack: boolean, reason: string, backupDir?: string|null, restored?: string[] }} details
   * @returns {boolean} whether the report was written
   */
  /**
   * A REPORT WRITTEN BY AN OLDER BUILD SPEAKS THE OLD WORD (2026-11-02).
   *
   * `no-known-good` was renamed to `no-usable-backup` for a reason worth keeping:
   * the old token claimed the copies on disk were "not good", while all the code
   * knows is that none was USABLE (no record of a boot). Report files written
   * before the rename still carry the old word, and a reader that shrugged at it
   * would turn history into "unknown error" - the rename must not cost the user
   * their past. Only a LEADING token is rewritten; the sentence after it is left
   * exactly as it was written.
   */
  const normalizeReportReason = (reason) => {
    if (typeof reason !== 'string' || reason === '') return '';
    const colon = reason.indexOf(':');
    if (colon <= 0) return reason;
    if (reason.slice(0, colon).trim() !== LEGACY_RESTORE_REFUSAL) return reason;
    return normalizeRestoreRefusal(LEGACY_RESTORE_REFUSAL) + reason.slice(colon);
  }
  const writeRestartReport = (details) => {
    const file = path.join(stateDirOf(), RESTART_REPORT_NAME)
    // A LAUNCH RECORD IS NOT A FAILURE (user decision, 2026-11-09): the
    // background mode is silent by design, so which launcher ran (and whether
    // the shim cleaned up after itself) is written into the SAME report file —
    // WITHOUT an `ok` key, so `lastRollback` (which only speaks for
    // `ok === false`) never mistakes it for a failed restart. An existing
    // failure report is kept: only `launch` is attached to it.
    const launch = details && typeof details.launch === 'object' && details.launch !== null
      ? details.launch
      : null
    try {
      let payload
      if (launch === null) {
        payload = {
          ok: false,
          at: new Date().toISOString(),
          waitedMs: 0,
          rolledBack: details.rolledBack === true,
          rollbackError: details.rolledBack === true ? null : details.reason,
          reason: details.reason,
          backupDir: details.backupDir ?? null,
          restored: Array.isArray(details.restored) ? details.restored : [],
          // The plugin restores the files; it never starts a second host.
          appStarted: false,
        }
      } else {
        let existing = {}
        try {
          let text = fs.readFileSync(file, 'utf8')
          if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
          const parsed = JSON.parse(text)
          if (parsed && typeof parsed === 'object') existing = parsed
        } catch {
          existing = {}
        }
        payload = { ...existing, at: new Date().toISOString(), launch }
      }
      fs.writeFileSync(file, JSON.stringify(payload, null, 2), 'utf8')
      return true
    } catch (error) {
      log.warn('could not write the rollback report:', String(error))
      return false
    }
  }

  /**
   * Record HOW the last restart was launched (background mode only).
   *
   * The background mode creates no window, so the user cannot see the helper at
   * all. This record is the only way to answer "did it use wscript, or did it
   * have to fall back to the hidden PowerShell?" afterwards — it is written into
   * the report file the interface already reads.
   *
   * @param {object|null} result the `scheduleDetachedRestart` answer
   * @returns {boolean} whether a record was written
   */
  const recordLaunchOutcome = (result) => {
    if (!result || typeof result !== 'object') return false
    const text = (value) => (typeof value === 'string' && value !== '' ? value : null)
    return writeRestartReport({
      launch: {
        window: text(result.window) || 'background',
        launcher: text(result.launcher) || 'unknown',
        // THE FLASH QUESTION, ANSWERED IN THE REPORT (2026-11-09): `relaunch` says
        // whether the host itself was started by ShellExecute (no console at all)
        // or by the hidden PowerShell line that flashes one; `relaunchFallback` is
        // what the shim falls back to when ShellExecute is refused.
        relaunch: text(result.relaunch),
        relaunchFallback: text(result.relaunchFallback),
        method: text(result.method),
        fallbackReason: text(result.fallbackReason),
        launcherError: text(result.error),
        shim: text(result.shimPath),
        ok: result.ok === true,
      },
    })
  }

  /**
   * Put the pre-restart snapshot back over the live profile.
   *
   * This is the in-process half of the rollback: it runs when the plugin
   * itself can see that the restart failed (the restart command did not
   * start, or the new instance never answered). The detached watcher does
   * the same thing when the plugin died with the host.
   *
   * @param {{ backup: any, profileDir: string|null, reason: string }} details
   * @returns {{ rolledBack: boolean, restored: string[], error: string|null }}
   */
  const rollbackInProcess = ({ backup, profileDir, reason }) => {
    const restored = []
    // ONLY a backup that a boot has already proven may be rolled back to. The
    // snapshot taken right before THIS restart may be the broken state itself
    // (the user edited a plugin and then restarted), so it is never the target.
    const knownGood = latestKnownGood(backupsDirFor(stateDirOf()))
    const targetDir = knownGood && typeof knownGood.dir === 'string' ? knownGood.dir : ''
    if (targetDir === '') {
      log.error('the restart failed and no copy has a restart record saying it came up, so there is nothing to roll back to:', reason)
      writeRestartReport({ rolledBack: false, reason: RESTORE_REFUSAL.NO_USABLE_BACKUP + ': ' + reason, backupDir: null, restored })
      return { rolledBack: false, restored, error: RESTORE_REFUSAL.NO_USABLE_BACKUP }
    }
    if (typeof profileDir !== 'string' || profileDir === '') {
      log.error('the restart failed and the profile directory is unknown:', reason)
      writeRestartReport({ rolledBack: false, reason, backupDir: backup.dir, restored })
      return { rolledBack: false, restored, error: 'the profile directory is unknown' }
    }
    // THE LOCK: the detached watcher may be restoring the snapshot at the same
    // time. Exactly ONE of them copies the files — two copies at once would
    // write the same files (117 MB of plugin tree) at the same time.
    const lock = claimRollbackLock(stateDirOf())
    if (!lock.ok) {
      log.warn('another rollback is already running; this one stands down:', lock.error)
      return { rolledBack: false, restored, error: lock.error }
    }
    let result = null
    try {
      result = restoreBackup({ backupDir: targetDir, profileDir })
    } catch (error) {
      result = { ok: false, restored: [], error: String(error) }
    } finally {
      releaseRollbackLock(stateDirOf())
    }
    // WHAT THIS ROLLBACK COULD NOT WRITE (2026-11-07): the running plugin's own
    // files are held by this process, so at least that one is expected here. It
    // is recorded for the next boot instead of being lost.
    const deferred = result && Array.isArray(result.deferred) ? result.deferred : []
    try {
      runtime.state.deferredRestore = deferred.length > 0
        ? deferred.map((entry) => ({
          name: String(entry.name),
          error: String(entry.error ?? 'the copy failed'),
          backupDir: targetDir,
          at: Date.now(),
          attempts: 0,
        }))
        : []
      persistSafely(runtime)
    } catch (error) {
      log.warn('could not record the deferred plugins of the rollback:', String(error))
    }
    if (result && result.ok === true) {
      log.warn('the backup whose restart record says it came up with matching content was restored:', {
        reason,
        restored: result.restored,
        deferred: deferred.map((entry) => entry.name),
        backupDir: targetDir,
      })
      writeRestartReport({ rolledBack: true, reason, backupDir: targetDir, restored: result.restored })
      return { rolledBack: true, restored: result.restored, deferred, error: null }
    }
    const error = (result && result.error) || 'the restore failed'
    log.error('the backup whose restart record says it came up could not be restored:', reason, error)
    // A REFUSAL MUST SAY HOW A HUMAN GETS PAST IT (2026-11-23): the automatic
    // rollback cannot pass `verifyTarget: false`, so a profile that really was
    // moved would be refused with nothing but "refusing to restore" — and the
    // record the operator reads is the only place that can carry the way out.
    const refusalHint = /different profile/.test(error)
      ? 'the copy was taken from another profile; if this profile really was moved or renamed on purpose, restore that copy by hand with verifyTarget: false'
      : null
    writeRestartReport({
      rolledBack: false,
      reason: refusalHint === null ? reason : reason + ' — could not restore: ' + error + ' (' + refusalHint + ')',
      backupDir: targetDir,
      restored,
    })
    return { rolledBack: false, restored, deferred, error, hint: refusalHint }
  }

  /**
   * Arm the rollback watcher: the process that confirms the new instance and
   * puts the snapshot back when it never comes.
   *
   * The watcher is started OUTSIDE the host process, because the restart
   * command usually kills the host itself — in that case the plugin cannot
   * confirm anything any more, and the watcher is the only safety net left.
   *
   * @param {{ backup: any, profileDir: string|null, gateScriptPath?: string|null }} details
   * @returns {Promise<{ ok: boolean, method: string, error: string|null, scriptPath: string|null, verified: string, pid: number|null }>}
   */
  const armRollbackWatcher = async ({ backup, profileDir, gateScriptPath = null }) => {
    // The watcher must restore a state a boot has already proven. The snapshot
    // of the restart it is guarding may be the broken state itself.
    const knownGood = latestKnownGood(backupsDirFor(stateDirOf()))
    const targetDir = knownGood && typeof knownGood.dir === 'string' ? knownGood.dir : ''
    if (targetDir === '') {
      log.warn('no copy has a restart record saying it came up with matching content: the automatic rollback is not armed')
      return { ok: false, method: 'none', error: RESTORE_REFUSAL.NO_USABLE_BACKUP, scriptPath: null, verified: 'nothing', pid: null }
    }
    if (typeof profileDir !== 'string' || profileDir === '') {
      log.warn('the profile directory is unknown: the automatic rollback is not armed')
      return { ok: false, method: 'none', error: 'the profile directory is unknown', scriptPath: null, verified: 'nothing', pid: null }
    }
    const stateDir = stateDirOf()
    // THE V1 WATCHER IS POWERSHELL (2026-11-02): on a machine that is not
    // Windows the file could never run, so it is not written at all. Older
    // builds wrote it anyway and left it behind — a real WSL machine had seven
    // of them. Reporting "no automatic rollback" is honest; leaving an
    // executable-looking script nobody can run is not.
    if (env.platform !== 'win32') {
      log.warn(
        'the rollback watcher is a PowerShell script: this platform cannot run it, so nothing is written (there is NO automatic rollback for this restart)',
      )
      return {
        ok: false,
        method: 'none',
        error: 'the v1 rollback watcher is a PowerShell script and this platform has no PowerShell',
        scriptPath: null,
        verified: 'nothing',
        pid: null,
      }
    }
    const scriptPath = path.join(stateDir, 'restart-' + state.generation + '-watch.ps1')
    const script = buildWatchScript({
      // The fallback health URL (the port of the OLD instance). It is only
      // used when the host publishes no instance record at all.
      healthUrl: restartHealthUrl() ?? '',
      healthPath: resolveHealthPath(config),
      // The instance record: the port of the NEW instance and its boot id.
      portFile: accessFilePath(stateDir),
      expectedBootId: bootId,
      outcomeFile: path.join(stateDir, RESTART_OUTCOME_FILE),
      backupDir: targetDir,
      profileDir,
      reportPath: path.join(stateDir, ROLLBACK_REPORT_NAME),
      lockFile: path.join(stateDir, ROLLBACK_LOCK_NAME),
      timeoutMs: config.rollbackTimeoutMs,
      rollbackTimeoutMs: config.rollbackCopyTimeoutMs,
      since: new Date().toISOString(),
      selfCleanPaths: [scriptPath, gateScriptPath].filter(Boolean),
    })
    const written = writeTextFileAtomic(scriptPath, script)
    if (!written.ok) {
      log.error('could not write the rollback watcher:', written.error)
      return { ok: false, method: 'none', error: written.error, scriptPath, verified: 'nothing', pid: null }
    }
    const result = launchWatcherFn({
      watchScriptPath: scriptPath,
      platform: env.platform,
    })
    if (!result || result.ok !== true) {
      log.error('could not start the rollback watcher:', (result && result.error) || 'unknown error')
      return {
        ok: false,
        method: (result && result.method) || 'none',
        error: (result && result.error) || null,
        scriptPath,
        verified: 'nothing',
        pid: null,
      }
    }
    // SOMEBODY HAS TO BE WAITING (2026-11-02). `result.ok` only says the launcher
    // accepted the command. When it reported a pid, the process is CONFIRMED a
    // moment later: a watcher that dies right after its start is not a safety
    // net, and the report must say so instead of "armed".
    let verification = 'launcher'
    let pid = Number.isFinite(result.pid) ? Number(result.pid) : null
    if (pid !== null) {
      let check = null
      try {
        check = await confirmWatcherAlive({
          pid,
          waitMs: 250,
          isAlive: isProcessAlive,
          sleep: (ms) => new Promise((resolve) => {
            const timer = setTimeout(resolve, ms)
            if (timer && typeof timer.unref === 'function') timer.unref()
          }),
        })
      } catch (error) {
        check = { confirmed: false, alive: false, pid, reason: String(error) }
      }
      if (check.confirmed !== true) {
        log.error('the rollback watcher did not survive its start:', check.reason)
        return {
          ok: false,
          method: (result && result.method) || 'none',
          error: 'the rollback watcher did not survive its start: ' + check.reason,
          scriptPath,
          verified: 'gone',
          pid,
        }
      }
      verification = 'alive'
    }
    log.warn('the rollback watcher is armed', {
      scriptPath,
      method: result.method,
      pid,
      verification,
      timeoutMs: config.rollbackTimeoutMs,
    })
    return { ok: true, method: result.method, error: null, scriptPath, verified: verification, pid }
  }

  /**
   * Execute the restart now; the detached helper survives our own death.
   *
   * ISSUE #12 — THE ONE-SHOT GATE: once this request has truly been issued (or
   * already ended), ANY further call is a no-op: no snapshot, no command, no
   * helper, no watcher, no probe, no poll re-arm. `restartSendDecision` reads
   * the same durable evidence the boot/verdict paths read.
   */
  const executeRestart = async () => {
    if (disposed) return { skipped: 'disposed' }
    const sendDecision = restartSendDecision()
    if (sendDecision.blocked === true) {
      log.warn('executeRestart is a no-op: this restart request was already sent or has ended', {
        why: sendDecision.why,
        requestKey: requestKeyOfRestart(state.restart),
      })
      return {
        skipped: sendDecision.why,
        ...(sendDecision.why === 'already-issued' ? { error: 'already-issued' } : {}),
      }
    }
    restartTransaction.inFlight = true
    try {
      return await executeRestartTransaction()
    } finally {
      restartTransaction.inFlight = false
    }
  }

  const executeRestartTransaction = async () => {
    stopPolling()
    // THE PAUSE MUST BE ON DISK BEFORE THE PROCESS GOES (2026-12-14, t41).
    //
    // t40 fired the pause and moved on: the record was only in memory and went
    // out with the next persist, so a restart in that window lost it — and the
    // team came back "not interrupted", paused for ever. Here the in-flight work
    // is given three seconds, then the state is written, THEN the restart goes.
    // A pause that does not answer in time is a note, never a block.
    const pauseSettled = await waitForPauseWork(pendingPauseWork, { timeoutMs: 3000 })
    pendingPauseWork = null
    if (pauseSettled.timedOut) {
      state.lastPauseTimeout = { at: Date.now(), detail: pauseSettled.detail }
      log.warn(pauseSettled.detail)
    }
    try {
      persistSafely(runtime)
    } catch (error) {
      log.warn('could not persist before the restart:', describeError(error))
    }
    // THE ONE PLACE THAT TAKES A SNAPSHOT (kept single on purpose — a text guard in
    // the tests asserts it, and two entry points once meant two different copies for
    // one restart). Everything that needs a copy goes through here.
    //
    // HOST-UPDATE SAFETY (0.9.11): when the DSH self-updater is downloading or
    // installing, the plugin tree in node_modules is being replaced.  Copying it
    // concurrently would grab half-written files and a rollback could restore a
    // corrupt tree.  Detect the updater cache and skip the plugin tree in that case.
    const hostUpdateCache = path.join(path.dirname(path.dirname(path.dirname(stateFile))), 'updaterCacheDirName')
    const hostUpdateDetected = (() => {
      try { return fs.readdirSync(path.dirname(hostUpdateCache)).some((e) => e.includes('updater')) } catch { return false }
    })()
    const runSnapshot = (why) => snapshotFn({
      config: hostUpdateDetected ? { ...config, backupIncludePlugins: false } : config,
      stateDir: path.dirname(stateFile),
      log,
      profile: runtimeProfileDirFor(options),
      onProgress: (progress) => {
        recordSnapshotProgress(progress)
      },
      shouldCancel: () => snapshotCancelled(),
      ...(why ? {} : {}),
    })
    // NO ATTEMPT MAY END WITHOUT ITS SNAPSHOT (2026-11-07, task t42 — 4.2).
    //
    // t41 established where gen 537 lost its backup: the attempt ended (gate still
    // busy, or no restart method) BEFORE the copy was ever started, and the next
    // attempt is a NEW attempt — `state.restart.snapshot` was still empty, so the
    // copy that the request was supposed to pay for never happened anywhere. Taking
    // the copy here — right before an early end, never before the gate (see
    // docs/research/restart-gate-sequence.md §4.3) — is what makes "delayed once,
    // then allowed" still leave a rollback point.
    //
    // It reuses what the request already paid for (`reusableSnapshot`) and honours
    // both escapes: a manual rollback must not snapshot, and neither must a profile
    // whose backup switch is off.
    const ensureSnapshotBeforeEnding = async (why) => {
      try {
        if (!state.restart || typeof state.restart !== 'object') return { taken: false, reason: 'no-request' }
        if (state.restart.snapshot) return { taken: false, reason: 'already-paid' }
        if (state.restart.skipBackup === true) return { taken: false, reason: 'manual-rollback' }
        if (config.backupOnRestart === false) return { taken: false, reason: 'backup-off' }
        if (reusableSnapshot() !== null) return { taken: false, reason: 'reusable' }
        const early = await runSnapshot(why)
        const dir = early && early.backup && typeof early.backup.dir === 'string' ? early.backup.dir : null
        if (early && early.backup && early.backup.ok === true) rememberSnapshot(early)
        log.info('this attempt ends before it restarts, so the snapshot was taken first', { why, dir })
        return { taken: dir !== null, dir }
      } catch (error) {
        log.warn('could not take the snapshot before ending this attempt:', String(error))
        return { taken: false, reason: 'error' }
      }
    }
    if (!state.restart) return { skipped: 'no-request' }
    {
      const again = restartSendDecision(undefined, { ignoreInFlight: true })
      if (again.blocked === true) {
        log.warn('the restart transaction was already sent by another path; this execution stops before any command', {
          why: again.why,
          requestKey: requestKeyOfRestart(state.restart),
        })
        return { skipped: again.why, ...(again.why === 'already-issued' ? { error: 'already-issued' } : {}) }
      }
    }
    try {
      await flushSessions()
    } catch {}
    // Re-check the gate AFTER the flush and BEFORE anything is killed or scheduled:
    // another conversation may have started while the sessions were being written.
    // This re-check also protects the ungated fallback (>20 gate aborts) and the
    // forceRestartWhenBusy path: even when the detached helper cannot re-check the
    // gate itself, a busy conversation is never killed here.
    // Last chance to park a goal-driven session: without it the detached
    // helper would refuse to kill the process and the restart would wait.
    try {
      disarmBlockingGoals(mergeDisarmList(busyAgents()))
    } catch (error) {
      log.warn('could not disarm the goals of the blocking sessions:', String(error))
    }
    const verdict = gate()
    if (!verdict.allow) {
      log.info('restart deferred: a conversation is still active or the host is settling', {
        reason: verdict.reason,
        blockedBy: verdict.blockedBy,
        quietForMs: verdict.quietForMs,
      })
      // Postponed BEFORE the copy: the stage goes back to waiting (with the
      // reason and a fresh timestamp), so no card survives the deferral.
      deferRestartStage(verdict.reason || 'conversation-active', {
        blocked: countBlockerTasks(verdict.blockedBy),
      })
      recordRestartRequestFate(RESTART_REQUEST_STATES.DEFERRED, {
        reason: 'the idle gate postponed the restart: ' + String(verdict.reason || 'conversation-active'),
        by: 'idle-gate',
      })
      // THE SNAPSHOT COMES FIRST, EVEN WHEN THE ATTEMPT ENDS HERE (task t42, 4.2).
      await ensureSnapshotBeforeEnding('the idle gate postponed the restart')
      // THE DEFERRAL THAT LEFT NO TRACE (2026-11-07, task t39).
      //
      // This is the gen 537 shape on the real machine: a restart request queued,
      // `snapshotTaken:false`, `attempts:0`, the gate opening later — and the
      // verdict file still holding the PREVIOUS generation, because this branch
      // returns before the record is ever written. Three explanations (the compare,
      // the copy, the write) were equally plausible and none could be excluded.
      // From now the record names this branch, so "postponed before the copy" is a
      // fact and not a guess.
      try {
        const branchEntry = {
          branch: 'gate-deferred-before-snapshot',
          reason: String(verdict.reason || 'conversation-active'),
          generation: Number.isFinite(Number(state.generation)) ? Number(state.generation) : null,
          at: new Date().toISOString(),
        }
        recordRestartVerdict({
          branch: branchEntry.branch,
          branchReason: 'the idle gate postponed the restart before the copy: ' + branchEntry.reason,
          branchGeneration: branchEntry.generation,
          branchTrail: [branchEntry],
        })
      } catch (error) {
        log.warn('could not record the restart branch:', String(error))
      }
      persist()
      startPolling()
      return
    }
    setPhase(state, 'restarting')
    state.restart.attempt += 1
    persist()
    // THE REQUEST IS BEING CARRIED OUT: from here the record says so, so "it
    // was executing and then nothing came back" is distinguishable after the
    // fact from "it was never executed".
    recordRestartRequestFate(RESTART_REQUEST_STATES.EXECUTING, {
      reason: 'the idle gate allowed the restart; the snapshot / arming / command follows',
      by: 'execute-restart',
      extra: { attempt: state.restart.attempt },
    })
    log.warn('executing graceful restart', { generation: state.generation, pid: process.pid })
    try {
      // How the host is restarted: the custom command, or the desktop app.
      //
      // THE SAME FUNCTION THE QUEUE-TIME CHECK USES (`describeRestartCapability`
      // in lib/apply.js). There is ONE rule for "can this host be restarted",
      // and both places ask it: the queue-time check (which decides whether
      // the answer may say "a restart is queued") and this execution-time
      // check. Two copies of the rule would drift apart, and then a host could
      // be told "queued" by one of them and refused by the other - which is
      // exactly the promise this plugin used to make and could not keep.
      const capability = describeRestartCapability({ config, env })
      const useCustomCommand = capability.useCustomCommand
      const canRelaunchDesktop = capability.canRelaunchDesktop
      if (!capability.canRestart) {
        // No restart method at all (the host is not the desktop app and there is
        // no custom command): nothing is restarted, so nothing is snapshotted
        // either — there is no rollback point for a restart that never happens.
        log.warn(`no restart method available (${capability.reason}); leaving the checkpoint in place`)
        // AN ATTEMPT THAT CANNOT RESTART STILL OWES ITS ROLLBACK POINT (task t42):
        // take it before giving up, then keep the poller alive so the request is
        // not silently abandoned (4.1 — the stopPolling above must never be final).
        // NO SNAPSHOT HERE, ON PURPOSE: this branch means the restart will NOT
        // happen (no way to restart the host), and the product decision of
        // 2026-11-02 is that a restart that never happens takes no rollback point —
        // a test asserts exactly that. Only a POSTPONED restart (which will still
        // happen) pays for its copy early.
        rollbackRestart('no restart method available')
        // AFTER the rollback, because cancelling the attempt stops the poller too:
        // the request must still be watched, or it is dead in silence (4.1).
        startPolling()
        return
      }

      // ONE snapshot for EVERY restart mode: the profile is copied BEFORE
      // anything is killed, no matter how the host is restarted. The desktop
      // app relaunch and the custom restart command share this single entry, so
      // a hosted host that is restarted by a command is just as recoverable as
      // the desktop app.
      //
      // THE STAGE IS ON SCREEN BEFORE THE COPY STARTS, and the copy reports the
      // files and bytes it really writes. That is the fix of "I clicked restart
      // and nothing happened for ten seconds": the ten seconds ARE the snapshot,
      // and now they say so.
      const stateDir = path.dirname(stateFile)
      resetSnapshotCancel()
      // NO COPY FOR THIS REQUEST (user decision, 2026-11-02).
      //
      // A restart that carries out a MANUAL ROLLBACK must not snapshot: ② of
      // `manualRollback` has just written the undo copy of the live state, and
      // what is on disk now is the copy the user picked — copying the profile
      // again only makes a duplicate of it and prunes the older, still useful
      // copies out of the list. The request carries the fact (`skipBackup`), so
      // this is not inferred from its reason text.
      //
      // ONLY THE COPY IS SKIPPED. The profile directory is still resolved and
      // handed on, so the watchdog is armed through exactly the same branch as a
      // restart that takes no snapshot because the operator turned
      // `backupOnRestart` off: it still brings a host back up after a restart
      // that never answered, and its report says there is no trusted restore
      // point of this attempt.
      const skipBackup = state.restart.skipBackup === true
      // HAS THIS REQUEST ALREADY PAID FOR ITS SNAPSHOT? (user report, 2026-10-30:
      // the copy finished, a conversation postponed the restart, and the retry
      // copied all 205 MB again.) Then it is reused as it is: same request, same
      // directory, same manifest. A request that asks for NO copy never looks at
      // that record: there is nothing to reuse.
      const paid = skipBackup ? null : reusableSnapshot()
      let cancelled = false
      let snapshot = null
      // WHICH WAY DID THIS RESTART GO? (2026-11-07, task t39)
      //
      // gen 537 on the real machine left nothing behind: no new backup directory,
      // and `last-restart-verdict.json` still holding gen 536 — so "did it skip,
      // copy, fail to copy, or get postponed" could only be GUESSED at, and three
      // different explanations stayed equally plausible. The trail below is written
      // into the record AS EACH BRANCH IS ENTERED, before anything can return
      // early, so even a restart that never reaches the end of this function says
      // which way it went and why.
      //
      // It adds fields; it decides nothing.
      const branchTrail = []
      const backupDirCount = () => {
        try {
          return fs.readdirSync(backupsDirFor(stateDir), { withFileTypes: true })
            .filter((entry) => entry.isDirectory() === true).length
        } catch {
          return 0
        }
      }
      const noteBranch = (branch, reason = null) => {
        const entry = {
          branch,
          reason: reason === null ? null : String(reason),
          generation: Number.isFinite(Number(state.generation)) ? Number(state.generation) : null,
          at: new Date().toISOString(),
        }
        branchTrail.push(entry)
        return entry
      }
      // ONE WRITE, ONE VERDICT (2026-11-07, task t40). The trail above is kept in
      // MEMORY until the attempt is decided; a branch that ENDS the attempt (nothing
      // is written after it) writes the record itself, so an attempt postponed before
      // the copy still leaves its name behind — but no branch ever writes the record
      // and then gets overwritten by a later write of the same file. That overwriting
      // is what produced `branch=changed-backed-up` next to `skipped=unchanged`.
      const writeBranchNow = (patch = {}) => {
        const last = branchTrail.length > 0 ? branchTrail[branchTrail.length - 1] : null
        try {
          recordRestartVerdict({
            branch: last === null ? null : last.branch,
            branchReason: last === null ? null : last.reason,
            branchGeneration: last === null ? null : last.generation,
            branchTrail: branchTrail.slice(-8),
            ...patch,
          })
        } catch (error) {
          log.warn('could not record the restart branch:', String(error))
        }
      }
      const backupsBefore = backupDirCount()
      if (skipBackup) noteBranch('backup-off-manual-rollback', 'a manual rollback takes no pre-restart backup')
      if (skipBackup) {
        const skipProfile = runtimeProfileDirFor(options)
        const skipProfileDir = typeof skipProfile.dir === 'string' ? skipProfile.dir : null
        snapshot = {
          backup: null,
          profileDir: skipProfileDir,
          profile: {
            dir: skipProfileDir,
            source: typeof skipProfile.source === 'string' ? skipProfile.source : 'unknown',
          },
          // NOT requested: the record must not say "asked for, did not happen".
          requested: false,
          // The deliberate skip, named, so nothing downstream mistakes it for a
          // failed copy.
          skipped: true,
          durationMs: 0,
          error: null,
        }
        log.warn('this restart takes no pre-restart backup: it carries out a manual rollback', {
          reason: state.restart && typeof state.restart.reason === 'string' ? state.restart.reason : null,
          profileDir: skipProfileDir,
        })
      } else if (paid !== null) {
        log.warn('reusing the snapshot this restart already took; not copying the profile again', {
          dir: paid.dir,
          bytes: paid.bytes,
        })
        snapshot = {
          backup: {
            ok: true,
            dir: paid.dir,
            bytes: paid.bytes,
            totalBytes: paid.total,
            fileCount: paid.files,
            reused: true,
          },
          profileDir: paid.profileDir,
          profile: { dir: paid.profileDir, source: 'reused' },
          requested: true,
          durationMs: 0,
          error: null,
          reused: true,
        }
      } else if (config.backupOnRestart === false) {
        noteBranch('backup-off', 'backupOnRestart is false')
        // NOTHING TO COMPARE AND NOTHING TO COPY (user decision, 2026-11-07).
        // The operator turned the pre-restart backup off: the overlay must draw
        // no comparing card and no backup card at all — it goes straight to
        // 「正在重启…」 with the stage title it already had.
        const offProfile = runtimeProfileDirFor(options)
        const offProfileDir = typeof offProfile.dir === 'string' ? offProfile.dir : null
        snapshot = {
          backup: null,
          profileDir: offProfileDir,
          profile: {
            dir: offProfileDir,
            source: typeof offProfile.source === 'string' ? offProfile.source : 'unknown',
          },
          requested: false,
          skipped: true,
          durationMs: 0,
          error: null,
        }
      } else {
        // COMPARE BEFORE COPYING (user decision, 2026-11-07): a restart that
        // finds the newest backup already holding exactly what the profile holds
        // must NOT write a duplicate — the copy would only push an older, still
        // useful one out of the list. The comparison is the first card the user
        // sees; it is never allowed to block or fail a restart.
        const compareProfile = runtimeProfileDirFor(options)
        const compareDir = typeof compareProfile.dir === 'string' ? compareProfile.dir : null
        const compareIncludePlugins = config.backupIncludePlugins !== false
        let comparison = { state: 'unusable', dir: null, reason: 'no-profile' }
        if (compareDir !== null) {
          // NO STAGE FOR THE COMPARISON (user decision, 2026-11-09): 比对瞬时完成
          // （读目录树指纹，毫秒级），它不单独占一个阶段——这里原本调
          // markRestartStage('comparing', …)，而 'comparing' 从来不在 RESTART_PHASES
          // 里，于是那次调用一直被 setRestartPhase 拒绝（返回 null、什么都不写），
          // 前端那张「正在比对…」卡片永远不可能出现。整条死链路已删除。
          noteBranch('comparing', compareIncludePlugins === true ? 'config+plugins' : 'config')
          try {
            comparison = findUnchangedBackup(compareDir, backupsDirFor(stateDir), {
              includePlugins: compareIncludePlugins,
              // THE BUDGET IS THE USER'S (2026-11-22): the comparison walks the
              // plugin SOURCE only (dependencies are left out), so a real profile
              // sits around a thousand files. The ceiling still exists for a
              // profile far bigger than that, and it is now a setting instead of
              // a constant.
              limits: { files: compareFilesLimitOf(config) },
            })
          } catch (error) {
            log.warn('the pre-restart comparison failed; the copy is taken as before:', String(error))
            comparison = { state: 'unusable', dir: null, reason: 'error' }
          }
        }
        // THE REASON TRAVELS (2026-11-07): "changed" must say WHICH half differed,
        // and for the plugin tree up to five concrete files with the kind of
        // difference. Without it the real machine's "identical copies but still
        // copied again" could only be guessed at.
        log.info('pre-restart comparison', {
          state: comparison.state,
          backupDir: comparison.dir,
          includePlugins: compareIncludePlugins,
          reason: comparison.reason ?? null,
          differences: Array.isArray(comparison.differences) ? comparison.differences : [],
        })
        if (comparison.state === 'unchanged') {
          noteBranch('unchanged', comparison.reason ?? 'the newest copy already holds this profile')
          // THE SAME CONFIGURATION IS ALREADY COPIED: the newest backup IS this
          // restart's rollback point. Nothing is written, and the conclusion
          // records `skipped: 'unchanged'` with the directory that was reused.
          snapshot = {
            backup: {
              ok: true,
              dir: comparison.dir,
              bytes: null,
              totalBytes: null,
              fileCount: null,
              reused: true,
            },
            profileDir: compareDir,
            profile: { dir: compareDir, source: 'reused-unchanged' },
            requested: true,
            skipped: 'unchanged',
            durationMs: 0,
            error: null,
          }
        } else {
        markRestartStage('snapshotting', {
          reason: comparison.state === 'unusable' ? 'compare unusable' : 'changed',
          // The copy keeps the scope the comparison just measured.
          includePlugins: compareIncludePlugins,
        })
        try {
          snapshot = await runSnapshot('changed')
        } finally {
          // The flag belongs to ONE snapshot; a stale `true` would cancel the
          // next restart before it began.
          const wasCancelled = snapshotCancelled()
          resetSnapshotCancel()
          // Two ways a copy can be called off: the flag this process set (the
          // cancel route) or the snapshot reporting it itself. Both mean the same
          // thing, and both must stop the restart.
          cancelled = wasCancelled || (snapshot !== null && typeof snapshot === 'object' && snapshot.cancelled === true)
        }
        // Remember it: if this restart is postponed now, the retry must not copy
        // the profile a second time.
        if (!cancelled) rememberSnapshot(snapshot)
        }
        // HOW THE COPY ENDED, NAMED (2026-11-07, task t39) — and the contradiction
        // that otherwise leaves no trace at all: the comparison said `changed`, and
        // the number of backup directories did not go up. On the real machine that
        // is exactly the gen 537 shape (a real difference, no new directory, no
        // record); it can now be read instead of guessed at.
        const copyOk = snapshot !== null && typeof snapshot === 'object'
          && snapshot.backup !== null && typeof snapshot.backup === 'object'
          && snapshot.backup.ok === true
        // ONLY THE BRANCH THAT COPIED (task t42): this block used to run for the
        // `unchanged` branch too, where `snapshot.backup.ok` is true because the copy
        // was REUSED — so it stamped `changed-backed-up` on top of `unchanged` and
        // produced the contradiction this task exists to remove.
        if (cancelled !== true && comparison.state !== 'unchanged') {
          noteBranch(
            copyOk ? 'changed-backed-up' : 'backup-failed',
            copyOk
              ? 'the comparison found a difference and the copy was written'
              : (snapshot && typeof snapshot.error === 'string' && snapshot.error !== ''
                ? snapshot.error
                : 'the copy did not produce a usable directory'),
          )
          const afterCopyCount = backupDirCount()
          // THE CONTRADICTION (task t39): `changed` AND no usable copy AND no new
          // directory. The count alone is NOT the signal — prune keeps the list at
          // its configured size, so a healthy copy can leave the count unchanged
          // (found while writing this: see the note in the task output). What is
          // always wrong is "changed" plus nothing to roll back to.
          if (copyOk !== true && afterCopyCount <= backupsBefore) {
            log.warn('the comparison said changed but no new backup directory appeared', {
              generation: state.generation,
              before: backupsBefore,
              after: afterCopyCount,
              branch: copyOk ? 'changed-backed-up' : 'backup-failed',
            })
            noteBranch('changed-without-new-backup', 'the comparison said changed but no usable copy was produced')
          }
        }
        // THE COMPARISON'S REASON, CARRIED WITH THE SNAPSHOT so the verdict below
        // (and the log above) can say why this copy was taken.
        if (snapshot !== null && typeof snapshot === 'object') {
          snapshot.compareReason = typeof comparison.reason === 'string' ? comparison.reason : null
          snapshot.compareDifferences = Array.isArray(comparison.differences) ? comparison.differences : []
          // THE NUMBERS THE CARD NEEDS (2026-11-22): 「无法比对」 used to be a
          // dead end — the user could not tell whether the profile was huge or
          // something was broken. The card now says how many files were walked
          // and what the ceiling is, so the message explains itself.
          snapshot.compareFiles = Number.isFinite(Number(comparison.files)) ? Number(comparison.files) : null
          snapshot.compareLimit = compareFilesLimitOf(config)
        }
      }
      if (cancelled) {
        // The user called it off while the files were being copied: the
        // half-written snapshot is already gone (createBackup removes it), the
        // host does not restart, and the request is WITHDRAWN — a restart the
        // user cancelled must not be retried five seconds later.
        log.warn('the restart was cancelled while the snapshot was being written')
        noteBranch('cancelled', 'the restart was cancelled while the snapshot was being written')
        writeBranchNow()
        dropRestartRequest({
          reason: 'the restart was cancelled while the snapshot was being written',
          by: 'snapshot-cancel',
        })
        return
      }
      // A COPY THAT IS DONE IS NOT A RESTART YET (user report, 2026-10-30): "the
      // backup finished, and then the card said 正在重启 for 25 s while nothing was
      // restarting". The gate is re-checked HERE, in the same tick, so a
      // conversation that started during the copy postpones the restart at once
      // instead of being discovered by the helper half a minute later.
      const afterCopy = gate()
      if (!afterCopy || afterCopy.allow !== true) {
        const why = afterCopy && typeof afterCopy.reason === 'string' && afterCopy.reason !== ''
          ? afterCopy.reason
          : 'conversation-active'
        log.info('restart deferred right after the snapshot: a conversation is active again', {
          reason: why,
          blockedBy: afterCopy ? afterCopy.blockedBy : null,
        })
        // THE BRANCH THAT USED TO LEAVE NOTHING BEHIND (task t39): a restart
        // postponed by the gate never reaches the verdict write at the end, so the
        // record kept saying the previous generation. It says `gate-deferred` now.
        noteBranch('gate-deferred', 'a conversation became active right after the snapshot: ' + why)
        // This branch ends the attempt, so nothing will write after it: the record
        // is written HERE, once, with the branch it belongs to (task t40).
        writeBranchNow()
        deferRestartStage('conversation-active after snapshot: ' + why, {
          blocked: afterCopy && Array.isArray(afterCopy.blockedBy) ? countBlockerTasks(afterCopy.blockedBy) : 0,
        })
        recordRestartRequestFate(RESTART_REQUEST_STATES.DEFERRED, {
          reason: 'a conversation became active right after the snapshot: ' + why,
          by: 'idle-gate-after-snapshot',
          extra: { snapshotReused: paid !== null },
        })
        setPhase(state, 'deferred')
        persist()
        startPolling()
        return
      }
      // THE INVARIANT (user report, 2026-10-29): 'snapshotting' exists ONLY while
      // files are being copied. The moment the copy returns — copied, cancelled
      // or thrown — the stage leaves it. Everything after this point (arming the
      // watchdog, the supervisor hand-off, the command) is "the restart is being
      // executed", and a deferral from here on goes back to 'waiting'.
      markRestartStage('restarting', {
        reason: skipBackup
          ? 'no snapshot for this restart (manual rollback)'
          : (snapshot && snapshot.skipped === 'unchanged'
            ? 'snapshot skipped: unchanged'
            : (snapshot && snapshot.skipped === true
              ? 'no snapshot: backup is off'
              : (snapshot && snapshot.backup && snapshot.backup.ok === true ? 'snapshot done' : 'snapshot failed'))),
      })
      // The snapshot is the rollback point of BOTH branches.
      const backup = snapshot && snapshot.backup ? snapshot.backup : null
      const profilePick = pickProfileDirForArm({ runtime: runtimeProfileDirFor(options), persisted: readProfileDirFact(state), snapshot: snapshot && snapshot.profileDir ? snapshot.profileDir : null, exists: (dir) => fs.existsSync(dir) }), profileDir = profilePick.dir

      // THE DURABLE RESTART RECORD. The instance that is being replaced
      // writes the "pending" half BEFORE it runs the restart command: the
      // snapshot it took (directory, local time, duration, which older
      // snapshots were pruned) and the generation. The instance that replaces
      // it rewrites the record as `ok` / `failed` after it has checked itself
      // (see `verifyRestartBoot`). If the new instance never comes up, the
      // record stays `pending` — which is exactly what has to be visible.
      // ONE clock for the whole attempt: the moment this restart STARTED is what
      // separates "a restore that belongs to this attempt" from an older one, so
      // it is read once here and reused at the promotion site below.
      const restartStartedAt = Date.now()
      // THE ONE WRITE OF THIS ATTEMPT (task t40): skipped / backupDir / snapshot /
      // compareReason / branch all come from THIS decision, in one call. t39 wrote
      // the branch first and this call wrote the rest, so the file could end up
      // saying `changed-backed-up` and `unchanged` at the same time.
      const lastBranch = branchTrail.length > 0 ? branchTrail[branchTrail.length - 1] : null
      recordRestartVerdict({
        branch: lastBranch === null ? null : lastBranch.branch,
        branchReason: lastBranch === null ? null : lastBranch.reason,
        branchGeneration: lastBranch === null ? null : lastBranch.generation,
        branchTrail: branchTrail.slice(-8),
        branchWarning: branchTrail.some((entry) => entry.branch === 'changed-without-new-backup')
          ? 'changed-but-no-new-backup-directory'
          : null,
        // DID THE MAIN FLOW RUN? The gen 537 diagnosis had to infer this from
        // `attempts: 0`; the record now says it outright (task t42).
        executionEntered: true,
        // This record was written by the instance that did the work; whatever
        // settles it later says 'boot-recovery' (task t44).
        settledBy: 'main-flow',
        result: RESTART_RESULTS.PENDING,
        mode: useCustomCommand ? 'command' : 'app',
        generation: state.generation,
        requestedAt: state.restart && Number.isFinite(state.restart.requestedAt)
          ? state.restart.requestedAt
          : null,
        startedAt: restartStartedAt,
        previousBootId: bootId,
        bootId: null,
        reason: state.restart && typeof state.restart.reason === 'string' ? state.restart.reason : null,
        snapshot: buildSnapshotRecord({
          requested: snapshot && snapshot.requested === true,
          backup,
          profileDir,
          durationMs: snapshot && Number.isFinite(snapshot.durationMs) ? snapshot.durationMs : null,
          // A DELIBERATE skip says so: without this the record fell back to the
          // generic "the snapshot was not taken", which reads like a copy that
          // failed. This one was not asked for, and the reason is a fact.
          error: snapshot && snapshot.error
            ? snapshot.error
            : (skipBackup
              ? 'no pre-restart backup on purpose: this restart carries out a manual rollback, and the undo copy that rollback wrote is its rollback point'
              : null),
        }),
        // THE COMPARISON'S OUTCOME (2026-11-07): a restart that found the
        // profile already copied says so, and names the copy it reuses — "why
        // was there no new backup?" has to be answerable from this file.
        skipped: snapshot && typeof snapshot.skipped === 'string' ? snapshot.skipped : null,
        backupDir: backup && typeof backup.dir === 'string' ? backup.dir : null,
        // WHY THIS COPY WAS TAKEN (2026-11-07): `config-differs` /
        // `plugin-tree-differs` / `no-same-scope-copy`, plus up to five concrete
        // files for the plugin half. "Why did it back up again?" is now readable
        // from this file instead of guessed.
        compareReason: snapshot && typeof snapshot.compareReason === 'string' ? snapshot.compareReason : null,
        compareDifferences: snapshot && Array.isArray(snapshot.compareDifferences) ? snapshot.compareDifferences : [],
        checks: [],
      })
      // The marker of an EARLIER decision must not confuse this restart's
      // watcher: it would stand down before it even looked at the new
      // instance. It is removed BEFORE the watcher is armed.
      try {
        fs.rmSync(path.join(stateDir, RESTART_OUTCOME_FILE), { force: true })
      } catch {}

      if (useCustomCommand) {
        // (0) THE C ROUTE. When the supervisor of this plugin started this
        // instance, the restart is asked of the SUPERVISOR (over its control
        // channel) — not of a command. The supervisor kills the host, starts
        // it again and puts the snapshot back if it does not come.
        const detected = detectSupervisor({ env: process.env, stateDir })
        if (detected.supervised) {
          if (backup && backup.ok === true) {
            writeRollbackRequest(stateDir, {
              backupDir: backup.dir,
              profileDir: profileDir ?? '',
              generation: state.generation,
              reason: 'plugin-restart',
            })
          }
          const asked = await requestSupervisorAction({ stateDir, action: 'restart' })
          if (asked && asked.ok === true) {
            // The supervisor writes the `issued` credential in its pre-check.
            // What the plugin records here is the REQUEST side: the instruction
            // was accepted and can never be sent a second time.
            markRestartIssued('the restart was handed to the supervisor of this plugin and accepted', {
              by: 'supervisor',
              extra: { issueKind: 'supervisor' },
            })
            // R5-02: protocol ack — the supervisor kills ONLY after this ack
            // (sent AFTER `result:'issued'` is on disk), or after its bounded
            // ack timeout if the ack cannot be delivered. Never before.
            try {
              const acked = await acknowledgeSupervisorRestart({ stateDir })
              if (!acked || acked.ok !== true) {
                log.warn(
                  'the supervisor restart acknowledgement was not confirmed; the supervisor uses its bounded timeout:',
                  acked ? acked.error : 'no answer',
                )
              }
            } catch (error) {
              log.warn('the supervisor restart acknowledgement failed; the supervisor uses its bounded timeout:', String(error))
            }
            log.warn('the restart was handed to the supervisor of this plugin')
            return { issued: true, kind: 'supervisor' }
          }
          if (asked && asked.staleSupervisor === true) {
            // R5-01/R5-03: the RUNNING supervisor is an OLD script. It has no
            // exit-intent support and cannot clear/ignore its pending restart,
            // so falling back to the killing command would let it spawn a
            // SECOND host (two hosts on one port). This path is TERMINAL: void
            // the credential, record the request as FAILED with the readable
            // remedy (restart the supervisor), and leave the host running.
            // No command fallback, no automatic retry, never `issued`.
            const message = typeof asked.error === 'string' && asked.error !== ''
              ? asked.error
              : 'the running supervisor is an outdated script; restart the supervisor and try again'
            try { voidExitIntent(stateDir, { reason: message, at: Date.now() }) } catch {}
            log.error('the restart was NOT performed: ' + message)
            finishRestartFailed(message, {
              by: 'supervisor',
              extra: {
                staleSupervisor: true,
                restartSupervisorRequired: true,
                supervisorScriptOutdated: true,
                issueKind: 'supervisor',
              },
            })
            return {
              issued: false,
              failed: true,
              staleSupervisor: true,
              restartSupervisorRequired: true,
              kind: 'supervisor',
              reason: message,
            }
          }
          // Only a CURRENT supervisor reaches here: it refused in its pre-check
          // and cleared its accepted-only restart flag (R5-01), so the command
          // fallback below is the ONLY restart mechanism — single instance.
          try { voidExitIntent(stateDir, { reason: 'the supervisor did not accept the restart request', at: Date.now() }) } catch {}
          log.error(
            'the supervisor did not accept the restart request; falling back to the restart command:',
            asked ? asked.error : 'unknown error',
          )
        }

        const command = buildCustomCommand({
          template: config.restartCommand,
          pid: process.pid,
          ppid: process.ppid,
          appExePath: env.appExePath || '',
        })
        log.warn('running custom restart command:', command)

        // (1) THE SAFETY NET. The restart command usually kills THIS process
        // (that is what restarting the host means), so the plugin cannot
        // confirm anything once the command runs. The watcher is started
        // BEFORE the command: it waits for the new instance outside the host
        // and puts the snapshot back when the new instance never comes.
        //
        // It is NOT armed when the supervisor of this plugin is in charge:
        // that one restores the snapshot itself, and two of them would write
        // the same files at the same time.
        if (detected.supervised !== true) {
          // THE V1 WATCHER IS AWAITED *AND* VERIFIED (2026-11-02). The result
          // used to be dropped on the floor, so the report said "armed" even
          // when the watcher never started. Now: launched + confirmed -> armed;
          // anything else -> "there is no automatic rollback" with the reason.
          const v1 = await armRollbackWatcher({ backup, profileDir })
          if (v1.ok !== true) {
            log.error('there is NO automatic rollback for this restart:', v1.error)
          }
        }
        try {
          // (2) THE COMMAND, with a real success judgement. The old code only
          // looked at "the spawn did not throw", so a command that does not
          // exist or that exits with an error was reported as a successful
          // restart.
          //
          // FROM HERE ON THE RESTART CANNOT BE CANCELLED, and the interface says
          // so: the host is on its way out.
          markRestartStage('restarting')
          // A command that takes a while must not keep claiming "restarting" once
          // a conversation is active again (the reason is remembered and the card
          // turns into "restart postponed").
          armRestartBusyWatch()
          // PHASE-2 (command mode): the credential is PREPARED now; the ISSUED
          // state is written by runCommandNow's onSpawn the instant spawn has
          // returned a real pid — before the command is awaited. A spawn that
          // throws / returns no pid never reaches onSpawn, stays prepared, and is
          // voided by the failure branch below.
          let commandIssued = false
          let spawnHookError = null
          const commandIntent = exitIntentTarget(EXIT_INTENT_KINDS.COMMAND)
          try {
            const prepared = prepareExitIntent(stateDir, commandIntent)
            if (prepared.ok !== true) {
              log.warn('the command exit intent could not be prepared:', prepared.error)
            }
          } catch (error) {
            log.warn('the command exit intent could not be prepared:', String(error))
          }
          const issueCommandCredential = (spawnedPid) => {
            if (commandIssued) return
            if (!state.restart) return
            const issued = issueExitIntent(stateDir, commandIntent)
            if (issued.ok !== true) {
              if (issued.error === 'already-issued') {
                commandIssued = true
                return
              }
              spawnHookError = issued.error || 'the exit intent could not be written'
              return
            }
            commandIssued = true
            markRestartIssued('the restart command was issued (spawn pid ' + (spawnedPid ?? 'unknown') + ')', {
              by: 'execute-restart',
              extra: { issueKind: 'command', commandPid: Number.isFinite(Number(spawnedPid)) ? Number(spawnedPid) : null },
            })
          }
          const commandCall = runCommandFn({
            command,
            timeoutMs: config.restartCommandTimeoutMs,
            onSpawn: (info) => {
              try {
                issueCommandCredential(info && info.pid)
              } catch (error) {
                spawnHookError = String(error && error.message ? error.message : error)
              }
            },
          })
          // A real runCommandNow calls onSpawn synchronously right after spawn
          // returned a pid. An INJECTED runner is a test/tool double: it may
          // ignore onSpawn entirely (e.g. a promise that never settles because
          // the real command would have killed this process). Handing the
          // command to that runner IS the dispatch, so the issue is recorded as
          // soon as the call returns without an onSpawn callback.
          if (commandIssued !== true && spawnHookError === null && typeof options.runCommand === 'function') {
            try {
              issueCommandCredential(null)
            } catch (error) {
              spawnHookError = String(error && error.message ? error.message : error)
            }
          }
          const outcome = await commandCall
          // A runner that reports success after the fact is also a dispatch.
          if (outcome && outcome.ok === true && commandIssued !== true && spawnHookError === null) {
            try {
              issueCommandCredential(outcome.pid ?? null)
            } catch (error) {
              spawnHookError = String(error && error.message ? error.message : error)
            }
          }
          if (outcome && typeof outcome.onSpawnError === 'string' && outcome.onSpawnError !== '') {
            spawnHookError = spawnHookError || outcome.onSpawnError
          }
          if (!outcome || outcome.ok !== true || spawnHookError !== null) {
            const reason = spawnHookError !== null
              ? 'the restart command was issued but its exit intent failed: ' + spawnHookError
              : ((outcome && outcome.error) || 'the restart command failed')
            log.error('the restart command failed; the pre-restart snapshot is restored:', reason)
            rollbackInProcess({ backup, profileDir, reason })
            writeRestartOutcome({ decided: true, ok: false, reason })
            recordRestartVerdict({
              result: RESTART_RESULTS.FAILED,
              verifiedAt: Date.now(),
              reason,
              checks: [{ name: 'command', ok: false, detail: reason }],
            })
            // PHASE-4 / terminal: void the credential and end the request as
            // failed. No second command is ever sent for this request.
            finishRestartFailed(reason, { by: 'command', extra: { commandIssued } })
            return
          }
          if (outcome.timedOut === true) {
            log.warn(
              `the restart command is still running after ${config.restartCommandTimeoutMs}ms; `
              + 'the new instance is confirmed by the rollback watcher',
              { command, timeoutMs: config.restartCommandTimeoutMs },
            )
          } else {
            log.warn('the restart command finished', { command, exitCode: outcome.exitCode ?? null })
          }

          // (3) THE HEALTH CONFIRMATION — only possible when this process
          // survived the command. The new instance publishes its own port and
          // its own boot id; the confirmation waits for THAT instance and not
          // for the one that is being replaced.
          const confirmed = await probeInstanceFn({
            accessFile: accessFilePath(stateDir),
            expectedBootId: bootId,
            healthPath: resolveHealthPath(config),
            timeoutMs: config.rollbackTimeoutMs,
          })
          // BOOT-6 (issue #12): the probe must have answered AS A DIFFERENT
          // PROCESS. The new instance's own boot id (from the probe result) is
          // recorded as `bootId`, with the old one as `previousBootId`, so the
          // write guard can prove the process changed. A probe that answered
          // without a different, non-empty boot id is not proof of a restart.
          const probedBootId = confirmed && typeof confirmed.bootId === 'string' && confirmed.bootId !== ''
            ? confirmed.bootId
            : null
          const probeIdentityProven = probedBootId !== null && probedBootId !== bootId
          if (confirmed && confirmed.ok === true && probeIdentityProven === true) {
            log.warn('the new instance answered its health route:', confirmed)
            // THE SNAPSHOT MAY BE CERTIFIED — by the HEALTH PROBE, which is what
            // this path actually proved (2026-11-01). The four startup checks do
            // not run here: this instance is the OLD one, which survived its own
            // restart command, so the proof it has is "the new instance answers".
            // The certifying source therefore says exactly that (`command-probe`)
            // instead of borrowing the name of a check that never ran.
            //
            // 但「新实例答了健康路由」并不等于「重启前那份配置能起来」（2026-11-01，本插件第二条同型路径）：
            //   - 探活可能是**旧实例**答的（端口/引导号没换、或新实例根本起在别的配置上）；
            //   - 配置可能在快照与这次探活之间被换过（还原、手改、别的写入者）。
            // 只要这两件事有任何一件发生，把重启前那份记成「探活成功时跑的就是这一份」，
            // 就是 12-04-33 那次事故的翻版（坏配置被认证，随后被「还原」覆盖回去）。
            // 所以这里和 app 模式那条（verifyRestartBoot -> decideBootCertification）用**同一条判据**：
            //   快照侧的指纹 == 此刻磁盘上这份配置的指纹，两侧都存在且相等才盖章。
            //   快照侧「没有记录值」不再自动等于「没证据」：meta 里没有就**现算一次**再比
            //   （`snapshotConfigFingerprint`，app 模式那条也用它，两条路径不许各写一套）。
            //   没指纹 ≠ 内容不对 —— 老备份只是当初没拍照，补拍一张再比，内容对不上才拒绝。
            // 判据本身在 lib/restart-verdict.js 里（decideProbeCertification），两处共用同一个比对函数，
            // 不许在这里另写一套——两条路径的口径一旦分叉，先坏的那条没人会发现。
            //
            // WHERE THE TWO SIDES COME FROM (为什么是这两个值，不是别的)：
            //   - 快照侧：`snapshotConfigFingerprint(backup.dir)` —— meta.json 里**当初记下**的指纹优先；
            //     没有（老备份，那份 meta 比这个字段还老）就**现算**：读副本自己的 `config/` 算一张。
            //     没指纹 ≠ 内容不对：当初没拍照，不等于内容可疑；文件还在就能补拍一张再比。
            //     不给它补，等于「升级一次就把用户手里那份能回退的备份全收走」——这是本插件最不该做的事。
            //     代价：早先刻意只读 meta，是为了防「事后被改过的副本自证」；现算让这层防护弱了一点
            //     （要同时把副本和现役配置改成同一份内容才能骗过，而那时「这份内容能起来」本来就是真的）。
            //     取舍写在这里的唯一出处：`snapshotConfigFingerprint` 的注释。
            //   - 现役侧：`profileConfigFingerprint(profileDir)`，读的是**这次运行所用的 profile 根目录**里的
            //     cordis.patch.yml / package.json / pnpm-lock.yaml。这个 `profileDir` 来自本函数的
            //     `snapshot.profileDir`，而它和 app 模式用的 `runtime.profileDir.dir`（getter 同样调用
            //     resolveProfileDirDetailed()）是**同一个解析器**的结果，所以两侧指的是同一个目录、同一个布局
            //     （profile 根目录，不是副本里的 config/ 子目录）。
            //   - 时机：command 模式下这段跑在**旧宿主进程**里（见上面 5746 附近那段注释），此刻磁盘上的配置
            //     就是新实例启动时读的那一份；之后若有人又写了配置，指纹就会不一致——那正是要拒绝的时候。
            // 拿不到任何一侧的可靠指纹时**一律拒绝**：宁可没有可回退的那一份，也不许盖错章。
            if (backup && typeof backup.dir === 'string' && backup.dir !== '') {
              const side = snapshotConfigFingerprint(backup.dir)
              if (side.source === FINGERPRINT_SOURCES.UNAVAILABLE) {
                // 「现算失败」不是「内容不一致」：副本目录没了、config/ 读不出文件，说明这份副本
                // **读都读不出来**，不是「内容对不上」。两句话让读日志的人去查完全不同的东西，
                // 所以这里单独报，绝不复用 mismatch 的措辞。
                log.warn('the snapshot of this restart stays UNPROVEN: ' + side.reason, {
                  dir: backup.dir,
                  mode: 'command',
                  certifiedBy: CERTIFIED_BY.NONE,
                  fingerprintState: FINGERPRINT_STATE_UNREADABLE,
                  fingerprintSource: side.source,
                  computeError: side.computeError,
                  // Said out loud: the probe DID answer, and that is not enough.
                  probeAnswered: true,
                })
              } else {
                const currentFingerprint = profileConfigFingerprint(profileDir)
                const decision = decideProbeCertification({ snapshotFingerprint: side.fingerprint, currentFingerprint })
                // 日志必须能分辨这一侧的指纹是「当初记的」还是「现在算的」，见 `fingerprintSourceNote`。
                const sourceNote = fingerprintSourceNote(side.source)
                if (decision.certified !== true) {
                  // NOTHING is promoted and the meta is NOT touched — including in
                  // the computed case: the value computed for THIS comparison is not
                  // stored back into the copy's meta. Same wording as the app-mode
                  // refusal (`... stays UNPROVEN: <reason>`), so an operator reading
                  // the log cannot tell the two paths apart by accident — and the two
                  // short fingerprints say WHICH differ.
                  log.warn('the snapshot of this restart stays UNPROVEN: ' + decision.reason + sourceNote, {
                    dir: backup.dir,
                    mode: 'command',
                    certifiedBy: decision.certifiedBy,
                    fingerprintState: decision.fingerprintState,
                    fingerprintSource: side.source,
                    snapshotFingerprint: shortFingerprint(decision.snapshotFingerprint),
                    currentFingerprint: shortFingerprint(decision.currentFingerprint),
                    // Said out loud: the probe DID answer, and that is not enough.
                    probeAnswered: true,
                  })
                } else {
                  const intervention = detectBootIntervention(stateDir, { sinceMs: restartStartedAt })
                  const promoted = markKnownGood(backup.dir, {
                    // THE FACTS, NOT A VERDICT (user decision, 2026-11-02): what was
                    // really observed on that boot — it came up, it was running
                    // exactly the content this copy holds, and the observation was
                    // the health probe (the four startup checks do NOT run on this
                    // path, so they are not named). The copy's own record then
                    // answers "was this ever booted, and on what" without ever
                    // claiming the plugins inside are good.
                    observedBy: BOOT_OBSERVATIONS.HEALTH_PROBE,
                    hostStarted: true,
                    // `fingerprintsEqual` IS the criterion, taken from the decision
                    // itself so a refusal can never be written as a match.
                    contentMatched: decision.fingerprintsEqual === true,
                    // No check ran on this path, so nobody looked at plugin load
                    // failures: `null` ("not recorded"), never an empty list that
                    // would read as "there were none".
                    loadFailures: null,
                    // The content that was PROVEN is the fingerprint that was compared —
                    // recorded in the meta, or computed from the copy when the meta had
                    // none. Either way THIS is the value the comparison accepted.
                    contentFingerprint: decision.snapshotFingerprint,
                    contentScope: contentScopeOf(backup.dir),
                    intervention: intervention.intervention,
                  })
                  log.info('the snapshot of this restart is recorded as booted: the health probe answered and this boot runs exactly the snapshot content' + sourceNote, {
                    dir: backup.dir,
                    mode: 'command',
                    promoted: promoted.promoted,
                    certifiedBy: decision.certifiedBy,
                    certificationEvidence: decision.certificationEvidence,
                    fingerprintState: decision.fingerprintState,
                    fingerprintSource: side.source,
                    snapshotFingerprint: shortFingerprint(decision.snapshotFingerprint),
                    currentFingerprint: shortFingerprint(decision.currentFingerprint),
                    intervention: intervention.intervention,
                    interventionReason: intervention.reason,
                    // Recorded, not part of the decision — same as the app-mode path.
                    interventionUsedAsEvidence: false,
                  })
                }
              }
            } else {
              // The probe answered but this restart took no snapshot: there is
              // nothing to certify, and inventing one would be the old mistake.
              log.warn('the new instance answered, but this restart took no snapshot, so no copy got a matching-content record')
            }
            writeRestartOutcome({ decided: true, ok: true, reason: 'the new instance answered' })
            recordRestartVerdict({
              result: RESTART_RESULTS.OK,
              verifiedAt: Date.now(),
              reason: 'the new instance answered',
              // BOOT-6: the verdict names the NEW instance as bootId and the old
              // one as previousBootId — the two differ, so processChanged is a
              // proven fact rather than a comparison of a string with itself.
              bootId: probedBootId,
              previousBootId: bootId,
              checks: [{ name: 'command', ok: true, detail: 'the new instance answered its health route' }],
            }, { skipIfFinalized: true })
            return { issued: true, kind: 'command', verdict: 'ok' }
          }
          // The old process is still alive after its issued command: the probe
          // timed out, or it answered without proving a different process.
          const reason = confirmed && confirmed.ok === true && probeIdentityProven !== true
            ? 'the new instance did not prove it is a different process'
            : ((confirmed && confirmed.reason) || 'the new instance never answered')
          log.error('the new instance did not come up; the pre-restart snapshot is restored:', reason)
          rollbackInProcess({ backup, profileDir, reason })
          writeRestartOutcome({ decided: true, ok: false, reason })
          recordRestartVerdict({
            result: RESTART_RESULTS.FAILED,
            verifiedAt: Date.now(),
            reason,
            checks: [{ name: 'command', ok: false, detail: reason }],
          })
          // Old process survived: void the exit intent, end the request as
          // failed, never send a second command.
          finishRestartFailed(reason, { by: 'command-probe', extra: { issuedKind: 'command', oldProcessSurvived: true } })
          return { issued: true, kind: 'command', verdict: 'failed', reason }
        } catch (error) {
          // The command has already run: a retry would restart the host a
          // SECOND time. The snapshot is restored and the reason is reported.
          const reason = 'the hosted restart failed: ' + String(error)
          log.error(reason)
          rollbackInProcess({ backup, profileDir, reason })
          writeRestartOutcome({ decided: true, ok: false, reason })
          recordRestartVerdict({
            result: RESTART_RESULTS.FAILED,
            verifiedAt: Date.now(),
            reason,
            checks: [{ name: 'command', ok: false, detail: reason }],
          })
          finishRestartFailed(reason, { by: 'command', extra: { commandThrew: true } })
        }
      } else {
        const aborts = Number(state.restart.gateAborts) || 0
        const url = aborts > 20 ? null : restartGateUrl()
        if (aborts > 20) {
          log.error('falling back to an UNGATED restart after repeated idle-gate aborts', { gateAborts: aborts })
        } else if (url === null) {
          log.warn('the web server port is unknown; scheduling an UNGATED restart (the helper cannot re-check the idle gate)')
        }
        // The snapshot was already taken above (the shared entry).
        const healthUrl = restartHealthUrl()
        const gateScriptPath = url === null ? null : path.join(stateDir, 'restart-' + state.generation + '.cmd')
        // The watcher does NOT need the port of the old instance (it reads the
        // port of the NEW one from the instance record), so it is armed as
        // soon as there is a snapshot and a profile directory.
        //
        // The watcher does NOT need the port of the old instance (it reads the
        // port of the NEW one from the instance record), so it is armed as
        // soon as there is a snapshot and a profile directory.
        const watchScriptPath = backup && backup.ok === true && profileDir !== null
          ? path.join(stateDir, 'restart-' + state.generation + '-watch.ps1')
          : null
        const watchScript = watchScriptPath === null
          ? null
          : buildWatchScript({
            // The fallback URL of the OLD instance. The watcher uses the port
            // of the NEW instance (from the instance record) — the desktop
            // app listens on a random port, so the old one is worthless.
            healthUrl,
            healthPath: resolveHealthPath(config),
            portFile: accessFilePath(stateDir),
            expectedBootId: bootId,
            outcomeFile: path.join(stateDir, RESTART_OUTCOME_FILE),
            backupDir: backup.dir,
            profileDir,
            reportPath: path.join(stateDir, ROLLBACK_REPORT_NAME),
            lockFile: path.join(stateDir, ROLLBACK_LOCK_NAME),
            timeoutMs: config.rollbackTimeoutMs,
            rollbackTimeoutMs: config.rollbackCopyTimeoutMs,
            // Only a crash log written after this point belongs to this restart.
            since: new Date().toISOString(),
            // The watcher removes the helper scripts when it ends.
            selfCleanPaths: [watchScriptPath, gateScriptPath].filter(Boolean),
          })
        const shimPath = config.restartWindow === 'background'
          ? path.join(stateDir, 'restart-' + state.generation + '-window.vbs')
          : null
        // PHASE-2 (desktop helper): the helper writes `issued` itself in the last
        // instant before taskkill (t2). The plugin only prepares the credential
        // now — a prepared/void credential NEVER excuses a crash. The helper
        // also removes it when the idle gate denies the kill or taskkill fails.
        const helperIntent = exitIntentTarget(EXIT_INTENT_KINDS.DESKTOP_HELPER, undefined, { gated: url !== null })
        try {
          const prepared = prepareExitIntent(stateDir, helperIntent)
          if (prepared.ok !== true) {
            log.warn('the desktop-helper exit intent could not be prepared:', prepared.error)
          }
        } catch (error) {
          log.warn('the desktop-helper exit intent could not be prepared:', String(error))
        }
        const result = scheduleDetachedFn({
          appExePath: env.appExePath,
          relaunchDelaySeconds: config.relaunchDelaySeconds,
          gateUrl: url,
          scriptPath: gateScriptPath,
          watchScriptPath,
          watchScript,
          cookieClearCommand: buildCookieClearCommand(),
          restartWindow: config.restartWindow,
          shimPath,
          exitIntent: helperIntent,
        })
        log.warn('scheduled detached restart:', result)
        // A BACKGROUND RESTART IS INVISIBLE BY DESIGN, SO IT STILL LEAVES A
        // TRACE (user decision, 2026-11-09): which launcher really ran, whether
        // the shim had to be replaced by the PowerShell fallback, and what
        // happened to the shim. It goes into the report file the interface reads.
        if (config.restartWindow === 'background') {
          recordLaunchOutcome(result)
        }
        if (!result || result.ok !== true) {
          // PHASE-4: the helper was never scheduled -> the prepared credential is
          // void, and KEEP-1/KEEP-3 retry exactly as before (rollbackRestart).
          try { voidExitIntent(stateDir, { reason: (result && result.error) || 'detached restart refused', at: Date.now() }) } catch {}
          deferRestartStage((result && result.error) || 'detached restart refused')
          rollbackRestart((result && result.error) || 'detached restart refused')
        } else {
          // The helper is scheduled. PHASE-2/PHASE-5: the REQUEST is now issued —
          // for this requestKey no second schedule / executeRestart is allowed
          // (hot reload, recovery throw, new boot all read this). The exit-intent
          // credential stays `prepared` until the helper writes `issued` right
          // before taskkill (or the gate recovery below voids it).
          markRestartIssued('the detached restart helper was scheduled', {
            by: 'execute-restart',
            extra: { issueKind: 'desktop-helper', gated: url !== null, helperScriptPath: (result && result.scriptPath) || gateScriptPath || null },
          })
          markRestartStage('restarting')
          // THE 25-SECOND LIE (user report, 2026-10-30): the helper waits for its
          // own idle re-check, so this is exactly the window in which a
          // conversation can start. Watch it every 350 ms.
          armRestartBusyWatch()
          armGateRecoveryTimer()
          return { issued: true, kind: 'desktop-helper', gated: url !== null }
        }
      }
    } catch (error) {
      const issuedKey = state.restart ? requestKeyOfRestart(state.restart) : null
      if (issuedKey !== null && restartTransaction.issuedKey === issuedKey) {
        // Already handed to the OS/scheduler: a retry would send a second
        // restart. Terminal failed, no resend.
        finishRestartFailed('the restart failed after it was issued: ' + String(error), {
          by: 'execute-restart',
          extra: { threwAfterIssued: true },
        })
      } else {
        rollbackRestart(String(error))
      }
    }
  }

  /**
   * The queued request from its own record, or null when nothing is queued.
   *
   * `restartRequestInfo()` already answers "is a restart queued" for the
   * interface; this is the same answer, used by the poller itself, so the timer
   * and the page can never disagree about whether a request is pending.
   */
  const queuedRestartRecord = () => {
    try {
      // THE RECORD FILE IS THE TRUTH (user decision, 2026-11-02, t26).
      //
      // The in-memory intent and the queued record come apart - that is the exact
      // state the user's machine sat in for twelve minutes: the record said
      // `pending`, the intent was gone. Asking `restartRequestInfo()` first cannot
      // see that, because it answers `pending: true` only while the intent exists;
      // the poller therefore adopted nothing and killed itself. So read the FILE,
      // and treat the two live fates (queued / deferred) as still-pending.
      const record = readRestartRequestRecord(stateDirOf())
      if (record === null || typeof record !== 'object') return null
      const fate = typeof record.result === 'string' ? record.result : ''
      if (fate !== RESTART_REQUEST_STATES.QUEUED && fate !== RESTART_REQUEST_STATES.DEFERRED) return null
      return record
    } catch {
      return null
    }
  }

  /**
   * Rebuild the in-memory restart intent from the queued record.
   *
   * `restartDecision` needs `state.restart` to decide anything at all (it answers
   * `no-restart-pending` otherwise), so a queued request whose intent went away
   * could never be executed. Adopting it restores the ONLY thing the gate reads:
   * when it was asked for. It is logged once, because an adopted request is a
   * repair, and repairs should be visible.
   */
  const adoptQueuedRestart = (info) => {
    const requestedAt = Number.isFinite(info && info.requestedAt) ? info.requestedAt : Date.now()
    // THE ADOPTED CYCLE MUST NAME SOMEBODY (2026-12-13, t21 - review R3).
    //
    // This record used to carry neither requesters nor bySessionId, and the two
    // sides of the boot disagreed about what that means: the OLD reading treated
    // "no list" as "a crash" and woke everybody, the NEW one reads it as "a cycle
    // with an empty list" and wakes NOBODY - so a restart adopted from the
    // hand-over record could leave every conversation asleep.
    //
    // The record that produced the adoption KNOWS who asked: the hand-over is
    // written by that session. Writing it back as bySessionId is the legal,
    // long-standing shape of a cycle that names one session, so the boot reads
    // it exactly like any other single-requester cycle.
    const adoptedBy = typeof (info && info.sessionId) === 'string' && info.sessionId.trim() !== ''
      ? info.sessionId.trim()
      : null
    state.restart = {
      requestedAt,
      attempt: 0,
      notBefore: 0,
      adopted: true,
      ...(adoptedBy === null ? {} : { bySessionId: adoptedBy }),
    }
    persist()
    log.warn(
      `the restart was still queued but its in-memory record was gone; it was adopted (asked for ${new Date(requestedAt).toISOString()}) so the idle gate can decide again`,
      { requestedAt },
    )
  }

  /**
   * RE-ARM THE POLLER WHEN THE PLUGIN ITSELF IS RELOADED (2026-12-08).
   *
   * THE INCIDENT THIS FIXES: a restart was queued at 12:01, the plugin made one
   * attempt at 12:08 (snapshot taken, then postponed because a conversation
   * became active), and the host hot-reloaded this plugin a few minutes later.
   * The NEW instance never started the poller, so the queued request sat for
   * thirteen minutes with `attempts` frozen at 1 and NOTHING evaluating the
   * idle gate: the interface showed a queued restart, the process had no timer
   * left to carry it out.
   *
   * WHY THE BOOT PATH DID NOT CATCH IT: `settlePendingRestartOnBoot` runs from
   * the boot recovery pass, which only happens for a NEW PROCESS. A reload is a
   * new PLUGIN INSTANCE in the same process, and its `tick` never started.
   *
   * The request is taken from the RECORD when the in-memory intent is gone for
   * the same reason the poller uses the record: the two come apart, and the
   * record is the truth (see `queuedRestartRecord`).
   *
   * @returns {{ armed: boolean, why: string }}
   */
  /**
   * IS THE BOOT RECOVERY OF THIS NEW PROCESS STILL THE OWNER OF THE PERSISTED REQUEST?
   * (t59, A — the gen 1272 field reading.)
   *
   * A new process inherits the checkpoint of the old one, including a
   * `state.restart` that the old instance already began to carry out. The BOOT
   * RECOVERY PASS owns that request now: it settles it at its end (keep → start
   * polling; drop → nothing is left). Until it has reported — `runtime.recovery`
   * is set by apply() when the pass ends, or when the recovery is switched off —
   * the idle gate must not run: the field showed the poller disarm and pause the
   * very team the recovery was bringing back, 11 s after bootStartedAt.
   */
  const bootRecoveryPending = () => {
    if (runtime.isNewBoot !== true) return false
    // The pass has reported (ran:true) or the recovery is switched off (ran:false).
    if (runtime.recovery !== null && runtime.recovery !== undefined) return false
    // Only a pass that was really SCHEDULED (apply() armed runtime.recoverTimer)
    // owns the inherited request; a runtime built without the boot pass has none.
    return runtime.recoverTimer !== undefined && runtime.recoverTimer !== null
  }

  /**
   * The boot recovery pass of THIS new process is running right now (t59, A;
   * widened in t61 to its very first moment).
   *
   * t59 read only `state.phase === 'recovering'`, which recoverAfterRestart
   * sets AFTER bootRecoveryPlan. Before that setPhase the pass has already
   * begun (the adoption and the plan are running) and the phase is still the
   * persisted one — a tick landing in that window was not held back. So the
   * pass raises `runtime.recoveryInFlight` at its entry, and the gate is shut
   * from that instant until the pass has returned/settled.
   */
  const recoveryPassRunning = () => runtime.isNewBoot === true
    && runtime.recovery == null
    && (runtime.recoveryInFlight === true || state.phase === 'recovering')

  const rearmPendingRestart = () => {
    if (disposed) return { armed: false, why: 'disposed' }
    // A NEW PROCESS: the boot recovery settles the persisted request (its keep
    // branch starts this very poller; its drop branch leaves nothing to poll).
    if (bootRecoveryPending()) return { armed: false, why: 'boot-recovery-takes-over' }
    if (state.restart) {
      startPolling()
      return { armed: true, why: 'request-pending' }
    }
    const queued = queuedRestartRecord()
    if (queued === null) return { armed: false, why: 'no-request' }
    adoptQueuedRestart(queued)
    startPolling()
    return { armed: true, why: 'adopted-from-record' }
  }

  /**
   * THE HAND-OVER (2026-12-08).
   *
   * THE INCIDENT: on 2026-12-08 a hot reload replaced this plugin WHILE the
   * apply tool was still working. The old instance kept going for a moment,
   * wrote half of its record and then threw - and the instance that was still
   * alive never heard anything about the restart the old one had decided on.
   * The queue stood still for thirteen minutes, and the model was told "the
   * restart did not go through, call it again".
   *
   * THE RULE: an instance that is BEING REPLACED must not queue a restart on
   * itself. It writes a HAND-OVER RECORD on the disk instead, and the
   * instance that is still alive takes it over at its next check point.
   *
   * THE THREE PARTS:
   *   1. `selfWasReplaced` - the host says this very plugin runs a different
   *      instance now (the loader's uid changed) or this instance is already
   *      torn down.
   *   2. `handOverRestartToLiveInstance` - the dying instance writes the
   *      record and waits (three seconds at most) for it to be taken over.
   *   3. `consumeApplyEscalation` - the living instance queues the restart
   *      with its OWN capability and its OWN queue, and deletes the record.
   */
  const escalationPath = () => applyEscalationPath(stateDirOf())

  /**
   * HOW OLD IS THIS HAND-OVER RECORD?
   *
   * @param {object|null} record the record
   * @returns {number|null} the age in milliseconds, or `null` when the record
   *   does not say when it was written
   */
  const escalationAgeOf = (record) => {
    const at = record !== null && typeof record === 'object' && Number.isFinite(record.at)
      ? Number(record.at)
      : null
    if (at === null) return null
    // A CLOCK THAT WENT BACKWARDS IS NOT A RECORD FROM THE FUTURE: the age is
    // zero, and the record is judged by the age gate like any other.
    return Math.max(0, Date.now() - at)
  }

  /**
   * THE KEY OF A HAND-OVER RECORD: the instance that wrote it and the moment
   * it was written. Two records with the same key are the same hand-over.
   *
   * @param {object|null} record the record
   * @returns {string}
   */
  const escalationKeyOf = (record) => {
    const writer = record !== null && typeof record === 'object' && typeof record.writer === 'string'
      ? record.writer
      : ''
    const at = record !== null && typeof record === 'object' && Number.isFinite(record.at)
      ? Number(record.at)
      : 0
    return `${writer}@${at}`
  }

  /**
   * HAS THIS HAND-OVER ALREADY BEEN CARRIED OUT?
   *
   * Two answers count: the record is gone, or the record says which instance
   * took it over (the marker is written before the record is deleted, so a
   * record that could not be deleted still says that it is done).
   *
   * @returns {{ gone: boolean, takenOver: boolean, record: object|null }}
   */
  const escalationStatus = () => {
    try {
      if (!fs.existsSync(escalationPath())) return { gone: true, takenOver: false, record: null }
      const record = readApplyEscalationRecord(stateDirOf())
      // A RECORD THAT CANNOT BE READ IS NOT A RECORD THAT IS GONE: the file is
      // still there, and nobody has carried it out.
      if (record === null) return { gone: false, takenOver: false, record: null }
      const takenOver = typeof record.takenOverBy === 'string' && record.takenOverBy !== ''
      return { gone: false, takenOver, record }
    } catch {
      return { gone: false, takenOver: false, record: null }
    }
  }

  /**
   * THE HAND-OVERS THIS INSTANCE HAS ALREADY CARRIED OUT (2026-12-08, review
   * F2b).
   *
   * The marker on the disk is the durable half; this set is the half that
   * survives a disk that cannot be written at all. Without one of the two, the
   * one-second watcher would take the same hand-over over again and again:
   * every round would queue another restart, overwrite the moment the restart
   * was asked for, and push the restart further away for ever.
   */
  const takenOverEscalations = new Set()

  /**
   * DID THE HOT RELOAD REPLACE THIS VERY INSTANCE?
   *
   * @returns {boolean}
   */
  const selfWasReplaced = () => {
    // A TORN-DOWN INSTANCE IS A GONE INSTANCE: it must not queue a restart on
    // itself either - there is nobody left to carry it out.
    if (disposed) return true
    try {
      const after = readLoaderSnapshot(serviceOf(ctx, 'loader'))
      if (after.size === 0) return false
      const replaced = replacedPlugins(loadSnapshot, after)
      return replaced.includes(SELF_PACKAGE_NAME)
    } catch (error) {
      log.warn('could not tell whether this instance was replaced:', String(error))
      return false
    }
  }

  /**
   * THE UID OF THIS INSTANCE (2026-12-13, restart cycle, step 4).
   *
   * The host gives every plugin instance a new uid, so the uid says WHICH
   * INSTANCE is running. It is the second half of the two generations: the
   * boot id says which process, the uid says which instance of this plugin.
   *
   * IT IS THE UID OF THE INSTANCE THAT IS WRITING - the one this instance was
   * loaded with - and not the one the loader holds right now: a reload that
   * replaces this very plugin hands the record to an instance that is gone,
   * and the record has to say so.
   *
   * @returns {number|null}
   */
  const pluginUid = () => {
    try {
      return pluginUidOf(loadSnapshot, SELF_PACKAGE_NAME)
    } catch (error) {
      log.warn('could not read the uid of this instance:', String(error))
      return null
    }
  }

  /**
   * WAIT FOR THE HAND-OVER TO BE TAKEN OVER (three seconds at most).
   *
   * @param {number} timeoutMs
   * @returns {Promise<boolean>} true when the record is gone (or says that it
   *   was taken over)
   */
  const waitForEscalationConsumed = async (timeoutMs) => {
    const limit = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 0
    const deadline = Date.now() + limit
    while (Date.now() < deadline) {
      const status = escalationStatus()
      if (status.gone || status.takenOver) return true
      await recoveryDelay(ESCALATION_POLL_MS)
    }
    const status = escalationStatus()
    return status.gone || status.takenOver
  }

  /**
   * THE DYING INSTANCE: leave the restart to the instance that is still alive.
   *
   * @param {{ reason?: string, exec?: any }} [input]
   * @returns {Promise<{ consumed: boolean, reason: string, sessionId: string, path: string }|null>}
   *   `null` when this instance is NOT the one that was replaced - the caller
   *   then does the normal thing.
   */
  const handOverRestartToLiveInstance = async ({ reason = '', exec = null, needsProcess = null } = {}) => {
    if (!selfWasReplaced()) return null
    try {
      // THE OWNER OF THE REQUEST IS THE ROOT CONVERSATION (2026-12-13): the
      // instance that takes the request over registers the root, never a
      // delegated child (the host would refuse that one for ever).
      const sessionId = rootSessionIdOf(exec && exec.agent, sessionIdentityOf) || ''
      const record = buildApplyEscalationRecord({
        reason: typeof reason === 'string' ? reason : '',
        sessionId,
        at: Date.now(),
        writer: instanceId,
        // THE LEDGER GOES WITH THE REQUEST (2026-12-13, restart cycle, step 3):
        // the instance that takes the request over writes the needs into the
        // cycle it opens, so the process' debt is not lost on the way.
        extra: Array.isArray(needsProcess) && needsProcess.length > 0 ? { needsProcess } : {},
      })
      const written = writeApplyEscalationRecord(stateDirOf(), record, escalationIo)
      if (written.ok !== true) {
        // THE HAND-OVER COULD NOT BE WRITTEN: the request would be lost, so
        // this instance queues it itself after all. It is not the best answer,
        // but it is an answer - and it is logged, because it is a repair.
        log.warn('the hand-over record could not be written; this instance queues the restart itself:', written.error)
        return null
      }
      log.warn(
        'this instance was replaced by the hot reload: the restart is handed over to the instance that is still running',
        { reason: record.reason, sessionId, path: written.path },
      )
      const consumed = await waitForEscalationConsumed(escalationWaitMs)
      return { consumed, reason: record.reason ?? '', sessionId, path: written.path }
    } catch (error) {
      // NEVER THROW OUT OF HERE: the caller is the apply router, and a throw
      // there is the answer "the restart did not get in".
      log.warn('the hand-over could not be prepared:', String(error))
      return null
    }
  }

  /**
   * THE CONVERSATIONS THAT ARE RUNNING RIGHT NOW WILL BE INTERRUPTED BY THE
   * RESTART (2026-12-08, review F4).
   *
   * THE NORMAL RESTART PATH RECORDS THEM (see the restart handler): a
   * bystander is written down as interrupted, so `continuum_status` can say
   * which conversations the restart cut off. The hand-over path queues the
   * very same restart - so it has to record them too, or the history of a
   * hand-over restart is a lie: the sessions it interrupted were never
   * written down anywhere.
   *
   * ONE IMPLEMENTATION FOR BOTH PATHS: the behaviour cannot drift apart, and
   * a test can pin one thing instead of two.
   *
   * @param {string} sessionId the conversation that asked for the restart (it
   *   keeps the resume path; the others are only recorded)
   * @param {number} [now] the moment of the record
   * @returns {number} how many bystanders were recorded
   */
  const markBystanderConversations = (sessionId, now = Date.now()) => {
    let marked = 0
    try {
      const live = typeof busyAgents === 'function' ? busyAgents() : []
      for (const blocker of Array.isArray(live) ? live : []) {
        const otherId = blocker && typeof blocker.sessionId === 'string' ? blocker.sessionId : null
        if (otherId === null || otherId === sessionId) continue
        // A DELEGATED CHILD IS NOT A CONVERSATION (2026-12-13): it has no inbox
        // to continue and `sessionController.resolveAgent` refuses
        // subagent-owned sessions. The kind the blocker carries comes from the
        // ONE rule (`isRootAgent`, the session header the host writes down), so
        // a child is skipped here for the same reason it is named a child in
        // the report.
        if (blocker.kind !== 'session') continue
        const otherEntry = sessionEntry(state, otherId)
        if (otherEntry && otherEntry.handoff != null) continue
        recordInterruptedByRestart(state, {
          sessionId: otherId,
          reason: RESTART_BYSTANDER_REASON,
          goalId: otherEntry && otherEntry.goal ? otherEntry.goal.goalId : undefined,
          now,
        })
        marked += 1
      }
    } catch (error) {
      log.warn('could not mark the other running conversations for recovery:', String(error))
    }
    if (marked > 0) {
      log.info(
        `${marked} other running conversation(s) were recorded as interrupted by this restart; they are NOT resumed (only the requester continues)`,
        { marked },
      )
    }
    return marked
  }

  /**
   * THE LIVING INSTANCE: take the hand-over over and queue the restart.
   *
   * @returns {{ consumed: boolean, reason?: string, sessionId?: string }|null}
   *   what happened, or `null` when there was nothing to take over.
   */
  const consumeApplyEscalation = () => {
    if (disposed) return null
    const status = escalationStatus()
    if (status.gone || status.record === null) return null
    const record = status.record
    // NEVER YOUR OWN HAND-OVER: the instance that wrote it is gone.
    if (typeof record.writer === 'string' && record.writer === instanceId) return null
    const reason = typeof record.reason === 'string' && record.reason !== ''
      ? record.reason
      : 'the change needs a restart'
    const sessionId = typeof record.sessionId === 'string' && record.sessionId !== '' ? record.sessionId : ''
    // ALREADY CARRIED OUT (2026-12-08, review F2b): the record is still on
    // the disk (it could not be deleted), and the restart it asks for is
    // already queued. Taking it over a second time would queue another
    // restart and push the moment it was asked for further away - for ever.
    const key = escalationKeyOf(record)
    if (status.takenOver || takenOverEscalations.has(key)) {
      const cleared = clearApplyEscalationRecord(stateDirOf(), escalationIo)
      log.warn('the hand-over was already carried out; the record is only cleaned up', {
        takenOverBy: typeof record.takenOverBy === 'string' ? record.takenOverBy : 'this instance',
        removed: cleared.removed,
      })
      return { consumed: false, alreadyTakenOver: true, reason, sessionId }
    }
    // TOO OLD (2026-12-08, review F2a): a record that is more than ten
    // minutes old is a LEFTOVER, not a request. The change it was about has
    // long since been applied, and queueing a restart for it now would
    // restart the host for nothing.
    const age = escalationAgeOf(record)
    if (age === null || age > ESCALATION_MAX_AGE_MS) {
      const cleared = clearApplyEscalationRecord(stateDirOf(), escalationIo)
      log.warn('the hand-over is too old to be carried out; it is dropped', {
        ageMs: age,
        removed: cleared.removed,
      })
      return { consumed: false, expired: true, reason, sessionId }
    }
    // THIS HOST'S OWN ANSWER: a host that cannot be restarted must not be
    // told that a restart is queued - the question is asked through the SAME
    // function the apply router uses, so the two cannot disagree.
    const capability = describeRestartCapability({ config, env })
    if (capability.canRestart !== true) {
      log.warn('the hand-over cannot be carried out on this host; the record stays where it is:', capability.reason)
      return { consumed: false, reason: capability.reason, sessionId }
    }
    // THE REQUEST IS QUEUED BY THE INSTANCE THAT IS STILL ALIVE - through the
    // same checkpoint the restart path uses, so the request JOINS the cycle
    // that is already pending instead of starting a second one.
    //
    // THE JOIN IS TRIED FIRST, AND THE CYCLE IS OPENED ONLY WHEN THERE IS
    // NOTHING TO JOIN (2026-12-13, restart cycle, step 3): a join does not
    // move the identity of the cycle it joins - its generation, the moment it
    // was asked for and its first requester stay where they are.
    const now = Date.now()
    const needs = Array.isArray(record.needsProcess) ? record.needsProcess : null
    const request = {
      reason,
      bySessionId: sessionId === '' ? null : sessionId,
      resume: true,
      parkGoals: true,
      now,
      needsProcess: needs,
      reportedBy: sessionId === '' ? null : sessionId,
    }
    const joined = requestRestart(state, { ...request, mode: 'join', resolveSession: sessionIdentityOf })
    if (joined === null) requestRestart(state, { ...request, mode: 'start', resolveSession: sessionIdentityOf })
    // A GOAL-DRIVEN SESSION WOULD KEEP THE RESTART WAITING FOR EVER (bug,
    // 2026-11-13): the requester is disarmed exactly the way the tool does
    // it, so the queue can move on.
    if (sessionId !== '') {
      try {
        const disarmed = disarmQueuedRestartGoals([sessionId], { reason: 'restart-queued' })
        if (disarmed && Array.isArray(disarmed.disarmed) && disarmed.disarmed.length > 0) {
          log.info(`the goal(s) of session ${sessionId} were disarmed while the handed-over restart waits`)
        }
      } catch (error) {
        log.warn('the goals of the requester could not be disarmed:', String(error))
      }
    }
    // THE CONVERSATIONS THAT ARE RUNNING RIGHT NOW ARE INTERRUPTED BY THIS
    // RESTART, so they are recorded as interrupted - the very thing the
    // normal restart path does (review F4).
    markBystanderConversations(sessionId, now)
    markRestartStage('waiting')
    persist()
    recordRestartRequestFate(RESTART_REQUEST_STATES.QUEUED, {
      reason,
      by: 'apply-escalation',
      extra: { sessionId: sessionId === '' ? null : sessionId },
    })
    startPolling()
    // THE MARKER IS WRITTEN BEFORE THE RECORD IS DELETED (review F2b): if the
    // deletion fails, the marker is what tells the next round that this
    // hand-over is done. The in-memory half covers a disk that cannot be
    // written at all.
    takenOverEscalations.add(key)
    const marked = writeApplyEscalationRecord(stateDirOf(), {
      ...record,
      takenOverBy: instanceId,
      takenOverAt: now,
    }, escalationIo)
    const cleared = clearApplyEscalationRecord(stateDirOf(), escalationIo)
    if (cleared.ok !== true || cleared.removed !== true) {
      log.warn('the hand-over was carried out, but its record could not be deleted; it will not be carried out twice', {
        error: cleared.error,
        markerWritten: marked.ok === true,
      })
    }
    log.warn('the hand-over was taken over: the running instance queued the restart again', {
      reason,
      sessionId,
      removed: cleared.removed,
    })
    return { consumed: true, reason, sessionId }
  }

  /**
   * DID THE HOST REALLY RESTART? THREE ANSWERS, NOT TWO (2026-12-08, review
   * R1 and N1).
   *
   *   - 'restarted' - the checkpoint knows a boot of ANOTHER process (its
   *     bootPid is there and it is not this process's pid). A hand-over
   *     record of that boot is a leftover: the restart happened, and the
   *     change the record was about is live now.
   *   - 'reloaded'  - the checkpoint knows THIS process (its bootPid is this
   *     process's pid). The plugin was hot-reloaded, and a hand-over written a
   *     moment ago is the one of the instance that was just replaced - it has
   *     to be carried out.
   *   - 'unknown'   - the checkpoint does not say whose boot it was (it was
   *     never written, or it cannot be read). NOTHING IS KNOWN, and "nothing
   *     is known" must never be read as "the host restarted": a fresh
   *     hand-over would be thrown away, and that is exactly the accident of
   *     2026-12-08 (the queue stood still for thirteen minutes).
   *
   * THERE IS NO SECOND WITNESS, AND THAT IS HONEST (2026-12-08, review N1).
   * The instance record (`access.json`) LOOKS like one - it carries a pid -
   * but it is written by every instance, so by the time this instance reads
   * it, it already says "this process". A witness that can only ever say one
   * thing is not a witness: it would turn 'unknown' into 'reloaded' and the
   * name would lie. So the checkpoint's own bootPid is the ONLY fact here,
   * and without it the answer stays 'unknown'.
   *
   * @returns {'restarted'|'reloaded'|'unknown'}
   */
  const hostRestartState = () => {
    if (previousBootPid === null) return 'unknown'
    return previousBootPid === process.pid ? 'reloaded' : 'restarted'
  }

  /**
   * THE LEFTOVER OF AN EARLIER BOOT (2026-12-08, review F2a and R1).
   *
   * A hand-over record that is still on the disk when this instance starts is
   * a leftover, and it must not queue a restart:
   *
   *   - THE HOST REALLY RESTARTED: the restart the record was about has
   *     happened - it IS the restart of the host - and the change it was
   *     about is live now.
   *   - THE RECORD IS TOO OLD: the change it was about has long since been
   *     applied, or the machine has been restarted since.
   *
   * A FRESH record of a plugin RELOAD is not a leftover: that is the record
   * the instance that was just replaced has written, and the instance that is
   * still alive has to carry it out. AND SO IS A FRESH RECORD WHOSE HISTORY
   * IS NOT KNOWN (review R1): "we do not know" is not "the host restarted".
   *
   * @returns {{ dropped: boolean, ageMs: number|null, reason: string }}
   */
  const cleanupStaleEscalation = () => {
    const status = escalationStatus()
    if (status.gone || status.record === null) {
      return { dropped: false, ageMs: null, reason: 'no-record' }
    }
    const age = escalationAgeOf(status.record)
    const tooOld = age === null || age > ESCALATION_MAX_AGE_MS
    const restartState = hostRestartState()
    if (!tooOld && restartState !== 'restarted') {
      return {
        dropped: false,
        ageMs: age,
        reason: restartState === 'reloaded' ? 'a-live-hand-over' : 'unknown-keep',
      }
    }
    const cleared = clearApplyEscalationRecord(stateDirOf(), escalationIo)
    log.warn('the leftover hand-over is dropped', {
      ageMs: age,
      restartState,
      removed: cleared.removed,
    })
    return {
      dropped: true,
      ageMs: age,
      reason: restartState === 'restarted' ? 'the-host-restarted' : 'too-old',
    }
  }

  // THE HAND-OVER WATCHER (2026-12-08).
  //
  // The instance that is still alive has to NOTICE the hand-over, and it
  // cannot wait for the restart gate to run: the gate only runs while a
  // restart is pending, and the hand-over is usually the reason why none is
  // pending yet. So the record is looked for on its own timer - one cheap
  // file check per second - and the gate's own tick does the same thing.
  //
  // THIS WATCHER OWNS ITS TIMER, LIKE EVERY TIMER IN THIS PLUGIN (C-HOST-1):
  // timers are no longer the host's business — the plugin creates its own
  // unref'ed global interval and releases it with the plugin (`markDisposed`
  // calls `stopEscalationWatch`), so it does not outlive a hot reload and the
  // host's timer service key (`timer` on 0.3 vs `std:timer` on alpha.2) does
  // not matter here. Every other timer goes through `lib/plugin-timer.js`.
  let escalationTimer = null
  const stopEscalationWatch = () => {
    if (escalationTimer === null) return
    try {
      clearInterval(escalationTimer)
    } catch {}
    escalationTimer = null
  }
  const startEscalationWatch = () => {
    if (escalationTimer !== null) return
    escalationTimer = setInterval(() => {
      try {
        consumeApplyEscalation()
      } catch (error) {
        log.warn('the hand-over could not be checked:', String(error))
      }
    }, ESCALATION_WATCH_MS)
    // THE HOST MUST BE ABLE TO GO: a timer that is not referenced does not
    // keep the process alive.
    if (escalationTimer && typeof escalationTimer.unref === 'function') escalationTimer.unref()
  }
  startEscalationWatch()

  // THE LEFTOVER IS DROPPED BEFORE THE WATCHER STARTS (2026-12-08, review
  // F2a): a record of an earlier boot must not be carried out by this
  // instance, or the host would restart for a change that is long since
  // applied.
  try {
    cleanupStaleEscalation()
  } catch (error) {
    log.warn('the leftover hand-over could not be cleaned up:', String(error))
  }

  /**
   * THE DISARM LIST IS NOT ONLY THE RUNNING SESSIONS (bug, 2026-12-03).
   *
   * A goal-driven session is IDLE between two rounds — and that is exactly
   * when its round driver starts the next one. `busyAgents()` only reports a
   * running turn or an unclaimed queue, so the goal session was never in the
   * list: the disarm was never even attempted, the next round started, the
   * quiet window was reset, and the restart waited for hours. `goalBusySessions`
   * exists for exactly this case (it reads the live goal and keeps only an
   * armed goal with rounds left); it was only wired to the power-off path.
   */
  const mergeDisarmList = (busy) => {
    const list = Array.isArray(busy) ? [...busy] : []
    const seen = new Set()
    for (const entry of list) {
      if (entry && entry.sessionId != null) seen.add(String(entry.sessionId))
    }
    for (const entry of goalBusySessions()) {
      const sessionId = entry && entry.sessionId != null ? String(entry.sessionId) : ''
      if (sessionId === '' || seen.has(sessionId)) continue
      seen.add(sessionId)
      list.push({ sessionId, reason: 'goal-active' })
    }
    return list
  }

  /**
   * A RESTART THAT WAITS FOR AN ARMED GOAL WITHOUT TAKING IT AWAY IS A SILENT
   * DEADLOCK (bug, 2026-12-03). Say it once a minute instead of leaving the
   * user with "nothing happens".
   */
  let lastUndisarmedWarnAt = 0
  const warnAboutUndisarmedGoals = (outcome, now) => {
    if (!state.restart) return
    const waitedMs = Number.isFinite(state.restart.requestedAt) ? now - state.restart.requestedAt : 0
    if (waitedMs < 60000) return
    if (outcome && Array.isArray(outcome.disarmed) && outcome.disarmed.length > 0) return
    if (now - lastUndisarmedWarnAt < 60000) return
    const armed = goalBusySessions().map((entry) => entry.sessionId)
    if (armed.length === 0) return
    lastUndisarmedWarnAt = now
    log.warn(
      `the restart has been waiting ${Math.round(waitedMs / 1000)}s and ${armed.length} goal-driven session(s) still hold an armed goal; no disarm has happened (${outcome && outcome.skipped ? outcome.skipped : 'no-disarm-recorded'})`,
      { sessions: armed },
    )
  }

  /** One decision tick while a restart is pending. */
  const tick = () => {
    if (disposed) return
    // THE SECOND LINE OF DEFENCE (t59, A): while the boot recovery pass of THIS
    // new process is RUNNING (state.phase === 'recovering', from the first step of
    // recoverAfterRestart until it has settled the inherited request at its end),
    // the idle gate does not run — no disarm, no team pause, no adoption of the
    // old record. Without this the poller disarmed/re-paused the very team the
    // recovery was bringing back (gen 1272, 11 s after bootStartedAt).
    if (recoveryPassRunning()) return { disarmed: [], reported: [], skipped: 'boot-recovery-running' }
    // ISSUE #12: the poll tick asks the SAME one-shot question as executeRestart.
    // A request that was already issued (or has ended) must not be gated,
    // disarmed, re-adopted or executed again — the tick simply stands down.
    if (state.restart) {
      const send = restartSendDecision(state.restart)
      if (send.blocked === true) {
        return { disarmed: [], reported: [], skipped: send.why }
      }
    }
    // THE HAND-OVER (2026-12-08): the record an instance left behind when the
    // hot reload replaced it is taken over HERE - the tick is the check point
    // of the running instance.
    consumeApplyEscalation()
    if (!state.restart) {
      // THE QUEUE OUTLIVES THE IN-MEMORY INTENT (bug, 2026-11-02).
      //
      // This branch used to stop the poller and return whenever `state.restart`
      // was gone - but the queued request lives in its own record
      // (`last-restart-request.json`), and `pending` there can be true while the
      // intent is empty. Once that happened the timer was DEAD: no gate
      // evaluation, no log, nothing. That is the "silent failure" the user hit -
      // the restart stayed queued for twelve minutes with `restartGate.at` frozen
      // at the moment the intent went away.
      //
      // The fix is the contract: while a request is pending there is ALWAYS a
      // timer, and the gate keeps deciding. When only the record is left, the
      // intent is rebuilt from it so the gate has something to decide about.
      const queued = queuedRestartRecord()
      if (queued === null) {
        // A HAND-OVER IS STILL WAITING (2026-12-08): the timer stays alive, or
        // the record would never be taken over and the restart would be lost.
        if (fs.existsSync(escalationPath())) return
        stopPolling()
        return
      }
      adoptQueuedRestart(queued)
    }
    // A DISARM OF A CYCLE THAT IS GONE COMES BACK (2026-12-14, t38).
    //
    // A queued request can be superseded (a later request opens a new cycle) or
    // withdrawn; either way the goals the OLD cycle took away must be given back,
    // or the conversation stands still for ever. This asks once per tick and is
    // keyed by the record's own cycle, so it covers withdraw, supersede and a
    // join that merged into a new generation — one road, not three.
    const currentGeneration = Number.isFinite(state.restart?.generation) ? state.restart.generation : null
    const staleDisarms = [...queuedGoalDisarms.entries()].filter(([, entry]) => (
      entry && entry.cycle != null && currentGeneration !== null && entry.cycle !== currentGeneration
    ))
    if (staleDisarms.length > 0) {
      const rearmed = rearmQueuedRestartGoals({ reason: 'the restart cycle that took the goal is gone' })
      if (rearmed.resumed.length > 0) log.info('gave back the goals of an earlier restart cycle', { resumed: rearmed.resumed.map((item) => String(item.sessionId)) })
    }
    const now = Date.now()
    // THE CONFIRMATION WINDOW (2026-12-15, t44): between the second failed
    // scheduling attempt and the withdrawal, the request is kept and NOTHING is
    // scheduled again — a late helper may already be on its way, and a second
    // dispatch would restart the host twice.
    {
      const confirmUntil = Number(state.restart && state.restart.scheduleConfirmUntil)
      if (Number.isFinite(confirmUntil) && confirmUntil > 0) {
        if (now < confirmUntil) {
          return { disarmed: [], reported: [], skipped: 'schedule-confirm-window' }
        }
        state.restart.scheduleConfirmUntil = 0
        dropRestartRequest({
          reason: 'the restart could not be scheduled twice: ' + String(state.restart.scheduleFailureReason || 'the scheduling command timed out'),
          by: 'rollback',
          extra: { failedAttempts: state.restart.failedAttempts, confirmWindowPassed: true },
        })
        return { disarmed: [], reported: [], skipped: 'schedule-confirm-window-expired' }
      }
    }
    const busy = busyAgents()
    // A goal-driven session blocks the restart forever: park its goal BEFORE the
    // gate decides that it is blocked, so the next poll sees an idle session.
    // WHAT THE DISARM DID — OR WHY IT DID NOT (bug, 2026-11-13).
    //
    // The outcome is returned with the tick, so a caller can see that the goals
    // were LEFT ALONE (the requesters were still running) instead of guessing.
    // 有目标的会话要等「所有没有目标的会话都停止」之后才缴械（用户口径，
    // 2026-12-03）。提前缴械会让这些会话在重启还没开始时就被停掉，看起来
    // 像「被搞坏了」；等无目标会话都停了再缴械，只拿走续跑权限，不打断
    // 正在跑的那一轮。
    // THE DEADLOCK THIS REMOVED (2026-12-14, t38 — the real machine, one hour
    // of a queued restart that never moved).
    //
    // The list used to be "the running sessions WITHOUT a goal" **whenever there
    // were any** — and there always are some (a subagent, an ordinary turn). So
    // the sessions that actually BLOCKED the restart (running, with an armed
    // goal) were never disarmed, they kept running, and the restart waited for a
    // quiet that could never come. The field screenshot: the requester idle, one
    // other conversation running with a goal, the request one hour old.
    //
    // THE LIST IS NOW THE BLOCKERS, full stop. "A session without a goal is
    // running" is not a reason to spare the ones that have one — it never was.
    const disarmList = mergeDisarmList(busy)
    let disarmOutcome = { disarmed: [], reported: [] }
    if (disarmList.length > 0) {
      try {
        disarmOutcome = disarmBlockingGoals(disarmList)
      } catch (error) {
        log.warn('could not disarm the goals of the blocking sessions:', String(error))
      }
      warnAboutUndisarmedGoals(disarmOutcome, now)
    }
    // THE TEAMS THAT HOLD THE RESTART UP (2026-12-14, t40): the same chain, the
    // same gate. Nothing is paused while a requester is still running - that is
    // the state `disarmBlockingGoals` just reported.
    if (disarmOutcome && disarmOutcome.skipped !== 'requesters-still-running' && disarmList.length > 0) {
      const blockingIds = disarmList.map((entry) => String(entry && entry.sessionId != null ? entry.sessionId : '')).filter(Boolean)
      // WRITTEN BEFORE IT IS ATTEMPTED (t41, answer B): if the process dies in the
      // same instant, the disk already says which teams this cycle went after.
      for (const team of readTeamsUnderAny(blockingIds)) {
        // THE CAPTAIN IS WRITTEN ON THE VERY FIRST STAMP (t51, M4): the pausing
        // record is often the only one left (the host never confirms), and
        // without the captain nobody can tell whose goal our pause flipped.
        const captain = captainOfTeamUnderAny(team)
        const snapshot = captain !== null ? goalSnapshotFor(captain) : null
        stampPausedTeam(stateFile, team, { generation: Number.isFinite(state.restart?.generation) ? state.restart.generation : null, status: PAUSE_STATES.PAUSING, ...(captain !== null ? { sessionId: captain } : {}), ...(snapshot !== null ? { goalSnapshot: snapshot } : {}) })
      }
      const pauseDirs = allWorkspaceDirs()
      pendingPauseWork = pauseBlockingTeams({
        dirs: pauseDirs,
        blockingSessionIds: blockingIds,
        generation: Number.isFinite(state.restart?.generation) ? state.restart.generation : null,
        pausedForCycle: pausedTeamsForCycle,
        request: hostPost,
        fetchImpl: typeof fetch === 'function' ? fetch : null,
      }).then(({ paused, failed }) => {
        pendingPauseWork = null
        // WHICHEVER WORKSPACE HELD A TEAM IS NOW A KNOWN ONE (t45).
        rememberWorkspacesWithTeams(pauseDirs)
        // THE RECORD IS WHAT MAKES THE RECOVERY WORK (t40): pausing refreshes the
        // team record, so the time rule alone would say "not interrupted".
        for (const item of paused) {
          // THE SNAPSHOT IS RE-TAKEN AFTER THE PAUSE LANDED (t53, M8): the host
          // usually flips the captain's goal to paused within the same second; if
          // it already did, the snapshot records paused at its new revision. If
          // not, the snapshot from the PAUSING stamp stays (active at R, which
          // allows the one transition to R+1).
          const fresh = goalSnapshotFor(item.sessionId)
          stampPausedTeam(stateFile, item.teamId, { generation: item.generation, at: item.pausedAt, status: PAUSE_STATES.PAUSED, sessionId: item.sessionId, ...(fresh !== null ? { goalSnapshot: fresh } : {}) })
          log.info('paused the team that was holding the restart up', { teamId: item.teamId })
        }
        for (const item of failed) {
          // A FAILED PAUSE IS NOT AN INTERRUPTION (t41): the team was never
          // stopped, so the boot must not resume it as if it had been.
          stampPausedTeam(stateFile, item.teamId, { generation: item.generation, at: item.failedAt, status: PAUSE_STATES.FAILED, reason: item.reason, detail: item.detail })
          log.warn(`could not pause team ${item.teamId}: ${item.reason} (${item.detail})`)
        }
        if (paused.length > 0 || failed.length > 0) persistSafely(runtime)
      }).catch((error) => {
        // A PAUSE NEVER HOLDS THE RESTART UP (t40).
        log.warn('pausing the blocking teams failed:', describeError(error))
      })
    }
    const decision = restartDecision(state, {
      anyAgentRunning: busy.length > 0,
      busyAgents: busy,
      externalBlockers: externalBlockersNow(now),
      lastActivityAt: quietSince(),
      settleMs: effectiveSettleMs(),
      now,
      // NO softMs / hardMs: the gate has no deadlines any more (2026-11-02).
      policy: config.deferPolicy,
      forceRestartWhenBusy: config.forceRestartWhenBusy,
    })
    if (decision.log) log.info(decision.log)
    // THE GATE, WRITTEN DOWN (diagnostics only, 2026-11-02).
    //
    // Until now the only trace of a decision was the rate-limited log line
    // below, so "I asked for a restart and nothing happened" could not be
    // answered after the fact — it had to be guessed (and a wrong guess cost
    // two rounds). This record is persisted with the state and exposed by
    // health / continuum_status, together with WHO was resetting the quiet
    // window at that moment.
    //
    // It RECORDS the decision. It does not take part in it.
    try {
      const requestedAt = state.restart && Number.isFinite(state.restart.requestedAt)
        ? state.restart.requestedAt
        : now
      const record = {
        at: now,
        // `allow` means "the gate let the restart through" — the decision says
        // `restart` OR `force-restart`. Every other outcome — wait / warn /
        // long-wait / give-up — is a wait, because the restart has not happened.
        //
        // `force-restart` used to be recorded as `wait`, which is simply false and
        // made the one file people read to find out why a restart did or did not
        // happen say the opposite of what was going on: the force path DOES restart
        // over the running conversations, so the gate allowed it. An operator
        // looking at `{action: "wait", reason: "force-restart-while-busy"}` had to
        // notice that the reason and the action contradicted each other.
        action: decision.action === 'restart' || decision.action === 'force-restart' ? 'allow' : 'wait',
        reason: typeof decision.reason === 'string' ? decision.reason : 'unknown',
        blockedBy: busy.map((entry) => ({
          sessionId: entry && entry.sessionId !== undefined && entry.sessionId !== null
            ? String(entry.sessionId)
            : null,
          reason: entry && typeof entry.reason === 'string' ? entry.reason : 'busy',
        })),
        externalBlockers: externalBlockersNow(now).map((entry) => ({
          kind: entry.kind,
          reason: entry.reason,
          packageName: entry.packageName,
          cooldown: entry.cooldown === true,
        })),
        quietForMs: Math.max(0, now - quietSince()),
        settleMs: effectiveSettleMs(),
        // How long the request has been waiting (from its own requestedAt).
        queueMs: Math.max(0, now - requestedAt),
        attempts: state.restart && Number.isFinite(state.restart.attempt) ? state.restart.attempt : 0,
        ...quietResetInfo(),
      }
      lastGateRecord = record
      writeGateRecordFile(record)
    } catch (error) {
      log.warn('could not record the restart gate:', String(error))
    }
    // The diagnostic line of the pending restart: what the gate decided and
    // why. It is rate limited (once a minute) so the 3s poll does not flood
    // the log, and it is the first thing to look at when "the restart never
    // happens" is reported.
    // NOTHING ABOUT A QUEUED RESTART STAYS UNMENTIONED (user decision, 2026-11-02:
    // "this is a silent failure - last time I could not even find out why").
    //
    // The line below is rate limited for the whole plugin; this one is about the
    // REQUEST. Once it has been queued longer than RESTART_QUEUE_SILENCE_MS, the
    // tick says - at most once a minute per request - what the gate decided, who
    // still holds the restart, and what keeps resetting the quiet window. That is
    // the sentence whose absence made the last incident uninvestigable.
    try {
      const queuedInfo = restartRequestInfo()
      if (queuedInfo && queuedInfo.pending === true) {
        const queuedAt = Number.isFinite(queuedInfo.requestedAt) ? queuedInfo.requestedAt : now
        const queuedFor = Math.max(0, now - queuedAt)
        const lastAt = queueDiagLog.requestedAt === queuedAt ? queueDiagLog.at : 0
        if (queuedFor >= RESTART_QUEUE_SILENCE_MS && now - lastAt >= RESTART_QUEUE_DIAG_INTERVAL_MS) {
          queueDiagLog = { at: now, requestedAt: queuedAt }
          const names = busy.map((entry) => (entry && (entry.label || entry.name || entry.sessionId)) || '?')
          log.warn(
            `the restart has been queued for ${describeWait(queuedFor)}: gate=${decision.reason || decision.action}`
              + `, blockedBy=[${names.join(', ') || 'nothing'}]`
              + `, quietForMs=${Math.max(0, now - quietSince())} of settleMs=${effectiveSettleMs()}`
              + `, quietResetBy=${quietReset.by}`
              + (busy.length === 0 ? ' - nobody is working; the quiet window has simply not filled yet' : ''),
            {
              queuedForMs: queuedFor,
              gateAction: decision.action,
              gateReason: decision.reason,
              blockedBy: busy.map((entry) => ({
                sessionId: entry && entry.sessionId !== undefined && entry.sessionId !== null ? String(entry.sessionId) : null,
                reason: entry && typeof entry.reason === 'string' ? entry.reason : 'busy',
                label: entry && typeof entry.label === 'string' ? entry.label : null,
              })),
              quietForMs: Math.max(0, now - quietSince()),
              settleMs: effectiveSettleMs(),
              quietResetBy: quietReset.by,
              quietResetAt: quietReset.at,
            },
          )
        }
      }
    } catch (error) {
      log.warn('could not describe the queued restart:', String(error))
    }
    if (now - lastDecisionLogAt >= LONG_WAIT_LOG_INTERVAL_MS) {
      lastDecisionLogAt = now
      log.info(
        `restart gate: action=${decision.action} reason=${decision.reason} busyCount=${busy.length} quietForMs=${Math.max(0, now - quietSince())} effectiveSettleMs=${effectiveSettleMs()}`,
        {
          action: decision.action,
          reason: decision.reason,
          busyCount: busy.length,
          quietForMs: Math.max(0, now - quietSince()),
          effectiveSettleMs: effectiveSettleMs(),
        },
      )
    }
    switch (decision.action) {
      case 'wait':
        return disarmOutcome
      case 'long-wait': {
        // A conversation still holds the restart. The request is KEPT — the user
        // asked for a restart, it must never be dropped silently — and the wait
        // is VISIBLE from the first second: a clear log line (rate limited, so
        // the 3s poll does not flood the log) and the `longWait` block of the
        // state payload. There is no deadline and nothing ever expires.
        const requestedAt = Number.isFinite(state.restart.requestedAt) ? state.restart.requestedAt : now
        const waitedMs = Math.max(0, now - requestedAt)
        const lastAt = longWaitLog.requestedAt === requestedAt ? longWaitLog.at : 0
        if (now - lastAt >= LONG_WAIT_LOG_INTERVAL_MS) {
          longWaitLog = { at: now, requestedAt }
          log.warn(
            `the restart has been waiting for ${describeWait(waitedMs)}; ${describeBlockers(decision.blockedBy)} still holds it — cancel the restart or wait for that work to finish`,
            {
              waitedMs,
              blockedBy: decision.blockedBy,
              reason: decision.reason,
            },
          )
        }
        return disarmOutcome
      }
      case 'restart':
      case 'force-restart': {
        // AN ATTEMPT THAT THROWS MUST NOT TAKE THE POLLER WITH IT (task t42, 4.1):
        // executeRestart stops the poller on entry, and a rejection used to leave
        // it stopped forever — no retry, no log, nothing (gen 537's shape).
        void executeRestart().catch((error) => {
          log.warn('the restart attempt failed before it could restart; polling continues:', String(error))
          startPolling()
        })
        return
      }
      case 'give-up': {
        log.warn('giving up on the pending restart:', decision.reason)
        // The gate only says this when the operator opted in
        // (`forceRestartWhenBusy`) and the forced attempt was already spent —
        // so the reason is part of the record, with who ended it.
        dropRestartRequest({
          reason: 'the idle gate gave up: ' + String(decision.reason || 'give-up'),
          by: 'idle-gate',
          extra: { forceRestartWhenBusy: config.forceRestartWhenBusy === true },
        })
        return
      }
      default:
        return
    }
  }

  /**
   * Persist one or more user choices into the profile row of this plugin.
   *
   * The official `configEditor` service is the primary path: the choice goes
   * into the profile row of this plugin, so the settings page and the one-time
   * prompts read and write the same key (one source of truth). When the service
   * is unavailable the choice degrades to a file in the plugin's state
   * directory and a warning is logged, so the choice is never silently lost.
   *
   * @param {{ backupOnRestart?: boolean, backupIncludePlugins?: boolean, showSleepButton?: boolean, sleepCountdownSeconds?: number, restartGraceMs?: number }} changes
   * @returns {Promise<{ applied: 'config'|'fallback-file' }>}
   */
  const persistConfigChoice = async (changes) => {
    // The profile row and the degraded fallback file use different key names for
    // the backup scope: the row carries the plugin's own key
    // (`backupIncludePlugins`), the file the short one (`includePlugins`).
    const wanted = {}
    const fallback = {}
    if (typeof changes.backupIncludePlugins === 'boolean') {
      wanted.backupIncludePlugins = changes.backupIncludePlugins
      fallback.includePlugins = changes.backupIncludePlugins
    }
    if (typeof changes.backupOnRestart === 'boolean') {
      wanted.backupOnRestart = changes.backupOnRestart
      fallback.backupOnRestart = changes.backupOnRestart
    }
    if (typeof changes.showSleepButton === 'boolean') {
      wanted.showSleepButton = changes.showSleepButton
      fallback.showSleepButton = changes.showSleepButton
    }
    // THE AWAY GATE (2026-11-24). The settings page shows this switch and
    // posts it to `/choice` — but this function had no branch for it: the
    // choice was accepted by the route and then dropped on the floor here, so
    // the switch could never be saved. The same bug the plugin-files watchdog
    // had.
    if (typeof changes.gateOnSleep === 'boolean') {
      wanted.gateOnSleep = changes.gateOnSleep
      fallback.gateOnSleep = changes.gateOnSleep
    }
    if (typeof changes.sleepCountdownSeconds === 'number') {
      wanted.sleepCountdownSeconds = changes.sleepCountdownSeconds
      fallback.sleepCountdownSeconds = changes.sleepCountdownSeconds
    }
    if (typeof changes.restartGraceMs === 'number') {
      wanted.restartGraceMs = changes.restartGraceMs
      fallback.restartGraceMs = changes.restartGraceMs
    }
    // THE WINDOW MODE: `restartWindow` is a plain string both in the profile row
    // and in the degraded fallback file, so the same value is written twice.
    if (typeof changes.restartWindow === 'string') {
      wanted.restartWindow = changes.restartWindow
      fallback.restartWindow = changes.restartWindow
    }
    // HOW MANY COPIES TO KEEP (2026-11-02). The range is validated by the route
    // and by `validateBackupLimit`; the value that reaches here is already a
    // whole number inside the range, and an out-of-range value is refused with a
    // reason instead of being written.
    if (typeof changes.maxBackups === 'number') {
      wanted.maxBackups = changes.maxBackups
      fallback.maxBackups = changes.maxBackups
    }
    // THE COMPARISON BUDGET (2026-11-22). A whole number of files; the route
    // clamps it to the allowed range before it reaches here, so an out-of-range
    // value is refused with a reason instead of being written.
    if (typeof changes.maxCompareFiles === 'number') {
      wanted.maxCompareFiles = changes.maxCompareFiles
      fallback.maxCompareFiles = changes.maxCompareFiles
    }
    // THE PLUGIN-FILES WATCHDOG (2026-11-11). These three keys were shown in the
    // settings page and posted to `/choice`, but this function had no branch
    // for them: the choice was accepted by the route and then dropped on the
    // floor here, so the settings page could never save them.
    if (typeof changes.pluginFilesWatch === 'boolean') {
      wanted.pluginFilesWatch = changes.pluginFilesWatch
      fallback.pluginFilesWatch = changes.pluginFilesWatch
    }
    if (isPluginFilesDuration(changes.pluginFilesStableMs)) {
      wanted.pluginFilesStableMs = Math.trunc(changes.pluginFilesStableMs)
      fallback.pluginFilesStableMs = Math.trunc(changes.pluginFilesStableMs)
    }
    if (isPluginFilesDuration(changes.pluginFilesMaxBlockMs)) {
      wanted.pluginFilesMaxBlockMs = Math.trunc(changes.pluginFilesMaxBlockMs)
      fallback.pluginFilesMaxBlockMs = Math.trunc(changes.pluginFilesMaxBlockMs)
    }
    const editor = resolveConfigEditor(ctx)
    if (editor !== null) {
      try {
        const entry = findOwnEntry(editor)
        if (entry !== null) {
          await editor.edit(entry, (current) => {
            const base = current && typeof current === 'object' ? { ...current } : {}
            return { ...base, ...wanted }
          })
          // The Loader reconciles the row, but the running instance must not
          // keep the old value until that happens.
          for (const [key, value] of Object.entries(wanted)) config[key] = value
          log.info(`the choice was written into the profile configuration: ${JSON.stringify(wanted)}`)
          return { applied: 'config' }
        }
        log.warn(`the configEditor service has no profile row for ${name}; the choice degrades to ${INSTALL_CHOICE_FILE}`)
      } catch (error) {
        log.warn(`could not write the choice into the profile configuration: ${describeError(error)}`)
      }
    } else {
      log.warn(`the configEditor service is unavailable; the choice degrades to ${INSTALL_CHOICE_FILE}`)
    }
    const file = path.join(path.dirname(stateFile), INSTALL_CHOICE_FILE)
    try {
      writeInstallChoice(path.dirname(stateFile), fallback)
    } catch (error) {
      throw new Error(`could not write the choice to ${file}: ${describeError(error)}`)
    }
    for (const [key, value] of Object.entries(wanted)) config[key] = value
    log.warn(`the choice was written to ${file} instead of the profile configuration`)
    return { applied: 'fallback-file' }
  }

  /**
   * The feature announcements the user has not seen yet.
   *
   * A feature is pending when the recorded version is OLDER than the current
   * one: a user who has seen the announcement of the feature version 0.5.0
   * never sees it again - not with the next release of the plugin, because
   * the announcement follows the FEATURE and not the package. A user who
   * answered the card on an intermediate release (the announcement used to
   * carry the package version) has seen it as well: a record that is not
   * older than the current version never brings the card back.
   *
   * A feature without a record is always pending - a missing record must
   * never swallow an announcement.
   *
   * @returns {{ feature: string, version: string }[]}
   */
  const pendingAnnouncements = () => {
    const seen = state.seenFeatureVersions && typeof state.seenFeatureVersions === 'object'
      ? state.seenFeatureVersions
      : {}
    return featureAnnouncements().filter((entry) => !isFeatureSeen(seen[entry.feature], entry.version))
  }

  /**
   * Record that the user has seen the announcement of one feature.
   *
   * The record lives in the checkpoint file, so it survives a restart of the
   * Host: an announcement that was shown once does not come back with the
   * next boot.
   *
   * @param {string} feature the id of the feature
   * @returns {string[]} the features that are recorded now
   */
  const markFeatureSeen = (feature) => {
    const id = typeof feature === 'string' ? feature.trim() : ''
    if (id === '') return []
    const known = featureAnnouncements().find((entry) => entry.feature === id)
    if (!known) return []
    if (!state.seenFeatureVersions || typeof state.seenFeatureVersions !== 'object') {
      state.seenFeatureVersions = {}
    }
    state.seenFeatureVersions[id] = known.version
    persist()
    return Object.keys(state.seenFeatureVersions).sort()
  }

  /**
   * Record that the user has seen the announcement of EVERY feature.
   *
   * This is what the one-time install prompt does: it already explains the
   * features to a fresh installation, so no announcement may follow it.
   *
   * @returns {string[]} the features that are recorded now
   */
  const markAllFeaturesSeen = () => {
    const seen = new Set()
    for (const entry of featureAnnouncements()) {
      for (const id of markFeatureSeen(entry.feature)) seen.add(id)
    }
    return Array.from(seen).sort()
  }

  // THE LIVE "WHEN DID THIS SESSION LAST DO REAL WORK" (2026-11-22).
  //
  // The host gives us no such timestamp: the agent carries no activity time
  // (the whole `@deepseek-ai/dsh-agent` package has no `lastActivityAt` /
  // `lastEventAt` / `activityAt` / `updatedAt` field at all) and the session
  // log is addressed by `seq`, not by the clock. So the WORK EVENTS THEMSELVES
  // are the source -- and they arrive for EVERY session, a subagent included.
  //
  // This map is the live answer for a session the checkpoint does not track
  // (a subagent): the checkpoint holds the durable times of the root
  // sessions, this map holds the fresh ones of everybody.
  const lastWorkAtBySession = new Map()

  // A LEDGER THAT SAYS 'pausing' FOR EVER IS A LEDGER THAT LIES (2026-12-14, t42):
  // converge it at boot, before anything reads it.
  try {
    const converged = convergePauseLedger(stateFile)
    if (converged.converged.length > 0) {
      log.warn('pause records that were never confirmed are now marked failed', {
        teams: converged.converged.map((entry) => entry.teamId),
      })
    }
  } catch {}
  const runtime = {
    get state() {
      return state
    },
    /**
     * Remember WHEN a session last did real work.
     *
     * @param {string} sessionId
     * @param {number} at the moment, in ms
     */
    noteSessionWork(sessionId, at) {
      if (typeof sessionId !== 'string' || sessionId === '') return
      const when = Number.isFinite(at) ? Math.trunc(at) : Date.now()
      lastWorkAtBySession.set(sessionId, when)
    },
    /**
     * When a session last did real work, or null when it never did.
     *
     * @param {string} sessionId
     * @returns {number|null}
     */
    lastWorkAt(sessionId) {
      if (typeof sessionId !== 'string' || sessionId === '') return null
      const value = lastWorkAtBySession.get(sessionId)
      return Number.isFinite(value) ? value : null
    },
    /**
     * THE HOST CONTEXT, so a tool that needs the host's own services (the live
     * agent registry, the session controller) can reach them.
     */
    get ctx() {
      return ctx
    },
    get bootId() {
      return bootId
    },
    /**
     * THE PENDING VERDICT AS IT WAS WHEN THIS BOOT STARTED (BOOT-1/BOOT-2).
     * `verifyRestartBoot` settles ONLY this record; it never re-reads the file
     * at verification time. `null` means there was no pending restart at boot.
     */
    pendingVerdictAtBoot,
    /**
     * THE RELOAD TOKEN: the page compares it and reloads itself when the
     * changes. It is NOT the boot token: the boot token says "the host
     * restarted", this one says "the page has to be refreshed".
     */
    get reloadToken() {
      return currentReloadToken()
    },
    /**
     * BUMP THE RELOAD TOKEN: every open page reloads itself on its next
     * heartbeat (at most four seconds later). This is the host-side switch
     * behind "the page has to be refreshed" — no restart, no F5.
     *
     * The counter lives in the PROCESS, not in this plugin instance, so the
     * bump survives the plugin being replaced by a hot reload.
     *
     * @returns {string} the new token
     */
    bumpReloadToken() {
      // The module-level function of the same name (an object-literal method
      // name is not a binding in scope, so this is not a recursion).
      return bumpReloadToken()
    },
    /**
     * THE STATE DIRECTORY of this boot — the checkpoint, the watchdog markers
     * and the scheduling-item leftovers all live in it.
     *
     * It is exposed ON PURPOSE: the health route is a module-level function
     * and used to read the directory from a variable that only existed inside
     * this factory. The lookup threw `ReferenceError: stateDirOf is not
     * defined` on every request, an empty `catch {}` ate it, and a healthy
     * host left an armed watchdog behind (the 0.8.2 incident). Anything a
     * route needs must be reachable through `runtime`, never through a
     * closure it cannot see.
     */
    get stateDir() {
      return path.dirname(stateFile)
    },
    /**
     * The version of the plugin that is actually LOADED in this process.
     *
     * The health route reports it so a real-machine check can tell "the new
     * code is running" from "the old code is still loaded".
     */
    get pluginVersion() {
      return ownVersion()
    },
    /**
     * THE LAST PLUGIN-FAILURE RECOVERY, as the popup may show it.
     *
     * ONE SOURCE: the report the boot pass wrote, and ONLY when it describes
     * THIS boot. A report written before this process started is a leftover from
     * a previous start — the real machine had one stuck at 10:39:59 carrying 188
     * fake failures — and is returned as `null` so it stops being shown.
     *
     * THE IN-PROCESS DETECTION THAT USED TO COME FIRST IS GONE (user decision,
     * 2026-11-01). It was built on `ctx.get('tools').execute(...)`, which the host
     * refuses during boot: that call wants a whole execution context (token /
     * callId / rootCallId / signal / agent plus `arguments`), not a tool name and
     * its arguments. Measured on the real machine, every argument shape answered
     * the same `tool execution arguments must be losslessly JSON-serializable`.
     * The plugin cannot obtain that context at boot, so the route is closed.
     *
     * What is left is what always worked: the report on disk, and a manual
     * single-plugin restore from the backup.
     *
     * NEVER THROWS: this runs inside a health route.
     *
     * @returns {object|null}
     */
    pluginRecoveryInfo() {
      try {
        const report = readRecoveryReport(stateDirOf())
        if (!report || typeof report !== 'object') return null
        const uptimeMs = typeof process.uptime === 'function' ? process.uptime() * 1000 : 0
        const bootAt = Date.now() - Math.round(uptimeMs)
        const at = Number(report.at)
        // A report written BEFORE this process started describes a different
        // boot. Showing it is what kept 188 fake failures on screen.
        if (Number.isFinite(at) && at < bootAt) return null
        return summarizeRecoveryReport(report)
      } catch {
        return null
      }
    },
    /**
     * THE ONLY REMAINING WRITER INTO THE PROFILE: put ONE plugin back, because a
     * human pressed the button (user decision, 2026-11-01).
     *
     * The boot pass no longer restores anything — it reports and stops. This is
     * the "只把这一个插件恢复到上一个备份版本" action, and it never touches a
     * second plugin: the name comes from the request, not from a log.
     *
     * Never throws: a restore that cannot run comes back as `ok:false` with a
     * `reason`, which is an answer the popup can show.
     *
     * @param {string} plugin the one plugin to put back
     * @returns {object} `{ ok, plugin, mode, restoredFrom, restoredAt, backupKind, needsRestart, … }`
     */
    pluginRestore(plugin) {
      const at = Date.now()
      try {
        const profileDir = runtime.profileDir && typeof runtime.profileDir.dir === 'string'
          ? runtime.profileDir.dir
          : ''
        return restoreOnePlugin({
          stateDir: stateDirOf(),
          profileDir,
          backupsDir: profileDir === '' ? '' : backupsDirFor(stateDirOf()),
          plugin,
          now: at,
        })
      } catch (error) {
        return {
          ok: false,
          plugin: typeof plugin === 'string' ? plugin : '',
          mode: null,
          restoredFrom: null,
          restoredAt: null,
          backupKind: null,
          needsRestart: false,
          changed: false,
          evidence: null,
          at,
          atIso: new Date(at).toISOString(),
          reason: 'the restore failed: ' + String(error && error.message ? error.message : error),
        }
      }
    },
    /**
     * The newest restore a human asked for (what health carries so the popup can
     * say "already put back, restart to load it").
     *
     * @returns {object|null}
     */
    pluginRestoreInfo() {
      try {
        return summarizeRestoreHistory(readRestoreHistory(stateDirOf()))
      } catch {
        return null
      }
    },
    // THE STAGE OF A RESTART, as every surface reads it. `markRestartStage`
    // writes it and persists immediately (that is what makes the first stage
    // appear within the first second after the click), `recordSnapshotProgress`
    // carries the REAL bytes of the running copy, and `restartStageInfo` is the
    // single description (text included) that the state route, the health route
    // and the settings page share.
    markRestartStage,
    /**
     * Reset a stage that cannot be true in THIS process (boot / plugin reload).
     *
     * WHY (user report, 2026-10-29): the stage lives in the checkpoint, so a
     * 'snapshotting' or 'restarting' written by an earlier attempt can be read
     * back by a process in which nothing is being copied and nothing is going
     * down. The interface would then draw a card for an action that is not
     * happening — the card that never went away. A stage that describes an
     * action must not outlive the process that performed it.
     *
     * @param {string} reason why it is being reset ("boot", "plugin reload", …)
     * @returns {object|null} the recorded stage, or null when nothing was stale
     */
    resetStaleStage(reason) {
      const record = state.restartPhase
      const phase = record && typeof record === 'object' ? record.phase : null
      if (phase !== 'snapshotting' && phase !== 'restarting') return null
      let blocked = 0
      try {
        blocked = countBlockerTasks(gate().blockedBy)
      } catch {
        blocked = 0
      }
      return markRestartStage('waiting', {
        blocked,
        reason: reason ? 'boot: ' + reason : 'boot',
      })
    },
    recordSnapshotProgress,
    clearRestartStage,
    restartStageInfo,
    // THE FATE OF THE RESTART REQUEST: the tool, the routes and the boot pass all
    // go through these, and every one of them leaves a record (see
    // RESTART_REQUEST_FILE).
    recordRestartRequestFate,
    dropRestartRequest,
    restartRequestInfo,
    // THE STANDING QUEUE STATE (2026-11-02): pending / waitedMs / overThreshold /
    // blockedBy / quietResetBy / summary - see `restartQueueStatus`.
    restartQueueStatus,
    // THE PLUGIN MARKET (2026-11-10): what the probe saw and what the gate does
    // with it. Read only - it never writes anything on the market's side.
    marketInstallInfo: (now) => marketInstallInfo(now),
    pluginFilesInfo: (now) => pluginFilesInfo(now),
    restartRequestSummary,
    restartRequestOutcome,
    requestSnapshotCancel,
    snapshotCancelled,
    resetSnapshotCancel,
    /**
     * The stage of a restart, cut down for the health route (no long texts).
     *
     * @returns {object} `{ phase, at, blocking, progress, slow, cancellable }`
     */
    restartStageBrief() {
      const info = restartStageInfo()
      return {
        phase: info.phase,
        at: info.at,
        elapsedMs: info.elapsedMs,
        // How many tasks still hold the gate: the centred overlay prints the
        // number, so it travels as a number and not only inside `text`.
        blocking: info.blocking,
        // The size of the pre-restart snapshot, on every stage (bytes).
        snapshotBytes: info.snapshotBytes,
        // Why this stage ("deferred: …" = the restart went back to waiting).
        reason: info.reason,
        // WHAT THIS BACKUP COVERS (2026-11-09): true/false when the Host knows,
        // null when it does not — the client then falls back to the old suffix.
        includePlugins: typeof info.includePlugins === 'boolean' ? info.includePlugins : null,
        progress: info.progress === null
          ? null
          : { files: info.progress.files, bytes: info.progress.bytes, total: info.progress.total, percent: info.progress.percent, ageMs: info.progress.ageMs },
        slow: info.slow,
        cancellable: info.cancellable,
        cancelReason: info.cancelReason,
      }
    },
    /**
     * Where the effective `backupIncludePlugins` value came from:
     * `config` (the profile row), `fallback-file` (the degraded path) or
     * `default` (nothing was ever chosen).
     */
    get backupChoiceSource() {
      return options.backupChoiceSource || 'default'
    },
    get isNewBoot() {
      return boot.isNewBoot
    },
    /**
     * Where the pre-restart backup will be taken from, and which source answered.
     * `dir` is null when no source could resolve it (the backup is then skipped).
     */
    get profileDir() {
      return resolveProfileDirDetailed()
    },
    /**
     * The rollback report the detached watcher left behind, or null.
     *
     * It means the previous restart never brought the host back and the snapshot
     * taken before that restart was restored. Read once per process: the next
     * restart clears it.
     */
    get lastRollback() {
      const report = readRollbackReport(path.dirname(stateFile))
      if (!report || report.ok !== false) return null
      const tail = typeof report.crashTail === 'string' ? report.crashTail : ''
      return {
        at: typeof report.at === 'string' ? report.at : null,
        waitedMs: Number.isFinite(report.waitedMs) ? report.waitedMs : null,
        rolledBack: report.rolledBack === true,
        backupDir: typeof report.backupDir === 'string' ? report.backupDir : null,
        // WHY the restart failed. Without it the interface can only say "it was
        // rolled back", which is the half of the story the user needs most.
        // AN OLD REPORT SPEAKS THE OLD WORD (2026-11-02): `no-known-good:` was
        // renamed to `no-usable-backup:` because the old word judged the copies
        // ("not good") when all the code knows is that none was USABLE. A report
        // written before the rename still has to read as the same conclusion, so
        // the token is normalized here instead of surfacing as an unknown error.
        reason: normalizeReportReason(
          typeof report.reason === 'string'
            ? report.reason
            : (typeof report.rollbackError === 'string' ? report.rollbackError : ''),
        ),
        crashLog: typeof report.crashLog === 'string' ? report.crashLog : null,
        crashTail: tail.length > 4000 ? tail.slice(-4000) : tail,
      }
    },
    /**
     * HOW THE LAST RESTART WAS LAUNCHED (user decision, 2026-11-09), or null.
     *
     * Background mode produces no window at all, so this is the only place the
     * user can see which launcher really ran: `wscript` (the shim: no window and
     * no focus steal), `powershell-hidden` (the recorded fallback for a machine
     * whose policy forbids Windows Script Host — it may flash a window) or
     * `foreground`. `shimLeftBehind` is measured NOW, not claimed: the shim
     * deletes itself, and a file that is still there is named here.
     */
    lastLaunch() {
      const report = readRollbackReport(path.dirname(stateFile))
      const launch = report && typeof report.launch === 'object' && report.launch !== null
        ? report.launch
        : null
      if (launch === null) return null
      const text = (value) => (typeof value === 'string' && value !== '' ? value : null)
      const shim = text(launch.shim)
      let shimLeftBehind = false
      if (shim !== null) {
        try {
          shimLeftBehind = fs.existsSync(shim)
        } catch {
          shimLeftBehind = false
        }
      }
      return {
        at: text(report.at),
        window: text(launch.window),
        launcher: text(launch.launcher),
        // HOW THE HOST ITSELF WAS STARTED (2026-11-09): `shell-execute` creates no
        // console at all, `powershell-hidden` is the shape that FLASHES a small
        // window (`powershell -WindowStyle Hidden` makes its console first and
        // hides it afterwards). `relaunchFallback` names what the shim drops back
        // to when ShellExecute is refused, so "did the flashy path run?" is
        // answerable without reading any code.
        relaunch: text(launch.relaunch),
        relaunchFallback: text(launch.relaunchFallback),
        method: text(launch.method),
        fallbackReason: text(launch.fallbackReason),
        launcherError: text(launch.launcherError),
        shim,
        shimLeftBehind,
      }
    },
    /**
     * The instance record of the running host: the port it listens on and the
     * access link (with the boot token) that still works.
     *
     * After a restart the OLD link answers 401 — the boot token is created per
     * process — so this is the link the user needs to get back into the
     * interface.
     */
    get accessRecord() {
      const read = readAccessRecord(path.dirname(stateFile))
      return read && read.ok === true ? read.record : null
    },
    /**
     * What the plugin knows about the self-starting supervisor: who starts
     * this host (the supervisor of this plugin / the user's own way / nobody)
     * and whether the restart can actually work.
     */
    supervisorStatus: supervisorStatusOf,
    /**
     * HOW this host was started (the startup matrix): the mode, the evidence
     * and what the plugin may do about it.
     */
    startupMode: startupModeOf,
    /**
     * WHAT IS ON DISK RIGHT NOW: the backups of this host.
     */
    backupsInfo,
    // RESTORE ONE COPY THE USER PICKED (they may know better than "the newest
    // proven one"): save the current state, restore the picked copy, request a
    // normal restart.
    manualRollback,
    // THE LAST COOKIE CLEANUP (the stale `dsh-auth-*` cookies that make the
    // desktop app die on startup). It is the result the cleanup script wrote
    // down, never a live count: the jar is locked by the running browser.
    cookieClearInfo,
    /**
     * THE DIAGNOSTICS of "report a problem" (the text the user copies).
     */
    diagnostics: diagnosticsText,
    /**
     * WHICH MACHINE IS THIS? (Windows / WSL / Linux / macOS) — the same
     * answer the graceful shutdown uses.
     */
    hostKind: hostKindOf,
    /**
     * Install the supervisor. `confirmed` must be true: the confirmation card
     * is what says "yes".
     */
    installSupervisor: installSupervisorNow,
    /**
     * Remove the supervisor and give the machine back to the user.
     */
    uninstallSupervisor: uninstallSupervisorNow,
    /**
     * Record the answer of the one-time question about the supervisor.
     */
    recordSupervisorChoice: recordSupervisorChoice,
    /**
     * Derive the command that starts this host again (the dry run: nothing is
     * written).
     */
    deriveStartCommand: deriveStartCommandNow,
    /**
     * Write the derived command into the profile configuration (only after
     * the user confirmed it).
     */
    applyDerivedCommand: applyDerivedCommand,
    /**
     * Put the previous start command back (the undo).
     */
    revertDerivedCommand: revertDerivedCommand,
    /**
     * The answer of the one-time question about the supervisor (null when it
     * was never answered).
     */
    get onboardingChoice() {
      const record = state.onboarding
      if (!record || typeof record !== 'object') return null
      if (record.feature !== 'supervisor') return null
      return {
        feature: record.feature,
        version: record.version,
        choice: record.choice,
        answeredAt: record.answeredAt,
      }
    },
    /**
     * The answer of the one-time question about the rescue button on the
     * desktop (null while it was never answered).
     *
     * It lives in a file of its own and NOT in `state.onboarding`: that record
     * holds ONE answer, and the one that is in it today belongs to the
     * question about the supervisor. A second question must not erase it.
     */
    get rescueIconChoice() {
      return readRescueIconChoice(stateDirOf())
    },
    /**
     * Whether the one-time question about the rescue button may be asked.
     *
     * It is a BOOLEAN, the exact sibling of `supervisorOffer`: the interface
     * reads it out of the state payload and shows the card only when it is
     * true. FALSE means one of two things: the platform cannot build a
     * desktop shortcut at all, or the question was already answered.
     *
     * @returns {boolean}
     */
    get rescueIconOffer() {
      const supported = RESCUE_ICON_PLATFORMS.includes(env.platform)
      if (!supported) return false
      return readRescueIconChoice(stateDirOf()) === null
    },
    /**
     * Record the answer of the one-time question about the rescue button.
     *
     * @param {string} choice 'install' | 'skip'
     * @returns {object} the recorded answer
     */
    recordRescueIconChoice(choice) {
      const record = writeRescueIconChoice(stateDirOf(), {
        choice,
        version: RESCUE_ICON_FEATURE_VERSION,
        now: Date.now(),
      })
      log.warn('the answer about the rescue button was recorded', {
        feature: record.feature,
        choice: record.choice,
      })
      return record
    },
    /**
     * Put the rescue button on the desktop.
     *
     * The installer is IMPORTED, not spawned: `tools/rescue/install-shortcut.mjs`
     * knows where the launcher, the icon and the desktop are, and it copies the
     * icon to a short path FIRST (a shortcut whose IconLocation points straight
     * into the repository shows a blank sheet on Windows).
     *
     * @param {{ desktopDir?: string, iconCopyPath?: string, target?: string }} [options] where the
     *   desktop, the icon copy and the launcher the icon points at are; the
     *   installer finds the real ones when this is not said.
     *
     * `target` matters because THE PROFILE WRAPPER IS WRITTEN NEXT TO THE
     * LAUNCHER (the installer puts it in the launcher's own directory). A caller
     * that wants that wrapper somewhere else - a test, for example - says where
     * the launcher is. Not said: the launcher of the repository, as always.
     *
     * @returns {Promise<object>} the outcome of the installation
     */
    async installRescueIcon(options = {}) {
      try {
        const mod = await import('./tools/rescue/install-shortcut.mjs')
        if (typeof mod.installRescueShortcut !== 'function') {
          return { ok: false, error: '安装器模块没有提供 installRescueShortcut，装不了桌面救援按钮。' }
        }
        const profile = profileDirInfo().profile
        const result = await mod.installRescueShortcut({
          profileDir: typeof profile === 'string' && profile !== '' ? profile : undefined,
          ...(typeof options.desktopDir === 'string' && options.desktopDir !== ''
            ? { desktopDir: options.desktopDir }
            : {}),
          ...(typeof options.iconCopyPath === 'string' && options.iconCopyPath !== ''
            ? { iconCopyPath: options.iconCopyPath }
            : {}),
          ...(typeof options.target === 'string' && options.target !== ''
            ? { target: options.target }
            : {}),
        })
        return result && typeof result === 'object' ? result : { ok: false, error: '安装器没有返回结果。' }
      } catch (error) {
        return { ok: false, error: `装不上桌面救援按钮：${describeError(error)}` }
      }
    },
    /**
     * Whether the one-time question about the supervisor may be asked.
     *
     * ALWAYS FALSE (user decision, 2026-11-30): the one-time question at the
     * first start asks ONE thing only — the rescue button on the desktop.
     * The supervisor is not asked about any more; it stays what it always
     * was, a thing the settings page installs and uninstalls by hand.
     *
     * The getter itself stays, so the answer of the question (the record in
     * `state.onboarding`) and the settings page keep working.
     */
    get supervisorOffer() {
      return false
    },
    env,
    stateFile,
    /**
     * WAS THE CHECKPOINT ALREADY THERE WHEN THIS BOOT STARTED?
     *
     * This is the judgement "did the plugin run on this machine BEFORE?".
     * A fresh installation has no checkpoint yet; every later boot - and
     * every upgrade from an older build - finds one. The one-time migration
     * of the watcher residue needs exactly this: a fresh installation never
     * wrote a watcher, so it has nothing of its own to clean, while the
     * machine that upgrades carries the files of the past.
     */
    checkpointExisted: loaded.existed === true,
    log,
    persist,
    persistStrict,
    /**
     * Persist one or more user choices into the profile row of this plugin.
     *
     * @param {{ backupOnRestart?: boolean, backupIncludePlugins?: boolean, showSleepButton?: boolean, sleepCountdownSeconds?: number }} changes
     * @returns {Promise<{ applied: 'config'|'fallback-file' }>}
     */
    applyConfigChoice: (changes) => persistConfigChoice(changes),
    /**
     * The feature announcements the user has not seen yet.
     *
     * @returns {{ feature: string, version: string }[]}
     */
    pendingAnnouncements,
    /**
     * Record that the user has seen the announcement of one feature.
     *
     * @param {string} feature
     * @returns {string[]} the features that are recorded now
     */
    markFeatureSeen,
    /**
     * Record that the user has seen the announcement of every feature.
     *
     * @returns {string[]} the features that are recorded now
     */
    markAllFeaturesSeen,
    /**
     * Persist the user's one-time install choice: whether the pre-restart
     * backup also snapshots the installed plugin tree.
     *
     * @param {boolean} includePlugins
     * @returns {Promise<{ applied: 'config'|'fallback-file', includePlugins: boolean }>}
     */
    async applyBackupChoice(includePlugins) {
      const result = await persistConfigChoice({ backupIncludePlugins: includePlugins === true })
      return { applied: result.applied, includePlugins: includePlugins === true }
    },
    /**
     * Persist whether the graceful-sleep button is shown in the main UI.
     *
     * @param {boolean} showSleepButton
     * @returns {Promise<{ applied: 'config'|'fallback-file', showSleepButton: boolean }>}
     */
    async applySleepButtonChoice(showSleepButton) {
      const result = await persistConfigChoice({ showSleepButton: showSleepButton === true })
      return { applied: result.applied, showSleepButton: showSleepButton === true }
    },
    toolErrors,
    /** The authenticated poster to AgentTeams' own routes (boot recovery + pause). */
    hostPost,
    /**
     * The routes of this plugin that the web server accepted, and the ones it
     * refused. The boot check reports them: a host that came up without its
     * routes is NOT a healthy host.
     */
    registeredRoutes,
    routeErrors,
    /**
     * The outcome of the boot recovery pass of THIS boot:
     * `{ ran, ok, detail }`. `ran` is false when the recovery is switched off.
     */
    recovery: null,
    /**
     * THE BOOT RECOVERY PASS IS RUNNING RIGHT NOW (t61, A window): true from the
     * first line of recoverAfterRestart (the plan is still being computed and
     * state.phase is NOT yet 'recovering') until the pass has settled and
     * returned. Cleared by the pass itself and by apply()'s then/catch.
     */
    recoveryInFlight: false,
    /**
     * The durable record of the last restart (the snapshot that was taken and
     * the verdict of the instance that came up).
     */
    lastRestartVerdict,
    recordRestartVerdict,
    startPolling,
    stopPolling,
    tick,
    anyAgentRunning,
    /**
     * Whether a restart is still pending (the graceful shutdown waits for it).
     *
     * @returns {boolean}
     */
    pendingRestart,
    /**
     * How long the host has been quiet (no REAL conversation activity: a
     * running turn, a queued message, a turn that started or ended).
     *
     * The routine session events of the interface do not count.
     *
     * @returns {number}
     */
    quietForMs,
    /**
     * The moment the quiet window started.
     *
     * @returns {number} a timestamp in milliseconds
     */
    quietSince,
    /**
     * THE LAST GATE DECISION (diagnostics only, 2026-11-02): what the
     * pending-restart gate decided, why, who was blocking it, how long the
     * request had waited and how many execution attempts there were.
     *
     * `null` when the gate has not decided anything on this machine yet.
     *
     * @returns {object|null}
     */
    restartGateInfo,
    /**
     * WHO reset the quiet window last — the event type, the session and whether
     * that session was a subagent (diagnostics only).
     *
     * @returns {{ quietResetBy: string, quietResetAt: number, quietResetSessionId: string|null, quietResetIsSubagent: boolean }}
     */
    quietResetInfo,
    /**
     * The RESTART reserve: the extra wait after the last conversation
     * finished, before the host is really restarted.
     *
     * @returns {number} milliseconds
     */
    graceMs,
    /**
     * The quiet window the restart gate really uses: the settle window, but
     * never shorter than the grace window.
     *
     * @returns {number} milliseconds
     */
    effectiveSettleMs,
    executeRestart,
    pausedTeamsForOwnership,
    pausedTeamCaptainsForWake,
    rearmPendingRestart,
    /**
     * THE HAND-OVER (2026-12-08): an instance that the hot reload replaced
     * leaves the "this needs a restart" request on the disk instead of
     * queueing it on itself. `null` comes back when this instance is NOT the
     * one that was replaced - the caller then does the normal thing.
     *
     * @param {{ reason?: string, exec?: any }} [input]
     * @returns {Promise<{ consumed: boolean, reason: string, sessionId: string, path: string }|null>}
     */
    handOverRestartToLiveInstance,
    /**
     * THE OTHER HALF OF THE HAND-OVER (2026-12-08): the running instance
     * takes the request over, queues the restart with its own capability and
     * deletes the record.
     *
     * @returns {{ consumed: boolean, reason?: string, sessionId?: string }|null}
     */
    consumeApplyEscalation,
    /**
     * THE CONVERSATIONS THAT ARE RUNNING RIGHT NOW ARE INTERRUPTED BY THE
     * RESTART, so they are recorded as interrupted - the very thing the
     * normal restart path does (2026-12-08, review F4). ONE implementation
     * for both paths, so the two cannot drift apart.
     *
     * @param {string} sessionId the conversation that asked for the restart
     * @param {number} [now] the moment of the record
     * @returns {number} how many bystanders were recorded
     */
    markBystanderConversations,
    /**
     * WHAT THE HOST KNOWS ABOUT A SESSION (2026-12-13, restart cycle, step 1).
     *
     * The resolver `rootSessionIdOf` walks the parent chain with: it answers
     * "is this session a delegated child, and which session created it". The
     * tools ask the runtime for it, so every place that records a requester
     * walks the same chain.
     *
     * @param {string} sessionId
     * @returns {{ origin: string|null, parentSession: string|null }|null}
     */
    sessionIdentityOf,
    /**
     * THE LEFTOVER OF AN EARLIER BOOT (2026-12-08, review F2a): a hand-over
     * record that is too old - or that belongs to a host that has restarted
     * since - is dropped instead of being carried out.
     *
     * @returns {{ dropped: boolean, ageMs: number|null, reason: string }}
     */
    cleanupStaleEscalation,
    /**
     * DID THE HOT RELOAD REPLACE THIS VERY INSTANCE? The question is asked
     * SYNCHRONOUSLY, because the answer decides whether the restart is queued
     * by this instance (which writes its stage before the call returns) or
     * handed over to the one that is still running.
     *
     * @returns {boolean}
     */
    selfWasReplaced,
    /**
     * THE UID OF THIS INSTANCE (2026-12-13, restart cycle, step 4): the second
     * generation of the instance record and of the apply ledger.
     *
     * @returns {number|null}
     */
    pluginUid,
    flushSessions,
    releaseRequesters,
    markDisposed: () => {
    stopRestartBusyWatch()
    stopEscalationWatch()
      disposed = true
    },
    noteActivity,
    busyAgents,
    /**
     * THE SESSIONS WHOSE GOAL IS STILL GOING.
     *
     * It lives on the runtime because the power-off path needs it and the
     * power-off path is built OUTSIDE this factory: `apply` used to name the
     * local `goalBusySessions` directly, which is not in its scope — every call
     * threw `ReferenceError: goalBusySessions is not defined`, the gate caught
     * it, and the goal branch of the shutdown gate was DEAD CODE: no goal ever
     * held the machine.
     */
    busyGoals: () => goalBusySessions(),
    gate,
    /**
     * The description of a long wait (null when there is none).
     *
     * @param {number} [now]
     * @returns {{ since: number, reason: string, waitedMs: number, blockedBy: any[] }|null}
     */
    longWaitInfo,
    /**
     * The upper bound of a queued (unclaimed) inbox message.
     *
     * @returns {number} milliseconds
     */
    queuedGraceMs: () => config.queuedGraceMs,
    sessionTitle,
    disarmGoal,
    disarmBlockingGoals,
    /**
     * Disarm the goal of the session(s) that asked for the pending restart, the
     * moment the request is queued (so a goal-driven session stops starting new
     * rounds and the quiet window can fill).
     *
     * @param {string|string[]} sessionIds
     * @param {{ reason?: string }} [options]
     */
    disarmQueuedRestartGoals,
    /**
     * Re-arm the goals a queued restart took away — the withdraw path: a
     * cancelled restart must not leave a session standing still.
     *
     * @param {{ reason?: string }} [options]
     */
    rearmQueuedRestartGoals,
    /** What the queued restarts took away (for the status surfaces). */
    queuedGoalDisarmList,
    disarmedGoalRecords,
    parkedGoalRecords,
    goalFor,
    handoffRecord: (sessionId) => handoffRecord(state, sessionId),
    overflowFor,
    readSession,
    handoff,
    boot,
    /**
     * Re-run the boot recovery for the still-pending sessions, right now.
     *
     * This is the retry path behind `continuum_recover_now` and the POST
     * `/recover` route: a session whose agent was not live yet, or whose
     * `goals.resume` failed, can be retried without waiting for the next boot.
     * Every attempt reports its own action/detail, exactly like the boot pass.
     *
     * @param {string} [sessionId] one session, or every pending session
     * @param {{ force?: boolean }} [options] `force` re-opens one explicit session
     *   (clearing a stale over-limit record and the attempt counter) before retrying
     * @returns {Promise<object[]>} one outcome per attempted session
     */
    async recoverNow(sessionId, { force = false } = {}) {
      const target = typeof sessionId === 'string' && sessionId.trim() !== '' ? sessionId.trim() : null
      // A session id like `__proto__` would land on the prototype of the
      // session map: it is refused, and NOTHING is written.
      if (target !== null && isForbiddenSessionId(target)) {
        return [{ sessionId: target, action: 'refused', detail: 'invalid-session-id' }]
      }
      if (force === true && target !== null) {
        // ONLY the own entry is read: a bare `state.sessions[target]` would
        // hand out `Object.prototype` itself for the id `__proto__`.
        const entry = sessionEntry(state, target)
        if (entry) {
          // An explicit retry re-checks the live evidence, so a stale record must
          // not keep the session out of recovery, and the attempt counter resets.
          entry.pendingResume = true
          entry.interrupted = true
          entry.pendingSince = Date.now()
          entry.resumeAttempts = 0
          entry.lastResumeError = null
          setContextOverflow(state, target, { over: false })
          // Clear the durable "never resume again" marker directly: calling the
          // handoff writer here would CREATE one (and clear pendingResume again).
          entry.handoff = null
          runtime.persist()
          log.info(`forced recovery for ${target}: cleared stale over-limit/handoff marks and the attempt counter`)
        }
      }
      // A GOAL THE PLUGIN LOCKED UP CAN BE UNLOCKED BY HAND (bug, 2026-11-13).
      //
      // The records of the plugin's OWN disarms (`restart-queued` /
      // `restart-blocking`) are the goals it took away. The BOOT does not take
      // them back once they are older than a day — that is right, the restart
      // they belonged to is long gone — but the USER must still be able to say
      // "give that goal back" (field report: seven records since 2026-10-23
      // whose `resumedAt` stayed empty for ever, and a manual recovery that
      // answered `no-pending-recovery`).
      //
      // ONLY THE NAMED SESSION, ONLY WHILE IT IS NOT RUNNING, and only when
      // the record says that the PLUGIN took the goal away: a record without a
      // reason was written by the previous build, and the legacy `parkedGoals`
      // are goals the USER paused — neither of them is ours to unlock.
      //
      // The plugin never does this by itself: the automatic path
      // (`adoptDisarmedGoals`) and its 24-hour bound are untouched.
      if (target !== null) {
        const record = disarmedRecord(state, target)
        const pluginTookIt = record !== null
          && typeof record.reason === 'string'
          && RESTART_DISARM_REASONS.has(record.reason)
        if (pluginTookIt) {
          // ONLY the own entry is read: a bare `state.sessions[target]` would
          // hand out `Object.prototype` itself for the id `__proto__`.
          const entry = sessionEntry(state, target) || entryFor(state, target)
          if (entry.running !== true && entry.pendingResume !== true) {
            entry.pendingResume = true
            runtime.persist()
            log.info(
              `the goal of session ${target} was locked by the plugin: the manual recovery re-opens it`,
              { goalId: record.goalId },
            )
          }
        }
      }
      // A MANUAL RECOVERY MUST NOT WAKE A STOPPED GOAL EITHER (2026-11-11):
      // the same guard as the boot adoption — a goal the user paused stays
      // paused, however the recovery was asked for.
      const pending = recoverableSessions(state, { getGoal: (sessionId) => liveGoalOf(ctx, sessionId), pausedTeams: runtime.pausedTeamsForOwnership() }).filter((entry) => (
        target === null ? true : String(entry.sessionId) === target
      ))
      if (pending.length === 0 && target !== null) {
        return [{ sessionId: target, action: 'nothing', detail: 'no-pending-recovery' }]
      }
      const results = []
      for (const entry of pending) {
        try {
          const result = await recoverSession(ctx, runtime, entry, config)
          // THE HUMAN GAVE THE GOAL BACK (bug, 2026-11-13).
          //
          // The plugin may not restore a goal by itself, but the USER may — and
          // that restoration is final for this cycle: the goal is not taken away
          // again (user decision, 2026-11-13: "插件不能主动去恢复被缴械的目标，
          // 但是人类可以，并且人类的恢复是不会触发二次缴械的"). Without this the
          // three-second poll took the goal away again minutes later (field
          // report: a manual restore at 09:19:41, disarmed again at 09:22:14).
          //
          // The BOOT recovery keeps writing `resumedAt` only: a goal the PLUGIN
          // gave back may be disarmed again in the next cycle, or the restart
          // would wait for a goal nobody can take away any more (the deadlock of
          // 2026-11-02). The two paths are therefore NOT the same.
          if (result && MANUAL_RESUME_ACTIONS.has(result.action)) {
            markGoalTookBack(state, entry.sessionId, { at: Date.now() })
          }
          results.push(result)
        } catch (error) {
          const detail = describeError(error)
          setRecoveryOutcome(state, entry.sessionId, { action: 'prompt-failed', detail })
          results.push({ sessionId: entry.sessionId, action: 'prompt-failed', detail })
        }
      }
      try {
        runtime.persist()
      } catch {}
      return results
    },
  }
  return runtime
}

/**
 * Build the continuation message handed to `agent.followup`.
 *
 * This mirrors the shipped `createUserMessage` shape (`{id, role:'user', content, source}`,
 * frozen) without importing `@deepseek-ai/dsh-llm`, which a profile-installed bundle
 * cannot resolve. The `continuum` source kind keeps it distinguishable from a human
 * message: it is NOT human authority.
 *
 * @param {string} text
 * @param {{ summary?: string }} [options] one-line label of what this notice is
 * @returns {object} a frozen user message
 */
function createContinuationMessage(text, { summary } = {}) {
  return Object.freeze({
    id: crypto.randomUUID(),
    role: 'user',
    content: Object.freeze([Object.freeze({ type: 'text', text })]),
    source: Object.freeze({
      kind: 'continuum',
      form: 'notice',
      summary: typeof summary === 'string' && summary.trim() !== ''
        ? summary.trim()
        : 'automatic continuation after a DeepSeek Harness restart',
    }),
  })
}

/**
 * Render an error-ish value (a thrown exception, a `{ code, message }` payload or
 * a plain string) as one short diagnostic string.
 * @param {unknown} value
 * @returns {string}
 */
function describeError(value) {
  if (value === null || value === undefined) return 'unknown error'
  if (typeof value === 'string') return value
  if (typeof value === 'object') {
    const code = typeof value.code === 'string' && value.code !== '' ? value.code : null
    const message = typeof value.message === 'string' && value.message !== '' ? value.message : null
    if (code && message) return `${code}: ${message}`
    if (code) return code
    if (message) return message
  }
  try {
    return String(value)
  } catch {
    return 'unknown error'
  }
}

/**
 * DID THE HOST ALREADY GIVE THE GOAL BACK? (bug, 2026-11-25)
 *
 * The goals service refuses to resume a goal that is `active` AND `armed`:
 * `goal "<id>" is already active and armed` (GOAL_INVALID_TRANSITION). That
 * refusal is NOT a failure — it says the goal is already running, so there is
 * nothing left to give back: the RECORD is stale, not the goal. The host's own
 * wording is what tells the two apart, so only that wording counts here: a
 * different error (a stale revision, an exhausted round budget) stays a
 * failure.
 *
 * @param {unknown} error
 * @returns {boolean}
 */
function isAlreadyArmedError(error) {
  if (error === null || typeof error !== 'object') return false
  const message = typeof error.message === 'string' ? error.message : ''
  return /already active and armed/i.test(message)
}

/**
 * Record the self-reported outcome of one recovery attempt for a session.
 *
 * Every return path of `recoverSession` calls this: a recovery that did nothing
 * must say WHY it did nothing, otherwise a stuck session is invisible in
 * `continuum_status` and in the `?state=1` route.
 *
 * @param {object} state
 * @param {string} sessionId
 * @param {string} action short action label (`resume-disarmed-goal`, …)
 * @param {string|null} [detail] short human-readable reason
 */
function noteRecovery(state, sessionId, action, detail = null) {
  try {
    setRecoveryOutcome(state, sessionId, { action, detail: detail == null ? null : String(detail) })
  } catch {}
}

/**
 * Decide what a session needs after a restart and do exactly that.
 * At-most-once per boot: the resume attempt is persisted before any side effect.
 */
async function recoverSession(ctx, runtime, entry, config) {
  const log = runtime.log
  const state = runtime.state
  const sessionId = entry.sessionId
  const attemptCap = Number.isFinite(config.maxResumeAttempts) ? config.maxResumeAttempts : 2
  if (entry.resumeAttempts >= attemptCap) {
    // THE BUDGET OF THIS BOOT IS USED UP (bug, 2026-11-13).
    //
    // THE BUDGET IS PER BOOT, NOT PER SESSION FOR EVER: `beginBoot` gives every
    // session a fresh budget in every new cycle, so this counter only stops the
    // retries INSIDE this boot. The session therefore STAYS PENDING — clearing
    // `pendingResume` here took it out of the queue for good, and the fresh
    // budget of the next boot then had nothing to spend itself on.
    //
    // WHAT THIS COSTS, AND WHY IT IS THE RIGHT TRADE (decided 2026-11-13): a
    // session that fails for ever is tried again in the NEXT boot — at most
    // `maxResumeAttempts` times per boot. That is a BOUNDED cost, and the
    // reason of the failure stays visible all the time, whereas dropping a
    // recoverable session for good is silent data loss.
    //
    // (Field report 2026-11-13: session-9fef9189 hit a transient failure of
    // ANOTHER plugin twice — `dsh-wsl-workspace` had registered `read_image`
    // twice — and was never tried again for two days; the user could not
    // recover it by hand.)
    entry.lastResumeError = entry.lastResumeError || 'resume attempts exhausted'
    noteRecovery(state, sessionId, 'nothing', 'resume-attempts-exhausted')
    runtime.persist()
    log.info(`the resume budget of this boot is used up for session ${sessionId}; it is tried again in the next boot`, { lastResumeError: entry.lastResumeError })
    return { sessionId, action: 'nothing', detail: 'resume-attempts-exhausted', error: entry.lastResumeError }
  }

  // CONTEXT-OVERFLOW GUARD. A session whose conversation outgrew the model window
  // can neither continue nor be compacted (the compaction request needs the same
  // oversized context): every request to it fails with "context window exceeds
  // limit". Re-arming its goal or queueing a continuation message into it can
  // therefore only fail, so the guard runs BEFORE the goal re-arm and before the
  // disarm decision. Evidence: a verdict an earlier pass already recorded, or the
  // LIVE session (the newest assistant message's `usage.inputTokens` versus the
  // session's `contextWindow`, or a recent context-window failure). Unknown
  // numbers never block the normal path.
  const recordedOverflow = entry.contextOverflow && entry.contextOverflow.over === true
    ? entry.contextOverflow
    : null
  // The LIVE session is authoritative. A record is only a fallback for a session
  // this process cannot read at all; a record whose evidence no longer holds (for
  // example a false positive from an older detector) is cleared instead of
  // keeping the session out of recovery forever.
  let liveReadable = false
  try {
    const read = runtime.readSession(sessionId)
    liveReadable = Boolean(read && read.session)
  } catch {
    liveReadable = false
  }
  let overflow = null
  if (liveReadable) {
    try {
      overflow = runtime.overflowFor(sessionId)
    } catch {
      overflow = null
    }
    if ((!overflow || overflow.over !== true) && recordedOverflow !== null) {
      setContextOverflow(state, sessionId, { over: false })
      runtime.persist()
      log.info(`cleared a stale over-limit record for ${sessionId}: the live session is not over the window`)
    }
  } else if (recordedOverflow !== null) {
    overflow = {
      over: true,
      inputTokens: Number.isFinite(recordedOverflow.inputTokens) ? recordedOverflow.inputTokens : null,
      contextWindow: Number.isFinite(recordedOverflow.contextWindow) ? recordedOverflow.contextWindow : null,
      detail: typeof recordedOverflow.detail === 'string' && recordedOverflow.detail !== ''
        ? recordedOverflow.detail
        : 'the session is over the model context window (recorded by an earlier recovery)',
    }
  }
  if (overflow && overflow.over === true) {
    const detail = typeof overflow.detail === 'string' && overflow.detail !== ''
      ? overflow.detail
      : 'the session is over the model context window'
    setContextOverflow(state, sessionId, {
      over: true,
      inputTokens: overflow.inputTokens,
      contextWindow: overflow.contextWindow,
      detail,
      detectedAt: Date.now(),
    })
    // Out of the automatic resume path for good: the goal is NOT re-armed, no
    // continuation message is queued, and `recoverableSessions` skips an
    // over-limit entry from now on. The recovery attempt is still reported.
    entry.pendingResume = false
    entry.interrupted = false
    noteRecovery(state, sessionId, 'context-overflow', detail)
    runtime.persist()
    log.warn(`session ${sessionId} is over the model context window and is NOT re-armed: hand it off with continuum_handoff`, { detail })
    return { sessionId, action: 'context-overflow', detail, overContextLimit: true }
  }

  // Persist the attempt BEFORE any side effect, so a crash cannot double-resume and
  // a failing resume still counts against the budget.
  entry.resumeAttempts += 1
  entry.lastResumeAt = Date.now()
  runtime.persist()

  let agent
  try {
    agent = ctx.agents.get(sessionId)
  } catch {
    agent = undefined
  }

  if (agent === undefined) {
    // A GOAL THE USER STOPPED STAYS QUIET (bug, 2026-11-11). The session is
    // not live, so the live goal cannot be read — but the checkpoint recorded
    // the phase of the goal on every `goal/changed`, and that is enough to know
    // that the user paused it. A continuation message would WAKE that session.
    //
    // A FINISHED goal is quiet only when the pending work is about the GOAL
    // (bug, 2026-11-12): a session whose turn was interrupted by the boot
    // still deserves its continuation message — the goal having no work left
    // does not mean the user has an answer.
    //
    // THE SNAPSHOT MAY BE STALE — AND THAT IS A DELIBERATE CHOICE (bug,
    // 2026-11-12): `entry.goal.phase` is the phase of the last `goal/changed`,
    // so it can still say `active` while the goal is `complete` by now. The
    // live goal cannot be read here (the session is not live), and the two
    // errors do not cost the same: a stale snapshot wakes a session that has
    // nothing to do (one visible, retryable round), while the other side
    // silently drops the message of a user whose turn was cut short. There is
    // no field evidence for which way to lean, so the snapshot is trusted and
    // the cost is paid on the visible side.
    // THE ADOPTION'S VERDICT COMES FIRST (t54, H6): when the goal is quiet because
    // OUR own team pause flipped it, the recorded phase is not "the user stopped
    // it". This early gate runs for a session that is NOT live yet — the very
    // state a captain is in at boot — so it must let the goal through to the
    // resolveAgent → goals.resume path below, or it would silence it for ever.
    // (t55, H8) the claim is an EVIDENCE object; its validity is re-checked below,
    // against the live goal and the ledger as this boot reads it. Here it only
    // lets the session reach that check instead of being silenced on its recorded
    // phase alone.
    const claimedPausedRecorded = pauseClaimOf(entry) !== null
      && typeof (entry.goal && entry.goal.goalId) === 'string' && entry.goal.goalId !== ''
    if (!claimedPausedRecorded && shouldStayQuiet({ goal: entry.goal, source: pendingSourceOf(state, sessionId) })) {
      entry.pendingResume = false
      entry.running = false
      entry.interrupted = false
      noteRecovery(state, sessionId, 'goal-stopped', 'the user stopped this goal: the session stays quiet')
      runtime.persist()
      log.info(`session ${sessionId} keeps quiet: its goal was stopped on purpose`)
      return { sessionId, action: 'goal-stopped', detail: 'the goal is paused: the session stays quiet' }
    }
    // Resolve the controller defensively: the declared dependency first, then the
    // optional lookup (a late-provided service still resumes this way).
    let controller = null
    let controllerPath = 'none'
    try {
      if (ctx.sessionController && typeof ctx.sessionController === 'object') {
        controller = ctx.sessionController
        controllerPath = 'inject'
      }
    } catch {}
    if (controller === null) {
      try {
        const viaGet = ctx.get('sessionController')
        if (viaGet && typeof viaGet === 'object') {
          controller = viaGet
          controllerPath = 'get'
        }
      } catch {}
    }
    const canResolve = Boolean(controller) && typeof controller.resolveAgent === 'function'
    const canPrompt = Boolean(controller) && typeof controller.prompt === 'function'

    // Fallback: the controller prompt RESUMES a cold session and admits the
    // message in one step, so it can replace resolveAgent + followup entirely.
    if (!canResolve) {
      if (canPrompt) {
        const text = continuationPrompt(entry, {
          reason: (Array.isArray(entry.reasons) && entry.reasons[entry.reasons.length - 1]) || 'host restart',
          override: config.continuationText,
          // THE SECOND VERSION ONLY WHEN AGENTTEAMS IS REALLY HERE (t25).
          agentTeams: continuationVariant(runtime),
        })
        try {
          await controller.prompt({
            requestId: crypto.randomUUID(),
            sessionId,
            mode: 'queue',
            content: [{ type: 'text', text }],
          })
          entry.pendingResume = false
          entry.running = false
          entry.interrupted = false
          entry.lastResumeError = null
          // A SUCCESS ENDS THE RUN OF CONSECUTIVE REFUSALS (t57, F6): the zombie
        // counter counts refusals IN A ROW; a session that came back starts at 0.
        entry.resumeGoneAttempts = null
        noteRecovery(state, sessionId, 'resume-via-prompt', `sessionController.prompt (${controllerPath})`)
          runtime.persist()
          log.info(`resumed ${sessionId} through sessionController.prompt (${controllerPath})`)
          return { sessionId, action: 'resume-via-prompt', detail: `sessionController.prompt (${controllerPath})`, controllerPath }
        } catch (error) {
          const detail = describeError(error)
          entry.lastResumeError = detail
          noteRecovery(state, sessionId, 'prompt-failed', detail)
          runtime.persist()
          log.warn(`sessionController.prompt failed for ${sessionId}:`, detail)
          return { sessionId, action: 'prompt-failed', detail, error: detail, controllerPath }
        }
      }
      const detail = controller === null
        ? 'the session controller is not reachable (neither the declared inject nor ctx.get returned it)'
        : 'the session controller exposes neither resolveAgent nor prompt'
      log.warn('sessionController is unavailable; cannot resume', sessionId, detail)
      noteRecovery(state, sessionId, 'session-controller-unavailable', detail)
      runtime.persist()
      return { sessionId, action: 'session-controller-unavailable', detail, controllerPath }
    }
    // A freshly reloaded profile can expose the live agent a moment after the
    // state file was written, so a THROWN error is retried inside the same boot
    // (up to RESOLVE_RETRY_ATTEMPTS extra attempts).
    // A returned `{ error }` is the controller's STABLE answer (the session is
    // gone): it is final and is NOT retried, so one boot makes exactly ONE
    // persistent attempt per session and `resumeAttempts` grows once per boot.
    let result
    let lastError = null
    let thrown = false
    const retries = RESOLVE_RETRY_ATTEMPTS
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      try {
        result = await controller.resolveAgent(sessionId)
        lastError = result && result.error ? describeError(result.error) : null
        thrown = false
      } catch (error) {
        result = undefined
        lastError = describeError(error)
        thrown = true
      }
      if (!lastError) break
      if (!thrown) break
      if (attempt < retries) {
        log.warn(`resolveAgent failed for ${sessionId} (attempt ${attempt + 1}); retrying:`, lastError)
        await recoveryDelay(config.resumeRetryDelayMs)
      }
    }
    if (lastError) {
      // T11-F2 (t20): "THE HOST DOES NOT HAVE THIS SESSION" IS A TERMINAL ANSWER.
      //
      // Keeping `pendingResume` for ever is right for a RETRYABLE failure (the
      // agent is not up yet, the controller is busy): a later boot may well
      // succeed. It is WRONG for a session the host says does not exist - that
      // mark can never be honoured, and it kept `mnemon-run-v1-…` waking the
      // recovery for weeks. The refusals are counted, and after
      // {@link ZOMBIE_PENDING_ATTEMPTS} the mark is DROPPED with a reason, so
      // the queue shrinks on its own and the reader is told why.
      if (looksLikeSessionGone(lastError)) {
        const refusals = (Number.isFinite(entry.resumeGoneAttempts) ? entry.resumeGoneAttempts : 0) + 1
        entry.resumeGoneAttempts = refusals
        if (refusals >= ZOMBIE_PENDING_ATTEMPTS) {
          // TERMINAL (t56, F1): the session is dropped from the queue for good —
          // not pending, not "interrupted", the refusal reason stays readable.
          entry.pendingResume = false
          entry.pendingSince = null
          entry.interrupted = false
          entry.interruptedAt = null
          entry.resumeGoneAttempts = null
          entry.lastResumeError = lastError
          pushReason(entry, SESSION_GONE_REASON)
          noteRecovery(state, sessionId, 'gone', `the host no longer has this session after ${refusals} refusals: dropped from the queue`)
          runtime.persist()
          log.warn(`dropped ${sessionId} from the recovery queue: the host no longer has it (${refusals} refusals)`)
          return { sessionId, action: 'gone', detail: SESSION_GONE_REASON, error: lastError }
        }
        entry.lastResumeError = lastError
        noteRecovery(state, sessionId, 'gone-pending', `${refusals}/${ZOMBIE_PENDING_ATTEMPTS}: the host does not have this session`)
        runtime.persist()
        log.warn(`could not resume ${sessionId} (${refusals}/${ZOMBIE_PENDING_ATTEMPTS}):`, lastError)
        return { sessionId, action: 'gone-pending', detail: lastError, error: lastError }
      }
      // A SESSION THE HOST OWNS BY SUBAGENT ROUTING IS NEVER RESUMABLE (t56, F4):
      // this is the abandon path. Giving up means giving up COMPLETELY — pending
      // and the "interrupted" mark are cleared, and the permanent reason is kept
      // so the next boot ignores it too (beginBoot does the same for leftovers).
      if (typeof lastError === 'string' && lastError.includes(SUBAGENT_OWNED_MARKER)) {
        entry.pendingResume = false
        entry.pendingSince = null
        entry.interrupted = false
        entry.interruptedAt = null
        entry.lastResumeError = lastError
        pushReason(entry, SUBAGENT_OWNER_REASON)
        noteRecovery(state, sessionId, 'agent-not-live', lastError)
        runtime.persist()
        log.warn(`could not resume ${sessionId} (owned by subagent routing; abandoned):`, lastError)
        return { sessionId, action: 'agent-not-live', detail: lastError, error: lastError }
      }
      // Keep pendingResume: the session stays recoverable on a later boot (or a
      // later continuum_recover_now retry), but the failure is visible instead of
      // vanishing.
      entry.lastResumeError = lastError
      noteRecovery(state, sessionId, 'agent-not-live', lastError)
      runtime.persist()
      log.warn(`could not resume ${sessionId}:`, lastError)
      return { sessionId, action: 'agent-not-live', detail: lastError, error: lastError }
    }
    agent = result && result.agent
    if (agent) {
      // THE HOST HAD ALREADY WOKEN IT (2026-12-13, t26 — review F3).
      //
      // A live agent means the session is UP: the restart did what it promised,
      // even if somebody else did it first. Leaving no record here is how a boot
      // that really woke a conversation reported `recoveredSessions: []` — the
      // user held the continuation message while the file said nothing happened.
      const liveStatus = typeof agent.status === 'string' ? agent.status : ''
      const alreadyRunning = liveStatus === 'running' || agent.idle === false
      noteRecovery(state, sessionId, 'resume-via-resolve-agent', `sessionController.resolveAgent (${controllerPath})`)
      if (alreadyRunning) {
        entry.resumeGoneAttempts = null
        noteRecovery(state, sessionId, 'already-live', 'the host had already revived this session when the recovery looked')
        runtime.persist()
        return { sessionId, action: 'already-live', detail: 'the session was already live', controllerPath }
      }
      runtime.persist()
    }
  }
  if (!agent) {
    entry.lastResumeError = 'resolveAgent returned no agent'
    // A KNOWN CHILD IS ABANDONED HERE TOO (t56, F4): no agent AND already owned by
    // subagent routing -> not pending, not interrupted; the reason stays readable.
    const knownChild = Array.isArray(entry.reasons) && entry.reasons.includes(SUBAGENT_OWNER_REASON)
    if (knownChild) {
      entry.pendingResume = false
      entry.pendingSince = null
      entry.interrupted = false
      entry.interruptedAt = null
    }
    noteRecovery(state, sessionId, 'agent-not-live', entry.lastResumeError)
    runtime.persist()
    return { sessionId, action: 'agent-not-live', detail: entry.lastResumeError, error: entry.lastResumeError }
  }

  let goal
  let goalLookupError = null
  try {
    goal = ctx.goals.get(agent)
  } catch (error) {
    goalLookupError = describeError(error)
    log.warn(`goals.get failed for ${sessionId}:`, goalLookupError)
  }
  if (!goal || typeof goal !== 'object') {
    goal = undefined
    if (goalLookupError === null) goalLookupError = 'goals.get returned no goal'
  }

  // A GOAL THE USER STOPPED STAYS QUIET (bug, 2026-11-11).
  //
  // `continuum_park_goal` leaves a disarm record; if the user then PAUSES that
  // goal, the record is stale: re-arming it or injecting a continuation
  // message would WAKE the session the user deliberately silenced. The live
  // goal is the freshest source; the phase the checkpoint recorded for the
  // session is the fallback.
  //
  // This is the SECOND of the two guards: the adoption in
  // `lib/checkpoint.js` does not queue a stopped goal either.
  //
  // WHERE THE PENDING WORK COMES FROM (bug, 2026-11-12): a FINISHED goal is
  // quiet only when the pending work is about the goal (adopted from a disarm
  // record, or the agent was disposed). When the pending work is an
  // INTERRUPTED TURN of the user — the host restarted while the session was
  // working — the session still gets its continuation message: the goal having
  // no work left does not mean the user has an answer.
  const pendingSource = pendingSourceOf(state, sessionId)
  const disarmed = disarmedRecord(state, sessionId)
  const legacyParked = parkedRecord(state, sessionId)
  // A GOAL THE ADOPTION GAVE BACK BECAUSE *OUR* TEAM PAUSE PAUSED IT (t54, H6).
  // The adoption already decided ownership ("this quiet is our own pause"); this
  // pass must not reach the opposite verdict one step later ("the user stopped
  // this goal") and must actually give the paused goal back through the host.
  // THE CLAIM IS EVIDENCE AND IS RE-CHECKED RIGHT HERE (t55, H8): the adoption of
  // THIS boot wrote { teamId, generation, at, goalId, goalRevision } into the
  // entry. Before acting on it we ask the ledger again — as this boot reads it
  // (ourPauseIntents of the current generation) — whether that team still is one
  // of OUR pause intents in scope and still attributes this goal. A claim left
  // over from an earlier boot (ledger gone / out of scope / disarm record expired)
  // must never override the user's pause.
  const pauseClaim = pauseClaimOf(entry)
  const pauseClaimPresent = pauseClaim !== null || entry.goalPausedByUs === true || (entry.goalPausedByUs !== null && typeof entry.goalPausedByUs === 'object')
  const pauseClaimIntact = pauseClaim !== null
    && typeof (entry.goal && entry.goal.goalId) === 'string' && entry.goal.goalId !== ''
    && goal !== null && typeof goal === 'object'
    && goal.id === pauseClaim.goalId
    && goal.phase === 'paused'
  let pauseClaimValid = false
  if (pauseClaimIntact) {
    let intentsNow = []
    try {
      intentsNow = typeof runtime.pausedTeamsForOwnership === 'function' ? runtime.pausedTeamsForOwnership() : []
    } catch {
      intentsNow = []
    }
    pauseClaimValid = pauseClaimStillValid(pauseClaim, intentsNow, sessionId, goal, entry.goal, {
      currentGeneration: Number.isFinite(state.generation) ? state.generation : null,
    })
  }
  if (pauseClaimPresent && !pauseClaimValid) {
    const livePhase = goal && typeof goal === 'object' ? goal.phase : undefined
    const recordedPhase = entry.goal && typeof entry.goal === 'object' ? entry.goal.phase : undefined
    const quiet = livePhase === 'paused' || recordedPhase === 'paused'
    if (quiet) {
      // THE EVIDENCE NO LONGER HOLDS: the goal stays exactly as it is — quiet.
      // Not pending for ever: the claim is dropped and the reason is readable.
      entry.goalPausedByUs = false
      entry.pendingResume = false
      entry.running = false
      entry.interrupted = false
      noteRecovery(state, sessionId, 'pause-claim-expired', 'the pause evidence is no longer in this boot\'s pause ledger (or names another goal): the goal stays quiet')
      runtime.persist()
      log.info(`session ${sessionId} keeps quiet: its pause claim did not survive the re-check`)
      return { sessionId, action: 'pause-claim-expired', detail: 'the pause evidence is no longer in this boot\'s pause ledger (or names another goal): the goal stays quiet' }
    }
    // the goal is not quiet any more (e.g. active again) — just drop the stale claim
    entry.goalPausedByUs = false
  }
  const ownedPaused = pauseClaimValid
  if (!ownedPaused && (shouldStayQuiet({ goal, source: pendingSource }) || shouldStayQuiet({ goal: entry.goal, source: pendingSource }))) {
    // WHY THIS SESSION IS LEFT ALONE, IN FULL (2026-11-13).
    //
    // The old line said only "its goal was stopped on purpose" — which is
    // exactly the sentence that made the real incident un-diagnosable: a
    // `paused` goal with NO record of who paused it looks identical to a goal
    // the user paused on purpose, and nothing in the log told the two apart.
    //
    // So log every fact the decision was made from, and say out loud when the
    // goal's phase cannot be explained by any record this plugin holds:
    //   - `unexplained` — the goal is stopped but BOTH record tables are empty:
    //     nobody (not the user, not this plugin) left a trace. That is the
    //     "历史遗留" shape worth chasing.
    //   - `explained-by-record` — we disarmed/parked it ourselves at some point.
    const livePhase = goal && typeof goal === 'object' ? goal.phase : undefined
    const checkpointPhase = entry.goal && typeof entry.goal === 'object' ? entry.goal.phase : undefined
    const activation = goal && typeof goal === 'object' ? goal.activation : undefined
    const hasRecord = Boolean(disarmed) || Boolean(legacyParked)
    const verdict = hasRecord ? 'explained-by-record' : 'unexplained'
    const facts = [
      `goal=${(goal && goal.id) || (entry.goal && entry.goal.id) || 'none'}`,
      `livePhase=${livePhase ?? 'none'}`,
      `checkpointPhase=${checkpointPhase ?? 'none'}`,
      `activation=${activation ?? 'none'}`,
      `source=${pendingSource ?? 'none'}`,
      `disarmRecord=${disarmed ? (disarmed.reason ?? 'no-reason') : 'none'}`,
      `parkedRecord=${legacyParked ? (legacyParked.reason ?? 'no-reason') : 'none'}`,
      `verdict=${verdict}`,
    ].join(' ')
    entry.pendingResume = false
    entry.running = false
    entry.interrupted = false
    noteRecovery(state, sessionId, 'goal-stopped', 'the user stopped this goal: the session stays quiet')
    runtime.persist()
    log.info(`session ${sessionId} keeps quiet: its goal was stopped on purpose (${facts})`)
    if (verdict === 'unexplained') {
      log.warn(
        `session ${sessionId} keeps quiet but NOTHING explains the stopped goal — no disarm record and no parked record: `
        + `treat this as a legacy lock and check whether the user ever paused it (${facts})`,
      )
    }
    return { sessionId, action: 'goal-stopped', detail: 'the goal is paused: the session stays quiet' }
  }

  let resumeError = null
  let resumeAction = null
  // TRUE when the goal of this session is one that THIS plugin took away for
  // the restart (the record names a restart reason). Such a goal must be given
  // back BY THE PLUGIN, and a failure to give it back must leave a trace.
  let pluginOwnedResume = false
  // TRUE when the resume was refused because the goal is ALREADY RUNNING (the
  // host armed it again): the goal is fine, so the session goes on the ORDINARY
  // recovery path and is woken up — it is NOT closed as if it were stale.
  let alreadyArmed = false

  // (0) THE GOAL THIS PLUGIN DISARMED FOR THE RESTART — GIVEN BACK WHATEVER
  // THE ACTIVATION SAYS (bug, 2026-11-25, session 534dee38).
  //
  // THE REAL MISS (session 534dee38: disarmed by this plugin at 00:47 with
  // `reason = 'restart-blocking'`, cycle 937): the boot answered
  // `lastRecoveryAction = 'prompt-continuation'` and the record's `resumedAt`
  // stayed empty — the goal was NEVER given back. It matched neither (1) nor
  // (3), because at boot the goal's `activation` was NOT `disarmed`: the host's
  // own goal round driver had armed the goal again after the restart. The goal
  // was running, but the plugin's record of the disarm was never closed, so the
  // session was treated as "nothing to give back" and the work was dropped.
  //
  // WHY `activation` MUST NOT BE THE GATE: the activation is the HOST's
  // process-local state (`armed` / `disarmed`), and it is NOT durable. The
  // plugin's own `goals.disarm()` is gone with the old process, and the round
  // driver may arm the goal again before this boot pass reaches it. The DURABLE
  // fact is the RECORD: only the plugin that took a goal away may give it back,
  // and the record says who took it (`reason`). So the OWNERSHIP of the disarm —
  // not the activation — decides whether the goal is given back.
  //
  // `resume` itself is safe for an `active` goal: the goals service resumes
  // the phases `active`, `paused` and `blocked`, and refuses only an `active`
  // AND `armed` goal — which means it is already running (see
  // `isAlreadyArmedError`).
  //
  // A record the USER stopped (`manual-park`) and a record of the previous
  // build (no reason at all) are NOT ours to give back: they never reach this
  // branch, because only a restart reason names the plugin as the owner.
  const pluginDisarm = disarmed && typeof disarmed.reason === 'string' && RESTART_DISARM_REASONS.has(disarmed.reason)
    ? disarmed
    : null
  if (pluginDisarm && goal && goal.phase === 'active' && pluginDisarm.goalId === goal.id) {
    resumeAction = 'resume-disarmed-goal'
    pluginOwnedResume = true
  }

  // (0b) THE GOAL OUR OWN TEAM PAUSE FLIPPED TO `paused` (t54, H6): the adoption
  // claimed it (`entry.goalPausedByUs`) because our pause is what stopped it. The
  // host's goals.resume is the door back for a paused goal — dsh-goal resume:
  // resumable phases are active|paused|blocked, and it commits active+armed (a
  // stale revision, a complete goal or an exhausted round budget throws, which the
  // catch below reports as goal-rearm-failed — never silently).
  if (resumeAction === null && ownedPaused) {
    resumeAction = 'resume-paused-by-us-goal'
    pluginOwnedResume = true
  }

  // (1) The goal THIS plugin disarmed before the restart: it is still durably
  // `active` and only its activation is `disarmed`, so re-arming it with its
  // current revision lets the goal round driver continue the work.
  if (resumeAction === null && goal && disarmed && goal.phase === 'active' && goal.activation === 'disarmed' && disarmed.goalId === goal.id) {
    resumeAction = 'resume-disarmed-goal'
  }

  // (2) The goal the PREVIOUS (pause-based) build PAUSED: we paused it, so we may
  // resume it. A goal the USER paused has no record and must stay paused.
  if (resumeAction === null && goal && legacyParked && goal.phase === 'paused' && legacyParked.goalId === goal.id) {
    resumeAction = 'resume-paused-goal'
  }

  // (3) The already proven boot path: an active goal whose continuation authority
  // is gone is re-armed (the host may have disarmed it on shutdown).
  if (
    resumeAction === null
    && goal
    && goal.phase === 'active'
    && goal.activation === 'disarmed'
    && goal.roundsStarted < goal.maxGoalRounds
  ) {
    resumeAction = 'rearm-goal'
  }

  if (resumeAction !== null) {
    try {
      ctx.goals.resume(agent, { id: goal.id, revision: goal.revision })
      // The goal is armed again: stamp the record(s) of this session with the
      // resume timestamp, so the status shows the goal as resumed (the record is
      // reporting only — it never decides whether a goal may be disarmed).
      stampResumedGoal(state, sessionId, { resumedAt: Date.now() })
      entry.pendingResume = false
      entry.running = false
      entry.interrupted = false
      entry.lastResumeError = null
      entry.goalPausedByUs = false
      entry.goal = { goalId: goal.id, goalRevision: goal.revision + 1, phase: 'active' }
      entry.resumeGoneAttempts = null
      noteRecovery(state, sessionId, resumeAction, `goal ${goal.id} is armed again`)
      runtime.persist()
      log.info(`${resumeAction}: goal ${goal.id} of session ${sessionId} is armed again; the goal round driver continues the work`)
      return { sessionId, action: resumeAction, goalId: goal.id, detail: `goal ${goal.id} is armed again` }
    } catch (error) {
      // Stale revision or an exhausted round budget: fall back to the
      // continuation message and KEEP the record, so a later boot (or a manual
      // continuum_recover_now retry) can try to resume the goal again.
      resumeError = describeError(error)
      entry.lastResumeError = resumeError
      log.warn(`could not resume goal ${goal.id} of ${sessionId} (${resumeAction}):`, resumeError)
      if (pluginOwnedResume) {
        // A GOAL THIS PLUGIN TOOK AWAY MUST NOT BE LOST (bug, 2026-11-25).
        //
        // THE RESUME FAILED — AND THE TWO REASONS ARE NOT THE SAME:
        //
        // (a) THE GOAL IS ALREADY RUNNING: the host armed it again after the
        //     restart (or the user gave it back), so the goals service refuses
        //     the resume ("already active and armed"). NOTHING IS MISSING on
        //     the goal's side — but the record must NOT be closed as if this
        //     plugin had given the goal back, and the session must NOT be left
        //     asleep either: it goes on the ORDINARY recovery path, so it is
        //     woken up with the continuation message and the work continues.
        //     Closing the record here is what made the work fall on the floor:
        //     the goal was running, the session was asleep, and nothing in the
        //     report said so.
        //
        // (b) IT REALLY CANNOT RUN ANY MORE: the goal is finished, or its round
        //     budget is used up. Then the record is closed (there is nothing
        //     left to give back) and the failure is recorded — NOT degraded
        //     into a bare continuation message, which would hide the fact that
        //     the goal was never given back.
        if (isAlreadyArmedError(error)) {
          alreadyArmed = true
          log.info(`the goal ${goal.id} of session ${sessionId} is already armed by the host; the session is woken up to continue`)
        } else {
          const cannotRun = goal.phase === 'complete'
            || (Number.isFinite(goal.roundsStarted)
              && Number.isFinite(goal.maxGoalRounds)
              && goal.roundsStarted >= goal.maxGoalRounds)
          // ONLY A GOAL THAT CANNOT RUN ANY MORE MAY CLOSE THE RECORD.
          if (cannotRun) stampResumedGoal(state, sessionId, { resumedAt: Date.now() })
          const detail = `goal ${goal.id} could not be given back: ${resumeError}`
          noteRecovery(state, sessionId, 'goal-rearm-failed', detail)
          runtime.persist()
          log.warn(`the goal ${goal.id} of session ${sessionId} was taken away by this plugin (${(pluginDisarm && pluginDisarm.reason) || 'paused by our own team pause'}) and could not be given back:`, resumeError)
          return { sessionId, action: 'goal-rearm-failed', detail, error: resumeError }
        }
      }
    }
  }

  if (!entry.pendingResume && !entry.interrupted) {
    // A REQUESTER ALWAYS GETS AN ANSWER (2026-12-14, t32).
    //
    // "It is not pending" is NOT "it has nothing to do with this restart". When
    // the session was part of this boot's request, the pass must say what
    // happened to it: `already-live` if the host had already revived it (a real
    // wake, counted), or a readable failure if it is nowhere to be found. Only a
    // session that was never involved may fall through to `nothing`.
    if (wasInThisRestart(runtime, sessionId)) {
      let live = null
      try {
        live = ctx && ctx.agents && typeof ctx.agents.get === 'function' ? ctx.agents.get(sessionId) : null
      } catch {
        live = null
      }
      if (live) {
        entry.resumeGoneAttempts = null
        noteRecovery(state, sessionId, 'already-live', 'the host had already revived this session before the recovery pass looked')
        runtime.persist()
        return { sessionId, action: 'already-live', detail: 'the session was already live' }
      }
      const why = resumeError || 'the session was part of this restart but is neither pending nor live any more'
      entry.lastResumeError = why
      noteRecovery(state, sessionId, 'gone-after-restart', why)
      runtime.persist()
      return { sessionId, action: 'gone-after-restart', detail: why, error: why }
    }
    if (resumeError) {
      entry.lastResumeError = resumeError
      noteRecovery(state, sessionId, resumeAction || 'nothing', `resume failed: ${resumeError}`)
      runtime.persist()
      return { sessionId, action: resumeAction || 'nothing', detail: `resume failed: ${resumeError}`, error: resumeError }
    }
    noteRecovery(state, sessionId, resumeAction || 'nothing', resumeAction ? 'goal handled, session not pending' : 'session-not-pending')
    runtime.persist()
    return { sessionId, action: resumeAction || 'nothing', detail: 'session-not-pending' }
  }

  // A failed goal lookup is not a reason to skip the session: the continuation
  // message still makes progress, and the reason is recorded for the operator.
  let pendingAction = 'prompt-continuation'
  let pendingDetail = resumeError ? `goal resume failed: ${resumeError}` : 'continuation message queued'
  if (alreadyArmed) {
    // THE GOAL IS ALREADY RUNNING (the host armed it again after the restart):
    // the record stays OPEN — this plugin did not give the goal back — and the
    // session is woken up right here, so the work does not fall on the floor.
    pendingDetail = `the goal ${goal.id} is already armed by the host; the session is woken up to continue`
  }
  if (goal === undefined) {
    pendingAction = 'goal-lookup-failed'
    pendingDetail = `${goalLookupError || 'goals.get returned no goal'}; continuation message queued`
  }

  // Inject exactly one continuation message through the live agent's inbox. The
  // Remote-facing `sessionController.prompt` is NOT usable here: its in-process
  // signature is `prompt(request, signal)` and it hardcodes a human `user` source.
  if (typeof agent.followup !== 'function') {
    log.warn('the resumed agent exposes no followup(); cannot inject the continuation prompt')
    noteRecovery(state, sessionId, 'prompt-failed', 'the agent exposes no followup()')
    runtime.persist()
    return { sessionId, action: 'prompt-failed', detail: 'the agent exposes no followup()' }
  }
  const text = continuationPrompt(entry, {
    reason: (Array.isArray(entry.reasons) && entry.reasons[entry.reasons.length - 1]) || 'host restart',
    override: config.continuationText,
    // THE SECOND VERSION ONLY WHEN AGENTTEAMS IS REALLY HERE (t25).
    agentTeams: continuationVariant(runtime),
  })
  try {
    agent.followup(createContinuationMessage(text))
  } catch (error) {
    const detail = describeError(error)
    log.warn(`continuation message rejected for ${sessionId}:`, detail)
    noteRecovery(state, sessionId, 'prompt-failed', detail)
    runtime.persist()
    return { sessionId, action: 'prompt-failed', detail }
  }
  // THE CONTINUATION MESSAGE WENT OUT: the session is back, the run of
  // consecutive refusals is over (t57, F6).
  entry.resumeGoneAttempts = null
  entry.pendingResume = false
  entry.running = false
  entry.interrupted = false
  entry.lastResumeError = resumeError
  noteRecovery(state, sessionId, pendingAction, pendingDetail)
  runtime.persist()
  log.info(`queued a continuation message for session ${sessionId}`)
  return { sessionId, action: pendingAction, detail: pendingDetail }
}

/**
 * THE PENDING RESTART AT BOOT — consumed, kept, or dropped with a record.
 *
 * WHY THIS IS A FUNCTION AND NOT AN `if` (real-host report, hosted `dsh web` on
 * 5601): the recovery pass cleared `state.restart` on EVERY boot with the
 * comment "a restart that was requested before the last shutdown has been
 * consumed by this boot" — a claim it never checked. A request that was merely
 * QUEUED (postponed by the idle gate, nothing executed) was not consumed by
 * anything, so booting the plugin silently threw the user's request away: no
 * restart, no generation bump, no verdict, no reason. That is the disappearance.
 *
 * Now the decision is explicit (`decidePendingRestartOnBoot`), and the two
 * "drop" outcomes leave a record behind.
 *
 * @param {object} runtime
 */
export function settlePendingRestartOnBoot(runtime) {
  const state = runtime.state
  const log = runtime.log
  if (!state.restart) return { action: 'none', why: 'no-restart-pending' }
  // C-4: hand the DURABLE evidence (exit intent + pending verdict) to the one
  // decision. Without it a fresh-looking checkpoint says "keep" and the new
  // boot re-executes a restart that was already issued (the issue #12 loop).
  const durable = (() => {
    try {
      const dir = path.dirname(runtime.stateFile)
      return { exitIntent: readExitIntent(dir), verdict: readRestartVerdict(dir) }
    } catch {
      return { exitIntent: null, verdict: null }
    }
  })()
  const decision = decidePendingRestartOnBoot({ restart: state.restart, now: Date.now(), durable })
  if (decision.action === 'keep') {
    // The request of an earlier instance that never got as far as executing:
    // this boot carries it out. Saying it in the log is not enough — the record
    // says it too, and polling is re-armed so it really happens.
    log.warn('a restart request was queued before this boot and never executed; this boot carries it out', {
      why: decision.why,
      detail: decision.detail,
      requestedAt: state.restart.requestedAt,
    })
    recordRestartRequestFateSafe(runtime, 'queued', {
      reason: 'the request survived a boot without having been executed (' + decision.why + ')',
      by: 'boot-recovery',
    })
    try {
      runtime.startPolling()
    } catch (error) {
      log.warn('could not re-arm the restart polling for the request of the earlier boot:', String(error))
    }
    return { action: 'keep', why: decision.why }
  }
  log.warn('the pending restart of the earlier boot is settled: ' + decision.why, { detail: decision.detail })
  // An already-ISSUED request keeps `issued` on record: this boot only ends the
  // cycle (no polling, no second instruction). The boot verification that
  // follows moves it to succeeded/failed — never back to queued/deferred, and
  // never to "cancelled" as if a human had withdrawn it.
  const keptFate = decision.why === 'already-issued'
    ? { result: RESTART_REQUEST_STATES.ISSUED, keepIssued: true }
    : {}
  const dropped = dropRestartRequestSafe(runtime, {
    reason: 'the boot settled this request: ' + decision.why + ' (' + decision.detail + ')',
    by: 'boot-recovery',
    ...keptFate,
  })
  return { action: dropped.dropped ? 'drop' : 'none', why: decision.why }
}

/**
 * `recordRestartRequestFate` on the runtime, without throwing when the runtime
 * is a test double that does not have it.
 *
 * @param {object} runtime
 * @param {string} result
 * @param {{ reason?: string|null, by?: string|null }} [options]
 */
function recordRestartRequestFateSafe(runtime, result, options = {}) {
  if (!runtime || typeof runtime.recordRestartRequestFate !== 'function') return null
  try {
    return runtime.recordRestartRequestFate(result, options)
  } catch {
    return null
  }
}

/**
 * WAS THIS SESSION PART OF THE RESTART THIS BOOT IS RECOVERING?
 * (2026-12-14, t32 — the hosted/desktop split.)
 *
 * The same event was written two ways on the two machines: the desktop recorded
 * "recovered", the hosted recorded `nothing / session-not-pending` — because the
 * host had revived that conversation BEFORE the recovery pass looked, so it was
 * no longer pending, and the "nothing to do" branch caught it.
 *
 * `nothing` MEANS "THIS SESSION HAS NOTHING TO DO WITH THIS BOOT". It must never
 * mean "the restart did bring it back, but somebody else was quicker". The set of
 * sessions this boot is about is built once, in `recoverAfterRestart`, and put
 * here: the requester list of the cycle plus every candidate the plan named.
 *
 * @param {object} runtime
 * @param {string} sessionId
 * @returns {boolean}
 */
function wasInThisRestart(runtime, sessionId) {
  try {
    const involved = runtime && runtime.bootInvolved instanceof Set ? runtime.bootInvolved : null
    return involved !== null && involved.has(String(sessionId))
  } catch {
    return false
  }
}

/**
 * WHICH CONTINUATION MESSAGE THIS SESSION GETS (2026-12-13, t25).
 *
 * The detector lives on the runtime because `recoverSession` is a module-level
 * function: it cannot see the closure of `apply()`, and a call to a name that is
 * not in scope there is a ReferenceError inside the recovery — the one place
 * that must never blow up. A runtime without the probe (a test double) answers
 * "plain", which is the old message.
 *
 * @param {object} runtime
 * @returns {boolean}
 */
function continuationVariant(runtime) {
  try {
    const probe = runtime && typeof runtime.agentTeamsPresence === 'function' ? runtime.agentTeamsPresence : null
    if (probe === null) return false
    return probe().present === true
  } catch {
    return false
  }
}

/**
 * `dropRestartRequest` on the runtime, tolerating a runtime that lacks it.
 *
 * @param {object} runtime
 * @param {{ reason?: string, by?: string }} [options]
 */
function dropRestartRequestSafe(runtime, options = {}) {
  if (!runtime || typeof runtime.dropRestartRequest !== 'function') {
    // Last resort (a runtime without the choke point): still cancel, but never
    // silently — the log line names the reason.
    if (runtime && runtime.state && runtime.state.restart) {
      cancelRestart(runtime.state, { now: Date.now() })
      if (typeof runtime.persist === 'function') runtime.persist()
    }
    return { dropped: false, record: null }
  }
  try {
    return runtime.dropRestartRequest(options)
  } catch {
    return { dropped: false, record: null }
  }
}

/**
 * The LIVE goal of a session, or undefined when it cannot be read.
 *
 * NEVER THROWS: a broken lookup must not decide anything — it only means that
 * the "did the user stop this goal?" guard falls back to the phase the
 * checkpoint recorded for the session.
 *
 * @param {object} ctx
 * @param {string} sessionId
 * @returns {unknown}
 */
function liveGoalOf(ctx, sessionId) {
  try {
    if (!ctx || !ctx.agents || typeof ctx.agents.get !== 'function') return undefined
    const agent = ctx.agents.get(sessionId)
    if (!agent) return undefined
    if (!ctx.goals || typeof ctx.goals.get !== 'function') return undefined
    return ctx.goals.get(agent)
  } catch {
    return undefined
  }
}

/** The boot recovery pass. Runs once per host boot, bounded and idempotent. */
async function recoverAfterRestart(ctx, runtime, config) {
  const log = runtime.log
  const state = runtime.state
  // THE PASS HAS BEGUN (t61, A): from here on — including while the plan is
  // still being computed and state.phase is not yet 'recovering' — the idle
  // gate must stand back (recoveryPassRunning reads this flag).
  runtime.recoveryInFlight = true
  // THE LIVE GOAL OF A SESSION, or undefined when it cannot be read.
  //
  // It is the freshest source of "did the user stop this goal?": the goal the
  // plugin disarmed before the restart may have been PAUSED afterwards, and a
  // paused goal must not be woken up by the boot.
  const getGoal = (sessionId) => liveGoalOf(ctx, sessionId)
  // THE PLAN IS COMPUTED WITH THE ADOPTION (bug, 2026-11-11). A goal this
  // restart disarmed and never gave back IS pending work — but the adoption is
  // what writes the `pendingResume` mark, and a plan that only looks at
  // sessions that ALREADY carry it says "nothing to recover" and ends the boot
  // before the adoption could ever run. So the adoption happens first, inside
  // `bootRecoveryPlan`, and a session whose only pending work was a disarmed
  // goal is recovered by the boot itself — no `recover_now` needed.
  // THE THIRD SOURCE OF CANDIDATES (2026-12-13, t20 — review T11-F1): the
  // request record on disk. The cycle inside the checkpoint and this record are
  // written at different moments, and after the field report neither could be
  // trusted alone: the two conversations that were waiting for THIS restart had
  // no session entry left at all, and the boot reported "nothing to recover".
  // The union is built in ONE place (withRequesterCandidates); this only reads
  // the record.
  const requestersOnDisk = () => {
    try {
      const record = runtime.restartRequestOutcome()
      if (!record || typeof record !== 'object') return []
      const raw = Array.isArray(record.requesters) ? record.requesters : []
      const ids = []
      for (const item of raw) {
        const id = typeof item === 'string' ? item : (item && typeof item.sessionId === 'string' ? item.sessionId : '')
        if (id !== '') ids.push(id)
      }
      return ids
    } catch {
      return []
    }
  }
  // THE HANDOVER IS TAKEN BEFORE ANYTHING CAN SETTLE (t26 / F2): the settle later
  // in this function is allowed to clear the live record — it must not be able to
  // disarm the guard that protects the entries of the sessions it woke.
  snapshotBootHandover(state, Date.now())
  // THE CAPTAINS WHOSE TEAMS THIS RESTART CONFIRMED-PAUSED (2026-12-30): a
  // fourth source beside the session entries, the cycle participants and the
  // request record. The pause ledger is the fact; the entry may be long gone.
  const pausedTeamCaptains = (() => {
    try {
      if (typeof runtime.pausedTeamCaptainsForWake !== 'function') return []
      const list = runtime.pausedTeamCaptainsForWake()
      if (!Array.isArray(list)) return []
      // A runtime double may still answer bare session ids; keep them usable.
      return list
        .map((item) => (typeof item === 'string' ? { sessionId: item } : item))
        .filter((item) => item && typeof item.sessionId === 'string' && item.sessionId !== '')
    } catch {
      return []
    }
  })()
  // WHICH OUTCOMES SETTLE A PAUSED-TEAM CAPTAIN FOR THAT PAUSE (T4-F2 + T4R-F2).
  //
  // SETTLED — a proven return or a deliberate final refusal:
  //   - PROVEN BACK: the captain is live (`already-live`), its paused goal was
  //     handed back (`resume-paused-by-us-goal`, and the other resume-* / rearm
  //     actions that re-arm the goal), or the controller admitted the wake-up
  //     for a cold session (`resume-via-prompt`);
  //   - REFUSED: `goal-stopped` / `pause-claim-expired` — the boot decided the
  //     pause is not ours to undo (the user's goal stays quiet); final, so the
  //     same refusal is not retried on every later boot;
  //   - TERMINAL LOST: `gone` / `context-overflow` — the host can never bring
  //     this session back, so re-queuing it would only loop.
  //
  // NOT SETTLED: `prompt-continuation` and `goal-lookup-failed` — the message
  // was merely QUEUED, which proves nothing about the captain being up. The next
  // boot may wake the captain once more (the team-return participant reporting
  // captain-not-live must not leave a team nobody will ever wake again). Nor are
  // the retryable outcomes (pendingResume still true, e.g. agent-not-live /
  // prompt-failed / goal-rearm-failed / gone-pending / session-controller-
  // unavailable), `nothing`, `threw` or `not-attempted`.
  const PAUSED_TEAM_CAPTAIN_SETTLED = new Set([
    'already-live',
    'resume-paused-by-us-goal',
    'resume-via-prompt',
    'resume-disarmed-goal',
    'resume-paused-goal',
    'rearm-goal',
    'goal-stopped',
    'pause-claim-expired',
    'gone',
    'context-overflow',
  ])
  const settlePausedTeamCaptain = (sessionId, action) => {
    if (typeof action !== 'string' || !PAUSED_TEAM_CAPTAIN_SETTLED.has(action)) return
    // EVERY PAUSE THAT NAMES THIS SESSION IS SETTLED (T4R-F3): one session may
    // captain two paused teams, and each "pause × captain" record is its own.
    const captains = pausedTeamCaptains.filter((item) => item.sessionId === String(sessionId))
    if (captains.length === 0) return
    const entry = sessionEntry(state, sessionId)
    // The safety net (and a resolveAgent that found the conversation already up)
    // says already-live: the host revived it, so nothing stays pending for it.
    if (entry && entry.pendingResume === true && action === 'already-live') {
      entry.pendingResume = false
      entry.pendingSince = null
      entry.interrupted = false
      entry.interruptedAt = null
      entry.updatedAt = Date.now()
    }
    if (entry && entry.pendingResume === true) return
    for (const captain of captains) recordPausedTeamWake(state, captain, { action, now: Date.now() })
  }
  const plan = bootRecoveryPlan(state, {
    pausedTeams: runtime.pausedTeamsForOwnership(),
    pausedTeamCaptains,
    resumeOnBoot: config.resumeOnBoot,
    limit: config.maxSessions,
    now: Date.now(),
    getGoal,
    extraSessionIds: requestersOnDisk(),
  })
  if (!plan.recover) {
    setPhase(state, 'idle')
    runtime.recoveryInFlight = false
    // NOT "a pending restart was consumed by this boot": that is only true when
    // the old instance had started it. See settlePendingRestartOnBoot.
    settlePendingRestartOnBoot(runtime)
    persistSafely(runtime)
    log.info('no interrupted work to recover')
    // THE RECOVERY PHASE IS OVER - with nothing to recover. The lists are
    // empty, and the announcement still happens (2026-12-13, step 5).
    return {
      recovered: [],
      phase: 'idle',
      interruptedSessions: [],
      recoveredSessions: [],
    }
  }
  // R3 (t20): THE WAKE RULE IS WRITTEN DOWN, not left in a return value.
  // "Why did nobody come back?" was answerable only by reading the code; the
  // rule that decided it now lives in the checkpoint and travels with the
  // announcement into `last-recovery.json`.
  setBootWake(state, {
    rule: plan.bootWakeRule ?? 'unknown',
    requestersAdded: plan.requestersAdded ?? [],
    // CAPTAINS OF TEAMS SOFT-PAUSED BY THIS RESTART ARE THEIR OWN RECORD
    // (T4-F3): never mixed into requestersAdded.
    pausedTeamCaptainsAdded: plan.pausedTeamCaptainsAdded ?? [],
    candidates: plan.sessions.map((entry) => String(entry.sessionId)),
    now: Date.now(),
  })
  // WHO THIS BOOT IS ABOUT (2026-12-14, t32): the cycle's requesters plus every
  // candidate the plan named. The recovery answers for each of them; `nothing` is
  // reserved for sessions that are not in here.
  // WHO THIS BOOT IS ABOUT — ONE PLACE (t58, F9): the plan's candidates, the live
  // requesters, and the boot's own handover snapshot (only when it was taken by
  // THIS boot — bootHandover.bootId === state.bootId; a snapshot of an earlier
  // boot names nobody here).
  runtime.bootInvolved = bootInvolvedOf(state, plan.sessions.map((entry) => String(entry.sessionId)))
  setPhase(state, 'recovering')
  persistSafely(runtime)
  log.info('recovering after restart:', {
    generation: state.generation,
    sessions: plan.sessions.map((entry) => entry.sessionId),
    restartWasPending: plan.restartWasPending,
  })

  // Recover in batches of `maxSessions` and keep going until nothing recoverable
  // is left: one coalesced restart can leave more pending sessions than a single
  // batch, and every requester must be woken in THIS boot, not the next one.
  const results = []
  // WHAT HAS BEEN PROCESSED SO FAR (t52, M3): if the pass throws half-way (or the
  // process dies), the announcement must still be able to say what was done.
  runtime.recoveryProgress = results
  const batchSize = Math.max(1, Number.isFinite(config.maxSessions) ? Math.trunc(config.maxSessions) : 4)
  const maxBatches = 5
  const batchDelayMs = Number.isFinite(config.recoveryBatchDelayMs) ? config.recoveryBatchDelayMs : 1200
  const attempted = new Set()
  for (let batch = 0; batch < maxBatches; batch += 1) {
    // THE SAME UNION AS THE PLAN (2026-12-13, t20). Reading the entries alone
    // here would undo the plan one line later: the requester the plan added has
    // an entry that is neither `running` nor `pendingResume` (it was CREATED
    // for the attempt), so `recoverableSessions` would drop it again and the
    // session would never be tried.
    // THE SESSIONS THIS BOOT ALREADY ATTEMPTED ARE NEVER QUEUED AGAIN (T4-F2):
    // the attempted set is handed to BOTH union builders BEFORE they write
    // anything, because a refusal (goal-stopped / pause-claim-expired) cleared
    // pendingResume on purpose — re-marking it for the next batch would undo the
    // refusal and retry the same session on every later boot.
    const pending = withPausedTeamCandidates(state, withRequesterCandidates(state, {
      recover: true,
      sessions: recoverableSessions(state, { getGoal, pausedTeams: runtime.pausedTeamsForOwnership() }),
    }, (plan.requestersAdded ?? []).filter((id) => !attempted.has(String(id)))), pausedTeamCaptains, { now: Date.now(), exclude: attempted }).sessions
      .filter((entry) => !attempted.has(entry.sessionId))
      .slice(0, batchSize)
    if (pending.length === 0) break
    if (batch > 0) {
      log.info('recovery batch', { batch: batch + 1, sessions: pending.map((entry) => entry.sessionId) })
    }
    for (const entry of pending) {
      attempted.add(entry.sessionId)
      try {
        // THE ACTION TIME IS STAMPED HERE, WHEN THE ACTION IS OVER (t53, M10).
        const item = await recoverSession(ctx, runtime, entry, config)
        settlePausedTeamCaptain(entry.sessionId, isPlainObject(item) ? item.action : null)
        results.push(isPlainObject(item) ? { ...item, at: Date.now() } : item)
      } catch (error) {
        log.warn(`recovery failed for ${entry.sessionId}:`, String(error))
        results.push({ sessionId: entry.sessionId, action: 'threw', at: Date.now() })
      }
    }
    // Pause between batches so the resumed turns can start before the next wave.
    if (batch + 1 < maxBatches && recoverableSessions(state, { getGoal, pausedTeams: runtime.pausedTeamsForOwnership() }).some((entry) => !attempted.has(entry.sessionId))) {
      await recoveryDelay(batchDelayMs)
    }
  }

  // EVERY CANDIDATE MUST LEAVE A TRACE (2026-12-13, t24 — the field report).
  //
  // After the real restart the requester `session-89e492c7…` was woken (its
  // continuation message carried this plugin's wording) but `recoveredSessions`
  // did not name it and its entry had no `lastRecoveryAction` at all: it went
  // through NONE of the branches, because the loop above selects at most
  // `maxSessions` per batch for at most `maxBatches` waves, and a candidate that
  // never made it into a wave simply vanished. A session that is woken by
  // somebody else is fine; a session nobody can account for is not.
  //
  // This is the safety net, not a second recovery: it only writes the fact down.
  const handled = new Set(results.map((result) => result && result.sessionId).filter(Boolean))
  for (const entry of plan.sessions) {
    const sessionId = String(entry.sessionId)
    if (handled.has(sessionId)) continue
    // ALREADY LIVE IS A WAKE, NOT A MISS (2026-12-14, t30 — the hosted reading).
    //
    // On the hosted machine the requester was in `interruptedSessions` but not in
    // `recoveredSessions`: the host had revived it before this pass looked, so the
    // session was not queued any more and the loop above never produced a result
    // for it. The desktop run reported it because the timing differed there. Two
    // ends, two answers, one fact — so the fact is asked here, once: if the
    // conversation is UP, that is what happened to it.
    let live = null
    try {
      live = ctx && ctx.agents && typeof ctx.agents.get === 'function' ? ctx.agents.get(sessionId) : null
    } catch {
      live = null
    }
    if (live) {
      noteRecovery(state, sessionId, 'already-live', 'the host had already revived this session when the recovery looked')
      settlePausedTeamCaptain(sessionId, 'already-live')
      results.push({ sessionId, action: 'already-live', detail: 'the session was already live', at: Date.now() })
      continue
    }
    noteRecovery(state, sessionId, 'not-attempted', 'the recovery pass did not reach this session (its batch budget was used up)')
    results.push({ sessionId, action: 'not-attempted', detail: 'the recovery pass did not reach this session', at: Date.now() })
  }
  persistSafely(runtime)

  // The recovery of the sessions is over; the restart request of the earlier
  // instance gets the SAME treatment as in the "nothing to recover" branch: it is
  // kept when it was never executed and is still fresh, and dropped WITH a
  // record otherwise. It used to be cancelled here unconditionally and silently.
  settlePendingRestartOnBoot(runtime)
  // The pass is over: the set is a fact about THIS recovery only.
  runtime.bootInvolved = null
  setPhase(state, 'running')
  // Never cap away recoverable work: keep every pending entry, only expire
  // finished ones by age so an unfinished backlog still recovers next boot.
  pruneSessions(state, {
    maxSessions: Infinity,
    now: Date.now(),
    maxAgeMs: 7 * 24 * 60 * 60 * 1000,
  })
  const leftover = recoverableSessions(state, { getGoal, pausedTeams: runtime.pausedTeamsForOwnership() })
  if (leftover.length > 0) {
    log.warn('recovery left sessions pending after the batch cap; they stay checkpointed for the next boot', {
      pending: leftover.map((entry) => entry.sessionId),
      batches: maxBatches,
      maxSessions: config.maxSessions,
    })
  }
  persistSafely(runtime)
  // THE PASS IS OVER (t61, A): the gate may decide again.
  runtime.recoveryInFlight = false
  log.info('recovery finished:', results)
  // THE TWO LISTS OF THE ANNOUNCEMENT (2026-12-13, step 5): the sessions the
  // recovery was ABOUT, and the ones it really brought back. The rule that
  // decides which is which lives in `recoveredSessionIdsOf` - one place.
  return {
    recovered: results,
    phase: 'running',
    interruptedSessions: plan.sessions.map((entry) => entry.sessionId),
    recoveredSessions: recoveredSessionIdsOf(results),
  }
}

/**
 * How long a pending restart record stays fresh enough to be finished by
 * THIS boot. A record that is older belongs to a restart of another day — it
 * stays `pending`, because that restart really was never confirmed.
 */
export const RESTART_VERDICT_FRESH_MS = 30 * 60 * 1000

/**
 * The four checks the instance that replaced the old one runs on itself.
 *
 * They answer the question the operator actually has after a restart: "did
 * the new host really come up?" — and each of them is a fact about THIS boot,
 * not about the old one:
 *
 *   - `listener` — the host listens on a known port;
 *   - `routes`  — the routes of this plugin were accepted by the web server;
 *   - `plugin`  — the plugin itself is alive in this boot;
 *   - `recovery`— the boot recovery pass finished (or was not needed).
 *
 * @param {object} runtime
 * @returns {Array<{ name: string, ok: boolean, detail: string }>}
 */
export function collectBootChecks(runtime) {
  const checks = []

  const port = Number(runtime && runtime.webPort)
  checks.push({
    name: 'listener',
    ok: Number.isFinite(port) && port > 0,
    detail: Number.isFinite(port) && port > 0
      ? 'the host listens on port ' + port
      : 'the host does not listen on a known port',
  })

  const registered = Array.isArray(runtime && runtime.registeredRoutes) ? runtime.registeredRoutes : []
  const routeErrors = Array.isArray(runtime && runtime.routeErrors) ? runtime.routeErrors : []
  checks.push({
    name: 'routes',
    ok: registered.length > 0 && routeErrors.length === 0,
    detail: registered.length === 0
      ? 'no route of this plugin was registered'
      : registered.length + ' route(s) registered'
        + (routeErrors.length > 0 ? ', ' + routeErrors.length + ' refused' : ''),
  })

  const bootId = runtime && typeof runtime.bootId === 'string' ? runtime.bootId : ''
  const toolErrors = Array.isArray(runtime && runtime.toolErrors) ? runtime.toolErrors : []
  checks.push({
    name: 'plugin',
    ok: bootId !== '' && toolErrors.length === 0,
    detail: bootId === ''
      ? 'the plugin did not register a boot id'
      : 'the plugin is alive (boot ' + bootId + ')'
        + (toolErrors.length > 0 ? ', ' + toolErrors.length + ' tool(s) failed' : ''),
  })

  const recovery = runtime && runtime.recovery && typeof runtime.recovery === 'object'
    ? runtime.recovery
    : null
  checks.push({
    name: 'recovery',
    ok: recovery === null ? false : recovery.ok === true,
    detail: recovery === null
      ? 'the boot recovery did not report anything'
      : (typeof recovery.detail === 'string' && recovery.detail !== '' ? recovery.detail : 'the boot recovery finished'),
  })

  return checks
}

/**
 * THE TWO RECORDS THAT SAY "THIS BOOT NEEDED HELP".
 *
 * WHY THIS EXISTS (2026-11-01, strict mode): a copy may be certified even when
 * the boot it came from was rescued — the evidence is kept, and the SELECTOR
 * decides later whether such a copy is good enough. But "kept" only works if
 * somebody writes the fact down, and the fact lives in the reports the two
 * restorers already leave behind:
 *
 *   - `last-rollback.json`, written by the detached watcher and by the plugin
 *     itself when it restores the profile (`rolledBack`);
 *   - `last-watchdog-report.json`, written by the watchdog v2 (`restored`).
 *
 * NEITHER FILE IS TOUCHED HERE. Changing the restore decision is a later step;
 * this only reads what the restorers already said.
 *
 * THREE ANSWERS, ON PURPOSE:
 *   true   a restore is on record and it happened during THIS restart;
 *   false  the recorders were read and none of them reports a restore — a real
 *          "no", not a shrug;
 *   null   nothing on disk can answer (no recorder has written yet, a report
 *          cannot be read, or this boot cannot say when it started). `null` is
 *          NEVER rounded down to `false`: "we do not know" is a different fact
 *          from "it did not happen", and the selector has to be able to tell
 *          them apart.
 *
 * @param {string} stateDir
 * @param {{ sinceMs?: number|null }} [options] the start of the restart that produced this boot
 * @returns {{ intervention: boolean|null, reason: string, sources: Array<object> }}
 */
export function detectBootIntervention(stateDir, { sinceMs = null } = {}) {
  const dir = typeof stateDir === 'string' ? stateDir.trim() : ''
  if (dir === '') return { intervention: null, reason: 'there is no state directory to read', sources: [] }
  // ONLY A REAL NUMBER COUNTS. `Number(null)` is 0, so a loose check would quietly
  // turn "this boot cannot say when it started" into "everything counts", and a
  // restore from last week would be reported as an intervention in this boot.
  const since = typeof sinceMs === 'number' && Number.isFinite(sinceMs) ? sinceMs : null
  const candidates = [
    {
      name: 'rollback-report',
      file: path.join(dir, ROLLBACK_REPORT_NAME),
      restored: (record) => record.rolledBack === true,
    },
  ]
  const sources = []
  for (const candidate of candidates) {
    let exists = false
    try {
      exists = fs.existsSync(candidate.file) === true
    } catch {
      exists = false
    }
    if (exists !== true) {
      sources.push({ name: candidate.name, state: 'missing', at: null, restored: false })
      continue
    }
    let record = null
    try {
      let text = fs.readFileSync(candidate.file, 'utf8')
      // Windows PowerShell writes UTF-8 with a BOM; JSON.parse rejects it.
      if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
      const parsed = JSON.parse(text)
      record = parsed && typeof parsed === 'object' ? parsed : null
    } catch {
      record = null
    }
    if (record === null) {
      // A report that exists but cannot be read is NOT "nothing happened".
      return {
        intervention: null,
        reason: 'the ' + candidate.name + ' exists but cannot be read',
        sources,
      }
    }
    const at = (() => {
      if (typeof record.at === 'string' && record.at.trim() !== '') {
        const parsed = Date.parse(record.at)
        return Number.isFinite(parsed) ? parsed : null
      }
      if (Number.isFinite(record.at)) return Number(record.at)
      return null
    })()
    sources.push({ name: candidate.name, state: 'read', at, restored: candidate.restored(record) === true })
  }
  const read = sources.filter((source) => source.state === 'read')
  if (read.length === 0) {
    // Neither recorder has written anything: nobody can say whether this boot
    // needed help, and silence must not be read as "no".
    return { intervention: null, reason: 'no restorer has recorded anything yet', sources }
  }
  const restorations = read.filter((source) => source.restored === true)
  if (restorations.length === 0) {
    return { intervention: false, reason: 'no restore was recorded for this boot', sources }
  }
  if (since === null) {
    return {
      intervention: null,
      reason: 'a restore is on record, but this boot does not know when its restart started',
      sources,
    }
  }
  // A restore from an EARLIER cycle is history, not an intervention in this one:
  // the reports are never deleted, so the time is what separates the two.
  const relevant = restorations.filter((source) => source.at === null || source.at >= since)
  if (relevant.length === 0) {
    return {
      intervention: false,
      reason: 'the recorded restore is older than this restart',
      sources,
    }
  }
  return {
    intervention: true,
    reason: 'this boot was restored by ' + relevant.map((source) => source.name).join(', '),
    sources,
  }
}

/**
 * THE FINGERPRINT OF THE CONFIGURATION THAT IS ON DISK **RIGHT NOW**.
 *
 * WHY THIS EXISTS: certifying a copy asks ONE question — "is the content in the
 * snapshot the content this boot is running?" — and the snapshot side of that
 * answer is `contentFingerprintOf(snapshotDir)`, which reads
 * `<snapshot>/config/<name>`. The LIVE profile keeps the same three files at its
 * ROOT, so that reader cannot be pointed at it; reading the live profile is what
 * turns the comparison into a physical fact instead of a guess.
 *
 * WHY THE FORMAT IS REPEATED HERE instead of imported: the input stream belongs to
 * lib/backup.js (CONFIG_FILES, each hashed as name + length + content so two
 * different name/content splits can never produce the same stream). That module
 * is not part of this change, and copying the profile into a temporary tree just
 * to reuse the reader would write to disk on every boot. The two formats are
 * therefore PINNED TO EACH OTHER BY A TEST (test/certification-wiring.test.mjs,
 * "the drift guard"): if either side ever changes, that test fails instead of the
 * comparison quietly comparing apples with oranges.
 *
 * `null` — not a digest — when there is nothing to fingerprint: an unknown profile
 * directory, or one that holds NONE of the three files. A digest over
 * "everything missing" would equal the fingerprint of an empty copy and would
 * certify a boot that proved nothing at all.
 *
 * @param {string|null|undefined} profileDir the profile whose configuration is running
 * @returns {string|null} `sha256:<hex>`, or null when nothing could be read
 */
export function profileConfigFingerprint(profileDir) {
  const dir = typeof profileDir === 'string' ? profileDir.trim() : ''
  if (dir === '') return null
  const hash = crypto.createHash('sha256')
  let read = 0
  for (const name of CONFIG_FILES) {
    let text = null
    try {
      text = fs.readFileSync(path.join(dir, name), 'utf8')
    } catch {
      text = null
    }
    if (text === null) {
      hash.update(name + '\u0000missing\u0000')
      continue
    }
    read += 1
    hash.update(name + '\u0000' + Buffer.byteLength(text, 'utf8') + '\u0000' + text)
  }
  if (read === 0) return null
  return 'sha256:' + hash.digest('hex')
}

/** The three answers to "where does the snapshot side of the comparison come from?". */
export const FINGERPRINT_SOURCES = Object.freeze({
  /** `meta.json` recorded one when the copy was taken — the original shape. */
  RECORDED: 'recorded',
  /** `meta.json` has none (the copy is older than the field), so it was computed NOW. */
  COMPUTED: 'computed',
  /** No recorded one AND none could be computed (the copy is gone / unreadable). */
  UNAVAILABLE: 'unavailable',
})

/**
 * The fingerprint state reported when the answer is `unavailable`.
 *
 * WHY A NAME OF ITS OWN instead of reusing `snapshot-missing`: the two mean
 * different things to the reader. "The snapshot has no fingerprint" is a fact
 * about an old copy; "the fingerprint could not be computed" is a fact about a
 * copy we could not read. Folding them together would report a computation
 * failure under the name of a content question — exactly what must not happen.
 */
export const FINGERPRINT_STATE_UNREADABLE = 'snapshot-unreadable'

/**
 * THE SNAPSHOT SIDE OF THE FINGERPRINT COMPARISON — recorded, computed, or nothing.
 *
 * THE RULE THE USER SETTLED (2026-11-01, 升级用户不许丢救援能力):
 *
 *   没指纹 ≠ 内容不对。A copy whose meta.json was written before fingerprints
 *   existed is NOT suspicious — nobody took its picture, that is all. The
 *   fingerprint is computed FROM the file contents, so as long as the copy is
 *   still on disk it can be taken again, right now, and then compared. What the
 *   comparison refuses is CONTENT that differs, never AGE.
 *
 * WHY COMPUTING IS THE SECOND CHOICE AND NOT THE FIRST: a recorded fingerprint is
 * evidence from the moment of the copy; a computed one is the copy describing
 * itself. So `meta.json` wins whenever it has an answer, and the computation only
 * fills the gap an old copy leaves.
 *
 * WHAT COMPUTING GIVES UP (said out loud, not hidden): the earlier rule read the
 * meta ONLY, so a copy edited after the fact could not certify itself — it would
 * show the recorded value, which no longer matched anything. With a computed
 * fallback that protection is weaker: an old copy (no recorded value) that was
 * edited after the fact now gets a fingerprint of its EDITED content, and if that
 * content also happens to be what the host is running, it certifies. Fooling it
 * takes editing the copy AND the live profile to the same content — at which
 * point "this content boots" is true anyway, which is the whole claim a
 * certification makes. The trade is deliberate: it buys back "the upgrade does
 * not take away every booted copy a user had".
 *
 * NOTHING IS WRITTEN HERE. The computed value is used for THIS decision only and
 * is never stored back into the meta: the field in `meta.json` is "what was
 * recorded when the copy was taken", and writing a value into it afterwards would
 * turn "I computed this" into "this was witnessed", which is the difference
 * between evidence and a copy vouching for itself.
 *
 * "COULD NOT COMPUTE" IS NOT "CONTENT DIFFERS": `contentFingerprintOf` always
 * returns a digest (a copy with none of the three files hashes the "missing"
 * markers), and that digest is worthless — it would equal the fingerprint of any
 * other empty copy. So the copy is checked first: an unknown / missing /
 * unreadable directory, or a `config/` in which NONE of the three files can be
 * read, is reported as `unavailable` with a reason that says the copy could not
 * be read. The caller must report it as a computation failure, never as a
 * mismatch — the two send the reader hunting for different things.
 *
 * @param {string|null|undefined} backupDir the copy this restart came from
 * @param {{ meta?: object|null }} [options] already-read meta (avoids a second read)
 * @returns {{
 *   fingerprint: string|null,
 *   source: string,
 *   computeError: string|null,
 *   readableFiles: number,
 *   reason: string|null,
 * }}
 */
export function snapshotConfigFingerprint(backupDir, { meta = null } = {}) {
  const dir = typeof backupDir === 'string' ? backupDir.trim() : ''
  const recordedMeta = meta !== null && typeof meta === 'object'
    ? meta
    : (dir === '' ? null : readBackupMeta(dir))
  const recorded = recordedMeta !== null && typeof recordedMeta.contentFingerprint === 'string'
    ? recordedMeta.contentFingerprint.trim()
    : ''
  if (recorded !== '') {
    // The original path: nothing is recomputed, nothing is second-guessed.
    // (`readableFiles: 0` here is literal: in this branch the copy is not read.)
    return {
      fingerprint: recorded,
      source: FINGERPRINT_SOURCES.RECORDED,
      computeError: null,
      readableFiles: 0,
      reason: null,
    }
  }
  const unavailable = (computeError) => ({
    fingerprint: null,
    source: FINGERPRINT_SOURCES.UNAVAILABLE,
    computeError,
    readableFiles: 0,
    reason: 'the snapshot holds no recorded contentFingerprint and no fingerprint could be computed from it either ('
      + computeError + '): this is a COMPUTATION failure — the copy could not be read, so its content was never '
      + 'compared and nothing about it is disproven',
  })
  if (dir === '') {
    return unavailable('the snapshot directory is not even named')
  }
  let stats = null
  try {
    stats = fs.statSync(dir)
  } catch (error) {
    return unavailable('the snapshot directory is missing or unreadable ('
      + String(error && error.code ? error.code : error) + ')')
  }
  if (!stats.isDirectory()) {
    return unavailable('the snapshot path is not a directory')
  }
  // One readable file is enough for a real answer; none at all is not "an empty
  // copy", it is "this is not a copy" — see the docstring.
  let readableFiles = 0
  for (const name of CONFIG_FILES) {
    try {
      fs.readFileSync(path.join(dir, CONFIG_DIR, name), 'utf8')
      readableFiles += 1
    } catch {}
  }
  if (readableFiles === 0) {
    return unavailable('none of the configuration files (' + CONFIG_FILES.join(', ') + ') could be read inside '
      + path.join(dir, CONFIG_DIR))
  }
  return {
    fingerprint: contentFingerprintOf(dir),
    source: FINGERPRINT_SOURCES.COMPUTED,
    computeError: null,
    readableFiles,
    reason: null,
  }
}

/**
 * HOW A FINGERPRINT WAS OBTAINED, said in the log line that carries the verdict.
 *
 * WHY IT MUST BE SAID: a computed value and a recorded one are the same kind of
 * string, so without this sentence a later reader cannot tell "this copy was
 * fingerprinted when it was taken" apart from "this fingerprint was taken during
 * the certification, from a copy nobody photographed". The first says the copy has
 * not been touched since; the second says what it holds NOW. Only one of those is
 * true of any given copy, and the log must not leave the reader to guess which.
 *
 * The `recorded` case adds nothing: it is the normal shape, and every existing
 * sentence already reads as if the value came from the meta.
 *
 * @param {unknown} source one of FINGERPRINT_SOURCES
 * @returns {string} a sentence to append to the reason, or an empty string
 */
export function fingerprintSourceNote(source) {
  if (source === FINGERPRINT_SOURCES.COMPUTED) {
    return ' (the snapshot side was COMPUTED just now from the copy\'s own config/: its meta.json has no '
      + 'contentFingerprint, so this fingerprint describes what the copy holds NOW, not what was recorded when '
      + 'it was taken)'
  }
  return ''
}

/**
 * Finish the durable restart record.
 *
 * The instance that replaced the old one reads the `pending` record, runs the
 * four boot checks and writes the final verdict (`ok` / `failed`) with the
 * time it verified itself and how long the whole restart took.
 *
 * Nothing is written when there is no pending record (this boot was not the
 * result of a restart) or when the pending record belongs to another day.
 *
 * CERTIFICATION IS PART OF THIS: when all four checks passed, the snapshot the
 * pending record points at is a candidate — and it is promoted only if its
 * `contentFingerprint` EQUALS the fingerprint of the configuration this boot is
 * running (`profileConfigFingerprint`). A difference means the disk was written to
 * between the two boots (restore / hand edit / another writer), so this boot proved
 * other content and the snapshot stays unproven.
 *
 * A copy older than the fingerprint field is NOT refused for being old: its
 * fingerprint is COMPUTED from the copy's own `config/` (`snapshotConfigFingerprint`)
 * and then compared exactly like a recorded one. 没指纹 ≠ 内容不对 — 老备份只是当初
 * 没拍照，补拍一张再比；不补，升级一次就把用户手里那份能回退的备份全收走了。 What still
 * refuses is CONTENT that differs, and a reference that cannot even be computed
 * (missing / unreadable copy), which is reported as a computation failure — never
 * as a mismatch. The computed value is NOT written back into the meta.
 *
 * @param {object} runtime
 * @param {{ timeoutMs?: number, now?: number, sleep?: Function }} [options]
 * @returns {Promise<object|null>} the record that is on disk now
 */
export async function verifyRestartBoot(runtime, options = {}) {
  const log = runtime.log
  const stateDir = path.dirname(runtime.stateFile)
  // BOOT-2 (issue #12): ONLY the record that existed when this boot started may
  // be settled here. Re-reading the file at verification time let a boot
  // "verify" a pending record its own restart attempt had just written — the
  // other half of the false success. `pendingVerdictAtBoot === null` means this
  // boot was not preceded by a pending restart: there is nothing to settle, and
  // a record written later must stay untouched.
  // Runtimes built by createRuntime / apply ALWAYS carry the property (even when
  // it is null). Only a hand-made runtime object that never declares it (old
  // callers and plain test doubles) falls back to the file it was recorded next to.
  const snapshotDeclared = runtime !== null && typeof runtime === 'object'
    && Object.prototype.hasOwnProperty.call(runtime, 'pendingVerdictAtBoot')
  const pending = snapshotDeclared ? runtime.pendingVerdictAtBoot : readRestartVerdict(stateDir)
  if (pending === null || pending === undefined) return null
  if (pending.result !== RESTART_RESULTS.PENDING) return pending
  const now = typeof options.now === 'function' ? options.now : () => Date.now()
  const timeoutMs = Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0
    ? Math.trunc(Number(options.timeoutMs))
    : 15000
  const sleep = typeof options.sleep === 'function' ? options.sleep : recoveryDelay
  const started = now()
  // The web server may still be coming up: the checks need its port and its
  // routes, so they wait — but only for a bounded while.
  while (now() - started < timeoutMs) {
    const port = Number(runtime.webPort)
    const registered = Array.isArray(runtime.registeredRoutes) ? runtime.registeredRoutes.length : 0
    if (Number.isFinite(port) && port > 0 && registered > 0) break
    await sleep(250)
  }
  const checks = collectBootChecks(runtime)
  // BOOT-3/BOOT-4 (issue #12): the verdict is `ok` ONLY when THIS boot can be
  // proven to be a replacement process (both boot ids known and different) AND
  // all four startup checks ran and passed. Same process / unknown identity is
  // `failed` with its own reason — never ok, never certified.
  const verification = decideBootVerification({
    bootId: runtime.bootId ?? null,
    previousBootId: pending.previousBootId ?? null,
    checks,
  })
  const previousBootId = typeof pending.previousBootId === 'string' && pending.previousBootId !== ''
    ? pending.previousBootId
    : null
  const verifiedAt = now()
  const record = runtime.recordRestartVerdict({
    // THE MAIN FLOW'S OWN FACTS ARE CARRIED, NOT REBUILT (2026-11-07, task t44).
    // The instance that carried out this restart wrote `branch`, `executionEntered`
    // and the comparison's reason; this write only finishes the verdict. Passing
    // them again — from the record that is already on disk — is what stops the
    // 320 MB / 7.9 s backup from being displayed as "executionEntered: false".
    branch: pending.branch ?? null,
    branchReason: pending.branchReason ?? null,
    branchGeneration: pending.branchGeneration ?? null,
    branchTrail: Array.isArray(pending.branchTrail) ? pending.branchTrail : [],
    branchWarning: pending.branchWarning ?? null,
    executionEntered: pending.executionEntered === true,
    compareReason: pending.compareReason ?? null,
    compareDifferences: Array.isArray(pending.compareDifferences) ? pending.compareDifferences : [],
    settledBy: 'boot-recovery',
    result: verification.result,
    verifiedAt,
    durationMs: pending.startedAt !== null ? Math.max(0, verifiedAt - pending.startedAt) : null,
    bootId: runtime.bootId,
    previousBootId,
    checks,
    reason: verification.reason,
  })
  if (record !== null) {
    if (verification.ok === true) {
      log.warn('the new instance verified itself:', { durationMs: record.durationMs, checks })
      // THIS SNAPSHOT HAS NOW PROVEN IT BOOTS — but "it boots" is the verdict of
      // THIS restart, and certification is a DIFFERENT question (2026-11-01):
      // it may only happen when this boot ran on EXACTLY the content the snapshot
      // holds. `decideBootCertification` answers that one, and it refuses a list
      // that is merely non-empty: a boot that skipped the checks proves nothing
      // about the configuration.
      const snapshotDir = pending && pending.snapshot && typeof pending.snapshot.dir === 'string'
        ? pending.snapshot.dir
        : ''
      if (snapshotDir !== '') {
        // THE TWO FINGERPRINTS, both obtained HERE, from the two places that really
        // hold them:
        //   - the snapshot side: what its meta.json RECORDED when the copy was
        //     taken — and, for a copy older than that field, one COMPUTED from the
        //     copy's own `config/` right now (`snapshotConfigFingerprint`).
        //     没指纹 ≠ 内容不对：升级上来的老备份不是可疑，只是当初没拍照；文件还在，
        //     就能补拍一张再比。不给它补，等于升级一次就把用户那份能回退的备份全收走。
        //     代价（现算放弃了「事后被改过的副本不能自证」这层防护）写在
        //     `snapshotConfigFingerprint` 的注释里，那里是唯一的出处。
        //   - the current side is the configuration on disk in this very boot.
        const side = snapshotConfigFingerprint(snapshotDir)
        if (side.source === FINGERPRINT_SOURCES.UNAVAILABLE) {
          // 「算不出来」不是「内容不一致」，这句话必须说准：报成不一致，读日志的人
          // 会去查「谁改过这次配置」；真正的事实是这份副本读不出来了（目录没了、
          // config/ 读不出文件）。两件事让人去查的地方完全不同。
          log.warn('the snapshot of this restart stays UNPROVEN: ' + side.reason, {
            dir: snapshotDir,
            fingerprintState: FINGERPRINT_STATE_UNREADABLE,
            fingerprintSource: side.source,
            computeError: side.computeError,
          })
        } else {
          const liveProfileDir = runtime.profileDir && typeof runtime.profileDir.dir === 'string'
            ? runtime.profileDir.dir
            : ''
          const currentFingerprint = profileConfigFingerprint(liveProfileDir)
          const decision = decideBootCertification(checks, {
            snapshotFingerprint: side.fingerprint,
            currentFingerprint,
            bootId: runtime.bootId ?? null,
            previousBootId,
          })
          // Said in the reason itself, so the log line names how the snapshot side
          // was obtained: `recorded` (taken when the copy was made) or `computed`
          // (taken just now, from a copy that never had one).
          const sourceNote = fingerprintSourceNote(side.source)
          if (decision.certified !== true) {
            // NOTHING is promoted and the meta is NOT touched — including in the
            // computed case: the value computed for THIS comparison is not stored
            // back into the copy's meta (see `snapshotConfigFingerprint`).
            log.warn('the snapshot of this restart stays UNPROVEN: ' + decision.reason + sourceNote, {
              dir: snapshotDir,
              fingerprintState: decision.fingerprintState,
              fingerprintSource: side.source,
              // SHORT VALUES ONLY: the point is "which one differs from which",
              // and twelve characters say that without flooding the log.
              snapshotFingerprint: shortFingerprint(decision.snapshotFingerprint),
              currentFingerprint: shortFingerprint(decision.currentFingerprint),
              failed: decision.failed,
              missing: decision.missing,
              extraFailed: decision.extraFailed,
            })
          } else {
            // 为什么 `intervention` 继续写、但**不再参与判据**（真机证据，2026-11-01）：
            // 兜底那份 `2026-11-01T12-04-33-777Z` 的 meta 里 `intervention=false`，可那次
            // 宿主其实是先被还原过才起来的 —— 说明「谁介入过」这件事**检测不准**（没检测到
            // 不等于没发生）。而「这次启动跑的配置 == 快照里那份」是当场能算的硬事实，所以
            // 判据换成指纹比对；intervention 只留作事后排查的线索，写而不判。
            // 也正因如此：指纹一致 + 四检全过才会走到这里，restore 改过盘就一定不一致。
            const intervention = detectBootIntervention(stateDir, { sinceMs: pending.startedAt })
            const promoted = markKnownGood(snapshotDir, {
              // THE FACTS, NOT A VERDICT (user decision, 2026-11-02): that boot came
              // up, it was running exactly the content this copy holds, and the four
              // startup checks are what looked at it. "插件可用" is not one of those
              // three answers, and the record no longer pretends to give it.
              observedBy: BOOT_OBSERVATIONS.STARTUP_CHECKS,
              hostStarted: true,
              contentMatched: decision.fingerprintsEqual === true,
              // DID ANY PLUGIN FAIL TO LOAD on that boot: the `plugin` check is the
              // one that carries it, and this promotion only runs when every check
              // passed — so the honest answer here is an empty list, not "unknown".
              // (It is recorded anyway, so a future boot that reports failures has
              // somewhere to put them instead of a field nobody writes.)
              loadFailures: checks
                .filter((check) => check.name === 'plugin' && check.ok !== true)
                .map((check) => ({ plugin: null, version: null, error: check.detail })),
              // The content that was PROVEN is the fingerprint that was compared —
              // recorded in the meta, or computed from the copy when the meta had
              // none. This is the "补封条" channel: an OLD copy whose meta recorded
              // no fingerprint gets one computed from its own `config/` and is then
              // recorded exactly like a fresh one, so an upgrade does not take away
              // the copies a user already had. What it never does is record a copy
              // whose content did NOT match: `decideBootCertification` refuses those.
              contentFingerprint: decision.snapshotFingerprint,
              contentScope: contentScopeOf(snapshotDir),
              intervention: intervention.intervention,
            })
            log.info('the snapshot of this restart is recorded as booted: the four startup checks passed and this boot runs exactly the snapshot content' + sourceNote, {
              dir: snapshotDir,
              promoted: promoted.promoted,
              certifiedBy: decision.certifiedBy,
              certificationEvidence: decision.certificationEvidence,
              fingerprintSource: side.source,
              contentFingerprint: shortFingerprint(decision.snapshotFingerprint),
              intervention: intervention.intervention,
              interventionReason: intervention.reason,
              // Said out loud so nobody re-reads this line as "the intervention was
              // checked": it is recorded, it is not part of the decision any more.
              interventionUsedAsEvidence: false,
            })
          }
        }
      }
    } else {
      log.error('the new instance did NOT come up cleanly:', {
        durationMs: record.durationMs,
        failed: verification.failed,
        missing: verification.missing,
        identityState: verification.identityState,
        reason: verification.reason,
        checks,
      })
      // BOOT-5: a failed verification is the terminal state of the request this
      // pending record belongs to. A same-process / unknown identity must never
      // leave the request at `issued` or turn it into `succeeded`.
      recordBootRequestFailed(runtime, pending, verification.reason || 'the boot verification failed')
    }
  }
  return record
}

/**
 * BOOT-5: mark the request this pending verdict belongs to as `failed`.
 * Only touches the request record when it is the SAME request (generation /
 * requestedAt) — a pending record of another cycle must not rewrite today's
 * request. Runtimes without the writer (plain test doubles) are left alone.
 */
function recordBootRequestFailed(runtime, pending, reason) {
  if (!runtime || typeof runtime.recordRestartRequestFate !== 'function') return null
  try {
    const stateDir = path.dirname(runtime.stateFile)
    const onDisk = readRestartRequestRecord(stateDir)
    if (onDisk === null) return null
    const generationOk = pending.generation === null || pending.generation === undefined || onDisk.generation === pending.generation
    const requestedOk = pending.requestedAt === null || pending.requestedAt === undefined || onDisk.requestedAt === pending.requestedAt
    if (!generationOk || !requestedOk) return null
    const restart = {
      generation: pending.generation ?? onDisk.generation,
      requestedAt: pending.requestedAt ?? onDisk.requestedAt,
      attempt: Number.isFinite(onDisk.attempts) ? onDisk.attempts : 0,
      requesters: Array.isArray(onDisk.requesters)
        ? onDisk.requesters.map((id) => ({ sessionId: id }))
        : [],
    }
    return runtime.recordRestartRequestFate(RESTART_REQUEST_STATES.FAILED, {
      reason: String(reason ?? 'the boot verification failed'),
      by: 'boot-recovery',
      restart,
    })
  } catch {
    return null
  }
}

/** Promise-based pause used by boot recovery (batching + resolveAgent retries). */
function recoveryDelay(ms) {
  const wait = Number.isFinite(ms) && ms > 0 ? ms : 0
  if (wait === 0) return Promise.resolve()
  return new Promise((resolve) => {
    setTimeout(resolve, wait)
  })
}

/** Persist without letting a checkpoint failure escape into the boot path. */
function persistSafely(runtime) {
  try {
    runtime.persist()
  } catch {}
}

/**
 * THE CLAIMS THAT SAY "THE RESTART IS IN THE QUEUE".
 *
 * They are the router's words. When the request is only WRITTEN DOWN - the
 * hand-over has not been carried out yet - they are the one thing in the
 * answer that is not true, so they are taken out rather than contradicted.
 *
 * THE LONGER PHRASES COME FIRST: "直接排队重启，一次就到位" contains the
 * shorter "直接排队重启", and the longer one is the whole sentence.
 */
const QUEUED_CLAIMS = Object.freeze([
  `${RESTART_QUEUED_TEXT}。`,
  `${RESTART_QUEUED_TEXT}；`,
  RESTART_QUEUED_TEXT,
  '直接排队重启，一次就到位。',
  '直接排队重启，一次就到位',
  '这一档就是直接排队重启。',
  '直接排队重启',
])

/**
 * TAKE THE "THE RESTART IS QUEUED" CLAIM OUT OF A SENTENCE.
 *
 * THE CLAIM LEAVES A HOLE, AND THE HOLE GETS A FULL STOP (2026-12-08, review
 * N2): without it the two sentences around the claim end up glued together
 * with a space ("…换不掉这份清单 你报告的改动：…"), which reads as one
 * unfinished sentence.
 *
 * @param {unknown} text the sentence
 * @returns {string} the sentence without the claim
 */
function stripQueuedClaim(text) {
  if (typeof text !== 'string' || text === '') return ''
  let out = text
  for (const claim of QUEUED_CLAIMS) {
    const escaped = claim.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    out = out.replace(new RegExp(`[，；、]?${escaped}[，；。、]?`, 'g'), '。')
  }
  return out
    .replace(/。\s*。/g, '。')
    .replace(/([：，、；])\s*。/g, '$1')
    .replace(/。{2,}/g, '。')
    .replace(/[；，、]{2,}/g, '；')
    .replace(/\s{2,}/g, ' ')
    .replace(/^[；，、。：\s]+/, '')
    .replace(/[；，、：\s]+$/, '')
    .trim()
}

/**
 * TWO SENTENCES, ONE ANSWER.
 *
 * @param {unknown} first the first sentence
 * @param {unknown} second the second sentence
 * @returns {string}
 */
function joinText(first, second) {
  const a = typeof first === 'string' ? first.trim() : ''
  const b = typeof second === 'string' ? second.trim() : ''
  if (a === '') return b
  if (b === '') return a
  return `${a} ${b}`
}

/**
 * THE ANSWER OF AN ANSWER THAT WAS HANDED OVER (2026-12-08).
 *
 * The apply router answers "a restart is queued" - and that is the truth
 * either way: the request is on the disk and the running instance queues it.
 * But the reader has to know WHO queued it: the instance that is still
 * running took it over, or it is still waiting to be taken over.
 *
 * THE WORDING NEVER SAYS "FAILED" AND NEVER ASKS FOR ANOTHER CALL: the
 * request is not lost, and asking again would only queue it twice. That is
 * the whole point of the hand-over - the sentence "the restart did not go
 * through, call it again" is exactly what froze the queue for thirteen
 * minutes on 2026-12-08.
 *
 * ONE SENTENCE REPLACES THE OTHER, NEVER BOTH (2026-12-08, review F3b):
 *
 *   - "已排队重启，将在所有会话空闲时执行" says the request is IN the queue.
 *   - "已写入待升级记录，运行中的实例会在下一个检查点接手" says the request is
 *     only WRITTEN DOWN.
 *
 * An answer that says both is a contradiction, and the model repeats the
 * answer to the user. So when the hand-over was carried out, the router's
 * sentence stays (the restart really is queued) and the hand-over says who
 * queued it; when it was NOT carried out, the router's sentence is REPLACED
 * by the hand-over's, because the request is not in the queue yet.
 *
 * @param {object} answer the answer of the apply router
 * @param {{ consumed?: boolean }|null} escalation the hand-over, if there was one
 * @returns {object} the answer, with the hand-over said out loud
 */
export function describeEscalationAnswer(answer, escalation) {
  if (escalation === null || escalation === undefined) return answer
  if (answer === null || typeof answer !== 'object') return answer
  const consumed = escalation.consumed === true
  const note = consumed
    ? '运行中的实例已经接手了这次排队重启。'
    : '已写入待升级记录，运行中的实例会在下一个检查点接手，这次排队重启不会丢。'
  const reason = consumed
    ? joinText(answer.reason, note)
    : joinText(stripQueuedClaim(answer.reason), note)
  const nextStep = consumed
    ? joinText(answer.nextStep, note)
    : joinText(stripQueuedClaim(answer.nextStep), note)
  return { ...answer, reason, nextStep }
}

/**
 * BUILD the model-facing lifecycle tools — the definitions themselves, without
 * registering anything.
 *
 * It is a separate function for one reason: a tool's output schema is STRICT
 * (`additionalProperties: false`), and a single key the schema does not name
 * makes the whole return value invalid — the host then answers the model with
 * "tool returned invalid output" while the action itself already happened (see
 * the restart handler below; that is exactly the bug this split lets a test
 * pin down). The test drives these definitions directly and compares every key
 * `execute()` returns with the declared `properties`, so "returned a field and
 * forgot to declare it" fails in CI instead of in front of the user.
 *
 * @param {object} runtime the runtime `createRuntime` returned.
 * @param {object} config the normalized plugin config.
 * @returns {object[]} the tool definitions, in registration order.
 */
export function buildLifecycleTools(runtime, config) {
  const log = runtime.log

  const definitions = []

  /**
   * Collect one tool definition (registration happens in `registerTools`).
   *
   * The definition is RETURNED, so one tool can call another tool's own body:
   * `continuum_apply` queues its restart through the restart handler's
   * implementation instead of keeping a second copy of it (two copies of the
   * restart path are two places to forget the goal-disarming).
   */
  const tool = (definition) => {
    definitions.push(definition)
    return definition
  }

  /**
   * A handler that is NOT a model-facing tool.
   *
   * It has the same shape (so it can be called the same way), but it never
   * reaches `definitions`, so the host never registers it and the model never
   * sees it. Its name is deliberately NOT a `continuum_` name: nothing that
   * reads the tool list can mistake it for a tool the model may call.
   */
  const internalTool = (definition) => definition

  const textOutput = (schema, render) => ({ schema, render })

  /**
   * The blocking sessions with the reason each one blocks: a session that is
   * held by an armed goal reports `goal-active`, a goal whose round budget is
   * used up reports `goal-exhausted`, and the original busy reason is kept as
   * `busyReason`.
   */
  const blockingDetails = (blockedBy) => goalAwareBlockingDetails(runtime, blockedBy)

  /** The goals this plugin parked, with the outcome of the resume. */
  const parkedGoalDetails = () => parkedGoalList(runtime)

  /**
   * THE LAST CONCLUSION OF THE APPLY TOOL, WITH THE DIAGNOSIS (2026-12-13,
   * restart cycle, step 4).
   *
   * The record on the disk says what the last `continuum_apply` did. The
   * diagnosis says whether that record is still about the RUNNING instance: a
   * record whose plugin uid is not the running one was written by an instance
   * that is gone, and reading it as "what just happened" would be reading
   * somebody else's conclusion.
   *
   * @returns {object|null}
   */
  const lastApplyReport = () => {
    try {
      const stateDir = path.dirname(runtime.stateFile)
      const read = readLastApply(stateDir)
      // NOTHING TO REPORT IS AN EMPTY OBJECT, NOT NULL: the schema of this
      // tool is strict, and `null` is not an object. An empty object says
      // "there is no conclusion yet" just as well.
      if (!read.ok || read.record === null) return {}
      const stale = staleSnapshotOf(read.record, {
        pluginUid: runtime.pluginUid(),
        bootId: runtime.bootId,
      })
      return { ...read.record, stale: stale.stale, staleReason: stale.reason }
    } catch (error) {
      log.warn('the last apply conclusion could not be read:', String(error))
      return {}
    }
  }

  // THE RESTART HANDLER IS NOT A TOOL ANY MORE (2026-12-06): the model asks
  // for a restart through `continuum_apply` (mode=restart, or the automatic
  // routing), so a separate `continuum_restart` tool would be a second door
  // to the same door - and two doors to one door is how an agent ends up
  // asking the wrong one.
  //
  // The BODY is kept, because `continuum_apply` queues its restart through the
  // very same implementation (the goal-disarming, the checkpoint write and the
  // queued record all live there). One restart path, not two.
  const restartTool = internalTool({
    name: 'internal-restart',
    description:
      'Ask DeepSeek Harness to restart gracefully: the restart waits until EVERY conversation is idle '
      + '(no running turn and no queued inbox work, other sessions, subagents and teammates included) and '
      + 'the host has been quiet for settleMs (default 2000 ms); a pending restart waits for that gate '
      + 'and has NO deadline (forceRestartWhenBusy interrupts a running conversation instead). '
      + 'forceRestartWhenBusy is enabled, otherwise the restart keeps waiting for the other conversations. '
      + 'Other conversations are never killed mid-turn: the detached helper re-checks this idle gate '
      + 'over loopback immediately before it kills the process. After the restart this '
      + 'plugin resumes this session and continues the work automatically. A goal-driven session is '
      + 'DISARMED before the restart (pass parkGoals:false to turn that off): disarming only removes the '
      + 'process-local continuation authority, so the round that is running right now still finishes normally '
      + '(no turn is cancelled and nothing is lost), no new round starts, and after the restart the goal is '
      + 're-armed and continues. A goal whose round budget is spent cannot be continued and is reported '
      + 'instead. '
      // NOTHING ABOUT "WRITE IT DOWN FIRST" BELONGS HERE (2026-12-07). This
      // definition is INTERNAL: it is never registered as a tool, so no model
      // ever reads this string, and a restart never wipes the work anyway -
      // the plugin resumes the session and continues it automatically. The
      // paragraph that used to sit here told the model to dump its findings to
      // disk before restarting; it did not affect behaviour (nothing reads it)
      // but it is the exact text that led someone to believe a restart
      // interrupts the work. Deleted rather than left to confuse the next
      // reader.
      + 'Write your final message '
      + 'in this turn, then stop calling tools — the restart fires as soon as the turn goes idle. '
      + 'Use it only when a restart is genuinely required (for example to load an installed plugin update).',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        reason: { type: 'string', description: 'Why the restart is needed; recorded in the checkpoint and shown in the log.' },
        resume: { type: 'boolean', description: 'Resume this session after the restart (default true).' },
        defer_seconds: { type: 'number', description: 'Optional extra seconds to wait before the first idle check.' },
        parkGoals: { type: 'boolean', description: 'Disarm the goal of a goal-driven session before the restart (default true). Disarming keeps the durable goal active and lets the current round finish; after the restart the goal is re-armed and continues. With false no goal is disarmed, so a goal-driven session may keep the restart waiting.' },
        // THE LEDGER OF THE CYCLE (2026-12-13, restart cycle, step 3): what the
        // process still owes, in the ledger's shape. It is written into the
        // cycle, so `continuum_status` can report it - and so the next call
        // can tell this process' debt from the debt of another session.
        needsProcess: { type: 'array', items: { type: 'object' }, description: 'What this process still owes (the ledger entries of the restart cycle).' },
      },
    },
    output: textOutput(
      {
        type: 'object',
        additionalProperties: false,
        required: ['accepted', 'generation', 'phase', 'willResume'],
        properties: {
          accepted: { type: 'boolean' },
          generation: { type: 'integer' },
          phase: { type: 'string' },
          willResume: { type: 'boolean' },
          // WHAT HAPPENED TO THE REQUEST (queued / deferred / cancelled), in
          // the words the record uses — the same value `continuum_status`
          // reports below.
          //
          // IT MUST BE DECLARED HERE, and this is the whole point of the
          // entry: a tool output schema is STRICT (`additionalProperties:
          // false`), so ONE key the schema does not name makes the ENTIRE
          // return value invalid. `execute()` below has returned
          // `restartRequest` since the request record was introduced, but the
          // schema never learned about it — so every successful call answered
          // "tool returned invalid output" while the restart itself went
          // through. That is the worst shape a bug can take: the error reads
          // as "the action did not happen", the caller retries or works
          // around it, and the action HAS happened. More keys will be added to
          // this answer over time; whoever adds one adds it here too.
          //
          // `null` is allowed even though `restartRequestInfo()` always
          // answers with an object today ("state: none" IS an answer, not a
          // missing value): it is the honest type of the field, and a stricter
          // one would only wait for the day a helper starts answering null.
          // This dialect has no `type: [...]` unions, hence the `oneOf`.
          restartRequest: { oneOf: [{ type: 'object' }, { type: 'null' }] },
          note: { type: 'string' },
        },
      },
      (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    ),
    execute(args = {}, exec) {
      const state = runtime.state
      const now = Date.now()
      const agent = exec && exec.agent
      // THE REQUESTER IS THE ROOT CONVERSATION (2026-12-13, restart cycle).
      //
      // A delegated child has no inbox of its own: the host refuses it with
      // `session/agent-busy: ... is owned by subagent routing`, so a child id
      // in the resume list is a session that can never be woken. The root
      // conversation the child belongs to is the requester instead -- and when
      // the root cannot be told, NOBODY is registered (the answer below says
      // so: `willResume` is false).
      const sessionId = rootSessionIdOf(agent, runtime.sessionIdentityOf)
      const resume = args.resume !== false
      const parkGoals = args.parkGoals !== false
      requestRestart(state, {
        reason: typeof args.reason === 'string' && args.reason.trim() !== '' ? args.reason.trim() : 'agent requested restart',
        bySessionId: sessionId,
        resume,
        parkGoals,
        now,
        // THE IDENTITY SEAM (2026-12-13, review F8): the checkpoint asks it
        // whether a session is a delegated child.
        resolveSession: runtime.sessionIdentityOf,
        // THE LEDGER OF THE CYCLE (2026-12-13, restart cycle, step 3): what
        // the process still owes, written into the cycle that is opened here.
        needsProcess: Array.isArray(args.needsProcess) ? args.needsProcess : null,
        reportedBy: sessionId,
      })
      // THE REQUESTER'S GOAL GOES NOW, not when the gate opens (2026-11-02).
      //
      // A goal-driven session starts its next round a few seconds after the
      // last one ended, so the settle window never fills and "wait until every
      // conversation is idle" waits for ever (real reading: 39 minutes,
      // `attempts: 0`). Taking the goal away HERE removes the authority that
      // starts round N+1; the round that is running still finishes normally.
      //
      // Nothing happens for a session without a goal (the helper answers
      // `no-goal`), and `parkGoals: false` still means "do not touch goals".
      // THE CYCLE IS ON THE RECORD NOW. EVERYTHING BELOW IS DECORATION
      // (2026-12-13, t15 — review t14 F-B).
      //
      // Up to here the restart is TAKEN: `requestRestart` has written the cycle
      // and moved the generation, so the restart WILL happen. Everything below
      // that point is bookkeeping around it - a goal to disarm, a session to
      // mark, a stage to draw, a record to write - and EVERY one of those used
      // to be able to throw out of this body. A throw there did not undo the
      // restart (it was already queued); it answered "the restart did not get
      // queued", left the caller to retry, and the hosted instance showed the
      // result: four failed answers, four generations, no explanation.
      //
      // So each step is fenced on its own: a failing step is logged and the
      // next one still runs, and the answer below is ALWAYS `accepted: true`
      // because the restart really was accepted.
      const step = (what, run) => {
        try {
          return run()
        } catch (error) {
          log.warn(`the restart is queued, but "${what}" failed:`, String(error))
          return undefined
        }
      }
      const queuedDisarm = parkGoals === true && sessionId
        ? (step('disarm the goal of the requester', () => runtime.disarmQueuedRestartGoals([sessionId], { reason: 'restart-queued' })) ?? { disarmed: [], reported: [] })
        : { disarmed: [], reported: [] }
      if (Array.isArray(queuedDisarm.disarmed) && queuedDisarm.disarmed.length > 0) {
        for (const item of queuedDisarm.disarmed) {
          log.info(`goal ${item.goalId} of session ${item.sessionId} is disarmed while the restart waits: no new round starts, the running one still finishes`)
        }
      }
      if (sessionId && resume) {
        step('mark the requester as pending resume', () => {
          const entry = sessionEntry(state, sessionId)
          markPendingResume(state, {
            sessionId,
            reason: 'agent-requested restart',
            goalId: entry && entry.goal ? entry.goal.goalId : undefined,
            now,
          })
        })
      }
      // EVERY OTHER CONVERSATION RUNNING RIGHT NOW MUST BE MARKED TOO (incident
      // 2026-11-11, fixed here). Only the session that ASKED for the restart used
      // to be marked. The others relied on `beginBoot()` converting a session it
      // already knew about into `pendingResume` — but a session the checkpoint has
      // no entry for is invisible to that loop, so the restart killed it and it was
      // NEVER woken again. With `forceRestartWhenBusy` on this is the common case,
      // not an edge case: the whole point of forcing is that other conversations
      // are running when the restart lands. Those were the ones the user then had
      // to revive by hand, by typing a fresh message.
      //
      // Marking them here is what makes the history honest: requesting the
      // restart is the consent to interrupt, so every session that will be
      // interrupted is written down BEFORE anything is killed.
      //
      // BUT ONLY THE SESSION THAT ASKED CONTINUES (bug, 2026-11-23). Queuing
      // every one of them for recovery (what this code did up to 0.9.13) turned
      // a harmless request into a wake-up call: the idle gate then waits for
      // these very conversations to finish, so by the time the host was killed
      // they had COMPLETED their turn — and the continuation message made them
      // start a fresh round nobody asked for. The user reported it with a
      // session that had been idle for two minutes when the restart ran.
      //
      // So a bystander is RECORDED as interrupted (visible in continuum_status)
      // and nothing more: `pendingResume` stays false, the boot recovery leaves
      // it quiet. The requester keeps the resume path it always had.
      //
      // THE HAND-OVER PATH USES THE VERY SAME FUNCTION (2026-12-08, review
      // F4): it queues the same restart, so it has to record the same
      // bystanders - one implementation, so the two cannot drift apart.
      step('record the other running conversations', () => runtime.markBystanderConversations(sessionId, now))
      if (typeof args.defer_seconds === 'number' && Number.isFinite(args.defer_seconds) && args.defer_seconds > 0) {
        step('apply the deferral', () => {
          state.restart.requestedAt = now + Math.min(args.defer_seconds, 3600) * 1000
        })
      }
      // THE FIRST STAGE, RIGHT NOW — not when the backup starts. The interface
      // polls this out of the state route, so the click produces a visible
      // answer in well under a second.
      step('draw the first stage of the restart', () => {
        runtime.markRestartStage('waiting', { blocked: countBlockerTasks(runtime.gate().blockedBy) })
      })
      step('write the checkpoint', () => runtime.persist())
      // The accepted request lands in the record at once (queued + the deadlines
      // of the gate), so the tool's answer and the file say the same thing.
      step('record the fate of the request', () => runtime.recordRestartRequestFate(RESTART_REQUEST_STATES.QUEUED, {
        reason: typeof args.reason === 'string' && args.reason.trim() !== '' ? args.reason.trim() : 'agent requested restart',
        by: 'tool:restart',
        extra: { sessionId: sessionId || null },
      }))
      step('start polling for the idle gate', () => runtime.startPolling())
      log.info('restart requested', { generation: state.generation, sessionId, resume, parkGoals })
      return {
        accepted: true,
        generation: state.generation,
        phase: state.phase,
        // WILL THIS SESSION COME BACK? (2026-12-13, restart cycle, step 2)
        //
        // THE ONE FUNCTION ANSWERS IT (`willBeResumed`): the requester list is
        // the registry, and a session that is in it is a session the boot will
        // wake. So this field and `continuum_status`'s `youWillBeResumed` are
        // the same fact, read the same way - they cannot disagree.
        willResume: willBeResumed(state, sessionId),
        // WHAT HAPPENS NEXT, in the words the record uses: a request is not a
        // restart yet — it is queued until the idle gate allows it.
        restartRequest: runtime.restartRequestInfo(),
        note: parkGoals
          ? 'The restart runs at the next safe point (all agents idle). Keep this reply short; the session resumes afterwards.'
          : 'The restart runs at the next safe point (all agents idle), but no goal is parked: a goal-driven session keeps its own agent busy and may therefore keep the restart waiting.',
      }
    },
  })

  // THE INTERNAL RESTART HANDLER IS REACHABLE FROM A TEST (2026-12-06).
  //
  // It is NOT a model-facing tool: the model asks for a restart through
  // `continuum_apply`, which always takes the DEFAULT path (`resume:true`,
  // `parkGoals:true`, no defer). But the capabilities this body carries
  // (`resume:false`, `defer_seconds`) are real and have to stay reachable -
  // a capability nobody can reach is a capability nobody can keep alive.
  //
  // `apply()` hands the runtime back for exactly this kind of use ("the
  // runtime is handed back so a test can look at - and drive - the very
  // object the routes use"), and nothing in the plugin system reads this
  // property. It changes no behaviour: the handler is the same object the
  // plugin already calls.
  runtime.internalRestartTool = restartTool

  /**
   * THE TWO FACTS ABOUT A SESSION AND THE PENDING RESTART (2026-12-13, step 2).
   *
   * `youWillBeResumed` is the answer of the ONE function that knows
   * (`willBeResumed`): this session is registered for the pending restart, so
   * the boot recovery will wake it. `resumeHint` says what to do when the
   * answer is no.
   *
   * THE SAME FUNCTION ANSWERS BOTH (the pill's waiters, the boot recovery and
   * this report), so the report cannot contradict the boot.
   *
   * @param {object} state
   * @param {object} entry the session entry
   * @returns {{ youWillBeResumed: boolean, resumeHint: string }}
   */
  const resumeFacts = (state, entry) => {
    const sessionId = entry && typeof entry.sessionId === 'string' ? entry.sessionId : ''
    const youWillBeResumed = willBeResumed(state, sessionId)
    return {
      youWillBeResumed,
      resumeHint: youWillBeResumed
        ? '重启之后这个会话会自动继续。'
        : '这次重启不会自动继续这个会话：重启之后要接着说，请重新发一条消息。',
    }
  }

  tool({
    name: 'continuum_status',
    description:
      'Report the dsh-autorestart lifecycle: whether a restart is pending, which sessions were '
      + 'checkpointed as interrupted or continuation-pending, why each blocking session blocks '
      + '("goal-active" = an armed goal keeps it busy, "goal-exhausted" = its goal can no longer be '
      + 'resumed), the goals this plugin disarmed, how long the host has been quiet and how long '
      + 'the grace window is (the extra wait after the last conversation finished, for work other '
      + 'plugins queue with a timer), the last recovery action/detail per session, '
      + 'whether a session was handed off to a fresh session (target session id and time) or is over '
      + 'the model context window (such a session is never auto-resumed), whether the pre-restart '
      + 'backup also snapshots the installed plugins (backupIncludePlugins), the '
      + 'resolved state-file path, and the detected restart environment. '
      // WHAT THE READER OWNS TO KNOW (2026-12-13, step 6): the answer says
      // whether the pending restart will wake THIS session, so the reader does
      // not have to guess it from the restart being pending.
      + 'Per session it also says `youWillBeResumed` (whether the pending restart will wake that session) '
      + 'and `resumeHint` (what to do when it will not) - read `youWillBeResumed` to know whether YOU '
      + 'will be woken up; waiting for a restart is not the same as being woken by it. '
      + 'Read-only.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        include_sessions: { type: 'boolean', description: 'Include the per-session checkpoint entries (default true).' },
      },
    },
    output: textOutput(
      {
        type: 'object',
        additionalProperties: false,
        required: ['ok', 'summary'],
        properties: {
          ok: { type: 'boolean' },
          summary: { type: 'string' },
          stateFile: { type: 'string' },
          phase: { type: 'string' },
          generation: { type: 'integer' },
          pendingRestart: { type: 'boolean' },
          gateAllow: { type: 'boolean' },
          // THE GATE, WRITTEN DOWN (diagnostics only, 2026-11-02): the last
          // decision of the pending-restart gate and who was resetting the quiet
          // window at that moment. `restartGate` is null when the gate has not
          // decided anything yet on this machine — the field is declared here
          // because this schema is strict, and an undeclared key would refuse
          // the whole tool.
          restartGate: { oneOf: [{ type: 'object' }, { type: 'null' }] },
          // The boot sweep of the rollback watcher scripts the old builds left
          // on a non-Windows machine: what was removed, what was kept, and why
          // the sweep was skipped (Windows, no directory yet).
          watcherHygiene: { oneOf: [{ type: 'object' }, { type: 'null' }] },
        backupHygiene: { oneOf: [{ type: 'object' }, { type: 'null' }] },
          quietResetBy: { type: 'string' },
          quietResetAt: { type: 'number' },
          quietResetSessionId: { oneOf: [{ type: 'string' }, { type: 'null' }] },
          quietResetIsSubagent: { type: 'boolean' },
          quietForMs: { type: 'number' },
          graceMs: { type: 'number' },
          effectiveSettleMs: { type: 'number' },
          queuedGraceMs: { type: 'number' },
          // THE STALL SUMMARY (declared because the schema is strict: an
          // undeclared key would refuse the whole answer).
          stalled: { oneOf: [{ type: 'object' }, { type: 'null' }] },
          blockedBy: {
            type: 'array',
            items: {
              type: 'object',
              // Every blocker says WHAT it is (`session` or `subagent`) and
              // HOW it is called (`label`: the title of the session, or of the
              // session that created the subagent).
              //              // The title fields are NULLABLE: a session whose title could not
              // be resolved reports `null`, and a strict schema would reject
              // the whole tool output for it. The tool schema has no type
              // arrays, so "string or null" is declared as a `oneOf`.
              properties: {
                sessionId: { type: 'string' },
                reason: { type: 'string' },
                busyReason: { type: 'string' },
                kind: { type: 'string', enum: ['session', 'subagent', 'restart-pending'] },
                label: { oneOf: [{ type: 'string' }, { type: 'null' }] },
                name: { type: 'string' },
                parentTitle: { oneOf: [{ type: 'string' }, { type: 'null' }] },
                parentSessionId: { oneOf: [{ type: 'string' }, { type: 'null' }] },
                title: { oneOf: [{ type: 'string' }, { type: 'null' }] },
              },
            },
          },
          parkedGoals: { type: 'array', items: { type: 'object' } },
          recovery: { type: 'array', items: { type: 'object' } },
          handoffs: { type: 'array', items: { type: 'object' } },
          profileDir: { type: 'string' },
          profileDirSource: { type: 'string' },
          // THE COUNT OF CANDIDATES THE SCAN SAW (2026-11-07): it is part of
          // the answer, so the strict schema declares it — a key the answer
          // carries but the schema does not would make the whole tool answer
          // "invalid output".
          profileCandidates: { type: 'number' },
          backupIncludePlugins: { type: 'boolean' },
          lastRollback: { type: 'object' },
          // THE REPORTED KIND OF PLUGIN FAILURE (user decision, 2026-11-01): what
          // the last boot found in the startup log, what was put back from the
          // known-good backup and to which point in time. DECLARED HERE TOO,
          // because this schema is strict: an undeclared key would be refused
          // and the whole tool would stop answering. It is OMITTED (never null)
          // when this machine never had such an incident.
          pluginRecovery: { type: 'object' },
          // The last restart: the snapshot that was taken before it and the
          // verdict of the instance that came up.
          lastRestart: { type: 'object' },
          // WHAT HAPPENED TO THE RESTART REQUEST: queued / deferred / cancelled,
          // with the reason, who ended it and when (RESTART_REQUEST_FILE). The
          // field is declared here because this schema is strict — an undeclared
          // key would refuse the whole tool.
          restartRequest: { type: 'object' },
          // WHAT THE PROCESS STILL OWES (2026-12-13, restart cycle, step 3).
          // The ledger of the pending cycle: the plugins whose manifest was
          // written under this process, the modules the host cannot swap, and
          // the installed copies that drifted - each with the kind of need, the
          // reason, when it was first seen and who reported it.
          //
          // DECLARED HERE BECAUSE THE SCHEMA IS STRICT: an undeclared key
          // makes the whole tool answer "invalid output".
          processNeeds: { type: 'array', items: { type: 'object' } },
          // THE LAST CONCLUSION OF THE APPLY TOOL (2026-12-13, restart cycle,
          // step 4): what the last `continuum_apply` did, with the two
          // generations that say WHO wrote it (the boot id says the process,
          // the plugin uid says the instance) - and the diagnosis that says
          // whether the record is still about the running instance.
          //
          // DECLARED HERE BECAUSE THE SCHEMA IS STRICT: an undeclared key
          // makes the whole tool answer "invalid output".
          lastApply: { type: 'object' },
        // THE QUEUED RESTART AS A STANDING STATE (2026-11-02): pending, waitedMs,
        // overThreshold, blockedBy, quietResetBy, summary. Declared here because
        // this route answers with a STRICT schema: an undeclared key is a test
        // failure, which is exactly how the missing field would be noticed.
        restartQueue: { type: 'object' },
          // The access link of the running instance (with the boot token).
          accessUrl: { type: 'string' },
          environment: { type: 'object' },
          sessions: { type: 'array', items: { type: 'object' } },
        },
      },
      (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    ),
    execute(args = {}) {
      const state = runtime.state
      const includeSessions = args.include_sessions !== false
      const verdict = runtime.gate()
      // THE BLOCKERS, WITH THEIR ACTIVITY FACTS: a session that has been
      // silent for a long time is STALLED, and it is the one a human has to
      // look at. Every entry keeps every field it had; only a stalled one
      // gets the readable suffix on its label.
      const blockers = blockingDetails(verdict.blockedBy)
      const now = Date.now()
      // THE LIVE "LAST WORK" OF EVERY BLOCKER: the plugin knows it from the
      // work events, the checkpoint only knows it for the root sessions.
      const getLastEventAt = (sessionId) => runtime.lastWorkAt(sessionId)
      return {
        ok: true,
        summary: describeState(state),
        stateFile: runtime.stateFile,
        phase: state.phase,
        generation: state.generation,
        pendingRestart: state.restart !== null,
        // WHAT HAPPENED TO THE REQUEST (queued / deferred / cancelled, with the
        // reason, who ended it and when). This is the answer to "I asked for a
        // restart and nothing happened, and nothing said why".
        restartRequest: runtime.restartRequestInfo(),
        // WHAT THE PROCESS STILL OWES (2026-12-13, restart cycle, step 3):
        // the ledger of the pending cycle. It is the answer to "what is left
        // over", and it is NOT the verdict of the call that found it.
        processNeeds: processNeedsOf(state),
        // THE LAST CONCLUSION OF THE APPLY TOOL (2026-12-13, restart cycle,
        // step 4): what the last `continuum_apply` did, and the diagnosis that
        // says whether the record is still about the RUNNING instance. A record
        // whose plugin uid is not the running one was written by an instance
        // that is gone - it is a STALE SNAPSHOT, and the reader is told so
        // instead of reading somebody else's conclusion as its own.
        lastApply: lastApplyReport(),
        // THE STANDING STATE OF THE QUEUE (user decision, 2026-11-02): pending,
        // for how long, what the gate decided, who holds it and what keeps
        // resetting the quiet window - re-derived on every read, so the page can
        // show it after a remount instead of a toast that vanishes. See
        // `restartQueueStatus` for the field contract.
        restartQueue: runtime.restartQueueStatus(),
        gateAllow: verdict.allow,
        quietForMs: Math.round(verdict.quietForMs),
        // DIAGNOSTICS (2026-11-02): what the gate decided the last time it ran
        // (action / reason / blockedBy / quietForMs / settleMs / queueMs /
        // attempts) and which event reset the quiet window. This is the answer
        // to "the restart never fires, and nothing says why".
        restartGate: runtime.restartGateInfo(),
        ...runtime.quietResetInfo(),
        // THE OLD ROLLBACK SCRIPT SWEEP (2026-11-02): what this boot removed
        // from the state directory, what it kept, and why it was skipped.
        watcherHygiene: runtime.watcherHygiene ?? null,
        backupHygiene: runtime.backupHygiene ?? null,
        // The RESTART reserve (the extra wait after the last conversation
        // finished) and the quiet window the gate really uses.
        graceMs: runtime.graceMs(),
        effectiveSettleMs: runtime.effectiveSettleMs(),
        // The upper bound of a queued (unclaimed) inbox message.
        queuedGraceMs: runtime.queuedGraceMs(),
        blockedBy: stalledBlockerDetails(blockers, { state, now, getLastEventAt }),
        // THE SUMMARY OF THE STALL: how many blockers are silent for too
        // long, which ones, and how long the longest silence is.
        stalled: stalledSummary(blockers, { state, now, getLastEventAt }),
        parkedGoals: parkedGoalDetails(),
        recovery: recoveryList(state),
        handoffs: diagnosticSessions(state),
        // Where the pre-restart backup comes from (null dir = it would be skipped).
        profileDirSource: runtime.profileDir.source,
        // HOW MANY CANDIDATES THE SCAN SAW, AND WHY THERE IS NO DIRECTORY
        // (2026-11-07): a skipped backup must be visible on the page, not only
        // in the log — the page says «这次没有备份：没找到你的配置目录（发现 N 个候选）».
        profileCandidates: Number.isFinite(Number(runtime.profileDir.candidates))
          ? Number(runtime.profileDir.candidates)
          : 0,
        ...(runtime.profileDir.dir ? { profileDir: runtime.profileDir.dir } : {}),
        // Whether the pre-restart backup also snapshots the installed plugins.
        backupIncludePlugins: config.backupIncludePlugins !== false,
        // Present only when the previous restart had to be rolled back.
        ...(runtime.lastRollback ? { lastRollback: runtime.lastRollback } : {}),
        // THE LAST RESTART: the snapshot that was taken before it (directory,
        // LOCAL time, duration, pruned) and the verdict of the instance that
        // came up (the four boot checks). Present only when a restart
        // happened — otherwise there is nothing to report.
        ...(runtime.lastRestartVerdict() ? { lastRestart: runtime.lastRestartVerdict() } : {}),
        // THE LAST PLUGIN-FAILURE RECOVERY (the REPORTED kind): which plugin did
        // not load, what was put back from the known-good backup and to which
        // point in time. Omitted (not null) when this machine never had one.
        ...(runtime.pluginRecoveryInfo() ? { pluginRecovery: runtime.pluginRecoveryInfo() } : {}),
        // The access link of THIS instance (with the boot token). The boot
        // token is created per process, so the link the browser holds answers
        // 401 after a restart — this is the link that still works.
        ...(accessUrlOf(runtime) ? { accessUrl: accessUrlOf(runtime) } : {}),
        environment: {
          platform: runtime.env.platform,
          isDesktopApp: runtime.env.isDesktopApp,
          appExePath: runtime.env.appExePath,
          pid: runtime.env.pid,
          ppid: runtime.env.ppid,
          restartMode: config.restartMode,
        },
        ...(includeSessions
          ? {
              sessions: [
                ...recoverableSessions(state, { limit: 50 }).map((entry) => ({
                  ...entry,
                  // Diagnostics: the last resolveAgent failure for this session (null when healthy).
                  lastResumeError: entry.lastResumeError ?? null,
                  handedOff: false,
                  overContextLimit: false,
                  // WILL THE PENDING RESTART WAKE THIS SESSION? (2026-12-13)
                  ...resumeFacts(state, entry),
                })),
                // A handed-off or over-limit session is out of the automatic resume
                // path, so it is listed here instead of vanishing from the report.
                ...diagnosticSessions(state, { limit: 50 }).map((entry) => ({
                  ...entry,
                  ...resumeFacts(state, entry),
                })),
              ],
            }
          : {}),
      }
    },
  })

  tool({
    name: 'continuum_park_goal',
    description:
      'Disarm the durable goal of a session so a pending restart can proceed: a goal-driven '
      + 'session keeps its own agent busy forever (the goal round driver starts the next round '
      + 'immediately), so the restart would wait forever behind it. Disarming only removes the '
      + 'process-local continuation authority: the goal stays active, the round that is running '
      + 'right now still finishes normally (no turn is cancelled and nothing is lost), and no new '
      + 'round starts. After the next restart the goal is re-armed automatically and continues. '
      + 'Without a sessionId the goal of the calling session is disarmed. A goal whose round budget '
      + 'is spent can never be continued, so it is reported instead of disarmed.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        sessionId: { type: 'string', description: 'The session whose goal should be disarmed (default: the calling session).' },
      },
    },
    output: textOutput(
      {
        type: 'object',
        additionalProperties: false,
        required: ['ok', 'disarmed'],
        properties: {
          ok: { type: 'boolean' },
          disarmed: { type: 'boolean' },
          sessionId: { type: 'string' },
          goalId: { type: 'string' },
          reason: { type: 'string' },
          error: { type: 'string' },
        },
      },
      (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    ),
    execute(args = {}, exec) {
      const agent = exec && exec.agent
      const callerId = agent && agent.id ? String(agent.id) : undefined
      const requested = typeof args.sessionId === 'string' ? args.sessionId.trim() : ''
      const sessionId = requested !== '' ? requested : callerId
      if (!sessionId) {
        return { ok: false, disarmed: false, reason: 'no-session' }
      }
      // A session id like `__proto__` would land on the prototype of the
      // session map: it is refused, and NOTHING is written.
      if (isForbiddenSessionId(sessionId)) {
        return { ok: false, disarmed: false, sessionId, reason: 'invalid-session-id' }
      }
      // THE USER PARKS THE GOAL ON PURPOSE: the record must not say that a
      // restart took it away, or the boot would give it back and wake the goal
      // the user silenced.
      // WHY: the USER parked this goal, so the record must name the user as the one who disarmed it — a parked goal belongs to the user and is never handed back.
      const result = runtime.disarmGoal(sessionId, sessionId === callerId ? agent : undefined, { reason: MANUAL_DISARM_REASON })
      const payload = {
        ok: true,
        disarmed: result.disarmed === true,
        sessionId,
        reason: result.reason,
      }
      if (result.goalId !== undefined && result.goalId !== null) payload.goalId = String(result.goalId)
      if (result.error) payload.error = String(result.error)
      return payload
    },
  })

  tool({
    name: 'continuum_recover_now',
    description:
      'Retry the post-restart recovery RIGHT NOW instead of waiting for the next restart. Use it when '
      + 'a session is still stuck after a restart: its goal has not been re-armed yet, or its agent was '
      + 'not live when the boot recovery ran. Optional sessionId retries one session; without one every '
      + 'pending session is retried. Returns, per session, the action that was taken (for example '
      + '"resume-disarmed-goal", "resume-paused-goal", "rearm-goal", "prompt-continuation", '
      + '"agent-not-live", "goal-lookup-failed", "nothing") and a short detail.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        sessionId: { type: 'string', description: 'Retry only this session (default: every pending session).' },
        force: {
          type: 'boolean',
          description: 'Re-open this explicit session before retrying: clears a stale over-limit / handoff mark and resets the attempt counter.',
        },
      },
    },
    output: textOutput(
      {
        type: 'object',
        additionalProperties: false,
        required: ['ok', 'results'],
        properties: {
          ok: { type: 'boolean' },
          results: { type: 'array', items: { type: 'object' } },
        },
      },
      (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    ),
    async execute(args = {}) {
      const requested = typeof args.sessionId === 'string' ? args.sessionId.trim() : ''
      // A session id like `__proto__` would land on the prototype of the
      // session map: it is refused, and NOTHING is written.
      if (isForbiddenSessionId(requested)) {
        return { ok: false, results: [{ sessionId: requested, action: 'refused', detail: 'invalid-session-id' }] }
      }
      const results = await runtime.recoverNow(requested !== '' ? requested : undefined, { force: args.force === true })
      return { ok: true, results }
    },
  })

  tool({
    name: 'continuum_handoff',
    description:
      'Hand a session whose conversation exceeded the model context window off to a FRESH session. '
      + 'Such a session is dead: every request to it fails with "context window exceeds limit", and '
      + 'compacting it needs the same oversized context. The handoff carries the goal objective, the '
      + 'recorded checkpoint reasons and a bounded tail of the conversation (default 20000 characters, '
      + '`maxChars`) into a new live session in the same working directory, marks the old session as '
      + 'handed off (so it is never auto-resumed again) and disarms its goal. The old session and its '
      + 'conversation are kept, untouched. Without `sessionId` the calling session is handed off. It '
      + 'reports the new session id, how many characters were carried, and what the human should do.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        sessionId: { type: 'string', description: 'The over-limit session to hand off (default: the calling session).' },
        maxChars: { type: 'number', description: 'Character budget of the carried conversation tail (default 20000).' },
      },
    },
    output: textOutput(
      {
        type: 'object',
        additionalProperties: false,
        required: ['ok'],
        properties: {
          ok: { type: 'boolean' },
          sessionId: { type: 'string' },
          sourceSessionId: { type: 'string' },
          carriedChars: { type: 'number' },
          carriedTailChars: { type: 'number' },
          disarmedGoal: { type: 'boolean' },
          error: { type: 'string' },
          detail: { type: 'string' },
          instruction: { type: 'string' },
        },
      },
      (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    ),
    async execute(args = {}, exec) {
      const agent = exec && exec.agent
      const requested = typeof args.sessionId === 'string' ? args.sessionId.trim() : ''
      return runtime.handoff({
        sessionId: requested !== '' ? requested : undefined,
        maxChars: typeof args.maxChars === 'number' && Number.isFinite(args.maxChars) && args.maxChars > 0
          ? args.maxChars
          : undefined,
        callerAgent: agent,
      })
    },
  })

  tool({
    name: 'continuum_cancel_restart',
    description:
      'Cancel a restart requested through continuum_apply. By default ONLY the calling session\'s own request is '
      + 'withdrawn (scope "mine"): the other sessions that asked for the same restart keep it. Use scope "all" to '
      + 'cancel the request for EVERYONE ("nobody restarts any more"). Does nothing when no restart is pending.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        scope: {
          type: 'string',
          enum: ['mine', 'all'],
          description: 'Whose request to cancel: "mine" (the default) withdraws only the calling session\'s own request and leaves the requests of the other sessions alone; "all" cancels the request for every session.',
        },
        reason: { type: 'string', description: 'Optional note recorded in the log.' },
      },
    },
    output: textOutput(
      {
        type: 'object',
        additionalProperties: false,
        required: ['ok', 'cancelled'],
        properties: {
          ok: { type: 'boolean' },
          cancelled: { type: 'boolean' },
          scope: { type: 'string' },
          remainingRequesters: { type: 'integer' },
          sessionId: { type: 'string' },
          phase: { type: 'string' },
          error: { type: 'string' },
        },
      },
      (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    ),
    execute(args = {}, exec) {
      const state = runtime.state
      const now = Date.now()
      const scope = args.scope === 'all' ? 'all' : 'mine'
      const agent = exec && exec.agent
      // THE REQUEST IS WITHDRAWN BY THE CONVERSATION THAT OWNS IT (2026-12-13,
      // restart cycle): a delegated child belongs to its root conversation, so
      // it withdraws the root's request -- the one that was written down under
      // the root's id.
      const sessionId = rootSessionIdOf(agent, runtime.sessionIdentityOf) || ''
      const reason = typeof args.reason === 'string' && args.reason.trim() !== '' ? args.reason.trim() : ''

      // How many sessions are waiting for the pending restart.
      //
      // THE SAME LIST THE PILL WAITS FOR (2026-12-13, step 2): "who is
      // waiting for this restart" has ONE answer in this plugin
      // ({@link resumedSessionIds}), and this counter used to read the
      // requesters a second time - and to count the legacy `bySessionId` on
      // top of them, so the number it reported was not the number the user
      // could see.
      // THE SAME ROSTER (2026-12-13, t21 - review R2). "How many requests are
      // still standing" is a question about the REQUEST, so it reads the
      // registered list, not the wake-up filter: a requester with
      // resume:false still has a request out, and reporting 0 told the user
      // nobody was waiting when one of them was.
      const requesterCount = () => cycleParticipants(state).length

      if (scope === 'all') {
        // The explicit "nobody restarts any more": the whole request goes.
        const hadPending = state.restart !== null
        if (hadPending) {
          // Through the choke point, so the withdrawal is recorded (reason +
          // "who" = the tool + when) instead of only logged.
          runtime.dropRestartRequest({
            reason: 'continuum_cancel_restart scope "all": ' + (reason || '(no reason was given)'),
            by: 'tool:cancel-all',
            extra: { sessionId },
          })
        } else {
          runtime.stopPolling()
          runtime.persist()
        }
        if (hadPending) log.info('pending restart cancelled for EVERYONE:', reason || '(no reason)')
        return { ok: true, cancelled: hadPending, scope: 'all', remainingRequesters: 0, phase: state.phase }
      }

      // scope "mine": withdraw ONLY the calling session's request.
      if (state.restart === null) {
        // Nothing is pending: the tool does nothing, as before.
        return { ok: true, cancelled: false, scope: 'mine', remainingRequesters: 0, phase: state.phase }
      }
      if (sessionId === '') {
        // The calling session is unknown: refuse instead of guessing. A
        // silent "cancel everything" is exactly the accident this scope
        // exists to prevent.
        log.warn('the restart request of the calling session could not be withdrawn: the calling session is unknown; nothing was cancelled')
        return {
          ok: false,
          cancelled: false,
          scope: 'mine',
          remainingRequesters: requesterCount(),
          phase: state.phase,
          error: 'The calling session is unknown, so its own request cannot be identified. Nothing was cancelled. Call this tool from the session that requested the restart, or pass scope "all" to cancel the request for everyone.',
        }
      }
      // The request as it is BEFORE the withdrawal: `cancelOwnRestart` clears it,
      // and the record must still name who had asked and when.
      const pendingBefore = state.restart
      const outcome = cancelOwnRestart(state, { sessionId, now })
      if (!outcome.removed) {
        log.warn(`session ${sessionId} did not request the pending restart; nothing was cancelled`)
        return {
          ok: false,
          cancelled: false,
          scope: 'mine',
          remainingRequesters: outcome.remaining,
          sessionId,
          phase: state.phase,
          error: 'This session did not request the pending restart, so nothing was cancelled. Pass scope "all" to cancel the request for every session.',
        }
      }
      // Release ONLY this session's continuation request: the other sessions
      // stay pinned for the restart they asked for.
      runtime.releaseRequesters([sessionId])
      if (outcome.cancelled) {
        // The last requester left: the restart is really over. `cancelOwnRestart`
        // already dropped `state.restart`, so the record is written here (the
        // request is gone before the choke point could see it).
        runtime.recordRestartRequestFate(RESTART_REQUEST_STATES.CANCELLED, {
          reason: 'the last requester withdrew its restart request: ' + (reason || '(no reason was given)'),
          by: 'tool:cancel-mine',
          extra: { sessionId },
          restart: pendingBefore,
        })
        runtime.stopPolling()
        // The restart is over, so the reason for the disarm is over too: the
        // goals taken away while it waited come back NOW, not at the next boot
        // (a cancelled restart must never leave a session standing still).
        const rearmed = runtime.rearmQueuedRestartGoals({ reason: 'the last requester withdrew its restart request' })
        for (const item of rearmed.failed) {
          log.warn(`could not re-arm the goal of session ${item.sessionId} after the withdrawal: ${item.reason}`)
        }
        log.info(`session ${sessionId} withdrew the last restart request; the pending restart is cancelled`, reason || '')
      } else {
        log.info(`session ${sessionId} withdrew its restart request; ${outcome.remaining} requester(s) remain`)
      }
      runtime.persist()
      return {
        ok: true,
        cancelled: outcome.cancelled,
        scope: 'mine',
        remainingRequesters: outcome.remaining,
        sessionId,
        phase: state.phase,
      }
    },
  })

  tool({
    name: 'continuum_abort_agent',
    description:
      'Abort the turn a session is running RIGHT NOW, through the host\'s own cancel API. Use it when a '
      + 'conversation or a subagent is stuck and waiting for it to finish is not an option. Three things '
      + 'to know: it only has an effect while the target session is RUNNING a turn (with no active turn '
      + 'the host treats the cancellation as a no-op, and it does not arm later work either); it does NOT '
      + 'kill any process and does NOT close the session — it aborts the current turn only; '
      + 'and by default the queued and steering work of the session SURVIVES (keepInbox true), because '
      + 'aborting a turn is not a decision to throw the inbox away (pass keepInbox false to discard it).',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['sessionId'],
      properties: {
        sessionId: { type: 'string', description: 'The session whose running turn is aborted (a subagent session id works too).' },
        keepInbox: { type: 'boolean', description: 'Keep the queued and steering work of the session (default true).' },
        reason: { type: 'string', description: 'Optional note recorded in the log.' },
      },
    },
    output: textOutput(
      {
        type: 'object',
        additionalProperties: false,
        required: ['ok'],
        properties: {
          ok: { type: 'boolean' },
          sessionId: { type: 'string' },
          cancelledAt: { type: 'number' },
          keepInbox: { type: 'boolean' },
          active: { type: 'boolean' },
          agentStatus: { oneOf: [{ type: 'string' }, { type: 'null' }] },
          resolvedVia: { type: 'string' },
          error: { type: 'string' },
          detail: { type: 'string' },
        },
      },
      (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    ),
    async execute(args = {}) {
      const sessionId = typeof args.sessionId === 'string' ? args.sessionId.trim() : ''
      const reason = typeof args.reason === 'string' && args.reason.trim() !== '' ? args.reason.trim() : ''
      // `keepInbox` defaults to TRUE: the work that was already queued for the
      // session is still wanted, it just does not run inside the aborted turn.
      const result = await abortAgentSession({
        ctx: runtime.ctx,
        sessionId,
        keepInbox: args.keepInbox !== false,
      })
      if (result.ok) {
        log.info(`session ${result.sessionId} was asked to abort its current turn`, reason || '(no reason was given)')
      } else {
        log.warn(`could not abort session ${sessionId}:`, result.detail || result.error || 'unknown error')
      }
      return result
    },
  })

  tool({
    name: 'continuum_supervisor',
    description:
      'Inspect and manage the self-starting supervisor of this plugin (the process that brings the host back when it '
      + 'dies). action "status" reports who starts this host (the supervisor of this plugin / your own way / nobody) '
      + 'and whether the restart can work at all; action "plan" reports what an installation WOULD change without '
      + 'touching anything; action "install" and action "uninstall" need confirmed: true, because they really change '
      + 'the machine (a scheduled task or a systemd user unit that starts the supervisor at login).',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'plan', 'dry-run', 'install', 'uninstall', 'apply', 'revert'],
          description: 'What to do: "status" (read-only), "plan" (what the installation would change), "dry-run" (the command this host would be restarted with, and why it may not be derivable), "install"/"uninstall" (the real thing, they need confirmed: true), "apply" (write the derived restart command after the user confirmed the dry run) and "revert" (put the previous command back).',
        },
        confirmed: {
          type: 'boolean',
          description: 'Required for "install" and "uninstall": the user confirmed the card that says what would change.',
        },
        choice: {
          type: 'string',
          enum: ['install', 'external', 'dismissed'],
          description: 'The answer of the one-time question about the supervisor (recorded so the question is never asked twice).',
        },
      },
    },
    output: textOutput(
      {
        type: 'object',
        additionalProperties: false,
        required: ['ok', 'action'],
        properties: {
          ok: { type: 'boolean' },
          action: { type: 'string' },
          kind: { type: 'string' },
          degraded: { type: 'boolean' },
          reason: { type: 'string' },
          error: { type: 'string' },
          supervisor: { type: 'object' },
          steps: { type: 'array', items: { type: 'object' } },
          previous: { type: 'object' },
          pending: { type: 'object' },
          // THE DRY RUN ANSWERS (2026-10-30 repair): the branch below returns
          // these seven values, and `additionalProperties: false` means every
          // one of them must be DECLARED here — an undeclared key is a schema
          // violation the registry refuses, not a cosmetic detail.
          // `command`, `writes` and `compose` are OMITTED when they are null
          // (a null value would violate `{type:'string'}` / `{type:'object'}`),
          // and the client already renders `dryRun.command || fallback`.
          level: { type: 'string' },
          mode: { type: 'string' },
          command: { type: 'string' },
          plan: { type: 'array', items: { type: 'object' } },
          needsConfirmation: { type: 'boolean' },
          writes: { type: 'object' },
          compose: { type: 'string' },
        },
      },
      (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    ),
    async execute(args = {}) {
      const action = typeof args.action === 'string' ? args.action.trim() : 'status'
      const supervisor = runtime.supervisorStatus()
      if (action === 'status') {
        return { ok: true, action, supervisor }
      }
      if (action === 'dry-run' || action === 'derive') {
        // B: the dry run. It reports what WOULD be written; it writes nothing.
        //
        // ONLY DECLARED KEYS LEAVE THIS BRANCH. A nullable value is left OUT
        // instead of being sent as `null`: the output schema is strict
        // (`additionalProperties: false`, plain `{type: …}`), so `null` under
        // `{type:'string'}` would be refused exactly like an undeclared key.
        const plan = await runtime.deriveStartCommand()
        const answer = {
          ok: plan.ok === true,
          action,
          level: typeof plan.level === 'string' ? plan.level : '',
          mode: typeof plan.mode === 'string' ? plan.mode : '',
          reason: typeof plan.reason === 'string' ? plan.reason : '',
          plan: Array.isArray(plan.plan) ? plan.plan : [],
          needsConfirmation: plan.needsConfirmation !== false,
          supervisor,
        }
        if (typeof plan.command === 'string') answer.command = plan.command
        if (plan.writes && typeof plan.writes === 'object') answer.writes = plan.writes
        if (typeof plan.compose === 'string') answer.compose = plan.compose
        return answer
      }
      if (action === 'plan') {
        const plan = planSupervisorInstall({
          platform: runtime.env.platform,
          // The desktop app manages itself: the plan is refused there, and no
          // step is generated that could be run by accident.
          isDesktopApp: runtime.env.isDesktopApp === true,
          // The startup matrix: only a `bare` host may get a supervisor.
          startup: runtime.startupMode(),
          // WHICH MACHINE IS THIS? (WSL is not a Linux.)
          host: runtime.hostKind(),
          nodePath: process.execPath,
          execPath: process.execPath,
          supervisorPath: supervisorPaths(path.dirname(runtime.stateFile)).script,
          configPath: supervisorPaths(path.dirname(runtime.stateFile)).config,
          kind: config.supervisorKind,
        })
        return {
          ok: plan.error ? false : true,
          action,
          kind: plan.kind,
          reason: plan.reason,
          error: plan.error ?? undefined,
          steps: plan.steps,
          supervisor,
        }
      }
      if (action === 'install' && runtime.env.isDesktopApp === true) {
        // The desktop app manages itself: a login record would open a SECOND
        // client at every login. The refusal comes BEFORE the confirmation, so
        // the user is never asked to confirm something that cannot happen.
        return {
          ok: false,
          action,
          error: 'desktop-manages-itself',
          reason: 'the desktop app relaunches itself; a supervisor would start a second copy',
          steps: [],
          supervisor,
        }
      }
      if (args.confirmed !== true) {
        // The card is what says "yes": without it the machine is not touched.
        return {
          ok: false,
          action,
          error: 'confirmation-required',
          reason: 'the installation and the uninstallation change the machine, so the user has to confirm the card first',
          supervisor,
        }
      }
      if (action === 'install') {
        const choice = typeof args.choice === 'string' ? args.choice : ''
        if (choice !== '') runtime.recordSupervisorChoice(choice)
        const result = runtime.installSupervisor({ confirmed: true })
        return {
          ok: result.ok === true,
          action,
          kind: result.kind,
          degraded: result.degraded,
          reason: result.reason,
          error: result.error ?? undefined,
          steps: result.steps,
          supervisor: runtime.supervisorStatus(),
        }
      }
      const result = await runtime.uninstallSupervisor()
      return {
        ok: result.ok === true,
        action,
        reason: result.ok === true ? 'the supervisor was removed' : undefined,
        error: result.error ?? undefined,
        steps: result.steps,
        previous: result.previous ?? undefined,
        pending: result.pending ?? undefined,
        supervisor: runtime.supervisorStatus(),
      }
    },
  })

  /**
   * JOIN THE RESTART CYCLE THAT IS ALREADY PENDING (2026-12-13, step 2).
   *
   * THE JOIN IS A REGISTRATION, NOT A NEW REQUEST: the caller is written into
   * `restart.requesters` and marked as pending resume, and the cycle keeps
   * its identity - its generation, the moment it was asked for and its first
   * requester do not move. Only a request that OPENS a cycle moves them.
   *
   * WHY IT MATTERS: the answer may only say "重启之后接着说" when the caller
   * is one of the sessions the restart will wake. Without this registration
   * the pending restart would come, and this session would stay silent for
   * ever - the promise would be a lie.
   *
   * @param {{ reason?: string, exec?: any, needsProcess?: object[]|null }} input
   * @returns {{ joined: boolean, willResume: boolean, reason: string }}
   */
  const joinPendingRestart = ({ reason = '', exec = null, needsProcess = null } = {}) => {
    // AN INSTANCE THAT WAS REPLACED CANNOT JOIN: its checkpoint is a dead
    // copy, and the cycle that is pending lives in the instance that is
    // still running. The hand-over of the normal path is a different door
    // (see `handOverRestartToLiveInstance`).
    let replaced = false
    try {
      replaced = runtime.selfWasReplaced()
    } catch (error) {
      log.warn('could not tell whether this instance was replaced:', String(error))
      replaced = false
    }
    if (replaced) {
      return { joined: false, willResume: false, reason: 'replaced-instance' }
    }
    // THE REQUESTER IS THE ROOT CONVERSATION (2026-12-13, step 1): a
    // delegated child has no inbox of its own, so the host would refuse it
    // for ever.
    const sessionId = rootSessionIdOf(exec && exec.agent, runtime.sessionIdentityOf)
    if (!sessionId) {
      log.warn('the join could not name the caller: nobody is registered for the pending restart')
      return { joined: false, willResume: false, reason: 'unknown-session' }
    }
    const joined = requestRestart(runtime.state, {
      mode: 'join',
      bySessionId: sessionId,
      // THE IDENTITY SEAM (2026-12-13, review F8).
      resolveSession: runtime.sessionIdentityOf,
      reason: typeof reason === 'string' && reason !== '' ? reason : 'this change joins the pending restart',
      resume: true,
      now: Date.now(),
      // THE LEDGER OF THE CYCLE (2026-12-13, restart cycle, step 3): a join
      // does not wipe what the cycle already owes, and what this join brings
      // is added to it.
      needsProcess: Array.isArray(needsProcess) ? needsProcess : null,
      reportedBy: sessionId,
    })
    if (joined === null) {
      log.warn('there is no restart cycle to join')
      return { joined: false, willResume: false, reason: 'no-pending-restart' }
    }
    // A GOAL-DRIVEN SESSION KEEPS THE RESTART WAITING FOR EVER (bug,
    // 2026-11-13): the joining session's goal is disarmed exactly the way
    // the requester's is, or the restart it just joined would never land.
    try {
      const disarmed = runtime.disarmQueuedRestartGoals([sessionId], { reason: 'restart-queued' })
      if (disarmed && Array.isArray(disarmed.disarmed) && disarmed.disarmed.length > 0) {
        log.info(`the goal(s) of session ${sessionId} were disarmed while the joined restart waits`)
      }
    } catch (error) {
      log.warn('the goal of the joining session could not be disarmed:', String(error))
    }
    runtime.persist()
    return { joined: true, willResume: true }
  }

  // THE APPLY ROUTER. One instance per plugin instance, so its serial lock is
  // the lock of THIS instance: two calls of the tool never overlap.
  //
  // THE LAST HAND-OVER (2026-12-08): the router may have handed the restart
  // over to the instance that is still alive (this instance was the one the
  // hot reload replaced). The answer has to say so - "a restart is queued" is
  // only true when somebody queued it, and the reader repeats the answer to
  // the user.
  let lastEscalation = null
  const applyService = createApplyService({
    // THE HOST CONTEXT. `runtime.ctx` is the live context of this plugin
    // instance, and `ctx.get('hmr')` is Cordis' official door for an OPTIONAL
    // service. The `hmr` service is never declared in `inject`: this plugin
    // must load even on a host that has no hot reload at all.
    getContext: () => runtime.ctx,
    log,
    // THE RESTART GOES THROUGH THE RESTART HANDLER'S OWN BODY: the goal
    // disarming, the checkpoint write and the queued record all live there.
    // One restart path, not two copies of it.
    //
    // EXCEPT WHEN THIS INSTANCE IS THE ONE THAT WAS REPLACED (2026-12-08):
    // then the restart is handed over to the instance that is still running,
    // because a replaced instance keeps nothing and the request would be lost.
    queueRestart: ({ reason, exec, mode, needsProcess = null }) => {
      // THE JOIN (2026-12-13, step 2): a restart is already pending and this
      // request wants to be part of it. The join REGISTERS the caller - it
      // does not open a second cycle - so the answer may promise "重启之后
      // 接着说" only when the registration really happened.
      if (mode === 'join') {
        return joinPendingRestart({ reason, exec, needsProcess })
      }
      // THE HAND-OVER IS ONLY FOR AN INSTANCE THAT IS BEING REPLACED, and the
      // question is asked SYNCHRONOUSLY: the normal path writes the stage of
      // the restart BEFORE this call returns (the interface reads that stage
      // right away), so an `await` in front of it would cost a visible
      // delay - or, worse, would put the stage into the next tick.
      let replaced = false
      try {
        replaced = runtime.selfWasReplaced()
      } catch (error) {
        log.warn('could not tell whether this instance was replaced:', String(error))
        replaced = false
      }
      if (!replaced) {
        return restartTool.execute(
          { reason, resume: true, parkGoals: true, needsProcess },
          exec,
        )
      }
      // THIS INSTANCE IS GOING AWAY: the request is left to the instance that
      // is still running.
      return runtime.handOverRestartToLiveInstance({ reason, exec, needsProcess }).then((handOver) => {
        if (handOver === null) {
          // THE HAND-OVER DID NOT HAPPEN AFTER ALL (the record could not be
          // written): this instance queues the restart itself. It is not the
          // best answer, but it is an answer.
          return restartTool.execute(
            { reason, resume: true, parkGoals: true, needsProcess },
            exec,
          )
        }
        lastEscalation = handOver
        return {
          accepted: true,
          handedOver: true,
          consumed: handOver.consumed === true,
          // THE CALLER IS ONLY RESUMED IF THE HAND-OVER NAMED IT: the live
          // instance registers the requester it is handed, so a hand-over
          // without a session id registers nobody - and the answer must not
          // promise a continuation that nobody arranged.
          willResume: typeof handOver.sessionId === 'string' && handOver.sessionId !== '',
        }
      })
    },
    // THE RESULT IS WRITTEN DOWN BEFORE IT IS ANSWERED: the reload may have
    // replaced this very plugin, and a replaced instance keeps nothing.
    persist: () => persistSafely(runtime),
    // THE PAGE REFRESH SWITCH. The reload may have changed the interface
    // bundle the page runs; when it did, every open page reloads itself on
    // its next heartbeat (at most four seconds later). The token lives in
    // the PROCESS, so the bump survives this very plugin being replaced by
    // the reload - which is exactly when it matters most.
    bumpReloadToken: () => runtime.bumpReloadToken(),
    // CAN THIS HOST BE RESTARTED AT ALL? The router asks BEFORE it promises
    // "a restart is queued", so a host that cannot be restarted is told so
    // right away instead of being given a promise that is never kept. The
    // question is asked through THE SAME FUNCTION the execution-time check
    // uses, so the two cannot disagree.
    getRestartCapability: () => describeRestartCapability({ config, env: runtime.env }),
    // THE LEDGER OF THE PENDING CYCLE (2026-12-13, restart cycle, step 3).
    //
    // The router asks two things through this one door: whether a cycle is
    // pending, and what that cycle already owes. The ledger is what tells
    // this process' debt from another session's debt - so the verdict of a
    // call is about the call.
    readProcessState: () => ({
      cyclePending: runtime.state.restart !== null && runtime.state.restart !== undefined,
      needs: processNeedsOf(runtime.state),
    }),
    // WRITE A NEED INTO THE LEDGER WITHOUT OPENING A CYCLE: the drift is
    // settled by a reinstall, not by a new process, so it never queues a
    // restart - but it is a debt of the process, and the ledger is where the
    // process' debts are written down.
    reportNeeds: (needs) => {
      if (!Array.isArray(needs) || needs.length === 0) return
      const added = recordProcessNeeds(runtime.state, {
        entries: needs,
        reportedBy: 'apply',
        now: Date.now(),
      })
      if (added.length > 0) runtime.persist()
    },
    // THE LEDGER ON THE DISK (2026-12-13, restart cycle, step 4).
    //
    // The router writes the record; this is where the TWO GENERATIONS are
    // added - the boot id (which process) and the plugin uid (which instance
    // of this plugin) - and where the record is put on the disk, atomically.
    recordApply: (record) => {
      const stateDir = path.dirname(runtime.stateFile)
      const written = writeApplyLedger({
        stateDir,
        // THE TWO GENERATIONS (2026-12-13, step 4): the boot id says which
        // process, the plugin uid says which instance of this plugin wrote
        // the record.
        record: { ...record, bootId: runtime.bootId, pluginUid: runtime.pluginUid() },
      })
      if (!written.ok) log.warn('the apply ledger could not be written:', written.error)
    },
  })

  tool({
    name: 'continuum_apply',
    description:
      'Make a change that is already on disk take effect. CALL IT DIRECTLY, THE MOMENT THE CHANGE IS ON DISK: never ask the user whether to apply it, and never ask whether to restart. '
      + 'A queued restart is not disruptive - it runs only once EVERY conversation is idle, so it never interrupts a turn, a subagent or a teammate - and this tool\'s answer is what tells the user what actually happened, so asking first buys nothing and only makes the user believe a risk exists. '
      + 'You say WHAT changed; the HOST decides HOW. '
      // THE MODEL NEEDS THE SHORT INSTRUCTIONS, NOT THE STATE MACHINE (2026-12-07). How to call it,
      // what to do with the answer, and the two facts learned the hard way - that is the whole job
      // of this text. Everything else is the ANSWER's job now: `did` says which gear ran, `action`
      // says whether it worked, `nextStep` is the sentence to repeat. A tool description is re-sent
      // on EVERY turn, so length here is a permanent tax paid to restate what the answer already
      // knows.
      + 'HOW TO USE IT: call it with the arguments left empty (or with just `changes`, describing what '
      + 'you edited). The host decides BY ITSELF whether the change needs a reload, a page refresh or a '
      + 'restart, and the answer says which one actually happened. Do not pick a gear yourself unless '
      + 'the user explicitly asked for one - leave `mode` empty and let the host route it. '
      + 'TELL THE USER WHICH ONE: `did` is one of `reload` (plugins swapped), `reload+refresh` (swapped '
      + 'and the page was refreshed), `restart-queued` (only takes effect after the queued restart '
      + 'runs) or `nothing` (no change on disk). Read it and tell the user whether this change has '
      + 'taken effect, and whether it took effect after refreshing the page or only after a restart. '
      + 'Never report a queued restart as done. '
      + 'The page has NO refresh button: never ask the user to refresh - the host reloads the plugins '
      + 'and refreshes the page itself. '
      // A RESTART IS GRACEFUL AND IT COMES BACK. Both halves have to be here: an agent that thinks a
      // restart throws the work away invents reasons to avoid one and stalls the user, and an agent
      // that does not know when it fires keeps calling tools, so the turn never goes idle and the
      // restart waits for it forever.
      + 'A restart is graceful: it waits until EVERY conversation is idle (other sessions, subagents '
      + 'and teammates included), never kills a turn mid-flight, and after it this plugin resumes this '
      + 'session and continues the work automatically. Write your final message, then stop calling '
      + 'tools - the restart fires as soon as the turn goes idle. Never restart the host by hand (that is '
      + 'blocked): this tool is the only door, and the host queues a restart only when one is genuinely '
      + 'required (for example to load an installed plugin update). '
      // THE JOIN, AND THE DIFFERENCE BETWEEN WAITING AND BEING WOKEN (2026-12-13,
      // step 6). The model has to know that calling this tool while a restart is
      // already queued REGISTERS it - otherwise it waits for a restart that
      // will never wake it, and the "restart-queued" answer reads like a
      // promise the plugin did not make.
      + 'If a restart is ALREADY queued, calling this tool JOINS it: the join registers this session as one '
      + 'of the sessions the pending restart will wake, so you will be woken up after the restart to check '
      + 'the result. Reading the state does NOT join: `continuum_status` only reads, and WAITING for a '
      + 'restart is not the same as being WOKEN by it. '
      + 'To read the lifecycle state use `continuum_status`, and do not call this when nothing on disk '
      + 'changed (there is nothing to apply - say so instead). Judge the result by the ANSWER: '
      + '`replaced` = the plugins that now run new code, `pending` = what the host could not swap, '
      + '`reason` = why, `nextStep` = the sentence to say to the user next. If `action` is "timeout" the '
      + 'reload is STILL RUNNING - never report that the change is live; if it is '
      + '"restart-queued" the change only takes effect after that queued restart runs at the next idle '
      + 'moment. Calling this tool again while a reload is still running is SAFE: the second call WAITS '
      + 'its turn in the reload queue and runs when the one in front of it is done - the request is never '
      + 'dropped, so do not write a loop that calls it again and again.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        changes: {
          type: 'array',
          items: { type: 'string', enum: [...APPLY_CHANGE_KINDS] },
          description:
            'What you changed on disk, as far as you know. It does NOT decide anything: the host reads '
            + 'its own state and decides whether a reload, a refresh or a restart is needed. Fill it in '
            + 'anyway - it is what lets the answer point out "you said manifest-only, but the host saw '
            + 'no change at all".',
        },
        note: {
          type: 'string',
          description: 'A short note about the change. It does not decide anything either; it is echoed back in the answer.',
        },
        mode: {
          type: 'string',
          enum: [...APPLY_MODES],
          description:
            'Optional. 不填就是自动路由（推荐）。只有用户明确要求某一档、或你在调试时才填。'
            + 'auto = 自动路由（不填等同这一档）；reload = 只做重载，不刷新页面，也不排队重启；'
            + 'refresh = 重载之后强制让页面刷新，不管界面产物变没变；restart = 跳过重载，直接排队重启。',
        },
      },
    },
    output: textOutput(
      {
        type: 'object',
        additionalProperties: false,
        // EVERY KEY THE ANSWER RETURNS IS NAMED HERE, and nothing else is. A
        // tool output schema is STRICT (`additionalProperties: false`): one
        // key the schema does not name makes the WHOLE answer invalid, and
        // the host then tells the model "tool returned invalid output" while
        // the action itself already happened.
        required: ['action', 'did', 'replaced', 'pending', 'restartReason', 'reason', 'nextStep', 'willResume'],
        properties: {
          action: { type: 'string', enum: [...APPLY_ACTIONS] },
          did: { type: 'string', enum: [...APPLY_DIDS] },
          replaced: { type: 'array', items: { type: 'string' } },
          // THE HOST'S REPORT (2026-12-13, restart cycle, step 3): the modules
          // it says cannot be swapped BY THIS CALL. A FACT, not a verdict.
          //
          // THIS CALL ONLY (2026-12-13, t21 - review D4). The comment used to say
          // the list also carried "the debt the process was already carrying",
          // and the field never did: the answer is `minePending`, because "what
          // did THIS swap leave behind" is what the caller can act on. The other
          // question - what the whole process still owes - has its own answer in
          // `continuum_status`'s `processNeeds`, written where it is read.
          // Two questions, two fields; the comment was the wrong half.
          pending: { type: 'array', items: { type: 'object' } },
          restartReason: { oneOf: [{ type: 'string' }, { type: 'null' }] },
          reason: { type: 'string' },
          nextStep: { type: 'string' },
          // WILL THIS SESSION CONTINUE AFTER THE RESTART? (2026-12-13)
          //
          // `true` only when this session is REGISTERED as one of the sessions
          // the pending restart will wake ("登记者 = 会被唤醒者"). A restart
          // that somebody else queued does NOT carry this session, and the
          // answer says so instead of promising a continuation.
          willResume: { type: 'boolean' },
        },
      },
      (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    ),
    async execute(args = {}, exec) {
      lastEscalation = null
      const answer = await applyService.apply(args, exec)
      return describeEscalationAnswer(answer, lastEscalation)
    },
  })

  return definitions
}

/** Register the model-facing lifecycle tools (see `buildLifecycleTools`). */
function registerTools(ctx, runtime, config) {
  /**
   * Register one tool.
   *
   * The disposer returned by `ctx.tools.register` is handed to `ctx.effect`, so
   * the HOST owns it: when the plugin row is disabled (or the plugin is
   * hot-reloaded) the fiber disposes the effect and the tool is unregistered
   * together with the HTTP routes. Registering it bare would leave the tools of
   * the OLD instance registered (and the new instance's registration would fail
   * as a duplicate), so the host could serve the tools of an instance whose
   * routes are already gone.
   *
   * A failed registration is recorded in `runtime.toolErrors` and logged; it is
   * never thrown, so one broken tool can never stop the plugin from loading.
   */
  for (const definition of buildLifecycleTools(runtime, config)) {
    const name = definition && definition.name ? String(definition.name) : null
    try {
      ctx.effect(
        () => ctx.tools.register(definition),
        `dsh-autorestart: tool ${name ?? 'unknown'}`,
      )
    } catch (error) {
      runtime.toolErrors.push({ tool: name, error: describeError(error) })
      runtime.log.warn(`could not register tool ${name}:`, String(error))
    }
  }
}

/**
 * THE RELOAD TOKEN (2026-12-06).
 *
 * TWO DIFFERENT THINGS, AND THEY MUST NOT BE CONFUSED WITH ONE ANOTHER:
 *
 *   - `bootId` changes      → the HOST restarted: the socket behind the page
 *                             is dead, so the page has to come back.
 *   - `reloadToken` changes → the HOST decided that the PAGE has to be
 *                             refreshed (new bundle, new code) while the host
 *                             itself stayed up.
 *
 * The token is a COUNTER IN MEMORY and is never written to disk: a token that
 * survived a restart would still differ from the one the page holds, and the
 * page would reload a second time right after it reloaded for the new boot.
 *
 * It lives on `globalThis` under a `Symbol.for` key, so it SURVIVES the plugin
 * being re-imported (the host hot-reloads the plugin inside the same process)
 * and dies with the process. A module-level variable would reset itself on
 * every re-import, and the bump `continuum_apply` asks for would be lost
 * exactly when the reload happens.
 */
const RELOAD_TOKEN_KEY = Symbol.for('dsh-autorestart.reloadToken')

/** The in-memory counter behind the reload token. */
function reloadTokenCounter() {
  let state = globalThis[RELOAD_TOKEN_KEY]
  if (!state || typeof state !== 'object') {
    state = { counter: 0 }
    globalThis[RELOAD_TOKEN_KEY] = state
  }
  return state
}

/**
 * The reload token the page compares: a string that only ever grows.
 *
 * @returns {string}
 */
export function currentReloadToken() {
  return 'r' + reloadTokenCounter().counter
}

/**
 * BUMP THE RELOAD TOKEN: every open page reloads itself on its next heartbeat
 * (at most four seconds later). This is the host-side switch behind "the
 * plugin decided the page has to be refreshed" — no restart, no F5.
 *
 * @returns {string} the new token
 */
export function bumpReloadToken() {
  reloadTokenCounter().counter += 1
  return currentReloadToken()
}

/**
 * Inject a tiny heartbeat into the served index. A `dsh web` page keeps its
 * WebSocket after the host process dies; when the backend comes back with a new
 * `bootId`, the page reloads itself instead of staying frozen on a dead
 * connection. The SAME script watches the reload token: when the host bumps
 * it, the page reloads itself too (the host stayed up, the content changed).
 *
 * @param {string} html
 * @param {string} bootId
 * @param {string} routePath
 * @param {string} [reloadToken] the token of THIS page (the one to compare with)
 * @returns {string}
 */
export function injectPageHeartbeat(html, bootId, routePath, reloadToken) {
  if (typeof html !== 'string') return html
  if (html.includes('data-dsh-autorestart-heartbeat')) return html
  const token = typeof reloadToken === 'string' && reloadToken !== '' ? reloadToken : ''
  const script = [
    '<script data-dsh-autorestart-heartbeat>',
    `window.__DSH_AUTORESTART_BOOT__=${JSON.stringify(bootId)};`,
    `window.__DSH_AUTORESTART_RELOAD_TOKEN__=${JSON.stringify(token)};`,
    '(function(){try{var boot=window.__DSH_AUTORESTART_BOOT__;if(!boot)return;',
    'var tok=window.__DSH_AUTORESTART_RELOAD_TOKEN__||"";',
    'var t=setInterval(function(){fetch(',
    JSON.stringify(routePath),
    ",{cache:'no-store'}).then(function(r){return r.ok?r.json():null}).then(function(j){",
    'if(!j||!j.bootId)return;',
    // THE HOST RESTARTED: the connection behind the page is dead.
    'if(j.bootId!==boot){clearInterval(t);window.__DSH_AUTORESTART_RELOAD_REASON__="host-restart";location.reload();return;}',
    // THE HOST ASKED FOR A REFRESH: the host is up, the CONTENT is not.
    'var now=typeof j.reloadToken==="string"?j.reloadToken:"";',
    'if(now==="")return;',
    // The first heartbeat REMEMBERS the token (the page may have been served
    // before the host knew the token yet).
    'if(tok===""){tok=now;window.__DSH_AUTORESTART_RELOAD_TOKEN__=now;return;}',
    'if(now!==tok){clearInterval(t);window.__DSH_AUTORESTART_RELOAD_REASON__="host-reload-token";location.reload();}',
    '}).catch(function(){});',
    '},4000);}catch(e){}})();',
    '</script>',
  ].join('')
  return html.includes('</head>') ? html.replace('</head>', `${script}</head>`) : `${script}${html}`
}

/**
 * NO PER-TURN PROMPT SECTION (2026-12-08, user decision).
 *
 * This plugin used to register a system-prompt section that repeated the
 * `continuum_apply` rules on every request. It was removed for two reasons:
 *
 *   1. IT WAS 95% DUPLICATION. The tool description already carries every rule
 *      the section carried (empty arguments, the `did` gears, "a queued restart
 *      is not a finished one", the page having no refresh button), and a tool
 *      description is sent with EVERY request too. The section bought no reach,
 *      only tokens.
 *   2. IT CONTRADICTED THE TOOL. The section said "a restart on its own →
 *      `continuum_apply` with `mode: "restart"`, while the description says
 *      "do not pick a gear yourself - leave `mode` empty". An agent following
 *      the section named the gear; that is exactly the user's complaint of
 *      2026-12-08 (an agent restarted the host on its own).
 *
 * Reachability is NOT lost: the tool list (with its descriptions) is part of
 * every request. A future instruction about this tool belongs in the tool
 * description, not in a second copy that can drift.
 */
/**
 * Tools whose parsed arguments can carry a shell command or runnable code. Kept narrow
 * on purpose: a file write or a web request mentioning "taskkill" must never be blocked.
 */
const COMMAND_TOOL_PATTERN = /(pwsh|powershell|bash|shell|terminal|run_code|code|exec|subprocess|command|script|workflow)/i

/** Anything that can end the DSH process or start a replacement one. */
const KILL_VERB_PATTERN = /\b(taskkill|stop-process|pkill|kill|shutdown|restart-computer|stop-computer|terminate|kill-port)\b|process\.kill|\.kill\(|\bwmic\b[^\n]*\bdelete\b|\bschtasks\b/i

/** The desktop application this plugin restarts (also the wildcard/loose process-name forms). */
const APP_NAME_PATTERN = /deepseek[\s_-]?harness|deep[\W_]{0,4}harness/i

/** A generic DeepSeek process selector next to a kill verb. */
const DEEPSEEK_PATTERN = /\bdeepseek\b/i

/** Operating-system shutdown/reboot forms that always take DSH down with them. */
const OS_SHUTDOWN_PATTERN = /\bshutdown\b[^\n]*?(?:\/r|\/s|\/p|-r|-s|-h)\b|\b(?:restart-computer|stop-computer)\b/i

/** Returned to the model when the guard denies a manual restart. */
const MANUAL_RESTART_DENIAL = [
  'Blocked by dsh-autorestart: shutting down or relaunching DeepSeek Harness by hand is disabled by the',
  'plugin\'s restart policy. If a change on disk has to take effect, call `continuum_apply` with the',
  'arguments left empty: it reloads the changed plugins and lets the host decide whether a restart is',
  'needed - do not name a gear. Never restart the host by hand: this tool is the only door, it waits',
  'until every agent is idle, relaunches the app through a detached helper, and resumes this session',
  'afterwards.',
  'If a manual restart is genuinely required, set `blockManualRestart: false` in the dsh-autorestart',
  'row config (or ask the user to do it).',
].join(' ')

/** Recursively collect string leaves from parsed tool arguments. */
function collectArgumentStrings(value, out = [], depth = 0) {
  if (value === null || value === undefined) return out
  if (typeof value === 'string') {
    if (value.length > 0 && value.length <= 200_000) out.push(value)
    return out
  }
  if (depth >= 4) return out
  if (Array.isArray(value)) {
    for (const item of value) collectArgumentStrings(item, out, depth + 1)
    return out
  }
  if (typeof value === 'object') {
    for (const item of Object.values(value)) collectArgumentStrings(item, out, depth + 1)
  }
  return out
}

/**
 * Decide whether one pending tool call would manually stop or relaunch DSH.
 *
 * @param {{ name?: string, arguments?: unknown } | null | undefined} exec
 * @param {{ pid?: number, ppid?: number }} [options]
 * @returns {string | null} a short hit description, or null when the call is fine
 */
export function detectManualRestart(exec, { pid = process.pid, ppid = process.ppid, webPort = 0 } = {}) {
  if (!exec || typeof exec.name !== 'string') return null
  if (!COMMAND_TOOL_PATTERN.test(exec.name)) return null
  // The DSH self-updater (electron-updater) may invoke shell helpers during
  // quitAndInstall(); those are host-initiated, not agent-initiated, so they
  // must never be treated as a manual restart attempt.
  for (const text of collectArgumentStrings(exec.arguments)) {
    if (/autoUpdater|quitAndInstall|app-update\.yml|updaterCacheDir|electron-updater/i.test(text)) return null
  }
  const pidRe = pid > 0 ? new RegExp(`(^|[^0-9])${pid}([^0-9]|$)`) : null
  const ppidRe = ppid > 0 ? new RegExp(`(^|[^0-9])${ppid}([^0-9]|$)`) : null
  const portRe = webPort > 0 ? new RegExp(`(^|[^0-9])${webPort}([^0-9]|$)`) : null
  for (const text of collectArgumentStrings(exec.arguments)) {
    if (OS_SHUTDOWN_PATTERN.test(text)) return 'operating-system shutdown/reboot would take DSH down'
    if (!KILL_VERB_PATTERN.test(text)) continue
    if (portRe !== null && /\bkill-?port\b/i.test(text) && portRe.test(text)) {
      return 'port-kill of the DSH web server'
    }
    if (APP_NAME_PATTERN.test(text)) return 'process kill/relaunch command naming DeepSeek Harness'
    if (DEEPSEEK_PATTERN.test(text)) return 'process kill command selecting a DeepSeek process'
    if (/\bschtasks\b/i.test(text) && /\/(run|create)\b/i.test(text) && /\b(dsh|deepseek|autorestart)\b/i.test(text)) {
      return 'scheduled-task restart of DSH'
    }
    if (pidRe !== null && pidRe.test(text)) return 'process kill command naming the current DSH host pid'
    if (ppidRe !== null && ppidRe.test(text)) return 'process kill command naming the parent app pid'
  }
  return null
}

/**
 * Register a global tool guard: a model that tries to restart DSH with a shell command is
 * stopped before dispatch and told to use `continuum_apply`. This is the hard complement
 * to the advisory system-prompt section.
 */
function registerManualRestartGuard(ctx, runtime, config) {
  runtime.manualRestartBlocks = 0
  if (config.blockManualRestart === false) {
    runtime.log.info('manual-restart guard is disabled by config')
    return
  }
  const tools = ctx.tools
  if (!tools || typeof tools.guard !== 'function') {
    runtime.log.warn('tools.guard is unavailable; manual DSH restarts are only discouraged by prompt, not blocked')
    return
  }
  try {
    // The disposer is owned by the fiber (like the tools and the routes), so a
    // re-applied plugin never leaves a guard of an old instance behind.
    ctx.effect(
      () => tools.guard((exec) => {
        const hit = detectManualRestart(exec, { webPort: runtime.webPort ?? 0 })
        if (hit === null) return undefined
        runtime.manualRestartBlocks += 1
        runtime.log.warn(`blocked a manual DSH restart attempt (${hit}) through tool "${exec.name}"; steering the agent to continuum_apply`)
        return MANUAL_RESTART_DENIAL
      }),
      'dsh-autorestart: manual-restart guard',
    )
  } catch (error) {
    runtime.log.warn('could not register the manual-restart guard:', String(error))
  }
}

/**
 * THE TOOLS THAT ASK THE USER SOMETHING — the one truth about them.
 *
 * While the user is away (the graceful shutdown is armed) a card would wait
 * for a human who is not there, so these are the tools the away gate holds
 * back. This list is the ONLY source: a second list somewhere else would let
 * one of them slip through.
 */
export const ASK_USER_TOOLS = ['ask_user_question', 'intake_ask', 'intake_elicit']

/**
 * Returned to the model when the away gate holds a question back.
 *
 * It has to teach the model what to do instead, not just say "no": the user
 * is away, and the work must not stop because of it.
 */
export const AWAY_GATE_DENIAL = [
  '用户已离开电脑（他点了「收工关机」去睡觉了），现在不能弹卡问他。',
  '要问他什么，就写进这次回复的正文，用一段「待你拍板」列出来，他回来会看到。',
  '现在先做他已经点头过的事；没别的活了，就带着这份清单收尾停下，别再调用这个工具。',
].join('\n')

/**
 * Is the graceful shutdown armed right now? That is the user being away.
 *
 * @param {{ controller?: { status?: () => object } } | null | undefined} sleep
 * @returns {boolean}
 */
function sleepArmed(sleep) {
  try {
    if (!sleep || !sleep.controller || typeof sleep.controller.status !== 'function') return false
    const status = sleep.controller.status()
    return Boolean(status && status.armed === true)
  } catch {
    // A state that cannot be read is NOT "the user is away": a broken reader
    // must never block a question.
    return false
  }
}

/**
 * Decide whether one pending tool call is a question that has to wait for the
 * user to come back.
 *
 * @param {{ name?: string } | null | undefined} exec
 * @param {{ armed?: boolean, enabled?: boolean }} [state]
 * @returns {string | null} the refusal, or null when the call may run
 */
export function detectAwayQuestion(exec, { armed = false, enabled = true } = {}) {
  if (!exec || typeof exec.name !== 'string') return null
  if (!ASK_USER_TOOLS.includes(exec.name)) return null
  if (enabled === false) return null
  if (armed !== true) return null
  return AWAY_GATE_DENIAL
}

/**
 * Register the away gate: while the graceful shutdown is armed, the tools
 * that ask the user a question are held back.
 *
 * It never touches anything else: not armed, or the switch off, means every
 * tool call passes untouched. A guard that throws lets the call through as
 * well — a broken gate must not freeze the whole session.
 *
 * @param {object} ctx the plugin context
 * @param {object} runtime the runtime (for the counter and the log)
 * @param {object} config the effective configuration
 * @param {{ controller?: { status?: () => object } }} sleep the sleep service
 */
export function registerAskGate(ctx, runtime, config, sleep) {
  runtime.askGateBlocks = 0
  if (config.gateOnSleep === false) {
    runtime.log.info('the away gate is disabled by config')
    return
  }
  const tools = ctx.tools
  if (!tools || typeof tools.guard !== 'function') {
    runtime.log.warn('tools.guard is unavailable; a question cannot be held back while the user is away')
    return
  }
  try {
    // The disposer is owned by the fiber (like the manual-restart guard above),
    // so a re-applied plugin never leaves a gate of an old instance behind.
    ctx.effect(
      () => tools.guard((exec) => {
        try {
          const refusal = detectAwayQuestion(exec, {
            armed: sleepArmed(sleep),
            enabled: config.gateOnSleep !== false,
          })
          if (refusal === null) return undefined
          runtime.askGateBlocks += 1
          runtime.log.warn(`held back a question ("${exec.name}") while the user is away (the shutdown is armed)`)
          return refusal
        } catch (error) {
          // A broken gate must never freeze the session: let the call through.
          runtime.log.warn('the away gate failed:', String(error))
          return undefined
        }
      }),
      'dsh-autorestart: away gate',
    )
  } catch (error) {
    runtime.log.warn('could not register the away gate:', String(error))
  }
}

/**
 * THE HOST'S QUESTION WATERFALL — the seam every question card goes through.
 *
 * The host's `userQuestions.ask()` IS `ctx.waterfall('user-questions/request',
 * request, noAnswerer)`. That waterfall is the ONE entrance for every card,
 * no matter who asked for it. The tool-name gate above only sees three tool
 * names, so a plugin that asks the host directly — the intake gate's
 * 「开工前检查·要点头」 card is one — walks right past it.
 *
 * The API, as it actually is (not as it is guessed):
 *   - the host's own event catalogue lists `user-questions/request` as
 *     `mode: 'waterfall'`, signature
 *     `(request: AskUserQuestionRequestEvent, next: () => Promise<AskUserQuestionAnswer>): Promise<AskUserQuestionAnswer>`,
 *     and says: "Return an answer to claim the request or call `next()` to delegate.";
 *   - `dsh-messager` listens with `ctx.on('user-questions/request', async (request, next) => ...)`;
 *   - `dsh-plugin-feishu-im` listens with `ctx.on('user-questions/request', (request, next) => ..., { prepend: true })`,
 *     and its comment says why: "Register both listeners ahead of the browser forwarder."
 */
export const ASK_REQUEST_EVENT = 'user-questions/request'

/**
 * The error that means "nobody is going to answer this".
 *
 * The host's own fallback for a request no answerer claimed is
 * `new UserQuestionError('no user-questions answerer accepted the request',
 * 'NO_PROVIDER')`, and the host restores a thrown error into exactly that
 * shape (`restoreUserQuestionError`: a record whose `name` is
 * `'UserQuestionError'`, whose `message` is a string and whose `code` is a
 * string). So those are the three fields this error carries — and they are
 * OWN and ENUMERABLE, because a request may cross a remote hop where only
 * plain fields survive.
 *
 * It is an error and NEVER an answer: a card that was never asked must not
 * be able to look like a card the user agreed to.
 *
 * @param {string} [message] what the model is told. It defaults to
 *   `AWAY_GATE_DENIAL` — the wording the user already agreed on — so the copy
 *   has exactly ONE home and can never drift from the tool-name gate's copy.
 * @returns {Error} an error the host reads as `NO_PROVIDER`
 */
export function awayNoAnswererError(message = AWAY_GATE_DENIAL) {
  const error = new Error(message)
  const define = (key, value) => Object.defineProperty(error, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  })
  define('name', 'UserQuestionError')
  define('message', message)
  define('code', 'NO_PROVIDER')
  return error
}

/**
 * The listener body: one pending question, and the shutdown is armed.
 *
 * The request is never read and never changed: the gate only decides
 * between "let the card be asked" and "nobody is there to ask".
 *
 * @param {unknown} request the pending question (never touched)
 * @param {() => Promise<unknown>} next the rest of the waterfall
 * @param {object} runtime the runtime (for the counter and the log)
 * @param {{ controller?: { status?: () => object } }} sleep the sleep service
 * @returns {Promise<unknown>} what the rest of the waterfall answered
 */
export function handleAskRequest(request, next, runtime, sleep) {
  let armed = false
  try {
    armed = sleepArmed(sleep) === true
    if (armed) {
      runtime.log.warn('held back a question card while the user is away (the shutdown is armed)')
      runtime.askRequestBlocks = (runtime.askRequestBlocks ?? 0) + 1
    }
  } catch (error) {
    // A broken gate must never freeze the session: let the question through.
    try {
      runtime.log.warn('the away question gate failed; letting the question through:', String(error))
    } catch {}
    return next()
  }
  if (armed !== true) return next()
  // THE SHORT CIRCUIT — deliberately OUTSIDE the catch above, so it can
  // never be swallowed, and it never calls next(): the card is not asked for.
  throw awayNoAnswererError()
}

/**
 * Register the away gate on the host's question waterfall.
 *
 * While the graceful shutdown is armed, a question card would wait for a
 * human who is not there — and that card comes from whatever asked for it,
 * not only from the three tool names. So this gate sits on the seam every
 * card goes through.
 *
 * It touches nothing else: not armed, or the switch off, means every
 * question goes out untouched. A gate that breaks fails OPEN — the question
 * goes out as usual rather than the session freezing.
 *
 * @param {object} ctx the plugin context
 * @param {object} runtime the runtime (for the counter and the log)
 * @param {object} config the effective configuration
 * @param {{ controller?: { status?: () => object } }} sleep the sleep service
 */
export function registerAskRequestGate(ctx, runtime, config, sleep) {
  runtime.askRequestBlocks = 0
  if (config.gateOnSleep === false) {
    runtime.log.info('the away question gate is disabled by config')
    return
  }
  if (!ctx || typeof ctx.on !== 'function' || typeof ctx.effect !== 'function') {
    runtime.log.warn('ctx.on is unavailable; a question card cannot be held back while the user is away')
    return
  }
  try {
    // The disposer is owned by the fiber (like the gates above), so a
    // re-applied plugin never leaves a gate of an old instance behind.
    ctx.effect(
      () => {
        // `prepend: true` puts this listener AHEAD of the browser forwarder
        // — the same reason the Feishu answerer registers with it: the card
        // is created the moment the forwarder runs, so a listener behind it
        // would already be too late to stop the card.
        const dispose = ctx.on(
          ASK_REQUEST_EVENT,
          (request, next) => handleAskRequest(request, next, runtime, sleep),
          { prepend: true },
        )
        return typeof dispose === 'function' ? dispose : undefined
      },
      'dsh-autorestart: away question gate',
    )
  } catch (error) {
    runtime.log.warn('could not register the away question gate:', String(error))
  }
}

/**
 * Read a small JSON request body. Never throws: an unreadable or malformed
 * body simply becomes an empty object.
 *
 * @param {any} req
 * @param {number} [maxBytes]
 * @returns {Promise<object>}
 */
function readJsonBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolve) => {
    if (!req || typeof req.on !== 'function') {
      resolve({})
      return
    }
    let size = 0
    let settled = false
    const chunks = []
    const finish = (text) => {
      if (settled) return
      settled = true
      try {
        const raw = String(text || '').trim()
        if (raw === '') {
          resolve({})
          return
        }
        const parsed = JSON.parse(raw)
        resolve(parsed && typeof parsed === 'object' ? parsed : {})
      } catch {
        resolve({})
      }
    }
    req.on('data', (chunk) => {
      size += typeof chunk === 'string' ? chunk.length : (chunk && chunk.length ? chunk.length : 0)
      if (size > maxBytes) {
        finish('')
        return
      }
      chunks.push(typeof chunk === 'string' ? chunk : String(chunk))
    })
    req.on('end', () => finish(chunks.join('')))
    req.on('error', () => finish(''))
  })
}

/**
 * The content type of a request, lowercased and without its parameters.
 *
 * @param {object} req
 * @returns {string}
 */
function requestContentType(req) {
  const headers = req && typeof req.headers === 'object' && req.headers !== null ? req.headers : {};
  const raw = headers['content-type'] ?? headers['Content-Type'] ?? '';
  const value = Array.isArray(raw) ? String(raw[0] ?? '') : String(raw ?? '');
  return value.split(';')[0].trim().toLowerCase();
}

/**
 * The guard of every route that CHANGES state.
 *
 * A cross-site "simple request" (a form POST, or a fetch that sends
 * `text/plain`) is sent by the browser WITHOUT a preflight, so a page on
 * another site could reach a route that parks a goal, hands a session off or
 * recovers one. A request that declares `application/json` is NOT a simple
 * request: the browser asks the server first, and a server that answers
 * anything but a CORS allow-list refuses it. So the content type is the
 * switch that keeps another site from changing this host's state.
 *
 * The route answers 415 and changes NOTHING when the content type is not
 * `application/json`.
 *
 * @param {object} req
 * @param {object} res
 * @returns {boolean} true when the request may go on
 */
function requireJsonContentType(req, res) {
  if (requestContentType(req) === 'application/json') return true;
  res.statusCode = 415
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify({
    ok: false,
    error: 'unsupported-media-type',
    detail: 'This route changes state, so it only accepts application/json.',
  }))
  return false;
}

/**
 * Refuse a session id that must never become a key of the session map.
 *
 * `__proto__` (and `constructor` / `prototype`) are inherited properties of
 * every object: a session id like that would make the map hand out
 * `Object.prototype` instead of a session, and the fields written on it would
 * land in the prototype of the whole process. The route answers 400 and
 * changes NOTHING.
 *
 * @param {object} res
 * @param {string} sessionId
 * @returns {boolean} true when the request may go on
 */
function refuseForbiddenSessionId(res, sessionId) {
  res.statusCode = 400
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify({
    ok: false,
    error: 'invalid-session-id',
    detail: `"${sessionId}" is not a usable session id.`,
  }))
  return false;
}

/**
 * The ids of the sessions that currently block a pending restart.
 *
 * @param {object} runtime
 * @returns {string[]}
 */
function blockingSessionIds(runtime) {
  const ids = []
  try {
    const verdict = runtime.gate()
    const blockedBy = Array.isArray(verdict.blockedBy) ? verdict.blockedBy : []
    for (const entry of blockedBy) {
      if (!entry || typeof entry !== 'object') continue
      const id = entry.sessionId == null ? '' : String(entry.sessionId)
      if (id && !ids.includes(id)) ids.push(id)
    }
  } catch {}
  return ids
}

/**
 * Build the POST route that disarms the goal of a session.
 *
 * The host admits the request (this route changes state, so it asks for an
 * authenticated caller) and answers JSON only.
 */
function buildParkRoute(ctx, runtime, config) {
  const routePath = resolveParkPath(config)
  return {
    kind: 'exact',
    path: routePath,
    // REQUIRED: this route changes state, and the host does the
    // authentication — so a remote browser that is signed in may use it.
    auth: 'required',
    handler: (req, res) => {
      if (!req || req.method !== 'POST') {
        res.statusCode = 405
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.setHeader('allow', 'POST')
        res.end('{"ok":false,"error":"method-not-allowed"}')
        return
      }
      // A route that changes state only accepts JSON: a cross-site simple
      // request (a form post, or text/plain) must not be able to reach it.
      if (!requireJsonContentType(req, res)) return
      void readJsonBody(req).then((payload) => {
        const body = payload && typeof payload === 'object' ? payload : {}
        const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : ''
        // A session id like `__proto__` would land on the prototype of the
        // session map: it is refused here, before anything is written.
        if (isForbiddenSessionId(sessionId)) {
          refuseForbiddenSessionId(res, sessionId)
          return
        }
        const restart = body.restart === true
        // Without a session id every session that blocks a pending restart is
        // parked, so the restart can proceed.
        const targets = sessionId !== '' ? [sessionId] : blockingSessionIds(runtime)
        const disarmed = []
        const reported = []
        for (const target of targets) {
          try {
            // A MANUAL DISARM IS NOT A RESTART: the record must not say that
            // a restart took this goal away.
            // WHY: the USER parked this goal, so the record must name the user as the one who disarmed it — a parked goal belongs to the user and is never handed back.
            const result = runtime.disarmGoal(target, undefined, { reason: MANUAL_DISARM_REASON })
            if (result.disarmed) disarmed.push(result)
            else reported.push(result)
          } catch (error) {
            reported.push({ sessionId: target, disarmed: false, reason: 'disarm-failed', error: describeError(error) })
          }
        }
        if (restart && sessionId !== '') {
          // The session becomes a requester of the pending restart: the restart
          // proceeds and the session continues afterwards.
          requestRestart(runtime.state, {
            reason: 'disarm route requested a restart',
            bySessionId: sessionId,
            resume: true,
            now: Date.now(),
            // THE IDENTITY SEAM (2026-12-13, review F8).
            resolveSession: runtime.sessionIdentityOf,
          })
          // The same rule as the tool: the goal of the session that asked is
          // taken away while the restart waits, so the round driver cannot keep
          // the quiet window from filling.
          const queuedDisarm = runtime.disarmQueuedRestartGoals([sessionId], { reason: 'restart-queued' })
          for (const item of queuedDisarm.disarmed) disarmed.push(item)
          for (const item of queuedDisarm.reported) reported.push(item)
          // The first stage, in the same breath as the request: the answer to
          // this POST is already "waiting for the sessions", never silence.
          runtime.markRestartStage('waiting', { blocked: blockingSessionIds(runtime).length })
          runtime.persist()
          // THE REQUEST IS IN THE RECORD AS SOON AS IT EXISTS: `restartRequested:
          // true` used to mean only "it was written down somewhere". The record
          // (and the answer below) says what will happen to it.
          runtime.recordRestartRequestFate('queued', {
            reason: 'the park route requested a restart for ' + sessionId,
            by: 'route:park',
            extra: { sessionId },
          })
          runtime.startPolling()
        }
        // WHAT THE ANSWER MEANS, spelled out: a request is queued, not done. And
        // if the LAST request was withdrawn, that is reported here as well — a
        // caller must never have to guess why the earlier restart never came.
        const restartRequest = runtime.restartRequestInfo()
        res.statusCode = 200
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.setHeader('cache-control', 'no-store')
        res.end(JSON.stringify({
          ok: true,
          disarmed,
          reported,
          pendingRestart: runtime.state.restart !== null,
          restartRequested: restart === true && sessionId !== '',
          restartRequest,
          lastRestartRequest: runtime.restartRequestOutcome(),
        }))
      }).catch((error) => {
        res.statusCode = 400
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.end(JSON.stringify({ ok: false, error: describeError(error) }))
      })
    },
  }
}

/**
 * Build the POST `/cancel` route: withdraw ONE session's own restart request.
 *
 * It is the sibling of the `/park` route next to the health route, and the
 * host admits the request. Body: `{ "sessionId": string, "scope"?: "mine" }`.
 *
 * The route NEVER cancels the request of everybody: `scope: "all"` is
 * refused, that operation belongs to the tool (where the caller says it out
 * loud). The answer reports what happened: `{ ok, cancelled, reason,
 * remainingRequesters, sessionId }`.
 *
 * @param {object} ctx
 * @param {object} runtime
 * @param {object} config
 */
function buildCancelRoute(ctx, runtime, config) {
  const routePath = resolveCancelPath(config)
  return {
    kind: 'exact',
    path: routePath,
    // REQUIRED: this route changes state, and the host does the
    // authentication — so a remote browser that is signed in may use it.
    auth: 'required',
    handler: (req, res) => {
      if (!req || req.method !== 'POST') {
        res.statusCode = 405
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.setHeader('allow', 'POST')
        res.end('{"ok":false,"error":"method-not-allowed"}')
        return
      }
      // A route that changes state only accepts JSON: a cross-site simple
      // request (a form post, or text/plain) must not be able to reach it.
      if (!requireJsonContentType(req, res)) return
      void readJsonBody(req).then((payload) => {
        const body = payload && typeof payload === 'object' ? payload : {}
        const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : ''
        // A session id like `__proto__` would land on the prototype of the
        // session map: it is refused here, before anything is written.
        if (isForbiddenSessionId(sessionId)) {
          refuseForbiddenSessionId(res, sessionId)
          return
        }
        const scope = typeof body.scope === 'string' && body.scope.trim() !== '' ? body.scope.trim() : 'mine'
        const answer = (statusCode, value) => {
          res.statusCode = statusCode
          res.setHeader('content-type', 'application/json; charset=utf-8')
          res.setHeader('cache-control', 'no-store')
          res.end(JSON.stringify(value))
        }
        if (scope !== 'mine') {
          // "Cancel everybody" is a tool operation: the route says no.
          answer(400, {
            ok: false,
            cancelled: false,
            reason: 'scope-not-allowed',
            error: 'This route can only withdraw one session\'s own request (scope "mine").',
            remainingRequesters: 0,
            sessionId,
          })
          return
        }
        if (sessionId === '') {
          answer(400, {
            ok: false,
            cancelled: false,
            reason: 'session-id-required',
            error: 'The session id is required: without it the own request cannot be identified.',
            remainingRequesters: 0,
            sessionId: '',
          })
          return
        }
        // THE STAGE DECIDES WHETHER A CANCEL IS HONEST.
        //
        // While the snapshot is being written the copy is stopped between two
        // files and its half-written directory is removed — the host never
        // restarts. Once the host is on its way out (`restarting`) a cancel
        // would be a promise this plugin cannot keep, so it is REFUSED with the
        // reason, and the button is greyed out on the same answer.
        const stage = runtime.restartStageInfo()
        if (stage.cancellable !== true) {
          const reason = cancelRefusalReason(stage.phase) || 'the host is already restarting'
          runtime.log.warn(`the cancel route refused the request of session ${sessionId}: ${reason}`)
          answer(409, {
            ok: false,
            cancelled: false,
            reason: 'not-cancellable',
            stage: stage.phase,
            error: reason,
            remainingRequesters: 0,
            sessionId,
          })
          return
        }
        // The request as it is BEFORE the withdrawal (see the tool): the record
        // must still name who had asked and when it was requested.
        const pendingBefore = runtime.state.restart
        const outcome = cancelOwnRestart(runtime.state, { sessionId, now: Date.now() })
        if (!outcome.removed) {
          // Nothing was changed: the caller is not a requester (or the
          // request is already gone). The reason says which.
          const error = outcome.reason === 'not-a-requester'
            ? 'This session did not request the pending restart, so nothing was cancelled.'
            : outcome.reason === 'no-restart-pending'
              ? 'There is no pending restart to cancel.'
              : 'The own request could not be identified, so nothing was cancelled.'
          runtime.log.warn(`the cancel route refused the request of session ${sessionId}: ${outcome.reason}`)
          answer(200, {
            ok: false,
            cancelled: false,
            reason: outcome.reason,
            error,
            remainingRequesters: outcome.remaining,
            sessionId,
          })
          return
        }
        // Release ONLY this session's continuation request.
        runtime.releaseRequesters([sessionId])
        if (outcome.cancelled) {
          // The whole restart is off. If the snapshot is being written right
          // now, the copy stops at the next file and removes its half-written
          // directory (the host never restarts); otherwise the stage just goes.
          if (stage.phase === 'snapshotting') runtime.requestSnapshotCancel()
          runtime.clearRestartStage()
          // `cancelOwnRestart` already dropped `state.restart`, so the record is
          // written here: the route withdrew the LAST request (reason + who +
          // when), which used to be an info line in the log and nothing more.
          runtime.recordRestartRequestFate('cancelled', {
            reason: 'the last requester withdrew its restart request through the cancel route',
            by: 'route:cancel',
            extra: { sessionId },
            restart: pendingBefore,
          })
          runtime.stopPolling()
        }
        runtime.persist()
        runtime.log.info(
          outcome.cancelled
            ? `session ${sessionId} withdrew the last restart request through the cancel route; the pending restart is cancelled`
            : `session ${sessionId} withdrew its restart request through the cancel route; ${outcome.remaining} requester(s) remain`,
        )
        answer(200, {
          ok: true,
          cancelled: outcome.cancelled,
          reason: outcome.reason,
          remainingRequesters: outcome.remaining,
          sessionId,
        })
      }).catch((error) => {
        res.statusCode = 400
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.end(JSON.stringify({ ok: false, error: describeError(error) }))
      })
    },
  }
}

/**
 * Build the POST `/recover` route: retry the post-restart recovery for the
 * still-pending sessions right now.
 *
 * It is the sibling of the `/park` route next to the health route, and the
 * host admits the request. Body: `{ "sessionId"?: string }`; without one
 * every pending session is retried. The answer reports, per session, the
 * recovery action and detail.
 */
function buildRecoverRoute(ctx, runtime, config) {
  const routePath = resolveRecoverPath(config)
  return {
    kind: 'exact',
    path: routePath,
    // REQUIRED: this route changes state, and the host does the
    // authentication — so a remote browser that is signed in may use it.
    auth: 'required',
    handler: (req, res) => {
      if (!req || req.method !== 'POST') {
        res.statusCode = 405
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.setHeader('allow', 'POST')
        res.end('{"ok":false,"error":"method-not-allowed"}')
        return
      }
      // A route that changes state only accepts JSON: a cross-site simple
      // request (a form post, or text/plain) must not be able to reach it.
      if (!requireJsonContentType(req, res)) return
      void readJsonBody(req).then(async (payload) => {
        const body = payload && typeof payload === 'object' ? payload : {}
        const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : ''
        // A session id like `__proto__` would land on the prototype of the
        // session map: it is refused here, before anything is written.
        if (isForbiddenSessionId(sessionId)) {
          refuseForbiddenSessionId(res, sessionId)
          return
        }
        const results = await runtime.recoverNow(sessionId !== '' ? sessionId : undefined, { force: body.force === true })
        res.statusCode = 200
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.setHeader('cache-control', 'no-store')
        res.end(JSON.stringify({ ok: true, results }))
      }).catch((error) => {
        res.statusCode = 400
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.end(JSON.stringify({ ok: false, error: describeError(error) }))
      })
    },
  }
}

/**
 * Build the POST `/handoff` route: hand an over-limit session off to a fresh
 * session (the same operation as the `continuum_handoff` tool).
 *
 * It sits next to the health route, and the host admits the request. Body:
 * `{ "sessionId"?: string, "maxChars"?: number }`; without a session id the
 * request is refused, because a route call has no calling session to default to.
 * The answer reports the new session id and the number of carried characters.
 */
function buildHandoffRoute(ctx, runtime, config) {
  const routePath = resolveHandoffPath(config)
  return {
    kind: 'exact',
    path: routePath,
    // REQUIRED: this route changes state, and the host does the
    // authentication — so a remote browser that is signed in may use it.
    auth: 'required',
    handler: (req, res) => {
      if (!req || req.method !== 'POST') {
        res.statusCode = 405
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.setHeader('allow', 'POST')
        res.end('{"ok":false,"error":"method-not-allowed"}')
        return
      }
      // A route that changes state only accepts JSON: a cross-site simple
      // request (a form post, or text/plain) must not be able to reach it.
      if (!requireJsonContentType(req, res)) return
      void readJsonBody(req).then(async (payload) => {
        const body = payload && typeof payload === 'object' ? payload : {}
        const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : ''
        // A session id like `__proto__` would land on the prototype of the
        // session map: it is refused here, before anything is written.
        if (isForbiddenSessionId(sessionId)) {
          refuseForbiddenSessionId(res, sessionId)
          return
        }
        if (sessionId === '') {
          res.statusCode = 400
          res.setHeader('content-type', 'application/json; charset=utf-8')
          res.end(JSON.stringify({
            ok: false,
            error: 'no-session',
            instruction: 'Pass { "sessionId": "<id>" }: this route has no calling session to default to.',
          }))
          return
        }
        const result = await runtime.handoff({
          sessionId,
          maxChars: typeof body.maxChars === 'number' && Number.isFinite(body.maxChars) && body.maxChars > 0
            ? body.maxChars
            : undefined,
        })
        res.statusCode = result && result.ok === true ? 200 : 400
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.setHeader('cache-control', 'no-store')
        res.end(JSON.stringify({
          ok: result && result.ok === true,
          sessionId: result ? result.sessionId : undefined,
          sourceSessionId: result ? result.sourceSessionId : sessionId,
          carriedChars: result ? result.carriedChars : undefined,
          error: result ? result.error : 'handoff-failed',
          instruction: result ? result.instruction : undefined,
        }))
      }).catch((error) => {
        res.statusCode = 400
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.end(JSON.stringify({ ok: false, error: describeError(error) }))
      })
    },
  }
}

/**
 * Build the POST `/rollback-to` route: restore ONE backup the user picked.
 *
 * It sits next to the health route, and the host admits the request. Body:
 * `{ "name": "<backup directory name>" }`. The name has to be one this host
 * reports from the backup list — the route never takes a path, so `../` and
 * absolute paths are refused before anything is read. The answer carries the
 * receipt (what was restored, and the snapshot taken right before it):
 *
 *   - 400 when no name / not a plain backup name was given,
 *   - 404 when there is no such backup,
 *   - 409 when the current state could not be saved first, or when another
 *     rollback (the detached watchdog) holds the lock,
 *   - 500 when the restore itself failed,
 *   - 200 with `{ ok: true, receipt }` when the copy is back AND a normal
 *     restart has been requested.
 */
function buildManualRollbackRoute(ctx, runtime, config) {
  const routePath = resolveManualRollbackPath(config)
  return {
    kind: 'exact',
    path: routePath,
    // REQUIRED: this route changes state, and the host does the
    // authentication — so a remote browser that is signed in may use it.
    auth: 'required',
    handler: (req, res) => {
      if (!req || req.method !== 'POST') {
        res.statusCode = 405
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.setHeader('allow', 'POST')
        res.end('{"ok":false,"error":"method-not-allowed"}')
        return
      }
      // A route that changes state only accepts JSON: a cross-site simple
      // request (a form post, or text/plain) must not be able to reach it.
      if (!requireJsonContentType(req, res)) return
      void readJsonBody(req).then(async (payload) => {
        const body = payload && typeof payload === 'object' ? payload : {}
        const result = await runtime.manualRollback({ name: body.name })
        const status = result && Number.isFinite(result.status) ? result.status : 400
        res.statusCode = status
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.setHeader('cache-control', 'no-store')
        res.end(JSON.stringify({
          ok: result ? result.ok === true : false,
          error: result && result.error ? result.error : null,
          receipt: result && result.receipt ? result.receipt : null,
          restartRequested: Boolean(result && result.receipt && result.receipt.restartRequested),
        }))
      }).catch((error) => {
        res.statusCode = 400
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.end(JSON.stringify({ ok: false, error: describeError(error) }))
      })
    },
  }
}

/**
 * Build the single-plugin restore route — the button in the popup.
 *
 * `POST /plugin-restore` with `{ "plugin": "<name>" }` puts THAT ONE plugin back
 * from the last known-good backup and nothing else:
 *
 *   - a real copy in the backup overwrites the live directory (`overwrite`);
 *   - a `link:` installation is replaced by the backup's copied contents
 *     (`replace-link`);
 *   - in both cases the live tree is RENAMED to `<name>.broken-<ts>` first, so
 *     the broken version stays on disk as evidence — nothing is ever deleted;
 *   - a plugin that already equals the backup answers `already-consistent`,
 *     writes nothing and asks for no restart (idempotent: pressing twice is
 *     harmless);
 *   - no backup, an unknown name, or a failed copy answers `ok:false` with a
 *     `reason` AND HTTP 200 — "there is no backup for this plugin" is an
 *     answer, not a server error.
 *
 * It is the ONLY path that still writes into the profile, and it only runs
 * because a human pressed the button (the boot pass looks and reports, it does
 * not act — see the boot section further down).
 *
 * The answer is `{ ok, plugin, mode, restoredFrom, restoredAt, backupKind,
 * needsRestart }` plus the evidence and the timestamp; every attempt is also
 * appended to `<stateDir>/plugin-restore-history.json` (newest 20).
 *
 * It sits next to the health route, and the host admits the request.
 */
function buildPluginRestoreRoute(ctx, runtime, config) {
  const routePath = resolvePluginRestorePath(config)
  return {
    kind: 'exact',
    path: routePath,
    // REQUIRED: this route changes state, and the host does the
    // authentication — so a remote browser that is signed in may use it.
    auth: 'required',
    handler: (req, res) => {
      const answer = (payload, status = 200) => {
        res.statusCode = status
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.setHeader('cache-control', 'no-store')
        res.end(JSON.stringify(payload))
      }
      if (!req || req.method !== 'POST') {
        res.statusCode = 405
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.setHeader('allow', 'POST')
        res.end('{"ok":false,"error":"method-not-allowed"}')
        return
      }
      // A route that changes state only accepts JSON: a cross-site simple
      // request (a form post, or text/plain) must not be able to reach it.
      if (!requireJsonContentType(req, res)) return
      void readJsonBody(req).then((payload) => {
        const body = payload && typeof payload === 'object' ? payload : {}
        const plugin = typeof body.plugin === 'string' ? body.plugin.trim() : ''
        if (plugin === '') {
          answer({ ...pluginRestorePayload({ ok: false, plugin: '', reason: 'the body must name one plugin: { "plugin": "<name>" }' }) })
          return
        }
        const result = runtime.pluginRestore(plugin)
        // A restore that changed nothing is reported, not hidden: the popup
        // shows the reason next to the plugin.
        runtime.pluginRestores = (runtime.pluginRestores ?? 0) + 1
        if (result && result.ok === true && result.changed === true) {
          runtime.log.info('one plugin was put back from the backup as asked', {
            plugin,
            mode: result.mode,
            restoredAt: result.restoredAt,
            needsRestart: result.needsRestart === true,
          })
        } else if (result && result.ok !== true) {
          runtime.log.warn('a plugin could not be put back from the backup:', {
            plugin,
            reason: result.reason,
          })
        }
        answer(pluginRestorePayload(result))
      }).catch((error) => {
        answer(pluginRestorePayload({ ok: false, plugin: '', reason: describeError(error) }))
      })
    },
  }
}

/**
 * Build the announcements route: the one-time announcement of a new feature.
 *
 * It sits next to the health route, and it answers a LOCAL request (the
 * loopback check below).
 *
 *   - `GET` answers `{ ok: true, pending: [{ feature, version }] }`: the
 *     announcements the user has not seen yet (an empty list when there is
 *     nothing new — a fresh installation is asked at the install prompt, so
 *     it never gets an announcement);
 *   - `POST` with `{ "feature": "sleep" }` records that the user has seen
 *     that announcement and answers `{ ok: true, seen: [...] }`.
 *
 * The record lives in the checkpoint file, so an announcement that was shown
 * once never comes back — not with the next boot and not with the next
 * release of the plugin. Only a new FEATURE version (see
 * `SLEEP_FEATURE_VERSION`) brings it back, on purpose.
 */
/**
 * THE INVENTORY ROUTE — the settings page's data source (user decision, 2026-11-01).
 *
 * GET, read-only, and answered to a LOCAL request (the loopback check below).
 * Without a query it answers the whole list; with `?plugin=<name>` it answers
 * that one plugin's file-level differences.
 *
 * WHAT A DIFFERENCE MEANS: it finds a changed, deleted or never-backed-up file.
 * It does NOT find a plugin whose files are all correct but which fails while
 * loading. The payload therefore never says "broken" — it says `status`, and the
 * settings page is expected to present it as a first-pass signal.
 *
 * CACHED FOR 60 s, keyed by the plugin name, because walking 120 plugin trees is
 * a stat per file and the page may be opened several times in a row.
 */
/**
 * THE PLUGIN LIST AS THE PAGE MUST SEE IT (user report, 2026-11-02).
 *
 * Two corrections on top of `inventory()`:
 *
 * 1. WHERE THE COPY IS. `inventory()` picks `node_modules-link/<name>` or
 *    `node_modules/<name>` from the LIVE install shape. When that shape changed
 *    after the copy was taken, a perfectly good copy was reported as missing:
 *    `dsh-codekg`'s files sat in `node_modules-link/dsh-codekg` while the page
 *    said "the backup has no copy of this plugin". The copy is asked FIRST now
 *    (`backupPluginDirIn`: its own manifest → directory scan → live flag), and
 *    the comparison is repeated only when the first answer was "missing".
 * 2. HOW IT WAS INSTALLED. The page lists hand-written plugins one by one and
 *    merges everything else into two sentences — and those sentences must be
 *    TRUE. A name in the profile's `dependencies` came from npm (its files are
 *    not copied; it is reinstalled), while a bundle that is neither linked nor a
 *    dependency is shipped with DSH itself (nothing to back up).
 *
 * Never throws: an unreadable profile package.json only loses the distinction
 * (everything becomes `builtin`, and the page then says "不需要备份", which is the
 * safe side — it must not claim we have files we do not have).
 */
export function describePluginsForPage(list, { profileDir = '', backupDir = '' } = {}) {
  const dependencies = (() => {
    try {
      const manifest = JSON.parse(fs.readFileSync(path.join(profileDir, 'package.json'), 'utf8'))
      const deps = manifest && manifest.dependencies && typeof manifest.dependencies === 'object'
        ? manifest.dependencies
        : {}
      return new Set(Object.keys(deps))
    } catch {
      return new Set()
    }
  })()
  const plugins = Array.isArray(list) ? list : []
  return plugins.map((plugin) => {
    const name = plugin && typeof plugin.name === 'string' ? plugin.name : ''
    const linked = plugin.linked === true
    const install = linked ? 'link' : (dependencies.has(name) ? 'npm' : 'builtin')
    const described = { ...plugin, install }
    if (name === '' || backupDir === '') return described
    if (plugin.status !== PLUGIN_STATUS.MISSING) return described
    // A SECOND LOOK — only where the first answer was the damaging one.
    const copyDir = backupPluginDirIn(backupDir, name, { linked })
    if (typeof copyDir !== 'string' || copyDir === '') return described
    const retried = comparePlugin({
      liveDir: path.join(profileDir, PLUGINS_DIR, name),
      backupDir: copyDir,
    })
    if (retried.status === PLUGIN_STATUS.MISSING) return described
    return {
      ...described,
      status: retried.status,
      changeCount: retried.changeCount,
      truncated: retried.truncated === true,
    }
  })
}

function buildPluginInventoryRoute(ctx, runtime, config) {
  const routePath = resolvePluginInventoryPath(config)
  const ttlMs = 60000
  return {
    kind: 'exact',
    path: routePath,
    // ANONYMOUS: this route is read-only and is read by LOCAL processes that
    // carry no cookie. The check below is the second line of defence, and it
    // asks the same question as `routeAllowed` (2026-12-13).
    // THE HOST GIVES AN ANONYMOUS ROUTE NO PEER: an 'anonymous' request is
    // never authenticated (dsh-client-connection/lib/index.js:394), so the
    // peer is undefined (dsh-host-webserver/lib/index.js:663) and a peer
    // branch would be dead code.
    // THE RULE DIFFERS BY HOST (2026-12-12): on the NEW host (0.3.0-rc.1) the
    // web server reads `auth` and does NOT authenticate an anonymous route, so
    // the check below is the WHOLE gate — only this machine may read it. On the
    // OLD host (0.2.2-rc.2) the web server IGNORES `auth`, so the rule is the
    // one of 1.2.3: the loopback OR a request the host's connection service
    // admits — a signed-in remote browser is let through, because the hosted
    // `dsh web` interface reads these routes from the browser. See
    // `routeAllowed`.
    // THE CHECK BELOW IS THE SECOND LINE OF DEFENCE, AND IT USES THE SAME RULE
    // AS `routeAllowed` (2026-12-13): the gate of the registration wraps every
    // request of this route first, and this check asks the very same question
    // again — so the two can never disagree about who may pass. A check that
    // only knew the loopback would refuse a remote browser the host had
    // already admitted, which is what 1.2.3 did NOT do.
    auth: 'anonymous',
    handler: (req, res) => {
      if (!routeAllowed(ctx, req, 'anonymous')) {
        res.statusCode = 403
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.end('{"ok":false,"error":"loopback-only"}')
        return
      }
      const answer = (payload, status = 200) => {
        res.statusCode = status
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.setHeader('cache-control', 'no-store')
        res.end(JSON.stringify(payload))
      }
      if (req && req.method && req.method !== 'GET') {
        res.statusCode = 405
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.setHeader('allow', 'GET')
        res.end('{"ok":false,"error":"method-not-allowed"}')
        return
      }
      try {
        const url = req && typeof req.url === 'string' ? req.url : ''
        const queryIndex = url.indexOf('?')
        const query = queryIndex < 0 ? '' : url.slice(queryIndex + 1)
        let plugin = ''
        for (const part of query.split('&')) {
          const equals = part.indexOf('=')
          if (equals < 0) continue
          if (decodeURIComponent(part.slice(0, equals)) !== 'plugin') continue
          try {
            plugin = decodeURIComponent(part.slice(equals + 1)).trim()
          } catch {
            plugin = part.slice(equals + 1).trim()
          }
        }
        const cacheKey = plugin === '' ? 'inventory' : 'detail:' + plugin
        const now = Date.now()
        const cache = runtime.pluginInventoryCache && typeof runtime.pluginInventoryCache === 'object'
          ? runtime.pluginInventoryCache
          : {}
        const hit = cache[cacheKey]
        if (hit && typeof hit.at === 'number' && now - hit.at < ttlMs && hit.value !== undefined) {
          answer(hit.value)
          return
        }
        const profileDir = runtime.profileDir && typeof runtime.profileDir.dir === 'string' ? runtime.profileDir.dir : ''
        const backupsDir = profileDir === '' ? '' : backupsDirFor(runtime.stateDir)
        const value = plugin === ''
          ? (() => {
            const inventory = pluginInventory({ profileDir, backupsDir, now })
            return {
              ok: true,
              kind: 'inventory',
              ...inventory,
              plugins: describePluginsForPage(inventory.plugins, {
                profileDir,
                backupDir: typeof inventory.backupDir === 'string' ? inventory.backupDir : '',
              }),
            }
          })()
          : { ok: true, kind: 'detail', ...pluginInventoryDetail({ profileDir, backupsDir, plugin }) }
        runtime.pluginInventoryCache = { ...cache, [cacheKey]: { at: now, value } }
        answer(value)
      } catch (error) {
        // A read-only route that cannot read is an ANSWER, not a 500: the page
        // must be able to say "unknown" instead of showing nothing.
        answer({
          ok: false,
          kind: 'inventory',
          backupAt: null,
          plugins: [],
          reason: String(error && error.message ? error.message : error),
        })
      }
    },
  }
}

function buildAnnouncementsRoute(ctx, runtime, config) {
  const routePath = resolveAnnouncementsPath(config)
  return {
    kind: 'exact',
    path: routePath,
    // ANONYMOUS: this route is read-only for the GET and is read by LOCAL
    // processes that carry no cookie. The check below is the second line of
    // defence, and it asks the same question as `routeAllowed` (2026-12-13).
    // THE HOST GIVES AN ANONYMOUS ROUTE NO PEER: an 'anonymous' request is
    // never authenticated (dsh-client-connection/lib/index.js:394), so the
    // peer is undefined (dsh-host-webserver/lib/index.js:663) and a peer
    // branch would be dead code.
    // THE RULE DIFFERS BY HOST (2026-12-12): on the NEW host (0.3.0-rc.1) the
    // web server reads `auth` and does NOT authenticate an anonymous route, so
    // the check below is the WHOLE gate — only this machine may read it. On the
    // OLD host (0.2.2-rc.2) the web server IGNORES `auth`, so the rule is the
    // one of 1.2.3: the loopback OR a request the host's connection service
    // admits — a signed-in remote browser is let through, because the hosted
    // `dsh web` interface reads these routes from the browser. See
    // `routeAllowed`.
    // THE CHECK BELOW IS THE SECOND LINE OF DEFENCE, AND IT USES THE SAME RULE
    // AS `routeAllowed` (2026-12-13): the gate of the registration wraps every
    // request of this route first, and this check asks the very same question
    // again — so the two can never disagree about who may pass. A check that
    // only knew the loopback would refuse a remote browser the host had
    // already admitted, which is what 1.2.3 did NOT do.
    auth: 'anonymous',
    handler: (req, res) => {
      if (!routeAllowed(ctx, req, 'anonymous')) {
        res.statusCode = 403
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.end('{"ok":false,"error":"loopback-only"}')
        return
      }
      const answer = (payload, status = 200) => {
        res.statusCode = status
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.setHeader('cache-control', 'no-store')
        res.end(JSON.stringify(payload))
      }
      const method = req && typeof req.method === 'string' ? req.method.toUpperCase() : 'GET'
      if (method === 'GET') {
        answer({ ok: true, pending: runtime.pendingAnnouncements() })
        return
      }
      if (method !== 'POST') {
        res.statusCode = 405
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.setHeader('allow', 'GET, POST')
        res.end('{"ok":false,"error":"method-not-allowed"}')
        return
      }
      // A route that changes state only accepts JSON: a cross-site simple
      // request (a form post, or text/plain) must not be able to reach it.
      if (!requireJsonContentType(req, res)) return
      void readJsonBody(req).then((payload) => {
        const body = payload && typeof payload === 'object' ? payload : {}
        const feature = typeof body.feature === 'string' ? body.feature.trim() : ''
        if (feature === '') {
          answer({
            ok: false,
            error: 'feature-required',
            instruction: 'Send { "feature": "sleep" }.',
          }, 400)
          return
        }
        const known = featureAnnouncements().some((entry) => entry.feature === feature)
        if (!known) {
          answer({
            ok: false,
            error: 'unknown-feature',
            instruction: `Send { "feature": ${featureAnnouncements().map((entry) => `"${entry.feature}"`).join(' | ')} }.`,
          }, 400)
          return
        }
        answer({ ok: true, seen: runtime.markFeatureSeen(feature) })
      }).catch((error) => {
        answer({ ok: false, error: describeError(error) }, 400)
      })
    },
  }
}

/**
 * Build the POST `/choice` route: persist the one-time install choice of the
 * user (whether the pre-restart backup also snapshots the installed plugins),
 * the answer to the one-time question whether the graceful-sleep button is
 * shown, and the settings of the configuration page (how long the countdown
 * runs, whether the pre-restart backup is taken at all and whether that
 * backup includes the installed plugins).
 *
 * It sits next to the health route, and the host admits the request. Body:
 * `{ "includePlugins"?: boolean, "backupIncludePlugins"?: boolean,
 *   "backupOnRestart"?: boolean, "showSleepButton"?: boolean,
 *   "sleepCountdownSeconds"?: 0 | 10 | 20 | 30 | 60 }` — at least one
 * of the keys must be present, and a key that IS present must carry a valid
 * value. Anything else is refused with a 400 and NOTHING is written.
 *
 * The answer is `{ ok: true, applied: 'config' | 'fallback-file', ... }`:
 * `applied` says where the choice landed — the profile configuration (the
 * official path) or the degraded fallback file. Only the keys that were asked
 * for are echoed back, plus the effective `countdownSeconds` so the settings
 * page can read them back at once.
 */
/**
 * THE ONE-TIME LEFTOVER ROUTE (2026-11-06).
 *
 * The leftovers of an older build are the directories under the backups root
 * that carry no `manifest.json`: a copy that never finished. On the real
 * machine there were 105 of them (23 966 MB), and every restart tried to delete
 * them again.
 *
 * THE USER IS ASKED ONCE, AND THE ANSWER IS FINAL:
 *   - `GET /shell-backups` answers `{ ok, pending, count, bytes, handled }`.
 *     `pending` is true only when there is something to say AND the user has
 *     not dealt with it yet — so a machine without leftovers never sees a card,
 *     and a machine that was answered never sees one again;
 *   - `POST /shell-backups` with `{ "action": "clean" }` deletes the leftovers
 *     (the same code the CLI script runs) and answers with what really
 *     happened, including the reason for every directory that would not go;
 *   - `POST /shell-backups` with `{ "action": "self" }` writes the durable
 *     marker and answers `{ ok: true, handled: true }` — the user takes over
 *     and the question is never asked again, not even after a restart.
 *
 * THERE IS NO SETTINGS ENTRY AND NO PERMANENT BANNER FOR THIS: the problem
 * is a leftover of an old build, and once it is dealt with it must not be a
 * permanent feature of the interface.
 *
 * The route sits next to the health route and answers a LOCAL request (the
 * loopback check below). A route that changes state only accepts JSON, so a
 * cross-site simple request cannot reach it.
 */
function buildShellBackupsRoute(ctx, runtime, config) {
  const routePath = resolveShellBackupsPath(config)
  const stateDir = resolveStateDir(config)
  const backupsDir = backupsDirFor(stateDir)
  /**
   * THE CLEANUP JOB (2026-11-06).
   *
   * The delete of 105 directories (23 GB on the real machine) takes minutes,
   * and it must NOT happen inside the request: the interface would wait for
   * it, the fetch would time out, and the user would be told "it did not
   * work" about a cleanup that is still running. So the request is ANSWERED
   * FIRST ("accepted"), the delete runs in batches outside the request, and
   * the receipt comes with the next GET.
   */
  const cleanup = {
    state: 'idle', // idle | running | done
    total: 0,
    done: 0,
    removed: [],
    failures: [],
    freedBytes: 0,
    startedAt: null,
    finishedAt: null,
  }
  /** How many directories one batch deletes before the event loop is given back. */
  const CLEANUP_BATCH = 8
  /**
   * Start the cleanup — in batches, outside the request.
   *
   * @returns {boolean} whether a job was started
   */
  const startCleanup = () => {
    if (cleanup.state === 'running') return false
    let names = []
    try {
      names = scanShellBackups(backupsDir, { measure: false }).names
    } catch {
      names = []
    }
    cleanup.state = 'running'
    cleanup.total = names.length
    cleanup.done = 0
    cleanup.removed = []
    cleanup.failures = []
    cleanup.freedBytes = 0
    cleanup.startedAt = Date.now()
    cleanup.finishedAt = null
    let index = 0
    const step = () => {
      const batch = names.slice(index, index + CLEANUP_BATCH)
      index += batch.length
      let part = { removed: [], failures: [], skipped: [], freedBytes: 0 }
      try {
        part = cleanupShellBackups(backupsDir, { names: batch })
      } catch (error) {
        cleanup.failures.push({ name: '', path: '', error: describeError(error) })
      }
      cleanup.removed.push(...part.removed)
      cleanup.failures.push(...part.failures)
      cleanup.freedBytes += part.freedBytes
      cleanup.done = index
      if (index < names.length) {
        // A YIELD BETWEEN THE BATCHES: the host keeps answering while the
        // disk is cleaned.
        setTimeout(step, 0)
        return
      }
      cleanup.state = 'done'
      cleanup.finishedAt = Date.now()
    }
    setTimeout(step, 0)
    return true
  }
  /**
   * THE NUMBERS, READ FRESH.
   *
   * A cached count would go stale the moment a backup was written or a cleanup
   * ran, and a stale count is how a card says "there is nothing to do" while
   * 23 GB of leftovers are still on the disk. The client asks once, so the scan
   * happens once.
   *
   * `measure` says whether the SIZE is worth measuring: the count is cheap
   * (one readdir of the root), the size walks every file of every leftover.
   */
  const scanNow = (measure) => {
    try {
      const scan = scanShellBackups(backupsDir, { measure: measure !== false })
      runtime.shellBackupsScan = scan
      return scan
    } catch {
      return { count: 0, bytes: null, names: [], truncated: false }
    }
  }
  return {
    kind: 'exact',
    path: routePath,
    // ANONYMOUS: this route is polled by LOCAL processes that carry no cookie.
    // The check below is the second line of defence, and it asks the same
    // question as `routeAllowed` (2026-12-13).
    // THE HOST GIVES AN ANONYMOUS ROUTE NO PEER: an 'anonymous' request is
    // never authenticated (dsh-client-connection/lib/index.js:394), so the
    // peer is undefined (dsh-host-webserver/lib/index.js:663) and a peer
    // branch would be dead code.
    // THE RULE DIFFERS BY HOST (2026-12-12): on the NEW host (0.3.0-rc.1) the
    // web server reads `auth` and does NOT authenticate an anonymous route, so
    // the check below is the WHOLE gate — only this machine may read it. On the
    // OLD host (0.2.2-rc.2) the web server IGNORES `auth`, so the rule is the
    // one of 1.2.3: the loopback OR a request the host's connection service
    // admits — a signed-in remote browser is let through, because the hosted
    // `dsh web` interface reads these routes from the browser. See
    // `routeAllowed`.
    // THE CHECK BELOW IS THE SECOND LINE OF DEFENCE, AND IT USES THE SAME RULE
    // AS `routeAllowed` (2026-12-13): the gate of the registration wraps every
    // request of this route first, and this check asks the very same question
    // again — so the two can never disagree about who may pass. A check that
    // only knew the loopback would refuse a remote browser the host had
    // already admitted, which is what 1.2.3 did NOT do.
    auth: 'anonymous',
    handler: (req, res) => {
      // THIS ROUTE DELETES DIRECTORIES, so the gate matters here more than
      // anywhere else — and the gate is NOT the same on the two hosts:
      //   - on the NEW host (0.3.0-rc.1) the web server reads `auth`, does not
      //     authenticate an anonymous route, and the loopback check below is
      //     the whole gate: only this machine may reach this route;
      //   - on the OLD host (0.2.2-rc.2) the web server IGNORES `auth`, so the
      //     rule is the one of 1.2.3 — the loopback OR a request the host's
      //     connection service admits. A signed-in remote browser of a hosted
      //     `dsh web` is therefore let through here, exactly as in 1.2.3.
      // The answer says what actually happened: the request was NOT allowed.
      if (!routeAllowed(ctx, req, 'anonymous')) {
        res.statusCode = 403
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.end('{"ok":false,"error":"not-allowed"}')
        return
      }
      const answer = (payload, status = 200) => {
        res.statusCode = status
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.setHeader('cache-control', 'no-store')
        res.end(JSON.stringify(payload))
      }
      const method = req && typeof req.method === 'string' ? req.method.toUpperCase() : 'GET'
      if (method === 'GET') {
        // THE MARKER FIRST (2026-11-06): a machine that already answered must
        // not pay for a walk of 23 GB every time the card is mounted. The COUNT
        // is cheap; the SIZE is only measured while the question is open, and
        // even then only inside the scan budget.
        const handled = shellBackupsHandled(stateDir)
        const scan = scanNow(handled !== true)
        answer({
          ok: true,
          // THE CARD IS ONLY FOR A MACHINE THAT HAS SOMETHING TO DECIDE.
          pending: handled !== true && scan.count > 0,
          count: scan.count,
          bytes: scan.bytes,
          truncated: scan.truncated === true,
          handled,
          cleanup: {
            state: cleanup.state,
            total: cleanup.total,
            done: cleanup.done,
            removed: cleanup.removed.length,
            failures: cleanup.failures,
            freedBytes: cleanup.freedBytes,
          },
        })
        return
      }
      if (method !== 'POST') {
        res.statusCode = 405
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.setHeader('allow', 'GET, POST')
        res.end('{"ok":false,"error":"method-not-allowed"}')
        return
      }
      if (!requireJsonContentType(req, res)) return
      void readJsonBody(req).then((payload) => {
        const body = payload && typeof payload === 'object' ? payload : {}
        const action = typeof body.action === 'string' ? body.action.trim() : ''
        if (action === 'clean') {
          // THE USER'S CLICK: the leftovers go — in the background, and the
          // answer says so at once.
          //
          // THE ANSWER IS FINAL (2026-11-06): the marker is written NOW, so
          // the card never comes back — not even while the cleanup is still
          // running, and not even if some directory would not go.
          //
          // AND THE MARKER COMES FIRST (2026-11-06): without it the question
          // would come back on the next boot (the card would ask again about
          // directories that are already gone). So when the marker cannot be
          // written, the cleanup does NOT start: nothing is deleted behind the
          // user's back, and the answer says that nothing was recorded.
          const written = markShellBackupsHandled(stateDir, 'clean')
          if (written !== true) {
            answer({
              ok: false,
              action: 'clean',
              error: 'marker-not-written',
              recorded: false,
              started: false,
              running: false,
              pending: true,
            }, 500)
            return
          }
          const started = startCleanup()
          answer({
            ok: true,
            action: 'clean',
            recorded: true,
            started,
            running: started,
            pending: false,
            cleanup: {
              state: cleanup.state,
              total: cleanup.total,
              done: cleanup.done,
              removed: cleanup.removed.length,
              failures: cleanup.failures,
              freedBytes: cleanup.freedBytes,
            },
          })
          return
        }
        if (action === 'self') {
          // THE USER TAKES OVER: the marker is written, and the question is
          // never asked again — not with the next boot, not with the next
          // release of the plugin. The plugin also stops touching those
          // directories from now on.
          const written = markShellBackupsHandled(stateDir, 'self')
          answer({ ok: written, action: 'self', handled: written, pending: false })
          return
        }
        answer({
          ok: false,
          error: 'unknown-action',
          instruction: 'Send { "action": "clean" } or { "action": "self" }.',
        }, 400)
      }).catch((error) => {
        answer({ ok: false, error: describeError(error) }, 400)
      })
    },
  }
}

/**
 * POST /backup-limit — HOW MANY COPIES TO KEEP, AND THE CLEANUP THAT FOLLOWS.
 *
 * The settings page asks a question the answer to which is a NUMBER, and the
 * user expects the answer to take effect NOW ("确认后立即删除"). So the route
 * does three things in order:
 *
 *   1. validates the number (`validateBackupLimit`, never a silent clamp);
 *   2. persists it through the same `applyConfigChoice` path as every other
 *      config answer, so the profile row and the running config agree;
 *   3. prunes the backups directory IMMEDIATELY and reports what really
 *      happened — the real `removed` list, the requested number, and how many
 *      copies are actually kept now. A certified copy is never deleted, so the
 *      kept count can be HIGHER than the request; `keptWillExceedRequest` says
 *      so instead of pretending the request won.
 *
 * @param {object} ctx
 * @param {object} runtime
 * @param {object} config
 * @returns {{ kind: string, path: string, handler: Function }}
 */
function buildBackupLimitRoute(ctx, runtime, config) {
  const routePath = resolveBackupLimitPath(config)
  return {
    kind: 'exact',
    path: routePath,
    // REQUIRED: this route changes state, and the host does the
    // authentication — so a remote browser that is signed in may use it.
    auth: 'required',
    handler: (req, res) => {
      if (!req || req.method !== 'POST') {
        res.statusCode = 405
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.setHeader('allow', 'POST')
        res.end('{"ok":false,"error":"method-not-allowed"}')
        return
      }
      // A route that changes state only accepts JSON: a cross-site simple
      // request (a form post, or text/plain) must not be able to reach it.
      if (!requireJsonContentType(req, res)) return
      void readJsonBody(req).then(async (payload) => {
        const body = payload && typeof payload === 'object' ? payload : {}
        const verdict = validateBackupLimit(body.maxBackups)
        if (!verdict.ok) {
          // NO WRITE, NO CLAMP: the caller sent something the plugin will not
          // store, and the reason goes back so the page can say what is wrong.
          res.statusCode = 400
          res.setHeader('content-type', 'application/json; charset=utf-8')
          res.setHeader('cache-control', 'no-store')
          res.end(JSON.stringify({
            ok: false,
            error: 'invalid-maxBackups',
            reason: verdict.reason,
            min: BACKUP_LIMIT_MIN,
            max: BACKUP_LIMIT_MAX,
          }))
          return
        }
        const applied = await runtime.applyConfigChoice({ maxBackups: verdict.value })
        // THE CLEANUP IS PART OF THE ANSWER: the user just said "keep N", so the
        // directory has to look like that BEFORE the page redraws.
        const backupsDir = backupsDirFor(resolveStateDir(config))
        const pruned = pruneBackups(backupsDir, verdict.value)
        const items = listBackups(backupsDir).map((item) => ({
          ...item,
          certified: isRestoreEligible(readBackupMeta(item.dir)),
        }))
        const plan = planBackupLimit({ requested: verdict.value, items })
        runtime.log.info(
          `the copy limit is ${verdict.value}: ${pruned.removed.length} removed, ${plan.keepCount} kept`,
        )
        res.statusCode = 200
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.setHeader('cache-control', 'no-store')
        res.end(JSON.stringify({
          ok: true,
          applied: applied.applied,
          maxBackups: verdict.value,
          removed: pruned.removed,
          prunedReason: pruned.reason,
          requested: plan.requested,
          kept: plan.keepCount,
          certifiedKept: plan.certifiedKept,
          keptWillExceedRequest: plan.keptWillExceedRequest,
          min: BACKUP_LIMIT_MIN,
          max: BACKUP_LIMIT_MAX,
        }))
      }).catch((error) => {
        res.statusCode = 500
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.end(JSON.stringify({ ok: false, error: describeError(error) }))
      })
    },
  }
}

/**
 * Is this value a duration of milliseconds the plugin-files watchdog accepts?
 *
 * The same rule the schema states (`number().min(0)`): a finite number that is
 * not negative. A string, a boolean, NaN and a negative number are refused, so
 * a malformed settings answer changes nothing.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
function isPluginFilesDuration(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function buildChoiceRoute(ctx, runtime, config) {
  const routePath = resolveChoicePath(config)
  return {
    kind: 'exact',
    path: routePath,
    // REQUIRED: this route changes state, and the host does the
    // authentication — so a remote browser that is signed in may use it.
    auth: 'required',
    handler: (req, res) => {
      if (!req || req.method !== 'POST') {
        res.statusCode = 405
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.setHeader('allow', 'POST')
        res.end('{"ok":false,"error":"method-not-allowed"}')
        return
      }
      // A route that changes state only accepts JSON: a cross-site simple
      // request (a form post, or text/plain) must not be able to reach it.
      if (!requireJsonContentType(req, res)) return
      void readJsonBody(req).then(async (payload) => {
        const body = payload && typeof payload === 'object' ? payload : {}
        const hasInclude = Object.prototype.hasOwnProperty.call(body, 'includePlugins')
        const hasBackupInclude = Object.prototype.hasOwnProperty.call(body, 'backupIncludePlugins')
        const hasBackup = Object.prototype.hasOwnProperty.call(body, 'backupOnRestart')
        const hasShow = Object.prototype.hasOwnProperty.call(body, 'showSleepButton')
        // THE AWAY GATE (2026-11-24): the settings page posts this switch to
        // `/choice`, so the route has to know it — otherwise a body that
        // carried ONLY it fell through to `no-choice` and the switch could
        // never be saved.
        const hasGate = Object.prototype.hasOwnProperty.call(body, 'gateOnSleep')
        const hasSeconds = Object.prototype.hasOwnProperty.call(body, 'sleepCountdownSeconds')
        const hasGrace = Object.prototype.hasOwnProperty.call(body, 'restartGraceMs')
        const hasWindow = Object.prototype.hasOwnProperty.call(body, 'restartWindow')
        const hasAskedVersion = Object.prototype.hasOwnProperty.call(body, 'askedForPluginVersion')
        // THE PLUGIN-FILES WATCHDOG (2026-11-11). These three controls exist in
        // the settings page and POST here — but the route did not know them, so
        // a body that carried ONLY them fell through to `no-choice` and the
        // settings could not be saved at all.
        const hasFilesWatch = Object.prototype.hasOwnProperty.call(body, 'pluginFilesWatch')
        const hasFilesStable = Object.prototype.hasOwnProperty.call(body, 'pluginFilesStableMs')
        const hasCompareLimit = Object.prototype.hasOwnProperty.call(body, 'maxCompareFiles')
        const hasFilesMaxBlock = Object.prototype.hasOwnProperty.call(body, 'pluginFilesMaxBlockMs')
        if (!hasInclude && !hasBackupInclude && !hasBackup && !hasShow && !hasGate && !hasSeconds && !hasGrace && !hasWindow && !hasAskedVersion && !hasFilesWatch && !hasFilesStable && !hasFilesMaxBlock && !hasCompareLimit) {
          // No key was asked for: there is nothing to persist.
          res.statusCode = 400
          res.setHeader('content-type', 'application/json; charset=utf-8')
          res.setHeader('cache-control', 'no-store')
          res.end(JSON.stringify({
            ok: false,
            error: 'no-choice',
            instruction: 'Send { "includePlugins": true | false } and/or { "backupIncludePlugins": true | false } and/or { "backupOnRestart": true | false } and/or { "showSleepButton": true | false } and/or { "gateOnSleep": true | false } and/or { "sleepCountdownSeconds": 0 | 10 | 20 | 30 | 60 } and/or { "restartGraceMs": 0 | 5000 | 10000 | 20000 | 30000 | 60000 } and/or { "restartWindow": "foreground" | "background" } and/or { "askedForPluginVersion": "1.2.3" } and/or { "pluginFilesWatch": true | false } and/or { "pluginFilesStableMs": <milliseconds >= 0> } and/or { "pluginFilesMaxBlockMs": <milliseconds >= 0> }.',
          }))
          return
        }
        if (hasInclude && typeof body.includePlugins !== 'boolean') {
          // Nothing is written for a malformed choice: the caller's answer
          // must not change the profile configuration.
          res.statusCode = 400
          res.setHeader('content-type', 'application/json; charset=utf-8')
          res.setHeader('cache-control', 'no-store')
          res.end(JSON.stringify({
            ok: false,
            error: 'includePlugins-must-be-boolean',
            instruction: 'Send { "includePlugins": true | false }.',
          }))
          return
        }
        if (hasBackupInclude && typeof body.backupIncludePlugins !== 'boolean') {
          res.statusCode = 400
          res.setHeader('content-type', 'application/json; charset=utf-8')
          res.setHeader('cache-control', 'no-store')
          res.end(JSON.stringify({
            ok: false,
            error: 'backupIncludePlugins-must-be-boolean',
            instruction: 'Send { "backupIncludePlugins": true | false }.',
          }))
          return
        }
        if (hasBackup && typeof body.backupOnRestart !== 'boolean') {
          res.statusCode = 400
          res.setHeader('content-type', 'application/json; charset=utf-8')
          res.setHeader('cache-control', 'no-store')
          res.end(JSON.stringify({
            ok: false,
            error: 'backupOnRestart-must-be-boolean',
            instruction: 'Send { "backupOnRestart": true | false }.',
          }))
          return
        }
        if (hasShow && typeof body.showSleepButton !== 'boolean') {
          res.statusCode = 400
          res.setHeader('content-type', 'application/json; charset=utf-8')
          res.setHeader('cache-control', 'no-store')
          res.end(JSON.stringify({
            ok: false,
            error: 'showSleepButton-must-be-boolean',
            instruction: 'Send { "showSleepButton": true | false }.',
          }))
          return
        }
        // The away gate is a BOOLEAN and nothing else. A wrong value is
        // refused in the same shape as the other keys — it is never coerced,
        // because "false" and "no" are not the same answer.
        if (hasGate && typeof body.gateOnSleep !== 'boolean') {
          res.statusCode = 400
          res.setHeader('content-type', 'application/json; charset=utf-8')
          res.setHeader('cache-control', 'no-store')
          res.end(JSON.stringify({
            ok: false,
            error: 'gateOnSleep-must-be-boolean',
            instruction: 'Send { "gateOnSleep": true | false }.',
          }))
          return
        }
        if (hasSeconds && COUNTDOWN_CHOICES.indexOf(body.sleepCountdownSeconds) === -1) {
          res.statusCode = 400
          res.setHeader('content-type', 'application/json; charset=utf-8')
          res.setHeader('cache-control', 'no-store')
          res.end(JSON.stringify({
            ok: false,
            error: 'sleepCountdownSeconds-must-be-offered',
            instruction: `Send { "sleepCountdownSeconds": ${COUNTDOWN_CHOICES.join(' | ')} }.`,
          }))
          return
        }
        if (hasGrace && GRACE_CHOICES_MS.indexOf(body.restartGraceMs) === -1) {
          res.statusCode = 400
          res.setHeader('content-type', 'application/json; charset=utf-8')
          res.setHeader('cache-control', 'no-store')
          res.end(JSON.stringify({
            ok: false,
            error: 'restartGraceMs-must-be-offered',
            instruction: `Send { "restartGraceMs": ${GRACE_CHOICES_MS.join(' | ')} }.`,
          }))
          return
        }
        if (hasWindow && body.restartWindow !== 'foreground' && body.restartWindow !== 'background') {
          res.statusCode = 400
          res.setHeader('content-type', 'application/json; charset=utf-8')
          res.setHeader('cache-control', 'no-store')
          res.end(JSON.stringify({
            ok: false,
            error: 'restartWindow-must-be-offered',
            instruction: 'Send { "restartWindow": "foreground" | "background" }.',
          }))
          return
        }
        if (hasAskedVersion && typeof body.askedForPluginVersion !== 'string') {
          res.statusCode = 400
          res.setHeader('content-type', 'application/json; charset=utf-8')
          res.setHeader('cache-control', 'no-store')
          res.end(JSON.stringify({
            ok: false,
            error: 'askedForPluginVersion-must-be-string',
            instruction: 'Send { "askedForPluginVersion": "1.2.3" }.',
          }))
          return
        }
        // THE PLUGIN-FILES WATCHDOG: the same rule the schema states — a boolean
        // switch and two durations that are numbers of milliseconds and not
        // negative. A malformed value is refused with a reason and NOTHING is
        // written, so a broken settings page can never change the profile.
        if (hasFilesWatch && typeof body.pluginFilesWatch !== 'boolean') {
          res.statusCode = 400
          res.setHeader('content-type', 'application/json; charset=utf-8')
          res.setHeader('cache-control', 'no-store')
          res.end(JSON.stringify({
            ok: false,
            error: 'pluginFilesWatch-must-be-boolean',
            instruction: 'Send { "pluginFilesWatch": true | false }.',
          }))
          return
        }
        if (hasFilesStable && !isPluginFilesDuration(body.pluginFilesStableMs)) {
          res.statusCode = 400
          res.setHeader('content-type', 'application/json; charset=utf-8')
          res.setHeader('cache-control', 'no-store')
          res.end(JSON.stringify({
            ok: false,
            error: 'pluginFilesStableMs-must-be-milliseconds',
            instruction: 'Send { "pluginFilesStableMs": <milliseconds >= 0> }.',
          }))
          return
        }
        if (hasFilesMaxBlock && !isPluginFilesDuration(body.pluginFilesMaxBlockMs)) {
          res.statusCode = 400
          res.setHeader('content-type', 'application/json; charset=utf-8')
          res.setHeader('cache-control', 'no-store')
          res.end(JSON.stringify({
            ok: false,
            error: 'pluginFilesMaxBlockMs-must-be-milliseconds',
            instruction: 'Send { "pluginFilesMaxBlockMs": <milliseconds >= 0> }.',
          }))
          return
        }
        let compareLimit = null
        if (hasCompareLimit) {
          const verdict = validateCompareLimit(body.maxCompareFiles)
          if (!verdict.ok) {
            res.statusCode = 400
            res.setHeader('content-type', 'application/json; charset=utf-8')
            res.setHeader('cache-control', 'no-store')
            res.end(JSON.stringify({
              ok: false,
              error: 'maxCompareFiles-out-of-range',
              reason: verdict.reason,
              min: COMPARE_LIMIT_MIN,
              max: COMPARE_LIMIT_MAX,
            }))
            return
          }
          compareLimit = verdict.value
        }
        const changes = {}
        // The route field is `includePlugins`, the configuration key is
        // `backupIncludePlugins` (the profile row keeps the plugin's own name).
        if (hasInclude) changes.backupIncludePlugins = body.includePlugins === true
        if (hasBackupInclude) changes.backupIncludePlugins = body.backupIncludePlugins === true
        if (hasBackup) changes.backupOnRestart = body.backupOnRestart === true
        if (hasShow) changes.showSleepButton = body.showSleepButton === true
        if (hasGate) changes.gateOnSleep = body.gateOnSleep === true
        if (hasSeconds) changes.sleepCountdownSeconds = body.sleepCountdownSeconds
        if (hasGrace) changes.restartGraceMs = body.restartGraceMs
        if (hasWindow) changes.restartWindow = body.restartWindow
        if (hasFilesWatch) changes.pluginFilesWatch = body.pluginFilesWatch === true
        if (hasFilesStable) changes.pluginFilesStableMs = Math.trunc(body.pluginFilesStableMs)
        if (hasFilesMaxBlock) changes.pluginFilesMaxBlockMs = Math.trunc(body.pluginFilesMaxBlockMs)
        if (compareLimit !== null) changes.maxCompareFiles = compareLimit
        const result = await runtime.applyConfigChoice(changes)
        // THE PLUGIN VERSION THE USER WAS ASKED FOR. It lives in
        // install-choice.json (where readInstallChoice() looks for it), so it is
        // written here and not through applyConfigChoice.
        //
        // resolveStateDir(), NOT path.dirname(config.stateFile): the default
        // stateFile is '' and path.dirname('') is '.', so that spelling wrote
        // the file into the process working directory - which is exactly why
        // the panel said "saved" while the real state dir never changed.
        if (hasAskedVersion) {
          writeInstallChoice(resolveStateDir(config), {
            askedForPluginVersion: body.askedForPluginVersion,
          })
        }
        // The one-time install prompt explained the features to the user, so
        // the announcement of a fresh installation must not follow it.
        //
        // ONLY `includePlugins` is that moment (2026-11-30): the install
        // prompt does not send it any more (it asks about the rescue button,
        // which has a route of its own), and `showSleepButton` is written by
        // the SETTINGS PAGE — that is a setting, not the end of a question,
        // so it must never mark the announcements as seen.
        if (hasInclude) {
          const seen = runtime.markAllFeaturesSeen()
          if (seen.length > 0) {
            runtime.log.info(`the install question marked the feature announcements as seen: ${seen.join(', ')}`)
          }
        }
        const answer = { ok: true, applied: result.applied }
        if (hasInclude) answer.includePlugins = body.includePlugins === true
        if (hasBackupInclude) answer.backupIncludePlugins = body.backupIncludePlugins === true
        if (hasBackup) answer.backupOnRestart = body.backupOnRestart === true
        if (hasShow) answer.showSleepButton = body.showSleepButton === true
        if (hasGate) answer.gateOnSleep = body.gateOnSleep === true
        if (hasSeconds) answer.sleepCountdownSeconds = body.sleepCountdownSeconds
        if (hasGrace) answer.restartGraceMs = body.restartGraceMs
        if (hasWindow) answer.restartWindow = body.restartWindow
        if (hasAskedVersion) answer.askedForPluginVersion = body.askedForPluginVersion
        res.statusCode = 200
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.setHeader('cache-control', 'no-store')
        res.end(JSON.stringify(answer))
      }).catch((error) => {
        res.statusCode = 500
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.end(JSON.stringify({ ok: false, error: describeError(error) }))
      })
    },
  }
}

/**
 * The route of the self-starting supervisor.
 *
 * Three actions, and NOTHING happens without the confirmation:
 *
 *   - `status` — who starts this host and whether the restart can work;
 *   - `plan` — what the installation WOULD change (the dry run: it writes
 *     nothing and runs nothing);
 *   - `install` / `uninstall` — the real thing, and they need `confirmed: true`
 *     (the confirmation card is what says "yes").
 *
 * @param {object} ctx the plugin context
 * @param {any} runtime the runtime of this plugin
 * @param {object} config the normalized config
 * @returns {object} the route
 */

function buildSupervisorRoute(ctx, runtime, config) {
  const routePath = resolveSupervisorPath(config)
  return {
    kind: 'exact',
    path: routePath,
    // ANONYMOUS: the read-only queries of this route are asked by LOCAL
    // processes that carry no cookie. The check below is the second line of
    // defence, and it asks the same question as `routeAllowed` (2026-12-13).
    // THE HOST GIVES AN ANONYMOUS ROUTE NO PEER: an 'anonymous' request is
    // never authenticated (dsh-client-connection/lib/index.js:394), so the
    // peer is undefined (dsh-host-webserver/lib/index.js:663) and a peer
    // branch would be dead code.
    // THE RULE DIFFERS BY HOST (2026-12-12): on the NEW host (0.3.0-rc.1) the
    // web server reads `auth` and does NOT authenticate an anonymous route, so
    // the check below is the WHOLE gate — only this machine may read it. On the
    // OLD host (0.2.2-rc.2) the web server IGNORES `auth`, so the rule is the
    // one of 1.2.3: the loopback OR a request the host's connection service
    // admits — a signed-in remote browser is let through, because the hosted
    // `dsh web` interface reads these routes from the browser. See
    // `routeAllowed`.
    // THE CHECK BELOW IS THE SECOND LINE OF DEFENCE, AND IT USES THE SAME RULE
    // AS `routeAllowed` (2026-12-13): the gate of the registration wraps every
    // request of this route first, and this check asks the very same question
    // again — so the two can never disagree about who may pass. A check that
    // only knew the loopback would refuse a remote browser the host had
    // already admitted, which is what 1.2.3 did NOT do.
    auth: 'anonymous',
    handler: (req, res) => {
      if (!routeAllowed(ctx, req, 'anonymous')) {
        res.statusCode = 403
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.end('{"ok":false,"error":"loopback-only"}')
        return
      }
      if (!req || req.method !== 'POST') {
        res.statusCode = 405
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.setHeader('allow', 'POST')
        res.end('{"ok":false,"error":"method-not-allowed"}')
        return
      }
      // A route that changes state only accepts JSON: a cross-site simple
      // request (a form post, or text/plain) must not be able to reach it.
      if (!requireJsonContentType(req, res)) return
      void readJsonBody(req).then(async (payload) => {
        const body = payload && typeof payload === 'object' ? payload : {}
        const action = typeof body.action === 'string' ? body.action.trim() : ''
        if (action === 'status') {
          res.statusCode = 200
          res.setHeader('content-type', 'application/json; charset=utf-8')
          res.setHeader('cache-control', 'no-store')
          res.end(JSON.stringify({ ok: true, action, supervisor: runtime.supervisorStatus() }))
          return
        }
        if (action === 'plan' || action === 'install-plan') {
          // The installation plan: what the registration WOULD do. Nothing is
          // written and nothing is run.
          const plan = planSupervisorInstall({
            platform: runtime.env.platform,
            // The desktop app manages itself: there is no plan there.
            isDesktopApp: runtime.env.isDesktopApp === true,
            // The startup matrix: only a `bare` host may get a supervisor.
            startup: runtime.startupMode(),
            // WHICH MACHINE IS THIS? (WSL is not a Linux.)
            host: runtime.hostKind(),
            nodePath: process.execPath,
            execPath: process.execPath,
            supervisorPath: supervisorPaths(path.dirname(runtime.stateFile)).script,
            configPath: supervisorPaths(path.dirname(runtime.stateFile)).config,
            kind: config.supervisorKind,
          })
          res.statusCode = 200
          res.setHeader('content-type', 'application/json; charset=utf-8')
          res.setHeader('cache-control', 'no-store')
          res.end(JSON.stringify({
            ok: plan.error ? false : true,
            action,
            plan,
            error: plan.error ?? null,
            reason: plan.reason,
            supervisor: runtime.supervisorStatus(),
          }))
          return
        }
        if (action === 'dry-run' || action === 'derive') {
          // B: the dry run. It shows what WOULD be written and runs nothing.
          const plan = await runtime.deriveStartCommand()
          res.statusCode = 200
          res.setHeader('content-type', 'application/json; charset=utf-8')
          res.setHeader('cache-control', 'no-store')
          res.end(JSON.stringify({ ok: true, action, plan, supervisor: runtime.supervisorStatus() }))
          return
        }
        if (action === 'apply' || action === 'revert') {
          if (body.confirmed !== true) {
            // The dry run is the confirmation: without it nothing is written.
            res.statusCode = 400
            res.setHeader('content-type', 'application/json; charset=utf-8')
            res.setHeader('cache-control', 'no-store')
            res.end(JSON.stringify({
              ok: false,
              error: 'confirmation-required',
              instruction: 'Send { "action": "' + action + '", "confirmed": true } after the user confirmed the dry run.',
            }))
            return
          }
          const result = action === 'apply'
            ? await runtime.applyDerivedCommand()
            : await runtime.revertDerivedCommand()
          res.statusCode = result.ok === true ? 200 : 500
          res.setHeader('content-type', 'application/json; charset=utf-8')
          res.setHeader('cache-control', 'no-store')
          res.end(JSON.stringify({
            ok: result.ok === true,
            action,
            error: result.error ?? null,
            writes: result.writes ?? null,
            previous: result.previous ?? null,
            reason: result.reason ?? null,
            supervisor: runtime.supervisorStatus(),
          }))
          return
        }
        if (action === 'external') {
          // "I keep my own way": nothing is installed, but the answer is
          // recorded — so the plugin knows that a supervisor is already there
          // and never installs a second one.
          runtime.recordSupervisorChoice('external')
          try {
            await runtime.applyConfigChoice({ supervisorMode: 'external' })
          } catch (error) {
            runtime.log.warn('the supervisor mode could not be written:', String(error))
          }
          res.statusCode = 200
          res.setHeader('content-type', 'application/json; charset=utf-8')
          res.setHeader('cache-control', 'no-store')
          res.end(JSON.stringify({ ok: true, action, supervisor: runtime.supervisorStatus() }))
          return
        }
        if (action === 'install' || action === 'uninstall') {
          if (action === 'install' && runtime.env.isDesktopApp === true) {
            // The desktop app manages itself: a login record would open a
            // SECOND client at every login. The refusal comes BEFORE the
            // confirmation, so nothing is asked of the user.
            res.statusCode = 400
            res.setHeader('content-type', 'application/json; charset=utf-8')
            res.setHeader('cache-control', 'no-store')
            res.end(JSON.stringify({
              ok: false,
              action,
              error: 'desktop-manages-itself',
              reason: 'the desktop app relaunches itself; a supervisor would start a second copy',
              steps: [],
              supervisor: runtime.supervisorStatus(),
            }))
            return
          }
          if (body.confirmed !== true) {
            // The confirmation card is what says "yes": without it nothing is
            // changed on the machine.
            res.statusCode = 400
            res.setHeader('content-type', 'application/json; charset=utf-8')
            res.setHeader('cache-control', 'no-store')
            res.end(JSON.stringify({
              ok: false,
              error: 'confirmation-required',
              instruction: 'Send { "action": "' + action + '", "confirmed": true } after the user confirmed the card.',
            }))
            return
          }
          if (action === 'install') {
            const choice = typeof body.choice === 'string' ? body.choice : ''
            if (choice !== '') runtime.recordSupervisorChoice(choice)
            const result = runtime.installSupervisor({ confirmed: true })
            res.statusCode = result.ok ? 200 : 500
            res.setHeader('content-type', 'application/json; charset=utf-8')
            res.setHeader('cache-control', 'no-store')
            res.end(JSON.stringify({
              ok: result.ok === true,
              action,
              kind: result.kind,
              degraded: result.degraded,
              steps: result.steps,
              error: result.error,
              reason: result.reason,
              supervisor: runtime.supervisorStatus(),
            }))
            return
          }
          const result = await runtime.uninstallSupervisor()
          res.statusCode = result.ok ? 200 : 500
          res.setHeader('content-type', 'application/json; charset=utf-8')
          res.setHeader('cache-control', 'no-store')
          res.end(JSON.stringify({
            ok: result.ok === true,
            action,
            steps: result.steps,
            error: result.error,
            pending: result.pending,
            previous: result.previous,
            supervisor: runtime.supervisorStatus(),
          }))
          return
        }
        res.statusCode = 400
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.setHeader('cache-control', 'no-store')
        res.end(JSON.stringify({
          ok: false,
          error: 'unknown-action',
          instruction: 'Send { "action": "status" | "plan" | "install" | "uninstall" }.',
        }))
      }).catch((error) => {
        res.statusCode = 500
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.end(JSON.stringify({ ok: false, error: describeError(error) }))
      })
    },
  }
}

/**
 * Build the POST `/rescue-icon` route: the answer of the one-time question
 * about the rescue button on the desktop.
 *
 * The contract (the interface is written against it):
 *
 *   POST /rescue-icon
 *   body: { "action": "install" | "skip", "confirmed": true }
 *   200:  { "ok": true, "choice": "install" | "skip", "shortcut": { ... } | null }
 *   fail: { "ok": false, "error": "<a Chinese reason a human can read>" }
 *
 * `install` really puts the button on the desktop; `skip` only records the
 * answer and touches nothing on the machine. BOTH record the answer, so the
 * question is not asked again.
 *
 * @param {object} ctx
 * @param {object} runtime
 * @param {object} config
 * @returns {object} the route
 */
export function buildRescueIconRoute(ctx, runtime, config) {
  const routePath = resolveRescueIconPath(config)
  return {
    kind: 'exact',
    path: routePath,
    // ANONYMOUS: this route is asked by LOCAL processes that carry no cookie.
    // The check below is the second line of defence, and it asks the same
    // question as `routeAllowed` (2026-12-13).
    // THE HOST GIVES AN ANONYMOUS ROUTE NO PEER: an 'anonymous' request is
    // never authenticated (dsh-client-connection/lib/index.js:394), so the
    // peer is undefined (dsh-host-webserver/lib/index.js:663) and a peer
    // branch would be dead code.
    // THE RULE DIFFERS BY HOST (2026-12-12): on the NEW host (0.3.0-rc.1) the
    // web server reads `auth` and does NOT authenticate an anonymous route, so
    // the check below is the WHOLE gate — only this machine may read it. On the
    // OLD host (0.2.2-rc.2) the web server IGNORES `auth`, so the rule is the
    // one of 1.2.3: the loopback OR a request the host's connection service
    // admits — a signed-in remote browser is let through, because the hosted
    // `dsh web` interface reads these routes from the browser. See
    // `routeAllowed`.
    // THE CHECK BELOW IS THE SECOND LINE OF DEFENCE, AND IT USES THE SAME RULE
    // AS `routeAllowed` (2026-12-13): the gate of the registration wraps every
    // request of this route first, and this check asks the very same question
    // again — so the two can never disagree about who may pass. A check that
    // only knew the loopback would refuse a remote browser the host had
    // already admitted, which is what 1.2.3 did NOT do.
    auth: 'anonymous',
    handler: (req, res) => {
      if (!routeAllowed(ctx, req, 'anonymous')) {
        res.statusCode = 403
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.end(JSON.stringify({ ok: false, error: '这个接口只接受本机的请求。' }))
        return
      }
      if (!req || req.method !== 'POST') {
        res.statusCode = 405
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.setHeader('allow', 'POST')
        res.end(JSON.stringify({ ok: false, error: '这个接口只接受 POST。' }))
        return
      }
      // A route that changes the machine only accepts JSON: a cross-site
      // simple request (a form post, or text/plain) must not be able to
      // reach it.
      if (!requireJsonContentType(req, res)) return
      void readJsonBody(req).then(async (payload) => {
        const body = payload && typeof payload === 'object' ? payload : {}
        const action = typeof body.action === 'string' ? body.action.trim() : ''
        if (action !== 'install' && action !== 'skip') {
          res.statusCode = 400
          res.setHeader('content-type', 'application/json; charset=utf-8')
          res.setHeader('cache-control', 'no-store')
          res.end(JSON.stringify({
            ok: false,
            error: '只能回答「要」（install）或「不要」（skip）。',
          }))
          return
        }
        if (action === 'install') {
          // The card is the confirmation: without it nothing is written to
          // the machine.
          if (body.confirmed !== true) {
            res.statusCode = 400
            res.setHeader('content-type', 'application/json; charset=utf-8')
            res.setHeader('cache-control', 'no-store')
            res.end(JSON.stringify({
              ok: false,
              error: '还没有确认，用户点头之后再来一次。',
            }))
            return
          }
          // CAN THIS PLATFORM BUILD A DESKTOP SHORTCUT AT ALL? The platform
          // decides that - NOT `rescueIconOffer`, which says whether the
          // question may still be asked (it is false once the user answered).
          if (!RESCUE_ICON_PLATFORMS.includes(runtime.env.platform)) {
            res.statusCode = 400
            res.setHeader('content-type', 'application/json; charset=utf-8')
            res.setHeader('cache-control', 'no-store')
            res.end(JSON.stringify({
              ok: false,
              error: `这个系统（${runtime.env.platform}）建不了桌面快捷方式，装不了救援按钮。`,
            }))
            return
          }
          const result = await runtime.installRescueIcon()
          if (result.ok !== true) {
            // A failure is reported as a failure: the reason is in Chinese,
            // so the interface can show it instead of pretending it worked.
            res.statusCode = 500
            res.setHeader('content-type', 'application/json; charset=utf-8')
            res.setHeader('cache-control', 'no-store')
            res.end(JSON.stringify({
              ok: false,
              error: typeof result.error === 'string' && result.error !== ''
                ? result.error
                : '装不上桌面救援按钮。',
            }))
            return
          }
          runtime.recordRescueIconChoice('install')
          res.statusCode = 200
          res.setHeader('content-type', 'application/json; charset=utf-8')
          res.setHeader('cache-control', 'no-store')
          res.end(JSON.stringify({
            ok: true,
            choice: 'install',
            shortcut: {
              path: typeof result.path === 'string' ? result.path : null,
              platform: typeof result.platform === 'string' ? result.platform : runtime.env.platform,
              desktopDir: typeof result.desktopDir === 'string' ? result.desktopDir : null,
              iconLocation: typeof result.iconLocation === 'string' ? result.iconLocation : null,
              target: typeof result.target === 'string' ? result.target : null,
            },
          }))
          return
        }
        // 'skip': nothing is written to the machine, only the answer is kept.
        runtime.recordRescueIconChoice('skip')
        res.statusCode = 200
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.setHeader('cache-control', 'no-store')
        res.end(JSON.stringify({ ok: true, choice: 'skip', shortcut: null }))
      }).catch((error) => {
        res.statusCode = 500
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.end(JSON.stringify({ ok: false, error: describeError(error) }))
      })
    },
  }
}

/**
 * Is the graceful sleep a dry run?
 *
 * With `DSH_AUTORESTART_SLEEP_DRYRUN=1` the plugin reports the command it
 * WOULD run and never runs it. That is what makes the feature testable on a
 * live machine.
 *
 * @returns {boolean}
 */
function sleepDryRun() {
  return process.env.DSH_AUTORESTART_SLEEP_DRYRUN === '1'
}

/**
 * The gate of the graceful sleep: the ONE question is "is any conversation
 * still working?".
 *
 * It is deliberately NOT the restart gate: that one also demands a quiet
 * settle window, and a settle window longer than the countdown would push the
 * power-off back by whole countdown periods (every restart of the countdown
 * would also claim that somebody started working again, which is not what
 * happened). The sleep feature counts down on screen itself, so it only needs
 * the busy check — and it keeps `settleMs` out of the picture entirely.
 *
 * The shutdown has NO invisible reserve of its own: the visible countdown
 * (`sleepCountdownSeconds`) IS the wait before the machine goes off, and it is
 * on screen, so the user can see it and cancel it. A second, hidden window
 * next to it would only say the same thing twice.
 *
 * The restart gate itself is untouched: the restart feature keeps its quiet
 * window exactly as it was (plus its own restart reserve).
 *
 * @param {object} runtime
 * @returns {{ allow: boolean, reason: 'busy'|'quiet', blockedBy: any[] }}
 */
export function sleepGate(runtime) {
  // A pending restart goes FIRST: the shutdown waits for it — and for the
  // sessions that resume with it. The intent survives the restart, so the
  // machine goes off after everything is done, not before.
  let pending = false
  try {
    pending = typeof runtime.pendingRestart === 'function' && runtime.pendingRestart() === true
  } catch {
    pending = false
  }
  if (pending) {
    return {
      allow: false,
      reason: 'restart-pending',
      blockedBy: [{
        sessionId: 'restart-pending',
        kind: 'restart-pending',
        label: '待执行的重启',
        name: '待执行的重启',
      }],
    }
  }
  // THE EXTERNAL BLOCKERS COME SECOND, and for their own reason (user decision,
  // 2026-11-11): the restart already waits for the plugin market and for the
  // plugin files, and a shutdown cuts an installation in half even more surely
  // than a restart does. Same judgement, same wording, one gate.
  let external = []
  try {
    external = typeof runtime.externalBlockers === 'function' ? runtime.externalBlockers() : []
  } catch {
    external = []
  }
  if (Array.isArray(external) && external.length > 0) {
    const first = external[0]
    return {
      allow: false,
      reason: first.reason === 'plugin-files' ? 'plugin-files' : 'plugin-install',
      blockedBy: external.map((entry) => ({
        sessionId: null,
        kind: entry.kind,
        label: entry.label,
        name: entry.name,
      })),
    }
  }
  // A GOAL THAT IS STILL GOING IS WORK, even between two of its rounds.
  let goals = []
  try {
    goals = typeof runtime.busyGoals === 'function' ? runtime.busyGoals() : []
  } catch {
    goals = []
  }
  if (Array.isArray(goals) && goals.length > 0) {
    return {
      allow: false,
      reason: 'goal-active',
      blockedBy: goals.map((entry) => ({
        sessionId: entry.sessionId ?? null,
        kind: 'goal-active',
        label: '目标',
        name: '会话里的目标还没做完',
      })),
    }
  }
  let busy = []
  try {
    busy = runtime.busyAgents()
  } catch {
    busy = []
  }
  const list = Array.isArray(busy) ? busy : []
  if (list.length > 0) return { allow: false, reason: 'busy', blockedBy: list }
  // Nobody is busy and no restart is pending: the countdown may run. There is
  // no invisible reserve — the countdown on screen is the wait.
  return { allow: true, reason: 'quiet', blockedBy: [] }
}

/**
 * The FINAL plan of the graceful sleep: what will really be executed, and how
 * the host describes itself in the status JSON.
 *
 * Two rules:
 *   1. `supported` follows the plan that will be executed, NOT the detected
 *      one: a machine whose platform could not be detected is still perfectly
 *      usable when the operator configured a command of their own.
 *   2. the reported `kind`/`label` belong to that same plan, so the status
 *      never says "this machine has no reliable way to switch off" while a
 *      command is about to run.
 *
 * @param {object} plan the detected plan
 * @param {object} config
 * @returns {object} the effective plan
 */
function effectiveSleepPlan(plan, config) {
  const invocation = planInvocation(plan, {
    sleepCommand: config.sleepCommand,
    platform: plan.platform,
  })
  const custom = invocation.source === 'sleepCommand'
  const detectedKind = typeof plan.kind === 'string' ? plan.kind : 'unsupported'
  // A CONTAINER IS NOT A MACHINE THIS FEATURE CAN SWITCH OFF (2026-11-02): its
  // plan carries no command, so it is treated like an unsupported platform —
  // the operator's own `sleepCommand` is then the only way, and the label says
  // "your own command" instead of borrowing a promise from a dead plan.
  const detected = detectedKind !== 'unsupported' && detectedKind !== 'container'
  const command = typeof invocation.command === 'string' && invocation.command !== '' ? invocation.command : null
  const label = custom
    ? (detected ? `执行你指定的关机命令（${plan.label}）` : '执行你指定的关机命令')
    : plan.label
  const kind = custom
    // A custom command on a platform we could not classify: the machine is
    // real, the mechanism is the operator's own — it is NOT "unsupported".
    ? (detected ? detectedKind : 'custom')
    : detectedKind
  return {
    ...invocation,
    kind,
    label,
    // The short phrase the countdown message talks about.
    shortLabel: custom ? '执行你指定的关机命令' : plan.label,
    // The final plan decides whether the feature may run at all.
    supported: command !== null,
  }
}

/**
 * Build the graceful-sleep service: the detected host plan plus the state
 * machine that waits for the conversations, counts down and switches the
 * machine off.
 *
 * The busy check is the runtime's own `busyAgents()`, so the sleep feature and
 * the restart feature agree on what "every conversation is idle" means. The
 * gate itself is the sleep-specific one (no settle window): the sleep feature
 * counts down on screen itself.
 *
 * `options.sleepNow` and `options.sleepSpawn` replace the clock and the
 * process spawner, so the whole flow can be driven without waiting and
 * without ever touching the machine. Production never passes them.
 *
 * @param {object} ctx
 * @param {object} runtime
 * @param {object} config
 * `options.sleepHostSession` replaces the system-boot identity probe (default:
 * `currentHostSession()`); the shutdown intent is bound to that identity when
 * armed and may only be restored in the same system boot.
 *
 * @param {{ sleepNow?: () => number, sleepSpawn?: Function, sleepHostSession?: () => (string|null) }} [options]
 * @returns {{ plan: object, controller: object, invocation: () => object }}
 */
function createSleepService(ctx, runtime, config, options = {}) {
  const plan = detectShutdownPlan({ platform: process.platform, env: process.env })
  // The configured command (if any) replaces the detected one; the final plan
  // is what decides whether the feature may run and what the UI is told.
  const invocation = () => effectiveSleepPlan(plan, config)
  // The same external blockers the restart gate uses — passed through the
  // runtime so `sleepGate` stays a plain function.
  const gate = () => sleepGate({
    ...runtime,
    externalBlockers: options.externalBlockers,
    busyGoals: options.busyGoals,
  })
  const final = invocation()
  const now = typeof options.sleepNow === 'function' ? options.sleepNow : () => Date.now()
  const spawn = typeof options.sleepSpawn === 'function' ? options.sleepSpawn : undefined
  // C-HOST-1: the controller's 1 s tick is armed through the plugin-owned timer
  // adapter (the adapter `apply` created, or one of its own for direct callers).
  const timer = options.timer
    && typeof options.timer.interval === 'function'
    && typeof options.timer.timeout === 'function'
    ? options.timer
    : createPluginTimer(ctx)
  // THE SYSTEM-BOOT IDENTITY OF THIS PROCESS (C-SLEEP-2 §4). The default is
  // the real host probe (`currentHostSession`: exact kernel boot id on Linux,
  // uptime-derived boot moment on Windows/macOS, null when it cannot be
  // known). Tests inject a fixed value through `apply(..., { sleepHostSession })`.
  // Anything that is not a non-empty string is "unknown" (null) — never guessed.
  const hostSession = () => {
    try {
      const raw = typeof options.sleepHostSession === 'function' ? options.sleepHostSession() : currentHostSession()
      if (typeof raw !== 'string') return null
      const trimmed = raw.trim()
      return trimmed === '' ? null : trimmed
    } catch {
      return null
    }
  }
  // THE SPENT-TICKET BOOKKEEPING. `sleepIntentSnapshot` is the ticket exactly
  // as it was taken just before it was durably cleared (step A of §3); it
  // outlives `state.sleep` so the disarm can still report armedAt /
  // countdownSeconds, and so a status read during "shutting-down" can show
  // when the intent was armed. `sleepConsumed` says whether the ticket was
  // already spent before a spawn (true) or is still live in the checkpoint
  // (false: cancel / dry-run). `shutdownOutcome` is the run's answer, kept for
  // the final trace record.
  let sleepIntentSnapshot = null
  let sleepConsumed = false
  let shutdownOutcome = null

  /** Best-effort trace write: a trace that cannot be written never breaks sleep. */
  const writeSleepTrace = (record) => {
    try {
      const written = writeSleepTraceRecord(runtime.stateDir, record, { log: runtime.log })
      if (!written.ok) runtime.log.warn('could not write the sleep trace:', written.error)
    } catch (error) {
      runtime.log.warn('could not write the sleep trace:', String(error))
    }
  }

  /**
   * STEP A OF THE ONE-SHOT CONSUME (C-SLEEP-2 §2/§3): called by `runShutdown`
   * synchronously, after the gate allowed the shutdown and after the dry-run
   * was ruled out, but BEFORE the first spawn (main command and every fallback).
   *
   * Snapshot → clearSleep → strict durable write. Only a confirmed durable
   * write lets the run continue; on failure the in-memory ticket is restored
   * and the hook throws, so `runShutdown` answers `intent-not-persisted` with
   * ZERO spawns and the controller stays armed and waiting. No trace is
   * written on that path — nothing was cleared and nothing may claim it was.
   *
   * On success the "submitted, result pending" trace is written (best effort):
   * it says a command is about to be issued, NEVER that it completed.
   */
  const beforeSpawn = () => {
    const live = runtime.state && runtime.state.sleep && typeof runtime.state.sleep === 'object'
      ? runtime.state.sleep
      : null
    if (live === null || live.armed !== true) {
      // FAIL CLOSED: without a live ticket there is nothing to spend, and a
      // shutdown command must never be issued without spending one.
      throw new Error('there is no armed shutdown intent to consume')
    }
    const snapshot = {
      version: live.version,
      armed: true,
      armedAt: live.armedAt,
      countdownSeconds: live.countdownSeconds === undefined ? null : live.countdownSeconds,
      hostSession: typeof live.hostSession === 'string' ? live.hostSession : null,
    }
    clearSleep(runtime.state)
    let persisted = false
    try {
      persisted = runtime.persistStrict() === true
    } catch {
      persisted = false
    }
    if (!persisted) {
      // INV-3: the ticket stays in memory exactly as it was; the disk still
      // carries the armed record (the strict writer did not confirm a change).
      runtime.state.sleep = { ...snapshot }
      throw new Error('the cleared shutdown intent could not be written durably')
    }
    // A succeeded strict write mutates `updatedAt`; the sleep section is what
    // matters here. Keep the snapshot for the disarm and the status payload.
    sleepIntentSnapshot = snapshot
    sleepConsumed = true
    shutdownOutcome = null
    // STEP B: "submitted, result to be confirmed" — before any spawn.
    try {
      const planned = invocation()
      writeSleepTrace({
        at: Date.now(),
        phase: 'submitted',
        reason: 'shutdown-submitted',
        armedAt: snapshot.armedAt,
        countdownSeconds: snapshot.countdownSeconds,
        hostSession: snapshot.hostSession,
        command: typeof planned.command === 'string' ? planned.command : null,
        args: Array.isArray(planned.args) ? planned.args.map((entry) => String(entry)) : [],
        confirmed: false,
        verdict: null,
      })
    } catch (error) {
      runtime.log.warn('could not write the sleep trace:', String(error))
    }
    return { ok: true }
  }

  const buildController = (seconds) => createSleepController({
    now,
    busyAgents: () => runtime.busyAgents(),
    gate,
    titleOf: (sessionId) => runtime.sessionTitle(sessionId),
    // The shutdown has NO invisible reserve: the countdown on screen IS the
    // wait before the machine goes off. The controller keeps the parameter for
    // compatibility, but the plugin never injects a window — and it never
    // injects the RESTART reserve either.
    graceMs: () => 0,
    // A pending restart goes first: the shutdown waits for it.
    restartPending: () => {
      const pending = runtime.pendingRestart()
      if (!pending) return { pending: false, blockers: [] }
      return {
        pending: true,
        blockers: [{
          sessionId: 'restart-pending',
          kind: 'restart-pending',
          label: '待执行的重启',
          name: '待执行的重启',
        }],
      }
    },
    // The intent is spent when the machine went off, when the shutdown failed
    // and when the user cancelled it: the checkpoint must not keep it.
    //
    // ONE-SHOT TICKET (C-SLEEP-2): for a real shutdown the ticket was ALREADY
    // spent (snapshot → clearSleep → strict durable write) BEFORE the spawn.
    // `state.sleep` is therefore null here, and the record is built from the
    // snapshot — never from a guess, and never claiming more than the result
    // supports. Only cancel/dry-run (never spent before a spawn) still clear a
    // live record here, and only a confirmed durable write leaves a trace.
    onDisarm: (reason) => {
      const traceReason = typeof reason === 'string' ? reason : String(reason)
      const live = runtime.state && runtime.state.sleep && typeof runtime.state.sleep === 'object'
        ? runtime.state.sleep
        : null

      // THE TICKET WAS SPENT BEFORE THE SPAWN: state.sleep is already gone (in
      // memory and, confirmed, on disk). This final record only says how the
      // already-issued command ended.
      if (sleepConsumed === true && sleepIntentSnapshot !== null) {
        const snapshot = sleepIntentSnapshot
        const outcome = shutdownOutcome && typeof shutdownOutcome === 'object' ? shutdownOutcome : null
        let verdict = outcome && typeof outcome.verdict === 'string' ? outcome.verdict : ''
        if (verdict === '') {
          if (traceReason === 'shutdown-unknown') verdict = 'unknown'
          else if (traceReason === 'shutdown-completed') verdict = 'executed'
          else if (traceReason === 'shutdown-failed') verdict = 'not-started'
        }
        writeSleepTrace({
          at: Date.now(),
          finishedAt: Date.now(),
          phase: 'final',
          reason: traceReason,
          armedAt: Number.isFinite(snapshot.armedAt) ? snapshot.armedAt : null,
          countdownSeconds: Number.isFinite(snapshot.countdownSeconds) ? snapshot.countdownSeconds : null,
          hostSession: typeof snapshot.hostSession === 'string' ? snapshot.hostSession : null,
          command: outcome && typeof outcome.command === 'string' ? outcome.command : null,
          args: outcome && Array.isArray(outcome.args) ? outcome.args.map((entry) => String(entry)) : [],
          confirmed: outcome ? outcome.confirmed === true : verdict === 'executed',
          verdict: verdict === '' ? null : verdict,
          exitCode: outcome && outcome.exitCode !== undefined ? outcome.exitCode : null,
          error: outcome && outcome.error !== undefined ? outcome.error : null,
          // Kept only when the run itself reported them: still-running and an
          // unobserved command are honest "unknown" details, not failures.
          ...(outcome && outcome.stillRunning === true ? { stillRunning: true } : {}),
          ...(outcome && outcome.observed === false ? { observed: false } : {}),
        })
        if (traceReason === 'shutdown-unknown') {
          runtime.log.info('the shutdown command was issued but its outcome is unknown; it will not be issued again:', traceReason)
        } else {
          runtime.log.info('the shutdown command ended:', traceReason)
        }
        sleepIntentSnapshot = null
        sleepConsumed = false
        shutdownOutcome = null
        return
      }

      // THE TICKET WAS NOT SPENT BEFORE A SPAWN (user cancel, dry-run, or a
      // shutdown callback that threw before the consume hook). Clear the live
      // record and CONFIRM the write before leaving a "cleared" trace behind.
      const source = live !== null ? live : sleepIntentSnapshot
      const armedAt = source && Number.isFinite(source.armedAt) ? source.armedAt : null
      const countdownSeconds = source && Number.isFinite(source.countdownSeconds) ? source.countdownSeconds : null
      try {
        clearSleep(runtime.state)
        if (runtime.persistStrict() !== true) throw new Error('the checkpoint write was not confirmed')
        runtime.log.info('the shutdown intent was cleared:', traceReason)
      } catch (error) {
        // The disk still carries the armed record: put the in-memory ticket
        // back exactly as it was and do NOT write a cleared/completed trace.
        if (live !== null) runtime.state.sleep = { ...live }
        runtime.log.warn('could not clear the shutdown intent:', String(error))
        return
      }
      // The trace is a side effect of the disarm: a state directory that
      // cannot be written to must never turn "the intent was cleared" into
      // a failure of the shutdown flow.
      writeSleepTrace({
        at: Date.now(),
        finishedAt: Date.now(),
        phase: 'final',
        reason: traceReason,
        armedAt,
        countdownSeconds,
        hostSession: source && typeof source.hostSession === 'string' ? source.hostSession : null,
        command: null,
        args: [],
        confirmed: false,
        verdict: traceReason === 'dry-run'
          ? 'dry-run'
          : (traceReason === 'shutdown-failed' ? 'not-started' : traceReason),
        exitCode: null,
        error: null,
      })
      sleepIntentSnapshot = null
      sleepConsumed = false
      shutdownOutcome = null
    },
    countdownSeconds: seconds,
    hostLabel: final.shortLabel,
    supported: final.supported,
    log: runtime.log,
    // The timer belongs to the plugin: `ctx.interval` is disposed with it.
    setInterval: (fn, ms) => timer.interval(fn, ms),
    clearInterval: (handle) => {
      try {
        if (typeof handle === 'function') handle()
      } catch {}
    },
    shutdown: () => {
      let pending
      try {
        pending = runShutdown(invocation(), {
          spawn,
          dryRun: sleepDryRun(),
          log: runtime.log,
          // The gate is checked ONE more time right before the machine is closed —
          // with the SAME sleep gate (a busy conversation still stops it).
          gate,
          // Consume (snapshot → clearSleep → strict durable write → submitted
          // trace) BEFORE the first spawn; see `beforeSpawn` above.
          beforeSpawn,
        })
      } catch (error) {
        shutdownOutcome = null
        throw error
      }
      // Keep the run's answer for the final trace record. The controller
      // attaches its own `.then` to the promise returned here, so this handler
      // has already stored the outcome when onDisarm runs.
      if (pending && typeof pending.then === 'function') {
        return pending.then(
          (value) => {
            shutdownOutcome = value && typeof value === 'object' ? value : null
            return value
          },
          (error) => {
            shutdownOutcome = null
            throw error
          },
        )
      }
      shutdownOutcome = pending && typeof pending === 'object' ? pending : null
      return pending
    },
  })
  // The countdown length belongs to the CONFIGURATION, and the configuration
  // page can change it while the plugin runs. The controller is rebuilt as
  // soon as the new length is known — but never while a countdown is running:
  // that one keeps the length it was started with.
  let active = buildController(config.sleepCountdownSeconds)
  let activeSeconds = config.sleepCountdownSeconds
  const current = () => {
    const seconds = config.sleepCountdownSeconds
    if (seconds === activeSeconds) return active
    if (active.status().armed) return active
    active.dispose()
    active = buildController(seconds)
    activeSeconds = seconds
    return active
  }
  const liveController = {
    arm: (...args) => current().arm(...args),
    cancel: (...args) => current().cancel(...args),
    tick: (...args) => current().tick(...args),
    status: (...args) => current().status(...args),
    dispose: (...args) => current().dispose(...args),
  }
  return {
    plan,
    get controller() {
      return liveController
    },
    invocation,
    /**
     * Arm the shutdown AND remember the intent.
     *
     * The intent lives in the checkpoint file, so it survives a restart: a
     * shutdown asked for while a restart is pending waits for that restart —
     * and for the sessions that resume with it.
     *
     * @returns {object} the sleep status
     */
    arm: () => {
      try {
        // A fresh ticket: any snapshot of a previous, already-spent ticket is
        // no longer the current intent.
        sleepIntentSnapshot = null
        sleepConsumed = false
        shutdownOutcome = null
        armSleep(runtime.state, {
          armedAt: Date.now(),
          countdownSeconds: config.sleepCountdownSeconds,
          // Bound to THIS system boot. null is allowed (the shutdown still
          // works in this process) but such a ticket is never restorable.
          hostSession: hostSession(),
        })
        runtime.persist()
      } catch (error) {
        runtime.log.warn('could not record the shutdown intent:', String(error))
      }
      return liveController.arm()
    },
    /**
     * The host-session identity this service binds tickets to and restores
     * them against (injectable through `options.sleepHostSession`).
     *
     * @returns {string|null}
     */
    hostSession,
    /**
     * Cancel the shutdown: the intent is gone for good (the disarm hook of
     * the controller clears the checkpoint).
     *
     * @returns {object} the sleep status
     */
    cancel: () => liveController.cancel(),
    /**
     * The recorded shutdown intent, if there is one. While a spent ticket is
     * still waiting for its command's answer, the snapshot stands in for it
     * so the status can keep reporting when the intent was armed.
     *
     * @returns {{ version: number, armed: true, armedAt: number, countdownSeconds: number|null, hostSession: string|null }|null}
     */
    intent: () => runtime.state.sleep || sleepIntentSnapshot,
    /**
     * Arm the shutdown from a recorded intent (the boot restore).
     *
     * @returns {object} the sleep status
     */
    restore: () => liveController.arm(),
  }
}

/**
 * The state of the graceful sleep, in the shape the client renders it.
 *
 * @param {{ plan: object, controller: object, invocation: () => object }} sleep
 * @param {object} config
 * @param {object} [runtime] the runtime (for the quiet window)
 * @returns {object}
 */
function sleepStatusPayload(sleep, config, runtime) {
  const status = sleep.controller.status()
  const invocation = sleep.invocation()
  const intent = typeof sleep.intent === 'function' ? sleep.intent() : null
  return {
    ok: true,
    phase: status.phase,
    armed: status.armed,
    showSleepButton: config.showSleepButton !== false,
    // THE AWAY GATE (2026-11-24): the settings page reads its switch here,
    // so it does not have to guess whether the gate is on.
    gateOnSleep: config.gateOnSleep !== false,
    countdownSeconds: status.countdownSeconds,
    // The RESTART reserve is reported next to the countdown, so the settings
    // page can show it. The shutdown itself has NO invisible reserve: the
    // visible countdown is the wait before the machine goes off.
    restartGraceMs: config.restartGraceMs,
    // HOW THE RESTART HELPER IS STARTED (user decision, 2026-11-09): the
    // settings page shows the dropdown from `restartWindow`, and
    // `lastLaunch` names the launcher the LAST restart really used — a
    // background run whose shim was refused (fallback) is visible here, which
    // is the price the invisible mode has to pay.
    restartWindow: config.restartWindow === 'background' ? 'background' : 'foreground',
    // THE LAUNCH RECORD OF THE LAST RESTART (`launch` in the report): which
    // LAUNCHER really ran, plus whether its shim was left behind.
    lastLaunch: runtime && typeof runtime.lastLaunch === 'function'
      ? runtime.lastLaunch()
      : null,
    quietForMs: runtime && typeof runtime.quietForMs === 'function' ? runtime.quietForMs() : 0,
    // When the shutdown was armed: the intent has to survive a restart, so the
    // time is reported for the troubleshooting.
    armedAt: intent && typeof intent.armedAt === 'number' ? intent.armedAt : null,
    /**
     * The pre-restart backup scope, straight from the effective configuration:
     * the settings page reads its two switches from here.
     */
    backupOnRestart: config.backupOnRestart !== false,
    backupIncludePlugins: config.backupIncludePlugins !== false,
    remainingMs: status.remainingMs,
    blockers: status.blockers,
    host: {
      platform: invocation.platform || process.platform,
      kind: invocation.kind,
      label: invocation.label,
      source: invocation.source,
      // Machine-readable: the host was only recognized as WSL because the
      // Windows drive is mounted (a hint, not a proof). The UI and the tests
      // read this instead of guessing from the Chinese label.
      suspect: invocation.suspect === true,
    },
    dryRun: sleepDryRun(),
    message: status.message,
    lastRun: status.lastRun,
  }
}

/**
 * Build the `/sleep` route: `GET` reports the state of the graceful sleep,
 * `POST` arms or cancels it.
 *
 * The host admits the request: `POST` CHANGES state, so the host asks the
 * caller for an authenticated session and refuses everything else. There is
 * NO ticket and no extra header: the desktop client and the hosted web client
 * drive the very same route, so a request carries nothing but the action
 * itself.
 */
function buildSleepRoute(ctx, runtime, config, sleep) {
  const routePath = resolveSleepPath(config)
  return {
    kind: 'exact',
    path: routePath,
    // REQUIRED: this route arms or cancels the shutdown, and the host does the
    // authentication — so a remote browser that is signed in may use it.
    auth: 'required',
    // STRICT: ON THE OLD HOST (0.2.2-rc.2) THE `POST` THAT ARMS OR CANCELS
    // THE SHUTDOWN IS NOT SERVED TO A CALLER THE HOST DOES NOT ADMIT — not
    // even to one from the loopback address. "It came from 127.0.0.1" proves
    // nothing: every process on this machine can reach the loopback address,
    // so a local program could arm or cancel the shutdown without a single
    // credential. That is the rule of 1.2.3 (403 `not-admitted`), and it is
    // restored here for the one route that was like that: the sleep route. The
    // other eight routes that change state keep the rule of 1.2.3 as well —
    // the loopback OR the host's admission — see `routeAllowed`.
    // THE `GET` IS NOT STRICT (2026-12-13): it only READS the state, and 1.2.3
    // answered it before the admission question was asked at all — the client
    // polls `GET /sleep` for the pending-shutdown state, and that poll has to
    // keep working on a host whose connection service refuses a caller
    // without credentials.
    strictAdmission: true,
    handler: (req, res) => {
      const answer = (payload, status = 200) => {
        res.statusCode = status
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.setHeader('cache-control', 'no-store')
        res.end(JSON.stringify(payload))
      }
      const method = req && typeof req.method === 'string' ? req.method.toUpperCase() : 'GET'
      if (method === 'GET') {
        answer(sleepStatusPayload(sleep, config, runtime))
        return
      }
      if (method !== 'POST') {
        res.statusCode = 405
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.setHeader('allow', 'GET, POST')
        res.end('{"ok":false,"error":"method-not-allowed"}')
        return
      }
      // A route that changes state only accepts JSON: a cross-site simple
      // request (a form post, or text/plain) must not be able to reach it.
      if (!requireJsonContentType(req, res)) return
      void readJsonBody(req).then((payload) => {
        const body = payload && typeof payload === 'object' ? payload : {}
        const action = typeof body.action === 'string' ? body.action.trim() : ''
        if (action !== 'arm' && action !== 'cancel') {
          answer({
            ok: false,
            error: 'unknown-action',
            instruction: 'Send { "action": "arm" | "cancel" }.',
          }, 400)
          return
        }
        if (action === 'arm') {
          // The intent is recorded too: it survives a restart.
          sleep.arm()
        } else {
          sleep.cancel()
        }
        answer(sleepStatusPayload(sleep, config, runtime))
      }).catch((error) => {
        answer({ ok: false, error: describeError(error) }, 400)
      })
    },
  }
}

/** Expose a tiny read-only health route for humans and verification scripts. */

function registerHealthRoute(ctx, runtime, config, sleep, timer) {
  const routePath = typeof config.healthPath === 'string' && config.healthPath.startsWith('/')
    ? config.healthPath
    : '/__dsh_autorestart/health'
  const route = {
    kind: 'exact',
    path: routePath,
    // ANONYMOUS, AND IT MUST STAY: the callers of this route are LOCAL
    // processes that carry no cookie — `waitForHealthyInstance`, the restart
    // script and the supervisor's `healthUrl`. WHY THE ROUTE HAS TO SAY
    // `anonymous` EXPLICITLY (2026-12-13): only the NEW host (0.3.0-rc.1)
    // answers a route WITHOUT an `auth` field as 'required' — and it answers
    // it with 503, so a health check without a cookie would get no answer at
    // all and the plugin would decide that the host never came back. The OLD
    // host (0.2.2-rc.2) does not authenticate routes at all (its web server
    // has no authorize step), so there the field is simply ignored. Declaring
    // `anonymous` is therefore what makes the health check work on the new
    // host, and it changes nothing on the old one.
    // The check below is the second line of defence, and it asks the same
    // question as `routeAllowed` (2026-12-13).
    // THE HOST GIVES AN ANONYMOUS ROUTE NO PEER: an 'anonymous' request is
    // never authenticated (dsh-client-connection/lib/index.js:394), so the
    // peer is undefined (dsh-host-webserver/lib/index.js:663) and a peer
    // branch would be dead code.
    // THE RULE DIFFERS BY HOST (2026-12-12): on the NEW host (0.3.0-rc.1) the
    // web server reads `auth` and does NOT authenticate an anonymous route, so
    // the check below is the WHOLE gate — only this machine may read it. On the
    // OLD host (0.2.2-rc.2) the web server IGNORES `auth`, so the rule is the
    // one of 1.2.3: the loopback OR a request the host's connection service
    // admits — a signed-in remote browser is let through, because the hosted
    // `dsh web` interface reads these routes from the browser. See
    // `routeAllowed`.
    // THE CHECK BELOW IS THE SECOND LINE OF DEFENCE, AND IT USES THE SAME RULE
    // AS `routeAllowed` (2026-12-13): the gate of the registration wraps every
    // request of this route first, and this check asks the very same question
    // again — so the two can never disagree about who may pass. A check that
    // only knew the loopback would refuse a remote browser the host had
    // already admitted, which is what 1.2.3 did NOT do.
    auth: 'anonymous',
    handler: (req, res) => {
      if (!routeAllowed(ctx, req, 'anonymous')) {
        res.statusCode = 403
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.end('{"ok":false,"error":"loopback-only"}')
        return
      }
      const state = runtime.state
      if (typeof req.url === 'string' && req.url.includes('gate=1')) {
        // The detached restart helper asks this immediately before it kills anything.
        const verdict = runtime.gate()
        let agentCount = 0
        try {
          agentCount = ctx.agents.list().length
        } catch {}
        const gateBody = JSON.stringify({
          ok: true,
          allowRestart: verdict.allow,
          gate: {
            allow: verdict.allow,
            reason: verdict.reason,
            blockedBy: verdict.blockedBy,
            externalBlockers: Array.isArray(verdict.externalBlockers) ? verdict.externalBlockers : [],
            quietForMs: verdict.quietForMs,
          },
          marketInstall: runtime.marketInstallInfo(),
            pluginFiles: runtime.pluginFilesInfo(),
          phase: state.phase,
          generation: state.generation,
          pendingRestart: state.restart !== null,
          settleMs: config.settleMs,
          // The RESTART reserve and the quiet window the gate really uses:
          // both are needed to tell "waiting for the reserve" from "somebody
          // is busy".
          graceMs: config.restartGraceMs,
          effectiveSettleMs: runtime.effectiveSettleMs(),
          // The upper bound of a queued (unclaimed) inbox message: after this
          // window it stops blocking the restart.
          queuedGraceMs: config.queuedGraceMs,
          quietForMs: typeof verdict.quietForMs === 'number' ? verdict.quietForMs : 0,
          // The number of TASKS the restart waits for: a session and its own
          // subagents are ONE task, exactly as the left sidebar counts them.
          busyCount: countBlockerTasks(verdict.blockedBy),
          agentCount,
        })
        res.statusCode = 200
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.setHeader('cache-control', 'no-store')
        res.end(gateBody)
        return
      }
      if (typeof req.url === 'string' && req.url.includes('state=1')) {
        // A client UI polls this to show a "pending restart" banner for a session.
        // Read-only: it never mutates the checkpoint and never fails the request.
        let stateBody
        try {
          const live = runtime.state
          const restart = live.restart
          const pendingRestart = restart !== null
          // THE WAITERS ARE THE PARTICIPANTS OF THE PENDING RESTART (2026-12-13,
          // step 2): ONE list, ONE function (`resumedSessionIds`), so the pill,
          // the boot recovery and the status report cannot disagree about who
          // the restart is waiting for.
          //
          // A `pendingResume` SESSION IS **NOT** A WAITER (bug, 2026-11-22).
          //
          // This list used to also collect every session carrying `pendingResume`.
          // That marker means "this conversation was interrupted and will be
          // resumed" — written by the restart handler for every session that was
          // RUNNING when the restart was requested (a6bcb35). It does NOT mean
          // "this conversation is waiting for the restart", and the two are not
          // interchangeable:
          //
          //   asking for the restart  -> a waiter     -> the pill, the cancel
          //   interrupted by it       -> resumable    -> neither
          //
          // The composer pill shows itself when `waiters` contains the current
          // session, so adding the interrupted conversations here made every one of
          // them display "待重启 · 等待 N 个…" as if it had asked for the restart —
          // and its cancel was then refused, because it is not a requester.
          //
          // `waiters` is therefore the requesters ONLY. Resuming is unaffected: the
          // boot recovery reads `pendingResume` from the checkpoint, never this list.
          // THE ROSTER, NOT THE WAKE-UP LIST (2026-12-13, t21 - review R1).
  //
  // Two questions, two answers, and they used to be one:
  //   "who registered for this restart?"  -> the roster    -> the pill, the cancel
  //   "who will actually be woken?"       -> willBeResumed -> the boot
  // The pill and the cancel are about the REQUEST: a session that asked for the
  // restart with resume:false is still a session that can withdraw it, and it
  // still deserves to see that a restart is waiting. Reading the roster through
  // the wake-up filter made that session invisible (waiters: []) and its
  // cancel refused - the request was real, the answer said nobody made it.
  const waiters = cycleParticipants(live).map((item) => String(item.sessionId))
          const verdict = runtime.gate()
          // The restart stage (waiting / snapshotting / restarting / back), the
          // real snapshot progress and the "is a cancel still honest" answer —
          // computed ONCE per answer so every field of the payload agrees.
          const stage = runtime.restartStageInfo()
          // Best effort: label the blocking sessions with their titles when the
          // session controller knows them. The title is optional, so an entry
          // without one is sent exactly as the gate produced it. The goal
          // reason (`goal-active` / `goal-exhausted`) is attached as well, so
          // the client can tell a goal-driven blocker from a busy session.
          // A blocker that is not an object (an empty string still reported by
          // an older route, a null) is not a blocker: it has no session and no
          // name, and rendering one produced the bare ",," the user saw. It is
          // dropped HERE, so the interface never receives one.
          const blockedBy = goalAwareBlockingDetails(runtime, verdict.blockedBy)
            .filter((entry) => entry && typeof entry === 'object')
            .map((entry) => {
              const title = runtime.sessionTitle(entry.sessionId)
              return title ? { ...entry, title } : entry
            })
          stateBody = JSON.stringify({
            ok: true,
            pendingRestart,
            phase: live.phase,
            generation: live.generation,
            // NO reloadToken HERE ON PURPOSE: nobody reads it on this route.
            // The client polls this body for `pendingRestart` and friends,
            // never for the token; and this body carries no `bootId`, so a
            // reader could not even tell WHICH page a token belongs to. The
            // reload signal travels on the SHORT route (no query), which
            // carries BOTH `bootId` and `reloadToken` — the one the page
            // heartbeat polls.
            // WHAT HAPPENED TO THE REQUEST: queued / deferred / cancelled, with
            // the reason, who ended it and when. Without this a vanished restart
            // request is a fact nobody can look up.
            restartRequest: runtime.restartRequestInfo(),
            waiters,
            blockedBy,
            // THE ONE NUMBER both client surfaces read: the capsule and the
            // panel it opens. Counting the blockers in the browser is what made
            // "1 个会话在忙" sit next to "还在等 0 个任务" — the two surfaces
            // counted different filtered copies of the same list (user report,
            // 2026-10-29). A blocker without a readable name is still a task.
            busyCount: countBlockerTasks(verdict.blockedBy),
            allowRestart: verdict.allow === true,
            // WHY the gate says what it says. Without this, "allowRestart is
            // false and blockedBy is empty" looks like a contradiction: the
            // reason tells the two apart (an empty blocker list with the
            // reason "settling" means the quiet window is not full yet).
            reason: typeof verdict.reason === 'string' ? verdict.reason : 'unknown',
            quietForMs: typeof verdict.quietForMs === 'number' ? verdict.quietForMs : 0,
            settleMs: config.settleMs,
            // THE GATE, WRITTEN DOWN (diagnostics only, 2026-11-02): the last
            // decision of the pending-restart gate — action, reason, who blocked
            // it, how long the request has waited, how many attempts — plus WHO
            // was resetting the quiet window at that moment. Without it "the
            // restart never fires" is a fact nobody can look up; with it, the
            // cause is one field away.
            restartGate: runtime.restartGateInfo(),
            ...runtime.quietResetInfo(),
            // THE OLD ROLLBACK SCRIPT SWEEP (2026-11-02): what the boot removed
            // (`removed` names), what it left alone (`kept`), and whether the
            // platform made it a no-op (`skipped` + `reason`). Without it the
            // answer to "are there leftovers?" would be a guess again.
            watcherHygiene: runtime.watcherHygiene ?? null,
            backupHygiene: runtime.backupHygiene ?? null,
            // The RESTART reserve and the quiet window the gate really uses.
            graceMs: config.restartGraceMs,
            effectiveSettleMs: runtime.effectiveSettleMs(),
            // The upper bound of a queued (unclaimed) inbox message.
            queuedGraceMs: config.queuedGraceMs,
            // The long wait: present only when the restart passed the hard
            // deadline while a conversation was still running. It says how
            // long the restart has been waiting, why, and who holds it — the
            // request itself is never dropped.
            longWait: runtime.longWaitInfo(),
            // THE PLUGIN MARKET (2026-11-10): whether it is installing something,
            // which package, and — for the bubbles — the ONE sentence they show.
            marketInstall: runtime.marketInstallInfo(),
            pluginFiles: runtime.pluginFilesInfo(),
            // THE STAGE OF THE RESTART, for the pill and the settings page:
            // which of the four stages is on screen, the real copy progress of
            // the snapshot, whether it is going slower than expected, and
            // whether a cancel would still be honest (`cancellable`).
            restartPhase: stage,
            // The copy progress on its own as well, so a client that only wants
            // the numbers does not have to walk the stage object.
            progress: stage.progress,
            // THE FIRST-INSTALL BACKUP: what happened when this machine looked for a
            // known-good backup and found none (user decision, 2026-10-30).
            // Absent when nothing was ever tried, so an old client sees no change.
            ...(live.firstInstallBackup ? { firstInstallBackup: live.firstInstallBackup } : {}),
            // THE PLUGINS A ROLLBACK COULD NOT WRITE (2026-11-07): the honest
            // remainder of the last rollback, with the error the filesystem gave.
            // Present only while something is still waiting for its retry.
            ...(Array.isArray(live.deferredRestore) && live.deferredRestore.length > 0
              ? { deferredRestore: live.deferredRestore }
              : {}),
            updatedAt: live.updatedAt,
            // The park route, so the client never has to guess the prefix, and
            // the goals this plugin already disarmed (they are re-armed after
            // the restart).
            parkUrl: resolveParkPath(config),
            recoverUrl: resolveRecoverPath(config),
            // The route that withdraws ONE session's own restart request (the
            // manual "cancel my restart" of the pill).
            cancelUrl: resolveCancelPath(config),
            // THE ROUTE OF THE MANUAL ROLLBACK: POST a backup NAME and this
            // host saves the current state, restores that copy and restarts.
            rollbackUrl: resolveManualRollbackPath(config),
            // The route that persists the one-time install choice, plus the
            // value that is effective right now.
            choiceUrl: resolveChoicePath(config),
            // The route that reports (and records) the one-time feature
            // announcements, so the client never has to guess the prefix.
            announcementsUrl: resolveAnnouncementsPath(config),
            pluginVersion: pluginVersionNow(),
            backupOnRestart: config.backupOnRestart !== false,
            backupIncludePlugins: config.backupIncludePlugins !== false,
            // THE AWAY GATE (2026-11-24): the settings page reads its switch
            // from the payload, so it never has to guess.
            gateOnSleep: config.gateOnSleep !== false,
            // WHICH PROFILE THIS HOST BELONGS TO (2026-11-02). The backups and
            // the rollback are PER PROFILE, so the page has to be able to tell
            // three cases apart: a resolved profile, "several profiles, I cannot
            // pick one" (`profileDirSource: 'ambiguous'`) and "there is none".
            // Without these fields the multi-profile warning could never appear.
            ...profileDirInfo(),
            // WHAT IS ON DISK RIGHT NOW: the backups of this host (the count,
            // the local time, the size, whether the plugins are in it and
            // where it lives). The browser cannot read the disk, so the Host
            // reads it — only the directory, never the contents.
            backups: runtime.backupsInfo(),
            // THE REPORTED KIND OF PLUGIN FAILURE: what the last boot found in
            // the startup log, what was put back from the known-good backup and
            // to which point in time. Always present (null = never had one), so
            // the interface can tell "no incident" from "the field is missing".
            pluginRecovery: runtime.pluginRecoveryInfo(),
            // THE LAST RESTORE A HUMAN ASKED FOR (user decision, 2026-11-01):
            // the popup's "put THIS one plugin back" writes it, and the answer
            // says which plugin, from which backup, and whether a restart is
            // needed to load it. Absent when nobody ever asked.
            ...(runtime.pluginRestoreInfo() ? { pluginRestore: runtime.pluginRestoreInfo() } : {}),
            // THE LAST COOKIE CLEANUP: `{at, atIso, ok, removed, reason}` of the
            // run that happened between the kill and the relaunch. `removed` is
            // the number of stale `dsh-auth-*` cookies deleted BY THAT RUN — it
            // is NOT a live count, and cannot be: the cookie jar of a running
            // browser is locked, so a live number would be a guess.
            cookieClear: runtime.cookieClearInfo(),
            // THE RESTART COMMAND that is in effect: what is written, and what
            // an undo would restore. The settings page shows it in a folded
            // "for a technical colleague" section.
            restart: {
              mode: config.restartMode,
              command: typeof config.restartCommand === 'string' ? config.restartCommand : '',
              written: typeof config.restartCommand === 'string' && config.restartCommand !== '',
              canRevert: Boolean(
                live.onboarding
                && typeof live.onboarding === 'object'
                && live.onboarding.previous
                && typeof live.onboarding.previous.restartMode === 'string',
              ),
              previous: live.onboarding && typeof live.onboarding === 'object' && live.onboarding.previous
                ? live.onboarding.previous
                : null,
            },
            parkedGoals: parkedGoalList(runtime),
            recovery: recoveryList(live),
            // THE ACCESS LINK of this instance (with the boot token). The boot
            // token is created per process, so the link the browser holds
            // answers 401 after a restart. The client needs the new link to
            // get the user back into the interface.
            accessUrl: accessUrlOf(runtime),
            // The supervisor: who starts this host, and whether the restart
            // can work at all.
            supervisor: runtime.supervisorStatus(),
            // WHICH END this is. The browser side serves the desktop app AND
            // the hosted web host, so it may not assume one of them: the
            // desktop app brings itself back up (there is nothing to install
            // there), while the hosted host may ask for a supervisor.
            instance: {
              isDesktopApp: runtime.env.isDesktopApp === true,
              platform: runtime.env.platform,
            },
            // THE LAST RESTART: the snapshot that was taken before it (the
            // directory, its LOCAL time, how long it took, which older
            // snapshots were pruned) and the verdict of the instance that came
            // up (the four checks). Without it a restart has no visible
            // result at all.
            lastRestart: runtime.lastRestartVerdict(),
            // The answer of the one-time question about the supervisor (null
            // while it was never answered).
            onboarding: runtime.onboardingChoice,
            // The route that installs, uninstalls and reports the supervisor.
            supervisorUrl: resolveSupervisorPath(config),
            // Whether the one-time question about the rescue button on the
            // desktop may be asked. It is a BOOLEAN, the exact sibling of
            // `supervisorOffer`: the interface shows the card only when it
            // is true.
            rescueIconOffer: runtime.rescueIconOffer,
            // The answer of that question (null while it was never answered).
            rescueIconChoice: runtime.rescueIconChoice,
            // The route that records the answer and installs the button.
            rescueIconUrl: resolveRescueIconPath(config),
            // "REPORT A PROBLEM": the diagnostic text (built by ONE generator on
            // the host, so the browser and the host can never drift) and the
            // two places a report can go.
            diagnostics: runtime.diagnostics(),
            report: {
              email: SUPPORT_EMAIL,
              issueUrlBase: ISSUE_URL_BASE,
            },
          })
        } catch {
          // The banner must never break the health route: fall back to "no restart".
          stateBody = JSON.stringify({
            ok: true,
            pendingRestart: false,
            waiters: [],
            blockedBy: [],
            allowRestart: false,
            reason: 'unknown',
            quietForMs: 0,
            queuedGraceMs: config.queuedGraceMs,
            longWait: null,
            // The degraded answer says the same thing as the healthy one: the
            // bubble must never claim the market is installing on a guess.
            marketInstall: null,
            pluginFiles: null,
            parkUrl: resolveParkPath(config),
            recoverUrl: resolveRecoverPath(config),
            cancelUrl: resolveCancelPath(config),
            // THE ROUTE OF THE MANUAL ROLLBACK: POST a backup NAME and this
            // host saves the current state, restores that copy and restarts.
            rollbackUrl: resolveManualRollbackPath(config),
            choiceUrl: resolveChoicePath(config),
            announcementsUrl: resolveAnnouncementsPath(config),
            pluginVersion: pluginVersionNow(),
            backupOnRestart: config.backupOnRestart !== false,
            backupIncludePlugins: config.backupIncludePlugins !== false,
            // The away gate, like the two switches above: the degraded answer
            // says the same thing as the healthy one.
            gateOnSleep: config.gateOnSleep !== false,
            parkedGoals: [],
            recovery: [],
            pluginRecovery: null,
          })
        }
        res.statusCode = 200
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.setHeader('cache-control', 'no-store')
        res.end(stateBody)
        return
      }
      const probeIndex = typeof req.url === 'string' && req.url.includes('probeIndex=1')
      const body = JSON.stringify({
        ok: true,
        plugin: name,
        // The version of the code that is LOADED (not the fallback constant):
        // a real-machine check can tell "the new build is running" from "the
        // old one is still in memory".
        version: runtime.pluginVersion ?? PLUGIN_VERSION_FALLBACK,
        bootId: runtime.bootId,
        // THE RELOAD TOKEN: the page compares it and reloads itself when it
        // changes. It is NOT the boot token: the boot token says "the host
        // restarted", this one says "the page has to be refreshed".
        reloadToken: runtime.reloadToken,
        pid: process.pid,
        phase: state.phase,
        generation: state.generation,
        pendingRestart: state.restart !== null,
        updatedAt: state.updatedAt,
        pageHeartbeat: runtime.pageHeartbeat === true,
        // NO PER-TURN PROMPT ANY MORE (2026-12-08): the field stays, so an old
        // health reader does not break, and it is always false now.
        systemPrompt: false,
        manualRestartBlocks: runtime.manualRestartBlocks ?? 0,
        // The away gate reports how often it held a question back, so a day
        // can tell whether it is still needed.
        askGateBlocks: runtime.askGateBlocks ?? 0,
        // The same count for the question WATERFALL gate: a card asked for by
        // something that is not one of the three tool names (a plugin asking
        // the host directly) is only visible here.
        askRequestBlocks: runtime.askRequestBlocks ?? 0,
        indexTaps: runtime.indexTaps ?? 0,
        configSchema: Config !== undefined,
        // THE LAST COOKIE CLEANUP, on the short route as well: a script (or the
        // user) can see whether the stale `dsh-auth-*` cookies were really
        // removed before the relaunch, without opening the interface. The
        // numbers are those of the last run, never a live count (the jar of a
        // running browser is locked).
        cookieClear: runtime.cookieClearInfo(),
        // THE REPORTED KIND OF PLUGIN FAILURE: which plugin did not load, what
        // the known-good backup put back and to which point in time. Null when
        // this machine never had one; the PROCESS-LEVEL failure is NOT reported
        // here (that is the rollback report and the watchdog).
        pluginRecovery: runtime.pluginRecoveryInfo(),
        // THE LAST RESTORE A HUMAN ASKED FOR (the popup's button): "this one
        // plugin was put back from that backup at that time, restart to load it".
        ...(runtime.pluginRestoreInfo() ? { pluginRestore: runtime.pluginRestoreInfo() } : {}),
        // THE FIRST-INSTALL BACKUP: what happened when this machine looked for a
        // known-good backup and found none (user decision, 2026-10-30). Absent
        // when nothing was ever tried.
        ...(state.firstInstallBackup ? { firstInstallBackup: state.firstInstallBackup } : {}),
        // THE PLUGINS A ROLLBACK COULD NOT WRITE (2026-11-07): still waiting for
        // their retry at the next boot. The health route shows them so "one
        // plugin did not come back" is readable instead of absent.
        ...(Array.isArray(state.deferredRestore) && state.deferredRestore.length > 0
          ? { deferredRestore: state.deferredRestore }
          : {}),
        // THE RESTART STAGE, read from the health route as well: a script (or a
        // user watching the console) can tell "waiting" from "backing up 120 MB
        // of 156 MB" without opening the interface.
        restartPhase: runtime.restartStageBrief(),
        progress: runtime.restartStageBrief().progress,
        schemastery: Config === undefined
          ? (schemastery === undefined ? 'unresolved' : 'construction-failed')
          : (schemasterySource === 'bare-specifier' ? 'bare' : schemasteryFallbackKind),
        ...(probeIndex
          ? {
            probeIndex: injectPageHeartbeat(
              '<html><head></head><body>probe</body></html>',
              runtime.bootId,
              routePath,
              runtime.reloadToken,
            ),
          }
          : {}),
      })
      res.statusCode = 200
      res.setHeader('content-type', 'application/json; charset=utf-8')
      res.setHeader('cache-control', 'no-store')
      res.end(body)
    },
  }

  const attempt = (target) => {
    let webServer
    try {
      webServer = target.get('webServer')
    } catch {
      return false
    }
    if (!webServer || typeof webServer.register !== 'function') return false
    const parkRoute = buildParkRoute(ctx, runtime, config)
    const recoverRoute = buildRecoverRoute(ctx, runtime, config)
    const handoffRoute = buildHandoffRoute(ctx, runtime, config)
    const choiceRoute = buildChoiceRoute(ctx, runtime, config)
    const cancelRoute = buildCancelRoute(ctx, runtime, config)
    const manualRollbackRoute = buildManualRollbackRoute(ctx, runtime, config)
    const pluginRestoreRoute = buildPluginRestoreRoute(ctx, runtime, config)
  const pluginInventoryRoute = buildPluginInventoryRoute(ctx, runtime, config)
    const announcementsRoute = buildAnnouncementsRoute(ctx, runtime, config)
    const supervisorRoute = buildSupervisorRoute(ctx, runtime, config)
    const sleepRoute = sleep ? buildSleepRoute(ctx, runtime, config, sleep) : null
    try {
      const origin = typeof webServer.getOrigin === 'function' ? String(webServer.getOrigin()) : ''
      const portMatch = /:(\d+)\/?$/.exec(origin)
      if (portMatch) runtime.webPort = Number(portMatch[1])
      // THE HOST MAY NOT EXPOSE getOrigin() AT ALL (2026-11-13, dsh 0.2.0-rc.2):
      // `@deepseek-ai/dsh-host-webserver` declares `get port()` and no
      // `getOrigin()`, so `origin` stays empty, `runtime.webPort` stays 0 and
      // the instance record is published with `port: 0`. Everything that reads
      // that record then fails:
      //   - the rollback watcher requires `record.port` before it polls the new
      //     instance, so it never sees it come back;
      //   - `waitForHealthyInstance` requires `port > 0`, so the in-process
      //     confirmation never succeeds either.
      // Both end the same way: the restart is judged FAILED after
      // `rollbackTimeoutMs` and the pre-restart snapshot is restored over the
      // live profile, silently reverting configuration written after the
      // snapshot was taken.
      if (!(Number(runtime.webPort) > 0) && Number(webServer.port) > 0) {
        runtime.webPort = Number(webServer.port)
      }
      // THE INSTANCE RECORD. The new instance publishes its own port and its
      // own access link (with the boot token), so:
      //   - the rollback watcher learns the port of the NEW instance instead
      //     of guessing the (random) port of the old one;
      //   - the user finds the access link of the new instance after a
      //     restart, instead of being locked out by a 401.
      publishInstanceRecord(ctx, runtime, config, origin)
    } catch {}
    // The routes of this plugin. Every one of them is remembered: the boot
    // check of the restart record reports "the routes are there" — a host
    // that came up without them is not a healthy host.
    const routes = [
      { name: 'health', route },
      { name: 'park', route: parkRoute },
      { name: 'recover', route: recoverRoute },
      { name: 'handoff', route: handoffRoute },
      { name: 'choice', route: choiceRoute },
      { name: 'cancel', route: cancelRoute },
      { name: 'manual-rollback', route: manualRollbackRoute },
      { name: 'announcements', route: announcementsRoute },
      { name: 'supervisor', route: supervisorRoute },
    ]
    if (sleepRoute !== null) routes.push({ name: 'sleep', route: sleepRoute })
    // THE SINGLE-PLUGIN RESTORE comes LAST ON PURPOSE. The order of the routes
    // above is part of what the boot check reports (and what the tests pin), so
    // a new route is APPENDED instead of being pushed into the middle of it.
    routes.push({ name: 'plugin-restore', route: pluginRestoreRoute })
    // ...and the read-only inventory the settings page reads (2026-11-01).
    routes.push({ name: 'plugin-inventory', route: pluginInventoryRoute })
    // ...and what the loaded plugins stopped providing (2026-11-01).
    routes.push({ name: 'plugin-watch', route: buildPluginWatchRoute(ctx, runtime, config) });
    // ...and the "how many copies to keep" answer, which prunes the directory
    // immediately after it is written (2026-11-02). APPENDED for the same reason
    // as the two routes above: the order of the earlier ones is pinned by tests.
    routes.push({ name: 'backup-limit', route: buildBackupLimitRoute(ctx, runtime, config) });
    // ...and the ONE-TIME question about the leftovers of an older build
    // (2026-11-06). APPENDED for the same reason: the order of the earlier
    // routes is pinned by tests.
    routes.push({ name: 'shell-backups', route: buildShellBackupsRoute(ctx, runtime, config) });
    // ...and the ONE-TIME question about the rescue button on the desktop
    // (2026-11-30). APPENDED for the same reason: the order of the earlier
    // routes is pinned by tests.
    routes.push({ name: 'rescue-icon', route: buildRescueIconRoute(ctx, runtime, config) });
    // One late reading per boot; the timer is unref'ed so it never holds the
    // process open.
    // Kept LOCAL on purpose: the timer belongs to this boot and nothing else
    // needs to see it (a field on `runtime` leaked into payloads that compare it).
    schedulePluginWatch(ctx, runtime, config)
    for (const entry of routes) {
      try {
        // EVERY ROUTE GOES THROUGH THE SAME GATE (2026-12-12): the route keeps
        // its `auth` field for the host that reads it, and the handler is
        // wrapped so that the host that ignores `auth` still gets the plugin's
        // own admission. See `guardRoute`.
        target.effect(() => webServer.register(guardRoute(ctx, entry.route)), 'dsh-autorestart: ' + entry.name + ' route')
        runtime.registeredRoutes.push(entry.name)
      } catch (error) {
        // A duplicate registration means another load of this plugin already owns it.
        runtime.log.warn('could not register the ' + entry.name + ' route:', String(error))
        runtime.routeErrors.push({ route: entry.name, error: String(error) })
      }
    }
    if (config.autoReloadPage !== false && typeof webServer.tapIndex === 'function') {
      try {
        target.effect(
          () => webServer.tapIndex((html) => {
            runtime.indexTaps = (runtime.indexTaps ?? 0) + 1
            return injectPageHeartbeat(html, runtime.bootId, routePath, runtime.reloadToken)
          }),
          'dsh-autorestart: page heartbeat',
        )
        runtime.pageHeartbeat = true
      } catch (error) {
        runtime.log.warn('could not inject the page heartbeat:', String(error))
      }
    }
    return true
  }

  if (attempt(ctx)) return
  // At boot this plugin may activate before the webserver row: retry briefly instead
  // of silently giving up (that is exactly how a boot-time 404 happened once).
  let tries = 0
  let stop
  stop = timer.interval(() => {
    tries += 1
    if (attempt(ctx) || tries >= 30) {
      try {
        stop()
      } catch {}
    }
  }, 2000)
}

/** Wire event listeners that keep the checkpoint current. */
function trackAgents(ctx, runtime, config) {
  const log = runtime.log
  const state = runtime.state

  ctx.on('agent/status', ({ agent, status }) => {
    try {
      // DIAGNOSTICS ONLY (2026-11-02): the label says WHERE this reset came
      // from. The call itself is in exactly the place it always was — the
      // window moves for the same events, in the same order, as before.
      runtime.noteActivity('agent-status', {
        sessionId: agent && agent.id ? String(agent.id) : null,
        isSubagent: agent && agent.id ? isRootAgent(ctx, agent) === false : false,
      })
      if (!agent || !agent.id) return
      // A DELEGATED CHILD IS NOT A CONVERSATION (2026-12-13, restart cycle): it
      // has no inbox of its own and the host refuses it for ever, so it is not
      // checkpointed at all -- it must never end up in the resume list.
      if (!isRootAgent(ctx, agent)) return
      const now = Date.now()
      if (status === 'running') {
        const existing = sessionEntry(state, String(agent.id))
        markRunning(state, {
          sessionId: String(agent.id),
          reason: 'turn',
          goalId: existing && existing.goal ? existing.goal.goalId : undefined,
          now,
        })
      } else {
        markIdle(state, String(agent.id), { now })
      }
      runtime.persist()
    } catch (error) {
      log.warn('checkpoint update failed:', String(error))
    }
  })

  // A session event only restarts the settle window when it says that WORK
  // happened (a message, a tool, a turn). The host produces session events
  // every two to three seconds while the interface polls and synchronises —
  // counting those as activity kept the quiet window from ever filling, so a
  // restart with a grace window of ten seconds NEVER fired. When the type of
  // an event cannot be read, it is not activity: the plugin would rather
  // restart a little early than never restart at all.
  //
  // The hard guarantee is elsewhere and untouched: a conversation that is
  // really running blocks the restart through `busyAgents()`, which is never
  // relaxed.
  ctx.on('session/event', (payload) => {
    try {
      if (!isWorkSessionEvent(payload)) return
      runtime.noteActivity('session-event')
    } catch {}
  })

  // THE SESSION A SESSION EVENT BELONGS TO.
  //
  // The payload shape differs between the hosts that call this plugin: one
  // delivers `{ session, event }`, another delivers the live Session as the
  // first argument and the event as the second. The id is looked for in the
  // places it can be, and when it cannot be read the answer is null: a wrong
  // id would stamp the WRONG session, so nothing is written then.
  const sessionIdOfEvent = (payload, event) => {
    const candidates = [
      payload && payload.session && payload.session.id,
      payload && payload.sessionId,
      event && event.sessionId,
      event && event.session && event.session.id,
      payload && payload.id,
    ]
    for (const candidate of candidates) {
      if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim()
    }
    return null
  }

  // WHEN A SESSION LAST DID REAL WORK (2026-11-22).
  //
  // This is a SEPARATE listener on purpose: the one above is the QUIET
  // WINDOW, and it keeps reading the FIRST argument only, exactly as it
  // always did. The host delivers `(session, event)`, so the work event
  // lives in the SECOND argument — and it may equally arrive as one object
  // (`{ session, event }`), which is the shape the own tests of this plugin
  // deliver. Both shapes are read here; a session id that cannot be read is
  // skipped, because writing it under the WRONG id would stamp the activity
  // of another session.
  ctx.on('session/event', (payload, event) => {
    try {
      const sessionId = sessionIdOfEvent(payload, event)
      if (!sessionId) return
      if (!isWorkSessionEvent(payload) && !isWorkSessionEvent(event)) return
      const now = Date.now()
      // The LIVE moment first: it is the only one a session the checkpoint
      // does not track (a subagent) can have.
      runtime.noteSessionWork(sessionId, now)
      noteSessionEvent(runtime.state, sessionId, { now })
      runtime.persist()
    } catch {}
  })

  ctx.on('agent/inbox/inserted', () => {
    try {
      runtime.noteActivity('inbox-inserted')
    } catch {}
  })

  ctx.on('goal/changed', ({ agent, change }) => {
    try {
      if (!agent || !agent.id || !change || !change.goal) return
      if (!isRootAgent(ctx, agent)) return
      setGoal(state, String(agent.id), {
        goalId: change.goal.id,
        goalRevision: change.goal.revision,
        phase: change.goal.phase,
        now: Date.now(),
      })
      runtime.persist()
    } catch (error) {
      log.warn('goal checkpoint update failed:', String(error))
    }
  })

  ctx.on('agent/disposed', ({ agent }) => {
    try {
      if (!agent || !agent.id) return
      if (!isRootAgent(ctx, agent)) return
      const entry = sessionEntry(state, String(agent.id))
      if (entry && entry.running) {
        // An agent that disappears mid-turn is an interruption worth resuming later.
        entry.running = false
        entry.interrupted = true
        entry.pendingResume = true
        entry.pendingSince = Date.now()
        // WHERE THIS PENDING WORK COMES FROM (bug, 2026-11-12): the agent of
        // this session disappeared while its turn was running — so the turn of
        // the USER was cut short, exactly like a restart that interrupted it.
        // The goal may well be finished now, but that does not mean the user has
        // an answer ⇒ the session still gets its continuation message (see
        // `isTurnSidePending` in lib/lifecycle.js).
        entry.pendingSource = PENDING_SOURCES.DISPOSED
        runtime.persist()
      }
    } catch {}
  })

  // Seed the checkpoint with agents that were already running at activation (hot
  // reload or late mount), so an unexpected restart can still recover them.
  try {
    const now = Date.now()
    let seeded = 0
    for (const agent of ctx.agents.list()) {
      if (!agent || !agent.id) continue
      if (!isRootAgent(ctx, agent)) continue
      if (agent.status !== 'running') continue
      const existing = sessionEntry(state, String(agent.id))
      if (existing && (existing.pendingResume || existing.interrupted)) continue
      markRunning(state, { sessionId: String(agent.id), reason: 'turn', now })
      seeded += 1
    }
    if (seeded > 0) {
      runtime.persist()
      log.info(`seeded ${seeded} running session(s) into the checkpoint`)
    }
  } catch {}
}

/**
 * THE WINDOW OF THE DESKTOP CLIENT — the registration itself.
 *
 * It is a function of its own so that a test can drive it with a fake host
 * (a fake `spawn`, a fake state directory) and SEE whether the plugin
 * registered the window memory: in the desktop client it does, in a hosted
 * web instance it does not, and in both cases the plugin still loads.
 *
 * @param {object} ctx - the plugin's Cordis context.
 * @param {object} runtime - the plugin's runtime (state directory, environment, log).
 * @param {object} [options] - overrides for the window module (a test injects a fake `spawn`).
 * @returns {object} what was registered.
 */
export function registerWindowState(ctx, runtime, options = {}) {
  return startWindowState(ctx, {
    stateDir: runtime?.stateDir,
    platform: runtime?.env?.platform,
    // The shell that owns the window is the parent of this host; the helper
    // uses its process id to pick the right window out of the desktop.
    parentPid: runtime?.env?.ppid,
    // The host itself: the helper leaves when it is gone.
    hostPid: runtime?.env?.pid ?? process.pid,
    log: runtime?.log,
    ...options,
  })
}

/**
 * Plugin entry point.
 * @param ctx - Cordis plugin context.
 * @param rawConfig - the loader row config (merged over the built-in defaults).
 * @param {{
 *   sleepNow?: () => number,
 *   sleepSpawn?: Function,
 *   sleepHostSession?: () => (string|null),
 * }} [options] - the injectable primitives of the graceful sleep: they replace
 *   the clock, the process spawner and the system-boot identity probe, so the
 *   whole flow can be driven without waiting and without ever touching the
 *   machine. Production never passes them.
 */
export function apply(ctx, rawConfig, options = {}) {
  const config = normalizeConfig(rawConfig)
  // The one-time install choice lives in the profile row config (the single
  // source of truth). Only when the row does not set the key at all does the
  // degraded fallback file get a say.
  //
  // RESOLVED FROM THE RAW CONFIG (2026-11-03): `normalizeConfig` only copies the
  // keys the plugin publishes in its defaults, so `stateFile` - a diagnostic knob
  // that is deliberately not published - was dropped before this line. The three
  // choice files were therefore always read from the DEFAULT state directory, even
  // when the caller had pointed the plugin somewhere else: a test run read and
  // rewrote the user's real directory. `rawConfig` still carries `stateFile`.
  const stateDir = resolveStateDir(rawConfig)
  const choice = resolveBackupIncludePlugins(rawConfig, stateDir)
  config.backupIncludePlugins = choice.includePlugins
  // The same rule for the pre-restart backup itself: the profile row decides,
  // the fallback file fills the gap, the built-in default applies otherwise.
  const backupChoice = resolveBackupOnRestart(rawConfig, stateDir)
  config.backupOnRestart = backupChoice.backupOnRestart
  // The same rule for the graceful-sleep button: the profile row decides, the
  // fallback file fills the gap, the built-in default applies otherwise.
  const sleepChoice = resolveShowSleepButton(rawConfig, stateDir)
  config.showSleepButton = sleepChoice.showSleepButton
  // The same rule for the shutdown countdown (2026-11-11): the profile row
  // decides, the degraded fallback file fills the gap, the built-in default
  // applies otherwise. Without this line the countdown `persistConfigChoice`
  // wrote into `install-choice.json` was never read back, so a choice made
  // while the configEditor service was unavailable was silently lost.
  config.sleepCountdownSeconds = resolveCountdownSeconds(rawConfig, stateDir).countdownSeconds
  // The same rule for the away gate (2026-11-24): the profile row decides,
  // the degraded fallback file fills the gap, the built-in default applies
  // otherwise. Without this line a `gateOnSleep` written while the
  // configEditor service was unavailable was recorded and then lost.
  config.gateOnSleep = resolveGateOnSleep(rawConfig, stateDir).gateOnSleep
  // C-HOST-1: ONE plugin-owned timer adapter for this plugin instance. It does
  // not depend on any host timer service key; the cordis accessor for
  // `ctx.interval`/`ctx.timeout` is tried first, and when the host refuses it
  // the adapter's own unref'ed timers take over, all owned by one ctx.effect
  // and cleared together when this plugin unloads or is hot-reloaded.
  const timer = createPluginTimer(ctx)
  const runtime = createRuntime(ctx, config, {
    backupChoiceSource: choice.source,
    timer,
  })
  // BOOT-1 (issue #12): THE PENDING RECORD THIS BOOT MAY SETTLE IS THE ONE THAT
  // ALREADY EXISTED WHEN THE BOOT STARTED. It is snapshotted here — after the
  // runtime exists, before anything (runBootStateWiring included) can write —
  // and verifyRestartBoot reads ONLY this snapshot. A pending record written
  // later by this same boot (its own restart attempt) must never be settled by
  // the boot that wrote it.
  try {
    runtime.pendingVerdictAtBoot = readRestartVerdict(runtime.stateDir)
  } catch {
    runtime.pendingVerdictAtBoot = null
  }
  const log = runtime.log
  // R4-02: REFRESH THE INSTALLED SUPERVISOR SCRIPT AT ACTIVATION.
  // `supervisor/supervisor.js` is copied to `<stateDir>/supervisor/supervisor.js`
  // when the supervisor is installed; upgrading the plugin does NOT touch that
  // copy. An old copy has no exit-intent restart support (its `restart` silently
  // does nothing). Replace a stale copy atomically with the packaged script —
  // WITHOUT killing or restarting the running supervisor, and WITHOUT touching
  // its autostart record/config. The new file takes effect when the supervisor
  // next starts; a still-running old process is detected by its control response
  // (no scriptVersion/capabilities) and safely falls back. If the file cannot be
  // replaced, the failure is logged and `supervisorStatus().scriptStale` stays
  // true — never a silent old behaviour.
  try {
    const refreshed = refreshSupervisorScript(runtime.stateDir)
    if (refreshed && refreshed.refreshed === true) {
      log.warn('the installed supervisor script was refreshed from the packaged copy; restart the supervisor (reinstall it, sign out and sign back in, or restart the supervisor process) to load the new script — until then the running old supervisor refuses restarts safely', {
        path: refreshed.path,
        previousVersion: refreshed.previousVersion ?? null,
        staleBefore: refreshed.staleBefore === true,
      })
    } else if (refreshed && refreshed.ok === false) {
      log.warn('the installed supervisor script is outdated and could not be refreshed: ' + String(refreshed.error), {
        path: refreshed.path,
        stale: refreshed.stale === true,
      })
    }
  } catch (error) {
    log.warn('the installed supervisor script could not be checked:', String(error))
  }
  // HOUSEKEEPING AT ACTIVATION (before the sleep service starts): remove only
  // this plugin's own orphaned sleep-trace temporary files
  // (`last-sleep.json.tmp-<12 hex>`) from the top level of the state directory.
  // Best effort: a failure is warned and never blocks activation or sleep.
  sweepSleepTraceTemps(runtime.stateDir, { log })
  // The graceful sleep: the host plan and the state machine that waits for the
  // conversations, counts down and switches the machine off.
  const sleep = createSleepService(ctx, runtime, config, {
    ...options,
    // The SAME adapter the runtime uses: one plugin fiber, one cleanup set.
    timer,
    // A shutdown must not cut an installation in half either: the very same
    // blockers the restart gate consults.
    externalBlockers: () => externalBlockersNow(),
    // Nor may it cut a goal in half between two of its rounds (2026-11-11).
    // The list comes from the runtime: the helper lives inside the runtime
    // factory, so it must be reached THROUGH the runtime and never by name.
    busyGoals: () => runtime.busyGoals(),
  })

  // THE RECOVERY BUS (2026-12-13, restart cycle, step 5).
  //
  // The ONE door a recovery announcement goes through: the event
  // `continuum/recovered` and the participants. It is created HERE - with the
  // plugin - so the service exists from the first moment, and a plugin that
  // loads later can register itself before the recovery phase is over.
  //
  // THE SERVICE IS PUBLISHED WITH `ctx.provide`, NOT WITH `ctx.set`:
  // `ctx.set` only OVERWRITES a service that was provided before (it throws
  // "cannot set property ... without provide" otherwise), so the name and the
  // shape are the contract's, but the door is Cordis' own.
  // THE LAZY PATH IS WIRED AT CREATION, AS AN OPTION (t26 / F1): the service
  // keeps its one published method.
  const registerAgentTeamsParticipantRef = { current: null }
  const recoveryBus = createRecoveryBus({
    ctx,
    log,
    stateDir,
    prepare: () => {
      if (typeof registerAgentTeamsParticipantRef.current === 'function') {
        registerAgentTeamsParticipantRef.current('lazy')
      }
    },
    // THE SWITCH IS READ AT BROADCAST TIME, so a row that is edited while the
    // host runs is honoured without a restart.
    enabled: () => config.recoveryParticipants.enabled === true,
  })
  try {
    ctx.provide(RECOVERY_SERVICE, recoveryBus.service)
  } catch (error) {
    log.warn('the recovery service could not be registered:', String(error))
  }

  // THE BUILT-IN PARTICIPANT: AGENT-TEAMS (2026-12-13, t16).
  //
  // Step 5 built the socket and nothing was plugged into it, so a team this
  // restart interrupted stayed paused until the user resumed it by hand. This
  // is the plugin that plugs in, and it is BUILT IN on purpose: it imports
  // nothing from AgentTeams, it needs no service from it, and it resumes a team
  // only through AgentTeams' own entry points (its tool, then its route) -
  // never by writing `team.json`.
  //
  // ITS ORDER IS THE LAST ONE (1000): a team is resumed through its captain
  // conversation, so everything that brings that conversation (and the tools it
  // needs) back must already have run. The broadcast itself is made AFTER the
  // session recovery, so this participant only ever sees a host whose sessions
  // are back.
  //
  // THE MODE IS READ AT RECOVERY TIME, so an edited row works without a
  // restart - the same rule the participants switch follows.
  // ONE REGISTRATION FUNCTION, TWO CALLERS (2026-12-13, t26 — review F1).
  //
  // The boot wires it here, AND the bus asks again before every broadcast. The
  // second path is not belt-and-braces: the field report was a real boot whose
  // record said `registered: []`, and the roster must be complete BY THE TIME
  // anybody reads it — whatever the order of "apply() returned" and "the first
  // announcement happened" was on that machine.
  const registerAgentTeamsParticipant = (via = 'boot') => {
    try {
      const participant = createAgentTeamsParticipant({
        ctx,
        log,
        mode: () => config.agentTeamsResume,
        // WHEN THIS PROCESS STARTED (t30): the line between "cut off by the
        // restart" and "written after it".
        pausedTeams: () => pausedByThisRestart(runtime.stateFile, { generation: Number.isFinite(runtime.state.generation) ? runtime.state.generation : null }).map((teamId) => ({ teamId })),
        // THE WORKSPACES THIS PLUGIN HAS SEEN TEAMS IN (t45): read from disk, so a
        // restart that leaves only one conversation alive still looks in all of them.
        // NOT a createRuntime local (t54): apply() has no `teamWorkspaceFile` in
        // scope — read it from the RUNTIME, like every other runtime fact here.
        knownWorkspaces: () => knownTeamWorkspaces(path.join(path.dirname(runtime.stateFile), TEAM_WORKSPACES_FILE)),
        rememberWorkspaces: (dirs) => rememberTeamWorkspaces(path.join(path.dirname(runtime.stateFile), TEAM_WORKSPACES_FILE), dirs),
        authPost: (routePath, body, options) => runtime.hostPost(routePath, body, options),
        bootAt: () => {
          try {
            return Number(runtime.state.bootStartedAt) || null
          } catch {
            return null
          }
        },
        origin: () => {
          const port = Number(runtime.webPort)
          return Number.isFinite(port) && port > 0 ? `http://127.0.0.1:${port}` : ''
        },
      })
      return recoveryBus.service.registerParticipant(participant, via)
    } catch (error) {
      // A REGISTRATION THAT FAILS MUST BE READABLE FROM THE RECORD (t24/t26):
      // the field report was `registered: []` with no way to tell "not
      // registered" from "switched off". The PLACEHOLDER is registered under the
      // same name, so it is called and reports its own failure in `called[]`.
      log.warn('the built-in AgentTeams recovery participant could not be registered:', String(error))
      try {
        return recoveryBus.service.registerParticipant({
          name: 'agent-teams',
          order: 1000,
          always: true,
          recover: async () => ({ mode: 'unregistered', error: String(error), teamsConsidered: 0, resumed: 0 }),
        }, 'placeholder')
      } catch (fallbackError) {
        log.warn('the placeholder participant could not be registered either:', String(fallbackError))
        return null
      }
    }
  }
  // THE FIRST PATH IS THE BOOT ONE; the second is the bus's own prepare hook.
  registerAgentTeamsParticipantRef.current = registerAgentTeamsParticipant
  registerAgentTeamsParticipant('boot')

  /**
   * WHICH CONTINUATION MESSAGE THIS BOOT SENDS (2026-12-13, t25).
   *
   * ONE question, ONE answer, computed lazily and cached for the life of the
   * process: "is AgentTeams here?" The answer decides whether the continuation
   * message tells the model to resume its teams first.
   *
   * IT IS LOGGED THE FIRST TIME IT IS ASKED, with the signal that produced it,
   * so "which version did this boot use?" can be answered from the log instead of
   * from the code.
   *
   * @returns {{ present: boolean, via: string, detail: string }}
   */
  let agentTeamsPresenceCache = null
  const agentTeamsPresence = () => {
    if (agentTeamsPresenceCache !== null) return agentTeamsPresenceCache
    const presence = detectAgentTeams({
      tools: (() => { try { return ctx.tools } catch { return null } })(),
      loader: (() => { try { return readLoaderSnapshot(ctx, config) } catch { return null } })(),
    })
    agentTeamsPresenceCache = presence
    log.info(`continuation message variant: ${presence.present ? 'agent-teams' : 'plain'} (${presence.detail})`)
    return presence
  }
  // THE MODULE-LEVEL READER NEEDS A DOOR (t25): see `continuationVariant`.
  runtime.agentTeamsPresence = agentTeamsPresence
  /**
   * ANNOUNCE THE RECOVERY (2026-12-13, restart cycle, step 5).
   *
   * It happens EXACTLY ONCE per boot, AFTER the recovery phase is over - so
   * the sessions are already back when a participant is called. And it
   * happens even when there was nothing to recover: "the phase is over" is a
   * fact worth saying, and a listener that waits for it must not wait for
   * ever.
   *
   * @param {{ interruptedSessions?: string[], recoveredSessions?: string[] }} outcome
   * @returns {Promise<object>} what the bus did
   */
  const announceRecovery = async (outcome = {}) => {
    const payload = recoveryPayload({
      bootId: runtime.bootId,
      generation: runtime.state.generation,
      at: Date.now(),
      interruptedSessions: outcome.interruptedSessions ?? [],
      recoveredSessions: outcome.recoveredSessions ?? [],
    })
    // R3 (t20): the boot's wake rule is part of "what happened this boot", so it
    // is written next to the recovery lists instead of living only in the state
    // file. `last-recovery.json` is what a reader opens first.
    const wake = isPlainObject(runtime.state.bootWake) ? runtime.state.bootWake : null
    try {
      // EVERY CANDIDATE'S RESULT GOES INTO THE RECORD (t47): the recovery's
      // evidence used to live only on the session entry, and the entry of the
      // requester was rebuilt blank by the next turn - the boot then could not
      // say what it had done with the very session that asked for the restart.
      const processed = Array.isArray(outcome.recovered) && outcome.recovered.length > 0
        ? outcome.recovered
        : (Array.isArray(runtime.recoveryProgress) ? runtime.recoveryProgress : [])
      // WHEN THE ACTION HAPPENED, NOT WHEN IT WAS ANNOUNCED (t53, M10): the result
      // carries its own action time (set when recoverSession returned); when it
      // does not, the recovery ledger's `at` for the SAME action is the moment
      // noteRecovery wrote it; only then the announcement time.
      const ledgerNow = isPlainObject(runtime.state.recoveryLedger) ? runtime.state.recoveryLedger : {}
      const results = processed.map((item) => {
        const sessionId = String((item && item.sessionId) || '')
        const action = item && typeof item.action === 'string' ? item.action : null
        const detail = item && typeof item.detail === 'string' ? item.detail : null
        const itemAt = item && Number.isFinite(item.at) ? item.at : null
        const rec = sessionId !== '' && Object.prototype.hasOwnProperty.call(ledgerNow, sessionId) ? ledgerNow[sessionId] : null
        const ledgerAt = isPlainObject(rec) && rec.action === action && Number.isFinite(rec.at) ? rec.at : null
        return { sessionId, action, detail, at: itemAt ?? ledgerAt ?? Date.now() }
      }).filter((item) => item.sessionId !== '')
      // THE FAILURE ITSELF IS A RESULT (t52, M3): a pass that threw after handling
      // some sessions used to be announced with an EMPTY results list.
      if (typeof outcome.threw === 'string' && outcome.threw !== '') {
        results.push({ sessionId: '(recovery-pass)', action: 'threw', detail: outcome.threw.slice(0, 500), at: Date.now() })
      }
      return await recoveryBus.broadcast(payload, { extra: { ...(wake === null ? {} : { bootWake: wake }), results } })
    } catch (error) {
      log.warn('the recovery could not be announced:', String(error))
      return null
    }
  }

  log.info('activated', {
    stateFile: runtime.stateFile,
    isNewBoot: runtime.isNewBoot,
    phase: runtime.state.phase,
    pid: process.pid,
    desktopApp: runtime.env.isDesktopApp,
    appExePath: runtime.env.appExePath,
    configSchema: Config !== undefined,
    backupOnRestart: config.backupOnRestart,
    backupIncludePlugins: config.backupIncludePlugins,
    backupChoiceSource: choice.source,
    showSleepButton: config.showSleepButton,
    sleepChoiceSource: sleepChoice.source,
    // The FINAL plan: what the sleep feature would really do.
    sleepHost: sleep.invocation().kind,
    sleepSource: sleep.invocation().source,
    sleepSupported: sleep.invocation().supported,
  })
  if (Config === undefined) {
    log.warn('Config schema is unavailable in this build (schemastery could not be loaded); configuration still works through cordis.patch.yml and the built-in defaults')
  }

  if (!config.enabled) {
    log.info('plugin is disabled by config')
    return
  }

  // Record this boot in the checkpoint even when there is nothing to recover.
  persistSafely(runtime)

  // THE WINDOW OF THE DESKTOP CLIENT (2026-12-09).
  //
  // The desktop shell opens its main window at a hard-coded 1280x820 and never
  // writes the size the user chose back. This plugin remembers it — but ONLY
  // in the desktop client: the helper that watches the window is started only
  // when this host was started BY the desktop shell (the shell gives the Host
  // it spawns an IPC channel, and a hosted `dsh web` gets none). So a web
  // instance neither writes the helper nor starts it, and loads exactly as
  // before.
  //
  // The geometry lives in the plugin's own state directory, next to the
  // checkpoint: `desktop-window-state.json`.
  //
  // NOTHING HERE MAY THROW: a machine that cannot watch the window is a
  // normal machine, and the plugin still has to load.
  try {
    runtime.windowState = registerWindowState(ctx, runtime)
  } catch (error) {
    runtime.windowState = { started: false, reason: 'failed', error: String(error) }
    log.warn('the window geometry could not be watched:', String(error))
  }

  // THE BOOT MARKER (task T3). The plugin writes 'starting' and, thirty
  // seconds later, 'ok' — so the next boot can tell whether the previous one
  // finished. A boot that finds 'starting' rolls the profile back
  // automatically (the broken configuration is saved first, so the rollback
  // can be undone).
  // NOTHING HERE MAY THROW: the plugin has to load even when the disk is
  // broken — a crash during the rescue is worse than the crash it rescues.
  try {
    runBootStateWiring({
      stateDir: runtime.stateDir,
      profileDir: runtime.profileDir.dir ?? '',
      isNewBoot: runtime.isNewBoot === true,
      // ID-2/ID-4: the boot marker carries the SAME boot id the checkpoint,
      // verdict, instance record and exit intent use.
      bootId: runtime.bootId,
      bootState: options.bootState,
      log,
    })
  } catch (error) {
    log.warn('the boot could not be recorded:', String(error))
  }

  // THE LAST STAGE OF THE RESTART: this host IS the new one, so the interface
  // says "back — carrying on". Written here (not after the recovery) so a boot
  // that finds nothing to resume still shows the end of the story instead of a
  // spinner left over from the old process.
  if (runtime.isNewBoot) {
    runtime.markRestartStage('back')
  } else {
    // The SAME process is loading the plugin again: a stage left on disk by an
    // earlier attempt ('snapshotting' / 'restarting') describes an action that is
    // not running in this process, so it is reset instead of being inherited
    // (user report, 2026-10-29: a card that never went away).
    runtime.resetStaleStage('plugin reload')
  }

  // THE FIRST-INSTALL BACKUP (user decision, 2026-10-30): a machine that has never
  // restarted has nothing a failed boot could roll back to, so a NEW host
  // process seeds one known-good copy. A reload seeds nothing, and the seed is
  // fire-and-forget: the boot path never waits for a 117 MB copy.
  void seedFirstInstallBackup(runtime, config).catch((error) => {
    log.warn('the first-install backup failed:', String(error))
  })

  // FINISH THE ROLLBACK THE RUNNING PROCESS COULD NOT FINISH (2026-11-07): a
  // plugin whose files were held during the rollback is retried here, once, in a
  // process that no longer holds them. Fire-and-forget: the boot path never waits
  // on a restore.
  void resumeDeferredRestore(runtime, config).catch((error) => {
    log.warn('the deferred plugins of the last rollback could not be retried:', String(error))
  })

  // THE FILES THE OLD BUILDS LEFT BEHIND (2026-11-02). Every build before this
  // one wrote `restart-<n>-watch.ps1` on EVERY platform, and on Linux/WSL the
  // script could never run — it stayed on disk instead. A real WSL machine had
  // seven of them, which is why "leftover files = 0" was failing.
  //
  // The sweep is conservative on purpose (name + content + age, and never on
  // Windows), and it is reported rather than silent: a rescue path that deletes
  // files quietly is a worse bug than a leftover.
  let watcherHygiene = null
  try {
    watcherHygiene = sweepLegacyWatcherScripts(path.dirname(String(runtime.stateFile ?? '')), {
      platform: runtime.env.platform,
    })
  } catch (error) {
    watcherHygiene = {
      skipped: false,
      reason: null,
      removed: [],
      kept: [],
      scanned: 0,
      error: error && error.message ? String(error.message) : String(error),
    }
  }
  runtime.watcherHygiene = watcherHygiene
  // THE HELPER FILES OF EARLIER RESTARTS (2026-11-09). TWO kinds are swept:
  // the window shim of a background restart (`restart-<n>-window.vbs`, which
  // deletes itself but may fail) and the gate helper of EVERY restart
  // (`restart-<n>.cmd` — MEASURED: 351 of them, 373 KB, 10-22 .. 11-09, one per
  // restart and never removed). Both are residue: a helper of an older
  // generation can never run again, because its watcher is gone.
  //
  // The numbers and any failure go into the restart report AND into the state
  // (`runtime.shimHygiene`), because a rescue path that deletes files silently
  // is a worse bug than a leftover.
  let shimHygiene = null
  try {
    shimHygiene = sweepRestartHelpers(path.dirname(String(runtime.stateFile ?? '')))
  } catch (error) {
    shimHygiene = {
      removed: [],
      kept: [],
      scanned: 0,
      removedCmd: [],
      removedVbs: [],
      failed: 0,
      error: error && error.message ? String(error.message) : String(error),
    }
  }
  runtime.shimHygiene = shimHygiene
  const sweptCount = Array.isArray(shimHygiene.removed) ? shimHygiene.removed.length : 0
  if (sweptCount > 0 || shimHygiene.error) {
    try {
      const previous = readRollbackReport(path.dirname(String(runtime.stateFile ?? '')))
      const previousLaunch = previous && typeof previous.launch === 'object' && previous.launch !== null
        ? previous.launch
        : null
      const cmdCount = Array.isArray(shimHygiene.removedCmd) ? shimHygiene.removedCmd.length : 0
      const vbsCount = Array.isArray(shimHygiene.removedVbs) ? shimHygiene.removedVbs.length : 0
      const cleanupText = shimHygiene.error
        ? 'removed ' + sweptCount + ' helper file(s) (' + cmdCount + ' .cmd, ' + vbsCount + ' .vbs), then failed: ' + String(shimHygiene.error)
        : 'removed ' + sweptCount + ' helper file(s) left by earlier restarts (' + cmdCount + ' .cmd, ' + vbsCount + ' .vbs)'
      if (previousLaunch !== null) {
        writeRestartReport({ launch: { ...previousLaunch, shimCleanup: cleanupText } })
      }
      log.warn('the restart helper hygiene of this boot:', {
        swept: sweptCount,
        cmd: cmdCount,
        vbs: vbsCount,
        kept: shimHygiene.kept.length,
        failed: shimHygiene.failed,
        error: shimHygiene.error,
        cleanupText,
      })
    } catch (error) {
      log.warn('could not record the restart helper hygiene:', String(error))
    }
  }
  // THE RESIDUE OF THE WATCHERS THAT NEVER DELETED THEMSELVES (2026-11-24).
  //
  // The rollback watcher used to exit on its SUCCESS path BEFORE its own
  // self-delete, so every successful restart left a `restart-<n>-watch.ps1`
  // behind - MEASURED: 431 of them on the real machine. The watcher is fixed
  // now, so no NEW file is left behind, but the files of the past are still
  // on disk. This ONE-TIME migration removes them.
  //
  // IT RUNS ON A MACHINE THAT HAD THE PLUGIN BEFORE, AND ON NOTHING ELSE.
  // The judgement is made on the RECORD (`lastSeenVersion`) - never on "are
  // there leftover files in the directory", because that would fire on a
  // fresh installation too. A fresh installation never wrote a watcher, so
  // there is nothing of its own to clean there.
  //
  // The whole block is wrapped: a cleanup that breaks the boot is worse than
  // a leftover file, so a failure is only WARNED about.
  try {
    const residueDir = path.dirname(String(runtime.stateFile ?? ''))
    const record = readMigrationRecord(residueDir)
    // THE VERSION OF THE LAST BOOT. A machine that never recorded one is
    // either fresh (nothing to clean) or an upgrade from a build that did
    // not record it yet - and that second one is exactly the machine that
    // carries the residue, so it counts as "older than 1.0.0".
    const prevVersion = typeof record.lastSeenVersion === 'string' && record.lastSeenVersion.trim() !== ''
      ? record.lastSeenVersion.trim()
      : (runtime.checkpointExisted === true ? UNKNOWN_PREVIOUS_VERSION : null)
    const migration = migrateWatchResidue(residueDir, {
      prevVersion,
      currentVersion: pluginVersion(),
      migrations: record.migrations,
    })
    if (migration.ran) {
      log.info('the watcher residue of the earlier builds was removed: ' + migration.removed + ' file(s)')
    }
    // The marker is written only when the migration really ran: a failed one
    // is tried again at the next boot.
    const migrations = { ...record.migrations }
    if (migration.ran && !migration.error) migrations[WATCH_RESIDUE_MIGRATION_ID] = true
    const written = writeMigrationRecord(residueDir, {
      lastSeenVersion: pluginVersion(),
      migrations,
    })
    if (!written.ok) {
      log.warn('the migration record could not be written:', String(written.error))
    }
  } catch (error) {
    log.warn('the watcher residue cleanup could not run:', String(error))
  }
  // THE BACKUP DIRECTORIES THAT NEVER FINISHED (2026-11-02). The existing
  // sweeper only ran from the first-install path (new boot + snapshots on), so
  // an ordinary restart cleaned nothing and a directory left by a backup that
  // died mid-write stayed forever — a real machine had three directories while
  // the page said two copies. This one runs on EVERY boot.
  let backupHygiene = null
  try {
    // THE LEFTOVERS BELONG TO THE CARD (2026-11-06). The boot sweep must NOT
    // delete them before the user was asked: on the real machine it did
    // exactly that (105 leftovers, 23 GB, gone before the card was ever
    // drawn), and the question became unaskable. Only after the user said
    // "清理掉" may the plugin touch them by itself.
    backupHygiene = sweepIncompleteBackups(backupsDirFor(resolveStateDir(config)), {
      skipShells: shellBackupsMayBeSwept(resolveStateDir(config)) !== true,
    })
  } catch (error) {
    backupHygiene = {
      skipped: false,
      reason: null,
      removed: [],
      kept: [],
      scanned: 0,
      bytes: 0,
      error: error && error.message ? String(error.message) : String(error),
    }
  }
  runtime.backupHygiene = backupHygiene
  // THE LEFTOVERS OF AN OLDER BUILD, COUNTED (2026-11-06).
  //
  // The boot sweep above leaves them alone now (the user has not answered
  // yet), so this count IS what the card will offer to clean. The scan is
  // read-only and CHEAP: the count is one readdir of the root, the size would
  // be a walk over 23 GB — and the card measures the size itself, once, when
  // it is drawn.
  let shellBackups = { count: 0, bytes: null, names: [], truncated: false }
  try {
    shellBackups = scanShellBackups(backupsDirFor(resolveStateDir(config)), { measure: false })
  } catch (error) {
    shellBackups = {
      count: 0,
      bytes: null,
      names: [],
      truncated: false,
      error: error && error.message ? String(error.message) : String(error),
    }
  }
  runtime.shellBackupsScan = shellBackups
  if (shellBackups.count > 0 && shellBackupsHandled(resolveStateDir(config)) !== true) {
    log.warn('there are backup directories left over from an older build', {
      count: shellBackups.count,
    })
  }
  if (Array.isArray(backupHygiene.removed) && backupHygiene.removed.length > 0) {
    log.warn('removed backup directories that never finished', {
      count: backupHygiene.removed.length,
      bytes: backupHygiene.bytes,
      names: backupHygiene.removed,
    })
  }
  if (Array.isArray(watcherHygiene.removed) && watcherHygiene.removed.length > 0) {
    log.warn('removed rollback watcher scripts this platform cannot run', {
      count: watcherHygiene.removed.length,
      names: watcherHygiene.removed,
    })
  } else if (watcherHygiene.error !== null) {
    log.warn('could not sweep the old rollback watcher scripts:', watcherHygiene.error)
  }

  trackAgents(ctx, runtime, config)

  // The boot recovery pass is the plugin's primary boot duty, so it is scheduled
  // BEFORE the auxiliary timers (the health-route registration retry below): a
  // fallback registered later must never shadow or postpone the recovery pass.
  //
  // The recorded shutdown intent is restored AFTER the recovery: a shutdown
  // that was asked for before the restart must wait for the work that resumes
  // with it — the machine goes off after everything is done, not before.
  const restoreSleepIntent = () => {
    const intent = sleep.intent()
    if (!intent || intent.armed !== true) return
    // A shutdown intent is valid ONLY in the system boot it was armed in
    // (C-SLEEP-2 §4). The check is fail-closed: no identity, a legacy record,
    // an unknown version, a missing/foreign host session ⇒ never arm again.
    const currentSession = typeof sleep.hostSession === 'function' ? sleep.hostSession() : null
    let decision
    try {
      decision = isRestorableSleepIntent(intent, currentSession)
    } catch {
      decision = { restorable: false, reason: 'bad-value' }
    }
    if (decision && decision.restorable === true) {
      log.info('the shutdown intent survived the restart within the same system boot; the machine goes off after the work is done', {
        armedAt: intent.armedAt,
        reason: decision.reason,
      })
      sleep.restore()
      return
    }
    // NOT RESTORABLE: never arm. Forget the record (best-effort ordinary
    // persist), say why in the log, and leave an honest stale trace — never a
    // completed/cleared one, because no shutdown happened.
    const cause = decision && typeof decision.reason === 'string' ? decision.reason : 'bad-value'
    log.warn('the recorded shutdown intent was not restored:', cause)
    try {
      clearSleep(runtime.state)
      runtime.persist()
    } catch (error) {
      log.warn('could not clear the stale shutdown intent:', String(error))
    }
    try {
      const written = writeSleepTraceRecord(runtime.stateDir, {
        at: Date.now(),
        phase: 'stale',
        reason: staleSleepTraceReason(cause),
        cause,
        armedAt: Number.isFinite(intent.armedAt) ? intent.armedAt : null,
        countdownSeconds: Number.isFinite(intent.countdownSeconds) ? intent.countdownSeconds : null,
        hostSession: typeof intent.hostSession === 'string' ? intent.hostSession : null,
      }, { log })
      if (!written.ok) log.warn('could not write the sleep trace:', written.error)
    } catch (error) {
      log.warn('could not write the sleep trace:', String(error))
    }
  }
  if (runtime.isNewBoot && config.resumeOnBoot) {    runtime.recoverTimer = timer.timeout(() => {
      recoverAfterRestart(ctx, runtime, config)
        .then(async (outcome) => {
          runtime.recovery = { ran: true, ok: true, detail: 'the boot recovery finished' }
          runtime.recoveryInFlight = false
          // THE SHUTDOWN INTENT IS RESTORED FIRST, exactly where it was
          // before the announcement existed: the machine goes off after
          // everything is done, and the timing of that must not depend on
          // how long the participants take.
          restoreSleepIntent()
          // THE ANNOUNCEMENT (2026-12-13, restart cycle, step 5): AFTER the
          // recovery, so the sessions are already back when a participant is
          // called. A participant that throws never changes this verdict -
          // the bus catches it and records it.
          await announceRecovery(outcome)
        })
        .catch(async (error) => {
          log.warn('boot recovery failed:', String(error))
          runtime.recovery = { ran: true, ok: false, detail: 'the boot recovery failed: ' + String(error) }
          runtime.recoveryInFlight = false
          // THE REQUEST IS NOT LOST WHEN THE PASS THROWS (t59, A) — AND AN
          // ALREADY-ISSUED REQUEST IS NOT SENT AGAIN (issue #12): the fallback
          // now goes through the SAME boot decision as the normal path. A fresh
          // never-executed request is still kept; an issued/already-executed one
          // is dropped with its record, and polling is never started for it.
          try {
            if (runtime.state && runtime.state.restart) settlePendingRestartOnBoot(runtime)
          } catch (settleError) {
            log.warn('the inherited restart request could not be settled after the recovery failure:', String(settleError))
          }
          restoreSleepIntent()
          // THE ANNOUNCEMENT HAPPENS EVEN WHEN THE RECOVERY FAILED (2026-12-13,
          // review F5): the contract says the recovery phase is announced
          // EXACTLY once per start - and a listener that waits for it must not
          // wait for ever because the recovery threw. The phase is over either
          // way; the payload says what came back (nothing, this time) and the
          // failure itself is in `runtime.recovery`.
          await announceRecovery({ interruptedSessions: [], recoveredSessions: [], threw: String(error) })
        })
        // THE VERDICT OF THE RESTART. The instance that replaced the old one
        // checks itself (listener / routes / plugin / recovery) and writes the
        // result into the durable restart record. Without this the four
        // checks would live nowhere and a failed restart would look like a
        // successful one.
        .then(() => verifyRestartBoot(runtime))
        .catch((error) => {
          log.warn('the boot verification failed:', String(error))
        })
    }, Math.max(0, config.recoveryDelayMs))
  } else {
    // No recovery pass: the intent is restored right away (a hot reload must
    // not lose it either).
    runtime.recovery = {
      ran: false,
      ok: true,
      detail: runtime.isNewBoot
        ? 'the boot recovery is switched off'
        : 'this is not a new boot',
    }
    // THE HOST REALLY STARTED, AND THE RECOVERY WAS SWITCHED OFF (2026-12-13,
    // step 5): the recovery phase is over - there was simply nothing to
    // recover - and the announcement is still made. A listener that waits for
    // it must not wait for ever.
    //
    // A HOT RELOAD (this is not a new boot) DOES NOT ANNOUNCE: the host did
    // not start, nothing was interrupted, and a second announcement would only
    // make a listener restore twice.
    if (runtime.isNewBoot) {
      void announceRecovery({ interruptedSessions: [], recoveredSessions: [] })
    }
    restoreSleepIntent()
  }

  registerTools(ctx, runtime, config)
  registerManualRestartGuard(ctx, runtime, config)
  // THE AWAY GATE: while the graceful shutdown is armed the user is away, so a
  // question card would wait for a human who is not there.
  registerAskGate(ctx, runtime, config, sleep)
  // THE SAME GATE ON THE QUESTION WATERFALL: the tool-name gate above only
  // sees three tool names, so a card asked for by anything else (a plugin
  // asking the host directly) is held back here.
  registerAskRequestGate(ctx, runtime, config, sleep)
  registerHealthRoute(ctx, runtime, config, sleep, timer)

  // A QUEUED RESTART MUST SURVIVE A PLUGIN RELOAD (2026-12-08). The poller of
  // the previous instance dies with it; this instance has to take the queue
  // over, or the request waits for ever with nothing evaluating the idle gate.
  // The boot recovery only covers a NEW PROCESS, and a reload is a new plugin
  // instance in the same process - see `rearmPendingRestart`.
  try {
    const rearm = runtime.rearmPendingRestart()
    if (rearm.armed) {
      log.info('the restart polling was re-armed by the plugin instance that just loaded:', rearm.why)
    }
  } catch (error) {
    log.warn('could not re-arm the restart polling at activation:', String(error))
  }

  // THE REPORTED KIND OF PLUGIN FAILURE — LOOK ONLY (user decision, 2026-11-01).
  //
  // The pass runs here on purpose: AFTER everything above is in place and BEFORE
  // the ready marker below, so the popup can show what the previous boot found.
  //
  // IT LOOKS AT THE PREVIOUS BOOT'S LOG AND WRITES THE REPORT. THAT IS ALL.
  //
  //   - it does NOT restore anything (`applyPluginRecovery` is never called from
  //     here): DSH already drops a broken entry and boots normally — measured at
  //     22 s on the desktop and 2.0–2.6 s on hosted `dsh web`, with the profile's
  //     `package.json` byte-identical and no repeated restarts under
  //     `supervise-web.sh`. An automatic restore only added a second writer into
  //     the profile at boot;
  //   - it does NOT ask for a restart (`requestRestart` is never called from
  //     here): "关就是关" — a boot never starts another boot.
  //
  // The USER decides: the popup names the plugin and its error and offers
  // "put THIS one plugin back from the last backup", which goes through
  // POST <healthPath>/plugin-restore — the only remaining writer.
  //
  // IT NEVER TOUCHES THE PROCESS-LEVEL FAILURE: a host that does not come up is
  // the snapshot + the watchdog. This is the "up, but one entry silently did
  // not activate" case only.
  if (runtime.isNewBoot) {
    try {
      // THE SOURCE: THE STARTUP LOG.
      //
      // This is the pass that always worked where the host writes a verdict (a
      // hosted `dsh web` instance does). The two in-process routes that were
      // tried on top of it — the live cordis registry and
      // `ctx.get('tools').execute('plugin_manager', …)` — are GONE (user
      // decision, 2026-11-01): the registry reports its own internals rather than
      // activation state, and the tool call is refused during boot because it
      // wants a whole execution context the plugin cannot obtain. Neither was
      // ever able to name a plugin that had not activated, so neither is missed.
      {
        const detection = detectPluginRecovery({
          stateDir: runtime.stateDir,
          backupsDir: runtime.profileDir.dir ? backupsDirFor(runtime.stateDir) : '',
          logsDir: resolveStartupLogsDir(),
          // The moment this process started: only a log written BEFORE it
          // describes a boot that finished.
          bootAt: Date.now() - Math.round((typeof process.uptime === 'function' ? process.uptime() : 0) * 1000),
          now: Date.now(),
        })
        runtime.pluginRecovery = detection
        if (detection && detection.ran === true && detection.found === true) {
          log.warn('the previous boot reported a plugin failure (nothing was changed: the popup offers a restore)', {
            log: detection.log,
            plugins: detection.failures.map((failure) => failure.plugin).filter((name) => typeof name === 'string'),
            backupKind: detection.backupKind,
            restoredAt: detection.restoredAt,
          })
        }
      }
    } catch (error) {
      // NEVER SILENT: a pass that could not run must be visible, not pretend
      // that the machine is healthy.
      runtime.pluginRecovery = {
        ran: false,
        ok: false,
        reason: 'the plugin-failure detection failed: ' + String(error && error.message ? error.message : error),
      }
      log.warn('the plugin-failure detection failed:', String(error))
    }
  }

  ctx.effect(() => () => {
    runtime.markDisposed()
    runtime.stopPolling()
    // The countdown timer belongs to the plugin: it must not survive it.
    sleep.controller.dispose()
    persistSafely(runtime)
  }, 'dsh-autorestart lifecycle')

  // The runtime is handed back so a test can look at — and drive — the very
  // object the routes use (the cancel route is decided by ITS stage). Nothing in
  // the plugin system reads this value.
  return runtime
}

export {
  readInstallChoice,
  writeInstallChoice,
}

export {
  DEFAULTS,
  normalizeConfig,
  resolveStateFile,
  resolveStateDir,
  resolveChoicePath,
  resolveSleepPath,
  resolveAnnouncementsPath,
  featureAnnouncements,
  pluginVersion,
  PLUGIN_VERSION_FALLBACK,
  SLEEP_FEATURE_VERSION,
  SUPERVISOR_FEATURE_VERSION,
  GATE_FEATURE_VERSION,
  schemasteryCandidates,
}

/**
 * THE PROFILE DIRECTORY, WITHOUT THE MANIFEST (2026-11-03, t65).
 *
 * The directory is a fact of the runtime, and a test may point it at a
 * profile of its own; production never does.
 *
 * @param {{ profileDir?: string }} options
 * @returns {{ dir: string|null, source: string }}
 */
const runtimeProfileDirFor = (options) => (options && typeof options.profileDir === 'string' && options.profileDir !== ''
  ? { dir: options.profileDir, source: 'override' }
  : resolveProfileDirDetailed())

/**
 * THE PROFILE DIRECTORY FACT AND THE THREE WAYS TO IT (2026-11-03, t72/t73).
 *
 * 1. THE RUNNING HOST - it knows the directory it booted with.
 * 2. THE PERSISTED RECORD - what the last good boot wrote down.
 * 3. THE SNAPSHOT - what the copy recorded.
 *
 * The first one that works wins. When NONE of them works, the three reasons
 * are returned SEPARATELY, so the report can say what each way failed with -
 * not the same sentence three times.
 *
 * @param {{
 *   runtime?: { dir?: string, source?: string }|null,
 *   persisted?: { dir?: string, at?: number, source?: string }|null,
 *   snapshot?: string|null,
 *   exists?: (dir: string) => boolean,
 * }} options
 * @returns {{ dir: string|null, source: string, reasons: string[] }}
 */
function pickProfileDirForArm({ runtime = null, persisted = null, snapshot = null, exists = null } = {}) {
  const reasons = [];
  const existsFn = typeof exists === 'function' ? exists : () => true;
  const dirOf = (value) => {
    if (typeof value === 'string') return value.trim();
    if (value && typeof value === 'object' && typeof value.dir === 'string') return value.dir.trim();
    return '';
  };

  // 1) THE RUNNING HOST.
  const runtimeDir = dirOf(runtime);
  if (runtimeDir !== '') {
    return { dir: runtimeDir, source: 'the running host', reasons: [] };
  }
  const runtimeSource = runtime && typeof runtime.source === 'string' && runtime.source.trim() !== ''
    ? runtime.source.trim()
    : 'unknown';
  reasons.push('the running host does not know the profile directory (' + runtimeSource + ')');

  // 2) THE PERSISTED RECORD. A record that points at a directory that is gone
  // is NOT silently ignored and NOT silently accepted: it is said out loud.
  const persistedDir = dirOf(persisted);
  if (persistedDir === '') {
    reasons.push('there is no persisted profile directory in the checkpoint');
  } else if (!existsFn(persistedDir)) {
    reasons.push('the persisted record points at ' + persistedDir + ', but that directory does not exist');
  } else {
    return { dir: persistedDir, source: 'the persisted record', reasons: [] };
  }

  // 3) THE SNAPSHOT.
  const snapshotDir = dirOf(snapshot);
  if (snapshotDir === '') {
    reasons.push('the snapshot does not record a profile directory');
  } else {
    return { dir: snapshotDir, source: 'the snapshot', reasons: [] };
  }

  return { dir: null, source: 'unknown', reasons };
}

/**
 * THE DSH HOME: where the profiles and the state live.
 *
 * The plugin resolves it the same way (`DSH_HOME`, otherwise `~/.dsh`).
 *
 * @param {{env?: object, home?: string}} [options]
 * @returns {string}
 */
function dshHomeDir({ env = process.env, home = os.homedir() } = {}) {
  const explicit = typeof env.DSH_HOME === 'string' ? env.DSH_HOME.trim() : '';
  if (explicit !== '') return normalizePath(explicit);
  return normalizePath(path.join(home, '.dsh'));
}

/**
 * A full path without a trailing separator.
 *
 * @param {string} target
 * @returns {string}
 */
function normalizePath(target) {
  const raw = typeof target === 'string' ? target.trim() : '';
  if (raw === '') return '';
  let resolved = path.resolve(raw);
  // "C:\" keeps its separator (it is the root), anything longer loses it.
  if (resolved.length > 3) resolved = resolved.replace(/[\\/]+$/, '');
  return resolved;
}

// THE PROFILE DIRECTORY FACT (the checkpoint keeps it).
import { readProfileDirFact, writeProfileDirFact } from './lib/checkpoint.js';
