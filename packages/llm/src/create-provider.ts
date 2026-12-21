import { AnthropicProvider } from './anthropic-provider.ts'
import { OPENROUTER_ATTRIBUTION_HEADERS } from './app-attribution.ts'
import { OpenAIProvider } from './openai-provider.ts'
import { LMStudioProvider } from './lm-studio-provider.ts'
import { ResponsesProvider } from './responses-provider.ts'
import { MockLLMProvider } from './mock-provider.ts'
import { DEFAULT_CLOUD_MODEL } from './model-catalog.ts'
import { OPENROUTER_BASE_URL } from './openrouter.ts'
import { assertProviderHostAllowed } from './provider-host-policy.ts'
import { validateCredentialBaseUrl, type CredentialUrlOptions } from './credential-url.ts'
import {
  openRouterReasoningBody,
  resolvedOutputCeiling,
  type ModelParameters,
} from './model-parameters.ts'
import { modelCapabilities } from './model-capabilities.ts'
import type { Tool } from 'openai/resources/responses/responses'
import type { ServiceTier } from './service-tier.ts'
import type { ExtraProvider } from './extra-providers.ts'
import type { LLMProvider } from './types.ts'

interface ProviderKeys {
  anthropicApiKey?: string | null
  openAiApiKey?: string | null
}

// OpenAI stores Chat Completions/Responses output for 30 days by default on
// new accounts ("application state"); `store: false` opts each request out.
// Only sent to api.openai.com — OpenAI-compatible servers reached via a custom
// baseURL don't get it (some reject unknown fields, and the parameter is
// OpenAI-specific). See docs/provider-data-policies.md.
const OPENAI_STORE_OPT_OUT = { extraBody: { store: false } } as const

/**
 * Whether a `tools` entry from a provider's advanced config is a server-side
 * tool — one the provider executes itself, rather than handing back to Copse.
 *
 * Deliberately not an allowlist. The Responses API's server-side tool set is
 * open-ended and provider-specific: OpenAI ships WebSearch and CodeInterpreter,
 * OpenRouter has its own web-search spec, and more arrive without our involvement.
 * An allowlist silently discards everything it hasn't been taught, which is
 * exactly the bug this replaces — a user who configured `code_interpreter` got
 * no tool and no error. An unrecognised type now reaches the provider, which
 * rejects it loudly with a 400 if it really is wrong.
 *
 * `function` is the one exclusion, and it is not cosmetic: function tools are
 * Copse's own local tools, built from the tool registry with an implementation
 * behind each one. A `function` entry injected through this config would be
 * advertised to the model with nothing able to execute it, so every call to it
 * would fail.
 *
 * Narrows to the SDK's `Tool` because that is what the request field takes. The
 * full shape is not checked here and cannot be: these specs are user-authored
 * and provider-specific. The provider is the validator, and it answers with a
 * 400 the user can see.
 */
function isServerSideTool(tool: unknown): tool is Tool {
  if (tool === null || typeof tool !== 'object' || !('type' in tool)) return false
  const { type } = tool
  return typeof type === 'string' && type !== 'function'
}

/**
 * First-party OpenAI over `/v1/responses`.
 *
 * `store: false` is carried across from the Chat Completions path — the privacy
 * default must not change with the transport — and it is exactly why
 * `encryptedReasoning` is needed: with no server-side copy retained, the
 * encrypted blob has to travel on the response or the reasoning is unrecoverable
 * for the next turn.
 */
function openAiResponsesProvider(
  model: string,
  apiKey: string,
  promptCacheKey: string | undefined,
  opts: {
    serviceTier?: ServiceTier
    params: ModelParameters
    maxOutputTokens?: number
  },
): LLMProvider {
  return new ResponsesProvider(model, {
    apiKey,
    reasoningSummaries: true,
    encryptedReasoning: true,
    // First-party only (the flag is route-gated): the item is encrypted per model,
    // and `store: false` (below) is what makes server-side compaction the
    // stateless, replayable kind. Off for any family not reviewed in the table.
    serverCompaction: modelCapabilities(model).supportsServerCompaction,
    // First-party OpenAI implements strict function tools; the extra
    // Responses-style providers below do not get the flag.
    strictTools: true,
    ...opts,
    ...(promptCacheKey ? { promptCacheKey } : {}),
    ...OPENAI_STORE_OPT_OUT,
  })
}

// `model` is the user's selected model (from settings). It both picks the
// provider family (`modelCapabilities(model).provider`) and is passed through as
// the model id. Falls back to whichever key is present; mock only when
// COPSE_PANEL_MOCK_LLM=1 (tests / dev). `promptCacheKey` is a stable per-thread
// hint forwarded to OpenAI's `prompt_cache_key` to raise cache hit rates (#584).
//
// Reasoning-capable OpenAI models go over the Responses API (`transport` in
// model-capabilities.ts); `forceChatCompletions` pins them back to
// /v1/chat/completions, mirroring llm's `-o chat_completions 1` escape hatch.
export function createProvider(
  model?: string,
  keys: ProviderKeys = {},
  promptCacheKey?: string,
  opts: {
    serviceTier?: ServiceTier
    params?: ModelParameters
    explicitEffort?: boolean
    forceChatCompletions?: boolean
  } = {},
): LLMProvider {
  if (process.env['COPSE_PANEL_MOCK_LLM'] === '1') {
    return new MockLLMProvider(promptCacheKey)
  }
  const { forceChatCompletions = false } = opts
  const m = model ?? ''
  const cacheKeyOpt = promptCacheKey ? { promptCacheKey } : {}
  // Only ever reaches OpenAI: `service_tier` is an OpenAI request field, and
  // Anthropic rejects unknown body fields outright. Tuned parameters go to every
  // branch instead — each provider maps them onto its own family's wire fields.
  const tierOpt = opts.serviceTier ? { serviceTier: opts.serviceTier } : {}
  const params = opts.params ?? {}
  const paramsOpt = { params }
  // The output ceiling depends on the model *and* the chosen reasoning level, so
  // it is resolved per branch once the id is settled (the fallback branches only
  // learn theirs from an env var).
  const tunedOpts = (id: string): { params: ModelParameters; maxOutputTokens?: number } => {
    const ceiling = resolvedOutputCeiling(id, params)
    return { params, ...(ceiling === undefined ? {} : { maxOutputTokens: ceiling }) }
  }
  const anthropicApiKey = keys.anthropicApiKey ?? process.env['ANTHROPIC_API_KEY']
  const openAiApiKey = keys.openAiApiKey ?? process.env['OPENAI_API_KEY']
  const capabilities = modelCapabilities(m)
  if (capabilities.provider === 'openai') {
    if (!openAiApiKey) {
      throw new Error(
        'OpenAI is not configured. Add OPENAI_API_KEY in Settings or choose a Claude or LM Studio model.',
      )
    }
    if (capabilities.transport === 'openai-responses' && !forceChatCompletions) {
      return openAiResponsesProvider(m, openAiApiKey, promptCacheKey, {
        ...tierOpt,
        ...tunedOpts(m),
      })
    }
    return new OpenAIProvider(m, {
      apiKey: openAiApiKey,
      strictTools: true,
      ...cacheKeyOpt,
      ...tierOpt,
      ...tunedOpts(m),
      ...OPENAI_STORE_OPT_OUT,
    })
  }
  if (capabilities.provider === 'anthropic') {
    if (!anthropicApiKey) {
      throw new Error(
        'Anthropic is not configured. Add ANTHROPIC_API_KEY in Settings or choose an OpenAI or LM Studio model.',
      )
    }
    return new AnthropicProvider(m, {
      explicitEffort: opts.explicitEffort ?? false,
      apiKey: anthropicApiKey,
      ...paramsOpt,
      ...cacheKeyOpt,
    })
  }
  if (anthropicApiKey) {
    return new AnthropicProvider(model ?? process.env['ANTHROPIC_MODEL'] ?? DEFAULT_CLOUD_MODEL, {
      apiKey: anthropicApiKey,
      ...paramsOpt,
      ...cacheKeyOpt,
    })
  }
  if (openAiApiKey) {
    const id = model ?? process.env['OPENAI_MODEL'] ?? 'gpt-4o'
    if (modelCapabilities(id).transport === 'openai-responses' && !forceChatCompletions) {
      return openAiResponsesProvider(id, openAiApiKey, promptCacheKey, {
        ...tierOpt,
        ...tunedOpts(id),
      })
    }
    return new OpenAIProvider(id, {
      apiKey: openAiApiKey,
      strictTools: true,
      ...cacheKeyOpt,
      ...tierOpt,
      ...tunedOpts(id),
      ...OPENAI_STORE_OPT_OUT,
    })
  }
  throw new Error(
    'No LLM provider configured. Set ANTHROPIC_API_KEY or OPENAI_API_KEY in Settings, pick an LM Studio model, or set COPSE_PANEL_MOCK_LLM=1 for development.',
  )
}

/**
 * `verbosity` is OpenAI's own field; every other OpenAI-compatible route
 * declares it unsupported, and its server may reject or ignore an unknown body
 * field. Stored or stray values are dropped at the factory, not just hidden in
 * the settings UI.
 */
function withoutVerbosity(params: ModelParameters): ModelParameters {
  const { verbosity: _verbosity, ...rest } = params
  return rest
}

/**
 * Wire fields that switch off thinking on local OpenAI-compatible engines: the
 * `reasoning_effort` ladder (LM Studio, Ollama) plus the Qwen3-style chat
 * template switch (vLLM, llama.cpp). Engines ignore the spelling they lack.
 */
export const LOCAL_REASONING_SUPPRESSION_BODY: Readonly<Record<string, unknown>> = {
  reasoning_effort: 'none',
  chat_template_kwargs: { enable_thinking: false },
}

// OpenAI-compatible local servers speak the same chat API, so we reuse
// OpenAIProvider with a custom base URL. apiKey is whatever the local server
// expects (many require any non-empty value, even when auth is disabled).
export function createLocalOpenAIProvider(
  baseURL: string,
  model: string,
  apiKey = 'lm-studio',
  params: ModelParameters = {},
): LLMProvider {
  // LM Studio and other OpenAI-compatible local servers need stream_options.include_usage
  // or they never report prompt/completion tokens — without that, usage chunks (and the
  // Settings usage ledger) stay empty for local models such as qwen.
  const ceiling = resolvedOutputCeiling(model, params)
  return new OpenAIProvider(model, {
    baseURL,
    apiKey: apiKey || 'lm-studio',
    includeUsage: true,
    params: withoutVerbosity(params),
    reasoningSuppressionBody: LOCAL_REASONING_SUPPRESSION_BODY,
    // LM Studio rejects a named tool_choice when reasoning is on; `required`
    // with only that tool offered forces the same call on every local engine.
    forcedToolChoice: 'only-tool',
    ...(ceiling === undefined ? {} : { maxOutputTokens: ceiling }),
  })
}

export function createLMStudioProvider(
  baseURL: string,
  model: string,
  apiKey = 'lm-studio',
  params: ModelParameters = {},
): LLMProvider {
  // LM Studio's SDK transport exposes prompt-processing progress, but its
  // WebSocket authentication is a separate client handshake and cannot carry
  // the HTTP bearer token configured for the OpenAI-compatible API. Preserve
  // authenticated server setups by retaining the compatible endpoint there.
  // The native SDK also has no wire fields for reasoning effort or presence
  // penalty. Keep those user-tuned settings on the compatible endpoint rather
  // than silently dropping controls the settings UI still offers.
  const needsCompatibleParameters =
    params.reasoning !== undefined || params.presencePenalty !== undefined
  if ((apiKey && apiKey !== 'lm-studio') || needsCompatibleParameters) {
    return createLocalOpenAIProvider(baseURL, model, apiKey, params)
  }
  // For the same reason a call that asks for no reasoning goes to the
  // compatible endpoint, which can turn a thinking model's reasoning off.
  return new LMStudioProvider(model, {
    baseURL,
    params,
    reasoningOff: createLocalOpenAIProvider(baseURL, model, apiKey, params),
  })
}

// OpenRouter is an OpenAI-compatible cloud aggregator, so it reuses OpenAIProvider
// with OpenRouter's base URL. Unlike a local server it is billed and reports usage,
// so we keep `include_usage` on (includeUsage defaults to false when a baseURL is
// set). `model` is the upstream id with the `openrouter:` prefix already stripped.
//
// `provider: { require_parameters: true }` restricts OpenRouter's routing to
// upstream endpoints that support every parameter we send — crucially `tools`.
// Without it a model id can be load-balanced onto an endpoint that ignores
// function calling, so the model narrates instead of emitting tool calls.
//
// Retention and training are separate OpenRouter policy axes, controlled by
// two independent options (see https://openrouter.ai/docs/guides/features/zdr):
//
// - `zdrOnly` (default ON, `openRouterZdrOnly` setting) sends `zdr: true`,
//   routing only to zero-data-retention endpoints. Trade-off: models with no
//   ZDR endpoint — most `:free` variants — fail with a routing error until
//   the setting is turned off in Settings → Providers → OpenRouter.
// - `allowTraining` (default OFF, `openRouterAllowTraining` setting) controls
//   `data_collection: 'deny'`, which excludes providers that store or train
//   on inputs. Kept independent of `zdrOnly` so relaxing ZDR (to reach
//   retained-but-not-trained endpoints) does not silently re-admit trainers.
//
// OpenRouter also gets `X-OpenRouter-Title` on top of the `HTTP-Referer` +
// `X-Title` pair every provider receives, because it renamed that header and
// accepts either; sending both with one value keeps attribution independent of
// which name wins. See app-attribution.ts.
export function createOpenRouterProvider(
  model: string,
  apiKey: string,
  promptCacheKey?: string,
  opts: {
    zdrOnly?: boolean
    allowTraining?: boolean
    params?: ModelParameters
    /** Try this OpenRouter provider first, retaining filtered fallback routing. */
    preferredProvider?: string
  } = {},
): LLMProvider {
  const zdrOnly = opts.zdrOnly ?? true
  const allowTraining = opts.allowTraining ?? false
  // Reasoning rides OpenRouter's own unified field rather than the
  // `reasoning_effort` alias, so it normalises across upstream vendors and can
  // express "off". Sampling stays on the standard OpenAI-shaped fields, so the
  // reasoning level is dropped from `params` to avoid sending both spellings.
  // `verbosity` is dropped too: it is OpenAI's own field, and an aggregator's
  // upstream may reject it.
  const {
    reasoning: _reasoning,
    verbosity: _verbosity,
    maxOutputTokens: _maxOutputTokens,
    ...sampling
  } = opts.params ?? {}
  // Read from `opts.params` rather than from `sampling`: the ceiling keys off
  // the reasoning level, which the destructure above just removed.
  const ceiling = resolvedOutputCeiling(model, opts.params ?? {})
  return new OpenAIProvider(model, {
    params: sampling,
    ...(ceiling === undefined ? {} : { maxOutputTokens: ceiling }),
    baseURL: OPENROUTER_BASE_URL,
    openRouterCache: model.startsWith('anthropic/claude-'),
    apiKey,
    includeUsage: true,
    defaultHeaders: OPENROUTER_ATTRIBUTION_HEADERS,
    extraBody: {
      provider: {
        require_parameters: true,
        ...(opts.preferredProvider
          ? { order: [opts.preferredProvider], allow_fallbacks: true }
          : {}),
        ...(zdrOnly ? { zdr: true } : {}),
        ...(allowTraining ? {} : { data_collection: 'deny' }),
      },
      ...openRouterReasoningBody(opts.params ?? {}),
    },
    ...(promptCacheKey ? { promptCacheKey } : {}),
  })
}

// An extra provider (built-in preset or user-added custom) is OpenAI-compatible,
// so it reuses OpenAIProvider with the provider's base URL. `model` is the
// upstream id with the provider slug already stripped. `includeUsage` defaults
// on for billed cloud APIs and off for a localhost server (which rarely reports
// usage); `extraBody` carries any provider-specific request fields (e.g. an
// OpenRouter-style routing hint a user pastes into the advanced field).
//
// `approvedHosts` is the user-approved custom-provider host list (issue #438).
// Built-in / loopback hosts pass without it; an unapproved custom host throws
// before the SDK client is constructed so no key or prompt is sent.
// `urlOptions` is for the container guest alone; see `CredentialUrlOptions`.
export function createExtraCloudProvider(
  provider: Pick<ExtraProvider, 'baseUrl' | 'local' | 'apiStyle' | 'includeUsage' | 'extraBody'>,
  model: string,
  apiKey: string,
  approvedHosts: readonly string[] = [],
  requestedParams: ModelParameters = {},
  promptCacheKey?: string,
  urlOptions: CredentialUrlOptions = {},
  fetch?: typeof globalThis.fetch,
): LLMProvider {
  const params = withoutVerbosity(requestedParams)
  validateCredentialBaseUrl(provider.baseUrl, 'Provider base URL', urlOptions)
  assertProviderHostAllowed(provider.baseUrl, approvedHosts)
  const cacheKeyOpt = !provider.local && promptCacheKey ? { promptCacheKey } : {}
  if (provider.apiStyle === 'responses') {
    const { tools, ...extraBody } = provider.extraBody ?? {}
    const serverTools: Tool[] = Array.isArray(tools) ? tools.filter(isServerSideTool) : []
    const ceiling = resolvedOutputCeiling(model, params)
    return new ResponsesProvider(model, {
      ...(fetch ? { fetch } : {}),
      baseURL: provider.baseUrl,
      apiKey,
      serverTools,
      params,
      ...(ceiling === undefined ? {} : { maxOutputTokens: ceiling }),
      ...cacheKeyOpt,
      ...(Object.keys(extraBody).length ? { extraBody } : {}),
    })
  }
  const ceiling = resolvedOutputCeiling(model, params)
  return new OpenAIProvider(model, {
    ...(fetch ? { fetch } : {}),
    baseURL: provider.baseUrl,
    // Local servers usually run without auth but still want a non-empty key
    // (many reject a blank Authorization header), mirroring createLocalOpenAIProvider.
    apiKey: provider.local ? apiKey || 'lm-studio' : apiKey,
    includeUsage: provider.includeUsage ?? !provider.local,
    ...cacheKeyOpt,
    params,
    ...(ceiling === undefined ? {} : { maxOutputTokens: ceiling }),
    ...(provider.extraBody ? { extraBody: provider.extraBody } : {}),
  })
}
