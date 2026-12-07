import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { SupervisedTaskMeta } from '@shared/supervisor/task-schema.ts'
import { HostTaskMirror } from './host-task-mirror.ts'

function task(
  taskId: string,
  projectId = 'p1',
  state: SupervisedTaskMeta['state'] = 'running',
): SupervisedTaskMeta {
  return {
    taskId,
    projectId,
    threadId: 't1',
    handler: 'shell_process',
    provenance: 'agent',
    state,
    createdAt: Number(taskId.replace(/\D/g, '')) || 1,
    updatedAt: 1,
    trigger: { kind: 'immediate' },
    permissionSnapshot: {
      capturedAt: 1,
      autoRunSandboxCommands: true,
      projectSandboxEnabled: false,
      workspaceTargetKind: 'local',
    },
    reapproveOnWake: true,
    concurrencyClass: 'shell_process',
    attempt: 1,
    maxAttempts: 1,
  }
}

describe('HostTaskMirror', () => {
  it("keeps the host's tasks as the line sends them, and says which projects changed", () => {
    const changed: string[] = []
    const mirror = new HostTaskMirror((projectId) => changed.push(projectId))
    mirror.replace([task('a2'), task('a1'), task('b1', 'p2')])
    assert.deepEqual(
      mirror.list('p1').map((t) => t.taskId),
      ['a1', 'a2'],
    )
    assert.deepEqual(changed.sort(), ['p1', 'p2'])

    changed.length = 0
    mirror.update(task('a1', 'p1', 'completed'))
    assert.equal(mirror.get('p1', 'a1')?.state, 'completed')
    assert.deepEqual(changed, ['p1'])

    // A new snapshot replaces the copy, and repaints a project it emptied.
    changed.length = 0
    mirror.replace([task('a3')])
    assert.equal(mirror.get('p2', 'b1'), null)
    assert.deepEqual(changed.sort(), ['p1', 'p2'])
  })

  it('cancels through the line only a task the host holds, and keeps the answer', async () => {
    const mirror = new HostTaskMirror(() => undefined)
    const asked: string[] = []
    mirror.bind((op, projectId, taskId) => {
      asked.push(`${op} ${projectId} ${taskId}`)
      return Promise.resolve(task(taskId, projectId, 'cancelled'))
    })
    mirror.replace([task('a1')])
    assert.equal((await mirror.op('cancel', 'p1', 'a1'))?.state, 'cancelled')
    assert.equal(mirror.get('p1', 'a1')?.state, 'cancelled')
    assert.equal(await mirror.op('cancel', 'p1', 'unknown'), null)
    assert.deepEqual(asked, ['cancel p1 a1'])
  })

  it("refuses to report a thread's commands stopped unless the host stopped each one", async () => {
    const owner = { projectId: 'p1', threadId: 't1' }
    const mirror = new HostTaskMirror(() => undefined)
    mirror.replace([task('a1')])
    // The line is not ready: the op answers null.
    await assert.rejects(mirror.cancelThread(owner, 'shell_process'), /Try again/)
    // The host answers with a task still running.
    mirror.bind((_op, projectId, taskId) => Promise.resolve(task(taskId, projectId, 'running')))
    await assert.rejects(mirror.cancelThread(owner, 'shell_process'), /Try again/)
    mirror.bind((_op, projectId, taskId) => Promise.resolve(task(taskId, projectId, 'cancelled')))
    assert.deepEqual(await mirror.cancelThread(owner, 'shell_process'), [])
    assert.equal(mirror.hasRunning(owner, 'shell_process'), false)
  })

  it('keeps a thread busy after the line drops, and reaches the host again to stop it', async () => {
    const owner = { projectId: 'p1', threadId: 't1' }
    const changed: string[] = []
    const mirror = new HostTaskMirror((projectId) => changed.push(projectId))
    const asked: string[] = []
    let reconnects = 0
    let hostAnswers = false
    mirror.bind(
      (op, projectId, taskId) => {
        asked.push(`${op} ${taskId}`)
        return Promise.resolve(task(taskId, projectId, 'cancelled'))
      },
      {
        reconnect: () => {
          reconnects += 1
          // A host that answers sends its tasks again.
          if (hostAnswers) mirror.replace([task('a1')])
          return Promise.resolve(hostAnswers ? 'tasks' : 'no-tasks')
        },
        isAlive: () => true,
      },
    )
    mirror.replace([task('a1'), task('a2', 'p1', 'failed')])
    assert.equal(mirror.hasRunning(owner, 'shell_process'), true)

    changed.length = 0
    mirror.lost(4242)
    assert.deepEqual(mirror.list('p1'), [], 'nothing shown can be cancelled now')
    assert.deepEqual(changed, ['p1'])
    assert.equal(mirror.hasRunning(owner, 'shell_process'), true, 'the host may still run it')
    assert.equal(mirror.hasRunning({ projectId: 'p1', threadId: 't2' }, 'shell_process'), false)

    // No host answers while the one that ran it lives: the stop fails.
    await assert.rejects(mirror.cancelThread(owner, 'shell_process'), /Try again/)
    assert.equal(reconnects, 1)
    assert.deepEqual(asked, [], 'nothing is asked of a line that is down')

    // A retry reaches the host, which sends its tasks, and stops the command.
    hostAnswers = true
    assert.deepEqual(await mirror.cancelThread(owner, 'shell_process'), [])
    assert.equal(reconnects, 2)
    assert.deepEqual(asked, ['cancel a1'])
    assert.equal(mirror.hasRunning(owner, 'shell_process'), false)
  })

  it('lets go of the commands kept aside once the host that ran them is gone', async () => {
    const owner = { projectId: 'p1', threadId: 't1' }
    const mirror = new HostTaskMirror(() => undefined)
    let alive = true
    let reconnects = 0
    mirror.bind(() => Promise.resolve(null), {
      reconnect: () => {
        reconnects += 1
        return Promise.resolve('no-tasks')
      },
      isAlive: (pid) => pid === 4242 && alive,
    })
    mirror.replace([task('a1')])
    mirror.lost(4242)
    assert.equal(mirror.hasRunning(owner, 'shell_process'), true)
    alive = false
    // No host, no command: nothing to stop, and no host is reached for it.
    assert.equal(mirror.hasRunning(owner, 'shell_process'), false)
    assert.deepEqual(await mirror.cancelThread(owner, 'shell_process'), [])
    assert.equal(reconnects, 0)
  })

  it('lets go of a kept-aside command when the host that ran it dies while it is reached', async () => {
    const owner = { projectId: 'p1', threadId: 't1' }
    const mirror = new HostTaskMirror(() => undefined)
    let alive = true
    mirror.bind(() => Promise.resolve(null), {
      reconnect: () => {
        // Nothing answered, and meanwhile the host's process went.
        alive = false
        return Promise.resolve('no-tasks')
      },
      isAlive: () => alive,
    })
    mirror.replace([task('a1')])
    mirror.lost(4242)
    assert.deepEqual(await mirror.cancelThread(owner, 'shell_process'), [])
    assert.equal(mirror.hasRunning(owner, 'shell_process'), false)
  })

  it("lets go of a thread's kept-aside commands when nothing listens for a host", async () => {
    const owner = { projectId: 'p1', threadId: 't1' }
    const other = { projectId: 'p1', threadId: 't2' }
    const mirror = new HostTaskMirror(() => undefined)
    mirror.bind(() => Promise.resolve(null), {
      reconnect: () => Promise.resolve('no-host'),
      // The pid was reused by another process.
      isAlive: () => true,
    })
    mirror.replace([task('a1'), { ...task('b1'), threadId: 't2' }])
    mirror.lost(4242)
    assert.deepEqual(await mirror.cancelThread(owner, 'shell_process'), [])
    assert.equal(mirror.hasRunning(owner, 'shell_process'), false)
    assert.equal(mirror.hasRunning(other, 'shell_process'), true, "only this thread's")
  })

  it('hands out copies, so a caller cannot change what it holds', () => {
    const mirror = new HostTaskMirror(() => undefined)
    mirror.replace([task('a1')])
    const copy = mirror.get('p1', 'a1')
    assert.ok(copy)
    copy.state = 'failed'
    assert.equal(mirror.get('p1', 'a1')?.state, 'running')
  })
})
