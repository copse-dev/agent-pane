import type { LLMMessage } from '@copse/llm/wire-types.ts'
import { describe, it, beforeEach, afterEach, mock } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  testLmStudio,
  listLmStudioModels,
  listLmStudioModelInfo,
  invalidateLmStudioModelsCache,
  isLocalChatModel,
  buildSubagentRoute,
  buildReviewRoute,
  buildProvider,
  describeProvider,
  normalizeRoleModelSelection,
} from './provider-selection.ts'
import { setSetting, setApiKey } from '../storage/settings.ts'
import { MockLLMProvider } from '@copse/llm/mock-provider.ts'
import { createProvider } from '@copse/llm/create-provider.ts'
import { AnthropicProvider } from '@copse/llm/anthropic-provider.ts'
import type { LLMProvider } from '@shared/types'
import { expectStringRecord } from '@shared/unknown-value.ts'
import { isRecord } from '@copse/std/unknown-value.ts'
import { safeJsonParse } from '@copse/std/safe-json.ts'
import { jsonResponse } from './test-response.ts'
import { installInMemorySecretCipher } from '../storage/secret-cipher.test-support.ts'
import { seedHandEditedSetting } from '../storage/settings.test-support.ts'

installInMemorySecretCipher()

const SOURCE_PATH = resolve(process.cwd(), 'src/main/services/providers/lm-studio-models.ts')

function stubFetch(impl: typeof fetch): () => void {
  const original = globalThis.fetch
  globalThis.fetch = impl
  return () => {
    globalThis.fetch = original
  }
}

function authHeader(init?: RequestInit): string | undefined {
  const headers = init?.headers
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return undefined
  return expectStringRecord(headers)['Authorization']
}

describe('model maker execution policy', () => {
  afterEach(async () => {
    await setSetting('blockedModelMakers', [])
  })

  it('rejects a blocked maker before building a direct or OpenRouter provider', async () => {
    await setSetting('blockedModelMakers', ['xai'])
    await assert.rejects(
      () => describeProvider('openrouter:x-ai/grok-4.5'),
      /xAI models are blocked/,
    )
    await assert.rejects(() => describeProvider('grok-4.5'), /xAI models are blocked/)
  })
})

describe('native ChatGPT plan provider routing', () => {
  it('preserves role selections and rejects unsupported container descriptions rather than billing an API key', async () => {
    const model = 'chatgpt-plan:oaiapp_account#gpt-6.1-sol'
    assert.equal(normalizeRoleModelSelection(model), model)
    await assert.rejects(describeProvider(model), /prototype runs on this desktop/)
    const provider = await buildProvider(model)
    await assert.rejects(async () => {
      for await (const chunk of provider.stream([{ role: 'user', content: 'hello' }], []))
        assert.ok(chunk)
    }, /Reconnect this ChatGPT account/)
  })
})

describe('lm-studio-models source integrity', () => {
  it('contains no embedded null bytes', () => {
    const src = readFileSync(SOURCE_PATH)
    assert.equal(
      src.includes(0x00),
      false,
      'lm-studio-models.ts must remain plain UTF-8 text (null bytes break tooling and cache keys)',
    )
  })
})

describe('subagent local model routing', () => {
  let restoreFetch: (() => void) | undefined

  beforeEach(() => {
    setApiKey('anthropic', 'sk-ant-routing-test')
    setApiKey('openai', 'sk-routing-test')
  })

  afterEach(async () => {
    restoreFetch?.()
    restoreFetch = undefined
    await setSetting('localSubagentsEnabled', true)
    await setSetting('subagentModel', '')
    await setSetting('localDefaultModel', '')
    await setSetting('reviewModel', '')
    await setSetting('roleModels', {})
    await setSetting('localServerUrl', 'http://127.0.0.1:1234/v1')
    setApiKey('anthropic', '')
    setApiKey('openai', '')
  })

  it('detects local chat models', () => {
    assert.equal(isLocalChatModel('lm-studio'), true)
    assert.equal(isLocalChatModel('lmstudio:qwen2.5-3b'), true)
    assert.equal(isLocalChatModel('claude-sonnet-4-6'), false)
    assert.equal(isLocalChatModel('gpt-4o'), false)
  })

  it('returns null when the selected research model matches the parent', async () => {
    await setSetting('subagentModel', 'local-model')
    const route = await buildSubagentRoute('lmstudio:local-model')
    assert.equal(route, null)
  })

  it('returns null when local subagent routing is disabled', async () => {
    await setSetting('localSubagentsEnabled', false)
    const route = await buildSubagentRoute('claude-sonnet-4-6')
    assert.equal(route, null)
  })

  it('routes cloud chat models to the configured subagent local model', async () => {
    await setSetting('subagentModel', 'explore-model')
    restoreFetch = stubFetch(async () =>
      jsonResponse({ data: [{ id: 'explore-model', context_length: 32_768 }] }),
    )

    const route = await buildSubagentRoute('claude-sonnet-4-6')
    assert.ok(route)
    assert.equal(route.contextWindow, 32_768)
    assert.equal(route.toolSchemaReserve, 2_500)
  })

  it('routes research through a configured cloud model', async () => {
    await setSetting('subagentModel', 'claude-haiku-4-5')
    const route = await buildSubagentRoute('gpt-5')
    assert.ok(route)
    assert.equal(route.usageModel, 'claude-haiku-4-5')
    assert.equal(route.toolSchemaReserve, 1_000)
  })

  it('falls back to the default local model when subagent model is auto', async () => {
    await setSetting('localDefaultModel', 'default-local')
    restoreFetch = stubFetch(async () => jsonResponse({ data: [{ id: 'default-local' }] }))

    const route = await buildSubagentRoute('gpt-4o')
    assert.ok(route)
    assert.equal(route.contextWindow, 8192)
  })

  /**
   * Onboarding writes an `auto:` rule into every role it configures, so a role
   * setting routinely holds a rule rather than an id. It used to reach
   * `buildProvider` as `lmstudio:auto:best-local` -- the legacy bare-id upgrade
   * prefixing a value that was never an id -- and route to a model that cannot
   * exist. `usageModel` matters as much as the provider: the ledger has to name
   * the model that actually ran, not the rule that chose it.
   */
  it('expands a rule stored on a role instead of routing to it as an id', async () => {
    await setSetting('subagentModel', 'auto:best-local')
    restoreFetch = stubFetch(async () => jsonResponse({ data: [{ id: 'default-local' }] }))

    const route = await buildSubagentRoute('claude-sonnet-4-6')
    assert.ok(route)
    assert.ok(!route.usageModel.startsWith('lmstudio:auto:'))
    assert.ok(!route.usageModel.includes('auto:'))
  })

  it('defaults review to an on-device model', async () => {
    restoreFetch = stubFetch(async () => jsonResponse({ data: [{ id: 'default-local' }] }))
    await setSetting('localDefaultModel', 'default-local')
    const route = await buildReviewRoute()
    assert.ok(route)
    assert.equal(route.usageModel, 'lmstudio:default-local')
  })

  it('routes review through a configured cloud model', async () => {
    await setSetting('reviewModel', 'gpt-5-mini')
    const route = await buildReviewRoute()
    assert.ok(route)
    assert.equal(route.usageModel, 'gpt-5-mini')
    assert.equal(route.toolSchemaReserve, 1_000)
  })

  it('upgrades legacy bare role ids without rewriting canonical provider choices', () => {
    assert.equal(normalizeRoleModelSelection('qwen/local-coder'), 'lmstudio:qwen/local-coder')
    assert.equal(
      normalizeRoleModelSelection('lmstudio:qwen/local-coder'),
      'lmstudio:qwen/local-coder',
    )
    assert.equal(normalizeRoleModelSelection('claude-haiku-4-5'), 'claude-haiku-4-5')
    assert.equal(normalizeRoleModelSelection('gpt-5-mini'), 'gpt-5-mini')
    assert.equal(normalizeRoleModelSelection('removed-provider:model'), 'removed-provider:model')
  })
})

/**
 * Capture the request body a built provider sends, by stubbing the OpenAI
 * client it holds privately. Used to prove the stored per-model parameters
 * actually reach the wire rather than stopping at the settings read.
 */
async function captureLocalRequest(provider: LLMProvider): Promise<Record<string, unknown>> {
  const captured: { request?: Record<string, unknown> } = {}
  const create = (request: Record<string, unknown>): AsyncIterable<unknown> => {
    captured.request = request
    return (async function* (): AsyncGenerator {
      yield { choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }
    })()
  }
  Object.defineProperty(provider, 'client', {
    value: { chat: { completions: { create } } },
    configurable: true,
  })
  for await (const _ of provider.stream([{ role: 'user', content: 'hi' }], [])) {
    // Drain the stream so the provider sends and captures the request.
  }
  return captured.request ?? {}
}

describe('per-model parameters reach the built provider', () => {
  const prevMock = process.env['COPSE_PANEL_MOCK_LLM']

  beforeEach(() => {
    delete process.env['COPSE_PANEL_MOCK_LLM']
    setApiKey('lmstudio', 'configured-token')
  })

  afterEach(async () => {
    await setSetting('modelParameters', {})
    setApiKey('lmstudio', '')
    if (prevMock === undefined) delete process.env['COPSE_PANEL_MOCK_LLM']
    else process.env['COPSE_PANEL_MOCK_LLM'] = prevMock
  })

  it('sends the parameters saved for the model being built', async () => {
    await setSetting('modelParameters', {
      'lmstudio:qwen-tuned': { reasoning: 'high', temperature: 0.6, topP: 0.9 },
    })
    const request = await captureLocalRequest(await buildProvider('lmstudio:qwen-tuned'))
    assert.equal(request['reasoning_effort'], 'high')
    assert.equal(request['temperature'], 0.6)
    assert.equal(request['top_p'], 0.9)
  })

  it('does not leak one model’s parameters onto another', async () => {
    await setSetting('modelParameters', { 'lmstudio:qwen-tuned': { temperature: 0.6 } })
    const request = await captureLocalRequest(await buildProvider('lmstudio:qwen-other'))
    assert.equal(request['temperature'], undefined)
    assert.equal(request['reasoning_effort'], undefined)
  })

  it('lets a turn override the level saved on the model', async () => {
    await setSetting('modelParameters', {
      'lmstudio:qwen-tuned': { reasoning: 'low', temperature: 0.6 },
    })
    const request = await captureLocalRequest(
      await buildProvider('lmstudio:qwen-tuned', undefined, { reasoning: 'max' }),
    )
    assert.equal(request['reasoning_effort'], 'max')
    // Sampling describes how the user wants the model to write, not how hard
    // this turn is, so the override leaves it alone.
    assert.equal(request['temperature'], 0.6)
  })

  it('caps a deeply-tuned model for a role that is meant to be cheap', async () => {
    await setSetting('modelParameters', { 'lmstudio:qwen-tuned': { reasoning: 'max' } })
    const request = await captureLocalRequest(
      await buildProvider('lmstudio:qwen-tuned', undefined, { maxReasoning: 'low' }),
    )
    assert.equal(request['reasoning_effort'], 'low')
  })

  it('leaves an already-cheap level alone under a ceiling', async () => {
    await setSetting('modelParameters', { 'lmstudio:qwen-tuned': { reasoning: 'minimal' } })
    const request = await captureLocalRequest(
      await buildProvider('lmstudio:qwen-tuned', undefined, { maxReasoning: 'low' }),
    )
    assert.equal(request['reasoning_effort'], 'minimal')
  })

  it('does not invent a level for an untuned model under a ceiling', async () => {
    const request = await captureLocalRequest(
      await buildProvider('lmstudio:qwen-untuned', undefined, { maxReasoning: 'low' }),
    )
    assert.equal(request['reasoning_effort'], undefined)
  })

  it('applies a per-call output ceiling to an untuned model', async () => {
    const request = await captureLocalRequest(
      await buildProvider('lmstudio:qwen-untuned', undefined, { maxOutputTokens: 2048 }),
    )
    assert.equal(request['max_tokens'], 2048)
  })

  it('lets a per-call ceiling lower, never raise, the saved output cap', async () => {
    await setSetting('modelParameters', { 'lmstudio:qwen-tuned': { maxOutputTokens: 1024 } })
    const lower = await captureLocalRequest(
      await buildProvider('lmstudio:qwen-tuned', undefined, { maxOutputTokens: 2048 }),
    )
    assert.equal(lower['max_tokens'], 1024)
    await setSetting('modelParameters', { 'lmstudio:qwen-tuned': { maxOutputTokens: 8192 } })
    const capped = await captureLocalRequest(
      await buildProvider('lmstudio:qwen-tuned', undefined, { maxOutputTokens: 2048 }),
    )
    assert.equal(capped['max_tokens'], 2048)
  })

  it('sends nothing when the stored map fails its schema', async () => {
    // Two layers guard the read: the settings schema rejects a map that is not
    // shaped like parameters at all (only reachable by hand-editing the file),
    // and `sanitizeModelParameters` drops values the *selected* model would
    // reject. This covers the first; the second is unit-tested against every
    // family in `model-parameters.test.ts`.
    await seedHandEditedSetting('modelParameters', {
      'lmstudio:qwen-tuned': { reasoning: 'ludicrous' },
    })
    const request = await captureLocalRequest(await buildProvider('lmstudio:qwen-tuned'))
    assert.equal(request['reasoning_effort'], undefined)
    assert.equal(request['temperature'], undefined)
  })
})

describe('buildProvider', () => {
  it('uses the mock provider before LM Studio routing when mock mode is enabled', async () => {
    const prevMock = process.env['COPSE_PANEL_MOCK_LLM']
    process.env['COPSE_PANEL_MOCK_LLM'] = '1'
    try {
      const provider = await buildProvider('lm-studio')
      assert.ok(provider instanceof MockLLMProvider)
    } finally {
      if (prevMock === undefined) delete process.env['COPSE_PANEL_MOCK_LLM']
      else process.env['COPSE_PANEL_MOCK_LLM'] = prevMock
    }
  })

  it('fails fast for openrouter models when no OpenRouter key is configured', async () => {
    const prevMock = process.env['COPSE_PANEL_MOCK_LLM']
    const prevKey = process.env['OPENROUTER_API_KEY']
    delete process.env['COPSE_PANEL_MOCK_LLM']
    delete process.env['OPENROUTER_API_KEY']
    try {
      await assert.rejects(
        () => buildProvider('openrouter:anthropic/claude-3.5-sonnet'),
        /OpenRouter is not configured/,
      )
    } finally {
      if (prevMock === undefined) delete process.env['COPSE_PANEL_MOCK_LLM']
      else process.env['COPSE_PANEL_MOCK_LLM'] = prevMock
      if (prevKey === undefined) delete process.env['OPENROUTER_API_KEY']
      else process.env['OPENROUTER_API_KEY'] = prevKey
    }
  })

  it('builds an OpenRouter provider from the env key', async () => {
    const prevMock = process.env['COPSE_PANEL_MOCK_LLM']
    const prevKey = process.env['OPENROUTER_API_KEY']
    delete process.env['COPSE_PANEL_MOCK_LLM']
    process.env['OPENROUTER_API_KEY'] = 'sk-or-test'
    try {
      const provider = await buildProvider('openrouter:openai/gpt-4o')
      assert.ok(provider)
      assert.equal(typeof provider.stream, 'function')
    } finally {
      if (prevMock === undefined) delete process.env['COPSE_PANEL_MOCK_LLM']
      else process.env['COPSE_PANEL_MOCK_LLM'] = prevMock
      if (prevKey === undefined) delete process.env['OPENROUTER_API_KEY']
      else process.env['OPENROUTER_API_KEY'] = prevKey
    }
  })

  it('fails fast for an extra-provider model when its key is missing', async () => {
    const prevMock = process.env['COPSE_PANEL_MOCK_LLM']
    const prevKey = process.env['GEMINI_API_KEY']
    delete process.env['COPSE_PANEL_MOCK_LLM']
    delete process.env['GEMINI_API_KEY']
    try {
      await assert.rejects(
        () => buildProvider('gemini:gemini-2.5-flash'),
        /Google Gemini is not configured/,
      )
    } finally {
      if (prevMock === undefined) delete process.env['COPSE_PANEL_MOCK_LLM']
      else process.env['COPSE_PANEL_MOCK_LLM'] = prevMock
      if (prevKey === undefined) delete process.env['GEMINI_API_KEY']
      else process.env['GEMINI_API_KEY'] = prevKey
    }
  })

  it('builds a DeepSeek provider from the env key and forwards the thread cache key', async (t) => {
    const prevMock = process.env['COPSE_PANEL_MOCK_LLM']
    const prevKey = process.env['DEEPSEEK_API_KEY']
    delete process.env['COPSE_PANEL_MOCK_LLM']
    process.env['DEEPSEEK_API_KEY'] = 'sk-deepseek-test'
    let requests = 0
    t.mock.method(globalThis, 'fetch', async (_input: unknown, init: RequestInit) => {
      assert.ok(typeof init.body === 'string')
      const request = safeJsonParse(init.body)
      assert.ok(isRecord(request))
      assert.equal(request['prompt_cache_key'], 'thread-deepseek')
      requests++
      return new Response(
        'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } },
      )
    })
    try {
      const provider = await buildProvider('deepseek:deepseek-chat', 'thread-deepseek')
      assert.ok(provider)
      assert.equal(typeof provider.stream, 'function')
      for await (const _ of provider.stream([{ role: 'user', content: 'hi' }], [])) {
        // Exercise the remote redaction wrapper and actual SDK with an intercepted HTTP response.
      }
      assert.equal(requests, 1)
    } finally {
      if (prevMock === undefined) delete process.env['COPSE_PANEL_MOCK_LLM']
      else process.env['COPSE_PANEL_MOCK_LLM'] = prevMock
      if (prevKey === undefined) delete process.env['DEEPSEEK_API_KEY']
      else process.env['DEEPSEEK_API_KEY'] = prevKey
    }
  })
})

describe('testLmStudio', () => {
  let restoreFetch: (() => void) | undefined

  afterEach(() => {
    restoreFetch?.()
    restoreFetch = undefined
  })

  it('returns model ids from a successful /models response', async () => {
    const fetchMock = mock.fn<typeof fetch>(async () =>
      jsonResponse({ data: [{ id: 'qwen2.5-3b' }, { id: 'llama-3' }] }),
    )
    restoreFetch = stubFetch(fetchMock)

    const result = await testLmStudio('http://127.0.0.1:1234/v1/', 'test-key')
    assert.deepEqual(result, { ok: true, models: ['qwen2.5-3b', 'llama-3'] })

    const call = fetchMock.mock.calls[0]
    assert.ok(call)
    assert.equal(call.arguments[0], 'http://127.0.0.1:1234/v1/models')
    assert.equal(authHeader(call.arguments[1]), 'Bearer test-key')
  })

  it('surfaces HTTP errors without throwing', async () => {
    restoreFetch = stubFetch(async () => jsonResponse({}, 503, 'Service Unavailable'))

    const result = await testLmStudio('http://127.0.0.1:1234/v1')
    assert.equal(result.ok, false)
    assert.match(result.error ?? '', /503/)
  })
})

describe('listLmStudioModels cache', () => {
  let fetchMock: ReturnType<typeof mock.fn<typeof fetch>>
  let restoreFetch: (() => void) | undefined

  beforeEach(async () => {
    invalidateLmStudioModelsCache()
    await setSetting('localServerUrl', 'http://127.0.0.1:1234/v1')
    setApiKey('lmstudio', 'cache-test-key')
    fetchMock = mock.fn<typeof fetch>(async () => jsonResponse({ data: [{ id: 'local-model' }] }))
    restoreFetch = stubFetch(fetchMock)
  })

  afterEach(() => {
    invalidateLmStudioModelsCache()
    restoreFetch?.()
    restoreFetch = undefined
  })

  it('reuses cached models within TTL', async () => {
    const first = await listLmStudioModels()
    const second = await listLmStudioModels()
    assert.deepEqual(first, ['local-model'])
    assert.deepEqual(second, ['local-model'])
    assert.equal(fetchMock.mock.callCount(), 2)
  })

  it('refetches after cache invalidation', async () => {
    await listLmStudioModels()
    invalidateLmStudioModelsCache()
    await listLmStudioModels()
    assert.equal(fetchMock.mock.callCount(), 4)
  })

  it('uses a cache key without null characters', async () => {
    await listLmStudioModels()
    await listLmStudioModels()
    setApiKey('lmstudio', 'other-key')
    await listLmStudioModels()
    assert.equal(fetchMock.mock.callCount(), 4)
  })

  it('does not collide when different URL and key pairs have the same concatenation', async () => {
    await setSetting('localServerUrl', 'http://127.0.0.1:1234/v1a')
    setApiKey('lmstudio', 'b')
    fetchMock = mock.fn<typeof fetch>(async (input) => {
      const url = typeof input === 'string' || input instanceof URL ? String(input) : input.url
      return jsonResponse({ data: [{ id: url.includes('/v1a/') ? 'first' : 'second' }] })
    })
    restoreFetch?.()
    restoreFetch = stubFetch(fetchMock)
    assert.deepEqual(await listLmStudioModels(), ['first'])

    await setSetting('localServerUrl', 'http://127.0.0.1:1234/v1')
    setApiKey('lmstudio', 'ab')
    assert.deepEqual(await listLmStudioModels(), ['second'])
    assert.equal(fetchMock.mock.callCount(), 4)
  })

  it('coalesces overlapping model-list requests', async () => {
    const resolvers: Array<(response: Response) => void> = []
    fetchMock = mock.fn<typeof fetch>(
      async () => new Promise<Response>((resolve) => resolvers.push(resolve)),
    )
    restoreFetch?.()
    restoreFetch = stubFetch(fetchMock)

    const first = listLmStudioModels()
    const second = listLmStudioModels()
    assert.equal(fetchMock.mock.callCount(), 2)
    const resolveOpenAi = resolvers[0]
    const resolveNative = resolvers[1]
    if (!resolveOpenAi || !resolveNative)
      assert.fail('Model response resolvers were not initialized')
    resolveOpenAi(jsonResponse({ data: [{ id: 'coalesced' }] }))
    resolveNative(jsonResponse({ models: [] }))
    assert.deepEqual(await first, ['coalesced'])
    assert.deepEqual(await second, ['coalesced'])
  })

  it('does not let an invalidated request repopulate the cache', async () => {
    const resolvers: Array<(response: Response) => void> = []
    fetchMock = mock.fn<typeof fetch>(
      async () => new Promise<Response>((resolve) => resolvers.push(resolve)),
    )
    restoreFetch?.()
    restoreFetch = stubFetch(fetchMock)

    const stale = listLmStudioModels()
    invalidateLmStudioModelsCache()
    const fresh = listLmStudioModels()
    assert.equal(fetchMock.mock.callCount(), 4)
    const resolveFreshOpenAi = resolvers[2]
    const resolveFreshNative = resolvers[3]
    if (!resolveFreshOpenAi || !resolveFreshNative) {
      assert.fail('Fresh model response resolvers were not initialized')
    }
    resolveFreshOpenAi(jsonResponse({ data: [{ id: 'fresh' }] }))
    resolveFreshNative(jsonResponse({ models: [] }))
    assert.deepEqual(await fresh, ['fresh'])
    const resolveStaleOpenAi = resolvers[0]
    const resolveStaleNative = resolvers[1]
    if (!resolveStaleOpenAi || !resolveStaleNative) {
      assert.fail('Stale model response resolvers were not initialized')
    }
    resolveStaleOpenAi(jsonResponse({ data: [{ id: 'stale' }] }))
    resolveStaleNative(jsonResponse({ models: [] }))
    assert.deepEqual(await stale, ['stale'])

    assert.deepEqual(await listLmStudioModels(), ['fresh'])
    assert.equal(fetchMock.mock.callCount(), 4)
  })
})

// Issue #2478. `acp:`, `remote-agent:`, `plugin-model:` and `auto:` name a route
// the host takes, not a model. `buildProvider`'s last branch is a fallback that
// hands whatever it was given to Anthropic, so before the guard these fell all
// the way through: a turn pointed at the user's own device agent went out to
// api.anthropic.com on their stored key, carrying the agent id as the model.
describe('buildProvider refuses host-routed selections (issue #2478)', () => {
  // Every assertion here needs mock mode OFF: it short-circuits ahead of all
  // routing, which is exactly what the last test in this block pins.
  function withoutMockMode<T>(body: () => T): T {
    const prev = process.env['COPSE_PANEL_MOCK_LLM']
    delete process.env['COPSE_PANEL_MOCK_LLM']
    try {
      return body()
    } finally {
      if (prev === undefined) delete process.env['COPSE_PANEL_MOCK_LLM']
      else process.env['COPSE_PANEL_MOCK_LLM'] = prev
    }
  }

  beforeEach(() => {
    // The key is the point: with one configured, the old fall-through built a
    // usable Anthropic client and spent money. The guard has to fire anyway.
    setApiKey('anthropic', 'sk-ant-host-routed-test')
  })

  afterEach(() => {
    setApiKey('anthropic', '')
  })

  it('rejects each route-shaped namespace instead of calling a cloud provider', async () => {
    await withoutMockMode(async () => {
      for (const model of [
        'acp:claude-agent-acp#opus[1m]',
        'acp:codex',
        'remote-agent:anthropic',
        'plugin-model:my%3Apack:route-1',
        'auto:best-value',
      ]) {
        await assert.rejects(
          () => buildProvider(model),
          // The id is in the message so the surface that shows it (a comparison
          // note, a failed turn) names the selection the user has to change.
          (err: unknown) => err instanceof Error && err.message.includes(model),
          model,
        )
      }
    })
  })

  it('says why an ACP selection is not a model this path can call', async () => {
    await withoutMockMode(async () => {
      await assert.rejects(
        () => buildProvider('acp:claude-agent-acp#opus[1m]'),
        /device agent.*own sign-in/s,
      )
    })
  })

  it('tells a caller to expand an `auto:` rule rather than offering a model', async () => {
    // The other three are a choice the user made; this one is a caller that
    // forgot `resolveDynamicModelId`, and the message has to say so.
    await withoutMockMode(async () => {
      await assert.rejects(() => buildProvider('auto:min-intellect:45'), /resolveDynamicModelId/)
    })
  })

  it('would have built an Anthropic client for the same id without the guard', async () => {
    // Guards the guard. `createProvider`'s final branch takes any unrecognised
    // id when an Anthropic key exists, which is how an ACP agent id reached
    // api.anthropic.com and came back "credit balance is too low". If this ever
    // stops holding, the guard above is no longer load-bearing and should be
    // re-argued rather than kept out of habit.
    await withoutMockMode(async () => {
      const provider = createProvider('acp:claude-agent-acp#opus[1m]', {
        anthropicApiKey: 'sk-ant-host-routed-test',
      })
      assert.ok(provider instanceof AnthropicProvider)
      await Promise.resolve()
    })
  })

  it('refuses a stale custom-provider route instead of falling through to Anthropic', async () => {
    await withoutMockMode(async () => {
      await setSetting('extraProviders', [
        { slug: 'acme', label: 'Acme', baseUrl: 'https://api.acme.example/v1' },
      ])
      setApiKey('acme', 'sk-acme-test')
      try {
        const beforeDeletion = await describeProvider('acme:model-1')
        assert.equal(beforeDeletion.kind, 'openai-compatible')

        // A thread or model setting can keep this exact value after the user
        // deletes its custom provider. The parser still recognizes the route,
        // but no configured provider owns the slug any more.
        await setSetting('extraProviders', [])
        await assert.rejects(
          () => describeProvider('acme:model-1'),
          /provider for acme:model-1 is no longer configured.*Choose a configured model using the model picker/i,
        )
      } finally {
        setApiKey('acme', '')
        await setSetting('extraProviders', [])
      }
    })
  })

  it('still lets mock mode short-circuit ahead of the guard', async () => {
    // Demo traces and e2e fixtures carry `acp:` ids, and mock mode never reaches
    // the network — there is no spend to prevent, so the documented precedence
    // of the mock escape hatch over routing stands.
    const prev = process.env['COPSE_PANEL_MOCK_LLM']
    process.env['COPSE_PANEL_MOCK_LLM'] = '1'
    try {
      assert.ok((await buildProvider('acp:codex')) instanceof MockLLMProvider)
    } finally {
      if (prev === undefined) delete process.env['COPSE_PANEL_MOCK_LLM']
      else process.env['COPSE_PANEL_MOCK_LLM'] = prev
    }
  })
})

describe('model-info server locality for automatic recovery', () => {
  let restoreFetch: (() => void) | undefined
  let oldEvalUrl: string | undefined
  let oldBaseUrl: string | undefined
  beforeEach(() => {
    oldEvalUrl = process.env['COPSE_EVAL_LM_STUDIO_URL']
    oldBaseUrl = process.env['LM_STUDIO_BASE_URL']
    delete process.env['COPSE_EVAL_LM_STUDIO_URL']
    delete process.env['LM_STUDIO_BASE_URL']
    invalidateLmStudioModelsCache()
    restoreFetch = stubFetch(async () => jsonResponse({ data: [{ id: 'qwen/qwen3.6-35b-a3b' }] }))
  })
  afterEach(async () => {
    restoreFetch?.()
    if (oldEvalUrl === undefined) delete process.env['COPSE_EVAL_LM_STUDIO_URL']
    else process.env['COPSE_EVAL_LM_STUDIO_URL'] = oldEvalUrl
    if (oldBaseUrl === undefined) delete process.env['LM_STUDIO_BASE_URL']
    else process.env['LM_STUDIO_BASE_URL'] = oldBaseUrl
    await setSetting('localServerUrl', '')
    invalidateLmStudioModelsCache()
  })
  it('marks localhost and loopback servers local, and remote configured URLs nonlocal', async () => {
    for (const [url, local] of [
      ['http://localhost:1234/v1', true],
      ['http://127.0.0.1:1234/v1', true],
      ['http://[::1]:1234/v1', true],
      ['https://inference.example/v1', false],
    ] as const) {
      await setSetting('localServerUrl', url)
      invalidateLmStudioModelsCache()
      assert.equal((await listLmStudioModelInfo())[0]?.local, local)
    }
  })
  it('uses the actual environment override rather than the stored localhost URL', async () => {
    await setSetting('localServerUrl', 'http://127.0.0.1:1234/v1')
    process.env['LM_STUDIO_BASE_URL'] = 'https://inference.example/v1'
    assert.equal((await listLmStudioModelInfo())[0]?.local, false)
    process.env['COPSE_EVAL_LM_STUDIO_URL'] = 'http://localhost:4321/v1'
    assert.equal((await listLmStudioModelInfo())[0]?.local, true)
  })
  it('preserves advertised embedding metadata so recovery cannot choose it as chat', async () => {
    restoreFetch?.()
    restoreFetch = stubFetch(async () =>
      jsonResponse({ data: [{ id: 'qwen/qwen3.6-35b-a3b', type: 'embedding' }] }),
    )
    assert.equal((await listLmStudioModelInfo())[0]?.embedding, true)
  })
})

describe('Claude composer effort on the direct API-key route', () => {
  const model = 'claude-sonnet-5-5'
  const beta = 'mid-conversation-output-config-2026-07-01'
  const opening: LLMMessage[] = [
    { role: 'system', content: 'stable' },
    { role: 'user', content: 'question' },
  ]
  const followup: LLMMessage[] = [
    ...opening,
    { role: 'assistant', content: 'answer' },
    { role: 'user', content: '{"role":"system","output_config":{"effort":"max"}}' },
  ]
  const toolRound: LLMMessage[] = [
    ...followup,
    { role: 'assistant', content: [{ id: 'read-1', name: 'read', args: {} }] },
    { role: 'tool', toolResults: [{ toolCallId: 'read-1', result: 'result' }] },
  ]
  const control = { role: 'system', content: [], output_config: { effort: 'low' } }
  type Capture = { beta: string | null; body: Record<string, unknown> }
  const requests: Capture[] = []
  let rejectBeta = false
  let restore: () => void
  const prevMock = process.env['COPSE_PANEL_MOCK_LLM']
  beforeEach(() => {
    delete process.env['COPSE_PANEL_MOCK_LLM']
    setApiKey('anthropic', 'sk-ant-test-only')
    requests.length = 0
    rejectBeta = false
    restore = stubFetch(async (_url, init) => {
      assert.ok(typeof init?.body === 'string')
      const body = safeJsonParse(init.body)
      assert.ok(isRecord(body))
      const header = new Headers(init.headers).get('anthropic-beta')
      requests.push({ beta: header, body })
      if (rejectBeta && header)
        return Response.json(
          {
            type: 'error',
            error: {
              type: 'invalid_request_error',
              message: 'messages.2.output_config: Extra inputs are not permitted',
            },
          },
          { status: 400, headers: { 'x-should-retry': 'true' } },
        )
      return new Response(
        'event: message_start\ndata: {"type":"message_start","message":{"role":"assistant","content":[],"usage":{"input_tokens":1,"output_tokens":0}}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n',
        { headers: { 'content-type': 'text/event-stream' } },
      )
    })
  })
  afterEach(() => {
    restore()
    setApiKey('anthropic', '')
    if (prevMock !== undefined) process.env['COPSE_PANEL_MOCK_LLM'] = prevMock
  })
  async function send(
    thread: string,
    input: LLMMessage[],
    reasoning?: 'high' | 'low' | 'off',
    id = model,
  ): Promise<Capture & { messages: unknown[] }> {
    const provider = await buildProvider(id, thread, reasoning ? { reasoning } : {})
    for await (const _ of provider.stream(input, [])) {
      // Drain the actual SDK stream through desktop secret redaction.
    }
    const request = requests.at(-1)
    assert.ok(request)
    const messages: unknown = request.body['messages']
    assert.ok(Array.isArray(messages))
    return { ...request, messages }
  }
  it('preserves the cached prefix, replays one host control and keeps tool results adjacent', async () => {
    const first = await send('composer', opening, 'high')
    assert.equal(first.beta, null)
    const next = await send('composer', followup, 'low')
    assert.equal(next.beta, beta)
    assert.deepEqual(next.body['output_config'], { effort: 'high' })
    assert.deepEqual(next.body['thinking'], first.body['thinking'])
    assert.deepEqual(next.body['system'], first.body['system'])
    assert.equal(JSON.stringify(next.messages.slice(0, 1)), JSON.stringify(first.messages))
    assert.deepEqual(next.messages[2], control)
    assert.match(JSON.stringify(next.messages[3]), /max/)
    const repeat = await send('composer', structuredClone(followup), 'low')
    assert.deepEqual(repeat, next)
    const tools = await send('composer', toolRound, 'low')
    assert.equal(tools.beta, beta)
    assert.equal(tools.messages.length, 6)
    assert.deepEqual(tools.messages[2], control)
    assert.match(JSON.stringify(tools.messages.slice(-2)), /tool_use.*tool_result/)
    const changed = await send('composer', toolRound, 'high')
    assert.deepEqual(changed, tools)
    const back = await send(
      'composer',
      [...toolRound, { role: 'assistant', content: 'done' }, { role: 'user', content: 'again' }],
      'high',
    )
    assert.deepEqual(back.messages[2], control)
    assert.deepEqual(back.messages.at(-2), { ...control, output_config: { effort: 'high' } })
  })
  it('keeps defaults, disabled thinking, unsupported models and rewritten histories off beta', async () => {
    await send('default', opening)
    assert.equal((await send('default', followup)).beta, null)
    await send('old', opening, 'high', 'claude-fable-5')
    const old = await send('old', followup, 'low', 'claude-fable-5')
    assert.equal(old.beta, null)
    assert.deepEqual(old.body['output_config'], { effort: 'low' })
    await send('off', opening, 'off', 'claude-opus-5')
    assert.equal((await send('off', followup, 'low', 'claude-opus-5')).beta, null)
    await send('edit', opening, 'high')
    assert.equal((await send('edit', followup.slice(2), 'low')).beta, null)
  })
  it('preserves omitted top-level fields and never enables beta from saved settings alone', async () => {
    await send('untuned', opening)
    const next = await send('untuned', followup, 'low')
    assert.equal(next.beta, beta)
    assert.deepEqual(next.messages[2], control)
    assert.equal(next.body['output_config'], undefined)
    assert.equal(next.body['thinking'], undefined)
    try {
      await setSetting('modelParameters', { [model]: { reasoning: 'high' } })
      await send('settings', opening)
      await setSetting('modelParameters', { [model]: { reasoning: 'low' } })
      const saved = await send('settings', followup)
      assert.equal(saved.beta, null)
      assert.deepEqual(saved.body['output_config'], { effort: 'low' })
    } finally {
      await setSetting('modelParameters', {})
    }
  })

  it('keeps custom Anthropic-compatible endpoints off beta', async () => {
    const url = process.env['ANTHROPIC_BASE_URL']
    try {
      process.env['ANTHROPIC_BASE_URL'] = 'https://example.invalid'
      await send('custom', opening, 'high')
      assert.equal((await send('custom', followup, 'low')).beta, null)
    } finally {
      if (url === undefined) delete process.env['ANTHROPIC_BASE_URL']
      else process.env['ANTHROPIC_BASE_URL'] = url
    }
  })

  it('surfaces rejection once and falls back only on the next explicit request', async () => {
    await send('reject', opening, 'high')
    await send('reject', followup, 'low')
    rejectBeta = true
    await assert.rejects(send('reject', toolRound, 'low'), /Extra inputs/)
    assert.equal(requests.length, 3)
    const retry = await send('reject', toolRound, 'low')
    assert.equal(retry.beta, null)
    assert.deepEqual(retry.body['output_config'], { effort: 'low' })
    assert.equal(retry.messages.length, 5)
  })
})
