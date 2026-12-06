import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { SshThreadRefused } from '@shared/ssh-thread-refused.ts'
import { SSH_THREAD_FORKED } from './ssh-worker-seed.ts'
import {
  bringThreadBack,
  bringThreadsBackFrom,
  letThreadGo,
  moveThreadToHost,
  whyThreadCannotMove,
  type ThreadHandOffDependencies,
} from './thread-hand-off.ts'
import { CheckoutCarryRefused, type CarriedCheckout } from './thread-checkout-carry.ts'
import type { ThreadPlacement } from './thread-placements.ts'

interface World {
  placements: ThreadPlacement[]
  busy: boolean
  reachable: boolean
  /** A turn holds the thread on the machine. */
  held: boolean
  /** The lease here is someone else's. */
  heldHere?: boolean
  cannotMove?: string
  seedFails?: Error
  carryInFails?: Error
  carryOutFails?: Error
  catchUpFails?: Error | undefined
  /** The machine's events moved on after the copy back. */
  movedOn?: boolean
  leftFiles?: boolean
  /** What happened, in order. */
  steps: string[]
  /** Set busy as the copy lands, as a wake due meanwhile would. */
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
    cannotMove: () => Promise.resolve(world.cannotMove ?? null),
    holdHere: (_projectId, threadId): Promise<(() => Promise<void>) | null> => {
      if (world.heldHere === true) return Promise.resolve(null)
      world.steps.push(`hold ${threadId}`)
      return Promise.resolve((): Promise<void> => {
        world.steps.push(`release ${threadId}`)
        return Promise.resolve()
      })
    },
    isMachine: (hostId) => hostId.startsWith('machine'),
    reach: (hostId) =>
      Promise.resolve(world.reachable ? { connection: hostId, node: 'node' } : null),
    placements: () => world.placements,
    record: (placement): Promise<void> => {
      world.placements = [...world.placements, placement]
      world.steps.push(`record ${placement.threadId} ${placement.root}`)
      return Promise.resolve()
    },
    setPhase: (projectId, threadId, phase): Promise<void> => {
      world.placements = world.placements.map((entry) =>
        entry.projectId === projectId && entry.threadId === threadId ? { ...entry, phase } : entry,
      )
      world.steps.push(`${phase} ${threadId}`)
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
    fence: (_host, _projectId, threadId): Promise<void> => {
      if (world.held) return Promise.reject(new SshThreadRefused('busy'))
      world.steps.push(`fence ${threadId}`)
      return Promise.resolve()
    },
    catchUp: (_host, _projectId, threadId): Promise<{ size: number; hash: string }> => {
      if (world.catchUpFails) return Promise.reject(world.catchUpFails)
      world.steps.push(`catch up ${threadId}`)
      return Promise.resolve({ size: 10, hash: 'h' })
    },
    settle: (_projectId, threadId): Promise<void> => {
      world.steps.push(`settle ${threadId}`)
      return Promise.resolve()
    },
    retire: (_host, _projectId, threadId, expect): Promise<void> => {
      if (world.held) return Promise.reject(new SshThreadRefused('busy'))
      if (world.movedOn === true && expect !== undefined)
        return Promise.reject(new Error('moved on'))
      world.steps.push(expect ? `retire ${threadId} at ${expect.hash}` : `retire ${threadId}`)
      return Promise.resolve()
    },
    leftBehind: () => Promise.resolve(world.leftFiles === true),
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
  it('copies the thread there, holding it here, before recording where it lives', async () => {
    const w = world()
    assert.deepEqual(await moveThreadToHost(deps(w), PROJECT, 't1', 'machine-a'), { ok: true })
    assert.deepEqual(w.steps, [
      'hold t1',
      'carry /work/project to /home/copse/checkouts/p1/t1',
      'seed t1 at /home/copse/checkouts/p1/t1',
      'record t1 /home/copse/checkouts/p1/t1',
      'release t1',
    ])
    assert.deepEqual(w.placements, [
      {
        projectId: 'p1',
        threadId: 't1',
        hostId: 'machine-a',
        root: '/home/copse/checkouts/p1/t1',
        placedAt: 42,
        phase: 'placed',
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

  it('refuses while anything runs or is due here, or the lease is held, and for other hosts', async () => {
    const busy = world({ busy: true })
    assert.equal((await moveThreadToHost(deps(busy), PROJECT, 't1', 'machine-a')).ok, false)
    assert.deepEqual(busy.steps, [])
    const leased = world({ heldHere: true })
    assert.equal((await moveThreadToHost(deps(leased), PROJECT, 't1', 'machine-a')).ok, false)
    assert.deepEqual(leased.placements, [])
    const plain = await moveThreadToHost(deps(world()), PROJECT, 't1', 'laptop-2')
    assert.deepEqual(plain, { ok: false, error: 'Threads move only to a Copse machine.' })
  })

  it('refuses a thread that cannot move, saying why', async () => {
    const w = world({ cannotMove: 'There is no such thread.' })
    assert.deepEqual(await moveThreadToHost(deps(w), PROJECT, 'nope', 'machine-a'), {
      ok: false,
      error: 'There is no such thread.',
    })
    assert.deepEqual(w.steps, [])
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
      'hold t1',
      'carry /work/project to /home/copse/checkouts/p1/t1',
      'retire t1',
      'uncarry t1 /work/project',
      'release t1',
    ])
    assert.deepEqual(w.placements, [])
  })

  it('says why a checkout cannot go, changing nothing', async () => {
    const w = world({ carryInFails: new CheckoutCarryRefused('Not on a branch.') })
    const moved = await moveThreadToHost(deps(w), PROJECT, 't1', 'machine-a')
    assert.deepEqual(moved, { ok: false, error: 'Not on a branch.' })
    assert.deepEqual(w.steps, ['hold t1', 'retire t1', 'release t1'])
    assert.deepEqual(w.placements, [])
  })

  it('says a forked thread is forked, not busy', async () => {
    const w = world({ seedFails: new SshThreadRefused(SSH_THREAD_FORKED) })
    const moved = await moveThreadToHost(deps(w), PROJECT, 't1', 'machine-a')
    assert.ok(!moved.ok)
    assert.match(moved.error, /Let go of the machine/)
  })

  it('lets something due during the copy win', async () => {
    const w = world({ busyAfterSeed: true })
    const moved = await moveThreadToHost(deps(w), PROJECT, 't1', 'machine-a')
    assert.equal(moved.ok, false)
    assert.deepEqual(w.steps, [
      'hold t1',
      'carry /work/project to /home/copse/checkouts/p1/t1',
      'seed t1 at /home/copse/checkouts/p1/t1',
      'retire t1',
      'uncarry t1 /work/project',
      'release t1',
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
  const placed = (phase: ThreadPlacement['phase'] = 'placed'): World =>
    world({
      placements: [
        {
          projectId: 'p1',
          threadId: 't1',
          hostId: 'machine-a',
          root: '/r',
          placedAt: 1,
          phase,
          checkout: CHECKOUT,
        },
      ],
    })

  it('fences the machine’s copy, takes it, removes only what it took, then forgets the placement', async () => {
    const w = placed()
    assert.deepEqual(await bringThreadBack(deps(w), 'p1', 't1'), { ok: true })
    assert.deepEqual(w.steps, [
      'coming-back t1',
      'fence t1',
      'catch up t1',
      'carry back /r to /work/project',
      'settle t1',
      'retire t1 at h',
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
    assert.deepEqual(w.steps, ['coming-back t1', 'fence t1', 'catch up t1'])
    assert.equal(w.placements.length, 1)
    assert.ok(!w.steps.some((step) => step.startsWith('retire')), 'nothing is removed there')
  })

  it('does nothing the second time', async () => {
    const w = placed()
    await bringThreadBack(deps(w), 'p1', 't1')
    w.steps = []
    assert.deepEqual(await bringThreadBack(deps(w), 'p1', 't1'), { ok: true })
    assert.deepEqual(w.steps, [])
  })

  it('keeps the thread placed while a turn holds it there, or the machine is away', async () => {
    const held = { ...placed(), held: true }
    assert.equal((await bringThreadBack(deps(held), 'p1', 't1')).ok, false)
    assert.equal(held.placements[0]?.phase, 'placed')
    assert.deepEqual(held.steps, ['coming-back t1', 'placed t1'])
    const away = { ...placed(), reachable: false }
    assert.equal((await bringThreadBack(deps(away), 'p1', 't1')).ok, false)
    assert.deepEqual(away.placements, placed().placements)
    assert.deepEqual(away.steps, [])
  })

  it('stays coming back when the copy back fails once fenced, and finishes when run again', async () => {
    const w: World = { ...placed(), catchUpFails: new Error('cut short') }
    assert.equal((await bringThreadBack(deps(w), 'p1', 't1')).ok, false)
    assert.equal(w.placements[0]?.phase, 'coming-back')
    assert.ok(!w.steps.some((step) => step.startsWith('retire')), 'nothing is removed there')
    w.catchUpFails = undefined
    w.steps = []
    await bringThreadsBackFrom(deps(w), null, { letGo: false, onlyComingBack: true })
    assert.deepEqual(w.placements, [])
    assert.ok(w.steps.includes('retire t1 at h'))
  })

  it('keeps the machine’s copy when it moved on after the copy back', async () => {
    const w = { ...placed(), movedOn: true }
    assert.equal((await bringThreadBack(deps(w), 'p1', 't1')).ok, false)
    assert.equal(w.placements[0]?.phase, 'coming-back')
  })

  it('says what stayed in the machine’s folder', async () => {
    const w = { ...placed(), leftFiles: true }
    assert.deepEqual(await bringThreadBack(deps(w), 'p1', 't1'), {
      ok: true,
      notice: 'Files this thread wrote on the machine stay there in /r.',
    })
  })

  it('lets go of what cannot come back from a machine that is going away', async () => {
    const w = { ...placed(), reachable: false }
    await bringThreadsBackFrom(deps(w), 'machine-a', { letGo: true })
    assert.deepEqual(w.placements, [])
    assert.deepEqual(w.steps, ['forget t1'])
  })

  it('only finishes moves back a crash left when asked to', async () => {
    const w = placed()
    await bringThreadsBackFrom(deps(w), null, { letGo: false, onlyComingBack: true })
    assert.equal(w.placements.length, 1)
    assert.deepEqual(w.steps, [])
  })
})

describe('letting go of a machine', () => {
  it('forgets the placement without reaching the machine, unless something runs here', async () => {
    const w = world({
      reachable: false,
      placements: [
        {
          projectId: 'p1',
          threadId: 't1',
          hostId: 'machine-a',
          root: '/r',
          placedAt: 1,
          phase: 'coming-back',
        },
      ],
    })
    assert.equal((await letThreadGo(deps({ ...w, busy: true }), 'p1', 't1')).ok, false)
    assert.deepEqual(await letThreadGo(deps(w), 'p1', 't1'), { ok: true })
    assert.deepEqual(w.placements, [])
    assert.deepEqual(await letThreadGo(deps(w), 'p1', 't1'), { ok: true })
  })
})

describe('which threads can move', () => {
  const base = { worktree: { path: '/w', branch: 'b' } }
  const facts = (
    meta: Record<string, unknown> | null,
    extra: { agentSession?: boolean; containerRun?: boolean } = {},
  ): Parameters<typeof whyThreadCannotMove>[0] => ({
    meta,
    agentSession: false,
    containerRun: false,
    ...extra,
  })

  it('takes a thread with its own worktree and nothing that stays here', () => {
    assert.equal(whyThreadCannotMove(facts(base)), null)
    assert.equal(whyThreadCannotMove(facts({ ...base, pendingMessages: [] })), null)
  })

  it('refuses everything the plan keeps here', () => {
    const refused = [
      facts(null),
      facts({}),
      facts({ ...base, sideChat: { parentId: 'x' } }),
      facts({ ...base, automation: { id: 'a' } }),
      facts({ ...base, remoteAgentLink: { id: 'r' } }),
      facts({ ...base, cursorAgentIds: ['c'] }),
      facts({ ...base, importedSession: { id: 'i' } }),
      facts({ ...base, pendingMessages: [{ id: 'm' }] }),
      facts(base, { agentSession: true }),
      facts(base, { containerRun: true }),
    ]
    for (const entry of refused) assert.notEqual(whyThreadCannotMove(entry), null)
  })
})
