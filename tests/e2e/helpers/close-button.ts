import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { browser } from '@wdio/globals'
import { z } from 'zod'
import { decodeWithSchema, safeJsonParse } from '../../../packages/std/src/safe-json.ts'

const fixtureAnswer = z.object({
  type: z.literal('request'),
  id: z.string(),
  ok: z.boolean(),
  error: z.string().optional(),
})

/**
 * Press the main window's close button through the e2e shell's fixture
 * (`COPSE_E2E_NATIVE_ALERTS` set to `fixtureDir`), as a user closes Copse. The
 * page's own `window.close()` skips the preventable `close` event the app's
 * quit handling runs on, so its quit counts as one nobody answered.
 */
export async function pressCloseButton(fixtureDir: string): Promise<void> {
  const id = randomUUID()
  writeFileSync(join(fixtureDir, 'request.json'), JSON.stringify({ id, action: 'close' }))
  const answered = (): z.infer<typeof fixtureAnswer> | undefined => {
    const path = join(fixtureDir, 'events.jsonl')
    if (!existsSync(path)) return undefined
    return readFileSync(path, 'utf8')
      .split('\n')
      .flatMap((line) => {
        const event = safeJsonParse(line, decodeWithSchema(fixtureAnswer))
        return event === null ? [] : [event]
      })
      .find((event) => event.id === id)
  }
  await browser.waitUntil(() => answered() !== undefined, {
    timeout: 10_000,
    interval: 50,
    timeoutMsg: 'the shell fixture did not press the close button',
  })
  const answer = answered()
  assert.equal(answer?.ok, true, `close failed: ${answer?.error ?? ''}`)
}
