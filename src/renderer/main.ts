import { attachMobileChat } from './controller/mobile-chat.ts'
import { attachRemotePublisher } from './controller/remote-publisher.ts'
import './styles/tokens.css'
// Shared markdown styling lives in the renderer package; agent-pane maps its
// theme tokens onto the sheet's `--sm-*` knobs (see the bridge in
// styles/global/markdown.css). Imported before global.css so app rules win
// ties. The `.streaming-markdown` scope class is added to each render sink.
import '@copse/streaming-markdown/styles/default.css'
import './styles/global.css'
import './styles/themes.css'
import './styles/global/popout.css'

import { createStore } from '@shared/store/store.ts'
import { openNewProjectThread } from './controller/projects.ts'
import {
  isPrunableBlankThread,
  nextThreadId,
  prevThreadId,
  switchThread,
} from '@shared/store/thread-helpers.ts'
import { mountWelcome } from './views/welcome.ts'
import { mountTitlebar } from './views/titlebar.ts'
import { mountProjectsPane } from './views/projects-pane.ts'
import { mountChatSurface } from './views/chat-surface.ts'
import { mountFileTree } from './views/file-tree.ts'
import { mountContextPanel } from './views/context-panel.ts'
import { mountRightPanelLayout } from './views/right-panel-layout.ts'
import { mountTerminalsPane } from './views/terminals-pane.ts'
import { mountAgentTasks } from './views/agent-tasks.ts'
import { mountSupervisedTasks } from './views/supervised-tasks.ts'
import { mountReviewPane } from './views/review-pane.ts'
import { mountMemoriesPane } from './views/memories-pane.ts'
import { mountThreadContextPane } from './views/thread-context-panel.ts'
import { mountSideChatPane } from './views/side-chat-panel.ts'
import { mountPortsSection } from './views/ports-section.ts'
import { mountTerminalRailResizers } from './views/terminal-rail-resizer.ts'
import { mountRoadmapPane } from './views/roadmap-pane.ts'
import { mountBrowserPane } from './views/browser-pane.ts'
import { mountVncPane } from './views/vnc-pane.ts'
import { isAnyDialogOpen } from './views/dialog-shell.ts'
import {
  mountSettingsDialog,
  openSettingsDialog,
  openModelSettings,
  isSettingsDialogOpen,
  closeSettingsDialog,
  applyUiAccent,
  applyUiTint,
  isUiTintStrength,
  DEFAULT_TINT_COLOR,
  DEFAULT_TINT_STRENGTH,
  DEFAULT_ACCENT_COLOR,
} from './views/settings-dialog.ts'
import { resolveTheme, applyThemeToDocument, watchSystemTheme } from './dom/theme.ts'
import { restoreUiScale, bumpUiScale, resetUiScale } from './dom/ui-scale.ts'
import {
  mountOnboardingDialog,
  openOnboardingDialog,
  shouldShowOnboarding,
} from './views/onboarding-dialog.ts'
import { mountSshStatusBanner } from './views/ssh-status-banner.ts'
import { mountApprovalDialog } from './views/approval-dialog.ts'
import { mountAskUserDialog } from './views/ask-user-dialog.ts'
import { mountAlertThreadNavigation } from './controller/alert-navigation.ts'
import { mountDeepLinkNavigation } from './controller/deep-link-navigation.ts'
import { mountSshPromptDialog } from './views/ssh-prompt-dialog.ts'
import { mountUpdatePromptDialog } from './views/update-prompt-dialog.ts'
import { mountProductAnnouncements } from './views/product-announcement-dialog.ts'
import { announcementCatalog } from './announcement-catalog.ts'
import { registerUiKit } from './ui/index.ts'
import { installTooltips } from './dom/tooltip.ts'
import { mountConfirmDialog, showConfirmDialog } from './views/confirm-dialog.ts'
import { mountCloseConfirm } from './views/close-confirm.ts'

registerUiKit()
import {
  mountFileSearchDialog,
  openFileSearchDialog,
  closeFileSearchDialog,
  isFileSearchDialogOpen,
} from './views/file-search-dialog.ts'
import {
  mountCommandPalette,
  openCommandPalette,
  closeCommandPalette,
  isCommandPaletteOpen,
} from './views/command-palette.ts'
import {
  mountConversationSearch,
  openConversationSearch,
  closeConversationSearch,
  isConversationSearchOpen,
} from './views/conversation-search.ts'
import {
  mountKeyboardShortcutsDialog,
  openKeyboardShortcutsDialog,
  closeKeyboardShortcutsDialog,
  isKeyboardShortcutsDialogOpen,
} from './views/keyboard-shortcuts-dialog.ts'
import { mountProcessManagerDialog } from './views/process-manager-dialog.ts'
import { mountActivityHome } from './views/activity-home.ts'
import { mountActivityPanel, openActivityPanel } from './views/activity-panel.ts'
import type { ActivitySources } from './views/activity-view.ts'
import { startAgentController } from './controller/agent.ts'
import { attachDiffState } from './controller/diff-state.ts'
import { attachAutomationController } from './controller/automations.ts'
import { attachAutomationAppearance } from './controller/automation-appearance.ts'
import { attachBestValueDefaultResolver } from './controller/best-value-default.ts'
import { attachProviderInvalidationWarning } from './controller/provider-invalidation.ts'
import {
  loadProjects,
  attachAutosave,
  setNavigationOwnership,
  markNavigationRestored,
  suspendNavigationWrites,
} from './controller/persistence.ts'
import { deleteThreadAfterNativeReview } from './controller/delete-thread.ts'
import { ipcErrorMessage } from './ipc-error-message.ts'
import { begin as perfBegin, mark as perfMark } from './perf.ts'
import { startPerfAutopilot } from './perf-autopilot.ts'
import { attachThreadHydration } from './controller/thread-hydration.ts'
import { attachImportedCursorAgentRefresh } from './controller/imported-cursor-agent-refresh.ts'
import { attachPrPanelFollow } from './controller/pr-panel-follow.ts'
import { startExternalCursorAgentSync } from './controller/external-cursor-agent-sync.ts'
import { loadStartupSettings } from './controller/startup-settings.ts'
import {
  addProjectFromPath,
  attachProjectThreadCache,
  preloadSidebarThreads,
  restoreProject,
} from './controller/projects.ts'
import {
  openRightPanel,
  openRightPanelWithWorkspace,
  toggleFilesPaneWithWorkspace,
  toggleProjectsPane,
  syncFilesPaneDom,
  openCanvasArtefact,
  showCanvasArtefact,
} from './controller/panels.ts'
import { selectActiveWorkspace } from './controller/active-workspace.ts'
import type { RightPanelMode } from '@shared/types/state.ts'
import {
  getArtefactContent,
  setArtefactContent,
  setArtefactPreview,
  setArtefactShowHandler,
} from './canvas/artefact-previews.ts'
import { loadMonaco } from './monaco/setup.ts'
import { mountPaneResizers, parseSavedLayout } from './views/pane-resizer.ts'
import { bindChatComposerLayout } from './views/chat-layout.ts'
import { DEFAULT_APP_CHAT_MODEL } from '@shared/lm-studio-defaults.ts'
import {
  registerPanelKeyboardShortcuts,
  matchFindInChatShortcut,
  matchUiScaleShortcut,
  matchCommandPaletteShortcut,
  matchActivityPanelShortcut,
} from './keyboard-shortcuts.ts'
import { showErrorToast } from './views/toast.ts'
import { mountPortraitRightPanelLayout } from './views/portrait-right-panel-layout.ts'
import { mountPopoutTitlebar } from './popout/popout-titlebar.ts'
import { applyPopoutSeed } from './popout/pane-popout-seed.ts'
import {
  isRightPanelPosition,
  isThreadGroupMode,
  isThreadSortMode,
  isThemePreference,
  DEFAULT_THEME_PREFERENCE,
} from '@shared/types/state.ts'
import { installArtifactImagePolicy } from './markdown/artifact-image-policy.ts'
import { installSanitizerBackend } from './markdown/sanitizer-backend.ts'
import { installHighlighterBackend } from './markdown/highlighter-backend.ts'
import { installAppLinkDecorator } from './markdown/link-decorator.ts'
import { memberOf } from '@shared/member-of.ts'

// Inject host markdown policies into @copse/streaming-markdown before any view
// renders: turn remote-agent artifact <img> tags into inert placeholders that
// hydrateRemoteArtifactImages() resolves after sanitization. The sanitizer
// backend resolves the native Sanitizer API synchronously (Electron) or lazily
// loads DOMPurify where it is absent; boot() awaits it before the first render.
const sanitizerReady = installSanitizerBackend()
// Highlighting is a pluggable backend too (streaming-markdown #37): without it,
// fenced code renders as plain text with no `hljs-*` token spans. Lazily load the
// highlight.js backend (code-split, off the eager path) and register it; boot()
// awaits it before the first render.
const highlighterReady = installHighlighterBackend()
installArtifactImagePolicy()
// streaming-markdown 0.10.0 ships a neutral default link decorator (#112); opt
// back into the workspace/browser `data-*` link hooks our click handlers bind.
installAppLinkDecorator()

const store = createStore()
const api = window.api

// A pane pop-out window loads this same renderer with `?popout=<mode>`. In that
// mode we boot the app normally (so the pane gets the real workspace/threads),
// but force the pane open and let popout.css hide the projects sidebar, chat,
// and titlebar so the detached window shows only that pane.
const POPOUT_MODES = [
  'explorer',
  'context',
  'side-chat',
  'terminal',
  'changes',
  'prs',
  'browser',
  'memories',
  'roadmap',
  'vnc',
] as const satisfies readonly RightPanelMode[]
const isPopoutMode = memberOf(POPOUT_MODES)
function getPopoutMode(): RightPanelMode | null {
  const raw = new URLSearchParams(window.location.search).get('popout')
  return isPopoutMode(raw) ? raw : null
}
const popoutMode = getPopoutMode()
if (popoutMode) {
  document.documentElement.classList.add('is-popout')
  document.documentElement.setAttribute('data-popout-mode', popoutMode)
}
// A pop-out restores the same project as its parent, but it does not own where
// the workspace is pointed — the main process rejects `setNavigation` from any
// window that is not a registered full main window. Declared here, beside the
// other pop-out boot decisions, and before `boot()` reaches `restoreProject`.
setNavigationOwnership(popoutMode === null)
// Autosave is attached long before `loadProjects` resolves, and a flush in that
// window would persist the store's not-yet-restored `activeProjectId: null` over
// the real one. Closed here, reopened once the restore lands.
suspendNavigationWrites()

// The app shell ships these mount points in index.html; a missing one is a
// build/markup bug we want to surface loudly rather than silently no-op.
function requireElement(id: string): HTMLElement {
  const el = document.getElementById(id)
  if (!el) throw new Error(`Required element #${id} not found`)
  return el
}

// Catch-all for IPC/promise failures that would otherwise vanish silently
// (many call sites dispatch with `void api.…()`). Surface them to the user.
window.addEventListener('unhandledrejection', (event) => {
  // Monaco throws when diff compute races model disposal (e.g. staged-diff accept)
  // or when hideUnchangedRegions refresh cancels an in-flight compute.
  if (
    event.reason instanceof Error &&
    (event.reason.message === 'no diff result available' || event.reason.message === 'Canceled')
  ) {
    event.preventDefault()
    return
  }
  showErrorToast('Unexpected error', event.reason)
})

let layoutMounted = false
let unmountPopoutTitlebar: (() => void) | null = null
let handleStopShortcut: ((key: 'Escape' | 'Enter', target: EventTarget | null) => boolean) | null =
  null
// Set once the full layout mounts; the invalidation warning can be wired up
// before the input bar (and its model picker) exist.
let focusThreadModelPicker: (() => void) | null = null
let openProcessManager: (() => void) | null = null
// The two request queues the Activity views read; set once the dialogs are mounted.
let activitySources: ActivitySources | null = null

async function boot(): Promise<void> {
  // DEBUG BRANCH: the outermost span a user would call "opening the app" —
  // everything from the renderer script running to the restored project being
  // on screen and interactive.
  const endBoot = perfBegin('renderer:boot')
  perfMark('renderer:boot-start')
  // Sanitizer and highlighter backends must be in place before any markdown sink
  // renders. The sanitizer resolves instantly on the native path (only awaits a
  // load if DOMPurify had to be lazily pulled in); the highlighter awaits its
  // code-split highlight.js chunk so code blocks get their hljs token spans.
  await Promise.all([sanitizerReady, highlighterReady])
  // Delegated, so it covers every `[data-tooltip]` mounted later — including
  // pane contents that render long after boot.
  installTooltips()
  mountSettingsDialog(store, api)
  mountOnboardingDialog(store, api)
  const approvalRequests = mountApprovalDialog(api, store)
  const askUserRequests = mountAskUserDialog(api, store)
  void api.agent.replayPendingDecisions().catch((error: unknown) => {
    console.error('[agent] could not restore pending decisions:', error)
  })
  // A clicked notification about a thread opens it here (main picks the window).
  mountAlertThreadNavigation(store, api)
  mountSshPromptDialog(api)
  mountUpdatePromptDialog(api)
  mountConfirmDialog()
  // Mounted after the confirm dialog it prompts through, so a close arriving
  // during boot has somewhere to render.
  mountCloseConfirm(api, store)
  mountFileSearchDialog(store, api)
  mountCommandPalette(store, api)
  mountKeyboardShortcutsDialog()
  openProcessManager = mountProcessManagerDialog(api, store)
  // Lists every pending request the two dialogs above hold, and answers
  // approvals back through the approval dialog's own queue.
  activitySources = { approvals: approvalRequests, questions: askUserRequests }
  mountActivityPanel(api, store, activitySources)
  mountSshStatusBanner(store, api)

  // Load persisted user preferences before the main layout mounts.
  perfMark('renderer:dialogs-mounted')
  const startupSettings = await loadStartupSettings(api.settings)
  perfMark('renderer:settings-loaded')
  const rawSavedModel = startupSettings.model
  const savedModel = typeof rawSavedModel === 'string' ? rawSavedModel : null
  const savedLayout = startupSettings.layout
  const savedAutoPortraitRightPanel = startupSettings.autoPortraitRightPanel
  const savedRightPanelPosition = startupSettings.rightPanelPosition
  const savedSidebarThreadSort = startupSettings.sidebarThreadSort
  const savedSidebarThreadGroup = startupSettings.sidebarThreadGroup
  const savedOpenLinksInBuiltInBrowser = startupSettings.openLinksInBuiltInBrowser
  const savedDeveloperMode = startupSettings.developerMode
  // Theme and editor font size persist too. Restore them here (the store
  // otherwise keeps its dark/14 defaults on every launch) and apply the theme to
  // the document root before the layout paints — panes read both from the store
  // as they mount below, so no post-mount re-theming is needed.
  const savedTheme = startupSettings.theme
  const themePreference = isThemePreference(savedTheme) ? savedTheme : DEFAULT_THEME_PREFERENCE
  // `system` resolves against the OS here; a watcher below keeps it live.
  const theme = resolveTheme(themePreference)
  const savedFontSize = startupSettings.fontSize
  const fontSize =
    typeof savedFontSize === 'number' && savedFontSize >= 8 && savedFontSize <= 32
      ? savedFontSize
      : store.getState().fontSize
  // Interface scale drives CSS --ui-scale (spacing + type tokens). Apply before
  // paint so the shell does not flash at 100% then jump.
  const uiScale = restoreUiScale(startupSettings.uiScale)
  applyThemeToDocument(theme)
  // When the preference is `system`, follow OS light/dark flips live so the app
  // re-themes without a relaunch. Reads the preference from the store each time,
  // so switching to a pinned theme in Settings stops the OS from overriding it.
  watchSystemTheme(
    () => store.getState().themePreference,
    (nextTheme) => {
      applyThemeToDocument(nextTheme)
      store.setState({ theme: nextTheme })
    },
  )
  // Restore the interaction accent and whole-app tint before the layout paints
  // so controls and surfaces do not flash their defaults before shifting.
  const savedAccentColor = startupSettings.uiAccentColor
  applyUiAccent(typeof savedAccentColor === 'string' ? savedAccentColor : DEFAULT_ACCENT_COLOR)
  const savedTintColor = startupSettings.uiTintColor
  const savedTintStrength = startupSettings.uiTintStrength
  applyUiTint(
    typeof savedTintColor === 'string' ? savedTintColor : DEFAULT_TINT_COLOR,
    isUiTintStrength(savedTintStrength) ? savedTintStrength : DEFAULT_TINT_STRENGTH,
  )
  store.setState({
    settings: { model: savedModel ?? DEFAULT_APP_CHAT_MODEL },
    layout: parseSavedLayout(savedLayout),
    theme,
    themePreference,
    fontSize,
    uiScale,
    animateAgentAvatars: startupSettings.animateAgentAvatars !== false,
    conciseThreadsEnabled: startupSettings.conciseThreadsEnabled !== false,
    autoPortraitRightPanel:
      typeof savedAutoPortraitRightPanel === 'boolean' ? savedAutoPortraitRightPanel : true,
    rightPanelPosition: isRightPanelPosition(savedRightPanelPosition)
      ? savedRightPanelPosition
      : 'auto',
    sidebarThreadSort: isThreadSortMode(savedSidebarThreadSort)
      ? savedSidebarThreadSort
      : 'activity',
    sidebarThreadSortReverse: startupSettings.sidebarThreadSortReverse === true,
    sidebarThreadGroup: isThreadGroupMode(savedSidebarThreadGroup)
      ? savedSidebarThreadGroup
      : 'project',
    openLinksInBuiltInBrowser:
      typeof savedOpenLinksInBuiltInBrowser === 'boolean' ? savedOpenLinksInBuiltInBrowser : true,
    developerMode: typeof savedDeveloperMode === 'boolean' ? savedDeveloperMode : false,
  })
  // Reflect the "open links in built-in browser" choice onto the document root so
  // CSS can flag external links with an icon (and re-sync when Settings saves).
  const applyExternalLinkMarks = (): void => {
    document.documentElement.classList.toggle(
      'mark-external-links',
      !store.getState().openLinksInBuiltInBrowser,
    )
  }
  applyExternalLinkMarks()
  store.on('settings_changed', applyExternalLinkMarks)
  // Hand-rolled deferred: the public demo runs boot() in ordinary browsers,
  // some older than `Promise.withResolvers` (see main.test.ts).
  let mobileRestored: () => void = () => {}
  const mobileReady = new Promise<void>((resolve) => {
    mobileRestored = resolve
  })
  // The preload exposes this bridge only in test-enabled E2E sessions.
  // Keep harness state out of the product ApiClient/protocol.
  attachAutomationAppearance(Object.hasOwn(window, '__copseE2e'))
  // A pop-out window is a secondary view of the same workspace; let the main
  // window own the agent loop and config autosave so the two don't race.
  if (!popoutMode) {
    startAgentController(store, api)
    attachAutosave(store, api)
    attachMobileChat(store, api, mobileReady)
    attachRemotePublisher(store, api)
    attachBestValueDefaultResolver(store, api)
    attachProviderInvalidationWarning(store, api, {
      warn: showConfirmDialog,
      openSettings: openModelSettings,
      openThreadModelPicker: () => focusThreadModelPicker?.(),
    })
    attachAutomationController(store, api)
    // When `gh_pr_create` turns the diff you're reading into a PR, move the
    // Changes panel on to it. Only the main window: a pop-out is pinned to the
    // one pane it was opened for.
    attachPrPanelFollow(store, api)
    // Outside Cursor cloud agents for the open project — first tick after one
    // interval, never on editor open.
    startExternalCursorAgentSync(store, api)
  } else {
    // …but the diff queue is shared workspace state, not agent ownership. Without
    // this the detached Changes pane has an empty `stagedDiffs` forever and never
    // renders its "Proposed" section (#1704). `revealOnShowDiff` stays off: a
    // pop-out is already pinned to one pane, so there is nothing to reveal.
    attachDiffState(store, api, { revealOnShowDiff: false })
  }
  attachProjectThreadCache(store)
  // PROTOTYPE (lazy thread loading): no-op unless main returned metadata-only
  // threads, i.e. unless COPSE_LAZY_THREADS=1.
  attachThreadHydration(store, api)
  if (!popoutMode) attachImportedCursorAgentRefresh(store, api)

  mountTitlebar(requireElement('titlebar'), store, api)

  // View ▸ Process Manager opens a live, read-only process table.
  api.menu.onProcessManager(() => openProcessManager?.())

  // File ▸ Settings… (Cmd+,) from the native menu opens the settings dialog.
  api.menu.onSettings(() => {
    if (!isSettingsDialogOpen()) openSettingsDialog()
  })

  // File ▸ New Thread (Cmd/Ctrl+N) opens a fresh composer, mirroring the
  // sidebar's New project button. No-op until a workspace is open.
  api.menu.onNewThread(() => {
    if (!store.getState().workspaceRoot) return
    ensureLayout()
    openNewProjectThread(store, api)
  })

  api.menu.onToggleSidebar(() => {
    ensureLayout()
    toggleProjectsPane(store)
  })
  api.menu.onTogglePanel(() => {
    ensureLayout()
    toggleFilesPaneWithWorkspace(store, api)
  })
  api.menu.onShowExplorer(() => {
    ensureLayout()
    openRightPanelWithWorkspace(store, api, 'explorer')
  })
  api.menu.onShowTerminal(() => {
    ensureLayout()
    store.emit('request_full_access_terminal')
  })
  api.menu.onShowChanges(() => {
    ensureLayout()
    openRightPanelWithWorkspace(store, api, 'changes')
  })
  api.menu.onShowBrowser(() => {
    ensureLayout()
    openRightPanelWithWorkspace(store, api, 'browser')
  })

  // View ▸ Focus Address Bar (Cmd/Ctrl+L). Opens the Browser pane first so the
  // shortcut works from anywhere, then hands off to browser-pane.ts, which owns
  // the tabs and therefore knows which address bar is the active one.
  api.menu.onFocusBrowserUrlBar(() => {
    ensureLayout()
    openRightPanelWithWorkspace(store, api, 'browser')
    store.emit('browser_url_bar_focus_requested')
  })

  // Help ▸ Keyboard Shortcuts (Cmd/Ctrl+/) opens the shortcut cheat sheet. Unlike
  // the panel items it needs no workspace, so it works from the welcome screen too.
  api.menu.onKeyboardShortcuts(() => {
    openKeyboardShortcutsDialog()
  })

  // View ▸ Zoom In/Out/Actual Size — CSS --ui-scale (not Chromium page zoom).
  api.menu.onUiScaleZoomIn(() => {
    void bumpUiScale(store, api, 1)
  })
  api.menu.onUiScaleZoomOut(() => {
    void bumpUiScale(store, api, -1)
  })
  api.menu.onUiScaleReset(() => {
    void resetUiScale(store, api)
  })

  // MCP-UI canvas: ordinary resources open in the Browser pane. Provider
  // presentation references stay in the transcript and mount their own
  // process-isolated preview there.
  api.canvas.onArtefact((artefact) => {
    ensureLayout()
    // Record the thumbnail before the pane reacts, so a card rendered for this
    // turn's tool result already has one to show.
    //
    // Keyed strictly on the artefact's OWN thread — never the thread the user
    // happens to be viewing. `getActiveRunThread()` reads from AsyncLocalStorage
    // and `threadId` is optional for that reason, so falling back to
    // `activeThreadId` would file an unattributed artefact under whichever
    // thread is on screen, which is the cross-thread mixing the scoping exists
    // to prevent. An unattributed artefact simply gets no thumbnail: every other
    // unattributed path here fails closed the same way (the mirror keys under
    // `''`, tabs under `null`).
    const threadId = artefact.owner?.threadId ?? artefact.threadId
    if (threadId) {
      setArtefactPreview(threadId, artefact.title, artefact.preview)
    }
    if (artefact.owner) {
      setArtefactContent(artefact.owner.projectId, artefact.owner.threadId, artefact)
    }
    if (artefact.presentation !== 'inline') openCanvasArtefact(store, artefact)
  })
  setArtefactShowHandler((threadId, title) => {
    const projectId = store.getState().activeProjectId
    const cached = projectId ? getArtefactContent(projectId, threadId, title) : undefined
    if (cached) openCanvasArtefact(store, cached)
    else showCanvasArtefact(store, { threadId, title })
  })

  // The agent promoting an artefact it is happy with (browser_show).
  api.canvas.onShowArtefact((identity) => {
    ensureLayout()
    showCanvasArtefact(store, identity)
  })

  // File ▸ Open Folder… registers the chosen folder as a project and switches.
  api.workspace.onOpened((root) => {
    void addProjectFromPath(store, api, root).then(ensureLayout)
  })

  const endLoadProjects = perfBegin('renderer:load-projects')
  const { projects, projectGroups, activeProjectId, activeThreadId } = await loadProjects(api)
  endLoadProjects({ projects: projects.length })
  // Resolve the restored id against the projects actually loaded *before* it
  // reaches the store. Navigation is now per-window, and a window's record can
  // name a project this profile no longer has — so the raw id may match nothing.
  // `restoreProject` already corrects it in its own `setState`, but it returns
  // early on paths that never reach one: an SSH host that will not connect
  // leaves the store pointing at a project that is not in `projects`, and
  // everything reading `activeProjectId` then finds nothing — the sidebar's
  // active row, and `ssh-status-banner`, which is gated on it and so never
  // renders the disconnect banner that path exists to show.
  const [firstProject] = projects
  const active = firstProject
    ? (projects.find((p) => p.id === activeProjectId) ?? firstProject)
    : undefined
  store.setState({ projects, projectGroups, activeProjectId: active?.id ?? null })
  // The baseline stays the value that was *restored*, not the resolved one, so
  // a correction here is a real change and the next flush heals the record.
  markNavigationRestored({ activeProjectId, activeThreadId })

  if (active) {
    // Mount the panel immediately rather than waiting for restoreProject() to
    // finish — a large project's thread load (or a slow SSH connect) can take a
    // while, and every mounted pane already renders its own empty/loading state
    // and updates reactively once the restore below selects the workspace.
    ensureLayout()
    perfMark('renderer:layout-mounted')
    const endRestore = perfBegin('renderer:restore-project')
    await restoreProject(store, api, active.id, activeThreadId)
    endRestore()
    endBoot({ projects: projects.length })
    // Other projects' thread titles arrive behind the active project's, so the
    // sidebar lists them without waiting for a switch.
    void preloadSidebarThreads(store, api)
    // Debug branch, inert without COPSE_PERF_AUTOPILOT=1. Started only on the
    // path that has a workspace mounted, because it drives the real composer —
    // and only after restoreProject, so the thread it types into is the
    // restored one rather than whatever was on screen mid-restore.
    startPerfAutopilot(store)
  } else {
    endBoot({ projects: 0 })
    const unmountWelcome = mountWelcome(requireElement('welcome'), store, api)
    const unsubWelcome = selectActiveWorkspace(store, () => {
      unsubWelcome()
      unmountWelcome()
      ensureLayout()
    })
  }

  mobileRestored()

  if (!popoutMode) {
    mountDeepLinkNavigation(store, api)
    await api.deepLinks.ready()
  }

  // In a pop-out window, force the detached pane open once the workspace is
  // restored; popout.css collapses everything else to a single-pane window.
  if (popoutMode && store.getState().workspaceRoot) {
    await activatePopoutPane(popoutMode)
    return
  }

  // Never in a pop-out: the early return above only covers popouts that already
  // restored a workspace, but a fresh-profile popout would fall through here.
  if (!popoutMode) {
    const isNewUser = await shouldShowOnboarding(api)
    try {
      await mountProductAnnouncements(
        api.settings,
        announcementCatalog(),
        openSettingsDialog,
        isNewUser,
      )
    } catch (error) {
      showErrorToast('Could not load announcements', error)
    }
    if (isNewUser) openOnboardingDialog()
  }
}

function ensureLayout(): void {
  if (layoutMounted) return
  mountFullLayout()
  layoutMounted = true
  updateFilesPane()
  registerKeyboardShortcuts()
  registerPanelKeyboardShortcuts(store, api)
  if (popoutMode) {
    const app = document.getElementById('app')
    if (app && !unmountPopoutTitlebar) {
      unmountPopoutTitlebar = mountPopoutTitlebar(app, store, api)
    }
  }
}

// A pop-out window hosts exactly one detached pane. Opening it also replays the
// snapshot ("seed") the parent window stashed, so the pane arrives on the same
// selection the user was looking at rather than an empty default.
async function activatePopoutPane(mode: RightPanelMode): Promise<void> {
  ensureLayout()
  openRightPanel(store, mode)
  document.documentElement.setAttribute('data-popout-mode', mode)
  const seed = await api.panes.takePopoutSeed(mode)
  await applyPopoutSeed(mode, seed, store)
}

if (popoutMode) {
  api.panes.onSwitchMode((mode) => {
    if (!isPopoutMode(mode)) return
    void activatePopoutPane(mode)
  })
}

function mountFullLayout(): void {
  // Subscribe before any pane: selections run in subscription order inside
  // `setState`, so `#pane-files` is shown before a pane measures or fills it.
  store.select((s) => s.filesPaneOpen, updateFilesPane)
  // Kick off the Monaco bundle immediately so it loads in parallel with the rest
  // of the layout, but mount the editor-backed panes only once it resolves — the
  // editor library is no longer part of the initial app.js.
  const monacoReady = loadMonaco()
  mountProjectsPane(requireElement('pane-projects'), store, api)
  const inputRoot = requireElement('input-bar')
  const conversationRoot = requireElement('conversation')
  const inputBar = mountChatSurface(conversationRoot, inputRoot, store, api, {
    portraitPanelHost: requireElement('pane-chat'),
  })
  handleStopShortcut = inputBar.handleStopShortcut
  focusThreadModelPicker = inputBar.openModelPicker
  mountConversationSearch(conversationRoot)
  if (!inputRoot.querySelector('.prompt-input')) {
    throw new Error('Chat composer failed to mount (#input-bar missing .prompt-input)')
  }
  // The Activity view is the new-thread screen: shown above the docked composer
  // while the active thread is empty.
  const activityHome = activitySources
    ? mountActivityHome(requireElement('pane-chat'), api, store, activitySources)
    : null
  bindChatComposerLayout(store, activityHome?.setShown)
  mountFileTree(requireElement('file-tree-host'), store, api)
  mountRightPanelLayout(store)
  mountTerminalsPane(
    requireElement('terminals-list-host'),
    requireElement('terminals-viewer-host'),
    store,
    api,
  )
  mountAgentTasks(
    requireElement('terminals-list-host'),
    requireElement('agent-tasks-host'),
    store,
    api,
  )
  mountSupervisedTasks(requireElement('terminals-list-host'), store, api)
  mountPortsSection(requireElement('terminals-list-host'), store, api)
  mountTerminalRailResizers(requireElement('terminals-list-host'))
  mountBrowserPane(
    requireElement('browser-tabs-host'),
    requireElement('browser-viewer-host'),
    store,
    api,
  )
  mountVncPane(requireElement('vnc-controls-host'), requireElement('vnc-viewer-host'), store, api)
  mountThreadContextPane(
    requireElement('context-host'),
    requireElement('context-viewer-host'),
    store,
    api,
    activitySources?.questions,
  )
  mountSideChatPane(
    requireElement('side-chat-host'),
    requireElement('side-chat-viewer-host'),
    store,
    api,
  )
  mountMemoriesPane(
    requireElement('memories-host'),
    requireElement('memories-viewer-host'),
    store,
    api,
  )
  mountRoadmapPane(
    requireElement('roadmap-host'),
    requireElement('roadmap-viewer-host'),
    store,
    api,
  )
  void monacoReady.then((monaco) => {
    mountReviewPane(requireElement('pane-files'), store, api, monaco)
    mountContextPanel(requireElement('file-viewer'), store, api, monaco)
  })

  const body = document.getElementById('body')
  if (body) {
    mountPortraitRightPanelLayout(body, store)
    // Mount after portrait layout so its files-pane listener has already
    // selected stacked vs side-by-side geometry before widths are reconciled.
    mountPaneResizers(body, store, api)
  }

  updateFilesPane()
}

// The right pane (explorer + file viewer) is hidden by default so chat is
// full width; it shows when filesPaneOpen is set (toggle, or auto on file open).
function updateFilesPane(): void {
  syncFilesPaneDom(store)
}

function registerKeyboardShortcuts(): void {
  document.addEventListener('keydown', (e) => {
    const meta = e.ctrlKey || e.metaKey
    // Native dialogs own Escape, Enter, and their other keyboard interactions.
    // Keep Cmd/Ctrl+W swallowed so the menu cannot close the window while a
    // dialog is open, but leave the rest of the event to the dialog itself.
    if (meta && e.key === 'w') {
      e.preventDefault()
      if (!isAnyDialogOpen()) void confirmDeleteThread()
      return
    }
    if (isAnyDialogOpen()) return
    if (meta && e.key === 't') {
      e.preventDefault()
      openNewProjectThread(store, api)
    }
    // Also handle the shortcut in the renderer when a native menu accelerator
    // is unavailable (for example, a headless Electron window).
    if (meta && e.shiftKey && e.key.toLowerCase() === 'p') {
      e.preventDefault()
      openProcessManager?.()
    }
    // Cmd/Ctrl+Shift+A opens the Activity panel: what needs you, what is working.
    if (matchActivityPanelShortcut(e)) {
      e.preventDefault()
      openActivityPanel()
    }
    // Cmd/Ctrl+P opens the file quick-open palette (needs a workspace to search).
    if (meta && !e.shiftKey && e.key.toLowerCase() === 'p') {
      e.preventDefault()
      if (store.getState().workspaceRoot) openFileSearchDialog()
    }
    // Cmd/Ctrl+Shift+K opens the command palette (threads, projects, panels,
    // commands). Works without a workspace so its commands stay reachable.
    if (matchCommandPaletteShortcut(e)) {
      e.preventDefault()
      openCommandPalette()
    }
    // Cmd/Ctrl+F opens the in-conversation find bar (find-in-page for the chat).
    // Skipped while a dialog owns the screen so it can't open behind it. This
    // named four dialogs of the seventeen the renderer has; asking the DOM
    // covers the rest — an approval, an SSH passphrase, a confirm — each of
    // which is a question the find bar should not open underneath.
    if (matchFindInChatShortcut(e)) {
      if (isAnyDialogOpen()) return
      e.preventDefault()
      openConversationSearch()
    }
    // Cmd/Ctrl+O is handled by the native File ▸ Open Folder… menu accelerator.
    if (meta && e.key === ',') {
      e.preventDefault()
      openSettingsDialog()
    }
    // Cmd/Ctrl+/ opens the keyboard-shortcut cheat sheet (Help ▸ Keyboard Shortcuts).
    if (meta && e.key === '/') {
      e.preventDefault()
      openKeyboardShortcutsDialog()
    }
    // Cmd/Ctrl+=/−/0 adjust the CSS --ui-scale interface size. Bound here (not
    // only via the View menu) because the old Chromium zoom roles were silent
    // in this frameless shell — same pattern as Settings (Cmd/,).
    const uiScaleAction = matchUiScaleShortcut(e)
    if (uiScaleAction) {
      e.preventDefault()
      if (uiScaleAction === 'reset') void resetUiScale(store, api)
      else void bumpUiScale(store, api, uiScaleAction === 'in' ? 1 : -1)
    }
    if (e.key === 'Escape') {
      if (isCommandPaletteOpen()) {
        closeCommandPalette()
        return
      }
      if (isKeyboardShortcutsDialogOpen()) {
        closeKeyboardShortcutsDialog()
        return
      }
      if (isConversationSearchOpen()) {
        closeConversationSearch()
        return
      }
      if (isFileSearchDialogOpen()) {
        closeFileSearchDialog()
        return
      }
      if (isSettingsDialogOpen()) {
        closeSettingsDialog()
        return
      }
      if (handleStopShortcut?.('Escape', e.target)) e.preventDefault()
    }
    if (e.key === 'Enter' && handleStopShortcut?.('Enter', e.target)) {
      e.preventDefault()
    }
    // Ctrl+Tab / Ctrl+Shift+Tab cycle threads, matching browser and other
    // agent apps. Ctrl specifically (not Cmd), so it composes with macOS's
    // Cmd+Tab app switcher.
    if (e.ctrlKey && !e.metaKey && !e.altKey && e.key === 'Tab') {
      e.preventDefault()
      if (e.shiftKey) switchToPrevThread()
      else switchToNextThread()
    }
  })
}

async function confirmDeleteThread(): Promise<void> {
  const { activeThreadId, activeProjectId, threads } = store.getState()
  if (!activeThreadId || !activeProjectId || threads.length <= 1) return
  const thread = threads.find(({ id }) => id === activeThreadId)
  if (thread && thread.title === 'New Thread' && isPrunableBlankThread(store, thread)) {
    // Flush text below the normal debounce before crossing to main. The
    // composer is inert while its already-empty state is being retired.
    const composer = requireElement('input-bar')
    if (composer.inert) return
    composer.inert = true
    try {
      store.emit('composer_draft_flush')
      await deleteThreadAfterNativeReview(store, api, activeProjectId, activeThreadId, 'blank-only')
    } catch (error) {
      showErrorToast('Conversation left open', error)
    } finally {
      composer.inert = false
    }
    return
  }
  if (
    !(await showConfirmDialog({
      message: 'Delete this thread?',
      confirmLabel: 'Delete',
      danger: true,
    }))
  ) {
    return
  }
  try {
    await deleteThreadAfterNativeReview(store, api, activeProjectId, activeThreadId)
  } catch (error) {
    if (!ipcErrorMessage(error, 'Deletion failed').toLowerCase().includes('cancelled')) {
      showErrorToast('Could not delete conversation', error)
    }
  }
}

function switchToPrevThread(): void {
  const prev = prevThreadId(store)
  if (prev) switchThread(store, prev)
}

function switchToNextThread(): void {
  const next = nextThreadId(store)
  if (next) switchThread(store, next)
}

export const rendererReady = boot()

// package.json marks .js as CommonJS. Keep this entry explicitly ESM so esbuild
// can propagate top-level await from dependencies such as noVNC 1.7.
export {}
