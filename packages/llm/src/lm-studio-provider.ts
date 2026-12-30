import { clamp } from '@copse/std/clamp.ts'
import { normalizeOpenAIToolSchema } from './normalize-tool-schema.ts'
import {
  Chat,
  LMStudioClient,
  type FileHandle,
  type FunctionToolCallRequest,
  type LLM as LMStudioModel,
  type LLMPredictionFragment,
  type LLMRespondOpts,
  type LLMTool as LMStudioTool,
  type OngoingPrediction,
  type PredictionResult,
} from '@lmstudio/sdk'
import { withoutProviderState, type ConversationMessage } from './provider-state.ts'
import { hasLastUsage } from './provider-usage.ts'
import {
  openAiParameterFields,
  resolvedOutputCeiling,
  type ModelParameters,
} from './model-parameters.ts'
import { TOOL_CALL_MALFORMED_STOP_REASON } from './provider-stop-reason.ts'
import { yieldStreamWithRetry } from './stream-retry.ts'
import { toolCallIdOrSynthesized } from './tool-call-id.ts'
import { dropImageContent, toolResultImageFollowUp } from './tool-result-images.ts'
import type {
  LLMMessage,
  LLMProvider,
  LLMStreamOptions,
  LLMTool,
  ProviderStreamChunk,
  UserContent,
} from './wire-types.ts'
import { isRecord } from '@copse/std/unknown-value.ts'

type RespondOptions = Pick<
  LLMRespondOpts,
  | 'rawTools'
  | 'toolChoice'
  | 'signal'
  | 'onPredictionFragment'
  | 'onPromptProcessingProgress'
  | 'onToolCallRequestEnd'
  | 'onToolCallRequestFailure'
> &
  Pick<
    LLMRespondOpts,
    'maxTokens' | 'temperature' | 'topKSampling' | 'topPSampling' | 'minPSampling' | 'repeatPenalty'
  >

interface PredictionAdapter {
  result(): Promise<Pick<PredictionResult, 'stats'>>
}

interface ModelAdapter {
  readonly vision: boolean
  respond(chat: Chat, opts: RespondOptions): PredictionAdapter
}

interface ClientAdapter {
  model(identifier: string): Promise<ModelAdapter>
  prepareImageBase64(fileName: string, contentBase64: string): Promise<FileHandle>
}

class SdkModelAdapter implements ModelAdapter {
  private readonly modelHandle: LMStudioModel

  constructor(modelHandle: LMStudioModel) {
    this.modelHandle = modelHandle
  }

  get vision(): boolean {
    return this.modelHandle.vision
  }

  respond(chat: Chat, opts: RespondOptions): Pick<OngoingPrediction, 'result'> {
    return this.modelHandle.respond(chat, opts)
  }
}

class SdkClientAdapter implements ClientAdapter {
  private readonly client: LMStudioClient

  constructor(openAiBaseUrl: string) {
    this.client = new LMStudioClient({ baseUrl: lmStudioWebSocketUrl(openAiBaseUrl) })
  }

  async model(identifier: string): Promise<ModelAdapter> {
    return new SdkModelAdapter(await this.client.llm.model(identifier, { verbose: false }))
  }

  prepareImageBase64(fileName: string, contentBase64: string): Promise<FileHandle> {
    return this.client.files.prepareImageBase64(fileName, contentBase64)
  }
}

interface QueueWaiter<T> {
  resolve: (result: IteratorResult<T>) => void
  reject: (error: unknown) => void
}

/** Single-consumer async queue used to bridge the SDK's callbacks into our provider stream. */
class AsyncChunkQueue<T> implements AsyncIterableIterator<T> {
  private readonly values: T[] = []
  private waiter: QueueWaiter<T> | null = null
  private ended = false
  private failure: Error | null = null
  private readonly onEarlyExit: (() => void) | undefined

  /**
   * `onEarlyExit` runs when the consumer stops iterating before the producer
   * has ended the queue (a `break` out of `for await`, or a generator `return`).
   */
  constructor(onEarlyExit?: () => void) {
    this.onEarlyExit = onEarlyExit
  }

  push(value: T): void {
    if (this.ended) return
    const waiter = this.waiter
    if (waiter) {
      this.waiter = null
      waiter.resolve({ value, done: false })
      return
    }
    this.values.push(value)
  }

  end(): void {
    if (this.ended) return
    this.ended = true
    const waiter = this.waiter
    if (waiter) {
      this.waiter = null
      waiter.resolve({ value: undefined, done: true })
    }
  }

  fail(error: unknown): void {
    if (this.ended) return
    const failure = error instanceof Error ? error : new Error(String(error))
    this.failure = failure
    this.ended = true
    const waiter = this.waiter
    if (waiter) {
      this.waiter = null
      waiter.reject(failure)
    }
  }

  next(): Promise<IteratorResult<T>> {
    const value = this.values.shift()
    if (value !== undefined) return Promise.resolve({ value, done: false })
    if (this.failure !== null) return Promise.reject(this.failure)
    if (this.ended) return Promise.resolve({ value: undefined, done: true })
    return new Promise<IteratorResult<T>>((resolve, reject) => {
      this.waiter = { resolve, reject }
    })
  }

  /**
   * Called by `for await`/`yield*` when the consumer stops early. Without it the
   * SDK prediction behind the queue keeps generating on the server: the agent
   * loop abandons a stream it cut for runaway reasoning, and LM Studio goes on
   * predicting up to the output ceiling while the next request queues behind it.
   */
  return(): Promise<IteratorResult<T>> {
    if (!this.ended) {
      this.ended = true
      this.values.length = 0
      this.onEarlyExit?.()
    }
    return Promise.resolve({ value: undefined, done: true })
  }

  [Symbol.asyncIterator](): AsyncIterableIterator<T> {
    return this
  }
}

export interface LMStudioProviderOptions {
  baseURL?: string
  /** User-tuned generation parameters; mapped onto the SDK's sampling fields. */
  params?: ModelParameters
  /** Test seam: production callers use the official SDK adapter. */
  client?: ClientAdapter
  /**
   * Serves a call that sets `suppressReasoning`. The SDK has no field that turns
   * thinking off, so `createLMStudioProvider` passes LM Studio's
   * OpenAI-compatible route to the same server and model, which has one. Without
   * it such a call stays on the SDK and the hint is ignored.
   */
  reasoningOff?: LLMProvider
}

/**
 * LM Studio's SDK transport, used instead of its OpenAI-compatible endpoint so
 * prompt-processing progress can reach the UI. Raw tool definitions keep tool
 * execution in Copse's permission-controlled agent loop; the SDK never runs a
 * tool implementation itself.
 */
export class LMStudioProvider implements LLMProvider {
  lastUsage: { inputTokens: number; outputTokens: number } | null = null
  private readonly client: ClientAdapter
  private readonly modelName: string
  private readonly params: ModelParameters
  private readonly reasoningOff: LLMProvider | undefined

  constructor(modelName: string, opts: LMStudioProviderOptions = {}) {
    this.modelName = modelName
    this.params = opts.params ?? {}
    this.reasoningOff = opts.reasoningOff
    this.client = opts.client ?? new SdkClientAdapter(opts.baseURL ?? 'http://localhost:1234/v1')
  }

  stream(
    messages: LLMMessage[],
    tools: LLMTool[],
    signal?: AbortSignal,
    options?: LLMStreamOptions,
  ): AsyncIterable<ProviderStreamChunk> {
    // The agent loop asks for no reasoning on its last-chance recovery from a
    // reasoning runaway, and a review's forced closure can end there. On the SDK
    // a thinking model would think again and the turn would fail, so that one
    // call goes where thinking can be turned off.
    if (options?.suppressReasoning && this.reasoningOff) {
      return this.streamWithoutReasoning(this.reasoningOff, messages, tools, signal, options)
    }
    const self = this
    const sendable = withoutProviderState(messages)
    // The SDK forces a tool call only generically (`required`), so a call that
    // must use one named tool is offered just that tool.
    const forced = options?.toolChoice
      ? tools.filter((tool) => tool.name === options.toolChoice?.name)
      : []
    const offered = forced.length === 1 ? forced : tools
    return yieldStreamWithRetry(
      async function* () {
        yield* self.streamOnce(sendable, offered, signal, forced.length === 1)
      },
      { ...(signal ? { signal } : {}) },
    )
  }

  private async *streamWithoutReasoning(
    provider: LLMProvider,
    messages: LLMMessage[],
    tools: LLMTool[],
    signal: AbortSignal | undefined,
    options: LLMStreamOptions,
  ): AsyncIterable<ProviderStreamChunk> {
    // Usage is read back from this provider, so it must describe this call,
    // not the SDK prediction before it.
    this.lastUsage = null
    yield* provider.stream(messages, tools, signal, options)
    this.lastUsage = hasLastUsage(provider) ? provider.lastUsage : null
  }

  private async *streamOnce(
    messages: ConversationMessage[],
    tools: LLMTool[],
    signal: AbortSignal | undefined,
    requireTool: boolean,
  ): AsyncIterable<ProviderStreamChunk> {
    // Own the prediction's abort controller here so the consumer walking away
    // cancels it, not just the producer's own error paths.
    const cancel = new AbortController()
    const queue = new AsyncChunkQueue<ProviderStreamChunk>(() => {
      cancel.abort(new Error('Prediction cancelled: the consumer stopped reading the stream.'))
    })
    void this.produce(messages, tools, signal, queue, cancel, requireTool)
    yield* queue
  }

  /** The SDK prediction config carrying tuned parameters and the output ceiling. */
  private predictionConfig(): RespondOptions {
    // The SDK names its knobs differently from the OpenAI wire (topKSampling vs
    // top_k, repeatPenalty vs repetition_penalty), so remap field by field rather
    // than spreading — a knob added to one side must not silently vanish from
    // the other. `reasoning` has no SDK equivalent and is dropped, matching how
    // the compat path treats routes that cannot express an effort ladder;
    // `presence_penalty` is likewise absent from LLMPredictionConfigInput.
    // The production factory keeps either unsupported setting on LM Studio's
    // OpenAI-compatible transport, so this mapper only receives SDK fields.
    const fields = openAiParameterFields(this.params)
    const ceiling = resolvedOutputCeiling(this.modelName, this.params)
    return {
      ...(fields.temperature !== undefined ? { temperature: fields.temperature } : {}),
      ...(fields.top_p !== undefined ? { topPSampling: fields.top_p } : {}),
      ...(fields.top_k !== undefined ? { topKSampling: fields.top_k } : {}),
      ...(fields.min_p !== undefined ? { minPSampling: fields.min_p } : {}),
      ...(fields.repetition_penalty !== undefined
        ? { repeatPenalty: fields.repetition_penalty }
        : {}),
      ...(ceiling === undefined ? {} : { maxTokens: ceiling }),
    }
  }

  private async produce(
    messages: ConversationMessage[],
    tools: LLMTool[],
    signal: AbortSignal | undefined,
    queue: AsyncChunkQueue<ProviderStreamChunk>,
    cancel: AbortController,
    requireTool: boolean,
  ): Promise<void> {
    // Failing the queue ends the stream for our consumer, but the server keeps
    // predicting until it is told to stop. `cancel` lets those exits (and the
    // consumer stopping early, see `AsyncChunkQueue.return`) stop the
    // prediction instead of leaving a local model generating tokens nobody will
    // read.
    let predictedTokens = 0
    try {
      const model = await this.client.model(this.modelName)
      // The loaded SDK model is authoritative: a text-only model must not
      // receive files, including screenshots carried by a tool result. Keep
      // the omission explicit so it cannot claim to have inspected the image.
      const chat = await toLmStudioChat(
        model.vision ? messages : withoutProviderState(dropImageContent(messages)),
        this.client,
      )
      const rawTools = toLmStudioTools(tools)
      const prediction = model.respond(chat, {
        ...this.predictionConfig(),
        rawTools: rawTools.length ? { type: 'toolArray', tools: rawTools } : { type: 'none' },
        ...(requireTool ? { toolChoice: { type: 'generic', mode: 'required' } } : {}),
        signal: signal ? AbortSignal.any([signal, cancel.signal]) : cancel.signal,
        onPromptProcessingProgress: (progress) => {
          queue.push({ type: 'prompt_progress', fraction: clampProgress(progress) })
        },
        onPredictionFragment: (fragment) => {
          predictedTokens += fragment.tokensCount
          const chunk = chunkFromPredictionFragment(fragment)
          if (chunk) queue.push(chunk)
        },
        onToolCallRequestEnd: (_callId, { toolCallRequest }) => {
          queue.push(toolCallChunk(toolCallRequest))
        },
        onToolCallRequestFailure: (_callId, error) => {
          // The model emitted a tool call we cannot parse (typically one cut off
          // at the output ceiling). End the stream with a typed outcome rather
          // than throwing so the agent loop can ask for a smaller call: replaying
          // the identical request would reproduce the same broken call, but the
          // run should not die over it. Nothing later in this prediction can be
          // used, so stop it rather than paying for the rest.
          const ceiling = resolvedOutputCeiling(this.modelName, this.params)
          // Cancellation discards final SDK stats. Keep the streamed output
          // count and leave prompt usage unmeasured, rather than attributing
          // this request to a prior prediction through the usage fallback.
          this.lastUsage = { inputTokens: 0, outputTokens: predictedTokens }
          queue.push({
            type: 'usage',
            model: this.modelName,
            inputTokens: 0,
            outputTokens: predictedTokens,
          })
          queue.push({
            type: 'done',
            stopReason: TOOL_CALL_MALFORMED_STOP_REASON,
            malformedToolCall: {
              message: error.message,
              // Aborting discards the prediction's own stats, so the ceiling is
              // judged from the tokens streamed so far (approximate).
              hitOutputCeiling: ceiling !== undefined && predictedTokens >= ceiling * 0.95,
              ...(predictedTokens > 0 ? { outputTokens: predictedTokens } : {}),
            },
          })
          queue.end()
          cancel.abort(error)
        },
      })
      const result = await prediction.result()
      const inputTokens = result.stats.promptTokensCount ?? 0
      const outputTokens = result.stats.predictedTokensCount ?? 0
      this.lastUsage = { inputTokens, outputTokens }
      if (inputTokens || outputTokens) {
        queue.push({ type: 'usage', model: this.modelName, inputTokens, outputTokens })
      }
      queue.push({ type: 'done', stopReason: mapStopReason(result.stats.stopReason) })
      queue.end()
    } catch (error) {
      queue.fail(error)
    }
  }
}

function clampProgress(progress: number): number {
  if (!Number.isFinite(progress)) return 0
  return clamp(progress, 0, 1)
}

function chunkFromPredictionFragment(
  fragment: LLMPredictionFragment,
): Extract<ProviderStreamChunk, { type: 'text' | 'reasoning' }> | null {
  if (!fragment.content) return null
  if (fragment.reasoningType === 'reasoning') {
    return { type: 'reasoning', text: fragment.content }
  }
  if (
    fragment.reasoningType === 'reasoningStartTag' ||
    fragment.reasoningType === 'reasoningEndTag'
  ) {
    return null
  }
  return { type: 'text', text: fragment.content }
}

function toolCallChunk(
  request: FunctionToolCallRequest,
): Extract<ProviderStreamChunk, { type: 'tool_call' }> {
  return {
    type: 'tool_call',
    toolCall: {
      // Not the SDK's `callId`: that counts from 0 in every prediction, so it
      // would repeat across turns of one thread.
      id: toolCallIdOrSynthesized(request.id),
      name: request.name,
      args: request.arguments ?? {},
    },
  }
}

function mapStopReason(reason: PredictionResult['stats']['stopReason']): string {
  if (reason === 'toolCalls') return 'tool_calls'
  if (reason === 'maxPredictedTokensReached' || reason === 'contextLengthReached') {
    return 'max_tokens'
  }
  if (reason === 'eosFound' || reason === 'stopStringFound') return 'stop'
  return reason
}

function toLmStudioTools(tools: LLMTool[]): LMStudioTool[] {
  return tools.map((tool) => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: lmStudioToolParameters(tool.parameters),
    },
  }))
}

function lmStudioToolParameters(
  parameters: Record<string, unknown>,
): NonNullable<LMStudioTool['function']['parameters']> {
  parameters = normalizeOpenAIToolSchema(parameters)
  const properties = isRecord(parameters['properties']) ? parameters['properties'] : {}
  const required = Array.isArray(parameters['required'])
    ? parameters['required'].filter((value) => typeof value === 'string')
    : undefined
  const defs = isRecord(parameters['$defs']) ? parameters['$defs'] : undefined
  const additionalProperties =
    typeof parameters['additionalProperties'] === 'boolean'
      ? parameters['additionalProperties']
      : undefined
  return {
    ...parameters,
    type: 'object',
    properties,
    ...(required ? { required } : {}),
    ...(defs ? { $defs: defs } : {}),
    ...(additionalProperties !== undefined ? { additionalProperties } : {}),
  }
}

async function toLmStudioChat(
  messages: ConversationMessage[],
  client: ClientAdapter,
): Promise<Chat> {
  const chat = Chat.empty()
  for (const message of messages) {
    if (message.role === 'system') {
      chat.append('system', message.content)
      continue
    }
    // LM Studio's Chat has no `developer` role, and a local chat template would
    // not accept OpenAI's anyway — which is why `operatorInstructionPlacement`
    // routes every non-cloud namespace down the `leading-system` path and this
    // branch should never be reached in practice. It is still the strongest
    // operator channel the transport has, so carry it as `system` rather than
    // dropping the instruction if that routing ever changes.
    if (message.role === 'developer') {
      chat.append('system', message.content)
      continue
    }
    if (message.role === 'user') {
      await appendUserContent(chat, message.content, client)
      continue
    }
    if (message.role === 'assistant') {
      if (typeof message.content === 'string') {
        chat.append('assistant', message.content)
        continue
      }
      chat.append({
        role: 'assistant',
        content: message.content.map((call) => ({
          type: 'toolCallRequest',
          toolCallRequest: {
            type: 'function',
            id: call.id,
            name: call.name,
            arguments: isRecord(call.args) ? call.args : {},
          },
        })),
      })
      continue
    }
    chat.append({
      role: 'tool',
      content: message.toolResults.map((result) => ({
        type: 'toolCallResult',
        toolCallId: result.toolCallId,
        content: result.result,
      })),
    })
    const images = toolResultImageFollowUp(message.toolResults)
    if (images) await appendUserContent(chat, images, client)
  }
  return chat
}

async function appendUserContent(
  chat: Chat,
  content: UserContent,
  client: ClientAdapter,
): Promise<void> {
  if (typeof content === 'string') {
    chat.append('user', content)
    return
  }
  const text = content
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('\n')
  const images = await Promise.all(
    content
      .filter((part) => part.type === 'image')
      .map((part, index) => prepareImage(client, part.dataUrl, index)),
  )
  chat.append('user', text, images.length ? { images } : undefined)
}

async function prepareImage(
  client: ClientAdapter,
  dataUrl: string,
  index: number,
): Promise<FileHandle> {
  const match = /^data:(image\/[^;,]+);base64,([^]*)$/i.exec(dataUrl)
  if (!match?.[1] || !match[2]) throw new Error('LM Studio image input must be a base64 data URL')
  const subtype = match[1].slice('image/'.length).replace(/[^a-z0-9]/gi, '') || 'png'
  const extension = subtype.toLowerCase() === 'jpeg' ? 'jpg' : subtype.toLowerCase()
  return client.prepareImageBase64(`copse-image-${index.toString()}.${extension}`, match[2])
}

/** Convert the configured OpenAI-compatible URL to the SDK's WebSocket origin. */
export function lmStudioWebSocketUrl(openAiBaseUrl: string): string {
  const url = new URL(openAiBaseUrl)
  if (url.protocol === 'http:') url.protocol = 'ws:'
  else if (url.protocol === 'https:') url.protocol = 'wss:'
  else if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
    throw new Error(`Unsupported LM Studio URL protocol: ${url.protocol}`)
  }
  url.pathname = '/'
  url.search = ''
  url.hash = ''
  return url.toString().replace(/\/$/, '')
}
