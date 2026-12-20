import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import type { SupervisedTaskMeta } from '@shared/supervisor/task-schema.ts'
import { setBackgroundCompletionWakeHandler } from '../exec/background-completion-wake.ts'
import {
  FileSupervisedTaskStore,
  TURN_HOST_TASK_STORE,
  type SupervisedTaskStore,
} from '../supervisor/task-store.ts'
import { TaskSupervisor } from '../supervisor/task-supervisor.ts'
import { HostTasks } from './host-tasks.ts'

const RUNNING: SupervisedTaskMeta = {
  taskId: 'left-running',
  projectId: 'p1',
  threadId: 't1',
  handler: 'shell_process',
  provenance: 'agent',
  state: 'running',
  createdAt: 1,
  updatedAt: 1,
  startedAt: 1,
  trigger: { kind: 'immediate' },
  permissionSnapshot: { capturedAt: 1, autoRunSandboxCommands: true, projectSandboxEnabled: false },
  reapproveOnWake: true,
  concurrencyClass: 'shell_process',
  attempt: 1,
  maxAttempts: 1,
  processHandleId: 'bg-gone',
}

describe('HostTasks', () => {
  let root = ''
  let store: SupervisedTaskStore

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'host-tasks-'))
    store = new FileSupervisedTaskStore({ COPSE_WORKSPACE_DIR: root }, TURN_HOST_TASK_STORE)
  })

  afterEach(() => {
    setBackgroundCompletionWakeHandler(null)
    rmSync(root, { recursive: true, force: true })
  })

  it('settles nothing and wakes nobody for a command whose task it failed itself', async () => {
    const supervisor = new TaskSupervisor({ store })
    supervisor.registerExternalCanceller('shell_process', () => undefined)
    const tasks = new HostTasks(supervisor)
    const task = await tasks.background.adoptRunning(
      {
        projectId: 'p1',
        threadId: 't1',
        handler: 'shell_process',
        provenance: 'agent',
        trigger: { kind: 'immediate' },
        permissionSnapshot: RUNNING.permissionSnapshot,
        reapproveOnWake: true,
        concurrencyClass: 'shell_process',
        maxAttempts: 1,
      },
      'bg-retiring',
    )
    // A retiring host past its limit fails it, then stops the command.
    await tasks.failRunning('stopped on retiring')
    assert.equal(supervisor.get('p1', task.taskId)?.state, 'failed')
    // The command's exit then settles nothing, so its completion wakes nobody.
    assert.equal(await tasks.background.failExternal('p1', task.taskId, 'exited'), null)
    assert.equal(await tasks.background.completeExternal('p1', task.taskId), null)
    assert.equal(supervisor.get('p1', task.taskId)?.lastError, 'stopped on retiring')
    await supervisor.shutdown()
  })

  it('answers a cancel once the command has exited, and no task while it still runs', async () => {
    const supervisor = new TaskSupervisor({ store })
    // A stop that throws is only logged by the supervisor.
    supervisor.registerExternalCanceller('shell_process', () => {
      throw new Error('could not signal it')
    })
    const exits = new Map<string, PromiseWithResolvers<boolean>>()
    const tasks = new HostTasks(
      supervisor,
      () => null,
      (handle) => {
        const exit = Promise.withResolvers<boolean>()
        exits.set(handle, exit)
        return exit.promise
      },
    )
    const adopt = (handle: string): Promise<SupervisedTaskMeta> =>
      tasks.background.adoptRunning(
        {
          projectId: 'p1',
          threadId: 't1',
          handler: 'shell_process',
          provenance: 'agent',
          trigger: { kind: 'immediate' },
          permissionSnapshot: RUNNING.permissionSnapshot,
          reapproveOnWake: true,
          concurrencyClass: 'shell_process',
          maxAttempts: 1,
        },
        handle,
      )

    // The answer waits for the command to exit.
    const stopping = await adopt('bg-stopping')
    const answer: { task?: SupervisedTaskMeta | null } = {}
    const answered = tasks.op('cancel', 'p1', stopping.taskId).then((task) => {
      answer.task = task
    })
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal('task' in answer, false, 'no answer while the command is exiting')
    exits.get('bg-stopping')?.resolve(true)
    await answered
    assert.equal(answer.task?.state, 'cancelled')

    // Still running after the kill grace: not stopped, whatever the record says.
    const stuck = await adopt('bg-stuck')
    const stuckAnswer = tasks.op('cancel', 'p1', stuck.taskId)
    await new Promise((resolve) => setImmediate(resolve))
    exits.get('bg-stuck')?.resolve(false)
    assert.equal(await stuckAnswer, null)
    assert.equal(supervisor.get('p1', stuck.taskId)?.state, 'cancelled')
    await supervisor.shutdown()
  })

  it('fails a command a host before it left running, and wakes nobody for it', async () => {
    // What a host that stopped mid-command leaves in its own store.
    await store.saveTransition(RUNNING, {
      v: 1,
      id: 'audit-1',
      taskId: RUNNING.taskId,
      action: 'start',
      at: 1,
      toState: 'running',
    })
    const wakes: unknown[] = []
    setBackgroundCompletionWakeHandler((request) => {
      wakes.push(request)
      return Promise.reject(new Error('no wake was expected'))
    })
    const supervisor = new TaskSupervisor({ store })
    // As the host's entry installs it: a command outlives no host.
    supervisor.registerExternalCanceller('shell_process', () => undefined)
    const tasks = new HostTasks(supervisor)
    const changes: string[] = []
    tasks.subscribe((task) => changes.push(`${task.taskId} ${task.state}`))
    await tasks.start()

    const after = supervisor.get('p1', RUNNING.taskId)
    assert.ok(after)
    assert.equal(after.state, 'failed')
    assert.equal(after.processHandleId, undefined)
    assert.equal((await store.get('p1', RUNNING.taskId))?.state, 'failed')
    assert.deepEqual(changes, ['left-running failed'])
    assert.equal(tasks.running, false)
    assert.deepEqual(
      tasks.snapshot().map((task) => [task.taskId, task.state]),
      [['left-running', 'failed']],
      'an attaching app is shown the failure',
    )
    assert.deepEqual(wakes, [], 'a command the host lost wakes no thread')
    await supervisor.shutdown()
  })
})
