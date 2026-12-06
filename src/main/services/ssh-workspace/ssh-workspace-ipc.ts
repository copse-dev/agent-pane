import type { BrowserWindow } from 'electron'
import { dialog, ipcMain } from 'electron'
import type { SshConnectionState, SshWorkspaceHost } from '@shared/types/ssh-workspace.ts'
import {
  assertMainFrameSender,
  IpcValidationError,
  keyProviderSchema,
  parseIpcArgs,
  zPathString,
  zSshHostId,
} from '../../ipc/ipc-guards.ts'
import { readSshConfigAliases } from './ssh-config.ts'
import { findConfiguredSshHost, hostFromSshConfigAlias, listConfiguredSshHosts } from './hosts.ts'
import { getSshConnectionManager } from './connection-manager.ts'
import { listRemoteDirectory, registerRemoteWorkspaceRoot } from './remote-directory.ts'
import { z } from 'zod'
import { forgetSshCredentials } from './ssh-credential-cache.ts'
import { listStoredSshCredentialHostIds } from './ssh-credential-store.ts'
import { confirmNativeAction } from '../native-human-confirmation.ts'
import {
  destinationOf,
  forgetSshHostKeys,
  setSshHostKey,
  setSshHostUsesOwnKeys,
  sshHostKeyProviders,
  sshHostUsesOwnKeys,
} from '../ssh-worker/ssh-host-keys.ts'
import { LEASED_KEY_MAX } from '../turn-host/turn-host-protocol.ts'

const sshBrowseSchema = z.tuple([zSshHostId, zPathString])

/** Keep `key` for `provider` on this host; removing one is always allowed, but a Copse machine takes none (see below). */
export function setSshHostKeyUnlessMachine(hostId: string, provider: string, key: string): boolean {
  if (key !== '' && findConfiguredSshHost(hostId)?.copseMachineId) return false
  return setSshHostKey(hostId, provider, key)
}

/** `user@host:port` as the person typed the host, for the question that names it. */
export function sshHostTarget(host: Pick<SshWorkspaceHost, 'host' | 'user' | 'port'>): string {
  return `${host.user ? `${host.user}@` : ''}${host.host}${host.port ? `:${String(host.port)}` : ''}`
}

/**
 * "Keep running while this computer is closed": this computer's own keys go
 * with each of the host's turns. Turning it on asks `confirmSend` (a native
 * dialog in the app) about the address read here, so the renderer alone cannot
 * send the keys.
 */
export async function setSshHostOwnKeysAfterAsking(
  hostId: string,
  on: boolean,
  confirmSend: (target: string) => Promise<boolean>,
): Promise<'saved' | 'declined' | 'missing'> {
  const host = findConfiguredSshHost(hostId)
  const shown = destinationOf(hostId)
  if (host === undefined || shown === null) return 'missing'
  // A Copse machine's gateway admits GitHub only until R8 step 2 adds the
  // model providers, so keys sent there would only break its turns.
  if (on && host.copseMachineId) return 'declined'
  if (on && !sshHostUsesOwnKeys(hostId) && !(await confirmSend(sshHostTarget(host)))) {
    return 'declined'
  }
  // Bound to the address the dialog named: a host moved meanwhile is not opted in.
  return setSshHostUsesOwnKeys(hostId, on, shown) ? 'saved' : 'missing'
}

export function initSshWorkspaceIpc(win: BrowserWindow): void {
  const manager = getSshConnectionManager()

  const pushStates = (states: SshConnectionState[]): void => {
    if (!win.isDestroyed()) win.webContents.send('ssh:connection-changed', states)
  }

  manager.onChange(pushStates)

  ipcMain.handle('ssh-workspace:list-hosts', (event) => {
    assertMainFrameSender(event, win)
    return listConfiguredSshHosts()
  })

  ipcMain.handle('ssh-workspace:list-config-aliases', (event) => {
    assertMainFrameSender(event, win)
    return readSshConfigAliases().map(hostFromSshConfigAlias)
  })

  ipcMain.handle('ssh-workspace:get-states', (event) => {
    assertMainFrameSender(event, win)
    return manager.listStates()
  })

  ipcMain.handle('ssh-workspace:list-credential-host-ids', (event) => {
    assertMainFrameSender(event, win)
    return listStoredSshCredentialHostIds()
  })

  ipcMain.handle('ssh-workspace:list-host-key-providers', (event, ...rawArgs) => {
    assertMainFrameSender(event, win)
    return sshHostKeyProviders(parseIpcArgs(zSshHostId, rawArgs))
  })

  // A key the user made for this host alone, which its turns take with them.
  ipcMain.handle('ssh-workspace:set-host-key', (event, ...rawArgs) => {
    assertMainFrameSender(event, win)
    const [hostId, provider, key] = parseIpcArgs(
      z.tuple([zSshHostId, keyProviderSchema, z.string().max(LEASED_KEY_MAX)]),
      rawArgs,
    )
    return setSshHostKeyUnlessMachine(hostId, provider, key)
  })

  ipcMain.handle('ssh-workspace:host-uses-own-keys', (event, ...rawArgs) => {
    assertMainFrameSender(event, win)
    return sshHostUsesOwnKeys(parseIpcArgs(zSshHostId, rawArgs))
  })

  // The native dialog names the address `setSshHostOwnKeysAfterAsking` read.
  ipcMain.handle(
    'ssh-workspace:set-host-uses-own-keys',
    async (event, ...rawArgs): Promise<'saved' | 'declined' | 'missing'> => {
      assertMainFrameSender(event, win)
      const [hostId, on] = parseIpcArgs(z.tuple([zSshHostId, z.boolean()]), rawArgs)
      return setSshHostOwnKeysAfterAsking(hostId, on, async (target) => {
        const { response } = await dialog.showMessageBox(win, {
          type: 'warning',
          buttons: ['Send my keys', 'Cancel'],
          defaultId: 1,
          cancelId: 1,
          message: `Send your API keys to ${target}?`,
          detail:
            'Each turn on this host will take your API keys with it, so it keeps running while this computer is closed. Anyone who can use your account on that host, and its administrators, can copy them while a turn runs and keep using them until you revoke them at the provider.',
        })
        return response === 0
      })
    },
  )

  ipcMain.handle('ssh-workspace:forget-host-keys', (event, ...rawArgs) => {
    assertMainFrameSender(event, win)
    forgetSshHostKeys(parseIpcArgs(zSshHostId, rawArgs))
  })

  ipcMain.handle('ssh-workspace:forget-credentials', async (event, ...rawArgs) => {
    assertMainFrameSender(event, win)
    const hostId = parseIpcArgs(zSshHostId, rawArgs)
    // End the live ControlMaster too: otherwise OpenSSH would keep using an
    // already-authenticated connection after the user explicitly forgot it.
    try {
      await manager.disconnect(hostId)
    } catch (error) {
      console.warn(
        `[copse-panel] could not disconnect SSH host ${hostId} while forgetting authentication:`,
        error instanceof Error ? error.message : error,
      )
    }
    forgetSshCredentials(hostId)
  })

  ipcMain.handle('ssh-workspace:connect', async (event, ...rawArgs) => {
    try {
      assertMainFrameSender(event, win)
      const hostId = parseIpcArgs(zSshHostId, rawArgs)
      await manager.connect(hostId)
      return manager.listStates()
    } catch (err) {
      if (err instanceof IpcValidationError) throw err
      throw err
    }
  })

  ipcMain.handle('ssh-workspace:disconnect', async (event, ...rawArgs) => {
    try {
      assertMainFrameSender(event, win)
      const hostId = parseIpcArgs(zSshHostId, rawArgs)
      await manager.disconnect(hostId)
      return manager.listStates()
    } catch (err) {
      if (err instanceof IpcValidationError) throw err
      throw err
    }
  })

  ipcMain.handle('ssh-workspace:reconnect', async (event, ...rawArgs) => {
    try {
      assertMainFrameSender(event, win)
      const hostId = parseIpcArgs(zSshHostId, rawArgs)
      await manager.reconnect(hostId)
      return manager.listStates()
    } catch (err) {
      if (err instanceof IpcValidationError) throw err
      throw err
    }
  })

  ipcMain.handle('ssh-workspace:list-directory', async (event, ...rawArgs) => {
    try {
      assertMainFrameSender(event, win)
      const [hostId, dirPath] = parseIpcArgs(sshBrowseSchema, rawArgs)
      return await listRemoteDirectory(hostId, dirPath)
    } catch (err) {
      if (err instanceof IpcValidationError) throw err
      throw err
    }
  })

  ipcMain.handle('ssh-workspace:register-root', async (event, ...rawArgs) => {
    try {
      assertMainFrameSender(event, win)
      const [hostId, dirPath] = parseIpcArgs(sshBrowseSchema, rawArgs)
      return await registerRemoteWorkspaceRoot(hostId, dirPath, (canonical) =>
        confirmNativeAction(event.sender, {
          title: 'Add remote project folder?',
          detail: `Grant Copse access to ${JSON.stringify(canonical)} on SSH host ${JSON.stringify(hostId)}?`,
          approveLabel: 'Add folder',
        }),
      )
    } catch (err) {
      if (err instanceof IpcValidationError) throw err
      throw err
    }
  })
}
