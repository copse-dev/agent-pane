import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { SshThreadRefused } from '@shared/ssh-thread-refused.ts'
import {
  bringThreadBack,
  moveThreadToHost,
  type ThreadHandOffDependencies,
} from './thread-hand-off.ts'
import { CheckoutCarryRefused, type CarriedCheckout } from './thread-checkout-carry.ts'
import type { ThreadPlacement } from './thread-placements.ts'

interface World {
  placements: ThreadPlacement[]
  busy: boolean
  reachable: boolean
  held: boolean
  seedFails?: Error
  carryInFails?: Error
  carryOutFails?: Error
  /** What happened on the host, in order. */
  steps: string[]
  /** Set busy as the copy lands, as a turn started meanwhile would. */
  busyAfterSeed?: boolean
}

const PROJECT = { id: 'p1', name: 'Project', path: '/work/project' }

const CHECKOUT: CarriedCheckout = {
  workspace: '/work/project',
  branch: 'work',
  base: 'a'.repeat(40),
  snapshot: 'b'.repeat(40),
  setAside: 'b'.repeat(40),
}

function deps(world: World): ThreadHandOffDependencies<string, string> {
  return {
    busyHere: () => world.busy,
    isMachine: (hostId) => hostId.startsWith('machine'),
    reach: (hostId) =>
      Promise.resolve(world.reachable ? { connection: hostId, node: 'node' } : null),
    placements: () => world.placements,
    record: (placement): Promise<void> => {
      world.placements = [...world.placements, placement]
      world.steps.push(`record ${placement.threadId} ${placement.root}`)
      return Promise.resolve()
    },
    forget: (projectId, threadId): Promise<void> => {
      world.placements = world.placements.filter(
        (entry) => entry.projectId !== projectId || entry.threadId !== threadId,
      )
      world.steps.push(`forget ${threadId}`)
      return Promise.resolve()
    },
    prepareRoot: (_host, projectId, threadId) =>
      Promise.resolve(`/home/copse/checkouts/${projectId}/${threadId}`),
    carryIn: (_host, project, _threadId, root): Promise<CarriedCheckout> => {
      if (world.carryInFails) return Promise.reject(world.carryInFails)
      world.steps.push(`carry ${project.path} to ${root}`)
      return Promise.resolve(CHECKOUT)
    },
    uncarry: (carried, threadId): Promise<void> => {
      world.steps.push(`uncarry ${threadId} ${carried.workspace}`)
      return Promise.resolve()
    },
    carryOut: (_host, placed): Promise<void> => {
      if (world.carryOutFails) return Promise.reject(world.carryOutFails)
      world.steps.push(`carry back ${placed.root} to ${placed.checkout.workspace}`)
      return Promise.resolve()
    },
    seed: (_host, project, threadId): Promise<void> => {
      if (world.seedFails) return Promise.reject(world.seedFails)
      world.steps.push(`seed ${threadId} at ${project.path}`)
      if (world.busyAfterSeed === true) world.busy = true
      return Promise.resolve()
    },
    held: () => Promise.resolve(world.held),
    catchUp: (_host, _projectId, threadId): Promise<void> => {
      world.steps.push(`catch up ${threadId}`)
      return Promise.resolve()
    },
    retire: (_host, _projectId, threadId): Promise<void> => {
      if (world.held) return Promise.reject(new SshThreadRefused('busy'))
      world.steps.push(`retire ${threadId}`)
      return Promise.resolve()
    },
    now: () => 42,
    log: () => undefined,
  }
}

const world = (extra: Partial<World> = {}): World => ({
  placements: [],
  busy: false,
  reachable: true,
  held: false,
  steps: [],
  ...extra,
})

describe('moving a thread to a machine', () => {
  it('copies the thread there before recording where it lives', async () => {
    const w = world()
    assert.deepEqual(await moveThreadToHost(deps(w), PROJECT, 't1', 'machine-a'), { ok: true })
    assert.deepEqual(w.steps, [
      'carry /work/project to /home/copse/checkouts/p1/t1',
      'seed t1 at /home/copse/checkouts/p1/t1',
      'record t1 /home/copse/checkouts/p1/t1',
    ])
    assert.deepEqual(w.placements, [
      {
        projectId: 'p1',
        threadId: 't1',
        hostId: 'machine-a',
        root: '/home/copse/checkouts/p1/t1',
        placedAt: 42,
        checkout: CHECKOUT,
      },
    ])
  })

  it('does nothing for a thread already there', async () => {
    const w = world()
    await moveThreadToHost(deps(w), PROJECT, 't1', 'machine-a')
    w.steps = []
    assert.deepEqual(await moveThreadToHost(deps(w), PROJECT, 't1', 'machine-a'), { ok: true })
    assert.deepEqual(w.steps, [])
  })

  it('refuses while a turn runs, and for hosts that are not machines', async () => {
    const busy = world({ busy: true })
    const moved = await moveThreadToHost(deps(busy), PROJECT, 't1', 'machine-a')
    assert.equal(moved.ok, false)
    assert.deepEqual(busy.steps, [])
    const plain = await moveThreadToHost(deps(world()), PROJECT, 't1', 'laptop-2')
    assert.deepEqual(plain, { ok: false, error: 'Threads move only to a Copse machine.' })
  })

  it('refuses a second thread of the project on the same machine', async () => {
    const w = world()
    await moveThreadToHost(deps(w), PROJECT, 't1', 'machine-a')
    const second = await moveThreadToHost(deps(w), PROJECT, 't2', 'machine-a')
    assert.equal(second.ok, false)
    assert.equal(w.placements.length, 1)
  })

  it('leaves the thread here when the copy fails, and clears what got there', async () => {
    const w = world({ seedFails: new Error('disk full') })
    const moved = await moveThreadToHost(deps(w), PROJECT, 't1', 'machine-a')
    assert.deepEqual(moved, { ok: false, error: 'Copse could not copy the thread there.' })
    assert.deepEqual(w.steps, [
      'carry /work/project to /home/copse/checkouts/p1/t1',
      'retire t1',
      'uncarry t1 /work/project',
    ])
    assert.deepEqual(w.placements, [])
  })

  it('says why a checkout cannot go, changing nothing', async () => {
    const w = world({ carryInFails: new CheckoutCarryRefused('Not on a branch.') })
    const moved = await moveThreadToHost(deps(w), PROJECT, 't1', 'machine-a')
    assert.deepEqual(moved, { ok: false, error: 'Not on a branch.' })
    assert.deepEqual(w.steps, ['retire t1'])
    assert.deepEqual(w.placements, [])
  })

  it('lets a turn that started during the copy win', async () => {
    const w = world({ busyAfterSeed: true })
    const moved = await moveThreadToHost(deps(w), PROJECT, 't1', 'machine-a')
    assert.equal(moved.ok, false)
    assert.deepEqual(w.steps, [
      'carry /work/project to /home/copse/checkouts/p1/t1',
      'seed t1 at /home/copse/checkouts/p1/t1',
      'retire t1',
      'uncarry t1 /work/project',
    ])
    assert.deepEqual(w.placements, [])
  })

  it('says so when the machine cannot be reached', async () => {
    const moved = await moveThreadToHost(
      deps(world({ reachable: false })),
      PROJECT,
      't1',
      'machine-a',
    )
    assert.deepEqual(moved, { ok: false, error: 'Copse could not reach that machine.' })
  })
})

describe('bringing a thread back', () => {
  const placed = (): World =>
    world({
      placements: [
        {
          projectId: 'p1',
          threadId: 't1',
          hostId: 'machine-a',
          root: '/r',
          placedAt: 1,
          checkout: CHECKOUT,
        },
      ],
    })

  it('takes the machine’s copy, clears it there, then forgets the placement', async () => {
    const w = placed()
    assert.deepEqual(await bringThreadBack(deps(w), 'p1', 't1'), { ok: true })
    assert.deepEqual(w.steps, [
      'catch up t1',
      'carry back /r to /work/project',
      'retire t1',
      'forget t1',
    ])
    assert.deepEqual(w.placements, [])
  })

  it('keeps the thread there when its checkout cannot come back, and says why', async () => {
    const w = { ...placed(), carryOutFails: new CheckoutCarryRefused('Folder changed here.') }
    assert.deepEqual(await bringThreadBack(deps(w), 'p1', 't1'), {
      ok: false,
      error: 'Folder changed here.',
    })
    assert.deepEqual(w.steps, ['catch up t1'])
    assert.equal(w.placements.length, 1)
  })

  it('does nothing the second time', async () => {
    const w = placed()
    await bringThreadBack(deps(w), 'p1', 't1')
    w.steps = []
    assert.deepEqual(await bringThreadBack(deps(w), 'p1', 't1'), { ok: true })
    assert.deepEqual(w.steps, [])
  })

  it('keeps the thread there while a turn holds it, or the machine is away', async () => {
    const held = { ...placed(), held: true }
    assert.equal((await bringThreadBack(deps(held), 'p1', 't1')).ok, false)
    assert.equal(held.placements.length, 1)
    const away = { ...placed(), reachable: false }
    assert.equal((await bringThreadBack(deps(away), 'p1', 't1')).ok, false)
    assert.equal(away.placements.length, 1)
    assert.deepEqual([...held.steps, ...away.steps], [])
  })
})
