import { createHash } from 'node:crypto'
import Anthropic from '@anthropic-ai/sdk'
import type { AnthropicParameterFields } from './model-parameters.ts'

// https://platform.claude.com/docs/en/build-with-claude/effort-per-message
// Exact API ids with a named effort ladder in Copse. Fable 5 is not 5.1.
const supported = new Set([
  'claude-fable-5-1',
  'claude-fable-5-2',
  'claude-mythos-5-1',
  'claude-mythos-5-2',
  'claude-opus-5',
  'claude-opus-5-5',
  'claude-sonnet-5-5',
])
const beta = 'mid-conversation-output-config-2026-07-01'
type Effort = NonNullable<AnthropicParameterFields['output_config']>['effort']
interface History {
  length: number
  digest: string
  initial: Effort | undefined
  breakpoint?: number
  changes: { index: number; effort: Effort }[]
}

// Provider instances are rebuilt per turn. Keep no prompts or credentials.
// Restart, eviction or a rewritten history starts a fresh top-level baseline.
const histories = new Map<string, History | 'unavailable'>()
function remember(key: string, history: History | 'unavailable'): void {
  histories.delete(key)
  histories.set(key, history)
  if (histories.size > 128) {
    const oldest = histories.keys().next().value
    if (oldest !== undefined) histories.delete(oldest)
  }
}

function digest(messages: Anthropic.MessageParam[]): string {
  return createHash('sha256').update(JSON.stringify(messages)).digest('hex')
}

interface PreparedEffort {
  breakpoint: number | undefined
  commit(): void
  apply(): { headers: { 'anthropic-beta': string }; maxRetries: 0 } | undefined
  observe<T>(stream: AsyncIterable<T>): AsyncIterable<T>
}

export function prepareEffort(
  model: string,
  thread: string | undefined,
  explicit: boolean,
  fields: AnthropicParameterFields,
  messages: Anthropic.MessageParam[],
): PreparedEffort | undefined {
  if (!thread || !supported.has(model) || !messages.length) return
  const key = JSON.stringify([thread, model])
  const prior = histories.get(key)
  if (prior === 'unavailable') return
  const requested = fields.output_config?.effort
  const currentDigest = digest(messages)
  const previous =
    prior &&
    prior.length <= messages.length &&
    (prior.length === messages.length ? currentDigest : digest(messages.slice(0, prior.length))) ===
      prior.digest
      ? prior
      : undefined
  const active = previous?.changes.at(-1)?.effort ?? previous?.initial
  const last = messages.at(-1)
  const newInput =
    last?.role === 'user' &&
    (typeof last.content === 'string'
      ? last.content.length > 0
      : last.content.some((block) => block.type !== 'tool_result'))
  const history: History = {
    length: messages.length,
    digest: currentDigest,
    initial: requested,
    changes: [],
  }
  // Replay existing controls even on tool-only continuations. A different
  // level requires fresh user input, never a tool result or regenerated answer.
  if (
    previous &&
    explicit &&
    requested &&
    (active === requested || !newInput || messages.length > previous.length)
  ) {
    history.initial = previous.initial
    history.changes = [...previous.changes]
    if (previous.breakpoint) history.breakpoint = previous.breakpoint
    if (newInput && requested !== active) {
      history.breakpoint = previous.length
      history.changes.push({ index: messages.length - 1, effort: requested })
    }
    if (history.initial) fields.output_config = { effort: history.initial }
    else {
      delete fields.output_config
      delete fields.thinking
    }
  }
  return {
    breakpoint: history.breakpoint,
    commit(): void {
      if (fields.thinking?.type === 'disabled') histories.delete(key)
      else remember(key, history)
    },
    // Insert only after cache placement. No text or extra message properties
    // from history are copied into a control message.
    apply(): ReturnType<PreparedEffort['apply']> {
      for (const { index, effort } of [...history.changes].reverse()) {
        const control = { role: 'system' as const, content: [], output_config: { effort } }
        messages.splice(index, 0, control)
      }
      return history.changes.length
        ? { headers: { 'anthropic-beta': beta }, maxRetries: 0 }
        : undefined
    },
    async *observe<T>(stream: AsyncIterable<T>): AsyncGenerator<T> {
      try {
        yield* stream
      } catch (error) {
        // Fail this turn visibly. Only a subsequent caller-initiated request
        // falls back, even when a rejection follows tool execution.
        if (
          history.changes.length &&
          error instanceof Anthropic.APIError &&
          error.status === 400 &&
          /mid-conversation-output-config|per-turn effort|messages\.\d+\.output_config|anthropic-beta/i.test(
            error.message,
          )
        ) {
          remember(key, 'unavailable')
          // Do not let an upstream retry hint replay a rejected beta request.
          throw new Error(error.message, { cause: error })
        }
        throw error
      }
    },
  }
}
