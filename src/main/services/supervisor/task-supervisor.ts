import { randomUUID } from 'node:crypto'
import { runSerialized } from '../storage/write-queue.ts'
import {
  isTerminalTaskState,
  supervisedTaskMetaSchema,
  type PermissionSnapshot,
  type SupervisedTaskArchive,
  type SupervisedTaskAuditEvent,
  type SupervisedTaskMeta,
  type TaskProvenance,
  type TaskResourceBudget,
  type TaskRetryPolicy,
  type TaskResultRef,
  type TaskState,
  type TaskTrigger,
} from '@shared/supervisor/task-schema.ts'
import { reconcileSupervisedTasks } from '@shared/supervisor/reconcile.ts'
import { AUTOMATIONS_PLUGIN_ID } from '@copse/agent/plugins/automations-plugin.ts'
import { getDefaultPluginRegistry } from '@copse/agent/plugins/default-plugin-registry.ts'
import { nextCronOccurrence, validateCronExpression } from '../automations/cron.ts'
import {
  FileSupervisedTaskStore,
  TURN_HOST_TASK_STORE,
  type SupervisedTaskStore,
  type TaskLoadDiagnostic,
} from './task-store.ts'
import { errorMessage } from '@shared/errors.ts'

export interface SupervisedTaskHandlerContext {
  signal: AbortSignal
}

export interface SupervisedTaskHandlerResult {
  resultRef?: TaskResultRef
  blockedReason?: string
  /** Persist new handler input and suspend this task until the next trigger. */
  reschedule?: {
    trigger: Exclude<TaskTrigger, { kind: 'immediate' }>
    handlerInput?: Record<string, unknown>
    reason?: string
  }
}

export type SupervisedTaskHandler = (
  task: SupervisedTaskMeta,
  context: SupervisedTaskHandlerContext,
) => Promise<SupervisedTaskHandlerResult>

export interface EnqueueSupervisedTaskInput {
  projectId: string
  threadId: string
  parentTaskId?: string
  handler: string
  handlerInput?: Record<string, unknown>
  provenance: TaskProvenance
  trigger: TaskTrigger
  permissionSnapshot: PermissionSnapshot
  reapproveOnWake: boolean
  concurrencyClass: string
  resourceBudget?: TaskResourceBudget
  maxAttempts: number
  retryPolicy?: TaskRetryPolicy
  restartPolicy?: 'block' | 'retry'
  contentHash?: string
  turnId?: string
  agentId?: string
}

export interface TaskSupervisorClock {
  now(): number
  setTimeout(callback: () => void, delayMs: number): ReturnType<typeof setTimeout> | number
  clearTimeout(handle: ReturnType<typeof setTimeout> | number): void
}

export interface TaskSupervisorDependencies {
  store?: SupervisedTaskStore
  clock?: TaskSupervisorClock
  createId?: () => string
  onDiagnostic?: (diagnostic: TaskLoadDiagnostic) => void
  onError?: (error: unknown) => void
  maxConcurrent?: number
  concurrencyClassLimits?: Readonly<Record<string, number>>
  terminalRetentionMs?: number
  cronEnabled?: () => boolean
  /** Upper bound for cooperative cancellation before a handler is fenced off. */
  cancellationGraceMs?: number
}

export type SupervisedEventSourceStart = (emit: (event: string) => void) => (() => void) | undefined
export type SupervisedTaskListener = (task: SupervisedTaskMeta) => void
export type SupervisedExternalTaskCanceller = (task: SupervisedTaskMeta) => void | Promise<void>

/**
 * How an external task's process relates to the app's lifetime. An external
 * process that can outlive the app (a container run's host) says so here: the
 * app's shutdown then leaves its task running instead of cancelling it, and a
 * restart keeps the task running while the process is still alive.
 */
export interface SupervisedExternalTaskLifetime {
  /** Leave the task running through this shutdown. */
  survivesShutdown?: (task: SupervisedTaskMeta) => boolean
  /** At start-up, whether the task's process is still running. */
  isAlive?: (task: SupervisedTaskMeta) => Promise<boolean>
}
export const DEFAULT_TERMINAL_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000
const MAX_TIMER_DELAY_MS = 2_147_000_000
const CLOCK_RECHECK_MS = 60_000

const systemClock: TaskSupervisorClock = {
  now: () => Date.now(),
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimeout: (handle) => {
    clearTimeout(handle)
  },
}

function auditEvent(
  task: SupervisedTaskMeta,
  action: SupervisedTaskAuditEvent['action'],
  toState: TaskState,
  at: number,
  reason?: string,
): SupervisedTaskAuditEvent {
  return {
    v: 1,
    id: randomUUID(),
    taskId: task.taskId,
    action,
    at,
    ...(task.state !== toState ? { fromState: task.state } : {}),
    toState,
    actor: 'system',
    ...(reason ? { reason } : {}),
  }
}

function withoutLastError(task: SupervisedTaskMeta): SupervisedTaskMeta {
  const { lastError: _drop, ...next } = task
  return next
}

function taskKey(projectId: string, taskId: string): string {
  return `${projectId}\0${taskId}`
}

export class TaskSupervisor {
  private readonly store: SupervisedTaskStore
  private readonly clock: TaskSupervisorClock
  private readonly createId: () => string
  private readonly onDiagnostic: (diagnostic: TaskLoadDiagnostic) => void
  private readonly onError: (error: unknown) => void
  private readonly maxConcurrent: number
  private readonly concurrencyClassLimits: Readonly<Record<string, number>>
  private readonly terminalRetentionMs: number
  private readonly cronEnabled: () => boolean
  private readonly cancellationGraceMs: number
  private readonly tasks = new Map<string, SupervisedTaskMeta>()
  private readonly handlers = new Map<string, SupervisedTaskHandler>()
  private readonly preparationHandlers = new Set<string>()
  private readonly reapprovalHandlers = new Set<string>()
  private readonly approvedWakes = new Set<string>()
  private readonly externalCancellers = new Map<string, SupervisedExternalTaskCanceller>()
  private readonly externalLifetimes = new Map<string, SupervisedExternalTaskLifetime>()
  private readonly timers = new Map<string, ReturnType<typeof setTimeout> | number>()
  private readonly eventWaiters = new Map<string, Set<string>>()
  private readonly eventSources = new Map<string, { references: number; dispose: () => void }>()
  private readonly listeners = new Set<SupervisedTaskListener>()
  private readonly pending = new Set<string>()
  private readonly active = new Map<string, Promise<void>>()
  /** A fenced handler still occupies its resource slot until it actually settles. */
  private readonly lingering = new Set<string>()
  private readonly abortControllers = new Map<string, AbortController>()
  private startPromise: Promise<void> | null = null
  private stopping = false

  constructor(dependencies: TaskSupervisorDependencies = {}) {
    const maxConcurrent = dependencies.maxConcurrent ?? 4
    if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1) {
      throw new Error('Task supervisor max concurrency must be a positive integer')
    }
    for (const [concurrencyClass, limit] of Object.entries(
      dependencies.concurrencyClassLimits ?? {},
    )) {
      if (concurrencyClass.trim() === '' || !Number.isInteger(limit) || limit < 1) {
        throw new Error('Task supervisor concurrency class limits must be positive integers')
      }
    }
    this.store = dependencies.store ?? new FileSupervisedTaskStore()
    this.clock = dependencies.clock ?? systemClock
    this.createId = dependencies.createId ?? randomUUID
    this.onDiagnostic =
      dependencies.onDiagnostic ??
      ((diagnostic): void => {
        console.warn(`[task-supervisor] ${diagnostic.path}: ${diagnostic.reason}`)
      })
    this.onError =
      dependencies.onError ??
      ((error): void => {
        console.error('[task-supervisor] Task execution failed:', error)
      })
    this.maxConcurrent = maxConcurrent
    this.concurrencyClassLimits = dependencies.concurrencyClassLimits ?? {}
    this.terminalRetentionMs = dependencies.terminalRetentionMs ?? DEFAULT_TERMINAL_RETENTION_MS
    if (!Number.isFinite(this.terminalRetentionMs) || this.terminalRetentionMs < 0) {
      throw new Error('Task supervisor terminal retention must be a non-negative duration')
    }
    this.cronEnabled = dependencies.cronEnabled ?? ((): boolean => false)
    this.cancellationGraceMs = dependencies.cancellationGraceMs ?? 5_000
    if (!Number.isFinite(this.cancellationGraceMs) || this.cancellationGraceMs < 0) {
      throw new Error('Task cancellation grace must be a non-negative duration')
    }
  }

  registerHandler(
    kind: string,
    handler: SupervisedTaskHandler,
    options: { preparesOnly?: boolean; reapprovesWake?: boolean } = {},
  ): () => void {
    if (kind.trim() === '') throw new Error('Supervised task handler kind is required')
    if (this.handlers.has(kind)) throw new Error(`Supervised task handler "${kind}" is registered`)
    this.handlers.set(kind, handler)
    if (options.preparesOnly) this.preparationHandlers.add(kind)
    if (options.reapprovesWake) this.reapprovalHandlers.add(kind)
    return () => {
      if (this.handlers.get(kind) === handler) {
        this.handlers.delete(kind)
        this.preparationHandlers.delete(kind)
        this.reapprovalHandlers.delete(kind)
      }
    }
  }

  registerExternalCanceller(
    kind: string,
    canceller: SupervisedExternalTaskCanceller,
    lifetime: SupervisedExternalTaskLifetime = {},
  ): () => void {
    if (kind.trim() === '') throw new Error('Supervised external task kind is required')
    if (this.externalCancellers.has(kind)) {
      throw new Error(`Supervised external task canceller "${kind}" is registered`)
    }
    this.externalCancellers.set(kind, canceller)
    this.externalLifetimes.set(kind, lifetime)
    return () => {
      if (this.externalCancellers.get(kind) === canceller) {
        this.externalCancellers.delete(kind)
        this.externalLifetimes.delete(kind)
      }
    }
  }

  subscribe(listener: SupervisedTaskListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  registerEventSource(sourceKey: string, start: SupervisedEventSourceStart): () => void {
    if (sourceKey.trim() === '') throw new Error('Supervised event source key is required')
    const existing = this.eventSources.get(sourceKey)
    if (existing) {
      existing.references++
      let released = false
      return () => {
        if (released) return
        released = true
        this.releaseEventSource(sourceKey, existing)
      }
    }
    const stop =
      start((event) => {
        void this.emitEvent(event).catch(this.onError)
      }) ?? ((): void => {})
    const registration = { references: 1, dispose: stop }
    this.eventSources.set(sourceKey, registration)
    let released = false
    return () => {
      if (released) return
      released = true
      this.releaseEventSource(sourceKey, registration)
    }
  }

  start(): Promise<void> {
    this.startPromise ??= this.startInternal()
    return this.startPromise
  }

  async enqueue(input: EnqueueSupervisedTaskInput): Promise<SupervisedTaskMeta> {
    await this.start()
    return this.enqueueWithId(this.createId(), input)
  }

  /** Recover a durable caller-owned identity, including after task archival. */
  async enqueueOnce(
    taskId: string,
    input: EnqueueSupervisedTaskInput & { contentHash: string },
  ): Promise<SupervisedTaskMeta | SupervisedTaskArchive> {
    if (!/^[a-zA-Z0-9_-]{1,160}$/.test(taskId) || input.contentHash === '') {
      throw new Error('Idempotent task admission requires a safe identity and content hash')
    }
    await this.start()
    return runSerialized(`supervisor-enqueue:${taskKey(input.projectId, taskId)}`, async () => {
      if (this.stopping) throw new Error('Task supervisor is stopping')
      const existing =
        this.tasks.get(taskKey(input.projectId, taskId)) ??
        (await this.store.findPersisted(input.projectId, taskId))
      if (existing) {
        if (
          existing.contentHash !== input.contentHash ||
          existing.threadId !== input.threadId ||
          existing.handler !== input.handler
        ) {
          throw new Error('Supervised task identity is already bound to different content')
        }
        // A failed save may have persisted metadata before its audit/acknowledgement.
        // Re-adopt it in this process as well as on the next restart.
        if (!this.tasks.has(taskKey(input.projectId, taskId))) {
          const live = supervisedTaskMetaSchema.safeParse(existing)
          if (live.success) {
            this.tasks.set(taskKey(input.projectId, taskId), live.data)
            this.arm(live.data)
          }
        }
        return structuredClone(existing)
      }
      return this.enqueueWithId(taskId, input)
    })
  }

  private async enqueueWithId(
    taskId: string,
    input: EnqueueSupervisedTaskInput,
  ): Promise<SupervisedTaskMeta> {
    if (this.stopping) throw new Error('Task supervisor is stopping')
    if (input.trigger.kind === 'cron') {
      if (!this.cronEnabled()) throw new Error('Recurring supervised tasks are disabled')
      validateCronExpression(input.trigger.expression)
    }
    const now = this.clock.now()
    const state: TaskState =
      input.trigger.kind === 'event' ||
      input.trigger.kind === 'cron' ||
      (input.trigger.kind === 'wake_at' && input.trigger.wakeAt > now)
        ? 'waiting'
        : 'queued'
    const task = supervisedTaskMetaSchema.parse({
      taskId,
      projectId: input.projectId,
      threadId: input.threadId,
      ...(input.parentTaskId ? { parentTaskId: input.parentTaskId } : {}),
      handler: input.handler,
      ...(input.handlerInput ? { handlerInput: input.handlerInput } : {}),
      provenance: input.provenance,
      state,
      createdAt: now,
      updatedAt: now,
      trigger: input.trigger,
      permissionSnapshot: input.permissionSnapshot,
      reapproveOnWake: input.reapproveOnWake,
      concurrencyClass: input.concurrencyClass,
      ...(input.resourceBudget ? { resourceBudget: input.resourceBudget } : {}),
      attempt: 0,
      maxAttempts: input.maxAttempts,
      ...(input.retryPolicy ? { retryPolicy: input.retryPolicy } : {}),
      ...(input.restartPolicy ? { restartPolicy: input.restartPolicy } : {}),
      ...(input.trigger.kind === 'cron'
        ? { nextWakeAt: nextCronOccurrence(input.trigger.expression, now) }
        : {}),
      ...(input.contentHash ? { contentHash: input.contentHash } : {}),
      ...(input.turnId ? { turnId: input.turnId } : {}),
      ...(input.agentId ? { agentId: input.agentId } : {}),
    })
    await this.store.saveTransition(task, auditEvent(task, 'enqueue', state, now))
    this.tasks.set(taskKey(task.projectId, task.taskId), task)
    this.notify(task)
    this.arm(task)
    return structuredClone(task)
  }

  syncCronTasks(): void {
    for (const task of this.tasks.values()) {
      if (task.trigger.kind !== 'cron' || (task.state !== 'waiting' && task.state !== 'queued'))
        continue
      const key = taskKey(task.projectId, task.taskId)
      this.clearTimer(key)
      if (this.cronEnabled()) this.arm(task)
    }
  }

  async emitEvent(event: string): Promise<number> {
    await this.start()
    if (event.trim() === '') throw new Error('Supervised task event name is required')
    const waiters = this.eventWaiters.get(event)
    if (!waiters || waiters.size === 0) return 0
    this.eventWaiters.delete(event)
    let woken = 0
    for (const key of waiters) {
      const task = this.tasks.get(key)
      if (
        !task ||
        task.state !== 'waiting' ||
        task.trigger.kind !== 'event' ||
        task.trigger.event !== event
      ) {
        continue
      }
      try {
        const queued = await this.transition(task, 'queued', 'wake', `event:${event}`)
        this.enqueueReady(taskKey(queued.projectId, queued.taskId))
        woken++
      } catch (error) {
        for (const waitingKey of waiters) {
          const waiting = this.tasks.get(waitingKey)
          if (waiting?.state === 'waiting') this.arm(waiting)
        }
        throw error
      }
    }
    return woken
  }

  /** Wake one durable waiter immediately, for startup reconciliation or an external signal. */
  async wake(projectId: string, taskId: string, reason = 'manual wake'): Promise<boolean> {
    await this.start()
    const key = taskKey(projectId, taskId)
    const task = this.tasks.get(key)
    if (!task || task.state !== 'waiting') return false
    this.clearTimer(key)
    this.removeEventWaiter(key, task)
    const queued = await this.transition(task, 'queued', 'wake', reason)
    this.enqueueReady(taskKey(queued.projectId, queued.taskId))
    return true
  }

  async adoptRunning(
    input: EnqueueSupervisedTaskInput,
    processHandle: string,
  ): Promise<SupervisedTaskMeta> {
    await this.start()
    if (this.stopping) throw new Error('Task supervisor is stopping')
    if (input.trigger.kind !== 'immediate') {
      throw new Error('An adopted external task must use an immediate trigger')
    }
    if (processHandle.trim() === '') throw new Error('An adopted process handle is required')
    const now = this.clock.now()
    const queued = supervisedTaskMetaSchema.parse({
      taskId: this.createId(),
      projectId: input.projectId,
      threadId: input.threadId,
      ...(input.parentTaskId ? { parentTaskId: input.parentTaskId } : {}),
      handler: input.handler,
      ...(input.handlerInput ? { handlerInput: input.handlerInput } : {}),
      provenance: input.provenance,
      state: 'queued',
      createdAt: now,
      updatedAt: now,
      trigger: input.trigger,
      permissionSnapshot: input.permissionSnapshot,
      reapproveOnWake: input.reapproveOnWake,
      concurrencyClass: input.concurrencyClass,
      ...(input.resourceBudget ? { resourceBudget: input.resourceBudget } : {}),
      attempt: 0,
      maxAttempts: input.maxAttempts,
      ...(input.contentHash ? { contentHash: input.contentHash } : {}),
      ...(input.turnId ? { turnId: input.turnId } : {}),
      ...(input.agentId ? { agentId: input.agentId } : {}),
    })
    await this.store.saveTransition(queued, auditEvent(queued, 'enqueue', 'queued', now))
    this.tasks.set(taskKey(queued.projectId, queued.taskId), queued)
    this.notify(queued)
    return this.transition(
      {
        ...queued,
        processHandleId: processHandle,
        attempt: 1,
        startedAt: now,
      },
      'running',
      'start',
    )
  }

  async completeExternal(
    projectId: string,
    taskId: string,
    resultRef?: TaskResultRef,
  ): Promise<SupervisedTaskMeta | null> {
    const task = this.tasks.get(taskKey(projectId, taskId))
    if (!task || task.state !== 'running') return task ?? null
    return this.transition(
      {
        ...task,
        ...(resultRef ? { resultRef } : {}),
      },
      'completed',
      'complete',
    )
  }

  async failExternal(
    projectId: string,
    taskId: string,
    reason: string,
  ): Promise<SupervisedTaskMeta | null> {
    const task = this.tasks.get(taskKey(projectId, taskId))
    if (!task || task.state !== 'running') return task ?? null
    return this.transition(task, 'failed', 'fail', reason)
  }

  get(projectId: string, taskId: string): SupervisedTaskMeta | null {
    const task = this.tasks.get(taskKey(projectId, taskId))
    return task ? structuredClone(task) : null
  }

  list(projectId?: string): SupervisedTaskMeta[] {
    return [...this.tasks.values()]
      .filter((task) => projectId === undefined || task.projectId === projectId)
      .sort((left, right) => left.createdAt - right.createdAt)
      .map((task) => structuredClone(task))
  }

  async cancel(projectId: string, taskId: string): Promise<SupervisedTaskMeta | null> {
    await this.start()
    const key = taskKey(projectId, taskId)
    const task = this.tasks.get(key)
    if (!task) return null
    if (isTerminalTaskState(task.state)) return task
    this.clearTimer(key)
    this.removeEventWaiter(key, task)
    this.pending.delete(key)
    this.approvedWakes.delete(key)
    // Publish the terminal fence before abort callbacks or process exits can race it.
    const cancelled = await this.transition(task, 'cancelled', 'cancel', 'cancel requested')
    this.abortControllers.get(key)?.abort()
    const externalCanceller = this.externalCancellers.get(task.handler)
    if (externalCanceller) {
      try {
        await this.boundCancellation(Promise.resolve().then(() => externalCanceller(task)))
      } catch (error) {
        this.onError(error)
      }
    }
    return cancelled
  }

  async acknowledgeBlock(projectId: string, taskId: string): Promise<SupervisedTaskMeta | null> {
    await this.start()
    if (this.stopping) throw new Error('Task supervisor is stopping')
    const task = this.tasks.get(taskKey(projectId, taskId))
    if (!task) return null
    if (task.state !== 'blocked') return task
    if (this.lingering.has(taskKey(projectId, taskId))) {
      throw new Error('Previous execution has not stopped; wait before resuming')
    }
    if (task.handler === 'shell_process' || task.processHandleId) {
      throw new Error('A lost process cannot be resumed; start a new background command')
    }
    // Explicit resume approves this scheduling attempt only. It cannot refresh a stale
    // permission snapshot, grant tool access, or survive a restart / later recurrence.
    this.approvedWakes.add(taskKey(projectId, taskId))
    const { retryAt: _retry, finishedAt: _finished, ...cleared } = withoutLastError(task)
    const next = await this.transition(
      { ...cleared, attempt: 0 },
      'queued',
      'unblock',
      'block acknowledged; recheck execution permissions',
    )
    this.arm(next)
    return next
  }

  /** An explicit human retry starts a new bounded attempt cycle, recorded in the audit. */
  async retry(projectId: string, taskId: string): Promise<SupervisedTaskMeta | null> {
    await this.start()
    if (this.stopping) throw new Error('Task supervisor is stopping')
    const task = this.tasks.get(taskKey(projectId, taskId))
    if (!task) return null
    if (task.state !== 'failed') return this.acknowledgeBlock(projectId, taskId)
    if (this.lingering.has(taskKey(projectId, taskId))) {
      throw new Error('Previous execution has not stopped; wait before retrying')
    }
    if (task.handler === 'shell_process' || task.processHandleId) {
      throw new Error('A lost process cannot be retried; start a new background command')
    }
    this.approvedWakes.add(taskKey(projectId, taskId))
    const { retryAt: _retry, finishedAt: _finished, ...cleared } = withoutLastError(task)
    const next = await this.transition(
      { ...cleared, attempt: 0 },
      'queued',
      'retry',
      'explicit retry; recheck execution permissions',
    )
    this.arm(next)
    return next
  }

  async waitForIdle(): Promise<void> {
    await Promise.resolve()
    while (this.active.size > 0) await Promise.allSettled([...this.active.values()])
  }

  async shutdown(): Promise<void> {
    this.stopping = true
    this.pending.clear()
    this.approvedWakes.clear()
    this.eventWaiters.clear()
    for (const source of this.eventSources.values()) source.dispose()
    this.eventSources.clear()
    this.listeners.clear()
    for (const [key] of this.timers) this.clearTimer(key)
    if (this.startPromise) await this.startPromise
    // A clean shutdown has the same honest recovery state as an interrupted run.
    for (const [key, controller] of this.abortControllers) {
      const task = this.tasks.get(key)
      if (task?.state === 'running') {
        await this.transition(
          task,
          task.restartPolicy === 'retry' ? 'queued' : 'blocked',
          'reconcile',
          task.restartPolicy === 'retry'
            ? 'Idempotent execution suspended for app restart'
            : 'Execution stopped during app shutdown; inspect before resuming',
        )
      }
      controller.abort()
    }
    for (const task of this.tasks.values()) {
      if (task.state === 'running' && task.processHandleId) {
        if (this.externalLifetimes.get(task.handler)?.survivesShutdown?.(task) === true) continue
        await this.cancel(task.projectId, task.taskId)
      }
    }
    await this.waitForIdle()
  }

  /** Running external tasks whose process outlived the last app session. */
  private async liveExternalHandles(
    tasks: readonly SupervisedTaskMeta[],
  ): Promise<ReadonlyMap<string, boolean>> {
    const live = new Map<string, boolean>()
    // Asked together: each may wait on another process to answer.
    await Promise.all(
      tasks.map(async (task) => {
        const isAlive = this.externalLifetimes.get(task.handler)?.isAlive
        const handle = task.processHandleId
        if (task.state !== 'running' || !handle || !isAlive) return
        try {
          if (await isAlive(task)) live.set(handle, true)
        } catch (error) {
          this.onError(error)
        }
      }),
    )
    return live
  }

  private async startInternal(): Promise<void> {
    await this.store.compactTerminalTasks(this.clock.now() - this.terminalRetentionMs)
    const loaded = await this.store.loadAll()
    for (const diagnostic of loaded.diagnostics) this.onDiagnostic(diagnostic)
    for (const task of loaded.tasks) this.tasks.set(taskKey(task.projectId, task.taskId), task)
    const reconciled = reconcileSupervisedTasks({
      tasks: loaded.tasks,
      now: this.clock.now(),
      processHandles: await this.liveExternalHandles(loaded.tasks),
    })
    for (const patch of reconciled.patches) {
      await this.store.saveTransition(patch.next, patch.audit)
      this.tasks.set(taskKey(patch.next.projectId, patch.taskId), patch.next)
      this.notify(patch.next)
    }
    for (const task of this.tasks.values()) {
      if (
        task.state === 'waiting' &&
        task.trigger.kind === 'cron' &&
        task.nextWakeAt === undefined
      ) {
        const armed = await this.transition(
          { ...task, nextWakeAt: nextCronOccurrence(task.trigger.expression, this.clock.now()) },
          'waiting',
          'suspend',
          'initialize persisted cron deadline',
        )
        this.arm(armed)
      } else this.arm(task)
    }
  }

  private arm(task: SupervisedTaskMeta): void {
    if (this.stopping || (task.state !== 'queued' && task.state !== 'waiting')) return
    const key = taskKey(task.projectId, task.taskId)
    this.clearTimer(key)
    this.removeEventWaiter(key, task)
    if (task.trigger.kind === 'cron' && !this.cronEnabled()) return
    if (task.retryAt !== undefined) {
      this.scheduleAt(key, task.retryAt, () => {
        this.enqueueReady(key)
      })
      return
    }
    if (task.state === 'queued') {
      queueMicrotask(() => {
        this.enqueueReady(key)
      })
      return
    }
    if (task.trigger.kind === 'event') {
      let waiters = this.eventWaiters.get(task.trigger.event)
      if (!waiters) {
        waiters = new Set()
        this.eventWaiters.set(task.trigger.event, waiters)
      }
      waiters.add(key)
      return
    }
    if (task.trigger.kind === 'cron') {
      if (!this.cronEnabled()) return
      const wakeAt =
        task.nextWakeAt ?? nextCronOccurrence(task.trigger.expression, this.clock.now())
      this.scheduleAt(key, wakeAt, () => {
        if (this.cronEnabled()) this.enqueueReady(key)
      })
      return
    }
    if (task.trigger.kind === 'wake_at' && task.trigger.wakeAt > this.clock.now()) {
      this.scheduleAt(key, task.trigger.wakeAt, () => {
        this.enqueueReady(key)
      })
      return
    }
    queueMicrotask(() => {
      this.enqueueReady(key)
    })
  }

  private enqueueReady(key: string): void {
    if (this.stopping) return
    this.pending.add(key)
    this.drainReady()
  }

  private drainReady(): void {
    while (
      !this.stopping &&
      new Set([...this.active.keys(), ...this.lingering]).size < this.maxConcurrent
    ) {
      const key = [...this.pending].find((candidate) => this.hasClassCapacity(candidate))
      if (!key) return
      this.pending.delete(key)
      this.launch(key)
    }
  }

  private hasClassCapacity(key: string): boolean {
    if (this.active.has(key) || this.lingering.has(key)) return false
    const task = this.tasks.get(key)
    if (!task) return true
    const limit = Object.hasOwn(this.concurrencyClassLimits, task.concurrencyClass)
      ? (this.concurrencyClassLimits[task.concurrencyClass] ?? this.maxConcurrent)
      : this.maxConcurrent
    let activeInClass = 0
    for (const activeKey of new Set([...this.active.keys(), ...this.lingering])) {
      if (this.tasks.get(activeKey)?.concurrencyClass === task.concurrencyClass) activeInClass++
    }
    return activeInClass < limit
  }

  private launch(key: string): void {
    void this.execute(key).catch(this.onError)
  }

  private execute(key: string): Promise<void> {
    const existing = this.active.get(key)
    if (existing) return existing
    const running = this.executeInternal(key).finally(() => {
      if (this.active.get(key) === running) this.active.delete(key)
      this.abortControllers.delete(key)
      this.drainReady()
    })
    this.active.set(key, running)
    return running
  }

  private async executeInternal(key: string): Promise<void> {
    const task = this.tasks.get(key)
    if (
      !task ||
      this.stopping ||
      isTerminalTaskState(task.state) ||
      task.state === 'blocked' ||
      task.state === 'running'
    ) {
      return
    }
    const handler = this.handlers.get(task.handler)
    if (!handler) {
      await this.transition(
        task,
        'blocked',
        'block',
        `No supervised task handler is registered for "${task.handler}"`,
      )
      return
    }
    if (task.trigger.kind === 'cron' && !this.cronEnabled()) return
    if (
      task.permissionSnapshot.expiresAt !== undefined &&
      task.permissionSnapshot.expiresAt <= this.clock.now()
    ) {
      await this.transition(
        task,
        'blocked',
        'block',
        'Permission snapshot expired; schedule new work with current permissions',
      )
      return
    }
    const approved = this.approvedWakes.delete(key)
    if (
      task.reapproveOnWake &&
      !approved &&
      !this.preparationHandlers.has(task.handler) &&
      !this.reapprovalHandlers.has(task.handler)
    ) {
      await this.transition(
        task,
        'blocked',
        'block',
        'This wake requires explicit resume before execution',
      )
      return
    }
    if (
      task.attempt >=
      Math.min(task.maxAttempts, task.resourceBudget?.maxAttempts ?? task.maxAttempts)
    ) {
      await this.transition(task, 'failed', 'fail', 'maximum attempts exhausted')
      return
    }
    const controller = new AbortController()
    const interrupted = (): boolean => controller.signal.aborted || this.stopping
    this.abortControllers.set(key, controller)
    const now = this.clock.now()
    const { retryAt: _retry, ...ready } = withoutLastError(task)
    const started = await this.transition(
      {
        ...ready,
        attempt: task.attempt + 1,
        startedAt: task.startedAt ?? now,
      },
      'running',
      task.state === 'waiting' ? 'wake' : 'start',
    )
    // Cancellation can win while the start record is being flushed to disk.
    if (this.tasks.get(key) !== started || interrupted()) return
    const duration = task.resourceBudget?.maxDurationMs
    const deadline =
      duration === undefined
        ? undefined
        : this.clock.setTimeout(
            () => {
              const current = this.tasks.get(key)
              if (current?.state !== 'running') return
              void this.transition(
                current,
                'failed',
                'fail',
                'Task execution exceeded its duration budget',
              )
                .then(() => {
                  controller.abort()
                })
                .catch(this.onError)
            },
            Math.min(duration, MAX_TIMER_DELAY_MS),
          )
    try {
      const executionTask = structuredClone(started)
      if (approved && !this.reapprovalHandlers.has(task.handler))
        executionTask.reapproveOnWake = false
      const result = await this.runCancellable(
        Promise.resolve().then(() => {
          controller.signal.throwIfAborted()
          return handler(executionTask, { signal: controller.signal })
        }),
        controller.signal,
        key,
      )
      const current = this.tasks.get(key)
      if (!current || current.state !== 'running' || interrupted()) return
      if (result.blockedReason) {
        await this.transition(current, 'blocked', 'block', result.blockedReason)
        return
      }
      if (result.reschedule) {
        if (result.reschedule.trigger.kind === 'cron') {
          validateCronExpression(result.reschedule.trigger.expression)
          if (!this.cronEnabled()) {
            await this.transition(
              current,
              'blocked',
              'block',
              'Recurring supervised tasks are disabled',
            )
            return
          }
        }
        const { nextWakeAt: _wake, ...rescheduled } = current
        const waiting = await this.transition(
          {
            ...rescheduled,
            trigger: result.reschedule.trigger,
            attempt: 0,
            ...(result.reschedule.trigger.kind === 'cron'
              ? {
                  nextWakeAt: nextCronOccurrence(
                    result.reschedule.trigger.expression,
                    this.clock.now(),
                  ),
                }
              : {}),
            ...(result.reschedule.handlerInput
              ? { handlerInput: result.reschedule.handlerInput }
              : {}),
            ...(result.resultRef ? { resultRef: result.resultRef } : {}),
          },
          'waiting',
          'suspend',
          result.reschedule.reason ?? 'waiting for next trigger',
        )
        this.arm(waiting)
        return
      }
      if (current.trigger.kind === 'cron') {
        const waiting = await this.transition(
          {
            ...current,
            attempt: 0,
            nextWakeAt: nextCronOccurrence(
              current.trigger.expression,
              Math.max(this.clock.now(), current.nextWakeAt ?? this.clock.now()),
            ),
            ...(result.resultRef ? { resultRef: result.resultRef } : {}),
          },
          'waiting',
          'suspend',
          'waiting for next cron occurrence',
        )
        this.arm(waiting)
        return
      }
      await this.transition(
        {
          ...current,
          ...(result.resultRef ? { resultRef: result.resultRef } : {}),
        },
        'completed',
        'complete',
      )
    } catch (error) {
      const current = this.tasks.get(key)
      if (!current || current.state !== 'running' || interrupted()) return
      const reason = errorMessage(error)
      const policy = current.retryPolicy
      const attempts = Math.min(
        current.maxAttempts,
        current.resourceBudget?.maxAttempts ?? current.maxAttempts,
      )
      if (policy && current.attempt < attempts) {
        const delay = Math.min(
          policy.maxDelayMs,
          policy.initialDelayMs * 2 ** Math.min(current.attempt - 1, 30),
        )
        const waiting = await this.transition(
          { ...current, retryAt: this.clock.now() + delay, lastError: reason },
          'waiting',
          'retry',
          reason,
        )
        this.arm(waiting)
      } else await this.transition(current, 'failed', 'fail', reason)
    } finally {
      if (deadline !== undefined) this.clock.clearTimeout(deadline)
    }
  }

  private async transition(
    task: SupervisedTaskMeta,
    toState: TaskState,
    action: SupervisedTaskAuditEvent['action'],
    reason?: string,
  ): Promise<SupervisedTaskMeta> {
    const now = this.clock.now()
    const key = taskKey(task.projectId, task.taskId)
    const previous = this.tasks.get(key)
    // An older asynchronous completion cannot overwrite a cancellation or newer wake.
    if (previous && previous.state !== task.state) return previous
    const terminal = isTerminalTaskState(toState)
    const next = supervisedTaskMetaSchema.parse({
      ...task,
      state: toState,
      updatedAt: now,
      ...(terminal ? { finishedAt: now } : {}),
      ...(reason && (toState === 'failed' || toState === 'blocked') ? { lastError: reason } : {}),
    })
    this.tasks.set(key, next)
    try {
      await this.store.saveTransition(next, auditEvent(task, action, toState, now, reason))
      if (this.tasks.get(key) === next) this.notify(next)
    } catch (error) {
      if (this.tasks.get(key) === next) {
        if (previous) this.tasks.set(key, previous)
        else this.tasks.delete(key)
      }
      throw error
    }
    return next
  }

  private notify(task: SupervisedTaskMeta): void {
    for (const listener of this.listeners) {
      try {
        listener(structuredClone(task))
      } catch (error) {
        this.onError(error)
      }
    }
  }

  private clearTimer(key: string): void {
    const timer = this.timers.get(key)
    if (timer === undefined) return
    this.clock.clearTimeout(timer)
    this.timers.delete(key)
  }

  private scheduleAt(key: string, wakeAt: number, callback: () => void): void {
    const remaining = Math.max(0, wakeAt - this.clock.now())
    const handle = this.clock.setTimeout(
      () => {
        this.timers.delete(key)
        if (this.stopping) return
        if (this.clock.now() < wakeAt) {
          this.scheduleAt(key, wakeAt, callback)
          return
        }
        callback()
      },
      Math.min(remaining, CLOCK_RECHECK_MS),
    )
    this.timers.set(key, handle)
  }

  private runCancellable<T>(work: Promise<T>, signal: AbortSignal, key?: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let grace: ReturnType<typeof setTimeout> | number | undefined
      const abort = (): void => {
        grace = this.clock.setTimeout(() => {
          if (key) this.lingering.add(key)
          reject(new Error('Task did not stop within cancellation grace'))
        }, this.cancellationGraceMs)
      }
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) abort()
      const cleanup = (): void => {
        signal.removeEventListener('abort', abort)
        if (grace !== undefined) this.clock.clearTimeout(grace)
        if (key && this.lingering.delete(key)) this.drainReady()
      }
      work.then(resolve, reject).finally(cleanup).catch(this.onError)
    })
  }

  private async boundCancellation(work: Promise<void>): Promise<void> {
    const controller = new AbortController()
    controller.abort()
    await this.runCancellable(work, controller.signal)
  }

  private removeEventWaiter(key: string, task: SupervisedTaskMeta): void {
    if (task.trigger.kind !== 'event') return
    const waiters = this.eventWaiters.get(task.trigger.event)
    waiters?.delete(key)
    if (waiters?.size === 0) this.eventWaiters.delete(task.trigger.event)
  }

  private releaseEventSource(
    sourceKey: string,
    registration: { references: number; dispose: () => void },
  ): void {
    if (this.eventSources.get(sourceKey) !== registration) return
    registration.references--
    if (registration.references > 0) return
    this.eventSources.delete(sourceKey)
    registration.dispose()
  }
}

let singleton: TaskSupervisor | null = null

function processSupervisor(store?: SupervisedTaskStore): TaskSupervisor {
  return new TaskSupervisor({
    ...(store !== undefined ? { store } : {}),
    cronEnabled: (): boolean => getDefaultPluginRegistry().isEnabled(AUTOMATIONS_PLUGIN_ID),
    concurrencyClassLimits: { native_readonly_worker: 2 },
  })
}

export function getTaskSupervisor(): TaskSupervisor {
  singleton ??= processSupervisor()
  return singleton
}

/**
 * Make this process's supervisor the turn host's
 * (`docs/plans/desktop-shell-client.md`, step 2): the tasks its turns start
 * are recorded in the host's own part of each project store, which the app
 * never loads, and the app reads and cancels them over the host's line.
 */
export function useTurnHostTaskStore(): TaskSupervisor {
  if (singleton)
    throw new Error('The task supervisor was made before the turn host chose its store')
  singleton = processSupervisor(new FileSupervisedTaskStore(process.env, TURN_HOST_TASK_STORE))
  return singleton
}
