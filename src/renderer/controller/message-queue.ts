import type { AppStore } from '@shared/store/store.ts'
import type { ApiClient } from '../../preload/api.d.ts'
import type { AgentRunPayload } from '@shared/types/skills.ts'
import type {
  Message,
  ProtectedHumanTurnDisplay,
  QueuedUserMessage,
  Thread,
  UserContent,
} from '@shared/types'
import type { QueuedMessageOrigin } from '@shared/types/thread.ts'
import { DEFAULT_APP_CHAT_MODEL } from '@shared/lm-studio-defaults.ts'
import {
  addMessage,
  clearContextSnapshot,
  getThreadById,
  patchThreadAnywhere,
  setQueuePaused,
  setThreadStatus,
} from '@shared/store/thread-helpers.ts'
import {
  reviewReportModelContext,
  reviewReportsAwaitingModel,
} from '@shared/store/review-reports.ts'
import { syncAgentActivity } from '../agent-activity.ts'
import {
  canContinue,
  DEFAULT_CONTINUATION_BUDGET,
  DEFAULT_CROSS_THREAD_PROMPT_BUDGET,
} from '@copse/agent/hooks/continuation-budget.ts'
import { ensureThreadMessages } from './thread-hydration.ts'
import { mark as perfMark } from '../perf.ts'
import { isAgentTurnBusyError } from '@shared/agent-turn-busy.ts'
import { sshThreadRefusal } from '@shared/ssh-thread-refused.ts'
import { turnRefusedInWindow } from '@shared/turn-refused-in-window.ts'
import { showToast } from '../views/toast.ts'
import { isSubthreadPromptHeldError } from '@shared/thread-prompt.ts'
import { markSendNowAbort } from './send-now-aborts.ts'
import {
  afterThreadWrites,
  flushPendingThreadPersistence,
  loadPersistedThread,
  persistThreadMetadataNow,
  persistThreadMessageNow,
} from './persistence.ts'
import { ipcErrorMessage } from '../ipc-error-message.ts'

const steeringPersistenceInFlight = new WeakMap<AppStore, Set<string>>()

function steeringPersistenceKey(projectId: string, threadId: string, messageId: string): string {
  return `${projectId}\0${threadId}\0${messageId}`
}

function beginSteeringPersistence(
  store: AppStore,
  projectId: string,
  threadId: string,
  messageId: string,
): () => void {
  let inFlight = steeringPersistenceInFlight.get(store)
  if (!inFlight) {
    inFlight = new Set()
    steeringPersistenceInFlight.set(store, inFlight)
  }
  const key = steeringPersistenceKey(projectId, threadId, messageId)
  inFlight.add(key)
  return (): void => {
    inFlight.delete(key)
    if (inFlight.size === 0) steeringPersistenceInFlight.delete(store)
  }
}

export function queuedSteeringIsBusy(
  store: AppStore,
  projectId: string,
  thread: Thread,
  item: QueuedUserMessage,
): boolean {
  return (
    steeringPersistenceInFlight
      .get(store)
      ?.has(steeringPersistenceKey(projectId, thread.id, item.messageId)) === true ||
    queuedSteeringIsPending(thread, item)
  )
}

/**
 * A **held** queued message (decisions 5 & 16): `autoDispatch: false` means the
 * drain loop must skip it — it never auto-submits at idle; only an explicit human
 * action (release / send-now) dispatches it. Absent/other means a normal
 * auto-draining item.
 */
export function isHeldMessage(item: QueuedUserMessage): boolean {
  return item.autoDispatch === false
}

/**
 * Whether a queued message is a **machine-initiated** continuation (decision 5):
 * a hook-originated item (hook send-now, `stop` / `subagentStop` follow-ups).
 * Only these consume the auto-continuation budget at drain time — human-authored
 * queued messages never do.
 */
export function isMachineContinuation(item: QueuedUserMessage): boolean {
  return item.origin !== undefined
}

/** The thread: operation namespace is written by acceptThreadPrompt, including persisted queues. */
function isCrossThreadPrompt(item: QueuedUserMessage): boolean {
  return item.origin?.kind === 'machine' && item.origin.operationId.startsWith('thread:')
}

function crossThreadBudgetHeldNote(): string {
  return `Cross-thread prompt allowance reached — ${String(DEFAULT_CROSS_THREAD_PROMPT_BUDGET)} prompts from this sender's user turn have run here. This prompt is held; release it to continue, or send a new instruction in the sender thread for a fresh allowance.`
}

export function continuationBudgetHeldNote(): string {
  return `Auto-continuation budget reached — ${String(DEFAULT_CONTINUATION_BUDGET)} machine-initiated follow-ups have run in this turn. The next automatic follow-up is held; release it to continue (that starts a fresh turn with a reset budget).`
}

/**
 * Whether a hook output's epoch is **stale** relative to the thread's current
 * turn tree (decision 16). An output from a non-current epoch must never abort or
 * auto-submit — its send-now downgrades to held. A message with no epoch (a
 * human-authored item) is never stale; a thread with no recorded current epoch
 * has no newer turn tree to be stale against, so nothing is stale yet.
 */
export function isStaleEpoch(thread: Pick<Thread, 'currentEpoch'>, epoch: string): boolean {
  return thread.currentEpoch !== undefined && thread.currentEpoch !== epoch
}

/** Mint a fresh turn-tree epoch for a human-initiated submission (decision 16). */
function newEpoch(): string {
  return globalThis.crypto.randomUUID()
}

/**
 * Start a fresh turn tree for a human-initiated submission (decision 16): record
 * a new `currentEpoch` on the thread so any in-flight async hook carrying an
 * older epoch is recognised as **stale** when its output lands. Called at the
 * human entry points (a typed prompt that dispatches, a held-message release);
 * the authoritative turn-tree ledger that keeps this in lock-step with the main
 * process's dispatch epoch is C3. Returns the new epoch.
 */
export function startHumanTurnTree(store: AppStore, threadId: string): string {
  return startRootTurnTree(store, threadId)
}

/**
 * Start a fresh root turn for a scheduled automation. A schedule is its own
 * user-authorized root (not a continuation of another chat), so it receives a
 * new epoch and the normal full continuation budget.
 */
export function startAutomationTurnTree(store: AppStore, threadId: string): string {
  return startRootTurnTree(store, threadId)
}

function startRootTurnTree(store: AppStore, threadId: string): string {
  const epoch = newEpoch()
  // Navigation can carry a pending human send into the background before
  // checkout completes. Reset the owning thread's epoch and budget there too.
  patchThreadAnywhere(store, threadId, (t) => ({
    ...t,
    currentEpoch: epoch,
    continuationUsed: 0,
    crossThreadPromptsUsed: 0,
  }))
  return epoch
}

/**
 * Fold a finished run's in-process machine-turn spend back onto the thread's
 * per-turn-tree counter (C3 run→drain direction, decision 5 / E3). The run seeds
 * the main-process ledger from `Thread.continuationUsed` (drain→run) and spends
 * against it as its in-run tighteners (todo closeout / pre-review gate /
 * remediation) run; this closes the loop so the renderer's *next* queue drain
 * sees that spend and still enforces the shared cap.
 *
 * Guarded on the turn-tree epoch (decision 16): a human action since the run
 * started (typed prompt / send-now / release) mints a fresh `currentEpoch` and
 * resets the budget, so a fold-back from the *old* turn tree must be dropped —
 * never clobber the reset. The counter only moves up (monotonic within a turn
 * tree, matching the ledger's `seed`).
 *
 * A thread that never minted an epoch (no `currentEpoch`) still folds back:
 * the run keyed its ledger by the thread id (the main-process fallback), so a
 * fold-back carrying `turnTreeId === threadId` is this thread's own spend, not
 * a stale one — dropping it would undercount and let the next run exceed the
 * cap. A human reset always mints an epoch, so once `currentEpoch` exists the
 * thread-id fallback no longer matches and genuinely stale reports still drop.
 */
export function foldBackContinuationUsed(
  store: AppStore,
  threadId: string,
  turnTreeId: string,
  used: number,
): void {
  // Background-aware (#1841): the report arrives just before `done`, which can
  // land while the thread's project is switched away from.
  const thread = getThreadById(store, threadId)
  if (!thread) return
  const currentKey = thread.currentEpoch ?? threadId
  if (currentKey !== turnTreeId) return
  const next = Math.max(thread.continuationUsed ?? 0, used)
  if (next === (thread.continuationUsed ?? 0)) return
  patchThreadAnywhere(store, threadId, (t) => ({ ...t, continuationUsed: next }))
}

/**
 * Stamp hook provenance (decision 10) onto a message so a hook-originated turn
 * stays marked once it dispatches (leaving the pending queue) and — via the
 * spine — after a reload. Keeps the message role `user` for the LLM.
 */
function setMessageHookOrigin(
  store: AppStore,
  messageId: string,
  origin: QueuedMessageOrigin,
): void {
  const threads = store.getState().threads.map((t) => ({
    ...t,
    messages: t.messages.map((m) => (m.id !== messageId ? m : { ...m, origin })),
  }))
  store.setState({ threads })
}

export function refreshAgentRunPayload(
  store: AppStore,
  threadId: string,
  { reviewContext: _stale, executionMode: _previousMode, ...payload }: AgentRunPayload,
  queuedModel?: string,
): AgentRunPayload {
  const thread = getThreadById(store, threadId)
  // Reviews the user ran since the model's last reply (#2519), read at dispatch
  // time: a review that finished while this message sat queued still goes with
  // it, and one the model has already replied after never goes again.
  const reviewContext = thread
    ? reviewReportModelContext(reviewReportsAwaitingModel(thread))
    : undefined
  const selectedModel = queuedModel ?? thread?.model
  return {
    ...payload,
    ...(thread?.executionMode === 'agent' ? { executionMode: 'agent' as const } : {}),
    ...(reviewContext !== undefined ? { reviewContext } : {}),
    priorTodos: thread?.todos ?? payload.priorTodos ?? [],
    ...(thread?.workingBrief !== undefined ? { workingBrief: thread.workingBrief } : {}),
    // A queued human prompt carries its own model snapshot; hook-authored
    // prompts without one follow the live thread selection. Absent → main uses
    // the global default.
    ...(selectedModel !== undefined ? { model: selectedModel } : {}),
    // The composer's reasoning dial, read at dispatch time for the same reason:
    // turning it up while a message sits queued should apply to that message.
    ...(thread?.reasoning !== undefined ? { reasoning: thread.reasoning } : {}),
    // The thread's named profile, so main adds its current instructions.
    ...(thread?.profileId !== undefined ? { profileId: thread.profileId } : {}),
    // C3: thread the turn-tree epoch + the machine turns already spent so the
    // main-process continuation ledger keys and seeds the same counter this
    // renderer enforces at drain time (decision 5 / 16). Read at dispatch time so
    // a queue-drain continuation carries the up-to-date spent count.
    ...(thread?.currentEpoch !== undefined ? { turnTreeId: thread.currentEpoch } : {}),
    ...(thread?.continuationUsed !== undefined
      ? { continuationBudgetUsed: thread.continuationUsed }
      : {}),
  }
}

type AgentRunApi = {
  agent: Pick<ApiClient['agent'], 'run'>
  threadPrompts?: Pick<ApiClient['threadPrompts'], 'canDispatch'>
}

// A queued dispatch stays pending until main either rejects it as busy or the
// accepted turn finishes. `done` can cross the IPC boundary before the invoke
// promise settles; while that happens, do not let its queue drain overtake the
// item whose acceptance is still unknown (#1881).
const pendingDispatches = new WeakMap<AppStore, Map<string, number>>()

function beginPendingDispatch(store: AppStore, threadId: string): void {
  const byThread = pendingDispatches.get(store) ?? new Map<string, number>()
  byThread.set(threadId, (byThread.get(threadId) ?? 0) + 1)
  pendingDispatches.set(store, byThread)
}

function finishPendingDispatch(store: AppStore, threadId: string): void {
  const byThread = pendingDispatches.get(store)
  const count = byThread?.get(threadId) ?? 0
  if (count <= 1) byThread?.delete(threadId)
  else byThread?.set(threadId, count - 1)
}

export function hasPendingDispatch(store: AppStore, threadId: string): boolean {
  return (pendingDispatches.get(store)?.get(threadId) ?? 0) > 0
}

/** Snapshot an optimistic bubble for display-only reconciliation in main. */
function protectedHumanTurnDisplay(
  store: AppStore,
  threadId: string,
  messageId: string,
): ProtectedHumanTurnDisplay | undefined {
  const message = getThreadById(store, threadId)?.messages.find(
    (candidate) => candidate.id === messageId && candidate.role === 'user',
  )
  if (!message) return undefined
  return {
    messageId,
    snapshot: {
      content: message.content,
      ...(message.attachments !== undefined
        ? { attachments: message.attachments.map((attachment) => ({ ...attachment })) }
        : {}),
    },
  }
}

/**
 * Start a turn for `threadId`. Pass `queued` when the payload belongs to a user
 * message already in the transcript: if the main process turns the run away
 * because a turn it started is still in flight (a machine continuation or wake
 * the renderer has not heard about yet), the message goes back to the front of
 * the queue and sends when that turn ends, rather than being dropped behind an
 * "Unexpected error" toast (#1881). Any other rejection still reaches the global
 * handler.
 */
export function dispatchAgentRun(
  store: AppStore,
  api: AgentRunApi,
  threadId: string,
  payload: AgentRunPayload,
  queued?: QueuedUserMessage,
): void {
  dispatchAgentRunWithCharge(store, api, threadId, payload, queued)
}

/** An ephemeral receipt minted only by the drain that actually charged a prompt. */
type QueuedBudgetCharge = { chargedCount: number } & (
  | { kind: 'continuation' | 'legacy-cross-thread'; epoch: Thread['currentEpoch'] }
  | { kind: 'cross-thread'; scope: string }
)

function dispatchAgentRunWithCharge(
  store: AppStore,
  api: AgentRunApi,
  threadId: string,
  payload: AgentRunPayload,
  queued?: QueuedUserMessage,
  charge?: QueuedBudgetCharge,
): void {
  const { activeProjectId, backgroundThreads } = store.getState()
  const projectId =
    backgroundThreads.find((entry) => entry.thread.id === threadId)?.projectId ?? activeProjectId
  if (!projectId) throw new Error('Cannot run thread without an owning project')
  patchThreadAnywhere(store, threadId, (thread) => {
    if (thread.interruptedTurnAt === undefined) return thread
    const { interruptedTurnAt: _interruptedTurnAt, ...rest } = thread
    return rest
  })
  clearContextSnapshot(store, threadId)
  setThreadStatus(store, threadId, 'running')
  syncAgentActivity(store, threadId, false)
  perfMark('ttft:renderer-dispatch')
  if (queued) beginPendingDispatch(store, threadId)
  const runPayload = JSON.stringify(refreshAgentRunPayload(store, threadId, payload, queued?.model))
  const run = afterThreadWrites(projectId, threadId, async () => {
    const parentThreadId = queued ? subthreadParentOf(queued) : undefined
    const display = queued
      ? protectedHumanTurnDisplay(store, threadId, queued.messageId)
      : undefined
    if (!queued || parentThreadId === undefined) {
      const result = await api.agent.run(
        projectId,
        threadId,
        runPayload,
        undefined,
        display,
        queued?.mobilePromptGrantId,
      )
      if (result === 'cancelled') {
        if (queued) holdCancelledProtectedPrompt(store, threadId, queued, charge)
        else setThreadStatus(store, threadId, 'idle')
      }
      return
    }
    // The pre-check holds an already-revoked prompt without a round trip to the
    // dispatcher. Main still decides: a revoke can land between the two invokes,
    // so `agent.run` rechecks the parent's authority as it dispatches.
    const authorized = await api.threadPrompts
      ?.canDispatch(projectId, parentThreadId, threadId)
      .catch(() => false)
    if (authorized) {
      try {
        const result = await api.agent.run(
          projectId,
          threadId,
          runPayload,
          {
            parentThreadId,
            ...(queued.threadPromptGrantId !== undefined
              ? { promptGrantId: queued.threadPromptGrantId }
              : {}),
          },
          display,
        )
        if (result === 'cancelled') holdCancelledProtectedPrompt(store, threadId, queued, charge)
        return
      } catch (err) {
        if (!isSubthreadPromptHeldError(err)) throw err
      }
    }
    holdQueuedPrompt(store, threadId, queued, charge)
  })
  // An SSH thread's host would not take it, or this window runs no turns and
  // the turn host would not take it: no turn ran, so the thread is idle again,
  // the reason shows, and a queued prompt waits for the user.
  const refused = (err: unknown): boolean => {
    const reason = sshThreadRefusal(err) ?? turnRefusedInWindow(err)
    if (reason === null) return false
    setThreadStatus(store, threadId, 'idle')
    syncAgentActivity(store, threadId, false)
    showToast(reason, { variant: 'error' })
    return true
  }
  if (!queued) {
    void run.catch((err: unknown) => {
      if (!refused(err)) throw err
    })
    return
  }
  void run
    .catch((err: unknown) => {
      if (refused(err)) {
        holdQueuedPrompt(store, threadId, queued, charge)
        return
      }
      if (!isAgentTurnBusyError(err)) throw err
      requeueBusyMessage(store, api, threadId, queued, charge)
    })
    .finally(() => {
      finishPendingDispatch(store, threadId)
      // `done` may have tried to drain while the invoke result was still in
      // flight. Once acceptance is known, resume from the true queue front.
      if (getThreadById(store, threadId)?.status === 'idle') {
        drainMessageQueue(store, api, threadId)
      }
    })
}

const SUBTHREAD_OPERATION_PREFIX = 'subthread:'

/** The parent whose delegated prompt this is, when it came from the `subthreads` tool. */
function subthreadParentOf(item: QueuedUserMessage): string | undefined {
  const operationId = item.origin?.kind === 'machine' ? item.origin.operationId : ''
  return operationId.startsWith(SUBTHREAD_OPERATION_PREFIX)
    ? operationId.slice(SUBTHREAD_OPERATION_PREFIX.length)
    : undefined
}

/** Return only the still-owned charge, never a manual dispatch's unrelated spend. */
function refundedQueuedBudget(
  thread: Thread,
  charge: QueuedBudgetCharge | undefined,
): Pick<Thread, 'continuationUsed' | 'crossThreadPromptsUsed' | 'crossThreadPromptCounts'> {
  if (!charge || charge.chargedCount <= 0) return {}
  if (charge.kind === 'cross-thread') {
    if (thread.crossThreadPromptCounts?.[charge.scope] !== charge.chargedCount) return {}
    return {
      crossThreadPromptCounts: {
        ...thread.crossThreadPromptCounts,
        [charge.scope]: charge.chargedCount - 1,
      },
    }
  }
  if (thread.currentEpoch !== charge.epoch) return {}
  if (charge.kind === 'legacy-cross-thread')
    return thread.crossThreadPromptsUsed === charge.chargedCount
      ? { crossThreadPromptsUsed: charge.chargedCount - 1 }
      : {}
  return thread.continuationUsed === charge.chargedCount
    ? { continuationUsed: charge.chargedCount - 1 }
    : {}
}

/**
 * Put a prompt that no turn ran back at the queue front, held: a delegated one
 * whose parent lost orchestration, or one an SSH host would not take. It never
 * auto-drains, and the budget unit its drain charged is returned.
 */
function holdQueuedPrompt(
  store: AppStore,
  threadId: string,
  item: QueuedUserMessage,
  charge: QueuedBudgetCharge | undefined,
): void {
  patchThreadAnywhere(store, threadId, (thread) => ({
    ...thread,
    status: 'idle',
    ...refundedQueuedBudget(thread, charge),
    pendingMessages: [{ ...item, autoDispatch: false }, ...(thread.pendingMessages ?? [])],
    updatedAt: Date.now(),
  }))
  syncAgentActivity(store, threadId, false)
  store.emit('message_queued', threadId, item.messageId)
  store.emit('threads_changed')
}

function requeueBusyMessage(
  store: AppStore,
  api: AgentRunApi,
  threadId: string,
  item: QueuedUserMessage,
  charge: QueuedBudgetCharge | undefined,
): void {
  patchThreadAnywhere(store, threadId, (t) => {
    const pending = t.pendingMessages ?? []
    if (pending.some((entry) => entry.messageId === item.messageId)) return t
    const requeued = { ...t, pendingMessages: [item, ...pending], updatedAt: Date.now() }
    return { ...requeued, ...refundedQueuedBudget(t, charge) }
  })
  store.emit('message_queued', threadId, item.messageId)
  store.emit('threads_changed')
  // The turn holding the slot normally ends after this rejection arrives, and its
  // `done` drains the queue. If that `done` got here first the thread is already
  // idle and nothing else will drain it.
  if (getThreadById(store, threadId)?.status === 'idle') drainMessageQueue(store, api, threadId)
}

/** A cancelled protected review returns the optimistic bubble as an explicit hold. */
function holdCancelledProtectedPrompt(
  store: AppStore,
  threadId: string,
  item: QueuedUserMessage,
  charge: QueuedBudgetCharge | undefined,
): void {
  patchThreadAnywhere(store, threadId, (thread) => {
    const pending = thread.pendingMessages ?? []
    // A cancelled mobile claim is expired, replayed or mismatched. Retain the
    // prompt, but discard that authority so a later desktop send must open the
    // ordinary protected review window.
    const {
      mobilePromptGrantId: _mobilePromptGrantId,
      threadPromptGrantId: _threadPromptGrantId,
      ...heldItem
    } = item
    const held = pending.some((entry) => entry.messageId === item.messageId)
      ? pending.map((entry) => {
          if (entry.messageId !== item.messageId) return entry
          const {
            mobilePromptGrantId: _mobileGrant,
            threadPromptGrantId: _threadGrant,
            ...rest
          } = entry
          return { ...rest, autoDispatch: false as const }
        })
      : [{ ...heldItem, autoDispatch: false as const }, ...pending]
    return {
      ...thread,
      ...refundedQueuedBudget(thread, charge),
      status: 'idle',
      pendingMessages: held,
      updatedAt: Date.now(),
    }
  })
  syncAgentActivity(store, threadId, false)
  store.emit('message_queued', threadId, item.messageId)
  store.emit('threads_changed')
}

export function enqueueUserMessage(
  store: AppStore,
  threadId: string,
  item: QueuedUserMessage,
): void {
  // Human prompts can enter the queue through the composer, mobile chat,
  // resend, reviewer input, or a finished code-block run. Snapshot the model at
  // this shared boundary so every surface keeps the selection that was active
  // when the prompt queued. Hook follow-ups intentionally stay unresolved and
  // follow the live thread model unless the user picks one on the queued card.
  const queued =
    item.model !== undefined || isMachineContinuation(item)
      ? item
      : {
          ...item,
          model:
            getThreadById(store, threadId)?.model ??
            store.getState().settings?.model ??
            DEFAULT_APP_CHAT_MODEL,
        }
  patchThreadAnywhere(store, threadId, (t) => ({
    ...t,
    pendingMessages: [...(t.pendingMessages ?? []), queued],
    updatedAt: Date.now(),
  }))
  store.emit('message_queued', threadId, queued.messageId)
  store.emit('threads_changed')
}

/** Pin a model to one queued prompt without changing the thread's live default. */
export function updateQueuedMessageModel(
  store: AppStore,
  threadId: string,
  messageId: string,
  model: string,
): void {
  const thread = getThreadById(store, threadId)
  if (!thread?.pendingMessages?.some((item) => item.messageId === messageId)) return
  patchThreadAnywhere(store, threadId, (t) => ({
    ...t,
    pendingMessages: (t.pendingMessages ?? []).map((item) =>
      item.messageId === messageId ? { ...item, model } : item,
    ),
    updatedAt: Date.now(),
  }))
  store.emit('threads_changed')
}

export function drainMessageQueue(store: AppStore, api: AgentRunApi, threadId: string): void {
  if (hasPendingDispatch(store, threadId)) return
  const thread = getThreadById(store, threadId)
  if (!thread || thread.status !== 'idle' || thread.queuePaused) return
  const pending = thread.pendingMessages ?? []
  if (pending.length === 0) return

  // Held items (decision 5): `drainMessageQueue` skips them entirely — a held
  // message never auto-submits at idle; only an explicit human action dispatches
  // it. A queue of only held items drains nothing.
  //
  // Auto-continuation budget (decision 5): a machine-initiated continuation (a
  // hook-originated item) consumes one unit of the turn tree's budget when it
  // *drains* — checked here, not at enqueue. Over budget, the item flips to
  // **held** (`autoDispatch: false`) with a visible thread note; the drain then
  // continues past it, so a human-authored item behind an over-budget machine
  // item still submits. Cross-thread prompts use their independent allowance;
  // human-authored items never consume either budget.
  let used = thread.continuationUsed ?? 0
  let crossThreadUsed = thread.crossThreadPromptsUsed ?? 0
  const crossThreadCounts = { ...thread.crossThreadPromptCounts }
  let next: QueuedUserMessage | undefined
  const heldByBudget: string[] = []
  const heldByCrossThreadBudget: string[] = []
  const heldByEpoch: string[] = []
  for (const item of pending) {
    if (isHeldMessage(item)) continue
    if (isCrossThreadPrompt(item)) {
      const scope = item.origin?.kind === 'machine' ? item.origin.crossThreadScope : undefined
      const count = scope === undefined ? crossThreadUsed : (crossThreadCounts[scope] ?? 0)
      if (!canContinue(count, DEFAULT_CROSS_THREAD_PROMPT_BUDGET)) {
        heldByCrossThreadBudget.push(item.messageId)
        continue
      }
      if (scope === undefined) crossThreadUsed += 1
      else crossThreadCounts[scope] = count + 1
      next = item
      break
    }
    if (isMachineContinuation(item)) {
      // The item may have been current when it arrived, then waited behind a
      // human prompt. Recheck at dispatch so old work cannot enter the new task.
      // Hook writers always supply an epoch. Peer/subthread prompts do not;
      // keep their separate authorization checks in dispatchAgentRun unchanged.
      if (item.epoch !== undefined && isStaleEpoch(thread, item.epoch)) {
        heldByEpoch.push(item.messageId)
        continue
      }
      if (!canContinue(used)) {
        heldByBudget.push(item.messageId)
        continue
      }
      used += 1
      next = item
      break
    }
    next = item
    break
  }

  if (
    !next &&
    heldByBudget.length === 0 &&
    heldByCrossThreadBudget.length === 0 &&
    heldByEpoch.length === 0
  )
    return

  // Queuing a human prompt must not invalidate the task still running. Its
  // own task starts only when the queue selects it for dispatch.
  if (next && !isMachineContinuation(next)) startHumanTurnTree(store, threadId)

  const rest = pending.filter((item) => item !== next)
  const held = new Set([...heldByBudget, ...heldByCrossThreadBudget, ...heldByEpoch])
  patchThreadAnywhere(store, threadId, (t) => {
    const { pendingMessages: _removed, ...restThread } = t
    const messages = movePendingUserMessagesToEnd(t.messages, pending)
    // Stale and over-budget work requires an explicit human Release.
    const nextPending = rest.map((item) =>
      held.has(item.messageId) ? { ...item, autoDispatch: false as const } : item,
    )
    const base =
      nextPending.length > 0
        ? { ...restThread, messages, pendingMessages: nextPending, updatedAt: Date.now() }
        : { ...restThread, messages, updatedAt: Date.now() }
    // Record the machine turn we are about to dispatch so the next drain (and the
    // run payload's seed) reflect it (decision 5).
    if (next && isCrossThreadPrompt(next))
      return {
        ...base,
        crossThreadPromptsUsed: crossThreadUsed,
        crossThreadPromptCounts: crossThreadCounts,
      }
    return next && isMachineContinuation(next) ? { ...base, continuationUsed: used } : base
  })
  // One visible note when the budget forced items to held (decision 5).
  if (heldByBudget.length > 0) addMessage(store, threadId, 'error', continuationBudgetHeldNote())
  if (heldByCrossThreadBudget.length > 0)
    addMessage(store, threadId, 'error', crossThreadBudgetHeldNote())

  store.emit('threads_changed')
  if (next) {
    let charge: QueuedBudgetCharge | undefined
    if (isCrossThreadPrompt(next)) {
      const scope = next.origin?.kind === 'machine' ? next.origin.crossThreadScope : undefined
      charge =
        scope === undefined
          ? {
              kind: 'legacy-cross-thread',
              chargedCount: crossThreadUsed,
              epoch: thread.currentEpoch,
            }
          : { kind: 'cross-thread', chargedCount: crossThreadCounts[scope] ?? 0, scope }
    } else if (isMachineContinuation(next)) {
      charge = { kind: 'continuation', chargedCount: used, epoch: thread.currentEpoch }
    }
    dispatchAgentRunWithCharge(store, api, threadId, next.payload, next, charge)
  }
}

export function movePendingUserMessagesToEnd(
  messages: Message[],
  pending: QueuedUserMessage[],
): Message[] {
  const messagesById = new Map(messages.map((message) => [message.id, message]))
  const pendingMessages: Message[] = []
  const movedIds = new Set<string>()
  for (const item of pending) {
    const message = messagesById.get(item.messageId)
    if (!message || message.role !== 'user' || movedIds.has(message.id)) continue
    pendingMessages.push(message)
    movedIds.add(message.id)
  }
  if (pendingMessages.length === 0) return messages

  const settledMessages = messages.filter((message) => !movedIds.has(message.id))
  const nextMessages = [...settledMessages, ...pendingMessages]
  const alreadyInOrder = nextMessages.every((message, index) => message === messages[index])
  return alreadyInOrder ? messages : nextMessages
}

async function runningThreadIdsOrNone(api: ApiClient): Promise<string[] | null> {
  try {
    return await api.agent.runningThreadIds()
  } catch {
    return null
  }
}

export async function resumePendingQueues(
  store: AppStore,
  api: ApiClient,
  isCurrent: () => boolean = () => true,
): Promise<void> {
  // A crash mid-run can leave status stuck at running with no live main-process
  // run — but the main process is long-lived and may genuinely still be
  // streaming a thread the renderer is only now (re)loading (e.g. a window
  // reload, or switching back to a project while its run kept going). Ask
  // which threads actually have a live run before trusting the persisted flag,
  // so a real run's status isn't flipped to idle out from under it, hiding its
  // stop control while it keeps producing output (#1406).
  //
  // Asking is best-effort: this runs behind `void` at both call sites, so an IPC
  // rejection here would otherwise strand the whole resume — no queue drained and
  // no stale `queuePaused` cleared — on an unhandled rejection nothing observes.
  // If the query fails, keep the existing idle/queue recovery, but do not
  // offer a retry: we cannot prove the old run stopped.
  const runningThreadIds = await runningThreadIdsOrNone(api)
  if (!isCurrent()) return
  const reallyRunning = new Set(runningThreadIds ?? [])
  for (const thread of store.getState().threads) {
    // A fresh session has no open inline editors, so a persisted pause is stale.
    if (thread.queuePaused) setQueuePaused(store, thread.id, false)
    let status = thread.status
    // A send or retry can start while the live-run query is in flight, or
    // still be waiting for transcript writes before reaching main. Let its
    // dispatch settle it instead of offering another retry on a stale answer.
    if (
      status === 'running' &&
      !reallyRunning.has(thread.id) &&
      !hasPendingDispatch(store, thread.id)
    ) {
      if (runningThreadIds !== null) {
        patchThreadAnywhere(store, thread.id, (current) => ({
          ...current,
          interruptedTurnAt: Date.now(),
        }))
      }
      setThreadStatus(store, thread.id, 'idle')
      status = 'idle'
    }
    if (status === 'idle' && (thread.pendingMessages?.length ?? 0) > 0) {
      // Threads load as metadata only, so a queue resuming after a restart can
      // be the first thing to touch a transcript that was never read. Load it
      // before the drain streams into it, or the thread renders as a
      // conversation that began mid-sentence. Sequenced per thread rather than
      // awaited here so one slow read cannot hold up the other threads' resumes.
      const projectId = store.getState().activeProjectId
      const threadId = thread.id
      if (projectId) {
        void ensureThreadMessages(projectId, threadId).then(() => {
          if (store.getState().activeProjectId !== projectId) return
          drainMessageQueue(store, api, threadId)
        })
      } else {
        drainMessageQueue(store, api, threadId)
      }
    }
  }
}

export function queuedMessageIds(thread: { pendingMessages?: QueuedUserMessage[] }): Set<string> {
  return new Set((thread.pendingMessages ?? []).map((item) => item.messageId))
}

/** The user-authored text portion of a queued payload (the editable bit). */
export function queuedPayloadText(payload: AgentRunPayload): string {
  const content = payload.content
  if (typeof content === 'string') return content
  return content.find((block) => block.type === 'text')?.text ?? ''
}

function withPayloadText(content: UserContent, text: string): UserContent {
  if (typeof content === 'string') return text
  const firstText = content.findIndex((block) => block.type === 'text')
  if (firstText === -1) return [...content, { type: 'text' as const, text }]
  return content.map((block, index) =>
    index === firstText && block.type === 'text' ? { ...block, text } : block,
  )
}

/**
 * Persist an inline edit to a queued message: updates both the run payload (what
 * the agent receives) and the displayed bubble text.
 */
function replaceQueuedMessageText(
  store: AppStore,
  projectId: string,
  threadId: string,
  messageId: string,
  text: string,
): void {
  patchQueuedMessageOwner(store, projectId, threadId, (current) =>
    replaceQueuedMessageTextInThread(current, messageId, text),
  )
  store.emit('threads_changed')
}

function replaceQueuedMessageTextInThread(thread: Thread, messageId: string, text: string): Thread {
  const item = thread.pendingMessages?.find((pending) => pending.messageId === messageId)
  if (!item) return thread
  const editedByUser = item.origin?.kind === 'hook'
  return {
    ...thread,
    pendingMessages: (thread.pendingMessages ?? []).map((pending) => {
      if (pending.messageId !== messageId) return pending
      // Editing requires fresh desktop review. An authenticated phone grant
      // authorizes only the exact text that crossed the HTTP boundary.
      const {
        mobilePromptGrantId: _mobilePromptGrantId,
        threadPromptGrantId: _threadPromptGrantId,
        ...editable
      } = pending
      return {
        ...editable,
        payload: {
          ...pending.payload,
          content: withPayloadText(pending.payload.content, text),
        },
        // Editing a hook-originated message keeps `kind: 'hook'` but
        // flips `editedByUser` so the spine stays honest (decision 10).
        ...(editedByUser ? { editedByUser: true } : {}),
      }
    }),
    messages: thread.messages.map((message) =>
      message.id !== messageId
        ? message
        : { ...message, content: text, ...(editedByUser ? { editedByUser: true } : {}) },
    ),
    updatedAt: Date.now(),
  }
}

export function updateQueuedMessageText(
  store: AppStore,
  threadId: string,
  messageId: string,
  text: string,
): void {
  const owner = getQueuedMessageOwner(store, threadId, messageId)
  if (!owner || queuedSteeringIsBusy(store, owner.projectId, owner.thread, owner.item)) return
  replaceQueuedMessageText(store, owner.projectId, threadId, messageId, text)
}

/**
 * Run a queued message immediately: move it to the front of the queue, lift any
 * editing pause, then abort the active run. The trailing `done` chunk triggers
 * the normal FIFO drain, which now dispatches this message first.
 */
/** Apply a deletion result only to the project that started it. */
function patchQueuedMessageOwner(
  store: AppStore,
  projectId: string,
  threadId: string,
  patch: (thread: Thread) => Thread,
): void {
  const state = store.getState()
  if (
    state.activeProjectId === projectId &&
    state.threads.some((thread) => thread.id === threadId)
  ) {
    store.setState({
      threads: state.threads.map((thread) => (thread.id === threadId ? patch(thread) : thread)),
    })
  } else {
    store.setState({
      backgroundThreads: state.backgroundThreads.map((entry) =>
        entry.projectId === projectId && entry.thread.id === threadId
          ? { ...entry, thread: patch(entry.thread) }
          : entry,
      ),
    })
  }
  store.emit('threads_changed')
}

function getProjectThread(
  store: AppStore,
  projectId: string,
  threadId: string,
): Thread | undefined {
  const state = store.getState()
  if (state.activeProjectId === projectId) {
    const active = state.threads.find((thread) => thread.id === threadId)
    if (active) return active
  }
  return state.backgroundThreads.find(
    (entry) => entry.projectId === projectId && entry.thread.id === threadId,
  )?.thread
}

function getQueuedMessageOwner(
  store: AppStore,
  threadId: string,
  messageId: string,
): { projectId: string; thread: Thread; item: QueuedUserMessage } | undefined {
  const state = store.getState()
  const active = state.threads.find((thread) => thread.id === threadId)
  const activeItem = active?.pendingMessages?.find((item) => item.messageId === messageId)
  if (state.activeProjectId && active && activeItem) {
    return { projectId: state.activeProjectId, thread: active, item: activeItem }
  }
  for (const entry of state.backgroundThreads) {
    if (entry.thread.id !== threadId) continue
    const item = entry.thread.pendingMessages?.find(
      (candidate) => candidate.messageId === messageId,
    )
    if (item) return { projectId: entry.projectId, thread: entry.thread, item }
  }
  return undefined
}

function withProjectMessage(thread: Thread, role: Message['role'], content: string): Thread {
  const message: Message = {
    id: globalThis.crypto.randomUUID(),
    role,
    content,
    toolCalls: [],
    createdAt: Date.now(),
  }
  return {
    ...thread,
    messages: [...thread.messages, message],
    updatedAt: Date.now(),
  }
}

/** Hold against automatic draining, then await the durable deletion before hiding it. */
export async function deleteQueuedMessage(
  store: AppStore,
  api: ApiClient,
  threadId: string,
  messageId: string,
): Promise<void> {
  const owner = getQueuedMessageOwner(store, threadId, messageId)
  if (!owner || queuedSteeringIsBusy(store, owner.projectId, owner.thread, owner.item)) return
  const { projectId } = owner
  patchQueuedMessageOwner(store, projectId, threadId, (current) => ({
    ...current,
    pendingMessages: (current.pendingMessages ?? []).map((item) =>
      item.messageId === messageId ? { ...item, autoDispatch: false } : item,
    ),
  }))
  await flushPendingThreadPersistence()
  await afterThreadWrites(projectId, threadId, () =>
    api.threads.deleteQueuedMessage(projectId, threadId, messageId),
  )
  if (store.getState().activeProjectId === projectId) {
    removeQueuedMessage(store, threadId, messageId)
  } else {
    patchQueuedMessageOwner(store, projectId, threadId, (current) => {
      const { pendingMessages: _removed, ...rest } = current
      const remaining =
        current.pendingMessages?.filter((item) => item.messageId !== messageId) ?? []
      return {
        ...rest,
        messages: current.messages.filter((message) => message.id !== messageId),
        ...(remaining.length ? { pendingMessages: remaining } : {}),
      }
    })
  }
}

/** Drop a queued follow-up from the FIFO list and remove its user bubble. */
export function removeQueuedMessage(store: AppStore, threadId: string, messageId: string): void {
  const thread = store.getState().threads.find((t) => t.id === threadId)
  if (!thread) return
  const pending = thread.pendingMessages ?? []
  if (!pending.some((p) => p.messageId === messageId)) return

  const remainingPending = pending.filter((p) => p.messageId !== messageId)
  const threads = store.getState().threads.map((t) => {
    if (t.id !== threadId) return t
    const { pendingMessages: _removed, ...rest } = t
    return {
      ...rest,
      messages: t.messages.filter((m) => m.id !== messageId),
      ...(remainingPending.length > 0 ? { pendingMessages: remainingPending } : {}),
      updatedAt: Date.now(),
    }
  })
  store.setState({ threads })
  store.emit('threads_changed')
}

export function sendQueuedMessageNow(
  store: AppStore,
  api: ApiClient,
  threadId: string,
  messageId: string,
): void {
  const item = getThreadById(store, threadId)?.pendingMessages?.find(
    (pending) => pending.messageId === messageId,
  )
  if (!item) return
  // A human selecting a machine-authored message authorizes a new task, just
  // like Release. Automatic hook send-now uses the existing task below.
  if (isMachineContinuation(item)) releaseHeldMessage(store, api, threadId, messageId)
  else prioritizeQueuedMessage(store, api, threadId, messageId)
}

function prioritizeQueuedMessage(
  store: AppStore,
  api: ApiClient,
  threadId: string,
  messageId: string,
): void {
  const thread = store.getState().threads.find((t) => t.id === threadId)
  const pending = thread?.pendingMessages ?? []
  const target = pending.find((p) => p.messageId === messageId)
  if (!thread || !target) return

  const reordered = [target, ...pending.filter((p) => p.messageId !== messageId)]
  const threads = store.getState().threads.map((t) => {
    if (t.id !== threadId) return t
    const { queuePaused: _removed, ...rest } = t
    return { ...rest, pendingMessages: reordered, updatedAt: Date.now() }
  })
  store.setState({ threads })
  store.emit('threads_changed')

  if (thread.status === 'running') {
    // Abort the live run (local or remote); its `done` chunk drains the reordered
    // queue head. Remote follow-up create retries on `409 agent_busy` until the
    // cancelled run settles — see `createRemoteRun` in remote-agent-client.ts.
    markSendNowAbort(threadId)
    void api.agent.abort(threadId, 'send_now')
  } else {
    drainMessageQueue(store, api, threadId)
  }
}

export function queuedSteeringIsPending(thread: Thread, item: QueuedUserMessage): boolean {
  return (
    thread.status === 'running' &&
    thread.nativeSteeringRunId !== undefined &&
    item.steeringRequested === thread.nativeSteeringRunId
  )
}

export function canSteerQueuedMessage(thread: Thread, item: QueuedUserMessage): boolean {
  return (
    thread.status === 'running' &&
    !!thread.nativeSteeringRunId &&
    !queuedSteeringIsPending(thread, item) &&
    item.origin === undefined &&
    typeof item.payload.content === 'string' &&
    item.payload.content.trim().length > 0 &&
    item.payload.content.length <= 16_000 &&
    (item.payload.invokedSkills?.length ?? 0) === 0 &&
    item.payload.invokedAgent === undefined
  )
}

/** Hold before crossing IPC, so a late boundary/Stop can never auto-submit the note. */
export async function steerQueuedMessage(
  store: AppStore,
  api: Pick<ApiClient, 'agent' | 'threads'>,
  threadId: string,
  messageId: string,
): Promise<void> {
  const owner = getQueuedMessageOwner(store, threadId, messageId)
  if (!owner || !canSteerQueuedMessage(owner.thread, owner.item)) return
  const { item, projectId, thread } = owner
  const originalMessage = thread.messages.find((message) => message.id === messageId)
  const runId = thread.nativeSteeringRunId
  if (!runId) return
  let sourceSnapshot = thread
  let sourceAvailable = true
  const hasCapturedPending = (candidate: Thread): boolean => {
    const pending = candidate.pendingMessages?.find((entry) => entry.messageId === messageId)
    const snapshotPending = sourceSnapshot.pendingMessages?.find(
      (entry) => entry.messageId === messageId,
    )
    const payload = pending && JSON.stringify(pending.payload)
    return (
      candidate.createdAt === thread.createdAt &&
      pending?.createdAt === item.createdAt &&
      (payload === JSON.stringify(item.payload) ||
        payload === (snapshotPending && JSON.stringify(snapshotPending.payload)))
    )
  }
  const hasCapturedNote = (candidate: Thread): boolean => {
    const message = candidate.messages.find((entry) => entry.id === messageId)
    const snapshotMessage = sourceSnapshot.messages.find((entry) => entry.id === messageId)
    const messageContent = message?.content
    return (
      hasCapturedPending(candidate) &&
      messageContent !== undefined &&
      (messageContent === originalMessage?.content || messageContent === snapshotMessage?.content)
    )
  }
  const withCapturedNote = (candidate: Thread): Thread => {
    const capturedMessage = sourceSnapshot.messages.find((entry) => entry.id === messageId)
    const capturedPending = sourceSnapshot.pendingMessages?.find(
      (entry) => entry.messageId === messageId,
    )
    if (!capturedMessage || !capturedPending) return candidate
    const pendingMessages = candidate.pendingMessages?.map((entry) =>
      entry.messageId === messageId ? capturedPending : entry,
    )
    return {
      ...candidate,
      messages: candidate.messages.map((entry) =>
        entry.id === messageId ? capturedMessage : entry,
      ),
      ...(pendingMessages ? { pendingMessages } : {}),
    }
  }
  const patchSource = (patch: (current: Thread) => Thread): void => {
    if (!sourceAvailable) return
    const live = getProjectThread(store, projectId, threadId)
    if (live) {
      if (!hasCapturedNote(live)) {
        sourceAvailable = false
        return
      }
      sourceSnapshot = patch(withCapturedNote(live))
      patchQueuedMessageOwner(store, projectId, threadId, () => sourceSnapshot)
      return
    }
    sourceSnapshot = patch(sourceSnapshot)
  }
  const refreshSourceAfterHostWait = async (): Promise<boolean> => {
    const live = getProjectThread(store, projectId, threadId)
    if (live) {
      if (!hasCapturedNote(live)) return false
      sourceSnapshot = live
      return true
    }
    try {
      const persisted = await loadPersistedThread(api, projectId, threadId)
      if (!persisted || !hasCapturedPending(persisted)) return false
      const messages = await api.threads.loadMessages(projectId, threadId)
      const hydrated: Thread = {
        ...persisted,
        messages,
        messagesLoaded: true,
      }
      if (!hasCapturedNote(hydrated)) return false
      sourceSnapshot = hydrated
      return true
    } catch {
      return false
    }
  }
  const finishPersistence = beginSteeringPersistence(store, projectId, threadId, messageId)
  const persistMetadata = async (): Promise<void> => {
    if (!sourceAvailable) throw new Error('The steering note source thread is no longer available')
    await persistThreadMetadataNow(api, projectId, sourceSnapshot)
  }
  try {
    patchSource((current) => ({
      ...current,
      pendingMessages: (current.pendingMessages ?? []).map((entry) =>
        entry.messageId === messageId
          ? { ...entry, autoDispatch: false as const, steeringRequested: runId }
          : entry,
      ),
    }))
    store.emit('threads_changed')
    try {
      await persistMetadata()
      const result = await afterThreadWrites(projectId, threadId, () =>
        api.agent.steer(projectId, threadId, messageId, runId),
      )
      sourceAvailable = await refreshSourceAfterHostWait()
      if (!sourceAvailable) return
      if (result.state === 'applied') {
        patchSource((current) => ({
          ...current,
          pendingMessages: (current.pendingMessages ?? []).filter(
            (entry) => entry.messageId !== messageId,
          ),
        }))
        store.emit('threads_changed')
        return
      }
      if (result.draft !== undefined) {
        const draft = result.draft
        patchSource((current) => replaceQueuedMessageTextInThread(current, messageId, draft))
      }
      try {
        if (result.draft !== undefined) {
          const message = sourceSnapshot.messages.find((candidate) => candidate.id === messageId)
          if (!message) throw new Error('The interrupted steering note is no longer available')
          await persistThreadMessageNow(api, projectId, threadId, message)
        }
      } catch (error) {
        if (result.draft !== undefined && originalMessage) {
          const { steeringRequested: _requested, ...originalHeld } = item
          patchSource((current) => ({
            ...current,
            messages: current.messages.map((message) =>
              message.id === messageId ? originalMessage : message,
            ),
            pendingMessages: (current.pendingMessages ?? []).map((entry) =>
              entry.messageId === messageId
                ? { ...originalHeld, autoDispatch: false as const, steeringRequested: runId }
                : entry,
            ),
            updatedAt: Date.now(),
          }))
          store.emit('threads_changed')
          try {
            await persistThreadMessageNow(api, projectId, threadId, originalMessage)
          } catch {
            // Keep the original note visible and held. The following metadata
            // flush retains a retryable local write intent without claiming that
            // the interrupted edit was saved.
          }
        }
        patchSource((current) => ({
          ...current,
          pendingMessages: (current.pendingMessages ?? []).map((entry) => {
            if (entry.messageId !== messageId) return entry
            const { steeringRequested: _requested, ...held } = entry
            return held
          }),
        }))
        store.emit('threads_changed')
        try {
          await persistMetadata()
        } catch {
          // The local held note remains visible for an explicit retry.
        }
        patchSource((current) =>
          withProjectMessage(
            current,
            'error',
            ipcErrorMessage(error, 'Steering failed. Your note remains held.'),
          ),
        )
        return
      }
      patchSource((current) => ({
        ...current,
        pendingMessages: (current.pendingMessages ?? []).map((entry) => {
          if (entry.messageId !== messageId) return entry
          const { steeringRequested: _requested, ...held } = entry
          return held
        }),
      }))
      store.emit('threads_changed')
      await persistMetadata()
      patchSource((current) =>
        withProjectMessage(
          current,
          'error',
          result.draft === undefined
            ? 'Your steering note was not delivered. It remains held for you to release or edit.'
            : 'The turn ended during review. Your edits were saved as a held note; Release will open a new protected review.',
        ),
      )
    } catch (error) {
      sourceAvailable = await refreshSourceAfterHostWait()
      if (!sourceAvailable) return
      patchSource((current) => ({
        ...current,
        pendingMessages: (current.pendingMessages ?? []).map((entry) => {
          if (entry.messageId !== messageId) return entry
          const { steeringRequested: _requested, ...held } = entry
          return held
        }),
      }))
      store.emit('threads_changed')
      try {
        await persistMetadata()
      } catch {
        // The note remains held locally and can be retried explicitly.
      }
      patchSource((current) =>
        withProjectMessage(
          current,
          'error',
          ipcErrorMessage(error, 'Steering failed. Your note remains held.'),
        ),
      )
    }
  } finally {
    finishPersistence()
    store.emit('threads_changed')
  }
}

/** An async hook's `queueMessage` output, bridged from the host (decision 4). */
export interface HookQueueMessageInput {
  /** The hook-authored message text. */
  text: string
  /** Provenance: the hook + event that produced it (decision 10). */
  origin: QueuedMessageOrigin
  /** Emitting turn-tree epoch (decision 16); checked for staleness on arrival. */
  epoch: string
  /** Whether the hook requested immediate send (decision 4). */
  sendNow: boolean
}

/**
 * Land an async hook's `queueMessage` in the thread's pending queue — the only
 * async output channel (decision 4). The message renders as a `user` bubble with
 * hook provenance (decision 10) and full edit / delete / send-now affordances.
 *
 * **Staleness is checked before the send-now abort path (decision 16).** A hook
 * output from a non-current turn tree (`epoch` mismatch) must never abort or
 * auto-submit into a newer, unrelated human turn:
 *   - **stale** → enqueued **held** (`autoDispatch: false`): the drain loop skips
 *     it and `sendNow` is ignored (no abort), so it waits for an explicit human
 *     release. Never a plain enqueue — a plain item would auto-drain at idle,
 *     re-opening the back door (decision 16, known trap).
 *   - **current + `sendNow`** → the normal send-now path (may abort a local run).
 *   - **current, no `sendNow`** → a plain queued item that auto-drains at idle.
 */
export function enqueueHookMessage(
  store: AppStore,
  api: ApiClient,
  threadId: string,
  input: HookQueueMessageInput,
): void {
  const thread = store.getState().threads.find((t) => t.id === threadId)
  if (!thread) return

  // Create the user bubble the queue view renders; `origin` keeps it attributable
  // (decision 10) — stamped on the Message too so a hook-originated turn stays
  // marked once it dispatches and leaves the pending queue (and after a reload,
  // via the spine). The message role stays `user` for the LLM.
  const messageId = addMessage(store, threadId, 'user', input.text)
  setMessageHookOrigin(store, messageId, input.origin)
  const stale = isStaleEpoch(thread, input.epoch)
  const item: QueuedUserMessage = {
    messageId,
    payload: { content: input.text },
    createdAt: Date.now(),
    origin: input.origin,
    epoch: input.epoch,
    // Downgrade a stale send-now to held (decision 16) — decided *before* any
    // send-now abort path is reached below.
    ...(stale ? { autoDispatch: false as const } : {}),
  }
  enqueueUserMessage(store, threadId, item)

  if (stale) return // held: no send-now, no abort, no auto-drain — waits for a human.
  if (input.sendNow) prioritizeQueuedMessage(store, api, threadId, messageId)
  else drainMessageQueue(store, api, threadId)
}

/**
 * Release a **held** queued message (decisions 5 & 16): an explicit human action
 * that clears the hold and submits it, starting a **fresh turn tree** (new
 * `currentEpoch`) with a reset budget — C3 resets the machine-turn counter here
 * (`continuationUsed: 0`) as it clears the hold, mints the new epoch, and
 * dispatches. Reuses the send-now path so a release while the agent runs
 * interrupts like any human send-now, and a release at idle drains immediately.
 */
export function releaseHeldMessage(
  store: AppStore,
  api: ApiClient,
  threadId: string,
  messageId: string,
): void {
  const state = store.getState()
  const thread = state.threads.find((t) => t.id === threadId)
  const item = thread?.pendingMessages?.find((p) => p.messageId === messageId)
  if (
    !state.activeProjectId ||
    !thread ||
    !item ||
    queuedSteeringIsBusy(store, state.activeProjectId, thread, item)
  )
    return

  const epoch = newEpoch()
  const threads = store.getState().threads.map((t) => {
    if (t.id !== threadId) return t
    return {
      ...t,
      currentEpoch: epoch,
      // A human release starts a fresh turn tree with a reset budget (decision 5).
      continuationUsed: 0,
      crossThreadPromptsUsed: 0,
      ...(item.origin?.kind === 'machine' && item.origin.crossThreadScope !== undefined
        ? {
            crossThreadPromptCounts: {
              ...t.crossThreadPromptCounts,
              [item.origin.crossThreadScope]: 0,
            },
          }
        : {}),
      pendingMessages: (t.pendingMessages ?? []).map((p) => {
        if (p.messageId !== messageId) return p
        // Clear the hold so the item can dispatch (and auto-drain if left queued).
        const { autoDispatch: _released, ...rest } = p
        return { ...rest, epoch }
      }),
      updatedAt: Date.now(),
    }
  })
  store.setState({ threads })
  store.emit('threads_changed')
  prioritizeQueuedMessage(store, api, threadId, messageId)
}
