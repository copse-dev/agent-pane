import type { SupervisedTaskMeta } from '@shared/supervisor/task-schema.ts'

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
 * A line that drops leaves the copy as it was: the tasks are still the
 * host's, and the next attach sends them again.
 */
export class HostTaskMirror {
  private readonly tasks = new Map<string, SupervisedTaskMeta>()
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
    for (const task of tasks) {
      this.tasks.set(key(task.projectId, task.taskId), structuredClone(task))
      projects.add(task.projectId)
    }
    for (const projectId of projects) this.changed(projectId)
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
   */
  async cancelThread(
    owner: { projectId: string; threadId: string },
    handler: string,
  ): Promise<string[]> {
    const running = this.list(owner.projectId).filter(
      (task) =>
        task.threadId === owner.threadId && task.handler === handler && task.state === 'running',
    )
    await Promise.all(running.map((task) => this.op('cancel', task.projectId, task.taskId)))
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

let mirror: HostTaskMirror | null = null

/** The host's tasks the app shows, once main has wired its host link. */
export function hostTaskMirror(): HostTaskMirror | null {
  return mirror
}

export function setHostTaskMirror(next: HostTaskMirror | null): void {
  mirror = next
}
