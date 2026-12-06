import assert from 'node:assert/strict'
import { after, beforeEach, describe, it } from 'node:test'
import type { SshConnectionState, SshWorkspaceHost } from '@shared/types/ssh-workspace.ts'
import { IpcValidationError } from '../../ipc/ipc-guards.ts'
import { setPersistentStoreFactory } from '../storage/persistent-store.ts'
import { setSecretCipher } from '../storage/secret-cipher.ts'
import { setSetting } from '../storage/settings.ts'
import {
  destinationOf,
  forgetSshHostKeys,
  setSshHostKey,
  setSshHostUsesOwnKeys,
  sshHostKeyProviders,
  sshHostUsesOwnKeys,
} from '../ssh-worker/ssh-host-keys.ts'
import { findConfiguredSshHost } from './hosts.ts'
import {
  createSshWorkspaceHandlers,
  sendKeysDialog,
  type SshWorkspaceHandlers,
} from './ssh-workspace-handlers.ts'

const DEV: SshWorkspaceHost = {
  id: 'dev',
  label: 'Dev',
  host: 'dev.example',
  user: 'me',
  port: 2200,
}
const MACHINE: SshWorkspaceHost = {
  id: 'copse-machine-abcdef123456',
  label: 'Copse machine (Docker)',
  host: '127.0.0.1',
  port: 40123,
  user: 'copse',
  copseMachineId: 'abcdef123456',
}

interface Setup {
  /** What the native "Send your API keys" dialog answers. */
  send?: boolean
  /** What the register-root confirmation answers. */
  confirm?: boolean
  disconnectFails?: boolean
}

/** Handlers over in-memory hosts, keys and connections that record what they are asked. */
function setup(options: Setup = {}): {
  handlers: SshWorkspaceHandlers<string>
  log: string[]
  asked: Array<{ message: string; detail: string }>
  ownKeys: Map<string, string>
} {
  const hosts = [DEV, MACHINE]
  const log: string[] = []
  const asked: Array<{ message: string; detail: string }> = []
  const ownKeys = new Map<string, string>()
  const hostKeys = new Map<string, string[]>([['dev', ['anthropic']]])
  const states: SshConnectionState[] = []
  const handlers = createSshWorkspaceHandlers<string>({
    connections: {
      listStates: () => states,
      connect: (hostId) => {
        log.push(`connect ${hostId}`)
        return Promise.resolve()
      },
      disconnect: (hostId) => {
        log.push(`disconnect ${hostId}`)
        return options.disconnectFails === true
          ? Promise.reject(new Error('socket gone'))
          : Promise.resolve()
      },
      reconnect: (hostId) => {
        log.push(`reconnect ${hostId}`)
        return Promise.resolve()
      },
    },
    listHosts: () => hosts,
    findHost: (hostId) => hosts.find((host) => host.id === hostId),
    configAliasHosts: () => [{ id: 'alias', label: 'alias', host: 'alias.example' }],
    credentialHostIds: () => ['dev'],
    forgetCredentials: (hostId) => {
      log.push(`forget credentials ${hostId}`)
    },
    keys: {
      providers: (hostId) => hostKeys.get(hostId) ?? [],
      set: (hostId, provider, key) => {
        log.push(`key ${hostId} ${provider} ${key === '' ? '(cleared)' : 'set'}`)
        return hosts.some((host) => host.id === hostId)
      },
      usesOwn: (hostId) => ownKeys.has(hostId),
      setUsesOwn: (hostId, on, expectedTo) => {
        const to = hosts.find((host) => host.id === hostId)?.host
        if (to === undefined || to !== expectedTo) return false
        if (on) ownKeys.set(hostId, to)
        else ownKeys.delete(hostId)
        return true
      },
      destination: (hostId) => hosts.find((host) => host.id === hostId)?.host ?? null,
      forget: (hostId) => {
        log.push(`forget keys ${hostId}`)
      },
    },
    askSendKeys: (message, detail) => {
      asked.push({ message, detail })
      return Promise.resolve(options.send ?? true)
    },
    confirm: (sender, { title, detail }) => {
      log.push(`confirm ${sender} ${title} ${detail}`)
      return Promise.resolve(options.confirm ?? true)
    },
    listDirectory: (hostId, dirPath) => {
      log.push(`list ${hostId} ${dirPath}`)
      return Promise.resolve([{ name: 'src', path: `${dirPath}/src` }])
    },
    registerRoot: async (hostId, dirPath, confirm) => {
      if (!(await confirm(`${dirPath}/real`))) throw new Error('not confirmed')
      return `${hostId}:${dirPath}/real`
    },
    warn: (line) => {
      log.push(`warn ${line}`)
    },
  })
  return { handlers, log, asked, ownKeys }
}

describe('SSH workspace handlers', () => {
  it('lists hosts, ssh config aliases, connection states and saved logins', async () => {
    const { handlers } = setup()
    assert.deepEqual(
      handlers.listHosts().map((host) => host.id),
      ['dev', 'copse-machine-abcdef123456'],
    )
    assert.deepEqual(
      handlers.listConfigAliases().map((host) => host.id),
      ['alias'],
    )
    assert.deepEqual(handlers.getStates(), [])
    assert.deepEqual(await handlers.listCredentialHostIds(), ['dev'])
    assert.deepEqual(handlers.listHostKeyProviders(['dev']), ['anthropic'])
    assert.deepEqual(handlers.listHostKeyProviders(['copse-machine-abcdef123456']), [])
  })

  it('refuses arguments that are not what the channel takes', async () => {
    const { handlers, log } = setup()
    assert.throws(() => handlers.listHostKeyProviders([]), IpcValidationError)
    await assert.rejects(handlers.setHostKey(['dev', 'anthropic']), IpcValidationError)
    await assert.rejects(
      handlers.setHostKey(['dev', 'anthropic', 'x'.repeat(100_000)]),
      IpcValidationError,
    )
    assert.throws(() => handlers.hostUsesOwnKeys([42]), IpcValidationError)
    assert.deepEqual(log, [])
  })

  it('saves and clears a key of its own for any host, a Copse machine included', async () => {
    const { handlers, log, asked } = setup()
    assert.equal(await handlers.setHostKey(['dev', 'anthropic', 'sk-dev']), true)
    assert.equal(asked.length, 0)
    assert.equal(await handlers.setHostKey([MACHINE.id, 'openai', 'sk-machine']), true)
    assert.equal(asked.length, 1)
    assert.match(asked[0]?.message ?? '', /Copse machine/)
    assert.match(asked[0]?.detail ?? '', /gateway will let anything running there reach/)
    assert.equal(await handlers.setHostKey([MACHINE.id, 'openai', '']), true)
    assert.equal(asked.length, 1)
    assert.equal(await handlers.setHostKey(['gone', 'openai', 'sk']), false)
    assert.deepEqual(log, [
      'key dev anthropic set',
      `key ${MACHINE.id} openai set`,
      `key ${MACHINE.id} openai (cleared)`,
      'key gone openai set',
    ])
  })

  it('saves no key for a Copse machine when the person declines', async () => {
    const { handlers, log, asked } = setup({ send: false })
    assert.equal(await handlers.setHostKey([MACHINE.id, 'openai', 'sk-machine']), false)
    assert.equal(asked.length, 1)
    assert.deepEqual(log, [])
  })

  it('asks natively before this computer’s keys go with a host’s turns, and only once', async () => {
    const { handlers, asked, ownKeys } = setup()
    assert.equal(await handlers.setHostUsesOwnKeys(['dev', true]), 'saved')
    assert.equal(asked.length, 1)
    const [dialog] = asked
    assert.ok(dialog)
    assert.equal(dialog.message, 'Send your API keys to me@dev.example:2200?')
    assert.doesNotMatch(dialog.detail, /Copse machine/)
    assert.equal(handlers.hostUsesOwnKeys(['dev']), true)
    // Already on: saving again does not ask again.
    assert.equal(await handlers.setHostUsesOwnKeys(['dev', true]), 'saved')
    assert.equal(asked.length, 1)
    // Turning it off never asks.
    assert.equal(await handlers.setHostUsesOwnKeys(['dev', false]), 'saved')
    assert.equal(asked.length, 1)
    assert.equal(ownKeys.has('dev'), false)
  })

  it('lets a Copse machine take this computer’s keys, saying its gateway admits their providers', async () => {
    const { handlers, asked, ownKeys } = setup()
    assert.equal(await handlers.setHostUsesOwnKeys(['copse-machine-abcdef123456', true]), 'saved')
    const [dialog] = asked
    assert.ok(dialog)
    assert.equal(dialog.message, 'Send your API keys to copse@127.0.0.1:40123?')
    assert.match(dialog.detail, /Copse machine, its gateway will also let/)
    assert.equal(ownKeys.get('copse-machine-abcdef123456'), '127.0.0.1')
  })

  it('leaves the switch off when the user declines, and reports a host that is gone', async () => {
    const declined = setup({ send: false })
    assert.equal(await declined.handlers.setHostUsesOwnKeys(['dev', true]), 'declined')
    assert.equal(declined.ownKeys.size, 0)

    const { handlers, asked } = setup()
    assert.equal(await handlers.setHostUsesOwnKeys(['gone', true]), 'missing')
    assert.equal(asked.length, 0)
  })

  it('does not opt in a host whose address changed while the dialog was open', async () => {
    assert.equal(await turnOnWhileHostMoves(), 'missing')
  })

  it('forgets a host’s keys, and its login after ending the live connection', async () => {
    const { handlers, log } = setup()
    handlers.forgetHostKeys(['dev'])
    await handlers.forgetCredentials(['dev'])
    assert.deepEqual(log, ['forget keys dev', 'disconnect dev', 'forget credentials dev'])
  })

  it('still forgets a login when the connection cannot be ended, and says why', async () => {
    const { handlers, log } = setup({ disconnectFails: true })
    await handlers.forgetCredentials(['dev'])
    assert.deepEqual(log, [
      'disconnect dev',
      'warn [copse-panel] could not disconnect SSH host dev while forgetting authentication: socket gone',
      'forget credentials dev',
    ])
  })

  it('connects, disconnects and reconnects, answering with the states after', async () => {
    const { handlers, log } = setup()
    assert.deepEqual(await handlers.connect(['dev']), [])
    assert.deepEqual(await handlers.disconnect(['dev']), [])
    assert.deepEqual(await handlers.reconnect(['dev']), [])
    assert.deepEqual(log, ['connect dev', 'disconnect dev', 'reconnect dev'])
    await assert.rejects(handlers.connect([]), IpcValidationError)
  })

  it('browses a host’s folders and adds one only once the user confirms the real path', async () => {
    const { handlers, log } = setup()
    assert.deepEqual(await handlers.listDirectory(['dev', '/home/me']), [
      { name: 'src', path: '/home/me/src' },
    ])
    assert.equal(await handlers.registerRoot('window', ['dev', '/home/me']), 'dev:/home/me/real')
    assert.deepEqual(log, [
      'list dev /home/me',
      'confirm window Add remote project folder? Grant Copse access to "/home/me/real" on SSH host "dev"?',
    ])

    const refused = setup({ confirm: false })
    await assert.rejects(
      refused.handlers.registerRoot('window', ['dev', '/home/me']),
      /not confirmed/,
    )
  })
})

describe('sendKeysDialog', () => {
  it('names the host as the user wrote it, without a port or user it does not have', () => {
    assert.equal(
      sendKeysDialog({ id: 'x', label: 'x', host: 'box.example' }).message,
      'Send your API keys to box.example?',
    )
  })
})

/**
 * Turn the switch on for `dev` while its address changes under the open
 * dialog: the handler bound the address it showed, so nothing is saved.
 */
function turnOnWhileHostMoves(): Promise<'saved' | 'declined' | 'missing'> {
  let address = 'dev.example'
  const handlers = createSshWorkspaceHandlers<string>({
    connections: {
      listStates: () => [],
      connect: () => Promise.resolve(),
      disconnect: () => Promise.resolve(),
      reconnect: () => Promise.resolve(),
    },
    listHosts: () => [DEV],
    findHost: () => ({ ...DEV, host: address }),
    configAliasHosts: () => [],
    credentialHostIds: () => [],
    forgetCredentials: () => {},
    keys: {
      providers: () => [],
      set: () => true,
      usesOwn: () => false,
      setUsesOwn: (_hostId, _on, expectedTo) => expectedTo === address,
      destination: () => address,
      forget: () => {},
    },
    askSendKeys: () => {
      address = 'elsewhere.example'
      return Promise.resolve(true)
    },
    confirm: () => Promise.resolve(true),
    listDirectory: () => Promise.resolve([]),
    registerRoot: () => Promise.resolve(''),
    warn: () => {},
  })
  return handlers.setHostUsesOwnKeys(['dev', true])
}

// Every store in memory, so the key-store cases below reach no real profile.
const stores = new Map<string, Map<string, unknown>>()
setPersistentStoreFactory((options) => {
  const name = options.name ?? 'default'
  const values = stores.get(name) ?? new Map<string, unknown>()
  stores.set(name, values)
  return {
    get: (key): unknown => values.get(key),
    set: (key, value): void => {
      values.set(key, value)
    },
    delete: (key): void => {
      values.delete(key)
    },
    listKeys: (): string[] => [...values.keys()],
    deleteKeys: (keys): void => {
      for (const key of keys) values.delete(key)
    },
  }
})
// A stand-in for the OS keyring, at the boundary the app installs it.
setSecretCipher({
  isEncryptionAvailable: (): boolean => true,
  encryptString: (text): Buffer => Buffer.from([...Buffer.from(text)].map((byte) => byte ^ 0x55)),
  decryptString: (bytes): string =>
    Buffer.from([...bytes].map((byte) => byte ^ 0x55)).toString('utf8'),
})
after(() => {
  setPersistentStoreFactory(null)
  setSecretCipher(null)
})

const PLAIN: SshWorkspaceHost = { id: 'plain', label: 'Plain', host: 'dev.example.com', user: 'me' }

/**
 * Handlers over the real saved hosts and key store, as `ssh-workspace-ipc.ts`
 * wires them, with a "Send your API keys" dialog that answers `answer` and
 * records each address it names.
 */
function storeHandlers(answer: boolean | ((message: string) => Promise<boolean>)): {
  handlers: SshWorkspaceHandlers<string>
  asked: string[]
} {
  const asked: string[] = []
  const handlers = createSshWorkspaceHandlers<string>({
    connections: {
      listStates: () => [],
      connect: () => Promise.resolve(),
      disconnect: () => Promise.resolve(),
      reconnect: () => Promise.resolve(),
    },
    listHosts: () => [],
    findHost: findConfiguredSshHost,
    configAliasHosts: () => [],
    credentialHostIds: () => [],
    forgetCredentials: () => {},
    keys: {
      providers: sshHostKeyProviders,
      set: setSshHostKey,
      usesOwn: sshHostUsesOwnKeys,
      setUsesOwn: setSshHostUsesOwnKeys,
      destination: destinationOf,
      forget: forgetSshHostKeys,
    },
    askSendKeys: (message) => {
      asked.push(message.replace(/^Send your API keys to (.*)\?$/, '$1'))
      return typeof answer === 'boolean' ? Promise.resolve(answer) : answer(message)
    },
    confirm: () => Promise.resolve(true),
    listDirectory: () => Promise.resolve([]),
    registerRoot: () => Promise.resolve(''),
    warn: () => {},
  })
  return { handlers, asked }
}

describe('SSH host keys through the handlers, over the real key store', () => {
  beforeEach(async () => {
    await setSetting('sshWorkspaceHosts', [PLAIN, MACHINE])
    forgetSshHostKeys(PLAIN.id)
    forgetSshHostKeys(MACHINE.id)
  })

  it('names a host as the person typed it', () => {
    const named = (host: Pick<SshWorkspaceHost, 'host' | 'user' | 'port'>): string =>
      sendKeysDialog({ id: 'x', label: 'x', ...host }).message
    assert.equal(named({ host: 'box' }), 'Send your API keys to box?')
    assert.equal(named({ host: 'box', user: 'me' }), 'Send your API keys to me@box?')
    assert.equal(
      named({ host: 'box', user: 'me', port: 2200 }),
      'Send your API keys to me@box:2200?',
    )
  })

  it('keeps a key for an SSH host and for a Copse machine', async () => {
    const { handlers } = storeHandlers(true)
    assert.equal(await handlers.setHostKey([PLAIN.id, 'anthropic', 'sk-plain']), true)
    assert.deepEqual(handlers.listHostKeyProviders([PLAIN.id]), ['anthropic'])

    assert.equal(await handlers.setHostKey([MACHINE.id, 'anthropic', 'sk-machine']), true)
    assert.deepEqual(sshHostKeyProviders(MACHINE.id), ['anthropic'])
  })

  it('removes a key from a Copse machine', async () => {
    const { handlers } = storeHandlers(true)
    assert.equal(await handlers.setHostKey([MACHINE.id, 'anthropic', 'sk-machine']), true)
    assert.equal(await handlers.setHostKey([MACHINE.id, 'anthropic', '']), true)
    assert.deepEqual(sshHostKeyProviders(MACHINE.id), [])
  })

  it('sends this computer’s keys to a host only once the person agrees to its address', async () => {
    const declined = storeHandlers(false)
    assert.equal(await declined.handlers.setHostUsesOwnKeys([PLAIN.id, true]), 'declined')
    assert.deepEqual(declined.asked, ['me@dev.example.com'])
    assert.equal(sshHostUsesOwnKeys(PLAIN.id), false)

    const agreed = storeHandlers(true)
    assert.equal(await agreed.handlers.setHostUsesOwnKeys([PLAIN.id, true]), 'saved')
    assert.equal(sshHostUsesOwnKeys(PLAIN.id), true)

    // Already opted in to this address: turning it on again does not ask again.
    const again = storeHandlers(false)
    assert.equal(await again.handlers.setHostUsesOwnKeys([PLAIN.id, true]), 'saved')
    assert.deepEqual(again.asked, [])
  })

  it('turns this computer’s keys off without asking', async () => {
    assert.equal(setSshHostUsesOwnKeys(PLAIN.id, true), true)
    const { handlers, asked } = storeHandlers(true)
    assert.equal(await handlers.setHostUsesOwnKeys([PLAIN.id, false]), 'saved')
    assert.deepEqual(asked, [])
    assert.equal(sshHostUsesOwnKeys(PLAIN.id), false)
  })

  it('asks before this computer’s keys go to a Copse machine, and turns them off without asking', async () => {
    const { handlers, asked } = storeHandlers(true)
    assert.equal(await handlers.setHostUsesOwnKeys([MACHINE.id, true]), 'saved')
    assert.deepEqual(asked, ['copse@127.0.0.1:40123'])
    assert.equal(sshHostUsesOwnKeys(MACHINE.id), true)
    assert.equal(await handlers.setHostUsesOwnKeys([MACHINE.id, false]), 'saved')
    assert.deepEqual(asked, ['copse@127.0.0.1:40123'])
    assert.equal(sshHostUsesOwnKeys(MACHINE.id), false)
  })

  it('reports a host that is not configured as missing', async () => {
    const { handlers, asked } = storeHandlers(true)
    assert.equal(await handlers.setHostUsesOwnKeys(['gone', true]), 'missing')
    assert.deepEqual(asked, [])
  })

  it('does not opt in a host that moved while the person was asked', async () => {
    const { handlers } = storeHandlers(async (message) => {
      await setSetting('sshWorkspaceHosts', [{ ...PLAIN, host: 'elsewhere.example.com' }, MACHINE])
      return message === 'Send your API keys to me@dev.example.com?'
    })
    assert.equal(await handlers.setHostUsesOwnKeys([PLAIN.id, true]), 'missing')
    assert.equal(sshHostUsesOwnKeys(PLAIN.id), false)
  })
})
