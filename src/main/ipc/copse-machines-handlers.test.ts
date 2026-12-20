import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type {
  MachineRecord,
  ScalewayMachineSettings,
  ScalewayStartPin,
} from '../services/copse-machines/machines.ts'
import type { ThreadHandOffRunner } from '../services/ssh-worker/thread-hand-off.ts'
import {
  BRING_BACK_BEFORE_END_MS,
  type ThreadHandOffNotice,
  type ThreadPlacement,
} from '../services/ssh-worker/thread-placements.ts'
import {
  createCopseMachinesHandlers,
  localProject,
  SWEEP_EVERY_MS,
  type CopseMachineConfirmation,
  type CopseMachineThreadDependencies,
  type CopseMachinesHandlers,
  type CopseMachinesService,
} from './copse-machines-handlers.ts'

const ID = 'abcd1234'

const RECORD: MachineRecord = {
  id: ID,
  provider: 'docker',
  createdAt: 1_000,
  sshPort: 40123,
  hostId: `copse-machine-${ID}`,
  state: 'running',
  egressRules: ['github.com:443'],
  idleMinutes: 240,
  endsAt: 90_000_000,
}

const SCALEWAY_ID = 'scal1234'

const SCALEWAY_RECORD: MachineRecord = {
  ...RECORD,
  id: SCALEWAY_ID,
  provider: 'scaleway',
  hostId: `copse-machine-${SCALEWAY_ID}`,
  state: 'stopped',
  scaleway: { zone: 'fr-par-2', commercialType: 'DEV1-S', hourlyPrice: 0.0105 },
}

const PROJECT_A: ScalewayMachineSettings = {
  projectId: '11111111-1111-4111-8111-111111111111',
  zone: 'fr-par-2',
  commercialType: 'DEV1-S',
}
const PROJECT_B: ScalewayMachineSettings = {
  ...PROJECT_A,
  projectId: '22222222-2222-4222-8222-222222222222',
}
const SECRET = '33333333-3333-4333-8333-333333333333'

interface Setup {
  enabled?: boolean
  docker?: boolean
  confirm?: boolean
  fail?: string
  records?: MachineRecord[]
  sweepFails?: boolean
  orphansFail?: boolean
  threads?: CopseMachineThreadDependencies
  now?: number
  /** Threads placed on machines, for handlers given the hand-off. */
  placed?: ThreadPlacement[]
  /** Runs while the native dialog is open, as another window's IPC could. */
  whileAsked?: (scaleway: {
    settings: ScalewayMachineSettings | null
    keyId: string | null
  }) => void
}

/** Handlers over an in-memory service that records each call it gets. */
function setup(options: Setup = {}): {
  handlers: CopseMachinesHandlers<string>
  calls: string[]
  asked: Array<{ sender: string; options: CopseMachineConfirmation }>
  setEnabled: (on: boolean) => void
  scaleway: { settings: ScalewayMachineSettings | null; keyId: string | null }
} {
  let enabled = options.enabled ?? true
  const calls: string[] = []
  const asked: Array<{ sender: string; options: CopseMachineConfirmation }> = []
  const records = options.records ?? [RECORD]
  // What is saved: a project and a digest of the key, as `scalewayState` names them.
  const scaleway: { settings: ScalewayMachineSettings | null; keyId: string | null } = {
    settings: PROJECT_A,
    keyId: 'key-a',
  }
  const currentPin = (): ScalewayStartPin => {
    if (scaleway.settings === null || scaleway.keyId === null)
      throw new Error('No Scaleway project')
    return { ...scaleway.settings, keyId: scaleway.keyId }
  }
  const act = (name: string): Promise<void> => {
    calls.push(name)
    return options.fail === undefined ? Promise.resolve() : Promise.reject(new Error(options.fail))
  }
  const service: CopseMachinesService = {
    list: () => records,
    status: () =>
      Promise.resolve(
        records.map((record) => ({ ...record, worker: 'running', gateway: 'running' })),
      ),
    orphans: () =>
      options.orphansFail === true
        ? Promise.reject(new Error('Scaleway GET failed (401): revoked'))
        : Promise.resolve(['orphan0001']),
    start: (provider, pin) => {
      if (provider !== 'scaleway') return act('start').then(() => RECORD)
      calls.push(`start:scaleway:${JSON.stringify(pin)}`)
      // The service's own check: start only with what the user was asked about.
      if (JSON.stringify(pin) !== JSON.stringify(currentPin())) {
        return Promise.reject(new Error('The Scaleway settings changed while you were asked'))
      }
      return Promise.resolve(SCALEWAY_RECORD)
    },
    stop: (id) => act(`stop:${id}`),
    resume: (id) => act(`resume:${id}`),
    teardown: (id) => act(`teardown:${id}`),
    refusals: (id) =>
      act(`refusals:${id}`).then(() => [
        { target: 'example.com:443', reason: 'no rule', at: '2026-01-01T00:00:00Z' },
      ]),
    allow: (id, rule) => act(`allow:${id}:${rule}`),
    disallow: (id, rule) => act(`disallow:${id}:${rule}`),
    scalewaySettings: () =>
      scaleway.settings === null
        ? null
        : { ...scaleway.settings, hasSecretKey: scaleway.keyId !== null },
    scalewayQuote: () => Promise.resolve({ ...currentPin(), hourlyPrice: 0.0105 }),
    scalewayState: () => ({ ...scaleway }),
    checkScalewaySettings: (settings, secretKey) => {
      const known = [PROJECT_A, PROJECT_B].find((each) => each.projectId === settings.projectId)
      if (known === undefined) throw new Error('Not a Scaleway project id')
      const key = secretKey?.trim() ?? ''
      return key === ''
        ? { settings: known, secretKey: null, keyId: scaleway.keyId }
        : { settings: known, secretKey: key, keyId: `key-${key}` }
    },
    setScalewaySettings: (settings, secretKey) => {
      calls.push(`set-scaleway:${settings.projectId}:${secretKey ?? ''}`)
    },
    forget: (id) => act(`forget:${id}`),
    sweepExpired: (sweepOptions) => {
      calls.push(sweepOptions?.recordsOnly === true ? 'sweep:records' : 'sweep')
      return options.sweepFails === true
        ? Promise.reject(new Error('Scaleway unreachable'))
        : Promise.resolve([])
    },
  }
  const placed = options.placed
  const threads: CopseMachineThreadDependencies | undefined =
    placed === undefined
      ? options.threads
      : {
          handOff: () => null,
          busyHere: () => false,
          projects: () => [],
          placements: () => placed,
          forget: () => Promise.resolve(),
          unpark: () => Promise.resolve(null),
          handing: () => false,
          takeNotices: () => Promise.resolve([]),
          threadTitle: () => Promise.resolve(null),
          log: () => undefined,
          moveConsents: () => [],
          updateMoveConsents: () => Promise.resolve(),
        }
  const handlers = createCopseMachinesHandlers<string>({
    enabled: () => enabled,
    service: () => service,
    dockerReachable: () => Promise.resolve(options.docker ?? true),
    confirm: (sender, confirmation) => {
      asked.push({ sender, options: confirmation })
      options.whileAsked?.(scaleway)
      return Promise.resolve(options.confirm ?? true)
    },
    ...(threads === undefined ? {} : { threads }),
    ...(options.now === undefined ? {} : { now: (): number => options.now ?? 0 }),
  })
  return {
    handlers,
    calls,
    asked,
    setEnabled: (on): void => {
      enabled = on
    },
    scaleway,
  }
}

describe('Copse machines IPC handlers', () => {
  it('still lists recorded machines while the switch is off, without asking Docker', async () => {
    const { handlers } = setup({ enabled: false, docker: true })
    assert.deepEqual(await handlers.view(), {
      enabled: false,
      docker: false,
      machines: [{ ...RECORD, worker: null, gateway: null }],
      orphans: [],
      scaleway: null,
    })
  })

  it('lists Docker records without container state when Docker is down', async () => {
    const { handlers, calls } = setup({ docker: false })
    assert.deepEqual(await handlers.view(), {
      enabled: true,
      docker: false,
      machines: [{ ...RECORD, worker: null, gateway: null }],
      orphans: [],
      scaleway: { ...PROJECT_A, hasSecretKey: true },
    })
    assert.deepEqual(calls, ['sweep'])
  })

  it('still reads a Scaleway machine state when Docker is down', async () => {
    const { handlers } = setup({ docker: false, records: [SCALEWAY_RECORD] })
    const view = await handlers.view()
    assert.deepEqual(view.machines, [{ ...SCALEWAY_RECORD, worker: 'running', gateway: 'running' }])
  })

  it('reports live container state and orphans when Docker answers', async () => {
    const { handlers } = setup()
    assert.deepEqual(await handlers.view(), {
      enabled: true,
      docker: true,
      machines: [{ ...RECORD, worker: 'running', gateway: 'running' }],
      orphans: ['orphan0001'],
      scaleway: { ...PROJECT_A, hasSecretKey: true },
    })
  })

  it('still lists the machines when looking for orphans fails, as offline or with a revoked key', async () => {
    const { handlers } = setup({ orphansFail: true, sweepFails: true })
    assert.deepEqual(await handlers.view(), {
      enabled: true,
      docker: true,
      machines: [{ ...RECORD, worker: 'running', gateway: 'running' }],
      orphans: [],
      scaleway: { ...PROJECT_A, hasSecretKey: true },
    })
  })

  it('starts, stops and resumes a machine', async () => {
    const { handlers, calls } = setup()
    assert.deepEqual(await handlers.start('sender-1'), { ok: true })
    assert.deepEqual(await handlers.stop(ID), { ok: true })
    assert.deepEqual(await handlers.resume('sender-1', ID), { ok: true })
    assert.deepEqual(calls, ['start', `stop:${ID}`, `resume:${ID}`])
  })

  it('returns the service error from start, stop and resume', async () => {
    const { handlers } = setup({ fail: 'docker exploded' })
    const failed = { ok: false, error: 'docker exploded' }
    assert.deepEqual(await handlers.start('sender-1'), failed)
    assert.deepEqual(await handlers.stop(ID), failed)
    assert.deepEqual(await handlers.resume('sender-1', ID), failed)
  })

  it('caps a long error at 500 characters', async () => {
    const { handlers } = setup({ fail: 'x'.repeat(600) })
    assert.deepEqual(await handlers.start('sender-1'), { ok: false, error: 'x'.repeat(500) })
  })

  it('refuses lifecycle changes while the switch is off', async () => {
    const { handlers, calls, setEnabled } = setup({ enabled: false })
    const off = {
      ok: false,
      error: 'Copse machines are off. Turn them on in Settings → Experimental.',
    }
    assert.deepEqual(await handlers.start('sender-1'), off)
    assert.deepEqual(await handlers.stop(ID), off)
    assert.deepEqual(await handlers.resume('sender-1', ID), off)
    assert.deepEqual(calls, [])
    setEnabled(true)
    assert.deepEqual(await handlers.start('sender-1'), { ok: true })
  })

  it('leaves the machine alone when teardown is declined', async () => {
    const { handlers, calls, asked } = setup({ confirm: false })
    assert.deepEqual(await handlers.teardown('sender-1', ID), { ok: false, error: 'declined' })
    assert.deepEqual(calls, [])
    const [ask] = asked
    assert.equal(asked.length, 1)
    assert.ok(ask)
    assert.equal(ask.sender, 'sender-1')
    assert.equal(ask.options.title, 'Tear down this Copse machine?')
    assert.equal(ask.options.approveLabel, 'Tear down')
    assert.ok(ask.options.detail.includes(`copse-m-${ID}-worker`))
  })

  it('tears down once confirmed, even with the switch off', async () => {
    const { handlers, calls } = setup({ enabled: false, confirm: true })
    assert.deepEqual(await handlers.teardown('sender-1', ID), { ok: true })
    assert.deepEqual(calls, [`teardown:${ID}`])
  })

  it('returns the service error from a confirmed teardown', async () => {
    const { handlers } = setup({ fail: 'gone' })
    assert.deepEqual(await handlers.teardown('sender-1', ID), { ok: false, error: 'gone' })
  })

  it('refuses a bad rule, an unknown machine or the switch off before asking', async () => {
    const bad = setup()
    assert.deepEqual(await bad.handlers.allow('sender-1', ID, 'not a rule'), {
      ok: false,
      error: 'Egress rule must be host:port or *.suffix:port, got "not a rule"',
    })

    const unknown = setup()
    assert.deepEqual(await unknown.handlers.allow('sender-1', 'zzzz9999', 'example.com:443'), {
      ok: false,
      error: 'No such Copse machine.',
    })

    const off = setup({ enabled: false })
    assert.deepEqual(await off.handlers.allow('sender-1', ID, 'example.com:443'), {
      ok: false,
      error: 'Copse machines are off. Turn them on in Settings → Experimental.',
    })

    for (const each of [bad, unknown, off]) {
      assert.deepEqual(each.asked, [])
      assert.deepEqual(each.calls, [])
    }
  })

  it('does not widen egress when allow is declined', async () => {
    const { handlers, calls, asked } = setup({ confirm: false })
    assert.deepEqual(await handlers.allow('sender-1', ID, 'example.com:443'), {
      ok: false,
      error: 'declined',
    })
    assert.equal(asked.length, 1)
    assert.deepEqual(calls, [])
  })

  it('names the normalised rule in the dialog and saves it once confirmed', async () => {
    const { handlers, calls, asked } = setup({ confirm: true })
    assert.deepEqual(await handlers.allow('sender-1', ID, '  *.Example.COM:8443 '), { ok: true })
    const [ask] = asked
    assert.equal(asked.length, 1)
    assert.ok(ask)
    assert.equal(ask.sender, 'sender-1')
    assert.equal(ask.options.title, `Let Copse machine ${ID} reach *.example.com:8443?`)
    assert.equal(ask.options.approveLabel, 'Allow')
    assert.deepEqual(calls, [`allow:${ID}:*.example.com:8443`])
  })

  it('returns the service error from a confirmed allow', async () => {
    const { handlers } = setup({ fail: 'gateway down' })
    assert.deepEqual(await handlers.allow('sender-1', ID, 'example.com:443'), {
      ok: false,
      error: 'gateway down',
    })
  })

  it('disallows a rule without asking, and reports its errors', async () => {
    const ok = setup()
    assert.deepEqual(await ok.handlers.disallow(ID, 'example.com:443'), { ok: true })
    assert.deepEqual(ok.calls, [`disallow:${ID}:example.com:443`])
    assert.deepEqual(ok.asked, [])

    const failing = setup({ fail: 'No such Copse machine' })
    assert.deepEqual(await failing.handlers.disallow(ID, 'example.com:443'), {
      ok: false,
      error: 'No such Copse machine',
    })
  })

  it('lists refusals, and returns none when they cannot be read', async () => {
    const { handlers } = setup()
    assert.deepEqual(await handlers.refusals(ID), [
      { target: 'example.com:443', reason: 'no rule', at: '2026-01-01T00:00:00Z' },
    ])
    assert.deepEqual(await setup({ fail: 'unreadable log' }).handlers.refusals(ID), [])
    assert.deepEqual(await setup({ enabled: false }).handlers.refusals(ID), [])
  })

  it('starts a Scaleway machine pinned to the quote the dialog named', async () => {
    const { handlers, calls, asked } = setup({ confirm: true })
    assert.deepEqual(await handlers.start('sender-1', 'scaleway'), { ok: true })
    const [ask] = asked
    assert.ok(ask)
    assert.equal(ask.sender, 'sender-1')
    assert.equal(ask.options.title, 'Start a DEV1-S in fr-par-2?')
    assert.ok(ask.options.detail.includes(PROJECT_A.projectId))
    assert.deepEqual(calls, [`start:scaleway:${JSON.stringify({ ...PROJECT_A, keyId: 'key-a' })}`])
  })

  it('starts nothing when the Scaleway start is declined', async () => {
    const { handlers, calls } = setup({ confirm: false })
    assert.deepEqual(await handlers.start('sender-1', 'scaleway'), {
      ok: false,
      error: 'declined',
    })
    assert.deepEqual(calls, [])
  })

  it('refuses a Scaleway start whose settings changed while the dialog was open', async () => {
    const { handlers, calls } = setup({
      confirm: true,
      whileAsked: (scaleway) => {
        scaleway.settings = PROJECT_B
      },
    })
    assert.deepEqual(await handlers.start('sender-1', 'scaleway'), {
      ok: false,
      error: 'The Scaleway settings changed while you were asked',
    })
    // The start carried the project the user approved, not the one saved since.
    assert.deepEqual(calls, [`start:scaleway:${JSON.stringify({ ...PROJECT_A, keyId: 'key-a' })}`])
  })

  it('refuses a Scaleway start while the switch is off, without asking', async () => {
    const { handlers, asked } = setup({ enabled: false })
    const result = await handlers.start('sender-1', 'scaleway')
    assert.equal(result.ok, false)
    assert.deepEqual(asked, [])
  })

  it('saves a zone or size change without asking', async () => {
    const { handlers, calls, asked } = setup()
    assert.deepEqual(await handlers.setScaleway('sender-1', PROJECT_A, undefined), { ok: true })
    assert.deepEqual(asked, [])
    assert.deepEqual(calls, [`set-scaleway:${PROJECT_A.projectId}:`])
  })

  it('asks before a new project or key, and saves nothing when declined', async () => {
    const { handlers, calls, asked } = setup({ confirm: false })
    assert.deepEqual(await handlers.setScaleway('sender-1', PROJECT_B, undefined), {
      ok: false,
      error: 'declined',
    })
    assert.deepEqual(
      asked.map((ask) => ask.options.title),
      [`Use Scaleway project ${PROJECT_B.projectId} for Copse machines?`],
    )
    assert.deepEqual(await handlers.setScaleway('sender-1', PROJECT_A, SECRET), {
      ok: false,
      error: 'declined',
    })
    assert.equal(asked.length, 2)
    assert.deepEqual(calls, [])
  })

  it('saves a new project once confirmed', async () => {
    const { handlers, calls, asked } = setup({ confirm: true })
    assert.deepEqual(await handlers.setScaleway('sender-1', PROJECT_B, SECRET), { ok: true })
    assert.equal(asked.length, 1)
    assert.deepEqual(calls, [`set-scaleway:${PROJECT_B.projectId}:${SECRET}`])
  })

  it('saves nothing when the settings changed while the save was asked', async () => {
    const { handlers, calls } = setup({
      confirm: true,
      whileAsked: (scaleway) => {
        scaleway.keyId = 'key-other'
      },
    })
    assert.deepEqual(await handlers.setScaleway('sender-1', PROJECT_B, undefined), {
      ok: false,
      error: 'The Scaleway settings changed while you were asked, so nothing was saved.',
    })
    assert.deepEqual(calls, [])
  })

  it('returns a bad settings save as an error, without asking', async () => {
    const { handlers, asked } = setup()
    const bad = { ...PROJECT_A, projectId: 'not-a-project' }
    assert.deepEqual(await handlers.setScaleway('sender-1', bad, undefined), {
      ok: false,
      error: 'Not a Scaleway project id',
    })
    assert.deepEqual(asked, [])
  })

  it('asks before powering a stopped Scaleway machine back on', async () => {
    const declined = setup({ confirm: false, records: [SCALEWAY_RECORD] })
    assert.deepEqual(await declined.handlers.resume('sender-1', SCALEWAY_ID), {
      ok: false,
      error: 'declined',
    })
    assert.deepEqual(declined.calls, [])
    assert.deepEqual(
      declined.asked.map((ask) => [ask.options.title, ask.options.approveLabel]),
      [['Power this Scaleway machine (DEV1-S in fr-par-2) back on?', 'Power on']],
    )

    const confirmed = setup({ confirm: true, records: [SCALEWAY_RECORD] })
    assert.deepEqual(await confirmed.handlers.resume('sender-1', SCALEWAY_ID), { ok: true })
    assert.deepEqual(confirmed.calls, [`resume:${SCALEWAY_ID}`])
  })

  it('resumes a Docker machine without asking', async () => {
    const { handlers, asked } = setup()
    assert.deepEqual(await handlers.resume('sender-1', ID), { ok: true })
    assert.deepEqual(asked, [])
  })

  it('names the Scaleway server and zone when asking to tear it down', async () => {
    const { handlers, asked } = setup({ confirm: false, records: [SCALEWAY_RECORD] })
    await handlers.teardown('sender-1', SCALEWAY_ID)
    const [ask] = asked
    assert.ok(ask)
    assert.ok(
      ask.options.detail.includes(
        `Scaleway server copse-m-${SCALEWAY_ID} in fr-par-2, with its volume and IP`,
      ),
    )
  })

  it('sweeps fully with the switch on, with it off only recorded Scaleway machines or placed threads, and swallows a failure', async () => {
    const off = setup({ enabled: false })
    await off.handlers.sweep()
    assert.deepEqual(off.calls, [])
    // A Scaleway machine left from before the switch went off still bills.
    const offWithVm = setup({ enabled: false, records: [SCALEWAY_RECORD] })
    await offWithVm.handlers.sweep()
    assert.deepEqual(offWithVm.calls, ['sweep:records'])
    // A thread on a Docker machine still comes back before its end time.
    const offWithThread = setup({
      enabled: false,
      placed: [
        {
          projectId: 'here',
          threadId: 't1',
          hostId: RECORD.hostId,
          root: '/home/copse/checkouts/here/t1',
          placedAt: 5,
          phase: 'placed',
        },
      ],
    })
    await offWithThread.handlers.sweep()
    assert.deepEqual(offWithThread.calls, ['sweep:records'])

    const on = setup({ sweepFails: true })
    await on.handlers.sweep()
    assert.deepEqual(on.calls, ['sweep'])
  })

  it('forgets a Scaleway machine only once asked, naming the server and project to delete', async () => {
    const record: MachineRecord = {
      ...SCALEWAY_RECORD,
      scaleway: { ...SCALEWAY_RECORD.scaleway, projectId: PROJECT_A.projectId },
    }
    const declined = setup({ records: [record], confirm: false })
    assert.deepEqual(await declined.handlers.forget('main', SCALEWAY_ID), {
      ok: false,
      error: 'declined',
    })
    assert.deepEqual(declined.calls, [])
    assert.match(declined.asked[0]?.options.title ?? '', /Forget Copse machine scal1234/)
    assert.match(
      declined.asked[0]?.options.detail ?? '',
      new RegExp(
        `copse-m-${SCALEWAY_ID} in fr-par-2, in Scaleway project ${PROJECT_A.projectId},.*console`,
      ),
    )

    const { handlers, calls } = setup({ records: [record] })
    assert.deepEqual(await handlers.forget('main', SCALEWAY_ID), { ok: true })
    assert.deepEqual(calls, [`forget:${SCALEWAY_ID}`])
  })

  it('does not forget a Docker machine, which Tear down can always remove', async () => {
    const { handlers, calls, asked } = setup()
    const result = await handlers.forget('main', ID)
    assert.equal(result.ok, false)
    assert.deepEqual(calls, [])
    assert.deepEqual(asked, [])
  })
})

describe('moving threads to a machine and back (R10)', () => {
  const PLACED: ThreadPlacement = {
    projectId: 'here',
    threadId: 't1',
    hostId: 'copse-machine-abcd1234',
    root: '/home/copse/checkouts/here/t1',
    placedAt: 5,
    phase: 'coming-back',
  }

  function threadSetup(
    options: {
      enabled?: boolean
      running?: boolean
      confirm?: boolean
      busy?: boolean
      cannot?: string
      records?: MachineRecord[]
      now?: number
    } = {},
  ): {
    handlers: CopseMachinesHandlers<string>
    calls: string[]
    asked: Array<{ sender: string; options: CopseMachineConfirmation }>
    placements: ThreadPlacement[]
    consents: string[]
  } {
    const placements: ThreadPlacement[] = [PLACED]
    const consents: string[] = []
    let calls: string[] = []
    const notices: ThreadHandOffNotice[] = [
      { projectId: 'here', threadId: 't1', text: 'Brought back.', at: 1 },
      { projectId: 'here', threadId: 't9', text: 'Let go.', at: 2 },
    ]
    const runner: ThreadHandOffRunner = {
      move: (project, threadId, hostId) => {
        calls.push(`move:${project.id}:${threadId}:${hostId}`)
        return Promise.resolve({ ok: true })
      },
      bringBack: (projectId, threadId) => {
        calls.push(`back:${projectId}:${threadId}`)
        return Promise.resolve({ ok: true })
      },
      whyNot: () => Promise.resolve(options.cannot ?? null),
    }
    const made = setup({
      enabled: options.enabled ?? true,
      confirm: options.confirm ?? true,
      records: options.records ?? [RECORD],
      now: options.now ?? 1_000_000,
      threads: {
        handOff: () => (options.running === false ? null : runner),
        busyHere: () => options.busy === true,
        projects: () => [
          { id: 'here', name: 'Here', path: '/a' },
          { id: 'ssh', name: 'SSH', path: '/b', sshHost: 'box' },
        ],
        placements: () => placements,
        forget: (projectId, threadId): Promise<void> => {
          calls.push(`forget:${projectId}:${threadId}`)
          placements.splice(0, placements.length)
          return Promise.resolve()
        },
        moveConsents: () => consents,
        updateMoveConsents: (update): Promise<void> => {
          consents.splice(0, consents.length, ...update(consents))
          return Promise.resolve()
        },
        unpark: (placed): Promise<string | null> => {
          calls.push(`unpark:${placed.threadId}`)
          return Promise.resolve(null)
        },
        handing: (_projectId, threadId) => threadId === 't1',
        takeNotices: () => {
          const taken = notices.splice(0, notices.length)
          return Promise.resolve(taken)
        },
        threadTitle: (_projectId, threadId) => Promise.resolve(threadId === 't1' ? 'Fix it' : null),
        log: () => undefined,
      },
    })
    calls = made.calls
    return {
      handlers: made.handlers,
      calls,
      asked: made.asked,
      placements,
      consents,
    }
  }

  it('lists placed threads with the switch off, saying which are coming back', () => {
    const { handlers } = threadSetup({ enabled: false })
    assert.deepEqual(handlers.threadPlacements(), [
      {
        projectId: 'here',
        threadId: 't1',
        hostId: 'copse-machine-abcd1234',
        placedAt: 5,
        comingBack: true,
        machine: { id: ID, state: 'running' },
        handing: true,
      },
    ])
    const gone = threadSetup({ records: [] })
    assert.equal(gone.handlers.threadPlacements()[0]?.machine, null)
  })

  it('gives the window each notice kept for a thread once, with its title, with the switch off too', async () => {
    const { handlers } = threadSetup({ enabled: false })
    assert.deepEqual(await handlers.takeThreadNotices(), [
      { projectId: 'here', threadId: 't1', title: 'Fix it', text: 'Brought back.' },
      { projectId: 'here', threadId: 't9', title: null, text: 'Let go.' },
    ])
    assert.deepEqual(await handlers.takeThreadNotices(), [])
  })

  it('moves only a local project’s thread, and only with the switch on', async () => {
    const { handlers, calls } = threadSetup()
    assert.deepEqual(await handlers.moveThread('win', 'here', 't2', 'copse-machine-abcd1234'), {
      ok: true,
    })
    assert.equal(
      (await handlers.moveThread('win', 'ssh', 't2', 'copse-machine-abcd1234')).ok,
      false,
    )
    assert.equal(
      (await handlers.moveThread('win', 'gone', 't2', 'copse-machine-abcd1234')).ok,
      false,
    )
    assert.deepEqual(calls, ['move:here:t2:copse-machine-abcd1234'])
    const off = threadSetup({ enabled: false })
    assert.equal(
      (await off.handlers.moveThread('win', 'here', 't2', 'copse-machine-abcd1234')).ok,
      false,
    )
    assert.deepEqual(off.calls, [])
  })

  it('asks natively before the first move to each machine, and again after its teardown', async () => {
    const declined = threadSetup({ confirm: false })
    assert.deepEqual(await declined.handlers.moveThread('win', 'here', 't2', RECORD.hostId), {
      ok: false,
      error: 'declined',
    })
    assert.deepEqual(declined.calls, [])
    assert.deepEqual(declined.consents, [])

    const { handlers, calls, asked, consents } = threadSetup()
    assert.equal((await handlers.moveThread('win', 'here', 't2', RECORD.hostId)).ok, true)
    assert.equal(asked.length, 1)
    assert.match(
      asked[0]?.options.detail ?? '',
      /branch with all of its history, its uncommitted changes \(set aside/,
    )
    assert.deepEqual(consents, [`${RECORD.hostId}@${String(RECORD.createdAt)}`])
    // Asked once per machine.
    assert.equal((await handlers.moveThread('win', 'here', 't3', RECORD.hostId)).ok, true)
    assert.equal(asked.length, 1)
    // Torn down: the consent goes with it.
    assert.equal((await handlers.teardown('win', ID)).ok, true)
    assert.deepEqual(consents, [])
    assert.deepEqual(calls, [
      `move:here:t2:${RECORD.hostId}`,
      `move:here:t3:${RECORD.hostId}`,
      `teardown:${ID}`,
    ])
  })

  it('names a Scaleway machine as a cloud server in the ask', async () => {
    const cloud = threadSetup({ records: [{ ...SCALEWAY_RECORD, state: 'running' }] })
    assert.equal(
      (await cloud.handlers.moveThread('win', 'here', 't2', SCALEWAY_RECORD.hostId)).ok,
      true,
    )
    assert.match(
      cloud.asked[0]?.options.detail ?? '',
      /cloud server in your Scaleway account \(fr-par-2\)/,
    )
  })

  it('refuses before asking: a thread that cannot move, a stopped machine, one ending soon, hosts off', async () => {
    const cases = [
      threadSetup({ cannot: 'A side chat stays with its thread.' }),
      threadSetup({ records: [{ ...RECORD, state: 'stopped' }] }),
      threadSetup({ now: RECORD.endsAt - 30 * 60_000 }),
      threadSetup({ running: false }),
      threadSetup({ records: [] }),
    ]
    for (const each of cases) {
      const result = await each.handlers.moveThread('win', 'here', 't2', RECORD.hostId)
      assert.equal(result.ok, false)
      assert.deepEqual(each.asked, [])
      assert.deepEqual(each.calls, [])
    }
    const off = await threadSetup({ running: false }).handlers.moveThread(
      'win',
      'here',
      't2',
      RECORD.hostId,
    )
    assert.ok(!off.ok)
    assert.match(
      off.error,
      /Run each turn in a background process.*Run an SSH project’s turns on its host.*relaunch/,
    )
  })

  it('brings back with the switch off, and says how out when the hosts are not running', async () => {
    const off = threadSetup({ enabled: false })
    assert.deepEqual(await off.handlers.bringThreadBack('here', 't1'), { ok: true })
    assert.deepEqual(off.calls, ['back:here:t1'])
    const stopped = threadSetup({ running: false })
    const back = await stopped.handlers.bringThreadBack('here', 't1')
    assert.ok(!back.ok)
    assert.match(back.error, /Let go/)
    assert.deepEqual(await stopped.handlers.bringThreadBack('here', 'not-placed'), { ok: true })
  })

  it('lets go only after asking natively, and not while the thread is busy here', async () => {
    const declined = threadSetup({ confirm: false })
    assert.deepEqual(await declined.handlers.letThreadGo('win', 'here', 't1'), {
      ok: false,
      error: 'declined',
    })
    assert.equal(declined.placements.length, 1)
    const busy = threadSetup({ busy: true })
    assert.equal((await busy.handlers.letThreadGo('win', 'here', 't1')).ok, false)
    assert.equal(busy.placements.length, 1)
    const { handlers, calls, asked, placements } = threadSetup()
    assert.deepEqual(await handlers.letThreadGo('win', 'here', 't1'), { ok: true })
    assert.deepEqual(calls, ['unpark:t1', 'forget:here:t1'])
    assert.equal(asked.length, 1)
    assert.deepEqual(placements, [])
    // Nothing placed: nothing to ask.
    assert.deepEqual(await handlers.letThreadGo('win', 'here', 't1'), { ok: true })
    assert.equal(asked.length, 1)
  })

  it('sweeps often enough that one sweep falls in the margin before a machine’s end time', () => {
    assert.ok(SWEEP_EVERY_MS < BRING_BACK_BEFORE_END_MS)
  })

  it('takes only a project on this computer as one whose threads may move', () => {
    const projects = [
      { id: 'here', name: 'Here', path: '/a' },
      { id: 'ssh', name: 'SSH', path: '/b', sshHost: 'box' },
      { id: 'gone', name: 'Gone', path: '/c', missing: true },
    ]
    assert.deepEqual(localProject(projects, 'here'), { id: 'here', name: 'Here', path: '/a' })
    assert.equal(localProject(projects, 'ssh'), null)
    assert.equal(localProject(projects, 'gone'), null)
    assert.equal(localProject(projects, 'other'), null)
    assert.equal(localProject(undefined, 'here'), null)
  })
})
