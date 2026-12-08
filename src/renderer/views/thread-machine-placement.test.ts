import '../../../tests/setup-dom.ts'
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import type {
  CopseMachineView,
  CopseThreadNotice,
  CopseThreadPlacement,
} from '@shared/copse-machines.ts'
import {
  handingThread,
  machineChoices,
  onThreadPlacementsChange,
  onThreadReturned,
  placementLabels,
  refreshThreadPlacements,
  threadMachineMenuEntries,
  threadPlacementOf,
  type PlacementApi,
} from './thread-machine-placement.ts'

function fakeApi(
  placements: CopseThreadPlacement[],
  enabled: boolean,
  options: { model?: string; notices?: CopseThreadNotice[] } = {},
): PlacementApi {
  const refused = (): Promise<never> => Promise.reject(new Error('not in this test'))
  const notices = options.notices ?? []
  return {
    copseMachines: {
      threadPlacements: () => Promise.resolve(placements),
      view: refused,
      moveThread: refused,
      bringThreadBack: refused,
      letThreadGo: refused,
      resume: refused,
      takeThreadNotices: () => Promise.resolve(notices.splice(0, notices.length)),
    },
    settings: {
      get: (key: string) => Promise.resolve(key === 'model' ? options.model : enabled),
    },
  }
}

type Entries = ReturnType<typeof threadMachineMenuEntries>

const labels = (entries: Entries): string[] =>
  entries.flatMap((entry) => ('label' in entry ? [entry.label] : []))

const greyed = (entries: Entries): Array<string | undefined> =>
  entries.flatMap((entry) => ('label' in entry && entry.disabled === true ? [entry.detail] : []))

const at = { x: 0, y: 0, canMutate: true }
const local = { id: 'p1' }
const own = { id: 't1', status: 'idle', worktree: { path: '/w', branch: 'b' } }

/** The thread with some of its meta set, as the window holds it. */
function withMeta(meta: Record<string, unknown>): { id: string } {
  return { ...own, ...meta }
}

function placed(over: Partial<CopseThreadPlacement> = {}): CopseThreadPlacement {
  return {
    projectId: 'p1',
    threadId: 't1',
    hostId: 'copse-machine-a',
    placedAt: 1,
    comingBack: false,
    machine: { id: 'aaaa1111', state: 'running' },
    handing: false,
    ...over,
  }
}

describe('moving a thread to a Copse machine from its menu', () => {
  it('offers a move only with machines on, and only for a project on this computer', async () => {
    await refreshThreadPlacements(fakeApi([], false))
    assert.deepEqual(labels(threadMachineMenuEntries(fakeApi([], false), local, own, at)), [])
    await refreshThreadPlacements(fakeApi([], true))
    const entries = threadMachineMenuEntries(fakeApi([], true), local, own, at)
    assert.deepEqual(labels(entries), ['Move to machine…'])
    assert.deepEqual(greyed(entries), [])
    const ssh = { id: 'p2', sshHost: 'box' }
    assert.deepEqual(labels(threadMachineMenuEntries(fakeApi([], true), ssh, own, at)), [])
    const elsewhere = { ...at, canMutate: false }
    assert.deepEqual(labels(threadMachineMenuEntries(fakeApi([], true), local, own, elsewhere)), [])
  })

  it('greys the move, with main’s reason, for a thread that cannot move or is running', async () => {
    await refreshThreadPlacements(fakeApi([], true))
    const api = fakeApi([], true)
    const bare: { id: string } = { id: 't1' }
    const cases: Array<[{ id: string }, RegExp]> = [
      [bare, /own worktree/],
      [withMeta({ sideChat: { parentThreadId: 't0' } }), /side chat/],
      [withMeta({ automation: { scheduleId: 's' } }), /automation/],
      [withMeta({ remoteAgentLink: { url: 'x' } }), /agent session/],
      [withMeta({ importedSession: { id: 'x' } }), /agent session/],
      [withMeta({ status: 'running' }), /turn to finish/],
    ]
    for (const [thread, reason] of cases) {
      const entries = threadMachineMenuEntries(api, local, thread, at)
      assert.deepEqual(labels(entries), ['Move to machine…'])
      assert.match(greyed(entries)[0] ?? '', reason)
    }
  })

  it('offers bringing a placed thread back, with machines off and from another project too', async () => {
    let heard = 0
    const stop = onThreadPlacementsChange(() => {
      heard += 1
    })
    await refreshThreadPlacements(fakeApi([placed()], false))
    stop()
    assert.equal(heard, 1)
    assert.equal(threadPlacementOf('p1', 't1')?.hostId, 'copse-machine-a')
    assert.equal(threadPlacementOf('p1', 't2'), null)
    const api = fakeApi([placed()], false)
    assert.deepEqual(labels(threadMachineMenuEntries(api, local, own, at)), [
      'Bring back to this computer',
    ])
    assert.deepEqual(
      labels(threadMachineMenuEntries(api, local, own, { ...at, canMutate: false })),
      ['Bring back to this computer'],
    )
    const running = threadMachineMenuEntries(api, local, { ...own, status: 'running' }, at)
    assert.match(greyed(running)[0] ?? '', /turn to finish/)
    await refreshThreadPlacements(fakeApi([], false))
    assert.equal(threadPlacementOf('p1', 't1'), null)
  })

  it('offers letting go of a machine that is gone or stopped, and starting a stopped one', async () => {
    const gone = [placed({ machine: null })]
    await refreshThreadPlacements(fakeApi(gone, true))
    assert.deepEqual(labels(threadMachineMenuEntries(fakeApi(gone, true), local, own, at)), [
      'Bring back to this computer',
      'Let go of the machine…',
    ])
    const stopped = [placed({ machine: { id: 'aaaa1111', state: 'stopped' } })]
    await refreshThreadPlacements(fakeApi(stopped, true))
    assert.deepEqual(labels(threadMachineMenuEntries(fakeApi(stopped, true), local, own, at)), [
      'Bring back to this computer',
      'Start the machine',
      'Let go of the machine…',
    ])
    await refreshThreadPlacements(fakeApi([], true))
  })

  it('greys bringing back and letting go while a hand of the thread is in flight', async () => {
    const handing = [placed({ machine: null, handing: true })]
    await refreshThreadPlacements(fakeApi(handing, true))
    const entries = threadMachineMenuEntries(fakeApi(handing, true), local, own, at)
    assert.deepEqual(labels(entries), ['Bring back to this computer', 'Let go of the machine…'])
    assert.deepEqual(greyed(entries), ['Moving…', 'Moving…'])
    await refreshThreadPlacements(fakeApi([], true))
  })

  it('reads the placements once more when asked while a read is under way', async () => {
    const first = Promise.withResolvers<CopseThreadPlacement[]>()
    const handing = fakeApi([placed({ handing: true })], true)
    const blocked: PlacementApi = {
      ...handing,
      copseMachines: { ...handing.copseMachines, threadPlacements: () => first.promise },
    }
    const reading = refreshThreadPlacements(blocked)
    // The hand ends while the first read is still out: its end is asked for now.
    const after = refreshThreadPlacements(fakeApi([placed()], true))
    const joined = refreshThreadPlacements(fakeApi([placed()], true))
    assert.equal(joined, after)
    first.resolve([placed({ handing: true })])
    await reading
    await after
    assert.equal(handingThread('p1', 't1'), false)
    await refreshThreadPlacements(fakeApi([], true))
  })

  it('greys the move for a model only this computer runs, the thread’s or the default', async () => {
    await refreshThreadPlacements(fakeApi([], true, { model: 'chatgpt-plan:acct#gpt' }))
    const api = fakeApi([], true)
    assert.match(greyed(threadMachineMenuEntries(api, local, own, at))[0] ?? '', /ChatGPT plan/)
    const own2 = { ...own, model: 'claude-sonnet-4-6' }
    assert.deepEqual(greyed(threadMachineMenuEntries(api, local, own2, at)), [])
    await refreshThreadPlacements(fakeApi([], true))
    const plugin = { ...own, model: 'plugin-model:acme:model' }
    assert.match(greyed(threadMachineMenuEntries(api, local, plugin, at))[0] ?? '', /plugin/)
  })

  it('shows once each notice main kept while nobody watched, naming the thread', async () => {
    const notices: CopseThreadNotice[] = [
      { projectId: 'p1', threadId: 't1', title: 'Fix it', text: 'Copse brought this thread back.' },
    ]
    await refreshThreadPlacements(fakeApi([], true, { notices }))
    const shown = [...document.querySelectorAll<HTMLElement>('.toast')]
    assert.deepEqual(
      shown.map((toast) => toast.textContent),
      ['“Fix it”: Copse brought this thread back.'],
    )
    for (const toast of shown) toast.click()
    await refreshThreadPlacements(fakeApi([], true, { notices }))
    assert.equal(document.querySelectorAll('.toast').length, 0)
  })

  it('tells of each thread that stops being placed, so its history is read again', async () => {
    await refreshThreadPlacements(fakeApi([], true))
    const returned: string[] = []
    const off = onThreadReturned(({ projectId, threadId }) => {
      returned.push(`${projectId}/${threadId}`)
    })
    await refreshThreadPlacements(fakeApi([placed(), placed({ threadId: 't2' })], true))
    await refreshThreadPlacements(fakeApi([placed({ threadId: 't2', comingBack: true })], true))
    assert.deepEqual(returned, ['p1/t1'])
    await refreshThreadPlacements(fakeApi([], true))
    off()
    assert.deepEqual(returned, ['p1/t1', 'p1/t2'])
  })

  it('says when a thread is coming back', () => {
    assert.equal(placementLabels(placed()).badge, 'Machine')
    assert.equal(placementLabels(placed({ comingBack: true })).badge, 'Coming back')
    assert.match(placementLabels(placed({ comingBack: true })).chip, /Coming back/)
  })
})

describe('choosing the machine to move to', () => {
  const HOUR = 60 * 60_000
  const machine = (id: string, over: Partial<CopseMachineView> = {}): CopseMachineView => ({
    id,
    provider: 'docker',
    createdAt: 0,
    sshPort: 1,
    hostId: `copse-machine-${id}`,
    state: 'running',
    egressRules: [],
    worker: 'running',
    gateway: 'running',
    ...over,
  })

  it('lists only running machines with more than an hour left, greying one the project uses', () => {
    const now = 10 * HOUR
    const view = {
      machines: [
        machine('aaaa1111', { endsAt: now + 3 * HOUR }),
        machine('bbbb2222', { endsAt: now + HOUR / 2 }),
        machine('cccc3333', { state: 'stopped' }),
        machine('dddd4444'),
      ],
    }
    const choices = machineChoices(view, new Set(['copse-machine-dddd4444']), now, () => {})
    assert.deepEqual(labels(choices), [
      'Copse machine aaaa1111 (Docker)',
      'Copse machine dddd4444 (Docker)',
    ])
    assert.deepEqual(greyed(choices), ['has a thread of this project'])
  })

  it('says why there is nothing to choose', () => {
    const soon = { machines: [machine('bbbb2222', { endsAt: HOUR / 2 })] }
    assert.deepEqual(labels(machineChoices(soon, new Set(), 0, () => {})), [
      'No Copse machine has an hour left',
    ])
    assert.deepEqual(labels(machineChoices({ machines: [] }, new Set(), 0, () => {})), [
      'No Copse machine is running',
    ])
    const noHosts = { machines: [machine('aaaa1111')], threadsMove: false }
    assert.match(
      greyed(machineChoices(noHosts, new Set(), 0, () => {}))[0] ?? '',
      /Run each turn in a background process.*Run an SSH project’s turns on its host/,
    )
  })
})
