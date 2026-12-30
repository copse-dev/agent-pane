import { z } from 'zod'
import { serviceTierBody, type ServiceTier } from './service-tier.ts'
import type OpenAI from 'openai'

export const ASTRA_MODEL = 'gpt-6.3-astra'
export const CLOCK_PROMPT = 'Check the hosted clock once and report the current UTC time.'

const responseId = z.string().regex(/^resp_[a-zA-Z0-9_-]+$/)
const status = z.enum(['queued', 'in_progress', 'completed', 'cancelled', 'failed', 'incomplete'])
const usage = z.object({
  input_tokens: z.number().int().nonnegative(),
  output_tokens: z.number().int().nonnegative(),
  total_tokens: z.number().int().nonnegative(),
})

export const receiptSchema = z.object({
  id: responseId,
  status,
  deadline: z.iso.datetime({ offset: true }).nullable(),
  usage: usage.nullable(),
  detail: z.string(),
  answer: z.string(),
})
export type PersistentReceipt = z.infer<typeof receiptSchema>
export type PersistentAction = 'read' | 'start' | 'poll' | 'stop'

export function isRunning(receipt: PersistentReceipt): boolean {
  return receipt.status === 'queued' || receipt.status === 'in_progress'
}

// The installed SDK's output union predates the beta timing items.
const responseSchema = z.object({
  id: responseId,
  status,
  usage: usage.nullish(),
  error: z.object({ code: z.string(), message: z.string() }).nullish(),
  incomplete_details: z.object({ reason: z.string().nullish() }).nullish(),
  output: z
    .array(
      z.object({
        type: z.string(),
        deadline: z.iso.datetime({ offset: true }).optional(),
        content: z.unknown().optional(),
      }),
    )
    .default([]),
})
const message = z.array(
  z.object({ type: z.string(), text: z.string().optional(), refusal: z.string().optional() }),
)

export async function requestPersistentClock(
  client: OpenAI,
  action: Exclude<PersistentAction, 'read'>,
  previous: PersistentReceipt | null,
  tier: ServiceTier | undefined,
): Promise<PersistentReceipt> {
  const options = { timeout: 30_000, maxRetries: 0, fetchOptions: { redirect: 'error' } } as const
  let raw: unknown
  if (action === 'start') {
    if (previous) throw new Error('A persistent response already exists.')
    raw = await client.post('/responses', {
      ...options,
      body: {
        model: ASTRA_MODEL,
        ...serviceTierBody(tier),
        input: CLOCK_PROMPT,
        background: true,
        store: true,
        reasoning: { experimental: { persistent: { deadline: '24h' } } },
        tools: [{ type: 'clock' }],
      },
    })
  } else {
    if (!previous || !isRunning(previous)) throw new Error('No active response.')
    const path = '/responses/' + responseId.parse(previous.id)
    raw =
      action === 'stop'
        ? await client.post(path + '/cancel', options)
        : await client.get(path, options)
  }
  const result = responseSchema.parse(raw)
  if (previous && result.id !== previous.id) throw new Error('Unexpected response ID.')
  let deadline = previous?.deadline ?? null
  const text: string[] = []
  for (const item of result.output) {
    if (item.type === 'reasoning_deadline' && item.deadline) deadline = item.deadline
    if (item.type === 'message') {
      for (const part of message.parse(item.content)) {
        if (part.type === 'output_text' && part.text) text.push(part.text)
        if (part.type === 'refusal' && part.refusal) text.push(part.refusal)
      }
    }
    // No local dispatch or continuation for unexpected tool calls.
  }
  return {
    id: result.id,
    status: result.status,
    deadline,
    usage: result.usage ?? previous?.usage ?? null,
    detail: result.error?.message ?? result.incomplete_details?.reason ?? '',
    answer: text.length ? text.join('\n') : (previous?.answer ?? ''),
  }
}
