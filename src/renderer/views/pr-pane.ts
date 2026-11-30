import { el, clear, qsRequired } from '../dom/helpers.ts'
import {
  chevronRightIcon,
  externalLinkIcon,
  gitMergeIcon,
  gitPullRequestIcon,
  moreHorizontalIcon,
  arrowRightIcon,
  refreshIcon,
} from '../dom/icons.ts'
import { paneMaximizeButton } from './pane-maximize-button.ts'
import { setTooltip } from '../dom/tooltip.ts'
import { prHasMergeConflicts } from '../dom/pr-status.ts'
import { setInlineStatus } from '../dom/inline-status.ts'
import { paneLoadingRow } from '../dom/pane-loading.ts'
import { panePopoutButton } from './pane-popout-button.ts'
import { registerPopoutSeedHandlers } from '../popout/pane-popout-seed.ts'
import type { AppStore } from '@shared/store/store.ts'
import type { AppState, Thread } from '@shared/types'
import type { ApiClient } from '../../preload/api.d.ts'
import type {
  GhCliStatus,
  GhPrChecksState,
  GhPrDetails,
  GhPrSummary,
  PrActionResult,
} from '@shared/types/git.ts'
import { getActiveThread, switchThread } from '@shared/store/thread-helpers.ts'
import { at } from '@shared/array-utils.ts'
import { showConfirmDialog } from './confirm-dialog.ts'
import { extractGithubPrUrls, githubPrKey } from '@shared/git/github-pr-url.ts'
import { remoteAgentPrIndexKey, type RemoteAgentPrIndexEntry } from '@shared/remote-agent-link.ts'
import {
  isPlaceholderPr,
  mergePrLists,
  placeholderPrTitle,
  prListDisplayTitle,
  prMatchesFilter,
  type PrRef,
} from './pr-pane-list.ts'
import {
  prCheckFixDraft,
  prReviewThreadsFixDraft,
  startPrCheckFixThread,
  startPrDiscussThread,
  startPrReviewThreadsFixThread,
} from './pr-pane-thread.ts'
import { getPromptAttachmentHandlers } from '../attachments/prompt-attachments.ts'
import { renderMarkdown } from '@copse/streaming-markdown'
import { attachCodeBlockCopyButtons } from '../markdown/code-block-copy.ts'
import { bindBrowserLinkClicks } from '../markdown/browser-links.ts'
import { cachedPrTitle, loadPrTitle, rememberPrTitle } from '../markdown/pr-title-cache.ts'
import { bindWorkspaceLinkClicks } from '../markdown/workspace-links.ts'
import {
  createGitChangesDiffEditor,
  disposeDiffModels,
  observeDiffHostLayout,
  setGitFileDiffModel,
  type GitDiffEditor,
  type GitDiffMonaco,
} from '../monaco/git-diff-viewer.ts'
import { scaledEditorFontSize } from '@shared/ui-scale.ts'
import { isImageDiff, renderImageDiff } from './git-image-diff.ts'
import { renderPrActivity, type PrDetailSection } from './pr-pane-activity.ts'
import {
  threadPrRelationships,
  prRelationKey,
  type PrThreadRelationship,
  type ThreadPrRelationship,
} from '@shared/git/thread-pr-relations.ts'
import type { GithubPrRef } from '@shared/git/github-pr-url.ts'
import { renderPrThreadRelationships } from './pr-thread-relationships.ts'
import { githubSamlAuthorizationUrl, isGithubSamlError } from './pr-auth-error.ts'
import { ipcErrorMessage } from '../ipc-error-message.ts'
import { selectRightPanel } from '../controller/panels.ts'
import { selectActiveWorkspace } from '../controller/active-workspace.ts'

const STATUS_LABEL: Record<string, string> = {
  added: 'A',
  modified: 'M',
  removed: 'D',
  renamed: 'R',
}

/** Human label for the agent that opened a PR (issue #690 reverse index). */
const AGENT_PROVIDER_LABEL: Record<string, string> = {
  cursor: 'Cursor',
  anthropic: 'Claude',
}

function agentProviderLabel(provider: string): string {
  return AGENT_PROVIDER_LABEL[provider] ?? provider
}

/** Index agent-PR links by the same `owner/repo#number` key the pane uses for PRs. */
function indexAgentLinksByPrKey(
  entries: RemoteAgentPrIndexEntry[],
): Map<string, RemoteAgentPrIndexEntry[]> {
  const map = new Map<string, RemoteAgentPrIndexEntry[]>()
  for (const entry of entries) {
    const key = remoteAgentPrIndexKey(entry.prUrl)
    if (key) map.set(key, [...(map.get(key) ?? []), entry])
  }
  return map
}

/** A pull request is the review subject on screen. Local review keeps the list in
 * the subject picker but loads it only when the picker opens ({@link PrPaneHandle}). */
function prsModeActive(store: AppStore): boolean {
  const { filesPaneOpen, rightPanelMode } = store.getState()
  return filesPaneOpen && rightPanelMode === 'prs'
}

function collectLinkedPrs(store: AppStore): PrRef[] {
  const thread = getActiveThread(store)
  if (!thread) return []
  return threadPrRelationships(thread, thread.messages).map(({ pr }) => ({
    owner: pr.owner,
    repo: pr.repo,
    number: pr.number,
  }))
}

const threadPrKeys = new WeakMap<Thread, string>()
const transcriptPrKeys = new WeakMap<readonly { content: string }[], string>()

/**
 * The PR URLs a transcript mentions, scanned once per messages array. Draft,
 * status and title writes replace the thread object but keep its messages, so
 * they do not rescan the transcript.
 */
function transcriptPrKey(messages: readonly { content: string }[]): string {
  const cached = transcriptPrKeys.get(messages)
  if (cached !== undefined) return cached
  const key = messages
    .flatMap((message) => extractGithubPrUrls(message.content).map((pr) => pr.url))
    .join(' ')
  transcriptPrKeys.set(messages, key)
  return key
}

/**
 * What this pane reads from one thread: everything `threadPrRelationships`
 * reads (transcript PR links, PR refs, agent link, productions), its title,
 * archive state, and when its last turn settled (a finished run may have
 * recorded an agent↔PR link in main). Memoised per thread object.
 */
function threadPrKey(thread: Thread): string {
  const cached = threadPrKeys.get(thread)
  if (cached !== undefined) return cached
  const links = [
    transcriptPrKey(thread.messages),
    (thread.prRefs ?? []).map((pr) => pr.url).join(' '),
    thread.remoteAgentLink?.prUrl ?? '',
    (thread.prProductions ?? []).map((item) => prRelationKey(item.pr)).join(' '),
  ]
  // A thread with no PR link shows nowhere in the pane: only its settling counts.
  const key = links.every((part) => part === '')
    ? `${thread.id}\u0000${String(thread.lastSettledAt ?? '')}`
    : [
        thread.id,
        thread.title,
        String(thread.archivedAt ?? ''),
        String(thread.lastSettledAt ?? ''),
        ...links,
      ].join('\u0000')
  threadPrKeys.set(thread, key)
  return key
}

/** The pane's thread key while it is closed: opening it refreshes everything. */
const PR_PANE_INACTIVE = ''

/**
 * Every input of the pane's thread-derived state, as one comparable key.
 * Constant while the pane is closed, so thread writes then cost nothing.
 */
export function prPaneThreadsKey(state: AppState): string {
  if (!state.filesPaneOpen || state.rightPanelMode !== 'prs') return PR_PANE_INACTIVE
  return `prs\n${state.activeThreadId ?? ''}\n${state.threads.map(threadPrKey).join('\n')}`
}

export function indexThreadLinks(store: AppStore): Map<string, PrThreadRelationship[]> {
  const links = new Map<string, PrThreadRelationship[]>()
  for (const thread of store.getState().threads) {
    if (thread.archivedAt != null) continue
    for (const { pr, kinds } of threadPrRelationships(thread, thread.messages)) {
      const key = prRelationKey(pr)
      const rows = links.get(key) ?? []
      rows.push({
        threadId: thread.id,
        title: thread.title,
        kinds,
        productions: (thread.prProductions ?? []).filter((item) => prRelationKey(item.pr) === key),
      })
      links.set(key, rows)
    }
  }
  return links
}

/** Unmounts the pane when called. */
export interface PrPaneHandle {
  (): void
  /** Load the PR list without selecting a PR, for the review subject picker while
   * local changes are open. A no-op while a PR is the subject: that list is live. */
  loadList: () => void
}

export function mountPrPane(
  listRoot: HTMLElement,
  viewerRoot: HTMLElement,
  store: AppStore,
  api: ApiClient,
  monaco: GitDiffMonaco,
): PrPaneHandle {
  const listHeader = el('div', { class: 'pane-header' })
  listHeader.append(
    el('span', { class: 'pane-header-title' }, 'Pull requests'),
    panePopoutButton(store, api, 'prs', 'pull requests'),
    paneMaximizeButton(store, 'pull requests'),
    el(
      'button',
      {
        type: 'button',
        class: 'git-changes-refresh-btn pr-pane-refresh-btn',
        'aria-label': 'Refresh pull requests',
        'data-tooltip': 'Refresh pull requests',
      },
      refreshIcon('ui-icon ui-icon-sm'),
    ),
  )
  const refreshBtn = qsRequired<HTMLButtonElement>(listHeader, '.pr-pane-refresh-btn')
  // Free-text filter over the (already-loaded) PR list — issue #2482. Lives only
  // in this closure, not the store, so it survives renderList() re-renders and
  // polls without becoming shared/persisted state.
  const filterInput = el('input', {
    type: 'search',
    class: 'pr-pane-filter',
    placeholder: 'Filter pull requests',
    'aria-label': 'Filter pull requests',
    autocomplete: 'off',
  })
  const listBody = el('div', { class: 'git-changes-list pr-list-body' })
  listRoot.append(listHeader, filterInput, listBody)
  let filterQuery = ''

  const metaHost = el('div', { class: 'pr-viewer-meta' })
  const sectionsHost = el('nav', {
    class: 'pr-detail-sections',
    'aria-label': 'Pull request sections',
  })
  // Lives below the tab bar, inside the Overview tab's own content, so the
  // fixed header above it never changes height when switching tabs
  // (docs/ui-taste.md "Pane headers share one band"). Carries no CSS of its
  // own: its only child (`.pr-thread-relationships` or `.pr-thread-empty`)
  // owns its padding, so an empty/hidden child collapses this host to 0px.
  const relationshipsHost = el('div', { class: 'pr-relationships-host' })
  const activityHost = el('div', { class: 'pr-activity', hidden: true })
  const descriptionHost = el('div', {
    class: 'pr-viewer-description message-text streaming-markdown',
  })
  const filesHost = el('div', { class: 'pr-viewer-files' })
  const diffWrap = el('div', { class: 'git-diff-editor-wrap' })
  const imageWrap = el('div', { class: 'git-image-diff-wrap' })
  imageWrap.hidden = true
  const emptyState = el('div', { class: 'panel-empty' }, 'Select a pull request')
  viewerRoot.append(
    metaHost,
    sectionsHost,
    relationshipsHost,
    activityHost,
    descriptionHost,
    filesHost,
    diffWrap,
    imageWrap,
    emptyState,
  )
  let activeSection: PrDetailSection = 'overview'
  // Survives the re-render every tab switch and poll does, so an opened
  // "N related" toggle stays open while the user reads.
  const relatedExpanded = new Map<string, boolean>()
  let detailsRequestId = 0

  let ghStatus: GhCliStatus | null = null
  // Legacy agent links in this project, keyed by `owner/repo#number`.
  let agentLinks = new Map<string, RemoteAgentPrIndexEntry[]>()
  // Built by `refresh()` whenever the pane is shown; indexing every thread is wasted work while hidden.
  let threadLinks = new Map<string, PrThreadRelationship[]>()
  let prRelationships: PrThreadRelationship[] | null = null
  let relationshipError = false
  let relationshipRequest = 0
  let activeThreadRelations: {
    projectId: string | null
    threadId: string
    rows: ThreadPrRelationship[]
  } | null = null
  let threadRelationshipRequest = 0
  async function loadThreadRelationships(): Promise<void> {
    const thread = getActiveThread(store)
    const projectId = store.getState().activeProjectId
    const request = ++threadRelationshipRequest
    if (!thread) {
      activeThreadRelations = null
      return
    }
    try {
      const rows = await api.gh.threadPrRelationships(thread.id)
      if (
        disposed ||
        request !== threadRelationshipRequest ||
        store.getState().activeProjectId !== projectId ||
        getActiveThread(store)?.id !== thread.id
      )
        return
      activeThreadRelations = { projectId, threadId: thread.id, rows }
      renderList()
    } catch {
      if (request === threadRelationshipRequest) activeThreadRelations = null
    }
  }
  async function loadPrRelationships(input?: GithubPrRef): Promise<PrThreadRelationship[] | null> {
    const ref =
      input ??
      (prDetails
        ? {
            owner: prDetails.owner,
            repo: prDetails.repo,
            number: prDetails.number,
            url: prDetails.url,
          }
        : selectedPr
          ? {
              ...selectedPr,
              url: `https://github.com/${selectedPr.owner}/${selectedPr.repo}/pull/${String(selectedPr.number)}`,
            }
          : null)
    if (!ref) return null
    const projectId = store.getState().activeProjectId
    const request = ++relationshipRequest
    try {
      const rows = await api.gh.prThreadRelationships(ref)
      if (
        disposed ||
        request !== relationshipRequest ||
        store.getState().activeProjectId !== projectId
      )
        return null
      const byThread = new Map(rows.map((row) => [row.threadId, row]))
      for (const row of threadLinks.get(prRelationKey(ref)) ?? []) {
        const current = byThread.get(row.threadId)
        if (current) current.kinds = [...new Set([...current.kinds, ...row.kinds])]
        else byThread.set(row.threadId, row)
      }
      prRelationships = [...byThread.values()]
      relationshipError = false
    } catch {
      if (
        disposed ||
        request !== relationshipRequest ||
        store.getState().activeProjectId !== projectId
      )
        return null
      relationshipError = true
      prRelationships = null
    }
    renderMeta()
    renderList()
    return prRelationships
  }
  // Invalidates an in-flight agentPrLinks fetch across a refresh / workspace
  // switch, so a late resolve can't repopulate the map for the wrong workspace.
  let agentLinksGen = 0
  let linkedRefs: PrRef[] = []
  let myPrs: GhPrSummary[] = []
  let workspacePrs: GhPrSummary[] = []
  let prList: GhPrSummary[] = []
  let selectedPr: PrRef | null = null
  let prDetails: GhPrDetails | null = null
  let selectedFile: string | null = null
  let diffEditor: GitDiffEditor | null = null
  let selectRequestId = 0
  let diffLoadQueue: Promise<void> = Promise.resolve()
  let pendingOpen: PrRef | null = null
  // A row clicked while local changes were the subject (see the row's click handler).
  let pickedFromList = false
  // Last lifecycle-action result, shown under the PR actions until another PR is
  // selected. Kept across the re-select an action triggers so its outcome stays
  // visible while the refreshed details load.
  let lastActionMessage: { text: string; ok: boolean } | null = null
  /** Unsent review-thread replies by thread id, kept while the pane is open. */
  const reviewReplyDrafts = new Map<string, string>()

  // Cross-repo "your PRs" are lazy: not queried until the section is expanded,
  // so the default view costs only the workspace + chat-linked lookups.
  let otherExpanded = false
  let otherLoaded = false
  let otherLoading = false

  // Per-PR CI rollup. Workspace summaries arrive with `checks` already set;
  // chat-linked / cross-repo rows are filled in lazily and cached by PR key.
  // `ciGen` invalidates in-flight fetches across workspace switches / manual refresh.
  const checksCache = new Map<string, GhPrChecksState>()
  const checksInFlight = new Set<string>()
  // Titles are shared with chat-link previews. Failed lookups stay in
  // titleAttempted so renderList cannot turn into a fetch loop.
  const titleInFlight = new Set<string>()
  const titleAttempted = new Set<string>()
  let ciEls = new Map<string, { icon: HTMLElement; label: HTMLElement }>()
  let ciGen = 0
  let refreshInFlight = false
  let disposed = false
  let titleGen = 0
  // Debounce list repaints when several title lookups finish in the same turn.
  let titleRepaintQueued = false
  let titleRepaintTimer: ReturnType<typeof setTimeout> | null = null
  function scheduleTitleRepaint(): void {
    if (titleRepaintQueued || disposed) return
    titleRepaintQueued = true
    titleRepaintTimer = setTimeout(() => {
      titleRepaintTimer = null
      titleRepaintQueued = false
      if (!disposed) renderList()
    }, 0)
  }

  const CI_LABEL: Record<GhPrChecksState | 'loading' | 'unavailable', string> = {
    loading: 'Checking CI…',
    unavailable: 'CI unavailable',
    pending: 'CI running',
    success: 'CI passing',
    failure: 'CI failing',
    no_checks: 'No CI checks',
  }

  function knownChecks(pr: GhPrSummary): GhPrChecksState | undefined {
    return pr.checks ?? checksCache.get(githubPrKey(pr))
  }

  function applyPrStatus(
    node: HTMLElement,
    pr: GhPrSummary,
    checks: GhPrChecksState | 'loading' | 'unavailable',
  ): void {
    const lifecycle = cachedPrTitle(pr)?.state ?? (isPlaceholderPr(pr) ? 'UNKNOWN' : pr.state)
    const kind =
      lifecycle === 'OPEN'
        ? 'open'
        : lifecycle === 'MERGED'
          ? 'merged'
          : lifecycle === 'CLOSED'
            ? 'closed'
            : 'unknown'
    const failing = lifecycle === 'OPEN' && checks === 'failure'
    const conflicts = lifecycle === 'OPEN' && cachedPrTitle(pr)?.conflicts === true
    node.className = `chat-pr-status pr-list-status is-${kind}${conflicts ? ' has-conflicts' : failing ? ' has-ci-failure' : ''}`
    const label = `PR #${String(pr.number)} ${kind}${conflicts ? '; merge conflicts' : ''}; ${CI_LABEL[checks]}`
    node.setAttribute('role', 'img')
    node.setAttribute('aria-label', label)
    setTooltip(node, label)
    const checksLabel = node.parentElement?.querySelector('.pr-list-checks-label')
    if (checksLabel) {
      checksLabel.textContent = CI_LABEL[checks]
      checksLabel.setAttribute('data-state', checks)
    }
    node.replaceChildren(
      lifecycle === 'MERGED'
        ? gitMergeIcon('ui-icon ui-icon-sm')
        : gitPullRequestIcon('ui-icon ui-icon-sm', conflicts),
    )
  }

  function ensureCheck(pr: GhPrSummary): void {
    const key = githubPrKey(pr)
    if (knownChecks(pr) || checksInFlight.has(key)) return
    if (!ghStatus?.authenticated) return
    checksInFlight.add(key)
    const gen = ciGen
    void api.gh
      .prChecks(pr.owner, pr.repo, pr.number)
      .then((state) => {
        checksCache.set(key, state)
      })
      .catch(() => {
        checksCache.set(key, 'no_checks')
      })
      .finally(() => {
        checksInFlight.delete(key)
        if (gen !== ciGen) return
        const nodes = ciEls.get(key)
        if (nodes) {
          const state = checksCache.get(key) ?? 'no_checks'
          applyPrStatus(nodes.icon, pr, state)
          nodes.label.textContent = CI_LABEL[state]
          nodes.label.dataset['state'] = state
        }
      })
  }

  function ensureDiffEditor(): GitDiffEditor {
    diffEditor ??= createGitChangesDiffEditor(
      diffWrap,
      monaco,
      scaledEditorFontSize(store.getState().fontSize, store.getState().uiScale),
    )
    return diffEditor
  }

  /**
   * `ghStatus` is null until the first `gh.status()` answers — which, on a cold
   * start, is after this pane has already painted. Treating that null as "gh is
   * missing" told users to install a CLI they already have, so the unavailable
   * copy waits for a real answer.
   */
  function renderGhLoading(): void {
    clear(listBody)
    listBody.append(paneLoadingRow('Loading pull requests…'))
    clear(metaHost)
    clear(relationshipsHost)
    clear(descriptionHost)
    descriptionHost.classList.remove('pr-viewer-description-fill')
    clear(filesHost)
    diffWrap.hidden = true
    imageWrap.hidden = true
    clear(imageWrap)
    emptyState.hidden = false
    setInlineStatus(emptyState, 'pending', 'Loading pull requests…')
  }

  function renderGhUnavailable(): void {
    clear(listBody)
    const message =
      ghStatus?.message ??
      (ghStatus?.installed
        ? 'Sign in with `gh auth login` to browse pull requests here.'
        : 'Install GitHub CLI (`gh`) to browse pull requests in Copse.')
    listBody.append(el('div', { class: 'git-changes-empty pr-empty-state' }, message))
    renderGhUnavailableViewer()
  }

  /** The viewer half of {@link renderGhUnavailable}, for when nothing is selected. */
  function renderGhUnavailableViewer(): void {
    clear(metaHost)
    clear(sectionsHost)
    clear(relationshipsHost)
    activityHost.hidden = true
    clear(descriptionHost)
    descriptionHost.classList.remove('pr-viewer-description-fill')
    clear(filesHost)
    diffWrap.hidden = true
    imageWrap.hidden = true
    clear(imageWrap)
    emptyState.hidden = false
    emptyState.textContent = ghStatus?.installed
      ? 'GitHub CLI is not authenticated'
      : 'GitHub CLI is not available'
  }

  function renderPrRow(
    pr: GhPrSummary,
    section: 'linked' | 'workspace' | 'mine' | 'viewing',
  ): HTMLButtonElement {
    const isSelected =
      store.getState().rightPanelMode === 'prs' &&
      selectedPr?.owner === pr.owner &&
      selectedPr.repo === pr.repo &&
      selectedPr.number === pr.number
    const ci = el('span', {})
    const state = knownChecks(pr)
    const displayedState =
      state ?? (ghStatus && !ghStatus.authenticated ? 'unavailable' : 'loading')
    applyPrStatus(ci, pr, displayedState)
    const checksLabel = el(
      'span',
      { class: 'pr-list-checks-label', 'data-state': displayedState },
      CI_LABEL[displayedState],
    )
    ciEls.set(githubPrKey(pr), { icon: ci, label: checksLabel })
    const agents = agentLinks.get(githubPrKey(pr)) ?? []
    const agentBadge =
      agents.length > 0
        ? el(
            'span',
            {
              class: 'pr-list-agent-badge',
              'data-tooltip': `Linked to ${String(agents.length)} agent thread${agents.length === 1 ? '' : 's'}: ${[...new Set(agents.map((agent) => agentProviderLabel(agent.provider)))].join(', ')}`,
            },
            '🤖',
          )
        : null
    const titleText = prListDisplayTitle(pr)
    const activeThread = getActiveThread(store)
    const currentKinds = prRelationships?.find((item) => item.threadId === activeThread?.id)?.kinds
    const producedInNative =
      activeThreadRelations !== null &&
      activeThreadRelations.projectId === store.getState().activeProjectId &&
      activeThreadRelations.threadId === activeThread?.id &&
      activeThreadRelations.rows.some(
        (item) => prRelationKey(item.pr) === prRelationKey(pr) && item.kinds.includes('produced'),
      )
    const producedHere =
      (activeThread?.prProductions?.some((item) => prRelationKey(item.pr) === prRelationKey(pr)) ??
        false) ||
      producedInNative ||
      (selectedPr !== null &&
        githubPrKey(selectedPr) === githubPrKey(pr) &&
        (currentKinds?.includes('produced') ?? false))
    const row = el(
      'button',
      {
        type: 'button',
        class: `git-change-row pr-list-row${isSelected ? ' is-selected' : ''}`,
        'data-pr-section': section,
        'aria-pressed': String(isSelected),
      },
      el('span', { class: 'git-change-path pr-list-title', title: titleText }, titleText),
      el(
        'span',
        { class: 'pr-list-meta' },
        el('span', { class: 'pr-list-number' }, `#${String(pr.number)}`),
        el('span', { class: 'pr-list-repo', title: `${pr.owner}/${pr.repo}` }, pr.repo),
        ...(section === 'linked'
          ? [
              el(
                'span',
                {
                  class: 'pr-list-relationship',
                  'data-relationship': producedHere ? 'produced' : 'related',
                },
                producedHere ? 'Produced' : 'Related',
              ),
            ]
          : []),
        ...(agentBadge ? [agentBadge] : []),
        ci,
        checksLabel,
      ),
    )
    row.addEventListener('click', () => {
      // Picked from local review: the list is fresh and this click loads (or keeps)
      // the PR, so switching the subject to it needs no second refresh.
      const fromLocalReview = !prsModeActive(store)
      if (fromLocalReview) pickedFromList = true
      // Re-picking the loaded PR keeps its tab and file; one whose load failed loads again.
      if (prDetails && githubPrKey(prDetails) === githubPrKey(pr)) {
        // Back from local review the PR may have moved on (a push, a merge), and
        // the subject switch above skips its refresh, so reload the details in place.
        if (fromLocalReview) void refreshDetailsAfterAction(pr)
        return
      }
      void selectPr(pr)
    })
    if (!state) ensureCheck(pr)
    return row
  }

  /**
   * Prefer a real PR title over the source-repo fallback for chat-linked rows.
   * Listing pools already carry titles when the PR is open in-repo / "yours";
   * everything else is filled from `prDetails` (TTL-cached in main). Cache hits
   * re-stamp the merged placeholder so a poll cannot flash the repo slug again.
   */
  function ensureTitles(prs: readonly GhPrSummary[]): void {
    if (!ghStatus?.authenticated) return
    for (const pr of prs) {
      const key = githubPrKey(pr)
      const cached = cachedPrTitle(pr)
      if (cached) {
        if (pr.title !== cached.title) pr.title = cached.title
        if (cached.conflicts !== undefined) continue
      }
      if (!cached && !isPlaceholderPr(pr)) {
        // A pool-enriched title is authoritative — remember it for later merges.
        rememberPrTitle(pr, pr.title, undefined, pr.state)
      }
      if (titleAttempted.has(key) || titleInFlight.has(key)) continue
      titleAttempted.add(key)
      titleInFlight.add(key)
      const gen = titleGen
      void loadPrTitle(pr, api.gh)
        .then((title) => {
          if (disposed || gen !== titleGen || !title) return
          pr.title = title.title
          scheduleTitleRepaint()
        })
        .catch(() => {
          // Leave the repo-slug fallback; titleAttempted blocks a retry storm.
        })
        .finally(() => {
          titleInFlight.delete(key)
        })
    }
  }

  function renderList(): void {
    clear(listBody)
    ciEls = new Map()

    const linkedKeys = new Set(linkedRefs.map((ref) => githubPrKey(ref)))
    const workspaceKeys = new Set(workspacePrs.map((pr) => githubPrKey(pr)))
    const linkedPrsAll = prList.filter((pr) => linkedKeys.has(githubPrKey(pr)))
    const repoPrsAll = prList.filter(
      (pr) => !linkedKeys.has(githubPrKey(pr)) && workspaceKeys.has(githubPrKey(pr)),
    )
    const otherPrsAll = prList.filter(
      (pr) => !linkedKeys.has(githubPrKey(pr)) && !workspaceKeys.has(githubPrKey(pr)),
    )

    if (!ghStatus) {
      // Chat-linked PRs come from the thread, not from gh, so they are already
      // accurate; only the gh-derived sections are unknown this early.
      if (linkedPrsAll.length === 0) {
        renderGhLoading()
        return
      }
      listBody.append(paneLoadingRow('Loading pull requests…'))
    } else if (!ghStatus.installed || !ghStatus.authenticated) {
      if (linkedPrsAll.length === 0) {
        renderGhUnavailable()
        return
      }
      listBody.append(
        el(
          'div',
          { class: 'git-changes-empty pr-empty-state' },
          ghStatus.message ??
            (ghStatus.installed
              ? 'Sign in with `gh auth login` to load diffs and your open PRs.'
              : 'Install GitHub CLI (`gh`) to load diffs and your open PRs.'),
        ),
      )
    }

    // Free-text filter (issue #2482): narrows each group independently. A group
    // with no matches simply hides its header, same as the "no PRs at all" case
    // already did — only the count/emptiness check changes.
    const query = filterQuery.trim()
    const linkedPrs = query ? linkedPrsAll.filter((pr) => prMatchesFilter(pr, query)) : linkedPrsAll
    const repoPrs = query ? repoPrsAll.filter((pr) => prMatchesFilter(pr, query)) : repoPrsAll
    const otherPrs = query ? otherPrsAll.filter((pr) => prMatchesFilter(pr, query)) : otherPrsAll

    // A PR opened from a link, notification, or pop-out seed may be closed or
    // outside the workspace's open-PR pools. Keep the viewed PR in the list even
    // when the lazy "Your open PRs" section has not been expanded.
    const selectedKey = selectedPr && githubPrKey(selectedPr)
    const selectedVisible =
      selectedKey !== null &&
      (linkedPrs.some((pr) => githubPrKey(pr) === selectedKey) ||
        repoPrs.some((pr) => githubPrKey(pr) === selectedKey) ||
        (otherExpanded && otherPrs.some((pr) => githubPrKey(pr) === selectedKey)))
    const selectedSummary = selectedPr
      ? (prDetails ??
        prList.find((pr) => githubPrKey(pr) === selectedKey) ?? {
          ...selectedPr,
          title: placeholderPrTitle(selectedPr.number),
          url: `https://github.com/${selectedPr.owner}/${selectedPr.repo}/pull/${String(selectedPr.number)}`,
          state: 'OPEN' as const,
        })
      : null
    const viewingPr =
      selectedSummary && !selectedVisible && (!query || prMatchesFilter(selectedSummary, query))
        ? selectedSummary
        : null
    if (viewingPr && ghStatus?.authenticated) {
      const section = el('div', { class: 'git-changes-section' })
      section.append(el('div', { class: 'git-changes-section-title' }, 'Viewing'))
      section.append(renderPrRow(viewingPr, 'viewing'))
      listBody.append(section)
    }

    if (linkedPrs.length > 0) {
      ensureTitles(linkedPrs)
      const section = el('div', { class: 'git-changes-section' })
      section.append(
        el(
          'div',
          { class: 'git-changes-section-title' },
          `Related PRs · this thread (${String(linkedPrs.length)})`,
        ),
      )
      for (const pr of linkedPrs) section.append(renderPrRow(pr, 'linked'))
      listBody.append(section)
    }

    if (repoPrs.length > 0 && ghStatus?.authenticated) {
      ensureTitles(repoPrs)
      const firstRepoPr = at(repoPrs, 0)
      const slug = `${firstRepoPr.owner}/${firstRepoPr.repo}`
      const section = el('div', { class: 'git-changes-section' })
      section.append(
        el(
          'div',
          { class: 'git-changes-section-title', title: `Open pull requests in ${slug}` },
          `${slug} (${String(repoPrs.length)})`,
        ),
      )
      for (const pr of repoPrs) section.append(renderPrRow(pr, 'workspace'))
      listBody.append(section)
    }

    // "Your (other) open PRs" — collapsed by default and queried only on expand,
    // so we never spend a cross-repo search just to show a count.
    if (ghStatus?.authenticated) {
      const title =
        repoPrs.length > 0 || linkedPrs.length > 0 || viewingPr
          ? 'Your other open PRs'
          : 'Your open PRs'
      const section = el('div', { class: 'git-changes-section' })
      const header = el(
        'button',
        {
          type: 'button',
          class: 'git-changes-section-title pr-other-toggle',
          'aria-expanded': String(otherExpanded),
        },
        el(
          'span',
          { class: `pr-other-chevron${otherExpanded ? ' expanded' : ''}` },
          chevronRightIcon('ui-icon ui-icon-sm'),
        ),
        el('span', {}, title),
      )
      header.addEventListener('click', () => void toggleOther())
      section.append(header)
      if (otherExpanded) {
        if (otherLoading) {
          section.append(el('div', { class: 'git-changes-empty' }, 'Loading…'))
        } else if (otherPrs.length > 0) {
          ensureTitles(otherPrs)
          for (const pr of otherPrs) section.append(renderPrRow(pr, 'mine'))
        } else {
          section.append(
            el(
              'div',
              { class: 'git-changes-empty' },
              query ? 'No pull requests match' : 'No other open pull requests',
            ),
          )
        }
      }
      listBody.append(section)
    }

    // Global empty state: nothing in any *visible* group matched the filter. The
    // "other" section already explains a filtered-to-zero expansion inline above,
    // so skip this when that is the group currently on screen to avoid saying it
    // twice.
    const otherGroupShown = Boolean(ghStatus?.authenticated) && otherExpanded && !otherLoading
    if (query && linkedPrs.length === 0 && repoPrs.length === 0 && !viewingPr && !otherGroupShown) {
      listBody.append(
        el(
          'div',
          { class: 'git-changes-empty pr-empty-state pr-filter-empty' },
          'No pull requests match',
        ),
      )
    }
  }

  async function toggleOther(): Promise<void> {
    otherExpanded = !otherExpanded
    if (otherExpanded && !otherLoaded && !otherLoading) {
      otherLoading = true
      renderList()
      try {
        myPrs = (await api.gh.listMyOpenPrs()) ?? []
      } catch {
        myPrs = []
      }
      otherLoaded = true
      otherLoading = false
      prList = mergePrLists(linkedRefs, [workspacePrs, myPrs])
      syncWatch()
    }
    renderList()
  }

  function isStillSelected(ref: PrRef): boolean {
    return (
      selectedPr != null &&
      selectedPr.owner === ref.owner &&
      selectedPr.repo === ref.repo &&
      selectedPr.number === ref.number
    )
  }

  /**
   * Reload a PR's details after a lifecycle action, or a re-pick from local
   * review, without the heavier selectPr(): keep the tab, the file, and the
   * existing details (and therefore the action buttons and the outcome status
   * line) if the reload fails, and bail if the user has since selected a
   * different PR so we never render one PR's data into another's view.
   */
  async function refreshDetailsAfterAction(ref: PrRef): Promise<void> {
    if (!isStillSelected(ref)) return
    let fresh: GhPrDetails | null
    try {
      fresh = await api.gh.prDetails(ref.owner, ref.repo, ref.number)
    } catch {
      fresh = null
    }
    if (!isStillSelected(ref)) return
    if (fresh) {
      prDetails = fresh
      rememberPrTitle(fresh, fresh.title, fresh.isDraft, fresh.state, prHasMergeConflicts(fresh))
      const row = prList.find((pr) => githubPrKey(pr) === githubPrKey(fresh))
      if (row) {
        row.title = fresh.title
        row.state = fresh.state
      }
      renderList()
    }
    renderMeta()
    renderSections()
  }

  /** A PR lifecycle action button: confirm → invoke → show outcome → refresh. */
  function actionButton(
    label: string,
    confirmMessage: string,
    run: (ref: PrRef) => Promise<PrActionResult>,
    confirmation: 'dialog' | 'inline' = 'dialog',
  ): HTMLButtonElement {
    const btn = el(
      'button',
      { type: 'button', class: 'ui-btn ui-btn-secondary ui-btn-compact pr-action-btn' },
      label,
    )
    let armedRef: PrRef | null = null
    let cancel: HTMLButtonElement | null = null
    const resetInline = (): void => {
      armedRef = null
      cancel?.remove()
      cancel = null
      btn.textContent = label
      btn.removeAttribute('aria-label')
      btn.removeAttribute('data-tooltip')
    }
    const cancelOnEscape = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || !armedRef) return
      event.preventDefault()
      event.stopPropagation()
      resetInline()
      btn.focus()
    }
    btn.addEventListener('keydown', cancelOnEscape)
    btn.addEventListener('click', () => {
      const ref = selectedPr
      if (!ref) return
      if (confirmation === 'inline') {
        if (!armedRef) {
          armedRef = ref
          btn.textContent = `Confirm ${label.toLowerCase()}`
          btn.setAttribute('aria-label', confirmMessage)
          btn.setAttribute('data-tooltip', confirmMessage)
          cancel = el(
            'button',
            { type: 'button', class: 'ui-btn ui-btn-ghost ui-btn-compact pr-action-cancel' },
            'Cancel',
          )
          cancel.addEventListener('click', () => {
            resetInline()
            btn.focus()
          })
          cancel.addEventListener('keydown', cancelOnEscape)
          btn.after(cancel)
          return
        }
        if (!isStillSelected(armedRef)) {
          resetInline()
          return
        }
        resetInline()
      }
      const menu = btn.closest('details')
      if (menu) menu.open = false
      void (async (): Promise<void> => {
        if (
          confirmation === 'dialog' &&
          !(await showConfirmDialog({ message: confirmMessage, confirmLabel: label }))
        )
          return
        for (const other of metaHost.querySelectorAll<HTMLButtonElement>('.pr-action-btn')) {
          other.disabled = true
        }
        let outcome: { text: string; ok: boolean }
        try {
          const result = await run(ref)
          outcome = { text: result.message, ok: result.ok }
        } catch (err) {
          outcome = { text: err instanceof Error ? err.message : 'Action failed', ok: false }
        }
        // Only surface the outcome if this PR is still the one on screen — a
        // mid-flight switch to another PR must not show this result there.
        if (!isStillSelected(ref)) return
        lastActionMessage = outcome
        await refreshDetailsAfterAction(ref)
      })()
    })
    return btn
  }

  function renderRelationships(): void {
    clear(relationshipsHost)
    if (!selectedPr) return
    const prKey = githubPrKey(selectedPr)
    const relationships = prRelationships
      ? renderPrThreadRelationships(
          prRelationships,
          (id) => {
            switchThread(store, id)
          },
          {
            expanded: relatedExpanded.get(prKey),
            onToggle: (expanded) => {
              relatedExpanded.set(prKey, expanded)
            },
          },
        )
      : el(
          'p',
          { class: 'pr-thread-empty', role: 'status' },
          relationshipError ? 'Thread relationships unavailable.' : 'Loading thread relationships…',
        )
    // Provenance belongs to the overview, not the other tabs' compact views.
    // Offline relationships remain available even without GitHub details. The
    // host itself carries no chrome, so hiding this (its only child) collapses
    // it to 0px rather than leaving a blank strip under the tab bar.
    relationships.hidden = prDetails !== null && activeSection !== 'overview'
    relationshipsHost.append(relationships)
  }

  function renderMeta(): void {
    clear(metaHost)
    renderRelationships()
    if (!selectedPr) return
    if (!prDetails) {
      metaHost.append(
        el(
          'div',
          { class: 'pr-viewer-title-row' },
          el(
            'h4',
            { class: 'pr-viewer-title' },
            `#${String(selectedPr.number)} ${selectedPr.owner}/${selectedPr.repo}`,
          ),
        ),
        el(
          'div',
          { class: 'pr-viewer-subtitle' },
          `https://github.com/${selectedPr.owner}/${selectedPr.repo}/pull/${String(selectedPr.number)}`,
        ),
      )
      return
    }
    const openBtn = el(
      'button',
      {
        type: 'button',
        class: 'ui-btn ui-btn-ghost ui-btn-compact pr-open-external-btn',
        'data-tooltip': 'Open this pull request on GitHub',
      },
      el('span', {}, 'GitHub'),
      externalLinkIcon('ui-icon ui-icon-sm'),
    )
    const prUrl = prDetails.url
    openBtn.addEventListener('click', () => {
      void api.shell.openExternal(prUrl)
    })

    // Spin off a fresh local thread about this PR (default checkout + PR URL in
    // the composer), distinct from jumping to an existing agent-owned thread.
    const newThreadBtn = el(
      'button',
      {
        type: 'button',
        class: 'ui-btn ui-btn-ghost ui-btn-compact pr-new-thread-btn',
        'data-tooltip': 'Open a new thread about this pull request',
      },
      el('span', {}, 'New thread'),
    )
    const discussPr = prDetails
    newThreadBtn.addEventListener('click', () => {
      startPrDiscussThread(store, discussPr)
      getPromptAttachmentHandlers()?.focusComposer?.()
    })

    const branch = el('div', { class: 'pr-viewer-subtitle' })
    const lifecycleIcon = el('span', {})
    applyPrStatus(lifecycleIcon, prDetails, knownChecks(prDetails) ?? 'no_checks')
    lifecycleIcon.classList.remove('pr-list-status')
    lifecycleIcon.classList.add('pr-viewer-status')
    const lifecycle =
      prDetails.state === 'OPEN'
        ? 'Open'
        : prDetails.state === 'MERGED'
          ? 'Merged'
          : prDetails.state === 'CLOSED'
            ? 'Closed'
            : 'Unknown'
    branch.append(el('span', { class: 'pr-lifecycle' }, lifecycleIcon, el('span', {}, lifecycle)))
    if (prDetails.headRefName && prDetails.baseRefName) {
      branch.append(
        el('code', {}, prDetails.headRefName),
        arrowRightIcon('ui-icon ui-icon-sm'),
        el('code', {}, prDetails.baseRefName),
      )
    }

    const badges = el('span', { class: 'pr-viewer-badges' })
    if (prDetails.isDraft) {
      badges.append(
        el(
          'span',
          {
            class: 'pr-badge pr-badge-draft',
            'data-tooltip': 'Draft — not ready for review or merge',
          },
          'Draft',
        ),
      )
    }
    if (prDetails.reviewDecision === 'APPROVED') {
      badges.append(
        el(
          'span',
          { class: 'pr-badge pr-badge-approved', 'data-tooltip': 'Approved by a reviewer' },
          'Approved',
        ),
      )
    }
    if (prDetails.autoMergeEnabled) {
      badges.append(
        el(
          'span',
          {
            class: 'pr-badge pr-badge-automerge',
            'data-tooltip': 'Auto-merge is on — merges itself once checks pass',
          },
          'Auto-merge',
        ),
      )
    }

    const overflow = el('details', { class: 'pr-more-actions' })
    const summary = el(
      'summary',
      {
        class: 'ui-btn ui-btn-secondary ui-btn-compact pr-more-toggle',
        'aria-label': 'More pull request actions',
        'data-tooltip': 'More pull request actions',
      },
      moreHorizontalIcon('ui-icon ui-icon-sm'),
    )
    const menu = el('div', { class: 'pr-actions-menu' })
    overflow.append(summary, menu)
    const actions = el('div', { class: 'pr-viewer-actions' }, newThreadBtn)
    if (prDetails.state === 'OPEN') {
      const ref = { owner: prDetails.owner, repo: prDetails.repo, number: prDetails.number }
      const isAuthor =
        !!ghStatus?.username &&
        prDetails.authorLogin?.toLowerCase() === ghStatus.username.toLowerCase()
      if (!isAuthor) {
        actions.append(
          actionButton('Approve', `Approve pull request #${String(ref.number)}?`, (r) =>
            api.gh.approvePr(r.owner, r.repo, r.number),
          ),
        )
      }
      const headSha = prDetails.headRefOid
      if (
        !prDetails.isDraft &&
        prDetails.mergeSupport?.merge &&
        headSha &&
        prDetails.mergeable === 'MERGEABLE' &&
        !['BLOCKED', 'BEHIND', 'UNKNOWN'].includes(
          prDetails.mergeStateStatus?.toUpperCase() ?? '',
        ) &&
        !prHasMergeConflicts(prDetails)
      ) {
        actions.append(
          actionButton(
            'Merge',
            `Merge pull request #${String(ref.number)} now?`,
            (r) => api.gh.mergePr(r.owner, r.repo, r.number, headSha),
            'inline',
          ),
        )
      }
      if (!prDetails.isDraft && !prDetails.autoMergeEnabled && prDetails.mergeSupport?.autoMerge) {
        actions.append(
          actionButton(
            'Merge when ready',
            `Merge #${String(ref.number)} when its requirements pass? This may merge immediately if it is ready.`,
            (r) => api.gh.enableAutoMerge(r.owner, r.repo, r.number),
          ),
        )
      }
      menu.append(
        actionButton('Rerun CI', `Re-run the failed CI runs for #${String(ref.number)}?`, (r) =>
          api.gh.rerunFailedRuns(r.owner, r.repo, r.number).then((result) => {
            if (result.ok) return result
            return { ...result, message: '', ok: true }
          }),
        ),
      )
      if (prDetails.isDraft)
        menu.append(
          actionButton('Mark ready', `Mark #${String(ref.number)} ready for review?`, (r) =>
            api.gh.markPrReady(r.owner, r.repo, r.number),
          ),
        )
    }
    if (menu.childElementCount) actions.append(overflow)
    newThreadBtn.addEventListener('click', () => {
      overflow.open = false
    })
    overflow.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || !overflow.open) return
      event.preventDefault()
      event.stopPropagation()
      overflow.open = false
      summary.focus()
    })

    const statusLine = el(
      'div',
      { class: 'pr-action-status', 'data-ok': String(lastActionMessage?.ok ?? true) },
      lastActionMessage?.text ?? '',
    )
    statusLine.hidden = !lastActionMessage

    metaHost.append(
      el(
        'div',
        { class: 'pr-viewer-repo-line' },
        el('span', {}, `${prDetails.owner}/${prDetails.repo}`),
        openBtn,
      ),
      el(
        'div',
        { class: 'pr-viewer-title-row' },
        el('h4', { class: 'pr-viewer-title' }, prDetails.title),
        el('span', { class: 'pr-viewer-number' }, `#${String(prDetails.number)}`),
      ),
      branch,
      badges,
      actions,
      statusLine,
    )
  }

  function renderDescription(): void {
    clear(descriptionHost)
    if (!prDetails?.body.trim()) {
      descriptionHost.hidden = true
      return
    }
    descriptionHost.hidden = activeSection !== 'overview'
    descriptionHost.innerHTML = renderMarkdown(prDetails.body)
    attachCodeBlockCopyButtons(descriptionHost)
    const stats = el(
      'div',
      { class: 'pr-description-meta' },
      el('span', {}, `${String(prDetails.changedFiles ?? prDetails.files.length)} files`),
      el('span', { class: 'pr-additions' }, `+${String(prDetails.additions ?? 0)}`),
      el('span', { class: 'pr-deletions' }, `−${String(prDetails.deletions ?? 0)}`),
    )
    descriptionHost.prepend(stats)
  }

  function renderSections(): void {
    clear(sectionsHost)
    activityHost.hidden = true
    if (!prDetails) return
    const sections: Array<{ key: PrDetailSection; label: string }> = [
      { key: 'overview', label: 'Overview' },
      { key: 'comments', label: 'Comments' },
      { key: 'checks', label: 'Checks' },
      { key: 'files', label: 'Files' },
    ]
    for (const section of sections) {
      const button = el(
        'button',
        {
          type: 'button',
          class: 'pr-detail-section',
          'data-section': section.key,
          'aria-pressed': String(activeSection === section.key),
        },
        el('span', {}, section.label),
      )
      const activity = prDetails.activity
      const count =
        section.key === 'files'
          ? prDetails.files.length
          : activity && !activity.error
            ? section.key === 'comments'
              ? activity.comments.length + activity.reviewThreads.length
              : section.key === 'checks'
                ? activity.checks.length
                : undefined
            : undefined
      if (count !== undefined) {
        const truncated =
          section.key === 'comments'
            ? (activity?.commentsTruncated ?? false) || (activity?.reviewThreadsTruncated ?? false)
            : section.key === 'checks'
              ? activity?.checksTruncated
              : false
        button.append(
          el('span', { class: 'pr-section-count' }, `${String(count)}${truncated ? '+' : ''}`),
        )
      }
      button.addEventListener('click', () => {
        activeSection = section.key
        renderMeta()
        clearDiff()
        renderDescription()
        renderFiles()
        renderSections()
      })
      sectionsHost.append(button)
    }
    descriptionHost.hidden = activeSection !== 'overview' || !prDetails.body.trim()
    filesHost.hidden = activeSection !== 'files'
    if (activeSection === 'comments' || activeSection === 'checks') {
      descriptionHost.hidden = true
      filesHost.hidden = true
      diffWrap.hidden = true
      emptyState.hidden = true
      activityHost.hidden = false
      renderPrActivity(
        activityHost,
        activeSection,
        prDetails.activity,
        (url) => {
          void api.shell.openExternal(url)
        },
        (check, headSha) => {
          if (!prDetails) return
          const pr = prDetails
          handToAgent(
            () => prCheckFixDraft(pr, check, headSha),
            () => startPrCheckFixThread(store, pr, check, headSha),
          )
        },
        {
          address: (threads) => {
            if (!prDetails || !threads.length) return
            const pr = prDetails
            handToAgent(
              () => prReviewThreadsFixDraft(pr, threads),
              () => startPrReviewThreadsFixThread(store, pr, threads),
            )
          },
          reply: (thread, body) =>
            writeReviewThread((ref) =>
              api.gh.replyToReviewThread(ref.owner, ref.repo, ref.number, thread.id, body),
            ),
          setResolved: (thread, resolved) =>
            writeReviewThread((ref) =>
              api.gh.setReviewThreadResolved(ref.owner, ref.repo, ref.number, thread.id, resolved),
            ),
          refresh: () => {
            if (selectedPr) void refreshDetailsAfterAction(selectedPr)
          },
          drafts: reviewReplyDrafts,
        },
      )
    }
  }

  /**
   * Run a review-thread write for the PR on screen. The thread view shows the
   * outcome and asks for a refresh on success; nothing is retried.
   */
  function writeReviewThread(
    write: (ref: PrRef) => Promise<PrActionResult>,
  ): Promise<PrActionResult> {
    const ref = selectedPr
    if (!ref)
      return Promise.resolve({
        ok: false,
        backend: 'cli',
        message: 'No pull request is selected.',
      })
    return write(ref)
  }

  /**
   * Send follow-up work to the thread that produced this PR, which already has
   * its checkout and context; with no such thread, open a new one with the
   * draft in the composer for the user to edit and send.
   */
  function handToAgent(draft: () => string, startThread: () => void): void {
    if (!prDetails) return
    const key = prRelationKey(prDetails)
    const producingThreadId = (prRelationships ?? threadLinks.get(key) ?? []).find((row) =>
      row.kinds.includes('produced'),
    )?.threadId
    if (producingThreadId) {
      switchThread(store, producingThreadId)
      void getPromptAttachmentHandlers()?.sendMessage?.(draft())
      return
    }
    startThread()
    getPromptAttachmentHandlers()?.focusComposer?.()
  }

  function renderFiles(): void {
    clear(filesHost)
    filesHost.classList.toggle('pr-viewer-files-fill', selectedFile === null)
    if (!prDetails || activeSection !== 'files') {
      filesHost.hidden = true
      return
    }
    filesHost.hidden = false
    filesHost.append(
      el('div', { class: 'pr-files-header' }, `Changed files (${String(prDetails.files.length)})`),
    )
    const list = el('div', { class: 'pr-files-list' })
    for (const file of prDetails.files) {
      const isSelected = selectedFile === file.path
      const row = el(
        'button',
        {
          type: 'button',
          class: `git-change-row pr-file-row${isSelected ? ' is-selected' : ''}`,
        },
        el(
          'span',
          { class: `git-change-status git-change-status-${file.status}` },
          STATUS_LABEL[file.status] ?? 'M',
        ),
        el('span', { class: 'git-change-path', title: file.path }, file.path),
        el(
          'span',
          { class: 'pr-file-stats' },
          el('span', { class: 'pr-additions' }, `+${String(file.additions)}`),
          el('span', { class: 'pr-deletions' }, `−${String(file.deletions)}`),
        ),
      )
      row.addEventListener('click', () => void selectFile(file.path))
      list.append(row)
    }
    filesHost.append(list)
  }

  function clearDiff(): void {
    selectRequestId++
    selectedFile = null
    diffWrap.hidden = true
    imageWrap.hidden = true
    clear(imageWrap)
    // With no file selected the diff area is dead space: let the description
    // take the full column instead of showing a "Select a changed file" prompt.
    const descriptionFills = activeSection === 'overview' && Boolean(prDetails?.body.trim())
    descriptionHost.classList.toggle('pr-viewer-description-fill', descriptionFills)
    emptyState.hidden =
      descriptionFills ||
      Boolean(
        prDetails &&
        (activeSection === 'comments' ||
          activeSection === 'checks' ||
          (activeSection === 'files' && prDetails.files.length > 0)),
      )
    if (!ghStatus && !prDetails) {
      // Nothing to select yet — the PR list itself is still loading.
      setInlineStatus(emptyState, 'pending', 'Loading pull requests…')
    } else {
      emptyState.textContent = prDetails
        ? activeSection === 'files'
          ? 'No changed files'
          : 'No description provided'
        : 'Select a pull request'
    }
    if (diffEditor) disposeDiffModels(diffEditor)
  }

  async function selectFile(path: string): Promise<void> {
    if (!selectedPr) return
    const requestId = ++selectRequestId
    selectedFile = path
    descriptionHost.classList.remove('pr-viewer-description-fill')
    renderFiles()
    const diff = await api.gh.prFileDiff(selectedPr.owner, selectedPr.repo, selectedPr.number, path)
    if (requestId !== selectRequestId || selectedFile !== path) return
    if (!diff) {
      emptyState.hidden = false
      emptyState.textContent = 'Could not load diff'
      diffWrap.hidden = true
      imageWrap.hidden = true
      return
    }
    diffLoadQueue = diffLoadQueue
      .catch(() => undefined)
      .then(async () => {
        if (requestId !== selectRequestId || selectedFile !== path) return
        emptyState.hidden = true
        if (isImageDiff(diff)) {
          diffWrap.hidden = true
          imageWrap.hidden = false
          if (diffEditor) disposeDiffModels(diffEditor)
          renderImageDiff(imageWrap, diff)
          return
        }
        imageWrap.hidden = true
        clear(imageWrap)
        diffWrap.hidden = false
        if (diff.deleted) {
          // Show a "deleted" badge instead of an empty diff for deleted files.
          clearDiff()
          descriptionHost.classList.remove('pr-viewer-description-fill')
          emptyState.hidden = false
          emptyState.textContent = 'File was deleted in this pull request'
          return
        }
        await setGitFileDiffModel(
          () => ensureDiffEditor(),
          monaco,
          diff,
          viewerRoot,
          () => requestId === selectRequestId && selectedFile === path,
        )
      })
    await diffLoadQueue
  }

  async function selectPr(ref: PrRef | GhPrSummary): Promise<void> {
    const requestId = ++detailsRequestId
    const sameAsCurrent =
      selectedPr?.owner === ref.owner &&
      selectedPr.repo === ref.repo &&
      selectedPr.number === ref.number
    // Switching PRs drops the previous action outcome; re-selecting the same PR
    // (after an action) keeps it so the message survives the details reload.
    if (!sameAsCurrent) {
      lastActionMessage = null
      activeSection = 'overview'
    }
    selectedPr = { owner: ref.owner, repo: ref.repo, number: ref.number }
    prRelationships = null
    relationshipError = false
    relationshipRequest++
    prDetails = null
    renderSections()
    await loadPrRelationships({
      owner: ref.owner,
      repo: ref.repo,
      number: ref.number,
      url: `https://github.com/${ref.owner}/${ref.repo}/pull/${String(ref.number)}`,
    })
    if (disposed || requestId !== detailsRequestId) return
    selectedFile = null
    renderList()

    if (!ghStatus?.installed || !ghStatus.authenticated) {
      renderMeta()
      renderDescription()
      renderFiles()
      clearDiff()
      emptyState.hidden = false
      emptyState.textContent = ghStatus?.installed
        ? 'Sign in with GitHub CLI to load pull request details.'
        : 'Install GitHub CLI to load pull request details.'
      return
    }

    renderMeta()
    renderDescription()
    renderFiles()
    clearDiff()
    emptyState.hidden = false
    emptyState.textContent = 'Loading pull request…'

    try {
      const details = await api.gh.prDetails(ref.owner, ref.repo, ref.number)
      if (requestId !== detailsRequestId) return
      prDetails = details
      // Keep the list row's title in sync: selecting a PR is also a title source
      // for chat-linked placeholders that never appeared in a listing pool.
      if (details?.title && details.title !== placeholderPrTitle(details.number)) {
        const key = githubPrKey(details)
        rememberPrTitle(
          details,
          details.title,
          details.isDraft,
          details.state,
          prHasMergeConflicts(details),
        )
        const row = prList.find((pr) => githubPrKey(pr) === key)
        if (row) {
          row.title = details.title
          row.state = details.state
          scheduleTitleRepaint()
        }
      }
    } catch (err) {
      if (requestId !== detailsRequestId) return
      emptyState.hidden = false
      const message = ipcErrorMessage(err, 'Could not load pull request')
      const ssoUrl = githubSamlAuthorizationUrl(message, ref.owner)
      if (ssoUrl) {
        emptyState.replaceChildren(
          el(
            'div',
            { class: 'pr-auth-error' },
            el('p', {}, `GitHub requires SSO authorization for ${ref.owner}.`),
            el(
              'button',
              { class: 'ui-btn ui-btn-primary pr-auth-button', type: 'button' },
              'Sign in with GitHub SSO',
            ),
            el('p', { class: 'pr-auth-hint' }, 'After authorizing, refresh pull requests.'),
          ),
        )
        emptyState
          .querySelector<HTMLButtonElement>('.pr-auth-button')
          ?.addEventListener('click', () => {
            if (requestId === detailsRequestId && isStillSelected(ref)) {
              void api.shell.openExternal(ssoUrl)
            }
          })
      } else if (isGithubSamlError(message)) {
        emptyState.textContent = `GitHub requires SSO authorization for ${ref.owner}. Open this pull request on GitHub to authorize access.`
      } else {
        emptyState.textContent = message
      }
      return
    }

    if (!prDetails) {
      emptyState.hidden = false
      emptyState.textContent = 'Pull request not found'
      return
    }

    renderMeta()
    renderDescription()
    renderFiles()
    clearDiff()
    renderSections()
    renderList()
    await loadPrRelationships()
  }

  function resetOther(): void {
    // A new listing context invalidates any in-flight CI fetches and the lazy
    // cross-repo list, which belongs to the previous workspace.
    ciGen++
    otherExpanded = false
    otherLoaded = false
    otherLoading = false
    myPrs = []
    checksCache.clear()
    checksInFlight.clear()
  }

  function syncWatch(): void {
    // Cadence lives in main (`github-list-watch.ts`) so a pop-out and the main
    // window share one timer, plus the process-wide HTTP/TTL caches.
    void api.gh.setListWatch(prsModeActive(store), otherLoaded)
  }

  type RefreshReason = 'manual' | 'poll' | 'event' | 'list'

  async function refresh(opts: { reason?: RefreshReason } = {}): Promise<void> {
    const reason = opts.reason ?? 'event'
    if (refreshInFlight && (reason === 'poll' || reason === 'list')) return
    refreshInFlight = true
    try {
      await refreshBody(reason)
    } finally {
      refreshInFlight = false
    }
  }

  async function refreshBody(reason: RefreshReason): Promise<void> {
    if (reason === 'manual') {
      await api.gh.invalidateReadCache()
      ciGen++
      checksCache.clear()
      checksInFlight.clear()
      // Allow title lookups to retry after the user explicitly refreshed — a
      // transient failure (rate limit, blip) should not stick for the session.
      titleAttempted.clear()
      titleInFlight.clear()
      titleGen++
    } else if (reason === 'poll') {
      for (const [key, state] of checksCache) {
        if (state === 'pending') checksCache.delete(key)
      }
    }

    const gen = ++agentLinksGen
    threadLinks = indexThreadLinks(store)
    // Independent IPCs: run them together instead of paying a serial round trip each.
    const [, status, entries] = await Promise.all([
      loadThreadRelationships(),
      api.gh.status(),
      // Agent links are local (no gh needed), so load them regardless of gh auth.
      api.gh.agentPrLinks().catch(() => [] as RemoteAgentPrIndexEntry[]),
    ])
    ghStatus = status
    if (gen !== agentLinksGen) return
    agentLinks = indexAgentLinksByPrKey(entries)
    linkedRefs = collectLinkedPrs(store)
    if (!ghStatus.installed || !ghStatus.authenticated) {
      workspacePrs = []
      prList = linkedRefs.map((ref) => ({
        ...ref,
        title: placeholderPrTitle(ref.number),
        url: `https://github.com/${ref.owner}/${ref.repo}/pull/${String(ref.number)}`,
        state: 'OPEN',
      }))
      renderList()
      // With chat-linked rows to list, renderList() leaves the viewer alone, so
      // it would keep the cold-start "Loading pull requests…" status forever.
      if (!selectedPr) renderGhUnavailableViewer()
      return
    }

    // Only the workspace repo's open PRs (plus chat-linked ones) are fetched up
    // front; the cross-repo "your PRs" list is loaded lazily when expanded, and
    // re-fetched here once it has been opened so a poll doesn't collapse it.
    workspacePrs = await api.gh.listWorkspaceOpenPrs().catch(() => [] as GhPrSummary[])
    if (gen !== agentLinksGen) return
    if (otherLoaded) {
      try {
        myPrs = (await api.gh.listMyOpenPrs()) ?? []
      } catch {
        myPrs = []
      }
      if (gen !== agentLinksGen) return
    }
    prList = mergePrLists(linkedRefs, [workspacePrs, myPrs])
    renderList()

    // A poll keeps the selection; a picker listing never makes one.
    if (reason === 'poll' || reason === 'list') return

    const openTarget = pendingOpen
    pendingOpen = null
    if (openTarget) {
      await selectPr(openTarget)
      return
    }

    if (selectedPr) {
      await selectPr(selectedPr)
      return
    }

    if (linkedRefs.length > 0) {
      await selectPr(at(linkedRefs, 0))
      return
    }
    if (prList[0]) await selectPr(prList[0])
    else clearDiff()
  }

  refreshBtn.addEventListener('click', () => void refresh({ reason: 'manual' }))
  filterInput.addEventListener('input', () => {
    filterQuery = filterInput.value
    renderList()
  })
  filterInput.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return
    if (!filterQuery && !filterInput.value) return
    e.preventDefault()
    e.stopPropagation()
    filterQuery = ''
    filterInput.value = ''
    renderList()
    filterInput.focus()
  })

  const dismissActions = (event: PointerEvent): void => {
    const menu = metaHost.querySelector<HTMLDetailsElement>('.pr-more-actions[open]')
    if (menu && event.target instanceof Node && !menu.contains(event.target)) menu.open = false
  }
  document.addEventListener('pointerdown', dismissActions)
  const unbindWorkspaceLinks = bindWorkspaceLinkClicks(descriptionHost, store, api)
  const unbindBrowserLinks = bindBrowserLinkClicks(descriptionHost, store, api)
  const unbindActivityWorkspaceLinks = bindWorkspaceLinkClicks(activityHost, store, api)
  const unbindActivityBrowserLinks = bindBrowserLinkClicks(activityHost, store, api)
  const stopObservingLayout = observeDiffHostLayout(viewerRoot, () => diffEditor)

  let wasPrSubject = prsModeActive(store)
  const unsubs = [
    selectRightPanel(store, () => {
      const active = prsModeActive(store)
      if (active === wasPrSubject) return
      wasPrSubject = active
      const picked = pickedFromList
      pickedFromList = false
      syncWatch()
      // Leaving the PR subject only drops the row highlight; the list stays in the picker.
      if (!active) renderList()
      else if (picked && !pendingOpen) renderList()
      else void refresh()
    }),
    selectActiveWorkspace(store, () => {
      threadRelationshipRequest++
      activeThreadRelations = null
      relationshipRequest++
      prRelationships = null
      detailsRequestId++
      selectedPr = null
      prDetails = null
      renderMeta()
      renderDescription()
      renderFiles()
      renderSections()
      clearDiff()
      // Everything below belongs to the previous workspace; drop it so a stale
      // repo section, CI dot, or agent badge can't flash before the refresh completes.
      workspacePrs = []
      prList = []
      agentLinks = new Map()
      threadLinks = prsModeActive(store)
        ? indexThreadLinks(store)
        : new Map<string, PrThreadRelationship[]>()
      agentLinksGen++
      titleGen++
      titleInFlight.clear()
      // Shared PR titles are keyed by owner/repo#n and stay valid across workspaces.
      resetOther()
      // A different workspace's list is a fresh context; carrying a stale filter
      // over risks silently hiding every PR in it.
      filterQuery = ''
      filterInput.value = ''
      syncWatch()
      if (prsModeActive(store)) void refresh()
      else renderList()
    }),
    // The threads' PR links, titles and finished turns; not streaming,
    // hydration or other metadata that leaves every key unchanged.
    store.select(prPaneThreadsKey, (_next, prev) => {
      // Opening the pane runs its own full refresh (selectRightPanel above).
      if (prev === PR_PANE_INACTIVE || !prsModeActive(store)) return
      threadLinks = indexThreadLinks(store)
      linkedRefs = collectLinkedPrs(store)
      prList = mergePrLists(linkedRefs, [workspacePrs, myPrs])
      renderList()
      if (selectedPr) void loadPrRelationships()
      void loadThreadRelationships()
      // A run that just finished may have recorded a new agent↔PR link; pick it
      // up so the badge appears without waiting for a manual refresh. Guard the
      // async result against a workspace switch that lands while it's in flight.
      const gen = agentLinksGen
      void api.gh
        .agentPrLinks()
        .then((entries) => {
          if (gen !== agentLinksGen) return
          agentLinks = indexAgentLinksByPrKey(entries)
          renderList()
        })
        .catch(() => undefined)
    }),
    store.on('pr_open_requested', (owner, repo, number) => {
      pendingOpen = { owner, repo, number }
      if (prsModeActive(store)) void refresh()
    }),
    api.gh.onListsTick(() => {
      if (prsModeActive(store)) void refresh({ reason: 'poll' })
    }),
  ]

  renderList()
  clearDiff()
  // If PRs are already the active pane when we mount (a pop-out window, or a
  // restored layout), load immediately — the `*_changed` events that normally
  // trigger the first refresh may have fired before this pane existed. See #459.
  // One call only: a second overlapping refresh used to double every GitHub read.
  if (prsModeActive(store)) {
    syncWatch()
    void refresh()
  }

  const unregisterPopoutSeed = registerPopoutSeedHandlers('prs', {
    capture: () => ({ selectedPr, selectedFile }),
    apply: (seed) => {
      if (!seed || typeof seed !== 'object') return
      const next = seed as { selectedPr?: PrRef | null; selectedFile?: string | null }
      if (next.selectedPr) {
        pendingOpen = next.selectedPr
        if (prsModeActive(store)) void refresh()
      }
      if (next.selectedFile) selectedFile = next.selectedFile
    },
  })

  function loadList(): void {
    if (disposed || prsModeActive(store)) return
    void refresh({ reason: 'list' })
  }

  const destroy = (): void => {
    disposed = true
    document.removeEventListener('pointerdown', dismissActions)
    titleGen++
    if (titleRepaintTimer != null) {
      clearTimeout(titleRepaintTimer)
      titleRepaintTimer = null
    }
    titleRepaintQueued = false
    void api.gh.setListWatch(false, false)
    unregisterPopoutSeed()
    detailsRequestId++
    stopObservingLayout()
    unbindWorkspaceLinks()
    unbindBrowserLinks()
    unbindActivityWorkspaceLinks()
    unbindActivityBrowserLinks()
    unsubs.forEach((u) => {
      u()
    })
    diffEditor?.dispose()
    diffEditor = null
  }
  return Object.assign(destroy, { loadList })
}
