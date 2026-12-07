import type { SupervisedTaskMeta } from '@shared/supervisor/task-schema.ts'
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
    this.background = {
      registerExternalCanceller: supervisor.registerExternalCanceller.bind(supervisor),
      adoptRunning: adopt,
      completeExternal: supervisor.completeExternal.bind(supervisor),
      failExternal: supervisor.failExternal.bind(supervisor),
      cancel: supervisor.cancel.bind(supervisor),
      get: supervisor.get.bind(supervisor),
      list: supervisor.list.bind(supervisor),
    }
  }

  /** Load the host's tasks, failing those whose commands did not outlive the last host. */
  start(): Promise<void> {
    return this.supervisor.start()
  }

  /** Every task the host holds, for a client that attaches. */
  async snapshot(): Promise<SupervisedTaskMeta[]> {
    await this.supervisor.start()
    return this.supervisor.list()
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

  /** Fail every running task, as the host gives up on their commands. */
  async failRunning(reason: string): Promise<void> {
    const running = this.supervisor.list().filter((task) => task.state === 'running')
    await Promise.allSettled(
      running.map((task) => this.supervisor.failExternal(task.projectId, task.taskId, reason)),
    )
  }
}
