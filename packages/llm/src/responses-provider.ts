import OpenAI from 'openai'
import {
  ASTRA_MODEL,
  requestPersistentClock,
  type PersistentAction,
  type PersistentReceipt,
} from './persistent-reasoning.ts'
import type {
  FunctionTool,
  Response,
  ResponseCompactionItem,
  ResponseInput,
  ResponseStreamEvent,
  ResponseCreateParamsStreaming,
  Tool,
} from 'openai/resources/responses/responses'
import { withAppAttribution } from './app-attribution.ts'
import { PromptCacheDiagnostics, type PromptAttemptOutcome } from './prompt-cache-diagnostics.ts'
import { z } from 'zod'
import { normalizeOpenAIToolSchema } from './normalize-tool-schema.ts'
import { parseToolArgs } from './parse-tool-args.ts'
import { isServiceTier, serviceTierBody, type ServiceTier } from './service-tier.ts'
import {
  isCompactionRejectedError,
  isCompactionRejectedMessage,
  isOutputCeilingRejectedError,
  isStrictSchemaRejectedError,
  isOutputCeilingRejectedMessage,
  yieldStreamWithRetry,
} from './stream-retry.ts'
import { reasoningReplayFor, type ReplayableReasoning } from './reasoning-replay-store.ts'
import { prepareStrictTools } from './strict-tool-schema.ts'
import { toolCallIdOrSynthesized } from './tool-call-id.ts'
import { toolResultImageFollowUp } from './tool-result-images.ts'
import {
  compactionReplayStart,
  instructionsAheadOfCompaction,
  type CompactionIdentity,
} from './provider-state.ts'
import type {
  LLMMessage,
  LLMProvider,
  LLMStreamOptions,
  LLMTool,
  ModelUsage,
  ProviderStreamChunk,
} from './wire-types.ts'
import { responsesParameterFields, type ModelParameters } from './model-parameters.ts'

/**
 * Provider adapter for OpenAI-compatible Responses API endpoints.
 *
 * Copse's existing OpenAI adapter uses Chat Completions. Responses endpoints
 * differ in their message, function-call, and streaming event shapes, so they
 * need a distinct transport even when the same OpenAI SDK supplies the client.
 */
export class ResponsesProvider implements LLMProvider {
  private readonly client: OpenAI
  private readonly model: string
  private readonly endpoint: string
  private readonly serverTools: Tool[]
  private readonly extraBody: Record<string, unknown> | undefined
  private readonly serviceTier: ServiceTier | undefined
  private readonly maxOutputTokens: number | undefined
  /** User-tuned reasoning / sampling, in this API's request shape. */
  private readonly tuned: ReturnType<typeof responsesParameterFields>
  private readonly promptCacheKey: string | undefined
  private readonly cacheDiagnostics: PromptCacheDiagnostics
  private readonly reasoningSummaries: boolean
  private readonly encryptedReasoning: boolean
  private readonly serverCompaction: boolean
  /**
   * Set once the endpoint refuses server-side compaction (the request field or a
   * replayed item). From then on this provider sends and replays neither, and the
   * client-side trim owns the context budget again.
   */
  private compactionRefused = false
  /**
   * Send `strict: true` on every tool whose schema qualifies. Off unless the
   * endpoint is known to implement OpenAI's strict subset — a third-party
   * Responses-compatible server may reject the field or mishandle the rewritten
   * schema. Cleared for the rest of the run if OpenAI refuses a strict schema.
   */
  private strictTools: boolean
  private readonly chatGptPlan: boolean
  lastUsage: { inputTokens: number; outputTokens: number } | null = null

  /** Where a compaction item may be replayed; absent when compaction is off or refused. */
  get compactionIdentity(): CompactionIdentity | undefined {
    if (!this.serverCompaction || this.compactionRefused) return undefined
    return { model: this.model, endpoint: this.endpoint }
  }

  get requestedServiceTier(): ServiceTier | undefined {
    return this.serviceTier
  }

  /**
   * Reasoning items from earlier turns, keyed by the id of the first tool call
   * they preceded.
   *
   * Kept beside the provider rather than in `LLMMessage` on purpose. These blobs
   * are opaque, OpenAI-specific, and meaningless to any other provider; putting
   * them in the app's neutral message history would push a vendor detail through
   * the agent loop, thread storage, and every other adapter. `agent-service`
   * builds a provider per user turn, so the map is scoped to (model, thread) in
   * process memory: replaying the same items on every later request is what
   * keeps the request prefix byte-stable for prompt caching.
   */
  private readonly reasoningByToolCall: Map<string, ReasoningItem[]>

  private readonly directClock: boolean

  async persistentClock(
    action: Exclude<PersistentAction, 'read'>,
    previous: PersistentReceipt | null,
  ): Promise<PersistentReceipt> {
    if (
      !this.directClock ||
      this.chatGptPlan ||
      this.model !== ASTRA_MODEL ||
      this.endpoint !== 'https://api.openai.com/v1' ||
      this.client.baseURL !== this.endpoint
    ) {
      throw new Error('Persistent reasoning requires a direct OpenAI Astra API key connection.')
    }
    return requestPersistentClock(this.client, action, previous, this.serviceTier)
  }

  constructor(
    model: string,
    opts: {
      /** Per-provider transport; the restricted ChatGPT route retains its fixed fetch policy. */
      fetch?: typeof globalThis.fetch
      /** Omitted for first-party OpenAI, which uses the SDK's default endpoint. */
      baseURL?: string
      apiKey: string
      /** Explicit opt-in reserved for the saved OpenAI key clock action. */
      directClock?: boolean
      serverTools?: Tool[]
      extraBody?: Record<string, unknown>
      /** OpenAI `service_tier` (e.g. `'flex'`, `'priority'`). Omitted when unset. */
      serviceTier?: ServiceTier
      params?: ModelParameters
      /** Resolved request ceiling, sent as Responses API `max_output_tokens`. */
      maxOutputTokens?: number
      promptCacheKey?: string
      /** Ask for visible reasoning summaries (`reasoning.summary: 'auto'`). */
      reasoningSummaries?: boolean
      /** Ask for encrypted reasoning and replay it on later turns of the run. */
      encryptedReasoning?: boolean
      /**
       * Use OpenAI's server-side compaction (`context_management`) when the caller
       * supplies a threshold, and replay the returned item. First-party only:
       * compatible endpoints are not assumed to implement it.
       */
      serverCompaction?: boolean
      /** First-party OpenAI only; see {@link ResponsesProvider.strictTools}. */
      strictTools?: boolean
      /** Restricted OAuth plan route: fixed endpoint and request contract. */
      chatGptPlan?: boolean
    },
  ) {
    if (opts.chatGptPlan && opts.baseURL && opts.baseURL !== 'https://api.openai.com/v1') {
      throw new Error('ChatGPT plan credentials can only be sent to the public OpenAI API.')
    }
    this.chatGptPlan = opts.chatGptPlan ?? false
    this.directClock = opts.directClock === true && !!opts.apiKey.trim()
    this.model = model
    this.endpoint = opts.baseURL ?? ''
    this.serverCompaction = opts.serverCompaction ?? false
    this.serverTools = opts.serverTools ?? []
    this.extraBody = opts.extraBody
    this.serviceTier = opts.serviceTier
    this.maxOutputTokens = opts.maxOutputTokens
    this.tuned = responsesParameterFields(opts.params ?? {})
    this.promptCacheKey = opts.promptCacheKey
    this.cacheDiagnostics = new PromptCacheDiagnostics(
      'responses',
      model,
      opts.baseURL ?? 'https://api.openai.com/v1',
      opts.promptCacheKey,
    )
    this.reasoningSummaries = opts.reasoningSummaries ?? false
    this.encryptedReasoning = opts.encryptedReasoning ?? false
    this.reasoningByToolCall = reasoningReplayFor(model, opts.promptCacheKey)
    this.strictTools = !this.chatGptPlan && (opts.strictTools ?? false)
    this.client = new OpenAI({
      ...(this.chatGptPlan
        ? { baseURL: 'https://api.openai.com/v1', organization: null, project: null }
        : opts.baseURL
          ? { baseURL: opts.baseURL }
          : {}),
      apiKey: opts.apiKey,
      defaultHeaders: withAppAttribution(),
      ...(this.chatGptPlan
        ? {
            fetch: (
              input: Parameters<typeof globalThis.fetch>[0],
              init?: RequestInit,
            ): ReturnType<typeof globalThis.fetch> =>
              globalThis.fetch(input, { ...init, redirect: 'error' }),
          }
        : opts.fetch
          ? { fetch: opts.fetch }
          : {}),
      // Keep one retry owner. Otherwise the SDK's two internal retries multiply
      // yieldStreamWithRetry's bounded attempts for every pre-stream failure.
      maxRetries: 0,
    })
  }

  stream(
    messages: LLMMessage[],
    tools: LLMTool[],
    signal?: AbortSignal,
    options?: LLMStreamOptions,
  ): AsyncIterable<ProviderStreamChunk> {
    const self = this
    return yieldStreamWithRetry(
      async function* () {
        const buildTools = (): {
          requestTools: Tool[]
          restoreArgs: (toolName: string, args: unknown) => unknown
        } => {
          const prepared = prepareStrictTools(tools, self.chatGptPlan ? false : self.strictTools)
          const localTools: FunctionTool[] = prepared.tools.map((tool) => ({
            type: 'function',
            name: tool.name,
            description: tool.description,
            parameters: self.chatGptPlan
              ? normalizeOpenAIToolSchema(tool.parameters)
              : tool.parameters,
            strict: self.chatGptPlan ? false : tool.strict,
          }))
          const requestTools: Tool[] = self.chatGptPlan
            ? localTools.length
              ? [
                  {
                    type: 'namespace',
                    name: 'copse',
                    description: 'Copse local tools',
                    tools: localTools,
                  },
                ]
              : []
            : [...self.serverTools, ...localTools]
          return { requestTools, restoreArgs: prepared.restoreArgs }
        }
        let { requestTools, restoreArgs } = buildTools()
        let input = toResponsesInput(
          messages,
          self.reasoningByToolCall,
          self.compactionIdentity,
          self.chatGptPlan,
        )
        let inputReplaysCompaction = self.compactionIdentity !== undefined
        let ceiling = self.chatGptPlan ? undefined : self.maxOutputTokens
        let droppedCeiling = false
        for (;;) {
          let response
          let reportCache: ReturnType<PromptCacheDiagnostics['begin']> | undefined
          let usage: ModelUsage | null = null
          let outcome: PromptAttemptOutcome = 'interrupted'
          const identity = self.compactionIdentity
          if (inputReplaysCompaction && identity === undefined) {
            // The endpoint refused compaction: resend without the replayed item, with
            // the turns it summarised, and let client-side trimming own the budget.
            input = toResponsesInput(
              messages,
              self.reasoningByToolCall,
              undefined,
              self.chatGptPlan,
            )
            inputReplaysCompaction = false
          }
          const compactAt = identity && !self.chatGptPlan ? options?.compactAtTokens : undefined
          try {
            try {
              const request: ResponseCreateParamsStreaming = {
                model: self.model,
                input,
                stream: true,
                tools: requestTools,
                ...(compactAt === undefined
                  ? {}
                  : {
                      context_management: [
                        { type: 'compaction', compact_threshold: Math.floor(compactAt) },
                      ],
                    }),
                ...(self.reasoningSummaries ? { reasoning: { summary: 'auto' as const } } : {}),
                // Without this, `store: false` leaves nothing to replay: OpenAI
                // holds no server-side copy, so the encrypted blob has to come back
                // on the response itself or the reasoning is gone.
                ...(self.encryptedReasoning
                  ? { include: ['reasoning.encrypted_content' as const] }
                  : {}),
                ...(self.promptCacheKey ? { prompt_cache_key: self.promptCacheKey } : {}),
                ...(!self.chatGptPlan ? serviceTierBody(self.serviceTier) : {}),
                ...(ceiling === undefined ? {} : { max_output_tokens: ceiling }),
                // Last, so an explicit extraBody entry still wins — that field is
                // the user's own escape hatch for provider-specific overrides.
                ...(!self.chatGptPlan
                  ? self.tuned
                  : self.tuned.reasoning
                    ? { reasoning: self.tuned.reasoning }
                    : {}),
                // `tuned.reasoning` (`{ effort }`) replaces the whole object above,
                // so merge it back with the summary request or OpenAI streams no
                // reasoning summaries once the user tunes a level.
                ...(self.reasoningSummaries && self.tuned.reasoning
                  ? { reasoning: { summary: 'auto' as const, ...self.tuned.reasoning } }
                  : {}),
                ...(!self.chatGptPlan ? (self.extraBody ?? {}) : { store: false }),
              }
              const requestInput =
                typeof request.input === 'string' ? [request.input] : (request.input ?? [])
              reportCache = self.cacheDiagnostics.begin(
                request.instructions ??
                  requestInput.find(
                    (item) => typeof item !== 'string' && 'role' in item && item.role !== 'user',
                  ) ??
                  null,
                request.tools,
                requestInput,
                options?.promptCatalog,
              )
              response = await self.client.responses.create(request, { signal })
            } catch (err) {
              outcome = 'failed'
              if (identity && isCompactionRejectedError(err)) {
                self.compactionRefused = true
                continue
              }
              if (self.strictTools && isStrictSchemaRejectedError(err)) {
                self.strictTools = false
                ;({ requestTools, restoreArgs } = buildTools())
                continue
              }
              if (!droppedCeiling && ceiling !== undefined && isOutputCeilingRejectedError(err)) {
                droppedCeiling = true
                ceiling = undefined
                continue
              }
              throw err
            }

            // Reasoning items seen in *this* response, in order. Flushed onto each
            // tool call the model emits after them.
            const turnReasoning: ReasoningItem[] = []
            let yielded = false
            let ceilingRejected = false
            let compactionRefused = false
            const emittedCompactions = new Set<string>()
            let completed = false
            for await (const event of response) {
              if (!yielded && identity && compactionRejectedInStream(event)) {
                self.compactionRefused = true
                compactionRefused = true
                break
              }
              if (event.type === 'response.completed') completed = true
              if (self.chatGptPlan && event.type === 'response.incomplete')
                throw new Error('ChatGPT plan response was incomplete.')
              // Some endpoints reject the ceiling in the stream instead of the
              // request. Retrying is only safe before anything reached the caller.
              if (!yielded && !droppedCeiling && ceiling !== undefined) {
                if (ceilingRejectedInStream(event)) {
                  ceilingRejected = true
                  break
                }
              }
              for (const chunk of streamEventChunks(
                event,
                self.model,
                self,
                turnReasoning,
                emittedCompactions,
                restoreArgs,
              )) {
                yielded = true
                // The agent loop stops consuming at `done`; mark completion
                // before yielding it so normal termination is not interruption.
                if (chunk.type === 'done') outcome = 'completed'
                if (chunk.type === 'usage') {
                  usage = {
                    inputTokens: chunk.inputTokens,
                    outputTokens: chunk.outputTokens,
                    ...(chunk.cacheReadTokens !== undefined
                      ? { cacheReadTokens: chunk.cacheReadTokens }
                      : {}),
                    ...(chunk.cacheCreationTokens !== undefined
                      ? { cacheCreationTokens: chunk.cacheCreationTokens }
                      : {}),
                  }
                }
                yield chunk
              }
            }
            if (compactionRefused) {
              outcome = 'retry'
              continue
            }
            if (!ceilingRejected) {
              if (self.chatGptPlan && !completed)
                throw new Error('ChatGPT plan stream ended before response.completed.')
              outcome = 'completed'
              return
            }
            outcome = 'retry'
            droppedCeiling = true
            ceiling = undefined
          } catch (error) {
            outcome = 'failed'
            throw error
          } finally {
            reportCache?.(usage, signal?.aborted ? 'cancelled' : outcome)
          }
        }
      },
      { ...(signal ? { signal } : {}), ...(self.chatGptPlan ? { maxAttempts: 1 } : {}) },
    )
  }

  /** Record the reasoning that led to `toolCallId`, for replay on later turns. */
  rememberReasoning(toolCallId: string, items: readonly ReasoningItem[]): void {
    if (!this.encryptedReasoning || items.length === 0) return
    this.reasoningByToolCall.set(toolCallId, [...items])
  }
}

/**
 * A reasoning output item as it must be replayed on a later turn: the id OpenAI
 * assigned it plus its encrypted payload. `summary` is required by the request
 * schema but carries no information back — the visible text was already streamed.
 */
type ReasoningItem = ReplayableReasoning

/** Read a streamed reasoning output item, if it carries a replayable payload. */
function toReasoningItem(item: { type: string; id?: string }): ReasoningItem | null {
  if (item.type !== 'reasoning' || !item.id) return null
  const encrypted = 'encrypted_content' in item ? item.encrypted_content : undefined
  if (typeof encrypted !== 'string' || encrypted === '') return null
  return { type: 'reasoning', id: item.id, summary: [], encrypted_content: encrypted }
}

/** A stream `error` / `response.failed` event that rejects server-side compaction. */
function compactionRejectedInStream(event: ResponseStreamEvent): boolean {
  if (event.type === 'error') return isCompactionRejectedMessage(event.message, event.param)
  if (event.type === 'response.failed') {
    return isCompactionRejectedMessage(event.response.error?.message ?? '')
  }
  return false
}

/** A stream `error` / `response.failed` event that rejects the output ceiling. */
function ceilingRejectedInStream(event: ResponseStreamEvent): boolean {
  if (event.type === 'error') return isOutputCeilingRejectedMessage(event.message, event.param)
  if (event.type === 'response.failed') {
    return isOutputCeilingRejectedMessage(event.response.error?.message ?? '')
  }
  return false
}

function* streamEventChunks(
  event: ResponseStreamEvent,
  model: string,
  provider: ResponsesProvider,
  turnReasoning: ReasoningItem[],
  emittedCompactions: Set<string>,
  restoreArgs: (toolName: string, args: unknown) => unknown,
): Generator<ProviderStreamChunk> {
  if (event.type === 'response.output_item.done' && event.item.type === 'compaction') {
    yield* compactionChunks([event.item], model, provider, emittedCompactions)
    return
  }
  if (event.type === 'response.output_text.delta') {
    yield { type: 'text', text: event.delta }
    return
  }
  if (
    event.type === 'response.reasoning_text.delta' ||
    event.type === 'response.reasoning_summary_text.delta'
  ) {
    yield { type: 'reasoning', text: event.delta }
    return
  }
  if (event.type === 'response.output_item.done') {
    const reasoning = toReasoningItem(event.item)
    if (reasoning) {
      // Replace rather than append when the id repeats: OpenAI encrypts per
      // event, so the same reasoning can arrive under two different ciphertexts
      // (once here, once in the final payload). Keeping both would replay one
      // item twice. This is the bug LLM 0.32 fixed after its own rc2.
      const existing = turnReasoning.findIndex((item) => item.id === reasoning.id)
      if (existing === -1) turnReasoning.push(reasoning)
      else turnReasoning[existing] = reasoning
      return
    }
  }
  if (event.type === 'response.output_item.done' && event.item.type === 'function_call') {
    const parsed = parseToolArgs(event.item.arguments)
    provider.rememberReasoning(event.item.call_id, turnReasoning)
    yield {
      type: 'tool_call',
      toolCall: {
        // OpenAI always sets call_id, but this adapter also drives third-party
        // Responses-compatible endpoints (e.g. Perplexity) that may not.
        id: toolCallIdOrSynthesized(event.item.call_id),
        name: event.item.name,
        args: parsed.error ? parsed.args : restoreArgs(event.item.name, parsed.args),
        ...(parsed.error ? { argsError: parsed.error } : {}),
      },
    }
    return
  }
  if (event.type === 'response.completed') {
    // Normally already seen as an `output_item.done`; the final payload is the
    // backstop for an endpoint that only reports it here.
    yield* compactionChunks(
      event.response.output.filter((item) => item.type === 'compaction'),
      model,
      provider,
      emittedCompactions,
    )
    yield* usageChunks(event.response, model, provider)
    const calledTool = event.response.output.some((item) => item.type === 'function_call')
    yield { type: 'done', stopReason: calledTool ? 'tool_calls' : 'stop' }
    return
  }
  if (event.type === 'response.incomplete') {
    yield* usageChunks(event.response, model, provider)
    const reason = event.response.incomplete_details?.reason
    yield {
      type: 'done',
      stopReason: reason === 'max_output_tokens' ? 'max_tokens' : (reason ?? 'incomplete'),
    }
    return
  }
  if (event.type === 'response.failed') {
    throw new Error(event.response.error?.message ?? 'Responses API request failed')
  }
  if (event.type === 'error') throw new Error(event.message)
}

function* compactionChunks(
  items: readonly ResponseCompactionItem[],
  model: string,
  provider: ResponsesProvider,
  emitted: Set<string>,
): Generator<ProviderStreamChunk> {
  const identity = provider.compactionIdentity
  if (!identity) return
  for (const item of items) {
    if (emitted.has(item.id) || item.encrypted_content === '') continue
    emitted.add(item.id)
    yield {
      type: 'provider_state',
      state: {
        kind: 'openai-responses-compaction',
        v: 1,
        model,
        endpoint: identity.endpoint,
        itemId: item.id,
        encryptedContent: item.encrypted_content,
      },
    }
  }
}

const cacheDetailsSchema = z.object({
  cached_tokens: z.number().nonnegative().optional().catch(undefined),
  cache_write_tokens: z.number().nonnegative().optional().catch(undefined),
})

function* usageChunks(
  response: Response,
  model: string,
  provider: ResponsesProvider,
): Generator<ProviderStreamChunk> {
  const usage = response.usage
  if (!usage) return
  const details = cacheDetailsSchema.safeParse(usage.input_tokens_details)
  const cacheReadTokens = details.success ? details.data.cached_tokens : undefined
  const cacheCreationTokens = details.success ? details.data.cache_write_tokens : undefined
  provider.lastUsage = {
    inputTokens: usage.input_tokens,
    outputTokens: usage.output_tokens,
  }
  yield {
    type: 'usage',
    model,
    inputTokens: usage.input_tokens,
    outputTokens: usage.output_tokens,
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheCreationTokens !== undefined ? { cacheCreationTokens } : {}),
    ...(provider.requestedServiceTier !== undefined
      ? { requestedServiceTier: provider.requestedServiceTier }
      : {}),
    ...(typeof response.service_tier === 'string' && isServiceTier(response.service_tier)
      ? { responseServiceTier: response.service_tier }
      : {}),
  }
}

export function toResponsesInput(
  messages: LLMMessage[],
  reasoningByToolCall: ReadonlyMap<string, ReasoningItem[]> = new Map(),
  compaction?: CompactionIdentity,
  chatGptPlan = false,
): ResponseInput {
  // The compaction item stands in for everything before it, so those turns are
  // not sent. Instructions are not turns and stay, ahead of the item (only the
  // newest developer steering: see instructionsAheadOfCompaction).
  const start = compactionReplayStart(messages, compaction)
  const stateFree = (list: readonly LLMMessage[]): LLMMessage[] =>
    list.filter((m) => m.role !== 'provider_state')
  const replayed = messages[start]
  const window =
    start === -1 || replayed === undefined
      ? stateFree(messages)
      : [
          ...instructionsAheadOfCompaction(messages, start),
          replayed,
          ...stateFree(messages.slice(start + 1)),
        ]
  return window.flatMap((message): ResponseInput => {
    if (message.role === 'provider_state') {
      return [
        {
          type: 'compaction',
          id: message.state.itemId,
          encrypted_content: message.state.encryptedContent,
        },
      ]
    }
    if (message.role === 'system') {
      return [{ role: chatGptPlan ? 'developer' : 'system', content: message.content }]
    }
    if (message.role === 'developer') {
      return [{ role: 'developer', content: message.content }]
    }
    if (message.role === 'user' && typeof message.content === 'string') {
      return [{ role: 'user', content: message.content }]
    }
    if (message.role === 'user' && Array.isArray(message.content)) {
      return [
        {
          role: 'user',
          content: message.content.map((part) =>
            part.type === 'image'
              ? { type: 'input_image', image_url: part.dataUrl, detail: part.detail ?? 'auto' }
              : { type: 'input_text', text: part.text },
          ),
        },
      ]
    }
    if (message.role === 'assistant' && typeof message.content === 'string') {
      return [{ role: 'assistant', content: message.content }]
    }
    if (message.role === 'assistant' && Array.isArray(message.content)) {
      const calls: ResponseInput = message.content.map((call) => ({
        type: 'function_call',
        call_id: call.id,
        name: call.name,
        arguments: JSON.stringify(call.args),
        ...(chatGptPlan ? { namespace: 'copse' } : {}),
      }))
      // The reasoning that produced this turn goes back ahead of the calls it
      // produced, in its original position, which is what lets the model carry a
      // line of thought across a tool-calling chain instead of restarting each
      // turn. Keyed off the first call because one reasoning block precedes the
      // whole parallel batch — replaying it per call would duplicate it.
      const first = message.content[0]
      const reasoning = first ? (reasoningByToolCall.get(first.id) ?? []) : []
      return [...reasoning, ...calls]
    }
    if (message.role === 'tool') {
      const outputs: ResponseInput = message.toolResults.map((result) => ({
        type: 'function_call_output',
        call_id: result.toolCallId,
        output: result.result,
      }))
      // A function_call_output is a plain string here too, so images a tool
      // produced follow as their own user message rather than being lost.
      const images = toolResultImageFollowUp(message.toolResults)
      if (!images || typeof images === 'string') return outputs
      return [
        ...outputs,
        {
          role: 'user',
          content: images.map((part) =>
            part.type === 'image'
              ? { type: 'input_image', image_url: part.dataUrl, detail: part.detail ?? 'auto' }
              : { type: 'input_text', text: part.text },
          ),
        },
      ]
    }
    return []
  })
}
