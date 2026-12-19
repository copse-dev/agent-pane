import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { SshThreadRefused } from '@shared/ssh-thread-refused.ts'
import { SSH_THREAD_FORKED } from './ssh-worker-seed.ts'
import {
  bringThreadBack,
  bringThreadsBackFrom,
  handOffInFlight,
  letThreadGo,
  moveThreadToHost,
  onThreadHandsChanged,
  type ThreadHandOffDependencies,
} from './thread-hand-off.ts'
import { whyThreadCannotMove } from '@shared/thread-movable.ts'
import { CheckoutCarryRefused } from './thread-checkout-carry.ts'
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
  /** The machine's worker cannot run the thread's turns. */
  cannotRun?: string
  seedFails?: Error
  catchUpFails?: Error | undefined
  /** The machine's events moved on after the copy back. */
  movedOn?: boolean
  leftFiles?: boolean
  /** What happened, in order. */
  steps: string[]
  /** Set busy as the copy lands, as a wake due meanwhile would. */
  busyAfterSeed?: boolean
  carryInFails?: Error
  parkFails?: Error
  recordFails?: Error
  /** What bringing the checkout back tells the user. */
  carriedBack?: string
  carryOutFails?: Error
  /** Where the parked changes stay when they cannot go back. */
  unparkKept?: string
  /** Threads a let-go left on a machine, as `thread@host`. */
  leftOn?: string[]
}

const PROJECT = { id: 'p1', name: 'Project', path: '/projects/p1' }
const CARRIED = {
  workspace: '/w/t1',
  branch: 'work',
  base: 'a'.repeat(40),
  snapshot: 'b'.repeat(40),
}
const CHECKOUT = { ...CARRIED, parked: 'b'.repeat(40) }

function deps(world: World): ThreadHandOffDependencies<string, string> {
  return {
    busyHere: () => world.busy,
    cannotMove: () => Promise.resolve(world.cannotMove ?? null),
    cannotRunOn: () => Promise.resolve(world.cannotRun ?? null),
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
      if (world.recordFails) return Promise.reject(world.recordFails)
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
    forget: (projectId, threadId, leftOn): Promise<void> => {
      world.placements = world.placements.filter(
        (entry) => entry.projectId !== projectId || entry.threadId !== threadId,
      )
      if (leftOn !== undefined) world.leftOn = [...(world.leftOn ?? []), `${threadId}@${leftOn}`]
      world.steps.push(`forget ${threadId}`)
      return Promise.resolve()
    },
    leftOn: (_projectId, threadId, hostId) =>
      world.leftOn?.includes(`${threadId}@${hostId}`) ?? false,
    prepareRoot: (_host, projectId, threadId) =>
      Promise.resolve(`/home/copse/checkouts/${projectId}/${threadId}`),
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
    carryIn: (_host, _project, threadId): Promise<typeof CARRIED> => {
      if (world.carryInFails) return Promise.reject(world.carryInFails)
      world.steps.push(`carry in ${threadId}`)
      return Promise.resolve(CARRIED)
    },
    park: (carried, _projectId, threadId): Promise<string | null> => {
      if (world.parkFails) return Promise.reject(world.parkFails)
      world.steps.push(`park ${threadId}`)
      return Promise.resolve(carried.snapshot)
    },
    unpark: (placed): Promise<string | null> => {
      world.steps.push(`unpark ${placed.threadId}`)
      return Promise.resolve(world.unparkKept ?? null)
    },
    carryOut: (_host, placed): Promise<string> => {
      if (world.carryOutFails) return Promise.reject(world.carryOutFails)
      world.steps.push(`carry out ${placed.threadId}`)
      return Promise.resolve(world.carriedBack ?? '')
    },
    recordCheckout: (projectId, threadId, checkout): Promise<void> => {
      world.placements = world.placements.map((entry) =>
        entry.projectId === projectId && entry.threadId === threadId
          ? { ...entry, checkout }
          : entry,
      )
      world.steps.push(`checkout back ${threadId}`)
      return Promise.resolve()
    },
    clearRoot: (_host, _projectId, threadId): Promise<void> => {
      world.steps.push(`clear ${threadId}`)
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
  it('copies the thread there, holding it here, before recording where it lives', async () => {
    const w = world()
    assert.deepEqual(await moveThreadToHost(deps(w), PROJECT, 't1', 'machine-a'), { ok: true })
    assert.deepEqual(w.steps, [
      'hold t1',
      // A stale copy an earlier let-go left there goes first.
      'retire t1',
      'carry in t1',
      'seed t1 at /home/copse/checkouts/p1/t1',
      'park t1',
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
      'retire t1',
      'carry in t1',
      'retire t1',
      'clear t1',
      'release t1',
    ])
    assert.deepEqual(w.placements, [])
  })

  it('says why the checkout could not go, changing nothing here', async () => {
    const w = world({ carryInFails: new CheckoutCarryRefused('Too large to move.') })
    const moved = await moveThreadToHost(deps(w), PROJECT, 't1', 'machine-a')
    assert.deepEqual(moved, { ok: false, error: 'Too large to move.' })
    assert.deepEqual(w.steps, ['hold t1', 'retire t1', 'retire t1', 'clear t1', 'release t1'])
  })

  it('stays here when parking fails, removing the copy there', async () => {
    const w = world({ parkFails: new CheckoutCarryRefused('The folder changed. Try again.') })
    const moved = await moveThreadToHost(deps(w), PROJECT, 't1', 'machine-a')
    assert.deepEqual(moved, { ok: false, error: 'The folder changed. Try again.' })
    assert.deepEqual(w.placements, [])
    assert.deepEqual(w.steps.slice(-3), ['retire t1', 'clear t1', 'release t1'])
  })

  it('takes the parked changes back when the placement cannot be recorded', async () => {
    const w = world({ recordFails: new Error('disk full') })
    const moved = await moveThreadToHost(deps(w), PROJECT, 't1', 'machine-a')
    assert.equal(moved.ok, false)
    assert.deepEqual(w.steps.slice(-5), [
      'park t1',
      'unpark t1',
      'retire t1',
      'clear t1',
      'release t1',
    ])
    const kept = world({ recordFails: new Error('disk full'), unparkKept: 'Kept under refs/x.' })
    assert.deepEqual(await moveThreadToHost(deps(kept), PROJECT, 't1', 'machine-a'), {
      ok: false,
      error: 'Kept under refs/x.',
    })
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
      'retire t1',
      'carry in t1',
      'seed t1 at /home/copse/checkouts/p1/t1',
      'retire t1',
      'clear t1',
      'release t1',
    ])
    assert.deepEqual(w.placements, [])
  })

  it('refuses a thread whose turns the machine cannot run, before anything is copied', async () => {
    const why =
      'This thread cannot run on that machine, because its model signs in with ChatGPT. It stays on this computer.'
    const w = world({ cannotRun: why })
    assert.deepEqual(await moveThreadToHost(deps(w), PROJECT, 't1', 'machine-a'), {
      ok: false,
      error: why,
    })
    assert.deepEqual(w.steps, [])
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
      'settle t1',
      'carry out t1',
      'checkout back t1',
      'retire t1 at h',
      'clear t1',
      'forget t1',
    ])
    assert.deepEqual(w.placements, [])
  })

  it('says what came back, and does not bring the checkout back twice when run again', async () => {
    const w = { ...placed(), carriedBack: 'From the machine: 1 commit on work.', held: false }
    // The machine's copy cannot be removed this time.
    w.movedOn = true
    assert.equal((await bringThreadBack(deps(w), 'p1', 't1')).ok, false)
    assert.deepEqual(w.placements[0]?.checkout?.back, {
      notice: 'From the machine: 1 commit on work.',
    })
    w.movedOn = false
    w.steps = []
    assert.deepEqual(await bringThreadBack(deps(w), 'p1', 't1'), {
      ok: true,
      notice: 'From the machine: 1 commit on work.',
    })
    assert.ok(!w.steps.includes('carry out t1'))
    assert.deepEqual(w.placements, [])
  })

  it('stays coming back when the checkout cannot be brought back', async () => {
    const w = { ...placed(), carryOutFails: new Error('connection lost') }
    assert.equal((await bringThreadBack(deps(w), 'p1', 't1')).ok, false)
    assert.equal(w.placements[0]?.phase, 'coming-back')
    assert.equal(w.placements.at(0)?.checkout?.back, undefined, 'not recorded as back')
    assert.ok(!w.steps.some((step) => step.startsWith('retire')))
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
    const [outcome] = await bringThreadsBackFrom(deps(w), 'machine-a', { letGo: true })
    assert.equal(outcome?.letGo, true)
    assert.equal(outcome.result.ok, false)
    assert.deepEqual(w.placements, [])
    assert.deepEqual(w.steps, ['unpark t1', 'forget t1'])
  })

  it('goes on to the next thread when one cannot be forgotten', async () => {
    const w = world({
      placements: [
        {
          projectId: 'p1',
          threadId: 't1',
          hostId: 'machine-a',
          root: '/r1',
          placedAt: 1,
          phase: 'placed',
        },
        {
          projectId: 'p1',
          threadId: 't2',
          hostId: 'machine-a',
          root: '/r2',
          placedAt: 1,
          phase: 'placed',
        },
      ],
    })
    const base = deps(w)
    const outcomes = await bringThreadsBackFrom(
      {
        ...base,
        forget: (projectId, threadId, leftOn): Promise<void> =>
          threadId === 't1'
            ? Promise.reject(new Error('could not strip'))
            : base.forget(projectId, threadId, leftOn),
      },
      'machine-a',
      { letGo: true },
    )
    assert.deepEqual(
      outcomes.map((outcome) => [outcome.threadId, outcome.result.ok, outcome.letGo]),
      [
        ['t1', false, false],
        ['t2', true, false],
      ],
    )
    assert.deepEqual(
      w.placements.map((entry) => entry.threadId),
      ['t1'],
    )
  })

  it('only finishes moves back a crash left when asked to', async () => {
    const w = placed()
    await bringThreadsBackFrom(deps(w), null, { letGo: false, onlyComingBack: true })
    assert.equal(w.placements.length, 1)
    assert.deepEqual(w.steps, [])
  })
})

describe('one hand of a thread at a time', () => {
  const placedWorld = (): World =>
    world({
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

  /** Hold the first copy back until `open` runs, as a slow machine would. */
  function gated(w: World): { deps: ThreadHandOffDependencies<string, string>; open: () => void } {
    const base = deps(w)
    let open = (): void => undefined
    const gate = new Promise<void>((resolve) => {
      open = resolve
    })
    let first = true
    return {
      deps: {
        ...base,
        catchUp: async (host, projectId, threadId): Promise<{ size: number; hash: string }> => {
          if (first) {
            first = false
            await gate
          }
          return base.catchUp(host, projectId, threadId)
        },
      },
      open,
    }
  }

  it('runs a second bring-back only once the first is done, and it finds nothing to do', async () => {
    const w = placedWorld()
    const { deps: slow, open } = gated(w)
    const first = bringThreadBack(slow, 'p1', 't1')
    const second = bringThreadBack(slow, 'p1', 't1')
    const letGo = letThreadGo(slow, 'p1', 't1')
    await Promise.resolve()
    assert.equal(handOffInFlight('p1', 't1'), true)
    assert.equal(handOffInFlight('p1', 't2'), false)
    open()
    assert.deepEqual(await Promise.all([first, second, letGo]), [
      { ok: true },
      { ok: true },
      { ok: true },
    ])
    // One fence, one copy back and one removal: the second hand saw the thread here.
    assert.deepEqual(w.steps, [
      'coming-back t1',
      'fence t1',
      'catch up t1',
      'settle t1',
      'retire t1 at h',
      'forget t1',
    ])
    assert.equal(handOffInFlight('p1', 't1'), false)
  })

  it('tells listeners when a hand starts and when it ends, whoever started it', async () => {
    const w = placedWorld()
    const { deps: slow, open } = gated(w)
    const heard: boolean[] = []
    const stop = onThreadHandsChanged(() => {
      heard.push(handOffInFlight('p1', 't1'))
    })
    try {
      // As main brings a thread back on its own at launch.
      const back = bringThreadsBackFrom(slow, null, { letGo: false })
      await Promise.resolve()
      assert.deepEqual(heard, [true])
      open()
      await back
      assert.deepEqual(heard, [true, false])
    } finally {
      stop()
    }
  })

  it('makes a machine going away wait for a bring-back already running', async () => {
    const w = placedWorld()
    const { deps: slow, open } = gated(w)
    const byMenu = bringThreadBack(slow, 'p1', 't1')
    const going = bringThreadsBackFrom(slow, 'machine-a', { letGo: true })
    open()
    assert.deepEqual(await byMenu, { ok: true })
    assert.deepEqual(await going, [
      { projectId: 'p1', threadId: 't1', hostId: 'machine-a', result: { ok: true }, letGo: false },
    ])
    assert.equal(w.steps.filter((step) => step === 'fence t1').length, 1)
  })

  it('goes on after a hand that failed', async () => {
    const w: World = { ...placedWorld(), catchUpFails: new Error('cut short') }
    const failed = bringThreadBack(deps(w), 'p1', 't1')
    const after = letThreadGo(deps(w), 'p1', 't1')
    assert.equal((await failed).ok, false)
    assert.deepEqual(await after, { ok: true })
    assert.deepEqual(w.placements, [])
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
          checkout: CHECKOUT,
        },
      ],
    })
    assert.equal((await letThreadGo(deps({ ...w, busy: true }), 'p1', 't1')).ok, false)
    assert.deepEqual(await letThreadGo(deps(w), 'p1', 't1'), { ok: true })
    assert.deepEqual(w.steps, ['unpark t1', 'forget t1'])
    assert.deepEqual(w.placements, [])
    assert.deepEqual(await letThreadGo(deps(w), 'p1', 't1'), { ok: true })
  })

  it('says where the parked changes stay when they cannot go back', async () => {
    const w = world({
      unparkKept: 'Kept under refs/copse/parked/t1.',
      placements: [
        {
          projectId: 'p1',
          threadId: 't1',
          hostId: 'machine-a',
          root: '/r',
          placedAt: 1,
          phase: 'placed',
          checkout: CHECKOUT,
        },
      ],
    })
    assert.deepEqual(await letThreadGo(deps(w), 'p1', 't1'), {
      ok: true,
      notice: 'Kept under refs/copse/parked/t1.',
    })
    assert.deepEqual(w.placements, [])
  })

  it('moves the thread again to another machine, never over what the let-go left there', async () => {
    const w = world({
      placements: [
        {
          projectId: 'p1',
          threadId: 't1',
          hostId: 'machine-a',
          root: '/r',
          placedAt: 1,
          phase: 'placed',
          checkout: CHECKOUT,
        },
      ],
    })
    assert.deepEqual(await letThreadGo(deps(w), 'p1', 't1'), { ok: true })
    w.steps = []
    const again = await moveThreadToHost(deps(w), PROJECT, 't1', 'machine-a')
    assert.ok(!again.ok)
    assert.match(again.error, /stays there.*another Copse machine/)
    assert.deepEqual(w.steps, [])
    assert.deepEqual(await moveThreadToHost(deps(w), PROJECT, 't1', 'machine-b'), { ok: true })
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
