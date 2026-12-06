import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import type { CopseThreadPlacement } from '@shared/copse-machines.ts'
import {
  onThreadPlacementsChange,
  refreshThreadPlacements,
  threadMachineMenuEntries,
  threadPlacedOn,
  type PlacementApi,
} from './thread-machine-placement.ts'

function fakeApi(placements: CopseThreadPlacement[], enabled: boolean): PlacementApi {
  const refused = (): Promise<never> => Promise.reject(new Error('not in this test'))
  return {
    copseMachines: {
      threadPlacements: () => Promise.resolve(placements),
      view: refused,
      moveThread: refused,
      bringThreadBack: refused,
    },
    settings: { get: () => Promise.resolve(enabled) },
  }
}

const labels = (entries: ReturnType<typeof threadMachineMenuEntries>): string[] =>
  entries.flatMap((entry) => ('label' in entry ? [entry.label] : []))

const at = { x: 0, y: 0 }
const local = { id: 'p1' }

describe('moving a thread to a Copse machine from its menu', () => {
  it('offers a move only with machines on, and only for a project on this computer', async () => {
    await refreshThreadPlacements(fakeApi([], false))
    assert.deepEqual(labels(threadMachineMenuEntries(fakeApi([], false), local, 't1', at)), [])
    await refreshThreadPlacements(fakeApi([], true))
    assert.deepEqual(labels(threadMachineMenuEntries(fakeApi([], true), local, 't1', at)), [
      'Move to machine…',
    ])
    const ssh = { id: 'p2', sshHost: 'box' }
    assert.deepEqual(labels(threadMachineMenuEntries(fakeApi([], true), ssh, 't1', at)), [])
  })

  it('offers bringing a placed thread back, with machines off too', async () => {
    const placed = [
      { projectId: 'p1', threadId: 't1', hostId: 'machine-a', placedAt: 1, comingBack: false },
    ]
    let heard = 0
    const stop = onThreadPlacementsChange(() => {
      heard += 1
    })
    await refreshThreadPlacements(fakeApi(placed, false))
    stop()
    assert.equal(heard, 1)
    assert.equal(threadPlacedOn('p1', 't1'), 'machine-a')
    assert.equal(threadPlacedOn('p1', 't2'), null)
    assert.deepEqual(labels(threadMachineMenuEntries(fakeApi(placed, false), local, 't1', at)), [
      'Bring back to this computer',
    ])
    await refreshThreadPlacements(fakeApi([], false))
    assert.equal(threadPlacedOn('p1', 't1'), null)
  })
})
