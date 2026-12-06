import '../../../../tests/setup-dom.ts'
import { describe, it, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import type { CopseMachineView, CopseMachinesView } from '@shared/copse-machines.ts'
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
    assert.match(
      limitsText({ ...machine, state: 'stopped', idleMinutes: 240, endsAt: hour }, 3 * hour),
      /Copse deletes it while Copse is open/,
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
