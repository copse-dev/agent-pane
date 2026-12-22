import type { SimulatorDesktopPresentation } from '@shared/types/simulator-desktop.ts'
import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type { AutoApprovalLevel } from '@shared/auto-approval.ts'
import type { RemoteArtifactImageRequest } from '@shared/remote-artifact-image.ts'
import type { RemoteArtifactDownloadRequest } from '@shared/remote-artifact-download.ts'
import type { ApiClient, FilePathBridge } from './api.d.ts'
import type { ClassifierProfile } from '@copse/llm/classifiers/types.ts'
import type { GitLineSelection, PrComposerCreateRequest } from '@shared/types/git.ts'
import type { ThreadBaseFallback } from '@shared/types/worktree.ts'
import type { AppleSuggestionAnswer } from '@shared/types/apple-development.ts'
import { exposePerfBridge, installPreloadPerfTracing } from './perf-bridge.ts'
import { createWorkspaceNavigation } from './workspace-navigation.ts'
import { installRemoteReadRelay } from './remote-interface.ts'
import { createIpcSizeGuard } from './ipc-size-guard.ts'
import type { IPC_LARGE_CALL_CHANNEL } from '@shared/ipc-size-limits.ts'
import { errorMessage } from '@shared/errors.ts'

// Innermost, so it checks what is actually sent at the moment of sending: an
// oversized call is refused here instead of aborting the renderer (#4445).
const sizeGuardedIpc = createIpcSizeGuard({
  invoke: ipcRenderer.invoke.bind(ipcRenderer),
  send: ipcRenderer.send.bind(ipcRenderer),
  // The channel is a literal here on purpose. The servo bridge builds its
  // allowlist from the literal channels in this directory and closes a
  // connection that uses any other, so a computed name would cut it off.
  report: (report) => {
    ipcRenderer.send('diagnostics:ipc-large-call' satisfies typeof IPC_LARGE_CALL_CHANNEL, report)
  },
})
ipcRenderer.invoke = sizeGuardedIpc.invoke
ipcRenderer.send = sizeGuardedIpc.send

// DEBUG BRANCH (`COPSE_PERF=1` only): patch `invoke` before the API object below
// captures it, so every channel the renderer calls is timed. No-op otherwise.
installPreloadPerfTracing()
exposePerfBridge()
ipcRenderer.invoke = createWorkspaceNavigation(ipcRenderer.invoke.bind(ipcRenderer))
installRemoteReadRelay()

// Typed against the contract so the facade cannot drift from `ApiClient`: a
// missing, extra, or mistyped member fails typecheck here, and the API protocol
// schema (`pnpm run gen:api-protocol`) is generated from this binding.
const api: ApiClient = {
  remote: {
    publish: (view) => ipcRenderer.invoke('remote:publish', view),
    watched: () => ipcRenderer.invoke('remote:watched'),
    onWatchedChanged: (handler) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        watched: import('@shared/remote-interface.ts').RemoteWatchedThread[],
      ): void => {
        handler(watched)
      }
      ipcRenderer.on('remote:watched-changed', listener)
      return () => {
        ipcRenderer.off('remote:watched-changed', listener)
      }
    },
  },
  clientActions: {
    claim: (id) => ipcRenderer.invoke('client-actions:claim', id),
    publish: (offer) => ipcRenderer.invoke('client-actions:publish', offer),
    reply: (id, accepted) => ipcRenderer.invoke('client-actions:reply', id, accepted),
    onInvoke: (handler) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        command: import('@shared/client-actions.ts').ClientActionCommand,
      ): void => {
        handler(command)
      }
      ipcRenderer.on('client-actions:invoke', listener)
      return () => {
        ipcRenderer.off('client-actions:invoke', listener)
      }
    },
  },
  threadPrompts: {
    activateGrant: (id, messageId) =>
      ipcRenderer.invoke('thread-prompts:activate-grant', id, messageId),
    canDispatch: (projectId, parentId, childId) =>
      ipcRenderer.invoke('thread-prompts:can-dispatch', projectId, parentId, childId),
    canSubmit: (id) => ipcRenderer.invoke('thread-prompts:can-submit', id),
    revokeAccess: (threadId, access) =>
      ipcRenderer.invoke('thread-prompts:revoke-access', threadId, access),
    onPrompt: (handler) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        command: import('@shared/thread-prompt.ts').ThreadPromptCommand,
      ): void => {
        handler(command)
      }
      ipcRenderer.on('thread-prompts:prompt', listener)
      return () => {
        ipcRenderer.off('thread-prompts:prompt', listener)
      }
    },
    reply: (id, result) => ipcRenderer.invoke('thread-prompts:reply', id, result),
  },
  mobile: {
    getState: () => ipcRenderer.invoke('mobile:get-state'),
    onStateChanged: (
      handler: (state: import('@shared/types/mobile-companion.ts').MobileCompanionState) => void,
    ) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        state: import('@shared/types/mobile-companion.ts').MobileCompanionState,
      ): void => {
        handler(state)
      }
      ipcRenderer.on('mobile:state-changed', listener)
      return (): void => {
        ipcRenderer.off('mobile:state-changed', listener)
      }
    },
    enable: (address: string) => ipcRenderer.invoke('mobile:enable', address),
    disable: () => ipcRenderer.invoke('mobile:disable'),
    setDeviceAccess: (
      id: string,
      access: import('@shared/types/mobile-companion.ts').MobileCompanionAccess,
      rootTrusted?: boolean,
    ) => ipcRenderer.invoke('mobile:set-device-access', id, access, rootTrusted),
    revokeDevice: (id: string) => ipcRenderer.invoke('mobile:revoke-device', id),
    respondPairing: (
      decision: import('@shared/types/mobile-companion.ts').MobileCompanionAccess | 'deny',
      code: string,
      pairingId: string,
      rootTrusted?: boolean,
    ) => ipcRenderer.invoke('mobile:respond-pairing', decision, code, pairingId, rootTrusted),
    revealCertificate: () => ipcRenderer.invoke('mobile:reveal-certificate'),
    registerName: (invite: string) => ipcRenderer.invoke('mobile:register-name', invite),
    removeName: () => ipcRenderer.invoke('mobile:remove-name'),
    recheckNameDns: () => ipcRenderer.invoke('mobile:recheck-name-dns'),
    setRelayEnabled: (enabled: boolean) => ipcRenderer.invoke('mobile:set-relay-enabled', enabled),
    createShellPairing: () => ipcRenderer.invoke('mobile:create-shell-pairing'),
    clearShellPairing: () => ipcRenderer.invoke('mobile:clear-shell-pairing'),
    onChat: (handler: (command: import('@shared/mobile-chat.ts').MobileChatCommand) => void) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        command: import('@shared/mobile-chat.ts').MobileChatCommand,
      ): void => {
        handler(command)
      }
      ipcRenderer.on('mobile:chat', listener)
      return (): void => {
        ipcRenderer.off('mobile:chat', listener)
      }
    },
    reply: (id: string, result: import('@shared/mobile-chat.ts').MobileChatResult) =>
      ipcRenderer.invoke('mobile:reply', id, result),
  },
  windowState: {
    getNavigation: () => ipcRenderer.invoke('main-window:get-navigation'),
    setNavigation: (navigation: import('@shared/types/main-window.ts').MainWindowNavigation) =>
      ipcRenderer.invoke('main-window:set-navigation', navigation),
    getBrowserSession: () => ipcRenderer.invoke('main-window:get-browser-session'),
    setBrowserSession: (session: import('@shared/types/main-window.ts').BrowserPaneSession) =>
      ipcRenderer.invoke('main-window:set-browser-session', session),
  },
  workspace: {
    open: () => ipcRenderer.invoke('workspace:open'),
    get: () => ipcRenderer.invoke('workspace:get'),
    set: (root: string, sshHost?: string) => ipcRenderer.invoke('workspace:set', root, sshHost),
    isTrusted: () => ipcRenderer.invoke('workspace:is-trusted'),
    setTrusted: (trusted: boolean, expectedRoot?: string) =>
      ipcRenderer.invoke('workspace:set-trusted', trusted, expectedRoot),
    trustFromApproval: (approvalId: string) =>
      ipcRenderer.invoke('workspace:trust-from-approval', approvalId),
    trustOfferDetails: (approvalId: string) =>
      ipcRenderer.invoke('workspace:trust-offer-details', approvalId),
    createNewProject: (name: string, parentDir: string) =>
      ipcRenderer.invoke('workspace:create-project', name, parentDir),
    pickParentDirectory: () => ipcRenderer.invoke('workspace:pick-parent-directory'),
    getHomeDirectory: () => ipcRenderer.invoke('workspace:get-home-directory'),
    unsandboxedProjectHooks: (root?: string) =>
      ipcRenderer.invoke('hooks:unsandboxed-project-hooks', root),
    onOpened: (handler: (root: string) => void) => {
      const listener = (_e: Electron.IpcRendererEvent, root: string): void => {
        handler(root)
      }
      ipcRenderer.on('workspace:opened', listener)
      return (): void => {
        ipcRenderer.off('workspace:opened', listener)
      }
    },
  },
  browser: {
    workspaceFileUrl: (projectId: string, threadId: string, path: string) =>
      ipcRenderer.invoke('browser:workspace-file-url', projectId, threadId, path),
    sharePageText: (webContentsId: number) =>
      ipcRenderer.invoke('browser:share-page-text', webContentsId),
    shareScreenshot: (webContentsId: number) =>
      ipcRenderer.invoke('browser:share-screenshot', webContentsId),
    captureScreenshot: (webContentsId: number) =>
      ipcRenderer.invoke('browser:capture-screenshot', webContentsId),
    startRecording: (webContentsId: number) =>
      ipcRenderer.invoke('browser:start-recording', webContentsId),
    stopRecording: (webContentsId: number) =>
      ipcRenderer.invoke('browser:stop-recording', webContentsId),
    onRecordingFrame: (handler: (webContentsId: number, jpeg: Uint8Array) => void) => {
      const listener = (
        _e: Electron.IpcRendererEvent,
        webContentsId: number,
        jpeg: Uint8Array,
      ): void => {
        handler(webContentsId, jpeg)
      }
      ipcRenderer.on('browser:recording-frame', listener)
      return (): void => {
        ipcRenderer.off('browser:recording-frame', listener)
      }
    },
    onRecordingEnded: (handler: (webContentsId: number, reason: string) => void) => {
      const listener = (
        _e: Electron.IpcRendererEvent,
        webContentsId: number,
        reason: string,
      ): void => {
        handler(webContentsId, reason)
      }
      ipcRenderer.on('browser:recording-ended', listener)
      return (): void => {
        ipcRenderer.off('browser:recording-ended', listener)
      }
    },
    scrollPosition: (webContentsId: number) =>
      ipcRenderer.invoke('browser:scroll-position', webContentsId),
    designPick: (webContentsId: number, theme: { accent: string; onAccent: string }) =>
      ipcRenderer.invoke('browser:design-pick', webContentsId, theme),
    designCancel: (webContentsId: number) =>
      ipcRenderer.invoke('browser:design-cancel', webContentsId),
    designMarkers: (
      webContentsId: number,
      pickIds: number[],
      theme: { accent: string; onAccent: string },
    ) => ipcRenderer.invoke('browser:design-markers', webContentsId, pickIds, theme),
    exportPdf: (webContentsId: number) => ipcRenderer.invoke('browser:export-pdf', webContentsId),
    exportPage: (webContentsId: number) => ipcRenderer.invoke('browser:export-page', webContentsId),
    exportArtefact: (artefact: { title: string; mimeType: string; body: string }) =>
      ipcRenderer.invoke('browser:export-artefact', artefact),
    onOpenTab: (handler: (url: string, partition?: string) => void) => {
      const listener = (_e: Electron.IpcRendererEvent, url: string, partition?: string): void => {
        handler(url, partition)
      }
      ipcRenderer.on('browser:open-tab', listener)
      return (): void => {
        ipcRenderer.off('browser:open-tab', listener)
      }
    },
    onShowTab: (handler: (url: string, partition?: string) => void) => {
      const listener = (_e: Electron.IpcRendererEvent, url: string, partition?: string): void => {
        handler(url, partition)
      }
      ipcRenderer.on('browser:show-tab', listener)
      return (): void => {
        ipcRenderer.off('browser:show-tab', listener)
      }
    },
    onPreviewStale: (handler: (origin: string) => void) => {
      const listener = (_e: Electron.IpcRendererEvent, origin: string): void => {
        handler(origin)
      }
      ipcRenderer.on('browser:preview-stale', listener)
      return (): void => {
        ipcRenderer.off('browser:preview-stale', listener)
      }
    },
    onNavigationBlocked: (handler: (webContentsId: number, url: string) => void) => {
      const listener = (
        _e: Electron.IpcRendererEvent,
        webContentsId: number,
        url: string,
      ): void => {
        handler(webContentsId, url)
      }
      ipcRenderer.on('browser:navigation-blocked', listener)
      return (): void => {
        ipcRenderer.off('browser:navigation-blocked', listener)
      }
    },
    onShareText: (
      handler: (share: import('@shared/types/browser-share.ts').BrowserTextShare) => void,
    ) => {
      const listener = (
        _e: Electron.IpcRendererEvent,
        share: import('@shared/types/browser-share.ts').BrowserTextShare,
      ): void => {
        handler(share)
      }
      ipcRenderer.on('browser:share-text', listener)
      return (): void => {
        ipcRenderer.off('browser:share-text', listener)
      }
    },
    onShareImage: (
      handler: (share: import('@shared/types/browser-share.ts').BrowserImageShare) => void,
    ) => {
      const listener = (
        _e: Electron.IpcRendererEvent,
        share: import('@shared/types/browser-share.ts').BrowserImageShare,
      ): void => {
        handler(share)
      }
      ipcRenderer.on('browser:share-image', listener)
      return (): void => {
        ipcRenderer.off('browser:share-image', listener)
      }
    },
    onPluginTabRequest: (
      handler: (
        request: import('@shared/types/plugin-browser.ts').PluginBrowserTabRequest,
      ) => Promise<{ tabId: string; webContentsId: number }>,
    ) => {
      const listener = (
        _e: Electron.IpcRendererEvent,
        request: import('@shared/types/plugin-browser.ts').PluginBrowserTabRequest,
      ): void => {
        void handler(request).then(
          (ready) => {
            ipcRenderer.send('plugins:browser-tab-ready', {
              requestId: request.requestId,
              ok: true,
              ...ready,
            })
          },
          (error: unknown) => {
            ipcRenderer.send('plugins:browser-tab-ready', {
              requestId: request.requestId,
              ok: false,
              error: errorMessage(error),
            })
          },
        )
      }
      ipcRenderer.on('plugins:browser-tab-request', listener)
      return (): void => {
        ipcRenderer.off('plugins:browser-tab-request', listener)
      }
    },
  },
  security: {
    getGuardedYolo: (threadId: string) => ipcRenderer.invoke('security:get-guarded-yolo', threadId),
    getContextPermissions: (projectId: string, threadId: string, projectRoot: string) =>
      ipcRenderer.invoke('security:get-context-permissions', projectId, threadId, projectRoot),
    revokeProjectPortBinding: (projectId: string, threadId: string) =>
      ipcRenderer.invoke('security:revoke-project-port-binding', projectId, threadId),
    enableGuardedYolo: (threadId: string) =>
      ipcRenderer.invoke('security:enable-guarded-yolo', threadId),
    disableGuardedYolo: (threadId: string) =>
      ipcRenderer.invoke('security:disable-guarded-yolo', threadId),
    onGuardedYoloChanged: (
      handler: (state: import('@shared/types/guarded-yolo.ts').GuardedYoloState) => void,
    ) => {
      const listener = (
        _e: Electron.IpcRendererEvent,
        state: import('@shared/types/guarded-yolo.ts').GuardedYoloState,
      ): void => {
        handler(state)
      }
      ipcRenderer.on('security:guarded-yolo-changed', listener)
      return (): void => {
        ipcRenderer.off('security:guarded-yolo-changed', listener)
      }
    },
  },
  container: {
    runThread: (request: import('@shared/types/container-run.ts').ContainerRunRequest) =>
      ipcRenderer.invoke('container:run-thread', request),
    getRun: (threadId: string) => ipcRenderer.invoke('container:get-run', threadId),
    stopRun: (threadId: string) => ipcRenderer.invoke('container:stop-run', threadId),
    attendRun: (threadId: string, on: boolean) =>
      ipcRenderer.invoke('container:attend-run', threadId, on),
    followUpRun: (threadId: string, text: string) =>
      ipcRenderer.invoke('container:follow-up-run', threadId, text),
    adoptRun: (projectId: string, threadId: string, runtimeId: string) =>
      ipcRenderer.invoke('container:adopt-run', projectId, threadId, runtimeId),
    modelAvailability: (models: string[]) =>
      ipcRenderer.invoke('container:model-availability', models),
    onRunChanged: (
      handler: (progress: import('@shared/types/container-run.ts').ContainerRunProgress) => void,
    ) => {
      const listener = (
        _e: Electron.IpcRendererEvent,
        progress: import('@shared/types/container-run.ts').ContainerRunProgress,
      ): void => {
        handler(progress)
      }
      ipcRenderer.on('container:run-changed', listener)
      return (): void => {
        ipcRenderer.off('container:run-changed', listener)
      }
    },
  },
  fs: {
    readFile: (projectId: string, threadId: string, path: string) =>
      ipcRenderer.invoke('fs:read-file', projectId, threadId, path),
    readImage: async (projectId: string, threadId: string, path: string): Promise<string> => {
      const result: unknown = await ipcRenderer.invoke('fs:read-image', projectId, threadId, path)
      if (typeof result === 'object' && result !== null) {
        if ('data' in result && typeof result.data === 'string') return result.data
        if ('error' in result && typeof result.error === 'string') throw new Error(result.error)
      }
      throw new Error('Unexpected fs:read-image response')
    },
    writeFile: (projectId: string, threadId: string, path: string, content: string) =>
      ipcRenderer.invoke('fs:write-file', projectId, threadId, path, content),
    readdir: (projectId: string, threadId: string, path: string) =>
      ipcRenderer.invoke('fs:readdir', projectId, threadId, path),
    listDir: (projectId: string, threadId: string, path: string) =>
      ipcRenderer.invoke('fs:list-dir', projectId, threadId, path),
    watch: (projectId: string, threadId: string, path: string) =>
      ipcRenderer.invoke('fs:watch', projectId, threadId, path),
    unwatch: (projectId: string, threadId: string, path: string) =>
      ipcRenderer.invoke('fs:unwatch', projectId, threadId, path),
    onChanged: (
      handler: (projectId: string, threadId: string, path: string, content: string | null) => void,
    ) => {
      const listener = (
        _e: Electron.IpcRendererEvent,
        projectId: string,
        threadId: string,
        path: string,
        content: string | null,
      ): void => {
        handler(projectId, threadId, path, content)
      }
      ipcRenderer.on('fs:changed', listener)
      return (): void => {
        ipcRenderer.off('fs:changed', listener)
      }
    },
  },
  agent: {
    run: (projectId, threadId, prompt, delegation, display, mobilePromptGrantId) =>
      ipcRenderer.invoke(
        'agent:run',
        projectId,
        threadId,
        prompt,
        delegation,
        display,
        mobilePromptGrantId,
      ),
    runMachine: (request) => ipcRenderer.invoke('agent:run-machine', request),
    describeImages: (
      projectId: string,
      threadId: string,
      model: string,
      userPrompt: string,
      images: string[],
    ) =>
      ipcRenderer.invoke('agent:describe-images', projectId, threadId, model, userPrompt, images),
    prepareCheckout: (
      projectId: string,
      threadId: string,
      prompt: string,
      choice: 'automatic' | 'shared' | 'worktree',
      model?: string,
      baseBranch?: string,
      baseFallback?: ThreadBaseFallback,
    ) =>
      ipcRenderer.invoke(
        'agent:prepare-checkout',
        projectId,
        threadId,
        prompt,
        choice,
        model,
        baseBranch,
        baseFallback,
      ),
    renameCheckoutBranch: (projectId: string, threadId: string, title: string) =>
      ipcRenderer.invoke('agent:rename-checkout-branch', projectId, threadId, title),
    previewCheckout: (
      projectId: string,
      choice: 'automatic' | 'shared' | 'worktree',
      model?: string,
    ) => ipcRenderer.invoke('agent:preview-checkout', projectId, choice, model),
    resetDefaultBranchCache: () => ipcRenderer.invoke('agent:reset-default-branch-cache'),
    estimateContext: (projectId: string, threadId: string, payload: string) =>
      ipcRenderer.invoke('agent:estimate-context', projectId, threadId, payload),
    abort: (threadId: string, reason?: 'send_now') =>
      ipcRenderer.invoke('agent:abort', threadId, reason),
    steer: (projectId: string, threadId: string, messageId: string, runId: string) =>
      ipcRenderer.invoke('agent:steer', projectId, threadId, messageId, runId),
    runningThreadIds: () => ipcRenderer.invoke('agent:running-thread-ids'),
    retryReview: (projectId: string, threadId: string, payload: string) =>
      ipcRenderer.invoke('agent:retry-review', projectId, threadId, payload),
    refreshModelContext: () => ipcRenderer.invoke('agent:refresh-model-context'),
    suggestTitle: (text, projectId, threadId) =>
      ipcRenderer.invoke('agent:suggest-title', text, projectId, threadId),
    suggestTerminalTitle: (text, projectId, threadId) =>
      ipcRenderer.invoke('agent:suggest-terminal-title', text, projectId, threadId),
    suggestCommandSummary: (commands, projectId, threadId) =>
      ipcRenderer.invoke('agent:suggest-command-summary', commands, projectId, threadId),
    suggestToolTurnSummary: (actions, projectId, threadId) =>
      ipcRenderer.invoke('agent:suggest-tool-turn-summary', actions, projectId, threadId),
    suggestFollowUps: (projectId: string, threadId: string, contextJson: string) =>
      ipcRenderer.invoke('agent:suggest-follow-ups', projectId, threadId, contextJson),
    suggestPrBody: (projectId: string, threadId: string, contextJson: string) =>
      ipcRenderer.invoke('agent:suggest-pr-body', projectId, threadId, contextJson),
    suggestNextStep: (contextJson, projectId, threadId) =>
      ipcRenderer.invoke('agent:suggest-next-step', contextJson, projectId, threadId),
    replayPendingDecisions: () => ipcRenderer.invoke('agent:replay-pending-decisions'),
    attachTranscripts: (projectId, threadIds) =>
      ipcRenderer.invoke('agent:attach-transcripts', projectId, threadIds),
    onTranscriptSnapshot: (handler) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        snapshot: import('@shared/types').TranscriptSnapshot,
      ): void => {
        handler(snapshot)
      }
      ipcRenderer.on('agent:transcript-snapshot', listener)
      return () => {
        ipcRenderer.off('agent:transcript-snapshot', listener)
      }
    },
    onChunk: (
      handler: (
        threadId: string,
        chunk: import('@shared/types').StreamChunk,
        stamp?: import('@shared/types').TranscriptStamp,
      ) => void,
    ) => {
      const listener = (
        _e: Electron.IpcRendererEvent,
        tid: string,
        chunk: import('@shared/types').StreamChunk,
        stamp?: import('@shared/types').TranscriptStamp,
      ): void => {
        handler(tid, chunk, stamp)
      }
      ipcRenderer.on('agent:chunk', listener)
      return (): void => {
        ipcRenderer.off('agent:chunk', listener)
      }
    },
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
        turnTreeLeaseSubject?: string
      }) => void,
    ) => {
      const listener = (
        _e: Electron.IpcRendererEvent,
        req: {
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
          standalone?: boolean
          allowTurnTreeLease?: boolean
          turnTreeLeaseLabel?: string
          turnTreeLeaseDefault?: boolean
          turnTreeLeaseSubject?: string
        },
      ): void => {
        handler(req)
      }
      ipcRenderer.on('agent:approval-request', listener)
      return (): void => {
        ipcRenderer.off('agent:approval-request', listener)
      }
    },
    onApprovalCancelled: (handler: (req: { id: string }) => void) => {
      const listener = (_e: Electron.IpcRendererEvent, req: { id: string }): void => {
        handler(req)
      }
      ipcRenderer.on('agent:approval-cancelled', listener)
      return (): void => {
        ipcRenderer.off('agent:approval-cancelled', listener)
      }
    },
    onAskUserRequest: (
      handler: (req: {
        id: string
        threadId?: string
        questions: import('@copse/agent/ask-user-format.ts').AskUserQuestion[]
        presentation?: import('@shared/types/ask-user.ts').AskUserActionsPresentation
      }) => void,
    ) => {
      const listener = (
        _e: Electron.IpcRendererEvent,
        req: {
          id: string
          threadId?: string
          questions: import('@copse/agent/ask-user-format.ts').AskUserQuestion[]
          presentation?: import('@shared/types/ask-user.ts').AskUserActionsPresentation
        },
      ): void => {
        handler(req)
      }
      ipcRenderer.on('agent:ask-user-request', listener)
      return (): void => {
        ipcRenderer.off('agent:ask-user-request', listener)
      }
    },
    onAskUserCancelled: (handler: (req: { id: string }) => void) => {
      const listener = (_e: Electron.IpcRendererEvent, req: { id: string }): void => {
        handler(req)
      }
      ipcRenderer.on('agent:ask-user-cancelled', listener)
      return (): void => {
        ipcRenderer.off('agent:ask-user-cancelled', listener)
      }
    },
    onShellOutput: (handler: (data: string, toolCallId: string | null) => void) => {
      const listener = (
        _e: Electron.IpcRendererEvent,
        data: string,
        toolCallId: string | null,
      ): void => {
        handler(data, toolCallId)
      }
      ipcRenderer.on('agent:shell-output', listener)
      return (): void => {
        ipcRenderer.off('agent:shell-output', listener)
      }
    },
    onRefreshContextEstimate: (handler: () => void) => {
      const listener = (): void => {
        handler()
      }
      ipcRenderer.on('agent:refresh-context-estimate', listener)
      return (): void => {
        ipcRenderer.off('agent:refresh-context-estimate', listener)
      }
    },
    onHookQueueMessage: (
      handler: (payload: import('@shared/types/hooks.ts').HookQueueMessagePayload) => void,
    ) => {
      const listener = (
        _e: Electron.IpcRendererEvent,
        payload: import('@shared/types/hooks.ts').HookQueueMessagePayload,
      ): void => {
        handler(payload)
      }
      ipcRenderer.on('agent:hook-queue-message', listener)
      return (): void => {
        ipcRenderer.off('agent:hook-queue-message', listener)
      }
    },
  },
  diff: {
    approve: (projectId: string, threadId: string, path: string) =>
      ipcRenderer.invoke('diff:approve', projectId, threadId, path),
    reject: (projectId: string, threadId: string, path: string) =>
      ipcRenderer.invoke('diff:reject', projectId, threadId, path),
    approveAll: (projectId: string, threadId: string) =>
      ipcRenderer.invoke('diff:approve-all', projectId, threadId),
    rejectAll: (projectId: string, threadId: string) =>
      ipcRenderer.invoke('diff:reject-all', projectId, threadId),
    content: (projectId: string, threadId: string, path: string) =>
      ipcRenderer.invoke('diff:content', projectId, threadId, path),
    queue: (projectId: string, threadId: string) =>
      ipcRenderer.invoke('diff:queue', projectId, threadId),
    onShowDiff: (
      handler: (
        projectId: string,
        threadId: string,
        path: string,
        before: string,
        after: string,
        lang: string,
      ) => void,
    ) => {
      const listener = (
        _e: Electron.IpcRendererEvent,
        projectId: string,
        threadId: string,
        p: string,
        b: string,
        a: string,
        l: string,
      ): void => {
        handler(projectId, threadId, p, b, a, l)
      }
      ipcRenderer.on('agent:show-diff', listener)
      return (): void => {
        ipcRenderer.off('agent:show-diff', listener)
      }
    },
    onQueued: (
      handler: (
        projectId: string,
        threadId: string,
        entries: { path: string; language: string }[],
      ) => void,
    ) => {
      const listener = (
        _e: Electron.IpcRendererEvent,
        projectId: string,
        threadId: string,
        entries: { path: string; language: string }[],
      ): void => {
        handler(projectId, threadId, entries)
      }
      ipcRenderer.on('diff:queued', listener)
      return (): void => {
        ipcRenderer.off('diff:queued', listener)
      }
    },
    onConflict: (handler: (projectId: string, threadId: string, paths: string[]) => void) => {
      const listener = (
        _e: Electron.IpcRendererEvent,
        projectId: string,
        threadId: string,
        paths: string[],
      ): void => {
        handler(projectId, threadId, paths)
      }
      ipcRenderer.on('diff:conflict', listener)
      return (): void => {
        ipcRenderer.off('diff:conflict', listener)
      }
    },
  },
  approval: {
    respond: (
      id: string,
      approved: boolean,
      remember?: boolean,
      grantScope?: 'once' | 'turn-tree',
    ) => ipcRenderer.invoke('approval:respond', id, approved, remember, grantScope),
    openProtected: (id: string) => ipcRenderer.invoke('approval:open-protected', id),
  },
  review: {
    run: (projectId: string, threadId: string, payload: string) =>
      ipcRenderer.invoke('review:run', projectId, threadId, payload),
    dismissFinding: (finding: { findingId: string; path: string; claim: string; class: string }) =>
      ipcRenderer.invoke('review:dismiss-finding', finding),
    restoreFinding: (findingId: string) => ipcRenderer.invoke('review:restore-finding', findingId),
  },
  ask: {
    respond: (id: string, answers: string[]) => ipcRenderer.invoke('ask:respond', id, answers),
  },
  alerts: {
    threadFinished: (threadId: string, title: string) =>
      ipcRenderer.invoke('alerts:thread-finished', threadId, title),
    onOpenThread: (handler: (target: { threadId: string; projectId: string | null }) => void) => {
      const listener = (
        _e: Electron.IpcRendererEvent,
        target: { threadId: string; projectId: string | null },
      ): void => {
        handler(target)
      }
      ipcRenderer.on('alerts:open-thread', listener)
      return (): void => {
        ipcRenderer.off('alerts:open-thread', listener)
      }
    },
  },
  deepLinks: {
    ready: () => ipcRenderer.invoke('deep-links:ready'),
    onOpenThread: (handler: (target: { threadId: string; projectId: string | null }) => void) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        target: { threadId: string; projectId: string | null },
      ): void => {
        handler(target)
      }
      ipcRenderer.on('deep-links:open-thread', listener)
      return (): void => {
        ipcRenderer.off('deep-links:open-thread', listener)
      }
    },
  },
  sshPrompt: {
    onDismissed: (handler: (id: string) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, id: unknown): void => {
        if (typeof id === 'string') handler(id)
      }
      ipcRenderer.on('ssh-prompt:dismissed', listener)
      return (): void => {
        ipcRenderer.off('ssh-prompt:dismissed', listener)
      }
    },
    respond: (id: string, value: string, remember = false) =>
      ipcRenderer.invoke('ssh-prompt:respond', id, value, remember),
    onRequest: (
      handler: (req: {
        id: string
        prompt: string
        kind: 'confirm' | 'secret'
        canRememberOnDevice: boolean
      }) => void,
    ) => {
      const listener = (
        _e: Electron.IpcRendererEvent,
        req: {
          id: string
          prompt: string
          kind: 'confirm' | 'secret'
          canRememberOnDevice: boolean
        },
      ): void => {
        handler(req)
      }
      ipcRenderer.on('ssh:prompt-request', listener)
      return (): void => {
        ipcRenderer.off('ssh:prompt-request', listener)
      }
    },
  },
  updatePrompt: {
    respond: (id: string, buttonIndex: number) =>
      ipcRenderer.invoke('update-prompt:respond', id, buttonIndex),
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
    ) => {
      const listener = (
        _e: Electron.IpcRendererEvent,
        req: {
          id: string
          message: string
          detail?: string
          changelog?: { version: string; notes: string }[]
          changelogUrl?: string
          buttons: string[]
          defaultIndex?: number
          cancelIndex?: number
        },
      ): void => {
        handler(req)
      }
      ipcRenderer.on('update:prompt-request', listener)
      return (): void => {
        ipcRenderer.off('update:prompt-request', listener)
      }
    },
    onDevNotice: (handler: () => void) => {
      const listener = (): void => {
        handler()
      }
      ipcRenderer.on('update:dev-notice', listener)
      return (): void => {
        ipcRenderer.off('update:dev-notice', listener)
      }
    },
  },
  closeConfirm: {
    respond: (id: string, confirmed: boolean) =>
      ipcRenderer.invoke('close-confirm:respond', id, confirmed),
    onRequest: (
      handler: (req: {
        id: string
        continuesAfterQuit?: boolean
        containerRunThreads?: string[]
        stoppingThreads?: string[]
      }) => void,
    ) => {
      const listener = (
        _e: Electron.IpcRendererEvent,
        req: {
          id: string
          continuesAfterQuit?: boolean
          containerRunThreads?: string[]
          stoppingThreads?: string[]
        },
      ): void => {
        handler(req)
      }
      ipcRenderer.on('app:close-confirm-request', listener)
      return (): void => {
        ipcRenderer.off('app:close-confirm-request', listener)
      }
    },
  },
  sshWorkspace: {
    listHosts: () => ipcRenderer.invoke('ssh-workspace:list-hosts'),
    listConfigAliases: () => ipcRenderer.invoke('ssh-workspace:list-config-aliases'),
    getStates: () => ipcRenderer.invoke('ssh-workspace:get-states'),
    listCredentialHostIds: () => ipcRenderer.invoke('ssh-workspace:list-credential-host-ids'),
    forgetCredentials: (hostId: string) =>
      ipcRenderer.invoke('ssh-workspace:forget-credentials', hostId),
    listHostKeyProviders: (hostId: string) =>
      ipcRenderer.invoke('ssh-workspace:list-host-key-providers', hostId),
    setHostKey: (hostId: string, provider: string, key: string) =>
      ipcRenderer.invoke('ssh-workspace:set-host-key', hostId, provider, key),
    hostUsesOwnKeys: (hostId: string) =>
      ipcRenderer.invoke('ssh-workspace:host-uses-own-keys', hostId),
    setHostUsesOwnKeys: (hostId: string, on: boolean) =>
      ipcRenderer.invoke('ssh-workspace:set-host-uses-own-keys', hostId, on),
    forgetHostKeys: (hostId: string) =>
      ipcRenderer.invoke('ssh-workspace:forget-host-keys', hostId),
    connect: (hostId: string) => ipcRenderer.invoke('ssh-workspace:connect', hostId),
    disconnect: (hostId: string) => ipcRenderer.invoke('ssh-workspace:disconnect', hostId),
    reconnect: (hostId: string) => ipcRenderer.invoke('ssh-workspace:reconnect', hostId),
    listDirectory: (hostId: string, dirPath: string) =>
      ipcRenderer.invoke('ssh-workspace:list-directory', hostId, dirPath),
    registerRoot: (hostId: string, dirPath: string) =>
      ipcRenderer.invoke('ssh-workspace:register-root', hostId, dirPath),
    onConnectionChanged: (
      handler: (states: import('@shared/types/ssh-workspace.ts').SshConnectionState[]) => void,
    ) => {
      const listener = (
        _e: Electron.IpcRendererEvent,
        states: import('@shared/types/ssh-workspace.ts').SshConnectionState[],
      ): void => {
        handler(states)
      }
      ipcRenderer.on('ssh:connection-changed', listener)
      return (): void => {
        ipcRenderer.off('ssh:connection-changed', listener)
      }
    },
  },
  mcp: {
    list: () => ipcRenderer.invoke('mcp:list'),
    reload: () => ipcRenderer.invoke('mcp:reload'),
    setEnabled: (name: string, enabled: boolean) =>
      ipcRenderer.invoke('mcp:set-enabled', name, enabled),
    listCurated: () => ipcRenderer.invoke('mcp:list-curated'),
    listDeclared: () => ipcRenderer.invoke('mcp:list-declared'),
    setCuratedEnabled: (name: string, enabled: boolean) =>
      ipcRenderer.invoke('mcp:set-curated-enabled', name, enabled),
    signIn: (name: string) => ipcRenderer.invoke('mcp:sign-in', name),
    cancelSignIn: (name: string) => ipcRenderer.invoke('mcp:cancel-sign-in', name),
    signOut: (name: string) => ipcRenderer.invoke('mcp:sign-out', name),
    listUserServers: () => ipcRenderer.invoke('mcp:list-user-servers'),
    saveUserServer: (
      input: import('@shared/types/mcp-user-servers.ts').McpUserServerInput,
      previousName?: string,
    ) => ipcRenderer.invoke('mcp:save-user-server', input, previousName),
    removeUserServer: (name: string) => ipcRenderer.invoke('mcp:remove-user-server', name),
    onStatusChanged: (
      handler: (statuses: import('@shared/types/mcp.ts').McpServerStatus[]) => void,
    ) => {
      const listener = (
        _e: Electron.IpcRendererEvent,
        statuses: import('@shared/types/mcp.ts').McpServerStatus[],
      ): void => {
        handler(statuses)
      }
      ipcRenderer.on('mcp:status-changed', listener)
      return (): void => {
        ipcRenderer.off('mcp:status-changed', listener)
      }
    },
  },
  toolPermissions: {
    list: () => ipcRenderer.invoke('tool-permissions:list'),
    set: (update) => ipcRenderer.invoke('tool-permissions:set', update),
    reset: (reset) => ipcRenderer.invoke('tool-permissions:reset', reset),
  },
  canvas: {
    onArtefact: (handler: (artefact: import('@shared/types/canvas.ts').CanvasArtefact) => void) => {
      const listener = (
        _e: Electron.IpcRendererEvent,
        artefact: import('@shared/types/canvas.ts').CanvasArtefact,
      ): void => {
        handler(artefact)
      }
      ipcRenderer.on('canvas:artefact', listener)
      return (): void => {
        ipcRenderer.off('canvas:artefact', listener)
      }
    },
    onShowArtefact: (
      handler: (identity: import('@shared/types/canvas.ts').CanvasArtefactIdentity) => void,
    ) => {
      const listener = (
        _e: Electron.IpcRendererEvent,
        identity: import('@shared/types/canvas.ts').CanvasArtefactIdentity,
      ): void => {
        handler(identity)
      }
      ipcRenderer.on('canvas:show-artefact', listener)
      return (): void => {
        ipcRenderer.off('canvas:show-artefact', listener)
      }
    },
    listArtefacts: (projectId: string, threadId: string) =>
      ipcRenderer.invoke('canvas:list-artefacts', projectId, threadId),
    readArtefact: (projectId: string, threadId: string, title: string) =>
      ipcRenderer.invoke('canvas:read-artefact', projectId, threadId, title),
    reopenArtefact: (projectId: string, threadId: string, title: string) =>
      ipcRenderer.invoke('canvas:reopen-artefact', projectId, threadId, title),
  },
  storage: {
    containerCleanup: (action: import('@shared/types/storage-cleanup.ts').ContainerStorageAction) =>
      ipcRenderer.invoke('storage:container-cleanup', action),
    maintenance: () => ipcRenderer.invoke('storage:maintenance'),
    cleanup: (area: import('@shared/types/storage-cleanup.ts').StorageArea) =>
      ipcRenderer.invoke('storage:cleanup', area),
    retention: (policy: import('@shared/types/storage-cleanup.ts').StorageRetention) =>
      ipcRenderer.invoke('storage:retention', policy),
    get: (key: string) => ipcRenderer.invoke('storage:get', key),
    set: (key: string, value: unknown) => ipcRenderer.invoke('storage:set', key, value),
  },
  plans: {
    get: (projectId: string, threadId: string) =>
      ipcRenderer.invoke('plans:get', projectId, threadId),
    revision: (projectId: string, threadId: string, planId: string, revision: number) =>
      ipcRenderer.invoke('plans:revision', projectId, threadId, planId, revision),
    change: (
      projectId: string,
      threadId: string,
      change: import('@copse/thread-store/plan-schema.ts').PlanChange,
    ) => ipcRenderer.invoke('plans:change', projectId, threadId, change),
  },
  threads: {
    actionState: () => ipcRenderer.invoke('threads:action-state'),
    archiveState: (projectId: string, view: 'review' | 'archived') =>
      ipcRenderer.invoke('threads:archive-state', projectId, view),
    archiveDecision: (
      projectId: string,
      threadId: string,
      decision: import('@shared/threads/auto-archive.ts').ThreadArchiveDecision,
    ) => ipcRenderer.invoke('threads:archive-decision', projectId, threadId, decision),
    onAutoArchived: (
      handler: (event: import('@shared/threads/auto-archive.ts').ThreadAutoArchived) => void,
    ) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        event: import('@shared/threads/auto-archive.ts').ThreadAutoArchived,
      ): void => {
        handler(event)
      }
      ipcRenderer.on('threads:auto-archived', listener)
      return () => {
        ipcRenderer.removeListener('threads:auto-archived', listener)
      }
    },
    storageSize: (projectId: string, threadId: string) =>
      ipcRenderer.invoke('threads:storage-size', projectId, threadId),
    archive: (
      projectId: string,
      threadId: string,
      confirmation: string | null,
      stopProcesses: boolean,
    ) => ipcRenderer.invoke('threads:archive', projectId, threadId, confirmation, stopProcesses),
    loadProject: (projectId: string) => ipcRenderer.invoke('threads:load-project', projectId),
    backfillPrRefs: (projectId: string, threadIds: string[]) =>
      ipcRenderer.invoke('threads:backfill-pr-refs', projectId, threadIds),
    searchRequests: (projectId: string, query: string) =>
      ipcRenderer.invoke('threads:search-requests', projectId, query),
    cancelRequestSearch: () => ipcRenderer.invoke('threads:cancel-request-search'),
    loadMessages: (projectId: string, threadId: string) =>
      ipcRenderer.invoke('threads:load-messages', projectId, threadId),
    storedToolImage: (url: string) => ipcRenderer.invoke('threads:stored-tool-image', url),
    onPrRefs: (
      handler: (
        projectId: string,
        refs: Array<{
          threadId: string
          prRefs: import('@shared/git/github-pr-url.ts').GithubPrRef[]
        }>,
      ) => void,
    ) => {
      const listener = (
        _e: Electron.IpcRendererEvent,
        projectId: string,
        refs: Array<{
          threadId: string
          prRefs: import('@shared/git/github-pr-url.ts').GithubPrRef[]
        }>,
      ): void => {
        handler(projectId, refs)
      }
      ipcRenderer.on('threads:pr-refs', listener)
      return (): void => {
        ipcRenderer.removeListener('threads:pr-refs', listener)
      }
    },
    onPrCreated: (
      handler: (
        projectId: string,
        threadId: string,
        ref: import('@shared/git/github-pr-url.ts').GithubPrRef,
      ) => void,
    ) => {
      const listener = (
        _e: Electron.IpcRendererEvent,
        projectId: string,
        threadId: string,
        ref: import('@shared/git/github-pr-url.ts').GithubPrRef,
      ): void => {
        handler(projectId, threadId, ref)
      }
      ipcRenderer.on('threads:pr-created', listener)
      return (): void => {
        ipcRenderer.removeListener('threads:pr-created', listener)
      }
    },
    create: (projectId: string, thread: import('@shared/types').Thread) =>
      ipcRenderer.invoke('threads:create', projectId, thread),
    appendMessage: (
      projectId: string,
      threadId: string,
      message: import('@shared/types').Message,
    ) => ipcRenderer.invoke('threads:append-message', projectId, threadId, message),
    deleteQueuedMessage: (projectId: string, threadId: string, messageId: string) =>
      ipcRenderer.invoke('threads:delete-queued-message', projectId, threadId, messageId),
    annotateMessage: (
      projectId: string,
      threadId: string,
      messageId: string,
      annotation: import('@shared/types').TranscriptAnnotation,
    ) => ipcRenderer.invoke('threads:annotate-message', projectId, threadId, messageId, annotation),
    updateMeta: (
      projectId: string,
      threadId: string,
      patch: Partial<Omit<import('@shared/types').Thread, 'messages'>>,
    ) => ipcRenderer.invoke('threads:update-meta', projectId, threadId, patch),
    recordModelSelection: (
      projectId: string,
      threadId: string,
      by: 'user' | 'auto',
      from: string | undefined,
      to: string,
    ) => ipcRenderer.invoke('threads:record-model-selection', projectId, threadId, by, from, to),
    delete: (projectId: string, threadId: string, mode?: 'blank-only') =>
      ipcRenderer.invoke('threads:delete', projectId, threadId, mode),
    exportArchive: (projectId: string, threadId: string) =>
      ipcRenderer.invoke('threads:export-archive', projectId, threadId),
    fork: (
      projectId: string,
      sourceThreadId: string,
      targetThread: import('@shared/types').Thread,
      throughMessageId?: string,
    ) =>
      ipcRenderer.invoke('threads:fork', projectId, sourceThreadId, targetThread, throughMessageId),
    backlinks: (projectId: string, kind: 'url' | 'thread', target: string) =>
      ipcRenderer.invoke('threads:backlinks', projectId, kind, target),
    pendingApprovals: (projectId: string, threadId: string) =>
      ipcRenderer.invoke('threads:pending-approvals', projectId, threadId),
    historySnapshot: (projectId: string, threadId: string) =>
      ipcRenderer.invoke('threads:history-snapshot', projectId, threadId),
    editHistory: (
      projectId: string,
      threadId: string,
      request: import('@shared/threads/history-edit.ts').ThreadHistoryEditRequest,
    ) => ipcRenderer.invoke('threads:edit-history', projectId, threadId, request),
    undoHistoryEdit: (projectId: string, threadId: string, expectedRevision: string) =>
      ipcRenderer.invoke('threads:undo-history-edit', projectId, threadId, expectedRevision),
    catalog: (projectId: string, query?: string) =>
      ipcRenderer.invoke('threads:catalog', projectId, query),
    listOrphans: () => ipcRenderer.invoke('threads:list-orphans'),
    listExternalSessions: (projectId: string) =>
      ipcRenderer.invoke('threads:list-external-sessions', projectId),
    importExternalSessions: (projectId: string, keys: string[]) =>
      ipcRenderer.invoke('threads:import-external-sessions', projectId, keys),
  },
  archive: {
    attach: (
      projectId: string,
      threadId: string,
      archive: { name: string; bytes?: Uint8Array; path?: string },
    ) => ipcRenderer.invoke('archive:attach', projectId, threadId, archive),
  },
  video: {
    attach: (
      projectId: string,
      threadId: string,
      video: { name: string; mimeType: string; bytes?: Uint8Array; path?: string },
    ) => ipcRenderer.invoke('video:attach', projectId, threadId, video),
    read: (path: string) => ipcRenderer.invoke('video:read', path),
  },
  intellect: {
    liveModels: () => ipcRenderer.invoke('intellect:live-models'),
  },
  modelCards: {
    resolve: (modelIds: string[]) => ipcRenderer.invoke('model-cards:resolve', modelIds),
  },
  lmStudio: {
    test: (url: string, apiKey?: string) => ipcRenderer.invoke('lm-studio:test', url, apiKey),
    models: () => ipcRenderer.invoke('lm-studio:models'),
    modelInfo: () => ipcRenderer.invoke('lm-studio:model-info'),
    detect: (url?: string, apiKey?: string) => ipcRenderer.invoke('lm-studio:detect', url, apiKey),
    download: (modelId: string, url?: string, apiKey?: string) =>
      ipcRenderer.invoke('lm-studio:download', modelId, url, apiKey),
    downloadStatus: (jobId: string, url?: string, apiKey?: string) =>
      ipcRenderer.invoke('lm-studio:download-status', jobId, url, apiKey),
  },
  openRouter: {
    models: () => ipcRenderer.invoke('open-router:models'),
  },
  models: {
    invalidations: (threadModel?: string, freshLocal?: boolean) =>
      ipcRenderer.invoke('models:invalidations', threadModel, freshLocal),
    recoverSetting: (target, expected, fallback) =>
      ipcRenderer.invoke('models:recover-setting', target, expected, fallback),
    bestValueDefault: () => ipcRenderer.invoke('models:best-value-default'),
    resolveDynamic: (value: string) => ipcRenderer.invoke('models:resolve-dynamic', value),
  },
  processManager: {
    snapshot: () => ipcRenderer.invoke('process-manager:snapshot'),
    stopBackground: (id: string, projectId: string, threadId: string) =>
      ipcRenderer.invoke('process-manager:stop-background', id, projectId, threadId),
  },
  menu: {
    onProcessManager: (handler: () => void) => {
      const listener = (): void => {
        handler()
      }
      ipcRenderer.on('menu:process-manager', listener)
      return (): void => {
        ipcRenderer.off('menu:process-manager', listener)
      }
    },
    onSettings: (handler: () => void) => {
      const listener = (): void => {
        handler()
      }
      ipcRenderer.on('menu:settings', listener)
      return (): void => {
        ipcRenderer.off('menu:settings', listener)
      }
    },
    onNewThread: (handler: () => void) => {
      const listener = (): void => {
        handler()
      }
      ipcRenderer.on('menu:new-thread', listener)
      return (): void => {
        ipcRenderer.off('menu:new-thread', listener)
      }
    },
    onToggleSidebar: (handler: () => void) => {
      const listener = (): void => {
        handler()
      }
      ipcRenderer.on('menu:toggle-sidebar', listener)
      return (): void => {
        ipcRenderer.off('menu:toggle-sidebar', listener)
      }
    },
    onTogglePanel: (handler: () => void) => {
      const listener = (): void => {
        handler()
      }
      ipcRenderer.on('menu:toggle-panel', listener)
      return (): void => {
        ipcRenderer.off('menu:toggle-panel', listener)
      }
    },
    onShowExplorer: (handler: () => void) => {
      const listener = (): void => {
        handler()
      }
      ipcRenderer.on('menu:show-explorer', listener)
      return (): void => {
        ipcRenderer.off('menu:show-explorer', listener)
      }
    },
    onShowTerminal: (handler: () => void) => {
      const listener = (): void => {
        handler()
      }
      ipcRenderer.on('menu:show-terminal', listener)
      return (): void => {
        ipcRenderer.off('menu:show-terminal', listener)
      }
    },
    onShowChanges: (handler: () => void) => {
      const listener = (): void => {
        handler()
      }
      ipcRenderer.on('menu:show-changes', listener)
      return (): void => {
        ipcRenderer.off('menu:show-changes', listener)
      }
    },
    onShowBrowser: (handler: () => void) => {
      const listener = (): void => {
        handler()
      }
      ipcRenderer.on('menu:show-browser', listener)
      return (): void => {
        ipcRenderer.off('menu:show-browser', listener)
      }
    },
    onFocusBrowserUrlBar: (handler: () => void) => {
      const listener = (): void => {
        handler()
      }
      ipcRenderer.on('menu:focus-browser-url-bar', listener)
      return (): void => {
        ipcRenderer.off('menu:focus-browser-url-bar', listener)
      }
    },
    onKeyboardShortcuts: (handler: () => void) => {
      const listener = (): void => {
        handler()
      }
      ipcRenderer.on('menu:keyboard-shortcuts', listener)
      return (): void => {
        ipcRenderer.off('menu:keyboard-shortcuts', listener)
      }
    },
    onUiScaleZoomIn: (handler: () => void) => {
      const listener = (): void => {
        handler()
      }
      ipcRenderer.on('menu:ui-scale-zoom-in', listener)
      return (): void => {
        ipcRenderer.off('menu:ui-scale-zoom-in', listener)
      }
    },
    onUiScaleZoomOut: (handler: () => void) => {
      const listener = (): void => {
        handler()
      }
      ipcRenderer.on('menu:ui-scale-zoom-out', listener)
      return (): void => {
        ipcRenderer.off('menu:ui-scale-zoom-out', listener)
      }
    },
    onUiScaleReset: (handler: () => void) => {
      const listener = (): void => {
        handler()
      }
      ipcRenderer.on('menu:ui-scale-reset', listener)
      return (): void => {
        ipcRenderer.off('menu:ui-scale-reset', listener)
      }
    },
  },
  remoteAgent: {
    downloadArtifact: (request: RemoteArtifactDownloadRequest) =>
      ipcRenderer.invoke('remote-agent:download-artifact', request),
    artifactImageDataUrl: (request: RemoteArtifactImageRequest) =>
      ipcRenderer.invoke('remote-agent:artifact-image-data-url', request),
    models: () => ipcRenderer.invoke('remote-agent:models'),
    /** Import outside Cursor cloud agents as local thread stubs for a project. */
    discoverExternal: (projectId?: string) =>
      ipcRenderer.invoke('remote-agent:discover-external', projectId),
    refreshImportedThread: (projectId: string, threadId: string) =>
      ipcRenderer.invoke('remote-agent:refresh-imported-thread', projectId, threadId),
  },
  acp: {
    browseRegistry: (refresh?: boolean) => ipcRenderer.invoke('acp:browse-registry', refresh),
    detectAgents: () => ipcRenderer.invoke('acp:detect-agents'),
    probeAgent: (agentId: string) => ipcRenderer.invoke('acp:probe-agent', agentId),
    authStatus: (ids: string[]) => ipcRenderer.invoke('acp:auth-status', ids),
    autoSetup: () => ipcRenderer.invoke('acp:auto-setup'),
  },
  machines: {
    state: () => ipcRenderer.invoke('machines:state'),
    pair: (code: string) => ipcRenderer.invoke('machines:pair', code),
    remove: (id: string) => ipcRenderer.invoke('machines:remove', id),
    share: (config: import('@shared/machines.ts').MachineSharing) =>
      ipcRenderer.invoke('machines:share', config),
    invitation: () => ipcRenderer.invoke('machines:invitation'),
    revoke: (id: string) => ipcRenderer.invoke('machines:revoke', id),
  },
  copseMachines: {
    view: () => ipcRenderer.invoke('copse-machines:view'),
    start: (provider?: 'docker' | 'scaleway') =>
      ipcRenderer.invoke('copse-machines:start', provider),
    setScaleway: (
      settings: import('@shared/copse-machines.ts').CopseScalewaySettings,
      secretKey?: string,
    ) => ipcRenderer.invoke('copse-machines:set-scaleway', settings, secretKey),
    stop: (id: string) => ipcRenderer.invoke('copse-machines:stop', id),
    resume: (id: string) => ipcRenderer.invoke('copse-machines:resume', id),
    teardown: (id: string) => ipcRenderer.invoke('copse-machines:teardown', id),
    forget: (id: string) => ipcRenderer.invoke('copse-machines:forget', id),
    refusals: (id: string) => ipcRenderer.invoke('copse-machines:refusals', id),
    allow: (id: string, rule: string) => ipcRenderer.invoke('copse-machines:allow', id, rule),
    disallow: (id: string, rule: string) => ipcRenderer.invoke('copse-machines:disallow', id, rule),
    threadPlacements: () => ipcRenderer.invoke('copse-machines:thread-placements'),
    moveThread: (projectId: string, threadId: string, hostId: string) =>
      ipcRenderer.invoke('copse-machines:move-thread', projectId, threadId, hostId),
    bringThreadBack: (projectId: string, threadId: string) =>
      ipcRenderer.invoke('copse-machines:bring-thread-back', projectId, threadId),
    takeThreadNotices: () => ipcRenderer.invoke('copse-machines:take-thread-notices'),
    onThreadsChanged: (callback: () => void) => {
      const listener = (): void => {
        callback()
      }
      ipcRenderer.on('copse-machines:threads-changed', listener)
      return () => {
        ipcRenderer.removeListener('copse-machines:threads-changed', listener)
      }
    },
    letThreadGo: (projectId: string, threadId: string) =>
      ipcRenderer.invoke('copse-machines:let-thread-go', projectId, threadId),
  },
  classifiers: {
    list: () => ipcRenderer.invoke('classifiers:list'),
    save: (profile: ClassifierProfile) => ipcRenderer.invoke('classifiers:save', profile),
    remove: (id: string) => ipcRenderer.invoke('classifiers:remove', id),
    test: (id: string) => ipcRenderer.invoke('classifiers:test', id),
    screening: () => ipcRenderer.invoke('classifiers:screening'),
    setScreening: (id: string | null) => ipcRenderer.invoke('classifiers:set-screening', id),
    background: () => ipcRenderer.invoke('classifiers:background'),
    setBackground: (id: string | null) => ipcRenderer.invoke('classifiers:set-background', id),
  },
  localClassifiers: {
    status: () => ipcRenderer.invoke('local-classifiers:status'),
    install: (id: string) => ipcRenderer.invoke('local-classifiers:install', id),
    start: (id: string) => ipcRenderer.invoke('local-classifiers:start', id),
    stop: (id: string) => ipcRenderer.invoke('local-classifiers:stop', id),
    uninstall: (id: string) => ipcRenderer.invoke('local-classifiers:uninstall', id),
    connect: (id: string) => ipcRenderer.invoke('local-classifiers:connect', id),
  },
  environmentSetup: {
    status: () => ipcRenderer.invoke('environment-setup:status'),
    review: () => ipcRenderer.invoke('environment-setup:review'),
    apply: (reviewId: string, suggestionIds: string[]) =>
      ipcRenderer.invoke('environment-setup:apply', reviewId, suggestionIds),
    undo: (undoId: string) => ipcRenderer.invoke('environment-setup:undo', undoId),
    dismiss: (forever: boolean) => ipcRenderer.invoke('environment-setup:dismiss', forever),
  },
  settings: {
    getSnapshot: () => ipcRenderer.invoke('settings:get-snapshot'),
    update: (changes) => ipcRenderer.invoke('settings:update', changes),
    get: (key: string) => ipcRenderer.invoke('settings:get', key),
    set: (key: string, value: unknown) => ipcRenderer.invoke('settings:set', key, value),
    setSecurity: (prefs: {
      localServerUrl: string
      safetyClassifierEnabled: boolean
      safetyExternalDenyThreshold: number
      safetyModel: string
      reviewModel?: string
      autoRunSandboxCommands: boolean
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
    }) => ipcRenderer.invoke('settings:set-security', prefs),
    setSchedulesRunWhileClosed: (on: boolean) =>
      ipcRenderer.invoke('settings:set-schedules-run-while-closed', on),
    setMobileConnectedWhileClosed: (on: boolean) =>
      ipcRenderer.invoke('settings:set-mobile-connected-while-closed', on),
    revokeSandboxReadFolder: (projectRoot: string, folder: string) =>
      ipcRenderer.invoke('settings:revoke-sandbox-read-folder', projectRoot, folder),
    getKey: (provider: string) => ipcRenderer.invoke('settings:get-key', provider),
    getKeyEncrypted: (provider: string) =>
      ipcRenderer.invoke('settings:get-key-encrypted', provider),
    setKey: (provider: string, key: string, opts?: { allowPlaintext?: boolean }) =>
      ipcRenderer.invoke('settings:set-key', provider, key, opts),
    availableProviders: () => ipcRenderer.invoke('settings:available-providers'),
    validateKey: (provider: string, key: string) =>
      ipcRenderer.invoke('settings:validate-key', provider, key),
    scanEnvKeys: () => ipcRenderer.invoke('settings:scan-env-keys'),
    importEnvKeys: (providers?: string[]) =>
      ipcRenderer.invoke('settings:import-env-keys', providers),
    extraProviders: () => ipcRenderer.invoke('settings:extra-providers'),
    modelPricing: () => ipcRenderer.invoke('settings:model-pricing'),
    saveExtraProvider: (record: unknown) =>
      ipcRenderer.invoke('settings:save-extra-provider', record),
    deleteExtraProvider: (slug: string) =>
      ipcRenderer.invoke('settings:delete-extra-provider', slug),
    fetchProviderModels: (baseUrl: string, apiKey?: string) =>
      ipcRenderer.invoke('settings:fetch-provider-models', baseUrl, apiKey),
    refreshHuggingFaceModels: (apiKey?: string) =>
      ipcRenderer.invoke('settings:refresh-hugging-face-models', apiKey),
  },
  chatGptPlan: {
    status: () => ipcRenderer.invoke('chat-gpt-plan:status'),
    signIn: (clientId?: string) => ipcRenderer.invoke('chat-gpt-plan:sign-in', clientId),
    refreshAccount: (clientId: string) =>
      ipcRenderer.invoke('chat-gpt-plan:refresh-account', clientId),
    cancelSignIn: () => ipcRenderer.invoke('chat-gpt-plan:cancel-sign-in'),
    selectAccount: (clientId: string) =>
      ipcRenderer.invoke('chat-gpt-plan:select-account', clientId),
    signOut: (clientId: string) => ipcRenderer.invoke('chat-gpt-plan:sign-out', clientId),
    models: () => ipcRenderer.invoke('chat-gpt-plan:models'),
  },
  appIcon: {
    apply: () => ipcRenderer.invoke('app-icon:apply'),
  },
  about: {
    getInfo: () => ipcRenderer.invoke('about:get-info'),
    openLicenseFile: (kind) => ipcRenderer.invoke('about:open-license-file', kind),
  },
  usage: {
    getSummary: () => ipcRenderer.invoke('usage:get-summary'),
    getThreadClassifierUse: (projectId, threadId) =>
      ipcRenderer.invoke('usage:get-thread-classifier-use', projectId, threadId),
    getPlanUsage: (force?: boolean) => ipcRenderer.invoke('usage:get-plan-usage', force),
  },
  decisions: {
    list: (projectId?: string) => ipcRenderer.invoke('decisions:list', projectId),
    listThread: (projectId: string, threadId: string) =>
      ipcRenderer.invoke('decisions:list-thread', projectId, threadId),
    export: (projectId?: string) => ipcRenderer.invoke('decisions:export', projectId),
  },
  index: {
    query: (pattern: string) => ipcRenderer.invoke('index:query', pattern),
    resolveFileReferences: (
      candidates: string[],
      owner?: { projectId: string; threadId: string },
    ) => ipcRenderer.invoke('index:resolve-file-references', candidates, owner),
    status: () => ipcRenderer.invoke('index:status'),
    onStatusChanged: (
      handler: (status: import('@shared/types/index-status.ts').WorkspaceIndexStatus) => void,
    ) => {
      const listener = (
        _e: Electron.IpcRendererEvent,
        status: import('@shared/types/index-status.ts').WorkspaceIndexStatus,
      ): void => {
        handler(status)
      }
      ipcRenderer.on('index:status-changed', listener)
      return (): void => {
        ipcRenderer.off('index:status-changed', listener)
      }
    },
  },
  ports: {
    list: () => ipcRenderer.invoke('ports:list'),
    kill: (port: number) => ipcRenderer.invoke('ports:kill', port),
  },
  vnc: {
    open: (target: import('@shared/types/vnc.ts').VncTarget) =>
      ipcRenderer.invoke('vnc:open', target),
    list: () => ipcRenderer.invoke('vnc:list'),
    discover: (host: import('@shared/types/vnc.ts').VncDiscoveryHost) =>
      ipcRenderer.invoke('vnc:discover', host),
    discoverNearby: () => ipcRenderer.invoke('vnc:discover-nearby'),
    resolveSshHosts: () => ipcRenderer.invoke('vnc:resolve-ssh-hosts'),
    getUsername: (target: import('@shared/types/vnc.ts').VncTarget) =>
      ipcRenderer.invoke('vnc:get-username', target),
    getPassword: (target: import('@shared/types/vnc.ts').VncTarget) =>
      ipcRenderer.invoke('vnc:get-password', target),
    hasPassword: (target: import('@shared/types/vnc.ts').VncTarget) =>
      ipcRenderer.invoke('vnc:has-password', target),
    canStoreCredentials: () => ipcRenderer.invoke('vnc:can-store-credentials'),
    rememberUsername: (target: import('@shared/types/vnc.ts').VncTarget, username: string) =>
      ipcRenderer.invoke('vnc:remember-username', target, username),
    rememberPassword: (target: import('@shared/types/vnc.ts').VncTarget, password: string) =>
      ipcRenderer.invoke('vnc:remember-password', target, password),
    forgetPassword: (target: import('@shared/types/vnc.ts').VncTarget) =>
      ipcRenderer.invoke('vnc:forget-password', target),
    forgetCredentials: (target: import('@shared/types/vnc.ts').VncTarget) =>
      ipcRenderer.invoke('vnc:forget-credentials', target),
    start: (connectionId: string): void => {
      ipcRenderer.send('vnc:start', connectionId)
    },
    send: (connectionId: string, bytes: Uint8Array): void => {
      ipcRenderer.send('vnc:send', connectionId, bytes)
    },
    close: (connectionId: string) => ipcRenderer.invoke('vnc:close', connectionId),
    onData: (handler: (connectionId: string, bytes: Uint8Array) => void) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        connectionId: string,
        bytes: Uint8Array,
      ): void => {
        handler(connectionId, bytes)
      }
      ipcRenderer.on('vnc:data', listener)
      return (): void => {
        ipcRenderer.off('vnc:data', listener)
      }
    },
    onStatus: (handler: (event: import('@shared/types/vnc.ts').VncStatusEvent) => void) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        status: import('@shared/types/vnc.ts').VncStatusEvent,
      ): void => {
        handler(status)
      }
      ipcRenderer.on('vnc:status', listener)
      return (): void => {
        ipcRenderer.off('vnc:status', listener)
      }
    },
  },
  simulatorDesktop: {
    list: () => ipcRenderer.invoke('simulator-desktop:list'),
    open: (udid: string) => ipcRenderer.invoke('simulator-desktop:open', udid),
    start: (connectionId: string) => ipcRenderer.invoke('simulator-desktop:start', connectionId),
    input: (
      connectionId: string,
      input: import('@shared/types/simulator-desktop.ts').SimulatorDesktopInput,
    ) => ipcRenderer.invoke('simulator-desktop:input', connectionId, input),
    close: (connectionId: string) => ipcRenderer.invoke('simulator-desktop:close', connectionId),
    onFrame: (
      handler: (frame: import('@shared/types/simulator-desktop.ts').SimulatorDesktopFrame) => void,
    ) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        frame: import('@shared/types/simulator-desktop.ts').SimulatorDesktopFrame,
      ): void => {
        handler(frame)
      }
      ipcRenderer.on('simulator-desktop:frame', listener)
      return (): void => {
        ipcRenderer.off('simulator-desktop:frame', listener)
      }
    },
    onStatus: (
      handler: (
        event: import('@shared/types/simulator-desktop.ts').SimulatorDesktopStatusEvent,
      ) => void,
    ) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        status: import('@shared/types/simulator-desktop.ts').SimulatorDesktopStatusEvent,
      ): void => {
        handler(status)
      }
      ipcRenderer.on('simulator-desktop:status', listener)
      return (): void => {
        ipcRenderer.off('simulator-desktop:status', listener)
      }
    },
    onShow: (handler: (udid: string, options?: SimulatorDesktopPresentation) => void) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        udid: string,
        options?: SimulatorDesktopPresentation,
      ): void => {
        handler(udid, options)
      }
      ipcRenderer.on('simulator-desktop:show', listener)
      return (): void => {
        ipcRenderer.off('simulator-desktop:show', listener)
      }
    },
  },
  memories: {
    list: () => ipcRenderer.invoke('memories:list'),
    create: (title: string, body: string, tags?: string[]) =>
      ipcRenderer.invoke('memories:create', title, body, tags),
    update: (id: string, title: string, body: string, tags?: string[]) =>
      ipcRenderer.invoke('memories:update', id, title, body, tags),
    delete: (id: string) => ipcRenderer.invoke('memories:delete', id),
  },
  roadmap: {
    list: () => ipcRenderer.invoke('roadmap:list'),
    create: (
      prompt: string,
      notes?: string,
      issue?: string,
      attachments?: { name: string; mimeType: string; dataUrl: string }[],
    ) => ipcRenderer.invoke('roadmap:create', prompt, notes, issue, attachments),
    update: (
      id: string,
      prompt: string,
      notes: string | undefined,
      status: string,
      issue?: string,
      addAttachments?: { name: string; mimeType: string; dataUrl: string }[],
      removeAttachmentIds?: string[],
    ) =>
      ipcRenderer.invoke(
        'roadmap:update',
        id,
        prompt,
        notes,
        status,
        issue,
        addAttachments,
        removeAttachmentIds,
      ),
    attachmentData: (id: string, attachmentId: string) =>
      ipcRenderer.invoke('roadmap:attachment-data', id, attachmentId),
    setStatus: (id: string, status: string) => ipcRenderer.invoke('roadmap:set-status', id, status),
    setCategory: (id: string, category: string) =>
      ipcRenderer.invoke('roadmap:set-category', id, category),
    delete: (id: string) => ipcRenderer.invoke('roadmap:delete', id),
    export: (format: string) => ipcRenderer.invoke('roadmap:export', format),
    issueUrl: (ref: string) => ipcRenderer.invoke('roadmap:issue-url', ref),
    openIssues: (page: number) => ipcRenderer.invoke('roadmap:open-issues', page),
    importIssues: (issues: { number: number; title: string; body: string }[]) =>
      ipcRenderer.invoke('roadmap:import-issues', issues),
    matchOpenIssues: (issues: { number: number; title: string; body: string }[]) =>
      ipcRenderer.invoke('roadmap:match-open-issues', issues),
    checkFit: (id: string) => ipcRenderer.invoke('roadmap:check-fit', id),
    prepareReview: () => ipcRenderer.invoke('roadmap:prepare-review'),
    lastReviewAt: () => ipcRenderer.invoke('roadmap:last-review-at'),
    reviewItem: (id: string, commits: string, runId?: string) =>
      ipcRenderer.invoke('roadmap:review-item', id, commits, runId),
    reviewItemDeep: (id: string) => ipcRenderer.invoke('roadmap:review-item-deep', id),
    completeReview: (runId: string) => ipcRenderer.invoke('roadmap:complete-review', runId),
    abortReview: (runId: string) => ipcRenderer.invoke('roadmap:abort-review', runId),
    // Fired when a background complexity stamp lands on a saved item.
    onChanged: (handler: () => void) => {
      const listener = (): void => {
        handler()
      }
      ipcRenderer.on('roadmap:changed', listener)
      return (): void => {
        ipcRenderer.off('roadmap:changed', listener)
      }
    },
    setThread: (id: string, threadId: string) =>
      ipcRenderer.invoke('roadmap:set-thread', id, threadId),
    findByThread: (threadId: string) => ipcRenderer.invoke('roadmap:find-by-thread', threadId),
  },
  backgroundTasks: {
    logs: (projectId: string, threadId: string, taskId: string) =>
      ipcRenderer.invoke('background-tasks:logs', projectId, threadId, taskId),
  },
  supervisor: {
    list: (projectId: string) => ipcRenderer.invoke('supervisor:list', projectId),
    cancel: (projectId: string, taskId: string) =>
      ipcRenderer.invoke('supervisor:cancel', projectId, taskId),
    get: (projectId: string, threadId: string, taskId: string) =>
      ipcRenderer.invoke('supervisor:get', projectId, threadId, taskId),
    resume: (projectId: string, threadId: string, taskId: string) =>
      ipcRenderer.invoke('supervisor:resume', projectId, threadId, taskId),
    onChanged: (callback: (projectId: string) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, projectId: string): void => {
        callback(projectId)
      }
      ipcRenderer.on('supervisor:changed', listener)
      return (): void => {
        ipcRenderer.off('supervisor:changed', listener)
      }
    },
  },
  worktrees: {
    list: (projectId: string) => ipcRenderer.invoke('worktrees:list', projectId),
    size: (projectId: string, path: string) =>
      ipcRenderer.invoke('worktrees:size', projectId, path),
    cleanupPackages: (projectId: string, path: string, remove: boolean) =>
      ipcRenderer.invoke('worktrees:cleanup-packages', projectId, path, remove),
    openTerminal: (projectId: string, path: string) =>
      ipcRenderer.invoke('worktrees:open-terminal', projectId, path),
    remove: (projectId: string, path: string, force: boolean) =>
      ipcRenderer.invoke('worktrees:remove', projectId, path, force),
  },
  agents: {
    list: () => ipcRenderer.invoke('agents:list'),
  },
  skills: {
    list: () => ipcRenderer.invoke('skills:list'),
    sources: () => ipcRenderer.invoke('skills:sources'),
    setRoots: (roots: string[]) => ipcRenderer.invoke('skills:set-roots', roots),
  },
  // Cursor's read-only plugin cache. Distinct from `plugins` below (the plugin
  // registry) until C1 merges the two Settings surfaces; the channel is named
  // for its source so the two cannot collide in the meantime.
  cursorPlugins: {
    list: () => ipcRenderer.invoke('cursor-plugins:list'),
  },
  // Cursor plugins whose skills ship inside Copse, each with its own switch
  // (saved through settings.set('bundledSkillPluginOverrides', …)).
  bundledSkillPlugins: {
    list: () => ipcRenderer.invoke('bundled-skill-plugins:list'),
  },
  hooks: {
    list: () => ipcRenderer.invoke('hooks:list'),
    test: (req: unknown) => ipcRenderer.invoke('hooks:test', req),
    runDetail: (projectId: string, threadId: string, runId: string) =>
      ipcRenderer.invoke('hooks:run-detail', projectId, threadId, runId),
  },
  plugins: {
    list: () => ipcRenderer.invoke('plugins:list'),
    setEnabled: (id: string, enabled: boolean) =>
      ipcRenderer.invoke('plugins:set-enabled', id, enabled),
    setSetting: (id: string, key: string, value: unknown) =>
      ipcRenderer.invoke('plugins:set-setting', id, key, value),
    addSource: () => ipcRenderer.invoke('plugins:add-source'),
    listInstalls: () => ipcRenderer.invoke('plugins:list-installs'),
    prepareInstall: (catalogId: string) => ipcRenderer.invoke('plugins:prepare-install', catalogId),
    cancelInstall: (token: string) => ipcRenderer.invoke('plugins:cancel-install', token),
    commitInstall: (token: string) => ipcRenderer.invoke('plugins:commit-install', token),
    uninstall: (pluginId: string, deleteData: boolean) =>
      ipcRenderer.invoke('plugins:uninstall', pluginId, deleteData),
    rollback: (pluginId: string) => ipcRenderer.invoke('plugins:rollback', pluginId),
  },
  automations: {
    list: (projectId: string) => ipcRenderer.invoke('automations:list', projectId),
    permissionOptions: (projectId: string) =>
      ipcRenderer.invoke('automations:permission-options', projectId),
    reviewPreparation: (projectId, input) =>
      ipcRenderer.invoke('automations:review-preparation', projectId, input),
    upsert: (projectId: string, input: unknown) =>
      ipcRenderer.invoke('automations:upsert', projectId, input),
    remove: (projectId: string, scheduleId: string) =>
      ipcRenderer.invoke('automations:remove', projectId, scheduleId),
    runNow: (projectId: string, scheduleId: string) =>
      ipcRenderer.invoke('automations:run-now', projectId, scheduleId),
    cleanupRuns: (projectId: string, scheduleId: string) =>
      ipcRenderer.invoke('automations:cleanup-runs', projectId, scheduleId),
    listBranchCi: (projectId: string) =>
      ipcRenderer.invoke('automations:list-branch-ci', projectId),
    upsertBranchCi: (projectId: string, input: unknown) =>
      ipcRenderer.invoke('automations:upsert-branch-ci', projectId, input),
    removeBranchCi: (projectId: string, id: string) =>
      ipcRenderer.invoke('automations:remove-branch-ci', projectId, id),
    testBranchCi: (projectId: string, trigger) =>
      ipcRenderer.invoke('automations:test-branch-ci', projectId, trigger),
    eventHistory: (projectId: string, id: string) =>
      ipcRenderer.invoke('automations:event-history', projectId, id),
    reportStartFailure: (projectId: string, threadId: string, failure) =>
      ipcRenderer.invoke('automations:report-start-failure', projectId, threadId, failure),
    schedulerHealth: () => ipcRenderer.invoke('automations:scheduler-health'),
    onSchedulerHealth: (
      handler: (health: import('@shared/types').AutomationSchedulerHealth) => void,
    ) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        payload: import('@shared/types').AutomationSchedulerHealth,
      ): void => {
        handler(payload)
      }
      ipcRenderer.on('automations:scheduler-health', listener)
      return (): void => {
        ipcRenderer.off('automations:scheduler-health', listener)
      }
    },
    canStart: (projectId: string, threadId: string) =>
      ipcRenderer.invoke('automations:can-start', projectId, threadId),
    onTriggered: (handler: (event: import('@shared/types').AutomationTriggerEvent) => void) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        payload: import('@shared/types').AutomationTriggerEvent,
      ): void => {
        handler(payload)
      }
      ipcRenderer.on('automations:triggered', listener)
      return (): void => {
        ipcRenderer.off('automations:triggered', listener)
      }
    },
  },
  appRun: {
    detect: (owner) => ipcRenderer.invoke('app-run:detect', owner),
    discover: (owner) => ipcRenderer.invoke('app-run:discover', owner),
    cancelDiscovery: (owner) => ipcRenderer.invoke('app-run:cancel-discovery', owner),
    devices: (owner, appId, variant) =>
      ipcRenderer.invoke('app-run:devices', owner, appId, variant),
    operations: (owner) => ipcRenderer.invoke('app-run:operations', owner),
    execute: (owner, selection, action) =>
      ipcRenderer.invoke('app-run:execute', owner, selection, action),
    cancel: (owner, id) => ipcRenderer.invoke('app-run:cancel', owner, id),
    stop: (owner, id) => ipcRenderer.invoke('app-run:stop', owner, id),
    setupOptions: (owner, platform) => ipcRenderer.invoke('app-run:setup-options', owner, platform),
    setup: (owner, input) => ipcRenderer.invoke('app-run:setup', owner, input),
  },
  appleDevelopment: {
    state: (projectId: string, threadId: string) =>
      ipcRenderer.invoke('apple-development:state', projectId, threadId),
    detectProject: (projectId: string) =>
      ipcRenderer.invoke('apple-development:detect-project', projectId),
    suggestion: (projectId: string) =>
      ipcRenderer.invoke('apple-development:suggestion', projectId),
    answerSuggestion: (projectId: string, answer: AppleSuggestionAnswer) =>
      ipcRenderer.invoke('apple-development:answer-suggestion', projectId, answer),
    setEnrolled: (projectId: string, threadId: string, enrolled: boolean) =>
      ipcRenderer.invoke('apple-development:set-enrolled', projectId, threadId, enrolled),
    discover: (projectId: string, threadId: string, includeMetadata: boolean) =>
      ipcRenderer.invoke('apple-development:discover', projectId, threadId, includeMetadata),
    destinations: (projectId: string, threadId: string, candidateId: string, schemeId: string) =>
      ipcRenderer.invoke(
        'apple-development:destinations',
        projectId,
        threadId,
        candidateId,
        schemeId,
      ),
    configure: (projectId: string, threadId: string, input: unknown) =>
      ipcRenderer.invoke('apple-development:configure', projectId, threadId, input),
    execute: (projectId: string, threadId: string, input: unknown) =>
      ipcRenderer.invoke('apple-development:execute', projectId, threadId, input),
    operation: (projectId: string, threadId: string, input: unknown) =>
      ipcRenderer.invoke('apple-development:operation', projectId, threadId, input),
    stopApp: (projectId: string, threadId: string, appSessionId: string) =>
      ipcRenderer.invoke('apple-development:stop-app', projectId, threadId, appSessionId),
  },
  instructions: {
    list: () => ipcRenderer.invoke('instructions:list'),
    read: (path: string) => ipcRenderer.invoke('instructions:read', path),
  },
  cursorRules: {
    list: () => ipcRenderer.invoke('cursor-rules:list'),
  },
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
    ) => ipcRenderer.invoke('terminal:create', cols, rows, meta),
    write: (sessionId: string, data: string) =>
      ipcRenderer.invoke('terminal:write', sessionId, data),
    resize: (sessionId: string, cols: number, rows: number) =>
      ipcRenderer.invoke('terminal:resize', sessionId, cols, rows),
    destroy: (sessionId: string) => ipcRenderer.invoke('terminal:destroy', sessionId),
    setMeta: (sessionId: string, meta: { label?: string; threadId?: string | null }) =>
      ipcRenderer.invoke('terminal:set-meta', sessionId, meta),
    setActive: (sessionId: string) => ipcRenderer.invoke('terminal:set-active', sessionId),
    onOutput: (handler: (sessionId: string, data: string) => void) => {
      const listener = (_e: Electron.IpcRendererEvent, id: string, data: string): void => {
        handler(id, data)
      }
      ipcRenderer.on('terminal:output', listener)
      return (): void => {
        ipcRenderer.off('terminal:output', listener)
      }
    },
    onExit: (handler: (sessionId: string, code: number) => void) => {
      const listener = (_e: Electron.IpcRendererEvent, id: string, code: number): void => {
        handler(id, code)
      }
      ipcRenderer.on('terminal:exit', listener)
      return (): void => {
        ipcRenderer.off('terminal:exit', listener)
      }
    },
    onRunCommand: (handler: (command: string) => void) => {
      const listener = (_e: Electron.IpcRendererEvent, command: string): void => {
        handler(command)
      }
      ipcRenderer.on('terminal:run-command', listener)
      return (): void => {
        ipcRenderer.off('terminal:run-command', listener)
      }
    },
  },
  git: {
    isAvailable: (projectId: string, threadId: string) =>
      ipcRenderer.invoke('git:is-available', projectId, threadId),
    status: (projectId: string, threadId: string) =>
      ipcRenderer.invoke('git:status', projectId, threadId),
    changeStats: (projectId: string, threadId: string) =>
      ipcRenderer.invoke('git:change-stats', projectId, threadId),
    threadChangeSummary: (
      refs: Array<{ projectId: string; threadId: string }>,
      opts?: { fresh?: boolean },
    ) => ipcRenderer.invoke('git:thread-change-summary', refs, opts),
    fileDiff: (projectId: string, threadId: string, path: string, staged: boolean) =>
      ipcRenderer.invoke('git:file-diff', projectId, threadId, path, staged),
    workingFileDiff: (projectId: string, threadId: string, path: string) =>
      ipcRenderer.invoke('git:working-file-diff', projectId, threadId, path),
    committedChanges: (projectId: string, threadId: string) =>
      ipcRenderer.invoke('git:committed-changes', projectId, threadId),
    committedFileDiff: (projectId: string, threadId: string, path: string) =>
      ipcRenderer.invoke('git:committed-file-diff', projectId, threadId, path),
    currentBranch: (projectId: string, threadId: string) =>
      ipcRenderer.invoke('git:current-branch', projectId, threadId),
    branchStatus: (projectId: string, threadId: string, forBranch?: string) =>
      ipcRenderer.invoke('git:branch-status', projectId, threadId, forBranch),
    worktreeAttachment: (projectId: string, threadId: string) =>
      ipcRenderer.invoke('git:worktree-attachment', projectId, threadId),
    reattachWorktree: (projectId: string, threadId: string) =>
      ipcRenderer.invoke('git:reattach-worktree', projectId, threadId),
    restoreWorktree: (projectId: string, threadId: string) =>
      ipcRenderer.invoke('git:restore-worktree', projectId, threadId),
    promptState: (projectId: string, threadId: string) =>
      ipcRenderer.invoke('git:prompt-state', projectId, threadId),
    checkoutBranch: (projectId: string, threadId: string, branch: string) =>
      ipcRenderer.invoke('git:checkout-branch', projectId, threadId, branch),
    setPathStaged: (projectId: string, threadId: string, path: string, staged: boolean) =>
      ipcRenderer.invoke('git:set-path-staged', projectId, threadId, path, staged),
    setLinesStaged: (
      projectId: string,
      threadId: string,
      path: string,
      staged: boolean,
      selection: GitLineSelection,
    ) => ipcRenderer.invoke('git:set-lines-staged', projectId, threadId, path, staged, selection),
    listBranches: (projectId: string, threadId: string) =>
      ipcRenderer.invoke('git:list-branches', projectId, threadId),
    getDefaultBranch: (projectId: string, threadId: string) =>
      ipcRenderer.invoke('git:get-default-branch', projectId, threadId),
    sessionBackup: (projectId: string, threadId: string) =>
      ipcRenderer.invoke('git:session-backup', projectId, threadId),
    restoreBackup: (projectId: string, threadId: string, expectedRef: string) =>
      ipcRenderer.invoke('git:restore-backup', projectId, threadId, expectedRef),
    onWorkingTreeChanged: (handler: (root: string) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, root: string): void => {
        handler(root)
      }
      ipcRenderer.on('git:working-tree-changed', listener)
      return (): void => {
        ipcRenderer.off('git:working-tree-changed', listener)
      }
    },
  },
  gh: {
    status: () => ipcRenderer.invoke('gh:status'),
    invalidateReadCache: () => ipcRenderer.invoke('gh:invalidate-read-cache'),
    setListWatch: (watching: boolean, includeMyPrs: boolean) =>
      ipcRenderer.invoke('gh:set-list-watch', watching, includeMyPrs),
    onListsTick: (handler: () => void) => {
      const listener = (): void => {
        handler()
      }
      ipcRenderer.on('gh:lists-tick', listener)
      return (): void => {
        ipcRenderer.off('gh:lists-tick', listener)
      }
    },
    listMyOpenPrs: () => ipcRenderer.invoke('gh:list-my-open-prs'),
    listWorkspaceOpenPrs: () => ipcRenderer.invoke('gh:list-workspace-open-prs'),
    prChecks: (owner: string, repo: string, number: number) =>
      ipcRenderer.invoke('gh:pr-checks', owner, repo, number),
    prDetails: (owner: string, repo: string, number: number) =>
      ipcRenderer.invoke('gh:pr-details', owner, repo, number),
    prFileDiff: (owner: string, repo: string, number: number, path: string) =>
      ipcRenderer.invoke('gh:pr-file-diff', owner, repo, number, path),
    resolvePrUrl: (url: string) => ipcRenderer.invoke('gh:resolve-pr-url', url),
    agentPrLinks: () => ipcRenderer.invoke('gh:agent-pr-links'),
    prThreadRelationships: (pr: import('@shared/git/github-pr-url.ts').GithubPrRef) =>
      ipcRenderer.invoke('gh:pr-thread-relationships', pr),
    threadPrRelationships: (threadId: string) =>
      ipcRenderer.invoke('gh:thread-pr-relationships', threadId),
    rerunFailedRuns: (owner: string, repo: string, number: number) =>
      ipcRenderer.invoke('gh:rerun-failed-runs', owner, repo, number),
    createPrForThread: (projectId: string, threadId: string, request: PrComposerCreateRequest) =>
      ipcRenderer.invoke('gh:create-pr-for-thread', projectId, threadId, request),
    approvePr: (owner: string, repo: string, number: number) =>
      ipcRenderer.invoke('gh:approve-pr', owner, repo, number),
    markPrReady: (owner: string, repo: string, number: number) =>
      ipcRenderer.invoke('gh:mark-pr-ready', owner, repo, number),
    enableAutoMerge: (owner: string, repo: string, number: number) =>
      ipcRenderer.invoke('gh:enable-auto-merge', owner, repo, number),
    replyToReviewThread: (
      owner: string,
      repo: string,
      number: number,
      threadId: string,
      body: string,
    ) => ipcRenderer.invoke('gh:reply-to-review-thread', owner, repo, number, threadId, body),
    setReviewThreadResolved: (
      owner: string,
      repo: string,
      number: number,
      threadId: string,
      resolved: boolean,
    ) =>
      ipcRenderer.invoke('gh:set-review-thread-resolved', owner, repo, number, threadId, resolved),
  },
  shell: {
    openExternal: (url: string) => ipcRenderer.invoke('shell:open-external', url),
  },
  editors: {
    list: () => ipcRenderer.invoke('editors:list'),
    open: (projectId: string, threadId: string, editorId: string) =>
      ipcRenderer.invoke('editors:open', projectId, threadId, editorId),
  },
  panes: {
    popout: (mode: import('@shared/types/state.ts').RightPanelMode, seed?: unknown) =>
      ipcRenderer.invoke('panes:popout', mode, seed),
    takePopoutSeed: (mode: import('@shared/types/state.ts').RightPanelMode) =>
      ipcRenderer.invoke('panes:take-popout-seed', mode),
    onSwitchMode: (
      handler: (mode: import('@shared/types/state.ts').RightPanelMode) => void,
    ): (() => void) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        mode: import('@shared/types/state.ts').RightPanelMode,
      ): void => {
        handler(mode)
      }
      ipcRenderer.on('popout:switch-mode', listener)
      return () => {
        ipcRenderer.removeListener('popout:switch-mode', listener)
      }
    },
  },
}
contextBridge.exposeInMainWorld('api', api)

// `File.path` was removed in Electron 32; the renderer asks the preload instead.
const filePathBridge: FilePathBridge = {
  pathForFile: (file: File) => webUtils.getPathForFile(file),
}
contextBridge.exposeInMainWorld('copseFiles', filePathBridge)

if (__COPSE_TEST_SCENARIOS__ && process.env['COPSE_E2E'] === '1') {
  const errorToasts: string[] = []
  contextBridge.exposeInMainWorld('__copseE2e', {
    pushErrorToast(message: string) {
      errorToasts.push(message)
    },
    getErrorToasts() {
      return [...errorToasts]
    },
    setMockScenario(id: string, scenario: unknown, scope?: string) {
      return ipcRenderer.invoke('test:setMockScenario', id, scenario, scope)
    },
    mockScenarioStatus(id: string) {
      return ipcRenderer.invoke('test:mockScenarioStatus', id)
    },
    releaseMockScenario(id: string, hold: string) {
      return ipcRenderer.invoke('test:releaseMockScenario', id, hold)
    },
    assertMockScenarioComplete(id: string) {
      return ipcRenderer.invoke('test:assertMockScenarioComplete', id)
    },
    clearMockScenarios() {
      return ipcRenderer.invoke('test:clearMockScenarios')
    },
    requestSshPrompt(prompt: string, kind: 'confirm' | 'secret') {
      return ipcRenderer.invoke('test:requestSshPrompt', prompt, kind)
    },
    requestCloseConfirm() {
      return ipcRenderer.invoke('test:requestCloseConfirm')
    },
    setCloseConfirmContainerRuns(threadIds: string[]) {
      return ipcRenderer.invoke('test:setCloseConfirmContainerRuns', threadIds)
    },
    emitContainerRun(progress: unknown) {
      return ipcRenderer.invoke('test:emitContainerRun', progress)
    },
    createMainWindow() {
      return ipcRenderer.invoke('test:createMainWindow')
    },
    markQuit() {
      return ipcRenderer.invoke('test:markQuit')
    },
    openWorkspace(root: string) {
      return ipcRenderer.invoke('test:openWorkspace', root)
    },
    requestAcpPackageInstallApproval(scenario: 'install' | 'upgrade' | 'mixed' = 'install') {
      return ipcRenderer.invoke('test:requestAcpPackageInstallApproval', scenario)
    },
    requestRemoteWatcherInstallApproval() {
      return ipcRenderer.invoke('test:requestRemoteWatcherInstallApproval')
    },
    startSshWorker(hostId: string) {
      return ipcRenderer.invoke('test:startSshWorker', hostId)
    },
    emitAgentChunks(threadId: string, chunks: unknown[]) {
      return ipcRenderer.invoke('test:emitAgentChunks', threadId, chunks)
    },
    emitApprovalRequests(requests: unknown) {
      return ipcRenderer.invoke('test:emitApprovalRequests', requests)
    },
    cancelApprovalRequest(id: string) {
      return ipcRenderer.invoke('test:cancelApprovalRequest', id)
    },
    setSemanticIndexScaleGuard(phase: 'limited' | 'skipped', reason: string) {
      return ipcRenderer.invoke('test:setSemanticIndexScaleGuard', phase, reason)
    },
    setPortRows(rows: unknown) {
      return ipcRenderer.invoke('test:setPortRows', rows)
    },
    setVncNearbyServers(servers: unknown) {
      return ipcRenderer.invoke('test:setVncNearbyServers', servers)
    },
    setSimulatorDesktop(value: unknown) {
      return ipcRenderer.invoke('test:setSimulatorDesktop', value)
    },
    showSimulatorDesktop(udid: string) {
      return ipcRenderer.invoke('test:showSimulatorDesktop', udid)
    },
  })
}
