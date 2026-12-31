import type { AppStore } from '@shared/store/store.ts'
import type { ApiClient } from '../../preload/api.d.ts'
import type { OrphanProjectStore, Project, Thread } from '@shared/types'
import type { GithubPrRef } from '@shared/git/github-pr-url.ts'
import { transcriptMeta } from '@shared/store/transcript-state.ts'
import { unreadSideChatParents, withoutSideChats } from '@shared/threads/side-chat.ts'
import {
  createThread,
  getActiveThread,
  isBlankThread,
  openNewThread,
  markThreadRead,
  normalizeBlankThreads,
  setThreadDraftPrompt,
  switchThread,
} from '@shared/store/thread-helpers.ts'
import {
  loadThreads,
  projectThreadLoadRevision,
  flushProjectThreads,
  holdNavigation,
  saveNavigation,
  saveProjects,
  serializedSet,
  acceptRuntimeThreadMeta,
  invalidateProjectThreadLoads,
} from './persistence.ts'
import type { RendererStorageKey } from '@shared/storage-keys.ts'
import { resumePendingQueues } from './message-queue.ts'
import {
  captureProjectViewState,
  forgetProjectViewState,
  recordProjectViewState,
  resolveProjectViewState,
  type ProjectViewStateRegistry,
} from './project-view-state.ts'
import { showErrorToast } from '../views/toast.ts'
import { isConfirmationDeclined } from '../confirmation-declined.ts'
import { compactSidebarThread, type SidebarThread } from './sidebar-thread.ts'
import {
  adoptBackgroundThreads,
  carryRunningThreads,
  dropProjectBackgroundThreads,
} from './background-threads.ts'
import {
  WORKSPACE_CONNECTION_ERROR_PREFIX,
  WorkspaceConnectionError,
} from '@shared/workspace-connection-error.ts'
import { ProjectThreadCache } from './project-thread-cache.ts'
import { begin as perfBegin, mark as perfMark, perfOn } from '../perf.ts'

const uuid = (): string => globalThis.crypto.randomUUID()
const basename = (p: string): string => p.split('/').pop() ?? p

/** Sidebar / stored name for an SSH project — host label plus full remote path. */
export function formatSshProjectName(hostLabel: string, remotePath: string): string {
  return `${hostLabel}:${remotePath}`
}

/**
 * Label shown in the projects sidebar. SSH projects always include the remote
 * path so two folders that share a basename (e.g. `/srv/app` vs `/opt/app`)
 * do not both render as `host:app`.
 */
export function projectDisplayName(project: Project): string {
  if (!project.sshHost) return project.name
  const colon = project.name.indexOf(':')
  const label = colon > 0 ? project.name.slice(0, colon) : project.sshHost
  return formatSshProjectName(label, project.path)
}

/** Dedup key for local and SSH projects. */
export function projectDedupKey(sshHost: string | undefined, path: string): string {
  return `${sshHost ?? ''}\0${path}`
}

function findProjectByKey(
  projects: Project[],
  sshHost: string | undefined,
  path: string,
): Project | undefined {
  const key = projectDedupKey(sshHost, path)
  return projects.find((p) => projectDedupKey(p.sshHost, p.path) === key)
}

async function ensureSshConnected(api: ApiClient, hostId: string): Promise<void> {
  const states = await api.sshWorkspace.getStates()
  const state = states.find((s) => s.hostId === hostId)
  if (state?.status === 'connected') return
  await api.sshWorkspace.connect(hostId)
}

export const SIDEBAR_THREADS_PAGE_SIZE = 10

export interface SidebarThreadPagination {
  visibleThreads: SidebarThread[]
  visibleCount: number
  hasMore: boolean
}

/** Limit sidebar thread rows; expand the window when the active thread falls outside it. */
export function paginateSidebarThreads(
  threads: SidebarThread[],
  visibleLimit: number,
  activeThreadId: string | null | undefined,
): SidebarThreadPagination {
  const total = threads.length
  let visibleCount = Math.min(visibleLimit, total)

  if (activeThreadId) {
    const index = threads.findIndex((t) => t.id === activeThreadId)
    if (index >= visibleCount) {
      visibleCount = Math.min(
        Math.ceil((index + 1) / SIDEBAR_THREADS_PAGE_SIZE) * SIDEBAR_THREADS_PAGE_SIZE,
        total,
      )
    }
  }

  return {
    visibleThreads: threads.slice(0, visibleCount),
    visibleCount,
    hasMore: visibleCount < total,
  }
}

/**
 * In-memory thread lists for sidebar display before a workspace switch finishes.
 *
 * The active project's entry aliases the store's own array, so it costs nothing.
 * Every other entry is compacted (see {@link compactSidebarThread}): a project
 * you have switched away from keeps its sidebar rows but not its transcripts,
 * which is all the sidebar reads. Recently viewed conversations live separately
 * in the bounded resident cache, so sidebar lifetime does not pin transcripts.
 */
const threadCache = new Map<string, SidebarThread[]>()
const residentThreads = new ProjectThreadCache()
/**
 * The metadata revision the active project's list was read at. Main can write
 * the visible project (an archive, an automation run) without that reaching
 * this list, so a snapshot taken on leaving keeps the revision it reflects.
 */
let activeListRevision: { projectId: string; revision: number } | null = null

// Each selection publishes a new list revision object, even on A → B → A
// with unchanged metadata. A project id or revision number alone can repeat.
function captureSelection(store: AppStore, id: string): () => boolean {
  const selection = activeListRevision
  return () => activeListRevision === selection && store.getState().activeProjectId === id
}

function reflectedRevision(api: ApiClient, projectId: string): number {
  return activeListRevision?.projectId === projectId
    ? activeListRevision.revision
    : projectThreadLoadRevision(api, projectId)
}
/** Which project's cache entry is the live alias, and so the one still to compact. */
let liveCacheProjectId: string | null = null
/** Per-project right-panel view state, so switching projects restores panel visibility. */
const projectViewState: ProjectViewStateRegistry = new Map()
let switchGeneration = 0

/**
 * The switch currently activating a project, if any. Held so a later click can
 * cancel it: bumping {@link switchGeneration} stops `finishActivate` applying
 * its state, but a switch that has already dispatched `workspace.set` has moved
 * the *main* process off the project the renderer is still showing, and that has
 * to be put back.
 */
interface PendingSwitch {
  gen: number
  projectId: string
  /** Whether main / config were already told about the target project. */
  dispatched: boolean
}
let pendingSwitch: PendingSwitch | null = null

/**
 * Forget the in-flight switch and lift its hold on persisted navigation (see
 * {@link holdNavigation}), so a write that puts the outgoing project back — a
 * cancel, an abort — is not dropped.
 */
function clearPendingSwitch(): void {
  pendingSwitch = null
  holdNavigation(null)
}

type ActivationWaiter = { resolve: () => void; reject: (err: Error) => void }
const activationWaiters = new Map<string, Set<ActivationWaiter>>()

function settleActivationWaiter(projectId: string, error?: Error): void {
  const waiters = activationWaiters.get(projectId)
  if (!waiters) return
  activationWaiters.delete(projectId)
  for (const waiter of waiters) {
    if (error) waiter.reject(error)
    else waiter.resolve()
  }
}

/**
 * Retire the in-flight switch — applied, superseded or abandoned — and release
 * anything awaiting it. Every one of those endings has to settle the waiter:
 * `activateAndWait` callers (File ▸ Open Folder, new project, relocate, orphan
 * recovery) otherwise await a promise that can never resolve, and boot chains
 * `ensureLayout` off that promise, so the whole layout — transcript included —
 * never mounts.
 */
function endSwitch(gen: number, projectId: string): void {
  if (pendingSwitch?.gen !== gen) return
  clearPendingSwitch()
  settleActivationWaiter(projectId)
}

/** A newer switch is taking over: release the previous one's waiter. */
function supersedePendingSwitch(): void {
  if (!pendingSwitch) return
  const superseded = pendingSwitch
  clearPendingSwitch()
  settleActivationWaiter(superseded.projectId)
}

export function getSidebarThreads(store: AppStore, projectId: string): SidebarThread[] {
  const { activeProjectId, threads } = store.getState()
  // Called per branch (rather than on a `Thread[] | SidebarThread[]` union) so each
  // call infers its own element type instead of collapsing to `Thread`, which would
  // reject the `SidebarThread` branch for lacking `Thread`-only fields like `usage`.
  const list =
    projectId === activeProjectId
      ? withoutSideChats(threads)
      : withoutSideChats(threadCache.get(projectId) ?? [])
  // Archived threads stay in the project store / on disk but leave the sidebar.
  // Side chats are hidden by default too: they are listed beside their parent in
  // the Side chat panel, and an unread one rolls up to the parent's row dot.
  return list.filter((t) => t.archivedAt == null)
}

const sideChatUnreadCache = new WeakMap<object, Set<string>>()

/**
 * Threads of the active project with an unread side chat. Other projects' lists
 * are compacted sidebar rows, which carry the link but are not scanned here.
 */
export function getSideChatUnreadParents(store: AppStore, projectId: string): Set<string> {
  const { activeProjectId, threads } = store.getState()
  if (projectId !== activeProjectId) return new Set()
  const cached = sideChatUnreadCache.get(threads)
  if (cached) return cached
  const parents = unreadSideChatParents(threads)
  sideChatUnreadCache.set(threads, parents)
  return parents
}

/**
 * The thread that answers for `threadId` when it needs the user: a side chat's
 * parent, because the side chat itself is hidden from the sidebar and is never
 * the active thread. An ordinary thread, and a side chat whose parent is not in
 * the same project list (so it is listed itself), answer for themselves.
 * Background projects are resolved from their cached sidebar rows.
 */
export function attentionThreadId(store: AppStore, threadId: string): string {
  for (const list of [store.getState().threads, ...threadCache.values()]) {
    const thread = list.find((t) => t.id === threadId)
    if (!thread) continue
    const parentId = thread.sideChat?.parentThreadId
    return parentId !== undefined && list.some((t) => t.id === parentId) ? parentId : threadId
  }
  return threadId
}

/**
 * The thread whose `propose_thread` offer started `threadId`, while both are
 * listed in the active project; otherwise null. Accepting an offer starts the
 * new thread in the background and leaves the user on the offering thread
 * (#4112), so that is where the new thread's prompts can reach them. Unlike a
 * side chat, a proposed thread keeps its own sidebar row, so this never
 * redirects its attention bell. Only the active project is searched: the
 * offering thread can only host a prompt while it is the one on screen.
 */
export function proposingThreadId(store: AppStore, threadId: string): string | null {
  const threads = store.getState().threads
  const proposerId = threads.find((t) => t.id === threadId)?.proposedBy?.threadId
  return proposerId !== undefined &&
    proposerId !== threadId &&
    threads.some((t) => t.id === proposerId)
    ? proposerId
    : null
}

/**
 * Everything {@link attentionThreadId} and {@link proposingThreadId} read from
 * the active project's threads, as one comparable key: each thread's side-chat
 * parent and proposer. A prompt's showability changes only when this, or the
 * active thread, does; renames and turns leave it alone.
 */
export const threadRelationsKey = (() => {
  let lastThreads: readonly Thread[] | null = null
  let lastKey = ''
  return (threads: readonly Thread[]): string => {
    if (threads === lastThreads) return lastKey
    lastThreads = threads
    lastKey = threads
      .map((t) => `${t.id}<${t.sideChat?.parentThreadId ?? ''}<${t.proposedBy?.threadId ?? ''}`)
      .join('\n')
    return lastKey
  }
})()

/** An archive completed after the user switched to another project. */
export function archiveCachedSidebarThread(
  projectId: string,
  threadId: string,
  archivedAt: number,
): void {
  residentThreads.delete(projectId)
  const cached = threadCache.get(projectId)
  if (!cached) return
  threadCache.set(
    projectId,
    cached.map((thread) => (thread.id === threadId ? { ...thread, archivedAt } : thread)),
  )
}

/** Apply PR-link discovery to sidebar rows retained from a previously active project. */
export function applyCachedSidebarPrRefs(
  projectId: string,
  refs: readonly { threadId: string; prRefs: GithubPrRef[] }[],
): boolean {
  const cached = threadCache.get(projectId)
  if (!cached) return false
  const byThread = new Map(refs.map(({ threadId, prRefs }) => [threadId, prRefs]))
  if (!cached.some((thread) => byThread.has(thread.id))) return false
  residentThreads.update(projectId, (thread) => {
    const prRefs = byThread.get(thread.id)
    return prRefs ? { ...thread, prRefs } : thread
  })
  threadCache.set(
    projectId,
    cached.map((thread) => {
      const prRefs = byThread.get(thread.id)
      return prRefs ? { ...thread, prRefs } : thread
    }),
  )
  return true
}

export function isProjectSwitchInFlight(store: AppStore, projectId: string): boolean {
  const { activeProjectId, expandedProjectId, workspaceRoot } = store.getState()
  if (expandedProjectId === projectId && activeProjectId !== projectId) return true
  // On launch, activeProjectId is restored from persisted state before
  // restoreProject() finishes opening the workspace and loading its threads
  // (main.ts mounts the panel without waiting for that to complete). Treat
  // that window as in-flight too, so the sidebar shows "Loading…" instead of
  // an empty thread list while a large project's threads load in the background.
  return activeProjectId === projectId && !workspaceRoot
}

function isListedProject(store: AppStore, projectId: string): boolean {
  return store.getState().projects.some((project) => project.id === projectId)
}

function cacheThreads(projectId: string, threads: Thread[]): void {
  // A different project is taking over the live entry — compact the outgoing one
  // so its transcripts stop being reachable from here.
  if (liveCacheProjectId !== null && liveCacheProjectId !== projectId) {
    const outgoing = threadCache.get(liveCacheProjectId)
    if (outgoing) threadCache.set(liveCacheProjectId, outgoing.map(compactSidebarThread))
  }
  liveCacheProjectId = projectId
  threadCache.set(projectId, threads)
}

/**
 * Read the thread titles of every project the session has not opened, so the
 * sidebar and Activity can list them without a switch. Metadata only (the same
 * rows a switch would cache, compacted), one project at a time so a large
 * profile never competes with the active project's own load. Skips the active
 * project, SSH projects (reading them needs a connection) and anything already
 * cached, and never replaces an entry a switch filled in meanwhile.
 */
export async function preloadSidebarThreads(store: AppStore, api: ApiClient): Promise<void> {
  const pending = store
    .getState()
    .projects.filter((project) => !project.sshHost && !project.missing)
    .map((project) => project.id)
  // A project removed while an earlier read was pending must not be read or cached.
  const unwanted = (id: string): boolean =>
    id === store.getState().activeProjectId ||
    threadCache.has(id) ||
    !store.getState().projects.some((project) => project.id === id)
  for (const id of pending) {
    if (unwanted(id)) continue
    let loaded: Thread[]
    try {
      loaded = await loadThreads(api, id)
    } catch {
      // One unreadable project must not hide the rest; a switch still loads it.
      continue
    }
    if (unwanted(id)) continue
    threadCache.set(id, loaded.map(compactSidebarThread))
    residentThreads.remember(id, loaded, projectThreadLoadRevision(api, id))
    store.emit('sidebar_threads_loaded')
  }
}

/** Keep the sidebar cache aligned with the active workspace thread list. */
export function attachProjectThreadCache(store: AppStore): () => void {
  return store.on('threads_changed', () => {
    const { activeProjectId, threads } = store.getState()
    if (activeProjectId && isListedProject(store, activeProjectId)) {
      cacheThreads(activeProjectId, threads)
    }
  })
}

/**
 * Main rewrote a thread's history on disk (a bring-back from a Copse machine
 * copied its turns back): drop the transcript held here, so the open thread
 * reads it again and any other project reloads its list when next shown.
 */
export function reloadThreadFromDisk(
  store: AppStore,
  api: ApiClient,
  projectId: string,
  threadId: string,
): void {
  invalidateProjectThreadLoads(api, projectId)
  residentThreads.delete(projectId)
  const { activeProjectId, threads } = store.getState()
  if (activeProjectId !== projectId) return
  const thread = threads.find((item) => item.id === threadId)
  // A turn streaming into it holds what disk has and more.
  if (!thread || thread.messagesLoaded === false || thread.status === 'running') return
  store.setState({
    threads: threads.map((item) =>
      item.id === threadId ? { ...item, messages: [], messagesLoaded: false } : item,
    ),
  })
  store.emit('threads_changed')
}

/** Refresh main-owned checkout state after cleanup without replacing local edits. */
export async function refreshProjectThreadWorktrees(
  store: AppStore,
  api: ApiClient,
  projectId: string,
): Promise<void> {
  invalidateProjectThreadLoads(api, projectId)
  let revision: number
  let loaded: Thread[]
  do {
    revision = projectThreadLoadRevision(api, projectId)
    loaded = await api.threads.loadProject(projectId)
  } while (
    isListedProject(store, projectId) &&
    revision !== projectThreadLoadRevision(api, projectId)
  )
  if (!isListedProject(store, projectId)) return
  const byId = new Map(loaded.map((thread) => [thread.id, thread]))
  function refreshed<T extends { id: string; worktree?: Thread['worktree'] }>(thread: T): T {
    const latest = byId.get(thread.id)
    if (!latest || JSON.stringify(latest.worktree) === JSON.stringify(thread.worktree))
      return thread
    const next = { ...thread }
    if (latest.worktree) next.worktree = latest.worktree
    else delete next.worktree
    return next
  }
  const runtime = (thread: Thread): Thread => {
    const next = refreshed(thread)
    if (next !== thread) acceptRuntimeThreadMeta(projectId, next, transcriptMeta(thread))
    return next
  }
  const state = store.getState()
  const threads = state.activeProjectId === projectId ? state.threads.map(runtime) : state.threads
  const backgroundThreads = state.backgroundThreads.map((entry) => {
    if (entry.projectId !== projectId) return entry
    const thread = runtime(entry.thread)
    return thread === entry.thread ? entry : { ...entry, thread }
  })
  store.setState({ threads, backgroundThreads })
  const cached = threadCache.get(projectId)
  if (state.activeProjectId === projectId) cacheThreads(projectId, threads)
  else if (cached) threadCache.set(projectId, cached.map(refreshed))
  store.emit('sidebar_threads_loaded')
}

/** Main guards root commits; dependent IPC waits for the latest selection. */
async function setWorkspaceForSelection(
  api: ApiClient,
  path: string,
  sshHost?: string,
): Promise<boolean> {
  try {
    await api.workspace.set(path, sshHost)
    return true
  } catch (error) {
    const message = error instanceof Error ? error.message : ''
    const connectionError = message.indexOf(WORKSPACE_CONNECTION_ERROR_PREFIX)
    if (connectionError >= 0) {
      throw new WorkspaceConnectionError(
        message.slice(connectionError + WORKSPACE_CONNECTION_ERROR_PREFIX.length),
        { cause: error },
      )
    }
    return false
  }
}

/**
 * Abandon the switch still in flight and undo whatever it already dispatched, so
 * main and config agree with the project the user is staying on.
 *
 * Clicking the project you are already on while a switch to another one is still
 * running used to simply return, leaving that switch to finish behind the user's
 * back: it pointed main at the other project's root, persisted it as the
 * selected project, and compacted the live sidebar thread cache before finally
 * bailing at its own expanded-project guard. The renderer was then showing one
 * project while everything main serves — the file tree, git, terminals, the next
 * run's working directory — belonged to another, and the next launch reopened
 * the project that was cancelled.
 */
function cancelPendingSwitch(store: AppStore, api: ApiClient): void {
  const cancelled = pendingSwitch
  if (!cancelled || cancelled.projectId === store.getState().activeProjectId) return
  clearPendingSwitch()
  switchGeneration += 1
  settleActivationWaiter(cancelled.projectId)
  // Nothing to undo — and no IPC round trip to spend — if it never got that far.
  if (!cancelled.dispatched) return
  const { activeProjectId, projects } = store.getState()
  const active = projects.find((p) => p.id === activeProjectId)
  if (!active) return
  // Main rejects superseded root commits; navigation writes share a per-key
  // chain. The project being kept therefore wins both, even if the cancelled
  // workspace is still connecting.
  void setWorkspaceForSelection(api, active.path, active.sshHost)
  void saveProjects(api, projects, active.id, store.getState().activeThreadId)
}

function abortProjectActivation(
  store: AppStore,
  id: string,
  gen: number,
  outgoingId: string | null,
  error: Error,
): void {
  if (gen !== switchGeneration) return
  if (pendingSwitch?.gen === gen) clearPendingSwitch()
  settleActivationWaiter(id, error)
  const revertExpanded = outgoingId ?? store.getState().activeProjectId
  if (revertExpanded) {
    store.setState({ expandedProjectId: revertExpanded })
  }
  store.emit('projects_changed')
}

/** Strip the `missing` flag from a project once its folder opens again. */
function clearMissing(project: Project): Project {
  if (!project.missing) return project
  const { missing: _missing, ...rest } = project
  return rest
}

/** Projects array with `id`'s `missing` flag cleared (identity-stable when unset). */
function projectsWithMissingCleared(projects: Project[], id: string): Project[] {
  if (!projects.some((p) => p.id === id && p.missing)) return projects
  return projects.map((p) => (p.id === id ? clearMissing(p) : p))
}

/**
 * Quarantine a project whose folder could not be opened instead of deleting it.
 * The entry stays in config (flagged `missing`) and its threads stay on disk, so
 * a transient failure — a wedged main process, an unmounted volume, a folder
 * that moved — never silently discards the project and its history (issue #997).
 * The sidebar surfaces it with a relocate action; a later successful open clears
 * the flag. Navigation (advancing the active project, reverting the sidebar) is
 * left to the caller, which differs between launch-restore and manual switch.
 */
async function markProjectMissing(store: AppStore, api: ApiClient, id: string): Promise<void> {
  const projects = store.getState().projects.map((p) => (p.id === id ? { ...p, missing: true } : p))
  store.setState({ projects })
  await saveProjects(
    api,
    projects,
    store.getState().activeProjectId,
    store.getState().activeThreadId,
  )
  store.emit('projects_changed')
}

/**
 * Remove a project from the sidebar / config only. Does not delete workspace
 * files on disk or the project's thread-store directory under ~/.copse.
 */
export async function removeProject(store: AppStore, api: ApiClient, id: string): Promise<void> {
  const state = store.getState()
  if (!state.projects.some((p) => p.id === id)) return

  forgetProjectViewState(projectViewState, id)
  threadCache.delete(id)
  residentThreads.delete(id)
  if (liveCacheProjectId === id) liveCacheProjectId = null
  // Completed carried entries can go now. Live ones remain reachable until
  // their final message/meta writes finish, then the agent controller releases
  // them — removing a sidebar row must not detach a running agent (#1841).
  dropProjectBackgroundThreads(store, id)

  const projects = state.projects.filter((p) => p.id !== id)
  const wasActive = state.activeProjectId === id
  const wasExpanded = (state.expandedProjectId ?? state.activeProjectId) === id

  if (!wasActive) {
    // Cancel an in-flight switch that was targeting this project, putting the
    // workspace back on the project that stays active.
    if (wasExpanded) cancelPendingSwitch(store, api)
    await saveProjects(api, projects, state.activeProjectId, state.activeThreadId)
    // A background preload can finish while persistence is pending and the
    // project is still listed. Discard that entry before removing its owner.
    threadCache.delete(id)
    store.setState({
      projects,
      expandedProjectId: wasExpanded ? state.activeProjectId : state.expandedProjectId,
    })
    store.emit('projects_changed')
    return
  }

  // Active project removed — switch to another, or clear the workspace UI.
  supersedePendingSwitch()
  switchGeneration += 1
  const next = projects[0] ?? null
  await saveProjects(api, projects, next?.id ?? null, null)

  if (!next) {
    store.setState({
      projects: [],
      activeProjectId: null,
      expandedProjectId: null,
      workspaceRoot: null,
      threads: [],
      activeThreadId: null,
      openFile: null,
      filesPaneOpen: false,
    })
    store.emit('projects_changed')
    store.emit('threads_changed')
    return
  }

  // Persist the trimmed list first, then activate the next project (which
  // flushes the outgoing active project's threads as part of the switch).
  store.setState({ projects })
  store.emit('projects_changed')
  await activateAndWait(store, api, next.id, next.path, next.sshHost)
}

function setExpandedProject(store: AppStore, id: string): void {
  store.setState({ expandedProjectId: id })
}

function expandProject(store: AppStore, id: string): void {
  setExpandedProject(store, id)
  store.emit('projects_changed')
}

// A newer side chat can lead the stored list while only its parent has a
// sidebar row. Keep orphaned side chats selectable just as the sidebar does.
function defaultProjectThreadId(threads: readonly Thread[]): string | null {
  const first = threads[0]
  if (!first?.sideChat) return first?.id ?? null
  return withoutSideChats(threads)[0]?.id ?? null
}

function applyProjectSelection(
  store: AppStore,
  api: ApiClient,
  id: string,
  path: string,
  loaded: Thread[],
  /** The metadata revision `loaded` reflects (see {@link activeListRevision}). */
  revision: number,
  pendingThreadId: string | null,
  outgoingId: string | null,
  outgoingThreads: Thread[],
): void {
  const endApply = perfBegin('switch:apply-state')
  // Live runs survive the switch: carry the outgoing project's running threads
  // into the background list so chunks keep applying and finalized messages
  // keep persisting, and fold any carried threads of the incoming project back
  // into its list (#1841).
  if (outgoingId && outgoingId !== id) {
    // The composer stayed editable while an uncached destination loaded.
    // Capture its final text while the outgoing thread still owns the store.
    if (store.getState().activeProjectId === outgoingId) store.emit('composer_draft_flush')
    // `outgoingThreads` was captured when activation began so the initial
    // persistence flush has a stable input. The agent can keep streaming while
    // workspace.set/loadProject are in flight, though, and those chunks replace
    // `state.threads` with fresher thread objects. Carry the live list at the
    // hand-off point or we would resurrect the stale pre-switch snapshot and
    // lose everything that landed during the switch window.
    const state = store.getState()
    const liveOutgoingThreads =
      state.activeProjectId === outgoingId ? state.threads : outgoingThreads
    if (liveOutgoingThreads !== outgoingThreads && isListedProject(store, outgoingId)) {
      // The outgoing conversation stayed editable while an uncached destination
      // loaded. Revisits and rollback read the resident snapshot, and autosave
      // stops reconciling the project here, so keep and persist this list.
      residentThreads.remember(
        outgoingId,
        liveOutgoingThreads,
        reflectedRevision(api, outgoingId),
        state.activeThreadId,
      )
      void flushProjectThreads(api, outgoingId, liveOutgoingThreads).catch((error: unknown) => {
        console.warn('[projects] could not persist the outgoing project:', error)
      })
    }
    carryRunningThreads(store, outgoingId, liveOutgoingThreads)
  }
  const merged = adoptBackgroundThreads(store, id, loaded)
  cacheThreads(id, merged)

  const activeThreadId =
    pendingThreadId && merged.some((t) => t.id === pendingThreadId)
      ? pendingThreadId
      : defaultProjectThreadId(merged)

  const view = resolveProjectViewState(projectViewState, id)
  store.setState({
    activeProjectId: id,
    expandedProjectId: id,
    workspaceRoot: path,
    threads: merged,
    activeThreadId,
    openFile: null,
    panelTab: view.panelTab,
    filesPaneOpen: view.filesPaneOpen,
    rightPanelMode: view.rightPanelMode,
    rightPanelSplitMode: view.rightPanelSplitMode,
    // Opening succeeded — lift any prior "folder missing" quarantine (#997).
    projects: projectsWithMissingCleared(store.getState().projects, id),
  })
  activeListRevision = { projectId: id, revision }
  if (activeThreadId) markThreadRead(store, activeThreadId)
  if (merged.length === 0) createThread(store)
  else normalizeBlankThreads(store)

  // Publish selection before persistence or workspace services finish. Cached
  // transcripts render now; workspace-dependent IPC waits in the preload.
  store.emit('projects_changed')
  store.emit('threads_changed')
  residentThreads.remember(id, store.getState().threads, revision, store.getState().activeThreadId)
  endApply({ threads: merged.length })
}

async function finishActivate(
  store: AppStore,
  api: ApiClient,
  id: string,
  path: string,
  sshHost: string | undefined,
  gen: number,
  outgoingId: string | null,
  outgoingThreads: Thread[],
  pendingThreadId: string | null,
  rollbackSelection: () => Promise<void> | undefined,
): Promise<void> {
  // DEBUG BRANCH: one span per project activation, split into the three things
  // it actually waits on — pointing main at the new root, reading that project's
  // threads off disk, and applying the result to the store. Which of the three
  // dominates is the whole question.
  const endActivate = perfBegin('switch:activate')
  perfMark('switch:start')
  if (gen !== switchGeneration) {
    endSwitch(gen, id)
    endActivate({ outcome: 'superseded' })
    return
  }

  // SSH enablement and connection checks run inside workspace:set in main,
  // behind the same IPC barrier. Cached history can render without awaiting them.

  // These operations touch independent stores. Start them together so dirty
  // outgoing metadata or config I/O does not sit in front of workspace
  // activation. Thread metadata is project-id scoped, so its read and display
  // also proceed independently of workspace services.
  const flushOutgoing = (): Promise<void> =>
    outgoingId && outgoingId !== id
      ? flushProjectThreads(api, outgoingId, outgoingThreads)
      : Promise.resolve()
  // Record the move before dispatching it: a cancel landing while these are in
  // flight has to know main and config were pointed at `id`, and put them back
  // (see cancelPendingSwitch). From here until the switch applies, the store
  // still names the outgoing project, so hold persisted navigation on `id`:
  // otherwise an autosave flush puts the outgoing project back, and the
  // project-scoped reads that refresh when the workspace is selected (the
  // roadmap pane) list the previous project's data.
  if (pendingSwitch?.gen === gen) {
    pendingSwitch.dispatched = true
    holdNavigation(id)
  }
  const projectsAtDispatch = store.getState().projects
  const persistSelection = saveProjects(api, projectsAtDispatch, id, pendingThreadId)
  const endWorkspace = perfBegin('switch:workspace-set')
  const workspaceOpened = setWorkspaceForSelection(api, path, sshHost)
  // Read before any load: a load retried past a newer revision only costs one
  // more reload later, while stamping a revision read afterwards could hide a write.
  const revision = projectThreadLoadRevision(api, id)
  const cached = residentThreads.get(id, revision)
  if (cached) {
    applyProjectSelection(
      store,
      api,
      id,
      path,
      cached,
      revision,
      pendingThreadId,
      outgoingId,
      outgoingThreads,
    )
  }
  // Publish the cached selection before reconciling outgoing metadata. Flush
  // in this turn so a rapid revisit cannot race a stale snapshot's writes.
  const flushed = flushOutgoing()
  const prepared = Promise.all([flushed, persistSelection, workspaceOpened])
  // A connection can fail while metadata is still loading. Observe the failure
  // now, and handle it below without an unhandled rejection in the meantime.
  void prepared.catch(() => undefined)
  if (!cached) {
    const endLoad = perfBegin('switch:load-threads')
    const loaded = await Promise.race([
      loadThreads(api, id),
      prepared.then(([, , opened]) => (opened ? new Promise<never>(() => undefined) : null)),
    ])
    endLoad({ threads: loaded?.length ?? 0 })
    // Cache only once this switch is the one being applied. `cacheThreads` makes
    // its project the live entry and compacts the previous one, so a superseded
    // switch caching here would strip the transcripts off the project that is
    // still on screen.
    if (gen !== switchGeneration || store.getState().expandedProjectId !== id) {
      endSwitch(gen, id)
      endActivate({ outcome: 'superseded' })
      return
    }
    if (loaded) {
      applyProjectSelection(
        store,
        api,
        id,
        path,
        loaded,
        revision,
        pendingThreadId,
        outgoingId,
        outgoingThreads,
      )
    }
  }
  const [, , opened] = await prepared
  endWorkspace({ opened })
  if (gen !== switchGeneration) {
    endSwitch(gen, id)
    endActivate({ outcome: 'superseded' })
    return
  }

  if (!opened) {
    if (store.getState().activeProjectId === id) {
      void rollbackSelection()
    } else {
      // Never displayed, so there is no transcript to roll back. The preload
      // still holds the rejected selection as its barrier until one succeeds,
      // so re-select the kept project or its file, Git and Roadmap calls fail.
      const kept = store.getState().projects.find((project) => project.id === outgoingId)
      if (kept) {
        void setWorkspaceForSelection(api, kept.path, kept.sshHost).catch((error: unknown) => {
          console.warn('[projects] could not re-select the kept workspace:', error)
        })
      }
    }
    // Quarantine rather than delete: flag the project missing and stay on the
    // project the user was already viewing (issue #997) — which means persisting
    // that project again, so lift the hold first.
    holdNavigation(null)
    await markProjectMissing(store, api, id)
    endActivate({ outcome: 'missing' })
    abortProjectActivation(
      store,
      id,
      gen,
      outgoingId,
      new Error(
        sshHost
          ? 'Could not open the remote workspace folder.'
          : 'Project folder could not be opened — relocate it from the sidebar.',
      ),
    )
    return
  }

  const isCurrent = captureSelection(store, id)
  const { projects, activeThreadId: appliedThreadId } = store.getState()
  // Rewrite the projects list only if the apply changed it (a cleared `missing`
  // flag, or an edit that landed mid-switch); otherwise record just the thread.
  await (projects === projectsAtDispatch
    ? saveNavigation(api, id, appliedThreadId)
    : saveProjects(api, projects, id, appliedThreadId))
  endSwitch(gen, id)
  endActivate({ outcome: 'ok', threads: store.getState().threads.length })
  void resumePendingQueues(store, api, isCurrent)
}

/** Function names (no paths) of the frames that led to `activate`, for the perf trace. */
function dispatchCallers(): string {
  const frames = (new Error().stack ?? '').split('\n').slice(3, 8)
  return frames.map((frame) => /at (?:async )?([^\s(]+)/.exec(frame)?.[1] ?? '?').join(' < ')
}

// Core project switch: expand the sidebar immediately, then persist threads,
// point the workspace at the new path, and load threads in the background.
function activate(
  store: AppStore,
  api: ApiClient,
  id: string,
  path: string,
  sshHost: string | undefined,
  pendingThreadId: string | null,
): void {
  // Publish the editor's draft before taking the outgoing persistence/cache
  // snapshot. A later composer switch may only find a carried running thread.
  if (store.getState().activeProjectId !== id) store.emit('composer_draft_flush')
  const { activeProjectId, activeThreadId, threads, expandedProjectId } = store.getState()
  // Already on this project — a click on it is a decision to stay, so any switch
  // still running to a different one is cancelled rather than left to land.
  if (activeProjectId === id) {
    if ((expandedProjectId ?? activeProjectId) !== id) expandProject(store, id)
    cancelPendingSwitch(store, api)
    return
  }

  expandProject(store, id)

  if (perfOn) {
    // Which caller asked, and whether it restarts a switch to the very same
    // project: a second dispatch for one click shows up as `restarts=true`.
    perfMark('switch:dispatch', {
      callers: dispatchCallers(),
      restarts: pendingSwitch?.projectId === id,
    })
  }
  if (pendingSwitch?.projectId === activeProjectId) supersedePendingSwitch()
  else cancelPendingSwitch(store, api)
  const gen = ++switchGeneration
  pendingSwitch = { gen, projectId: id, dispatched: false }
  const outgoingId = activeProjectId
  const outgoingThreads = threads
  const outgoingRevision = outgoingId === null ? 0 : reflectedRevision(api, outgoingId)
  // An outgoing project that was just removed (removeProject switching away
  // from it) must not be cached back in or have its view state recorded.
  if (outgoingId && isListedProject(store, outgoingId)) {
    cacheThreads(outgoingId, outgoingThreads)
    residentThreads.remember(outgoingId, outgoingThreads, outgoingRevision, activeThreadId)
    // Snapshot the outgoing project's panel visibility so switching back restores it.
    recordProjectViewState(projectViewState, outgoingId, captureProjectViewState(store.getState()))
  }

  const rollbackSelection = (): Promise<void> | undefined => {
    if (gen !== switchGeneration || store.getState().activeProjectId !== id || !outgoingId) return
    const outgoing = store.getState().projects.find((project) => project.id === outgoingId)
    if (!outgoing) return
    const abandoned = store.getState()
    residentThreads.remember(
      id,
      abandoned.threads,
      reflectedRevision(api, id),
      abandoned.activeThreadId,
    )
    // The user may have edited the visible conversation while activation was
    // pending. Preserve those edits even when workspace services fail later.
    void flushProjectThreads(api, id, abandoned.threads).catch((error: unknown) => {
      console.warn('[projects] could not persist the interrupted selection:', error)
    })
    const restored = setWorkspaceForSelection(api, outgoing.path, outgoing.sshHost)
    applyProjectSelection(
      store,
      api,
      outgoingId,
      outgoing.path,
      // Includes edits made before an uncached destination took over the screen.
      residentThreads.get(outgoingId, outgoingRevision) ?? outgoingThreads,
      outgoingRevision,
      activeThreadId,
      id,
      store.getState().threads,
    )
    // Applying the outgoing list invalidates its original live-run query.
    // Recheck only once its workspace opens, and only for this selection.
    const isCurrent = captureSelection(store, outgoingId)
    return restored.then(
      (opened) => {
        if (opened && isCurrent()) void resumePendingQueues(store, api, isCurrent)
      },
      (error: unknown) => {
        console.warn('[projects] could not restore the outgoing workspace:', error)
      },
    )
  }

  void finishActivate(
    store,
    api,
    id,
    path,
    sshHost,
    gen,
    outgoingId,
    outgoingThreads,
    pendingThreadId,
    rollbackSelection,
  ).catch(async (error: unknown) => {
    if (gen !== switchGeneration) {
      endSwitch(gen, id)
      return
    }
    const restoring = rollbackSelection()
    // A failed load leaves the outgoing project in the store, even though main
    // and navigation already name the target. Queue restoration before another
    // switch can dispatch, then notify waiters only once those writes settle.
    holdNavigation(null)
    const state = store.getState()
    const active = state.projects.find((project) => project.id === state.activeProjectId)
    const root = active?.path ?? state.workspaceRoot
    await Promise.all([
      restoring ??
        (root ? setWorkspaceForSelection(api, root, active?.sshHost) : Promise.resolve()),
      saveNavigation(api, state.activeProjectId, state.activeThreadId),
    ]).catch((restoreError: unknown) => {
      console.warn('[projects] could not restore navigation after a failed switch:', restoreError)
    })
    const failure = error instanceof Error ? error : new Error(String(error))
    if (gen === switchGeneration) {
      abortProjectActivation(store, id, gen, state.activeProjectId, failure)
    } else {
      endSwitch(gen, id)
    }
    // activate is also fire-and-forget from sidebar clicks: do not create an
    // unhandled rejection. Awaiting callers receive the error through their waiter.
    console.warn('[projects] project activation failed:', failure)
  })
}

/** Open a fresh composer in the sidebar's chosen project (or the current one for All projects). */
export function openNewProjectThread(
  store: AppStore,
  api: ApiClient,
  projectId = store.getState().sidebarProjectFilterId ?? store.getState().activeProjectId,
): void {
  const state = store.getState()
  const project =
    state.projects.find((item) => item.id === projectId) ??
    state.projects.find((item) => item.id === state.activeProjectId)
  if (!project) return
  if (project.id === state.activeProjectId) {
    // Also cancel a switch still in flight to another project.
    switchProject(store, api, project.id)
    openNewThread(store)
    return
  }
  store.emit('composer_draft_flush')
  void activateAndWait(store, api, project.id, project.path, project.sshHost)
    .then(() => {
      // A cancelled/superseded activation must never open a thread in another project.
      if (store.getState().activeProjectId === project.id) openNewThread(store)
    })
    .catch((error: unknown) => {
      showErrorToast('Could not open a new thread in this project', error)
    })
}

/** Filtering an empty composer also chooses its destination, as in the Activity prototype. */
export function setSidebarProjectFilter(
  store: AppStore,
  api: ApiClient,
  projectId: string | null,
): void {
  store.setState({ sidebarProjectFilterId: projectId })
  const thread = getActiveThread(store)
  const activeProjectId = store.getState().activeProjectId
  if (thread && !isBlankThread(thread)) {
    // Filtering keeps this conversation in place, including when another
    // project's activation has already reached the main process.
    if (pendingSwitch && activeProjectId) switchProject(store, api, activeProjectId)
    return
  }
  if (projectId && projectId !== activeProjectId) {
    openNewProjectThread(store, api, projectId)
  } else if (activeProjectId) {
    // Staying on this project (including All projects) cancels a pending selection,
    // without replacing an unsent draft with another blank thread.
    switchProject(store, api, activeProjectId)
  }
}

export function switchProject(
  store: AppStore,
  api: ApiClient,
  id: string,
  pendingThreadId: string | null = null,
): void {
  const proj = store.getState().projects.find((p) => p.id === id)
  if (!proj) return
  activate(store, api, id, proj.path, proj.sshHost, pendingThreadId)
}

/**
 * Switch to project `id` and settle once that switch is over: applied, or
 * cancelled or superseded by another selection. Rejects when activation fails.
 * Check `activeProjectId` afterwards to tell an applied switch from the rest.
 */
export function switchProjectAndWait(store: AppStore, api: ApiClient, id: string): Promise<void> {
  const proj = store.getState().projects.find((p) => p.id === id)
  if (!proj) return Promise.resolve()
  return activateAndWait(store, api, id, proj.path, proj.sshHost)
}

/** Activate the existing project through the normal workspace/trust path for a phone submission. */
export async function activateMobileProject(
  store: AppStore,
  api: ApiClient,
  id: string,
): Promise<void> {
  const project = store.getState().projects.find((item) => item.id === id)
  if (!project || project.missing) throw new Error('Project unavailable on the desktop.')
  if (store.getState().activeProjectId === id) {
    cancelPendingSwitch(store, api)
    return
  }
  await activateAndWait(store, api, id, project.path, project.sshHost)
}

export function switchProjectThread(
  store: AppStore,
  api: ApiClient,
  projectId: string,
  threadId: string,
): void {
  const { activeProjectId, expandedProjectId } = store.getState()
  if (projectId === activeProjectId) {
    // Picking a thread in the project you are already on is also a decision to
    // stay. Cancel any switch still in flight and re-expand this project —
    // otherwise the sidebar keeps the other project open and its switch lands a
    // moment later, replacing the thread just chosen.
    cancelPendingSwitch(store, api)
    if (expandedProjectId !== projectId) expandProject(store, projectId)
    switchThread(store, threadId)
    return
  }
  switchProject(store, api, projectId, threadId)
}

// Register a folder as a project (dedup by path + sshHost) and switch to it.
export async function addProjectFromPath(
  store: AppStore,
  api: ApiClient,
  path: string,
): Promise<void> {
  const existing = findProjectByKey(store.getState().projects, undefined, path)
  let id: string
  if (existing) {
    id = existing.id
  } else {
    id = uuid()
    store.setState({ projects: [...store.getState().projects, { id, path, name: basename(path) }] })
  }
  return activateAndWait(store, api, id, path)
}

export async function addProjectFromRemotePath(
  store: AppStore,
  api: ApiClient,
  hostId: string,
  path: string,
): Promise<void> {
  const enabled = await api.settings.get('sshWorkspaceEnabled')
  if (enabled !== true) {
    throw new Error('Enable SSH workspaces in Settings → Machines before opening a remote folder.')
  }
  const canonical = await api.sshWorkspace.registerRoot(hostId, path)
  const existing = findProjectByKey(store.getState().projects, hostId, canonical)
  let id: string
  if (existing) {
    id = existing.id
  } else {
    id = uuid()
    const hosts = await api.sshWorkspace.listHosts()
    const host = hosts.find((h) => h.id === hostId)
    const label = host?.label ?? hostId
    store.setState({
      projects: [
        ...store.getState().projects,
        { id, path: canonical, name: formatSshProjectName(label, canonical), sshHost: hostId },
      ],
    })
  }
  return activateAndWait(store, api, id, canonical, hostId)
}

function activateAndWait(
  store: AppStore,
  api: ApiClient,
  id: string,
  path: string,
  sshHost?: string,
): Promise<void> {
  activate(store, api, id, path, sshHost, null)
  return waitForProjectActivation(store, id)
}

async function waitForProjectActivation(store: AppStore, projectId: string): Promise<void> {
  if (store.getState().activeProjectId === projectId && pendingSwitch?.projectId !== projectId)
    return
  await new Promise<void>((resolve, reject) => {
    const waiters = activationWaiters.get(projectId) ?? new Set<ActivationWaiter>()
    waiters.add({ resolve, reject })
    activationWaiters.set(projectId, waiters)
  })
}

async function quarantineAndRestoreNext(
  store: AppStore,
  api: ApiClient,
  id: string,
): Promise<void> {
  await markProjectMissing(store, api, id)
  const next = store.getState().projects.find((p) => p.id !== id && !p.missing)
  if (next) {
    // The thread list still belongs to the project just quarantined, and
    // `restoreProject` only replaces it several awaits later — a workspace open
    // and a thread-store read away, or never at all when it returns early on a
    // down SSH host. Leaving those threads paired with the incoming project id
    // is what produced `Thread "…" does not belong to project "…"`: anything
    // that reads the two together in that window gets a pair from two different
    // projects (#2484). Clear them here so the state is merely empty rather
    // than wrong; `restoreProject` fills all three in together.
    store.setState({
      activeProjectId: next.id,
      expandedProjectId: next.id,
      threads: [],
      activeThreadId: null,
    })
    await restoreProject(store, api, next.id)
    return
  }
  // Sent before the write that publishes it, as in restoreProject.
  const persisted = saveProjects(api, store.getState().projects, null, null)
  store.setState({
    activeProjectId: null,
    expandedProjectId: null,
    workspaceRoot: null,
    threads: [],
    activeThreadId: null,
  })
  await persisted
  store.emit('threads_changed')
}

// Restore a project on launch without re-creating threads it already has.
export async function restoreProject(
  store: AppStore,
  api: ApiClient,
  id: string,
  preferredThreadId: string | null = null,
): Promise<void> {
  const proj = store.getState().projects.find((p) => p.id === id)
  if (!proj) return
  if (proj.sshHost) {
    const enabled = await api.settings.get('sshWorkspaceEnabled')
    if (enabled !== true) return
    try {
      await ensureSshConnected(api, proj.sshHost)
    } catch {
      // Keep the project active so the SSH disconnect banner (Reconnect) can
      // surface. A down host is not a missing folder — quarantining here would
      // clear activeProjectId and hide that recovery path (#997 / ssh-titlebar).
      return
    }
  }
  // Thread-store reads are project-id scoped and independent from workspace
  // activation. Overlap them on launch; both can scale on an aged profile.
  const revision = projectThreadLoadRevision(api, id)
  const [workspaceOpened, loaded] = await Promise.all([
    setWorkspaceForSelection(api, proj.path, proj.sshHost),
    loadThreads(api, id),
  ])
  if (!workspaceOpened) {
    await quarantineAndRestoreNext(store, api, id)
    return
  }
  // Carried live runs of this project fold back in (#1841); a fresh launch has
  // none and this is the disk list unchanged.
  const merged = adoptBackgroundThreads(store, id, loaded)
  cacheThreads(id, merged)
  residentThreads.remember(id, merged, revision)
  activeListRevision = { projectId: id, revision }
  const isCurrent = captureSelection(store, id)
  const activeThreadId =
    preferredThreadId && merged.some((thread) => thread.id === preferredThreadId)
      ? preferredThreadId
      : defaultProjectThreadId(merged)
  // Opening succeeded — lift any prior quarantine on this project (#997).
  const projects = projectsWithMissingCleared(store.getState().projects, id)
  // Send navigation before publishing the selection. Views that select the
  // workspace read project stores as soon as `setState` lands, and preload holds
  // those reads behind a navigation write only once it is in flight; sent after,
  // a read could resolve against the project this window is leaving.
  //
  // Recording where we landed must not decide whether we render it. Letting
  // this write reject once skipped publishing, so a single refused IPC left a
  // window with its chrome up and no workspace in it. Persistence is
  // recoverable (the next save re-sends it); a blank window is not.
  const persisted = saveProjects(api, projects, id, activeThreadId).catch((error: unknown) => {
    console.warn(`[projects] could not persist the restored project ${id}:`, error)
  })
  store.setState({
    activeProjectId: id,
    expandedProjectId: id,
    workspaceRoot: proj.path,
    threads: merged,
    activeThreadId,
    projects,
  })
  if (activeThreadId) markThreadRead(store, activeThreadId)
  await persisted
  if (merged.length === 0) createThread(store)
  else normalizeBlankThreads(store)
  store.emit('projects_changed')
  store.emit('threads_changed')
  void resumePendingQueues(store, api, isCurrent)
}

// Starter prompt seeded into the composer when a new project is created, so
// the user lands on a "welcome to your new project" message rather than an
// empty box.
const NEW_PROJECT_STARTER_PROMPT =
  'Introduce this project: look at the AGENT.md and README.md, then suggest what we should build first. Prefer plan mode and ask me clarifying questions before making changes.'

/**
 * Scaffold a brand-new project: ask the user for a name and parent directory,
 * create the folder (AGENT.md + README.md + git init) via the main process,
 * register + activate it, then open a fresh thread pre-seeded with a starter
 * prompt. Returns true if a project was created.
 */
export async function createNewProject(store: AppStore, api: ApiClient): Promise<boolean> {
  const { openNewProjectDialog } = await import('../views/new-project-dialog.ts')
  const inferred = lastProjectDirectory(store)
  const home = await api.workspace.getHomeDirectory()
  const parentDir = inferred !== '' ? inferred : home
  const picked = await openNewProjectDialog(api, parentDir)
  if (!picked) return false
  // Scaffolding rejects on ordinary user mistakes ("Folder already exists and is
  // not empty", an unwritable parent), and every call site fires this as a
  // floating promise — without this the dialog just closes and nothing happens.
  let root: string
  try {
    root = await api.workspace.createNewProject(picked.name, picked.parentDir)
  } catch (err: unknown) {
    showErrorToast('Could not create project', err)
    return false
  }
  await addProjectFromPath(store, api, root)
  // Activation creates a blank thread when the project has none; seed that new
  // thread (or, if one already existed, the active one) with the starter prompt.
  const state = store.getState()
  const threadId = state.activeThreadId ?? createThread(store)
  setThreadDraftPrompt(store, threadId, NEW_PROJECT_STARTER_PROMPT)
  void offerProjectTrust(api, root)
  return true
}

/**
 * Offer, once, to trust a local project the user just added themselves (Open
 * folder or New project). Trust stays off by default and is never granted without
 * this explicit yes: it is the gate for repo-shipped MCP servers, hooks and
 * instructions and for the shell auto-approval tiers, so an untrusted project
 * asks before every command. Declining leaves the project untrusted, and it is
 * not asked again on later opens. Settings → Sources can still trust it.
 */
async function offerProjectTrust(api: ApiClient, root: string): Promise<void> {
  try {
    if ((await api.workspace.get()) !== root || (await api.workspace.isTrusted())) return
    // Main owns the single confirmation and checks the expected root before
    // asking and again before granting trust.
    await api.workspace.setTrusted(true, root)
  } catch (err: unknown) {
    if (!isConfirmationDeclined(err)) showErrorToast('Could not trust project', err)
  }
}

/** Parent directory of the most recently created/opened local project, else home. */
function lastProjectDirectory(store: AppStore): string {
  const projects = store.getState().projects
  const last = projects[projects.length - 1]
  if (last && !last.sshHost && last.path) {
    const slash = last.path.lastIndexOf('/')
    if (slash > 0) return last.path.slice(0, slash)
  }
  return ''
}

export async function addProject(store: AppStore, api: ApiClient): Promise<boolean> {
  const path = await api.workspace.open()
  if (!path) return false
  const isNew = !findProjectByKey(store.getState().projects, undefined, path)
  await addProjectFromPath(store, api, path)
  if (isNew) void offerProjectTrust(api, path)
  return true
}

export async function addRemoteProject(store: AppStore, api: ApiClient): Promise<boolean> {
  const { openRemoteFolderDialog } = await import('../views/remote-folder-dialog.ts')
  const picked = await openRemoteFolderDialog(api, { projects: store.getState().projects })
  if (!picked) return false
  await addProjectFromRemotePath(store, api, picked.hostId, picked.path)
  return true
}

/**
 * Re-point a quarantined (or any) local project at a freshly chosen folder and
 * open it. The project id is unchanged, so its threads under
 * `~/.copse/workspace/<id>/` stay attached — only the path changes and the
 * `missing` flag is cleared (issue #997). Returns false if the picker is
 * cancelled or the project is unknown.
 */
export async function relocateProject(
  store: AppStore,
  api: ApiClient,
  id: string,
): Promise<boolean> {
  const proj = store.getState().projects.find((p) => p.id === id)
  if (!proj || proj.sshHost) return false
  const path = await api.workspace.open()
  if (!path) return false
  const projects = store
    .getState()
    .projects.map((p) => (p.id === id ? clearMissing({ ...p, path }) : p))
  store.setState({ projects })
  store.emit('projects_changed')
  await activateAndWait(store, api, id, path)
  return true
}

const KEY_DISMISSED_ORPHAN_STORES: RendererStorageKey = 'dismissedOrphanStores'
let dismissedOrphanStoresChain: Promise<unknown> = Promise.resolve()

/** Parse the dismissed-orphan list from config; ignore anything that is not string ids. */
export function parseDismissedOrphanStores(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const ids: string[] = []
  const seen = new Set<string>()
  for (const item of value) {
    if (typeof item !== 'string' || item.length === 0 || seen.has(item)) continue
    seen.add(item)
    ids.push(item)
  }
  return ids
}

/** Keep each dismissed-store read/modify/write transaction in submission order. */
function updateDismissedOrphanStores(
  api: ApiClient,
  update: (current: string[]) => string[],
): Promise<void> {
  const next = dismissedOrphanStoresChain
    .catch(() => undefined)
    .then(async () => {
      const current = parseDismissedOrphanStores(await api.storage.get(KEY_DISMISSED_ORPHAN_STORES))
      const updated = update(current)
      if (
        updated.length === current.length &&
        updated.every((storeId, index) => storeId === current[index])
      )
        return
      await serializedSet(api, KEY_DISMISSED_ORPHAN_STORES, updated)
    })
  dismissedOrphanStoresChain = next
  return next
}

/**
 * Store dirs with threads but no project entry — orphans to re-attach (#997).
 * Ids the user dismissed stay on disk but are filtered out of the sidebar list.
 */
export async function listOrphanProjects(api: ApiClient): Promise<OrphanProjectStore[]> {
  const [orphans, dismissedRaw] = await Promise.all([
    api.threads.listOrphans(),
    api.storage.get(KEY_DISMISSED_ORPHAN_STORES),
  ])
  const dismissed = new Set(parseDismissedOrphanStores(dismissedRaw))
  if (dismissed.size === 0) return orphans
  return orphans.filter((orphan) => !dismissed.has(orphan.id))
}

/** Hide an orphan store from the Recoverable threads list without deleting it. */
export async function dismissOrphanProject(api: ApiClient, storeId: string): Promise<void> {
  await updateDismissedOrphanStores(api, (current) =>
    current.includes(storeId) ? current : [...current, storeId],
  )
}

/**
 * Re-attach an orphaned thread store to a chosen folder by creating a project
 * entry that reuses the orphan's store id, so the existing thread directories
 * become visible again (issue #997). Returns false if cancelled or already
 * attached.
 *
 * `confirm` is the pre-picker gate that shows what will be recovered; when it
 * returns false the folder picker never opens.
 */
export async function recoverOrphanProject(
  store: AppStore,
  api: ApiClient,
  storeId: string,
  confirm?: () => Promise<boolean>,
): Promise<boolean> {
  if (store.getState().projects.some((p) => p.id === storeId)) return false
  if (confirm && !(await confirm())) return false
  const path = await api.workspace.open()
  if (!path) return false
  if (store.getState().projects.some((p) => p.id === storeId)) return false
  store.setState({
    projects: [...store.getState().projects, { id: storeId, path, name: basename(path) }],
  })
  store.emit('projects_changed')
  // A recovered store should not stay on the dismissed list if the user brings it back later.
  await updateDismissedOrphanStores(api, (current) =>
    current.includes(storeId) ? current.filter((id) => id !== storeId) : current,
  )
  await activateAndWait(store, api, storeId, path)
  return true
}

/** Test hook — reset module-level switch state. */
export function resetProjectSwitchStateForTest(): void {
  switchGeneration = 0
  clearPendingSwitch()
  threadCache.clear()
  residentThreads.clear()
  activeListRevision = null
  liveCacheProjectId = null
  projectViewState.clear()
  activationWaiters.clear()
  dismissedOrphanStoresChain = Promise.resolve()
}

/** Test hook — seed sidebar thread cache for a project. */
export function setThreadCacheForTest(projectId: string, threads: Thread[]): void {
  threadCache.set(projectId, threads)
}
