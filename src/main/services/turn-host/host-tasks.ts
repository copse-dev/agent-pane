import { isTerminalTaskState, type SupervisedTaskMeta } from '@shared/supervisor/task-schema.ts'
import type { BackgroundProcessSupervisor } from '../exec/supervised-background-process.ts'
import type { EnqueueSupervisedTaskInput, TaskSupervisor } from '../supervisor/task-supervisor.ts'

/** What of the host's task supervisor its turns and clients use. */
export type HostTaskSupervisor = BackgroundProcessSupervisor &
  Pick<TaskSupervisor, 'start' | 'subscribe' | 'retry'>

/** What a client asks of one of the host's tasks over the line. */
export type HostTaskOp = 'cancel' | 'retry'

/**
 * The turn host's background tasks (`docs/plans/desktop-shell-client.md`,
 * step 2). A host turn's background command, and its native workers, are
 * recorded by the host's own task supervisor, in the host's part of each
 * project store (`TURN_HOST_TASK_STORE`). The command's handle, its record
 * and its completion wake are all here, so nothing about them waits for an
 * app: a command that ends while no app is attached settles its task and
 * wakes its thread at once.
 *
 * Clients read the tasks over the line (`tasks` on attach, then `task` for
 * each change) and cancel or retry one through it (`task-op`).
 */
export class HostTasks {
  private readonly supervisor: HostTaskSupervisor
  /** Why a command may not be adopted now, or null when it may. */
  private readonly refuseAdopt: (input: EnqueueSupervisedTaskInput) => string | null
  /** What the host's turns install as their background-process supervisor. */
  readonly background: BackgroundProcessSupervisor
  /** Tasks the host failed itself, whose commands it then stopped. */
  private readonly abandoned = new Set<string>()

  constructor(
    supervisor: HostTaskSupervisor,
    refuseAdopt: (input: EnqueueSupervisedTaskInput) => string | null = () => null,
  ) {
    this.supervisor = supervisor
    this.refuseAdopt = refuseAdopt
    const adopt: BackgroundProcessSupervisor['adoptRunning'] = async (input, handle) => {
      const refused = this.refuseAdopt(input)
      if (refused !== null) throw new Error(refused)
      await this.supervisor.start()
      return this.supervisor.adoptRunning(input, handle)
    }
    // A command whose task the host failed itself ends with no outcome to
    // record and no thread to wake.
    const complete: BackgroundProcessSupervisor['completeExternal'] = (projectId, taskId, ref) =>
      this.abandoned.has(key(projectId, taskId))
        ? Promise.resolve(null)
        : this.supervisor.completeExternal(projectId, taskId, ref)
    const fail: BackgroundProcessSupervisor['failExternal'] = (projectId, taskId, reason) =>
      this.abandoned.has(key(projectId, taskId))
        ? Promise.resolve(null)
        : this.supervisor.failExternal(projectId, taskId, reason)
    this.background = {
      registerExternalCanceller: supervisor.registerExternalCanceller.bind(supervisor),
      adoptRunning: adopt,
      completeExternal: complete,
      failExternal: fail,
      cancel: supervisor.cancel.bind(supervisor),
      get: supervisor.get.bind(supervisor),
      list: supervisor.list.bind(supervisor),
    }
  }

  /** Load the host's tasks, failing those whose commands did not outlive the last host. */
  start(): Promise<void> {
    return this.supervisor.start()
  }

  /**
   * The tasks the host holds that have not finished, for a client that
   * attaches; a finished one reached any app attached at the time as `task`.
   */
  async snapshot(): Promise<SupervisedTaskMeta[]> {
    await this.supervisor.start()
    return this.supervisor.list().filter((task) => !isTerminalTaskState(task.state))
  }

  /** Hear each change to a task, to send to the attached clients. */
  subscribe(listener: (task: SupervisedTaskMeta) => void): () => void {
    return this.supervisor.subscribe(listener)
  }

  /** A client's cancel or retry of one of the host's tasks. */
  async op(op: HostTaskOp, projectId: string, taskId: string): Promise<SupervisedTaskMeta | null> {
    await this.supervisor.start()
    if (this.supervisor.get(projectId, taskId) === null) return null
    return op === 'cancel'
      ? this.supervisor.cancel(projectId, taskId)
      : this.supervisor.retry(projectId, taskId)
  }

  /** Whether a task of the host's is still running. */
  get running(): boolean {
    return this.supervisor.list().some((task) => task.state === 'running')
  }

  /** Cancel every running task, as a quit that keeps no turns stops their commands. */
  async cancelRunning(): Promise<void> {
    const running = this.supervisor.list().filter((task) => task.state === 'running')
    await Promise.allSettled(
      running.map((task) => this.supervisor.cancel(task.projectId, task.taskId)),
    )
  }

  /**
   * Fail every running task, as the host gives up on their commands. Marked
   * before anything awaits, so a command stopped after this wakes nobody.
   */
  async failRunning(reason: string): Promise<void> {
    const running = this.supervisor.list().filter((task) => task.state === 'running')
    for (const task of running) this.abandoned.add(key(task.projectId, task.taskId))
    await Promise.allSettled(
      running.map((task) => this.supervisor.failExternal(task.projectId, task.taskId, reason)),
    )
  }
}

function key(projectId: string, taskId: string): string {
  return `${projectId}\0${taskId}`
}
