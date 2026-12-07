import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { browser } from '@wdio/globals'
import { z } from 'zod'
import { safeJsonParse, decodeWithSchema } from '@copse/std/safe-json.ts'
import { writeE2eEnv } from './e2e-env.ts'
import { E2E_SCREENSHOT_DIR } from './screenshot.ts'

const replySchema = z.object({
  id: z.string(),
  ok: z.boolean(),
  error: z.string().optional(),
  value: z.unknown().optional(),
  diagnostics: z.unknown().optional(),
  state: z
    .object({
      title: z.string(),
      dialogVisible: z.boolean(),
      pickerVisible: z.boolean(),
      path: z.string(),
      entries: z.number(),
    })
    .optional(),
})

type Surface = 'prompt' | 'confirmation'
type Action = 'capture' | 'evaluate' | 'probe'

export function currentProtectedOverlayFixture(): string {
  const dir = process.env['COPSE_E2E_PROTECTED_OVERLAY']
  if (!dir) throw new Error('Protected overlay fixture is not configured')
  return dir
}

export function installProtectedOverlayFixture(): string {
  const dir = mkdtempSync(join(tmpdir(), 'copse-protected-overlay-'))
  writeE2eEnv({ COPSE_E2E_PROTECTED_OVERLAY: dir })
  return dir
}

export function removeProtectedOverlayFixture(dir: string): void {
  writeE2eEnv({ COPSE_E2E_PROTECTED_OVERLAY: undefined })
  if (dir) rmSync(dir, { recursive: true, force: true })
}

async function request(
  dir: string,
  action: Action,
  surface: Surface,
  script?: string,
): Promise<z.infer<typeof replySchema>> {
  const id = randomUUID()
  writeFileSync(join(dir, 'request.json'), JSON.stringify({ id, action, surface, script }))
  const read = (): z.infer<typeof replySchema> | null => {
    const path = join(dir, 'response.json')
    return existsSync(path)
      ? safeJsonParse(readFileSync(path, 'utf8'), decodeWithSchema(replySchema))
      : null
  }
  await browser.waitUntil(() => read()?.id === id, { timeout: 10_000, interval: 50 })
  const reply = read()
  assert.ok(reply)
  assert.equal(reply.ok, true, reply.error ?? `Protected ${surface} ${action} failed`)
  return reply
}

export async function protectedOverlayOpen(dir: string, surface: Surface): Promise<boolean> {
  const reply = await request(dir, 'probe', surface)
  return z.boolean().parse(reply.value)
}

export async function waitForProtectedOverlay(
  dir: string,
  surface: Surface,
  open: boolean,
): Promise<void> {
  try {
    await browser.waitUntil(
      () => protectedOverlayOpen(dir, surface).then((value) => value === open),
      {
        timeout: 15_000,
        interval: 100,
        timeoutMsg: `Protected ${surface} ${open ? 'did not open' : 'did not close'}`,
      },
    )
  } catch (error) {
    const probe = await request(dir, 'probe', surface)
    throw new Error(`${String(error)}; web contents: ${JSON.stringify(probe.diagnostics)}`, {
      cause: error,
    })
  }
}

export async function evaluateProtectedOverlay<T extends z.ZodType>(
  dir: string,
  surface: Surface,
  script: string,
  schema: T,
): Promise<z.infer<T>> {
  const reply = await request(dir, 'evaluate', surface, script)
  return schema.parse(reply.value)
}

export async function protectedPromptText(dir: string, selector: string): Promise<string> {
  return evaluateProtectedOverlay(
    dir,
    'prompt',
    `document.querySelector(${JSON.stringify(selector)})?.textContent ?? ''`,
    z.string(),
  )
}

export async function protectedPromptValue(dir: string): Promise<string> {
  return evaluateProtectedOverlay(
    dir,
    'prompt',
    `document.querySelector('#protected-prompt-text')?.value ?? ''`,
    z.string(),
  )
}

export async function setProtectedPromptValue(dir: string, value: string): Promise<void> {
  await evaluateProtectedOverlay(
    dir,
    'prompt',
    `(() => {
      const input = document.querySelector('#protected-prompt-text');
      if (!input) throw new Error('Protected prompt text is missing');
      input.value = ${JSON.stringify(value)};
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`,
    z.literal(true),
  )
}

export async function clickProtectedPrompt(dir: string, action: 'send' | 'cancel'): Promise<void> {
  await evaluateProtectedOverlay(
    dir,
    'prompt',
    `(() => {
      const button = document.querySelector('#protected-prompt-${action}');
      if (!button) throw new Error('Protected prompt action is missing');
      setTimeout(() => button.click(), 0);
      return true;
    })()`,
    z.literal(true),
  )
}

export async function captureProtectedOverlay(
  dir: string,
  surface: Surface,
  filename: string,
): Promise<NonNullable<z.infer<typeof replySchema>['state']>> {
  const reply = await request(dir, 'capture', surface)
  assert.ok(reply.state)
  copyFileSync(join(dir, 'protected-overlay.png'), join(E2E_SCREENSHOT_DIR, filename))
  return reply.state
}
