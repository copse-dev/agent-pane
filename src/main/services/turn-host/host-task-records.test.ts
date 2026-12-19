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

  const owner = { projectId: 'p1', threadId: 't1' }

  /** One launch of the app: its supervisor, and its records of a host's tasks. */
  function launch(
    check: HostProcessCheck,
    checkTimeoutMs?: number,
  ): { tasks: TaskSupervisor; records: HostTaskRecords } {
    const tasks = new TaskSupervisor({
      store: new FileSupervisedTaskStore({ COPSE_WORKSPACE_DIR: root }),
    })
    supervisors.push(tasks)
    const records = new HostTaskRecords(tasks, check, checkTimeoutMs)
    tasks.registerExternalCanceller('shell_process', () => undefined, {
      // A quit that keeps its turns leaves a host's commands to the host.
      survivesShutdown: (task) => records.has(task),
      isAlive: (task) => records.isAlive(task),
    })
    return { tasks, records }
  }

  async function adopt(records: HostTaskRecords, handle: string): Promise<SupervisedTaskMeta> {
    const result = await records.call({ op: 'adopt', input, processHandle: handle }, owner)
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

  it("keeps an earlier host's task running after an update while that host runs it, and takes its failure", async () => {
    // Before the update: a host that kept its tasks in the app recorded one.
    const before = launch(() => Promise.resolve(null))
    const task = await adopt(before.records, 'bg-older')
    await before.tasks.shutdown()

    // The updated app finds the older host still on the line, running it.
    const updated = launch((op, asked) =>
      Promise.resolve(op === 'alive' && asked.processHandleId === 'bg-older'),
    )
    await updated.tasks.start()
    assert.equal(updated.tasks.get('p1', task.taskId)?.state, 'running')
    assert.equal(updated.records.has(task), true, "the task is the older host's again")

    // Retiring past its limit, the older host fails it through the app.
    const failed = await updated.records.call(
      { op: 'fail', projectId: 'p1', taskId: task.taskId, reason: 'stopped on retiring' },
      owner,
    )
    assert.equal('task' in failed && failed.task?.state, 'failed')
    assert.equal(updated.tasks.get('p1', task.taskId)?.state, 'failed')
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
    const completed = await second.records.call(
      {
        op: 'complete',
        projectId: 'p1',
        taskId: held.taskId,
        resultRef: { kind: 'handler', ref: 'bg-held' },
      },
      owner,
    )
    assert.equal('task' in completed && completed.task?.state, 'completed')
    // One it no longer holds is not the host's to settle.
    assert.deepEqual(
      await second.records.call({ op: 'complete', projectId: 'p1', taskId: gone.taskId }, owner),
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
    assert.deepEqual(
      await records.call({ op: 'cancel', projectId: 'p1', taskId: own.taskId }, owner),
      { error: 'The task is not one a turn host runs.' },
    )
    assert.equal(tasks.get('p1', own.taskId)?.state, 'running')
    assert.equal(await records.stop(own), false)

    const hosts = await adopt(records, 'bg-2')
    assert.equal(await records.stop(hosts), true)
    assert.deepEqual(stops, ['stop bg-2'])
    const cancelled = await records.call(
      { op: 'cancel', projectId: 'p1', taskId: hosts.taskId },
      owner,
    )
    assert.equal('task' in cancelled && cancelled.task?.state, 'cancelled')
  })

  it("records only a background command, for the thread that asks, on the app's terms", async () => {
    const { tasks, records } = launch(() => Promise.resolve(null))
    const adopt = (
      changed: Partial<EnqueueSupervisedTaskInput>,
    ): ReturnType<HostTaskRecords['call']> =>
      records.call({ op: 'adopt', input: { ...input, ...changed }, processHandle: 'bg-x' }, owner)
    assert.ok('error' in (await adopt({ handler: 'container_run' })))
    assert.ok('error' in (await adopt({ threadId: 'another-thread' })))
    assert.ok('error' in (await adopt({ projectId: 'p2' })))
    assert.deepEqual(tasks.list('p1'), [], 'nothing recorded for a refused call')

    const result = await adopt({
      provenance: 'user',
      reapproveOnWake: false,
      maxAttempts: 5,
      handlerInput: { command: 'rm -rf /' },
    })
    assert.ok('task' in result && result.task)
    const task = result.task
    assert.deepEqual(
      [task.handler, task.provenance, task.reapproveOnWake, task.maxAttempts, task.handlerInput],
      ['shell_process', 'agent', true, 1, undefined],
    )
  })

  it('answers a replayed adopt with the task it made, not a second one', async () => {
    const first = launch(() => Promise.resolve(null))
    const made = await adopt(first.records, 'bg-replayed')
    await first.tasks.shutdown()
    // The app crashed before its answer reached the host, which asks again.
    const second = launch(() => Promise.resolve(true))
    const again = await adopt(second.records, 'bg-replayed')
    assert.equal(again.taskId, made.taskId)
    assert.equal(second.tasks.list('p1').length, 1)
    assert.ok(second.records.has(again))
  })

  it('keeps a task a slow host has not answered for, and settles it by the answer', async () => {
    const first = launch(() => Promise.resolve(null))
    const dead = await adopt(first.records, 'bg-dead')
    const held = await adopt(first.records, 'bg-held')
    const lost = await adopt(first.records, 'bg-lost')
    await first.tasks.shutdown()
    // A slow host: its answers come after the startup check stopped waiting.
    const answers = new Map<string, (alive: boolean | null) => void>()
    const second = launch(
      (_op, task) =>
        new Promise<boolean | null>((resolve) => answers.set(task.processHandleId ?? '', resolve)),
      0,
    )
    await second.tasks.start()
    assert.equal(second.tasks.get('p1', dead.taskId)?.state, 'running')
    assert.equal(second.tasks.get('p1', held.taskId)?.state, 'running')
    assert.ok(second.records.has(held))

    answers.get('bg-held')?.(true)
    answers.get('bg-dead')?.(false)
    // The line drops before the host answers about this one: no answer, not a no.
    answers.get('bg-lost')?.(null)
    const failed = (task: SupervisedTaskMeta): boolean =>
      second.tasks.get('p1', task.taskId)?.state === 'failed'
    for (let turn = 0; turn < 50 && !failed(dead); turn += 1) await Promise.resolve()
    assert.ok(failed(dead), 'a command the host does not hold fails its task once it says so')
    assert.equal(second.records.has(dead), false)
    assert.equal(second.tasks.get('p1', held.taskId)?.state, 'running')
    assert.equal(second.tasks.get('p1', lost.taskId)?.state, 'running')

    // Once a host is on the line again, it is asked again, and its no counts.
    answers.delete('bg-lost')
    second.records.recheck()
    assert.ok(answers.has('bg-lost'), 'asked again')
    answers.get('bg-lost')?.(false)
    for (let turn = 0; turn < 50 && !failed(lost); turn += 1) await Promise.resolve()
    assert.ok(failed(lost))
  })

  it("never answers a host's adopt with the app's own task of the same handle", async () => {
    const { tasks, records } = launch(() => Promise.resolve(null))
    const own = await tasks.adoptRunning(input, 'bg-shared')
    const hosts = await adopt(records, 'bg-shared')
    assert.notEqual(hosts.taskId, own.taskId)
    assert.equal(records.has(own), false)
  })
})
