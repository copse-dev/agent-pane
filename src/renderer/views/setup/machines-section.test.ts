import '../../../../tests/setup-dom.ts'
import { describe, it, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import type { MachinesState } from '@shared/machines.ts'
import type { SshWorkspaceHost } from '@shared/types/ssh-workspace.ts'
import { createFakeApi } from '../../fake-api.test-support.ts'
import { createMachinesOverview } from './machines-overview.ts'
import { createMachinesSection } from './machines-section.ts'

function pairedState(): MachinesState {
  return {
    featureEnabled: true,
    machines: [
      {
        id: 'model-computer',
        name: 'Model computer',
        address: '127.0.0.1:4319',
        status: 'connected',
        detail: 'Connected',
        models: [{ id: 'local-kev', label: 'Local Kev', model: 'kev-fixture', timeoutMs: 5000 }],
      },
    ],
    addresses: [],
    sharing: {
      enabled: false,
      address: '127.0.0.1',
      port: 0,
      profileIds: [],
      listening: false,
      error: null,
    },
    shareableModels: [],
    clients: [],
    secureStorage: true,
  }
}

describe('createMachinesSection in the shared Machines list', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
  })

  it('renders paired machines into the list it is given, without moving it', async () => {
    const fake = createFakeApi()
    const api = {
      classifiers: fake.classifiers,
      sshWorkspace: fake.sshWorkspace,
      machines: { ...fake.machines, state: async (): Promise<MachinesState> => pairedState() },
    }
    const overview = document.createElement('div')
    const shared = document.createElement('div')
    overview.append(shared)
    const section = createMachinesSection(api, { list: shared })
    document.body.append(overview, section.root)
    await section.refresh()

    // Compare identities as booleans: a failing assert on DOM nodes would try to
    // print the whole node graph.
    assert.equal(shared.parentElement === overview, true, 'the shared list stays where it was put')
    assert.equal(
      section.root.querySelector('.machine-row') === null,
      true,
      'no second list of its own',
    )
    const row = shared.querySelector('.machine-row')
    assert.ok(row)
    assert.equal(row.querySelector('h4')?.textContent, 'Model computer')
  })
  it('presents the network and saved SSH hosts together and keeps the chosen route', async () => {
    const fake = createFakeApi()
    const host = { id: 'dev-server', label: 'Dev Server', host: 'dev.example' }
    const hosts = [host]
    const section = createMachinesSection({
      ...fake,
      machines: { ...fake.machines, state: async (): Promise<MachinesState> => pairedState() },
      sshWorkspace: {
        ...fake.sshWorkspace,
        listHosts: async (): Promise<SshWorkspaceHost[]> => hosts,
      },
    })
    await section.refresh()
    const select = section.root.querySelector<HTMLSelectElement>('[name="machinePairVia"]')
    assert.ok(select)
    assert.equal(select.value, '')
    assert.deepEqual(
      [...select.options].map((option) => option.value),
      ['', host.id],
    )
    select.value = host.id
    await section.refresh()
    assert.equal(select.value, host.id)
    const description = section.root.querySelector('.settings-fieldset-desc')?.textContent ?? ''
    assert.match(description, /this network or through a saved SSH connection/)
    assert.doesNotMatch(description, /same network/)
    hosts.pop()
    await section.refresh()
    assert.equal(select.value, '')
    assert.equal(select.options.length, 1)
  })

  it('shows the route and connected status once without dropping addresses or failure details', async () => {
    const fake = createFakeApi()
    const state = pairedState()
    const [peer] = state.machines
    assert.ok(peer)
    const section = createMachinesSection({
      ...fake,
      machines: { ...fake.machines, state: async (): Promise<MachinesState> => state },
    })
    const detail = (): string | undefined =>
      section.root.querySelector('.machine-connection-status')?.textContent
    await section.refresh()
    assert.equal(detail(), '127.0.0.1:4319 · Connected')
    peer.viaSsh = { hostId: 'dev-server', label: 'Dev Server' }
    peer.address = 'over SSH through Dev Server'
    await section.refresh()
    const text = section.root.querySelector('.machine-row')?.textContent ?? ''
    assert.equal(text.match(/through Dev Server/gi)?.length, 1)
    assert.equal(text.match(/connected/gi)?.length, 1)
    assert.equal(detail(), undefined)
    peer.detail = 'New models available'
    await section.refresh()
    assert.equal(detail(), peer.detail)
    peer.status = 'reconnecting'
    peer.detail = 'Checking connection…'
    await section.refresh()
    assert.equal(detail(), peer.detail)
    peer.status = 'unavailable'
    peer.detail = 'Host unavailable.'
    await section.refresh()
    assert.equal(detail(), peer.detail)
    delete peer.viaSsh
    peer.address = 'over SSH through a removed machine'
    peer.detail = 'Pair it again to reach it.'
    await section.refresh()
    assert.equal(detail(), 'over SSH through a removed machine · Pair it again to reach it.')
  })

  it('does not join an SSH record to a paired model by display name', async () => {
    const fake = createFakeApi()
    const api = {
      classifiers: fake.classifiers,
      sshWorkspace: fake.sshWorkspace,
      machines: { ...fake.machines, state: async (): Promise<MachinesState> => pairedState() },
    }
    const overview = createMachinesOverview({ onAddSshMachine: () => {} })
    const ssh = document.createElement('div')
    ssh.textContent = 'Model computer'
    overview.sshRows.append(ssh)
    const section = createMachinesSection(api, { list: overview.pairedRows })
    document.body.append(overview.root, section.root)
    await section.refresh()

    assert.equal(overview.sshRows.firstElementChild === ssh, true)
    assert.equal(overview.pairedRows.querySelector('h4')?.textContent, ssh.textContent)
    assert.equal(overview.sshRows.querySelector('.machine-row'), null)
  })
})
