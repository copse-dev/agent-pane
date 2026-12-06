import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import type { SupervisedTaskMeta } from '@shared/supervisor/task-schema.ts'
import { FileSupervisedTaskStore } from '../supervisor/task-store.ts'
import { TaskSupervisor, type EnqueueSupervisedTaskInput } from '../supervisor/task-supervisor.ts'
import { HostTaskRecords, type HostProcessCheck } from './host-task-records.ts'

const input: EnqueueSupervisedTaskInput = {
  projectId: 'p1',
  threadId: 't1',
  handler: 'shell_process',
  provenance: 'agent',
  trigger: { kind: 'immediate' },
  permissionSnapshot: {
    capturedAt: 1,
    autoRunSandboxCommands: true,
    projectSandboxEnabled: false,
    executionRoot: '/tmp',
    workspaceTargetKind: 'local',
  },
  reapproveOnWake: true,
  concurrencyClass: 'shell_process',
  maxAttempts: 1,
}

describe('HostTaskRecords', () => {
  let root: string
  const supervisors: TaskSupervisor[] = []

  /** One launch of the app: its supervisor, and its records of a host's tasks. */
  function launch(check: HostProcessCheck): { tasks: TaskSupervisor; records: HostTaskRecords } {
    const tasks = new TaskSupervisor({
      store: new FileSupervisedTaskStore({ COPSE_WORKSPACE_DIR: root }),
    })
    supervisors.push(tasks)
    const records = new HostTaskRecords(tasks, check)
    tasks.registerExternalCanceller('shell_process', () => undefined, {
      // A quit that keeps its turns leaves a host's commands to the host.
      survivesShutdown: (task) => records.has(task),
      isAlive: (task) => records.isAlive(task),
    })
    return { tasks, records }
  }

  async function adopt(records: HostTaskRecords, handle: string): Promise<SupervisedTaskMeta> {
    const result = await records.call({ op: 'adopt', input, processHandle: handle })
    assert.ok('task' in result && result.task)
    return result.task
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'copse-host-task-records-'))
  })

  afterEach(async () => {
    for (const tasks of supervisors.splice(0)) await tasks.shutdown()
    rmSync(root, { recursive: true, force: true })
  })

  it('keeps a task a live host holds through a relaunch, and takes the outcome it kept', async () => {
    const first = launch(() => Promise.resolve(null))
    const held = await adopt(first.records, 'bg-held')
    const gone = await adopt(first.records, 'bg-gone')
    await first.tasks.shutdown()

    // The relaunched app asks the host about each running task: it still
    // holds one command (exited, its outcome kept for this app), not the other.
    const asked: string[] = []
    const second = launch((op, task) => {
      asked.push(`${op} ${task.processHandleId ?? ''}`)
      return Promise.resolve(task.processHandleId === 'bg-held')
    })
    await second.tasks.start()
    assert.deepEqual(asked.sort(), ['alive bg-gone', 'alive bg-held'])
    assert.equal(second.tasks.get('p1', held.taskId)?.state, 'running')
    assert.equal(second.tasks.get('p1', gone.taskId)?.state, 'failed')

    // The host's kept call, replayed on attach, settles the task it held.
    const completed = await second.records.call({
      op: 'complete',
      projectId: 'p1',
      taskId: held.taskId,
      resultRef: { kind: 'handler', ref: 'bg-held' },
    })
    assert.equal('task' in completed && completed.task?.state, 'completed')
    // One it no longer holds is not the host's to settle.
    assert.deepEqual(
      await second.records.call({ op: 'complete', projectId: 'p1', taskId: gone.taskId }),
      { error: 'The task is not one a turn host runs.' },
    )
  })

  it('fails a running task at relaunch when no host is on the line', async () => {
    const first = launch(() => Promise.resolve(null))
    const task = await adopt(first.records, 'bg-1')
    await first.tasks.shutdown()
    const second = launch(() => Promise.resolve(null))
    await second.tasks.start()
    assert.equal(second.tasks.get('p1', task.taskId)?.state, 'failed')
    assert.equal(second.records.has(task), false)
  })

  it("settles only a host's tasks, and stops only a host's command through the host", async () => {
    const stops: string[] = []
    const { tasks, records } = launch((op, task) => {
      stops.push(`${op} ${task.processHandleId ?? ''}`)
      return Promise.resolve(true)
    })
    const own = await tasks.adoptRunning(input, 'app-own')
    assert.deepEqual(await records.call({ op: 'cancel', projectId: 'p1', taskId: own.taskId }), {
      error: 'The task is not one a turn host runs.',
    })
    assert.equal(tasks.get('p1', own.taskId)?.state, 'running')
    assert.equal(await records.stop(own), false)

    const hosts = await adopt(records, 'bg-2')
    assert.equal(await records.stop(hosts), true)
    assert.deepEqual(stops, ['stop bg-2'])
    const cancelled = await records.call({ op: 'cancel', projectId: 'p1', taskId: hosts.taskId })
    assert.equal('task' in cancelled && cancelled.task?.state, 'cancelled')
  })
})
