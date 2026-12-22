import type { SettingsSnapshot, SettingsUpdate } from '@shared/settings-contract.ts'
import type {
  RemoteArtifactImageRequest,
  RemoteArtifactImageResult,
} from '@shared/remote-artifact-image.ts'
import type { RemoteArtifactDownloadRequest } from '@shared/remote-artifact-download.ts'
import type {
  AppRunOwner,
  AppRunSelection,
  AppRunAction,
  AppRunPlatform,
  AppRunDiscovery,
  AppRunDevice,
  AppRunOperation,
  AppRunSetupInput,
  AppRunSetupOptions,
} from '@shared/types/app-run.ts'
import type { SimulatorDesktopPresentation } from '@shared/types/simulator-desktop.ts'
import type { ClassifierClient } from '@copse/llm/classifiers/types.ts'
import type { LocalClassifierClient } from '@shared/local-classifiers.ts'
import type { EnvironmentSetupClient } from '@shared/environment-setup.ts'
import type {
  ContextBreakdown,
  MachineAgentRunRequest,
  MachineDispatchResult,
  NativeSteeringResult,
  StreamChunk,
  TranscriptStamp,
} from '@shared/types'
import type { AutoApprovalLevel } from '@shared/auto-approval.ts'
import type { RightPanelMode, ActiveDiff } from '@shared/types/state.ts'
import type { SkillSummary, SkillsSourcesResult } from '@shared/types/skills.ts'
import type { AgentsListResult } from '@shared/types/agents.ts'
import type {
  BundledSkillPluginSummary,
  CursorPluginSummary,
} from '@shared/types/cursor-plugins.ts'
import type {
  HooksListResult,
  HookRunDetail,
  HookTestRequest,
  HookTestResult,
} from '@shared/types/hooks.ts'
import type { PluginsListResult } from '@shared/types/plugins.ts'
import type {
  PluginInstallCommitResult,
  PluginInstallRecord,
  PluginInstallReview,
  PluginRollbackResult,
  PluginUninstallResult,
} from '@shared/types/plugin-installs.ts'
import type {
  AutomationFailureCode,
  AutomationPermissionOption,
  AutomationPreparationInput,
  AutomationPreparationReview,
  AutomationSchedule,
  AutomationScheduleInput,
  AutomationCleanupResult,
  AutomationSchedulerHealth,
  AutomationTriggerEvent,
  BranchCiAutomation,
  BranchCiAutomationInput,
  EventAutomationTriggerInput,
  EventDeliverySummary,
  EventMatchPreview,
} from '@shared/types/automations.ts'
import type {
  AppleConfigureInput,
  AppleDestination,
  AppleExecuteInput,
  AppleOperation,
  AppleOperationInput,
  AppleOperationLogPage,
  AppleProjectDetection,
  AppleProjectState,
  AppleProjectSuggestion,
  AppleSelection,
  AppleSuggestionAnswer,
} from '@shared/types/apple-development.ts'
import type { ProjectInstructionSummary } from '@shared/types/instructions.ts'
import type { SupervisedTaskSummary } from '@shared/types/supervised-task.ts'
import type { CursorRuleSummary } from '@shared/types/cursor-rules.ts'
import type {
  GitCommittedChanges,
  GitFileDiff,
  GitStatusResult,
  GitLineSelection,
  GitStageResult,
  ThreadChangeSummary,
  GitBranchStatus,
  ThreadWorktreeAttachment,
  ThreadWorktreeReattachResult,
  GitPromptState,
  GitBranchInfo,
  SessionBackup,
  GhCliStatus,
  GhPrChecksState,
  GhPrDetails,
  GhPrFileDiff,
  GhPrSummary,
  PrActionResult,
  PrComposerCreateRequest,
  PrCreateResult,
} from '@shared/types/git.ts'
import type {
  McpServerStatus,
  CuratedMcpServerStatus,
  DeclaredMcpServer,
} from '@shared/types/mcp.ts'
import type {
  McpUserServerInput,
  McpUserServerList,
  McpUserServerSaveResult,
} from '@shared/types/mcp-user-servers.ts'
import type {
  ToolPermissionCatalog,
  ToolPermissionReset,
  ToolPermissionUpdate,
} from '@shared/types/tool-permissions.ts'
import type { RemoteAgentPrIndexEntry } from '@shared/remote-agent-link.ts'
import type {
  CanvasArtefact,
  CanvasArtefactIdentity,
  CanvasArtefactSummary,
} from '@shared/types/canvas.ts'
import type { FollowUpSuggestion } from '@shared/follow-ups/types.ts'
import type {
  ExtraProvider,
  ExtraProviderModel,
  StoredExtraProvider,
} from '@copse/llm/extra-providers.ts'
import type { DetectedAcpAgent } from '@shared/acp-known-agents.ts'
import type { AcpAgentProbe, AcpAuthStatus, AcpAutoSetupResult } from '@shared/types/acp.ts'
import type { ExternalEditorList } from '@shared/types/editors.ts'
import type {
  PreparedThreadCheckout,
  ThreadBaseFallback,
  ThreadCheckoutPreview,
  ThreadWorktree,
  ThreadWorktreeChoice,
  WorktreeInventoryEntry,
  WorktreePackageCleanupResult,
  WorktreeRemovalResult,
  WorktreeSizeResult,
} from '@shared/types/worktree.ts'
import type { GuardedYoloState } from '@shared/types/guarded-yolo.ts'
import type {
  ContainerModelVerdict,
  ContainerRunProgress,
  ContainerRunRequest,
} from '@shared/types/container-run.ts'
import type { PluginBrowserTabRequest } from '@shared/types/plugin-browser.ts'
import type { BrowserImageShare, BrowserTextShare } from '@shared/types/browser-share.ts'
import type { DesignPickResult, DesignTheme } from '@shared/browser-design-mode.ts'
import type {
  VncConnection,
  VncDiscoveryHost,
  VncNearbyServer,
  VncSshHostResolution,
  VncStatusEvent,
  VncTarget,
} from '@shared/types/vnc.ts'
import type {
  SimulatorDesktopConnection,
  SimulatorDesktopDevice,
  SimulatorDesktopFrame,
  SimulatorDesktopInput,
  SimulatorDesktopStatusEvent,
} from '@shared/types/simulator-desktop.ts'

export type { DetectedAcpAgent }

/** Fixed cloud providers with a user-supplied API key (presets/customs use slugs). */
export type ApiKeyProvider =
  | 'anthropic'
  | 'openai'
  | 'cursor'
  | 'openrouter'
  | 'mistral'
  | 'gemini'
  | 'deepseek'

export type { ExtraProvider, ExtraProviderModel, StoredExtraProvider }

/** A provider API key discovered in the environment, masked for display. */
export interface DetectedEnvKey {
  /** Provider slug (e.g. `anthropic`, `lmstudio`). */
  provider: string
  /** The environment variable it was read from (e.g. `ANTHROPIC_API_KEY`). */
  envVar: string
  /** Where it was found: `environment` or a shell file label (e.g. `~/.zshrc`). */
  source: string
  /** Masked preview of the key — the raw value never crosses IPC. */
  masked: string
  /** Whether a key for this provider is already saved in Settings. */
  alreadyConfigured: boolean
}

export interface ApiClient {
  clientActions: {
    claim: (id: string) => Promise<boolean>
    publish: (offer: import('@shared/client-actions.ts').ClientActionOffer | null) => Promise<void>
    onInvoke: (
      handler: (command: import('@shared/client-actions.ts').ClientActionCommand) => void,
    ) => () => void
    reply: (id: string, accepted: boolean) => Promise<void>
  }
  threadPrompts: {
    activateGrant: (id: string, messageId: string) => Promise<'activated' | 'rejected'>
    canDispatch: (projectId: string, parentId: string, childId: string) => Promise<boolean>
    canSubmit: (id: string) => Promise<boolean>
    revokeAccess: (threadId: string, access: 'read' | 'send' | 'orchestrate') => Promise<void>
    onPrompt: (
      handler: (command: import('@shared/thread-prompt.ts').ThreadPromptCommand) => void,
    ) => () => void
    reply: (
      id: string,
      result: import('@shared/thread-prompt.ts').ThreadPromptResult,
    ) => Promise<void>
  }
  remote: {
    /** Publish the desktop-owned live view to authenticated remote clients. */
    publish: (view: import('@shared/remote-interface.ts').RemoteView) => Promise<void>
    /** The threads remote clients are showing; only these are published with transcripts. */
    watched: () => Promise<import('@shared/remote-interface.ts').RemoteWatchedThread[]>
    onWatchedChanged: (
      handler: (watched: import('@shared/remote-interface.ts').RemoteWatchedThread[]) => void,
    ) => () => void
  }
  chatGptPlan: import('@shared/types/chatgpt-plan.ts').ChatGptPlanClient
  mobile: {
    getState: () => Promise<import('@shared/types/mobile-companion.ts').MobileCompanionState>
    onStateChanged: (
      handler: (state: import('@shared/types/mobile-companion.ts').MobileCompanionState) => void,
    ) => () => void
    enable: (address: string) => Promise<void>
    disable: () => Promise<void>
    setDeviceAccess: (
      id: string,
      access: import('@shared/types/mobile-companion.ts').MobileCompanionAccess,
      rootTrusted?: boolean,
    ) => Promise<void>
    revokeDevice: (id: string) => Promise<void>
    respondPairing: (
      decision: import('@shared/types/mobile-companion.ts').MobileCompanionAccess | 'deny',
      code: string,
      pairingId: string,
      rootTrusted?: boolean,
    ) => Promise<void>
    revealCertificate: () => Promise<void>
    /** Redeem an invite for this Mac's publicly trusted name; progress arrives as state. */
    registerName: (invite: string) => Promise<void>
    /** Delete this Mac's name from the names service and forget its device key. */
    removeName: () => Promise<void>
    recheckNameDns: () => Promise<void>
    /** Choose whether phones paired at copse.me reach this Mac through the Copse relay. */
    setRelayEnabled: (enabled: boolean) => Promise<void>
    /** Show a one-time code that adds this Mac to a copse.me account; it arrives as state. */
    createShellPairing: () => Promise<void>
    clearShellPairing: () => Promise<void>
    onChat: (
      handler: (command: import('@shared/mobile-chat.ts').MobileChatCommand) => void,
    ) => () => void
    reply: (id: string, result: import('@shared/mobile-chat.ts').MobileChatResult) => Promise<void>
  }
  windowState: {
    getNavigation: () => Promise<import('@shared/types/main-window.ts').MainWindowNavigation>
    setNavigation: (
      navigation: import('@shared/types/main-window.ts').MainWindowNavigation,
    ) => Promise<void>
    /** The Browser pane's tabs as this window last left them, if any. */
    getBrowserSession: () => Promise<
      import('@shared/types/main-window.ts').BrowserPaneSession | null
    >
    setBrowserSession: (
      session: import('@shared/types/main-window.ts').BrowserPaneSession,
    ) => Promise<void>
  }
  workspace: {
    open: () => Promise<string | null>
    get: () => Promise<string | null>
    set: (root: string, sshHost?: string) => Promise<string>
    isTrusted: () => Promise<boolean>
    /** With `expectedRoot`, refuses unless that is still the window's workspace. */
    setTrusted: (trusted: boolean, expectedRoot?: string) => Promise<McpServerStatus[]>
    /** Trust the project an open shell prompt offered; leaves the prompt unanswered. */
    trustFromApproval: (approvalId: string) => Promise<true>
    /** The offered project's name and `sandbox: false` hooks, or null once the prompt is gone. */
    trustOfferDetails: (approvalId: string) => Promise<{
      name: string
      unsandboxedHooks: { event: string; command: string }[]
    } | null>
    /** Hooks of `root` (default: the window's workspace) that declare `sandbox: false`. */
    unsandboxedProjectHooks: (root?: string) => Promise<{ event: string; command: string }[]>
    createNewProject: (name: string, parentDir: string) => Promise<string>
    pickParentDirectory: () => Promise<string | null>
    getHomeDirectory: () => Promise<string>
    onOpened: (handler: (root: string) => void) => () => void
  }
  browser: {
    workspaceFileUrl: (projectId: string, threadId: string, path: string) => Promise<string>
    onOpenTab: (handler: (url: string, partition?: string) => void) => () => void
    onShowTab?: (handler: (url: string, partition?: string) => void) => () => void
    /** A preview server served a file that just changed on disk. */
    onPreviewStale?: (handler: (origin: string) => void) => () => void
    /** A main-frame navigation was denied by the browser network policy — a
     * cancelled `webRequest` never reaches the guest as `did-fail-load`, so the
     * main process reports it explicitly instead. */
    onNavigationBlocked?: (handler: (webContentsId: number, url: string) => void) => () => void
    sharePageText: (webContentsId: number) => Promise<void>
    shareScreenshot: (webContentsId: number) => Promise<void>
    /**
     * Screenshot the tab and hand the PNG back to the caller instead of
     * attaching it; the annotation layer composes its marks on top first.
     */
    captureScreenshot: (webContentsId: number) => Promise<BrowserImageShare>
    /**
     * Stream the tab's painted frames (JPEG) to `onRecordingFrame` until
     * stopped. Absent on hosts without a main-process guest (demo/site).
     */
    startRecording?: (webContentsId: number) => Promise<void>
    stopRecording?: (webContentsId: number) => Promise<void>
    onRecordingFrame?: (handler: (webContentsId: number, jpeg: Uint8Array) => void) => () => void
    /** The screencast stopped on its own — the tab closed or a debugger took over. */
    onRecordingEnded?: (handler: (webContentsId: number, reason: string) => void) => () => void
    /**
     * The guest's scroll offsets in CSS pixels, or null when the guest could
     * not answer. The page-anchored annotation overlay re-reads this while the
     * user scrolls so marks track the content.
     */
    scrollPosition: (webContentsId: number) => Promise<{ x: number; y: number } | null>
    /**
     * Design mode: wait for the user to click one element in the tab and
     * report it (markup, computed style, crop, source location when the page
     * exposes one). Absent on hosts without a main-process guest (demo/site).
     */
    designPick?: (webContentsId: number, theme: DesignTheme) => Promise<DesignPickResult>
    /** End an in-flight {@link designPick}; it resolves `cancelled`. */
    designCancel?: (webContentsId: number) => Promise<void>
    /** Outline the pinned elements (by `pickId`, in tray order); `[]` clears. */
    designMarkers?: (webContentsId: number, pickIds: number[], theme: DesignTheme) => Promise<void>
    /** Print the tab to a PDF the user picks; resolves null when cancelled. */
    exportPdf: (webContentsId: number) => Promise<string | null>
    /** Download the current live browser page as HTML. */
    exportPage: (webContentsId: number) => Promise<string | null>
    /** Download an HTML canvas artefact as a self-contained document. */
    exportArtefact: (
      artefact: Pick<CanvasArtefact, 'title' | 'mimeType' | 'body'>,
    ) => Promise<string | null>
    onShareText: (handler: (share: BrowserTextShare) => void) => () => void
    onShareImage: (handler: (share: BrowserImageShare) => void) => () => void
    onPluginTabRequest: (
      handler: (
        request: PluginBrowserTabRequest,
      ) => Promise<{ tabId: string; webContentsId: number }>,
    ) => () => void
  }
  security: {
    getGuardedYolo: (threadId: string) => Promise<GuardedYoloState>
    getContextPermissions: (
      projectId: string,
      threadId: string,
      projectRoot: string,
    ) => Promise<import('@shared/types/context-permissions.ts').ContextPermissionSnapshot>
    /** Revoke saved local-port consent for this thread's project. Running tasks must be stopped separately. */
    revokeProjectPortBinding: (projectId: string, threadId: string) => Promise<void>
    enableGuardedYolo: (threadId: string) => Promise<GuardedYoloState>
    disableGuardedYolo: (threadId: string) => Promise<GuardedYoloState>
    onGuardedYoloChanged: (handler: (state: GuardedYoloState) => void) => () => void
  }
  container: {
    runThread: (request: ContainerRunRequest) => Promise<ContainerRunProgress>
    getRun: (threadId: string) => Promise<ContainerRunProgress | null>
    /** Stop a live run; closing the dialog does not. Resolves to the run's snapshot. */
    stopRun: (threadId: string) => Promise<ContainerRunProgress | null>
    /** Answer the run's questions in this window, or stop answering them. */
    attendRun: (threadId: string, on: boolean) => Promise<ContainerRunProgress | null>
    /** A follow-up for a live run's next turn; true once the guest took it. */
    followUpRun: (threadId: string, text: string) => Promise<boolean>
    /**
     * Cherry-pick a finished run's commits onto the thread's checkout, so the
     * thread continues from them (decision A13). Resolves to what was applied
     * and how many of the run's commits the checkout already had.
     */
    adoptRun: (
      projectId: string,
      threadId: string,
      runtimeId: string,
    ) => Promise<{ applied: string[]; alreadyApplied: number }>
    /** Per model: why it cannot run in a container, or null when it can. */
    modelAvailability: (models: string[]) => Promise<Record<string, ContainerModelVerdict>>
    onRunChanged: (handler: (progress: ContainerRunProgress) => void) => () => void
  }
  fs: {
    readFile: (projectId: string, threadId: string, path: string) => Promise<string>
    /** A contained image preview, capped at 15 MiB and encoded as a data URL. */
    readImage: (projectId: string, threadId: string, path: string) => Promise<string>
    writeFile: (projectId: string, threadId: string, path: string, content: string) => Promise<void>
    readdir: (projectId: string, threadId: string, path: string) => Promise<string[]>
    listDir: (
      projectId: string,
      threadId: string,
      path: string,
    ) => Promise<{ name: string; isDir: boolean }[]>
    watch: (projectId: string, threadId: string, path: string) => Promise<void>
    unwatch: (projectId: string, threadId: string, path: string) => Promise<void>
    onChanged: (
      handler: (projectId: string, threadId: string, path: string, content: string | null) => void,
    ) => () => void
  }
  agent: {
    /**
     * Start a turn. A delegated machine prompt also carries Main's one-use,
     * exact command grant. Main rechecks parent ownership at dispatch; missing
     * or altered grants use protected human review instead.
     */
    run: (
      projectId: string,
      threadId: string,
      prompt: string,
      delegation?: import('@shared/thread-prompt.ts').SubthreadRunDelegation,
      display?: import('@shared/types').ProtectedHumanTurnDisplay,
      /** Opaque one-use authority minted by authenticated Mobile Companion input. */
      mobilePromptGrantId?: string,
    ) => Promise<unknown>
    runMachine: (request: MachineAgentRunRequest) => Promise<MachineDispatchResult>
    describeImages: (
      projectId: string,
      threadId: string,
      model: string,
      userPrompt: string,
      images: string[],
    ) => Promise<{ text: string }>
    prepareCheckout: (
      projectId: string,
      threadId: string,
      prompt: string,
      choice: ThreadWorktreeChoice,
      model?: string,
      /** Branch the blank-thread footer picker selected to start from. */
      baseBranch?: string,
      /** Where to start when `baseBranch` is absent; main defaults to `default-branch`. */
      baseFallback?: ThreadBaseFallback,
    ) => Promise<PreparedThreadCheckout>
    renameCheckoutBranch: (
      projectId: string,
      threadId: string,
      title: string,
    ) => Promise<ThreadWorktree | null>
    previewCheckout: (
      projectId: string,
      choice: ThreadWorktreeChoice,
      model?: string,
    ) => Promise<ThreadCheckoutPreview>
    /** Drop cached default-branch resolutions so a retry re-reads git config. */
    resetDefaultBranchCache: () => Promise<void>
    estimateContext: (
      projectId: string,
      threadId: string,
      payload: string,
    ) => Promise<ContextBreakdown>
    abort: (threadId: string, reason?: 'send_now') => Promise<void>
    steer: (
      projectId: string,
      threadId: string,
      messageId: string,
      runId: string,
    ) => Promise<NativeSteeringResult>
    runningThreadIds: () => Promise<string[]>
    retryReview: (projectId: string, threadId: string, payload: string) => Promise<void>
    refreshModelContext: () => Promise<void>
    suggestTitle: (text: string, projectId: string, threadId: string) => Promise<string | null>
    suggestTerminalTitle: (
      text: string,
      projectId: string | null,
      threadId: string | null,
    ) => Promise<string | null>
    suggestCommandSummary: (
      commands: string[],
      projectId: string,
      threadId: string,
    ) => Promise<string | null>
    suggestToolTurnSummary: (
      actions: string[],
      projectId: string,
      threadId: string,
    ) => Promise<string | null>
    suggestFollowUps: (
      projectId: string,
      threadId: string,
      contextJson: string,
    ) => Promise<FollowUpSuggestion[]>
    /**
     * Proposed pull-request body for the "Create PR" dialog, so the description
     * is written while the user reads the dialog rather than after they confirm.
     * Null when no small-tasks model is configured — the field stays empty and
     * the PR is not blocked on it.
     */
    suggestPrBody: (
      projectId: string,
      threadId: string,
      contextJson: string,
    ) => Promise<string | null>
    /** Tab-completable next step for the composer placeholder; null = no obvious step. */
    suggestNextStep: (
      contextJson: string,
      projectId: string,
      threadId: string,
    ) => Promise<string | null>
    /**
     * `stamp` is present when main has already persisted this chunk's turn; the
     * window then draws it with main's message ids and writes nothing itself.
     */
    replayPendingDecisions: () => Promise<void>
    attachTranscripts: (projectId: string, threadIds: string[]) => Promise<void>
    onTranscriptSnapshot: (
      handler: (snapshot: import('@shared/types').TranscriptSnapshot) => void,
    ) => () => void
    onChunk: (
      handler: (threadId: string, chunk: StreamChunk, stamp?: TranscriptStamp) => void,
    ) => () => void
    onApprovalRequest: (
      handler: (req: {
        id: string
        threadId?: string
        title: string
        body: string
        bodyMarkdown?: string
        bodyAdvice?: string
        bodyFooter?: string
        type: string
        allowRemember?: boolean
        rememberLabel?: string
        rememberDefault?: boolean
        rememberSubject?: string
        approveLabel?: string
        collapseDetails?: boolean
        approveOnceLabel?: string
        protectedGrantReview?: boolean
        showWhileSettingsOpen?: boolean
        /** Interrupt ordinary batches and require a separate decision. */
        standalone?: boolean
        allowTurnTreeLease?: boolean
        turnTreeLeaseLabel?: string
        turnTreeLeaseDefault?: boolean
        turnTreeLeaseSubject?: string
        /** Workspace trust is the only reason this shell prompt is asking. */
        workspaceTrustOffer?: { root: string }
      }) => void,
    ) => () => void
    onApprovalCancelled: (handler: (req: { id: string }) => void) => () => void
    onAskUserRequest: (
      handler: (req: {
        id: string
        threadId?: string
        questions: import('@copse/agent/ask-user-format.ts').AskUserQuestion[]
        presentation?: import('@shared/types/ask-user.ts').AskUserActionsPresentation
      }) => void,
    ) => () => void
    onAskUserCancelled: (handler: (req: { id: string }) => void) => () => void
    onShellOutput: (handler: (data: string, toolCallId: string | null) => void) => () => void
    onRefreshContextEstimate: (handler: () => void) => () => void
    /**
     * An async hook's `queueMessage` output (decision 4), bridged from the host.
     * The renderer lands it in the thread's pending queue with origin + epoch;
     * a stale-epoch send-now is downgraded to held (decision 16).
     */
    onHookQueueMessage: (
      handler: (payload: import('@shared/types/hooks.ts').HookQueueMessagePayload) => void,
    ) => () => void
  }
  diff: {
    approve: (projectId: string, threadId: string, path: string) => Promise<void>
    reject: (projectId: string, threadId: string, path: string) => Promise<void>
    approveAll: (projectId: string, threadId: string) => Promise<void>
    rejectAll: (projectId: string, threadId: string) => Promise<void>
    content: (projectId: string, threadId: string, path: string) => Promise<ActiveDiff | null>
    /** Current proposed-diff queue for this thread — the pull counterpart to `onQueued`. */
    queue: (
      projectId: string,
      threadId: string,
    ) => Promise<import('@shared/types/state.ts').StagedDiffEntry[]>
    onShowDiff: (
      handler: (
        projectId: string,
        threadId: string,
        path: string,
        before: string,
        after: string,
        lang: string,
      ) => void,
    ) => () => void
    onQueued: (
      handler: (
        projectId: string,
        threadId: string,
        entries: { path: string; language: string }[],
      ) => void,
    ) => () => void
    onConflict: (
      handler: (projectId: string, threadId: string, paths: string[]) => void,
    ) => () => void
  }
  approval: {
    respond: (
      id: string,
      approved: boolean,
      remember?: boolean,
      grantScope?: 'once' | 'turn-tree',
    ) => Promise<void>
    /** Open the isolated desktop shell chooser; this method cannot grant permission. */
    openProtected: (id: string) => Promise<undefined | 'deferred'>
  }
  /** Copse Reviewer: the app shell of `@copse/review` (docs/plans/copse-reviewer.md). */
  review: {
    /**
     * Review the thread's changes on demand — the Changes view's "Review" and
     * the "Review changes" bubble. Emits `review_report` chunks on the thread's
     * stream, bracketed with a `done`; the payload mirrors `retryReview`'s.
     */
    run: (projectId: string, threadId: string, payload: string) => Promise<void>
    /** Persist a finding's dismissal (knowledge store, per project) so it stays dismissed. */
    dismissFinding: (finding: {
      findingId: string
      path: string
      claim: string
      class: string
    }) => Promise<void>
    /** Drop a persisted dismissal so the finding shows again. */
    restoreFinding: (findingId: string) => Promise<void>
  }
  ask: {
    respond: (id: string, answers: string[]) => Promise<void>
  }
  alerts: {
    threadFinished: (threadId: string, title: string) => Promise<void>
    /**
     * A system notification about a thread was clicked: open it. `projectId` is
     * the thread store's owner, or null when main could not resolve one.
     * Returns an unsubscribe.
     */
    onOpenThread: (
      handler: (target: { threadId: string; projectId: string | null }) => void,
    ) => () => void
  }
  deepLinks: {
    ready: () => Promise<void>
    onOpenThread: (
      handler: (target: { threadId: string; projectId: string | null }) => void,
    ) => () => void
  }
  sshPrompt: {
    onDismissed: (handler: (id: string) => void) => () => void
    respond: (id: string, value: string, remember?: boolean) => Promise<void>
    onRequest: (
      handler: (req: {
        id: string
        prompt: string
        kind: 'confirm' | 'secret'
        canRememberOnDevice: boolean
      }) => void,
    ) => () => void
  }
  updatePrompt: {
    respond: (id: string, buttonIndex: number) => Promise<void>
    onRequest: (
      handler: (req: {
        id: string
        message: string
        detail?: string
        changelog?: { version: string; notes: string }[]
        changelogUrl?: string
        buttons: string[]
        defaultIndex?: number
        cancelIndex?: number
      }) => void,
    ) => () => void
    onDevNotice: (handler: () => void) => () => void
  }
  closeConfirm: {
    respond: (id: string, confirmed: boolean) => Promise<void>
    onRequest: (
      handler: (req: {
        id: string
        continuesAfterQuit?: boolean
        containerRunThreads?: string[]
        stoppingThreads?: string[]
      }) => void,
    ) => () => void
  }
  sshWorkspace: {
    listHosts: () => Promise<import('@shared/types/ssh-workspace.ts').SshWorkspaceHost[]>
    listConfigAliases: () => Promise<import('@shared/types/ssh-workspace.ts').SshWorkspaceHost[]>
    getStates: () => Promise<import('@shared/types/ssh-workspace.ts').SshConnectionState[]>
    listCredentialHostIds: () => Promise<string[]>
    forgetCredentials: (hostId: string) => Promise<void>
    /** Providers this host has a key of its own for; the keys stay in main. */
    listHostKeyProviders: (hostId: string) => Promise<string[]>
    /** Keep a key made for this host alone, or forget it when empty; false when it cannot be encrypted. */
    setHostKey: (hostId: string, provider: string, key: string) => Promise<boolean>
    /** Whether this host's turns take this computer's own keys ("keep running while closed"). */
    hostUsesOwnKeys: (hostId: string) => Promise<boolean>
    /** Opt a host in to, or out of, taking this computer's own keys; false for a host not configured. */
    setHostUsesOwnKeys: (hostId: string, on: boolean) => Promise<'saved' | 'declined' | 'missing'>
    forgetHostKeys: (hostId: string) => Promise<void>
    connect: (
      hostId: string,
    ) => Promise<import('@shared/types/ssh-workspace.ts').SshConnectionState[]>
    disconnect: (
      hostId: string,
    ) => Promise<import('@shared/types/ssh-workspace.ts').SshConnectionState[]>
    reconnect: (
      hostId: string,
    ) => Promise<import('@shared/types/ssh-workspace.ts').SshConnectionState[]>
    listDirectory: (
      hostId: string,
      dirPath: string,
    ) => Promise<import('@shared/types/ssh-workspace.ts').SshRemoteDirEntry[]>
    registerRoot: (hostId: string, dirPath: string) => Promise<string>
    onConnectionChanged: (
      handler: (states: import('@shared/types/ssh-workspace.ts').SshConnectionState[]) => void,
    ) => () => void
  }
  mcp: {
    list: () => Promise<McpServerStatus[]>
    reload: () => Promise<McpServerStatus[]>
    setEnabled: (name: string, enabled: boolean) => Promise<McpServerStatus[]>
    listCurated: () => Promise<CuratedMcpServerStatus[]>
    /** Plugin-declared servers nothing is running. See {@link DeclaredMcpServer}. */
    listDeclared: () => Promise<DeclaredMcpServer[]>
    setCuratedEnabled: (name: string, enabled: boolean) => Promise<CuratedMcpServerStatus[]>
    /**
     * Sign in to a remote server through the user's browser (OAuth). Resolves
     * with fresh statuses once the server reconnects; rejects on failure,
     * cancellation, or timeout.
     */
    signIn: (name: string) => Promise<McpServerStatus[]>
    /** Abandon a pending {@link signIn} for this server. */
    cancelSignIn: (name: string) => Promise<void>
    /** Forget the stored sign-in for a remote server and reconnect it. */
    signOut: (name: string) => Promise<McpServerStatus[]>
    /** Servers in Copse's own `mcp.json`, the config Settings edits. Secret values are withheld. */
    listUserServers: () => Promise<McpUserServerList>
    /**
     * Add a server to Copse's `mcp.json`, or replace `previousName`'s entry, then
     * reload. A rejected input resolves `{ ok: false }` naming the field; nothing is written.
     */
    saveUserServer: (
      input: McpUserServerInput,
      previousName?: string,
    ) => Promise<McpUserServerSaveResult>
    removeUserServer: (name: string) => Promise<McpUserServerSaveResult>
    onStatusChanged: (handler: (statuses: McpServerStatus[]) => void) => () => void
  }
  toolPermissions: {
    list: () => Promise<ToolPermissionCatalog>
    set: (update: ToolPermissionUpdate) => Promise<ToolPermissionCatalog>
    reset: (reset: ToolPermissionReset) => Promise<ToolPermissionCatalog>
  }
  canvas: {
    onArtefact: (handler: (artefact: CanvasArtefact) => void) => () => void
    onShowArtefact: (handler: (identity: CanvasArtefactIdentity) => void) => () => void
    /** Artefacts this thread saved in any session, newest last. */
    listArtefacts: (projectId: string, threadId: string) => Promise<CanvasArtefactSummary[]>
    /** Read one saved artefact without opening it in the Browser pane. */
    readArtefact: (
      projectId: string,
      threadId: string,
      title: string,
    ) => Promise<CanvasArtefact | null>
    /**
     * Render a saved artefact again; it arrives on {@link onArtefact} like a
     * fresh one. False when nothing is stored under that title any more.
     */
    reopenArtefact: (projectId: string, threadId: string, title: string) => Promise<boolean>
  }
  storage: {
    containerCleanup: (
      action: import('@shared/types/storage-cleanup.ts').ContainerStorageAction,
    ) => Promise<import('@shared/types/storage-cleanup.ts').StorageCleanupResult>
    maintenance: () => Promise<import('@shared/types/storage-cleanup.ts').StorageMaintenanceState>
    cleanup: (
      area: import('@shared/types/storage-cleanup.ts').StorageArea,
    ) => Promise<import('@shared/types/storage-cleanup.ts').StorageCleanupResult>
    retention: (
      policy: import('@shared/types/storage-cleanup.ts').StorageRetention,
    ) => Promise<void>
    get: (key: string) => Promise<unknown>
    set: (key: string, value: unknown) => Promise<void>
  }
  plans: {
    get: (
      projectId: string,
      threadId: string,
    ) => Promise<import('@copse/thread-store/plan-schema.ts').StoredThreadPlan | null>
    revision: (
      projectId: string,
      threadId: string,
      planId: string,
      revision: number,
    ) => Promise<string | null>
    change: (
      projectId: string,
      threadId: string,
      change: import('@copse/thread-store/plan-schema.ts').PlanChange,
    ) => Promise<import('@copse/thread-store/plan-schema.ts').StoredThreadPlan | null>
  }
  threads: {
    actionState: () => Promise<import('@shared/threads/action-assessment.ts').ThreadActionState>
    archiveState: (
      projectId: string,
      view: 'review' | 'archived',
    ) => Promise<import('@shared/threads/auto-archive.ts').ThreadArchiveState>
    archiveDecision: (
      projectId: string,
      threadId: string,
      decision: import('@shared/threads/auto-archive.ts').ThreadArchiveDecision,
    ) => Promise<boolean>
    onAutoArchived: (
      handler: (event: import('@shared/threads/auto-archive.ts').ThreadAutoArchived) => void,
    ) => () => void
    storageSize: (
      projectId: string,
      threadId: string,
    ) => Promise<{ bytes: number; truncated: boolean }>
    loadProject: (projectId: string) => Promise<import('@shared/types').Thread[]>
    /** Search saved human requests without hydrating conversation history. */
    searchRequests: (
      projectId: string,
      query: string,
    ) => Promise<import('@copse/thread-store/prompt-search.ts').PromptSearchResult>
    cancelRequestSearch: () => Promise<void>
    /** Fill legacy PR links for a bounded set of visible sidebar threads. */
    backfillPrRefs: (projectId: string, threadIds: string[]) => Promise<void>
    loadMessages: (
      projectId: string,
      threadId: string,
    ) => Promise<import('@shared/types').Message[]>
    /**
     * The image a `copse-stored-image:` reference names (see
     * `@shared/threads/stored-tool-image.ts`), or null when it is gone.
     */
    storedToolImage: (url: string) => Promise<string | null>
    onPrRefs: (
      handler: (
        projectId: string,
        refs: Array<{
          threadId: string
          prRefs: import('@shared/git/github-pr-url.ts').GithubPrRef[]
        }>,
      ) => void,
    ) => () => void
    /** A PR was just opened by `gh_pr_create` on the named thread. */
    onPrCreated: (
      handler: (
        projectId: string,
        threadId: string,
        ref: import('@shared/git/github-pr-url.ts').GithubPrRef,
      ) => void,
    ) => () => void
    create: (projectId: string, thread: import('@shared/types').Thread) => Promise<void>
    appendMessage: (
      projectId: string,
      threadId: string,
      message: import('@shared/types').Message,
    ) => Promise<void>
    /** Delete a persisted queued message before removing it from the local queue. */
    deleteQueuedMessage: (projectId: string, threadId: string, messageId: string) => Promise<void>
    /** Merge a window-derived label into a message main owns, and persist it. */
    annotateMessage: (
      projectId: string,
      threadId: string,
      messageId: string,
      annotation: import('@shared/types').TranscriptAnnotation,
    ) => Promise<void>
    updateMeta: (
      projectId: string,
      threadId: string,
      patch: Partial<Omit<import('@shared/types').Thread, 'messages'>>,
    ) => Promise<void>
    recordModelSelection: (
      projectId: string,
      threadId: string,
      by: 'user' | 'auto',
      from: string | undefined,
      to: string,
    ) => Promise<import('@shared/types').ModelSelectionEvent>
    delete: (projectId: string, threadId: string, mode?: 'blank-only') => Promise<void>
    /**
     * Remove a chat's worktree and archive it. Discarding files requires the
     * fingerprint the user confirmed; stopping a live agent, terminals and
     * background processes requires `stopProcesses`, set only after the user agreed.
     */
    archive: (
      projectId: string,
      threadId: string,
      confirmation: string | null,
      stopProcesses: boolean,
    ) => Promise<import('@shared/threads/archive-thread.ts').ThreadArchiveResult>
    /**
     * Zip the thread's whole on-disk directory (spine, prose, blobs, plans,
     * subagents) for download. The JSONL export stays the portable single-file
     * transcript; this is the full-fidelity copy of the store directory.
     */
    exportArchive: (
      projectId: string,
      threadId: string,
    ) => Promise<import('@shared/threads/debug-trace-prompt.ts').DebugTraceArchiveExport>
    /**
     * Seed a fork's provider-format history from the thread it branched off.
     * Omit `throughMessageId` (or pass the source's last message id) to copy the
     * sidecar verbatim; an earlier id rebuilds history from the transcript slice.
     */
    fork: (
      projectId: string,
      sourceThreadId: string,
      targetThread: import('@shared/types').Thread,
      throughMessageId?: string,
    ) => Promise<import('@shared/types').ForkedHistoryResult>
    /** Active threads that link to a URL or another thread (recorded links only). */
    backlinks: (
      projectId: string,
      kind: 'url' | 'thread',
      target: string,
    ) => Promise<import('@shared/threads/thread-links.ts').ThreadBacklink[]>
    pendingApprovals: (
      projectId: string,
      threadId: string,
    ) => Promise<import('@shared/threads/deferred-approval.ts').DeferredApproval[]>
    historySnapshot: (
      projectId: string,
      threadId: string,
    ) => Promise<import('@shared/threads/history-edit.ts').ThreadHistorySnapshot>
    editHistory: (
      projectId: string,
      threadId: string,
      request: import('@shared/threads/history-edit.ts').ThreadHistoryEditRequest,
    ) => Promise<import('@shared/threads/history-edit.ts').ThreadHistoryEditResult>
    undoHistoryEdit: (
      projectId: string,
      threadId: string,
      expectedRevision: string,
    ) => Promise<import('@shared/threads/history-edit.ts').ThreadHistoryEditResult>
    catalog: (
      projectId: string,
      query?: string,
    ) => Promise<import('@shared/types').ThreadCatalogHit[]>
    /** Store dirs with threads but no project entry — orphans to re-attach (#997). */
    listOrphans: () => Promise<import('@shared/types').OrphanProjectStore[]>
    /** Saved Claude Code and Codex CLI sessions that ran in this project's folder. */
    listExternalSessions: (
      projectId: string,
    ) => Promise<import('@shared/types').ExternalSessionList>
    /** Import those sessions (by key) as threads; returns the threads it created. */
    importExternalSessions: (
      projectId: string,
      keys: string[],
    ) => Promise<import('@shared/types').ExternalSessionImportResult>
  }
  archive: {
    /**
     * Store an archive the user attached to a chat and return the reference the
     * agent is given. Pass `bytes` for a file dropped from outside the app, or
     * `path` for one already in the workspace (referenced, not copied). The
     * archive itself never becomes model content — see `read_archive`.
     */
    attach: (
      projectId: string,
      threadId: string,
      archive: { name: string; bytes?: Uint8Array; path?: string },
    ) => Promise<import('@shared/archive/archive-media.ts').ArchiveAttachmentRef>
  }
  video: {
    /**
     * Store a video the user attached to a chat and return the reference the
     * agent is given. Pass `bytes` for a file dropped from outside the app, or
     * `path` for one already in the workspace (referenced, not copied). The
     * video itself never becomes model content — see `video_frames`.
     */
    attach: (
      projectId: string,
      threadId: string,
      video: { name: string; mimeType: string; bytes?: Uint8Array; path?: string },
    ) => Promise<import('@shared/video/video-media.ts').VideoAttachmentRef>
    /**
     * Read an attached video back for inline playback. Rejects for anything
     * outside the chat store or the workspace, and for files over the preview
     * size limit — the message is meant to be shown to the user.
     */
    read: (path: string) => Promise<{ bytes: Uint8Array<ArrayBuffer>; mimeType: string }>
  }
  openRouter: {
    models: () => Promise<
      Array<{
        id: string
        name: string
        inputPricePerMTok: number | null
        outputPricePerMTok: number | null
        supportsImages?: boolean
      }>
    >
  }
  models: {
    /** Conclusive invalidations of explicit saved model fields and an optional active chat route. */
    invalidations: (
      threadModel?: string,
      freshLocal?: boolean,
    ) => Promise<import('@shared/model-invalidation.ts').ModelInvalidationReport>
    /** Revalidate and compare the exact saved value before using a discovered on-device model. */
    recoverSetting: (
      target: import('@shared/model-invalidation.ts').ModelSettingsTarget,
      expected: string,
      fallback: string,
    ) => Promise<boolean>
    /**
     * Concrete model id for the plan/price Pareto best-value default
     * (`auto:best-value` setting expands to this on new chats / agent runs).
     */
    bestValueDefault: () => Promise<string>
    /**
     * Concrete model id a dynamic selection (`auto:…`) resolves to right now.
     * A pinned id is returned unchanged, so callers can pass whatever is stored.
     */
    resolveDynamic: (value: string) => Promise<string>
  }
  intellect: {
    /** Live Artificial Analysis model feed; empty models when no key stored. */
    liveModels: () => Promise<{
      ok: boolean
      models: Array<{
        id: string
        intellect: number
        inputPricePerMTok?: number
        outputPricePerMTok?: number
      }>
      indexVersion?: string | number
      error?: string
    }>
  }
  modelCards: {
    /**
     * The first card URL that resolves for each model id, or null where none
     * does. Probe results are cached in the main process, so calling this for
     * models already looked up costs no network.
     */
    resolve: (
      modelIds: string[],
    ) => Promise<
      Record<string, import('@copse/llm/model-card-candidates.ts').ModelCardCandidate | null>
    >
  }
  lmStudio: {
    test: (
      url: string,
      apiKey?: string,
    ) => Promise<{ ok: boolean; models?: string[]; error?: string }>
    models: () => Promise<string[]>
    modelInfo: () => Promise<
      Array<{ id: string; supportsImages?: boolean; embedding?: boolean; local?: boolean }>
    >
    detect: (
      url?: string,
      apiKey?: string,
    ) => Promise<{
      serverRunning: boolean
      serverUrl: string
      installDetected: boolean
      models: string[]
      modelContexts: Record<string, number>
      preferredPresent: string[]
      preferredMissing: string[]
      error?: string
    }>
    download: (
      modelId: string,
      url?: string,
      apiKey?: string,
    ) => Promise<{
      ok: boolean
      jobId?: string
      status?: string
      totalSizeBytes?: number
      error?: string
    }>
    downloadStatus: (
      jobId: string,
      url?: string,
      apiKey?: string,
    ) => Promise<{
      ok: boolean
      jobId: string
      status?: string
      totalSizeBytes?: number
      downloadedBytes?: number
      error?: string
    }>
  }
  remoteAgent: {
    /** Authorize an artifact for this chat and open its download outside the renderer. */
    downloadArtifact: (request: RemoteArtifactDownloadRequest) => Promise<void>
    /** Hydrate one artifact image for the thread on screen; see sandboxed-artifact-image-downloads.md. */
    artifactImageDataUrl: (
      request: RemoteArtifactImageRequest,
    ) => Promise<RemoteArtifactImageResult>
    /** Live Cursor Cloud Agent models from `GET /v1/models` (empty without a key). */
    models: () => Promise<Array<{ id: string; label: string }>>
    /**
     * List Cursor cloud agents for the account and import those matching the
     * given project's GitHub repo (and not already linked) as local thread stubs.
     * Omit `projectId` to use main's active project.
     */
    discoverExternal: (projectId?: string) => Promise<{
      imported: Array<{ threadId: string; agentId: string; title: string; url: string }>
      scanned: number
      skippedLinked: number
      skippedWrongRepo: number
      skippedInactive: number
    }>
    /** Fetch one selected imported Cursor agent's terminal run snapshot. */
    refreshImportedThread: (
      projectId: string,
      threadId: string,
    ) => Promise<import('@shared/types').Message | null>
  }
  acp: {
    /** Explicit, read-only browsing of the public ACP registry. Never starts agents. */
    browseRegistry: (
      refresh?: boolean,
    ) => Promise<import('@shared/acp-registry.ts').AcpRegistryListing>
    /** Detect known ACP agents installed/running on this device (for the Settings panel). */
    detectAgents: () => Promise<DetectedAcpAgent[]>
    /**
     * Probe a configured agent for the models and session (permission) modes it
     * offers (spawns it, opens a throwaway session). Each selector is `null`
     * when the agent exposes none of that kind (issue #607).
     */
    probeAgent: (agentId: string) => Promise<AcpAgentProbe>
    /**
     * Whether each named agent's CLI is signed in, without running a turn.
     * `unknown` when the check cannot tell; agents are matched by catalog id.
     */
    authStatus: (ids: string[]) => Promise<AcpAuthStatus[]>
    /**
     * "Just works" setup for the curated presets (Claude, Cursor): detect
     * clients, install missing npm adapters behind the package firewall, register + detect
     * models. Safe to call on every ACP settings-tab open (idempotent).
     */
    autoSetup: () => Promise<AcpAutoSetupResult>
  }
  processManager: {
    snapshot: () => Promise<import('@shared/types/process-manager.ts').ProcessManagerSnapshot>
    stopBackground: (id: string, projectId: string, threadId: string) => Promise<boolean>
  }
  menu: {
    onProcessManager: (handler: () => void) => () => void
    onSettings: (handler: () => void) => () => void
    onNewThread: (handler: () => void) => () => void
    onToggleSidebar: (handler: () => void) => () => void
    onTogglePanel: (handler: () => void) => () => void
    onShowExplorer: (handler: () => void) => () => void
    onShowTerminal: (handler: () => void) => () => void
    onShowChanges: (handler: () => void) => () => void
    onShowBrowser: (handler: () => void) => () => void
    onFocusBrowserUrlBar: (handler: () => void) => () => void
    onKeyboardShortcuts: (handler: () => void) => () => void
    onUiScaleZoomIn: (handler: () => void) => () => void
    onUiScaleZoomOut: (handler: () => void) => () => void
    onUiScaleReset: (handler: () => void) => () => void
  }
  machines: import('@shared/machines.ts').MachinesClient
  copseMachines: import('@shared/copse-machines.ts').CopseMachinesClient
  classifiers: ClassifierClient
  localClassifiers: LocalClassifierClient
  environmentSetup: EnvironmentSetupClient
  settings: {
    getSnapshot: () => Promise<SettingsSnapshot>
    update: (changes: SettingsUpdate) => Promise<void>
    get: (key: string) => Promise<unknown>
    set: (key: string, value: unknown) => Promise<void>
    setSecurity: (prefs: {
      localServerUrl: string
      safetyClassifierEnabled: boolean
      safetyExternalDenyThreshold: number
      safetyModel: string
      reviewModel?: string
      autoRunSandboxCommands: boolean
      // Optional so bundles that don't render the toggle (e.g. the LM Studio
      // connection save) don't clobber the persisted value.
      cursorHooksEnabled?: boolean
      mcpAutoAllowReadOnly: boolean
      defaultReadonlyMode: boolean
      webAllowedOrigins: string[]
      webAllowUserApproval: boolean
      approvedProviderHosts?: string[]
      providerAllowUserApproval?: boolean
      trustedShellCommands?: string[]
      // Highest auto-approval tier for recognised low-risk shell shapes. Optional so
      // bundles that don't render the picker don't reset the user's choice.
      shellAutoApprovalLevel?: AutoApprovalLevel
    }) => Promise<void>
    /** Turn "Keep running schedules after Copse closes" on (after a native confirm) or off. */
    setSchedulesRunWhileClosed: (on: boolean) => Promise<'saved' | 'declined'>
    /** Turn "Keep the phone connected after Copse closes" on (after a native confirm) or off. */
    setMobileConnectedWhileClosed: (on: boolean) => Promise<'saved' | 'declined'>
    /** Remove one folder a project approved for sandboxed reads. */
    revokeSandboxReadFolder: (projectRoot: string, folder: string) => Promise<void>
    getKey: (provider: string) => Promise<boolean>
    /**
     * At-rest encryption state for a stored key: `true` = OS-encrypted, `false` =
     * base64 plaintext fallback (OS keyring unavailable), `null` = no key stored.
     */
    getKeyEncrypted: (provider: string) => Promise<boolean | null>
    setKey: (
      provider: string,
      key: string,
      opts?: { allowPlaintext?: boolean },
    ) => Promise<
      | { ok: true }
      | {
          ok: false
          reason: 'plaintext-storage-disabled' | 'plaintext-consent-required'
        }
    >
    /** Availability keyed by provider slug: fixed cloud providers + every resolved extra provider. */
    availableProviders: () => Promise<Record<string, boolean>>
    validateKey: (
      provider: string,
      key: string,
    ) => Promise<{ ok: boolean; error?: string; formatOk?: boolean }>
    /**
     * Scan `process.env` and well-known shell start-up files for provider API
     * keys the user already has. Returns masked previews only — raw secrets never
     * cross IPC. Gated on `envKeyAutoDetectEnabled`; the UI records consent only
     * after the user explicitly chooses the scan.
     */
    scanEnvKeys: () => Promise<DetectedEnvKey[]>
    /**
     * Import detected environment keys into Settings for any provider not already
     * configured. Gated on the `envKeyAutoDetectEnabled` consent flag. With
     * `providers`, only those slugs are imported (unticked rows stay untouched).
     */
    importEnvKeys: (providers?: string[]) => Promise<{
      imported: { provider: string; source: string }[]
      skipped: { provider: string; reason: string }[]
    }>
    /** Effective extra-provider list: shipped presets merged with stored overrides/customs. */
    extraProviders: () => Promise<ExtraProvider[]>
    /**
     * Every known per-MTok rate outside the static cloud catalog (cached
     * OpenRouter catalog rates merged with extra-provider rates), keyed by the
     * model selection string. Feeds the footer cost estimate.
     */
    modelPricing: () => Promise<import('@copse/llm/model-pricing.ts').ModelPricingMap>
    /** Insert/replace a preset override or custom provider; returns the resolved list. */
    saveExtraProvider: (
      record: Omit<StoredExtraProvider, 'slug'> & { slug?: string },
    ) => Promise<ExtraProvider[]>
    /** Remove a custom provider (or revert a preset override); returns the resolved list. */
    deleteExtraProvider: (slug: string) => Promise<ExtraProvider[]>
    /** List models from an OpenAI-compatible `/models` endpoint for the add/edit form. */
    fetchProviderModels: (
      baseUrl: string,
      apiKey?: string,
    ) => Promise<{
      ok: boolean
      models: { id: string; contextLength: number | null }[]
      error?: string
    }>
    /**
     * Fetch the Hugging Face router catalogue and persist priced, provider-pinned
     * models onto the `huggingface` provider. Uses the stored/env token when none
     * is passed. Runs automatically when the HF token is saved.
     */
    refreshHuggingFaceModels: (
      apiKey?: string,
    ) => Promise<{ ok: boolean; count: number; error?: string }>
  }
  appIcon: {
    apply: () => Promise<void>
  }
  about: {
    /** The app version and the third-party licence report the build shipped. */
    getInfo: () => Promise<import('@shared/third-party-licenses.mts').AboutInfo>
    /** Open one of the shipped licence files in the system's default viewer. */
    openLicenseFile: (
      kind: import('@shared/third-party-licenses.mts').LicenseFileKind,
    ) => Promise<void>
  }
  usage: {
    getSummary: () => Promise<import('@shared/usage/aggregate-usage.ts').UsageSummary>
    /** Classifier calls, verdicts, latency and tokens a thread caused (its decision log). */
    getThreadClassifierUse: (
      projectId: string,
      threadId: string,
    ) => Promise<import('@shared/usage/classifier-use.ts').ThreadClassifierUse>
    getPlanUsage: (force?: boolean) => Promise<import('@copse/plan-usage').PlanUsageSnapshot>
  }
  decisions: {
    /**
     * The project's decision log. Pass the project: main does not guess one, so
     * an omitted id lists nothing. Optional only so the protocol stays
     * compatible with peers that send none.
     */
    list: (projectId?: string) => Promise<import('@shared/threads/decision-log.ts').DecisionEvent[]>
    listThread: (
      projectId: string,
      threadId: string,
    ) => Promise<import('@shared/threads/decision-log.ts').DecisionEvent[]>
    /** Export the project's decision log. An omitted id is refused, as `list` explains. */
    export: (projectId?: string) => Promise<{ path: string; count: number }>
  }
  index: {
    query: (pattern: string) => Promise<string[]>
    resolveFileReferences: (
      candidates: string[],
      owner?: { projectId: string; threadId: string },
    ) => Promise<{ candidate: string; path: string; kind: 'file' | 'directory' }[]>
    status: () => Promise<import('@shared/types/index-status.ts').WorkspaceIndexStatus>
    onStatusChanged: (
      handler: (status: import('@shared/types/index-status.ts').WorkspaceIndexStatus) => void,
    ) => () => void
  }
  ports: {
    list: () => Promise<import('../main/services/ports/ports-registry.ts').PortScanResult>
    /** Refuses ports Copse did not start; `reason` says why when `killed` is false. */
    kill: (port: number) => Promise<{ killed: boolean; reason?: string }>
  }
  vnc: {
    open: (target: VncTarget) => Promise<VncConnection>
    list: () => Promise<VncConnection[]>
    discover: (host: VncDiscoveryHost) => Promise<number[]>
    discoverNearby: () => Promise<VncNearbyServer[]>
    resolveSshHosts: () => Promise<VncSshHostResolution[]>
    getUsername: (target: VncTarget) => Promise<string | null>
    getPassword: (target: VncTarget) => Promise<string | null>
    hasPassword: (target: VncTarget) => Promise<boolean>
    canStoreCredentials: () => Promise<boolean>
    rememberUsername: (target: VncTarget, username: string) => Promise<boolean>
    rememberPassword: (target: VncTarget, password: string) => Promise<boolean>
    forgetPassword: (target: VncTarget) => Promise<void>
    forgetCredentials: (target: VncTarget) => Promise<void>
    start: (connectionId: string) => void
    send: (connectionId: string, bytes: Uint8Array) => void
    close: (connectionId: string) => Promise<void>
    onData: (handler: (connectionId: string, bytes: Uint8Array) => void) => () => void
    onStatus: (handler: (event: VncStatusEvent) => void) => () => void
  }
  simulatorDesktop: {
    list: () => Promise<SimulatorDesktopDevice[]>
    open: (udid: string) => Promise<SimulatorDesktopConnection>
    start: (connectionId: string) => Promise<void>
    input: (connectionId: string, input: SimulatorDesktopInput) => Promise<void>
    close: (connectionId: string) => Promise<void>
    onFrame: (handler: (frame: SimulatorDesktopFrame) => void) => () => void
    onStatus: (handler: (event: SimulatorDesktopStatusEvent) => void) => () => void
    onShow: (handler: (udid: string, options?: SimulatorDesktopPresentation) => void) => () => void
  }
  memories: {
    list: () => Promise<import('../main/services/storage/knowledge-store.ts').KnowledgeNote[]>
    create: (
      title: string,
      body: string,
      tags?: string[],
    ) => Promise<import('../main/services/storage/knowledge-store.ts').KnowledgeNote>
    update: (
      id: string,
      title: string,
      body: string,
      tags?: string[],
    ) => Promise<import('../main/services/storage/knowledge-store.ts').KnowledgeNote | null>
    delete: (id: string) => Promise<boolean>
  }
  roadmap: {
    list: () => Promise<import('../main/services/storage/knowledge-store.ts').KnowledgeNote[]>
    create: (
      prompt: string,
      notes?: string,
      issue?: string,
      attachments?: { name: string; mimeType: string; dataUrl: string }[],
    ) => Promise<import('../main/services/storage/knowledge-store.ts').KnowledgeNote>
    update: (
      id: string,
      prompt: string,
      notes: string | undefined,
      status: import('../main/tools/roadmap-tools.ts').RoadmapStatus,
      issue?: string,
      addAttachments?: { name: string; mimeType: string; dataUrl: string }[],
      removeAttachmentIds?: string[],
    ) => Promise<import('../main/services/storage/knowledge-store.ts').KnowledgeNote | null>
    attachmentData: (id: string, attachmentId: string) => Promise<string | null>
    setStatus: (
      id: string,
      status: import('../main/tools/roadmap-tools.ts').RoadmapStatus,
    ) => Promise<import('../main/services/storage/knowledge-store.ts').KnowledgeNote | null>
    setCategory: (
      id: string,
      category: string,
    ) => Promise<import('../main/services/storage/knowledge-store.ts').KnowledgeNote | null>
    delete: (id: string) => Promise<boolean>
    export: (format: import('../shared/roadmap/export.ts').RoadmapExportFormat) => Promise<{
      filename: string
      mimeType: string
      dataUrl: string
      bundled: boolean
      files: string[]
    }>
    issueUrl: (ref: string) => Promise<string | null>
    openIssues: (page: number) => Promise<{
      slug: string
      issues: import('../shared/types/git.ts').GhIssueSummary[]
      hasMore: boolean
    }>
    importIssues: (
      issues: { number: number; title: string; body: string }[],
    ) => Promise<import('../main/services/storage/knowledge-store.ts').KnowledgeNote[]>
    matchOpenIssues: (
      issues: { number: number; title: string; body: string }[],
    ) => Promise<import('../main/services/roadmap-issue-coverage.ts').RoadmapIssueCoverageMatch[]>
    checkFit: (
      id: string,
    ) => Promise<import('../main/services/roadmap-fit-check.ts').RoadmapFitResult>
    prepareReview: () => Promise<
      import('../main/services/roadmap-review.ts').RoadmapReviewPrepareResult
    >
    lastReviewAt: () => Promise<{
      lastReviewAt: string | null
      lastAcknowledgedBulkRun: string | null
      pendingBulkRun: string | null
    }>
    reviewItem: (
      id: string,
      commits: string,
      runId?: string,
    ) => Promise<import('../main/services/roadmap-review.ts').RoadmapReviewItemResult>
    reviewItemDeep: (
      id: string,
    ) => Promise<import('../main/services/roadmap-review.ts').RoadmapReviewItemResult>
    completeReview: (runId: string) => Promise<boolean>
    abortReview: (runId: string) => Promise<boolean>
    /** Subscribe to background roadmap changes (e.g. a complexity stamp landing
     * after a save returned). Returns an unsubscribe function. */
    onChanged: (handler: () => void) => () => void
    setThread: (
      id: string,
      threadId: string,
    ) => Promise<import('../main/services/storage/knowledge-store.ts').KnowledgeNote | null>
    /** The roadmap item currently tracking `threadId` as its `thread` field, if any —
     * the reverse of `setThread`, used by the thread's back-link chip (#2501). */
    findByThread: (threadId: string) => Promise<{ id: string; title: string } | null>
  }
  /** `run_background` tasks the agent started in this session. */
  backgroundTasks: {
    /** A task's retained output, or null once it is gone (stopped, or the app restarted). */
    logs(
      projectId: string,
      threadId: string,
      taskId: string,
    ): Promise<{ logs: string; running: boolean } | null>
  }
  supervisor: {
    list(projectId: string): Promise<{ tasks: SupervisedTaskSummary[] }>
    cancel(projectId: string, taskId: string): Promise<{ task: SupervisedTaskSummary | null }>
    get(
      projectId: string,
      threadId: string,
      taskId: string,
    ): Promise<{ task: SupervisedTaskSummary | null }>
    resume(
      projectId: string,
      threadId: string,
      taskId: string,
    ): Promise<{ task: SupervisedTaskSummary | null }>
    onChanged(callback: (projectId: string) => void): () => void
  }
  /** Linked checkouts of the project's repository, listed and managed in Settings → Sources. */
  worktrees: {
    /** Every linked checkout, most recently used first. Empty for a non-Git project. */
    list: (projectId: string) => Promise<WorktreeInventoryEntry[]>
    /** Walk one checkout for its on-disk size — separate from `list`, which stays fast. */
    size: (projectId: string, path: string) => Promise<WorktreeSizeResult>
    /** Preview or remove ignored dependency directories inside one registered checkout. */
    cleanupPackages: (
      projectId: string,
      path: string,
      remove: boolean,
    ) => Promise<WorktreePackageCleanupResult>
    /** Open the system terminal at one registered checkout. */
    openTerminal: (projectId: string, path: string) => Promise<void>
    /**
     * Delete one checkout. Without `force` a checkout holding uncommitted,
     * untracked, or ignored files is reported back rather than removed, so the
     * caller can show what would be destroyed and ask again.
     */
    remove: (projectId: string, path: string, force: boolean) => Promise<WorktreeRemovalResult>
  }
  /** Discovered subagent definitions, plus what was skipped or shadowed. */
  agents: {
    list: () => Promise<AgentsListResult>
  }
  skills: {
    list: () => Promise<SkillSummary[]>
    sources: () => Promise<SkillsSourcesResult>
    setRoots: (roots: string[]) => Promise<SkillsSourcesResult>
  }
  /**
   * Cursor's read-only plugin cache. Distinct from `plugins` below (the plugin
   * registry) until C1 merges the two Settings surfaces; named for its source
   * so the two keys cannot collide in the meantime.
   */
  cursorPlugins: {
    list: () => Promise<CursorPluginSummary[]>
  }
  /**
   * Cursor plugins whose skills ship inside Copse. Each has its own switch,
   * saved with `settings.set('bundledSkillPluginOverrides', …)`.
   */
  bundledSkillPlugins: {
    list: () => Promise<BundledSkillPluginSummary[]>
  }
  hooks: {
    list: () => Promise<HooksListResult>
    /** Dry-run one discovered hook against a synthetic payload for its event (G2). */
    test: (req: HookTestRequest) => Promise<HookTestResult>
    /** Read the raw record behind one hook card — payload, streams, applied outcome. */
    runDetail: (projectId: string, threadId: string, runId: string) => Promise<HookRunDetail>
  }
  plugins: {
    /** Enumerate every registered plugin with contributions + enablement + settings values (P3). */
    list: () => Promise<PluginsListResult>
    /** Atomic enable/disable (P1 contract) — persists and flips the shared registry flag. */
    setEnabled: (id: string, enabled: boolean) => Promise<PluginsListResult>
    /** Persist one plugin-scoped setting value under the manifest's declared schema (P3). */
    setSetting: (id: string, key: string, value: unknown) => Promise<PluginsListResult>
    /** Choose and register one plugin directory through a native host dialog. */
    addSource: () => Promise<PluginsListResult>
    /** List immutable catalogue revisions installed and managed by Copse. */
    listInstalls: () => Promise<readonly PluginInstallRecord[]>
    /** Download and validate a pinned catalogue package without activating it. */
    prepareInstall: (catalogId: string) => Promise<PluginInstallReview>
    /** Discard a prepared package when its review is cancelled. */
    cancelInstall: (token: string) => Promise<void>
    /** Activate the exact package represented by a completed install review. */
    commitInstall: (token: string) => Promise<PluginInstallCommitResult>
    /** Remove a managed plugin, optionally deleting its separate data directory. */
    uninstall: (pluginId: string, deleteData: boolean) => Promise<PluginUninstallResult>
    /** Switch a managed plugin to its retained previous immutable revision. */
    rollback: (pluginId: string) => Promise<PluginRollbackResult>
  }
  automations: {
    list: (projectId: string) => Promise<AutomationSchedule[]>
    permissionOptions: (projectId: string) => Promise<AutomationPermissionOption[]>
    reviewPreparation: (
      projectId: string,
      input: AutomationPreparationInput,
    ) => Promise<AutomationPreparationReview>
    upsert: (projectId: string, input: AutomationScheduleInput) => Promise<AutomationSchedule>
    remove: (projectId: string, scheduleId: string) => Promise<void>
    runNow: (projectId: string, scheduleId: string) => Promise<AutomationTriggerEvent>
    /** Remove every finished run's checkout that is safe to remove; report the runs that must stay. */
    cleanupRuns: (projectId: string, scheduleId: string) => Promise<AutomationCleanupResult>
    listBranchCi: (projectId: string) => Promise<BranchCiAutomation[]>
    upsertBranchCi: (
      projectId: string,
      input: BranchCiAutomationInput,
    ) => Promise<BranchCiAutomation>
    removeBranchCi: (projectId: string, id: string) => Promise<void>
    testBranchCi: (
      projectId: string,
      trigger: string | EventAutomationTriggerInput,
    ) => Promise<EventMatchPreview>
    eventHistory: (projectId: string, id: string) => Promise<EventDeliverySummary[]>
    reportStartFailure: (
      projectId: string,
      threadId: string,
      failure: { code: AutomationFailureCode; message: string },
    ) => Promise<boolean>
    schedulerHealth: () => Promise<AutomationSchedulerHealth>
    onSchedulerHealth: (handler: (health: AutomationSchedulerHealth) => void) => () => void
    canStart: (
      projectId: string,
      threadId: string,
    ) => Promise<{ allowed: boolean; reason?: string; retryable?: boolean }>
    onTriggered: (handler: (event: AutomationTriggerEvent) => void) => () => void
  }
  appRun: {
    detect(owner: AppRunOwner): Promise<boolean>
    discover(owner: AppRunOwner): Promise<AppRunDiscovery>
    cancelDiscovery(owner: AppRunOwner): Promise<void>
    devices(owner: AppRunOwner, appId: string, variant: string): Promise<AppRunDevice[]>
    operations(owner: AppRunOwner): Promise<AppRunOperation[]>
    execute(
      owner: AppRunOwner,
      selection: AppRunSelection,
      action: AppRunAction,
    ): Promise<AppRunOperation>
    cancel(owner: AppRunOwner, id: string): Promise<void>
    stop(owner: AppRunOwner, id: string): Promise<void>
    setupOptions(owner: AppRunOwner, platform: AppRunPlatform): Promise<AppRunSetupOptions>
    setup(owner: AppRunOwner, input: AppRunSetupInput): Promise<AppRunOperation | null>
  }
  appleDevelopment: {
    state: (projectId: string, threadId: string) => Promise<AppleProjectState>
    detectProject: (projectId: string) => Promise<AppleProjectDetection>
    suggestion: (projectId: string) => Promise<AppleProjectSuggestion>
    answerSuggestion: (projectId: string, answer: AppleSuggestionAnswer) => Promise<void>
    setEnrolled: (
      projectId: string,
      threadId: string,
      enrolled: boolean,
    ) => Promise<AppleProjectState>
    discover: (
      projectId: string,
      threadId: string,
      includeMetadata: boolean,
    ) => Promise<AppleProjectState>
    destinations: (
      projectId: string,
      threadId: string,
      candidateId: string,
      schemeId: string,
    ) => Promise<AppleDestination[]>
    configure: (
      projectId: string,
      threadId: string,
      input: AppleConfigureInput,
    ) => Promise<AppleSelection>
    execute: (
      projectId: string,
      threadId: string,
      input: AppleExecuteInput,
    ) => Promise<AppleOperation>
    operation: (
      projectId: string,
      threadId: string,
      input: AppleOperationInput,
    ) => Promise<AppleOperation | AppleOperationLogPage>
    stopApp: (projectId: string, threadId: string, appSessionId: string) => Promise<boolean>
  }
  instructions: {
    list: () => Promise<ProjectInstructionSummary[]>
    /** Trimmed contents of one discovered instruction file, for the preview dialog. */
    read: (path: string) => Promise<string>
  }
  cursorRules: {
    list: () => Promise<CursorRuleSummary[]>
  }
  terminal: {
    create: (
      cols: number,
      rows: number,
      meta: {
        label?: string
        projectId: string
        threadId: string | null
        executionTarget?: 'local'
      },
    ) => Promise<{ sessionId: string; checkoutMode: 'shared' | 'worktree' }>
    write: (sessionId: string, data: string) => Promise<void>
    resize: (sessionId: string, cols: number, rows: number) => Promise<void>
    destroy: (sessionId: string) => Promise<void>
    setMeta: (
      sessionId: string,
      meta: { label?: string; threadId?: string | null },
    ) => Promise<void>
    setActive: (sessionId: string) => Promise<void>
    onOutput: (handler: (sessionId: string, data: string) => void) => () => void
    onExit: (handler: (sessionId: string, code: number) => void) => () => void
    /** Main asked for a fresh shell running `command` (e.g. an agent sign-in). */
    onRunCommand: (handler: (command: string) => void) => () => void
  }
  git: {
    isAvailable: (projectId: string, threadId: string) => Promise<boolean>
    status: (projectId: string, threadId: string) => Promise<GitStatusResult | null>
    /** Live +/- line totals across staged + unstaged changes, or null when clean. */
    changeStats: (
      projectId: string,
      threadId: string,
    ) => Promise<{ additions: number; deletions: number } | null>
    /**
     * Inspect-only "has unlanded work" read for sidebar rows, aligned with `refs`:
     * dirty working tree and/or unpushed commits, null when unreadable. Never arms a
     * file watcher or restores a worktree, and threads sharing a checkout cost one read.
     * `fresh` bypasses the short per-checkout cache.
     */
    threadChangeSummary: (
      refs: Array<{ projectId: string; threadId: string }>,
      opts?: { fresh?: boolean },
    ) => Promise<Array<ThreadChangeSummary | null>>
    fileDiff: (
      projectId: string,
      threadId: string,
      path: string,
      staged: boolean,
    ) => Promise<GitFileDiff | null>
    /** Combined HEAD → working-tree diff for one file, or null when it matches HEAD. */
    workingFileDiff: (
      projectId: string,
      threadId: string,
      path: string,
    ) => Promise<GitFileDiff | null>
    /**
     * Files changed by commits no pull request carries yet, so committed work
     * keeps showing in the Changes panel. Null outside a repository, or when no
     * ref distinguishes landed from unlanded work.
     */
    committedChanges: (projectId: string, threadId: string) => Promise<GitCommittedChanges | null>
    /** Base → HEAD diff for one file listed by `committedChanges`. */
    committedFileDiff: (
      projectId: string,
      threadId: string,
      path: string,
    ) => Promise<GitFileDiff | null>
    /** Current checked-out branch, without a remote pull-request lookup. */
    currentBranch: (projectId: string, threadId: string) => Promise<string | null>
    branchStatus: (
      projectId: string,
      threadId: string,
      forBranch?: string,
    ) => Promise<GitBranchStatus>
    /** Whether the thread's isolated checkout is detached, without throwing for it. */
    worktreeAttachment: (projectId: string, threadId: string) => Promise<ThreadWorktreeAttachment>
    /** Put a detached thread checkout back on its branch, keeping any detached commits. */
    reattachWorktree: (projectId: string, threadId: string) => Promise<ThreadWorktreeReattachResult>
    /** Recreate a missing thread checkout from its retained branch, preserving the chat. */
    restoreWorktree: (projectId: string, threadId: string) => Promise<void>
    /** HEAD commit + dirty state snapshot for a prompt about to be sent. */
    promptState: (projectId: string, threadId: string) => Promise<GitPromptState>
    checkoutBranch: (projectId: string, threadId: string, branch: string) => Promise<void>
    /** Stage (`staged: true`) or unstage a Changes pane row. Only the index changes. */
    setPathStaged: (
      projectId: string,
      threadId: string,
      path: string,
      staged: boolean,
    ) => Promise<GitStageResult>
    /**
     * Stage the unstaged changes (or unstage the staged ones) that a line
     * selection in the diff touches. Only the index changes.
     */
    setLinesStaged: (
      projectId: string,
      threadId: string,
      path: string,
      staged: boolean,
      selection: GitLineSelection,
    ) => Promise<GitStageResult>
    listBranches: (projectId: string, threadId: string) => Promise<GitBranchInfo[]>
    getDefaultBranch: (projectId: string, threadId: string) => Promise<string | null>
    /** The pre-session worktree backup taken this session, or null when none. */
    sessionBackup: (projectId: string, threadId: string) => Promise<SessionBackup | null>
    /** Revert the session backup's captured paths to their pre-session content. */
    restoreBackup: (projectId: string, threadId: string, expectedRef: string) => Promise<boolean>
    /** Recursive execution-root change signal; consumers should debounce expensive reads. */
    onWorkingTreeChanged: (handler: (root: string) => void) => () => void
  }
  gh: {
    status: () => Promise<GhCliStatus>
    /** Drop TTL'd GitHub reads so the next list/details fetch hits GitHub (or a 304). */
    invalidateReadCache: () => Promise<void>
    /**
     * Join or leave the process-wide PR-list poller. `includeMyPrs` is true once
     * this window has expanded "your other PRs" so ticks keep that list warm.
     */
    setListWatch: (watching: boolean, includeMyPrs: boolean) => Promise<void>
    /** Shared 30s list cadence from main — no-op unless this window is on PRs. */
    onListsTick: (handler: () => void) => () => void
    listMyOpenPrs: () => Promise<GhPrSummary[] | null>
    listWorkspaceOpenPrs: () => Promise<GhPrSummary[]>
    prChecks: (owner: string, repo: string, number: number) => Promise<GhPrChecksState>
    prDetails: (owner: string, repo: string, number: number) => Promise<GhPrDetails | null>
    prFileDiff: (
      owner: string,
      repo: string,
      number: number,
      path: string,
    ) => Promise<GhPrFileDiff | null>
    resolvePrUrl: (url: string) => Promise<{ owner: string; repo: string; number: number } | null>
    /** Legacy agent/PR associations in the active project; not creation evidence. */
    agentPrLinks: () => Promise<RemoteAgentPrIndexEntry[]>
    prThreadRelationships: (
      pr: import('@shared/git/github-pr-url.ts').GithubPrRef,
    ) => Promise<import('@shared/git/thread-pr-relations.ts').PrThreadRelationship[]>
    threadPrRelationships: (
      threadId: string,
    ) => Promise<import('@shared/git/thread-pr-relations.ts').ThreadPrRelationship[]>
    /**
     * Open a pull request for a thread's checkout, through the same path the
     * `gh_pr_create` agent tool uses: attribution preference, target resolution
     * and thread linking (the sidebar PR chip) included.
     */
    createPrForThread: (
      projectId: string,
      threadId: string,
      request: PrComposerCreateRequest,
    ) => Promise<PrCreateResult>
    /** Re-run the failed workflow runs on the PR's head branch. */
    rerunFailedRuns: (owner: string, repo: string, number: number) => Promise<PrActionResult>
    /** Approve the pull request. */
    approvePr: (owner: string, repo: string, number: number) => Promise<PrActionResult>
    /** Reply to an inline review thread on the PR. Never retried automatically. */
    replyToReviewThread: (
      owner: string,
      repo: string,
      number: number,
      threadId: string,
      body: string,
    ) => Promise<PrActionResult>
    /** Resolve (`true`) or reopen (`false`) an inline review thread on the PR. */
    setReviewThreadResolved: (
      owner: string,
      repo: string,
      number: number,
      threadId: string,
      resolved: boolean,
    ) => Promise<PrActionResult>
    /** Mark a draft pull request ready for review. */
    markPrReady: (owner: string, repo: string, number: number) => Promise<PrActionResult>
    /** Enable merge-when-ready (auto-merge) with the repo's preferred strategy. */
    enableAutoMerge: (owner: string, repo: string, number: number) => Promise<PrActionResult>
  }
  shell: {
    openExternal: (url: string) => Promise<void>
  }
  editors: {
    /** Installed external editors plus the sticky last-used default. */
    list: () => Promise<ExternalEditorList>
    /** Open the active task checkout in a detected editor. */
    open: (projectId: string, threadId: string, editorId: string) => Promise<void>
  }
  panes: {
    /** Detach a right-panel pane into its own window. */
    popout: (mode: RightPanelMode, seed?: unknown) => Promise<void>
    /** Read (once) the pane snapshot stashed when this pop-out was opened. */
    takePopoutSeed: (mode: RightPanelMode) => Promise<unknown>
    /** When an existing pop-out is re-focused for a different pane mode. */
    onSwitchMode: (handler: (mode: RightPanelMode) => void) => () => void
  }
}

/**
 * Local, synchronous file helpers from the preload — not IPC, so not part of
 * `ApiClient`'s channel protocol. Absent outside Electron (browser tier, demo).
 */
export type FilePathBridge = {
  /** The on-disk path of a dropped or picked `File`; '' when it has none. */
  pathForFile: (file: File) => string
}

declare global {
  interface Window {
    api: ApiClient
    copseFiles?: FilePathBridge
  }
}
