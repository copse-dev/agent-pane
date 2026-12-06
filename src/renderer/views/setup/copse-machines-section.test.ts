import '../../../../tests/setup-dom.ts'
import { describe, it, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import type { CopseMachineView, CopseMachinesView } from '@shared/copse-machines.ts'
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
