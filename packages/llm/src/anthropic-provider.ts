import { prepareEffort } from './anthropic-effort.ts'
import Anthropic from '@anthropic-ai/sdk'
import { withoutProviderState } from './provider-state.ts'
import type {
  LLMProvider,
  LLMMessage,
  LLMTool,
  LLMStreamOptions,
  ProviderStreamChunk,
} from './wire-types.ts'
import { withAppAttribution } from './app-attribution.ts'
import { memberOf } from '@copse/std/member-of.ts'
import { anthropicMaxOutputTokens } from './model-catalog.ts'
import { anthropicParameterFields, type ModelParameters } from './model-parameters.ts'
import { yieldStreamWithRetry } from './stream-retry.ts'
import { parseToolArgs } from './parse-tool-args.ts'
import { toolResultContentBlocks } from './tool-result-images.ts'
import { PromptCacheDiagnostics, type PromptAttemptOutcome } from './prompt-cache-diagnostics.ts'

export class AnthropicProvider implements LLMProvider {
  private readonly thread: string | undefined
  private readonly explicitEffort: boolean
  private client: Anthropic
  private readonly model: string
  /** User-tuned generation parameters, already sanitized for this model. */
  private readonly params: ModelParameters
  private readonly cacheDiagnostics: PromptCacheDiagnostics
  lastUsage: { inputTokens: number; outputTokens: number } | null = null

  constructor(
    model: string,
    opts: {
      apiKey?: string
      params?: ModelParameters
      promptCacheKey?: string
      explicitEffort?: boolean
    } = {},
  ) {
    this.model = model
    this.thread = opts.promptCacheKey
    this.explicitEffort = opts.explicitEffort ?? false
    this.params = opts.params ?? {}
    this.cacheDiagnostics = new PromptCacheDiagnostics(
      'anthropic',
      model,
      'https://api.anthropic.com',
      opts.promptCacheKey,
    )
    this.client = new Anthropic({
      apiKey: opts.apiKey ?? process.env['ANTHROPIC_API_KEY'],
      defaultHeaders: withAppAttribution(),
    })
  }

  stream(
    messages: LLMMessage[],
    tools: LLMTool[],
    signal?: AbortSignal,
    options?: LLMStreamOptions,
  ): AsyncIterable<ProviderStreamChunk> {
    const { client, model } = this
    const self = this
    const { systemPrompt, conversation } = splitSystemPrompt(withoutProviderState(messages))
    // Any system message *after* the first is an operator instruction that
    // arrived mid-conversation (turn steering, hook-injected context). It is
    // volatile — regenerated every turn and never persisted into the thread's
    // history — so it is converted last and the cache breakpoint goes *before*
    // it. That keeps the entry this request writes a byte-identical prefix of
    // the next turn's request, instead of contaminating it with text that turn
    // will not resend (#1286).
    const operatorStart = trailingSystemStart(conversation)
    const apiMessages = toAnthropicMessages(conversation.slice(0, operatorStart))
    // A caller-supplied ceiling (e.g. the advisor's fixed output budget) can only
    // lower the catalog cap. User settings never reach here with one: the
    // Anthropic routes declare no user output cap, so sanitizing strips it.
    const catalogMax = anthropicMaxOutputTokens(model)
    const maxTokens = Math.min(catalogMax, this.params.maxOutputTokens ?? catalogMax)
    // Thinking / effort / sampling the user chose for this model. Empty unless
    // they tuned it, so an untouched model's request body is byte-identical to
    // what it was before — no accidental cache invalidation (#582).
    const tuned = anthropicParameterFields(this.params, model, maxTokens)

    const effort = prepareEffort(
      model,
      client.baseURL === 'https://api.anthropic.com' ? this.thread : undefined,
      this.explicitEffort,
      tuned,
      apiMessages,
    )
    // Preserve the previous cached tail across an effort change, unless a
    // large tool round needs the fourth and final cache slot.
    if (!markPreviousToolRoundCacheBreakpoint(apiMessages) && effort?.breakpoint) {
      markTrailingCacheBreakpoint(apiMessages.slice(0, effort.breakpoint))
    }
    markTrailingCacheBreakpoint(apiMessages)
    const betaOptions = effort?.apply()
    apiMessages.push(...toAnthropicMessages(conversation.slice(operatorStart)))

    return yieldStreamWithRetry(
      async function* () {
        const request = {
          model,
          max_tokens: maxTokens,
          ...tuned,
          ...(systemPrompt !== undefined
            ? {
                system: [
                  {
                    type: 'text' as const,
                    text: systemPrompt,
                    cache_control: { type: 'ephemeral' as const },
                  },
                ],
              }
            : {}),
          messages: apiMessages,
          // The last tool gets a cache breakpoint so the (large, stable) tool
          // schemas are cached instead of re-sent every loop iteration (#582).
          tools: tools.map((t, i): Anthropic.Messages.Tool => ({
            name: t.name,
            description: t.description,
            input_schema: { ...t.parameters, type: 'object' },
            ...(i === tools.length - 1 ? { cache_control: { type: 'ephemeral' as const } } : {}),
          })),
        }
        const reportCache = self.cacheDiagnostics.begin(
          request.system,
          request.tools,
          request.messages,
          options?.promptCatalog,
        )
        let outcome: PromptAttemptOutcome = 'interrupted'

        let currentToolId = ''
        let currentToolName = ''
        let toolJson = ''
        let stopReason: Anthropic.Messages.StopReason | null = null
        // Authoritative input/cache counts arrive on message_start; the final
        // output_tokens arrives on message_delta (#111). Accumulate both into a
        // single per-stream usage value so we never depend on a shared field.
        let inputTokens = 0
        let outputTokens = 0
        let cacheReadTokens: number | undefined
        let cacheCreationTokens: number | undefined
        let receivedUsage = false
        let receivedFinalUsage = false
        let receivedStop = false
        try {
          signal?.throwIfAborted()
          const settle = await options?.beforeRequest?.({
            // UTF-8 bytes bound text tokens conservatively; allow for provider
            // framing and the hidden tool prompt as well. Image tokenization
            // is unrelated to encoded byte length, so use the full window.
            ...(hasOpaqueContent(request.messages)
              ? {}
              : {
                  inputTokensUpperBound: Buffer.byteLength(JSON.stringify(request), 'utf8') + 4096,
                }),
            maxOutputTokens: request.max_tokens,
          })
          signal?.throwIfAborted()
          const stream = client.messages.stream(request, {
            signal,
            ...betaOptions,
            ...(options?.beforeRequest ? { maxRetries: 0 } : {}),
          })
          for await (const event of effort?.observe(stream) ?? stream) {
            if (event.type === 'message_start') {
              receivedUsage = true
              const u = event.message.usage
              cacheReadTokens = u.cache_read_input_tokens ?? undefined
              cacheCreationTokens = u.cache_creation_input_tokens ?? undefined
              // Total input = fresh input + cache-creation + cache-read tokens.
              inputTokens = u.input_tokens + (cacheCreationTokens ?? 0) + (cacheReadTokens ?? 0)
              outputTokens = u.output_tokens
            }
            if (event.type === 'content_block_start' && event.content_block.type === 'tool_use') {
              currentToolId = event.content_block.id
              currentToolName = event.content_block.name
              toolJson = ''
            }
            if (event.type === 'content_block_delta') {
              if (event.delta.type === 'text_delta') {
                yield { type: 'text', text: event.delta.text }
              }
              // Extended-thinking tokens (when the model is configured to think).
              // The matching `signature_delta` is verification metadata, not text,
              // so it is intentionally ignored.
              if (event.delta.type === 'thinking_delta') {
                yield { type: 'reasoning', text: event.delta.thinking }
              }
              if (event.delta.type === 'input_json_delta') {
                toolJson += event.delta.partial_json
              }
            }
            if (event.type === 'content_block_stop' && currentToolId) {
              const parsed = parseToolArgs(toolJson)
              yield {
                type: 'tool_call',
                toolCall: {
                  id: currentToolId,
                  name: currentToolName,
                  args: parsed.args,
                  ...(parsed.error ? { argsError: parsed.error } : {}),
                },
              }
              currentToolId = ''
              currentToolName = ''
              toolJson = ''
            }
            if (event.type === 'message_delta') {
              receivedFinalUsage = true
              if (event.delta.stop_reason) stopReason = event.delta.stop_reason
              // message_delta carries the final output_tokens; input_tokens is
              // usually null/0 here, so keep the message_start value if larger.
              outputTokens = event.usage.output_tokens
              if (event.usage.input_tokens) {
                inputTokens = Math.max(inputTokens, event.usage.input_tokens)
              }
            }
            if (event.type === 'message_stop') receivedStop = true
          }
          signal?.throwIfAborted()
          if (receivedUsage && receivedFinalUsage && receivedStop) {
            await settle?.({
              inputTokens,
              outputTokens,
              ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
              ...(cacheCreationTokens !== undefined ? { cacheCreationTokens } : {}),
            })
          }
          const usage = { inputTokens, outputTokens }
          self.lastUsage = usage
          effort?.commit()
          outcome = 'completed'
          // Emit usage per-stream so consumers can attribute it to this exact
          // stream rather than racing on the shared lastUsage field (#112).
          if (inputTokens || outputTokens) {
            yield {
              type: 'usage',
              model,
              inputTokens,
              outputTokens,
              ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
              ...(cacheCreationTokens !== undefined ? { cacheCreationTokens } : {}),
            }
          }
          if (stopReason === 'max_tokens') {
            yield {
              type: 'text',
              text: '\n\n(Response stopped: model output limit reached.)',
            }
          }
          yield stopReason ? { type: 'done', stopReason } : { type: 'done' }
        } catch (error) {
          outcome = 'failed'
          throw error
        } finally {
          reportCache(
            receivedUsage
              ? {
                  inputTokens,
                  outputTokens,
                  ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
                  ...(cacheCreationTokens !== undefined ? { cacheCreationTokens } : {}),
                }
              : null,
            signal?.aborted ? 'cancelled' : outcome,
          )
        }
      },
      { ...(signal ? { signal } : {}) },
    )
  }
}

function hasOpaqueContent(messages: Anthropic.MessageParam[]): boolean {
  return messages.some((message) =>
    typeof message.content === 'string'
      ? false
      : message.content.some((block) => {
          if (block.type === 'text' || block.type === 'tool_use') return false
          if (block.type !== 'tool_result') return true
          return Array.isArray(block.content) && block.content.some((part) => part.type !== 'text')
        }),
  )
}

/**
 * Split the leading system message (the stable system prompt, which becomes the
 * top-level `system` parameter) from the rest of the conversation. Later system
 * messages stay in `conversation` — they are mid-conversation operator
 * instructions, not the system prompt, and are handled by
 * {@link toAnthropicMessages}. Turn assembly only leaves them here for models
 * on the explicit late-system allowlist.
 *
 * `systemPrompt` is `undefined` only when there is no system message at all; an
 * empty-string prompt still produces the `system` parameter, matching the
 * behaviour callers have always had.
 */
function splitSystemPrompt(messages: LLMMessage[]): {
  systemPrompt?: string
  conversation: LLMMessage[]
} {
  const index = messages.findIndex((m) => m.role === 'system')
  const leading = index >= 0 ? messages[index] : undefined
  if (!leading || leading.role !== 'system') return { conversation: messages }
  return {
    systemPrompt: leading.content,
    conversation: messages.filter((_, i) => i !== index),
  }
}

/**
 * Index where the trailing run of system messages starts (`length` when the
 * conversation does not end in one). Returns `length` when *every* message is a
 * system message, so a degenerate input still converts as a normal body rather
 * than producing a request with no messages.
 */
function trailingSystemStart(conversation: LLMMessage[]): number {
  let start = conversation.length
  while (start > 0 && conversation[start - 1]?.role === 'system') start--
  return start === 0 ? conversation.length : start
}

/**
 * Put a cache breakpoint on the final content block of the final message, so
 * the whole conversation prefix is cached across agent-loop iterations instead
 * of only the system prompt (#582). Each request's breakpoint lands one turn
 * further along; Anthropic then matches the previous request's breakpoint as a
 * cached prefix. String contents are converted to a single text block, which
 * the API treats identically. With the system + last-tool breakpoints this
 * stays within the 4-breakpoint API limit.
 *
 * Called with the conversation *body* only — trailing operator instructions are
 * appended after it, so the breakpoint marks the last message the next turn will
 * resend verbatim (#1286).
 */
export function markTrailingCacheBreakpoint(apiMessages: Anthropic.MessageParam[]): void {
  const last = apiMessages.at(-1)
  if (!last) return
  if (typeof last.content === 'string') {
    // An empty text block would be rejected by the API; leave such (already
    // invalid) messages untouched rather than converting them.
    if (!last.content) return
    last.content = [{ type: 'text', text: last.content }]
  }
  const block = last.content.at(-1)
  // Thinking/redacted-thinking blocks cannot carry cache_control; every block
  // shape this provider emits (text, image, tool_use, tool_result) can.
  if (!block || block.type === 'thinking' || block.type === 'redacted_thinking') return
  block.cache_control = { type: 'ephemeral' }
}

/**
 * A parallel tool round can put more than 20 content blocks between the last
 * cached user message and the rolling tail. Repeat that previous request's
 * breakpoint explicitly so Anthropic can find it without walking back from
 * the tail. This uses the fourth slot only when the round is large enough to
 * exhaust the lookback window.
 */
function markPreviousToolRoundCacheBreakpoint(apiMessages: Anthropic.MessageParam[]): boolean {
  for (let index = apiMessages.length - 2; index > 0; index--) {
    const message = apiMessages[index]
    const next = apiMessages[index + 1]
    if (message?.role !== 'assistant' || !Array.isArray(message.content)) continue
    if (message.content.filter((block) => block.type === 'tool_use').length < 10) continue
    if (
      next?.role !== 'user' ||
      !Array.isArray(next.content) ||
      !next.content.some((block) => block.type === 'tool_result')
    )
      continue
    markTrailingCacheBreakpoint(apiMessages.slice(0, index))
    return true
  }
  return false
}

function toAnthropicMessages(messages: LLMMessage[]): Anthropic.MessageParam[] {
  return messages.flatMap((m): Anthropic.MessageParam[] => {
    if (m.role === 'system') {
      // An empty block would be rejected by the API, and an empty operator
      // instruction says nothing anyway.
      if (!m.content) return []
      return [{ role: 'system', content: m.content }]
    }
    if (m.role === 'developer') {
      throw new Error('Anthropic requests do not support developer messages')
    }
    if (m.role === 'user' && typeof m.content === 'string') {
      return [{ role: 'user', content: m.content }]
    }
    if (m.role === 'user' && Array.isArray(m.content)) {
      return [
        {
          role: 'user',
          content: toAnthropicContent(m.content),
        },
      ]
    }
    if (m.role === 'assistant' && typeof m.content === 'string') {
      return [{ role: 'assistant', content: m.content }]
    }
    if (m.role === 'assistant' && Array.isArray(m.content)) {
      return [
        {
          role: 'assistant',
          content: m.content.map((tc) => ({
            type: 'tool_use' as const,
            id: tc.id,
            name: tc.name,
            input: tc.args,
          })),
        },
      ]
    }
    if (m.role === 'tool') {
      return [
        {
          role: 'user',
          content: m.toolResults.map((tr) => {
            // Anthropic accepts text + image blocks inside a tool_result, so a
            // tool's images stay attributed to the call that produced them.
            const blocks = toolResultContentBlocks(tr)
            return {
              type: 'tool_result' as const,
              tool_use_id: tr.toolCallId,
              content: blocks ? toAnthropicContent(blocks) : tr.result,
            }
          }),
        },
      ]
    }
    return []
  })
}

// Narrower than ContentBlockParam on purpose: text and image are the only
// shapes produced here, and a tool_result's content accepts exactly those two.
function toAnthropicContent(
  content: Array<{ type: string; text?: string; dataUrl?: string }>,
): Array<Anthropic.TextBlockParam | Anthropic.ImageBlockParam> {
  return content.map((c) => {
    if (c.type === 'text') return { type: 'text', text: c.text ?? '' }
    if (c.type === 'image' && c.dataUrl) {
      const [header, data] = c.dataUrl.split(',')
      const parsedMediaType = header?.match(/:(.*?);/)?.[1]
      const mediaType = isImageMediaType(parsedMediaType) ? parsedMediaType : 'image/png'
      return { type: 'image', source: { type: 'base64', media_type: mediaType, data: data ?? '' } }
    }
    return { type: 'text', text: '' }
  })
}

/** The image media types Anthropic's content blocks accept. */
const IMAGE_MEDIA_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const

const isImageMediaType = memberOf(IMAGE_MEDIA_TYPES)
