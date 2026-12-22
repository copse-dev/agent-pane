import { AsyncLocalStorage } from 'node:async_hooks'
import { aggregateFailure } from '@copse/std/errors.ts'
import { hasIsolatedDesktop, stopIsolatedDesktop } from '../isolated-desktop/desktop-service.ts'
import { hostTaskMirror } from '../supervisor/host-task-mirror.ts'
import { discardCodeCellContainer } from '../code-mode/code-mode-service.ts'
import { isProjectSandboxEnabled } from '../../project-sandbox/index.ts'
import { resolveSshExecutionTargetForCwd } from '../ssh-workspace/execution-target.ts'
import { getSetting } from '../storage/settings.ts'
import type { ThreadExecutionOwner } from '../thread-execution-context.ts'
import type {
  SupervisedExternalTaskLifetime,
  TaskSupervisor,
} from '../supervisor/task-supervisor.ts'
import type { SupervisedTaskMeta } from '@shared/supervisor/task-schema.ts'
import {
  startBackgroundProcess,
  adoptBackgroundProcess,
  hasBackgroundProcessesForThread,
  peekBackgroundProcessLogs,
  stopBackgroundProcess,
  stopBackgroundProcessesForThread,
  type BackgroundProcessCompletion,
  type BackgroundProcessInfo,
  type StartBackgroundProcessOptions,
  type AdoptBackgroundProcessOptions,
} from './background-process.ts'

export const BACKGROUND_PROCESS_HANDLER = 'shell_process'

/**
 * What a background command needs of the task supervisor: the app's own, or
 * in the turn host the host's (\`host-tasks.ts\`).
 */
export type BackgroundProcessSupervisor = Pick<
  TaskSupervisor,
  | 'registerExternalCanceller'
  | 'adoptRunning'
  | 'completeExternal'
  | 'failExternal'
  | 'cancel'
  | 'get'
  | 'list'
>

/**
 * Stops a task's process that is not this process's own: one a turn host
 * runs, whose task record is the app's. Resolves whether it was stopped.
 */
type ForeignProcessStopper = (task: SupervisedTaskMeta) => Promise<boolean>
let foreignStopper: ForeignProcessStopper | null = null

export function setForeignBackgroundProcessStopper(next: ForeignProcessStopper | null): void {
  foreignStopper = next
}

/** Reads a background command's output where it runs: a turn host's (H6). */
type ForeignProcessLogsReader = (
  processId: string,
  owner: ThreadExecutionOwner,
) => Promise<{ logs: string; running: boolean } | null>
let foreignLogsReader: ForeignProcessLogsReader | null = null

export function setForeignBackgroundProcessLogsReader(next: ForeignProcessLogsReader | null): void {
  foreignLogsReader = next
}

/** A background command's retained output, here or in the turn host that runs it. */
export async function peekAnyBackgroundProcessLogs(
  processId: string,
  owner: ThreadExecutionOwner,
): Promise<{ logs: string; running: boolean } | null> {
  return (
    peekBackgroundProcessLogs(processId, owner) ??
    (await foreignLogsReader?.(processId, owner)) ??
    null
  )
}

let supervisor: BackgroundProcessSupervisor | null = null
let lifetime: SupervisedExternalTaskLifetime = {}
let disposeCanceller: (() => void) | null = null
let installationReferences = 0
const scopedSupervisor = new AsyncLocalStorage<BackgroundProcessSupervisor>()
const taskIdsByProcess = new Map<
  string,
  { taskId: string; owner: ThreadExecutionOwner; completionWakeArmed: boolean }
>()

/** Work that can still resume its agent, including a completion currently being delivered. */
export function hasBackgroundCompletionWake(owner: ThreadExecutionOwner): boolean {
  return [...taskIdsByProcess.values()].some(
    (entry) =>
      entry.completionWakeArmed &&
      entry.owner.projectId === owner.projectId &&
      entry.owner.threadId === owner.threadId,
  )
}

function activeSupervisor(): BackgroundProcessSupervisor | null {
  return scopedSupervisor.getStore() ?? supervisor
}

/** Whether an existing command can receive a durable, cancellable background handle. */
export function hasBackgroundProcessSupervisor(): boolean {
  return activeSupervisor() !== null
}

export function runWithBackgroundProcessSupervisor<T>(
  next: BackgroundProcessSupervisor,
  fn: () => T,
): T {
  return scopedSupervisor.run(next, fn)
}

function processKey(owner: ThreadExecutionOwner, processId: string): string {
  return `${owner.projectId}:${owner.threadId}:${processId}`
}

/**
 * Install the process-wide supervisor. \`taskLifetime\` says which running
 * commands outlive this process (a turn host's), for its shutdown and restart.
 */
export function installBackgroundProcessSupervisor(
  next: BackgroundProcessSupervisor,
  taskLifetime: SupervisedExternalTaskLifetime = {},
): () => void {
  if (supervisor && supervisor !== next) {
    throw new Error('A different background process supervisor is already installed')
  }
  if (!supervisor) {
    supervisor = next
    lifetime = taskLifetime
    disposeCanceller = next.registerExternalCanceller(
      BACKGROUND_PROCESS_HANDLER,
      async (task) => {
        if (!task.processHandleId) return
        const owner = { projectId: task.projectId, threadId: task.threadId }
        // Not this process's: a turn host runs it.
        if (!stopBackgroundProcess(task.processHandleId, owner)) await foreignStopper?.(task)
        taskIdsByProcess.delete(processKey(owner, task.processHandleId))
      },
      taskLifetime,
    )
  }
  installationReferences += 1
  let released = false
  return () => {
    if (released) return
    released = true
    installationReferences -= 1
    if (installationReferences > 0) return
    disposeCanceller?.()
    disposeCanceller = null
    supervisor = null
    lifetime = {}
    taskIdsByProcess.clear()
  }
}

export interface StartSupervisedBackgroundProcessOptions extends Omit<
  StartBackgroundProcessOptions,
  'owner' | 'onCompletion'
> {
  owner: ThreadExecutionOwner
  /** The caller has captured an agent completion wake, rather than only a status reporter. */
  completionWakeArmed?: boolean
  onCompletion?: (completion: BackgroundProcessCompletion) => void | Promise<void>
}

export interface AdoptSupervisedBackgroundProcessOptions extends AdoptBackgroundProcessOptions {
  completionWakeArmed?: boolean
}

export async function startSupervisedBackgroundProcess(
  opts: StartSupervisedBackgroundProcessOptions,
): Promise<BackgroundProcessInfo> {
  return superviseBackgroundProcess(opts, (onCompletion) =>
    startBackgroundProcess({ ...opts, onCompletion }),
  )
}

export async function adoptSupervisedBackgroundProcess(
  opts: AdoptSupervisedBackgroundProcessOptions,
  shouldCancelAdoption?: () => boolean,
): Promise<BackgroundProcessInfo> {
  return superviseBackgroundProcess(
    opts,
    (onCompletion) => Promise.resolve(adoptBackgroundProcess({ ...opts, onCompletion })),
    shouldCancelAdoption,
  )
}

async function superviseBackgroundProcess(
  opts: Pick<
    StartSupervisedBackgroundProcessOptions,
    'owner' | 'timeoutMs' | 'onCompletion' | 'completionWakeArmed'
  >,
  start: (
    onCompletion: NonNullable<StartBackgroundProcessOptions['onCompletion']>,
  ) => Promise<BackgroundProcessInfo>,
  shouldCancelAdoption?: () => boolean,
): Promise<BackgroundProcessInfo> {
  const installedSupervisor = activeSupervisor()
  if (!installedSupervisor) throw new Error('Background process supervisor is unavailable')

  let completion: BackgroundProcessCompletion | null = null
  let supervisedTaskId: string | null = null
  let settled = false
  let acceptingCompletion = false
  const settle = async (): Promise<void> => {
    if (settled || !completion || !supervisedTaskId || !acceptingCompletion) return
    settled = true
    try {
      const succeeded = completion.info.exitCode === 0 && !completion.info.timedOut
      const task = succeeded
        ? await installedSupervisor.completeExternal(opts.owner.projectId, supervisedTaskId, {
            kind: 'handler',
            ref: completion.info.id,
          })
        : await installedSupervisor.failExternal(
            opts.owner.projectId,
            supervisedTaskId,
            completion.info.timedOut
              ? 'background process timed out'
              : `background process exited with code ${String(completion.info.exitCode)}`,
          )
      if (task?.state !== (succeeded ? 'completed' : 'failed')) return
      await opts.onCompletion?.(completion)
    } finally {
      taskIdsByProcess.delete(processKey(opts.owner, completion.info.id))
    }
  }

  const info = await start(async (completed): Promise<void> => {
    completion = completed
    await settle()
  })

  try {
    const executionTarget = resolveSshExecutionTargetForCwd(info.cwd)
    const task = await installedSupervisor.adoptRunning(
      {
        projectId: opts.owner.projectId,
        threadId: opts.owner.threadId,
        handler: BACKGROUND_PROCESS_HANDLER,
        provenance: 'agent',
        trigger: { kind: 'immediate' },
        permissionSnapshot: {
          capturedAt: Date.now(),
          autoRunSandboxCommands: getSetting<boolean>('autoRunSandboxCommands', true),
          projectSandboxEnabled: !info.unsandboxed && isProjectSandboxEnabled(),
          executionRoot: info.cwd,
          workspaceTargetKind: executionTarget?.kind ?? 'local',
          ...(executionTarget?.kind === 'ssh' ? { workspaceTargetId: executionTarget.hostId } : {}),
        },
        reapproveOnWake: true,
        concurrencyClass: BACKGROUND_PROCESS_HANDLER,
        ...(opts.timeoutMs !== undefined
          ? { resourceBudget: { maxDurationMs: opts.timeoutMs } }
          : {}),
        maxAttempts: 1,
      },
      info.id,
    )
    supervisedTaskId = task.taskId
    taskIdsByProcess.set(processKey(opts.owner, info.id), {
      taskId: task.taskId,
      owner: opts.owner,
      completionWakeArmed: opts.completionWakeArmed === true,
    })
    // Stop may have killed the process while this record was being written.
    // Fence cancellation before releasing a buffered completion to the task.
    if (
      shouldCancelAdoption?.() ||
      installedSupervisor.get(opts.owner.projectId, task.taskId)?.state !== 'running' ||
      peekBackgroundProcessLogs(info.id, opts.owner) === null
    ) {
      await installedSupervisor.cancel(opts.owner.projectId, task.taskId)
      stopBackgroundProcess(info.id, opts.owner)
      taskIdsByProcess.delete(processKey(opts.owner, info.id))
      return info
    }
    acceptingCompletion = true
    void settle().catch((error: unknown) => {
      console.warn('[supervised-background-process] completion failed:', error)
    })
    return info
  } catch (error) {
    stopBackgroundProcess(info.id, opts.owner)
    taskIdsByProcess.delete(processKey(opts.owner, info.id))
    throw error
  }
}

export async function stopSupervisedBackgroundProcess(
  processId: string,
  owner: ThreadExecutionOwner,
): Promise<boolean> {
  const key = processKey(owner, processId)
  const taskId = taskIdsByProcess.get(key)?.taskId
  const installedSupervisor = activeSupervisor()
  if (taskId && installedSupervisor) {
    const task = await installedSupervisor.cancel(owner.projectId, taskId)
    if (task?.state === 'cancelled') taskIdsByProcess.delete(key)
    // Scoped/headless supervisors do not install the desktop singleton's
    // external canceller. Keep process termination as a fail-safe so their
    // metadata cannot say "cancelled" while the child continues running.
    stopBackgroundProcess(processId, owner)
    return true
  }
  return stopBackgroundProcess(processId, owner)
}

export async function cancelAllSupervisedBackgroundProcesses(): Promise<void> {
  const installedSupervisor = activeSupervisor()
  if (!installedSupervisor) return
  const tasks = installedSupervisor.list().filter(
    (task) =>
      task.handler === BACKGROUND_PROCESS_HANDLER &&
      task.state === 'running' &&
      task.processHandleId !== undefined &&
      // A turn host's command carries on through a quit that keeps its turns.
      lifetime.survivesShutdown?.(task) !== true,
  )
  await Promise.all(tasks.map((task) => installedSupervisor.cancel(task.projectId, task.taskId)))
}

/**
 * Whether the thread still has background work that
 * {@link stopSupervisedBackgroundProcessesForThread} would stop: its background
 * processes or its isolated desktop, which outlives the turn that started it.
 */
export function hasSupervisedBackgroundWorkForThread(owner: ThreadExecutionOwner): boolean {
  return hasThreadBackgroundProcesses(owner) || hasIsolatedDesktop(owner)
}

export async function stopSupervisedBackgroundProcessesForThread(
  owner: ThreadExecutionOwner,
): Promise<string[]> {
  // A VM or container deletion failure must not prevent cancellation of the
  // thread's other processes.
  const results = await Promise.allSettled([
    stopIsolatedDesktop(owner),
    stopThreadBackgroundProcesses(owner),
    discardCodeCellContainer(owner),
  ])
  const failures: unknown[] = []
  for (const result of results) {
    if (result.status === 'rejected') failures.push(result.reason)
  }
  if (failures.length) throw aggregateFailure(failures, 'Failed to stop all thread processes')
  const background = results[1]
  return background.status === 'fulfilled' ? background.value : []
}

/**
 * Whether a thread has a background command running: one of this app's, or
 * one the turn host runs for a host turn (desktop-shell-client.md, step 2),
 * including one it ran when its line dropped and no host has answered for
 * since. Its checkout is in use while either runs.
 */
export function hasThreadBackgroundProcesses(owner: ThreadExecutionOwner): boolean {
  return (
    hasBackgroundProcessesForThread(owner) ||
    (hostTaskMirror()?.hasRunning(owner, BACKGROUND_PROCESS_HANDLER) ?? false)
  )
}

async function stopThreadBackgroundProcesses(owner: ThreadExecutionOwner): Promise<string[]> {
  const installedSupervisor = activeSupervisor()
  const tasks =
    installedSupervisor
      ?.list(owner.projectId)
      .filter(
        (task) =>
          task.threadId === owner.threadId &&
          task.handler === BACKGROUND_PROCESS_HANDLER &&
          task.state === 'running' &&
          task.processHandleId !== undefined,
      ) ?? []
  const processIds = tasks.flatMap((task) =>
    task.processHandleId === undefined ? [] : [task.processHandleId],
  )
  if (installedSupervisor) {
    await Promise.all(tasks.map((task) => installedSupervisor.cancel(task.projectId, task.taskId)))
    for (const id of processIds) taskIdsByProcess.delete(processKey(owner, id))
  }
  const remaining = await stopBackgroundProcessesForThread(owner)
  // A host turn's commands are the turn host's (desktop-shell-client.md, step 2).
  const hosted = (await hostTaskMirror()?.cancelThread(owner, BACKGROUND_PROCESS_HANDLER)) ?? []
  return [...new Set([...processIds, ...remaining, ...hosted])]
}
