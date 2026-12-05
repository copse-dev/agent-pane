import assert from 'node:assert/strict'
import { after, describe, it } from 'node:test'
import type { ProviderDescription } from '../providers/provider-description.ts'
import { setPersistentStoreFactory } from '../storage/persistent-store.ts'
import { setSecretCipher } from '../storage/secret-cipher.ts'
import { setApiKey, setSetting } from '../storage/settings.ts'
import {
  forgetSshHostKeys,
  sshConnectionReachesSavedHost,
  setSshHostKey,
  setSshHostUsesOwnKeys,
  sshHostHasKeys,
  sshHostKeyLease,
  sshHostKeyProviders,
  sshHostUsesOwnKeys,
} from './ssh-host-keys.ts'

// Every store in memory, so nothing here reaches a real profile.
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
after(() => {
  setPersistentStoreFactory(null)
  setSecretCipher(null)
})

/** A stand-in for the OS keyring, at the boundary the app installs it. */
function useCipher(): void {
  setSecretCipher({
    isEncryptionAvailable: (): boolean => true,
    encryptString: (text): Buffer => Buffer.from([...Buffer.from(text)].map((byte) => byte ^ 0x55)),
    decryptString: (bytes): string =>
      Buffer.from([...bytes].map((byte) => byte ^ 0x55)).toString('utf8'),
  })
}

async function hostAt(host: string, user?: string): Promise<void> {
  await setSetting('sshWorkspaceHosts', [
    { id: 'dev', label: 'Dev', host, ...(user === undefined ? {} : { user }) },
  ])
}

/** The key the store gives a turn on `dev` for Anthropic, or null. */
async function leasedKey(): Promise<string | null> {
  const lease = await sshHostKeyLease('dev', ['claude'], 1000, async () => CLAUDE)
  return lease?.routes[0]?.apiKey ?? null
}

const CLAUDE: ProviderDescription = {
  kind: 'anthropic',
  model: 'claude',
  apiKeySlug: 'anthropic',
  params: {},
}

const DESCRIPTIONS: Record<string, ProviderDescription> = {
  claude: CLAUDE,
  gpt: {
    kind: 'openai',
    model: 'gpt',
    apiKeySlug: 'openai',
    params: {},
    serviceTier: null,
    forceChatCompletions: false,
  },
  studio: {
    kind: 'lm-studio',
    model: 'studio',
    apiKeySlug: 'lm-studio',
    params: {},
    url: 'http://127.0.0.1:1234',
  },
}

async function resolve(model: string): Promise<ProviderDescription> {
  const description = DESCRIPTIONS[model]
  if (description === undefined) throw new Error(`no provider for ${model}`)
  return description
}

describe('sshHostKeyLease', () => {
  it("leases only the host's own keys, for the models that need one", async () => {
    const asked: string[] = []
    const keyFor = (
      hostId: string,
      { apiKeySlug: provider }: ProviderDescription,
    ): string | null => {
      asked.push(`${hostId} ${provider}`)
      if (provider === 'anthropic') return 'sk-host'
      // Longer than a dispatch may carry: sending it would leave the turn unsent.
      if (provider === 'openai') return 'x'.repeat(5_000)
      return null
    }
    const lease = await sshHostKeyLease(
      'dev',
      ['claude', 'gpt', 'studio', 'unknown'],
      1000,
      resolve,
      keyFor,
    )
    assert.deepEqual(lease, {
      expiresAt: 1000,
      routes: [{ model: 'claude', description: DESCRIPTIONS['claude'], apiKey: 'sk-host' }],
    })
    // A local server is never asked for, and neither is a model the app cannot resolve.
    assert.deepEqual(asked, ['dev anthropic', 'dev openai'])
  })

  it('leases at most as many models as a dispatch carries', async () => {
    const models = Array.from({ length: 20 }, (_, i) => `claude-${String(i)}`)
    const lease = await sshHostKeyLease(
      'dev',
      models,
      1000,
      async (model) => ({ ...CLAUDE, model }),
      () => 'sk-host',
    )
    assert.equal(lease?.routes.length, 16)
  })

  it('leases nothing when the host has no key for any of its models', async () => {
    assert.equal(
      await sshHostKeyLease('dev', ['gpt', 'studio'], 1000, resolve, () => null),
      undefined,
    )
  })
})

describe('SSH host key store', () => {
  it('keeps a key encrypted, for the machine the host pointed at when it was saved', async () => {
    useCipher()
    await hostAt('dev.example', 'me')
    assert.equal(setSshHostKey('dev', 'anthropic', ' sk-host '), true)
    assert.deepEqual(sshHostKeyProviders('dev'), ['anthropic'])
    assert.ok(!JSON.stringify([...(stores.get('ssh-host-keys') ?? new Map())]).includes('sk-host'))
    assert.equal(await leasedKey(), 'sk-host')

    // The host now points elsewhere: the key is not handed on.
    await hostAt('other.example', 'me')
    assert.deepEqual(sshHostKeyProviders('dev'), [])
    assert.equal(await leasedKey(), null)
    await hostAt('me@dev.example')
    assert.equal(await leasedKey(), null)

    // Back where it was saved: leased again.
    await hostAt('dev.example', 'me')
    assert.equal(await leasedKey(), 'sk-host')

    // Removed, and forgotten with the host.
    assert.equal(setSshHostKey('dev', 'anthropic', ''), true)
    assert.equal(await leasedKey(), null)
    setSshHostKey('dev', 'anthropic', 'sk-again')
    forgetSshHostKeys('dev')
    assert.deepEqual(sshHostKeyProviders('dev'), [])
  })

  it('saves nothing without a keyring, or for a host that is not configured', async () => {
    setSecretCipher(null)
    await hostAt('dev.example')
    assert.equal(setSshHostKey('dev', 'anthropic', 'sk-host'), false)
    // A keyring that refuses, as a locked one does.
    setSecretCipher({
      isEncryptionAvailable: (): boolean => true,
      encryptString: (): Buffer => {
        throw new Error("Couldn't access platform storage")
      },
      decryptString: (): string => '',
    })
    assert.equal(setSshHostKey('dev', 'anthropic', 'sk-host'), false)
    useCipher()
    assert.equal(setSshHostKey('gone', 'anthropic', 'sk-host'), false)
    assert.deepEqual(sshHostKeyProviders('dev'), [])
    assert.deepEqual(sshHostKeyProviders('gone'), [])
  })

  it("lends a host this computer's own keys only once opted in, and its own key first", async () => {
    useCipher()
    await hostAt('dev.example', 'me')
    // A stand-in laptop key, in the in-memory settings store.
    setApiKey('anthropic', 'sk-laptop')
    assert.equal(sshHostHasKeys('dev'), false)
    assert.equal(await leasedKey(), null)

    assert.equal(setSshHostUsesOwnKeys('dev', true), true)
    assert.equal(sshHostUsesOwnKeys('dev'), true)
    assert.equal(sshHostHasKeys('dev'), true)
    assert.equal(await leasedKey(), 'sk-laptop')

    // A key made for the host wins over this computer's.
    setSshHostKey('dev', 'anthropic', 'sk-host')
    assert.equal(await leasedKey(), 'sk-host')
    // Its key unreadable (the keyring locked): nothing goes, not this computer's.
    setSecretCipher({
      isEncryptionAvailable: (): boolean => true,
      encryptString: (text): Buffer => Buffer.from(text),
      decryptString: (): string => {
        throw new Error('locked')
      },
    })
    assert.equal(await leasedKey(), null)
    useCipher()
    setSshHostKey('dev', 'anthropic', '')

    // Asked about one address, saved only while the host still points there.
    setSshHostUsesOwnKeys('dev', false)
    assert.equal(setSshHostUsesOwnKeys('dev', true, 'elsewhere'), false)
    assert.equal(sshHostUsesOwnKeys('dev'), false)
    setSshHostUsesOwnKeys('dev', true)

    // A connection opened before an edit reaches the old machine: no keys over it.
    assert.equal(sshConnectionReachesSavedHost('dev', { host: 'dev.example', user: 'me' }), true)
    assert.equal(sshConnectionReachesSavedHost('dev', { host: 'old.example', user: 'me' }), false)
    assert.equal(sshConnectionReachesSavedHost('gone', { host: 'dev.example', user: 'me' }), false)

    // Edited while a model resolves: nothing is read for the old connection.
    const leaseOver = sshHostKeyLease(
      'dev',
      ['claude'],
      Date.now() + 60_000,
      async () => {
        // Moved, and opted in at the new address, before the key is read.
        await hostAt('elsewhere.example', 'me')
        setSshHostUsesOwnKeys('dev', true)
        return CLAUDE
      },
      undefined,
      { host: 'dev.example', user: 'me' },
    )
    assert.equal(await leaseOver, undefined)
    await hostAt('dev.example', 'me')
    setSshHostUsesOwnKeys('dev', true)

    // Moved elsewhere: the opt-in does not follow.
    await hostAt('other.example', 'me')
    assert.equal(sshHostUsesOwnKeys('dev'), false)
    assert.equal(await leasedKey(), null)
    await hostAt('dev.example', 'me')
    assert.equal(await leasedKey(), 'sk-laptop')

    // Off, or forgotten with the host.
    assert.equal(setSshHostUsesOwnKeys('dev', false), true)
    assert.equal(await leasedKey(), null)
    setSshHostUsesOwnKeys('dev', true)
    forgetSshHostKeys('dev')
    assert.equal(sshHostUsesOwnKeys('dev'), false)
    assert.equal(setSshHostUsesOwnKeys('gone', true), false)
  })
})
