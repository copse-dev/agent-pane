// Use the Web Crypto API available in both browsers and Node 19+
const randomUUID = (): string => globalThis.crypto.randomUUID()
import type { ModelParameters } from '@copse/llm/model-parameters.ts'
import { mergeModelUsage, usageAtServiceTier } from '@copse/llm/model-usage.ts'
import { usageServiceTierForCall } from '@copse/llm/service-tier.ts'
import type { AppStore } from './store.ts'
import { isThreadSubmitting } from './pending-submissions.ts'
import { at } from '@shared/array-utils.ts'
import type {
  Message,
  MessageOrigin,
  ModelUsage,
  ToolCall,
  ThreadUsage,
  UsageDelta,
  ContextTrimRecord,
  ContextSnapshot,
  TranscriptAttachment,
  TurnOutcome,
} from '@shared/types'
import type { TodoItem } from '@shared/types/todo.ts'
import type {
  BackgroundThread,
  HookCard,
  ModelComparison,
  Thread,
  ThreadReview,
  ThreadReviewReport,
  ReviewerInputAnswer,
} from '@shared/types'
import type { PreparedThreadCheckout, ThreadWorktree } from '@shared/types/worktree.ts'
import {
  clearThreadProposalDecision,
  recordThreadProposalDecision,
  type ThreadProposalDecision,
} from '@shared/threads/thread-proposal.ts'
import { parseReviewerInputAnswers } from '@shared/threads/reviewer-input.ts'
import type { VideoAttachmentRef } from '@shared/video/video-media.ts'
import type { ArchiveAttachmentRef } from '@shared/archive/archive-media.ts'
import type { ThreadArchiveResult } from '@shared/threads/archive-thread.ts'
import type { VisualEvidenceDraft } from '@copse/agent/visual-evidence.ts'

import { isHumanUserPrompt, sortThreadsNewestFirst } from '@copse/thread-store/thread-sort.ts'
import { sumLegacyFoldedSubagentUsage } from '@shared/usage/footer-usage-summary.ts'
export {
  isHumanUserPrompt,
  lastHumanPromptAt,
  sortThreadsNewestFirst,
} from '@copse/thread-store/thread-sort.ts'

/**
 * Look up a thread by id (undefined for null/unknown ids). Finds background
 * threads too — a live run carried across a project switch (#1841) — so the
 * streaming path reads the same object it is writing. Ids are globally unique
 * across projects, so the two lists cannot collide.
 */
export function getThreadById(store: AppStore, id: string | null | undefined): Thread | undefined {
  if (!id) return undefined
  const { threads, backgroundThreads } = store.getState()
  return (
    threads.find((t) => t.id === id) ?? backgroundThreads.find((b) => b.thread.id === id)?.thread
  )
}

/**
 * The project that owns a thread this renderer knows about: the active
 * project for one of its `threads`, or the recorded owner of a carried
 * background thread. Null for an id in neither list.
 */
export function getThreadProjectId(store: AppStore, threadId: string): string | null {
  const { threads, backgroundThreads, activeProjectId } = store.getState()
  if (threads.some((t) => t.id === threadId)) return activeProjectId
  return backgroundThreads.find((b) => b.thread.id === threadId)?.projectId ?? null
}

/**
 * Apply a pure update to one thread wherever it lives — the active project's
 * `threads` or the carried `backgroundThreads` (#1841). The streaming mutators
 * below route through this so an agent chunk keeps landing after its project
 * is switched away from. Returns false when the id is unknown to both lists.
 */
export function patchThreadAnywhere(
  store: AppStore,
  threadId: string,
  patch: (thread: Thread) => Thread,
): boolean {
  const { threads, backgroundThreads } = store.getState()
  if (threads.some((t) => t.id === threadId)) {
    store.setState({ threads: threads.map((t) => (t.id === threadId ? patch(t) : t)) })
    return true
  }
  const carried = backgroundThreads.find((b) => b.thread.id === threadId)
  if (!carried) return false
  store.setState({
    backgroundThreads: backgroundThreads.map((b) =>
      b.thread.id === threadId ? { ...b, thread: patch(b.thread) } : b,
    ),
  })
  return true
}

/** The currently active thread, if any. */
export function getActiveThread(store: AppStore): Thread | undefined {
  return getThreadById(store, store.getState().activeThreadId)
}

/** Empty idle thread with no messages or saved plans (unused "New Thread"). */
export function isBlankThread(thread: Thread): boolean {
  // A thread whose transcript has not been loaded yet is not blank — it is
  // unknown. Getting this wrong is destructive: `pruneBlankThreads` drops blanks
  // from the store and the autosave reconciler then deletes them from disk.
  if (thread.messagesLoaded === false || thread.hasSavedPlan) return false
  // A side chat starts empty on purpose: it is anchored work, not an unused
  // "New Thread", and pruning it would delete it from disk.
  if (thread.sideChat !== undefined) return false
  return thread.messages.length === 0 && thread.status === 'idle'
}

/** Protect a successfully saved plan from automatic empty-task cleanup. */
export function markThreadHasSavedPlan(store: AppStore, threadId: string): void {
  if (getThreadById(store, threadId)?.hasSavedPlan) return
  if (!patchThreadAnywhere(store, threadId, (thread) => ({ ...thread, hasSavedPlan: true }))) return
  store.emit('threads_changed')
}

export function hasUnsubmittedPrompt(thread: Thread): boolean {
  return Boolean(thread.draftPrompt?.trim())
}

/** True once the user archived the thread (soft-hidden from the sidebar). */
export function isThreadArchived(thread: Thread): boolean {
  return thread.archivedAt != null
}

const sessionDraftChecks = new WeakMap<AppStore, (threadId: string) => boolean>()

/** The composer keeps attachment-only drafts in this window, not in thread metadata. */
export function watchSessionThreadDrafts(
  store: AppStore,
  hasDraft: (threadId: string) => boolean,
): () => void {
  sessionDraftChecks.set(store, hasDraft)
  return () => {
    if (sessionDraftChecks.get(store) === hasDraft) sessionDraftChecks.delete(store)
  }
}

/** Renderer-side veto only; main independently proves a discarded thread is unused. */
export function isPrunableBlankThread(store: AppStore, thread: Thread): boolean {
  return (
    isBlankThread(thread) &&
    !hasUnsubmittedPrompt(thread) &&
    sessionDraftChecks.get(store)?.(thread.id) !== true &&
    !isThreadArchived(thread) &&
    !isThreadSubmitting(store, thread.id) &&
    !store.getState().threads.some((row) => row.sideChat?.parentThreadId === thread.id)
  )
}

function pruneBlankThreads(store: AppStore, keepIds: ReadonlySet<string>): void {
  const { threads, activeThreadId } = store.getState()
  const remaining = threads.filter((t) => !isPrunableBlankThread(store, t) || keepIds.has(t.id))
  if (remaining.length === 0 || remaining.length === threads.length) return
  const newActive =
    activeThreadId && remaining.some((t) => t.id === activeThreadId)
      ? activeThreadId
      : (remaining[0]?.id ?? null)
  store.setState({ threads: remaining, activeThreadId: newActive })
  store.emit('threads_changed')
}

/** Drop extra blank threads after load (keeps drafts and one empty blank). */
export function normalizeBlankThreads(store: AppStore): void {
  const { threads, activeThreadId } = store.getState()
  // Archived blanks stay put — they are not part of the sidebar blank budget.
  const blanks = threads.filter(
    (t) => isBlankThread(t) && !isThreadArchived(t) && !isThreadSubmitting(store, t.id),
  )
  const emptyBlanks = blanks.filter((t) => isPrunableBlankThread(store, t))
  if (emptyBlanks.length <= 1) return
  const keepEmptyId =
    emptyBlanks.find((t) => t.id === activeThreadId)?.id ??
    at(
      emptyBlanks.sort((a, b) => b.createdAt - a.createdAt),
      0,
    ).id
  const keepIds = new Set([...blanks.filter(hasUnsubmittedPrompt).map((t) => t.id), keepEmptyId])
  pruneBlankThreads(store, keepIds)
}

export interface CreateThreadOptions {
  /**
   * Switch the app to the new thread. Defaults to `true` for every ordinary
   * "new thread" entry point. Pass `false` to create a thread that runs
   * without disturbing whatever the user is currently looking at — e.g.
   * accepting a `propose_thread` card — where the whole point is that the
   * click does not navigate anywhere.
   */
  activate?: boolean
  /** Main-reserved identity for a remotely requested new thread. */
  id?: string
}

export function createThread(
  store: AppStore,
  draftPrompt?: string,
  options?: CreateThreadOptions,
): string {
  const activate = options?.activate ?? true
  const id = options?.id ?? randomUUID()
  if (store.getState().threads.some((thread) => thread.id === id))
    throw new Error('Thread identity is already in use')
  const defaultModel = store.getState().settings?.model
  const threads = [
    {
      id,
      title: 'New Thread',
      status: 'idle' as const,
      messages: [],
      usage: { inputTokens: 0, outputTokens: 0 },
      // Only set model when a default exists; omit under exactOptionalPropertyTypes
      // rather than assigning undefined. Absent means "use the global default".
      ...(defaultModel !== undefined ? { model: defaultModel } : {}),
      // A caller-seeded draft (e.g. starting a thread from a roadmap item) must
      // be on the thread before threads_changed fires: the composer loads
      // draftPrompt exactly once, when the active thread id changes.
      ...(draftPrompt?.trim() ? { draftPrompt } : {}),
      createdAt: Date.now(),
      updatedAt: Date.now(),
    },
    ...store.getState().threads,
  ]
  if (activate) {
    // Keep the side/bottom panel (`filesPaneOpen`) open across new threads, matching
    // `switchThread`; only the per-thread file/diff viewer content is reset.
    store.setState({
      threads,
      activeThreadId: id,
      openFile: null,
      activeDiff: null,
      stagedDiffs: [],
    })
  } else {
    // Leave activeThreadId and the file/diff viewer alone: the user stays
    // exactly where they were, and the new thread runs unseen until they open it.
    store.setState({ threads })
  }
  store.emit('threads_changed')
  if (activate) {
    store.emit('new_thread_opened')
  }
  return id
}

/** Open a fresh composer: reuse an unused blank thread or create one. */
export function openNewThread(store: AppStore): string {
  const { threads, activeThreadId } = store.getState()
  const existing = threads.find((t) => isPrunableBlankThread(store, t))
  if (existing) {
    // Re-seed the reused blank thread's model from the current global default,
    // so the picker reflects the settings-page default rather than whatever
    // model was last chosen on a prior conversation. This runs even when the
    // blank thread is already active: "New Thread" means a fresh start, so a
    // just-changed default (or a per-thread pin from the footer picker) must not
    // stick around. When the default is `auto:best-value`, `new_thread_opened`
    // (below) then lets the resolver swap the sentinel for a concrete route.
    const defaultModel = store.getState().settings?.model
    const reseed = (list: Thread[]): Thread[] =>
      list.map((t) => {
        if (t.id !== existing.id) return t
        // Drop any prior per-thread model and re-seed from the global default
        // (omit entirely when there is no default, per exactOptionalPropertyTypes).
        const { model: _prevModel, ...rest } = t
        return defaultModel !== undefined ? { ...rest, model: defaultModel } : rest
      })
    if (activeThreadId !== existing.id) {
      store.emit('composer_draft_flush')
      store.setState({ activeThreadId: existing.id, threads: reseed(threads) })
    } else {
      store.setState({ threads: reseed(threads) })
    }
    store.emit('threads_changed')
    pruneBlankThreads(store, new Set([existing.id]))
    store.emit('threads_changed')
    // Keep the side/bottom panel open; only reset the file/diff viewer content.
    store.setState({
      openFile: null,
      activeDiff: null,
      stagedDiffs: [],
    })
    store.emit('new_thread_opened')
    return existing.id
  }
  store.emit('composer_draft_flush')
  return createThread(store)
}

export function switchThread(store: AppStore, id: string): void {
  if (id === store.getState().activeThreadId) {
    markThreadRead(store, id)
    store.emit('thread_reselected', id)
    return
  }
  store.emit('composer_draft_flush')

  // Fold blank-thread pruning into the switch mutation. `threads_changed` has
  // many render and persistence subscribers, so emitting once for selection and
  // again for pruning repeated almost the entire switch path on every click.
  // Re-read after the draft flush because its listeners can update the active
  // thread before this combined mutation writes the thread list back.
  const state = store.getState()
  const pruned = state.threads.filter((t) => !isPrunableBlankThread(store, t) || t.id === id)
  const threads = (pruned.length > 0 ? pruned : state.threads).map((thread) => {
    if (thread.id !== id || thread.unreadAt === undefined) return thread
    const { unreadAt: _read, ...readThread } = thread
    return readThread
  })
  store.setState({
    activeThreadId: id,
    threads,
    openFile: null,
    activeDiff: null,
    stagedDiffs: [],
  })
  store.emit('threads_changed')
}

/** The next thread in the list, wrapping from the last back to the first. */
export function nextThreadId(store: AppStore): string | null {
  const { threads, activeThreadId } = store.getState()
  if (threads.length < 2) return null
  const idx = threads.findIndex((t) => t.id === activeThreadId)
  const target = idx < 0 || idx >= threads.length - 1 ? threads[0] : threads[idx + 1]
  return target ? target.id : null
}

/** The previous thread in the list, wrapping from the first back to the last. */
export function prevThreadId(store: AppStore): string | null {
  const { threads, activeThreadId } = store.getState()
  if (threads.length < 2) return null
  const idx = threads.findIndex((t) => t.id === activeThreadId)
  const target = idx <= 0 ? threads[threads.length - 1] : threads[idx - 1]
  return target ? target.id : null
}

/** Mark a background agent completion unread. The selected thread is already being viewed. */
export function markThreadUnread(store: AppStore, threadId: string, at = Date.now()): void {
  if (threadId === store.getState().activeThreadId) return
  if (!patchThreadAnywhere(store, threadId, (thread) => ({ ...thread, unreadAt: at }))) return
  store.emit('threads_changed')
}

/** Clear a thread's unread completion marker when it is selected. */
export function markThreadRead(store: AppStore, threadId: string): void {
  if (getThreadById(store, threadId)?.unreadAt === undefined) return
  patchThreadAnywhere(store, threadId, (thread) => {
    const { unreadAt: _read, ...readThread } = thread
    return readThread
  })
  store.emit('threads_changed')
}

export function deleteThread(
  store: AppStore,
  id: string,
  scope: 'family' | 'single' = 'family',
): void {
  const { threads, activeThreadId } = store.getState()
  // A side chat only makes sense beside its parent, and is hidden from thread
  // browsers: deleting the parent must not leave it behind, unreachable.
  const doomed = new Set([id])
  // A durable deletion can retire only rows individually acknowledged by main.
  if (scope === 'family') {
    for (const t of threads) if (t.sideChat?.parentThreadId === id) doomed.add(t.id)
  }
  const remaining = threads.filter((t) => !doomed.has(t.id))
  if (remaining.length === 0) {
    // Deleting the only thread: create a fresh replacement (which also becomes
    // active), then drop the deleted one. createThread prepends the new thread
    // and sets it active, so we filter out `doomed`, not the new thread.
    createThread(store)
    store.setState({
      threads: store.getState().threads.filter((t) => !doomed.has(t.id)),
    })
    store.emit('threads_changed')
    return
  }
  const activeDoomed = activeThreadId !== null && doomed.has(activeThreadId)
  const index = threads.findIndex((t) => t.id === id)
  const parentId = threads.find((t) => t.id === id)?.sideChat?.parentThreadId
  // Land on a thread the sidebar shows; a deleted side chat hands focus to its parent.
  const listed = remaining.filter((t) => t.sideChat === undefined)
  const pool = listed.length > 0 ? listed : remaining
  const newActive = !activeDoomed
    ? activeThreadId
    : parentId !== undefined && remaining.some((t) => t.id === parentId)
      ? parentId
      : (pool[Math.min(index, pool.length - 1)]?.id ?? null)
  store.setState({
    threads: remaining,
    activeThreadId: newActive,
    ...(activeDoomed ? { openFile: null, activeDiff: null, stagedDiffs: [] } : {}),
  })
  store.emit('threads_changed')
}

/**
 * Soft-hide a thread from the sidebar (and `@`-catalog via persistence). The
 * thread directory stays on disk. Mirror main's worktree retirement when given
 * its persisted archive result. When the last
 * visible thread is archived, a fresh blank thread is created so the composer
 * always has somewhere to land.
 */
export function archiveThread(
  store: AppStore,
  id: string,
  persisted?: Extract<ThreadArchiveResult, { status: 'archived' }>,
): void {
  const { threads, activeThreadId } = store.getState()
  const target = threads.find((t) => t.id === id)
  if (!target || isThreadArchived(target)) return

  const now = persisted?.archivedAt ?? Date.now()
  // Archiving a thread takes its side chats with it: they only make sense beside
  // their parent. Archiving a side chat alone leaves the parent untouched. A side
  // chat still running is left out, since archiving would hide its run without
  // stopping it. A side chat never owns a checkout, so only the archived thread
  // itself carries the persisted worktree retirement.
  const updated = threads.map((t) => {
    if (t.id !== id) {
      return t.sideChat?.parentThreadId === id && !isThreadArchived(t) && t.status !== 'running'
        ? { ...t, archivedAt: now, updatedAt: now }
        : t
    }
    const archived = { ...t, archivedAt: now, updatedAt: now }
    if (persisted) {
      if (persisted.worktree) {
        archived.worktree = persisted.worktree
        archived.gitBranch = persisted.worktree.branch
      } else delete archived.worktree
    }
    return archived
  })
  // Side chats are hidden from thread browsers, so they never count as a
  // visible thread the composer could land on.
  const visible = updated.filter((t) => !isThreadArchived(t) && t.sideChat === undefined)

  if (visible.length === 0) {
    store.setState({ threads: updated, activeThreadId: null })
    createThread(store)
    return
  }

  const activeArchived =
    activeThreadId !== null && updated.some((t) => t.id === activeThreadId && isThreadArchived(t))
  const index = threads.findIndex((t) => t.id === id)
  const parentId = target.sideChat?.parentThreadId
  // An archived side chat hands focus back to the thread it branched from.
  const newActive = !activeArchived
    ? activeThreadId
    : parentId !== undefined && visible.some((t) => t.id === parentId)
      ? parentId
      : (visible[Math.min(index, visible.length - 1)]?.id ?? at(visible, 0).id)
  store.setState({
    threads: updated,
    activeThreadId: newActive,
    ...(activeArchived ? { openFile: null, activeDiff: null, stagedDiffs: [] } : {}),
  })
  store.emit('threads_changed')
}

/**
 * Undo {@link archiveThread} for one thread: clear `archivedAt` so it is listed
 * (or, for a side chat, shown under its parent) again. Persistence carries the
 * removal as an explicit `undefined` in the metadata patch.
 */
export function restoreThread(store: AppStore, id: string): void {
  const { threads } = store.getState()
  const target = threads.find((t) => t.id === id)
  if (!target || !isThreadArchived(target)) return
  store.setState({
    threads: threads.map((t) => {
      if (t.id !== id) return t
      const { archivedAt: _archivedAt, ...restored } = t
      return { ...restored, updatedAt: Date.now() }
    }),
  })
  store.emit('threads_changed')
}

export function recordContextTrim(
  store: AppStore,
  threadId: string,
  record: Omit<ContextTrimRecord, 'at'>,
): void {
  patchThreadAnywhere(store, threadId, (t) => {
    const entry: ContextTrimRecord = { ...record, at: Date.now() }
    return {
      ...t,
      contextTrims: [...(t.contextTrims ?? []), entry],
      updatedAt: Date.now(),
    }
  })
  store.emit('threads_changed')
}

export function addMessage(
  store: AppStore,
  threadId: string,
  role: Message['role'],
  content = '',
  images?: string[],
  attachments?: TranscriptAttachment[],
  opts?: {
    model?: string
    requestedModel?: string
    parameters?: ModelParameters
    origin?: MessageOrigin
    startingCommit?: string
    dirty?: boolean
    promptRepresentation?: Message['promptRepresentation']
    /** An id minted elsewhere — main's transcript writer — so both copies agree. */
    id?: string
  },
): string {
  const id = opts?.id ?? randomUUID()
  const message: Message = {
    id,
    role,
    content,
    ...(images?.length ? { images } : {}),
    ...(attachments?.length ? { attachments } : {}),
    ...(opts?.model !== undefined ? { model: opts.model } : {}),
    ...(opts?.requestedModel !== undefined ? { requestedModel: opts.requestedModel } : {}),
    ...(opts?.parameters !== undefined ? { parameters: opts.parameters } : {}),
    ...(opts?.origin !== undefined ? { origin: opts.origin } : {}),
    ...(opts?.startingCommit !== undefined ? { startingCommit: opts.startingCommit } : {}),
    ...(opts?.dirty !== undefined ? { dirty: opts.dirty } : {}),
    ...(opts?.promptRepresentation !== undefined
      ? { promptRepresentation: opts.promptRepresentation }
      : {}),
    toolCalls: [],
    createdAt: Date.now(),
  }
  const isHumanPrompt = isHumanUserPrompt(message)
  patchThreadAnywhere(store, threadId, (t) => ({
    ...t,
    messages: [...t.messages, message],
    // The sidebar sorts on this and never reads transcripts, so it has to be
    // recorded as the prompt lands rather than derived at display time.
    ...(isHumanPrompt ? { lastPromptAt: message.createdAt } : {}),
    updatedAt: Date.now(),
  }))

  // Loading a project already applies this order. Apply the same comparator to
  // the live active-project list so returning to an older thread moves it in the
  // sidebar immediately, without waiting for a project switch or app reload.
  let reorderedActiveThreads = false
  if (isHumanPrompt) {
    const { threads } = store.getState()
    if (threads.some((thread) => thread.id === threadId)) {
      const sortedThreads = sortThreadsNewestFirst(threads)
      reorderedActiveThreads = sortedThreads.some((thread, index) => thread !== threads[index])
      if (reorderedActiveThreads) store.setState({ threads: sortedThreads })
    }
  }
  store.emit('message_added', threadId, id)
  if (reorderedActiveThreads) store.emit('threads_changed')

  // Blank-thread pruning is an active-project concern; a carried background
  // thread is never blank (it has a live run).
  const thread = store.getState().threads.find((t) => t.id === threadId)
  if (thread && thread.messages.length === 1) {
    pruneBlankThreads(store, new Set([threadId]))
  }

  return id
}

export function setThreadDraftPrompt(store: AppStore, threadId: string, draftPrompt: string): void {
  const thread = getThreadById(store, threadId)
  if (!thread) return
  if (draftPrompt.trim()) {
    if (thread.draftPrompt === draftPrompt) return
    patchThreadAnywhere(store, threadId, (t) => ({ ...t, draftPrompt, updatedAt: Date.now() }))
  } else {
    if (thread.draftPrompt === undefined) return
    patchThreadAnywhere(store, threadId, (t) => {
      const { draftPrompt: _removed, ...rest } = t
      return { ...rest, updatedAt: Date.now() }
    })
  }
  store.emit('thread_draft_changed', threadId)
}

/**
 * Record that an automation run could not be started, so its unsent draft stops
 * blocking the schedule's next trigger and is no longer auto-started.
 */
export function markAutomationStartFailed(
  store: AppStore,
  threadId: string,
  failure?: { code: string; message: string },
): void {
  patchThreadAnywhere(store, threadId, (t) =>
    t.automation
      ? {
          ...t,
          automation: {
            ...t.automation,
            startFailedAt: Date.now(),
            ...(failure ? { failure: { ...failure, at: Date.now() } } : {}),
          },
          updatedAt: Date.now(),
        }
      : t,
  )
}

/** Record why an automation run that did start ended in error, for Activity and the manager. */
export function markAutomationRunFailed(
  store: AppStore,
  threadId: string,
  failure: { code: string; message: string },
): void {
  patchThreadAnywhere(store, threadId, (t) =>
    t.automation
      ? {
          ...t,
          automation: { ...t.automation, failure: { ...failure, at: Date.now() } },
          updatedAt: Date.now(),
        }
      : t,
  )
}

interface MessageLocation {
  thread: Thread
  message: Message
}

// Per-store index of message id → its message and owning thread, memoized on the
// `threads`-array reference. The streaming mutators below update a message *in
// place* (issue #1255): the store is emit-reactive (`setState` is a shallow merge
// with no reference-equality selectors) and persistence diffs by value, so an
// append needs no copy-on-write. In-place appends leave the `threads` reference
// untouched, so this stays a cache hit across a whole token burst; any membership
// change (add message, delete/fork/archive thread, load) produces a fresh
// `threads` array, so the index rebuilds automatically and can never go stale.
// Keyed weakly so a discarded store's index is collected with it.
const messageIndexByStore = new WeakMap<
  AppStore,
  {
    threads: readonly Thread[]
    backgroundThreads: readonly BackgroundThread[]
    byId: Map<string, MessageLocation>
  }
>()

function messageLocations(store: AppStore): Map<string, MessageLocation> {
  const { threads, backgroundThreads } = store.getState()
  const cached = messageIndexByStore.get(store)
  if (cached && cached.threads === threads && cached.backgroundThreads === backgroundThreads) {
    return cached.byId
  }
  const byId = new Map<string, MessageLocation>()
  // Background threads too (#1841): the streaming mutators must keep reaching a
  // carried run's messages after its project is switched away from.
  const allThreads = [...threads, ...backgroundThreads.map((b) => b.thread)]
  for (const thread of allThreads) {
    for (const message of thread.messages) {
      // Message ids are globally unique (forks reissue them); first match wins,
      // matching the previous whole-history seek.
      if (!byId.has(message.id)) byId.set(message.id, { thread, message })
    }
  }
  messageIndexByStore.set(store, { threads, backgroundThreads, byId })
  return byId
}

/** O(1) locate of a message and its owning thread (undefined for unknown ids). */
export function locateMessage(store: AppStore, messageId: string): MessageLocation | undefined {
  return messageLocations(store).get(messageId)
}

/**
 * Apply an in-place update to exactly one message, located in O(1). Because the
 * store is emit-reactive and persistence is value-based, a streamed append can
 * mutate the message directly — no thread/`messages`-array copies, every object
 * keeps its identity, and per-chunk work is independent of loaded-history size
 * (issue #1255). Returns the owning thread's id, or `null` when the id is unknown
 * so callers can scope (or skip) their emit.
 */
function updateMessage(
  store: AppStore,
  messageId: string,
  mutate: (message: Message) => void,
): string | null {
  const loc = locateMessage(store, messageId)
  if (!loc) return null
  mutate(loc.message)
  return loc.thread.id
}

export function appendToken(store: AppStore, messageId: string, text: string): void {
  updateMessage(store, messageId, (m) => {
    m.content += text
  })
  store.emit('message_token', messageId, text)
}

export function appendReasoning(store: AppStore, messageId: string, text: string): void {
  updateMessage(store, messageId, (m) => {
    m.reasoning = (m.reasoning ?? '') + text
  })
  store.emit('message_reasoning', messageId, text)
}

export function appendAcpContentBlock(
  store: AppStore,
  messageId: string,
  channel: 'message' | 'thought',
  block: import('../types/tools.ts').AcpContentBlock,
): void {
  updateMessage(store, messageId, (message) => {
    if (channel === 'thought') {
      message.reasoningBlocks = [...(message.reasoningBlocks ?? []), block]
    } else {
      message.contentBlocks = [...(message.contentBlocks ?? []), block]
    }
  })
  store.emit('message_acp_content', messageId)
}

/** Replace one ACP message/thought upsert without disturbing sibling message ids. */
export function replaceAcpContentBlocks(
  store: AppStore,
  messageId: string,
  channel: 'message' | 'thought',
  blocks: readonly import('../types/tools.ts').AcpContentBlock[],
): void {
  const text = blocks
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('')
  const richBlocks = blocks.filter((block) => block.type !== 'text')
  updateMessage(store, messageId, (message) => {
    if (channel === 'thought') {
      message.reasoning = text
      message.reasoningBlocks = richBlocks
    } else {
      message.content = text
      message.contentBlocks = richBlocks
    }
  })
  if (channel === 'thought') store.emit('message_reasoning', messageId, text)
  else store.emit('message_token', messageId, text)
  store.emit('message_acp_content', messageId)
}

export function setMessageContent(store: AppStore, messageId: string, content: string): void {
  updateMessage(store, messageId, (m) => {
    m.content = content
  })
  store.emit('message_token', messageId, content)
}

/** Replace the canonical user prompt that a protected entry window reviewed. */
export function setMessagePromptContent(
  store: AppStore,
  threadId: string,
  messageId: string,
  content: string,
  images: string[] | undefined,
  attachments?: TranscriptAttachment[],
  promptRepresentation?: Message['promptRepresentation'],
): void {
  const existing = getThreadById(store, threadId)?.messages.find(
    (candidate) => candidate.id === messageId,
  )
  if (!existing) return
  const message: Message = { ...existing, content }
  if (images === undefined) delete message.images
  else message.images = images
  // Attachment chips describe the pre-review composer expansion. Main passes
  // them back only after an unchanged protected review; an edited review
  // omits them so the transcript cannot claim context that was not sent.
  if (attachments === undefined) delete message.attachments
  else message.attachments = attachments.map((attachment) => ({ ...attachment }))
  if (promptRepresentation === undefined) delete message.promptRepresentation
  else message.promptRepresentation = promptRepresentation
  // A protected review replaces an already rendered user row. Unlike streamed
  // assistant tokens, that row has no incremental token painter. Replace its
  // identity so transcript reconciliation sees the change even while running.
  patchThreadAnywhere(store, threadId, (thread) => ({
    ...thread,
    messages: thread.messages.map((candidate) =>
      candidate.id === messageId ? message : candidate,
    ),
  }))
  store.emit('message_token', messageId, content)
  store.emit('threads_changed')
}

export function addMessageCanvasArtefact(
  store: AppStore,
  messageId: string,
  artefact: import('../types/canvas.ts').CanvasArtefactReference,
): void {
  updateMessage(store, messageId, (message) => {
    message.canvasArtefacts = [...(message.canvasArtefacts ?? []), artefact]
  })
  store.emit('message_canvas_artefacts_changed', messageId)
}

/** Attach immutable, tool-authored proof to its owning assistant message. */
export function addMessageVisualEvidence(
  store: AppStore,
  messageId: string,
  toolCallId: string,
  evidence: readonly VisualEvidenceDraft[],
): void {
  const loc = locateMessage(store, messageId)
  if (!loc) return
  const existing = new Set((loc.message.visualEvidence ?? []).map((item) => item.id))
  const additions = evidence
    .filter((item) => !existing.has(item.id))
    .map((item) => ({
      ...item,
      toolCallId,
      assets: item.assets.map((asset) => ({
        ...asset,
        source: { ...asset.source },
      })),
    }))
  if (additions.length === 0) return
  loc.message.visualEvidence = [...(loc.message.visualEvidence ?? []), ...additions]
  store.emit('message_visual_evidence_changed', messageId)
}

export function setMessageCommandSummary(
  store: AppStore,
  messageId: string,
  commandSummary: string,
): void {
  updateMessage(store, messageId, (m) => {
    m.commandSummary = commandSummary
  })
  // Re-uses the tool-card refresh path so the shell group header updates in place.
  store.emit('tool_call_updated', messageId, '')
}

export function setMessageToolSummary(
  store: AppStore,
  messageId: string,
  toolSummary: string,
): void {
  updateMessage(store, messageId, (m) => {
    m.toolSummary = toolSummary
  })
  // Re-uses the tool-card refresh path so the turn rollup label updates in place.
  store.emit('tool_call_updated', messageId, '')
}

/**
 * Record the small-model polish for the run anchored at `messageId` — the
 * rollup spanning this message and the tool-only assistant messages after it.
 * Lands on the anchor, which is usually already finalized by the time the
 * summary resolves (see the autosave's empty-tool-call-id path).
 */
export function setMessageRunSummary(store: AppStore, messageId: string, runSummary: string): void {
  updateMessage(store, messageId, (m) => {
    m.runSummary = runSummary
  })
  // Re-uses the tool-card refresh path so the run rollup label updates in place.
  store.emit('tool_call_updated', messageId, '')
}

export function addToolCall(store: AppStore, messageId: string, toolCall: ToolCall): void {
  updateMessage(store, messageId, (m) => {
    m.toolCalls.push(toolCall)
  })
  store.emit('tool_call_started', messageId, toolCall)
}

export function findToolCall(
  store: AppStore,
  messageId: string,
  toolCallId: string,
): ToolCall | undefined {
  return locateMessage(store, messageId)?.message.toolCalls.find((tc) => tc.id === toolCallId)
}

/**
 * Which message in `threadId` owns `toolCallId`, searching newest-first.
 *
 * `findToolCall` is message-scoped, so a caller that only holds "the message the
 * current turn is streaming into" cannot tell whether an update belongs to it.
 * On the ACP path it usually doesn't have to — but the update pump is per
 * *session*, not per turn, and the session is pooled and reused, so a terminal
 * `tool_call_update` the agent emits after its turn was cancelled is handed to
 * whichever turn's handlers are installed when it lands. Without an ownership
 * check that straggler is appended to the next turn's bubble, below the user's
 * follow-up (#2332 defect 3). Thread-scoped lookup answers it from state that
 * already exists, so it survives the per-turn stream state being torn down.
 */
export function findToolCallOwner(
  store: AppStore,
  threadId: string,
  toolCallId: string,
): string | undefined {
  const messages = getThreadById(store, threadId)?.messages
  if (!messages) return undefined
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message?.toolCalls.some((tc) => tc.id === toolCallId)) return message.id
  }
  return undefined
}

export function updateToolCall(
  store: AppStore,
  messageId: string,
  toolCallId: string,
  patch: Partial<ToolCall>,
): void {
  updateMessage(store, messageId, (m) => {
    const toolCall = m.toolCalls.find((tc) => tc.id === toolCallId)
    if (toolCall) Object.assign(toolCall, patch)
  })
  store.emit('tool_call_updated', messageId, toolCallId)
}

/**
 * Append a live hook card (decision 10) to the message its turn fired within.
 * The card is derived from the same spine `hook_run` record history folds from
 * (decision 6), so a live turn and a reloaded thread render the same hook-card
 * family. Deduped by spine id so a re-delivered chunk never doubles a card.
 */
export function addHookCard(store: AppStore, messageId: string, card: HookCard): void {
  const threadId = updateMessage(store, messageId, (m) => {
    const cards = m.hookCards ?? (m.hookCards = [])
    // Deduped by spine id so a re-delivered chunk never doubles a card.
    if (!cards.some((c) => c.id === card.id)) cards.push(card)
  })
  if (threadId === null) return
  store.emit('hook_card_added', threadId, messageId)
}

export function updateUsage(store: AppStore, threadId: string, usage: ThreadUsage): void {
  patchThreadAnywhere(store, threadId, (t) => ({ ...t, usage }))
  store.emit('usage_updated', threadId)
}

function addCacheTokens<T extends ModelUsage>(
  base: T,
  prevRead: number | undefined,
  prevCreation: number | undefined,
  delta: UsageDelta,
): T {
  const next: T = { ...base }
  if (delta.cacheReadTokens !== undefined || prevRead !== undefined) {
    next.cacheReadTokens = (prevRead ?? 0) + (delta.cacheReadTokens ?? 0)
  }
  if (delta.cacheCreationTokens !== undefined || prevCreation !== undefined) {
    next.cacheCreationTokens = (prevCreation ?? 0) + (delta.cacheCreationTokens ?? 0)
  }
  return next
}

export function addUsageDelta(store: AppStore, threadId: string, delta: UsageDelta): void {
  const thread = getThreadById(store, threadId)
  if (!thread) return
  const byModel = { ...(thread.usage.byModel ?? {}) }
  const prev = byModel[delta.model] ?? { inputTokens: 0, outputTokens: 0 }
  const usage =
    delta.serviceTierUsage !== undefined
      ? delta
      : usageAtServiceTier(
          delta,
          usageServiceTierForCall(delta.requestedServiceTier, delta.responseServiceTier),
        )
  byModel[delta.model] = mergeModelUsage(prev, usage)
  const subagentShare = foldedSubagentUsage(thread, delta.subagentUsage ? delta : undefined)
  updateUsage(
    store,
    threadId,
    addCacheTokens(
      {
        inputTokens: thread.usage.inputTokens + delta.inputTokens,
        outputTokens: thread.usage.outputTokens + delta.outputTokens,
        byModel,
        subagentInputTokens:
          subagentShare.inputTokens + (delta.subagentUsage ? delta.inputTokens : 0),
        subagentOutputTokens:
          subagentShare.outputTokens + (delta.subagentUsage ? delta.outputTokens : 0),
      },
      thread.usage.cacheReadTokens,
      thread.usage.cacheCreationTokens,
      delta,
    ),
  )
}

/**
 * The subagent share already folded into `thread.usage`. Usage recorded before
 * the share was tracked starts from sessions in turns that are not known to
 * have failed or been cancelled, excluding the still-live trailing turn.
 */
function foldedSubagentUsage(
  thread: Thread,
  incoming?: Pick<UsageDelta, 'inputTokens' | 'outputTokens'>,
): { inputTokens: number; outputTokens: number } {
  const { usage } = thread
  if (usage.subagentInputTokens !== undefined || usage.subagentOutputTokens !== undefined) {
    return {
      inputTokens: usage.subagentInputTokens ?? 0,
      outputTokens: usage.subagentOutputTokens ?? 0,
    }
  }
  if (!usage.inputTokens && !usage.outputTokens) return { inputTokens: 0, outputTokens: 0 }
  const recorded = sumLegacyFoldedSubagentUsage(thread.messages, thread.status === 'running')
  // A subagent session is persisted before the main process emits the usage
  // chunk that folds it into the thread total. On the first post-upgrade fold,
  // the legacy seed therefore already contains the incoming delta; remove it
  // here because addUsageDelta adds that same delta immediately afterwards.
  const priorInput = Math.max(0, recorded.inputTokens - (incoming?.inputTokens ?? 0))
  const priorOutput = Math.max(0, recorded.outputTokens - (incoming?.outputTokens ?? 0))
  return {
    inputTokens: Math.min(priorInput, usage.inputTokens),
    outputTokens: Math.min(priorOutput, usage.outputTokens),
  }
}

export function updateContextSnapshot(
  store: AppStore,
  threadId: string,
  snapshot: Omit<ContextSnapshot, 'updatedAt'>,
): void {
  patchThreadAnywhere(store, threadId, (t) => ({
    ...t,
    contextSnapshot: { ...snapshot, updatedAt: Date.now() },
    updatedAt: Date.now(),
  }))
  store.emit('context_updated', threadId)
}

export function clearContextSnapshot(store: AppStore, threadId: string): void {
  patchThreadAnywhere(store, threadId, (t) => {
    const { contextSnapshot: _removed, ...rest } = t
    return rest
  })
  store.emit('context_updated', threadId)
}

export function setThreadTodos(store: AppStore, threadId: string, todos: TodoItem[]): void {
  patchThreadAnywhere(store, threadId, (t) => ({ ...t, todos, updatedAt: Date.now() }))
  store.emit('todos_changed', threadId)
}

/**
 * Store the post-turn review verdict on a specific message (clears with `null`).
 * The review is anchored to the message that concluded the reviewed turn so it
 * renders inline in the transcript, in position, one per turn — rather than as a
 * single trailing card that the next turn's review would overwrite.
 */
export function setMessageReview(
  store: AppStore,
  threadId: string,
  messageId: string,
  review: ThreadReview | null,
): void {
  patchThreadAnywhere(store, threadId, (t) => {
    const messages = t.messages.map((m) => {
      if (m.id !== messageId) return m
      if (review) return { ...m, review }
      const { review: _removed, ...rest } = m
      return rest
    })
    return { ...t, messages, updatedAt: Date.now() }
  })
  store.emit('review_changed', threadId, messageId)
}

/** Attach the durable terminal record to the assistant message that ended a turn. */
export function setMessageTurnOutcome(
  store: AppStore,
  threadId: string,
  messageId: string,
  turnOutcome: TurnOutcome,
): void {
  patchThreadAnywhere(store, threadId, (thread) => ({
    ...thread,
    messages: thread.messages.map((message) =>
      message.id === messageId ? { ...message, turnOutcome } : message,
    ),
    lastSettledAt: turnOutcome.endedAt,
    updatedAt: Date.now(),
  }))
  store.emit('threads_changed')
}

/**
 * Store (or with `null` clear) a thread's retired two-model comparison. Only
 * the dismiss action on a historical card writes here now; nothing creates a
 * comparison any more.
 */
export function setThreadComparison(
  store: AppStore,
  threadId: string,
  comparison: ModelComparison | null,
): void {
  patchThreadAnywhere(store, threadId, (t) => {
    const next = { ...t, updatedAt: Date.now() }
    if (comparison) next.comparison = comparison
    else delete next.comparison
    return next
  })
  store.emit('comparison_changed', threadId)
}

/** Store the Copse Reviewer report for a thread (clears with `null`). */
export function setThreadReviewReport(
  store: AppStore,
  threadId: string,
  report: ThreadReviewReport | null,
): void {
  patchThreadAnywhere(store, threadId, (t) => {
    const next = { ...t, updatedAt: Date.now() }
    if (report) next.reviewReport = report
    else delete next.reviewReport
    return next
  })
  store.emit('review_report_changed', threadId, null)
}

/** Keep each new Copse Reviewer report beside the turn it reviewed. */
export function setMessageReviewReport(
  store: AppStore,
  threadId: string,
  messageId: string,
  report: ThreadReviewReport | null,
): void {
  patchThreadAnywhere(store, threadId, (thread) => ({
    ...thread,
    updatedAt: Date.now(),
    messages: thread.messages.map((message) => {
      if (message.id !== messageId) return message
      const next = { ...message }
      if (report) next.reviewReport = report
      else delete next.reviewReport
      return next
    }),
  }))
  store.emit('review_report_changed', threadId, messageId)
}

/**
 * Flip one finding's dismissed flag on the thread's report. The persisted
 * dismissal lives in the knowledge store (main); this keeps the card in step
 * without waiting for the next review to re-read it.
 */
export function setReviewFindingDismissed(
  store: AppStore,
  threadId: string,
  findingId: string,
  dismissed: boolean,
  messageId: string | null = null,
): void {
  patchThreadAnywhere(store, threadId, (t) => {
    if (messageId !== null) {
      return {
        ...t,
        updatedAt: Date.now(),
        messages: t.messages.map((message) => {
          if (message.id !== messageId || !message.reviewReport) return message
          return {
            ...message,
            reviewReport: {
              ...message.reviewReport,
              findings: message.reviewReport.findings.map((finding) =>
                finding.id === findingId ? { ...finding, dismissed } : finding,
              ),
            },
          }
        }),
      }
    }
    if (!t.reviewReport) return t
    return {
      ...t,
      updatedAt: Date.now(),
      reviewReport: {
        ...t.reviewReport,
        findings: t.reviewReport.findings.map((finding) =>
          finding.id === findingId ? { ...finding, dismissed } : finding,
        ),
      },
    }
  })
  store.emit('review_report_changed', threadId, messageId)
}

/** Suspend/resume FIFO draining of a thread's queued messages (e.g. while editing). */
export function setQueuePaused(store: AppStore, threadId: string, paused: boolean): void {
  const thread = getThreadById(store, threadId)
  if (!thread || Boolean(thread.queuePaused) === paused) return
  patchThreadAnywhere(store, threadId, (t) => {
    if (paused) return { ...t, queuePaused: true, updatedAt: Date.now() }
    const { queuePaused: _removed, ...rest } = t
    return { ...rest, updatedAt: Date.now() }
  })
  store.emit('threads_changed')
}

export function setThreadStatus(
  store: AppStore,
  threadId: string,
  status: 'idle' | 'running' | 'error',
): void {
  patchThreadAnywhere(store, threadId, (t) => ({
    ...t,
    status,
    ...(t.status === 'running' && status !== 'running' ? { lastSettledAt: Date.now() } : {}),
  }))
  store.emit('thread_status_changed', threadId, status)
}

/**
 * Set a thread's title. Titles are user-owned by default: omitting
 * `autoTitleCount` clears the auto-naming counter, which is what stops later
 * auto-naming passes from overwriting a manual rename. Auto-naming passes the
 * pass number they just wrote so the next one knows it may still refine it.
 */
export function setThreadTitle(
  store: AppStore,
  threadId: string,
  title: string,
  options?: { autoTitleCount: number },
): void {
  patchThreadAnywhere(store, threadId, (t) => {
    const { autoTitleCount: _previous, ...rest } = t
    return options ? { ...rest, title, autoTitleCount: options.autoTitleCount } : { ...rest, title }
  })
  store.emit('threads_changed')
}

export function setThreadWorkingBrief(
  store: AppStore,
  threadId: string,
  workingBrief: string,
): void {
  patchThreadAnywhere(store, threadId, (t) => ({ ...t, workingBrief, updatedAt: Date.now() }))
  store.emit('threads_changed')
}

export function setThreadGitBranch(store: AppStore, threadId: string, branch: string): void {
  patchThreadAnywhere(store, threadId, (t) => ({
    ...t,
    gitBranch: branch,
    ...(t.status !== 'running' ? { lastSettledAt: t.lastSettledAt ?? t.updatedAt } : {}),
    updatedAt: Date.now(),
  }))
  store.emit('threads_changed')
}

/** Apply main's durable branch rename to active or carried renderer state. */
export function applyRenamedThreadWorktree(
  store: AppStore,
  threadId: string,
  worktree: ThreadWorktree,
): void {
  const applied = patchThreadAnywhere(store, threadId, (thread) => ({
    ...thread,
    worktree,
    gitBranch: worktree.branch,
    updatedAt: Date.now(),
  }))
  if (!applied) return
  store.emit('threads_changed')
  store.emit('git_branch_changed')
}

/**
 * Record videos sent with a message on the thread, so the attachment outlives
 * the message that carried it (see {@link Thread.videos}). Called at send, not
 * at attach: a video chipped and then removed was never part of the
 * conversation. Deduped by path so re-sending the same recording in a later
 * message does not list it twice.
 */
export function recordThreadVideos(
  store: AppStore,
  threadId: string,
  videos: VideoAttachmentRef[],
): void {
  if (videos.length === 0) return
  patchThreadAnywhere(store, threadId, (t) => {
    const existing = t.videos ?? []
    const known = new Set(existing.map((v) => v.path))
    const added = videos.filter((v) => !known.has(v.path))
    if (added.length === 0) return t
    return { ...t, videos: [...existing, ...added], updatedAt: Date.now() }
  })
  store.emit('threads_changed')
}

/**
 * Record archives sent with a message on the thread, so the attachment outlives
 * the message that carried it (see {@link Thread.archives}). Same rules as
 * {@link recordThreadVideos}: recorded at send, deduped by path.
 */
export function recordThreadArchives(
  store: AppStore,
  threadId: string,
  archives: ArchiveAttachmentRef[],
): void {
  if (archives.length === 0) return
  patchThreadAnywhere(store, threadId, (t) => {
    const existing = t.archives ?? []
    const known = new Set(existing.map((a) => a.path))
    const added = archives.filter((a) => !known.has(a.path))
    if (added.length === 0) return t
    return { ...t, archives: [...existing, ...added], updatedAt: Date.now() }
  })
  store.emit('threads_changed')
}

/**
 * Record the user's answer to one model-proposed thread on the thread that
 * offered it. Replaces any earlier answer for the same proposal, so undoing a
 * dismissal and then starting it leaves one row (see `thread-proposal.ts`).
 */
export function setThreadProposalDecision(
  store: AppStore,
  threadId: string,
  decision: ThreadProposalDecision,
): void {
  patchThreadAnywhere(store, threadId, (t) => ({
    ...t,
    threadProposals: recordThreadProposalDecision(t.threadProposals, decision),
    updatedAt: Date.now(),
  }))
  store.emit('threads_changed')
}

/** One answer per saved review question. The ordinary user message carries it to the model. */
export function setReviewerInputAnswer(
  store: AppStore,
  threadId: string,
  answer: ReviewerInputAnswer,
): void {
  patchThreadAnywhere(store, threadId, (thread) => ({
    ...thread,
    reviewerInputAnswers: [
      ...parseReviewerInputAnswers(thread.reviewerInputAnswers).filter(
        (entry) => entry.id !== answer.id,
      ),
      answer,
    ],
    updatedAt: Date.now(),
  }))
  store.emit('threads_changed')
}

/** Return a proposal to its standing-offer state (the card's undo). */
export function clearThreadProposalDecisionFor(
  store: AppStore,
  threadId: string,
  proposalId: string,
): void {
  patchThreadAnywhere(store, threadId, (t) => {
    const remaining = clearThreadProposalDecision(t.threadProposals, proposalId)
    // Drop the key entirely when the last answer goes, so a thread that has
    // decided nothing does not persist an empty array in `meta.json`.
    if (remaining.length > 0) return { ...t, threadProposals: remaining, updatedAt: Date.now() }
    const { threadProposals: _cleared, ...rest } = t
    return { ...rest, updatedAt: Date.now() }
  })
  store.emit('threads_changed')
}

/** Bind a thread to the checked-out branch on first message; never overwrites. */
export function bindThreadGitBranchIfUnset(
  store: AppStore,
  threadId: string,
  branch: string,
): void {
  const thread = getThreadById(store, threadId)
  if (!thread || thread.gitBranch) return
  setThreadGitBranch(store, threadId, branch)
}

/** Mirror the main-process first-message transaction into renderer state. */
export function applyPreparedThreadCheckout(
  store: AppStore,
  threadId: string,
  prepared: PreparedThreadCheckout,
): void {
  const previousWorktreePath = getThreadById(store, threadId)?.worktree?.path
  const applied = patchThreadAnywhere(store, threadId, (thread) => ({
    ...thread,
    worktreeChoice: prepared.choice,
    ...(prepared.branch ? { gitBranch: prepared.branch } : {}),
    ...(prepared.worktree ? { worktree: prepared.worktree } : {}),
    ...(prepared.deferredWorktree ? { deferredWorktree: prepared.deferredWorktree } : {}),
    updatedAt: Date.now(),
  }))
  if (!applied) return
  store.emit('threads_changed')
  if (prepared.worktree && prepared.worktree.path !== previousWorktreePath) {
    store.emit('thread_checkout_changed', threadId)
  }
  store.emit('git_branch_changed')
}
