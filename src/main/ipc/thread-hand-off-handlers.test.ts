import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { localProject } from './thread-hand-off-handlers.ts'

describe('which threads may move to a machine', () => {
  const projects = [
    { id: 'here', name: 'Here', path: '/a' },
    { id: 'ssh', name: 'SSH', path: '/b', sshHost: 'box' },
    { id: 'gone', name: 'Gone', path: '/c', missing: true },
  ]

  it('takes a project on this computer, and no SSH or missing one', () => {
    assert.deepEqual(localProject(projects, 'here'), {
      id: 'here',
      name: 'Here',
      path: '/a',
    })
    assert.equal(localProject(projects, 'ssh'), null)
    assert.equal(localProject(projects, 'gone'), null)
    assert.equal(localProject(projects, 'other'), null)
    assert.equal(localProject(undefined, 'here'), null)
  })
})
