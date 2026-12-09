import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { $, browser } from '@wdio/globals'
import { z } from 'zod'
import { safeJsonParse } from '@shared/safe-json.ts'
import { sshControlDir } from '../../../src/main/services/ssh-workspace/ssh-paths.ts'
import { copseUserDataDir } from '../../../src/main/services/storage/copse-paths.ts'
import { turnHostPids } from './turn-host-processes.ts'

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
      // As JSON: WebDriver reads a returned object with an `error` key as its own error.
      const json = await browser.execute(() =>
        window.__machineStart === undefined ? 'null' : JSON.stringify(window.__machineStart),
      )
      const parsed = resultSchema.safeParse(safeJsonParse(json))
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
  for (const network of [`copse-m-${machineId}`, `copse-m-${machineId}-out`])
    try {
      docker('network', 'rm', network)
    } catch {
      // already gone
    }
}

/** A process and every process under it, read from `ps`. */
function processTree(root: number): number[] {
  const rows = execFileSync('ps', ['-eo', 'pid=,ppid='], { encoding: 'utf8' })
    .trim()
    .split('\n')
    .map((line) => line.trim().split(/\s+/).map(Number))
  const tree = [root]
  for (let i = 0; i < tree.length; i++)
    for (const [pid, ppid] of rows) if (ppid === tree[i] && pid !== undefined) tree.push(pid)
  return tree
}

/** Every process of the app killed at once, as a crash or a dead battery would. */
export async function killApp(): Promise<void> {
  const mainPid = await browser.execute(
    async () =>
      (await window.api.processManager.snapshot()).processes.find((row) => row.type === 'App')
        ?.pid ?? null,
  )
  assert.ok(mainPid !== null && mainPid > 1)
  // The laptop's own turn host goes too: only the machine keeps the turn.
  const hosts = turnHostPids(copseUserDataDir())
  // And its SSH connection masters, which detach from it to persist.
  const masters = execFileSync('ps', ['-eo', 'pid=,ppid=,comm=,args='], { encoding: 'utf8' })
    .trim()
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
    .filter(
      ([, ppid, comm, ...args]) =>
        ppid === '1' && comm === 'ssh' && args.join(' ').includes(sshControlDir()),
    )
    .map(([pid]) => Number(pid))
  hosts.push(...masters)
  const doomed = [...processTree(mainPid), ...hosts]
  for (const pid of doomed)
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // already gone
    }
  // A killed process can linger a moment; the next launch must not meet it.
  await browser.waitUntil(() => Promise.resolve(doomed.every((pid) => !running(pid))), {
    timeout: 15_000,
    timeoutMsg: 'the app did not die',
  })
}

/**
 * Launch the app again and wait for its own turn host, which a scenario is
 * set in too: a set that waits on a host still starting can outlast the
 * driver's script timeout, and the driver's retry would set it twice.
 */
export async function relaunch(): Promise<void> {
  const hostsBefore = turnHostPids(copseUserDataDir()).length
  await browser.reloadSession()
  await $('.prompt-input').waitForExist({ timeout: 60_000 })
  await browser.waitUntil(
    () => Promise.resolve(turnHostPids(copseUserDataDir()).length > hostsBefore),
    { timeout: 60_000, timeoutMsg: "the app's turn host never started" },
  )
}

/** Whether `pid` is a process that has not exited (a zombie has). */
function running(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${String(pid)}/stat`, 'utf8')
    return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) !== 'Z'
  } catch {
    return false
  }
}
