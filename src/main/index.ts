import { initClientActions } from './services/clients/client-action-ipc.ts'
import './disable-brotli-decoding.ts' // MUST be first — see the module
import { stopAllForegroundShellProcesses } from './services/exec/foreground-shell-process.ts'
import { isPidAlive } from './services/exec/subprocess-kill.ts'
import {
  continuesTurnsAfterQuit,
  everyTurnHandsOff,
  handOffTurns,
  turnWorkerPath,
  type HandOffTarget,
} from './services/turn-worker/turn-worker-launch.ts'
import {
  ForeignTurnFollower,
  defaultForeignTurnDependencies,
} from './services/turn-worker/foreign-turns.ts'
import {
  connectOrStartTurnHost,
  createTurnHostLink,
  startTurnHost,
  turnHostPath,
  settleSshTurnsSetting,
  turnsRunInHost,
  type TurnHostLaunchDependencies,
} from './services/turn-host/turn-host-launch.ts'
import { hostLockPath } from './services/turn-host/host-lock.ts'
import {
  SCHEDULES_RUN_WHILE_CLOSED_SETTING,
  schedulesCanRunWhileClosed,
  schedulesRunAfterQuit,
} from './services/turn-host/host-schedules.ts'
import {
  MOBILE_CONNECTED_WHILE_CLOSED_SETTING,
  mobileCanStayConnectedWhileClosed,
  mobileServedAfterQuit,
} from './services/turn-host/host-mobile.ts'
import { AUTOMATIONS_PLUGIN_ID } from '@copse/agent/plugins/automations-plugin.ts'
import type { TurnHostLink } from './services/turn-host/turn-host-link.ts'
import { keptStoreWritesPath } from './services/turn-host/pending-store-writes.ts'
import { existsSync } from 'node:fs'
import { setTestScenarioForwarder } from './services/turn-host/turn-host-test-scenarios.ts'
import type { TurnWorkerConnection } from './services/turn-worker/turn-worker-socket.ts'
import { initMobileChat } from './services/mobile/mobile-chat.ts'
import {
  extendMobilePromptHistory,
  mobilePromptGrants,
} from './services/mobile/mobile-prompt-grants.ts'
import { initRemoteInterface } from './services/mobile/remote-interface.ts'
import { appRuntimeReady } from './app-init.ts' // MUST be first — sets app name/userData before electron-store builds
import {
  syncPluginClientApi,
  setPluginClientThreadOpener,
  stopPluginClientApi,
} from './services/plugins/plugin-client-service.ts'
import {
  canDispatchSubthread,
  holdsSubthreadAuthorityNow,
  initThreadPrompts,
  sendThreadPrompt,
} from './services/thread-prompts.ts'
import { SubthreadPromptHeldError } from '@shared/thread-prompt.ts'
import { steerNativeParent } from './services/native-steering.ts'
import { recordForeignNestedActivation } from './services/project-instructions.ts'
import { startStorageMaintenance } from './services/storage-maintenance.ts'
import { abortScratchFetchesForQuit } from './services/default-branch-fetch.ts'
import { removeOrphanedPlanWindowHistory } from './services/storage/plan-window-history-cleanup.ts'
import { startDefaultBranchRefresh } from './services/default-branch-refresh.ts'
import { startMachineService, stopMachineService } from './services/machines/machine-service.ts'
import {
  armPerfTrace,
  flushPerfTrace,
  perfDumpCounters,
  perfMark,
} from './services/diagnostics/perf-trace.ts'
import {
  installIpcPerfTracing,
  installRendererPerfChannel,
} from './services/diagnostics/perf-ipc.ts'

// DEBUG BRANCH (`COPSE_PERF=1` only, inert otherwise). Armed here, above every
// other import's side effects, for two reasons: it fixes the trace origin at the
// earliest moment main can observe, and it publishes `COPSE_PERF_ORIGIN` into
// the environment before any renderer process is forked, which is what lets
// renderer timestamps share an axis with main's.
armPerfTrace()
installIpcPerfTracing()

import { app, BrowserWindow, ipcMain, nativeImage, Notification, safeStorage } from 'electron'
import { ThreadDeepLinks } from './services/thread-deep-links.ts'
import { findThreadOwners } from './services/thread-store.ts'
import { z } from 'zod'
import { safeJsonParse, decodeWithSchema } from '@shared/safe-json.ts'
import { withAutomationBudget } from './services/automations/automation-budget.ts'
import { getElectronAppVersion } from './services/electron-app-runtime.ts'
import { setExplainerPreviewCapture } from './services/explainer-preview.ts'
import { captureExplainerFrames } from './windows/explainer-preview.ts'
import { attachWebContentsLockdown } from './windows/web-contents-lockdown.ts'
import {
  attachBrowserGuestWindowOpen,
  authorizeBrowserPartitionPreview,
  browserPartitionHasPreview,
  getAgentBrowserSession,
  getBrowserSessionForPartition,
  isBrowserWebContents,
} from './windows/browser-web-contents.ts'
import {
  attachBrowserGuestContextMenu,
  attachBrowserGuestShareShortcut,
} from './windows/browser-context-menu.ts'
import { applyAppIcon } from './app-icon.ts'
import {
  detachWindow,
  isWindowDetached,
  reattachWindow,
  shouldDetachOnClose,
  shouldQuitDetachedApp,
} from './windows/window-detach.ts'
import { isWorktreeDeferralPending } from '@shared/git/worktree-policy.ts'
import type {
  LLMMessage,
  ProtectedPromptContextEntry,
  StreamChunk,
  Thread,
  TranscriptStamp,
} from '@shared/types'
import { THEME_BACKGROUND } from '@shared/theme.ts'
import type { StoredThreadPlan } from '@copse/thread-store/plan-schema.ts'
import {
  assertPrimaryMainWindow,
  beginMainWindowQuit,
  createMainWindow,
  getFocusedMainWindow,
  isMainWindowQuitting,
  loadMainWindowRenderer,
  showsNativeMainWindows,
  getMainWindow,
  getMainWindowForWebContents,
  getMainWindowNavigation,
  getRestorableMainWindowRecords,
} from './windows/create-main-window.ts'
import { installLargeIpcCallChannel, largeIpcCalls } from './windows/renderer-large-ipc.ts'
import { readBootTheme } from './windows/boot-theme.ts'
import { setShellOutputSink } from './services/exec/shell-output-context.ts'
import { setSecretCipher } from './services/storage/secret-cipher.ts'
import { createKeyringCipher, createMigratingCipher } from './services/storage/keyring-cipher.ts'
import { createOsKeyringStore } from './services/storage/os-keyring.ts'
import { buildAppMenu } from './windows/app-menu.ts'
import {
  getMobileCompanionState,
  resumeMobileCompanion,
  stopMobileCompanion,
} from './services/mobile/mobile-companion-service.ts'
import { initAutoUpdate, quitInstallsUpdate } from './services/auto-update.ts'
import { initUpdatePrompt } from './services/update-prompt.ts'
import {
  approveClose,
  closeWentUnanswered,
  deferQuitForCloseConfirmation,
  guardWindowClose,
  setCloseConfirmContainerRuns,
  setQuitHandOffCheck,
  setQuitStopsNothingCheck,
  setCloseConfirmStoppingThreads,
  initCloseConfirm,
} from './services/close-confirm.ts'
import { beforeQuitStep, QUIT_CLEANUP_DEADLINE_MS } from './services/quit-cleanup.ts'
import {
  CLIENT_ONLY_THREAD_PROMPT_REFUSAL,
  clientOnlyMode,
  clientOnlyRunRefusal,
} from './client-only.ts'
import { TurnRefusedInWindow } from '@shared/turn-refused-in-window.ts'
import { AgentTurnBusyError } from '@shared/agent-turn-busy.ts'
import type { ThreadPromptResult } from '@shared/thread-prompt.ts'
import { setForeignProcessRoots } from './services/process-manager-owned.ts'
import { checkToolAvailability } from './services/tool-availability.ts'
import {
  createRegistry,
  registerSkillTools,
  syncCiInvestigatorTools,
  syncGhTools,
} from './services/registry-bootstrap.ts'
import { getPluginService } from './services/plugins/plugin-service.ts'
import {
  loadMcpServers,
  shutdownMcpServers,
  getMcpServerStatuses,
} from './services/mcp/mcp-registry.ts'
import { loadCustomTools } from './services/mcp/custom-tools-registry.ts'
import { disposeAllAcpSessions, hasActiveAcpTurn } from './services/acp/acp-session-pool.ts'
import { initApproval, requestApproval } from './services/approval.ts'
import { confirmNativeApproval } from './services/native-approval-confirmation.ts'
import {
  chooseNativeShellApproval,
  desktopShellChooserAvailable,
} from './windows/desktop-shell-approval.ts'
import {
  confirmProtectedAction,
  supportsProtectedActionConfirmation,
} from './windows/protected-confirmation-overlay.ts'
import {
  confirmNativeAction,
  usesNativeConfirmationTestStub,
} from './services/native-human-confirmation.ts'
import {
  setSimulatorDesktopPanelPresenter,
  SIMULATOR_DESKTOP_SHOW_CHANNEL,
} from './services/simulator-desktop/simulator-desktop-panel.ts'
import { initAskUser } from './services/ask-user.ts'
import {
  createElectronUserAlertSender,
  setDetachedWindowReviver,
} from './services/user-alerts-electron.ts'
import { setTerminalCommandLauncher } from './services/exec/terminal-launch.ts'
import { initSshPrompt } from './services/ssh-workspace/ssh-prompt.ts'
import { canStoreSshCredentials } from './services/ssh-workspace/ssh-credential-store.ts'
import { initSshAskpassServer } from './services/ssh-workspace/askpass.ts'
import { onPersistentStoreWrite } from '@copse/store-kit/persistent-store.ts'
import { initSshWorkspaceIpc } from './services/ssh-workspace/ssh-workspace-ipc.ts'
import { initCopseMachinesIpc, noticeCopseMachinesOnQuit } from './ipc/copse-machines-handlers.ts'
import {
  restoreOrphanedParks,
  sshThreadHandOffDependencies,
  unparkPlacement,
} from './services/ssh-worker/thread-hand-off-host.ts'
import {
  bringThreadsBackFrom,
  onThreadHandsChanged,
  threadHandOffRunner,
} from './services/ssh-worker/thread-hand-off.ts'
import { admitLeasedProviders, copseMachinesFor } from './services/copse-machines/machines.ts'
import { findConfiguredSshHost } from './services/ssh-workspace/hosts.ts'
import { clearSshWorkspaceFsCache } from './services/workspace-fs/ssh-workspace-fs.ts'
import { initDiffQueue } from './services/diff-queue.ts'
import { senderProjectId } from './ipc/sender-project-root.ts'
import {
  diffAcceptancePrompt,
  hasPendingDiffAcceptance,
  setDiffAcceptanceHandler,
} from './services/diff-acceptance-wake.ts'
import { initFsWatcher, closeAllWatchers } from './ipc/fs-watcher.ts'
import { setRemoteWatcherInstallApprover } from './services/ssh-workspace/remote-watcher-install-approval.ts'
import { storageGet } from './services/storage/storage.ts'
import { setSshWorkerInstallApprover } from './services/ssh-worker/ssh-worker-install-approval.ts'
import { SSH_THREAD_BUSY } from './services/ssh-worker/ssh-worker-seed.ts'
import { turnNeeds } from './services/turn-host/turn-needs.ts'
import type { ReviewedTurn } from './services/turn-host/reviewed-turn.ts'
import { SshThreadRefused } from '@shared/ssh-thread-refused.ts'
import {
  awaitSshHostTurnsAtLaunch,
  createSshTurnHosts,
  observeSshHostKeyLeases,
  observeSshHostLetGo,
  type HostContinuationGrant,
  type SshTurnHosts,
} from './services/ssh-worker/ssh-turn-hosts.ts'
import {
  forgetThreadPlacement,
  onThreadHandOffNotice,
  recordThreadHandOffNotice,
  setPlacedThreadsRelease,
  threadPlacementOf,
  sshTurnPlaceOf,
} from './services/ssh-worker/thread-placements.ts'
import { onMachineHistoryStripped } from './services/ssh-worker/machine-history.ts'
import { stopWorkspaceIndexWatcher } from './services/search/workspace-index-watcher.ts'
import {
  reapOversizedGortexDaemon,
  reclaimBloatedGortexStore,
  repairCorruptGortexConfig,
  stopGortexDaemon,
} from './services/search/semantic-index.ts'
import { stopLocalClassifierServers } from './services/classifiers/local-classifiers.ts'
import { initTerminal } from './ipc/terminal.ts'
import { initVnc } from './ipc/vnc.ts'
import { initSimulatorDesktop } from './ipc/simulator-desktop.ts'
import { disposeDesktopControlService } from './services/desktop-control/desktop-control-service.ts'
import { initAppRun } from './ipc/app-run.ts'
import { registerAllHandlers } from './ipc/register-handlers.ts'
import { initSkillsRegistry } from './services/skills/skills-registry.ts'
import { initAgentsRegistry } from './services/agents/agents-registry.ts'
import { parseAgentRunPayload } from '@copse/agent/parse-agent-run-payload.ts'
import type { AgentHost } from '@copse/agent/agent-host.ts'
import {
  abortAgent,
  stopAllAgentRuns,
  listRunningThreadIds,
  retryPostTurnReview,
  runReviewForThread,
  suggestThreadTitle,
  suggestTerminalTitle,
  suggestCommandSummary,
  suggestToolTurnSummary,
  testLmStudio,
  listLmStudioModels,
  listLmStudioModelInfo,
  invalidateLmStudioModelsCache,
} from './services/agent-service.ts'
import type { RetryOptions } from './services/agent-service.ts'
import { dismissReviewFinding, restoreReviewFinding } from './services/review/review-dismissals.ts'
import {
  listFreeOpenRouterModels,
  invalidateOpenRouterModelsCache,
} from './services/providers/openrouter-models.ts'
import { invalidateCursorCloudModelsCache } from './services/remote/cursor-cloud-models.ts'
import {
  detectLmStudio,
  downloadLmStudioModel,
  getLmStudioDownloadStatus,
} from './services/providers/lm-studio-setup.ts'
import { estimateContextBreakdown } from './services/context-estimate.ts'
import { protectedReviewHistory } from './services/history-recovery.ts'
import { suggestThreadFollowUps } from './services/follow-up-service.ts'
import { suggestPrBody } from './services/pr-body-service.ts'
import { suggestNextStep } from './services/next-step-service.ts'
import {
  acceptExactReviewedUserMessage,
  acceptAuthorizedReviewedUserMessage,
  acceptReviewedUserMessage,
  appendMessage,
  placeMessageAfter,
  closeThreadStoreIndexes,
  getProjectThread,
  getThreadMeta,
  getLatestThreadPlan,
  loadAgentHistory,
  saveAgentHistory,
  updateMeta,
} from './services/thread-store.ts'
import { TurnTranscriptWriter } from './services/turn-transcript-writer.ts'
import { getContainerRunService } from './services/container-runtime/container-run-service.ts'
import { recordContainerRunTurn } from './services/container-runtime/container-run-history.ts'
import { recordUserReview } from './services/review/review-history.ts'
import {
  AgentDispatcher,
  loadThreadSelection,
  withReviewedSelection,
  type AgentDispatchPayload,
  type AgentDispatchRequest,
  type MachineAgentDispatchRequest,
} from './services/agent-dispatcher.ts'
import type { MachineDispatchResult } from '@shared/types/machine-dispatch.ts'
import { hostMachineDispatch } from './services/turn-host/reviewed-request.ts'
import {
  protectedPromptMessageMatches,
  reviewedTranscriptAttachments,
  protectedPromptSubmissionIsUnchanged,
  protectedPromptStoredContext,
  protectedPromptWasInterrupted,
  ProtectedPromptReviewService,
  unreviewedPromptSubmission,
  withProtectedPromptText,
} from './windows/protected-prompt-review.ts'
import {
  ordinarySendSkipsReview,
  protectedConfirmationsEnabled,
} from './services/protected-confirmations.ts'
import {
  consumeProtectedPromptMessageAppend,
  optimisticReceipt,
  hasProtectedPromptMessageAppend,
} from './services/protected-prompt-receipts.ts'
import { threadPromptDispatchGrants } from './services/thread-prompt-dispatch-grants.ts'
import { setAgentInitiatedTurnAuthority } from './services/acp/agent-initiated-turn.ts'
import { setAcpSessionElsewhere } from './services/acp/acp-session-owner.ts'
import { setHookQueueMessageSender } from './services/hooks/hook-queue-channel.ts'
import { initProjectSandbox, shutdownProjectSandbox } from './project-sandbox/index.ts'
import {
  setBrowserSessionPlatform,
  shutdownBrowserSession,
} from './services/browser/session-manager.ts'
import { shutdownStaticPreviewServers } from './services/browser/static-preview-server.ts'
import { drainWriteQueue } from './services/storage/write-queue.ts'
import {
  assertMainFrameSender,
  IpcValidationError,
  estimateContextPayloadSchema,
  followUpContextSchema,
  retryReviewPayloadSchema,
  reviewDismissalSchema,
  reviewFindingIdSchema,
  lmStudioDetectSchema,
  lmStudioDownloadSchema,
  lmStudioDownloadStatusSchema,
  lmStudioTestSchema,
  machineAgentRunSchema,
  parseIpcArgs,
  protectedHumanTurnDisplaySchema,
  subthreadRunDelegationSchema,
  zGitBranchName,
  zProjectId,
  zThreadId,
  describeImagesSchema,
} from './ipc/ipc-guards.ts'
import { describeImagesForHandoff } from './services/image-description.ts'
import { memberOf } from '@shared/member-of.ts'
import { THREAD_BASE_FALLBACKS } from '@shared/types/worktree.ts'
import {
  recordStartupPhase,
  startEventLoopWatchdog,
  stopEventLoopWatchdog,
} from './services/diagnostics/event-loop-watchdog.ts'
import { installProcessFaultHandlers } from './services/diagnostics/process-faults.ts'
import { installStdioGuard, isLogSinkAlive } from './services/diagnostics/stdio-guard.ts'
import { runWithDeadline } from './services/diagnostics/shutdown-deadline.ts'
import { reportStartupBudget } from './services/diagnostics/startup-budget.ts'
import { destroyAllTerminalSessions } from './services/exec/terminal-service.ts'
import { getSetting, setSetting } from './services/storage/settings.ts'
import { DEVELOPER_MODE_SETTING } from '@shared/developer-mode.ts'
import {
  hasBackgroundProcessRecord,
  hasBackgroundProcessesForThread,
  stopAllBackgroundProcesses,
} from './services/exec/background-process.ts'
import { recoverIsolatedDesktops } from './services/isolated-desktop/desktop-recovery.ts'
import { stopAllIsolatedDesktops } from './services/isolated-desktop/desktop-service.ts'
import {
  setTurnHostCodeCells,
  stopAllCodeCellContainers,
  syncCodeCellPool,
} from './services/code-mode/code-mode-service.ts'
import {
  BACKGROUND_PROCESS_HANDLER,
  cancelAllSupervisedBackgroundProcesses,
  hasBackgroundCompletionWake,
  installBackgroundProcessSupervisor,
  setForeignBackgroundProcessLogsReader,
  setForeignBackgroundProcessStopper,
} from './services/exec/supervised-background-process.ts'
import type { HostTaskCall, HostTaskCallResult } from './services/turn-host/host-task-records.ts'
import { HostTaskRecords, type HostTaskOwner } from './services/turn-host/host-task-records.ts'
import { HostTaskMirror, setHostTaskMirror } from './services/supervisor/host-task-mirror.ts'
import type { SupervisedTaskMeta } from '@shared/supervisor/task-schema.ts'
import {
  backgroundCompletionPrompt,
  setBackgroundCompletionWakeHandler,
} from './services/exec/background-completion-wake.ts'
import { setAcpToolCompletionHandler } from './services/acp/tool-completion.ts'
import { setLateCommandPhaseRecorder } from './services/exec/command-phase.ts'
import { closeVideoDecoder, setVideoDecoderPlatform } from './services/video/video-decoder.ts'
import {
  getThreadExecutionContext,
  inspectThreadCheckoutRoot,
  prepareThreadExecutionContext,
  resolveThreadExecutionContext,
  runWithThreadExecutionContext,
} from './services/thread-execution-context.ts'
import { parkCompletedPullRequestWorktree } from './services/worktree-parking.ts'
import { runWithActiveRunIdentity } from './services/thread-models.ts'
import {
  prepareThreadCheckout,
  previewThreadCheckout,
  renameThreadWorktreeBranchAfterTitle,
} from './services/thread-checkout-transaction.ts'
import { getAutomationService } from './services/automations/automation-service.ts'
import { setAutomationRunCorroborator } from './services/execution-runtime/principal.ts'
import { setExecutionAuditSink } from './services/execution-runtime/audit.ts'
import { recordExecutionObservation } from './services/execution-runtime/audit-recorder.ts'
import { setLocalGitHubBroker } from './project-sandbox/local-runtime.ts'
import { createLocalGitHubBroker } from './services/credential-broker/local-github-broker.ts'
import {
  setWorkspaceIntegrityRestorer,
  setWorkspaceIntegritySink,
} from './project-sandbox/workspace-integrity.ts'
import { sandboxedRestore } from './project-sandbox/sandbox-fs-client.ts'
import { recordWorkspaceIntegrityReport } from './services/security/workspace-integrity-recorder.ts'
import { getBranchCiAutomationService } from './services/automations/branch-ci-automation-service.ts'
import { getTaskSupervisor } from './services/supervisor/task-supervisor.ts'
import { installLongTaskWakeConsumer } from './services/supervisor/long-task-wake.ts'
import {
  continueAfterHostLetGo,
  defaultInterruptedTurnResumeDependencies,
  resumeInterruptedTurns,
} from './services/interrupted-turn-resume.ts'
import { recordRunEnd, startRunRecorder } from './services/last-run.ts'
import { installDarkFactorySensor } from './services/supervisor/dark-factory-sensor.ts'
import { installCiWatchConsumer } from './services/github/ci-watch-service.ts'
import {
  CANVAS_ARTEFACT_CHANNEL,
  CANVAS_ARTEFACT_SHOW_CHANNEL,
  setCanvasArtefactMirror,
  canvasArtefactSaveTarget,
  setCanvasArtefactSink,
} from './services/canvas-dispatch.ts'
import { mirrorArtefactToAgent } from './services/canvas-agent-mirror.ts'
import { rememberCanvasArtefact } from './services/canvas-store.ts'
import { getProjectRoot } from './services/workspace.ts'
import { getBrowserSession } from './services/browser/session-manager.ts'
import { setContextEstimateRefreshSink } from './services/context-estimate-notify.ts'
import { setWorkspaceChangeSink } from './services/search/workspace-change-notify.ts'
import { setPreviewStaleSink } from './services/browser/static-preview-server.ts'
import { broadcastToAppWindows } from './windows/app-window-broadcast.ts'

class ProtectedPromptAdmissionCancelledError extends Error {}

// Settings encrypts API keys through whichever cipher is installed rather than
// importing `safeStorage` itself, which is what keeps `createRegistry()` and
// everything under it loadable without Electron (#1313). Installed at module
// scope, before anything can read a key: this only stores the reference, and
// `safeStorage` is not called until a key is actually read or written.
//
// The installed cipher writes with the shell-neutral keyring cipher (a data key
// in the OS keyring + AES-GCM, no Chromium involved) and still reads
// `safeStorage` blobs, rewriting each one on first read. After a few releases
// every active profile holds only keyring-cipher blobs, and a Copse shell that
// is not Electron can open them without ever touching `safeStorage`.
setSecretCipher(
  createMigratingCipher(createKeyringCipher(createOsKeyringStore()), {
    isEncryptionAvailable: () => safeStorage.isEncryptionAvailable(),
    encryptString: (plainText) => safeStorage.encryptString(plainText),
    decryptString: (encrypted) => safeStorage.decryptString(encrypted),
  }),
)
const taskSupervisor = getTaskSupervisor()
const protectedPromptReview = new ProtectedPromptReviewService(ipcMain)

/** Shape of the exact renderer handoff a schedule may run without a person present. */
function frozenScheduledFirstTurn(
  payload: AgentDispatchPayload,
): { userContent: string; model: string } | null {
  if (
    payload.automationRun !== true ||
    typeof payload.userContent !== 'string' ||
    payload.model === undefined ||
    payload.invokedSkills.length !== 0 ||
    payload.priorTodos.length !== 0 ||
    payload.invokedAgent !== undefined ||
    payload.executionMode !== undefined ||
    payload.workingBrief !== undefined ||
    payload.reviewContext !== undefined ||
    payload.reasoning !== undefined ||
    payload.longTaskWake !== undefined ||
    (payload.continuationBudgetUsed ?? 0) !== 0
  )
    return null
  return { userContent: payload.userContent, model: payload.model }
}

/** Renderer-supplied controls that affect what the model sees or how its turn runs. */
function protectedPromptContext(
  payload: AgentDispatchPayload,
  inputs: { history: LLMMessage[]; plan: StoredThreadPlan | null },
): ProtectedPromptContextEntry[] {
  const context: ProtectedPromptContextEntry[] = []
  const add = (label: string, value: string | undefined): void => {
    if (value !== undefined) context.push({ label, value })
  }
  add('Execution mode', payload.executionMode)
  add(
    'Invoked skills',
    payload.invokedSkills.length > 0 ? payload.invokedSkills.join('\n') : undefined,
  )
  add('Invoked agent', payload.invokedAgent)
  add(
    'Prior task checklist',
    payload.priorTodos.length > 0 ? JSON.stringify(payload.priorTodos, null, 2) : undefined,
  )
  add('Working brief', payload.workingBrief)
  add('Reasoning level', payload.reasoning)
  add('Turn tree', payload.turnTreeId)
  add(
    'Continuation budget already used',
    payload.continuationBudgetUsed !== undefined
      ? String(payload.continuationBudgetUsed)
      : undefined,
  )
  add('Review context', payload.reviewContext)
  context.push(...protectedPromptStoredContext(inputs.history, inputs.plan))
  return context
}

/** Freeze every mutable stored inference input before the protected window is shown. */
async function freezeProtectedInputs(
  projectId: string,
  threadId: string,
  thread: Thread | null,
): Promise<{ history: LLMMessage[]; plan: StoredThreadPlan | null }> {
  const [persistedHistory, plan] = await Promise.all([
    loadAgentHistory(projectId, threadId),
    getLatestThreadPlan(projectId, threadId),
  ])
  const history = await protectedReviewHistory(persistedHistory, thread, (id) =>
    getProjectThread(projectId, id),
  )
  return { history, plan }
}

const isThreadBaseFallback = memberOf(THREAD_BASE_FALLBACKS)

/** This quit came from a signal or a fault, with nobody to confirm it. */
/**
 * Agent turns and container runs still going: either keeps a closed window
 * detached instead of quitting.
 */
function workInFlight(): number {
  const turns = new Set([...listRunningThreadIds(), ...hostRunningThreadIds()])
  return turns.size + getContainerRunService().activeThreadIds().length
}

/** Whether a background command of this app's own is running (not one a host runs). */
function appRunsBackgroundCommands(): boolean {
  return taskSupervisor
    .list()
    .some(
      (task) =>
        task.handler === BACKGROUND_PROCESS_HANDLER &&
        task.state === 'running' &&
        !isHostTask(task),
    )
}

/** Threads whose turn the turn host is running for this window. */
function hostRunningThreadIds(): string[] {
  return turnHostLink?.runningThreadIds() ?? []
}

/** How long schedules wait at launch for the turn host to hand over what it ran. */
const HOST_HANDOVER_WAIT_MS = 15_000

/** `promise` settled, or `ms` passed: whichever is first. */
function settledWithin(promise: Promise<unknown>, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref()
    void promise
      .finally(() => {
        clearTimeout(timer)
        resolve()
      })
      .catch(() => undefined)
  })
}

let unattendedQuit = false
/** This quit hands its turns to workers (set once the quit goes ahead). */
let quitHandsOff = false
/** The user chose this quit: not a signal, a fault, or a close nobody answered. */
let quitAttended = false

/**
 * Whether this quit leaves the turn host's turns, and their commands, running.
 * A client-only app always detaches (`desktop-shell-client.md`, decision 3);
 * otherwise only a quit that hands off and installs no update does.
 */
function quitDetachesHostTurns(): boolean {
  return clientOnlyMode() || (quitHandsOff && !quitInstallsUpdate())
}

/**
 * The turn host's own background tasks, which the Background tasks control
 * shows beside this app's and cancels over the host's line (step 2).
 */
const hostTaskCopy = new HostTaskMirror((projectId) => {
  getMainWindow()?.webContents.send('supervisor:changed', projectId)
})
hostTaskCopy.bind(
  async (op, projectId, taskId) =>
    (await attachedHostLink()?.taskOp(op, projectId, taskId)) ?? null,
  {
    reconnect: async () => (await attachedHostLink()?.reachTasks()) ?? 'no-tasks',
    isAlive: isPidAlive,
  },
)
setHostTaskMirror(hostTaskCopy)

/** Background commands a turn host of an earlier version runs, whose task records this app keeps (H6). */
const hostTasks = new HostTaskRecords(taskSupervisor, async (op, task) => {
  const hostLink = attachedHostLink()
  if (!hostLink || task.processHandleId === undefined) return null
  return (await hostLink.process(op, task.processHandleId, task))?.ok ?? null
})
const isHostTask = (task: { projectId: string; taskId: string }): boolean => hostTasks.has(task)

/** Quit without asking: a signal or a fault has nobody to answer the prompt. */
function quitUnattended(): void {
  unattendedQuit = true
  approveClose()
  app.quit()
}

// Own stdout/stderr's `error` events before anything can provoke one. A closed
// terminal makes every later write fail with EIO; unowned, that failure becomes
// an uncaught exception, which the handler below logs, which writes again —
// 100% CPU until SIGKILL (issue #1911). Must precede the fault handlers: it is
// what stops a fault report from manufacturing the next fault.
//
// Losing stdio still ends the run, it just ends it deliberately now. That is
// load-bearing for headless ACP mode, which speaks its protocol over stdout: a
// broken pipe there means the client is gone, and used to exit the process via
// the crash this guard now prevents.
installStdioGuard({
  onSinkLost: () => {
    quitUnattended()
  },
})

// Record escaped faults and quit through the normal cleanup path so an
// uncaught watcher/`error` event drains the write queue instead of dying
// mid-write. Watcher sites also bind their own listeners; this is the backstop.
installProcessFaultHandlers({
  isLogSinkAlive,
  onUncaughtException: () => {
    quitUnattended()
  },
})

setBrowserSessionPlatform({
  createWindow: (options) => new BrowserWindow(options),
  getAgentSession: (scope) => getAgentBrowserSession(scope),
  authorizePreview: authorizeBrowserPartitionPreview,
  hasPreview: browserPartitionHasPreview,
  showUrl: (url, partition) => {
    const win = getMainWindow()
    if (!win || win.isDestroyed()) return
    win.webContents.send('browser:show-tab', url, partition)
  },
  showArtefact: (identity) => {
    const win = getMainWindow()
    if (!win || win.isDestroyed()) return
    win.webContents.send(CANVAS_ARTEFACT_SHOW_CHANNEL, identity)
  },
  decodeImage: (dataUrl) => nativeImage.createFromDataURL(dataUrl),
})

setSimulatorDesktopPanelPresenter((udid, options) => {
  const win = getMainWindow()
  if (!win || win.isDestroyed()) return
  win.webContents.send(SIMULATOR_DESKTOP_SHOW_CHANNEL, udid, options)
})

setVideoDecoderPlatform({
  createWindow: (options) => new BrowserWindow(options),
  ipcMain,
  attachWebContentsLockdown,
})

setCanvasArtefactSink((artefact) => {
  const win = getMainWindow()
  if (win && !win.isDestroyed()) win.webContents.send(CANVAS_ARTEFACT_CHANNEL, artefact)
  // Save a copy so the artefact outlives this window. Unconditionally, not only
  // when a window took delivery: an artefact rendered while the UI was gone is
  // exactly the one the user will come back looking for. Failures are swallowed
  // — losing the ability to restore an artefact must not break rendering it.
  const target = canvasArtefactSaveTarget(artefact)
  if (!target) return
  void rememberCanvasArtefact(target.projectId, target.threadId, artefact).catch((err: unknown) => {
    console.warn('[canvas] could not save artefact:', err)
  })
})

async function currentCanvasBackgroundColor(): Promise<string> {
  const fallback = THEME_BACKGROUND[readBootTheme()]
  const win = getMainWindow()
  if (!win || win.isDestroyed()) return fallback
  try {
    const value: unknown = await win.webContents.executeJavaScript(
      `(() => {
        const canvas = document.createElement('canvas')
        canvas.width = 1
        canvas.height = 1
        const context = canvas.getContext('2d')
        if (!context) return ''
        context.fillStyle = getComputedStyle(document.body).backgroundColor
        context.fillRect(0, 0, 1, 1)
        const [red, green, blue, alpha] = context.getImageData(0, 0, 1, 1).data
        if (alpha === 0) return ''
        return 'rgba(' + [red, green, blue, alpha / 255].join(', ') + ')'
      })()`,
      true,
    )
    return typeof value === 'string' && value.trim() ? value : fallback
  } catch {
    return fallback
  }
}

/**
 * The app's text colour (`--text-primary` on body, as the Browser pane's webview
 * host also uses) for transparent artefacts in the mirror. Undefined when it
 * cannot be read: the mirror then keeps the page's own defaults.
 */
async function currentCanvasTextColor(): Promise<string | undefined> {
  const win = getMainWindow()
  if (!win || win.isDestroyed()) return undefined
  try {
    const value: unknown = await win.webContents.executeJavaScript(
      'getComputedStyle(document.body).color',
      true,
    )
    return typeof value === 'string' && value.trim() ? value : undefined
  } catch {
    return undefined
  }
}

// Load every artefact into the headless agent session as well, so the model can
// snapshot and screenshot the canvas it just rendered instead of working blind.
// The preview window is otherwise white by default, while the visible webview
// exposes Copse's theme through a transparent artefact — and the host's text
// colour, which the preview must match too.
setCanvasArtefactMirror(async (artefact) =>
  mirrorArtefactToAgent(
    artefact,
    getBrowserSession(),
    await currentCanvasBackgroundColor(),
    await currentCanvasTextColor(),
  ),
)

setContextEstimateRefreshSink(() => {
  const win = getMainWindow()
  if (!win || win.isDestroyed()) return
  win.webContents.send('agent:refresh-context-estimate')
})

setWorkspaceChangeSink((root) => {
  broadcastToAppWindows('git:working-tree-changed', root)
})

// A preview whose files changed on disk repaints itself. Scoped to files the
// server actually served, so an ordinary source edit never disturbs a page.
setPreviewStaleSink((origin) => {
  broadcastToAppWindows('browser:preview-stale', origin)
})

// Prevent multiple instances stacking invisible windows at the same position.
// A second launch focuses the existing window instead. Eval harness uses an isolated userData dir.
app.on('child-process-gone', (_event, details) => {
  console.error(
    `[process] child gone type=${details.type} reason=${details.reason} exitCode=${String(details.exitCode)}`,
  )
})

app.on('web-contents-created', (_event, contents) => {
  if (isBrowserWebContents(contents)) {
    attachBrowserGuestWindowOpen(contents)
    // Native right-click menu and Cmd/Ctrl+L share shortcut only on the visible
    // in-app browser pane — not on headless agent automation windows (same
    // session lockdown, no UI surface).
    if (contents.getType() === 'webview') {
      attachBrowserGuestContextMenu(contents)
      attachBrowserGuestShareShortcut(contents)
    }
    return
  }
  attachWebContentsLockdown(contents)
  contents.on('will-attach-webview', (event, _preferences, params) => {
    if (!getBrowserSessionForPartition(params['partition'] ?? '')) event.preventDefault()
  })
})

const agentEval = process.env['COPSE_AGENT_EVAL'] === '1'
// Used only by the release workflow against the final signed app bundle. It
// avoids renderer/WebDriver dependencies while still exercising Electron boot,
// node-pty, and the filesystem-native thread store from the packaged artifact.
/**
 * Show the primary window, first reloading its renderer if it was detached
 * when closed during a turn (`windows/window-detach.ts`).
 */
function bringBackMainWindow(win: BrowserWindow): void {
  reattachWindow(win, () => loadMainWindowRenderer(win), { show: showsNativeMainWindows() })
}

const DETACHED_IDLE_POLL_MS = 5_000
let detachedIdleTimer: ReturnType<typeof setInterval> | undefined

/**
 * Outside macOS a window closed mid-turn is hidden with no Dock to return
 * through. Once its turns end, finish the close the user asked for. Two idle
 * samples in a row, five seconds apart, so a machine wake that starts within
 * that time keeps the app. A background process still running after that is
 * stopped by the quit, as any quit stops it. Another open window keeps the app
 * up: the user is still working in it.
 */
function quitDetachedAppWhenIdle(win: BrowserWindow): void {
  if (process.platform === 'darwin' || detachedIdleTimer !== undefined) return
  let idleSamples = 0
  const stop = (): void => {
    clearInterval(detachedIdleTimer)
    detachedIdleTimer = undefined
  }
  detachedIdleTimer = setInterval(() => {
    const detached = !win.isDestroyed() && isWindowDetached(win)
    if (!detached) {
      stop()
      return
    }
    const idle = shouldQuitDetachedApp({
      platform: process.platform,
      detached,
      runningTurns: workInFlight(),
      mobileCompanionEnabled: getMobileCompanionState().enabled,
      otherWindowsOpen: BrowserWindow.getAllWindows().some(
        (other) => other !== win && !other.isDestroyed() && other.isVisible(),
      ),
    })
    idleSamples = idle ? idleSamples + 1 : 0
    if (idleSamples < 2) return
    stop()
    console.log('[window] detached turns finished; quitting')
    app.quit()
  }, DETACHED_IDLE_POLL_MS)
  detachedIdleTimer.unref()
}

/** `threads:annotate-message`: only the summary labels the window derives. */
const transcriptAnnotationSchema = z
  .object({
    commandSummary: z.string().min(1).max(500).optional(),
    toolSummary: z.string().min(1).max(500).optional(),
    runSummary: z.string().min(1).max(500).optional(),
  })
  .strict()

const releaseSmokeTest = process.argv.includes('--release-smoke-test')
// `copse --acp` drives the agent over stdio for an ACP client; it must not take
// the single-instance lock (each client spawns its own) or open a window.
const acpMode = process.argv.includes('--acp')
const threadDeepLinks = new ThreadDeepLinks(getMainWindow, findThreadOwners)
// A notification for a window closed mid-turn reloads it rather than showing a
// blank page (outside macOS there is no Dock click to do that instead).
setDetachedWindowReviver((target, threadId) => {
  const win = getMainWindow()
  if (!win || target !== win || win.isDestroyed() || !isWindowDetached(win)) return false
  bringBackMainWindow(win)
  if (threadId !== undefined) threadDeepLinks.open({ threadId, projectId: null })
  return true
})
setPluginClientThreadOpener((projectId, threadId) => {
  const win = getMainWindow()
  if (!win || win.isDestroyed()) return false
  // Match OS deep-link delivery, including a renderer detached during a turn.
  bringBackMainWindow(win)
  return threadDeepLinks.open({ projectId, threadId })
})
const gotSingleInstanceLock =
  agentEval || acpMode || releaseSmokeTest ? true : app.requestSingleInstanceLock()
if (!gotSingleInstanceLock) {
  // Another desktop client has this profile: the Copse app, or the desktop
  // shell, which takes the same lock (`profile-lock.ts`). It has been handed
  // this launch's arguments and brings its window forward.
  console.log('Copse is already open on this profile.')
  app.quit()
} else if (!agentEval && !acpMode && !releaseSmokeTest) {
  // How this run ends decides which cut-off turns the next launch continues.
  startRunRecorder(app.getPath('userData'), Date.now() - process.uptime() * 1_000)
  for (const arg of process.argv) threadDeepLinks.accept(arg)
  app.on('open-url', (event, url) => {
    event.preventDefault()
    threadDeepLinks.accept(url)
  })
  app.on('second-instance', (_event, argv) => {
    console.log('[app] a second launch on this profile handed its arguments here')
    for (const arg of argv) threadDeepLinks.accept(arg)
    const win = getMainWindow()
    if (win) bringBackMainWindow(win)
  })
  // macOS: clicking the Dock icon reopens a window closed during a turn.
  app.on('activate', () => {
    const win = getMainWindow()
    if (win && isWindowDetached(win)) bringBackMainWindow(win)
  })
}

app
  .whenReady()
  .then(async () => {
    await appRuntimeReady
    await recoverIsolatedDesktops().catch((error: unknown) => {
      console.error('[isolated-desktop] Orphan VM recovery failed:', error)
    })
    // Ahead of the mode branches below: every mode, headless included, should
    // stop when its terminal does. See `installSignalHandlers` for why this
    // cannot be done at module scope.
    installSignalHandlers()

    if (acpMode) {
      // Headless ACP agent over stdio: bootstrap tools/provider, no window.
      const { runAcpAgentMode } = await import('./services/acp/acp-app-entry.ts')
      await runAcpAgentMode()
      return
    }

    if (releaseSmokeTest) {
      const { runReleaseSmokeTest } = await import('./release-smoke.ts')
      try {
        await initProjectSandbox()
        await runReleaseSmokeTest()
        console.log('[release-smoke] packaged app checks passed')
        app.exit(0)
      } catch (err) {
        console.error('[release-smoke] packaged app checks failed:', err)
        app.exit(1)
      }
      return
    }

    // Watch the main event loop for stalls from here on. Startup is exactly when
    // a synchronous hang (migrations, sandbox init, indexing) is most likely and
    // most expensive to diagnose after the fact (issue #995).
    void startMachineService().catch((error: unknown) => {
      console.warn(
        '[machines] Sharing could not start:',
        error instanceof Error ? error.message : 'unavailable',
      )
    })
    startEventLoopWatchdog()
    recordStartupPhase('app-ready')
    perfMark('main:app-ready')
    installRendererPerfChannel()

    // Before we allocate our window/renderer: reap an oversized gortex daemon
    // left over from a previous (possibly SIGKILLed) session. Freeing its memory
    // while our own footprint is still minimal is what keeps a multi-GB zombie
    // from pushing the machine over its ceiling and OOM-killing us mid-boot.
    recordStartupPhase('reap-gortex')
    await reapOversizedGortexDaemon()
    // Then shed a store that has bloated past its ceiling. Must follow the reap
    // and precede any tracking: the daemon holds store.sqlite open, so this
    // stops it before unlinking (otherwise the space stays held by the open
    // inode). The index is derived data and rebuilds on the next workspace open.
    await reclaimBloatedGortexStore()
    // Heal a torn gortex config.yaml (concurrent exclude/track writers) before
    // anything starts the daemon — a single garbage line makes gortex ignore
    // the whole file, so the daemon boots with no repos and indexing fails.
    await repairCorruptGortexConfig()

    recordStartupPhase('sandbox-init')
    await initProjectSandbox()

    recordStartupPhase('window-create')
    perfMark('main:window-create')
    const windows = getRestorableMainWindowRecords().map((record) => createMainWindow(record))
    const win = windows[0] ?? createMainWindow()
    installLargeIpcCallChannel(
      ipcMain,
      (event) => {
        try {
          assertMainFrameSender(event, win)
          return true
        } catch {
          return false
        }
      },
      largeIpcCalls,
    )
    if (app.isPackaged) app.setAsDefaultProtocolClient('copse')
    ipcMain.handle('deep-links:ready', (event) => {
      assertMainFrameSender(event, win)
      if (!getMainWindowForWebContents(event.sender)) throw new Error('Not a main window')
      threadDeepLinks.ready(event.sender.id)
    })
    app.on('web-contents-created', (_event, contents) => {
      contents.on('did-start-loading', () => {
        threadDeepLinks.unready(contents.id)
      })
      contents.on('destroyed', () => {
        threadDeepLinks.unready(contents.id)
      })
    })
    for (const window of new Set([...windows, win])) {
      window.webContents.on('did-start-loading', () => {
        threadDeepLinks.unready(window.webContents.id)
      })
      window.webContents.on('destroyed', () => {
        threadDeepLinks.unready(window.webContents.id)
      })
    }
    // The shell tool streams child output through a sink rather than reaching
    // for the window itself, so `createRegistry()` stays importable without
    // Electron (#1313). Read the window per chunk rather than capturing `win`,
    // so output still lands if the window is ever recreated.
    setShellOutputSink((chunk, taskId) => {
      getMainWindow()?.webContents.send('agent:shell-output', chunk, taskId)
    })
    applyAppIcon(windows.length > 0 ? windows : [win])
    const developerMode = getSetting<boolean>(DEVELOPER_MODE_SETTING, false)
    buildAppMenu(
      {
        getFocusedWindow: getFocusedMainWindow,
        createWindow: createMainWindow,
      },
      developerMode,
    )
    // With the phones kept connected after a quit, a host may still hold their
    // port: start once it has let go (R7 step 1), or after the wait.
    void (
      mobileCanStayConnectedWhileClosed() &&
      getSetting<unknown>(MOBILE_CONNECTED_WHILE_CLOSED_SETTING, false) === true
        ? settledWithin(mobileHostAnswered.promise, HOST_HANDOVER_WAIT_MS)
        : Promise.resolve()
    ).then(resumeMobileCompanion)
    initUpdatePrompt(win)
    initCloseConfirm(win)
    setCloseConfirmContainerRuns(() => getContainerRunService().activeThreadIds())
    setForeignProcessRoots(() => turnHostLink?.processes() ?? Promise.resolve([]))
    guardWindowClose(win, ({ rendererGone }) => {
      const mobile = getMobileCompanionState().enabled
      const detach = shouldDetachOnClose({
        platform: process.platform,
        quitting: isMainWindowQuitting(),
        runningTurns: workInFlight(),
        mobileCompanionEnabled: mobile,
        // The host serves the phone after a quit (R7) and keeps its turns:
        // nothing here needs the app, so the close quits as asked. Not on
        // macOS, where closing the window leaves the app running anyway.
        hostTakesOver:
          process.platform !== 'darwin' &&
          mobileServedAfterQuit({
            setting: getSetting<unknown>(MOBILE_CONNECTED_WHILE_CLOSED_SETTING, false),
            companionEnabled: mobile,
          }) &&
          listRunningThreadIds().length === 0 &&
          getContainerRunService().activeThreadIds().length === 0 &&
          (hostRunningThreadIds().length === 0 || continuesTurnsAfterQuit(getSetting)) &&
          // A command of this app's own (a dev server, say) would stop at the
          // quit with nobody asked: keep hiding the window while one runs.
          !appRunsBackgroundCommands(),
      })
      if (detach) {
        // A crashed renderer cannot serve the phone while hidden, so drop it
        // and let reattaching reload the window.
        detachWindow(win, { keepRenderer: mobile && !rendererGone })
        quitDetachedAppWhenIdle(win)
      }
      return detach
    })
    // Probe for rg/git/gh and the search backends only now: these are ~9 process
    // spawns (one of them, `gh auth status`, a network round trip), and run
    // before the window they cost the user seconds of blank screen. The window
    // is already loading its renderer while they run.
    //
    // Started here but NOT awaited until every IPC handler is registered below.
    // `createMainWindow()` has already fired `loadFile`, so the renderer boots
    // concurrently and invokes `settings:get` / `ssh-workspace:get-states` on
    // first paint — awaiting a multi-second probe before registration left those
    // invokes hitting "No handler registered", which rejects the unguarded
    // `await api.settings.get('model')` in the renderer's boot() and aborts the
    // layout mount.
    //
    // #523's invariant (read-only GitHub tools exposed only when `gh` probed
    // usable) is preserved by re-syncing them once the probe resolves, rather
    // than by ordering the probe ahead of `createRegistry()`.
    const toolAvailability = checkToolAvailability()
    // Packaged macOS build only: background update check + prompts (no-op elsewhere).
    initAutoUpdate(win)
    startStorageMaintenance()
    removeOrphanedPlanWindowHistory()
    startDefaultBranchRefresh()
    // P5: boot the plugin service before `createRegistry()` so persisted
    // `pluginDisabled` state is applied to the shared registry before
    // `syncReviewTools` reads it — otherwise the fallback fresh
    // first-party registry (all plugins enabled) would register the tool for a
    // plugin the user turned off in a previous session.
    const pluginService = getPluginService()
    const registry = createRegistry()
    // Start skill discovery while the rest of main-process boot and the tool
    // availability probe continue. The renderer can become interactive before
    // that probe finishes; skills:list waits for this in-flight scan so the
    // first slash-picker open cannot observe the initial empty cache.
    // Portable skills are gated by the plugin registry. Reconcile Agent
    // Plugins before the first skill scan so enabled packages contribute on
    // startup while newly discovered packages remain off until consent.
    const skillsReady = pluginService.refreshInstalledPlugins().then(initSkillsRegistry)
    // Same for agents: `agents:list` is registered with the other handlers well
    // before the gate below, so the scan has to be in flight by then for the
    // handler's wait to have anything to join.
    const agentsReady = initAgentsRegistry()
    // Keep a rejection handled while boot awaits the tool probe, then surface it
    // at the existing skills-mcp gate below.
    void skillsReady.catch(() => undefined)
    void agentsReady.catch(() => undefined)
    // The only Electron-specific seam the agent run needs: forward stream chunks
    // to the renderer. Injecting it as an AgentHost keeps runAgent free of BrowserWindow.
    // Guard against a window destroyed mid-run (e.g. closed while the agent streams).
    const agentHost: AgentHost<StreamChunk> = {
      emit: (threadId, chunk) => {
        if (!win.isDestroyed()) win.webContents.send('agent:chunk', threadId, chunk)
      },
    }
    // Dispatched turns are reduced and written here, then reach the window
    // stamped, so the transcript no longer depends on a window being open.
    const transcriptWriter = new TurnTranscriptWriter({
      forward: (threadId, chunk, stamp): void => {
        if (!win.isDestroyed()) win.webContents.send('agent:chunk', threadId, chunk, stamp)
      },
      snapshot: (snapshot): void => {
        if (!win.isDestroyed()) win.webContents.send('agent:transcript-snapshot', snapshot)
      },
      loadThread: getProjectThread,
      appendMessage,
      placeMessageAfter,
      updateMeta,
      defaultModel: (): string | undefined => {
        const model = getSetting<unknown>('model', undefined)
        return typeof model === 'string' ? model : undefined
      },
      createId: (): string => crypto.randomUUID(),
      onError: (error): void => {
        console.error('[threads] could not write a turn transcript:', error)
      },
    })
    interruptTurnTranscripts = (): Promise<void> => transcriptWriter.interruptForShutdown()
    // Turns a worker took over when Copse last quit, still going now: shown as
    // running, streamed from the worker (or repainted from disk) until it lets
    // go of them, and stopped through it.
    const foreignTurnDependencies = defaultForeignTurnDependencies(app.getPath('userData'), {
      snapshot: (snapshot) => {
        if (!win.isDestroyed()) win.webContents.send('agent:transcript-snapshot', snapshot)
      },
      chunk: ({ threadId, chunk, stamp }) => {
        if (!win.isDestroyed()) win.webContents.send('agent:chunk', threadId, chunk, stamp)
      },
    })
    const connectWorker = foreignTurnDependencies.connect
    // A thread the resident turn host runs streams from the host's line; a turn
    // a per-turn worker took at the last quit, from that worker's.
    foreignTurnDependencies.connect = async (
      turn,
      onMessage,
      onClose,
    ): Promise<TurnWorkerConnection | null> =>
      (await connectWorker?.(turn, onMessage, onClose)) ??
      attachedHostLink()?.subscribe(turn.threadId, onMessage, onClose) ??
      null
    const foreignTurns = new ForeignTurnFollower(foreignTurnDependencies)
    const launch = {
      execPath: process.execPath,
      hostPath: turnHostPath(),
      userDataPath: app.getPath('userData'),
      // Copse's version, not Electron's: an unpackaged app and the desktop
      // shell's sidecar on the same tree then agree, and one does not retire
      // the host the other started.
      appVersion: getElectronAppVersion(),
      packaged: app.isPackaged,
      env: process.env,
      log: (line: string): void => {
        console.log(line)
      },
      onThreadTaken: (projectId: string, threadId: string): void => {
        // The host writes this thread's history now: this process's cached
        // copy goes stale, and the next turn run here reads it from disk.
        agentDispatcher.forgetHistory(projectId, threadId)
        void foreignTurns.follow({ projectId, threadId })
      },
      onShellOutput: (chunk: string, taskId: string | null): void => {
        getMainWindow()?.webContents.send('agent:shell-output', chunk, taskId)
      },
      // Settings → Sources shows which nested instructions a host turn activated.
      onInstructionActivation: recordForeignNestedActivation,
      // A host turn's subthread start or peer prompt: this window submits it.
      // A client-only app's window runs no turn, so it says so before it
      // takes the prompt, rather than queueing one it would then refuse.
      sendThreadPrompt: clientOnlyMode()
        ? (): Promise<ThreadPromptResult> =>
            Promise.resolve({ ok: false, error: CLIENT_ONLY_THREAD_PROMPT_REFUSAL })
        : sendThreadPrompt,
      // A host of an earlier version's background commands keep their task
      // records here (H6); a host of this version keeps its own, which the
      // Background tasks control shows from this copy.
      callTaskSupervisor: (call: HostTaskCall, owner: HostTaskOwner): Promise<HostTaskCallResult> =>
        hostTasks.call(call, owner),
      onHostTasks: (tasks: SupervisedTaskMeta[]): void => {
        hostTaskCopy.replace(tasks)
      },
      onHostTask: (task: SupervisedTaskMeta): void => {
        hostTaskCopy.update(task)
      },
      onHostTasksLost: (hostPid: number | null): void => {
        hostTaskCopy.lost(hostPid)
      },
    }
    // Preparing launch data is inert: a first opt-in during this session can
    // start the host at quit without opening a connection at launch.
    scheduleHostLaunch = launch
    // A client-only app sends every turn to the host, whatever the switch says.
    const hostedTurns = clientOnlyMode() || turnsRunInHost(getSetting)
    // SSH workers' own switch, from what the one switch meant before. Not
    // awaited: the window asks for settings before the handlers below exist.
    const sshTurns = settleSshTurnsSetting(getSetting, setSetting, (error: unknown) => {
      console.warn('[ssh-worker] could not record whether SSH hosts run turns:', error)
    })
    if (hostedTurns) {
      const hostedLaunch = {
        ...launch,
        onUnfollowedChunk: ({
          threadId,
          chunk,
          stamp,
        }: {
          threadId: string
          chunk: StreamChunk
          stamp?: TranscriptStamp | undefined
        }): void => {
          getMainWindow()?.webContents.send('agent:chunk', threadId, chunk, stamp)
        },
      }
      scheduleHostLaunch = hostedLaunch
      const link = createTurnHostLink(hostedLaunch, clientOnlyMode() ? { clientOnly: true } : {})
      turnHostLink = link
      // A turn of a thread that runs here has the host let the thread's agent go first.
      setAcpSessionElsewhere(async (threadId) => {
        if (!(await link.releaseAgent(threadId))) return false
        // An SSH thread's agent may be in its host's worker instead (R4 step 2).
        const projectId = getThreadExecutionContext()?.projectId
        const onHost =
          projectId === undefined
            ? null
            : sshTurnPlaceOf(storageGet('projects'), projectId, threadId)
        return onHost === null || sshTurnHosts === undefined
          ? true
          : await sshTurnHosts.releaseAgent(onHost.hostId, threadId)
      })
      // An SSH project's turns run on its host's worker, which keeps the
      // thread there (docs/plans/harness-worker-roadmap.md, R3 step 3), when
      // its own switch is on.
      if (sshTurns) {
        const onSshHosts = createSshTurnHosts(
          hostedLaunch,
          (message) => {
            foreignTurnDependencies.deliver?.(message)
          },
          (projectId, threadId) => foreignTurnDependencies.repaint({ projectId, threadId }),
        )
        sshTurnHosts = onSshHosts
        // Turns a host kept running after this app last stopped wait for it,
        // rather than being continued here (R3 step 5).
        sshTurnsAtLaunch = awaitSshHostTurnsAtLaunch(onSshHosts, storageGet('projects')).catch(
          (error: unknown) => {
            console.warn('[ssh-worker] could not look for turns left on SSH hosts:', error)
          },
        )
      }
      // The host re-reads the profile before its next turn once the app wrote
      // it; one notice for every write made in the same tick.
      let profileNoticePending = false
      onPersistentStoreWrite(() => {
        if (profileNoticePending) return
        profileNoticePending = true
        queueMicrotask(() => {
          profileNoticePending = false
          link.profileChanged()
        })
      })
      // Never awaited: turns run in main until the host answers.
      const hostStarted = connectOrStartTurnHost(link, hostedLaunch)
      // A client-only app's first turn waits for this rather than being refused.
      link.startingHost(hostStarted)
      const startHostAgain = (): Promise<boolean> => {
        const started = connectOrStartTurnHost(link, hostedLaunch)
        void started.then((connected) => {
          if (connected) hostTasks.recheck()
        })
        return started
      }
      // A client-only app's next turn starts a host that stopped.
      link.restartHostWith(startHostAgain)
      // After an update the old host may stay a while for its commands, past
      // the wait above: once it has gone, reach or start one of this version.
      link.whenOlderHostGone(() => {
        link.startingHost(startHostAgain())
      })
      // Tasks whose startup question the host's line dropped: asked again.
      void hostStarted.then((connected) => {
        if (connected) hostTasks.recheck()
      })
      // What the host ran while the app was closed is saved before a schedule is read.
      getAutomationService().holdTicksUntil(settledWithin(hostStarted, HOST_HANDOVER_WAIT_MS))
      // Only a host already running can hold the phones' port: not one this launch starts.
      void link.ensureConnected().then(
        () => {
          mobileHostAnswered.resolve(undefined)
        },
        () => {
          mobileHostAnswered.resolve(undefined)
        },
      )
      // An e2e run's scripted scenarios are set in the host too, which claims
      // host turns' responses; a test waits for the host before it sends one.
      if (__COPSE_TEST_SCENARIOS__ && process.env['COPSE_E2E'] === '1') {
        setTestScenarioForwarder(async (op) => {
          await hostStarted
          return link.testScenario(op)
        })
      }
    }
    if (
      !hostedTurns &&
      ((schedulesCanRunWhileClosed() &&
        getSetting<unknown>(SCHEDULES_RUN_WHILE_CLOSED_SETTING, false) === true) ||
        (mobileCanStayConnectedWhileClosed() &&
          getSetting<unknown>(MOBILE_CONNECTED_WHILE_CLOSED_SETTING, false) === true) ||
        existsSync(keptStoreWritesPath(app.getPath('userData'))) ||
        existsSync(hostLockPath(app.getPath('userData'))))
    ) {
      // A host left running to fire schedules while the app was closed
      // (docs/plans/harness-worker-roadmap.md, R6 step 2), or one still
      // running turns or background commands from before the switch was
      // turned off: attach, so it hands over what its runs wrote, leaves the
      // schedules to this app, and keeps its commands' tasks (H6). Turns
      // still run here; nothing is started when no host answers. A profile
      // with none of these never connects.
      const link = createTurnHostLink(launch)
      // Set before it connects: a run it reports at once is followed on it.
      scheduleHostLink = link
      const attached = link.ensureConnected().then((up) => {
        if (up) return
        if (scheduleHostLink === link) scheduleHostLink = undefined
        link.close()
      })
      // Its runs' records are saved before a schedule is read, or a run it
      // made this minute would run again here.
      getAutomationService().holdTicksUntil(settledWithin(attached, HOST_HANDOVER_WAIT_MS))
      // A host serving the phones closes its listener before it says attached.
      void attached.finally(() => {
        mobileHostAnswered.resolve(undefined)
      })
    }
    stopFollowingForeignTurns = (): void => {
      foreignTurns.stop()
    }

    // A background task's exit lands on the card that started it (#3956).
    setLateCommandPhaseRecorder((owner, toolCallId, phase) =>
      transcriptWriter
        .updateCommandPhase(owner.projectId, owner.threadId, toolCallId, phase)
        .catch((error: unknown) => {
          console.error('[threads] could not record a command stage:', error)
        }),
    )

    // C2: forward an async hook's queued message to the renderer's pending queue
    // (decision 4). Same window-guarded send as `agent:chunk`.
    setHookQueueMessageSender((payload) => {
      if (!win.isDestroyed()) win.webContents.send('agent:hook-queue-message', payload)
    })

    // Execution audit (execution-runtime-security R1): every in-turn process
    // records its runtime and principal; automation principals need the
    // schedule's own record to corroborate the thread's claim.
    setAutomationRunCorroborator((projectId, threadId, automation) =>
      getAutomationService().ownsRunThread(projectId, threadId, automation),
    )
    setExecutionAuditSink(recordExecutionObservation)
    setLocalGitHubBroker(createLocalGitHubBroker())
    // Contained changes to host-run configuration that Copse reverted.
    setWorkspaceIntegritySink(recordWorkspaceIntegrityReport)
    setWorkspaceIntegrityRestorer(sandboxedRestore)

    const alertUser = createElectronUserAlertSender(win, app.dock, getFocusedMainWindow)
    setExplainerPreviewCapture(captureExplainerFrames)
    const replayApprovals = initApproval(
      win,
      ipcMain,
      alertUser,
      confirmNativeApproval,
      desktopShellChooserAvailable && !usesNativeConfirmationTestStub()
        ? chooseNativeShellApproval
        : undefined,
    )
    const replayQuestions = initAskUser(win, ipcMain, alertUser)
    ipcMain.handle('agent:replay-pending-decisions', (event) => {
      assertMainFrameSender(event, win)
      replayApprovals(event.sender)
      replayQuestions(event.sender)
    })
    void syncPluginClientApi()
    initMobileChat(win, ipcMain)
    initRemoteInterface(win, ipcMain)
    initThreadPrompts(win, ipcMain)
    initClientActions(win, ipcMain)
    // Lets main-process code hand the user a running command in the Shells pane
    // (the ACP re-authentication offer). The renderer owns the PTY's xterm tab,
    // so the request is forwarded rather than spawned here.
    setTerminalCommandLauncher((command) => {
      if (!win.isDestroyed()) win.webContents.send('terminal:run-command', command)
    })
    initSshAskpassServer(app.getPath('userData'))
    const protectedSsh = supportsProtectedActionConfirmation()
    initSshPrompt(win, ipcMain, protectedSsh, async (target, request, signal) => {
      const owner = BrowserWindow.getAllWindows().find(
        (candidate) => !candidate.isDestroyed() && candidate.webContents === target,
      )
      if (!owner) return false
      const options = {
        title: request.kind === 'confirm' ? 'Trust SSH host key?' : 'Remember SSH secret?',
        detail:
          request.kind === 'confirm'
            ? request.prompt
            : `${request.prompt}\n\nRemember this secret ${request.canRememberOnDevice && canStoreSshCredentials() ? 'securely on this device' : 'for this session'}?`,
        approveLabel: request.kind === 'confirm' ? 'Trust host key' : 'Remember secret',
      }
      // Only the sidecar lacks the isolated view. A deferred, failed or
      // dismissed Electron review must never turn into a second question.
      if (!protectedSsh) return confirmNativeAction(owner.webContents, options, signal)
      return (await confirmProtectedAction(owner.webContents, options, signal)) === true
    })
    initSshWorkspaceIpc(win)
    // Moving a thread to a Copse machine and back (R10), through the SSH turn hosts.
    const threadHandOff = (): ReturnType<typeof sshThreadHandOffDependencies> | null => {
      const hosts = sshTurnHosts
      if (hosts === undefined) return null
      return sshThreadHandOffDependencies({
        reach: (hostId) => hosts.reach(hostId),
        // A turn, one followed elsewhere, or anything due to wake the thread.
        busyHere: (projectId, threadId) =>
          listRunningThreadIds().includes(threadId) ||
          foreignTurns.isFollowing(threadId) ||
          hosts.runningThreadIds().includes(threadId) ||
          getContainerRunService().isActive(threadId) ||
          hasBackgroundCompletionWake({ projectId, threadId }) ||
          hasPendingDiffAcceptance({ projectId, threadId }),
        containerRun: (threadId) => getContainerRunService().isActive(threadId),
        // The host runs its own commands, which the app does not confine.
        turnCannotRun: async (hostId, projectId, threadId) =>
          hosts.turnCannotRun(hostId, {
            ...(await turnNeeds(projectId, threadId, undefined)),
            sandbox: false,
          }),
        settings: () => hosts.workerSettings(),
        log: (line) => {
          console.log(line)
        },
      })
    }
    initCopseMachinesIpc(win, app.getPath('userData'), {
      handOff: () => {
        const deps = threadHandOff()
        return deps === null ? null : threadHandOffRunner(deps)
      },
      busyHere: (projectId, threadId) =>
        listRunningThreadIds().includes(threadId) ||
        foreignTurns.isFollowing(threadId) ||
        sshTurnHosts?.runningThreadIds().includes(threadId) === true ||
        hasBackgroundCompletionWake({ projectId, threadId }),
      unpark: unparkPlacement,
    })
    // A machine going away brings its threads back first, while it can.
    setPlacedThreadsRelease(async (hostId, options) => {
      const deps = threadHandOff()
      return deps === null ? [] : bringThreadsBackFrom(deps, hostId, options)
    }, unparkPlacement)
    // What happened to a thread while nobody watched shows natively, and the
    // window shows it once it looks. A window in front shows it only as its
    // toast, once: it is told to look now.
    onThreadHandOffNotice((notice) => {
      if (!win.isDestroyed() && win.isFocused()) {
        win.webContents.send('copse-machines:threads-changed')
        return
      }
      if (!Notification.isSupported()) return
      new Notification({ title: 'Copse machine', body: notice.text, silent: true }).show()
    })
    // The window reads where threads are again whenever a hand starts or ends,
    // main's own (at launch, the sweep) as much as its.
    onThreadHandsChanged(() => {
      if (!win.isDestroyed()) win.webContents.send('copse-machines:threads-changed')
    })
    // A move out that stopped after parking a worktree's changes takes them
    // back. Only the parks a move noted are looked at.
    void restoreOrphanedParks(storageGet('projects'), (line) => {
      console.warn(line)
    }).catch((error: unknown) => {
      console.warn('[hand-off] could not look for parked changes:', error)
    })
    // A move back a crash cut short runs again from the start.
    const resumedHandOff = threadHandOff()
    if (resumedHandOff !== null)
      void bringThreadsBackFrom(resumedHandOff, null, { letGo: false, onlyComingBack: true })
        .then(async (outcomes) => {
          for (const { projectId, threadId, result } of outcomes)
            if (result.ok && result.notice !== undefined)
              await recordThreadHandOffNotice({
                projectId,
                threadId,
                text: `Copse finished bringing this thread back from its machine. ${result.notice}`,
              })
        })
        .catch((error: unknown) => {
          console.warn('[hand-off] could not finish bringing threads back:', error)
        })
    observeSshHostKeyLeases(
      admitLeasedProviders(
        () => copseMachinesFor(app.getPath('userData')),
        (hostId) => findConfiguredSshHost(hostId)?.copseMachineId,
      ),
    )
    initDiffQueue(win, ipcMain, senderProjectId)
    initFsWatcher(win)
    // Remote watcher install prompts route through the real approval dialog.
    // Injected (rather than imported by the ssh-workspace module) for the same
    // worker-bundle reason as setRemoteAcpInstallApprover; fails closed to the
    // polling fallback when never wired.
    setRemoteWatcherInstallApprover(async ({ title, body }) => {
      const { approved } = await requestApproval({
        title,
        body,
        type: 'shell',
        cause: 'ssh-watcher-install',
        allowRemember: false,
      })
      return approved
    })
    setSshWorkerInstallApprover(async ({ title, body }) => {
      const { approved } = await requestApproval({
        title,
        body,
        type: 'shell',
        cause: 'ssh-worker-install',
        allowRemember: false,
      })
      return approved
    })
    const disposeTerminalHandlers = initTerminal(win)
    const disposeVncHandlers = initVnc(win)
    const disposeAppRunHandlers = initAppRun(win)
    win.once('closed', disposeAppRunHandlers)
    const disposeSimulatorDesktopHandlers = initSimulatorDesktop(win)
    recordStartupPhase('register-handlers')
    perfMark('main:register-handlers')
    const agentDispatcher = new AgentDispatcher(agentHost, registry, undefined, transcriptWriter)
    // A history a machine wrote, stripped on disk: the copy cached here goes too.
    onMachineHistoryStripped((projectId, threadId) => {
      agentDispatcher.forgetHistory(projectId, threadId)
    })
    // A client of the turn host only: no path runs a turn in this process.
    if (clientOnlyMode()) agentDispatcher.refuseEveryTurn()
    listActiveTurns = (): HandOffTarget[] => agentDispatcher.activeTurns()
    // The close dialog may only say turns keep going when a worker takes every
    // one: a quit that hands off, with no update to install, and no turn the
    // worker turns down (it waits for the next launch instead).
    if (clientOnlyMode()) {
      // Host turns go on after the quit; an SSH host's turn or a container
      // run may not, so the question is asked only while one is going.
      setQuitStopsNothingCheck(
        () =>
          (sshTurnHosts?.runningThreadIds().length ?? 0) === 0 &&
          getContainerRunService().activeThreadIds().length === 0,
      )
      // The question names the SSH turns that stop, not the host's that go on.
      setCloseConfirmStoppingThreads(() => sshTurnHosts?.runningThreadIds() ?? [])
    }
    setQuitHandOffCheck(async () => {
      // A client-only app's question names the SSH turns its quit stops; this
      // says whether its container runs are kept, as `cleanupBeforeQuit` does.
      if (clientOnlyMode()) return continuesTurnsAfterQuit(getSetting) && !quitInstallsUpdate()
      const { workerCannotRun } = await import('./services/turn-worker/turn-worker.ts')
      return everyTurnHandsOff(
        agentDispatcher.activeTurns(),
        continuesTurnsAfterQuit(getSetting) && !quitInstallsUpdate(),
        workerCannotRun,
      )
    })
    setAgentInitiatedTurnAuthority(agentDispatcher)
    setDiffAcceptanceHandler({
      waitForIdle: (owner) => agentDispatcher.waitForIdle(owner.projectId, owner.threadId),
      wake: (acceptance) =>
        agentDispatcher.dispatchMachine({
          projectId: acceptance.owner.projectId,
          threadId: acceptance.owner.threadId,
          operationId: acceptance.operationId,
          turnTreeId: acceptance.turnTreeId,
          display: 'hidden',
          payload: {
            userContent: diffAcceptancePrompt(acceptance),
            invokedSkills: [],
            priorTodos: [],
          },
        }),
    })
    win.once('closed', () => {
      setDiffAcceptanceHandler(null)
    })
    registerAllHandlers(
      win,
      registry,
      (projectId, threadId) => agentDispatcher.isActive(projectId, threadId),
      {
        hasExternalWork: (projectId, threadId) =>
          hostRunningThreadIds().includes(threadId) ||
          getContainerRunService().isActive(threadId) ||
          agentDispatcher.hasMachineOperationRecord(projectId, threadId),
        stopAndWaitForAgent: async (projectId, threadId) => {
          agentDispatcher.beginThreadDeletion(projectId, threadId)
          abortAgent(threadId)
          await agentDispatcher.waitForIdle(projectId, threadId)
        },
        resumeAfterFailedDeletion: (projectId, threadId) => {
          agentDispatcher.cancelThreadDeletion(projectId, threadId)
        },
        forgetAgentHistory: (projectId, threadId) => {
          agentDispatcher.forgetHistory(projectId, threadId)
          // A deleted thread no longer takes its project's place on a machine.
          // What it parked here stays under its ref, which the log names.
          const parked = threadPlacementOf(projectId, threadId)?.checkout
          if (typeof parked?.parked === 'string')
            console.warn(
              `[hand-off] deleted thread ${threadId} was on a machine; its uncommitted changes from before the move stay under refs/copse/parked/${threadId} in ${parked.workspace}`,
            )
          void forgetThreadPlacement(projectId, threadId).catch((error: unknown) => {
            console.warn('[hand-off] could not forget a deleted thread on its machine:', error)
          })
        },
      },
      {
        begin: (projectId, threadId) => agentDispatcher.beginThreadHistoryEdit(projectId, threadId),
        end: (projectId, threadId) => {
          agentDispatcher.endThreadHistoryEdit(projectId, threadId)
        },
        forgetAgentHistory: (projectId, threadId) => {
          agentDispatcher.forgetHistory(projectId, threadId)
        },
      },
      {
        begin: (projectId, threadId) => agentDispatcher.beginThreadHistoryEdit(projectId, threadId),
        end: (projectId, threadId) => {
          agentDispatcher.endThreadHistoryEdit(projectId, threadId)
        },
        isAgentActive: (projectId, threadId) => agentDispatcher.isActive(projectId, threadId),
        stopAgent: async (projectId, threadId) => {
          abortAgent(threadId)
          await agentDispatcher.waitForIdle(projectId, threadId)
        },
      },
    )
    const ownsAutomationAgentWork = (projectId: string, threadId: string): boolean =>
      agentDispatcher.isActive(projectId, threadId) ||
      listRunningThreadIds().includes(threadId) ||
      hostRunningThreadIds().includes(threadId) ||
      hasActiveAcpTurn(threadId) ||
      getContainerRunService().isActive(threadId) ||
      hasBackgroundCompletionWake({ projectId, threadId })
    const isAutomationRunActive = (projectId: string, threadId: string): boolean | null => {
      if (
        ownsAutomationAgentWork(projectId, threadId) ||
        hasBackgroundProcessesForThread({ projectId, threadId })
      )
        return true
      // A retained completion/dedupe record is ambiguous, not evidence that
      // its asynchronous wake has finished. Cold startup has neither record.
      if (
        agentDispatcher.hasMachineOperationRecord(projectId, threadId) ||
        hasBackgroundProcessRecord({ projectId, threadId })
      )
        return null
      return false
    }
    // A client-only app runs no schedule: a run is a turn, and it runs none.
    // The host fires schedules only while no app is open, so none fire while
    // it is (desktop-shell-client.md, step 1 as built).
    if (!clientOnlyMode()) {
      getAutomationService().start(
        (event) => {
          if (!win.isDestroyed()) win.webContents.send('automations:triggered', event)
        },
        (request, host, claim) => agentDispatcher.dispatchScheduled(request, claim, host),
        // The project the receiving window shows; once it is gone nothing would
        // start a draft, so every schedule runs headlessly (#3958).
        () => (win.isDestroyed() ? null : getMainWindowNavigation(win.webContents).activeProjectId),
        isAutomationRunActive,
        ownsAutomationAgentWork,
      )
    }
    getAutomationService().onHealthChange((health) => {
      if (!win.isDestroyed()) win.webContents.send('automations:scheduler-health', health)
    })
    if (!clientOnlyMode()) {
      getBranchCiAutomationService().start(
        (event) => {
          if (!win.isDestroyed()) win.webContents.send('automations:triggered', event)
        },
        isAutomationRunActive,
        ownsAutomationAgentWork,
      )
    }
    // A container run is a turn on its thread but never passes through the
    // dispatcher; write it into the thread's model history when it settles
    // (A14), so the next message to the thread knows what the run did.
    getContainerRunService().onSettled((projectId, progress) => {
      void recordContainerRunTurn(projectId, progress, {
        loadHistory: loadAgentHistory,
        saveHistory: saveAgentHistory,
        loadThread: getProjectThread,
        forgetHistory: (pid, tid) => {
          agentDispatcher.forgetHistory(pid, tid)
        },
      })
    })
    disposeLongTaskWake = installLongTaskWakeConsumer(taskSupervisor, agentDispatcher)
    disposeCiWatchConsumer = installCiWatchConsumer(taskSupervisor, agentDispatcher)
    disposeBackgroundProcessSupervisor = installBackgroundProcessSupervisor(taskSupervisor, {
      // A host turn's command carries on through a quit that keeps its turns.
      survivesShutdown: (task) => isHostTask(task) && quitDetachesHostTurns(),
      // After a relaunch, a command a host still holds keeps its task running.
      isAlive: (task) => hostTasks.isAlive(task),
    })
    setForeignBackgroundProcessStopper((task) => hostTasks.stop(task))
    setForeignBackgroundProcessLogsReader(async (processId, owner) => {
      const hostLink = attachedHostLink()
      if (!hostLink?.ready) return null
      return (await hostLink.process('logs', processId, owner))?.logs ?? null
    })
    disposeContainerRunSupervisor = getContainerRunService().installSupervisor(taskSupervisor)
    // A turn the host runs keeps its code cells in the host's own pool, which
    // archive, delete and turning code mode off reach over the line.
    setTurnHostCodeCells(attachedHostLink)
    // Code mode keeps one spare container warm while its setting is on. In the
    // background: a missing engine or a first image build must not hold start-up.
    void syncCodeCellPool().catch((error: unknown) => {
      console.error('[code-mode] Could not prepare a spare container:', error)
    })
    disposeDarkFactorySensor = installDarkFactorySensor(taskSupervisor)
    disposeTaskSupervisorEvents = taskSupervisor.subscribe((task) => {
      if (isHostTask(task)) attachedHostLink()?.taskChanged(task)
      if (!win.isDestroyed()) win.webContents.send('supervisor:changed', task.projectId)
    })
    void taskSupervisor
      .start()
      .catch((error: unknown) => {
        console.error('[task-supervisor] Startup reconciliation failed:', error)
      })
      // Container runs the last session left to their host processes; after
      // the supervisor has loaded, so each finds the task it settles.
      .then(() => getContainerRunService().reattach())
      .then((threads) => {
        if (threads.length > 0) {
          console.log(`[container-run] following ${String(threads.length)} run(s) left running`)
        }
      })
      .catch((error: unknown) => {
        console.error('[container-run] Could not follow runs left running:', error)
      })
    setAcpToolCompletionHandler((completion, prompt) =>
      agentDispatcher.dispatchMachine({
        projectId: completion.owner.projectId,
        threadId: completion.owner.threadId,
        operationId: completion.operationId,
        turnTreeId: completion.turnTreeId,
        ...(completion.alreadyObserved ? { alreadyObserved: completion.alreadyObserved } : {}),
        payload: { userContent: prompt, invokedSkills: [], priorTodos: [] },
      }),
    )
    setBackgroundCompletionWakeHandler((completion) => {
      return agentDispatcher.dispatchMachine({
        projectId: completion.owner.projectId,
        threadId: completion.owner.threadId,
        operationId: completion.operationId,
        turnTreeId: completion.turnTreeId,
        ...(completion.alreadyObserved ? { alreadyObserved: completion.alreadyObserved } : {}),
        payload: {
          userContent: backgroundCompletionPrompt(completion),
          invokedSkills: [],
          priorTodos: [],
        },
      })
    })

    // Register before async bootstrap so onboarding/settings can query models on first paint.
    ipcMain.handle('lm-studio:test', async (event, url: unknown, apiKey?: unknown) => {
      assertMainFrameSender(event, win)
      const [parsedUrl, parsedApiKey] = parseIpcArgs(lmStudioTestSchema, [url, apiKey])
      const result = await testLmStudio(parsedUrl, parsedApiKey)
      invalidateLmStudioModelsCache() // refetch the dropdown after a manual test
      return result
    })

    ipcMain.handle('lm-studio:models', (event) => {
      assertMainFrameSender(event, win)
      return listLmStudioModels()
    })

    ipcMain.handle('lm-studio:model-info', (event) => {
      assertMainFrameSender(event, win)
      return listLmStudioModelInfo()
    })

    ipcMain.handle('open-router:models', (event) => {
      assertMainFrameSender(event, win)
      return listFreeOpenRouterModels()
    })

    ipcMain.handle('lm-studio:detect', async (event, url?: unknown, apiKey?: unknown) => {
      assertMainFrameSender(event, win)
      const [parsedUrl, parsedApiKey] = parseIpcArgs(lmStudioDetectSchema, [url, apiKey])
      return detectLmStudio(parsedUrl, parsedApiKey)
    })

    ipcMain.handle(
      'lm-studio:download',
      async (event, modelId: unknown, url?: unknown, apiKey?: unknown) => {
        assertMainFrameSender(event, win)
        const [parsedModelId, parsedUrl, parsedApiKey] = parseIpcArgs(lmStudioDownloadSchema, [
          modelId,
          url,
          apiKey,
        ])
        const baseUrl = parsedUrl ?? 'http://127.0.0.1:1234/v1'
        const result = await downloadLmStudioModel(parsedModelId, baseUrl, parsedApiKey)
        if (result.ok) invalidateLmStudioModelsCache()
        return result
      },
    )

    ipcMain.handle(
      'lm-studio:download-status',
      async (event, jobId: unknown, url?: unknown, apiKey?: unknown) => {
        assertMainFrameSender(event, win)
        const [parsedJobId, parsedUrl, parsedApiKey] = parseIpcArgs(lmStudioDownloadStatusSchema, [
          jobId,
          url,
          apiKey,
        ])
        const baseUrl = parsedUrl ?? 'http://127.0.0.1:1234/v1'
        return getLmStudioDownloadStatus(parsedJobId, baseUrl, parsedApiKey)
      },
    )

    // Register before async bootstrap (skills/MCP) so the renderer, which loads
    // concurrently and fires a context estimate on first paint, never races a
    // missing handler. The registry these close over is populated lazily below.
    ipcMain.handle(
      'agent:preview-checkout',
      async (event, projectIdArg: unknown, choiceArg: unknown, modelArg?: unknown) => {
        assertMainFrameSender(event, win)
        const projectId = parseIpcArgs(zProjectId, [projectIdArg])
        if (choiceArg !== 'automatic' && choiceArg !== 'shared' && choiceArg !== 'worktree') {
          throw new Error('Invalid checkout choice')
        }
        if (modelArg !== undefined && typeof modelArg !== 'string') {
          throw new Error('Invalid checkout model')
        }
        return previewThreadCheckout({
          projectId,
          choice: choiceArg,
          ...(modelArg !== undefined ? { model: modelArg } : {}),
        })
      },
    )

    ipcMain.handle(
      'agent:prepare-checkout',
      async (
        event,
        projectIdArg: unknown,
        threadIdArg: unknown,
        promptArg: unknown,
        choiceArg: unknown,
        modelArg?: unknown,
        baseBranchArg?: unknown,
        baseFallbackArg?: unknown,
      ) => {
        assertMainFrameSender(event, win)
        assertPrimaryMainWindow(event.sender)
        const projectId = parseIpcArgs(zProjectId, [projectIdArg])
        const threadId = parseIpcArgs(zThreadId, [threadIdArg])
        if (typeof promptArg !== 'string' || promptArg.length > 1_000_000) {
          throw new Error('Invalid checkout prompt')
        }
        if (choiceArg !== 'automatic' && choiceArg !== 'shared' && choiceArg !== 'worktree') {
          throw new Error('Invalid checkout choice')
        }
        if (modelArg !== undefined && typeof modelArg !== 'string') {
          throw new Error('Invalid checkout model')
        }
        // The same shape `git:checkoutBranch` accepts: the picker's selection
        // ends up in `git switch` or `git worktree add` either way.
        const baseBranch =
          baseBranchArg === undefined ? undefined : parseIpcArgs(zGitBranchName, [baseBranchArg])
        if (baseFallbackArg !== undefined && !isThreadBaseFallback(baseFallbackArg)) {
          throw new Error('Invalid checkout base fallback')
        }
        return prepareThreadCheckout({
          projectId,
          threadId,
          prompt: promptArg,
          choice: choiceArg,
          ...(modelArg !== undefined ? { model: modelArg } : {}),
          ...(baseBranch !== undefined ? { baseBranch } : {}),
          ...(baseFallbackArg !== undefined ? { baseFallback: baseFallbackArg } : {}),
        })
      },
    )

    ipcMain.handle(
      'agent:rename-checkout-branch',
      async (event, projectIdArg: unknown, threadIdArg: unknown, titleArg: unknown) => {
        assertMainFrameSender(event, win)
        assertPrimaryMainWindow(event.sender)
        const projectId = parseIpcArgs(zProjectId, [projectIdArg])
        const threadId = parseIpcArgs(zThreadId, [threadIdArg])
        if (typeof titleArg !== 'string' || !titleArg.trim() || titleArg.length > 200) {
          throw new Error('Invalid thread title for branch rename')
        }
        return renameThreadWorktreeBranchAfterTitle(projectId, threadId, titleArg.trim())
      },
    )

    /**
     * Run a human prompt protected review approved on the SSH project's host,
     * or in the turn host, when one takes it. False when neither ran it, so
     * the caller runs it here as before. A schedule run is checked against
     * the app's own run record, and a thread the app is already running
     * stays here, so the copy here and the host's never go apart.
     */
    const runReviewedTurnInHost = async (
      projectId: string,
      threadId: string,
      rawPrompt: string,
      payload: ReturnType<typeof parseAgentRunPayload>,
      reviewed: ReviewedTurn,
    ): Promise<boolean> => {
      if (payload.automationRun === true) return false
      const onSshHost =
        sshTurnHosts && !listRunningThreadIds().includes(threadId)
          ? sshTurnPlaceOf(storageGet('projects'), projectId, threadId)
          : null
      // Nothing runs a thread on its way back from a machine, there or here.
      if (onSshHost?.comingBack === true)
        throw new Error(
          'This thread is on its way back from a Copse machine. Bring it back again, or let go of the machine, before you continue it.',
        )
      const ranOnSshHost =
        onSshHost !== null && sshTurnHosts
          ? (await sshTurnHosts.run(
              onSshHost.hostId,
              onSshHost.project,
              threadId,
              rawPrompt,
              reviewed,
              // The host runs its own commands, which the app does not confine.
              { ...(await turnNeeds(projectId, threadId, payload.model)), sandbox: false },
              // A moved thread's turn the machine cannot run is refused with why.
              { placed: onSshHost.placed },
            )) === 'host'
          : false
      // A thread moved to a machine lives there: running it here would fork it.
      // (The dispatcher refuses it too, on every other path.)
      if (onSshHost?.placed === true && !ranOnSshHost)
        throw new Error(
          'This thread is on a Copse machine that Copse could not reach. Start the machine, bring the thread back, or let go of the machine.',
        )
      // A client-only app asks the host even before it answered at launch:
      // the link waits for the launch's start of the host
      // (`startingHost`), and refuses the turn if none comes.
      const ranInHost =
        ranOnSshHost ||
        (turnHostLink !== undefined && (turnHostLink.ready || clientOnlyMode())
          ? (await turnHostLink.run(
              projectId,
              threadId,
              rawPrompt,
              reviewed,
              await turnNeeds(projectId, threadId, payload.model),
            )) === 'host'
          : false)
      // The host gives the thread's lease back before its last transcript
      // write lands, so the follower's repaint at the release can still read
      // the turn as running. `ended` comes after that write: paint it again.
      if (ranInHost) {
        agentDispatcher.forgetHistory(projectId, threadId)
        // The host has let the thread go: it is no longer running anywhere.
        await foreignTurns.ended(threadId)
        await foreignTurnDependencies.repaint({ projectId, threadId }).catch((error: unknown) => {
          console.warn('[turn-host] could not repaint a finished host turn:', error)
        })
      }
      return ranInHost
    }

    ipcMain.handle(
      'agent:run',
      async (
        event,
        projectIdArg: unknown,
        threadIdArg: unknown,
        rawPrompt: string,
        delegationArg?: unknown,
        displayArg?: unknown,
        mobilePromptGrantArg?: unknown,
      ) => {
        assertMainFrameSender(event, win)
        assertPrimaryMainWindow(event.sender)
        const senderId = event.sender.id
        const projectId = parseIpcArgs(zProjectId, [projectIdArg])
        const threadId = parseIpcArgs(zThreadId, [threadIdArg])
        const delegation = parseIpcArgs(subthreadRunDelegationSchema.optional(), [delegationArg])
        // This hint has no inference authority. A stale or malformed renderer
        // snapshot may forfeit bubble reconciliation, but must not block a
        // separately reviewed prompt from reaching the dispatcher.
        const parsedDisplay = protectedHumanTurnDisplaySchema.safeParse(displayArg)
        const display = parsedDisplay.success ? parsedDisplay.data : undefined
        const displaySnapshot = display?.snapshot
        const payload = parseAgentRunPayload(rawPrompt)
        const request = { projectId, threadId, payload }
        const mobilePromptGrantId = parseIpcArgs(z.uuid().optional(), [mobilePromptGrantArg])
        // A delegated prompt's authority is decided here, not by the renderer's
        // pre-check: a revoke can land between that check and this invoke.
        // Every prompt here passes protected review. An ordinary human prompt
        // then runs on the SSH project's host or in the turn host when one takes
        // it, with what review decided (`reviewed-turn.ts`); phone, delegated
        // and schedule prompts keep their claims in this process.
        // A delegated prompt runs here, so not while an SSH host runs the thread.
        // A turn an SSH host kept since the last run is known first.
        await sshTurnsAtLaunch
        // A client-only app runs these prompts nowhere yet: they keep their
        // claims in this process. Refused before a grant or receipt is spent.
        if (clientOnlyMode()) {
          const refusal = clientOnlyRunRefusal({
            phone: mobilePromptGrantId !== undefined,
            delegated: delegation !== undefined,
            scheduled: payload.automationRun === true,
          })
          if (refusal !== null) throw new TurnRefusedInWindow(refusal)
        }
        if (delegation && sshTurnHosts?.runningThreadIds().includes(threadId) === true)
          throw new SshThreadRefused(SSH_THREAD_BUSY)
        if (mobilePromptGrantId !== undefined) {
          if (delegation) throw new IpcValidationError('Mobile prompts cannot delegate a subthread')
          const grant = mobilePromptGrants.consume(mobilePromptGrantId, {
            senderId,
            projectId,
            threadId,
            content: payload.userContent,
            messageId: display?.messageId,
          })
          // An expired, replayed or forged grant never falls through to the
          // ordinary renderer path. Holding the optimistic message lets the
          // user explicitly resend it through protected desktop review.
          if (!grant) return 'cancelled'
          try {
            const [thread, storedHistory] = await Promise.all([
              getProjectThread(projectId, threadId),
              loadAgentHistory(projectId, threadId),
            ])
            // Recover the same way admission froze it, so a rebuilt side
            // chat's parent prefix survives to dispatch.
            const currentHistory = grant.createsThread
              ? storedHistory
              : await protectedReviewHistory(storedHistory, thread, (id) =>
                  getProjectThread(projectId, id),
                )
            const protectedHistory = extendMobilePromptHistory(
              grant.history,
              currentHistory,
              grant.createsThread,
            )
            if (!protectedHistory) return 'cancelled'
            const optimistic =
              thread &&
              display?.messageId &&
              displaySnapshot &&
              hasProtectedPromptMessageAppend(senderId, projectId, threadId, display.messageId)
                ? thread.messages.find(
                    (message) =>
                      message.id === display.messageId &&
                      message.role === 'user' &&
                      protectedPromptMessageMatches(message, displaySnapshot, grant.content),
                  )
                : undefined
            // A phone grant is tied to a Main-minted transcript identity. If
            // that bubble was deleted, replaced or never durably appended,
            // inference must not recreate it under a fresh renderer ID.
            if (!optimistic) return 'cancelled'
            try {
              await agentDispatcher.dispatch({
                projectId,
                threadId,
                payload: {
                  userContent: grant.content,
                  invokedSkills: [],
                  priorTodos: [],
                  ...(grant.model !== undefined ? { model: grant.model } : {}),
                  turnTreeId: grant.id,
                  continuationBudgetUsed: 0,
                },
                protectedHistory,
                protectedPlan: grant.plan,
                protectedHumanStart: {
                  content: grant.content,
                  preserveOptimisticDisplay: true,
                  ...(optimistic.attachments !== undefined
                    ? {
                        attachments: reviewedTranscriptAttachments(
                          optimistic.attachments,
                          optimistic.content,
                          grant.content,
                        ),
                      }
                    : {}),
                  acceptMessageId: async (): Promise<string> => {
                    const messageId = await acceptExactReviewedUserMessage(projectId, threadId, {
                      message: optimistic,
                      claim: (): boolean =>
                        consumeProtectedPromptMessageAppend(
                          senderId,
                          projectId,
                          threadId,
                          optimistic.id,
                        ),
                    })
                    if (messageId === null) throw new ProtectedPromptAdmissionCancelledError()
                    return messageId
                  },
                },
              })
            } catch (error) {
              if (error instanceof ProtectedPromptAdmissionCancelledError) return 'cancelled'
              throw error
            }
          } finally {
            mobilePromptGrants.releaseTarget(grant.id)
          }
        } else if (delegation) {
          const promptGrantId = delegation.promptGrantId
          const delegatedContent =
            typeof payload.userContent === 'string' ? payload.userContent : undefined
          const delegatedMessageId = display?.messageId
          if (
            promptGrantId !== undefined &&
            delegatedContent !== undefined &&
            delegatedMessageId !== undefined
          ) {
            try {
              const dispatched = await agentDispatcher.dispatchProtectedWorktree(
                projectId,
                threadId,
                async () => {
                  if (!(await canDispatchSubthread(projectId, delegation.parentThreadId, threadId)))
                    return null
                  const grant = threadPromptDispatchGrants.consume(promptGrantId, {
                    senderId,
                    projectId,
                    parentThreadId: delegation.parentThreadId,
                    childThreadId: threadId,
                    content: delegatedContent,
                    messageId: delegatedMessageId,
                  })
                  if (!grant || typeof grant.payload.userContent !== 'string') return null
                  const grantContent = grant.payload.userContent
                  const [thread, protectedHistory] = await Promise.all([
                    getProjectThread(projectId, threadId),
                    loadAgentHistory(projectId, threadId),
                  ])
                  const optimistic =
                    thread &&
                    hasProtectedPromptMessageAppend(senderId, projectId, threadId, grant.messageId)
                      ? thread.messages.find(
                          (message) =>
                            message.id === grant.messageId &&
                            message.role === 'user' &&
                            protectedPromptMessageMatches(
                              message,
                              { content: grantContent },
                              grantContent,
                            ),
                        )
                      : undefined
                  if (!optimistic) return null
                  return {
                    projectId,
                    threadId,
                    payload: grant.payload,
                    protectedHistory,
                    protectedPlan: null,
                    protectedHumanStart: {
                      content: grant.payload.userContent,
                      preserveOptimisticDisplay: true as const,
                      acceptMessageId: async (): Promise<string> => {
                        const messageId = await acceptExactReviewedUserMessage(
                          projectId,
                          threadId,
                          {
                            message: optimistic,
                            requireLiveThreadIds: [delegation.parentThreadId],
                            claim: (): boolean =>
                              holdsSubthreadAuthorityNow(
                                projectId,
                                delegation.parentThreadId,
                                threadId,
                              ) &&
                              consumeProtectedPromptMessageAppend(
                                senderId,
                                projectId,
                                threadId,
                                optimistic.id,
                              ),
                          },
                        )
                        if (messageId === null) throw new ProtectedPromptAdmissionCancelledError()
                        return messageId
                      },
                    },
                  }
                },
              )
              if (dispatched) return
            } catch (error) {
              if (error instanceof ProtectedPromptAdmissionCancelledError) return 'cancelled'
              throw error
            }
            threadPromptDispatchGrants.revoke(promptGrantId)
          }
          try {
            const dispatched = await agentDispatcher.dispatchProtectedWorktree(
              projectId,
              threadId,
              async (): Promise<AgentDispatchRequest | null> => {
                if (!(await canDispatchSubthread(projectId, delegation.parentThreadId, threadId)))
                  return null
                const thread = await getProjectThread(projectId, threadId)
                const optimistic =
                  thread &&
                  display?.messageId &&
                  displaySnapshot &&
                  hasProtectedPromptMessageAppend(senderId, projectId, threadId, display.messageId)
                    ? thread.messages.find(
                        (message) =>
                          message.id === display.messageId &&
                          message.role === 'user' &&
                          protectedPromptMessageMatches(
                            message,
                            displaySnapshot,
                            payload.userContent,
                          ),
                      )
                    : undefined
                const protectedInputs = await freezeProtectedInputs(
                  projectId,
                  threadId,
                  thread ?? null,
                )
                const submission = await protectedPromptReview.review(win, {
                  projectId,
                  threadId,
                  content: payload.userContent,
                  ...(payload.model !== undefined ? { model: payload.model } : {}),
                  ...(optimistic?.attachments !== undefined
                    ? { attachments: optimistic.attachments }
                    : {}),
                  context: protectedPromptContext(payload, protectedInputs),
                  kind: 'human',
                })
                if (!submission || protectedPromptWasInterrupted(submission)) {
                  throw new ProtectedPromptAdmissionCancelledError()
                }
                const reviewedContent = withProtectedPromptText(
                  payload.userContent,
                  submission.text,
                )
                const preserveOptimisticDisplay =
                  optimistic !== undefined &&
                  protectedPromptSubmissionIsUnchanged(payload.userContent, submission)
                return {
                  ...request,
                  payload: { ...payload, userContent: reviewedContent },
                  protectedHistory: protectedInputs.history,
                  protectedPlan: protectedInputs.plan,
                  protectedHumanStart: {
                    content: reviewedContent,
                    ...(preserveOptimisticDisplay
                      ? { preserveOptimisticDisplay: true as const }
                      : {}),
                    ...(preserveOptimisticDisplay && optimistic.attachments !== undefined
                      ? {
                          attachments: reviewedTranscriptAttachments(
                            optimistic.attachments,
                            optimistic.content,
                            payload.userContent,
                          ),
                        }
                      : {}),
                    acceptMessageId: async (): Promise<string> => {
                      const messageId = await acceptAuthorizedReviewedUserMessage(
                        projectId,
                        threadId,
                        {
                          requireLiveThreadIds: [delegation.parentThreadId],
                          authorize: (): boolean =>
                            holdsSubthreadAuthorityNow(
                              projectId,
                              delegation.parentThreadId,
                              threadId,
                            ),
                          ...(optimistic
                            ? {
                                optimistic: {
                                  messageId: optimistic.id,
                                  claim: (): boolean =>
                                    consumeProtectedPromptMessageAppend(
                                      senderId,
                                      projectId,
                                      threadId,
                                      optimistic.id,
                                    ),
                                },
                              }
                            : {}),
                        },
                      )
                      if (messageId === null) throw new SubthreadPromptHeldError(threadId)
                      return messageId
                    },
                  },
                }
              },
            )
            if (!dispatched) throw new SubthreadPromptHeldError(threadId)
          } catch (error) {
            if (error instanceof ProtectedPromptAdmissionCancelledError) return 'cancelled'
            throw error
          }
        } else {
          const frozenScheduled =
            payload.automationRun === true ? frozenScheduledFirstTurn(payload) : null
          const scheduled =
            frozenScheduled !== null &&
            (await agentDispatcher.dispatchScheduled(
              {
                ...request,
                // Claim-time checks below prove this is the exact first prompt.
                // Freeze empty prior context; the scheduled prompt remains the
                // separately protected outgoing `userContent`.
                protectedHistory: [],
                protectedPlan: null,
              },
              async () => {
                const [thread, plan, meta, providerHistory] = await Promise.all([
                  getProjectThread(projectId, threadId),
                  getLatestThreadPlan(projectId, threadId),
                  getThreadMeta(projectId, threadId),
                  loadAgentHistory(projectId, threadId),
                ])
                if (
                  !thread ||
                  thread.messages.length !== 1 ||
                  thread.messages[0]?.role !== 'user' ||
                  thread.messages[0].content !== frozenScheduled.userContent ||
                  providerHistory.length !== 0 ||
                  plan !== null ||
                  !meta?.automation ||
                  !getAutomationService().ownsRunThread(projectId, threadId, meta.automation)
                )
                  return false
                return getAutomationService().claimRunGrant(
                  projectId,
                  threadId,
                  meta.automation,
                  frozenScheduled.userContent,
                  frozenScheduled.model,
                )
              },
            ))
          if (!scheduled) {
            const thread = await getProjectThread(projectId, threadId)
            const optimistic =
              thread &&
              display?.messageId &&
              displaySnapshot &&
              hasProtectedPromptMessageAppend(senderId, projectId, threadId, display.messageId)
                ? thread.messages.find(
                    (message) =>
                      message.id === display.messageId &&
                      message.role === 'user' &&
                      protectedPromptMessageMatches(message, displaySnapshot, payload.userContent),
                  )
                : undefined
            const protectedInputs = await freezeProtectedInputs(projectId, threadId, thread ?? null)
            // Default desktop Send does not show a second window. Machine,
            // delegated and recovery prompts still go through protected review.
            const submission = ordinarySendSkipsReview(
              payload.executionMode,
              protectedConfirmationsEnabled(),
            )
              ? unreviewedPromptSubmission(payload.userContent)
              : await protectedPromptReview.review(win, {
                  projectId,
                  threadId,
                  content: payload.userContent,
                  ...(payload.model !== undefined ? { model: payload.model } : {}),
                  ...(optimistic?.attachments !== undefined
                    ? { attachments: optimistic.attachments }
                    : {}),
                  context: protectedPromptContext(payload, protectedInputs),
                  kind: 'human',
                })
            if (!submission || protectedPromptWasInterrupted(submission)) return 'cancelled'
            const reviewedContent = withProtectedPromptText(payload.userContent, submission.text)
            const preserveOptimisticDisplay =
              optimistic !== undefined &&
              protectedPromptSubmissionIsUnchanged(payload.userContent, submission)
            const { automationRun: _automationRun, ...ordinaryPayload } = payload
            const attachments =
              preserveOptimisticDisplay && optimistic.attachments !== undefined
                ? reviewedTranscriptAttachments(
                    optimistic.attachments,
                    optimistic.content,
                    payload.userContent,
                  )
                : undefined
            // The bubble's one-use append receipt, claimed once: a host that
            // refuses the turn leaves the claim for the in-process run below,
            // and a turn refused outright gives it back for the next send.
            const receipt = optimisticReceipt(senderId, projectId, threadId, optimistic?.id)
            const claimOptimistic = receipt.claim
            const ranInHost = await runReviewedTurnInHost(projectId, threadId, rawPrompt, payload, {
              content: reviewedContent,
              history: protectedInputs.history,
              plan: protectedInputs.plan,
              ...(optimistic !== undefined && claimOptimistic()
                ? { optimisticMessageId: optimistic.id }
                : {}),
              ...(preserveOptimisticDisplay ? { preserveOptimisticDisplay: true as const } : {}),
              ...(attachments !== undefined ? { attachments } : {}),
            }).catch((error: unknown) => {
              if (error instanceof TurnRefusedInWindow || error instanceof AgentTurnBusyError)
                receipt.release()
              throw error
            })
            if (!ranInHost) {
              await agentDispatcher.dispatch({
                projectId,
                threadId,
                payload: { ...ordinaryPayload, userContent: reviewedContent },
                protectedHistory: protectedInputs.history,
                protectedPlan: protectedInputs.plan,
                protectedHumanStart: {
                  content: reviewedContent,
                  ...(preserveOptimisticDisplay
                    ? { preserveOptimisticDisplay: true as const }
                    : {}),
                  ...(attachments !== undefined ? { attachments } : {}),
                  acceptMessageId: () =>
                    acceptReviewedUserMessage(
                      projectId,
                      threadId,
                      optimistic ? { messageId: optimistic.id, claim: claimOptimistic } : undefined,
                    ),
                },
              })
            }
          }
        }
        await parkCompletedPullRequestWorktree(projectId, threadId).catch((error: unknown) => {
          console.warn('[worktree] Could not park PR-backed checkout:', error)
        })
        return undefined
      },
    )

    ipcMain.handle('agent:run-machine', async (event, requestArg: unknown) => {
      assertMainFrameSender(event, win)
      assertPrimaryMainWindow(event.sender)
      const request = parseIpcArgs(machineAgentRunSchema, [requestArg])
      const payload = parseAgentRunPayload(request.payload)
      const thread = await getProjectThread(request.projectId, request.threadId)
      const protectedInputs = await freezeProtectedInputs(
        request.projectId,
        request.threadId,
        thread ?? null,
      )
      const submission = await protectedPromptReview.review(win, {
        projectId: request.projectId,
        threadId: request.threadId,
        content: payload.userContent,
        ...(payload.model !== undefined ? { model: payload.model } : {}),
        ...(request.display.attachments !== undefined
          ? { attachments: request.display.attachments }
          : {}),
        context: protectedPromptContext(payload, protectedInputs),
        kind: 'machine',
      })
      if (!submission || protectedPromptWasInterrupted(submission)) return 'cancelled'
      const unchanged = protectedPromptSubmissionIsUnchanged(payload.userContent, submission)
      const result = await agentDispatcher.dispatchMachine({
        projectId: request.projectId,
        threadId: request.threadId,
        operationId: request.operationId,
        turnTreeId: request.turnTreeId,
        payload: {
          ...payload,
          userContent: withProtectedPromptText(payload.userContent, submission.text),
        },
        protectedHistory: protectedInputs.history,
        protectedPlan: protectedInputs.plan,
        canonicalPrompt: true,
        display: {
          ...request.display,
          content: submission.text,
          ...(unchanged && request.display.attachments !== undefined
            ? {
                attachments: reviewedTranscriptAttachments(
                  request.display.attachments,
                  request.display.content,
                  payload.userContent,
                ),
              }
            : {}),
        },
        // The renderer read model, reasoning and execution mode from the chat.
        payloadCarriesSelection: true,
      })
      if (result === 'completed') {
        await parkCompletedPullRequestWorktree(request.projectId, request.threadId).catch(
          (error: unknown) => {
            console.warn('[worktree] Could not park PR-backed checkout:', error)
          },
        )
      }
      return result
    })

    ipcMain.handle('agent:describe-images', async (event, ...rawArgs: unknown[]) => {
      assertMainFrameSender(event, win)
      const [projectId, threadId, model, userPrompt, images] = parseIpcArgs(
        describeImagesSchema,
        rawArgs,
      )
      return withAutomationBudget(projectId, threadId, () =>
        describeImagesForHandoff({ projectId, threadId, model, userPrompt, images }),
      )
    })

    ipcMain.handle(
      'agent:estimate-context',
      async (event, projectIdArg: unknown, threadIdArg: unknown, payloadJson: string) => {
        assertMainFrameSender(event, win)
        const projectId = parseIpcArgs(zProjectId, [projectIdArg])
        const threadId = parseIpcArgs(zThreadId, [threadIdArg])
        let rawPayload: unknown
        try {
          rawPayload = JSON.parse(payloadJson)
        } catch {
          throw new Error('agent:estimate-context: payload is not valid JSON')
        }
        const parsed = estimateContextPayloadSchema.safeParse(rawPayload)
        if (!parsed.success) {
          throw new Error('agent:estimate-context: payload failed validation')
        }
        const { draftText = '', invokedSkills = [], imageCount = 0, model } = parsed.data
        const priorMessages = await agentDispatcher.history(projectId, threadId)
        const meta = await getThreadMeta(projectId, threadId)
        // Estimate against this thread's own checkout, read without restoring
        // anything; never the window's workspace (#3958).
        const projectRoot = getProjectRoot(projectId)
        const executionRoot = (await inspectThreadCheckoutRoot(projectId, threadId)) ?? projectRoot
        return estimateContextBreakdown(registry, {
          projectId,
          roots: { projectRoot, executionRoot },
          draftText,
          invokedSkills,
          imageCount,
          priorMessages,
          ...(model !== undefined ? { model } : {}),
          deferredWorktree: meta ? isWorktreeDeferralPending(meta) : false,
        })
      },
    )

    // Opening a new chat drops the cached model catalogs so the next context
    // estimate re-fetches the provider's current window (e.g. an LM Studio model
    // reloaded with a different length, or an updated OpenRouter context limit).
    ipcMain.handle('agent:refresh-model-context', (event) => {
      assertMainFrameSender(event, win)
      invalidateLmStudioModelsCache()
      invalidateOpenRouterModelsCache()
      invalidateCursorCloudModelsCache()
    })

    ipcMain.handle('agent:attach-transcripts', async (event, ...args: unknown[]) => {
      assertMainFrameSender(event, win)
      assertPrimaryMainWindow(event.sender)
      const [projectId, threadIds] = parseIpcArgs(
        z.tuple([zProjectId, z.array(zThreadId).max(10000)]),
        args,
      )
      await transcriptWriter.attach(projectId, threadIds)
      foreignTurns.reattach(projectId, threadIds)
    })

    // A small-model label for a message main wrote. Main merges it into its own
    // copy so the window never writes over a newer one.
    ipcMain.handle(
      'threads:annotate-message',
      async (event, projectId: unknown, threadId: unknown, messageId: unknown, patch: unknown) => {
        assertMainFrameSender(event, win)
        const [pid, tid, mid, annotation] = parseIpcArgs(
          z.tuple([zProjectId, zThreadId, z.string().min(1).max(256), transcriptAnnotationSchema]),
          [projectId, threadId, messageId, patch],
        )
        await transcriptWriter.annotate(pid, tid, mid, {
          ...(annotation.commandSummary !== undefined
            ? { commandSummary: annotation.commandSummary }
            : {}),
          ...(annotation.toolSummary !== undefined ? { toolSummary: annotation.toolSummary } : {}),
          ...(annotation.runSummary !== undefined ? { runSummary: annotation.runSummary } : {}),
        })
      },
    )

    ipcMain.handle('agent:abort', (event, threadIdArg: unknown, reasonArg: unknown) => {
      assertMainFrameSender(event, win)
      assertPrimaryMainWindow(event.sender)
      const threadId = parseIpcArgs(zThreadId, [threadIdArg])
      const reason = z.literal('send_now').optional().parse(reasonArg)
      transcriptWriter.noteUserAbort(threadId, reason ?? 'stop')
      abortAgent(threadId, reason)
      // A turn a worker or the turn host runs stops there.
      if (foreignTurns.requestStop(threadId) || sshTurnHosts?.stop(threadId) === true) return
      // Also one the thread's agent started on its own in the host, or in an
      // SSH host's worker. Send-now keeps the host's approvals, so it reaches
      // only a turn sent there.
      if (reason !== 'send_now') {
        // A scheduled run the host fired while the app was closed stops there too.
        attachedHostLink()?.stop(threadId)
        sshTurnHosts?.stopAgent(threadId)
      } else if (turnHostLink?.runningThreadIds().includes(threadId)) turnHostLink.stop(threadId)
    })

    ipcMain.handle(
      'agent:steer',
      (
        event,
        projectIdArg: unknown,
        threadIdArg: unknown,
        messageIdArg: unknown,
        runIdArg: unknown,
      ) => {
        assertMainFrameSender(event, win)
        assertPrimaryMainWindow(event.sender)
        const projectId = parseIpcArgs(zProjectId, [projectIdArg])
        const threadId = parseIpcArgs(zThreadId, [threadIdArg])
        const messageId = z.string().min(1).max(200).parse(messageIdArg)
        const runId = parseIpcArgs(z.uuid(), [runIdArg])
        return steerNativeParent(projectId, threadId, messageId, runId, async (note) => {
          if (!hasProtectedPromptMessageAppend(event.sender.id, projectId, threadId, messageId))
            return null
          const submission = await protectedPromptReview.review(win, {
            projectId,
            threadId,
            content: note.text,
            model: note.model,
            kind: 'human',
            signal: note.signal,
            context: [
              {
                label: 'Action',
                value: 'Steer the current native turn after its complete tool batch',
              },
              { label: 'Active turn', value: note.runId },
              { label: 'Queued message', value: note.messageId },
              { label: 'Frozen revision', value: note.revision },
            ],
          })
          if (protectedPromptWasInterrupted(submission)) {
            return { state: 'interrupted', draft: submission.text }
          }
          return submission
            ? {
                text: submission.text,
                claim: (): boolean =>
                  consumeProtectedPromptMessageAppend(
                    event.sender.id,
                    projectId,
                    threadId,
                    messageId,
                  ),
              }
            : null
        })
      },
    )

    // Thread ids with a live in-process run, so a renderer that's just loaded a
    // project's threads can tell a genuinely still-running turn apart from a
    // persisted `status: 'running'` left over from a crash (#1406). A turn a
    // worker is still running for this profile counts as running here too.
    ipcMain.handle('agent:running-thread-ids', async (event) => {
      assertMainFrameSender(event, win)
      // A turn an SSH host kept since the last run counts once it is found.
      const [foreign] = await Promise.all([foreignTurns.discover(), sshTurnsAtLaunch])
      const onSshHosts = sshTurnHosts?.runningThreadIds() ?? []
      return [...new Set([...listRunningThreadIds(), ...foreign, ...onSshHosts])]
    })

    // Re-run just the post-turn review for a thread — the retry action on a
    // failed card — or run Copse Reviewer on demand. Both read the current
    // checkout, so a fixable failure (a mis-loaded local model, a transient
    // provider error) recovers without re-running the whole editing turn.
    const parseRetryPayload = (payloadJson: unknown): RetryOptions => {
      if (typeof payloadJson !== 'string') return {}
      let raw: unknown
      try {
        raw = JSON.parse(payloadJson)
      } catch {
        return {}
      }
      const parsed = retryReviewPayloadSchema.safeParse(raw)
      if (!parsed.success) return {}
      // Spread only the present keys: exactOptionalPropertyTypes rejects an
      // explicit `undefined` on RetryOptions' optional fields.
      return {
        ...(parsed.data.workingBrief !== undefined
          ? { workingBrief: parsed.data.workingBrief }
          : {}),
        ...(parsed.data.model !== undefined ? { model: parsed.data.model } : {}),
      }
    }
    const hydrateHistory = (projectId: string, threadId: string): Promise<LLMMessage[]> =>
      agentDispatcher.history(projectId, threadId)

    ipcMain.handle(
      'agent:retry-review',
      async (event, projectIdArg: unknown, threadIdArg: unknown, payload: unknown) => {
        assertMainFrameSender(event, win)
        assertPrimaryMainWindow(event.sender)
        const projectId = parseIpcArgs(zProjectId, [projectIdArg])
        const threadId = parseIpcArgs(zThreadId, [threadIdArg])
        await withAutomationBudget(projectId, threadId, async () => {
          const executionContext = await prepareThreadExecutionContext(
            projectId,
            threadId,
            agentHost,
          )
          if (!executionContext) return
          const prior = await hydrateHistory(projectId, threadId)
          await runWithThreadExecutionContext(executionContext, () =>
            runWithActiveRunIdentity(threadId, () =>
              retryPostTurnReview(threadId, prior, agentHost, registry, parseRetryPayload(payload)),
            ),
          )
        })
      },
    )

    // Copse Reviewer over the thread's changes: the Changes view's "Review"
    // and the "Review changes" bubble. Runs under the thread's execution
    // context like a turn, so the reviewer sees the thread's own checkout.
    // The run never passes through the dispatcher, so its report is written
    // into the thread's model history for the next turn to see (#2519).
    ipcMain.handle(
      'review:run',
      async (event, projectIdArg: unknown, threadIdArg: unknown, payload: unknown) => {
        assertMainFrameSender(event, win)
        assertPrimaryMainWindow(event.sender)
        const projectId = parseIpcArgs(zProjectId, [projectIdArg])
        const threadId = parseIpcArgs(zThreadId, [threadIdArg])
        await withAutomationBudget(projectId, threadId, async () => {
          const executionContext = await prepareThreadExecutionContext(
            projectId,
            threadId,
            agentHost,
          )
          if (!executionContext) return
          await runWithThreadExecutionContext(executionContext, () =>
            runWithActiveRunIdentity(threadId, () =>
              runReviewForThread(threadId, agentHost, parseRetryPayload(payload), (result) =>
                recordUserReview(projectId, threadId, result, {
                  loadHistory: loadAgentHistory,
                  saveHistory: saveAgentHistory,
                  loadThread: getProjectThread,
                  forgetHistory: (pid, tid) => {
                    agentDispatcher.forgetHistory(pid, tid)
                  },
                  withExclusiveHistory: (pid, tid, op) =>
                    agentDispatcher.withExclusiveHistory(pid, tid, op),
                }),
              ),
            ),
          )
        })
      },
    )

    // A dismissed finding stays dismissed: the knowledge store keeps one note
    // per dismissal, keyed by the finding's content-derived id, and the next
    // review marks that id dismissed again (P8). Restore deletes the note.
    ipcMain.handle('review:dismiss-finding', (event, findingArg: unknown) => {
      assertMainFrameSender(event, win)
      const finding = parseIpcArgs(reviewDismissalSchema, [findingArg])
      dismissReviewFinding(finding)
    })
    ipcMain.handle('review:restore-finding', (event, findingIdArg: unknown) => {
      assertMainFrameSender(event, win)
      const findingId = parseIpcArgs(reviewFindingIdSchema, [findingIdArg])
      restoreReviewFinding(findingId)
    })

    // Renderer helpers run outside the dispatcher. Re-establish their durable
    // thread allowance, including when they arrive after the main turn stopped.
    const withSuggestionBudget = async <T>(
      projectIdArg: unknown,
      threadIdArg: unknown,
      run: () => Promise<T>,
    ): Promise<T> => {
      const projectId = parseIpcArgs(zProjectId, [projectIdArg])
      const threadId = parseIpcArgs(zThreadId, [threadIdArg])
      if (!(await getProjectThread(projectId, threadId)))
        throw new Error('Unknown suggestion owner')
      return withAutomationBudget(projectId, threadId, run)
    }

    ipcMain.handle(
      'agent:suggest-title',
      (event, text: string, projectId: unknown, threadId: unknown) => {
        assertMainFrameSender(event, win)
        return withSuggestionBudget(projectId, threadId, () => suggestThreadTitle(text))
      },
    )

    ipcMain.handle(
      'agent:suggest-terminal-title',
      (event, text: string, projectId: unknown, threadId: unknown) => {
        assertMainFrameSender(event, win)
        // A project-only shell has no run owner. Missing/invalid ownership on a
        // thread shell is rejected rather than silently dropping its allowance.
        if (threadId === null) return suggestTerminalTitle(text)
        return withSuggestionBudget(projectId, threadId, () => suggestTerminalTitle(text))
      },
    )

    ipcMain.handle(
      'agent:suggest-command-summary',
      (event, commands: string[], projectId: unknown, threadId: unknown) => {
        assertMainFrameSender(event, win)
        return withSuggestionBudget(projectId, threadId, () => suggestCommandSummary(commands))
      },
    )

    ipcMain.handle(
      'agent:suggest-tool-turn-summary',
      (event, actions: string[], projectId: unknown, threadId: unknown) => {
        assertMainFrameSender(event, win)
        return withSuggestionBudget(projectId, threadId, () => suggestToolTurnSummary(actions))
      },
    )

    ipcMain.handle(
      'agent:suggest-follow-ups',
      async (event, projectIdArg: unknown, threadIdArg: unknown, contextJson: string) => {
        assertMainFrameSender(event, win)
        const projectId = parseIpcArgs(zProjectId, [projectIdArg])
        const threadId = parseIpcArgs(zThreadId, [threadIdArg])
        const context = safeJsonParse(contextJson, decodeWithSchema(followUpContextSchema))
        if (!context) {
          throw new Error('agent:suggest-follow-ups: context failed validation')
        }
        return withAutomationBudget(projectId, threadId, () =>
          suggestThreadFollowUps(projectId, threadId, context),
        )
      },
    )

    // The "Create PR" chip's first half: propose a body while the dialog is
    // open. Same guarded context shape as the follow-up bubbles above — it is
    // the same last-exchange payload, so it reuses the same schema rather than
    // opening a second, differently-bounded door for the same data.
    ipcMain.handle(
      'agent:suggest-pr-body',
      async (event, projectIdArg: unknown, threadIdArg: unknown, contextJson: string) => {
        assertMainFrameSender(event, win)
        const projectId = parseIpcArgs(zProjectId, [projectIdArg])
        const threadId = parseIpcArgs(zThreadId, [threadIdArg])
        const context = safeJsonParse(contextJson, decodeWithSchema(followUpContextSchema))
        if (!context) {
          throw new Error('agent:suggest-pr-body: context failed validation')
        }
        const { root } = await resolveThreadExecutionContext(projectId, threadId)
        return withAutomationBudget(projectId, threadId, () => suggestPrBody(context, root))
      },
    )

    ipcMain.handle(
      'agent:suggest-next-step',
      (event, contextJson: string, projectId: unknown, threadId: unknown) => {
        assertMainFrameSender(event, win)
        const context = safeJsonParse(contextJson, decodeWithSchema(followUpContextSchema))
        if (!context) {
          throw new Error('agent:suggest-next-step: context failed validation')
        }
        return withSuggestionBudget(projectId, threadId, () => suggestNextStep(context))
      },
    )

    // Every channel the renderer can invoke is registered by here, so it is now
    // safe to block on the probe. Both syncs read `isGhAvailable()`, which only
    // answers truthfully once this resolves — `createRegistry()` ran while the
    // probe was still out and saw a null (false) result, so this is the call
    // that actually exposes the `gh`-backed tools.
    //
    // The phase marker sits here rather than at the call above so it measures
    // what the probe still *costs* boot — the residual wait after handler
    // registration overlapped it — not its total duration.
    recordStartupPhase('tool-availability')
    await toolAvailability
    syncGhTools(registry)
    syncCiInvestigatorTools(registry)

    recordStartupPhase('skills-mcp')
    await skillsReady
    await agentsReady
    registerSkillTools(registry)
    await loadCustomTools(registry)

    recordStartupPhase('boot-complete')
    perfMark('main:boot-complete')
    // Counters accumulated during boot (per-IPC-channel totals, thread-store and
    // storage reads) are dumped at each boundary and reset, so the "boot" figures
    // and the later "switch" figures never blur together.
    perfDumpCounters('boot-complete')
    flushPerfTrace()
    // Print the boot timeline and flag any phase over its ceiling (#994). Every
    // expensive thing above scales with something CI does not have — profile
    // size, workspace size, MCP server count — so this is the one place the
    // number is observable on a real machine. Reported here, before the
    // background work below, so the timeline covers exactly the phases that
    // gated the boot.
    reportStartupBudget()

    // MCP connects in the background rather than gating boot. Each stdio server
    // is a process launch and each http server a network round trip, under a 30s
    // per-server connect timeout (CONNECT_TIMEOUT_MS) — awaited here, one slow or
    // unreachable server delayed the whole app for everyone.
    //
    // Tools arriving after boot is already a supported mode: `loadMcpServers` is
    // re-run from IPC whenever config or workspace trust changes, and it guards
    // that with a `loadGeneration` counter. The renderer already listens on
    // `mcp:status-changed`, so the UI fills in as servers land. (Under e2e this
    // is a no-op — `loadMcpServers` returns early there and never connects.)
    void loadMcpServers(registry)
      .catch((err: unknown) => {
        console.error('[mcp] initial server load failed:', err)
      })
      .finally(() => {
        if (!win.isDestroyed()) {
          win.webContents.send('mcp:status-changed', getMcpServerStatuses())
        }
        // Once the tools a cut-off turn may have been using are back, continue
        // the turns the last quit, update relaunch or crash ended, except
        // those a turn worker is still continuing.
        void Promise.all([foreignTurns.discover(), sshTurnsAtLaunch])
          .then(() => {
            const resume = defaultInterruptedTurnResumeDependencies(
              agentDispatcher,
              async (request) => {
                // A client-only app continues a turn only on an SSH host (below):
                // an SSH project's, or the machine a thread is placed on. One it
                // would continue here needs no review.
                if (
                  clientOnlyMode() &&
                  (sshTurnHosts === undefined ||
                    sshTurnPlaceOf(storageGet('projects'), request.projectId, request.threadId) ===
                      null)
                )
                  return null
                const thread = await getProjectThread(request.projectId, request.threadId)
                const protectedInputs = await freezeProtectedInputs(
                  request.projectId,
                  request.threadId,
                  thread ?? null,
                )
                // The continuation names no model or reasoning level. Fill them
                // from the thread's selection now and send them with the approved
                // request, so the turn runs on the model this review shows even if
                // the window changes the selection while the review waits.
                const bound = withReviewedSelection(
                  request,
                  await loadThreadSelection(request.projectId, request.threadId),
                )
                const { payload } = bound
                const submission = await protectedPromptReview.review(win, {
                  projectId: request.projectId,
                  threadId: request.threadId,
                  content: payload.userContent,
                  ...(payload.model !== undefined ? { model: payload.model } : {}),
                  context: protectedPromptContext(payload, protectedInputs),
                  kind: 'machine',
                })
                if (!submission || protectedPromptWasInterrupted(submission)) return null
                const unchanged = protectedPromptSubmissionIsUnchanged(
                  payload.userContent,
                  submission,
                )
                return {
                  ...bound,
                  payload: {
                    ...payload,
                    userContent: withProtectedPromptText(payload.userContent, submission.text),
                  },
                  protectedHistory: protectedInputs.history,
                  protectedPlan: protectedInputs.plan,
                  canonicalPrompt: true,
                  ...(unchanged ? {} : { display: { content: submission.text } }),
                }
              },
            )
            // Threads whose continuation either path below is handing on now,
            // so the other leaves them.
            const continuing = new Set<string>()
            const resumeDeps = {
              ...resume,
              isRunning: (threadId: string): boolean =>
                resume.isRunning(threadId) ||
                foreignTurns.isFollowing(threadId) ||
                sshTurnHosts?.runningThreadIds().includes(threadId) === true,
            }
            // An SSH project's continuation runs on its host, not here over SSH
            // (R8 step 5): null for a thread not on one, or one the host did not
            // take. Charged first to main's own ledger for the thread, as a turn
            // a coding agent started on its own is: the host's ledger is the
            // host's to keep, and this one decides (hooks plan decision 5).
            const continueOnHost = async (
              request: MachineAgentDispatchRequest,
              grant?: HostContinuationGrant,
            ): Promise<MachineDispatchResult | null> => {
              const turnHosts = sshTurnHosts
              const ssh =
                turnHosts === undefined
                  ? null
                  : sshTurnPlaceOf(storageGet('projects'), request.projectId, request.threadId)
              if (turnHosts === undefined || ssh === null) return null
              // Nothing runs a thread on its way back from a machine; a thread
              // placed on one never continues here (R10): that would fork it.
              if (ssh.comingBack) return 'cancelled'
              const orHere = ssh.placed ? 'cancelled' : null
              const freeze = async (): Promise<Awaited<ReturnType<typeof freezeProtectedInputs>>> =>
                freezeProtectedInputs(
                  request.projectId,
                  request.threadId,
                  await getProjectThread(request.projectId, request.threadId),
                )
              // What a person approved in protected review runs as they saw it;
              // otherwise the history is read once the host's copy is here.
              const reviewed =
                request.protectedHistory !== undefined && request.protectedPlan !== undefined
                  ? { history: request.protectedHistory, plan: request.protectedPlan }
                  : null
              const onHost = hostMachineDispatch(request, reviewed ?? (await freeze()))
              if (onHost === null) return orHere
              const claim = await agentDispatcher.claimAgentInitiatedTurn(
                request.projectId,
                request.threadId,
                { override: false },
              )
              if (claim.status !== 'granted') return 'budget-exhausted'
              try {
                const placement = await turnHosts.run(
                  ssh.hostId,
                  ssh.project,
                  request.threadId,
                  onHost.payload,
                  onHost.reviewed,
                  {
                    ...(await turnNeeds(
                      request.projectId,
                      request.threadId,
                      request.payload.model,
                    )),
                    sandbox: false,
                  },
                  {
                    continuation: grant ?? {},
                    ...(reviewed === null ? { freezeAfterSeed: freeze } : {}),
                  },
                )
                return placement === 'host' ? 'completed' : orHere
              } finally {
                await claim.release()
              }
            }
            // A turn an SSH host let go of unfinished (its worker was cut off),
            // which this app's note of it allows one continuation: on that host
            // only. One the host does not take is left for the user to continue.
            observeSshHostLetGo((projectId, threadId, grant) => {
              if (quitCleanupStarted || continuing.has(threadId)) return
              continuing.add(threadId)
              const onHost = {
                ...resumeDeps,
                dispatchMachine: async (
                  request: MachineAgentDispatchRequest,
                ): Promise<MachineDispatchResult> =>
                  quitCleanupStarted
                    ? 'cancelled'
                    : ((await continueOnHost(request, grant)) ?? 'cancelled'),
              }
              void continueAfterHostLetGo(onHost, projectId, threadId)
                .catch((error: unknown) => {
                  console.error('[resume] could not continue a turn its host let go of:', error)
                })
                .finally(() => {
                  continuing.delete(threadId)
                })
            })
            // The launch's own pass: an SSH thread's continuation goes to its
            // host too, and runs here as before only when the host cannot take it.
            // A thread a follow brought back in this run is left alone: whether
            // it gets a continuation was decided then, from the laptop's note.
            return resumeInterruptedTurns({
              ...resumeDeps,
              isRunning: (threadId) =>
                continuing.has(threadId) ||
                sshTurnHosts?.followedBack(threadId) === true ||
                resumeDeps.isRunning(threadId),
              dispatchMachine: async (request) => {
                if (continuing.has(request.threadId)) return 'observed'
                continuing.add(request.threadId)
                try {
                  // The resident host continues its own turns; a client-only
                  // app continues none here, and leaves them to the user.
                  return (
                    (await continueOnHost(request)) ??
                    (clientOnlyMode() ? 'cancelled' : await resumeDeps.dispatchMachine(request))
                  )
                } finally {
                  continuing.delete(request.threadId)
                }
              },
            })
          })
          .catch((error: unknown) => {
            // Let-gos stay queued: with the app unsure which threads a worker
            // continues, nothing is continued on its own.
            console.error('[resume] could not look for turns to continue:', error)
          })
      })
    disposeTerminal = disposeTerminalHandlers
    disposeVnc = disposeVncHandlers
    disposeSimulatorDesktop = disposeSimulatorDesktopHandlers
  })
  .catch(console.error)

let quitCleanupStarted = false
let quitCleanupFinished = false

/** How long a quit waits for stopped host turns to end, within `QUIT_CLEANUP_DEADLINE_MS`. */
const HOST_TURN_QUIT_DRAIN_MS = 10_000
let disposeTerminal: (() => void) | undefined
let disposeVnc: (() => Promise<void>) | undefined
let disposeSimulatorDesktop: (() => Promise<void>) | undefined
let disposeLongTaskWake: (() => void) | undefined
let disposeCiWatchConsumer: (() => void) | undefined
let disposeBackgroundProcessSupervisor: (() => void) | undefined
let disposeContainerRunSupervisor: (() => void) | undefined
let disposeDarkFactorySensor: (() => void) | undefined
let disposeTaskSupervisorEvents: (() => void) | undefined
let interruptTurnTranscripts: (() => Promise<void>) | undefined
let listActiveTurns: (() => HandOffTarget[]) | undefined
let stopFollowingForeignTurns: (() => void) | undefined
/** The line to the resident turn host, when `turnsRunInHost` is on. */
let turnHostLink: TurnHostLink | undefined
/**
 * A line to a host left running for schedules (R6 step 2), when `turnsRunInHost`
 * is off: it hands over what its runs wrote, and no turns are sent on it.
 */
let scheduleHostLink: TurnHostLink | undefined
/** The line to the profile's host, whichever mode attached it. */
function attachedHostLink(): TurnHostLink | undefined {
  return turnHostLink ?? scheduleHostLink
}
/** How to start the profile's host, for schedules after a quit the user chose. */
let scheduleHostLaunch: TurnHostLaunchDependencies | undefined
/**
 * Settles once a host already running at launch has answered `attach`, which
 * it does only after closing a phone listener it held while the app was
 * closed (R7 step 1), or once none answered.
 */
const mobileHostAnswered = Promise.withResolvers<undefined>()
/** SSH projects' turn hosts, when `sshTurnsRunOnHost` is on. */
let sshTurnHosts: SshTurnHosts | undefined
/** Settles once the turns SSH hosts kept since the last run wait for them. */
let sshTurnsAtLaunch: Promise<void> = Promise.resolve()

/**
 * Start a turn worker for each turn this quit cut off, so it continues now
 * rather than at the next launch (`docs/plans/local-turn-worker.md` W2). Runs
 * last, once the transcripts and the write queue have drained, so the worker
 * reads the history this process saved.
 */
function handOffInterruptedTurns(targets: readonly HandOffTarget[]): void {
  // A quit that installs an update leaves the turns to the next launch, which
  // runs the new version: a worker of this version must not run them while the
  // updater replaces the binary under it. The `hand-off` record still lets
  // that launch continue them.
  if (targets.length === 0 || !quitHandsOff || quitInstallsUpdate() || clientOnlyMode()) return
  handOffTurns(targets, {
    execPath: process.execPath,
    workerPath: turnWorkerPath(),
    userDataPath: app.getPath('userData'),
    // The same version the resident host is started with, Copse's own.
    appVersion: getElectronAppVersion(),
    packaged: app.isPackaged,
    env: process.env,
    log: (line) => {
      console.log(line)
    },
  })
}

async function cleanupBeforeQuit(): Promise<void> {
  // Read before anything below stops them.
  const handOff = listActiveTurns?.() ?? []
  // Turns in the resident host carry on through a quit that hands off, as a
  // detach. Any other quit (the setting off, a signal or fault, an unanswered
  // close, an update install) stops them as it stops in-process turns. A
  // client-only app's quit always detaches. A stopped host turn ends as a
  // quit-interrupted one (Retry on the next launch); the quit waits for its
  // commands to drain, as for in-process turns.
  const hostLink = turnHostLink
  const hostTurnsStopped = Promise.all([
    hostLink && !quitDetachesHostTurns()
      ? hostLink.stopAllForQuit(HOST_TURN_QUIT_DRAIN_MS)
      : undefined,
    // An SSH host's turns cannot go on without this app to make their model
    // calls: every quit stops them.
    sshTurnHosts?.stopAllForQuit(HOST_TURN_QUIT_DRAIN_MS),
  ])
  stopFollowingForeignTurns?.()
  const transcriptDrain = interruptTurnTranscripts?.()
  // Host-side default-branch fetches run in their own process group and would
  // outlive the app, leaving a partial scratch repository behind (#4407).
  const scratchFetchesAborted = abortScratchFetchesForQuit()
  setAgentInitiatedTurnAuthority(null)
  setAcpSessionElsewhere(null)
  stopAllAgentRuns()
  await stopAllForegroundShellProcesses()
  await hostTurnsStopped
  // Revoke input and inference synchronously, then await VM deletion within the quit deadline.
  await stopAllIsolatedDesktops().catch((error: unknown) => {
    console.error('[isolated-desktop] Shutdown VM cleanup failed:', error)
  })
  // Bounded: container removal goes through the engine CLI, and the quit
  // deadline must leave time for the steps below (persisted writes among them).
  // A container left behind exits once its link closes with this process,
  // unless a cell that escaped `vm` holds its runner (`code-cell-worker.ts`).
  await Promise.race([
    stopAllCodeCellContainers().catch((error: unknown) => {
      console.error('[code-mode] Shutdown container cleanup failed:', error)
    }),
    new Promise<void>((resolve) => setTimeout(resolve, 5_000).unref()),
  ])
  stopEventLoopWatchdog()
  perfMark('main:quit')
  perfDumpCounters('quit')
  flushPerfTrace()
  getAutomationService().stop()
  // After a quit the user chose, the profile's host fires the schedules (R6
  // step 2) and serves the paired phones (R7 step 1) until the app is back,
  // if the user asked. It waits for this process to be gone before either.
  if (
    quitAttended &&
    !quitInstallsUpdate() &&
    scheduleHostLaunch !== undefined &&
    hostLink?.ready !== true &&
    scheduleHostLink?.ready !== true &&
    (schedulesRunAfterQuit({
      setting: getSetting<unknown>(SCHEDULES_RUN_WHILE_CLOSED_SETTING, false),
      pluginEnabled: getPluginService().registry.isEnabled(AUTOMATIONS_PLUGIN_ID),
      hasEnabledSchedules: getAutomationService().hasEnabledSchedules(),
    }) ||
      mobileServedAfterQuit({
        setting: getSetting<unknown>(MOBILE_CONNECTED_WHILE_CLOSED_SETTING, false),
        companionEnabled: getMobileCompanionState().enabled,
      }))
  ) {
    startTurnHost(scheduleHostLaunch)
  }
  getBranchCiAutomationService().stop()
  await stopMobileCompanion()
  await stopPluginClientApi()
  disposeDarkFactorySensor?.()
  disposeDarkFactorySensor = undefined
  disposeTaskSupervisorEvents?.()
  disposeTaskSupervisorEvents = undefined
  // Container runs go on outside the app under the same rule as turns, and an
  // update quit stops them: the new version may not speak the old host's line.
  await getContainerRunService().stopAll(quitHandsOff && !quitInstallsUpdate())
  await cancelAllSupervisedBackgroundProcesses()
  await taskSupervisor.shutdown()
  // Open until here, so cancelling a host turn's background commands reached the host.
  hostLink?.close()
  scheduleHostLink?.close()
  disposeContainerRunSupervisor?.()
  disposeContainerRunSupervisor = undefined
  disposeBackgroundProcessSupervisor?.()
  disposeBackgroundProcessSupervisor = undefined
  disposeLongTaskWake?.()
  disposeLongTaskWake = undefined
  disposeCiWatchConsumer?.()
  disposeCiWatchConsumer = undefined
  await disposeAllAcpSessions()
  destroyAllTerminalSessions()
  stopAllBackgroundProcesses()
  disposeTerminal?.()
  disposeTerminal = undefined
  await disposeVnc?.()
  disposeVnc = undefined
  await disposeSimulatorDesktop?.()
  disposeSimulatorDesktop = undefined
  disposeDesktopControlService()
  closeAllWatchers()
  stopWorkspaceIndexWatcher()
  await clearSshWorkspaceFsCache()
  shutdownBrowserSession()
  await stopMachineService()
  await shutdownStaticPreviewServers()
  await scratchFetchesAborted
  await transcriptDrain
  await drainWriteQueue()
  handOffInterruptedTurns(handOff)
  // Reap the detached gortex daemon too — left running it accumulates multi-GB
  // graphs across sessions and OOM-kills the app on a later launch.
  await Promise.allSettled([shutdownMcpServers(), shutdownProjectSandbox(), stopGortexDaemon()])
}

app.on('before-quit', (event) => {
  const step = beforeQuitStep({ started: quitCleanupStarted, finished: quitCleanupFinished })
  if (step === 'let-through') return
  // A second quit during the cleanup (a signal, or the desktop shell going)
  // waits for it. Recomputing below would turn a quit the user chose into an
  // unattended one under a cleanup that reads those flags later.
  if (step === 'hold') {
    event.preventDefault()
    return
  }
  // Ask before anything below runs: the cleanup this handler starts is what
  // kills the in-flight turns the user is being warned about, so a prompt after
  // it would come too late to save them. Re-issues the quit once confirmed.
  if (deferQuitForCloseConfirmation(event)) return
  // The quit is going ahead. Only a quit the user confirmed hands its turns to
  // workers, and only with the setting on; otherwise the user chose to stop
  // them, so the next launch does not continue them (unless the updater asked).
  // A signal, a fault, or a close nobody answered (the renderer went away or
  // the prompt timed out) has nobody at the keyboard, so it stops them too.
  quitAttended = !unattendedQuit && !closeWentUnanswered()
  quitHandsOff = quitAttended && continuesTurnsAfterQuit(getSetting)
  const runEnded = recordRunEnd(quitHandsOff)
  beginMainWindowQuit()
  destroyAllTerminalSessions()
  stopAllBackgroundProcesses()
  stopLocalClassifierServers()
  // The hidden video-decoder window is not the main window, so nothing else
  // closes it — left open it would keep the app alive past the last quit.
  closeVideoDecoder()
  event.preventDefault()
  quitCleanupStarted = true
  // Asks Docker whether a machine still runs, so it waits (a few seconds at most) with the cleanup.
  const machineNotice = quitAttended
    ? noticeCopseMachinesOnQuit(app.getPath('userData')).catch((err: unknown) => {
        console.warn('[copse-machines] quit notice failed:', err)
      })
    : Promise.resolve()
  void runWithDeadline(
    async () => {
      await runEnded
      await Promise.all([machineNotice, cleanupBeforeQuit()])
    },
    QUIT_CLEANUP_DEADLINE_MS,
    {
      onError: (err) => {
        console.error('[shutdown] Cleanup failed:', err)
      },
      onTimeout: () => {
        console.error(
          `[shutdown] Cleanup exceeded ${String(QUIT_CLEANUP_DEADLINE_MS)}ms; exiting anyway`,
        )
      },
    },
  ).then((outcome) => {
    quitCleanupFinished = true
    // A cleanup that blew its deadline is still pending, so `app.quit()` would
    // hand control back to a teardown that has already proved it will not
    // finish. `app.exit` skips the lifecycle events entirely.
    if (outcome === 'timed-out') app.exit(0)
    else app.quit()
  })
})

app.on('will-quit', () => {
  closeThreadStoreIndexes()
})

function quitFromSignal(signal: NodeJS.Signals): void {
  console.log(`[shutdown] Received ${signal}; quitting`)
  // A signal is not a user at the keyboard — there is nobody to answer the
  // running-thread prompt, and blocking here would hang the shutdown. This is
  // load-bearing for SIGHUP in particular: the same hangup that delivers the
  // signal also kills the renderer, so the prompt would go to a window that can
  // never answer and the quit would stall for the full confirmation timeout.
  quitUnattended()
}

/**
 * Registering these is deferred to `whenReady` on purpose.
 *
 * Chromium installs its own handlers for INT/TERM/HUP during startup and
 * replaces libuv's, so a `process.on('SIG…')` bound at module scope is silently
 * discarded — measured on Electron 43: a top-level listener never runs, the
 * same listener bound after `whenReady` always does. The previous top-level
 * registration meant `quitFromSignal` had not run for any signal, and with it
 * the `approveClose()` above (issue #1911).
 *
 * SIGHUP is the one that matters for `make run`: closing the terminal hangs up
 * the pty and the kernel sends it to the whole foreground process group, so it
 * arrives here directly — nothing needs to forward it through make, pnpm or the
 * Electron CLI wrapper.
 */
function installSignalHandlers(): void {
  for (const signal of ['SIGHUP', 'SIGINT', 'SIGTERM'] as const) {
    process.on(signal, quitFromSignal)
  }
}
