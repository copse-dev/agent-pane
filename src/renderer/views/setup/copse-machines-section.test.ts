import '../../../../tests/setup-dom.ts'
import { describe, it, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import type {
  CopseMachineRefusal,
  CopseMachineResult,
  CopseMachineView,
  CopseMachinesView,
} from '@shared/copse-machines.ts'
import { createCopseMachinesSection, machineStateText } from './copse-machines-section.ts'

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
      stop: ok,
      resume: ok,
      teardown: ok,
      refusals: () => Promise.resolve([]),
      allow: ok,
      disallow: ok,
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
    const section = sectionWith({ enabled: false, docker: false, machines: [machine], orphans: [] })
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
    const section = sectionWith({ enabled: false, docker: false, machines: [], orphans: [] })
    await section.refresh()
    assert.equal(section.root.hidden, true)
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
          ...view,
        })
      },
      start: ok,
      stop: ok,
      resume: ok,
      teardown: ok,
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
