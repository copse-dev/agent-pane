import { openAppRunDialog } from './app-run-dialog.ts'
import { openImportSessionsDialog } from './import-sessions-dialog.ts'
import { createArchivedThreads } from './archived-threads.ts'
import { showThreadArchiveToast } from './thread-archive-toast.ts'
import { withoutSideChats } from '@shared/threads/side-chat.ts'
import type { ThreadLiveResources } from '@shared/threads/archive-thread.ts'
import { el } from '../dom/helpers.ts'
import { keyed, keyedContainer, liveNode, reconcileChildren } from '../dom/keyed-reconcile.ts'
import {
  contextMenuClosedByPressOn,
  dismissContextMenu,
  showContextMenu,
  type ContextMenuEntry,
} from '../dom/context-menu.ts'
import { bindRenameBlur } from '../dom/rename-blur.ts'
import { prHasMergeConflicts } from '../dom/pr-status.ts'
import {
  bellIcon,
  chevronDownIcon,
  chevronRightIcon,
  gitMergeIcon,
  gitBranchIcon,
  gitPullRequestIcon,
  moreHorizontalIcon,
  moreVerticalIcon,
  plusIcon,
  runningStatusIcon,
  searchIcon,
  warningIcon,
} from '../dom/icons.ts'
import type { AppStore } from '@shared/store/store.ts'
import type { ApiClient } from '../../preload/api.d.ts'
import type { OrphanProjectStore, Project, ProjectGroup } from '@shared/types'
import type { GhPrChecksState, ThreadChangeSummary } from '@shared/types/git.ts'
import {
  describeThreadChanges,
  sameThreadChangeSummary,
} from '@shared/git/thread-change-summary.ts'
import { archiveThread, isThreadArchived, setThreadTitle } from '@shared/store/thread-helpers.ts'
import { githubPrKey, type GithubPrRef } from '@shared/git/github-pr-url.ts'
import {
  describeThreadPrStatus,
  normalizePrLifecycleState,
  summarizeThreadPrStatus,
  type PrLifecycleState,
  type ThreadPrRollup,
} from '@shared/git/thread-pr-status.ts'
import {
  addProject,
  archiveCachedSidebarThread,
  addRemoteProject,
  createNewProject,
  getSidebarThreads,
  getSideChatUnreadParents,
  isProjectSwitchInFlight,
  dismissOrphanProject,
  listOrphanProjects,
  paginateSidebarThreads,
  projectDisplayName,
  removeProject,
  recoverOrphanProject,
  refreshProjectThreadWorktrees,
  reloadThreadFromDisk,
  relocateProject,
  SIDEBAR_THREADS_PAGE_SIZE,
  switchProject,
  switchProjectAndWait,
  openNewProjectThread,
  setSidebarProjectFilter,
  switchProjectThread,
} from '../controller/projects.ts'
import { openSettingsDialog } from './settings-dialog.ts'
import { hasAutomationDialog, openAutomationDialog } from './automation-dialog.ts'
import { ipcErrorMessage } from '../ipc-error-message.ts'
import { showConfirmDialog } from './confirm-dialog.ts'
import { showErrorToast, showToast } from './toast.ts'
import {
  onThreadPlacementsChange,
  onThreadReturned,
  placementLabels,
  refreshThreadPlacements,
  threadMachineMenuEntries,
  threadPlacementOf,
} from './thread-machine-placement.ts'
import {
  heldAutomationRuns,
  heldRunsLabel,
  heldRunsTooltip,
} from '../controller/automation-held-runs.ts'
import { describeRetainedWorktree } from './automation-retained-worktrees.ts'
import { forkThread } from '../controller/fork-thread.ts'
import { deleteThreadAfterNativeReview } from '../controller/delete-thread.ts'
import { createFollowUpThread } from '../controller/follow-up-thread.ts'
import {
  createThreadFilter,
  filterText,
  residentRequestMatches,
} from '../controller/thread-filter.ts'
import { sortThreadsNewestFirst } from '@copse/thread-store/thread-sort.ts'
import { formatAge, formatAgeLong } from '../controller/activity-model.ts'
import {
  groupRowsByStatus,
  orderSidebarRows,
  orderSidebarThreads,
  type SidebarRow,
} from '../controller/thread-order.ts'
import {
  THREAD_SORT_MODES,
  type ThreadGroupMode,
  type ThreadSortMode,
} from '@shared/types/state.ts'
import {
  isAutomationPendingStart,
  sidebarPrRefs,
  sidebarHasDraft,
  type SidebarThread,
} from '../controller/sidebar-thread.ts'
import {
  emptyThreadActionState,
  type ThreadActionAssessment,
} from '@shared/threads/action-assessment.ts'
import { getAttentionThreadIds, isThreadAwaitingAttention } from '../controller/attention.ts'
import { openActivityPanel } from './activity-panel.ts'
import { openThreadHistoryEditor } from './thread-history-editor.ts'
import { foldAutomationRuns } from '../controller/automation-fold.ts'
import {
  getCachedAutomationSchedules,
  getCachedEventAutomations,
} from '../controller/automations.ts'
import { maybeRenameThreadBranch } from '../controller/thread-naming.ts'
import { flushProjectThreads, invalidateProjectThreadLoads } from '../controller/persistence.ts'
import {
  buildProjectTree,
  projectGroupId,
  type SidebarNodeRef,
} from '../controller/project-tree.ts'
import {
  createProjectGroup,
  deleteProjectGroup,
  moveProjectIntoGroup,
  renameProjectGroup,
  reorderSidebarNode,
  setProjectGroupCollapsed,
} from '../controller/project-groups.ts'
import {
  dropIntent,
  isSidebarDrag,
  parseSidebarDrag,
  serializeSidebarDrag,
  SIDEBAR_DRAG_MIME,
  type DropIntent,
  type SidebarDragPayload,
} from './projects-drag.ts'
import { selectActiveWorkspace } from '../controller/active-workspace.ts'

/** Re-fetch PR lifecycle when a cache entry is older than this. */
const PR_STATUS_CACHE_TTL_MS = 60_000

const ICON_SIZE = '16'
const SVG_NS = 'http://www.w3.org/2000/svg'

/**
 * Small bell shown on a thread (or collapsed project) that is waiting on the
 * user while it isn't the focused thread — e.g. a background run hit a shell
 * approval or an `ask_user` question. Draws the eye to work that would
 * otherwise be silently blocked in another project/thread.
 */
export function describeLiveResources(running: ThreadLiveResources): string[] {
  return [
    ...(running.agent ? ['• the chat’s running agent'] : []),
    ...(running.terminals ? ['• its open terminals'] : []),
    ...(running.backgroundProcesses ? ['• its background processes'] : []),
  ]
}

function attentionBell(label: string): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('class', 'chat-attention-bell')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('width', '14')
  svg.setAttribute('height', '14')
  svg.setAttribute('role', 'img')
  svg.setAttribute('aria-label', label)
  svg.setAttribute('data-tooltip', label)
  const path = document.createElementNS(SVG_NS, 'path')
  path.setAttribute('fill', 'currentColor')
  path.setAttribute(
    'd',
    'M12 2a1 1 0 0 1 1 1v.6a6 6 0 0 1 5 5.9v3l1.4 2.9A1 1 0 0 1 18.5 17h-13a1 1 0 0 1-.9-1.6L6 12.5v-3a6 6 0 0 1 5-5.9V3a1 1 0 0 1 1-1Zm0 20a2.5 2.5 0 0 1-2.45-2h4.9A2.5 2.5 0 0 1 12 22Z',
  )
  svg.append(path)
  return svg
}

/**
 * Animated "…" to the left of a running thread's title — same three-dot glyph
 * used for overflow elsewhere, with opacity walking across the dots.
 */
function runningStatus(label: string): SVGSVGElement {
  const svg = runningStatusIcon('ui-icon chat-running-status')
  svg.setAttribute('role', 'img')
  svg.setAttribute('aria-label', label)
  svg.setAttribute('data-tooltip', label)
  svg.removeAttribute('aria-hidden')
  return svg
}

/** Single GitHub PR icon on a thread row; color encodes open / merged / closed. */
function chatPrStatus(rollup: ThreadPrRollup, ciFailing: boolean, conflicts: boolean): HTMLElement {
  const statusLabel = ciFailing
    ? `${describeThreadPrStatus(rollup)}; checks are failing`
    : describeThreadPrStatus(rollup)
  const label = conflicts ? `${statusLabel}; merge conflicts` : statusLabel
  const icon =
    rollup.kind === 'merged'
      ? gitMergeIcon('ui-icon ui-icon-sm')
      : gitPullRequestIcon('ui-icon ui-icon-sm', conflicts)
  icon.setAttribute('aria-hidden', 'true')
  return el(
    'span',
    {
      class: `chat-pr-status is-${rollup.kind}${conflicts ? ' has-conflicts' : ciFailing ? ' has-ci-failure' : ''}`,
      role: 'img',
      'aria-label': label,
      'data-tooltip': label,
    },
    icon,
  )
}

/** Muted branch glyph for a finished thread with unlanded work and no PR; detail is tooltip-only. */
function chatChangesStatus(label: string): HTMLElement {
  const icon = gitBranchIcon('ui-icon ui-icon-sm')
  icon.setAttribute('aria-hidden', 'true')
  return el(
    'span',
    { class: 'chat-changes-status', role: 'img', 'aria-label': label, 'data-tooltip': label },
    icon,
  )
}

function settingsIcon(className = 'titlebar-btn-icon'): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('class', className)
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('width', ICON_SIZE)
  svg.setAttribute('height', ICON_SIZE)
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('focusable', 'false')
  svg.setAttribute('data-icon', 'settings')
  const path = document.createElementNS(SVG_NS, 'path')
  path.setAttribute(
    'd',
    'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z' +
      'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1Z',
  )
  svg.append(path)
  return svg
}

/**
 * Trailing link on an automation heading through to that automation's setup —
 * the in-place `automation-dialog`, never the packs/settings page. Quiet until
 * its heading is hovered or the button takes focus, like the row actions
 * beside it. Defaults to the settings gear (open this automation's editor);
 * the workspace heading's "New automation…" action reuses the same quiet
 * chrome with a plus glyph instead.
 */
function automationSetupBtn(
  label: string,
  open: () => void,
  icon: (className?: string) => SVGSVGElement = settingsIcon,
): HTMLElement {
  const btn = el(
    'button',
    { type: 'button', class: 'automation-setup-btn', 'aria-label': label, title: label },
    icon('ui-icon ui-icon-sm'),
  )
  btn.addEventListener('click', (e) => {
    e.stopPropagation()
    open()
  })
  return btn
}

/** One schedule's run/setup actions, addressed the way the sidebar groups are. */
interface AutomationMenuTarget {
  project: Project
  scheduleName: string
  scheduleId: string
}

/**
 * Fire a schedule immediately through the same IPC the editor's Run-now
 * button uses. The outcome surfaces as a toast: this runs from a menu that
 * has already closed, so unlike the editor there is no inline status element
 * to write into. A coalesced run says why, as the editor's status line does.
 */
function startRunNow(api: ApiClient, target: AutomationMenuTarget): void {
  void api.automations
    .runNow(target.project.id, target.scheduleId)
    .then((event) => {
      showToast(
        event.disposition === 'started'
          ? `Started “${target.scheduleName}”.`
          : event.coalescedReason === 'worktree-limit'
            ? `“${target.scheduleName}” has reached its live worktree limit.`
            : `“${target.scheduleName}” is already pending or running.`,
      )
    })
    .catch((error: unknown) => {
      showErrorToast(
        `Could not run “${target.scheduleName}”`,
        ipcErrorMessage(error, 'The run could not start'),
      )
    })
}

/** "Mar 3, 9:30 AM", the way a run row names itself, so identically titled runs tell apart. */
function runWhenLabel(triggeredAt: number | undefined): string {
  return triggeredAt
    ? new Date(triggeredAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })
    : 'Unknown time'
}

/**
 * Release the finished runs of one schedule whose checkouts are safe to remove,
 * through the same path the scheduler uses, then say what is left. Anything that
 * is not safe stays put: the dialog names each such run and why, and offers to
 * open the first one so the user can commit, discard or delete it themselves.
 */
async function cleanUpScheduleRuns(
  store: AppStore,
  api: ApiClient,
  target: AutomationMenuTarget,
): Promise<void> {
  try {
    const result = await api.automations.cleanupRuns(target.project.id, target.scheduleId)
    const freed = result.released.length
    const freedText = `${String(freed)} worktree${freed === 1 ? '' : 's'}`
    try {
      await refreshProjectThreadWorktrees(store, api, target.project.id)
    } catch (error) {
      showErrorToast(
        'Cleanup finished, but the run list could not refresh',
        `${freedText} freed. Reopen the project to refresh its runs.\n\n${ipcErrorMessage(error, 'The run list could not be loaded')}`,
      )
      if (result.retained.length === 0) return
    }
    if (result.retained.length === 0) {
      showToast(
        freed === 0
          ? `Nothing to clean up for “${target.scheduleName}”.`
          : `Freed ${freedText} for “${target.scheduleName}”.`,
      )
      return
    }
    const known = new Map(getSidebarThreads(store, target.project.id).map((t) => [t.id, t]))
    const lines = result.retained.map((run) => {
      const when = runWhenLabel(known.get(run.threadId)?.automation?.triggeredAt)
      return `• ${describeRetainedWorktree(run, `${run.title} · ${when}`)}`
    })
    const first = result.retained[0]
    const opened = await showConfirmDialog({
      message: `${String(result.retained.length)} run${result.retained.length === 1 ? '' : 's'} of “${target.scheduleName}” still hold${result.retained.length === 1 ? 's' : ''} a worktree`,
      detail: `${freed > 0 ? `Freed ${freedText}. ` : ''}These need a decision from you, so they were left alone:\n${lines.join('\n')}`,
      confirmLabel: result.retained.length === 1 ? 'Open run' : 'Open first run',
      cancelLabel: 'Close',
    })
    if (opened && first) switchProjectThread(store, api, target.project.id, first.threadId)
  } catch (error) {
    showErrorToast(
      `Could not clean up “${target.scheduleName}”`,
      ipcErrorMessage(error, 'The cleanup could not finish'),
    )
  }
}

/**
 * One schedule's shared right-click actions, rendered on the sidebar's
 * schedule headings. "Run now" is the editor's Run-now button, reached
 * without opening the dialog.
 */
function automationMenuEntries(
  api: ApiClient,
  target: AutomationMenuTarget,
  openSetup: () => void,
  cleanUp?: () => void,
): ContextMenuEntry[] {
  const eventAutomation = getCachedEventAutomations(target.project.id).some(
    (definition) => definition.id === target.scheduleId,
  )
  const runEntries: ContextMenuEntry[] = eventAutomation
    ? []
    : [
        {
          label: 'Run now',
          onSelect: (): void => {
            startRunNow(api, target)
          },
        },
      ]
  return [
    { heading: target.scheduleName },
    ...runEntries,
    ...(cleanUp ? [{ label: 'Clean up finished runs…', onSelect: cleanUp }] : []),
    {
      label: 'Automation setup…',
      onSelect: openSetup,
    },
  ]
}

/** The prototype lists Status first; the shared tuple keeps its own order. */
const GROUP_MENU_ORDER: readonly ThreadGroupMode[] = ['status', 'project', 'none']

export function mountProjectsPane(root: HTMLElement, store: AppStore, api: ApiClient): () => void {
  // The sidebar's thread list is narrowed from two rows at its top, as in the prototype:
  // the search field with the Activity bell and "+" beside it, then the project
  // filter and the sort and grouping choice.
  // One "+" entry point for every way to add a project, remote ones included:
  // with SSH workspaces off, opening a remote project asks to turn them on.
  const addBtn = el(
    'button',
    {
      class: 'projects-add-btn',
      'aria-label': 'Add project',
      'data-tooltip': 'New project, open a folder, or connect remotely',
    },
    plusIcon('ui-icon ui-icon-sm'),
  )
  // The sidebar's bells mark each waiting thread in place; this one gathers
  // them — and everything running — into the Activity panel (Cmd/Ctrl+Shift+A).
  const activityCount = el('span', { class: 'projects-activity-count', hidden: true })
  const activityBtn = el(
    'button',
    {
      class: 'projects-activity-btn',
      'aria-label': 'Activity',
      'data-tooltip': 'Activity: what needs you and what is running',
    },
    bellIcon('ui-icon ui-icon-sm'),
    activityCount,
  )
  activityBtn.addEventListener('click', () => {
    openActivityPanel()
  })
  const syncActivityButton = (): void => {
    const waiting = getAttentionThreadIds().length
    activityBtn.classList.toggle('has-attention', waiting > 0)
    activityCount.hidden = waiting === 0
    activityCount.textContent = waiting > 0 ? String(waiting) : ''
    activityBtn.setAttribute(
      'aria-label',
      waiting === 0
        ? 'Activity'
        : `Activity: ${String(waiting)} ${waiting === 1 ? 'thread needs' : 'threads need'} you`,
    )
  }
  syncActivityButton()

  // Filter input for the expanded project's threads. It lives outside `list`
  // (which render() clears on every update) so its focus and value survive
  // re-renders while the user is typing.
  let threadFilter = ''
  // The workspace whose threads the open filter is narrowing.
  let filteredProjectId = store.getState().activeProjectId
  // Scan progress can report a match per transcript; coalesce those into one
  // sidebar render per frame.
  let renderFrameQueued = false
  const contentFilter = createThreadFilter(store, api, () => {
    if (renderFrameQueued) return
    renderFrameQueued = true
    requestAnimationFrame(() => {
      renderFrameQueued = false
      render()
    })
  })
  const searchInput = el('input', {
    type: 'text',
    class: 'projects-search-input',
    placeholder: 'Search…',
    'aria-label': 'Filter threads',
    spellcheck: 'false',
    autocomplete: 'off',
  })
  const searchBox = el(
    'label',
    { class: 'projects-search' },
    searchIcon('ui-icon ui-icon-sm projects-search-icon'),
    searchInput,
  )
  const header = el('div', { class: 'pane-projects-header' }, searchBox, activityBtn, addBtn)

  let previousScroll = 0
  function visibleTitles(): HTMLElement[] {
    return [...list.querySelectorAll<HTMLElement>('.chat-title[role="button"]')]
  }
  function exitSearch(): void {
    closeThreadFilter()
    render()
    list.scrollTop = previousScroll
    searchInput.focus({ preventScroll: true })
  }

  const closeThreadFilter = (): void => {
    contentFilter.cancel()
    searchInput.value = ''
    threadFilter = ''
  }

  // One line per thread: the owning project's name is dropped. Session-only, like the project filter.
  let compactRows = false
  // Narrow to threads with unlanded work (an open PR, or uncommitted/unpushed
  // changes). Session-only, like the project filter; a thread whose PR/change
  // state hasn't been fetched yet counts as matching so it isn't hidden before
  // its data has loaded (see `threadNeedsCleanup`).
  let needsCleanupOnly = false
  let archivedOnly = false
  const archivedThreads = createArchivedThreads(store, api, () => {
    archivedOnly = false
    closeThreadFilter()
    render()
  })
  const filterLabel = el('span', { class: 'projects-filter-label' }, 'All projects')
  const projectFilterBtn = el(
    'button',
    { type: 'button', class: 'projects-filter-btn', 'aria-haspopup': 'menu' },
    filterLabel,
    chevronDownIcon('ui-icon ui-icon-sm ui-picker-chevron'),
  )
  // How the threads are ordered and grouped. Both persist per profile; the store
  // keeps its own newest-first order and this only re-sorts what is drawn.
  const sortDir = el('span', { class: 'projects-sort-dir' }, '↓')
  const sortLabel = el('span', { class: 'projects-filter-label' }, 'Activity order')
  const sortBtn = el(
    'button',
    {
      type: 'button',
      class: 'projects-filter-btn projects-sort-btn',
      'aria-haspopup': 'menu',
      'aria-label': 'Group and sort threads',
    },
    sortDir,
    sortLabel,
    chevronDownIcon('ui-icon ui-icon-sm ui-picker-chevron'),
  )
  const filtersRow = el('div', { class: 'projects-filters' }, projectFilterBtn, sortBtn)
  const actionProgress = el('p', { class: 'thread-action-progress', role: 'status' })
  let actionState = emptyThreadActionState()
  let actionDisposed = false
  let actionLoading = false
  function assessmentFor(
    projectId: string,
    thread: SidebarThread,
  ): ThreadActionAssessment | undefined {
    if (thread.status === 'running') return undefined
    const assessment = actionState.entries.find(
      (entry) => entry.projectId === projectId && entry.threadId === thread.id,
    )?.assessment
    if (
      !assessment ||
      (thread.lastPromptAt ?? 0) > assessment.assessedAt ||
      (thread.lastSettledAt ?? 0) > assessment.assessedAt
    )
      return undefined
    return assessment
  }
  function actionRank(projectId: string, thread: SidebarThread): number {
    if (isThreadAwaitingAttention(thread.id)) return 0
    const status = assessmentFor(projectId, thread)?.status
    return status === 'needs-action'
      ? 1
      : status === undefined || status === 'uncertain'
        ? 2
        : status === 'waiting'
          ? 3
          : 4
  }
  const actionsDisposed = (): boolean => actionDisposed
  async function refreshActions(): Promise<void> {
    // Main assesses only under the Needs action sort, the one view that shows it.
    if (actionLoading || actionsDisposed() || store.getState().sidebarThreadSort !== 'action')
      return
    actionLoading = true
    try {
      const next = await api.threads.actionState()
      if (actionsDisposed() || JSON.stringify(next) === JSON.stringify(actionState)) return
      actionState = next
      render()
    } catch {
      /* Assessment availability never blocks browsing threads. */
    } finally {
      actionLoading = false
    }
  }

  searchInput.addEventListener('input', () => {
    if (!threadFilter) previousScroll = list.scrollTop
    threadFilter = filterText(searchInput.value.trim())
    filteredProjectId = store.getState().activeProjectId
    if (!archivedOnly) contentFilter.search(threadFilter)
    renderFromTop()
  })
  searchInput.addEventListener('keydown', (e) => {
    if (e.isComposing) return
    if (e.key === 'ArrowDown' && visibleTitles().length) {
      e.preventDefault()
      e.stopPropagation()
      visibleTitles()[0]?.focus()
    } else if (e.key === 'Escape') {
      e.stopPropagation()
      if (threadFilter) exitSearch()
      else closeThreadFilter()
    }
  })

  const list = el('div', { class: 'projects-list' })
  const settingsBtn = el(
    'button',
    { class: 'projects-settings-btn', 'aria-label': 'Settings', 'data-tooltip': 'Open settings' },
    'Settings',
  )
  settingsBtn.addEventListener('click', () => {
    openSettingsDialog()
  })
  root.append(
    header,
    filtersRow,
    actionProgress,
    list,
    el('div', { class: 'projects-settings-actions' }, settingsBtn),
  )

  const SORT_LABELS: Readonly<Record<ThreadSortMode, string>> = {
    activity: 'Activity order',
    created: 'Created',
    title: 'Thread name',
    action: 'Needs action',
  }
  const GROUP_LABELS: Readonly<Record<ThreadGroupMode, string>> = {
    project: 'Project',
    status: 'Status',
    none: 'None',
  }
  // The menu applies the choice at once; a save that fails would otherwise be lost
  // silently and the order would revert on the next launch.
  const saveSort = (
    key: 'sidebarThreadSort' | 'sidebarThreadSortReverse' | 'sidebarThreadGroup',
    value: ThreadSortMode | ThreadGroupMode | boolean,
  ): void => {
    void api.settings.set(key, value).catch((err: unknown) => {
      showErrorToast('Could not save the thread order', err)
    })
  }
  /** The two filter buttons say what they currently do: which project, and the sort. */
  function syncFilterControls(): void {
    const { projects, sidebarThreadSort, sidebarThreadSortReverse, sidebarProjectFilterId } =
      store.getState()
    const chosen = projects.find((project) => project.id === sidebarProjectFilterId)
    const projectName = chosen ? projectDisplayName(chosen) : 'All projects'
    const suffix = archivedOnly ? ' · Archived' : needsCleanupOnly ? ' · Needs cleanup' : ''
    filterLabel.textContent = `${projectName}${suffix}`
    projectFilterBtn.classList.toggle(
      'is-filtering',
      chosen !== undefined || needsCleanupOnly || archivedOnly,
    )
    projectFilterBtn.setAttribute(
      'aria-label',
      archivedOnly
        ? `Show: ${projectName}, archived`
        : needsCleanupOnly
          ? `Show: ${projectName}, needs cleanup only`
          : `Show: ${projectName}`,
    )
    sortLabel.textContent = SORT_LABELS[sidebarThreadSort]
    // The arrow points the way the list runs: newest, or A first, is down.
    sortDir.textContent = sidebarThreadSortReverse ? '↑' : '↓'
  }
  projectFilterBtn.addEventListener('click', () => {
    if (contextMenuClosedByPressOn(projectFilterBtn)) return
    const rect = projectFilterBtn.getBoundingClientRect()
    const { projects } = store.getState()
    const counts = new Map(
      projects.map((project) => [project.id, getSidebarThreads(store, project.id).length]),
    )
    const total = [...counts.values()].reduce((sum, n) => sum + n, 0)
    showContextMenu(rect.left, rect.bottom + 4, [
      { heading: 'Show' },
      {
        label: 'All projects',
        detail: String(total),
        checked: store.getState().sidebarProjectFilterId === null,
        onSelect: (): void => {
          setSidebarProjectFilter(store, api, null)
        },
      },
      ...projects.map((project): ContextMenuEntry => ({
        label: projectDisplayName(project),
        detail: String(counts.get(project.id) ?? 0),
        checked: project.id === store.getState().sidebarProjectFilterId,
        onSelect: (): void => {
          setSidebarProjectFilter(store, api, project.id)
        },
      })),
      { separator: true },
      {
        label: 'Needs cleanup only',
        toggle: true,
        checked: needsCleanupOnly,
        onSelect: (): void => {
          needsCleanupOnly = !needsCleanupOnly
          archivedOnly = false
          renderFromTop()
        },
      },
      {
        label: 'Archived',
        toggle: true,
        checked: archivedOnly,
        onSelect: (): void => {
          archivedOnly = !archivedOnly
          needsCleanupOnly = false
          closeThreadFilter()
          archivedThreads.invalidate()
          renderFromTop()
        },
      },
    ])
  })
  sortBtn.addEventListener('click', () => {
    if (contextMenuClosedByPressOn(sortBtn)) return
    const rect = sortBtn.getBoundingClientRect()
    const { sidebarThreadSort, sidebarThreadSortReverse, sidebarThreadGroup } = store.getState()
    showContextMenu(rect.right - 4, rect.bottom + 4, [
      { heading: 'Group by' },
      ...GROUP_MENU_ORDER.map((mode): ContextMenuEntry => ({
        label: GROUP_LABELS[mode],
        checked: mode === sidebarThreadGroup,
        onSelect: (): void => {
          store.setState({ sidebarThreadGroup: mode })
          saveSort('sidebarThreadGroup', mode)
          renderFromTop()
        },
      })),
      { heading: 'Sort by' },
      ...THREAD_SORT_MODES.map((mode): ContextMenuEntry => ({
        label: SORT_LABELS[mode],
        checked: mode === sidebarThreadSort,
        onSelect: (): void => {
          store.setState({ sidebarThreadSort: mode })
          saveSort('sidebarThreadSort', mode)
          renderFromTop()
        },
      })),
      { separator: true },
      {
        label: 'Reverse order',
        toggle: true,
        checked: sidebarThreadSortReverse,
        onSelect: (): void => {
          store.setState({ sidebarThreadSortReverse: !sidebarThreadSortReverse })
          saveSort('sidebarThreadSortReverse', !sidebarThreadSortReverse)
          renderFromTop()
        },
      },
      {
        label: 'Compact rows',
        toggle: true,
        checked: compactRows,
        onSelect: (): void => {
          compactRows = !compactRows
          list.classList.toggle('is-compact', compactRows)
        },
      },
    ])
  })

  addBtn.addEventListener('click', () => {
    if (contextMenuClosedByPressOn(addBtn)) return
    const rect = addBtn.getBoundingClientRect()
    showContextMenu(rect.right - 4, rect.bottom + 4, [
      {
        label: 'New thread',
        onSelect: (): void => {
          if (!store.getState().workspaceRoot) {
            void addProject(store, api)
            return
          }
          openNewProjectThread(store, api)
        },
      },
      { separator: true },
      {
        label: 'New project',
        onSelect: (): void => {
          void createNewProject(store, api)
        },
      },
      {
        label: 'Open folder',
        onSelect: (): void => {
          void addProject(store, api)
        },
      },
      {
        // Always offered: with SSH workspaces off, the dialog asks to turn them on.
        label: 'Open remote project',
        onSelect: (): void => {
          void addRemoteProject(store, api).catch((err: unknown) => {
            showErrorToast('Could not open remote folder', err)
          })
        },
      },
      {
        label: 'New group',
        onSelect: (): void => {
          const groupId = createProjectGroup(store, api)
          const created = store.getState().projectGroups.find((g) => g.id === groupId)
          if (created) beginGroupRename(groupId, created.name)
        },
      },
    ])
  })

  const visibleThreadCounts = new Map<string, number>()
  const prBackfillRequested = new Map<string, Set<string>>()
  const prBackfillRetryAttempts = new Map<string, number>()
  const prBackfillRetryTimers = new Set<ReturnType<typeof setTimeout>>()
  let prBackfillRowsByKey = new Map<string, Element>()
  let prBackfillObserver: IntersectionObserver | null = null
  // Sidebar "changes" glyph: per-thread unlanded-work summaries, fetched once the
  // rows are drawn. A read per working-tree event would be 40 reads for one event
  // (#3386), so only the active thread follows those events; the rest age out.
  const THREAD_CHANGE_TTL_MS = 30_000
  const THREAD_CHANGE_MAX_PER_PASS = 60
  const threadChangeCache = new Map<string, { summary: ThreadChangeSummary | null; at: number }>()
  const threadChangeInFlight = new Set<string>()
  let threadChangeGeneration = 0
  let threadChangeTimer: ReturnType<typeof setTimeout> | null = null
  const threadChangeKey = (projectId: string, threadId: string): string =>
    `${projectId}\0${threadId}`

  // Rows the latest render drew, or hid under the cleanup filter because their
  // last summary was clean, so an idle sidebar can re-check them.
  let threadChangeRendered: Array<{ projectId: string; threadId: string }> = []

  function refreshThreadChanges(
    refs: Array<{ projectId: string; threadId: string }>,
    opts: { fresh?: boolean } = {},
  ): void {
    const pending = refs.filter(
      (ref) => !threadChangeInFlight.has(threadChangeKey(ref.projectId, ref.threadId)),
    )
    const batch = pending.slice(0, THREAD_CHANGE_MAX_PER_PASS)
    if (batch.length === 0) return
    const generation = threadChangeGeneration
    for (const ref of batch) threadChangeInFlight.add(threadChangeKey(ref.projectId, ref.threadId))
    const settle = (results: Array<ThreadChangeSummary | null>): void => {
      let changed = false
      for (const [i, ref] of batch.entries()) {
        const key = threadChangeKey(ref.projectId, ref.threadId)
        threadChangeInFlight.delete(key)
        const summary = results[i] ?? null
        const previous = threadChangeCache.get(key)
        if (!sameThreadChangeSummary(previous?.summary ?? null, summary)) {
          changed = true
        }
        // A never-read summary keeps its row visible under the cleanup filter,
        // so its first answer must redraw even when it is clean.
        if (needsCleanupOnly && !previous) changed = true
        threadChangeCache.set(key, { summary, at: Date.now() })
      }
      // Only an unmounted pane must not redraw from a late answer.
      if (generation !== threadChangeGeneration) return
      if (changed) render()
      // An unchanged batch redraws nothing, so nothing else would re-request the
      // rest of an oversized request; read whatever of it is still stale.
      const now = Date.now()
      const rest = pending.slice(batch.length).filter(({ projectId, threadId }) => {
        const cached = threadChangeCache.get(threadChangeKey(projectId, threadId))
        return !cached || now - cached.at > THREAD_CHANGE_TTL_MS
      })
      refreshThreadChanges(rest, opts)
    }
    void api.git.threadChangeSummary(batch, opts).then(settle, () => {
      settle([])
    })
  }
  // Automation history is collated in one workspace-level section (#2511)
  // rather than tucked inside each project, so it reads as one place to check
  // every schedule regardless of which project it belongs to. Expansion is
  // session-only, same as a project group's twisty before it gained persisted
  // state: a fresh app launch returns to the quiet default, while selecting an
  // automation thread always reveals its owner (the section, and its schedule,
  // open on their own when the active thread is one of theirs).
  let automationsSectionExpanded = false
  const expandedAutomationSchedules = new Set<string>()
  // Schedules whose collated failed runs are opened out into rows. Session-only.
  const expandedFailedSchedules = new Set<string>()
  let orphans: OrphanProjectStore[] = []
  // Project selection and expansion also emit `projects_changed`, but only a
  // change to the project ids can alter which thread stores are orphaned.
  let knownProjectIds = new Set(store.getState().projects.map((project) => project.id))
  let orphanScanGeneration = 0

  // Inline rename state survives `render()` (which rebuilds the chat list).
  let renaming: { threadId: string; draft: string } | null = null
  // Same, for a group header being renamed inline.
  let renamingGroup: { groupId: string; draft: string } | null = null

  /**
   * The sidebar row currently being dragged (issue #1685).
   *
   * `dragover` cannot read the drag payload — the browser withholds it until the
   * drop — so the pane remembers what `dragstart` put there. That is what lets a
   * hovered row decide whether it is a legal target (a group cannot be dropped
   * inside itself) before any drop happens.
   */
  let activeDrag: SidebarDragPayload | null = null
  // The row the drag started on. A render keeps it unless that row changed.
  let activeDragSource: HTMLElement | null = null

  // Session cache of GitHub PR lifecycle for sidebar chips. Keys are
  // `owner/repo#number`. Fetches are coalesced; stale state stays visible while
  // revalidation runs, and lifecycle changes re-render without blocking first paint.
  const prLifecycleCache = new Map<
    string,
    {
      state: PrLifecycleState
      checks?: GhPrChecksState
      conflicts?: boolean
      fetchedAt: number
      failed?: true
    }
  >()
  const prFetchInFlight = new Set<string>()
  let prStatusGeneration = 0
  let prWorkspaceGeneration = 0

  function beginThreadRename(threadId: string, currentTitle: string): void {
    renaming = { threadId, draft: currentTitle || 'New Thread' }
    render()
    const input = list.querySelector<HTMLInputElement>(
      `.chat-row[data-thread-id="${CSS.escape(threadId)}"] .chat-title-rename`,
    )
    input?.focus()
    input?.select()
  }

  function finishThreadRename(save: boolean): void {
    if (!renaming) return
    const { threadId, draft } = renaming
    renaming = null
    const next = draft.trim()
    if (save && next) {
      setThreadTitle(store, threadId, next)
      maybeRenameThreadBranch(store, api, threadId)
    } else {
      render()
    }
  }

  /**
   * Branch the whole conversation into a new thread. Only the active project's
   * threads are in memory (and only its store dir is the fork IPC's subject), so
   * a background project's row switches to it first.
   */
  function forkProjectThread(projectId: string, threadId: string): void {
    if (projectId !== store.getState().activeProjectId) return
    void forkThread(store, api, threadId).then((result) => {
      if (!result) {
        showToast('That thread has no messages to fork.', { variant: 'error' })
        return
      }
      showToast('Forked into a new thread.')
    })
  }

  function followUpProjectThread(projectId: string, threadId: string): void {
    if (projectId !== store.getState().activeProjectId) return
    if (!createFollowUpThread(store, api, threadId))
      showToast('Could not start a follow-up thread.', { variant: 'error' })
  }

  const archivingThreads = new Set<string>()

  async function archiveProjectThread(projectId: string, threadId: string): Promise<void> {
    // Only the active project's in-memory thread list is mutable here; other
    // projects' rows are cache-backed until switched.
    if (projectId !== store.getState().activeProjectId || archivingThreads.has(threadId)) return
    // Archiving takes a thread's side chats with it, and would hide a running one
    // without stopping its run.
    const runningSideChat = store
      .getState()
      .threads.some(
        (t) =>
          t.sideChat?.parentThreadId === threadId && !isThreadArchived(t) && t.status === 'running',
      )
    if (runningSideChat) {
      showToast('Wait for this chat’s side chat to finish before archiving it.', {
        variant: 'error',
      })
      return
    }
    archivingThreads.add(threadId)
    try {
      await flushProjectThreads(api, projectId, store.getState().threads)
      if (projectId !== store.getState().activeProjectId) return
      let stopProcesses = false
      let result = await api.threads.archive(projectId, threadId, null, stopProcesses)
      if (result.status === 'blocked-running') {
        const title = store.getState().threads.find((t) => t.id === threadId)?.title ?? 'this chat'
        const confirmed = await showConfirmDialog({
          message: `Stop running work and archive “${title}”?`,
          detail: [
            'Archiving will stop:',
            ...describeLiveResources(result.running),
            'Anything still running in the chat’s worktree is ended before it is removed.',
          ].join('\n'),
          confirmLabel: 'Stop and archive',
          danger: true,
        })
        if (!confirmed || projectId !== store.getState().activeProjectId) return
        stopProcesses = true
        result = await api.threads.archive(projectId, threadId, null, stopProcesses)
      }
      let refreshed = false
      while (result.status === 'blocked-dirty') {
        const title = store.getState().threads.find((t) => t.id === threadId)?.title ?? 'this chat'
        const shown = result.paths.slice(0, 10)
        const remaining = result.paths.length - shown.length
        const confirmed = await showConfirmDialog({
          message: `Discard uncommitted files and archive “${title}”?`,
          detail: [
            ...(refreshed
              ? ['Files changed while confirmation was open. Review the current files again.']
              : []),
            'The worktree will be removed. These changes and local files will be permanently discarded:',
            ...shown,
            ...(remaining > 0 ? [`…and ${String(remaining)} more`] : []),
            'The chat history and committed work on its branch will be kept.',
          ].join('\n'),
          confirmLabel: 'Discard and archive',
          danger: true,
        })
        if (!confirmed || projectId !== store.getState().activeProjectId) return
        result = await api.threads.archive(projectId, threadId, result.fingerprint, stopProcesses)
        refreshed = true
      }
      if (result.status === 'blocked-running') {
        showToast('Something started in the chat while archiving. Try again.', {
          variant: 'error',
        })
        return
      }
      if (projectId === store.getState().activeProjectId) archiveThread(store, threadId, result)
      else {
        archiveCachedSidebarThread(projectId, threadId, result.archivedAt)
        render()
      }
    } catch (error) {
      showErrorToast('Could not archive chat', error)
    } finally {
      archivingThreads.delete(threadId)
    }
  }

  function cachedPrLifecycle(key: string): PrLifecycleState | undefined {
    return prLifecycleCache.get(key)?.state
  }

  function hasFreshPrLifecycle(key: string): boolean {
    const entry = prLifecycleCache.get(key)
    return entry !== undefined && Date.now() - entry.fetchedAt <= PR_STATUS_CACHE_TTL_MS
  }

  function ensurePrLifecycles(refs: GithubPrRef[]): void {
    const stale = refs.filter((ref) => {
      const key = githubPrKey(ref)
      return !hasFreshPrLifecycle(key) && !prFetchInFlight.has(key)
    })
    if (stale.length === 0) return
    const generation = prStatusGeneration
    const workspaceGeneration = prWorkspaceGeneration
    for (const ref of stale) {
      const key = githubPrKey(ref)
      let lifecycleChanged = false
      prFetchInFlight.add(key)
      void api.gh
        .prDetails(ref.owner, ref.repo, ref.number)
        .then((details) => {
          if (generation !== prStatusGeneration) return
          const state = details ? normalizePrLifecycleState(details.state) : 'unknown'
          const previous = prLifecycleCache.get(key)
          const conflicts = state === 'open' && details !== null && prHasMergeConflicts(details)
          lifecycleChanged = previous?.state !== state || previous.conflicts !== conflicts
          // CI and merge conflicts only affect open PRs.
          prLifecycleCache.set(key, {
            state,
            conflicts,
            ...(state === 'open' && previous?.checks ? { checks: previous.checks } : {}),
            fetchedAt: Date.now(),
          })
          if (state !== 'open') return undefined
          return api.gh.prChecks(ref.owner, ref.repo, ref.number).then((checks) => {
            if (generation !== prStatusGeneration) return
            const entry = prLifecycleCache.get(key)
            if (!entry) return
            if (entry.checks !== checks) lifecycleChanged = true
            prLifecycleCache.set(key, { ...entry, checks })
          })
        })
        .catch(() => {
          if (generation !== prStatusGeneration) return
          const cached = prLifecycleCache.get(key)
          // Preload cancels a workspace-dependent IPC queued for a selection
          // that was superseded. Retry on the current selection instead of
          // treating that cancellation as a fresh unknown status for a minute.
          // Keep any resolved icon while retrying, including when only checks
          // were cancelled after details had already refreshed the entry.
          if (workspaceGeneration !== prWorkspaceGeneration) {
            if (cached) {
              prLifecycleCache.set(key, {
                ...cached,
                fetchedAt: Date.now() - PR_STATUS_CACHE_TTL_MS - 1,
              })
            }
            lifecycleChanged = true
            return
          }
          prLifecycleCache.set(key, {
            ...cached,
            state: cached?.state ?? 'unknown',
            fetchedAt: Date.now(),
            failed: true,
          })
        })
        .finally(() => {
          if (generation !== prStatusGeneration) return
          prFetchInFlight.delete(key)
          if (lifecycleChanged) render()
        })
    }
  }

  // A sidebar left idle keeps its glyphs honest after a commit or push elsewhere:
  // the TTL is otherwise only checked when something redraws, so re-check when the
  // window regains focus or becomes visible, which is when someone looks again.
  function recheckStaleThreadChanges(): void {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
    const now = Date.now()
    refreshThreadChanges(
      threadChangeRendered.filter(({ projectId, threadId }) => {
        const cached = threadChangeCache.get(threadChangeKey(projectId, threadId))
        return !cached || now - cached.at > THREAD_CHANGE_TTL_MS
      }),
    )
  }

  function ciFailingForThread(thread: SidebarThread): boolean {
    return sidebarPrRefs(thread).some((ref) => {
      const entry = prLifecycleCache.get(githubPrKey(ref))
      return entry?.state === 'open' && entry.checks === 'failure'
    })
  }

  function conflictsForThread(thread: SidebarThread): boolean {
    return sidebarPrRefs(thread).some((ref) => {
      const entry = prLifecycleCache.get(githubPrKey(ref))
      return entry?.state === 'open' && entry.conflicts === true
    })
  }

  function rollupForThread(thread: SidebarThread): ThreadPrRollup | null {
    const refs = sidebarPrRefs(thread)
    if (refs.length === 0) return null
    ensurePrLifecycles(refs)
    const states = refs.map((ref) => cachedPrLifecycle(githubPrKey(ref)) ?? 'unknown')
    return summarizeThreadPrStatus(states, refs)
  }

  /**
   * Unlanded work: an open PR, or uncommitted/unpushed changes. Mirrors the
   * row's own "has-changes-status"/"has-pr-status" badges so the filter agrees
   * with what's on screen. A thread whose PR or change state hasn't been
   * fetched yet counts as matching, not excluded — otherwise toggling the
   * filter on would hide everything until each row happened to scroll into
   * view and backfill (see the IntersectionObserver-gated fetches below).
   * An expired change summary keeps its last answer while it is re-read:
   * treating it as unknown made every clean thread blink back in each TTL.
   */
  function threadNeedsCleanup(project: Project, thread: SidebarThread): boolean {
    // Filtering runs before pagination. Only rendered rows may start lookups.
    if (
      sidebarPrRefs(thread).some((ref) => {
        const state = cachedPrLifecycle(githubPrKey(ref)) ?? 'unknown'
        return state === 'open' || state === 'unknown'
      })
    )
      return true
    // An open PR still needs attention while its thread runs. Only local
    // working-tree cleanup waits for the run to finish.
    if (thread.status === 'running') return false
    // PR lifecycle is available for SSH projects; local git summaries are not.
    if (project.sshHost) return false
    const cached = threadChangeCache.get(threadChangeKey(project.id, thread.id))
    if (!cached) return true
    return describeThreadChanges(cached.summary) !== null
  }

  // The quarantine notice shown when a project's folder could not be opened
  // (#997). Its threads are still on disk under ~/.copse/workspace/<id>/; the
  // action re-points the project at a folder (local) or retries the open (SSH).
  function renderMissingNotice(project: Project): HTMLElement {
    const wrap = el('div', { class: 'project-missing-notice' })
    wrap.append(
      el(
        'div',
        { class: 'project-missing-text' },
        'This folder could not be opened. Its threads are safe — ' +
          (project.sshHost
            ? 'retry once the host is reachable.'
            : 'relocate the project to restore them.'),
      ),
    )
    const action = project.sshHost
      ? el('button', { type: 'button', class: 'project-missing-btn' }, 'Retry')
      : el('button', { type: 'button', class: 'project-missing-btn' }, 'Relocate…')
    action.addEventListener('click', () => {
      if (project.sshHost) {
        switchProject(store, api, project.id)
        return
      }
      void relocateProject(store, api, project.id).catch((err: unknown) => {
        showErrorToast('Could not relocate project', err)
      })
    })
    wrap.append(action)
    return wrap
  }

  // Orphaned thread stores (dirs with threads but no project entry) surfaced so
  // they can be re-attached instead of recovered by hand (#997).
  function orphanPrimaryLabel(orphan: OrphanProjectStore): string {
    const lead = orphan.sampleTitles[0]?.trim()
    if (lead) return lead
    const count = orphan.threadCount
    return `${String(count)} thread${count === 1 ? '' : 's'}`
  }

  function orphanSubtitle(orphan: OrphanProjectStore): string {
    const count = orphan.threadCount
    const countLabel = `${String(count)} thread${count === 1 ? '' : 's'}`
    const extra = orphan.sampleTitles.slice(1).filter((title) => title.trim().length > 0)
    if (extra.length === 0) return countLabel
    const shown = extra.slice(0, 2).join(' · ')
    const more =
      orphan.threadCount > orphan.sampleTitles.length
        ? ` · +${String(orphan.threadCount - orphan.sampleTitles.length)} more`
        : ''
    return `${countLabel} · ${shown}${more}`
  }

  function orphanRecoverDetail(orphan: OrphanProjectStore): string {
    const lines: string[] = [
      'Choose the folder this conversation belonged to. Copse will attach the saved threads to that project.',
    ]
    if (orphan.sampleTitles.length > 0) {
      lines.push('')
      lines.push('Threads in this store:')
      for (const title of orphan.sampleTitles) {
        lines.push(`• ${title}`)
      }
      if (orphan.threadCount > orphan.sampleTitles.length) {
        lines.push(`• …and ${String(orphan.threadCount - orphan.sampleTitles.length)} more`)
      }
    } else {
      lines.push('')
      lines.push(
        `This store holds ${String(orphan.threadCount)} thread${orphan.threadCount === 1 ? '' : 's'}.`,
      )
    }
    lines.push('')
    lines.push(`Store id: ${orphan.id}`)
    return lines.join('\n')
  }

  function renderOrphansSection(): HTMLElement {
    const section = keyedContainer(el('div', { class: 'orphans-section' }), 'orphans')
    section.append(
      keyed(
        el(
          'div',
          { class: 'orphans-heading' },
          warningIcon('ui-icon ui-icon-sm'),
          el('span', {}, 'Recoverable threads'),
        ),
        'heading',
      ),
      keyed(
        el(
          'p',
          { class: 'orphans-hint' },
          'Saved chats with no project in the sidebar. Recover attaches them to a folder; Dismiss hides the row (threads stay on disk).',
        ),
        'hint',
      ),
    )
    for (const orphan of orphans) {
      const primary = orphanPrimaryLabel(orphan)
      const subtitle = orphanSubtitle(orphan)
      const row = el(
        'div',
        {
          class: 'orphan-row',
          title: `Store ${orphan.id}`,
          'data-orphan-id': orphan.id,
        },
        el(
          'div',
          { class: 'orphan-copy' },
          el('span', { class: 'orphan-name' }, primary),
          el('span', { class: 'orphan-meta' }, subtitle),
        ),
      )
      const actions = el('div', { class: 'orphan-actions' })
      const dismissBtn = el(
        'button',
        { type: 'button', class: 'orphan-dismiss-btn', title: 'Hide this store from the list' },
        'Dismiss',
      )
      dismissBtn.addEventListener('click', () => {
        void dismissOrphanProject(api, orphan.id)
          .then(() => {
            orphans = orphans.filter((entry) => entry.id !== orphan.id)
            render()
            showToast('Recoverable threads hidden. They remain on disk.')
          })
          .catch((err: unknown) => {
            showErrorToast('Could not dismiss recoverable threads', err)
          })
      })
      const recoverBtn = el('button', { type: 'button', class: 'orphan-recover-btn' }, 'Recover…')
      recoverBtn.addEventListener('click', () => {
        void recoverOrphanProject(store, api, orphan.id, () =>
          showConfirmDialog({
            message: `Recover “${primary}”?`,
            detail: orphanRecoverDetail(orphan),
            confirmLabel: 'Choose folder…',
            cancelLabel: 'Cancel',
          }),
        )
          .then((recovered) => {
            if (!recovered) return
            orphans = orphans.filter((entry) => entry.id !== orphan.id)
            render()
          })
          .catch((err: unknown) => {
            showErrorToast('Could not recover threads', err)
          })
      })
      actions.append(dismissBtn, recoverBtn)
      row.append(actions)
      section.append(keyed(row, `orphan:${orphan.id}`, [orphan]))
    }
    return section
  }

  function refreshOrphansIfProjectSetChanged(): void {
    const nextIds = new Set(store.getState().projects.map((project) => project.id))
    if (
      nextIds.size === knownProjectIds.size &&
      [...nextIds].every((id) => knownProjectIds.has(id))
    ) {
      return
    }
    knownProjectIds = nextIds
    refreshOrphans()
  }

  function refreshOrphans(): void {
    const generation = ++orphanScanGeneration
    void listOrphanProjects(api)
      .then((scanned) => {
        if (generation !== orphanScanGeneration) return
        // Recovery can emit before its new project id reaches main-process
        // config. Exclude ids already known to the renderer from that stale scan.
        const known = new Set(store.getState().projects.map((project) => project.id))
        const next = scanned.filter((orphan) => !known.has(orphan.id))
        const changed =
          next.length !== orphans.length ||
          next.some((o, i) => {
            const prev = orphans[i]
            return (
              !prev ||
              o.id !== prev.id ||
              o.threadCount !== prev.threadCount ||
              o.updatedAt !== prev.updatedAt ||
              o.sampleTitles.join('\0') !== prev.sampleTitles.join('\0')
            )
          })
        orphans = next
        if (changed) render()
      })
      .catch((err: unknown) => {
        if (generation !== orphanScanGeneration) return
        showErrorToast('Could not scan recoverable threads', err)
      })
  }

  const DROP_CLASSES = ['drop-before', 'drop-after', 'drop-into'] as const

  /** Drop feedback is one line at a time, so clear the whole list before painting. */
  function clearDropIndicators(): void {
    for (const marked of list.querySelectorAll('.drop-before, .drop-after, .drop-into')) {
      marked.classList.remove(...DROP_CLASSES)
    }
  }

  function endDrag(): void {
    activeDrag = null
    activeDragSource = null
    clearDropIndicators()
    list.classList.remove(...DROP_CLASSES)
    for (const dragging of list.querySelectorAll('.is-dragging')) {
      dragging.classList.remove('is-dragging')
    }
  }

  /** Make `row` the drag handle for `node`, marking `block` as the thing in flight. */
  function bindDragSource(row: HTMLElement, node: SidebarNodeRef, block: HTMLElement): void {
    row.draggable = true
    row.addEventListener('dragstart', (e) => {
      const payload: SidebarDragPayload = { kind: node.kind, id: node.id }
      // No `text/plain` alongside it: that would spill an opaque id into every
      // text drop target in the app (the composer, the URL bar) for a drag that
      // only the sidebar can act on.
      e.dataTransfer?.setData(SIDEBAR_DRAG_MIME, serializeSidebarDrag(payload))
      if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move'
      activeDrag = payload
      activeDragSource = row
      // A render may have kept an older block in place of this one.
      liveNode(block).classList.add('is-dragging')
    })
    row.addEventListener('dragend', endDrag)
  }

  /**
   * Which drop a hovered row would accept, or `null` when it would accept none —
   * dropping a row onto itself, or a group into its own subtree. Returning null
   * (and so never calling `preventDefault`) is what makes the pointer show
   * "no drop" rather than promising a move that would be a no-op.
   */
  function resolveDropIntent(
    drag: SidebarDragPayload,
    target: SidebarNodeRef & { groupId?: string | null },
    clientY: number,
    bounds: { top: number; height: number },
  ): DropIntent | null {
    if (drag.kind === target.kind && drag.id === target.id) return null
    // Groups do not nest, so only a project can be dropped *into* a group.
    const allowInto = target.kind === 'group' && drag.kind === 'project'
    if (drag.kind === 'group' && target.kind === 'project' && target.groupId === drag.id) {
      return null
    }
    return dropIntent(clientY, bounds, { allowInto })
  }

  /**
   * Wire one sidebar row as a drop target. `row` takes the pointer events (a
   * tight, predictable hit area) while `block` carries the indicator, so an
   * expanded project shows the insertion line against its whole block of threads
   * rather than a line floating between a project and its own chats.
   */
  function bindDropTarget(
    row: HTMLElement,
    block: HTMLElement,
    target: SidebarNodeRef & { groupId?: string | null },
  ): void {
    const intentAt = (e: DragEvent): DropIntent | null => {
      if (!isSidebarDrag(e.dataTransfer?.types)) return null
      const drag = activeDrag
      if (!drag) return null
      return resolveDropIntent(drag, target, e.clientY, row.getBoundingClientRect())
    }

    row.addEventListener('dragover', (e) => {
      const intent = intentAt(e)
      if (!intent) return
      e.preventDefault()
      e.stopPropagation()
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'
      clearDropIndicators()
      liveNode(block).classList.add(`drop-${intent}`)
    })
    row.addEventListener('dragleave', () => {
      liveNode(block).classList.remove(...DROP_CLASSES)
    })
    row.addEventListener('drop', (e) => {
      const intent = intentAt(e)
      // Swallow the drop either way: a rejected sidebar drag must not fall
      // through to the list's own "move to top level" handler behind this row.
      e.preventDefault()
      e.stopPropagation()
      // Prefer the payload the drop actually carries; `activeDrag` is the
      // fallback for the (test-only) case of a synthetic event without data.
      const raw = e.dataTransfer?.getData(SIDEBAR_DRAG_MIME) ?? ''
      const payload = parseSidebarDrag(raw) ?? activeDrag
      endDrag()
      if (!intent || !payload) return
      if (intent === 'into') {
        // `resolveDropIntent` only offers "into" for a project over a group, so
        // this pairing is the only one that can reach here.
        if (target.kind === 'group' && payload.kind === 'project') {
          moveProjectIntoGroup(store, api, payload.id, target.id)
        }
        return
      }
      reorderSidebarNode(store, api, payload, target.id, intent)
    })
  }

  // Empty space below the rows is the way back out of a group: a project dropped
  // there leaves whatever group it was in and lands at the end of the sidebar.
  list.addEventListener('dragover', (e) => {
    if (!isSidebarDrag(e.dataTransfer?.types)) return
    if (activeDrag?.kind !== 'project') return
    // Child rows bubble here too. Only the list's empty space means "move
    // out of a group"; hovering a thread must not highlight the whole pane.
    if (e.target !== list) {
      list.classList.remove(...DROP_CLASSES)
      return
    }
    e.preventDefault()
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'
    clearDropIndicators()
    list.classList.add('drop-into')
  })
  list.addEventListener('dragleave', () => {
    list.classList.remove(...DROP_CLASSES)
  })
  list.addEventListener('drop', (e) => {
    if (!isSidebarDrag(e.dataTransfer?.types)) return
    if (e.target !== list) return
    e.preventDefault()
    const payload = parseSidebarDrag(e.dataTransfer?.getData(SIDEBAR_DRAG_MIME) ?? '') ?? activeDrag
    list.classList.remove(...DROP_CLASSES)
    endDrag()
    if (payload?.kind !== 'project') return
    moveProjectIntoGroup(store, api, payload.id, null)
  })

  function beginGroupRename(groupId: string, currentName: string): void {
    renamingGroup = { groupId, draft: currentName }
    render()
    const input = list.querySelector<HTMLInputElement>(
      `.project-group[data-group-id="${CSS.escape(groupId)}"] .project-group-rename`,
    )
    input?.focus()
    input?.select()
  }

  function finishGroupRename(save: boolean): void {
    if (!renamingGroup) return
    const { groupId, draft } = renamingGroup
    renamingGroup = null
    if (save) renameProjectGroup(store, api, groupId, draft)
    render()
  }

  /** The header row for a group: twisty, name (or rename input), member count. */
  function renderGroupRow(group: ProjectGroup, memberCount: number): HTMLElement {
    const collapsed = group.collapsed === true
    const renameState = renamingGroup?.groupId === group.id ? renamingGroup : null
    let label: HTMLElement
    if (renameState) {
      const input = el('input', {
        type: 'text',
        class: 'project-group-rename',
        'aria-label': 'Rename group',
      })
      input.value = renameState.draft
      input.addEventListener('input', () => {
        if (renamingGroup?.groupId === group.id) renamingGroup.draft = input.value
      })
      input.addEventListener('keydown', (e) => {
        e.stopPropagation()
        if (e.key === 'Enter') {
          e.preventDefault()
          finishGroupRename(true)
        } else if (e.key === 'Escape') {
          e.preventDefault()
          finishGroupRename(false)
        }
      })
      bindRenameBlur(input, () => {
        if (renamingGroup?.groupId !== group.id) return
        finishGroupRename(true)
      })
      for (const evt of ['click', 'dblclick', 'mousedown'] as const) {
        input.addEventListener(evt, (e) => {
          e.stopPropagation()
        })
      }
      label = input
    } else {
      label = el('span', { class: 'project-group-name' }, group.name)
    }

    const row = el(
      'button',
      {
        type: 'button',
        class: 'project-group-row',
        'aria-expanded': collapsed ? 'false' : 'true',
        title: group.name,
      },
      el(
        'span',
        { class: `project-twisty${collapsed ? '' : ' expanded'}` },
        chevronRightIcon('ui-icon ui-icon-sm'),
      ),
      label,
      el('span', { class: 'project-group-count' }, String(memberCount)),
    )
    row.addEventListener('click', () => {
      if (renamingGroup?.groupId === group.id) return
      setProjectGroupCollapsed(store, api, group.id, !collapsed)
    })
    if (!renameState) {
      label.addEventListener('dblclick', (e) => {
        e.stopPropagation()
        beginGroupRename(group.id, group.name)
      })
    }
    row.addEventListener('contextmenu', (e) => {
      e.preventDefault()
      e.stopPropagation()
      showContextMenu(e.clientX, e.clientY, [
        {
          label: 'Rename group',
          onSelect: (): void => {
            beginGroupRename(group.id, group.name)
          },
        },
        {
          // Deleting a group never deletes projects — they return to the top
          // level — so the label says what actually happens.
          label: 'Ungroup projects',
          onSelect: (): void => {
            deleteProjectGroup(store, api, group.id)
          },
        },
      ])
    })
    return row
  }

  /** Menu entries for moving one project between groups without a drag. */
  function groupMenuEntries(project: Project, groups: readonly ProjectGroup[]): ContextMenuEntry[] {
    const currentGroupId = projectGroupId(project, groups)
    const entries: ContextMenuEntry[] = [{ heading: 'Group' }]
    entries.push({
      label: 'New group…',
      onSelect: (): void => {
        const groupId = createProjectGroup(store, api, { withProjectId: project.id })
        const created = store.getState().projectGroups.find((g) => g.id === groupId)
        // Land straight in the rename box: a group called "Group" is only useful
        // once it is called something else.
        if (created) beginGroupRename(groupId, created.name)
      },
    })
    for (const group of groups) {
      entries.push({
        label: group.name,
        checked: group.id === currentGroupId,
        onSelect: (): void => {
          moveProjectIntoGroup(store, api, project.id, group.id)
        },
      })
    }
    if (currentGroupId !== null) {
      entries.push({
        label: 'Remove from group',
        onSelect: (): void => {
          moveProjectIntoGroup(store, api, project.id, null)
        },
      })
    }
    return entries
  }

  /**
   * Rebuild the sidebar from state, then reconcile it into `list` by key
   * (`../dom/keyed-reconcile.ts`). Rows that did not change keep their DOM
   * nodes, so a background update leaves hover, focus, scroll position and a
   * drag in progress alone, and a reference to an unchanged row stays valid.
   */
  /**
   * Render after the reader changed what the list shows (a search, filter,
   * grouping or sort), and start them at the top of the new list. Background
   * updates call `render()` and keep the reader's position.
   */
  function renderFromTop(): void {
    render()
    list.scrollTop = 0
  }

  function render(): void {
    // A filter naming a removed project lists everything. Clear it before any
    // DOM work: the write re-renders through the filter selection.
    const { projects: known, sidebarProjectFilterId } = store.getState()
    if (sidebarProjectFilterId !== null && !known.some((p) => p.id === sidebarProjectFilterId)) {
      store.setState({ sidebarProjectFilterId: null })
    }
    prBackfillObserver?.disconnect()
    prBackfillObserver = null
    const fresh: Element[] = []
    const commit = (): void => {
      const focused = document.activeElement
      const target =
        focused instanceof HTMLElement &&
        list.contains(focused) &&
        focused.matches('.chat-title[role="button"]')
          ? focused.closest<HTMLElement>('.chat-row')
          : null
      reconcileChildren(list, fresh, { transientClasses: ['is-dragging', ...DROP_CLASSES] })
      if (target && document.activeElement !== focused) {
        const replacement = visibleTitles().find((title) => {
          const row = title.closest<HTMLElement>('.chat-row')
          return (
            row?.dataset['threadId'] === target.dataset['threadId'] &&
            row?.dataset['owner'] === target.dataset['owner']
          )
        })
        ;(replacement ?? searchInput).focus({ preventScroll: true })
      }
      // The drag source changed and was replaced, so Chromium has nowhere to
      // send its dragend. Clear the gesture rather than leave it stuck.
      if (activeDragSource && !activeDragSource.isConnected) endDrag()
    }
    const prBackfillRows: Array<{ row: HTMLElement; projectId: string; threadId: string }> = []
    const threadChangeWanted: Array<{ projectId: string; threadId: string }> = []
    const threadChangeSeen: Array<{ projectId: string; threadId: string }> = []
    const threadChangeSeenKeys = new Set<string>()
    // The cleanup filter's predicate. A thread it hides for a clean summary is
    // never drawn, so track it here as the row would: keep its summary from
    // being pruned and re-read it once expired, or it could never come back.
    const matchesCleanupFilter = (project: Project, thread: SidebarThread): boolean => {
      if (threadNeedsCleanup(project, thread)) return true
      const key = threadChangeKey(project.id, thread.id)
      const cached = threadChangeCache.get(key)
      if (cached && thread.status !== 'running' && !project.sshHost) {
        const ref = { projectId: project.id, threadId: thread.id }
        threadChangeSeen.push(ref)
        threadChangeSeenKeys.add(key)
        if (Date.now() - cached.at > THREAD_CHANGE_TTL_MS) threadChangeWanted.push(ref)
      }
      return false
    }
    syncFilterControls()
    actionProgress.hidden = store.getState().sidebarThreadSort !== 'action'
    actionProgress.textContent =
      actionState.total === 0
        ? 'Copse checks whether threads need action. Older threads are checked gradually.'
        : actionState.pending > 0
          ? `Checking older threads · ${String(actionState.assessed)} of ${String(actionState.total)} assessed${actionState.unavailable ? ' · waiting for a model' : actionState.budgetLimited ? ' · continuing later' : ''}`
          : `All ${String(actionState.total)} threads assessed`
    actionProgress.title =
      'Assessments only help sort threads. Unchanged conversations are not assessed again; uncertain results wait for new evidence.'
    const { projects, projectGroups, activeProjectId, expandedProjectId, activeThreadId } =
      store.getState()
    // The project filter narrows what is listed, not what exists: automations,
    // orphans and every other store read still see all of them.
    const visibleProjects =
      store.getState().sidebarProjectFilterId === null
        ? projects
        : projects.filter((project) => project.id === store.getState().sidebarProjectFilterId)
    const expandedId = expandedProjectId ?? activeProjectId

    if (archivedOnly) {
      archivedThreads.show(visibleProjects, searchInput.value.trim())
      fresh.push(archivedThreads.element)
      commit()
      return
    }
    archivedThreads.hide()

    if (projects.length === 0 && projectGroups.length === 0 && orphans.length === 0) {
      fresh.push(el('div', { class: 'sidebar-empty' }, 'No projects yet. Click "+".'))
      commit()
      return
    }

    // Number untitled drafts in creation order so simultaneous edits are
    // distinguishable even if the clock only shows minutes.
    const hasDraft = (row: SidebarThread): boolean =>
      sidebarHasDraft(row) || store.getState().attachmentDraftThreadIds.includes(row.id)
    const draftNumbers = new Map<string, Map<string, number>>()
    function draftNumber(project: Project, thread: SidebarThread): number | undefined {
      let numbers = draftNumbers.get(project.id)
      if (!numbers) {
        const drafts = getSidebarThreads(store, project.id)
          .filter((row) => hasDraft(row) && (!row.title || row.title === 'New Thread'))
          .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0) || a.id.localeCompare(b.id))
        numbers = new Map(drafts.map((row, index) => [row.id, index + 1]))
        draftNumbers.set(project.id, numbers)
      }
      return numbers.size > 1 ? numbers.get(thread.id) : undefined
    }

    /**
     * One sidebar thread row, owned by `project` (not necessarily the active
     * one — the workspace-level Automations section below renders rows for
     * background projects too). `activeId` mirrors the pre-#2511 per-project
     * local: null unless `project` is the active project, so a background
     * project's own rows never read as "unread while selected".
     */
    function renderThreadRow(
      project: Project,
      thread: SidebarThread,
      options: { displayTitle?: string; allowRename?: boolean; statusDetails?: boolean } = {},
    ): HTMLElement {
      const activeId = project.id === activeProjectId ? activeThreadId : null
      const displayTitle = (options.displayTitle ?? thread.title) || 'New Thread'
      const draft = hasDraft(thread)
      const draftTime =
        draft && displayTitle === 'New Thread' && thread.updatedAt
          ? new Date(thread.updatedAt).toLocaleTimeString([], {
              hour: '2-digit',
              minute: '2-digit',
            })
          : ''
      const number =
        draft && displayTitle === 'New Thread' ? draftNumber(project, thread) : undefined
      const draftLabel = draft ? ['Draft', number, draftTime].filter(Boolean).join(' ') : ''
      const canMutate = project.id === activeProjectId
      const allowRename = (options.allowRename ?? true) && canMutate
      const scheduleId = thread.automation?.scheduleId
      const renameState =
        allowRename && renaming !== null && renaming.threadId === thread.id ? renaming : null
      let title: HTMLElement
      if (renameState) {
        const input = el('input', {
          type: 'text',
          class: 'chat-title-rename',
          'aria-label': 'Rename thread',
        })
        input.value = renameState.draft
        input.addEventListener('input', () => {
          if (renaming?.threadId === thread.id) renaming.draft = input.value
        })
        input.addEventListener('keydown', (e) => {
          e.stopPropagation()
          if (e.key === 'Enter') {
            e.preventDefault()
            finishThreadRename(true)
          } else if (e.key === 'Escape') {
            e.preventDefault()
            finishThreadRename(false)
          }
        })
        bindRenameBlur(input, () => {
          if (renaming?.threadId !== thread.id) return
          finishThreadRename(true)
        })
        for (const evt of ['click', 'dblclick', 'mousedown'] as const) {
          input.addEventListener(evt, (e) => {
            e.stopPropagation()
          })
        }
        title = input
      } else {
        const action = draft ? 'Resume ' + draftLabel : 'Open'
        const status = isThreadAwaitingAttention(thread.id) ? 'Needs attention' : thread.status
        title = el(
          'span',
          {
            class: 'chat-title',
            role: 'button',
            tabindex: '0',
            'aria-current': activeId === thread.id ? 'true' : undefined,
            'aria-label': [action, displayTitle, projectDisplayName(project), status].join(', '),
          },
          displayTitle,
        )
        title.addEventListener('keydown', (event) => {
          if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            event.stopPropagation()
            if (!event.repeat) title.click()
          } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault()
            event.stopPropagation()
            const titles = visibleTitles()
            const next = titles.indexOf(title) + (event.key === 'ArrowDown' ? 1 : -1)
            if (next < 0) searchInput.focus()
            else titles[next]?.focus()
          } else if (event.key === 'Escape' && threadFilter) {
            event.stopPropagation()
            event.preventDefault()
            exitSearch()
          }
        })
        if (allowRename) {
          title.addEventListener('dblclick', (e) => {
            e.stopPropagation()
            beginThreadRename(thread.id, displayTitle)
          })
        }
      }
      let content = title
      if (options.statusDetails) {
        const details = el('span', { class: 'chat-thread-details' })
        if (thread.createdAt !== undefined && Number.isFinite(thread.createdAt)) {
          const elapsed = Math.max(0, Date.now() - thread.createdAt)
          const age = formatAgeLong(elapsed)
          details.append(
            el(
              'time',
              {
                class: 'chat-thread-age',
                datetime: new Date(thread.createdAt).toISOString(),
                title: `Started ${new Date(thread.createdAt).toLocaleString()}`,
                'aria-label': age === 'just now' ? 'Started just now' : `Started ${age} ago`,
              },
              formatAge(elapsed),
            ),
          )
        }
        details.append(
          el('span', { class: 'chat-thread-owner' }, `· ${projectDisplayName(project)}`),
        )
        content = el('span', { class: 'chat-thread-content' }, title, details)
      }
      const chatRow = el(
        'div',
        {
          class: `chat-row${thread.automation ? ' is-automation' : ''}${thread.id === activeThreadId && project.id === activeProjectId ? ' selected' : ''}`,
          'data-thread-id': thread.id,
          'data-owner': project.id,
        },
        content,
      )
      if (draft)
        chatRow.append(el('span', { class: 'chat-draft', title: 'Resume draft' }, draftLabel))
      const placement = threadPlacementOf(project.id, thread.id)
      if (placement !== null) {
        const labels = placementLabels(placement)
        chatRow.append(
          el(
            'span',
            {
              class: 'chat-placement-badge ui-badge',
              role: 'img',
              'aria-label': labels.explanation,
              'data-tooltip': labels.explanation,
            },
            labels.badge,
          ),
        )
      }
      chatRow.addEventListener('click', () => {
        if (renaming?.threadId === thread.id) return
        switchProjectThread(store, api, project.id, thread.id)
      })
      const openThreadMenu = (x: number, y: number): void => {
        showContextMenu(x, y, [
          // A placed thread of another project can still come back from here.
          ...(canMutate ? [] : threadMachineMenuEntries(api, project, thread, { x, y, canMutate })),
          ...(canMutate
            ? [
                ...(allowRename
                  ? [
                      {
                        label: 'Rename',
                        onSelect: (): void => {
                          beginThreadRename(thread.id, displayTitle)
                        },
                      },
                    ]
                  : []),
                {
                  label: 'Fork',
                  onSelect: (): void => {
                    showContextMenu(x, y, [
                      { heading: 'Fork' },
                      {
                        label: 'Fork a copy',
                        onSelect: (): void => {
                          forkProjectThread(project.id, thread.id)
                        },
                      },
                      {
                        label: 'Edit thread history…',
                        onSelect: (): void => {
                          openThreadHistoryEditor(store, api, {
                            projectId: project.id,
                            threadId: thread.id,
                          })
                        },
                      },
                    ])
                  },
                },
                {
                  label: 'Create follow-up thread',
                  onSelect: (): void => {
                    followUpProjectThread(project.id, thread.id)
                  },
                },
                ...threadMachineMenuEntries(api, project, thread, { x, y, canMutate }),
                {
                  label: 'Archive',
                  onSelect: (): void => {
                    void archiveProjectThread(project.id, thread.id)
                  },
                },
              ]
            : []),
          // A schedule with a single run has no heading of its own, and a
          // historical run is several rows below the one that does, so every
          // automation row carries the way out to its setup. Opens directly
          // against this run's own project — same as the project menu's
          // "Automations" entry — rather than switching the active project
          // just to reach the editor.
          ...(scheduleId
            ? [
                {
                  label: 'Run now',
                  onSelect: (): void => {
                    startRunNow(api, {
                      project,
                      scheduleName: thread.automation?.scheduleName ?? thread.title,
                      scheduleId,
                    })
                  },
                },
                ...(heldAutomationRuns([thread]).length > 0
                  ? [
                      {
                        label: 'Clean up finished runs…',
                        onSelect: (): void => {
                          void cleanUpScheduleRuns(store, api, {
                            project,
                            scheduleName: thread.automation?.scheduleName ?? thread.title,
                            scheduleId,
                          })
                        },
                      },
                    ]
                  : []),
                {
                  label: 'Automation setup…',
                  onSelect: (): void => {
                    openAutomationDialog(store, api, { projectId: project.id, scheduleId })
                  },
                },
              ]
            : []),
          ...(canMutate
            ? [
                {
                  label: 'Delete',
                  disabled: getSidebarThreads(store, project.id).length <= 1,
                  onSelect: (): void => {
                    if (
                      store.getState().activeProjectId !== project.id ||
                      getSidebarThreads(store, project.id).length <= 1
                    ) {
                      return
                    }
                    void deleteThreadAfterNativeReview(store, api, project.id, thread.id).catch(
                      (error: unknown) => {
                        if (
                          !ipcErrorMessage(error, 'Deletion failed')
                            .toLowerCase()
                            .includes('cancelled')
                        ) {
                          showErrorToast('Could not delete conversation', error)
                        }
                      },
                    )
                  },
                },
              ]
            : []),
        ])
      }
      // A placed thread of another project still offers coming back.
      if (canMutate || scheduleId || placement !== null) {
        chatRow.addEventListener('contextmenu', (e) => {
          e.preventDefault()
          e.stopPropagation()
          openThreadMenu(e.clientX, e.clientY)
        })
      }

      if (thread.status === 'running') {
        chatRow.classList.add('is-running')
        chatRow.insertBefore(runningStatus('Agent is working'), content)
      } else if (isAutomationPendingStart(thread)) {
        chatRow.classList.add('is-running')
        chatRow.insertBefore(runningStatus('Starting…'), content)
      } else if (
        (thread.unreadAt !== undefined ||
          getSideChatUnreadParents(store, project.id).has(thread.id)) &&
        thread.id !== activeId
      ) {
        chatRow.classList.add('is-unread')
        chatRow.insertBefore(
          el('span', {
            class: 'chat-unread-dot',
            role: 'img',
            'aria-label':
              thread.unreadAt !== undefined
                ? 'Unread agent completion'
                : 'Unread reply in a side chat',
          }),
          content,
        )
      }

      if (isThreadAwaitingAttention(thread.id)) {
        chatRow.classList.add('needs-attention')
        chatRow.append(attentionBell('This thread needs your attention'))
      }

      if (store.getState().sidebarThreadSort === 'action') {
        const assessment = assessmentFor(project.id, thread)
        const label = isThreadAwaitingAttention(thread.id)
          ? 'Needs you'
          : assessment?.status === 'needs-action'
            ? 'Needs action'
            : assessment?.status === 'waiting'
              ? 'Waiting'
              : assessment?.status === 'complete'
                ? 'Complete'
                : assessment
                  ? 'Uncertain'
                  : thread.status === 'running'
                    ? 'Working'
                    : 'Not assessed'
        chatRow.append(
          el(
            'span',
            {
              class: 'thread-action-status',
              title: assessment?.reason ?? label,
              'aria-label': assessment ? `${label}: ${assessment.reason}` : label,
            },
            label,
          ),
        )
      }

      const prRollup = rollupForThread(thread)
      if (prRollup) {
        chatRow.classList.add('has-pr-status')
        chatRow.append(
          chatPrStatus(
            prRollup,
            prRollup.kind === 'open' && ciFailingForThread(thread),
            prRollup.kind === 'open' && conflictsForThread(thread),
          ),
        )
      }
      if (
        (!prRollup || (needsCleanupOnly && prRollup.kind !== 'open')) &&
        thread.status !== 'running' &&
        thread.prRefs !== undefined &&
        !project.sshHost
      ) {
        const key = threadChangeKey(project.id, thread.id)
        threadChangeSeen.push({ projectId: project.id, threadId: thread.id })
        threadChangeSeenKeys.add(key)
        const cached = threadChangeCache.get(key)
        const changesLabel = describeThreadChanges(cached?.summary ?? null)
        if (changesLabel && !prRollup) {
          chatRow.classList.add('has-changes-status')
          chatRow.append(chatChangesStatus(changesLabel))
        }
        if (!cached || Date.now() - cached.at > THREAD_CHANGE_TTL_MS) {
          threadChangeWanted.push({ projectId: project.id, threadId: thread.id })
        }
      }

      if (thread.prRefs === undefined) {
        prBackfillRows.push({ row: chatRow, projectId: project.id, threadId: thread.id })
      }

      if (canMutate) {
        const menuButton = el(
          'button',
          {
            type: 'button',
            class: 'chat-menu-btn',
            'aria-label': `Thread menu for ${displayTitle}`,
            'aria-haspopup': 'menu',
            'data-tooltip': 'Thread menu',
          },
          moreVerticalIcon('ui-icon ui-icon-sm'),
        )
        menuButton.addEventListener('click', (e) => {
          e.stopPropagation()
          const rect = menuButton.getBoundingClientRect()
          openThreadMenu(rect.left, rect.bottom)
        })
        chatRow.append(menuButton)
      } else {
        // A thread from a project other than the active one has no menu button — it
        // can only be read here, not mutated (see `canMutate` above). Reserve the
        // button's footprint anyway so the trailing status icon lands in the same
        // column as an active-project row's; otherwise it drifts right by exactly
        // --projects-action-size on every row that happens to belong to a project
        // the sidebar hasn't switched to. See docs/ui-taste.md -> "Align trailing
        // row icons".
        chatRow.append(el('span', { class: 'chat-menu-btn-space', 'aria-hidden': 'true' }))
      }
      // The handlers above read the project and thread objects and these
      // options without always showing them, so a change to any of them
      // replaces the row.
      return keyed(chatRow, `thread:${project.id}:${thread.id}`, [
        project,
        thread,
        options.displayTitle,
        options.allowRename,
        options.statusDetails,
        draftLabel,
      ])
    }

    /**
     * The workspace-level Automations section (#2511): every automation run
     * across every project visited this session, collated directly under the
     * workspace rather than tucked inside each project's own thread list.
     * Grouped by schedule exactly as the old per-project heading grouped its
     * own runs — a schedule with one run is a single row, more than one gets
     * its own collapsible sub-heading — with the owning project named as a
     * muted suffix so same-named schedules in different projects stay
     * distinguishable.
     *
     * Automation data is project-owned (`AutomationSchedule.projectId`,
     * `SidebarThread.automation`); there is no workspace-level store to read
     * instead. `getSidebarThreads` has data for the active project plus every
     * project switched to or read in the background after startup (see
     * `preloadSidebarThreads` in controller/projects.ts), so a project whose
     * background read has not finished yet contributes nothing until it does.
     *
     * A brand-new schedule has no run yet, so it would otherwise have no row
     * here at all until it fires once — `getCachedAutomationSchedules` /
     * `getCachedEventAutomations` (controller/automations.ts) seed one entry
     * per known schedule up front, and the thread scan below only adds runs
     * on top of it.
     */
    function renderAutomationsSection(): HTMLElement | null {
      const scheduleOwners = new Map<
        string,
        { project: Project; scheduleId: string; scheduleName: string; runs: SidebarThread[] }
      >()
      for (const project of projects) {
        for (const schedule of getCachedAutomationSchedules(project.id)) {
          scheduleOwners.set(`${project.id}\0${schedule.id}`, {
            project,
            scheduleId: schedule.id,
            scheduleName: schedule.name,
            runs: [],
          })
        }
        for (const eventAutomation of getCachedEventAutomations(project.id)) {
          scheduleOwners.set(`${project.id}\0${eventAutomation.id}`, {
            project,
            scheduleId: eventAutomation.id,
            scheduleName: eventAutomation.name,
            runs: [],
          })
        }
        for (const thread of getSidebarThreads(store, project.id)) {
          const scheduleId = thread.automation?.scheduleId
          if (!scheduleId) continue
          const scheduleKey = `${project.id}\0${scheduleId}`
          const owner = scheduleOwners.get(scheduleKey)
          const scheduleName = thread.automation?.scheduleName ?? thread.title
          if (owner) owner.runs.push(thread)
          else
            scheduleOwners.set(scheduleKey, { project, scheduleId, scheduleName, runs: [thread] })
        }
      }
      if (scheduleOwners.size === 0) return null

      const allRuns = Array.from(scheduleOwners.values()).flatMap((owner) => owner.runs)
      const hasActiveAutomation = allRuns.some((thread) => thread.id === activeThreadId)
      const attentionRuns = allRuns.filter((thread) => isThreadAwaitingAttention(thread.id))
      const sectionExpanded =
        automationsSectionExpanded || hasActiveAutomation || attentionRuns.length > 0

      const section = keyedContainer(
        el('div', { class: 'automation-threads-group' }),
        'automations',
      )
      const toggle = el(
        'button',
        {
          type: 'button',
          class: 'automation-threads-toggle',
          'aria-expanded': sectionExpanded ? 'true' : 'false',
        },
        el(
          'span',
          { class: `automation-threads-twisty${sectionExpanded ? ' expanded' : ''}` },
          chevronRightIcon('ui-icon ui-icon-sm'),
        ),
        el('span', { class: 'automation-threads-title' }, 'Automations'),
        el('span', { class: 'automation-threads-count' }, String(scheduleOwners.size)),
      )
      if (
        allRuns.some((thread) => thread.status === 'running' || isAutomationPendingStart(thread))
      ) {
        const status = runningStatusIcon('ui-icon ui-icon-sm automation-threads-running')
        status.setAttribute('role', 'img')
        status.setAttribute('aria-label', 'An automation is running')
        status.removeAttribute('aria-hidden')
        toggle.append(status)
      }
      toggle.addEventListener('click', () => {
        automationsSectionExpanded = !automationsSectionExpanded
        render()
      })
      toggle.addEventListener('contextmenu', (e) => {
        e.preventDefault()
        e.stopPropagation()
        showContextMenu(e.clientX, e.clientY, [
          {
            label: 'New automation…',
            onSelect: (): void => {
              openAutomationDialog(store, api, { createNew: true })
            },
          },
        ])
      })
      section.append(
        keyed(
          el(
            'div',
            { class: 'automation-threads-header' },
            toggle,
            // Creates against the active project, same default the plugin editor
            // itself falls back to when no project is named — there is no single
            // project this workspace-level heading could otherwise imply.
            automationSetupBtn(
              'New automation…',
              () => {
                openAutomationDialog(store, api, { createNew: true })
              },
              plusIcon,
            ),
          ),
          'header',
        ),
      )

      if (sectionExpanded) {
        const rows = keyedContainer(el('div', { class: 'automation-thread-rows' }), 'rows')
        for (const { project, scheduleId, scheduleName, runs } of scheduleOwners.values()) {
          const projectSuffix = el(
            'span',
            { class: 'chat-thread-owner' },
            `· ${projectDisplayName(project)}`,
          )
          if (runs.length === 0) {
            // A schedule just created has not produced a run (and so no thread)
            // yet — show it from its own definition instead of waiting for one.
            const row = el(
              'div',
              { class: 'chat-row is-automation is-automation-unrun' },
              el('span', { class: 'chat-title' }, scheduleName),
            )
            row.append(
              projectSuffix,
              el('span', { class: 'automation-row-unrun-badge' }, 'Never run'),
            )
            const setupBtn = automationSetupBtn(`${scheduleName} setup`, () => {
              openAutomationDialog(store, api, { projectId: project.id, scheduleId })
            })
            row.append(setupBtn)
            row.addEventListener('click', () => {
              openAutomationDialog(store, api, { projectId: project.id, scheduleId })
            })
            row.addEventListener('contextmenu', (e) => {
              e.preventDefault()
              e.stopPropagation()
              showContextMenu(
                e.clientX,
                e.clientY,
                automationMenuEntries(api, { project, scheduleName, scheduleId }, () => {
                  openAutomationDialog(store, api, { projectId: project.id, scheduleId })
                }),
              )
            })
            rows.append(
              keyed(row, `unrun:${project.id}:${scheduleId}`, [project, scheduleName, scheduleId]),
            )
            continue
          }

          const firstRun = runs[0]
          if (!firstRun) continue
          if (runs.length === 1) {
            const row = renderThreadRow(project, firstRun)
            row.querySelector('.chat-title')?.after(projectSuffix)
            const setupBtn = automationSetupBtn(`${scheduleName} setup`, () => {
              openAutomationDialog(store, api, { projectId: project.id, scheduleId })
            })
            // A lone run has no schedule heading of its own to carry the setup
            // button, so the row carries it directly (kept quiet like the
            // menu button beside it — see the `.chat-row:hover` reveal rule).
            const menuButton = row.querySelector('.chat-menu-btn')
            if (menuButton) menuButton.before(setupBtn)
            else row.append(setupBtn)
            rows.append(
              keyed(row, `run:${project.id}:${firstRun.id}`, [project, firstRun, scheduleId]),
            )
            continue
          }

          const scheduleKey = `${project.id}\0${scheduleId}`
          const hasActiveRun = runs.some((thread) => thread.id === activeThreadId)
          const showingAllRuns = expandedAutomationSchedules.has(scheduleKey) || hasActiveRun
          // Collapsed, a schedule keeps its live and failed runs in view and folds
          // the finished ones into its heading's run count (see `foldAutomationRuns`).
          const foldEntries = foldAutomationRuns(runs, isThreadAwaitingAttention)
          const scheduleRevealed = showingAllRuns || foldEntries.length > 0
          const scheduleGroup = keyedContainer(
            el('div', {
              class: 'automation-schedule-group',
              'data-schedule-id': scheduleId,
            }),
            `schedule:${scheduleKey}`,
          )
          const scheduleToggle = el(
            'button',
            {
              type: 'button',
              class: 'automation-schedule-toggle',
              'aria-expanded': showingAllRuns ? 'true' : 'false',
            },
            el(
              'span',
              { class: `automation-threads-twisty${showingAllRuns ? ' expanded' : ''}` },
              chevronRightIcon('ui-icon ui-icon-sm'),
            ),
            el('span', { class: 'automation-schedule-title' }, scheduleName),
            projectSuffix,
            el('span', { class: 'automation-schedule-count' }, `${String(runs.length)} runs`),
          )
          const heldRuns = heldAutomationRuns(runs)
          if (heldRuns.length > 0) {
            scheduleToggle.querySelector('.automation-schedule-count')?.before(
              el(
                'span',
                {
                  class: 'automation-schedule-held',
                  role: 'img',
                  'aria-label': heldRunsTooltip(heldRuns.length),
                  title: heldRunsTooltip(heldRuns.length),
                },
                heldRunsLabel(heldRuns.length),
              ),
            )
          }
          if (
            runs.some((thread) => thread.status === 'running' || isAutomationPendingStart(thread))
          ) {
            const status = runningStatusIcon('ui-icon ui-icon-sm automation-threads-running')
            status.setAttribute('role', 'img')
            status.setAttribute('aria-label', 'This automation is running')
            status.removeAttribute('aria-hidden')
            scheduleToggle.append(status)
          }
          scheduleToggle.addEventListener('click', () => {
            if (expandedAutomationSchedules.has(scheduleKey)) {
              expandedAutomationSchedules.delete(scheduleKey)
            } else {
              expandedAutomationSchedules.add(scheduleKey)
            }
            render()
          })
          scheduleGroup.append(
            keyed(
              el(
                'div',
                { class: 'automation-schedule-header' },
                scheduleToggle,
                automationSetupBtn(`${scheduleName} setup`, () => {
                  openAutomationDialog(store, api, { projectId: project.id, scheduleId })
                }),
              ),
              'header',
              [project, scheduleName, heldRuns.length > 0],
            ),
          )
          scheduleToggle.addEventListener('contextmenu', (e) => {
            e.preventDefault()
            e.stopPropagation()
            showContextMenu(
              e.clientX,
              e.clientY,
              automationMenuEntries(
                api,
                {
                  project,
                  scheduleName,
                  scheduleId,
                },
                () => {
                  openAutomationDialog(store, api, { projectId: project.id, scheduleId })
                },
                heldRuns.length > 0
                  ? (): void => {
                      void cleanUpScheduleRuns(store, api, { project, scheduleName, scheduleId })
                    }
                  : undefined,
              ),
            )
          })
          if (scheduleRevealed) {
            const runRows = keyedContainer(el('div', { class: 'automation-schedule-runs' }), 'runs')
            const runRow = (thread: SidebarThread): HTMLElement => {
              const index = runs.indexOf(thread)
              const timestamp = thread.automation?.triggeredAt
              const when = timestamp
                ? new Date(timestamp).toLocaleString([], {
                    dateStyle: 'medium',
                    timeStyle: 'short',
                  })
                : 'Unknown time'
              return renderThreadRow(project, thread, {
                displayTitle: index === 0 ? `Latest · ${when}` : when,
                allowRename: false,
              })
            }
            if (showingAllRuns) {
              for (const thread of runs) runRows.append(runRow(thread))
            } else {
              for (const entry of foldEntries) {
                if (entry.kind === 'run') {
                  runRows.append(runRow(entry.run))
                } else if (entry.kind === 'pending') {
                  // Too many to list: one row that hands off to the Activity list,
                  // where each can be approved or answered with its full request.
                  const row = el(
                    'button',
                    { type: 'button', class: 'automation-fold-row needs-attention' },
                    el(
                      'span',
                      { class: 'automation-fold-label' },
                      `${String(entry.runs.length)} need you`,
                    ),
                    el('span', { class: 'chat-thread-owner' }, 'Open in Activity'),
                  )
                  row.addEventListener('click', () => {
                    openActivityPanel()
                  })
                  runRows.append(keyed(row, 'fold-pending'))
                } else {
                  const open = expandedFailedSchedules.has(scheduleKey)
                  const row = el(
                    'button',
                    {
                      type: 'button',
                      class: 'automation-fold-row is-failed',
                      'aria-expanded': open ? 'true' : 'false',
                    },
                    el(
                      'span',
                      { class: 'automation-fold-label' },
                      `${String(entry.runs.length)} failed`,
                    ),
                  )
                  row.addEventListener('click', () => {
                    if (open) expandedFailedSchedules.delete(scheduleKey)
                    else expandedFailedSchedules.add(scheduleKey)
                    render()
                  })
                  runRows.append(keyed(row, 'fold-failed', [scheduleKey]))
                  if (open) for (const thread of entry.runs) runRows.append(runRow(thread))
                }
              }
            }
            scheduleGroup.append(runRows)
          }
          rows.append(scheduleGroup)
        }
        section.append(rows)
      }
      return section
    }

    /** The "+" beside a project: switch to it first, then start a thread there. */
    function renderNewThreadButton(project: Project): HTMLButtonElement {
      const newThreadBtn = el(
        'button',
        {
          type: 'button',
          class: 'project-new-thread-btn',
          'aria-label': 'New thread',
          'data-tooltip': 'New thread',
        },
        plusIcon('ui-icon ui-icon-sm'),
      )
      newThreadBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        openNewProjectThread(store, api, project.id)
      })
      return keyed(newThreadBtn, 'new-thread', [project.id])
    }

    /**
     * One project's whole block — header row, quarantine notice, thread list —
     * as a single element. Wrapping it means a drop indicator can be drawn
     * against the block rather than squeezed between a project and its own
     * threads, and it gives a group somewhere to put its members.
     */
    function renderProjectEntry(project: Project): HTMLElement {
      const entry = keyedContainer(
        el('div', { class: 'project-entry', 'data-project-id': project.id }),
        `project:${project.id}`,
      )
      const isExpanded = project.id === expandedId
      const hasRunningThread = store
        .getState()
        .backgroundThreads.some(
          ({ projectId, thread }) => projectId === project.id && thread.status === 'running',
        )
      const needsAttention =
        !project.missing &&
        !isExpanded &&
        getSidebarThreads(store, project.id).some((t) => isThreadAwaitingAttention(t.id))
      const projectRow = el(
        'button',
        {
          class: `project-row${isExpanded ? ' active' : ''}${project.missing ? ' missing' : ''}${!isExpanded && hasRunningThread ? ' is-running' : ''}`,
          title: project.missing ? `${project.path} — folder missing` : project.path,
          'aria-label':
            !isExpanded && hasRunningThread
              ? `${projectDisplayName(project)} — agent is working${needsAttention ? '; a thread needs your attention' : ''}`
              : undefined,
        },
        el(
          'span',
          { class: `project-twisty${isExpanded ? ' expanded' : ''}` },
          chevronRightIcon('ui-icon ui-icon-sm'),
        ),
        el('span', { class: 'project-name' }, projectDisplayName(project)),
      )
      const node: SidebarNodeRef & { groupId: string | null } = {
        kind: 'project',
        id: project.id,
        groupId: projectGroupId(project, projectGroups),
      }
      bindDragSource(projectRow, node, entry)
      bindDropTarget(projectRow, entry, node)
      // Flag a quarantined project whose folder could not be opened (#997); its
      // threads are preserved on disk and recoverable via the notice below.
      if (project.missing) {
        projectRow.append(warningIcon('ui-icon ui-icon-sm project-missing-icon'))
      } else if (needsAttention) {
        // Collapsed projects surface requests hidden with their thread rows.
        projectRow.append(attentionBell('A thread in this project needs your attention'))
      }
      projectRow.addEventListener('click', () => {
        // A missing project can't be activated (its folder is gone), so clicking
        // just expands it to reveal the relocate notice rather than re-failing.
        if (project.missing) {
          store.setState({ expandedProjectId: isExpanded ? null : project.id })
          store.emit('projects_changed')
          return
        }
        switchProject(store, api, project.id)
      })
      const projectMenuEntries: ContextMenuEntry[] = [
        {
          label: 'Remove from sidebar',
          onSelect: (): void => {
            void removeProject(store, api, project.id)
          },
        },
        // Saved sessions live on this computer, so a remote project has none to offer.
        ...(project.missing || project.sshHost
          ? []
          : [
              {
                label: 'Import sessions…',
                onSelect: (): void => {
                  const open = (): void => {
                    if (store.getState().activeProjectId === project.id) {
                      openImportSessionsDialog(store, api, {
                        id: project.id,
                        name: projectDisplayName(project),
                      })
                    }
                  }
                  if (store.getState().activeProjectId === project.id) {
                    open()
                    return
                  }
                  void switchProjectAndWait(store, api, project.id)
                    .then(open)
                    .catch(() => undefined)
                },
              },
            ]),
        ...groupMenuEntries(project, projectGroups),
      ]
      projectRow.addEventListener('contextmenu', (e) => {
        e.preventDefault()
        e.stopPropagation()
        showContextMenu(e.clientX, e.clientY, projectMenuEntries)
      })
      const menuButton = el(
        'button',
        {
          type: 'button',
          class: 'project-menu-btn',
          'aria-label': `Project menu for ${projectDisplayName(project)}`,
          'aria-haspopup': 'menu',
          'data-tooltip': 'Project menu',
        },
        moreHorizontalIcon('ui-icon ui-icon-sm'),
      )
      menuButton.addEventListener('click', () => {
        menuButton.disabled = true
        const state = store.getState()
        void Promise.all([
          api.plugins.list(),
          api.appRun
            .detect({
              projectId: project.id,
              ...(state.activeProjectId === project.id && state.activeThreadId
                ? { threadId: state.activeThreadId }
                : {}),
            })
            .catch(() => false),
        ])
          .then(([result, appDetected]) => {
            if (!menuButton.isConnected) return
            const rect = menuButton.getBoundingClientRect()
            const entries: ContextMenuEntry[] = []
            if (appDetected) {
              entries.push({
                label: 'Run app…',
                onSelect: (): void => {
                  if (store.getState().activeProjectId === project.id) {
                    openAppRunDialog(store, api, project.id)
                    return
                  }
                  // Open once this switch is over, if it landed here. A
                  // cancelled or superseded switch settles elsewhere, and a
                  // failed one rejects; neither opens the dialog.
                  void switchProjectAndWait(store, api, project.id)
                    .then(() => {
                      if (store.getState().activeProjectId === project.id) {
                        openAppRunDialog(store, api, project.id)
                      }
                    })
                    .catch(() => undefined)
                },
              })
            }
            if (result.plugins.some(hasAutomationDialog)) {
              entries.push(
                {
                  label: 'Automations',
                  onSelect: (): void => {
                    openAutomationDialog(store, api, { projectId: project.id })
                  },
                },
                {
                  label: 'New automation…',
                  disabled: project.missing === true,
                  onSelect: (): void => {
                    openAutomationDialog(store, api, { projectId: project.id, createNew: true })
                  },
                },
              )
            }
            showContextMenu(rect.left, rect.bottom, [...entries, ...projectMenuEntries])
          })
          .catch((error: unknown) => {
            showErrorToast('Could not load project menu', error)
          })
          .finally(() => {
            menuButton.disabled = false
          })
      })
      // Both handlers read the project and, for the group entries in the menu,
      // the group list. The "+" added below is keyed apart.
      const projectLine = keyedContainer(el('div', { class: 'project-line' }), 'line')
      projectLine.append(
        keyed(projectRow, 'row', [project, projectGroups]),
        keyed(menuButton, 'menu', [project, projectGroups]),
      )
      entry.append(projectLine)

      if (isExpanded && project.missing) {
        entry.append(keyed(renderMissingNotice(project), 'missing', [project]))
        return entry
      }

      if (isExpanded) {
        projectLine.append(renderNewThreadButton(project))
      }

      if (!isExpanded) return entry

      const sidebarThreads = getSidebarThreads(store, project.id)
      // Automation runs are collated in the workspace-level Automations section
      // (#2511) instead of rendering inside their project by default.
      const conversationThreads = orderSidebarThreads(
        sidebarThreads.filter(
          (thread) =>
            thread.automation === undefined &&
            (!needsCleanupOnly || matchesCleanupFilter(project, thread)),
        ),
        store.getState().sidebarThreadSort,
        store.getState().sidebarThreadSortReverse,
        (thread) => actionRank(project.id, thread),
      )
      const visibleLimit = visibleThreadCounts.get(project.id) ?? SIDEBAR_THREADS_PAGE_SIZE
      const activeId = project.id === activeProjectId ? activeThreadId : null
      const activeConversationId = conversationThreads.some((thread) => thread.id === activeId)
        ? activeId
        : null
      const paged = paginateSidebarThreads(conversationThreads, visibleLimit, activeConversationId)
      const { visibleThreads, visibleCount, hasMore } = paged
      // Only remember a window that had to GROW to reveal the active thread.
      // `paginateSidebarThreads` also clamps the count down to the thread total,
      // and caching that shrunken value would stick: a project showing 1 thread
      // would pin the window at 1, so the next thread it gains (a new chat, a
      // fork) lands behind "Show more" instead of appearing in the sidebar.
      if (paged.visibleCount > visibleLimit) visibleThreadCounts.set(project.id, paged.visibleCount)

      const chats = keyedContainer(el('div', { class: 'chats-list' }), 'chats')
      if (sidebarThreads.length === 0 && isProjectSwitchInFlight(store, project.id)) {
        chats.append(el('div', { class: 'sidebar-empty chats-loading' }, 'Loading…'))
      } else if (visibleThreads.length === 0) {
        chats.append(
          el(
            'div',
            { class: 'sidebar-empty' },
            needsCleanupOnly ? 'Nothing needs cleanup' : 'No threads yet',
          ),
        )
      }

      for (const thread of visibleThreads) {
        chats.append(renderThreadRow(project, thread))
      }

      if (hasMore) {
        const showMoreBtn = el('button', { type: 'button', class: 'chats-show-more' }, 'Show more')
        showMoreBtn.addEventListener('click', () => {
          visibleThreadCounts.set(project.id, visibleCount + SIDEBAR_THREADS_PAGE_SIZE)
          render()
        })
        chats.append(keyed(showMoreBtn, 'show-more', [visibleCount]))
      }

      entry.append(chats)
      return entry
    }

    /** A group header plus its member entries, folded away when collapsed. */
    function renderGroupEntry(group: ProjectGroup, members: readonly Project[]): HTMLElement {
      const block = keyedContainer(
        el('div', { class: 'project-group', 'data-group-id': group.id }),
        `group:${group.id}`,
      )
      const row = keyed(renderGroupRow(group, members.length), 'row', [group])
      const node: SidebarNodeRef = { kind: 'group', id: group.id }
      bindDragSource(row, node, block)
      bindDropTarget(row, block, node)
      block.append(row)
      if (group.collapsed === true) return block
      const children = keyedContainer(el('div', { class: 'project-group-children' }), 'children')
      for (const member of members) children.append(renderProjectEntry(member))
      if (members.length === 0) {
        children.append(el('div', { class: 'sidebar-empty' }, 'Drag a project here'))
      }
      block.append(children)
      return block
    }

    // Directly under the workspace, above every project — see
    // `renderAutomationsSection` for why this collates across projects rather
    // than living inside each one (#2511).
    const automationsSection = threadFilter ? null : renderAutomationsSection()
    if (automationsSection) fresh.push(automationsSection)

    /**
     * Threads from every project with loaded data, laid out without the project tree:
     * sections by status, or one flat list. Each row names its project, since
     * the tree that used to say so is gone.
     */
    function renderThreadSections(mode: Exclude<ThreadGroupMode, 'project'>): HTMLElement[] {
      const owners = new Map<string, Project>()
      const rows: SidebarRow[] = []
      for (const project of visibleProjects) {
        if (project.missing) continue
        owners.set(project.id, project)
        for (const thread of getSidebarThreads(store, project.id)) {
          if (
            thread.automation === undefined &&
            (!needsCleanupOnly || matchesCleanupFilter(project, thread))
          ) {
            rows.push({ projectId: project.id, thread })
          }
        }
      }
      const { sidebarThreadSort, sidebarThreadSortReverse } = store.getState()
      const actionOwners = new Map(rows.map((row) => [row.thread, row.projectId]))
      const ordered = orderSidebarRows(
        rows,
        sidebarThreadSort,
        sidebarThreadSortReverse,
        (thread) => actionRank(actionOwners.get(thread) ?? '', thread),
      )
      const sections =
        mode === 'status'
          ? groupRowsByStatus(ordered, isThreadAwaitingAttention)
          : [{ id: 'all', label: '', rows: ordered }]
      // The tree is gone in this layout, so a project with no threads would vanish
      // with it, taking its name and its "+" along. Keep one compact row for each,
      // whether or not other projects have threads. Skipped under the cleanup
      // filter: there every project with nothing unlanded is meant to drop out,
      // not reappear as an empty placeholder.
      const withThreads = new Set(ordered.map((row) => row.projectId))
      const emptyProjectRows = needsCleanupOnly
        ? []
        : Array.from(owners.values())
            .filter((project) => !withThreads.has(project.id))
            .map((project) => {
              const nameRow = el(
                'button',
                { class: 'project-row', title: project.path },
                el('span', { class: 'project-name' }, projectDisplayName(project)),
              )
              nameRow.addEventListener('click', () => {
                switchProject(store, api, project.id)
              })
              return keyed(
                el(
                  'div',
                  { class: 'project-entry', 'data-project-id': project.id },
                  el('div', { class: 'project-line' }, nameRow, renderNewThreadButton(project)),
                ),
                `empty-project:${project.id}`,
                [project],
              )
            })
      if (ordered.length === 0) {
        return [
          el(
            'div',
            { class: 'sidebar-empty' },
            needsCleanupOnly ? 'Nothing needs cleanup' : 'No threads yet',
          ),
          ...emptyProjectRows,
        ]
      }
      return sections
        .map((section) => {
          const block = keyedContainer(
            el('div', { class: 'thread-section', 'data-section-id': section.id }),
            `section:${mode}:${section.id}`,
          )
          if (section.label) {
            block.append(
              keyed(el('div', { class: 'thread-section-heading' }, section.label), 'heading'),
            )
          }
          const byThread = new Map(section.rows.map((row) => [row.thread, row]))
          const countKey = `section:${mode}:${section.id}`
          const limit = visibleThreadCounts.get(countKey) ?? SIDEBAR_THREADS_PAGE_SIZE
          const activeRow = section.rows.find(
            (row) => row.projectId === activeProjectId && row.thread.id === activeThreadId,
          )
          const paged = paginateSidebarThreads(
            section.rows.map((row) => row.thread),
            limit,
            activeRow?.thread.id,
          )
          if (paged.visibleCount > limit) visibleThreadCounts.set(countKey, paged.visibleCount)
          const chats = keyedContainer(el('div', { class: 'chats-list' }), 'chats')
          for (const thread of paged.visibleThreads) {
            const project = owners.get(byThread.get(thread)?.projectId ?? '')
            if (!project) continue
            const row = renderThreadRow(project, thread, { statusDetails: mode === 'status' })
            if (mode !== 'status') {
              row
                .querySelector('.chat-title')
                ?.after(
                  el('span', { class: 'chat-thread-owner' }, `· ${projectDisplayName(project)}`),
                )
            }
            chats.append(row)
          }
          if (paged.hasMore) {
            const showMoreBtn = el(
              'button',
              { type: 'button', class: 'chats-show-more' },
              'Show more',
            )
            showMoreBtn.addEventListener('click', () => {
              visibleThreadCounts.set(countKey, paged.visibleCount + SIDEBAR_THREADS_PAGE_SIZE)
              render()
            })
            chats.append(keyed(showMoreBtn, 'show-more', [countKey, paged.visibleCount]))
          }
          block.append(chats)
          return block
        })
        .concat(emptyProjectRows)
    }

    const groupMode = store.getState().sidebarThreadGroup
    if (threadFilter) {
      // Use existing catalog rows for titles. Only the open project can search
      // user requests. Do not fetch other projects' transcripts on a keystroke.
      const matches = keyedContainer(
        el('div', { class: 'chats-list thread-filter-results' }),
        'search',
      )
      const owner = visibleProjects.find(
        (project) => project.id === activeProjectId && !project.missing,
      )
      let found = 0
      for (const project of visibleProjects) {
        if (project.missing) continue
        const rows =
          project === owner
            ? withoutSideChats(sortThreadsNewestFirst(store.getState().threads)).filter(
                (t) => t.archivedAt == null,
              )
            : getSidebarThreads(store, project.id)
        for (const thread of rows) {
          if (thread.automation) continue
          const byTitle = filterText(thread.title || 'New Thread').includes(threadFilter)
          if (
            !byTitle &&
            !(
              project === owner &&
              (contentFilter.matches.has(thread.id) ||
                residentRequestMatches(thread.messages ?? [], threadFilter))
            )
          )
            continue
          if (needsCleanupOnly && !matchesCleanupFilter(project, thread)) continue
          matches.append(renderThreadRow(project, thread, { statusDetails: true }))
          found++
        }
      }
      const scope = owner ? 'Titles · Requests in ' + projectDisplayName(owner) : 'Thread titles'
      matches.prepend(el('div', { class: 'thread-filter-scope' }, scope))
      if (owner && (contentFilter.pending || contentFilter.failed)) {
        matches.append(
          el(
            'div',
            { class: 'sidebar-empty thread-filter-status', role: 'status' },
            contentFilter.failed
              ? 'Some threads could not be searched'
              : 'Searching user requests…',
          ),
        )
      } else if (!found && (!owner || !contentFilter.waiting)) {
        matches.append(
          el(
            'div',
            { class: 'sidebar-empty', role: 'status' },
            needsCleanupOnly ? 'No matching threads need cleanup' : 'No matching threads',
          ),
        )
      }
      fresh.push(matches)
    } else if (groupMode !== 'project') {
      fresh.push(...renderThreadSections(groupMode))
    } else {
      for (const node of buildProjectTree(visibleProjects, projectGroups)) {
        // A group with nothing of the chosen project in it has nothing to show.
        if (
          node.kind === 'group' &&
          store.getState().sidebarProjectFilterId !== null &&
          node.projects.length === 0
        )
          continue
        if (node.kind === 'group') fresh.push(renderGroupEntry(node.group, node.projects))
        else fresh.push(renderProjectEntry(node.project))
      }
    }

    if (!threadFilter && orphans.length > 0) fresh.push(renderOrphansSection())

    commit()

    // A row the reconcile kept stands in for the fresh one built above.
    const liveBackfillRows = prBackfillRows.map(({ row, projectId, threadId }) => ({
      row: liveNode(row),
      projectId,
      threadId,
    }))
    prBackfillRowsByKey = new Map(
      liveBackfillRows.map(({ row, projectId, threadId }) => [`${projectId}\0${threadId}`, row]),
    )
    if (liveBackfillRows.length > 0 && typeof IntersectionObserver !== 'undefined') {
      const rowThreads = new Map<Element, { projectId: string; threadId: string }>(
        liveBackfillRows.map(({ row, projectId, threadId }) => [row, { projectId, threadId }]),
      )
      const observer = new IntersectionObserver((entries) => {
        if (prBackfillObserver !== observer) return
        const pending = new Map<string, Array<{ threadId: string; row: Element }>>()
        for (const entry of entries) {
          if (!entry.isIntersecting) continue
          observer.unobserve(entry.target)
          const thread = rowThreads.get(entry.target)
          if (!thread) continue
          const requested = prBackfillRequested.get(thread.projectId) ?? new Set<string>()
          prBackfillRequested.set(thread.projectId, requested)
          if (requested.has(thread.threadId)) continue
          requested.add(thread.threadId)
          const rows = pending.get(thread.projectId) ?? []
          rows.push({ threadId: thread.threadId, row: entry.target })
          pending.set(thread.projectId, rows)
        }
        for (const [projectId, rows] of pending) {
          const requested = prBackfillRequested.get(projectId)
          for (let i = 0; i < rows.length; i += 10) {
            const batch = rows.slice(i, i + 10)
            const threadIds = batch.map(({ threadId }) => threadId)
            void api.threads
              .backfillPrRefs(projectId, threadIds)
              .then(() => {
                for (const threadId of threadIds) {
                  prBackfillRetryAttempts.delete(`${projectId}\0${threadId}`)
                }
              })
              .catch((err: unknown) => {
                let attempt = 1
                for (const threadId of threadIds) {
                  const key = `${projectId}\0${threadId}`
                  const nextAttempt = (prBackfillRetryAttempts.get(key) ?? 0) + 1
                  prBackfillRetryAttempts.set(key, nextAttempt)
                  attempt = Math.max(attempt, nextAttempt)
                }
                const delay = Math.min(1_000 * 2 ** (attempt - 1), 30_000)
                const timer = setTimeout(() => {
                  prBackfillRetryTimers.delete(timer)
                  for (const { threadId } of batch) requested?.delete(threadId)
                  const currentObserver = prBackfillObserver
                  if (!currentObserver) return
                  for (const { threadId } of batch) {
                    const row = prBackfillRowsByKey.get(`${projectId}\0${threadId}`)
                    if (row?.isConnected) currentObserver.observe(row)
                  }
                }, delay)
                prBackfillRetryTimers.add(timer)
                console.warn('[threads] visible PR-ref backfill failed:', err)
              })
          }
        }
      })
      prBackfillObserver = observer
      for (const { row } of liveBackfillRows) observer.observe(row)
    }
    threadChangeRendered = threadChangeSeen
    const pruneBefore = Date.now() - 2 * THREAD_CHANGE_TTL_MS
    for (const [key, entry] of threadChangeCache) {
      if (entry.at < pruneBefore && !threadChangeSeenKeys.has(key)) threadChangeCache.delete(key)
    }
    refreshThreadChanges(threadChangeWanted)
  }

  const unsubWorkingTree = api.git.onWorkingTreeChanged(() => {
    if (threadChangeTimer !== null) clearTimeout(threadChangeTimer)
    threadChangeTimer = setTimeout(() => {
      threadChangeTimer = null
      const { activeProjectId, activeThreadId, projects } = store.getState()
      if (!activeProjectId || !activeThreadId) return
      if (projects.find((p) => p.id === activeProjectId)?.sshHost) return
      refreshThreadChanges([{ projectId: activeProjectId, threadId: activeThreadId }], {
        fresh: true,
      })
    }, 1_500)
  })

  window.addEventListener('focus', recheckStaleThreadChanges)
  document.addEventListener('visibilitychange', recheckStaleThreadChanges)
  const refreshPlacements = (): void => {
    void refreshThreadPlacements(api)
  }
  refreshPlacements()
  window.addEventListener('focus', refreshPlacements)

  const unsubs = [
    // A move main ran on its own (at launch, the sweep) shows as it starts and ends.
    api.copseMachines.onThreadsChanged(refreshPlacements),
    api.threads.onAutoArchived((event) => {
      archivedThreads.invalidate()
      invalidateProjectThreadLoads(api, event.projectId)
      if (event.projectId === store.getState().activeProjectId) {
        const thread = store.getState().threads.find((item) => item.id === event.threadId)
        archiveThread(store, event.threadId, {
          status: 'archived',
          archivedAt: event.archivedAt,
          worktree: thread?.worktree,
        })
      } else {
        archiveCachedSidebarThread(event.projectId, event.threadId, event.archivedAt)
        render()
      }
      showThreadArchiveToast(store, api, event.projectId, event.threadId, event.title)
    }),
    // A trigger means main wrote this project's threads: it created a run and,
    // when the project is not focused, drives that turn itself. A resident
    // snapshot read before then lacks the run, so the next switch must reload.
    api.automations.onTriggered((event) => {
      invalidateProjectThreadLoads(api, event.projectId)
    }),
    store.on('thread_archive_requested', (projectId, threadId) => {
      void archiveProjectThread(projectId, threadId)
    }),
    unsubWorkingTree,
    onThreadPlacementsChange(render),
    // A bring-back copies the machine's turns into the history on disk.
    onThreadReturned(({ projectId, threadId }) => {
      reloadThreadFromDisk(store, api, projectId, threadId)
    }),
    store.on('projects_changed', render),
    store.select(
      (s) => s.sidebarProjectFilterId,
      () => {
        renderFromTop()
      },
    ),
    store.select(
      (s) => s.sidebarThreadSort,
      (sort) => {
        if (sort === 'action') void refreshActions()
      },
    ),
    // Streaming and hydration must not restart the disk scan. Resident human
    // requests are matched in render(), so new prompts still appear immediately.
    store.on('threads_changed', () => {
      archivedThreads.invalidate()
      render()
    }),
    store.select((state) => state.attachmentDraftThreadIds, render),
    store.on('thread_draft_changed', (id) => {
      // A draft update fires on each keystroke. Only redraw on a badge transition.
      const row = [...list.querySelectorAll<HTMLElement>('.chat-row')].find(
        (item) =>
          item.dataset['threadId'] === id &&
          item.dataset['owner'] === store.getState().activeProjectId,
      )
      const thread = store.getState().threads.find((t) => t.id === id)
      if (
        row &&
        thread &&
        Boolean(row.querySelector('.chat-draft')) !==
          (sidebarHasDraft(thread) || store.getState().attachmentDraftThreadIds.includes(id))
      )
        render()
    }),
    store.on('sidebar_threads_loaded', render),
    store.on('automation_schedules_loaded', render),
    // Status flips on its own event (not threads_changed) so the sidebar can
    // show/hide the running-dots mark without a full thread list rewrite.
    store.on('thread_status_changed', () => {
      render()
    }),
    selectActiveWorkspace(store, () => {
      prWorkspaceGeneration += 1
      // Preload can reject a superseded read before this renderer commits the
      // new workspace. Keep failures memoized within a workspace, then retry
      // them at its successor even when the rejection preceded this event.
      for (const [key, cached] of prLifecycleCache) {
        if (cached.failed) {
          prLifecycleCache.set(key, {
            ...cached,
            fetchedAt: Date.now() - PR_STATUS_CACHE_TTL_MS - 1,
          })
        }
      }
      // Only a switch to another workspace invalidates the filter; adding or
      // removing some other project leaves the open one's search intact.
      if (store.getState().activeProjectId !== filteredProjectId) closeThreadFilter()
      else if (threadFilter) contentFilter.search(threadFilter)
      // PR state is keyed by owner/repo/number, not the active workspace.
      // Keep fresh results and in-flight reads across switches: clearing them
      // drops resolved icons and repeats every visible PR's details/checks.
      // The normal TTL still revalidates them; teardown ignores late results.
      render()
    }),
    store.on('attention_changed', render),
    store.on('attention_changed', syncActivityButton),
    // Switches emit `projects_changed` twice; neither changes which stores are
    // orphaned. Re-scan only when a project is added, removed, or recovered.
    store.on('projects_changed', refreshOrphansIfProjectSetChanged),
  ]

  render()
  refreshOrphans()
  void refreshActions()
  const actionRefreshTimer = setInterval(() => {
    if (!root.isConnected) {
      clearInterval(actionRefreshTimer)
      return
    }
    void refreshActions()
  }, 15_000)
  // Browser handles are numeric; Node timers should not keep mounted-view tests alive.
  const nodeActionTimer: unknown = actionRefreshTimer
  if (
    typeof nodeActionTimer === 'object' &&
    nodeActionTimer !== null &&
    'unref' in nodeActionTimer
  ) {
    const { unref } = nodeActionTimer
    if (typeof unref === 'function') Reflect.apply(unref, nodeActionTimer, [])
  }
  const unsubActionRefresh = store.on('thread_status_changed', () => {
    void refreshActions()
  })
  return () => {
    actionDisposed = true
    clearInterval(actionRefreshTimer)
    unsubActionRefresh()
    archivedThreads.hide()
    contentFilter.cancel()
    for (const timer of prBackfillRetryTimers) clearTimeout(timer)
    prBackfillRetryTimers.clear()
    prBackfillObserver?.disconnect()
    prBackfillObserver = null
    prBackfillRowsByKey.clear()
    prStatusGeneration += 1
    threadChangeGeneration += 1
    if (threadChangeTimer !== null) clearTimeout(threadChangeTimer)
    threadChangeTimer = null
    window.removeEventListener('focus', recheckStaleThreadChanges)
    document.removeEventListener('visibilitychange', recheckStaleThreadChanges)
    window.removeEventListener('focus', refreshPlacements)
    threadChangeCache.clear()
    threadChangeInFlight.clear()
    orphanScanGeneration += 1
    dismissContextMenu()
    renaming = null
    renamingGroup = null
    activeDrag = null
    unsubs.forEach((u) => {
      u()
    })
  }
}
