import { z } from 'zod'
import type {
  SshConnectionState,
  SshRemoteDirEntry,
  SshWorkspaceHost,
} from '@shared/types/ssh-workspace.ts'
import { keyProviderSchema, parseIpcArgs, zPathString, zSshHostId } from '../../ipc/ipc-guards.ts'
import { LEASED_KEY_MAX } from '../turn-host/turn-host-protocol.ts'

/**
 * What Settings → Machines → SSH hosts asks the main process, as plain
 * functions over injected dependencies; `ssh-workspace-ipc.ts` checks each
 * request came from the app window and hands its arguments here, unparsed.
 */

const sshBrowseSchema = z.tuple([zSshHostId, zPathString])

export interface SshWorkspaceConnections {
  listStates: () => SshConnectionState[]
  connect: (hostId: string) => Promise<unknown>
  disconnect: (hostId: string) => Promise<void>
  reconnect: (hostId: string) => Promise<unknown>
}

export interface SshWorkspaceHandlerDependencies<Sender> {
  connections: SshWorkspaceConnections
  listHosts: () => SshWorkspaceHost[]
  findHost: (hostId: string) => SshWorkspaceHost | undefined
  configAliasHosts: () => SshWorkspaceHost[]
  credentialHostIds: () => string[] | Promise<string[]>
  forgetCredentials: (hostId: string) => void
  keys: {
    providers: (hostId: string) => string[]
    set: (hostId: string, provider: string, key: string) => boolean
    usesOwn: (hostId: string) => boolean
    setUsesOwn: (hostId: string, on: boolean, expectedTo: string) => boolean
    /** The address a host's keys are bound to, or null when it is not configured. */
    destination: (hostId: string) => string | null
    forget: (hostId: string) => void
  }
  /** The native "Send your API keys" dialog: true when the user chose to send them. */
  askSendKeys: (message: string, detail: string) => Promise<boolean>
  confirm: (
    sender: Sender,
    options: { title: string; detail: string; approveLabel: string },
  ) => Promise<boolean>
  listDirectory: (hostId: string, dirPath: string) => Promise<SshRemoteDirEntry[]>
  registerRoot: (
    hostId: string,
    dirPath: string,
    confirm: (canonical: string) => Promise<boolean>,
  ) => Promise<string>
  warn: (line: string) => void
}

/** The dialog that asks before this computer's keys go with a host's turns. */
export function sendKeysDialog(host: SshWorkspaceHost): { message: string; detail: string } {
  const target = `${host.user ? `${host.user}@` : ''}${host.host}${host.port ? `:${String(host.port)}` : ''}`
  return {
    message: `Send your API keys to ${target}?`,
    detail: `Each turn on this host will take your API keys with it, so it keeps running while this computer is closed. Anyone who can use your account on that host, and its administrators, can copy them while a turn runs and keep using them until you revoke them at the provider.${
      host.copseMachineId
        ? " On this Copse machine, its gateway will also let anything running there reach those keys' model providers."
        : ''
    }`,
  }
}

/**
 * The dialog that asks before a key of its own is saved for a Copse machine:
 * its turns take the key with them, and the machine's gateway then lets
 * anything running there reach that key's model provider.
 */
export function machineKeyDialog(host: SshWorkspaceHost): { message: string; detail: string } {
  return {
    message: `Send this key to the Copse machine “${host.label}”?`,
    detail:
      "Each turn on this machine will take the key with it, and the machine's gateway will let anything running there reach the key's model provider. Anyone who can use the machine can copy the key while a turn runs and keep using it until you revoke it at the provider.",
  }
}

export interface SshWorkspaceHandlers<Sender> {
  listHosts: () => SshWorkspaceHost[]
  listConfigAliases: () => SshWorkspaceHost[]
  getStates: () => SshConnectionState[]
  listCredentialHostIds: () => string[] | Promise<string[]>
  listHostKeyProviders: (rawArgs: unknown[]) => string[]
  setHostKey: (rawArgs: unknown[]) => Promise<boolean>
  hostUsesOwnKeys: (rawArgs: unknown[]) => boolean
  setHostUsesOwnKeys: (rawArgs: unknown[]) => Promise<'saved' | 'declined' | 'missing'>
  forgetHostKeys: (rawArgs: unknown[]) => void
  forgetCredentials: (rawArgs: unknown[]) => Promise<void>
  connect: (rawArgs: unknown[]) => Promise<SshConnectionState[]>
  disconnect: (rawArgs: unknown[]) => Promise<SshConnectionState[]>
  reconnect: (rawArgs: unknown[]) => Promise<SshConnectionState[]>
  listDirectory: (rawArgs: unknown[]) => Promise<SshRemoteDirEntry[]>
  registerRoot: (sender: Sender, rawArgs: unknown[]) => Promise<string>
}

export function createSshWorkspaceHandlers<Sender>(
  deps: SshWorkspaceHandlerDependencies<Sender>,
): SshWorkspaceHandlers<Sender> {
  const hostId = (rawArgs: unknown[]): string => parseIpcArgs(zSshHostId, rawArgs)

  return {
    listHosts: (): SshWorkspaceHost[] => deps.listHosts(),
    listConfigAliases: (): SshWorkspaceHost[] => deps.configAliasHosts(),
    getStates: (): SshConnectionState[] => deps.connections.listStates(),
    listCredentialHostIds: (): string[] | Promise<string[]> => deps.credentialHostIds(),
    listHostKeyProviders: (rawArgs: unknown[]): string[] => deps.keys.providers(hostId(rawArgs)),

    /** A key the user made for this host alone, which its turns take with them. */
    setHostKey: async (rawArgs: unknown[]): Promise<boolean> => {
      const [id, provider, key] = parseIpcArgs(
        z.tuple([zSshHostId, keyProviderSchema, z.string().max(LEASED_KEY_MAX)]),
        rawArgs,
      )
      // A machine's turns open its gateway to the key's provider, so the
      // renderer alone cannot give one a key: the person agrees natively.
      const host = deps.findHost(id)
      if (key !== '' && host?.copseMachineId !== undefined) {
        const { message, detail } = machineKeyDialog(host)
        if (!(await deps.askSendKeys(message, detail))) return false
      }
      return deps.keys.set(id, provider, key)
    },

    hostUsesOwnKeys: (rawArgs: unknown[]): boolean => deps.keys.usesOwn(hostId(rawArgs)),

    /**
     * "Keep running while this computer is closed": this computer's own keys go
     * with each of the host's turns. Turning it on asks in a native dialog that
     * names the address read here, so the renderer alone cannot send the keys.
     */
    setHostUsesOwnKeys: async (rawArgs: unknown[]): Promise<'saved' | 'declined' | 'missing'> => {
      const [id, on] = parseIpcArgs(z.tuple([zSshHostId, z.boolean()]), rawArgs)
      const host = deps.findHost(id)
      const shown = deps.keys.destination(id)
      if (host === undefined || shown === null) return 'missing'
      if (on && !deps.keys.usesOwn(id)) {
        const { message, detail } = sendKeysDialog(host)
        if (!(await deps.askSendKeys(message, detail))) return 'declined'
      }
      // Bound to the address the dialog named: a host moved meanwhile is not opted in.
      return deps.keys.setUsesOwn(id, on, shown) ? 'saved' : 'missing'
    },

    forgetHostKeys: (rawArgs: unknown[]): void => {
      deps.keys.forget(hostId(rawArgs))
    },

    forgetCredentials: async (rawArgs: unknown[]): Promise<void> => {
      const id = hostId(rawArgs)
      // End the live ControlMaster too: otherwise OpenSSH would keep using an
      // already-authenticated connection after the user explicitly forgot it.
      try {
        await deps.connections.disconnect(id)
      } catch (error) {
        deps.warn(
          `[copse-panel] could not disconnect SSH host ${id} while forgetting authentication: ${
            error instanceof Error ? error.message : String(error)
          }`,
        )
      }
      deps.forgetCredentials(id)
    },

    connect: async (rawArgs: unknown[]): Promise<SshConnectionState[]> => {
      await deps.connections.connect(hostId(rawArgs))
      return deps.connections.listStates()
    },

    disconnect: async (rawArgs: unknown[]): Promise<SshConnectionState[]> => {
      await deps.connections.disconnect(hostId(rawArgs))
      return deps.connections.listStates()
    },

    reconnect: async (rawArgs: unknown[]): Promise<SshConnectionState[]> => {
      await deps.connections.reconnect(hostId(rawArgs))
      return deps.connections.listStates()
    },

    listDirectory: (rawArgs: unknown[]): Promise<SshRemoteDirEntry[]> => {
      const [id, dirPath] = parseIpcArgs(sshBrowseSchema, rawArgs)
      return deps.listDirectory(id, dirPath)
    },

    registerRoot: (sender: Sender, rawArgs: unknown[]): Promise<string> => {
      const [id, dirPath] = parseIpcArgs(sshBrowseSchema, rawArgs)
      return deps.registerRoot(id, dirPath, (canonical) =>
        deps.confirm(sender, {
          title: 'Add remote project folder?',
          detail: `Grant Copse access to ${JSON.stringify(canonical)} on SSH host ${JSON.stringify(id)}?`,
          approveLabel: 'Add folder',
        }),
      )
    },
  }
}
