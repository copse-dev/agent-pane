import '../../../../tests/setup-dom.ts'
import { describe, it, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import type { ApiClient } from '../../../preload/api.d.ts'
import type { SshConnectionState, SshWorkspaceHost } from '@shared/types/ssh-workspace.ts'
import { createSshWorkspaceSection } from './ssh-workspace-section.ts'
import { createFakeApi } from '../../fake-api.test-support.ts'

function mockApi(initial: {
  enabled?: boolean
  hosts?: unknown[]
  strict?: string
  credentialHostIds?: string[]
  configAliases?: SshWorkspaceHost[]
}): {
  api: ApiClient
  sets: Array<{ key: string; value: unknown }>
  forgotten: string[]
  /** Change the live SSH states, as the main process announces them. */
  setStates: (next: SshConnectionState[]) => void
} {
  const store = new Map<string, unknown>([
    ['sshWorkspaceEnabled', initial.enabled === true],
    ['sshWorkspaceHosts', initial.hosts ?? []],
    ['sshStrictHostKeys', initial.strict ?? 'accept-new'],
  ])
  const sets: Array<{ key: string; value: unknown }> = []
  const credentialHostIds = new Set(initial.credentialHostIds ?? [])
  const forgotten: string[] = []
  let states: SshConnectionState[] = []
  let onChanged: ((next: SshConnectionState[]) => void) | undefined
  const api = ((): ApiClient => {
    const base = createFakeApi()
    return {
      ...base,
      settings: {
        ...base['settings'],
        get: async (key: string): Promise<unknown> => store.get(key) ?? null,
        set: async (key: string, value: unknown): Promise<void> => {
          sets.push({ key, value })
          store.set(key, value)
        },
      },
      sshWorkspace: {
        ...base['sshWorkspace'],
        listConfigAliases: async () => initial.configAliases ?? [],
        listCredentialHostIds: async () => [...credentialHostIds],
        forgetCredentials: async (hostId: string): Promise<void> => {
          forgotten.push(hostId)
          credentialHostIds.delete(hostId)
        },
        getStates: async (): Promise<SshConnectionState[]> => states,
        onConnectionChanged: (handler: (next: SshConnectionState[]) => void): (() => void) => {
          onChanged = handler
          return (): void => {
            onChanged = undefined
          }
        },
      },
    } satisfies ApiClient
  })()
  return {
    api,
    sets,
    forgotten,
    setStates: (next): void => {
      states = next
      onChanged?.(next)
    },
  }
}

/** Let pending promise work run until `done`, without timers. */
async function drained(done: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !done(); i++) await Promise.resolve()
}

describe('createSshWorkspaceSection', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
  })

  it('loads the enable toggle from settings on refresh', async () => {
    const { api } = mockApi({ enabled: true })
    const section = createSshWorkspaceSection(api)
    document.body.append(section.root)
    await section.refresh()
    const toggle = section.root.querySelector<HTMLInputElement>('input[name="sshWorkspaceEnabled"]')
    assert.ok(toggle)
    assert.equal(toggle.checked, true)
  })

  it('persists the enable toggle and notifies onChanged without Save', async () => {
    const { api, sets } = mockApi({ enabled: false })
    let changed = 0
    const section = createSshWorkspaceSection(api, {
      onChanged: () => {
        changed += 1
      },
    })
    document.body.append(section.root)
    await section.refresh()

    const toggle = section.root.querySelector<HTMLInputElement>('input[name="sshWorkspaceEnabled"]')
    assert.ok(toggle)
    assert.equal(toggle.checked, false)

    toggle.checked = true
    toggle.dispatchEvent(new Event('change'))
    await Promise.resolve()
    await Promise.resolve()

    assert.deepEqual(sets.at(-1), { key: 'sshWorkspaceEnabled', value: true })
    assert.equal(changed, 1)
  })

  it('notifies live consumers when a saved host changes', async () => {
    const { api, sets } = mockApi({ hosts: [] })
    let changed = 0
    const section = createSshWorkspaceSection(api, {
      onChanged: () => {
        changed += 1
      },
    })
    document.body.append(section.root)
    await section.refresh()

    const label = section.root.querySelector<HTMLInputElement>('input[name="sshHostLabel"]')
    const host = section.root.querySelector<HTMLInputElement>('input[name="sshHostHost"]')
    const save = section.root.querySelector<HTMLButtonElement>('.ssh-host-save')
    assert.ok(label)
    assert.ok(host)
    assert.ok(save)
    label.value = 'Studio Mac'
    label.dispatchEvent(new Event('input'))
    host.value = 'studio.local'
    host.dispatchEvent(new Event('input'))
    save.click()
    await new Promise((resolve) => setTimeout(resolve, 0))

    assert.equal(changed, 1)
    assert.deepEqual(sets.at(-1), {
      key: 'sshWorkspaceHosts',
      value: [{ id: 'studio-mac', label: 'Studio Mac', host: 'studio.local' }],
    })
  })

  it('marks only the rejected field invalid and clears the mark once it is edited', async () => {
    const { api, sets } = mockApi({ hosts: [] })
    const section = createSshWorkspaceSection(api)
    document.body.append(section.root)
    await section.refresh()

    const input = (name: string): HTMLInputElement => {
      const node = section.root.querySelector<HTMLInputElement>(`input[name="${name}"]`)
      assert.ok(node, name)
      return node
    }
    // Nobody types a host id any more: it comes from the label.
    assert.equal(section.root.querySelector('input[name="sshHostId"]'), null)
    for (const name of ['sshHostLabel', 'sshHostHost', 'sshHostUser', 'sshHostPort']) {
      assert.equal(input(name).getAttribute('type'), 'text', `${name} names its type`)
    }
    const type = (name: string, value: string): void => {
      input(name).value = value
      input(name).dispatchEvent(new Event('input'))
    }
    type('sshHostLabel', 'Studio Mac')
    type('sshHostHost', 'studio.local')
    type('sshHostPort', '22garbage')
    section.root.querySelector<HTMLButtonElement>('.ssh-host-save')?.click()
    await new Promise((resolve) => setTimeout(resolve, 0))

    assert.equal(sets.length, 0)
    assert.equal(input('sshHostPort').getAttribute('aria-invalid'), 'true')
    assert.equal(input('sshHostHost').hasAttribute('aria-invalid'), false)
    type('sshHostPort', '2222')
    assert.equal(input('sshHostPort').hasAttribute('aria-invalid'), false)
  })

  it('gives a new host a unique id from its label, and keeps an edited host its own', async () => {
    const existing = { id: 'studio-mac', label: 'Studio Mac', host: 'old.local' }
    const { api, sets } = mockApi({ hosts: [existing] })
    const section = createSshWorkspaceSection(api)
    document.body.append(section.root)
    await section.refresh()
    const input = (name: string): HTMLInputElement => {
      const node = section.root.querySelector<HTMLInputElement>(`input[name="${name}"]`)
      assert.ok(node, name)
      return node
    }
    const save = async (): Promise<void> => {
      section.root.querySelector<HTMLButtonElement>('.ssh-host-save')?.click()
      await new Promise((resolve) => setTimeout(resolve, 0))
    }

    input('sshHostLabel').value = 'Studio Mac'
    input('sshHostHost').value = 'studio.local'
    input('sshHostForwardAgent').checked = true
    await save()
    assert.deepEqual(sets.at(-1)?.value, [
      existing,
      { id: 'studio-mac-2', label: 'Studio Mac', host: 'studio.local', forwardAgent: true },
    ])

    section.root.querySelector<HTMLButtonElement>('.ssh-host-edit')?.click()
    assert.equal(input('sshHostHost').value, 'old.local')
    input('sshHostLabel').value = 'Renamed'
    await save()
    const hosts = sets.at(-1)?.value
    assert.ok(Array.isArray(hosts))
    assert.deepEqual(hosts[0], { id: 'studio-mac', label: 'Renamed', host: 'old.local' })
  })

  it('shows and deletes OS-keychain authentication without removing the host', async () => {
    const host = { id: 'dev', label: 'Dev Server', host: 'dev.example' }
    const { api, forgotten, sets } = mockApi({ hosts: [host], credentialHostIds: ['dev'] })
    const section = createSshWorkspaceSection(api)
    document.body.append(section.root)
    await section.refresh()

    const auth = section.root.querySelector<HTMLElement>('.ssh-host-auth')
    const forget = section.root.querySelector<HTMLButtonElement>('.ssh-host-forget-auth')
    assert.equal(auth?.textContent, 'Authentication encrypted by OS keychain')
    assert.ok(forget)

    forget.click()
    await new Promise((resolve) => setTimeout(resolve, 0))

    assert.deepEqual(forgotten, ['dev'])
    assert.equal(sets.length, 0)
    assert.equal(section.root.querySelector('.ssh-host-forget-auth'), null)
    assert.match(section.root.querySelector('.ssh-host-auth')?.textContent ?? '', /requested/)
  })

  it('forgets authentication before removing a configured host', async () => {
    const host = { id: 'dev', label: 'Dev Server', host: 'dev.example' }
    const { api, forgotten, sets } = mockApi({ hosts: [host], credentialHostIds: ['dev'] })
    const section = createSshWorkspaceSection(api)
    document.body.append(section.root)
    await section.refresh()

    section.root.querySelector<HTMLButtonElement>('.ssh-host-delete')?.click()
    await new Promise((resolve) => setTimeout(resolve, 0))

    assert.deepEqual(forgotten, ['dev'])
    assert.deepEqual(sets.at(-1), { key: 'sshWorkspaceHosts', value: [] })
  })

  it('removes a host from the list as saved now, not as last shown', async () => {
    const host = { id: 'dev', label: 'Dev Server', host: 'dev.example' }
    const machineHost = {
      id: 'copse-machine-abcdef123456',
      label: 'Copse machine (Docker)',
      host: '127.0.0.1',
      copseMachineId: 'abcdef123456',
    }
    const { api, sets } = mockApi({ hosts: [host] })
    const section = createSshWorkspaceSection(api)
    document.body.append(section.root)
    await section.refresh()
    // A Copse machine adds its host after this list was drawn.
    await api.settings.set('sshWorkspaceHosts', [host, machineHost])

    section.root.querySelector<HTMLButtonElement>('.ssh-host-delete')?.click()
    await drained(() => sets.length > 1)
    assert.deepEqual(sets.at(-1), { key: 'sshWorkspaceHosts', value: [machineHost] })
  })

  it('gives a Copse machine’s host its keys and switch, off by default, but no Remove', async () => {
    const machineHost = {
      id: 'copse-machine-abcdef123456',
      label: 'Copse machine (Docker)',
      host: '127.0.0.1',
      copseMachineId: 'abcdef123456',
    }
    const { api } = mockApi({ hosts: [machineHost] })
    const section = createSshWorkspaceSection(api)
    document.body.append(section.root)
    await section.refresh()
    const row = section.root.querySelector('.ssh-host-row')
    assert.ok(row)
    assert.ok(row.querySelector('.ssh-host-keys'))
    const ownKeys = row.querySelector<HTMLInputElement>('input.ssh-host-own-keys')
    assert.ok(ownKeys)
    assert.equal(ownKeys.checked, false)
    assert.equal(row.querySelector('.ssh-host-delete'), null)
    assert.match(row.querySelector('.ssh-host-machine-note')?.textContent ?? '', /model providers/)
  })

  it("saves and removes a key made for one host, and forgets the host's keys with it", async () => {
    const host = { id: 'dev', label: 'Dev Server', host: 'dev.example' }
    const { api: base } = mockApi({ hosts: [host] })
    const keys = new Map<string, string>()
    const saved: string[] = []
    const forgotKeys: string[] = []
    let listed = Promise.withResolvers<undefined>()
    const api: ApiClient = {
      ...base,
      sshWorkspace: {
        ...base.sshWorkspace,
        listHostKeyProviders: async (hostId: string): Promise<string[]> => {
          await Promise.resolve()
          listed.resolve(undefined)
          return hostId === 'dev' ? [...keys.keys()] : []
        },
        setHostKey: async (hostId: string, provider: string, key: string): Promise<boolean> => {
          saved.push(`${hostId} ${provider} ${key === '' ? '(cleared)' : 'set'}`)
          if (key === '') keys.delete(provider)
          else keys.set(provider, key)
          return true
        },
        forgetHostKeys: async (hostId: string): Promise<void> => {
          forgotKeys.push(hostId)
        },
      },
    }
    const section = createSshWorkspaceSection(api)
    document.body.append(section.root)
    await section.refresh()

    const input = section.root.querySelector<HTMLInputElement>('.ssh-host-key-input')
    const provider = section.root.querySelector<HTMLSelectElement>('.ssh-host-key-provider')
    assert.ok(input && provider)
    assert.equal(input.type, 'password')
    provider.value = 'openai'
    input.value = ' sk-host '
    listed = Promise.withResolvers<undefined>()
    section.root.querySelector<HTMLButtonElement>('.ssh-host-key-save')?.click()
    await listed.promise
    await drained(() => section.root.querySelector('.ssh-host-key') !== null)
    assert.deepEqual(saved, ['dev openai set'])
    assert.equal(keys.get('openai'), 'sk-host')
    assert.match(section.root.querySelector('.ssh-host-key')?.textContent ?? '', /OpenAI key saved/)

    listed = Promise.withResolvers<undefined>()
    section.root.querySelector<HTMLButtonElement>('.ssh-host-key-remove')?.click()
    await listed.promise
    await drained(
      () =>
        section.root.querySelector('.ssh-host-row') !== null &&
        section.root.querySelector('.ssh-host-key') === null,
    )
    assert.deepEqual(saved, ['dev openai set', 'dev openai (cleared)'])

    section.root.querySelector<HTMLButtonElement>('.ssh-host-delete')?.click()
    await drained(() => forgotKeys.length > 0)
    assert.deepEqual(forgotKeys, ['dev'])
  })

  it('opts a host in to keep running with this computer closed', async () => {
    const host = { id: 'dev', label: 'Dev Server', host: 'dev.example' }
    const other = { id: 'ci', label: 'CI Box', host: 'ci.example' }
    const { api: base } = mockApi({ hosts: [host, other] })
    let ownKeys = false
    const toggles: boolean[] = []
    const api: ApiClient = {
      ...base,
      sshWorkspace: {
        ...base.sshWorkspace,
        listHostKeyProviders: async (): Promise<string[]> => [],
        hostUsesOwnKeys: async (): Promise<boolean> => ownKeys,
        setHostUsesOwnKeys: async (
          _hostId: string,
          on: boolean,
        ): Promise<'saved' | 'declined' | 'missing'> => {
          toggles.push(on)
          ownKeys = on
          return 'saved'
        },
      },
    }
    const section = createSshWorkspaceSection(api)
    document.body.append(section.root)
    await section.refresh()
    const summary = (): string =>
      section.root.querySelector('.ssh-host-keys-summary')?.textContent ?? ''
    assert.equal(summary(), 'Runs while this computer is closed: off')
    const toggle = section.root.querySelector<HTMLInputElement>('.ssh-host-own-keys')
    assert.ok(toggle && !toggle.checked)
    toggle.click()
    await drained(() => summary().endsWith('on, with your keys'))
    assert.deepEqual(toggles, [true])
    assert.equal(summary(), 'Runs while this computer is closed: on, with your keys')
    // Two quick toggles re-render twice at once; each host is still listed once.
    const toggles2 = section.root.querySelectorAll<HTMLInputElement>('.ssh-host-own-keys')
    toggles2[0]?.click()
    toggles2[1]?.click()
    await drained(() => toggles.length === 3)
    await drained(() => section.root.querySelectorAll('.ssh-host-row').length === 2)
    for (let i = 0; i < 20; i++) await Promise.resolve()
    assert.equal(section.root.querySelectorAll('.ssh-host-row').length, 2)
  })

  it('puts the switch back when the main process declines, lost the host or failed', async () => {
    const host = { id: 'dev', label: 'Dev Server', host: 'dev.example' }
    const { api: base } = mockApi({ hosts: [host] })
    const answers: Array<'declined' | 'missing' | Error> = ['declined', 'missing', new Error('ipc')]
    const api: ApiClient = {
      ...base,
      sshWorkspace: {
        ...base.sshWorkspace,
        listHostKeyProviders: async (): Promise<string[]> => [],
        hostUsesOwnKeys: async (): Promise<boolean> => false,
        setHostUsesOwnKeys: async (): Promise<'saved' | 'declined' | 'missing'> => {
          const answer = answers.shift()
          if (answer instanceof Error) throw answer
          return answer ?? 'saved'
        },
        setHostKey: async (): Promise<boolean> => false,
      },
    }
    const section = createSshWorkspaceSection(api)
    document.body.append(section.root)
    await section.refresh()
    const toggle = section.root.querySelector<HTMLInputElement>('.ssh-host-own-keys')
    assert.ok(toggle)
    const status = (): string => section.root.querySelector('.ssh-host-status')?.textContent ?? ''

    toggle.click()
    await drained(() => !toggle.disabled && answers.length === 2)
    assert.equal(toggle.checked, false)

    toggle.click()
    await drained(() => status().includes('was removed'))
    assert.equal(toggle.checked, false)
    assert.match(status(), /“Dev Server” was removed\./)

    toggle.click()
    await drained(() => status().includes('not saved'))
    assert.equal(toggle.checked, false)
    assert.match(status(), /The setting was not saved: Error: ipc/)

    const input = section.root.querySelector<HTMLInputElement>('.ssh-host-key-input')
    assert.ok(input)
    input.value = 'sk-host'
    section.root.querySelector<HTMLButtonElement>('.ssh-host-key-save')?.click()
    await drained(() => status().includes('no keychain'))
    assert.match(status(), /The key was not saved: it was declined, this computer has no keychain/)
    assert.equal(input.value, '')
  })

  it('imports colliding SSH aliases as separate hosts', async () => {
    const configAliases = [
      { id: 'build-prod-a1b2c3d4', label: 'build.prod', host: 'build.prod' },
      { id: 'build-prod', label: 'build-prod', host: 'build-prod' },
    ]
    const { api, sets } = mockApi({ hosts: [], configAliases })
    const section = createSshWorkspaceSection(api)
    document.body.append(section.root)
    await section.refresh()

    section.root.querySelector<HTMLButtonElement>('.ssh-import-config')?.click()
    await new Promise((resolve) => setTimeout(resolve, 0))

    assert.deepEqual(sets.at(-1), { key: 'sshWorkspaceHosts', value: configAliases })
    assert.equal(section.root.querySelectorAll('.ssh-host-row').length, 2)
    assert.equal(
      section.root.querySelector('.ssh-host-status')?.textContent,
      'Imported 2 alias(es) from SSH config.',
    )
  })
  it('reports a declined import and retains saved machines without any follow-up write', async () => {
    const saved = [{ id: 'saved', label: 'Saved', host: 'saved.example.test' }]
    const { api, sets } = mockApi({
      hosts: saved,
      configAliases: [{ id: 'new', label: 'New', host: 'new.example.test' }],
    })
    const originalSet = api.settings.set
    api.settings.set = async (key, value): Promise<void> => {
      if (key === 'sshWorkspaceHosts')
        throw new Error(
          "Error invoking remote method 'settings:set': IpcValidationError: Setting change was not confirmed",
        )
      await originalSet(key, value)
    }
    let changed = 0
    const section = createSshWorkspaceSection(api, {
      onChanged: () => {
        changed += 1
      },
    })
    document.body.append(section.root)
    await section.refresh()
    const status = (): string => section.root.querySelector('.ssh-host-status')?.textContent ?? ''
    section.root.querySelector<HTMLButtonElement>('.ssh-import-config')?.click()
    await drained(() => status().includes('cancelled'))
    assert.equal(status(), 'SSH import cancelled.')
    assert.equal(changed, 0)
    assert.deepEqual(sets, [])
    assert.deepEqual(await api.settings.get('sshWorkspaceHosts'), saved)
    assert.equal(section.root.querySelectorAll('.ssh-host-row').length, 1)
  })
})

describe('createSshWorkspaceSection in the shared Machines list', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
  })

  it('renders its rows, with status and capabilities, into the list it is given', async () => {
    const { api } = mockApi({ hosts: [{ id: 'dev', label: 'Dev Server', host: 'dev.example' }] })
    const overview = document.createElement('div')
    const shared = document.createElement('div')
    overview.append(shared)
    const section = createSshWorkspaceSection(api, { hostList: shared })
    document.body.append(overview, section.root)
    await section.refresh()

    assert.equal(shared.parentElement, overview, 'the shared list stays where it was put')
    assert.equal(section.root.querySelector('.ssh-host-row'), null, 'no second list of its own')
    const row = shared.querySelector('.ssh-host-row')
    assert.ok(row)
    assert.equal(row.querySelector('.machine-summary-status')?.textContent, 'Not connected')
    assert.deepEqual(
      [...row.querySelectorAll('.machine-use')].map((item) => item.textContent),
      ['Files and shell'],
    )
    // Every action the row had before is still on it.
    for (const action of ['.ssh-host-edit', '.ssh-host-delete']) {
      assert.ok(row.querySelector(action), action)
    }
  })

  it('follows the live connection without a refresh', async () => {
    const { api, setStates } = mockApi({
      hosts: [{ id: 'dev', label: 'Dev Server', host: 'dev.example' }],
    })
    const shared = document.createElement('div')
    const section = createSshWorkspaceSection(api, { hostList: shared })
    document.body.append(shared, section.root)
    await section.refresh()
    const status = (): string | null | undefined =>
      shared.querySelector('.machine-summary-status')?.textContent
    assert.equal(status(), 'Not connected')

    // Pairing a machine over SSH, for one, connects the host while Settings is open.
    setStates([{ hostId: 'dev', status: 'connected', label: 'Dev Server', target: 'dev.example' }])
    // The fake API answers at once, so one macrotask yield lets the re-render finish.
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(status(), 'Connected')
    assert.equal(shared.querySelector('.ssh-host-auth'), null, 'connected hosts need no auth hint')

    setStates([
      { hostId: 'dev', status: 'disconnected', label: 'Dev Server', target: 'dev.example' },
    ])
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(status(), 'Connection lost')
    assert.match(shared.querySelector('.ssh-host-auth')?.textContent ?? '', /requested/)
  })

  it('draws each row once when renders overlap', async () => {
    const { api } = mockApi({ hosts: [{ id: 'dev', label: 'Dev Server', host: 'dev.example' }] })
    const shared = document.createElement('div')
    const section = createSshWorkspaceSection(api, { hostList: shared })
    document.body.append(shared, section.root)
    await Promise.all([section.refresh(), section.refresh()])
    assert.equal(shared.querySelectorAll('.ssh-host-row').length, 1)
  })
})
