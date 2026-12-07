import { runWithWorkerDispatchSlots } from './agents/isolated-worker-scope.ts'
import { runWithThreadPlan } from './thread-plan-context.ts'
import { withAutomationBudget } from './automations/automation-budget.ts'
import type { StoredThreadPlan } from '@copse/thread-store/plan-schema.ts'
import type { AgentHost } from '@copse/agent/agent-host.ts'
import { canContinue } from '@copse/agent/hooks/continuation-budget.ts'
import type {
  LLMMessage,
  MachineDispatchResult,
  MachineTurnDisplay,
  StreamChunk,
  TranscriptAttachment,
  UserContent,
} from '@shared/types'
import {
  SPINE_SCHEMA_VERSION,
  type MachineContinuationResult,
  type SpineMachineContinuationLine,
} from '@shared/threads/spine-schema.ts'
import { randomUUID } from 'node:crypto'
import { isReasoningLevel, type ReasoningLevel } from '@copse/llm/model-parameters.ts'
import type { TodoItem } from '@shared/types/todo.ts'
import type { TurnOutcome } from '@shared/types/turn-outcome.ts'
import { AgentTurnBusyError } from '@shared/agent-turn-busy.ts'
import type { AgentInitiatedTurnClaim } from './acp/agent-initiated-turn.ts'
import { abortAgent, runAgent, type RunAgentOptions } from './agent-service.ts'
import { claimThreadWriter, type ThreadWriterClaimResult } from './thread-writer-lease.ts'
import { threadPlacedElsewhere } from './ssh-worker/thread-placements.ts'
import { TranscriptSettlementTimeoutError, type TurnTranscript } from './turn-transcript-writer.ts'
import { contextLossNotice, contextWasLost } from './context-loss-notice.ts'
import { recoverThreadHistory } from './history-recovery.ts'
import {
  prepareThreadExecutionContext,
  releaseUpgradedThreadExecutionContext,
  runWithThreadExecutionContext,
  type ThreadExecutionContext,
} from './thread-execution-context.ts'
import { onDeferredWorktreeAllocated } from './deferred-worktree.ts'
import { runWithActiveRunIdentity } from './thread-models.ts'
import {
  appendMachineContinuation,
  getLatestThreadPlan,
  getProjectThread,
  getThreadMeta,
  loadAgentHistory,
  loadAgentTurnEpoch,
  saveAgentHistory,
  saveAgentTurnEpoch,
  type AgentTurnEpoch,
} from './thread-store.ts'
import type { ToolRegistry } from './tool-registry.ts'
import { perfMark } from './diagnostics/perf-trace.ts'
import { getAutomationService } from './automations/automation-service.ts'
import { beginDeferralMode, endDeferralMode } from './security/deferral-mode.ts'
import { runWithAutomationGrantScope } from './security/automation-grant-scope.ts'
import { TurnRefusedInWindow } from '@shared/turn-refused-in-window.ts'

export interface AgentDispatchPayload {
  userContent: UserContent
  /** Renderer claim, corroborated against the main-owned schedule run record. */
  automationRun?: true
  executionMode?: 'agent'
  invokedSkills: string[]
  /** Subagent the user invoked with `/name` this turn. */
  invokedAgent?: string
  priorTodos: TodoItem[]
  workingBrief?: string
  model?: string
  /** Per-chat reasoning dial for this turn; absent means the model's own level. */
  reasoning?: ReasoningLevel
  /** Named agent profile the thread uses; its instructions join the turn's prompt. */
  profileId?: string
  turnTreeId?: string
  continuationBudgetUsed?: number
  /** Summary of reviews the user ran since the model's last reply (#2519). */
  reviewContext?: string
  /** Set by the long-horizon task wake; never parsed from a renderer payload. */
  longTaskWake?: true
  /** Main-only proof that the exact frozen first schedule turn consumed its grant. */
  scheduledRunGrantClaimed?: true
}

/** Opens the main-owned transcript of one dispatched turn. */
export interface TurnTranscriptSink {
  begin(projectId: string, threadId: string): TurnTranscript
}

export interface AgentDispatchRequest {
  projectId: string
  threadId: string
  payload: AgentDispatchPayload
  /** Main-owned canonical prompt emitted before provider execution. */
  protectedHumanStart?: {
    content: UserContent
    /** Keep a verified optimistic bubble when isolated review made no text edit. */
    preserveOptimisticDisplay?: true
    /** Display snapshots retained only after Main verifies that optimistic bubble. */
    attachments?: TranscriptAttachment[]
    /** Persist acceptance and claim display reconciliation after this dispatcher owns the thread. */
    acceptMessageId: () => Promise<string>
  }
  /** Exact main-owned provider history frozen before protected review. */
  protectedHistory?: LLMMessage[]
  /** Exact main-owned plan state frozen before protected review, including null. */
  protectedPlan?: StoredThreadPlan | null
}

export interface MachineAgentDispatchRequest extends AgentDispatchRequest {
  operationId: string
  turnTreeId: string
  display?: MachineTurnDisplay | 'hidden'
  /** Main reviewed the exact machine prompt before this dispatch. */
  canonicalPrompt?: true
  /**
   * Checked once the thread is claimed: true when the agent already saw what
   * this wake would report, so it is recorded without a turn or budget charge.
   */
  alreadyObserved?: () => boolean
  /**
   * Set when the payload already carries the chat's live selection: the
   * renderer's own machine run reads model, reasoning and execution mode from
   * the chat, so a field it leaves out means the chat has none. Main sends such
   * a payload as it is. A wake main starts on its own goes through
   * {@link mainStartedTurnPayload} instead, and one a person reviews first is
   * bound to what the review showed with {@link withReviewedSelection}.
   */
  payloadCarriesSelection?: true
}

type MachineOperationRef = Pick<
  MachineAgentDispatchRequest,
  'projectId' | 'threadId' | 'operationId' | 'turnTreeId'
>

/**
 * The model and reasoning dial a renderer dispatch reads from the chat and puts
 * in its payload. A turn main starts on its own has no renderer to ask, so it
 * reads them from the thread's saved metadata instead. The execution mode is
 * deliberately not here: see {@link mainStartedTurnPayload}.
 */
export interface ThreadTurnSelection {
  model?: string
  reasoning?: ReasoningLevel
}

/** Set once another process takes a running turn's writer lease over. */
interface WriterFence {
  lost: boolean
}

/** A turn stopped because another process took its thread's writer lease over. */
export class WriterLeaseLostError extends Error {
  constructor(threadId: string) {
    super(`Another Copse process took thread "${threadId}" over; this turn stopped writing to it`)
    this.name = 'WriterLeaseLostError'
  }
}

/**
 * A turn refused because the thread lives on a Copse machine, or is on its
 * way back from one (`harness-worker-roadmap.md` R10): this computer does not
 * hold the thread, so it must not advance it (`cross-device-harness-offload.md`
 * decision 2).
 */
export class ThreadPlacedElsewhereError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ThreadPlacedElsewhereError'
  }
}

export interface AgentDispatcherDependencies {
  /**
   * False in a process the window's Steer request cannot reach (the turn host,
   * a per-turn worker): `agent:steer` looks the run up in the app's main
   * process, so a turn here must not advertise a steering mailbox.
   */
  nativeSteering?: boolean
  loadPlan: (projectId: string, threadId: string) => Promise<StoredThreadPlan | null>
  loadHistory: (projectId: string, threadId: string) => Promise<LLMMessage[]>
  saveHistory: (projectId: string, threadId: string, messages: LLMMessage[]) => Promise<void>
  /**
   * Provider history rebuilt from the visible transcript, for a thread whose
   * sidecar is empty because an earlier run never committed one. See
   * {@link recoverThreadHistory}.
   */
  recoverHistory: (projectId: string, threadId: string) => Promise<LLMMessage[]>
  loadEpoch: (projectId: string, threadId: string) => Promise<AgentTurnEpoch | null>
  saveEpoch: (projectId: string, threadId: string, epoch: AgentTurnEpoch) => Promise<void>
  appendMachineContinuation: (
    projectId: string,
    threadId: string,
    line: SpineMachineContinuationLine,
  ) => Promise<void>
  now: () => number
  createId: () => string
  prepareExecutionContext: (
    projectId: string,
    threadId: string,
    host: AgentHost<StreamChunk>,
  ) => Promise<ThreadExecutionContext | null>
  /**
   * How many messages the thread's transcript already holds. Compared against
   * the loaded provider history to catch a turn starting with context the user
   * can see but the model cannot — see {@link contextWasLost}.
   */
  transcriptLength: (projectId: string, threadId: string) => Promise<number>
  /**
   * The thread's own model and reasoning dial, for a machine turn whose
   * payload does not name them. Null when there is no saved thread to read,
   * which leaves those two as the payload has them.
   */
  loadThreadSelection: (projectId: string, threadId: string) => Promise<ThreadTurnSelection | null>
  run: (
    threadId: string,
    userContent: UserContent,
    priorMessages: LLMMessage[],
    host: AgentHost<StreamChunk>,
    registry: ToolRegistry,
    options: RunAgentOptions,
  ) => ReturnType<typeof runAgent>
  isScheduledAutomationRun: (context: ThreadExecutionContext) => boolean
  /**
   * Take the thread's cross-process writer lease for one turn
   * (`thread-writer-lease.ts`). Absent, only this process's own per-thread slot
   * excludes other writers, which is enough for a host that owns its store.
   */
  claimWriter?: (
    projectId: string,
    threadId: string,
    onLost: () => void,
  ) => Promise<ThreadWriterClaimResult>
  /**
   * Why this process must not run the thread now, or null when it may: it
   * lives on a Copse machine (R10). Every turn and history edit is admitted
   * through here, whichever path asked for it. Absent, nothing is refused.
   */
  placedElsewhere?: (projectId: string, threadId: string) => string | null
}

async function threadTranscriptLength(projectId: string, threadId: string): Promise<number> {
  const thread = await getProjectThread(projectId, threadId)
  return thread?.messages.length ?? 0
}

/**
 * Rebuild this thread's provider history from its transcript (after its
 * parent's, for a side chat). Reads the thread only on the recovery path (an
 * empty sidecar), and the result is cached by {@link AgentDispatcher.history}
 * like any other load.
 */
async function recoverHistoryFromTranscript(
  projectId: string,
  threadId: string,
): Promise<LLMMessage[]> {
  const thread = await getProjectThread(projectId, threadId)
  if (!thread) return []
  return recoverThreadHistory(thread, (id) => getProjectThread(projectId, id))
}

export async function loadThreadSelection(
  projectId: string,
  threadId: string,
): Promise<ThreadTurnSelection | null> {
  const meta = await getThreadMeta(projectId, threadId)
  if (!meta) return null
  // `meta.json` passes these two through unchecked; read them as the values
  // the renderer would have sent, or not at all.
  const model: unknown = meta.model
  const reasoning: unknown = meta.reasoning
  return {
    ...(typeof model === 'string' && model.length > 0 ? { model } : {}),
    ...(isReasoningLevel(reasoning) ? { reasoning } : {}),
  }
}

/**
 * The payload a turn main dispatches on its own runs with: a wake, a restart
 * continuation, a turn host's wake. This is the one rule for all of them. Queue
 * drains the renderer sends itself (`agent:run`) are not machine dispatches and
 * keep the chat's mode.
 *
 * The model and reasoning level a payload leaves out are filled from the
 * thread's own selection, so the turn runs on the model the user picked for the
 * chat rather than falling through to the global default. A payload that names
 * either keeps it.
 *
 * The execution mode is never carried, whoever built the payload. The only
 * record of a thread's mode is `meta.json`, which the renderer writes
 * (`threads:update-meta`), and main holds no choice of its own that the user
 * confirmed. Agent managed drops an external agent's process sandbox and
 * Copse's approvals, so a turn nobody sent runs Copse managed instead. A turn
 * the user sends still carries the mode the chat shows.
 */
function mainStartedTurnPayload(
  { executionMode: _unconfirmed, ...payload }: AgentDispatchPayload,
  selection: ThreadTurnSelection | null,
): AgentDispatchPayload {
  if (!selection) return payload
  return {
    ...payload,
    ...(payload.model === undefined && selection.model !== undefined
      ? { model: selection.model }
      : {}),
    ...(payload.reasoning === undefined && selection.reasoning !== undefined
      ? { reasoning: selection.reasoning }
      : {}),
  }
}

/**
 * A turn main starts that a person reviews before it runs: fill its model and
 * reasoning now, for the review to show, and send it as carrying its selection.
 * The dispatcher then runs exactly what the review showed, the global default
 * included, even if the chat's selection changes while the review waits.
 */
export function withReviewedSelection(
  request: MachineAgentDispatchRequest,
  selection: ThreadTurnSelection | null,
): MachineAgentDispatchRequest {
  return {
    ...request,
    payload: mainStartedTurnPayload(request.payload, selection),
    payloadCarriesSelection: true,
  }
}

export const defaultAgentDispatcherDependencies: AgentDispatcherDependencies = {
  loadPlan: getLatestThreadPlan,
  loadHistory: loadAgentHistory,
  saveHistory: saveAgentHistory,
  recoverHistory: recoverHistoryFromTranscript,
  loadEpoch: loadAgentTurnEpoch,
  saveEpoch: saveAgentTurnEpoch,
  appendMachineContinuation,
  now: Date.now,
  createId: randomUUID,
  prepareExecutionContext: prepareThreadExecutionContext,
  isScheduledAutomationRun: (context) =>
    context.automation !== undefined &&
    getAutomationService().ownsRunThread(context.projectId, context.threadId, context.automation),
  transcriptLength: threadTranscriptLength,
  loadThreadSelection,
  run: runAgent,
  claimWriter: (projectId, threadId, onLost) => claimThreadWriter(projectId, threadId, { onLost }),
  placedElsewhere: (projectId, threadId) => threadPlacedElsewhere(projectId, threadId),
}

function dispatchKey(projectId: string, threadId: string): string {
  return `${projectId}\0${threadId}`
}

/**
 * The turn tree a self-started ACP turn may bind, or undefined when the
 * thread's epoch is only the thread-id fallback (hooks plan decision 5: a
 * missing epoch cannot be synthesized from the thread id).
 *
 * The thread id is the marker, not a new field. A dispatch establishes a tree
 * only from a renderer epoch, which is a fresh random id for every human or
 * scheduled root, or a root inherited from another thread. The thread-id key is
 * always the legacy fallback: `claimAgentInitiatedTurn` or the legacy wake in
 * `executeClaimedMachine` synthesizes it, and the claim persists it so the
 * budget it spends survives a restart. Reading the id fails closed whoever
 * wrote the epoch, including a fallback that main already persisted. A dispatch
 * that ever did carry the thread id would only stay unbound, as every self-start
 * is on main. A "synthesized" flag would instead be missing from those older
 * epochs and so read as a real dispatch. The legacy wake still accepts the
 * thread-id epoch, as on main; only binding a self-start to it is refused.
 */
function dispatchedTurnTreeId(threadId: string, epoch: AgentTurnEpoch): string | undefined {
  return epoch.turnTreeId === threadId ? undefined : epoch.turnTreeId
}

interface HistoryCheckpointWriter {
  /** Record the newest snapshot; never throws and never blocks the caller. */
  submit: (messages: LLMMessage[]) => void
  /** Awaited, failure-reporting write for a human steering boundary. */
  commit: (messages: LLMMessage[]) => Promise<void>
  /** Stop accepting, and resolve once every accepted snapshot has been written. */
  close: () => Promise<void>
}

/**
 * Coalescing sink for a turn's mid-run history checkpoints.
 *
 * A long turn checkpoints once per LLM call, and each write is a full history —
 * queueing one per call would spend the turn rewriting the same file. Writes are
 * chained instead: a snapshot that arrives while an earlier write is in flight
 * replaces any other waiting snapshot, so at most one write is outstanding and
 * only the newest history is ever written. Order is strict, so a slow write can
 * never land on top of a newer one.
 *
 * `close()` is what keeps a checkpoint from overwriting the end-of-turn commit:
 * the caller closes the writer before saving the final history, so no checkpoint
 * is still in flight when the authoritative version lands.
 */
function createHistoryCheckpointWriter(
  save: (messages: LLMMessage[]) => Promise<void>,
): HistoryCheckpointWriter {
  let pending: { messages: LLMMessage[] } | null = null
  let chain: Promise<void> = Promise.resolve()
  let closed = false

  const flushNewest = async (batch: { messages: LLMMessage[] }): Promise<void> => {
    if (pending === batch) pending = null
    try {
      await save(batch.messages)
    } catch {
      // A checkpoint is a best-effort durability aid. The end-of-turn commit
      // remains the authority, and a failing disk will surface there.
    }
  }

  return {
    submit(messages: LLMMessage[]): void {
      if (closed) return
      if (pending) {
        pending.messages = messages
        return
      }
      const batch = { messages }
      pending = batch
      chain = chain.then(() => flushNewest(batch))
    },
    commit(messages: LLMMessage[]): Promise<void> {
      if (closed) return Promise.reject(new Error('The turn history is already closed.'))
      pending = null
      const committed = chain.then(() => save(messages))
      chain = committed.catch(() => undefined)
      return committed
    },
    close(): Promise<void> {
      closed = true
      return chain
    },
  }
}

/** Main-process authority for starting primary agent turns and committing provider history. */
export class AgentDispatcher {
  private readonly histories = new Map<string, LLMMessage[]>()
  /**
   * Loads still in flight, so callers that miss {@link histories} together (a
   * context estimate and a dispatch at launch, say) share one read and parse of
   * the sidecar rather than each loading a file that can be tens of megabytes.
   */
  private readonly historyLoads = new Map<string, Promise<LLMMessage[]>>()
  private readonly active = new Map<string, Promise<unknown>>()
  /** Issued writes retain ownership even after the caller's saving deadline. */
  private readonly pendingPersistence = new Map<string, TranscriptSettlementTimeoutError>()
  private readonly deleting = new Set<string>()
  private readonly editingHistory = new Set<string>()
  private readonly epochs = new Map<string, { turnTreeId: string; continuationUsed: number }>()
  private readonly epochWrites = new Map<string, Promise<void>>()
  /** Per running turn: whether its writer lease was lost (see {@link WriterFence}). */
  private readonly fences = new Map<string, WriterFence>()
  private readonly machineOperations = new Map<string, Promise<MachineDispatchResult>>()
  /** A client-only app's dispatcher: it runs no turn (`refuseEveryTurn`). */
  private refusesEveryTurn = false
  private readonly host: AgentHost<StreamChunk>
  private readonly registry: ToolRegistry
  private readonly dependencies: AgentDispatcherDependencies

  /**
   * Where each dispatched turn's chunks are reduced and persisted before they
   * reach the window. Absent, the window keeps writing the transcript itself.
   */
  private readonly transcripts: TurnTranscriptSink | undefined

  constructor(
    host: AgentHost<StreamChunk>,
    registry: ToolRegistry,
    dependencies: AgentDispatcherDependencies = defaultAgentDispatcherDependencies,
    transcripts?: TurnTranscriptSink,
  ) {
    this.host = host
    this.registry = registry
    this.dependencies = dependencies
    this.transcripts = transcripts
  }

  async dispatch(
    request: AgentDispatchRequest,
    host: AgentHost<StreamChunk> = this.host,
  ): Promise<void> {
    perfMark('ttft:main-dispatch')
    const key = dispatchKey(request.projectId, request.threadId)
    // Claim the thread before the renderer epoch sidecar is written. That
    // write can await disk, but an accepted local dispatch already owns the
    // conversation and must block an imported cloud snapshot from committing.
    //
    // A self-start claim must wait for this turn's epoch from the moment the
    // thread is taken, not only once the writer lease has been granted, so the
    // pending write is registered in the same tick as the claim.
    const epochWritten = Promise.withResolvers<undefined>()
    const settleEpochWrite = (): void => {
      epochWritten.resolve(undefined)
      if (this.epochWrites.get(key) === epochWritten.promise) this.epochWrites.delete(key)
    }
    try {
      await this.dispatchExclusively(
        request,
        key,
        (deferringHost) =>
          this.dispatchAccepted(request, key, deferringHost, undefined, settleEpochWrite),
        host,
        'at-dispatch',
        () => {
          this.epochWrites.set(key, epochWritten.promise)
        },
      )
    } finally {
      settleEpochWrite()
    }
  }

  private async dispatchAccepted(
    request: AgentDispatchRequest,
    key: string,
    host: AgentHost<StreamChunk>,
    preparedExecutionContext?: ThreadExecutionContext,
    // `dispatch` registers its epoch write when it claims the thread; the other
    // entry points have none, so the write is registered here.
    settleEpochWrite?: () => void,
  ): Promise<void> {
    if (request.protectedHumanStart) {
      const messageId = await request.protectedHumanStart.acceptMessageId()
      host.emit(request.threadId, {
        type: 'protected_human_turn_start',
        content: request.protectedHumanStart.content,
        messageId,
        promptRepresentation: 'canonical-provider',
        ...(request.protectedHumanStart.preserveOptimisticDisplay === true
          ? { preserveOptimisticDisplay: true as const }
          : {}),
        ...(request.protectedHumanStart.preserveOptimisticDisplay === true &&
        request.protectedHumanStart.attachments !== undefined
          ? {
              attachments: request.protectedHumanStart.attachments.map((attachment) => ({
                ...attachment,
              })),
            }
          : {}),
      })
    }
    if (!settleEpochWrite) {
      const epochWrite = this.observeRendererEpoch(key, request)
      this.epochWrites.set(key, epochWrite)
      try {
        await epochWrite
      } finally {
        if (this.epochWrites.get(key) === epochWrite) this.epochWrites.delete(key)
      }
      await this.execute(request, key, host, preparedExecutionContext)
      return
    }
    try {
      await this.observeRendererEpoch(key, request)
    } finally {
      settleEpochWrite()
    }
    await this.execute(request, key, host, preparedExecutionContext)
  }

  /**
   * Dispatch an exact schedule turn only after its one-use grant is consumed
   * while this dispatcher owns the thread. A rejected claim emits no chunk and
   * opens no transcript, so the caller can fall back to protected human review.
   */
  async dispatchScheduled(
    request: AgentDispatchRequest,
    claim: () => Promise<boolean>,
    host: AgentHost<StreamChunk> = this.host,
  ): Promise<boolean> {
    const key = dispatchKey(request.projectId, request.threadId)
    return this.dispatchExclusively(
      request,
      key,
      async (host) => {
        const executionContext = await this.dependencies.prepareExecutionContext(
          request.projectId,
          request.threadId,
          host,
        )
        if (executionContext?.checkoutMode !== 'worktree') return false
        if (!(await claim())) return false
        await this.dispatchAccepted(
          {
            ...request,
            payload: { ...request.payload, scheduledRunGrantClaimed: true },
          },
          key,
          host,
          executionContext,
        )
        return true
      },
      host,
      'on-first-chunk',
    )
  }

  /**
   * Start a delegated child turn only inside the child's validated isolated
   * execution context. The Main-owned claim runs after the dispatch slot and
   * worktree are secured, so a renderer cannot spend authority in a shared
   * checkout or race another turn between validation and provider execution.
   */
  async dispatchProtectedWorktree(
    projectId: string,
    threadId: string,
    claim: () => Promise<AgentDispatchRequest | null>,
    host: AgentHost<StreamChunk> = this.host,
  ): Promise<boolean> {
    const placeholder: AgentDispatchRequest = {
      projectId,
      threadId,
      payload: { userContent: '', invokedSkills: [], priorTodos: [] },
    }
    const key = dispatchKey(projectId, threadId)
    return this.dispatchExclusively(
      placeholder,
      key,
      async (deferringHost) => {
        const executionContext = await this.dependencies.prepareExecutionContext(
          projectId,
          threadId,
          deferringHost,
        )
        if (executionContext?.checkoutMode !== 'worktree') return false
        const request = await claim()
        if (!request || request.projectId !== projectId || request.threadId !== threadId)
          return false
        await this.dispatchAccepted(request, key, deferringHost, executionContext)
        return true
      },
      host,
      'on-first-chunk',
    )
  }

  async dispatchMachine(request: MachineAgentDispatchRequest): Promise<MachineDispatchResult> {
    // A wake or continuation for a thread on a machine never runs here.
    const elsewhere =
      this.dependencies.placedElsewhere?.(request.projectId, request.threadId) ?? null
    if (elsewhere !== null) {
      console.info(`[dispatch] ${request.threadId} is on a Copse machine; not continued here`)
      return 'cancelled'
    }
    this.assertDispatchable(request.projectId, request.threadId)
    const operationKey = `${dispatchKey(request.projectId, request.threadId)}\0${request.operationId}`
    const existing = this.machineOperations.get(operationKey)
    if (existing) {
      return existing.then(async (): Promise<MachineDispatchResult> => {
        await this.recordMachineFinish(request, 'duplicate')
        return 'duplicate'
      })
    }

    const running = this.executeMachine(request)
    this.machineOperations.set(operationKey, running)
    // Keep dedupe records bounded. Deleting the oldest completed operation does
    // not widen authority: a replay still has to pass epoch and budget checks.
    if (this.machineOperations.size > 1_000) {
      const oldest = this.machineOperations.keys().next().value
      if (oldest !== undefined && oldest !== operationKey) this.machineOperations.delete(oldest)
    }
    return running
  }

  /**
   * Charge a turn the coding agent started on its own (a background-task
   * notification re-entering the model) to the same continuation budget as any
   * other machine-initiated turn. Copse never dispatched it, so unlike
   * {@link dispatchMachine} this does not take the thread's dispatch slot and
   * does not run anything: it only decides whether the turn may use bridged
   * tools. `override` is a human's explicit go-ahead and skips the cap, but the
   * turn still counts, so later self-resumes are held again. A grant names the
   * turn tree to bind only when a dispatch established the thread's epoch; a
   * thread without one is charged under the thread-id fallback and binds none.
   */
  async claimAgentInitiatedTurn(
    projectId: string,
    threadId: string,
    options: { override: boolean },
  ): Promise<AgentInitiatedTurnClaim> {
    const key = dispatchKey(projectId, threadId)
    await this.epochWrites.get(key)
    let epoch = this.epochs.get(key)
    epoch ??= (await this.dependencies.loadEpoch(projectId, threadId)) ?? undefined
    // A thread that predates persisted epochs keyed its turn tree by thread id.
    epoch ??= { turnTreeId: threadId, continuationUsed: 0 }
    const request: MachineOperationRef = {
      projectId,
      threadId,
      operationId: `agent-initiated:${this.dependencies.createId()}`,
      turnTreeId: epoch.turnTreeId,
    }
    if (!options.override && !canContinue(epoch.continuationUsed)) {
      await this.recordMachineFinish(request, 'budget-exhausted', epoch.continuationUsed)
      return { status: 'budget-exhausted' }
    }
    const next = { ...epoch, continuationUsed: epoch.continuationUsed + 1 }
    await this.dependencies.saveEpoch(projectId, threadId, next)
    this.epochs.set(key, next)
    await this.recordMachineStart(request, next.continuationUsed)
    const turnTreeId = dispatchedTurnTreeId(threadId, epoch)
    return {
      status: 'granted',
      ...(turnTreeId === undefined ? {} : { turnTreeId }),
      release: () => this.recordMachineFinish(request, 'completed', next.continuationUsed),
    }
  }

  isActive(projectId: string, threadId: string): boolean {
    const key = dispatchKey(projectId, threadId)
    return this.active.has(key) || this.pendingPersistence.has(key)
  }

  /** Every thread with a turn in this process's slots. */
  activeTurns(): { projectId: string; threadId: string }[] {
    return [...new Set([...this.active.keys(), ...this.pendingPersistence.keys()])].map((key) => {
      const [projectId = '', threadId = ''] = key.split('\0')
      return { projectId, threadId }
    })
  }

  /** Retained dedupe records do not prove whether a completion wake has settled. */
  hasMachineOperationRecord(projectId: string, threadId: string): boolean {
    const prefix = `${dispatchKey(projectId, threadId)}\0`
    return [...this.machineOperations.keys()].some((key) => key.startsWith(prefix))
  }

  /**
   * Run a history read-modify-write (a review or container-run exchange written
   * outside a turn) while holding the thread's dispatch slot. Waits for any turn
   * or earlier edit to release first, so the dispatcher's full-snapshot commit
   * cannot overwrite the edit and the edit cannot overwrite that commit. A
   * dispatch that arrives during the edit is refused as busy, like any other
   * overlap; machine wakes wait for it.
   */
  async withExclusiveHistory<T>(
    projectId: string,
    threadId: string,
    op: () => Promise<T>,
  ): Promise<T> {
    const key = dispatchKey(projectId, threadId)
    const elsewhere = this.dependencies.placedElsewhere?.(projectId, threadId) ?? null
    if (elsewhere !== null) throw new ThreadPlacedElsewhereError(elsewhere)
    for (;;) {
      const failure = this.pendingPersistence.get(key)
      if (failure) throw failure
      const active = this.active.get(key)
      if (!active) break
      try {
        await active
      } catch {
        // A failed turn still releases the slot.
      }
    }
    const running = op()
    this.active.set(key, running)
    try {
      return await running
    } finally {
      if (this.active.get(key) === running) this.active.delete(key)
    }
  }

  /** Permanently fence a deleted id so queued machine wakes cannot reclaim it. */
  beginThreadDeletion(projectId: string, threadId: string): void {
    this.deleting.add(dispatchKey(projectId, threadId))
  }

  /** Undo a deletion fence when cleanup failed before the store was removed. */
  cancelThreadDeletion(projectId: string, threadId: string): void {
    this.deleting.delete(dispatchKey(projectId, threadId))
  }

  /**
   * Claim the same per-thread exclusion boundary an agent turn uses while the
   * visible transcript and provider history are replaced together.
   */
  beginThreadHistoryEdit(projectId: string, threadId: string): boolean {
    const key = dispatchKey(projectId, threadId)
    if (
      this.active.has(key) ||
      this.pendingPersistence.has(key) ||
      this.deleting.has(key) ||
      this.editingHistory.has(key)
    )
      return false
    this.editingHistory.add(key)
    return true
  }

  endThreadHistoryEdit(projectId: string, threadId: string): void {
    this.editingHistory.delete(dispatchKey(projectId, threadId))
  }

  /** Resolve once the thread no longer owns a dispatch slot, regardless of run outcome. */
  async waitForIdle(projectId: string, threadId: string): Promise<void> {
    const key = dispatchKey(projectId, threadId)
    const failure = this.pendingPersistence.get(key)
    if (failure) throw failure
    const operationPrefix = `${key}\0`
    const pending = [...this.machineOperations]
      .filter(([operationKey]) => operationKey.startsWith(operationPrefix))
      .map(([, operation]) => operation)
    const running = this.active.get(key)
    if (running) pending.push(running.then(() => 'completed'))
    await Promise.allSettled(pending)
    const unsettled = this.pendingPersistence.get(key)
    if (unsettled) throw unsettled
  }

  history(projectId: string, threadId: string): Promise<LLMMessage[]> {
    const key = dispatchKey(projectId, threadId)
    const cached = this.histories.get(key)
    if (cached) return Promise.resolve(cached)
    const inFlight = this.historyLoads.get(key)
    if (inFlight) return inFlight
    const load = this.loadOrRecoverHistory(projectId, threadId).then(
      (messages) => {
        if (this.historyLoads.get(key) !== load) return messages
        this.historyLoads.delete(key)
        // A checkpoint committed while the file was being read is newer than
        // what the read found.
        const current = this.histories.get(key)
        if (current) return current
        this.histories.set(key, messages)
        return messages
      },
      (error: unknown) => {
        if (this.historyLoads.get(key) === load) this.historyLoads.delete(key)
        throw error
      },
    )
    this.historyLoads.set(key, load)
    return load
  }

  private async loadOrRecoverHistory(projectId: string, threadId: string): Promise<LLMMessage[]> {
    const messages = await this.dependencies.loadHistory(projectId, threadId)
    // An empty sidecar means either a genuinely fresh thread or a run that
    // died before it could commit one. Only the transcript can tell the two
    // apart, and only in the second case does it have anything to give back —
    // so ask it rather than starting a thread with visible history from zero.
    if (messages.length > 0) return messages
    return this.dependencies.recoverHistory(projectId, threadId)
  }

  forgetHistory(projectId: string, threadId: string): void {
    const key = dispatchKey(projectId, threadId)
    this.dropCachedHistory(key)
    this.epochs.delete(key)
  }

  private dropCachedHistory(key: string): void {
    this.histories.delete(key)
    // A load already reading the old file must not cache what it finds.
    this.historyLoads.delete(key)
  }

  private async observeRendererEpoch(key: string, request: AgentDispatchRequest): Promise<void> {
    const { payload } = request
    if (payload.turnTreeId === undefined) return
    const used = Math.max(0, payload.continuationBudgetUsed ?? 0)
    const current = this.epochs.get(key)
    const next = {
      turnTreeId: payload.turnTreeId,
      continuationUsed:
        current?.turnTreeId === payload.turnTreeId
          ? Math.max(current.continuationUsed, used)
          : used,
    }
    await this.dependencies.saveEpoch(request.projectId, request.threadId, next)
    this.epochs.set(key, next)
  }

  private async executeMachine(
    request: MachineAgentDispatchRequest,
  ): Promise<MachineDispatchResult> {
    const key = dispatchKey(request.projectId, request.threadId)
    await this.epochWrites.get(key)
    for (;;) {
      const active = this.active.get(key)
      if (!active) {
        // Claim before loading or persisting machine bookkeeping. Otherwise a
        // foreground dispatch can take the thread during either await, after
        // the continuation has already consumed budget and recorded a start.
        // Most wakes end here as stale, observed or over budget without a turn.
        // Opening the transcript tells the window the thread is running, and
        // only a `done` takes that back, so wait until the wake emits its first
        // chunk (`machine_turn_start`) before opening it.
        return this.dispatchExclusively(
          request,
          key,
          (host) => this.executeClaimedMachine(request, key, host),
          this.host,
          'on-first-chunk',
        )
      }
      try {
        await active
      } catch {
        // A failed foreground turn still releases the per-thread dispatch slot.
      }
    }
  }

  private async executeClaimedMachine(
    request: MachineAgentDispatchRequest,
    key: string,
    host: AgentHost<StreamChunk>,
  ): Promise<MachineDispatchResult> {
    let epoch = this.epochs.get(key)
    if (!epoch) {
      const persisted = await this.dependencies.loadEpoch(request.projectId, request.threadId)
      if (persisted) {
        epoch = persisted
        this.epochs.set(key, persisted)
      }
    }
    // Threads created before renderer epochs were persisted used the thread id
    // as their turn-tree key. Preserve that one legacy fallback without
    // allowing an arbitrary stale completion to establish a new epoch.
    if (!epoch && request.turnTreeId === request.threadId) {
      epoch = { turnTreeId: request.threadId, continuationUsed: 0 }
      await this.dependencies.saveEpoch(request.projectId, request.threadId, epoch)
      this.epochs.set(key, epoch)
    }
    if (epoch?.turnTreeId !== request.turnTreeId) {
      await this.recordMachineFinish(request, 'stale', epoch?.continuationUsed)
      return 'stale'
    }
    if (request.alreadyObserved?.() === true) {
      await this.recordMachineFinish(request, 'observed', epoch.continuationUsed)
      return 'observed'
    }
    if (!canContinue(epoch.continuationUsed)) {
      await this.recordMachineFinish(request, 'budget-exhausted', epoch.continuationUsed)
      return 'budget-exhausted'
    }

    const nextEpoch = { ...epoch, continuationUsed: epoch.continuationUsed + 1 }
    await this.recordMachineStart(request, nextEpoch.continuationUsed)
    let turnOutcome: TurnOutcome | undefined
    try {
      await this.dependencies.saveEpoch(request.projectId, request.threadId, nextEpoch)
      this.epochs.set(key, nextEpoch)
      // Read at dispatch time, like a renderer send: a model the user picked
      // while this wake waited applies to it. A renderer-built payload is the
      // fresher source, so saved metadata never overrides what it left out.
      const payload = request.payloadCarriesSelection
        ? request.payload
        : mainStartedTurnPayload(
            request.payload,
            await this.dependencies.loadThreadSelection(request.projectId, request.threadId),
          )
      const hidden = request.display === 'hidden'
      const display = request.display === 'hidden' ? undefined : request.display
      host.emit(request.threadId, {
        type: 'machine_turn_start',
        ...(hidden ? { hidden: true as const } : {}),
        content: display?.content ?? request.payload.userContent,
        origin: { kind: 'machine', operationId: request.operationId },
        ...(request.canonicalPrompt === true
          ? { promptRepresentation: 'canonical-provider' as const }
          : {}),
        ...(display?.attachments ? { attachments: display.attachments } : {}),
        ...(display?.startingCommit !== undefined
          ? { startingCommit: display.startingCommit }
          : {}),
        ...(display?.dirty !== undefined ? { dirty: display.dirty } : {}),
      })
      turnOutcome = await this.execute(
        {
          ...request,
          payload: {
            ...payload,
            turnTreeId: request.turnTreeId,
            continuationBudgetUsed: nextEpoch.continuationUsed,
          },
        },
        key,
        host,
      )
    } catch (error) {
      await this.recordMachineFinish(request, 'failed', nextEpoch.continuationUsed)
      throw error
    }
    await this.recordMachineFinish(request, 'completed', nextEpoch.continuationUsed, turnOutcome)
    return 'completed'
  }

  private recordMachineStart(request: MachineOperationRef, budgetUsed: number): Promise<void> {
    return this.dependencies.appendMachineContinuation(request.projectId, request.threadId, {
      v: SPINE_SCHEMA_VERSION,
      type: 'machine_continuation',
      id: this.dependencies.createId(),
      operationId: request.operationId,
      turnTreeId: request.turnTreeId,
      recordedAt: this.dependencies.now(),
      budgetUsed,
      phase: 'started',
    })
  }

  private recordMachineFinish(
    request: MachineOperationRef,
    result: MachineContinuationResult,
    budgetUsed?: number,
    turnOutcome?: TurnOutcome,
  ): Promise<void> {
    return this.dependencies.appendMachineContinuation(request.projectId, request.threadId, {
      v: SPINE_SCHEMA_VERSION,
      type: 'machine_continuation',
      id: this.dependencies.createId(),
      operationId: request.operationId,
      turnTreeId: request.turnTreeId,
      recordedAt: this.dependencies.now(),
      ...(budgetUsed !== undefined ? { budgetUsed } : {}),
      phase: 'finished',
      result,
      ...(turnOutcome !== undefined ? { turnOutcome } : {}),
    })
  }

  /**
   * Keep a turn's ownership through its final history and transcript writes,
   * but publish its terminal outcome and `done` only after ownership releases.
   * The renderer treats `done` as permission to submit the next turn; publishing
   * it while the active map still owns the thread turns a follow-up into a false
   * "already running" rejection. Deferring those terminal records does not defer
   * post-turn work: `execute` has already awaited it and persisted history.
   */
  private async dispatchExclusively<T>(
    request: AgentDispatchRequest,
    key: string,
    run: (host: AgentHost<StreamChunk>) => Promise<T>,
    targetHost: AgentHost<StreamChunk>,
    openTranscript: 'at-dispatch' | 'on-first-chunk' = 'at-dispatch',
    onAdmitted?: () => void,
  ): Promise<T> {
    this.assertDispatchable(request.projectId, request.threadId)
    const existing = this.active.get(key)
    if (existing) {
      throw new AgentTurnBusyError(request.threadId)
    }

    // This turn's own chunks go through its transcript, which main writes; any
    // other thread's pass straight to the target host as before. A caller-supplied
    // host (an unfocused automation's headless run) assembles and persists its own
    // messages, so it bypasses the window transcript.
    const transcripts = targetHost === this.host ? this.transcripts : undefined
    let transcript: TurnTranscript | undefined
    const fence: WriterFence = { lost: false }
    const open = (): TurnTranscript | undefined => {
      transcript ??= transcripts?.begin(request.projectId, request.threadId)
      return transcript
    }
    if (openTranscript === 'at-dispatch' && !this.dependencies.claimWriter) open()
    const deliver = (threadId: string, chunk: StreamChunk): void => {
      // A fenced turn's own chunks reach nobody: the thread is another process's.
      if (fence.lost && threadId === request.threadId) return
      const own = threadId === request.threadId ? open() : undefined
      if (own) own.emit(chunk)
      else targetHost.emit(threadId, chunk)
    }
    let terminalOutcome: Extract<StreamChunk, { type: 'turn_outcome' }> | undefined
    let terminalDone: Extract<StreamChunk, { type: 'done' }> | undefined
    const terminalDeferringHost: AgentHost<StreamChunk> = {
      emit: (threadId, chunk): void => {
        if (threadId === request.threadId && chunk.type === 'turn_outcome') {
          terminalOutcome ??= chunk
          return
        }
        if (threadId === request.threadId && chunk.type === 'done') {
          terminalDone ??= chunk
          return
        }
        deliver(threadId, chunk)
      },
    }
    let publishTranscript: (() => void) | undefined
    const runOwned = async (): Promise<T> => {
      let committed = false
      try {
        const result = await withAutomationBudget(request.projectId, request.threadId, () =>
          run(terminalDeferringHost),
        )
        committed = true
        return result
      } finally {
        // Reduce the terminal records before releasing the cross-process
        // lease. A follower treats that release as permission to read the
        // settled transcript; another writer may immediately claim the thread.
        // Delivery waits until the in-process slot is free as well.
        const closing: StreamChunk[] = []
        if (committed && terminalDone !== undefined) {
          if (terminalOutcome !== undefined) closing.push(terminalOutcome)
          closing.push(terminalDone)
          open()
        }
        if (transcript) publishTranscript = await transcript.seal(closing)
      }
    }
    const claimWriter = this.dependencies.claimWriter
    const running = claimWriter
      ? (async (): Promise<T> => {
          // Another Copse process may own this thread. Nothing below, including
          // opening the transcript, may write to it before the lease is ours.
          const claimed = await claimWriter(request.projectId, request.threadId, () => {
            console.error(
              `[dispatch] lost the writer lease for thread ${request.threadId}; stopping its turn`,
            )
            // The new holder owns the thread from here: this turn writes nothing
            // more to it, neither history nor transcript nor its closing status.
            fence.lost = true
            transcript?.fence()
            abortAgent(request.threadId)
          })
          if (claimed.status === 'held') {
            throw new AgentTurnBusyError(
              request.threadId,
              `${claimed.holder.host}, pid ${String(claimed.holder.pid)}`,
            )
          }
          this.fences.set(key, fence)
          let releaseDeferred = false
          try {
            if (openTranscript === 'at-dispatch') open()
            return await runOwned()
          } catch (error) {
            if (error instanceof TranscriptSettlementTimeoutError) {
              releaseDeferred = true
              this.retainPendingPersistence(key, error, () => claimed.claim.release())
            }
            throw error
          } finally {
            if (this.fences.get(key) === fence) this.fences.delete(key)
            if (!releaseDeferred) await claimed.claim.release()
          }
        })()
      : runOwned().catch((error: unknown) => {
          if (error instanceof TranscriptSettlementTimeoutError)
            this.retainPendingPersistence(key, error)
          throw error
        })
    this.active.set(key, running)
    onAdmitted?.()
    let committed = false
    try {
      const result = await running
      committed = true
      return result
    } finally {
      if (this.active.get(key) === running) this.active.delete(key)
      // A terminal chunk means the provider work ended, not that its history
      // reached disk. Do not tell the renderer the turn succeeded when the
      // final commit failed; a retry must start from the still-authoritative
      // persisted history instead.
      if (committed && publishTranscript) {
        publishTranscript()
      } else if (committed && terminalDone !== undefined) {
        if (terminalOutcome !== undefined) deliver(request.threadId, terminalOutcome)
        deliver(request.threadId, terminalDone)
      }
      // A failed finalization must still detach its session. end() is
      // idempotent, including when seal() already settled it.
      transcript?.end()
    }
  }

  private retainPendingPersistence(
    key: string,
    error: TranscriptSettlementTimeoutError,
    release?: () => Promise<void>,
  ): void {
    this.pendingPersistence.set(key, error)
    // A deadline cannot revoke issued filesystem writes. Fail callers promptly,
    // but keep the real lease and exclusion until those writes actually settle.
    const cleanup = async (): Promise<void> => {
      await error.settled
      await release?.()
      if (this.pendingPersistence.get(key) === error) this.pendingPersistence.delete(key)
    }
    void cleanup().catch((failure: unknown) => {
      console.error('[dispatch] could not release pending transcript ownership', failure)
    })
  }

  /**
   * Run no turn in this process from now on: every dispatch throws
   * `TurnRefusedInWindow`. A client-only app's main sends its turns to the
   * turn host, and this keeps any path that would run one here from doing so
   * (`docs/plans/desktop-shell-client.md`, step 1).
   */
  refuseEveryTurn(): void {
    this.refusesEveryTurn = true
  }

  private assertDispatchable(projectId: string, threadId: string): void {
    if (this.refusesEveryTurn) throw new TurnRefusedInWindow(null)
    const elsewhere = this.dependencies.placedElsewhere?.(projectId, threadId) ?? null
    if (elsewhere !== null) throw new ThreadPlacedElsewhereError(elsewhere)
    const key = dispatchKey(projectId, threadId)
    const failure = this.pendingPersistence.get(key)
    if (failure) throw failure
    if (this.deleting.has(key)) {
      throw new Error(`Thread "${threadId}" is being deleted`)
    }
    if (this.editingHistory.has(key)) {
      throw new AgentTurnBusyError(threadId)
    }
  }

  /**
   * Say so when this turn is starting without history the transcript shows it
   * should have. Emitted through the same text channel `runAgent` uses for its
   * own pre-turn notices (the remote-agent fallback, the oversized-turn
   * message), so it needs no new surface — it just precedes the answer.
   *
   * `historyLength` is what {@link AgentDispatcher.history} returned, which
   * already includes the transcript rebuild (#1547). Recovery has therefore had
   * its turn before this runs, and a successful one leaves nothing to warn
   * about — the notice is what remains when even the transcript held nothing
   * reconstructible.
   *
   * Never blocks the turn: a thread the store cannot read is a diagnostic
   * problem, not a reason to refuse to run.
   */
  private async warnIfContextWasLost(
    projectId: string,
    threadId: string,
    historyLength: number,
    host: AgentHost<StreamChunk>,
  ): Promise<void> {
    if (historyLength > 0) return
    let transcriptMessages: number
    try {
      transcriptMessages = await this.dependencies.transcriptLength(projectId, threadId)
    } catch {
      return
    }
    if (!contextWasLost(historyLength, transcriptMessages)) return
    host.emit(threadId, { type: 'text', text: contextLossNotice(transcriptMessages) })
  }

  private async execute(
    request: AgentDispatchRequest,
    key: string,
    host: AgentHost<StreamChunk>,
    preparedExecutionContext?: ThreadExecutionContext,
  ): Promise<TurnOutcome | undefined> {
    const { projectId, threadId, payload } = request
    // Context estimates can cache an empty history before the outgoing prompt
    // is saved, or still be loading one. Rebuild against the now-persisted
    // transcript at dispatch, rather than treating that earlier empty
    // projection as authoritative forever.
    if (this.histories.get(key)?.length === 0) this.histories.delete(key)
    let priorMessages: LLMMessage[]
    if (request.protectedHistory !== undefined) {
      priorMessages = this.useProtectedHistory(key, request.protectedHistory)
    } else {
      const loadStartedEarlier = this.historyLoads.has(key)
      priorMessages = await this.history(projectId, threadId)
      if (loadStartedEarlier && priorMessages.length === 0) {
        this.histories.delete(key)
        priorMessages = await this.history(projectId, threadId)
      }
    }
    const executionContext =
      preparedExecutionContext ??
      (await this.dependencies.prepareExecutionContext(projectId, threadId, host))
    if (!executionContext) return undefined
    const plan =
      request.protectedPlan !== undefined
        ? request.protectedPlan
        : await this.dependencies.loadPlan(projectId, threadId)
    perfMark('ttft:dispatch-preflight-complete')

    // Reports on the pre-turn state, so it runs before the checkpoint writer
    // starts moving that state on.
    await this.warnIfContextWasLost(projectId, threadId, priorMessages.length, host)

    // Keep the in-memory history in step with each persisted checkpoint. A run
    // that throws outright never reaches the commit below, and leaving the cache
    // on the pre-turn history while the sidecar has moved on would hand the next
    // turn a context that disagrees with disk.
    const fence = this.fences.get(key)
    const fenced = (): boolean => fence?.lost === true
    const checkpoints = createHistoryCheckpointWriter(async (messages) => {
      if (fenced()) return
      await this.dependencies.saveHistory(projectId, threadId, messages)
      this.histories.set(key, messages)
    })

    const options: RunAgentOptions = {
      ...(payload.executionMode === 'agent' ? { executionMode: 'agent' as const } : {}),
      invokedSkills: payload.invokedSkills,
      // Existing execution todos must not trigger finalize/continuation nudges
      // during a draft turn. The stored checklist is retained for implementation.
      priorTodos: plan?.meta.status === 'draft' ? [] : payload.priorTodos,
      ...(payload.invokedAgent !== undefined ? { invokedAgent: payload.invokedAgent } : {}),
      onHistoryCheckpoint: checkpoints.submit,
      ...(this.dependencies.nativeSteering === false
        ? {}
        : { onSteeringCheckpoint: checkpoints.commit }),
      ...(payload.workingBrief !== undefined ? { workingBrief: payload.workingBrief } : {}),
      ...(payload.model !== undefined ? { model: payload.model } : {}),
      ...(payload.reasoning !== undefined ? { reasoning: payload.reasoning } : {}),
      ...(payload.profileId !== undefined ? { profileId: payload.profileId } : {}),
      ...(payload.turnTreeId !== undefined ? { turnTreeId: payload.turnTreeId } : {}),
      ...(payload.continuationBudgetUsed !== undefined
        ? { continuationBudgetUsed: payload.continuationBudgetUsed }
        : {}),
      ...(payload.reviewContext !== undefined ? { reviewContext: payload.reviewContext } : {}),
      ...(payload.longTaskWake ? { longTaskWake: true as const } : {}),
    }
    let result: Awaited<ReturnType<AgentDispatcherDependencies['run']>>
    // A deferred-worktree turn may allocate mid-run; the renderer re-roots as
    // soon as it does rather than at the end of the turn.
    const stopCheckoutForwarding = executionContext.deferredWorktree
      ? onDeferredWorktreeAllocated(threadId, (prepared) => {
          host.emit(threadId, { type: 'thread_checkout', prepared })
        })
      : null
    // The first turn of a schedule-created thread runs without a person waiting
    // at the approval dialog. Keep the normal interactive path for later turns
    // the user sends to that same thread.
    const scheduledTranscriptLength =
      payload.automationRun === true
        ? await this.dependencies.transcriptLength(projectId, threadId).catch(() => Infinity)
        : Infinity
    const verifiedScheduledFirstTurn =
      payload.automationRun === true &&
      scheduledTranscriptLength === 1 &&
      plan === null &&
      typeof payload.userContent === 'string' &&
      payload.model !== undefined &&
      payload.invokedSkills.length === 0 &&
      payload.priorTodos.length === 0 &&
      payload.invokedAgent === undefined &&
      payload.executionMode === undefined &&
      payload.workingBrief === undefined &&
      payload.reviewContext === undefined &&
      payload.reasoning === undefined &&
      payload.longTaskWake === undefined &&
      (payload.continuationBudgetUsed ?? 0) === 0 &&
      priorMessages.length <= 1 &&
      priorMessages.every(
        (message) => message.role === 'user' && message.content === payload.userContent,
      ) &&
      executionContext.checkoutMode === 'worktree' &&
      this.dependencies.isScheduledAutomationRun(executionContext) &&
      payload.scheduledRunGrantClaimed === true
    if (verifiedScheduledFirstTurn) beginDeferralMode(threadId)
    try {
      result = await runWithThreadExecutionContext(executionContext, () =>
        runWithThreadPlan(plan, () =>
          runWithActiveRunIdentity(threadId, () =>
            runWithWorkerDispatchSlots(
              {
                run: (owner, execute) =>
                  this.withExclusiveHistory(owner.projectId, owner.threadId, execute),
              },
              () => {
                // A loss during the preflight found no run to abort. `runAgent`
                // registers its abort controller synchronously, so from this
                // check on a loss reaches it.
                if (fenced()) throw new WriterLeaseLostError(threadId)
                const invoke = (): ReturnType<AgentDispatcherDependencies['run']> =>
                  this.dependencies.run(
                    threadId,
                    payload.userContent,
                    priorMessages,
                    host,
                    this.registry,
                    options,
                  )
                return verifiedScheduledFirstTurn ? runWithAutomationGrantScope(invoke) : invoke()
              },
            ),
          ),
        ),
      )
    } finally {
      if (verifiedScheduledFirstTurn) endDeferralMode(threadId)
      stopCheckoutForwarding?.()
      if (executionContext.deferredWorktree) releaseUpgradedThreadExecutionContext(executionContext)
      // Drain before the commit below so no checkpoint can land on top of the
      // turn's authoritative history.
      await checkpoints.close()
    }
    if (fenced()) {
      // The new holder's history is the thread's now; this cache is not.
      this.dropCachedHistory(key)
      throw new WriterLeaseLostError(threadId)
    }
    try {
      await this.dependencies.saveHistory(projectId, threadId, result.messages)
      this.histories.set(key, result.messages)
      return result.turnOutcome
    } catch (error) {
      // The final write can fail after a successful checkpoint. Forget the
      // cache so the next turn reloads the authoritative sidecar rather than
      // reusing an uncommitted final snapshot.
      this.dropCachedHistory(key)
      throw error
    }
  }

  private useProtectedHistory(key: string, frozenHistory: LLMMessage[]): LLMMessage[] {
    this.histories.set(key, frozenHistory)
    return frozenHistory
  }
}
