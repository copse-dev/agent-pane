import type { BrowserWindow } from 'electron'
import { dialog, ipcMain } from 'electron'
import type { SshConnectionState } from '@shared/types/ssh-workspace.ts'
import { assertMainFrameSender } from '../../ipc/ipc-guards.ts'
import { readSshConfigAliases } from './ssh-config.ts'
import { findConfiguredSshHost, hostFromSshConfigAlias, listConfiguredSshHosts } from './hosts.ts'
import { getSshConnectionManager } from './connection-manager.ts'
import { listRemoteDirectory, registerRemoteWorkspaceRoot } from './remote-directory.ts'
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
import { createSshWorkspaceHandlers } from './ssh-workspace-handlers.ts'

/** Each channel checks its request came from the app window; `ssh-workspace-handlers.ts` does the rest. */
export function initSshWorkspaceIpc(win: BrowserWindow): void {
  const manager = getSshConnectionManager()

  const pushStates = (states: SshConnectionState[]): void => {
    if (!win.isDestroyed()) win.webContents.send('ssh:connection-changed', states)
  }

  manager.onChange(pushStates)

  const handlers = createSshWorkspaceHandlers({
    connections: manager,
    listHosts: listConfiguredSshHosts,
    findHost: findConfiguredSshHost,
    configAliasHosts: () => readSshConfigAliases().map(hostFromSshConfigAlias),
    credentialHostIds: listStoredSshCredentialHostIds,
    forgetCredentials: forgetSshCredentials,
    keys: {
      providers: sshHostKeyProviders,
      set: setSshHostKey,
      usesOwn: sshHostUsesOwnKeys,
      setUsesOwn: setSshHostUsesOwnKeys,
      destination: destinationOf,
      forget: forgetSshHostKeys,
    },
    askSendKeys: async (message, detail) => {
      const { response } = await dialog.showMessageBox(win, {
        type: 'warning',
        buttons: ['Send my keys', 'Cancel'],
        defaultId: 1,
        cancelId: 1,
        message,
        detail,
      })
      return response === 0
    },
    confirm: confirmNativeAction,
    listDirectory: listRemoteDirectory,
    registerRoot: registerRemoteWorkspaceRoot,
    warn: (line) => {
      console.warn(line)
    },
  })

  ipcMain.handle('ssh-workspace:list-hosts', (event) => {
    assertMainFrameSender(event, win)
    return handlers.listHosts()
  })

  ipcMain.handle('ssh-workspace:list-config-aliases', (event) => {
    assertMainFrameSender(event, win)
    return handlers.listConfigAliases()
  })

  ipcMain.handle('ssh-workspace:get-states', (event) => {
    assertMainFrameSender(event, win)
    return handlers.getStates()
  })

  ipcMain.handle('ssh-workspace:list-credential-host-ids', (event) => {
    assertMainFrameSender(event, win)
    return handlers.listCredentialHostIds()
  })

  ipcMain.handle('ssh-workspace:list-host-key-providers', (event, ...rawArgs) => {
    assertMainFrameSender(event, win)
    return handlers.listHostKeyProviders(rawArgs)
  })

  ipcMain.handle('ssh-workspace:set-host-key', (event, ...rawArgs) => {
    assertMainFrameSender(event, win)
    return handlers.setHostKey(rawArgs)
  })

  ipcMain.handle('ssh-workspace:host-uses-own-keys', (event, ...rawArgs) => {
    assertMainFrameSender(event, win)
    return handlers.hostUsesOwnKeys(rawArgs)
  })

  ipcMain.handle('ssh-workspace:set-host-uses-own-keys', (event, ...rawArgs) => {
    assertMainFrameSender(event, win)
    return handlers.setHostUsesOwnKeys(rawArgs)
  })

  ipcMain.handle('ssh-workspace:forget-host-keys', (event, ...rawArgs) => {
    assertMainFrameSender(event, win)
    handlers.forgetHostKeys(rawArgs)
  })

  ipcMain.handle('ssh-workspace:forget-credentials', (event, ...rawArgs) => {
    assertMainFrameSender(event, win)
    return handlers.forgetCredentials(rawArgs)
  })

  ipcMain.handle('ssh-workspace:connect', (event, ...rawArgs) => {
    assertMainFrameSender(event, win)
    return handlers.connect(rawArgs)
  })

  ipcMain.handle('ssh-workspace:disconnect', (event, ...rawArgs) => {
    assertMainFrameSender(event, win)
    return handlers.disconnect(rawArgs)
  })

  ipcMain.handle('ssh-workspace:reconnect', (event, ...rawArgs) => {
    assertMainFrameSender(event, win)
    return handlers.reconnect(rawArgs)
  })

  ipcMain.handle('ssh-workspace:list-directory', (event, ...rawArgs) => {
    assertMainFrameSender(event, win)
    return handlers.listDirectory(rawArgs)
  })

  ipcMain.handle('ssh-workspace:register-root', (event, ...rawArgs) => {
    assertMainFrameSender(event, win)
    return handlers.registerRoot(event.sender, rawArgs)
  })
}
