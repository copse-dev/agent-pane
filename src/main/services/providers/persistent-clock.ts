import OpenAI from 'openai'
import { ResponsesProvider } from '@copse/llm/responses-provider.ts'
import {
  ASTRA_MODEL,
  isRunning,
  receiptSchema,
  type PersistentAction,
  type PersistentReceipt,
} from '@copse/llm/persistent-reasoning.ts'
import { lazyPersistentStore } from '../storage/persistent-store.ts'
import { isServiceTier } from '@copse/llm/service-tier.ts'
import { isModelMakerAllowed } from './model-maker-policy.ts'
import { getApiKey, getSetting } from '../storage/settings.ts'
import { isOpenAiModelAvailable } from './openai-model-availability.ts'

class ClockAccessError extends Error {}

export function createClockController(
  store: { get(key: string): unknown; set(key: string, value: unknown): void },
  connect: (starting: boolean) => Promise<ResponsesProvider>,
): (action: PersistentAction, id: string | null) => Promise<PersistentReceipt | null> {
  let pending: Promise<PersistentReceipt | null> | undefined
  let operation: PersistentAction | undefined
  function read(): PersistentReceipt | null {
    return receiptSchema.nullish().parse(store.get('latest')) ?? null
  }

  async function run(
    action: PersistentAction,
    id: string | null,
  ): Promise<PersistentReceipt | null> {
    const current = read()
    if (action === 'read') return current
    if ((current?.id ?? null) !== id) return current
    if (pending) {
      // Stop follows an outstanding retrieval only if it still needs cancelling.
      if (action !== 'stop' || operation !== 'poll') return pending
      await pending.catch(() => null)
      return run(action, id)
    }
    const starting = action === 'start'
    if (starting ? current && isRunning(current) : !current || !isRunning(current)) return current
    operation = action
    pending = connect(starting)
      .then(async (provider) => {
        const result = await provider.persistentClock(action, starting ? null : current)
        store.set('latest', result)
        return result
      })
      .catch((error: unknown) => {
        // Never forward SDK request details or key fragments to the renderer.
        if (error instanceof OpenAI.APIError && error.status) {
          throw new Error(
            'OpenAI returned HTTP ' +
              String(error.status) +
              (error.code === 'reasoning_deadline_exceeded'
                ? ' (reasoning deadline exceeded)'
                : ''),
          )
        }
        if (error instanceof ClockAccessError) throw error
        throw new Error('Unable to confirm the OpenAI response.')
      })
      .finally(() => {
        pending = undefined
        operation = undefined
      })
    return pending
  }
  return run
}

export const persistentClock = createClockController(
  lazyPersistentStore({ name: 'persistent-clock' }),
  async (starting) => {
    const apiKey = getApiKey('openai')?.trim()
    if (!apiKey) throw new ClockAccessError('Save an OpenAI API key first.')
    // Keep Stop and recovery available if launch settings change mid-run.
    if (starting && !isModelMakerAllowed(ASTRA_MODEL)) {
      throw new ClockAccessError('OpenAI models are blocked in Settings.')
    }
    if (starting && getSetting<boolean>('openAiForceChatCompletions', false)) {
      throw new ClockAccessError('Persistent reasoning requires the Responses API.')
    }
    if (starting && !(await isOpenAiModelAvailable(apiKey, ASTRA_MODEL))) {
      throw new ClockAccessError('Could not confirm GPT-6.3 Astra access for this key.')
    }
    const tier = getSetting<string>('openAiServiceTier', '').trim()
    return new ResponsesProvider(ASTRA_MODEL, {
      directClock: true,
      ...(isServiceTier(tier) ? { serviceTier: tier } : {}),
      apiKey,
      baseURL: 'https://api.openai.com/v1',
    })
  },
)
