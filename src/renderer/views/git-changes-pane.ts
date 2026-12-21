import { el, clear } from '../dom/helpers.ts'
import { refreshIcon } from '../dom/icons.ts'
import { setInlineStatus } from '../dom/inline-status.ts'
import { paneLoadingRow } from '../dom/pane-loading.ts'
import { paneMaximizeButton } from './pane-maximize-button.ts'
import { panePopoutButton } from './pane-popout-button.ts'
import { registerPopoutSeedHandlers } from '../popout/pane-popout-seed.ts'
import { at } from '@shared/array-utils.ts'
import { sameItems, type AppStore } from '@shared/store/store.ts'
import type { ApiClient } from '../../preload/api.d.ts'
import type {
  GitChange,
  GitChangeStatus,
  GitCommittedChanges,
  GitFileDiff,
  GitLineSelection,
  GitStageResult,
  GitStatusResult,
  SessionBackup,
} from '@shared/types/git.ts'
import { errorMessage } from '@shared/errors.ts'
import { showToast, showErrorToast } from './toast.ts'
import { showConfirmDialog } from './confirm-dialog.ts'
import { uiActions } from '../ui/actions.ts'
import { startReview } from '../controller/review-actions.ts'
import { REVIEW_PLUGIN_ID } from '@copse/agent/plugins/review-plugin.ts'
import type { ActiveDiff, StagedDiffEntry } from '@shared/types/state.ts'
import {
  pruneStagedDiffCache,
  resolveStagedDiffView,
  shouldJumpToProposed,
} from '@shared/diff/staged-diff-ui.ts'
import {
  createGitChangesDiffEditor,
  disposeDiffModels,
  observeDiffHostLayout,
  setGitFileDiffModel,
  type GitDiffEditor,
  type GitDiffMonaco,
} from '../monaco/git-diff-viewer.ts'
import { registerMonacoSelectionToChatShortcut } from '../monaco/selection-to-chat.ts'
import {
  attachDiffLineComments,
  lineCommentBatchLabel,
  LineCommentDrafts,
  sendLineCommentBatch,
  settleLineCommentBatch,
  type PendingLineCommentBatch,
} from '../monaco/diff-line-comments.ts'
import { getPromptAttachmentHandlers } from '../attachments/prompt-attachments.ts'
import { getThreadById } from '@shared/store/thread-helpers.ts'
import { scaledEditorFontSize } from '@shared/ui-scale.ts'
import { isImageDiff, renderImageDiff } from './git-image-diff.ts'
import { materialFolderIconUrl } from '../icons/material-file-icons.ts'
import { imageMimeType, isRasterImagePath } from '@shared/fs/image-path.ts'
import { selectRightPanelMode, rightPanelShows } from '../controller/panels.ts'
import { selectActiveWorkspace } from '../controller/active-workspace.ts'
import { afterPendingThreadPersistence } from '../controller/persistence.ts'

function bytesToBase64(bytes: Uint8Array): string {
  const chunks: string[] = []
  const chunkSize = 0x8000
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + chunkSize)))
  }
  return btoa(chunks.join(''))
}

function proposedImageDataUrl(path: string, content: string): string | null {
  if (!content) return null
  const mime = imageMimeType(path)
  if (!mime) return null

  const dataUrlPrefix = `data:${mime};base64,`
  if (content.startsWith(dataUrlPrefix)) return content

  if (isRasterImagePath(path)) {
    const bytes = new Uint8Array(content.length)
    for (let i = 0; i < content.length; i++) {
      const codeUnit = content.charCodeAt(i)
      if (codeUnit > 0xff) return null
      bytes[i] = codeUnit
    }
    return `${dataUrlPrefix}${bytesToBase64(bytes)}`
  }

  return `${dataUrlPrefix}${bytesToBase64(new TextEncoder().encode(content))}`
}

function proposedImageDiff(view: ActiveDiff): GitFileDiff | null {
  if (!imageMimeType(view.path)) return null
  return {
    path: view.path,
    before: '',
    after: '',
    language: view.language,
    beforeImage: proposedImageDataUrl(view.path, view.before),
    afterImage: proposedImageDataUrl(view.path, view.after),
  }
}

const STATUS_LABEL: Record<GitChangeStatus, string> = {
  modified: 'M',
  added: 'A',
  deleted: 'D',
  renamed: 'R',
  untracked: '?',
}

type ChangeSelection =
  | { kind: 'proposed'; path: string }
  | { kind: 'git'; path: string; staged: boolean }
  | { kind: 'committed'; path: string }

interface GitChangesSnapshot {
  status: GitStatusResult | null
  committed: GitCommittedChanges | null
  sessionBackup: SessionBackup | null
  selection: ChangeSelection | null
}

/** Validates a pop-out seed before it drives selection. The previous assertion
 * trusted the shape outright, so a malformed seed reached selectGitChange with
 * `staged` undefined. */
function isChangeSelection(seed: unknown): seed is ChangeSelection {
  if (!seed || typeof seed !== 'object') return false
  if (!('kind' in seed) || !('path' in seed) || typeof seed.path !== 'string') return false
  if (seed.kind === 'proposed' || seed.kind === 'committed') return true
  return seed.kind === 'git' && 'staged' in seed && typeof seed.staged === 'boolean'
}

function changesModeActive(store: AppStore): boolean {
  return rightPanelShows(store.getState(), 'changes')
}

function getFirstGitChange(status: GitStatusResult): { path: string; staged: boolean } | null {
  const staged = status.staged[0]
  if (staged) return { path: staged.path, staged: true }
  const unstaged = status.unstaged[0]
  if (unstaged) return { path: unstaged.path, staged: false }
  return null
}

/** Whether a staged or unstaged path in `prev` is missing from `next`. */
function workingTreePathLeft(prev: GitStatusResult, next: GitStatusResult): boolean {
  const remaining = new Set([...next.staged, ...next.unstaged].map((change) => change.path))
  return [...prev.staged, ...prev.unstaged].some((change) => !remaining.has(change.path))
}

function defaultProposedPath(
  queue: { path: string }[],
  activeDiff: ActiveDiff | null,
): string | null {
  const [first] = queue
  if (!first) return null
  if (activeDiff && queue.some((e) => e.path === activeDiff.path)) return activeDiff.path
  return first.path
}

function settleRead<T>(
  read: Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> {
  return read.then(
    (value) => ({ ok: true, value }),
    (error: unknown) => ({ ok: false, error }),
  )
}

export function mountGitChangesPane(
  listRoot: HTMLElement,
  viewerRoot: HTMLElement,
  store: AppStore,
  api: ApiClient,
  monaco: GitDiffMonaco | null,
  browseReview?: HTMLButtonElement,
): () => void {
  const listHeader = el('div', { class: 'pane-header git-changes-header' })
  const headerTitle = el('span', { class: 'pane-header-title' }, 'Changes')
  // A pop-out keeps its own `activeThreadId` seeded once at open time
  // (`applyPopoutSeed`) and is never re-seeded when the parent window switches
  // threads, so it can go on showing a different thread's committed changes
  // indefinitely with nothing distinguishing it from the thread currently in
  // view. Label the pop-out with the thread it's actually showing so stale
  // content is never mistaken for the active one.
  const isPopoutWindow = document.documentElement.hasAttribute('data-popout-mode')
  const headerOwner = el('span', { class: 'pane-header-owner git-changes-header-owner' })
  headerOwner.hidden = true
  const bulkActions = el('div', { class: 'git-changes-bulk-actions' })
  const acceptAllBtn = el('button', { type: 'button', class: 'git-changes-bulk-btn' }, 'Accept all')
  const rejectAllBtn = el('button', { type: 'button', class: 'git-changes-bulk-btn' }, 'Reject all')
  bulkActions.append(acceptAllBtn, rejectAllBtn)
  bulkActions.hidden = true
  const refreshBtn = el(
    'button',
    {
      type: 'button',
      class: 'git-changes-refresh-btn',
      'aria-label': 'Refresh changes',
      'data-tooltip': 'Refresh changes',
    },
    refreshIcon('ui-icon ui-icon-sm'),
  )
  // "Review": Copse Reviewer over the thread's changes, in the surface where
  // the human is already looking at them (docs/plans/copse-reviewer.md, P9).
  // A level-3 contribution of the `copse.review` plugin: hidden until the
  // plugin is enabled (read via `plugins:list`, re-read on `settings_changed`
  // like the plugin-gated pane controls), and disabled while the thread runs.
  const reviewBtn = el(
    'button',
    {
      type: 'button',
      class: 'git-changes-review-btn',
      'data-tooltip': 'Review these changes with Copse Reviewer',
    },
    'Review',
  )
  reviewBtn.hidden = true
  listHeader.append(
    headerTitle,
    headerOwner,
    bulkActions,
    reviewBtn,
    panePopoutButton(store, api, 'changes', 'changes'),
    paneMaximizeButton(store, 'changes'),
    refreshBtn,
  )
  let ownerTitle: {
    projectId: string
    threadId: string
    sourceTitle: string
    title: string
  } | null = null
  let ownerTitleToken = 0
  function syncOwnerLabel(): void {
    if (!isPopoutWindow) return
    const { threads, activeThreadId, activeProjectId } = store.getState()
    const thread = threads.find((candidate) => candidate.id === activeThreadId)
    if (!thread) {
      headerOwner.hidden = true
      return
    }
    const branch = thread.worktree?.branch ?? thread.gitBranch
    const title =
      ownerTitle?.projectId === activeProjectId &&
      ownerTitle.threadId === thread.id &&
      ownerTitle.sourceTitle === thread.title
        ? ownerTitle.title
        : thread.title
    const label = branch ? `${title || 'Untitled thread'} · ${branch}` : title || 'Untitled thread'
    headerOwner.textContent = label
    headerOwner.title = label
    headerOwner.hidden = false
  }
  // Other windows persist their own thread metadata. Refresh only the title on
  // return to this pop-out, preserving its independent checkout and selection.
  async function refreshOwnerTitle(): Promise<void> {
    if (!isPopoutWindow) return
    const { activeProjectId, activeThreadId, threads } = store.getState()
    const thread = threads.find((candidate) => candidate.id === activeThreadId)
    if (!activeProjectId || !thread) return
    const mine = ++ownerTitleToken
    const sourceTitle = thread.title
    try {
      const saved = (await api.threads.loadProject(activeProjectId)).find(
        (candidate) => candidate.id === thread.id,
      )
      const state = store.getState()
      if (
        mine !== ownerTitleToken ||
        !saved ||
        state.activeProjectId !== activeProjectId ||
        state.activeThreadId !== thread.id ||
        state.threads.find((candidate) => candidate.id === thread.id)?.title !== sourceTitle
      )
        return
      ownerTitle = {
        projectId: activeProjectId,
        threadId: thread.id,
        sourceTitle,
        title: saved.title,
      }
      syncOwnerLabel()
    } catch (error) {
      console.warn('[changes] could not refresh pop-out owner title', error)
    }
  }
  const onOwnerFocus = (): void => {
    void refreshOwnerTitle()
  }
  if (isPopoutWindow) window.addEventListener('focus', onOwnerFocus)
  function syncReviewButton(): void {
    const thread = store.getState().threads.find((t) => t.id === store.getState().activeThreadId)
    reviewBtn.disabled = thread === undefined || thread.status === 'running'
  }
  function syncReviewGate(): void {
    void api.plugins
      .list()
      .then((res) => {
        reviewBtn.hidden = !res.plugins.some((p) => p.id === REVIEW_PLUGIN_ID && p.enabled)
      })
      .catch(() => {
        reviewBtn.hidden = true
      })
  }
  reviewBtn.addEventListener('click', () => {
    const threadId = store.getState().activeThreadId
    if (!threadId) return
    startReview(store, api, threadId)
    syncReviewButton()
  })
  syncReviewGate()
  syncReviewButton()
  syncOwnerLabel()

  // "Restore pre-session changes": surfaces the session's refs/copse/backups/*
  // snapshot so a user can one-click revert the paths Copse auto-applied over
  // their uncommitted work back to their pre-session content (#699).
  const restoreBanner = el('div', { class: 'git-changes-restore' })
  const restoreLabel = el('span', { class: 'git-changes-restore-label' })
  const restoreBtn = el(
    'button',
    { type: 'button', class: 'git-changes-restore-btn' },
    'Restore pre-session changes',
  )
  restoreBanner.append(restoreLabel, restoreBtn)
  restoreBanner.hidden = true

  const listBody = el('div', { class: 'git-changes-list' })
  listRoot.append(listHeader, restoreBanner, listBody)

  const conflictBanner = el('div', { class: 'diff-conflict-banner' })
  conflictBanner.hidden = true
  const diffWrap = el('div', { class: 'git-diff-editor-wrap' })
  // Kit classes carry the look (Accept = primary, Reject = secondary, per the
  // approval rules in docs/ui-taste.md); the diff-* classes stay as hooks.
  const acceptBtn = el(
    'button',
    { type: 'button', class: 'ui-btn ui-btn-primary diff-accept-btn' },
    'Accept',
  )
  const rejectBtn = el(
    'button',
    { type: 'button', class: 'ui-btn ui-btn-secondary diff-reject-btn' },
    'Reject',
  )
  acceptBtn.hidden = true
  rejectBtn.hidden = true
  // A bar below the editor, not an overlay: floating buttons sat on top of the
  // last visible lines (and the editor's right-edge chrome) in narrow panes (#1702).
  const approvalBar = uiActions(rejectBtn, acceptBtn, { className: 'diff-approval-bar' })
  approvalBar.hidden = true
  // Line comments the user has left on this thread's diffs, waiting to go to the
  // agent as one message. Only the main window has a composer to send them from.
  const lineComments = new LineCommentDrafts()
  const commentsCount = el('span', {
    class: 'diff-line-comments-count',
    role: 'status',
  })
  const discardCommentsBtn = el(
    'button',
    {
      type: 'button',
      class: 'ui-btn ui-btn-ghost ui-btn-compact diff-line-comments-discard',
    },
    'Discard',
  )
  const sendCommentsBtn = el(
    'button',
    {
      type: 'button',
      class: 'ui-btn ui-btn-primary ui-btn-compact diff-line-comments-send',
    },
    'Send to agent',
  )
  const commentsBar = el(
    'div',
    { class: 'diff-line-comments-bar' },
    commentsCount,
    uiActions(discardCommentsBtn, sendCommentsBtn),
  )
  commentsBar.hidden = true
  const imageWrap = el('div', { class: 'git-image-diff-wrap' })
  // File listing shown when the selected change is an untracked directory
  // (`git status` collapses those to one record, so there is no diff to show).
  const dirWrap = el('div', { class: 'git-dir-view' })
  dirWrap.hidden = true
  const emptyState = el('div', { class: 'panel-empty' }, 'Select a changed file')
  // Staging: move the selected row, or only the changes a line selection in the
  // diff touches, between Unstaged and Staged. Only the index changes.
  const stageStatus = el('span', { class: 'git-stage-status', role: 'status' })
  const stageLinesBtn = el(
    'button',
    { type: 'button', class: 'ui-btn ui-btn-secondary ui-btn-compact git-stage-lines-btn' },
    'Stage selection',
  )
  const stageFileBtn = el(
    'button',
    { type: 'button', class: 'ui-btn ui-btn-secondary ui-btn-compact git-stage-file-btn' },
    'Stage file',
  )
  const stageBar = uiActions(stageStatus, stageLinesBtn, stageFileBtn, {
    className: 'git-stage-bar',
  })
  stageBar.hidden = true
  viewerRoot.append(
    conflictBanner,
    diffWrap,
    imageWrap,
    dirWrap,
    emptyState,
    commentsBar,
    approvalBar,
    stageBar,
  )
  let stageBusy = false
  /** The path the stage status line speaks about; cleared when another file is picked. */
  let stageStatusPath: string | null = null
  /** The diff side the user last clicked into, which numbers a line selection. */
  let lastFocusedSide: GitLineSelection['side'] = 'new'

  let diffEditor: GitDiffEditor | null = null
  let detachLineComments: (() => void) | null = null
  let pendingSelect: ChangeSelection | null = null
  let selectRequestId = 0
  let diffLoadQueue: Promise<void> = Promise.resolve()
  let status: GitStatusResult | null = null
  let committed: GitCommittedChanges | null = null
  let gitAvailable = false
  let gitReadFailed = false
  // False until the first refresh for the current owner has settled (and reset
  // whenever a workspace/thread switch invalidates what we know). The empty
  // states below — "Not a git repository", "No changes" — are answers about the
  // repo, and rendering them before the probe returns states them about a repo
  // we have not looked at yet. They look identical to the real thing, so that
  // guess is what the user believes; on a cold start it is also the first thing
  // they see, because this pane mounts behind the Monaco bundle.
  let loaded = false
  let committedPending = false
  let hasSettledGitRead = false
  let renderedListKey: string | null = null
  let sessionBackup: SessionBackup | null = null
  let restoreInFlight = false
  let selection: ChangeSelection | null = null
  let refreshTimer: ReturnType<typeof setTimeout> | null = null
  let refreshRequestId = 0
  let gitFailureLogged = false
  const proposedDiffCachesByOwner = new Map<string, Map<string, ActiveDiff>>()
  let pendingNavigate: string | null = null
  // Path of a freshly proposed diff the pane should jump to on the next sync,
  // even if an earlier (still-valid) selection would otherwise be preserved.
  let pendingProposedNavigate: string | null = null

  /**
   * A failed git IPC read leaves the pane with nothing trustworthy to render,
   * but the failure itself is not user-actionable: it is usually a thread whose
   * worktree is mid-validation or not persisted yet (#1880). Log once per burst
   * and render the same empty state instead of stacking inspector warnings.
   */
  function markGitUnavailable(scope: string, error: unknown): void {
    if (gitFailureLogged) return
    gitFailureLogged = true
    console.warn(`[git-changes-pane] ${scope} failed:`, error)
  }
  // A pop-out is seeded with the parent window's selection before its own diff
  // queue has hydrated, so an early `refresh()` would see an empty queue, judge
  // the selection dead, and fall through to an unrelated git file (#1704). Hold
  // the seeded path across that window. One-shot: dropped as soon as this pane
  // has a queue to judge against, whether or not the path survived in it.
  let seededProposedPath: string | null = null
  const snapshotsByOwner = new Map<string, GitChangesSnapshot>()
  // The last key built, with what it was built from: most updates leave the
  // checkout unchanged and reuse it instead of serialising again.
  let lastOwnerParts: readonly unknown[] = []
  let lastOwnerKey = ''

  let displayedOwnerKey = activeOwnerKey()
  let ownerNeedsRefresh = false

  function activeOwner(): { projectId: string; threadId: string } | null {
    const { activeProjectId, activeThreadId } = store.getState()
    return activeProjectId && activeThreadId
      ? { projectId: activeProjectId, threadId: activeThreadId }
      : null
  }

  function activeOwnerKey(): string | null {
    const owner = activeOwner()
    return owner ? checkoutOwnerKey(owner.projectId, owner.threadId) : null
  }

  function checkoutOwnerKey(projectId: string, threadId: string): string {
    const { activeProjectId, workspaceRoot, threads } = store.getState()
    // Other projects' pushes can arrive while their metadata is unloaded. That
    // provisional cache must not masquerade as a validated active checkout.
    const currentProject = projectId === activeProjectId
    const thread = currentProject
      ? threads.find((candidate) => candidate.id === threadId)
      : undefined
    const worktree = thread?.worktree
    const parts = [
      projectId,
      threadId,
      currentProject ? workspaceRoot : null,
      thread?.gitBranch,
      worktree?.path,
      worktree?.branch,
      worktree?.baseCommit,
      worktree?.createdAt,
      worktree?.retiredAt,
    ]
    if (sameItems(parts, lastOwnerParts)) return lastOwnerKey
    lastOwnerParts = parts
    lastOwnerKey = JSON.stringify(parts)
    return lastOwnerKey
  }

  /** Keep known rows per checkout, never carry another thread's rows or viewer. */
  function adoptActiveOwner(): boolean {
    const nextKey = activeOwnerKey()
    if (nextKey === displayedOwnerKey) return false
    if (displayedOwnerKey && hasSettledGitRead && gitAvailable) {
      snapshotsByOwner.delete(displayedOwnerKey)
      snapshotsByOwner.set(displayedOwnerKey, {
        status,
        committed,
        sessionBackup,
        // Proposed changes already have their own owner-scoped content cache.
        selection: selection?.kind === 'proposed' ? null : selection,
      })
      if (snapshotsByOwner.size > 20) {
        const oldest = snapshotsByOwner.keys().next().value
        if (oldest !== undefined) snapshotsByOwner.delete(oldest)
      }
    }
    displayedOwnerKey = nextKey
    ownerNeedsRefresh = true
    refreshRequestId++
    selectRequestId++
    const known = nextKey ? snapshotsByOwner.get(nextKey) : undefined
    loaded = known !== undefined
    hasSettledGitRead = loaded
    committedPending = false
    gitAvailable = loaded
    gitReadFailed = false
    status = known?.status ?? null
    committed = known?.committed ?? null
    sessionBackup = known?.sessionBackup ?? null
    selection = known?.selection ?? null
    pendingNavigate = null
    pendingProposedNavigate = null
    seededProposedPath = null
    conflictBanner.hidden = true
    renderRestoreBanner()
    clearViewer()
    renderList()
    syncOwnerLabel()
    if (loaded && changesModeActive(store)) void syncSelection()
    return true
  }

  function proposedDiffCacheFor(projectId: string, threadId: string): Map<string, ActiveDiff> {
    const key = checkoutOwnerKey(projectId, threadId)
    let cache = proposedDiffCachesByOwner.get(key)
    if (!cache) {
      cache = new Map()
      proposedDiffCachesByOwner.set(key, cache)
    }
    return cache
  }

  acceptAllBtn.addEventListener('click', () => {
    const owner = activeOwner()
    if (owner) void api.diff.approveAll(owner.projectId, owner.threadId)
  })
  rejectAllBtn.addEventListener('click', () => {
    const owner = activeOwner()
    if (owner) void api.diff.rejectAll(owner.projectId, owner.threadId)
  })

  api.diff.onShowDiff((projectId, threadId, path, before, after, language) => {
    proposedDiffCacheFor(projectId, threadId).set(path, { path, before, after, language })
    const owner = activeOwner()
    if (!owner || owner.projectId !== projectId || owner.threadId !== threadId) return
    // A just-proposed change is the file the agent is now waiting on; jump to it
    // even when a stale-but-valid selection would otherwise stick (#484).
    pendingProposedNavigate = path
    if (changesModeActive(store)) void syncFromStore()
  })

  function ensureDiffEditor(): GitDiffEditor {
    const monacoApi = requireMonaco()
    if (!diffEditor) {
      diffEditor = createGitChangesDiffEditor(
        diffWrap,
        monacoApi,
        scaledEditorFontSize(store.getState().fontSize, store.getState().uiScale),
      )
      diffEditor.getOriginalEditor().onDidFocusEditorText(() => {
        lastFocusedSide = 'old'
      })
      diffEditor.getModifiedEditor().onDidFocusEditorText(() => {
        lastFocusedSide = 'new'
      })
      registerMonacoSelectionToChatShortcut(diffEditor.getOriginalEditor(), monacoApi, () => {
        if (selection?.kind === 'proposed') {
          return { path: selection.path, detail: 'before' }
        }
        if (selection?.kind === 'git') {
          return { path: selection.path, detail: 'before' }
        }
        return null
      })
      registerMonacoSelectionToChatShortcut(diffEditor.getModifiedEditor(), monacoApi, () => {
        if (selection?.kind === 'proposed') {
          return { path: selection.path, detail: 'after' }
        }
        if (selection?.kind === 'git') {
          return { path: selection.path, detail: 'after' }
        }
        return null
      })
      if (!isPopoutWindow) {
        detachLineComments = attachDiffLineComments(diffEditor, lineComments, () => {
          const owner = lineCommentOwner()
          if (!owner || !selection || diffWrap.hidden) return null
          const version =
            selection.kind === 'git'
              ? selection.staged
                ? 'staged'
                : 'working'
              : selection.kind === 'committed'
                ? 'committed'
                : 'proposed'
          return { owner: owner.key, path: selection.path, version }
        })
      }
    }
    return diffEditor
  }

  function lineCommentOwner(): { key: string; threadId: string } | null {
    const owner = activeOwner()
    return owner ? { key: `${owner.projectId}/${owner.threadId}`, threadId: owner.threadId } : null
  }

  let pendingBatch: PendingLineCommentBatch | null = null

  function syncCommentsBar(): void {
    const owner = lineCommentOwner()
    const count = owner ? lineComments.list(owner.key).length : 0
    commentsBar.hidden = count === 0
    const waiting = pendingBatch !== null && pendingBatch.owner === owner?.key
    commentsCount.textContent =
      count === 0 ? '' : `${lineCommentBatchLabel(count)}${waiting ? ' · in the composer' : ''}`
  }

  async function sendLineComments(): Promise<void> {
    const owner = lineCommentOwner()
    if (!owner) return
    const send = getPromptAttachmentHandlers()?.sendText
    if (!send) {
      showToast('There is no message box to send these comments from. They are kept here.')
      return
    }
    sendCommentsBtn.disabled = true
    try {
      pendingBatch = await sendLineCommentBatch(lineComments, owner, send)
    } finally {
      sendCommentsBtn.disabled = false
      syncCommentsBar()
    }
  }

  function onMessageAdded(threadId: string, messageId: string): void {
    if (!pendingBatch) return
    const message = getThreadById(store, threadId)?.messages.find((m) => m.id === messageId)
    if (!settleLineCommentBatch(lineComments, pendingBatch, threadId, message)) return
    pendingBatch = null
    syncCommentsBar()
  }

  sendCommentsBtn.addEventListener('click', () => void sendLineComments())
  discardCommentsBtn.addEventListener('click', () => {
    const owner = lineCommentOwner()
    if (!owner) return
    if (pendingBatch?.owner === owner.key) pendingBatch = null
    lineComments.clear(owner.key)
  })

  function requireMonaco(): GitDiffMonaco {
    if (monaco === null) throw new Error('Monaco is unavailable while rendering a diff')
    return monaco
  }

  function syncBulkActions(queueLength: number): void {
    bulkActions.hidden = queueLength <= 1
  }

  function renderProposedSection(queue: { path: string }[]): void {
    if (queue.length === 0) return
    const section = el('div', { class: 'git-changes-section git-changes-section-proposed' })
    section.append(
      el('div', { class: 'git-changes-section-title' }, `Proposed (${String(queue.length)})`),
    )
    for (const entry of queue) {
      const isSelected = selection?.kind === 'proposed' && selection.path === entry.path
      const row = el(
        'button',
        {
          type: 'button',
          class: `git-change-row git-change-row-proposed${isSelected ? ' is-selected' : ''}`,
          'data-tooltip': entry.path,
        },
        el('span', { class: 'git-change-status git-change-status-proposed' }, 'P'),
        el('span', { class: 'git-change-path' }, entry.path),
      )
      row.addEventListener('click', () => void selectProposed(entry.path))
      section.append(row)
    }
    listBody.append(section)
  }

  function renderGitSection(title: string, changes: GitChange[], staged: boolean): void {
    if (changes.length === 0) return
    const section = el('div', { class: 'git-changes-section' })
    section.append(
      el('div', { class: 'git-changes-section-title' }, `${title} (${String(changes.length)})`),
    )
    for (const change of changes) {
      const isSelected =
        selection?.kind === 'git' && selection.path === change.path && selection.staged === staged
      const row = el(
        'button',
        {
          type: 'button',
          class: `git-change-row${isSelected ? ' is-selected' : ''}`,
          'data-tooltip': change.isDirectory ? `${change.path} — Untracked directory` : change.path,
        },
        el(
          'span',
          { class: `git-change-status git-change-status-${change.status}` },
          STATUS_LABEL[change.status],
        ),
      )
      if (change.isDirectory) {
        row.append(
          el('img', {
            class: 'git-change-dir-icon',
            src: materialFolderIconUrl(change.path, false),
            alt: '',
            width: '16',
            height: '16',
            decoding: 'async',
          }),
        )
      }
      row.append(el('span', { class: 'git-change-path' }, change.path))
      row.addEventListener('click', () => void selectGitChange(change.path, staged))
      section.append(row)
    }
    listBody.append(section)
  }

  /**
   * Commits that no pull request carries yet. Without this section the pane goes
   * blank the moment an agent commits — the work has left `git status` and has
   * nowhere else to show until a PR exists.
   */
  function renderCommittedSection(view: GitCommittedChanges): void {
    if (view.changes.length === 0) return
    const section = el('div', { class: 'git-changes-section git-changes-section-committed' })
    section.append(
      el(
        'div',
        {
          class: 'git-changes-section-title',
          'data-tooltip': `Committed here but not in a pull request yet (compared against ${view.baseLabel})`,
        },
        `Committed (${String(view.changes.length)})`,
      ),
    )
    for (const change of view.changes) {
      const isSelected = selection?.kind === 'committed' && selection.path === change.path
      const row = el(
        'button',
        {
          type: 'button',
          class: `git-change-row git-change-row-committed${isSelected ? ' is-selected' : ''}`,
          'data-tooltip': change.path,
        },
        el(
          'span',
          { class: `git-change-status git-change-status-${change.status}` },
          STATUS_LABEL[change.status],
        ),
        el('span', { class: 'git-change-path' }, change.path),
      )
      row.addEventListener('click', () => void selectCommittedChange(change.path))
      section.append(row)
    }
    listBody.append(section)
  }

  function unavailableMessage(): string {
    return gitReadFailed ? 'Couldn’t read Git changes' : 'Not a git repository'
  }

  function hasFiles(): boolean {
    return (
      store.getState().stagedDiffs.length > 0 ||
      (status?.staged.length ?? 0) > 0 ||
      (status?.unstaged.length ?? 0) > 0 ||
      (committed?.changes.length ?? 0) > 0
    )
  }

  function renderList(): void {
    const queue = store.getState().stagedDiffs
    syncBulkActions(queue.length)
    syncStageBar()
    // Compare the list's inputs by value: IPC returns fresh objects even when
    // nothing changed. Keep row identity, focus and the empty state intact.
    const key = JSON.stringify([
      displayedOwnerKey,
      loaded,
      gitAvailable,
      gitReadFailed,
      committedPending,
      status,
      committed,
      queue.map((entry) => entry.path),
      selection,
    ])
    if (key === renderedListKey) return
    renderedListKey = key
    clear(listBody)

    renderProposedSection(queue)

    if (!loaded) {
      // Proposed diffs come from the store and are already accurate; only the
      // git-derived part of the list is unknown this early.
      if (queue.length === 0) listBody.append(paneLoadingRow('Loading changes…'))
      return
    }

    if (!gitAvailable) {
      if (queue.length === 0) {
        listBody.append(el('div', { class: 'git-changes-empty' }, unavailableMessage()))
      }
      return
    }

    if (!hasFiles()) {
      if (committedPending) listBody.append(paneLoadingRow('Checking committed changes…'))
      else listBody.append(el('div', { class: 'git-changes-empty' }, 'No changes'))
      return
    }

    if (status) {
      renderGitSection('Staged', status.staged, true)
      renderGitSection('Unstaged', status.unstaged, false)
    }
    // Last: committed work is settled relative to the working tree above it, and
    // keeping it below preserves which row the pane auto-selects.
    if (committed) renderCommittedSection(committed)
    if (committedPending) listBody.append(paneLoadingRow('Checking committed changes…'))
  }

  /** The row the stage bar acts on: the selected Staged or Unstaged file. */
  function stageRow(): { path: string; staged: boolean; change: GitChange | undefined } | null {
    if (selection?.kind !== 'git') return null
    const { path, staged } = selection
    const rows = staged ? status?.staged : status?.unstaged
    return { path, staged, change: rows?.find((row) => row.path === path) }
  }

  function syncStageBar(): void {
    const row = stageRow()
    stageBar.hidden = row === null
    if (!row) return
    if (stageStatusPath !== row.path) {
      stageStatusPath = null
      stageStatus.textContent = ''
      stageStatus.removeAttribute('data-ok')
    }
    // A file inside a collapsed untracked directory has no row of its own.
    const isRow = row.change !== undefined
    stageFileBtn.textContent = row.staged ? 'Unstage file' : 'Stage file'
    stageFileBtn.disabled = stageBusy || !isRow
    stageLinesBtn.textContent = row.staged ? 'Unstage selection' : 'Stage selection'
    // Untracked files have no index version to patch, so they are staged whole.
    const lineStageable =
      isRow && row.change?.status !== 'untracked' && !row.change?.isDirectory && !diffWrap.hidden
    stageLinesBtn.disabled = stageBusy || !lineStageable
    stageLinesBtn.setAttribute(
      'data-tooltip',
      lineStageable
        ? `${row.staged ? 'Unstage' : 'Stage'} the changes the selected lines touch`
        : 'Untracked and binary files are staged whole',
    )
  }

  function showStageStatus(path: string, text: string, ok: boolean | null): void {
    stageStatusPath = path
    stageStatus.textContent = text
    if (ok === null) stageStatus.removeAttribute('data-ok')
    else stageStatus.setAttribute('data-ok', String(ok))
  }

  /** The lines selected in the diff, numbered on the side the user clicked into. */
  function diffLineSelection(): GitLineSelection | null {
    if (!diffEditor || diffWrap.hidden) return null
    const editor =
      lastFocusedSide === 'old' ? diffEditor.getOriginalEditor() : diffEditor.getModifiedEditor()
    const range = editor.getSelection()
    if (!range) return null
    let endLine = range.endLineNumber
    // A drag that stops at the start of the next line selects nothing on it.
    if (endLine > range.startLineNumber && range.endColumn === 1) endLine--
    return { side: lastFocusedSide, startLine: range.startLineNumber, endLine }
  }

  async function stageSelected(scope: 'file' | 'lines'): Promise<void> {
    const row = stageRow()
    const owner = activeOwner()
    if (stageBusy || !row || !owner) return
    const lines = scope === 'lines' ? diffLineSelection() : null
    if (scope === 'lines' && !lines) {
      showStageStatus(row.path, 'Click or select lines in the diff first.', false)
      return
    }
    const stage = !row.staged
    stageBusy = true
    showStageStatus(row.path, stage ? 'Staging…' : 'Unstaging…', null)
    syncStageBar()
    let result: GitStageResult
    try {
      result = lines
        ? await api.git.setLinesStaged(owner.projectId, owner.threadId, row.path, stage, lines)
        : await api.git.setPathStaged(owner.projectId, owner.threadId, row.path, stage)
    } catch (error) {
      result = { ok: false, message: errorMessage(error) }
    }
    stageBusy = false
    showStageStatus(row.path, result.message, result.ok)
    syncStageBar()
    if (result.ok) await refresh()
  }

  stageFileBtn.addEventListener('click', () => void stageSelected('file'))
  stageLinesBtn.addEventListener('click', () => void stageSelected('lines'))

  function renderRestoreBanner(): void {
    const paths = sessionBackup?.paths ?? []
    if (paths.length === 0) {
      restoreBanner.hidden = true
      return
    }
    restoreBanner.hidden = false
    restoreLabel.textContent =
      paths.length === 1
        ? '1 file was changed over your uncommitted work this session.'
        : `${String(paths.length)} files were changed over your uncommitted work this session.`
    restoreBtn.disabled = restoreInFlight
  }

  async function restorePreSessionChanges(): Promise<void> {
    const backup = sessionBackup
    if (!backup || restoreInFlight) return
    const count = backup.paths.length
    const confirmed = await showConfirmDialog({
      message:
        `Restore ${count === 1 ? 'this file' : `these ${String(count)} files`} to their state ` +
        `before this session?`,
      detail:
        `Any edits Copse applied to ${count === 1 ? 'it' : 'them'} will be replaced with your pre-session version. ` +
        `A snapshot of the current state is kept so this can be undone via git.`,
      confirmLabel: 'Restore',
      danger: true,
    })
    if (!confirmed) return
    restoreInFlight = true
    renderRestoreBanner()
    try {
      const owner = activeOwner()
      if (!owner) return
      const ok = await api.git.restoreBackup(owner.projectId, owner.threadId)
      if (ok) {
        showToast(
          count === 1
            ? 'Restored 1 pre-session file.'
            : `Restored ${String(count)} pre-session files.`,
        )
      } else {
        showToast('Could not restore pre-session changes.', { variant: 'error' })
      }
    } catch (error) {
      showErrorToast('Restore failed', error)
    } finally {
      restoreInFlight = false
      await refresh()
    }
  }

  restoreBtn.addEventListener('click', () => void restorePreSessionChanges())

  function hideApprovalButtons(): void {
    approvalBar.hidden = true
    acceptBtn.hidden = true
    rejectBtn.hidden = true
  }

  async function showProposedDiff(view: ActiveDiff): Promise<void> {
    const requestId = ++selectRequestId
    pendingSelect = { kind: 'proposed', path: view.path }
    approvalBar.hidden = false
    acceptBtn.hidden = false
    rejectBtn.hidden = false
    acceptBtn.onclick = (): void => {
      const owner = activeOwner()
      if (owner) void api.diff.approve(owner.projectId, owner.threadId, view.path)
    }
    rejectBtn.onclick = (): void => {
      const owner = activeOwner()
      if (owner) void api.diff.reject(owner.projectId, owner.threadId, view.path)
    }

    const imageDiff = proposedImageDiff(view)
    if (imageDiff) {
      emptyState.hidden = true
      diffWrap.hidden = true
      imageWrap.hidden = false
      dirWrap.hidden = true
      if (diffEditor) disposeDiffModels(diffEditor)
      renderImageDiff(imageWrap, imageDiff)
      return
    }

    // Unhide the wrap *before* creating/laying out Monaco — creating the editor
    // while `diffWrap` is still `hidden` (zero size) races layout and leaves the
    // first change off-screen after lazy Monaco load.
    emptyState.hidden = true
    imageWrap.hidden = true
    dirWrap.hidden = true
    clear(imageWrap)
    diffWrap.hidden = false

    const proposed: GitFileDiff = {
      path: view.path,
      before: view.before,
      after: view.after,
      language: view.language,
    }
    // Store and IPC events can request the same/new proposed diff several times
    // while Monaco is still computing the previous view-model. Keep all diff
    // work on one queue and let only the latest request attach its model.
    diffLoadQueue = diffLoadQueue
      .catch(() => undefined)
      .then(async () => {
        const isCurrent = (): boolean =>
          requestId === selectRequestId &&
          pendingSelect?.kind === 'proposed' &&
          pendingSelect.path === view.path
        if (!isCurrent()) return
        // Defer Monaco construction until the host has a real size — creating
        // the editor while Changes is still closed (0×0) leaves a blank viewer
        // after the panel opens, and a hung visibility wait used to stall this
        // shared queue so later file clicks never attached a model.
        await setGitFileDiffModel(
          () => ensureDiffEditor(),
          requireMonaco(),
          proposed,
          viewerRoot,
          isCurrent,
        )
      })
    await diffLoadQueue
  }

  async function selectProposed(path: string): Promise<void> {
    const { stagedDiffs, activeDiff } = store.getState()
    const owner = activeOwner()
    if (!owner) {
      clearViewer()
      return
    }
    const proposedDiffCache = proposedDiffCacheFor(owner.projectId, owner.threadId)
    const queue = stagedDiffs
    // An empty queue inside the pop-out's hydration window means "not known
    // yet", not "nothing proposed". Pruning against it would discard the content
    // just fetched for the seeded path and re-fetch it on every sync (#1704).
    if (queue.length > 0 || seededProposedPath === null) {
      pruneStagedDiffCache(proposedDiffCache, queue)
    }
    if (activeDiff) proposedDiffCache.set(activeDiff.path, activeDiff)
    selection = { kind: 'proposed', path }
    renderList()
    let view = resolveStagedDiffView(queue, proposedDiffCache, path, activeDiff)
    if (!view) {
      // The full content never reached the cache — the `agent:show-diff` push
      // predates this (async/re-)mount and nothing replays it. Pull the content
      // the main-process queue still holds so the diff renders instead of
      // clearing to an empty pane.
      //
      // Deliberately not gated on the path being in `queue`: a pop-out seeded
      // with a proposed selection can arrive before its own queue has hydrated,
      // and gating here made it silently fall through to an unrelated git file
      // (#1704). The main process answers `null` for anything it is not holding,
      // which is the same outcome the gate produced.
      const requestId = ++selectRequestId
      const fetched = await api.diff.content(owner.projectId, owner.threadId, path)
      if (requestId !== selectRequestId) return
      if (fetched) {
        proposedDiffCache.set(path, fetched)
        view = fetched
      }
    }
    if (!view) {
      clearViewer()
      return
    }
    await showProposedDiff(view)
  }

  async function selectGitChange(path: string, staged: boolean): Promise<void> {
    const requestId = ++selectRequestId
    selection = { kind: 'git', path, staged }
    pendingSelect = { kind: 'git', path, staged }
    hideApprovalButtons()
    renderList()
    const owner = activeOwner()
    if (!owner) return
    let diff: GitFileDiff | null = null
    try {
      diff = await api.git.fileDiff(owner.projectId, owner.threadId, path, staged)
    } catch (error) {
      markGitUnavailable(`diff read for ${path}`, error)
    }
    if (
      requestId !== selectRequestId ||
      activeOwner()?.projectId !== owner.projectId ||
      activeOwner()?.threadId !== owner.threadId ||
      pendingSelect.path !== path ||
      pendingSelect.staged !== staged
    ) {
      return
    }
    if (!diff) {
      emptyState.hidden = false
      diffWrap.hidden = true
      imageWrap.hidden = true
      dirWrap.hidden = true
      emptyState.textContent = 'Could not load diff'
      syncStageBar()
      return
    }
    if (diff.directoryFiles) {
      renderDirectoryView(diff)
      emptyState.hidden = true
      diffWrap.hidden = true
      imageWrap.hidden = true
      dirWrap.hidden = false
      if (diffEditor) disposeDiffModels(diffEditor)
      syncStageBar()
      return
    }
    diffLoadQueue = diffLoadQueue
      .catch(() => undefined)
      .then(async () => {
        if (
          requestId !== selectRequestId ||
          pendingSelect?.kind !== 'git' ||
          pendingSelect.path !== path ||
          pendingSelect.staged !== staged
        ) {
          return
        }
        emptyState.hidden = true
        dirWrap.hidden = true
        if (isImageDiff(diff)) {
          diffWrap.hidden = true
          imageWrap.hidden = false
          if (diffEditor) disposeDiffModels(diffEditor)
          renderImageDiff(imageWrap, diff)
          return
        }
        imageWrap.hidden = true
        diffWrap.hidden = false
        await setGitFileDiffModel(
          () => ensureDiffEditor(),
          requireMonaco(),
          diff,
          viewerRoot,
          () =>
            requestId === selectRequestId &&
            pendingSelect?.kind === 'git' &&
            pendingSelect.path === path &&
            pendingSelect.staged === staged,
        )
      })
    await diffLoadQueue
    syncStageBar()
  }

  async function selectCommittedChange(path: string): Promise<void> {
    const requestId = ++selectRequestId
    selection = { kind: 'committed', path }
    pendingSelect = { kind: 'committed', path }
    hideApprovalButtons()
    renderList()
    const owner = activeOwner()
    if (!owner) return
    let diff: GitFileDiff | null = null
    try {
      diff = await api.git.committedFileDiff(owner.projectId, owner.threadId, path)
    } catch (error) {
      markGitUnavailable(`committed diff read for ${path}`, error)
    }
    if (
      requestId !== selectRequestId ||
      activeOwner()?.projectId !== owner.projectId ||
      activeOwner()?.threadId !== owner.threadId ||
      pendingSelect.path !== path
    ) {
      return
    }
    if (!diff) {
      emptyState.hidden = false
      diffWrap.hidden = true
      imageWrap.hidden = true
      dirWrap.hidden = true
      emptyState.textContent = 'Could not load diff'
      return
    }
    diffLoadQueue = diffLoadQueue
      .catch(() => undefined)
      .then(async () => {
        const isCurrent = (): boolean =>
          requestId === selectRequestId &&
          pendingSelect?.kind === 'committed' &&
          pendingSelect.path === path
        if (!isCurrent()) return
        emptyState.hidden = true
        dirWrap.hidden = true
        if (isImageDiff(diff)) {
          diffWrap.hidden = true
          imageWrap.hidden = false
          if (diffEditor) disposeDiffModels(diffEditor)
          renderImageDiff(imageWrap, diff)
          return
        }
        imageWrap.hidden = true
        diffWrap.hidden = false
        await setGitFileDiffModel(
          () => ensureDiffEditor(),
          requireMonaco(),
          diff,
          viewerRoot,
          isCurrent,
        )
      })
    await diffLoadQueue
  }

  /**
   * Viewer for an untracked directory: `git status` collapses a wholly-new
   * directory into one record, so there is no per-file diff to show. List the
   * contained files instead of a blank editor; each opens its own new-file diff.
   */
  function renderDirectoryView(diff: GitFileDiff): void {
    clear(dirWrap)
    const files = diff.directoryFiles ?? []
    const total = diff.directoryFileCount ?? files.length
    dirWrap.append(
      el(
        'div',
        { class: 'git-dir-view-header' },
        el('img', {
          class: 'git-change-dir-icon',
          src: materialFolderIconUrl(diff.path, true),
          alt: '',
          width: '16',
          height: '16',
          decoding: 'async',
        }),
        el('span', { class: 'git-dir-view-title' }, diff.path),
        el(
          'span',
          { class: 'git-dir-view-count' },
          `Untracked directory · ${String(total)} ${total === 1 ? 'file' : 'files'}`,
        ),
      ),
    )
    if (total > files.length) {
      dirWrap.append(
        el('div', { class: 'git-dir-view-note' }, `Showing the first ${String(files.length)}.`),
      )
    }
    const list = el('div', { class: 'git-dir-view-list' })
    for (const file of files) {
      const row = el(
        'button',
        { type: 'button', class: 'git-change-row' },
        el('span', { class: 'git-change-status git-change-status-untracked' }, '?'),
        el('span', { class: 'git-change-path' }, file),
      )
      row.addEventListener('click', () => void selectGitChange(file, false))
      list.append(row)
    }
    dirWrap.append(list)
  }

  function clearViewer(): void {
    selectRequestId++
    pendingSelect = null
    hideApprovalButtons()
    emptyState.hidden = false
    if (!loaded) setInlineStatus(emptyState, 'pending', 'Loading changes…')
    else if (committedPending) setInlineStatus(emptyState, 'pending', 'Checking committed changes…')
    else if (!gitAvailable && !hasFiles()) emptyState.textContent = unavailableMessage()
    else if (hasFiles()) emptyState.textContent = 'Select a changed file'
    else if (!browseReview) emptyState.textContent = 'No local changes'
    else if (!emptyState.contains(browseReview)) {
      emptyState.replaceChildren(
        el(
          'div',
          { class: 'review-empty-local' },
          el('span', {}, 'No local changes'),
          browseReview,
        ),
      )
    }
    diffWrap.hidden = true
    imageWrap.hidden = true
    dirWrap.hidden = true
    clear(imageWrap)
    clear(dirWrap)
    if (diffEditor) disposeDiffModels(diffEditor)
  }

  function clearSelection(): void {
    selection = null
    clearViewer()
  }

  async function syncSelection(): Promise<void> {
    const { stagedDiffs, activeDiff } = store.getState()
    const queue = stagedDiffs

    // A freshly proposed diff takes priority over any existing selection so the
    // pane jumps to the file the agent just proposed and is waiting on (#484).
    // `agent:show-diff` arrives before the `diff:queued` broadcast that adds the
    // path to the queue, so the target is consumed only once it is queued —
    // until then it is kept pending for the follow-up sync.
    if (shouldJumpToProposed(pendingProposedNavigate, queue)) {
      const proposedNavTarget = pendingProposedNavigate
      pendingProposedNavigate = null
      selection = { kind: 'proposed', path: proposedNavTarget }
      await selectProposed(proposedNavTarget)
      return
    }

    // A git_change_navigate request takes priority over the existing selection.
    const navTarget = pendingNavigate
    pendingNavigate = null
    if (navTarget) {
      const inUnstaged = status?.unstaged.some((c) => c.path === navTarget) ?? false
      const inStaged = status?.staged.some((c) => c.path === navTarget) ?? false
      if (inUnstaged || inStaged) {
        const staged = !inUnstaged && inStaged
        selection = { kind: 'git', path: navTarget, staged }
        await selectGitChange(navTarget, staged)
        return
      }
      // A file the agent touched and then committed is no longer in `git status`;
      // navigation to it must still land on its diff rather than falling through.
      if (committed?.changes.some((c) => c.path === navTarget)) {
        selection = { kind: 'committed', path: navTarget }
        await selectCommittedChange(navTarget)
        return
      }
    }

    let current = selection

    // Once this pane has a queue it can judge selections against it, so the
    // seed's grace period is over.
    if (queue.length > 0) seededProposedPath = null

    if (current?.kind === 'proposed') {
      const proposedPath = current.path
      const awaitingHydration = proposedPath === seededProposedPath
      if (!awaitingHydration && !queue.some((e) => e.path === proposedPath)) current = null
    }
    if (current?.kind === 'git') {
      const gitSel = current
      // A file opened from the untracked-directory view is not its own status
      // record (git collapsed the directory), so it survives via its parent.
      const stillExists = gitSel.staged
        ? status?.staged.some((c) => c.path === gitSel.path)
        : status?.unstaged.some(
            (c) =>
              c.path === gitSel.path ||
              (c.isDirectory === true && gitSel.path.startsWith(`${c.path}/`)),
          )
      // Staged whole (or unstaged whole), the file is still the one being
      // reviewed: follow it to the other section instead of jumping away.
      const otherSide = gitSel.staged ? status?.unstaged : status?.staged
      if (!stillExists) {
        current = otherSide?.some((c) => c.path === gitSel.path)
          ? { kind: 'git', path: gitSel.path, staged: !gitSel.staged }
          : null
      }
    }
    if (current?.kind === 'committed') {
      const committedSel = current
      if (!committed?.changes.some((c) => c.path === committedSel.path)) current = null
    }
    selection = current

    if (selection?.kind === 'proposed') {
      await selectProposed(selection.path)
      return
    }
    if (selection?.kind === 'git') {
      await selectGitChange(selection.path, selection.staged)
      return
    }
    if (selection?.kind === 'committed') {
      await selectCommittedChange(selection.path)
      return
    }

    const proposedPath = defaultProposedPath(queue, activeDiff)
    if (proposedPath) {
      await selectProposed(proposedPath)
      return
    }

    const firstGit = status ? getFirstGitChange(status) : null
    if (firstGit) {
      await selectGitChange(firstGit.path, firstGit.staged)
      return
    }
    // Nothing uncommitted: a thread whose agent committed everything still has
    // work to review, so open its first committed file rather than an empty pane.
    const firstCommitted = committed?.changes[0]
    if (firstCommitted) {
      await selectCommittedChange(firstCommitted.path)
    } else {
      clearSelection()
    }
  }

  async function refresh(): Promise<void> {
    adoptActiveOwner()
    ownerNeedsRefresh = false
    const requestId = ++refreshRequestId
    const owner = activeOwner()
    if (!owner) {
      // No thread yet — the usual cause is the launch window before threads
      // hydrate, so this is "not known yet", not "no repo". Stay in the loading
      // state; the owner selection that picks up a thread refreshes again.
      gitAvailable = false
      loaded = false
      hasSettledGitRead = false
      renderList()
      return
    }
    let available = false
    let availabilityFailed = false
    try {
      available = await api.git.isAvailable(owner.projectId, owner.threadId)
    } catch (error) {
      availabilityFailed = true
      markGitUnavailable('git availability check', error)
    }
    const currentOwner = activeOwner()
    if (
      requestId !== refreshRequestId ||
      currentOwner?.projectId !== owner.projectId ||
      currentOwner.threadId !== owner.threadId
    )
      return
    gitAvailable = available
    gitReadFailed = availabilityFailed
    if (!gitAvailable) {
      if (displayedOwnerKey) snapshotsByOwner.delete(displayedOwnerKey)
      if (!availabilityFailed) gitFailureLogged = false
      loaded = true
      committedPending = false
      hasSettledGitRead = false
      status = null
      committed = null
      sessionBackup = null
      renderRestoreBanner()
      renderList()
      await syncSelection()
      return
    }
    // These reads have no data dependency. In particular, the committed view
    // may wait on a PR lookup, so do not hold working-tree rows behind it.
    const committedRead = settleRead(api.git.committedChanges(owner.projectId, owner.threadId))
    const backupRead = settleRead(api.git.sessionBackup(owner.projectId, owner.threadId))
    let nextStatus
    let nextCommitted
    let selectedEarly = false
    try {
      nextStatus = await api.git.status(owner.projectId, owner.threadId)
      if (requestId !== refreshRequestId) return
      // First load can show working-tree rows early. Once settled, retain the
      // complete view while revalidating rather than flashing a loading row or
      // briefly losing a file that moved from working-tree to committed work.
      if (!hasSettledGitRead) {
        status = nextStatus
        loaded = true
        committedPending = true
        renderList()
        if (!selection) clearViewer()
        // A committed-file navigation must wait for that section to arrive.
        selectedEarly =
          !pendingNavigate &&
          selection?.kind !== 'committed' &&
          nextStatus !== null &&
          getFirstGitChange(nextStatus) !== null
        if (selectedEarly) void syncSelection()
      } else if (status && nextStatus && !workingTreePathLeft(status, nextStatus)) {
        // Nothing left the working tree, so no row can be on its way into
        // committed changes: show new rows now, not behind the PR lookup.
        status = nextStatus
        renderList()
      }
      const committedResult = await committedRead
      if (requestId !== refreshRequestId) return
      if (!committedResult.ok) throw committedResult.error
      nextCommitted = committedResult.value
    } catch (error) {
      markGitUnavailable('git status read', error)
      if (requestId !== refreshRequestId) return
      if (displayedOwnerKey) snapshotsByOwner.delete(displayedOwnerKey)
      status = null
      committed = null
      sessionBackup = null
      gitAvailable = false
      gitReadFailed = true
      loaded = true
      committedPending = false
      hasSettledGitRead = false
      renderRestoreBanner()
      renderList()
      clearViewer()
      return
    }
    gitFailureLogged = false
    // A clean working tree is only "No changes" once committed work is known.
    loaded = true
    committedPending = false
    hasSettledGitRead = true
    status = nextStatus
    committed = nextCommitted
    renderList()
    if (!selectedEarly) await syncSelection()
    const backupResult = await backupRead
    if (requestId !== refreshRequestId) return
    if (backupResult.ok) {
      sessionBackup = backupResult.value
    } else {
      markGitUnavailable('session backup read', backupResult.error)
      sessionBackup = null
    }
    renderRestoreBanner()
  }

  /** The proposed diff and its queue are unchanged; a fresh empty queue is no change. */
  function sameDiffState(
    a: readonly [ActiveDiff | null, StagedDiffEntry[]],
    b: readonly [ActiveDiff | null, StagedDiffEntry[]],
  ): boolean {
    return a[0] === b[0] && sameQueue(a[1], b[1])
  }

  /** The same queue; a fresh empty queue is no change. */
  function sameQueue(a: StagedDiffEntry[], b: StagedDiffEntry[]): boolean {
    return a === b || (a.length === 0 && b.length === 0)
  }

  async function syncFromStore(): Promise<void> {
    // A thread switch resets the diff state inside its setState, so this can
    // run before threads_changed.
    adoptActiveOwner()
    renderList()
    await syncSelection()
  }

  function scheduleRefresh(): void {
    if (!changesModeActive(store)) return
    if (refreshTimer) clearTimeout(refreshTimer)
    refreshTimer = setTimeout(() => void refresh(), 500)
  }

  refreshBtn.addEventListener('click', () => void refresh())

  const stopObservingLayout = observeDiffHostLayout(viewerRoot, () => diffEditor)

  const unsubDiffConflict = api.diff.onConflict((projectId, threadId, paths) => {
    const owner = activeOwner()
    if (!owner || owner.projectId !== projectId || owner.threadId !== threadId) return
    conflictBanner.hidden = false
    conflictBanner.textContent =
      paths.length === 1
        ? `${at(paths, 0)} changed on disk since this diff was staged. The diff was refreshed against the current file — review and re-approve to keep your changes.`
        : `${String(paths.length)} files changed on disk since they were staged. Their diffs were refreshed against the current files — review and re-approve.`
    if (paths[0]) {
      store.setState({ rightPanelMode: 'changes', filesPaneOpen: true })
      selection = { kind: 'proposed', path: paths[0] }
      void syncFromStore()
    }
  })

  const unsubs = [
    lineComments.subscribe(syncCommentsBar),
    store.select(() => lineCommentOwner()?.key ?? null, syncCommentsBar),
    store.on('message_added', onMessageAdded),
    selectRightPanelMode(store, 'changes', (active) => {
      if (active) void refresh()
    }),
    store.on('git_change_navigate', (path) => {
      adoptActiveOwner()
      pendingNavigate = path
      if (changesModeActive(store)) void refresh()
    }),
    selectActiveWorkspace(store, () => {
      adoptActiveOwner()
      if (changesModeActive(store)) void refresh()
    }),
    // The pop-out header names the active thread and its branch.
    store.select(
      (s) => {
        const thread = s.threads.find((candidate) => candidate.id === s.activeThreadId)
        return [
          s.activeProjectId,
          thread?.id,
          thread?.title,
          thread?.worktree?.branch,
          thread?.gitBranch,
        ] as const
      },
      syncOwnerLabel,
      sameItems,
    ),
    // The checkout this pane shows (owner, root, branch, worktree). Titles,
    // hydration, and updates to other threads do not change it, so they keep
    // its DOM/selection and skip Git IPC.
    store.select(activeOwnerKey, () => {
      if (!adoptActiveOwner() && !ownerNeedsRefresh) return
      // Inactive worktrees are not continuously watched. Revalidate on return
      // while showing their last known rows, rather than flashing Loading.
      // Git reads the thread's checkout from main, which rejects a new thread
      // until autosave has created it.
      afterPendingThreadPersistence(() => {
        if (changesModeActive(store)) void refresh()
      })
    }),
    // The queue alone. While Changes is open the diff-state selection below
    // repaints it; otherwise keep the list (and its count) current here.
    store.select(
      (s) => s.stagedDiffs,
      (queue) => {
        if (queue.length === 0) conflictBanner.hidden = true
        if (!changesModeActive(store)) renderList()
        // Approving or rejecting a diff writes (or restores) the file, so the
        // git sections below are now stale. The main window usually catches
        // this via the `fs:changed` watcher on the open file; nothing did in a
        // second window, which is half of "the changes don't align between the
        // 2 windows" (#1704). Debounced, so a multi-file approve-all coalesces.
        scheduleRefresh()
      },
      sameQueue,
    ),
    // Only the diff state: an ordinary thread switch is the owner selection's job.
    store.select(
      (s) => [s.activeDiff, s.stagedDiffs] as const,
      () => {
        if (changesModeActive(store)) void syncFromStore()
      },
      sameDiffState,
    ),
    store.on('settings_changed', syncReviewGate),
    store.on('thread_status_changed', syncReviewButton),
    store.select((s) => {
      const thread = s.threads.find((t) => t.id === s.activeThreadId)
      return thread === undefined || thread.status === 'running'
    }, syncReviewButton),
    api.fs.onChanged(() => {
      scheduleRefresh()
    }),
    // Unlike fs.onChanged (an explicitly opened-file watch), this signal comes
    // from the recursive working-tree watcher and therefore catches shell,
    // hook, and external-editor writes anywhere in the checkout (#1753).
    api.git.onWorkingTreeChanged(() => {
      scheduleRefresh()
    }),
  ]

  renderList()
  clearSelection()

  // This pane is mounted asynchronously, once the Monaco bundle resolves. If the
  // right panel is already in "changes" mode by the time we mount (the common
  // case, since the mode is restored before Monaco loads), no mode change will
  // arrive to trigger the first refresh — so catch up to the current state here, or the diff never renders. See #459.
  if (changesModeActive(store)) void refresh()

  const unregisterPopoutSeed = registerPopoutSeedHandlers('changes', {
    capture: () => selection,
    apply: (seed) => {
      if (!isChangeSelection(seed)) return
      if (seed.kind === 'proposed') {
        seededProposedPath = seed.path
        void selectProposed(seed.path)
      } else if (seed.kind === 'committed') void selectCommittedChange(seed.path)
      else void selectGitChange(seed.path, seed.staged)
    },
  })

  return () => {
    ownerTitleToken++
    window.removeEventListener('focus', onOwnerFocus)
    unregisterPopoutSeed()
    if (refreshTimer) clearTimeout(refreshTimer)
    stopObservingLayout()
    unsubDiffConflict()
    unsubs.forEach((u) => {
      u()
    })
    detachLineComments?.()
    detachLineComments = null
    diffEditor?.dispose()
    diffEditor = null
  }
}
