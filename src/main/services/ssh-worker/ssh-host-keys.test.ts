import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { ProviderDescription } from '../providers/provider-description.ts'
import { sshHostKeyLease } from './ssh-host-keys.ts'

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
    const keyFor = (hostId: string, provider: string): string | null => {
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
