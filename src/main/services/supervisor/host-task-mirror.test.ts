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

  it('hands out copies, so a caller cannot change what it holds', () => {
    const mirror = new HostTaskMirror(() => undefined)
    mirror.replace([task('a1')])
    const copy = mirror.get('p1', 'a1')
    assert.ok(copy)
    copy.state = 'failed'
    assert.equal(mirror.get('p1', 'a1')?.state, 'running')
  })
})
