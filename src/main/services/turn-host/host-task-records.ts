import type { SupervisedTaskMeta } from '@shared/supervisor/task-schema.ts'
import type { TaskSupervisor } from '../supervisor/task-supervisor.ts'
import type { HostTaskCall, HostTaskCallResult } from './host-task-supervisor.ts'

type TaskRef = Pick<SupervisedTaskMeta, 'projectId' | 'taskId'>

/** What of the app's task supervisor a host's calls use. */
type AppTaskSupervisor = Pick<
  TaskSupervisor,
  'start' | 'adoptRunning' | 'completeExternal' | 'failExternal' | 'cancel'
>

/** Ask the turn host about one of its commands: null when no host is on the line. */
export type HostProcessCheck = (
  op: 'alive' | 'stop',
  task: SupervisedTaskMeta,
) => Promise<boolean | null>

/**
 * The app's side of a turn host's background commands
 * (`docs/plans/local-turn-worker.md`, H6): the task records are the app's,
 * the commands the host's. It answers the host's task calls, and tells the
 * app's startup reconciliation which running tasks a live host still holds.
 *
 * Which tasks are a host's is kept in memory only. A relaunched app learns
 * it again from the host: its reconciliation asks the host about each running
 * task, and a task the host says it holds is one again.
 */
export class HostTaskRecords {
  private readonly ids = new Set<string>()
  private readonly supervisor: AppTaskSupervisor
  private readonly check: HostProcessCheck

  constructor(supervisor: AppTaskSupervisor, check: HostProcessCheck) {
    this.supervisor = supervisor
    this.check = check
  }

  /** Whether a host runs the command behind this task. */
  has(task: TaskRef): boolean {
    return this.ids.has(key(task))
  }

  /** A host turn's call on the app's task supervisor, for a command the host runs. */
  async call(call: HostTaskCall): Promise<HostTaskCallResult> {
    try {
      // After the startup reconciliation: a call a host kept for this app
      // settles a task the reconciliation left running for it.
      await this.supervisor.start()
      if (call.op === 'adopt') {
        const task = await this.supervisor.adoptRunning(call.input, call.processHandle)
        this.ids.add(key(task))
        return { task }
      }
      // Only tasks a host adopted: a host does not settle the app's own.
      if (!this.has(call)) return { error: 'The task is not one a turn host runs.' }
      switch (call.op) {
        case 'complete':
          return {
            task: await this.supervisor.completeExternal(
              call.projectId,
              call.taskId,
              call.resultRef,
            ),
          }
        case 'fail':
          return {
            task: await this.supervisor.failExternal(call.projectId, call.taskId, call.reason),
          }
        case 'cancel':
          return { task: await this.supervisor.cancel(call.projectId, call.taskId) }
      }
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) }
    }
  }

  /**
   * For the startup reconciliation: whether a host still holds the command
   * behind a running task, a command still running or one whose outcome it
   * has kept for this app. Such a task stays running, and is the host's again.
   */
  async isAlive(task: SupervisedTaskMeta): Promise<boolean> {
    if (task.processHandleId === undefined) return false
    if ((await this.check('alive', task)) !== true) return false
    this.ids.add(key(task))
    return true
  }

  /** Stop a host's command for its cancelled task; false when it is not a host's. */
  async stop(task: SupervisedTaskMeta): Promise<boolean> {
    if (!this.has(task) || task.processHandleId === undefined) return false
    return (await this.check('stop', task)) === true
  }
}

function key(task: TaskRef): string {
  return `${task.projectId}\0${task.taskId}`
}
