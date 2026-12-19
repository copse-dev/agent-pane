import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import type { Message, Thread } from '@shared/types'
import type { TodoItem } from '@shared/types/todo.ts'
import type { MachineDispatchResult } from '@shared/types/machine-dispatch.ts'
import { explicitAgentForMessage } from '@shared/threads/explicit-agent.ts'
import { INTERRUPTED_TURN_CONTINUATION } from '@shared/turn-recovery.ts'
import type { LLMMessage } from '@copse/llm/wire-types.ts'
import { workingBriefFromUserContent } from '@copse/agent/working-brief.ts'
import { TODOS_TOOL_NAME } from '@copse/agent/plugins/todos-plugin.ts'
import { isRecord } from '@copse/std/unknown-value.ts'
import type { MachineAgentDispatchRequest } from './agent-dispatcher.ts'
import { listRunningThreadIds } from './agent-service.ts'
import { previousRun, previousRunAllowsResume, type LastRunRecord } from './last-run.ts'
import { storageGet } from './storage/storage.ts'
import { clearHistoryFromMachine, historyFromMachine } from './ssh-worker/thread-placements.ts'
import {
  loadAgentHistory,
  loadAgentTurnEpoch,
  loadProjectThreadMetas,
  loadThreadMessages,
} from './thread-store.ts'

/**
 * Continue the turns a quit, an update relaunch or a crash cut off.
 *
 * A turn lives in the main process, so ending the process ends the turn. Its
 * transcript and provider history are already on disk (main writes both as the
 * turn runs), and the thread is left `running` there because nothing settled it.
 * On the next launch this finds those threads and dispatches one machine
 * continuation for each, with the same fixed prompt the "Continue" recovery
 * button sends. It goes through `dispatchMachine`, so it is charged to the
 * thread's turn tree like any other machine-initiated turn and is refused when
 * the tree is stale or its continuation budget is spent (hooks plan decision 5).
 *
 * It continues only what the previous run of this profile left running, and only
 * when that run crashed or was relaunched by the updater (`last-run.ts`). A quit
 * the user chose stops the run, as the close dialog says; those threads keep the
 * usual "Continue" card. A thread last touched before the previous run started
 * was cut off longer ago, and is left alone too.
 *
 * Each continuation runs on the thread's own model and reasoning level, which
 * the dispatcher fills in from the thread's metadata as it does for every turn
 * main starts; otherwise a thread on an ACP or remote agent would be continued
 * by the Settings default. Unlike the "Continue" button it runs Copse managed
 * even on an Agent managed thread, because nobody sent it
 * (`mainStartedTurnPayload` in `agent-dispatcher.ts`).
 *
 * It resumes once per interruption. A thread whose newest prompt is already a
 * restart continuation was cut off again while resuming, so it is left for the
 * user to continue by hand, which keeps a turn that crashes the app from
 * relaunching itself in a loop.
 *
 * A thread's saved checklist and working brief come along, but the window can
 * write both, and an ordinary prompt shows them in protected review before the
 * model sees them. So they are rechecked first against the provider history
 * main wrote: the brief must be one of the thread's own prompts, and every
 * checklist item one the agent itself wrote with its checklist tool. When both
 * hold, the turn continues unattended. When either does not, the continuation
 * opens that same protected review and waits for the person to recheck it.
 */

/** Operation ids this module dispatches start with this, so a repeat can be recognised. */
export const RESTART_RESUME_OPERATION_PREFIX = 'restart-resume:'

/** What the user sees in the transcript where the continuation starts. */
export const RESTART_RESUME_DISPLAY =
  'Copse restarted during this turn. Continuing where it stopped.'

/** The same, for a turn its SSH host's worker was cut off in, not this app. */
export const HOST_RESUME_DISPLAY =
  'Copse on the remote machine stopped during this turn. Continuing where it stopped.'

type ResumeThreadMeta = Pick<
  Thread,
  | 'id'
  | 'status'
  | 'interruptedTurnAt'
  | 'archivedAt'
  | 'sideChat'
  | 'automation'
  | 'pendingMessages'
  | 'todos'
  | 'workingBrief'
  | 'updatedAt'
>

/**
 * Whether a thread's persisted state says its turn was cut off by the last exit.
 *
 * `running` on disk with no live run is the direct sign. The window may get there
 * first on this launch and settle the thread to idle with `interruptedTurnAt`
 * (`resumePendingQueues`), so a stamp from this launch counts too. An older stamp
 * is an interruption the user already saw and chose not to continue.
 */
export function wasInterruptedByExit(thread: ResumeThreadMeta, bootedAt: number): boolean {
  if (thread.archivedAt !== undefined) return false
  // A side chat is a short aside the user drives; a scheduled automation has its
  // own run recovery (`automation-run-recovery.ts`).
  if (thread.sideChat !== undefined || thread.automation !== undefined) return false
  // Queued follow-ups drain when the window loads, which continues the thread
  // anyway; a resume here would race them for the slot.
  if ((thread.pendingMessages?.length ?? 0) > 0) return false
  if (thread.status === 'running') return true
  return thread.interruptedTurnAt !== undefined && thread.interruptedTurnAt >= bootedAt
}

function isRestartResume(message: Message): boolean {
  return (
    message.origin?.kind === 'machine' &&
    message.origin.operationId.startsWith(RESTART_RESUME_OPERATION_PREFIX)
  )
}

/**
 * Whether the transcript ends in a turn that can be continued automatically: the
 * same tail the "Continue" button accepts (`turn-recovery.ts`), and not already a
 * restart continuation.
 */
export function transcriptCanResume(messages: readonly Message[]): boolean {
  const lastIndex = messages.length - 1
  const last = messages[lastIndex]
  if (!last || (last.role !== 'user' && last.role !== 'assistant')) return false
  if (last.turnOutcome !== undefined) return false
  // A `/name` invocation runs a one-shot worker the generic continuation cannot
  // resume; the user retries it explicitly.
  if (explicitAgentForMessage(messages, lastIndex) !== undefined) return false
  for (let index = lastIndex; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.role !== 'user') continue
    return !isRestartResume(message)
  }
  return true
}

export interface InterruptedTurnResumeDependencies {
  listProjectIds: () => readonly string[]
  loadThreadMetas: (projectId: string) => Promise<readonly ResumeThreadMeta[]>
  loadMessages: (projectId: string, threadId: string) => Promise<readonly Message[]>
  /** The thread's persisted turn tree, or null for a thread that predates epochs. */
  loadTurnTreeId: (projectId: string, threadId: string) => Promise<string | null>
  /** The provider history main wrote for the thread, to recheck saved state against. */
  loadHistory: (projectId: string, threadId: string) => Promise<readonly LLMMessage[]>
  isRunning: (threadId: string) => boolean
  dispatchMachine: (request: MachineAgentDispatchRequest) => Promise<MachineDispatchResult>
  /**
   * Show a continuation whose saved checklist or working brief the provider
   * history does not account for to the person in protected review. Resolves
   * the request as reviewed, or null when the person declines; the thread then
   * keeps the usual "Continue" card.
   */
  reviewSavedState: (
    request: MachineAgentDispatchRequest,
  ) => Promise<MachineAgentDispatchRequest | null>
  /**
   * Whether the thread's provider history came from another machine (a
   * Copse machine it was moved to, R10), so it is not main's own and cannot
   * vouch for the saved state: the continuation then always asks a person.
   * Absent, the history is main's own.
   */
  historyFromElsewhere?: (projectId: string, threadId: string) => Promise<boolean>
  /** A person rechecked the thread's saved state in that review. */
  savedStateRechecked?: (projectId: string, threadId: string) => Promise<void>
  createId: () => string
  /** When this process started, to tell this launch's interruption stamps from older ones. */
  bootedAt: number
  /** How the previous run ended; nothing is continued without one. */
  previousRun: () => Promise<LastRunRecord | null>
  onError: (error: unknown) => void
}

export interface ResumedTurn {
  projectId: string
  threadId: string
  result: MachineDispatchResult | 'failed'
}

/**
 * Find every thread the last exit cut off and continue it. Dispatches run
 * concurrently (each thread has its own slot); the returned promise settles once
 * every continuation has finished or been refused.
 */
export async function resumeInterruptedTurns(
  deps: InterruptedTurnResumeDependencies,
): Promise<ResumedTurn[]> {
  const dispatches: Promise<ResumedTurn>[] = []
  const previous = await deps.previousRun()
  if (previous === null || !previousRunAllowsResume(previous)) return []
  for (const projectId of deps.listProjectIds()) {
    let threads: readonly ResumeThreadMeta[]
    try {
      threads = await deps.loadThreadMetas(projectId)
    } catch (error) {
      deps.onError(error)
      continue
    }
    for (const thread of threads) {
      if (!wasInterruptedByExit(thread, deps.bootedAt) || deps.isRunning(thread.id)) continue
      // Cut off before the previous run started: not that run's turn.
      if (thread.updatedAt < previous.startedAt) continue
      const dispatch = await continueThread(deps, projectId, thread, RESTART_RESUME_DISPLAY)
      if (dispatch !== null) dispatches.push(dispatch.run)
    }
  }
  return Promise.all(dispatches)
}

/**
 * Dispatch the continuation of one cut-off thread, or null when its transcript
 * cannot be continued or something else started on it meanwhile.
 */
async function continueThread(
  deps: InterruptedTurnResumeDependencies,
  projectId: string,
  thread: ResumeThreadMeta,
  display: string,
): Promise<{ run: Promise<ResumedTurn> } | null> {
  try {
    if (!transcriptCanResume(await deps.loadMessages(projectId, thread.id))) return null
    const turnTreeId = (await deps.loadTurnTreeId(projectId, thread.id)) ?? thread.id
    // The user may have started something in the meantime.
    if (deps.isRunning(thread.id)) return null
    const threadId = thread.id
    const priorTodos = thread.todos ?? []
    const request: MachineAgentDispatchRequest = {
      projectId,
      threadId,
      operationId: `${RESTART_RESUME_OPERATION_PREFIX}${deps.createId()}`,
      turnTreeId,
      display: { content: display },
      payload: {
        userContent: INTERRUPTED_TURN_CONTINUATION,
        invokedSkills: [],
        priorTodos,
        ...(thread.workingBrief !== undefined ? { workingBrief: thread.workingBrief } : {}),
        // No model, reasoning or execution mode: the dispatcher applies
        // the thread's selection to every turn main starts.
      },
    }
    const history = await deps.loadHistory(projectId, threadId)
    // With no provider history of main's own, the dispatcher would rebuild
    // one from the window-writable transcript; only a person may vouch for that.
    // Nor may a history another machine wrote.
    const confirmed =
      history.length > 0 &&
      (await deps.historyFromElsewhere?.(projectId, threadId)) !== true &&
      savedStateMatchesHistory(history, priorTodos, thread.workingBrief)
    const run = (
      !confirmed
        ? deps.reviewSavedState(request).then(async (reviewed) => {
            if (reviewed === null) return 'cancelled' as const
            await deps.savedStateRechecked?.(projectId, threadId)
            return deps.dispatchMachine(reviewed)
          })
        : deps.dispatchMachine(request)
    ).then(
      (result): ResumedTurn => ({ projectId, threadId, result }),
      (error: unknown): ResumedTurn => {
        deps.onError(error)
        return { projectId, threadId, result: 'failed' }
      },
    )
    // Wrapped, so awaiting this waits for the dispatch to start, not to finish.
    return { run }
  } catch (error) {
    deps.onError(error)
    return null
  }
}

/**
 * Continue a thread an SSH host let go of with its turn unfinished: the
 * worker there was cut off (its machine restarted) and left the thread
 * running in the copy just brought back (`docs/plans/harness-worker-roadmap.md`,
 * R8 step 5). The same continuation a crash of this app gets. Whether there
 * may be one at all, and what it may spend, the caller decided from its own
 * note of the turn (`observeSshHostLetGo`): this only reads the copy for
 * whether the turn ended, and `deps.dispatchMachine` hands it to the host.
 * Resolves null when there is nothing to continue.
 */
export async function continueAfterHostLetGo(
  deps: InterruptedTurnResumeDependencies,
  projectId: string,
  threadId: string,
): Promise<ResumedTurn | null> {
  const thread = (await deps.loadThreadMetas(projectId)).find((meta) => meta.id === threadId)
  if (thread === undefined || deps.isRunning(threadId)) return null
  if (!wasInterruptedByExit(thread, deps.bootedAt)) return null
  const dispatch = await continueThread(deps, projectId, thread, HOST_RESUME_DISPLAY)
  return dispatch === null ? null : await dispatch.run
}

/**
 * Whether main's own provider history accounts for a thread's saved checklist
 * and working brief: the brief is what one of the thread's prompts derive, and
 * every checklist item is one the agent's checklist calls leave in its plan.
 * Each saved item must match that item's latest state in every field that
 * reaches the resumed turn's prompt (its id may instead be one the tool itself
 * minted), so a window that keeps an item's text cannot smuggle its own id,
 * status, check or assignment in, nor restore one a later call removed or
 * changed. A status the interrupted run set after main last committed its
 * history is not provable, so that restart asks a person first.
 */
export function savedStateMatchesHistory(
  history: readonly LLMMessage[],
  todos: readonly TodoItem[],
  workingBrief: string | undefined,
): boolean {
  if (workingBrief !== undefined) {
    const briefs = history.flatMap((message) =>
      message.role === 'user' ? [workingBriefFromUserContent(message.content)] : [],
    )
    if (!briefs.includes(workingBrief)) return false
  }
  if (todos.length === 0) return true
  // The plan as the agent's calls leave it, replayed the way the checklist
  // tool applies them: a full replace keeps completed items and drops the
  // rest, a merge patches by id, and an item's check and assigned model carry
  // over when a later call leaves them out. Only an item's latest state counts:
  // an item a later call removed, or a status, check or model a later call
  // changed, is not one the agent still means, so a window cannot restore it.
  let plan = new Map<string, PlannedTodo>()
  let unnamed = 0
  for (const message of history) {
    if (message.role !== 'assistant' || typeof message.content === 'string') continue
    for (const call of message.content) {
      if (call.name !== TODOS_TOOL_NAME || !isRecord(call.args)) continue
      const items = call.args['todos']
      if (!Array.isArray(items)) continue
      if (call.args['merge'] !== true) {
        plan = new Map([...plan].filter(([, item]) => item.status === 'completed'))
      }
      for (const item of items) {
        if (!isRecord(item) || typeof item['content'] !== 'string') continue
        const id = typeof item['id'] === 'string' ? item['id'].trim() : ''
        // The tool mints a fresh id for an item written without one, so such
        // an item never patches an earlier one.
        const key = id === '' ? `\0unnamed:${String(unnamed++)}` : id
        const prev = plan.get(key)
        plan.set(key, {
          named: id !== '',
          content: item['content'],
          status: item['status'],
          check: item['check'] !== undefined ? item['check'] : prev?.check,
          assignedModel:
            item['assignedModel'] !== undefined ? item['assignedModel'] : prev?.assignedModel,
        })
      }
    }
  }
  return todos.every((todo) => {
    if (!TODO_STATUSES.has(todo.status)) return false
    if (todo.priority !== undefined) return false
    // The saved item must be the plan's item under the same id, or, for an id
    // the tool minted, an unnamed item with the same text.
    const named = plan.get(todo.id)
    const candidates =
      named?.named === true
        ? [named]
        : GENERATED_TODO_ID.test(todo.id)
          ? [...plan.values()].filter((item) => !item.named)
          : []
    return candidates.some(
      (item) =>
        item.content === todo.content &&
        // The status must be the one the agent last gave this item, or the
        // `in_progress` main's acceptance check puts back on a checked item
        // the agent marked completed.
        (item.status === todo.status ||
          (todo.status === 'in_progress' &&
            item.status === 'completed' &&
            item.check !== undefined)) &&
        isDeepStrictEqual(item.check, todo.check) &&
        item.assignedModel === todo.assignedModel,
    )
  })
}

/** One checklist item as the agent's checklist calls leave it. */
interface PlannedTodo {
  /** Whether the agent gave the item its id, rather than the tool minting one. */
  readonly named: boolean
  readonly content: string
  readonly status: unknown
  readonly check: unknown
  readonly assignedModel: unknown
}

const TODO_STATUSES: ReadonlySet<string> = new Set([
  'pending',
  'in_progress',
  'completed',
  'cancelled',
])
/** The id the checklist tool mints for an item the agent gave none. */
const GENERATED_TODO_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

const projectIdsSchema = z.array(z.object({ id: z.string().regex(/^[\w-]{1,128}$/) }))

/** Ids of the profile's projects, from the shared `projects` store. */
export function listProfileProjectIds(): string[] {
  const projects = projectIdsSchema.safeParse(storageGet('projects'))
  return projects.success ? projects.data.map((project) => project.id) : []
}

/** The app's own stores and dispatcher, for the boot-time call. */
export function defaultInterruptedTurnResumeDependencies(
  dispatcher: { dispatchMachine: InterruptedTurnResumeDependencies['dispatchMachine'] },
  reviewSavedState: InterruptedTurnResumeDependencies['reviewSavedState'],
): InterruptedTurnResumeDependencies {
  return {
    listProjectIds: listProfileProjectIds,
    loadThreadMetas: (projectId) => loadProjectThreadMetas(projectId),
    loadMessages: loadThreadMessages,
    loadTurnTreeId: async (projectId, threadId) =>
      (await loadAgentTurnEpoch(projectId, threadId))?.turnTreeId ?? null,
    loadHistory: loadAgentHistory,
    isRunning: (threadId) => listRunningThreadIds().includes(threadId),
    dispatchMachine: (request) => dispatcher.dispatchMachine(request),
    reviewSavedState,
    historyFromElsewhere: historyFromMachine,
    savedStateRechecked: clearHistoryFromMachine,
    createId: randomUUID,
    bootedAt: Date.now() - process.uptime() * 1_000,
    previousRun,
    onError: (error): void => {
      console.error('[resume] could not continue an interrupted turn:', error)
    },
  }
}
