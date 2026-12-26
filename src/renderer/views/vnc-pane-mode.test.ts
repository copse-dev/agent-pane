import '../../../tests/setup-dom.ts'
import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createStore } from '@shared/store/store.ts'
import type { SshWorkspaceHost } from '@shared/types/ssh-workspace.ts'
import type { VncSshHostResolution } from '@shared/types/vnc.ts'
import type { ApiClient } from '../../preload/api.d.ts'
import { mountVncPane } from './vnc-pane.ts'
import { parseSshWorkspaceHosts } from './setup/ssh-host-helpers.ts'
import { createFakeApi } from '../fake-api.test-support.ts'

afterEach(() => {
  document.body.replaceChildren()
})

async function settle(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
}

describe('vnc pane mode', () => {
  it('lists a saved config alias without looking it up or opening SSH until selected', async () => {
    const api = createFakeApi()
    await api.settings.set('vncEnabled', true)
    await api.settings.set('sshWorkspaceEnabled', true)
    api.sshWorkspace.listConfigAliases = async (): Promise<SshWorkspaceHost[]> => [
      { id: 'studio', label: 'studio', host: 'studio' },
    ]
    api.sshWorkspace.listHosts = async (): Promise<SshWorkspaceHost[]> =>
      parseSshWorkspaceHosts(await api.settings.get('sshWorkspaceHosts'))
    const calls: string[] = []
    api.vnc.resolveSshHosts = async (): Promise<VncSshHostResolution[]> => {
      calls.push('resolve')
      return []
    }
    api.vnc.discover = async (host): Promise<number[]> => {
      calls.push(host.kind === 'ssh' ? host.hostId : host.kind)
      return []
    }
    const store = createStore({ filesPaneOpen: true, rightPanelMode: 'vnc' })
    const controls = document.createElement('div')
    const viewer = document.createElement('div')
    document.body.append(controls, viewer)
    const unmount = mountVncPane(controls, viewer, store, api)
    try {
      await settle()
      calls.length = 0
      const add = controls.querySelector<HTMLButtonElement>('.vnc-add-ssh-btn')
      assert.ok(add)
      add.click()
      await settle()
      const aliases = controls.querySelector<HTMLSelectElement>('.vnc-ssh-config-host')
      assert.ok(aliases)
      aliases.value = 'studio'
      aliases.dispatchEvent(new Event('change'))
      await settle()
      store.emit('settings_changed')
      await settle()
      const saved = controls.querySelector<HTMLButtonElement>('[data-machine="ssh:studio"]')
      assert.ok(saved)
      assert.equal(saved.getAttribute('aria-expanded'), 'false')
      assert.deepEqual(calls, [])
      saved.click()
      await settle()
      assert.deepEqual(calls, ['studio'])
      assert.match(controls.querySelector('.vnc-credential-hint')?.textContent ?? '', /SSH secures/)
    } finally {
      unmount()
    }
  })

  it('discovers machines when the panel opens on Desktop from the store alone', async () => {
    let viewerChecks = 0
    const base = createFakeApi()
    const api: ApiClient = {
      ...base,
      settings: {
        ...base['settings'],
        get: async (key) => {
          if (key === 'vncEnabled') viewerChecks++
          return base['settings'].get(key)
        },
      },
    }
    const store = createStore({ filesPaneOpen: false, rightPanelMode: 'explorer' })
    const controls = document.createElement('div')
    const viewer = document.createElement('div')
    document.body.append(controls, viewer)
    const unmount = mountVncPane(controls, viewer, store, api)
    try {
      await settle()
      const atMount = viewerChecks

      store.setState({ rightPanelMode: 'terminal', filesPaneOpen: true })
      await settle()
      assert.equal(viewerChecks, atMount, 'another pane opening does not discover machines')

      store.setState({ rightPanelMode: 'vnc' })
      await settle()
      assert.equal(viewerChecks, atMount + 1)
    } finally {
      unmount()
    }
  })

  it('refreshes SSH machines for the new project when setState alone switches projects', async () => {
    let hostLists = 0
    const base = createFakeApi()
    const api: ApiClient = {
      ...base,
      sshWorkspace: {
        ...base['sshWorkspace'],
        listHosts: async () => {
          hostLists++
          return [
            { id: 'h1', label: 'Build box', host: 'build.example.com' },
            { id: 'h2', label: 'GPU box', host: 'gpu.example.com' },
          ]
        },
      },
    }
    const store = createStore({
      projects: [
        { id: 'p1', path: '/work/one', name: 'One', sshHost: 'h1' },
        { id: 'p2', path: '/work/two', name: 'Two', sshHost: 'h2' },
      ],
      activeProjectId: 'p1',
      workspaceRoot: '/work/one',
    })
    const controls = document.createElement('div')
    const viewer = document.createElement('div')
    document.body.append(controls, viewer)
    const unmount = mountVncPane(controls, viewer, store, api)
    try {
      await settle()
      const atMount = hostLists
      const machine = controls.querySelector<HTMLSelectElement>('.vnc-machine-select')
      assert.ok(machine)

      store.setState({ activeProjectId: 'p2', workspaceRoot: '/work/two' })
      await settle()
      assert.equal(hostLists, atMount + 1, 'the switch re-reads the saved SSH machines')
      assert.equal(machine.value, 'ssh:h2', 'and preselects the new project’s machine')
    } finally {
      unmount()
    }
  })
})
