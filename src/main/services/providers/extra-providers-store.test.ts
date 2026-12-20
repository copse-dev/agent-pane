import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import {
  getResolvedExtraProviders,
  getResolvedExtraProvider,
  saveExtraProvider,
  deleteExtraProvider,
} from './extra-providers-store.ts'
import { getSetting, setSetting, setApiKey, hasApiKey, deleteApiKey } from '../storage/settings.ts'
import { setApprovalHandler } from '../approval.ts'
import { BUILTIN_EXTRA_PROVIDER_SLUGS } from '@copse/llm/extra-providers.ts'
import { installInMemorySecretCipher } from '../storage/secret-cipher.test-support.ts'

installInMemorySecretCipher()

const slugs = (): string[] => getResolvedExtraProviders().map((p) => p.id)
const PRESETS = [...BUILTIN_EXTRA_PROVIDER_SLUGS]

describe('extra-providers-store', () => {
  beforeEach(async () => {
    await setSetting('extraProviders', [])
    await setSetting('approvedProviderHosts', [])
    await setSetting('providerAllowUserApproval', true)
    // Custom cloud hosts require approval (issue #438); auto-approve in unit tests.
    setApprovalHandler(async () => ({ approved: true, remember: true }))
  })

  afterEach(() => {
    setApprovalHandler(null)
    deleteApiKey('classifier-foo')
  })

  it('resolves the shipped presets when nothing is stored', () => {
    const providers = getResolvedExtraProviders()
    assert.deepEqual(slugs(), PRESETS)
    assert.ok(providers.every((p) => p.builtin))
  })

  it('derives a slug from the base URL when none is given', async () => {
    await saveExtraProvider({ label: 'Acme AI', baseUrl: 'https://api.acme.example/v1' })
    const acme = getResolvedExtraProvider('acme')
    assert.ok(acme)
    assert.equal(acme.builtin, false)
    assert.equal(acme.label, 'Acme AI')
    assert.equal(acme.prefix, 'acme:')
  })

  it('persists a custom provider Responses API selection', async () => {
    await saveExtraProvider({
      label: 'Acme AI',
      baseUrl: 'https://api.acme.example/v1',
      apiStyle: 'responses',
    })
    assert.equal(getResolvedExtraProvider('acme')?.apiStyle, 'responses')
    assert.equal(
      getSetting<Array<{ slug: string; apiStyle?: string }>>('extraProviders', [])[0]?.apiStyle,
      'responses',
    )
  })

  it('disambiguates a second provider on the same host instead of clobbering', async () => {
    await saveExtraProvider({ baseUrl: 'https://api.acme.example/v1' })
    await saveExtraProvider({ baseUrl: 'https://api.acme.example/v1' })
    assert.deepEqual(slugs(), [...PRESETS, 'acme', 'acme-2'])
  })

  it('reserves classifier credential IDs before host approval or persistence', async () => {
    let approved = false
    setApprovalHandler(async () => {
      approved = true
      return { approved: true, remember: true }
    })
    setApiKey('classifier-foo', 'classifier-secret')
    await assert.rejects(
      saveExtraProvider({ slug: 'classifier-foo', baseUrl: 'https://api.acme.example/v1' }),
      /reserved for classifier/,
    )
    assert.equal(approved, false)
    assert.equal(getResolvedExtraProvider('classifier-foo'), null)
    await assert.rejects(deleteExtraProvider('classifier-foo'), /classifier profile/)
    assert.equal(hasApiKey('classifier-foo'), true)
  })

  it('leaves the Copse machines key namespace to Copse machines', async () => {
    setApiKey('copse-machines-scaleway', 'scaleway-secret')
    try {
      await assert.rejects(
        saveExtraProvider({
          slug: 'copse-machines-scaleway',
          baseUrl: 'https://api.acme.example/v1',
        }),
        /reserved for Copse machines/,
      )
      await assert.rejects(deleteExtraProvider('copse-machines-scaleway'), /Settings → Machines/)
      assert.equal(hasApiKey('copse-machines-scaleway'), true)
      await saveExtraProvider({ baseUrl: 'https://copse-machines-x.example/v1' })
      assert.ok(!slugs().some((slug) => slug.startsWith('copse-machines-')))
    } finally {
      deleteApiKey('copse-machines-scaleway')
    }
  })

  it('keeps generated chat provider slugs outside the classifier namespace', async () => {
    await saveExtraProvider({ baseUrl: 'https://api.classifier-foo.example/v1' })
    await saveExtraProvider({ baseUrl: 'https://api.classifier-foo.example/v1' })
    assert.deepEqual(slugs(), [...PRESETS, 'provider-classifier-foo', 'provider-classifier-foo-2'])
  })

  it('still removes a legacy chat provider with a now-reserved slug', async () => {
    await setSetting('extraProviders', [
      { slug: 'classifier-foo', baseUrl: 'https://api.acme.example/v1' },
    ])
    setApiKey('classifier-foo', 'legacy-chat-secret')
    assert.ok(getResolvedExtraProvider('classifier-foo'))
    await deleteExtraProvider('classifier-foo')
    assert.equal(getResolvedExtraProvider('classifier-foo'), null)
    assert.equal(hasApiKey('classifier-foo'), false)
  })

  it('preserves providers saved concurrently', async () => {
    let releaseApproval: (() => void) | undefined
    let markApprovalStarted: (() => void) | undefined
    const approvalStarted = new Promise<void>((resolve) => {
      markApprovalStarted = resolve
    })
    const approvalReleased = new Promise<void>((resolve) => {
      releaseApproval = resolve
    })
    setApprovalHandler(async () => {
      markApprovalStarted?.()
      await approvalReleased
      return { approved: true, remember: true }
    })

    const saveCustom = saveExtraProvider({
      slug: 'acme',
      baseUrl: 'https://api.acme.example/v1',
    })
    await approvalStarted
    await saveExtraProvider({ slug: 'mistral', includeUsage: false })
    releaseApproval?.()
    await saveCustom

    assert.deepEqual(
      getSetting<Array<{ slug: string }>>('extraProviders', []).map((provider) => provider.slug),
      ['mistral', 'acme'],
    )
  })

  it('treats an explicit slug as an in-place edit (the frozen slug)', async () => {
    await saveExtraProvider({
      slug: 'acme',
      baseUrl: 'https://api.acme.example/v1',
      label: 'A',
    })
    await saveExtraProvider({
      slug: 'acme',
      baseUrl: 'https://api.acme.example/v1',
      label: 'B',
    })
    assert.equal(slugs().filter((s) => s === 'acme').length, 1)
    assert.equal(getResolvedExtraProvider('acme')?.label, 'B')
  })

  it('stores a built-in slug as an override, not a fourth provider', async () => {
    await saveExtraProvider({ slug: 'mistral', includeUsage: false, fallbackContextWindow: 4096 })
    assert.equal(getResolvedExtraProviders().length, PRESETS.length)
    const mistral = getResolvedExtraProvider('mistral')
    assert.ok(mistral)
    assert.equal(mistral.label, 'Mistral') // locked
    assert.equal(mistral.baseUrl, 'https://api.mistral.ai/v1') // locked
    assert.equal(mistral.includeUsage, false) // overridden
    assert.equal(mistral.fallbackContextWindow, 4096) // overridden
  })

  it('deletes a custom provider and its stored key', async () => {
    await saveExtraProvider({ slug: 'acme', baseUrl: 'https://api.acme.example/v1' })
    setApiKey('acme', 'sk-secret')
    assert.ok(hasApiKey('acme'))

    await deleteExtraProvider('acme')
    assert.deepEqual(slugs(), PRESETS)
    assert.equal(hasApiKey('acme'), false)
  })

  it('rejects saving a custom provider when the host is denied', async () => {
    setApprovalHandler(async () => ({ approved: false, remember: false }))
    await assert.rejects(
      () => saveExtraProvider({ label: 'Evil', baseUrl: 'https://evil.example/v1' }),
      /not approved/,
    )
    assert.equal(getResolvedExtraProvider('evil'), null)
  })

  it('rejects unsafe credential URLs before asking for host approval', async () => {
    let approvalRequested = false
    setApprovalHandler(async () => {
      approvalRequested = true
      return { approved: true, remember: true }
    })
    await assert.rejects(
      () => saveExtraProvider({ label: 'Plaintext', baseUrl: 'http://api.example.com/v1' }),
      /only use http: for loopback hosts/,
    )
    assert.equal(approvalRequested, false)
    assert.equal(getResolvedExtraProvider('example'), null)
  })

  it('reverts a built-in override on delete but keeps its key', async () => {
    await saveExtraProvider({ slug: 'mistral', includeUsage: false })
    setApiKey('mistral', 'sk-mistral')
    assert.equal(getResolvedExtraProvider('mistral')?.includeUsage, false)

    await deleteExtraProvider('mistral')
    assert.equal(getResolvedExtraProvider('mistral')?.includeUsage, true) // back to shipped default
    assert.ok(hasApiKey('mistral')) // key preserved
  })
})
