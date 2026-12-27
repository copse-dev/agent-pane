// The remote folder browser opens each host in its start folder: beside its last
// project, else in its home. These tests hold the host's connect to check what the
// dialog lets the user do meanwhile, and count connects when the host is down.
//
// happy-dom has no modal-dialog implementation, so showModal/close are shimmed to
// track open state, as in the other dialog tests.
import '../../../tests/setup-dom.ts'
import { before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import type { ApiClient } from '../../preload/api.d.ts'
import type {
  SshConnectionState,
  SshRemoteDirEntry,
  SshWorkspaceHost,
} from '@shared/types/ssh-workspace.ts'
import { createFakeApi } from '../fake-api.test-support.ts'
import { openRemoteFolderDialog, type RemoteFolderPick } from './remote-folder-dialog.ts'

function patchDialogs(): void {
  Object.defineProperties(window.HTMLDialogElement.prototype, {
    showModal: {
      configurable: true,
      value(this: HTMLDialogElement): void {
        this.open = true
      },
    },
    close: {
      configurable: true,
      value(this: HTMLDialogElement): void {
        this.open = false
      },
    },
  })
}

interface Held<T> {
  promise: Promise<T>
  resolve: (value: T) => void
}

function held<T>(): Held<T> {
  let resolve: (value: T) => void = () => {}
  const promise = new Promise<T>((settle) => {
    resolve = settle
  })
  return { promise, resolve }
}

const HOSTS: SshWorkspaceHost[] = [
  { id: 'a', label: 'Alpha', host: 'alpha.internal' },
  { id: 'b', label: 'Beta', host: 'beta.internal' },
]

function connected(hostId: string, home: string): SshConnectionState[] {
  return [
    {
      hostId,
      status: 'connected',
      label: hostId,
      target: hostId,
      capabilities: {
        os: 'Linux',
        arch: 'x86_64',
        shell: '/bin/sh',
        home,
        git: true,
        rg: true,
        warnings: [],
      },
    },
  ]
}

function folders(path: string, ...names: string[]): SshRemoteDirEntry[] {
  return names.map((name) => ({ name, path: `${path === '/' ? '' : path}/${name}` }))
}

interface Harness {
  api: ApiClient
  connects: string[]
  listings: string[]
  /** Saved-host lists and `~/.ssh/config` reads, in call order. */
  reads: string[]
}

function stubApi(
  connect: (hostId: string) => Promise<SshConnectionState[]>,
  listDirectory: (hostId: string, path: string) => Promise<SshRemoteDirEntry[]>,
  options: { sshWorkspaceEnabled?: boolean } = {},
): Harness {
  const connects: string[] = []
  const listings: string[] = []
  const reads: string[] = []
  const base = createFakeApi()
  const api: ApiClient = {
    ...base,
    // Browsing tests start with SSH workspaces on. With `sshWorkspaceEnabled:
    // false` the stored setting starts unset, so the dialog asks first.
    settings:
      options.sshWorkspaceEnabled === false
        ? base.settings
        : {
            ...base.settings,
            get: async (key: string): Promise<unknown> =>
              key === 'sshWorkspaceEnabled' ? true : base.settings.get(key),
          },
    sshWorkspace: {
      ...base.sshWorkspace,
      listHosts: () => {
        reads.push('listHosts')
        return Promise.resolve(HOSTS)
      },
      listConfigAliases: () => {
        reads.push('listConfigAliases')
        return base.sshWorkspace.listConfigAliases()
      },
      connect: (hostId) => {
        connects.push(hostId)
        return connect(hostId)
      },
      listDirectory: (hostId, path) => {
        listings.push(`${hostId}:${path}`)
        return listDirectory(hostId, path)
      },
    },
  }
  return { api, connects, listings, reads }
}

function query<T extends Element>(selector: string, type: { new (): T; prototype: T }): T {
  const found = document.querySelector(`#remote-folder-dialog ${selector}`)
  assert.ok(found instanceof type, `missing ${selector}`)
  return found
}

const openButton = (): HTMLButtonElement => query('.remote-folder-open', window.HTMLButtonElement)
const upButton = (): HTMLButtonElement => query('.remote-folder-up', window.HTMLButtonElement)
const hostSelect = (): HTMLSelectElement => query('.remote-folder-host', window.HTMLSelectElement)
const statusText = (): string => query('.remote-folder-status', window.HTMLElement).textContent
const entryNames = (): string[] =>
  [...document.querySelectorAll('#remote-folder-dialog .remote-folder-entry')].map(
    (entry) => entry.textContent,
  )

/**
 * Lets the dialog's awaited calls settle. A zero-delay macrotask runs only once
 * every pending microtask has, so this holds however many awaits the dialog
 * gains; a fixed count of microtask turns broke when a refactor added one.
 */
async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0))
}

function chooseHost(hostId: string): void {
  hostSelect().value = hostId
  hostSelect().dispatchEvent(new window.Event('change'))
}

function cancelDialog(): void {
  query('.remote-folder-cancel', window.HTMLButtonElement).click()
}

describe('openRemoteFolderDialog', () => {
  before(patchDialogs)

  it('lists, reads and connects nothing until SSH workspaces are turned on', async () => {
    const harness = stubApi(
      (hostId) => Promise.resolve(connected(hostId, `/home/${hostId}`)),
      (_hostId, path) => Promise.resolve(folders(path, 'src')),
      { sshWorkspaceEnabled: false },
    )
    const persist = harness.api.settings.set
    const pending = held<boolean>()
    harness.api.settings.set = async (key, value): Promise<void> => {
      assert.equal(key, 'sshWorkspaceEnabled')
      if (!(await pending.promise)) throw new Error('Setting change was not confirmed')
      await persist(key, value)
    }
    void openRemoteFolderDialog(harness.api)
    await settle()
    assert.deepEqual(harness.reads, [])
    assert.deepEqual(harness.connects, [])
    pending.resolve(true)
    await settle()
    assert.equal(await harness.api.settings.get('sshWorkspaceEnabled'), true)
    assert.deepEqual([...harness.reads].sort(), ['listConfigAliases', 'listHosts'])
    assert.deepEqual(harness.connects, [], 'turning on does not connect the first host')
    assert.deepEqual(harness.listings, [])
    assert.equal(openButton().textContent, 'Browse folders')
    openButton().click()
    await settle()
    assert.deepEqual(harness.connects, ['a'])
    assert.deepEqual(entryNames(), ['src'])
    cancelDialog()
  })

  it('does not propose a late write after Escape while the setting loads', async () => {
    const harness = stubApi(
      async () => [],
      async () => [],
      { sshWorkspaceEnabled: false },
    )
    const pending = held<boolean>()
    harness.api.settings.get = (): Promise<boolean> => pending.promise
    let writes = 0
    harness.api.settings.set = async (): Promise<void> => {
      writes++
    }
    const result = openRemoteFolderDialog(harness.api)
    const dialog = document.getElementById('remote-folder-dialog')
    assert.ok(dialog instanceof window.HTMLDialogElement)
    dialog.dispatchEvent(new window.Event('cancel'))
    assert.equal(await result, null)
    pending.resolve(false)
    await settle()
    assert.equal(writes, 0)
    assert.deepEqual(harness.reads, [])
    assert.deepEqual(harness.connects, [])
  })

  it('closes on decline without reading host data or connecting', async () => {
    const harness = stubApi(
      async () => [],
      async () => [],
      { sshWorkspaceEnabled: false },
    )
    harness.api.settings.set = async (): Promise<never> => {
      throw new Error('Setting change was not confirmed')
    }
    assert.equal(await openRemoteFolderDialog(harness.api), null)
    assert.deepEqual(harness.reads, [])
    assert.deepEqual(harness.connects, [])
  })

  it('keeps Open, Up and the old listing out of reach while the next host connects', async () => {
    const betaConnect = held<SshConnectionState[]>()
    const harness = stubApi(
      (hostId) =>
        hostId === 'a' ? Promise.resolve(connected('a', '/home/a')) : betaConnect.promise,
      (hostId, path) => Promise.resolve(folders(path, hostId === 'a' ? 'alpha-src' : 'beta-src')),
    )
    const picked = openRemoteFolderDialog(harness.api)
    await settle()
    assert.deepEqual(harness.connects, [])
    openButton().click()
    await settle()
    assert.deepEqual(entryNames(), ['alpha-src'])
    assert.equal(openButton().disabled, false)

    chooseHost('b')
    await settle()
    assert.equal(openButton().disabled, true, 'Open waits for the new host')
    assert.equal(upButton().disabled, true, 'Up waits for the new host')
    assert.deepEqual(entryNames(), [], 'the previous host’s folders are gone')
    assert.equal(statusText(), 'Connecting…')

    betaConnect.resolve(connected('b', '/home/b'))
    await settle()
    assert.deepEqual(entryNames(), ['beta-src'])
    openButton().click()
    assert.deepEqual<RemoteFolderPick | null>(await picked, { hostId: 'b', path: '/home/b' })
    assert.deepEqual(harness.connects, ['a', 'b'], 'each host connects once')
  })

  it('lets a later host choice replace a host that is still connecting', async () => {
    const betaConnect = held<SshConnectionState[]>()
    const harness = stubApi(
      (hostId) =>
        hostId === 'a' ? Promise.resolve(connected('a', '/home/a')) : betaConnect.promise,
      (hostId, path) => Promise.resolve(folders(path, hostId === 'a' ? 'alpha-src' : 'beta-src')),
    )
    const picked = openRemoteFolderDialog(harness.api)
    await settle()
    chooseHost('b')
    await settle()
    chooseHost('a')
    await settle()
    assert.deepEqual(entryNames(), ['alpha-src'])

    betaConnect.resolve(connected('b', '/home/b'))
    await settle()
    assert.deepEqual(entryNames(), ['alpha-src'], 'the replaced host draws nothing')
    assert.deepEqual(harness.listings, ['a:/home/a'], 'only the chosen host was listed')
    openButton().click()
    assert.deepEqual<RemoteFolderPick | null>(await picked, { hostId: 'a', path: '/home/a' })
  })

  it('tries an unreachable host once and shows why', async () => {
    const harness = stubApi(
      () => Promise.reject(new Error('Host is down.')),
      () => Promise.resolve([]),
    )
    void openRemoteFolderDialog(harness.api, {
      projects: [{ path: '/srv/work/api', sshHost: 'a' }],
    })
    await settle()
    openButton().click()
    await settle()
    assert.deepEqual(harness.connects, ['a'])
    assert.deepEqual(harness.listings, [])
    assert.match(statusText(), /Host is down\./)
    cancelDialog()
  })

  it('falls back to / on the same connection when the start folder no longer lists', async () => {
    const harness = stubApi(
      () => Promise.resolve(connected('a', '/home/a')),
      (_hostId, path) =>
        path === '/'
          ? Promise.resolve(folders('/', 'srv'))
          : Promise.reject(new Error('No such folder.')),
    )
    void openRemoteFolderDialog(harness.api, {
      projects: [{ path: '/srv/gone/api', sshHost: 'a' }],
    })
    await settle()
    openButton().click()
    await settle()
    assert.deepEqual(harness.connects, ['a'])
    assert.deepEqual(harness.listings, ['a:/srv/gone', 'a:/'])
    assert.deepEqual(entryNames(), ['srv'])
    assert.equal(statusText(), '')
    cancelDialog()
  })
})
