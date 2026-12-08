import '../../../../tests/setup-dom.ts'
import { describe, it, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import type {
  CopseMachineRefusal,
  CopseMachineResult,
  CopseMachineView,
  CopseMachinesView,
} from '@shared/copse-machines.ts'
import {
  consoleText,
  costText,
  createCopseMachinesSection,
  limitsText,
  machineStateText,
  mayStillBillText,
} from './copse-machines-section.ts'

const machine: CopseMachineView = {
  id: 'abcdef123456',
  provider: 'docker',
  createdAt: 0,
  sshPort: 40123,
  hostId: 'copse-machine-abcdef123456',
  state: 'running',
  egressRules: ['github.com:443'],
  worker: 'running',
  gateway: 'running',
}

function sectionWith(view: CopseMachinesView): ReturnType<typeof createCopseMachinesSection> {
  const ok = (): Promise<{ ok: true }> => Promise.resolve({ ok: true })
  return createCopseMachinesSection({
    copseMachines: {
      view: () => Promise.resolve(view),
      start: ok,
      setScaleway: ok,
      stop: ok,
      resume: ok,
      teardown: ok,
      forget: ok,
      refusals: () => Promise.resolve([]),
      allow: ok,
      disallow: ok,
      threadPlacements: () => Promise.resolve([]),
      moveThread: ok,
      bringThreadBack: ok,
      letThreadGo: ok,
      takeThreadNotices: () => Promise.resolve([]),
      onThreadsChanged: (): (() => void) => () => {},
    },
  })
}

describe('Copse machines section', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
  })

  it('does not call a machine running when Docker is down or its containers are gone', () => {
    assert.equal(machineStateText(machine, true), 'Running')
    assert.equal(machineStateText(machine, false), 'Docker is not running')
    assert.match(machineStateText({ ...machine, worker: null, gateway: null }, true), /are gone/)
    assert.equal(
      machineStateText({ ...machine, worker: 'exited' }, true),
      'Running, containers exited and running',
    )
    assert.equal(machineStateText({ ...machine, state: 'failed' }, false), 'Failed to start')
  })

  it('still lists a machine once the Experimental switch is off, with Tear down only', async () => {
    const section = sectionWith({
      enabled: false,
      docker: false,
      machines: [machine],
      orphans: [],
      scaleway: null,
    })
    await section.refresh()
    assert.equal(section.root.hidden, false)
    assert.ok(section.root.querySelector('.copse-machine-teardown'))
    assert.equal(section.root.querySelector('.copse-machine-stop'), null)
    assert.equal(
      section.root.querySelector<HTMLButtonElement>('.copse-machine-start')?.hidden,
      true,
    )
  })

  it('stays hidden with the switch off and nothing to tear down', async () => {
    const section = sectionWith({
      enabled: false,
      docker: false,
      machines: [],
      orphans: [],
      scaleway: null,
    })
    await section.refresh()
    assert.equal(section.root.hidden, true)
  })
})

describe('Copse machine row text on Scaleway', () => {
  const hour = 3_600_000
  const machine = {
    provider: 'scaleway' as const,
    scaleway: { hourlyPrice: 0.04 },
    createdAt: 0,
  }

  it('estimates a Scaleway machine from its hourly price, and says a halted one still bills', () => {
    assert.equal(
      costText(machine, 3 * hour),
      'About €0.040 an hour for the server, €0.12 so far, plus its IP and volume. Billed until Copse deletes it, halted or not',
    )
    assert.match(
      costText({ ...machine, scaleway: { hourlyPrice: null } }, hour),
      /Billed by Scaleway/,
    )
    assert.equal(
      costText({ provider: 'docker', createdAt: 0 }, hour),
      "No charge on this computer's Docker",
    )
    assert.match(
      limitsText({ ...machine, state: 'running', idleMinutes: 240, endsAt: 25 * hour }, 3 * hour),
      /in 22 h 0 min at the latest · About €0\.040 an hour/,
    )
  })

  it('warns that an expired Scaleway machine can be retained and still cost money', () => {
    assert.equal(
      limitsText({ ...machine, state: 'stopped', idleMinutes: 240, endsAt: hour }, 3 * hour),
      'Expired. Copse keeps this machine if it can’t recover its thread work. Retained disks and IPs can still incur charges.',
    )
    assert.equal(
      consoleText(
        { id: 'abcdef123456', provider: 'scaleway', scaleway: { zone: 'fr-par-2' } },
        true,
      ),
      "Server in Scaleway's console: copse-m-abcdef123456 in fr-par-2.",
    )
  })

  it("names a Scaleway machine's server for Scaleway's console, since Copse deletes it only while open", () => {
    assert.equal(consoleText({ id: 'abcdef123456', provider: 'docker' }), null)
    assert.match(
      consoleText({ id: 'abcdef123456', provider: 'scaleway', scaleway: { zone: 'fr-par-2' } }) ??
        '',
      /only while Copse is open.*delete the server copse-m-abcdef123456 in fr-par-2/,
    )
  })

  it('says a failed start may still bill until Copse has deleted its parts', () => {
    const failed = { provider: 'scaleway' as const, state: 'failed' as const, scaleway: {} }
    assert.match(mayStillBillText(failed) ?? '', /may still bill/)
    assert.equal(mayStillBillText({ ...failed, scaleway: { cleaned: true } }), null)
    assert.equal(mayStillBillText({ ...failed, state: 'running' }), null)
    assert.equal(mayStillBillText({ ...failed, provider: 'docker' }), null)
  })
})

/** A section over a machine whose allow and disallow change it, recording each call. */
function egressSection(
  view: Partial<CopseMachinesView>,
  refusals: CopseMachineRefusal[],
  answer: CopseMachineResult = { ok: true },
): {
  section: ReturnType<typeof createCopseMachinesSection>
  calls: string[]
  refusalsRead: () => Promise<void>
  /** Resolves once the section has read the view again, as it does after each action. */
  reread: () => Promise<void>
} {
  const calls: string[] = []
  let viewed = Promise.withResolvers<undefined>()
  const current = { ...machine, egressRules: [...machine.egressRules, '*.npmjs.org:443'] }
  let read = Promise.withResolvers<undefined>()
  const ok = (): Promise<{ ok: true }> => Promise.resolve({ ok: true })
  const section = createCopseMachinesSection({
    copseMachines: {
      view: () => {
        viewed.resolve(undefined)
        viewed = Promise.withResolvers<undefined>()
        return Promise.resolve({
          enabled: true,
          docker: true,
          machines: [{ ...current, egressRules: [...current.egressRules] }],
          orphans: [],
          scaleway: null,
          ...view,
        })
      },
      start: ok,
      setScaleway: ok,
      stop: ok,
      resume: ok,
      teardown: ok,
      forget: ok,
      refusals: (id) => {
        calls.push(`refusals ${id}`)
        const answered = read
        read = Promise.withResolvers<undefined>()
        queueMicrotask(() => {
          answered.resolve(undefined)
        })
        return Promise.resolve(refusals)
      },
      allow: (id, rule) => {
        calls.push(`allow ${id} ${rule}`)
        if (answer.ok) current.egressRules.push(rule)
        return Promise.resolve(answer)
      },
      disallow: (id, rule) => {
        calls.push(`disallow ${id} ${rule}`)
        if (answer.ok) current.egressRules = current.egressRules.filter((entry) => entry !== rule)
        return Promise.resolve(answer)
      },
      threadPlacements: () => Promise.resolve([]),
      moveThread: ok,
      bringThreadBack: ok,
      letThreadGo: ok,
      takeThreadNotices: () => Promise.resolve([]),
      onThreadsChanged: (): (() => void) => () => {},
    },
  })
  return {
    section,
    calls,
    refusalsRead: () => read.promise,
    reread: async (): Promise<void> => {
      await viewed.promise
      await section.refresh()
    },
  }
}

function texts(root: ParentNode, selector: string): string[] {
  return [...root.querySelectorAll(selector)].map((node) => node.textContent)
}

describe('Copse machine destinations', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
  })

  it('lists what the machine may reach, each with Remove, and removes one', async () => {
    const { section, calls, reread } = egressSection({}, [])
    document.body.append(section.root)
    await section.refresh()
    assert.deepEqual(texts(section.root, '.copse-machine-allowed code'), [
      'github.com:443',
      '*.npmjs.org:443',
    ])
    const remove = section.root.querySelector<HTMLButtonElement>(
      '[aria-label="Stop allowing *.npmjs.org:443"]',
    )
    assert.ok(remove)
    const done = reread()
    remove.click()
    await done
    assert.ok(calls.includes('disallow abcdef123456 *.npmjs.org:443'))
    assert.deepEqual(texts(section.root, '.copse-machine-allowed code'), ['github.com:443'])
  })

  it('offers Allow only for an allowlist refusal, and allows it', async () => {
    const { section, calls, refusalsRead, reread } = egressSection({}, [
      { target: 'registry.yarnpkg.com:443', reason: "not on this machine's allowlist", at: '2' },
      { target: 'intranet.example:443', reason: 'resolves to a private or local address', at: '1' },
    ])
    document.body.append(section.root)
    const read = refusalsRead()
    await section.refresh()
    await read
    const refused = section.root.querySelector('.copse-machine-refused')
    assert.ok(refused)
    assert.equal(refused.parentElement?.hidden, false)
    assert.deepEqual(texts(refused, 'code'), ['registry.yarnpkg.com:443', 'intranet.example:443'])
    const allow = section.root.querySelectorAll<HTMLButtonElement>('.copse-machine-allow')
    assert.equal(allow.length, 1)
    const done = reread()
    allow[0]?.click()
    await done
    assert.ok(calls.includes('allow abcdef123456 registry.yarnpkg.com:443'))
    assert.ok(
      texts(section.root, '.copse-machine-allowed code').includes('registry.yarnpkg.com:443'),
    )
  })

  it('keeps the refusals hidden when there are none', async () => {
    const { section, refusalsRead } = egressSection({}, [])
    const read = refusalsRead()
    await section.refresh()
    await read
    assert.equal(section.root.querySelector('.copse-machine-refused')?.parentElement?.hidden, true)
  })

  it('reads no refusals from a machine whose gateway is not running', async () => {
    const stopped = { ...machine, state: 'stopped' as const, gateway: 'exited' }
    const { section, calls } = egressSection({ machines: [stopped] }, [])
    await section.refresh()
    assert.deepEqual(calls, [])
    // A stopped machine's list can still be narrowed; it applies when it starts.
    assert.equal(section.root.querySelectorAll('.copse-machine-disallow').length, 1)
  })

  it('shows the lists without buttons while the Experimental switch is off', async () => {
    const { section, calls } = egressSection({ enabled: false, docker: false }, [
      { target: 'registry.yarnpkg.com:443', reason: "not on this machine's allowlist", at: '1' },
    ])
    await section.refresh()
    assert.deepEqual(texts(section.root, '.copse-machine-allowed code'), [
      'github.com:443',
      '*.npmjs.org:443',
    ])
    assert.equal(section.root.querySelector('.copse-machine-disallow'), null)
    assert.equal(section.root.querySelector('.copse-machine-allow'), null)
    assert.deepEqual(calls, [])
  })

  it('shows why a change was not saved, and nothing when the user declined', async () => {
    const failing = egressSection({}, [], {
      ok: false,
      error: 'A machine can allow at most 64 destinations.',
    })
    document.body.append(failing.section.root)
    await failing.section.refresh()
    const failingDone = failing.reread()
    failing.section.root.querySelector<HTMLButtonElement>('.copse-machine-disallow')?.click()
    await failingDone
    assert.match(
      failing.section.root.querySelector('.copse-machine-status')?.textContent ?? '',
      /at most 64/,
    )

    document.body.innerHTML = ''
    const declined = egressSection({}, [], { ok: false, error: 'declined' })
    document.body.append(declined.section.root)
    await declined.section.refresh()
    const declinedDone = declined.reread()
    declined.section.root.querySelector<HTMLButtonElement>('.copse-machine-disallow')?.click()
    await declinedDone
    assert.equal(declined.section.root.querySelector('.copse-machine-status')?.textContent, '')
  })
})

type Result = { ok: true } | { ok: false; error: string }

/** A section over an API that records each call and answers `answers[call]`, or ok. */
function recorded(
  view: Omit<CopseMachinesView, 'scaleway'>,
  answers: Record<string, Result> = {},
): {
  section: ReturnType<typeof createCopseMachinesSection>
  calls: string[]
  /** Resolves once the section's next action has finished and it has redrawn. */
  settled: () => Promise<void>
} {
  const calls: string[] = []
  let done: (() => void) | null = null
  const answer = (call: string): Promise<Result> => {
    calls.push(call)
    return Promise.resolve(answers[call] ?? { ok: true })
  }
  const section = createCopseMachinesSection(
    {
      copseMachines: {
        view: () => Promise.resolve({ scaleway: null, ...view }),
        start: () => answer('start'),
        setScaleway: () => answer('setScaleway'),
        stop: (id) => answer(`stop:${id}`),
        resume: (id) => answer(`resume:${id}`),
        teardown: (id) => answer(`teardown:${id}`),
        forget: (id) => answer(`forget:${id}`),
        refusals: () => Promise.resolve([]),
        allow: (id, rule) => answer(`allow:${id}:${rule}`),
        disallow: (id, rule) => answer(`disallow:${id}:${rule}`),
        threadPlacements: () => Promise.resolve([]),
        moveThread: () => answer('moveThread'),
        bringThreadBack: () => answer('bringThreadBack'),
        letThreadGo: () => answer('letThreadGo'),
        takeThreadNotices: () => Promise.resolve([]),
        onThreadsChanged: (): (() => void) => () => {},
      },
    },
    {
      onChanged: () => {
        calls.push('changed')
        const finish = done
        done = null
        // `act` redraws right after this; wait for that view, then the draw.
        if (finish) void section.refresh().then(finish)
      },
    },
  )
  const settled = (): Promise<void> =>
    new Promise((resolve) => {
      done = resolve
    })
  return { section, calls, settled }
}

function click(root: Element, selector: string): void {
  const button = root.querySelector<HTMLButtonElement>(selector)
  assert.ok(button, selector)
  button.click()
}

function statusText(root: Element): string {
  return root.querySelector('.copse-machine-status')?.textContent ?? ''
}

describe('Copse machines section actions', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
  })

  it('offers Start a machine when Docker answers and none is running, and redraws after it', async () => {
    const { section, calls, settled } = recorded({
      enabled: true,
      docker: true,
      machines: [],
      orphans: [],
    })
    await section.refresh()
    const start = section.root.querySelector<HTMLButtonElement>('.copse-machine-start')
    assert.ok(start)
    assert.equal(start.hidden, false)
    assert.equal(start.disabled, false)

    const after = settled()
    start.click()
    assert.match(statusText(section.root), /builds its image/)
    await after
    assert.deepEqual(calls, ['start', 'changed'])
    assert.equal(statusText(section.root), '')
  })

  it('does not start a second machine, nor one without Docker', async () => {
    const busy = recorded({ enabled: true, docker: true, machines: [machine], orphans: [] })
    await busy.section.refresh()
    assert.equal(
      busy.section.root.querySelector<HTMLButtonElement>('.copse-machine-start')?.disabled,
      true,
    )

    const noDocker = recorded({ enabled: true, docker: false, machines: [], orphans: [] })
    await noDocker.section.refresh()
    assert.equal(
      noDocker.section.root.querySelector<HTMLButtonElement>('.copse-machine-start')?.disabled,
      true,
    )
    assert.equal(statusText(noDocker.section.root), 'Docker is not running on this computer.')
  })

  it('stops a running machine and starts a stopped one', async () => {
    const running = recorded({ enabled: true, docker: true, machines: [machine], orphans: [] })
    await running.section.refresh()
    assert.equal(running.section.root.querySelector('.copse-machine-resume'), null)
    const stopped = running.settled()
    click(running.section.root, '.copse-machine-stop')
    await stopped
    assert.deepEqual(running.calls, [`stop:${machine.id}`, 'changed'])

    const idle = recorded({
      enabled: true,
      docker: true,
      machines: [{ ...machine, state: 'stopped' }],
      orphans: [],
    })
    await idle.section.refresh()
    assert.equal(idle.section.root.querySelector('.copse-machine-stop'), null)
    const resumed = idle.settled()
    click(idle.section.root, '.copse-machine-resume')
    await resumed
    assert.deepEqual(idle.calls, [`resume:${machine.id}`, 'changed'])
  })

  it('shows why an action failed, but not a teardown the person declined', async () => {
    const failing = recorded(
      { enabled: true, docker: true, machines: [machine], orphans: [] },
      { [`stop:${machine.id}`]: { ok: false, error: 'docker stop failed' } },
    )
    await failing.section.refresh()
    const stopped = failing.settled()
    click(failing.section.root, '.copse-machine-stop')
    await stopped
    assert.equal(statusText(failing.section.root), 'docker stop failed')

    const declined = recorded(
      { enabled: true, docker: true, machines: [machine], orphans: [] },
      { [`teardown:${machine.id}`]: { ok: false, error: 'declined' } },
    )
    await declined.section.refresh()
    const torn = declined.settled()
    click(declined.section.root, '.copse-machine-teardown')
    await torn
    assert.deepEqual(declined.calls, [`teardown:${machine.id}`, 'changed'])
    assert.equal(statusText(declined.section.root), '')
  })

  it('ignores a second click while an action is under way', async () => {
    const { section, calls, settled } = recorded({
      enabled: true,
      docker: true,
      machines: [machine],
      orphans: [],
    })
    await section.refresh()
    const torn = settled()
    click(section.root, '.copse-machine-teardown')
    click(section.root, '.copse-machine-teardown')
    await torn
    assert.deepEqual(calls, [`teardown:${machine.id}`, 'changed'])
  })

  it('shows a machine’s error and how long it has been up', async () => {
    const { section } = recorded({
      enabled: true,
      docker: true,
      machines: [{ ...machine, state: 'failed', error: 'image build failed', createdAt: 0 }],
      orphans: [],
    })
    await section.refresh()
    const text = section.root.querySelector('.copse-machine-row')?.textContent ?? ''
    assert.match(text, /Failed to start · up \d+ h \d+ min · SSH on 127\.0\.0\.1:40123/)
    assert.match(text, /image build failed/)
    assert.match(text, /Allowed out:github\.com:443/)
  })

  it('warns that machines are off while one still runs', async () => {
    const { section } = recorded({
      enabled: false,
      docker: false,
      machines: [machine],
      orphans: [],
    })
    await section.refresh()
    assert.match(statusText(section.root), /off in Settings → Experimental/)
  })

  it('tears down machines Copse no longer tracks, stopping at the first failure', async () => {
    const one = recorded({ enabled: true, docker: true, machines: [], orphans: ['orphan0001'] })
    await one.section.refresh()
    assert.match(one.section.root.textContent, /found 1 machine on Docker it no longer tracks/)
    const cleared = one.settled()
    click(one.section.root, '.copse-machine-orphans-teardown')
    await cleared
    assert.deepEqual(one.calls, ['teardown:orphan0001', 'changed'])

    const many = recorded(
      {
        enabled: true,
        docker: true,
        machines: [],
        orphans: ['orphan0001', 'orphan0002', 'orphan0003'],
      },
      { 'teardown:orphan0002': { ok: false, error: 'in use' } },
    )
    await many.section.refresh()
    assert.match(many.section.root.textContent, /found 3 machines/)
    const stopped = many.settled()
    click(many.section.root, '.copse-machine-orphans-teardown')
    await stopped
    assert.deepEqual(many.calls, ['teardown:orphan0001', 'teardown:orphan0002', 'changed'])
    assert.equal(statusText(many.section.root), 'in use')
  })

  it('draws nothing once a refresh is aborted', async () => {
    const { section } = recorded({ enabled: true, docker: true, machines: [machine], orphans: [] })
    const controller = new AbortController()
    controller.abort()
    await section.refresh(controller.signal)
    assert.equal(section.root.hidden, true)
    assert.equal(section.root.querySelector('.copse-machine-row'), null)
  })
})
