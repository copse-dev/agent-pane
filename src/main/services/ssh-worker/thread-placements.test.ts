import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { sshTurnPlaceOf, threadPlacementOf, threadPlacements } from './thread-placements.ts'

const projects = [
  { id: 'local', name: 'Local', path: '/Users/me/local' },
  { id: 'remote', name: 'Remote', path: '/srv/remote', sshHost: 'box' },
  { id: 'gone', name: 'Gone', path: '/x', missing: true },
]
const placements = threadPlacements(() => [
  { projectId: 'local', threadId: 't1', hostId: 'machine-a', root: '/m/t1', placedAt: 1 },
  { projectId: 'local', threadId: 'bad', hostId: 'machine-a', root: 'relative', placedAt: 1 },
  'junk',
])

describe('thread placements', () => {
  it('keeps only well-formed records', () => {
    assert.deepEqual(
      placements.map((entry) => entry.threadId),
      ['t1'],
    )
    assert.equal(threadPlacementOf('local', 't1', placements)?.hostId, 'machine-a')
    assert.equal(threadPlacementOf('local', 't2', placements), null)
  })

  it('keeps the checkout that went with a thread, and drops a malformed one', () => {
    const checkout = {
      workspace: '/Users/me/local',
      branch: 'work',
      base: 'a'.repeat(40),
      snapshot: 'b'.repeat(40),
      setAside: null,
    }
    const read = threadPlacements(() => [
      { projectId: 'local', threadId: 't1', hostId: 'm', root: '/m/t1', placedAt: 1, checkout },
      {
        projectId: 'local',
        threadId: 't2',
        hostId: 'm',
        root: '/m/t2',
        placedAt: 1,
        checkout: { ...checkout, base: 'HEAD' },
      },
    ])
    assert.deepEqual(read, [
      { projectId: 'local', threadId: 't1', hostId: 'm', root: '/m/t1', placedAt: 1, checkout },
    ])
  })

  it('runs a placed thread on its machine, rooted at its checkout there', () => {
    assert.deepEqual(sshTurnPlaceOf(projects, 'local', 't1', placements), {
      hostId: 'machine-a',
      project: { id: 'local', name: 'Local', path: '/m/t1' },
      placed: true,
    })
    assert.equal(sshTurnPlaceOf(projects, 'local', 't2', placements), null)
    assert.equal(sshTurnPlaceOf(projects, 'local', undefined, placements), null)
  })

  it('runs an SSH project’s threads on its host, and nothing for a missing project', () => {
    assert.deepEqual(sshTurnPlaceOf(projects, 'remote', 'any', placements), {
      hostId: 'box',
      project: { id: 'remote', name: 'Remote', path: '/srv/remote' },
      placed: false,
    })
    assert.equal(sshTurnPlaceOf(projects, 'gone', 't1', placements), null)
    assert.equal(sshTurnPlaceOf('nope', 'local', 't1', placements), null)
  })
})
