import { isTerminalTaskState, type SupervisedTaskMeta } from '@shared/supervisor/task-schema.ts'

/** Cancel or retry a task the turn host holds; null when it could not be asked or has none. */
export type HostTaskOpSender = (
  op: 'cancel' | 'retry',
  projectId: string,
  taskId: string,
) => Promise<SupervisedTaskMeta | null>

const key = (projectId: string, taskId: string): string => `${projectId}\0${taskId}`

/**
 * The app's copy of the turn host's background tasks
 * (`docs/plans/desktop-shell-client.md`, step 2). The host records the tasks
 * its turns start; the app's Background tasks control shows them beside its
 * own from this copy, which the host's line keeps current (`tasks` on
 * attach, `task` for each change), and cancels one through the line.
 *
 * A line that drops clears the copy, since nothing on it can be cancelled
 * now, and the next attach sends the tasks again. The commands that were
 * running when it dropped are kept aside until then: the host may still run
 * them, so a thread of theirs counts as busy and cannot be stopped from here
 * until a line is back.
 */
export class HostTaskMirror {
  private readonly tasks = new Map<string, SupervisedTaskMeta>()
  /** Tasks that were running when the line dropped, until the next attach. */
  private readonly unreachable = new Map<string, SupervisedTaskMeta>()
  private readonly changed: (projectId: string) => void
  private sendOp: HostTaskOpSender = () => Promise.resolve(null)

  constructor(changed: (projectId: string) => void) {
    this.changed = changed
  }

  /** Where a cancel or retry goes: the host's line. */
  bind(sendOp: HostTaskOpSender): void {
    this.sendOp = sendOp
  }

  /** Every task the host holds, as it attached. */
  replace(tasks: readonly SupervisedTaskMeta[]): void {
    const projects = new Set([...this.tasks.values()].map((task) => task.projectId))
    this.tasks.clear()
    // A host that attaches answers for every task: one that outlived the line
    // is in this snapshot, and a new host has failed the ones it did not keep.
    this.unreachable.clear()
    for (const task of tasks) {
      this.tasks.set(key(task.projectId, task.taskId), structuredClone(task))
      projects.add(task.projectId)
    }
    for (const projectId of projects) this.changed(projectId)
  }

  /**
   * The line dropped: the copy goes, as nothing can be cancelled through it,
   * and the running tasks are kept aside until the next attach.
   */
  lost(): void {
    const projects = new Set<string>()
    for (const [id, task] of this.tasks) {
      projects.add(task.projectId)
      if (task.state === 'running') this.unreachable.set(id, task)
    }
    this.tasks.clear()
    for (const projectId of projects) this.changed(projectId)
  }

  /**
   * Whether a thread has a command running in the host, or had one when the
   * line dropped and no host has answered for it since.
   */
  hasRunning(owner: { projectId: string; threadId: string }, handler: string): boolean {
    return [...this.tasks.values(), ...this.unreachable.values()].some(
      (task) => runsFor(task, owner, handler) && task.state === 'running',
    )
  }

  /** One task the host changed. */
  update(task: SupervisedTaskMeta): void {
    this.tasks.set(key(task.projectId, task.taskId), structuredClone(task))
    this.changed(task.projectId)
  }

  list(projectId: string): SupervisedTaskMeta[] {
    return [...this.tasks.values()]
      .filter((task) => task.projectId === projectId)
      .sort((left, right) => left.createdAt - right.createdAt)
      .map((task) => structuredClone(task))
  }

  get(projectId: string, taskId: string): SupervisedTaskMeta | null {
    const task = this.tasks.get(key(projectId, taskId))
    return task ? structuredClone(task) : null
  }

  /**
   * Cancel a thread's running background commands in the host, as deleting
   * or archiving the thread stops its own: resolves once the host answered
   * each, with the handles of the commands it was asked to stop.
   *
   * Rejects when a command could not be stopped: the line is down, the host
   * did not answer, or the task is still running. Deleting or archiving the
   * thread then fails and can be retried, rather than retiring its checkout
   * under a live command.
   */
  async cancelThread(
    owner: { projectId: string; threadId: string },
    handler: string,
  ): Promise<string[]> {
    if ([...this.unreachable.values()].some((task) => runsFor(task, owner, handler))) {
      throw new Error(HOST_UNREACHABLE)
    }
    const running = this.list(owner.projectId).filter(
      (task) => runsFor(task, owner, handler) && task.state === 'running',
    )
    const answers = await Promise.all(
      running.map((task) => this.op('cancel', task.projectId, task.taskId)),
    )
    if (answers.some((task) => task === null || !isTerminalTaskState(task.state))) {
      throw new Error(HOST_UNREACHABLE)
    }
    return running.flatMap((task) =>
      task.processHandleId === undefined ? [] : [task.processHandleId],
    )
  }

  /** Cancel or retry one of the host's tasks; null when it is not one. */
  async op(
    op: 'cancel' | 'retry',
    projectId: string,
    taskId: string,
  ): Promise<SupervisedTaskMeta | null> {
    if (!this.tasks.has(key(projectId, taskId))) return null
    const task = await this.sendOp(op, projectId, taskId)
    if (task) this.update(task)
    return task
  }
}

const HOST_UNREACHABLE =
  'Could not stop this chat’s background commands in the background process that runs its turns. Try again in a moment.'

function runsFor(
  task: SupervisedTaskMeta,
  owner: { projectId: string; threadId: string },
  handler: string,
): boolean {
  return (
    task.projectId === owner.projectId &&
    task.threadId === owner.threadId &&
    task.handler === handler
  )
}

let mirror: HostTaskMirror | null = null

/** The host's tasks the app shows, once main has wired its host link. */
export function hostTaskMirror(): HostTaskMirror | null {
  return mirror
}

export function setHostTaskMirror(next: HostTaskMirror | null): void {
  mirror = next
}
