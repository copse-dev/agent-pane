import { isTerminalTaskState, type SupervisedTaskMeta } from '@shared/supervisor/task-schema.ts'
import { watchBackgroundProcessExit } from '../exec/background-process.ts'
import type { BackgroundProcessSupervisor } from '../exec/supervised-background-process.ts'
import type { ThreadExecutionOwner } from '../thread-execution-context.ts'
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

  /** Watch a command's process exit, before it is stopped (`watchBackgroundProcessExit`). */
  private readonly watchExit: (
    handle: string,
    owner: ThreadExecutionOwner,
  ) => Promise<boolean> | null

  constructor(
    supervisor: HostTaskSupervisor,
    refuseAdopt: (input: EnqueueSupervisedTaskInput) => string | null = () => null,
    watchExit: (
      handle: string,
      owner: ThreadExecutionOwner,
    ) => Promise<boolean> | null = watchBackgroundProcessExit,
  ) {
    this.supervisor = supervisor
    this.refuseAdopt = refuseAdopt
    this.watchExit = watchExit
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
   * The tasks a client that attaches is sent: those that have not finished,
   * and those that failed, which stay in its Background tasks control until
   * the store compacts them, as the app's own do (a command can fail while no
   * app is attached, and an app whose line dropped has let go of its copy). A
   * completed or cancelled one reached any app attached at the time as `task`.
   *
   * Synchronous, after {@link start}: the caller sends it in the same step, so
   * no change can reach the client between the read and the send.
   */
  snapshot(): SupervisedTaskMeta[] {
    return this.supervisor
      .list()
      .filter((task) => !isTerminalTaskState(task.state) || task.state === 'failed')
  }

  /** Hear each change to a task, to send to the attached clients. */
  subscribe(listener: (task: SupervisedTaskMeta) => void): () => void {
    return this.supervisor.subscribe(listener)
  }

  /** A client's cancel or retry of one of the host's tasks. */
  async op(op: HostTaskOp, projectId: string, taskId: string): Promise<SupervisedTaskMeta | null> {
    await this.supervisor.start()
    const before = this.supervisor.get(projectId, taskId)
    if (before === null) return null
    if (op === 'retry') return this.supervisor.retry(projectId, taskId)
    // The stop signals the command and forgets it at once, and the supervisor
    // records the cancel before stopping it and only logs a stop that throws.
    // A client deletes or archives the thread's checkout on this answer, so it
    // comes once the command has exited, as the app's own stop waits, and is
    // no task when it still runs after the kill grace.
    const handle = before.processHandleId
    const exited = handle === undefined ? null : this.watchExit(handle, before)
    const after = await this.supervisor.cancel(projectId, taskId)
    if (exited !== null && !(await exited)) return null
    return after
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
