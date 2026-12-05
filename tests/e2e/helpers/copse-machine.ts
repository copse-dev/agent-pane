import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { $, browser } from '@wdio/globals'
import { z } from 'zod'

/**
 * Copse machines on this computer's Docker, for the exit gates that need one
 * (`docs/plans/harness-worker-roadmap.md`, R8 and R10). They run in the
 * copse-machines workflow, not the main e2e shards.
 */

export function dockerWorks(): boolean {
  if (process.platform !== 'linux') return false
  try {
    execFileSync('docker', ['version', '--format', '{{.Server.Version}}'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

export function docker(...args: string[]): string {
  return execFileSync('docker', args, { encoding: 'utf8' }).trim()
}

const resultSchema = z.object({ ok: z.boolean(), error: z.string().optional() })

/** Start a Copse machine from the app, as Settings does. */
export async function startMachine(): Promise<void> {
  await browser.execute(() => {
    window.__machineStart = undefined
    void window.api.copseMachines.start().then(
      (value) => {
        window.__machineStart = value
      },
      (error: unknown) => {
        window.__machineStart = { ok: false, error: String(error) }
      },
    )
  })
  await browser.waitUntil(
    async () => {
      const parsed = resultSchema.safeParse(await browser.execute(() => window.__machineStart))
      if (!parsed.success) return false
      assert.equal(parsed.data.ok, true, parsed.data.error ?? '')
      return true
    },
    { timeout: 20 * 60_000, interval: 1_000, timeoutMsg: 'the machine never started' },
  )
}

/** Approve the app's own question to run its worker on the machine, asked once per app run. */
export async function approveWorker(): Promise<void> {
  const dialog = $('#approval-dialog')
  try {
    await browser.waitUntil(
      async () =>
        (await dialog.isDisplayed()) &&
        /^Run Copse's worker on /.test(await dialog.$('.approval-heading').getText()),
      { timeout: 120_000 },
    )
  } catch {
    // Say what the app said instead, from its toasts.
    const toasts = await browser.execute(() =>
      Array.from(document.querySelectorAll('.toast'), (node) => node.textContent.trim()),
    )
    throw new Error(
      `the app never asked to run its worker on the machine; toasts: ${JSON.stringify(toasts)}`,
    )
  }
  await dialog.$('.approval-approve').click()
}

/** Remove a machine's containers and network, whatever state the test left them in. */
export function removeMachine(machineId: string): void {
  if (machineId === '') return
  for (const name of [`copse-m-${machineId}-gateway`, `copse-m-${machineId}-worker`])
    try {
      docker('rm', '--force', name)
    } catch {
      // already gone
    }
  try {
    docker('network', 'rm', `copse-m-${machineId}`)
  } catch {
    // already gone
  }
}
