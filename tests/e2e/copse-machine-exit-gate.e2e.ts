import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { $, $$, browser, expect } from '@wdio/globals'
import { z } from 'zod'
import { INTERRUPTED_TURN_CONTINUATION } from '@shared/turn-recovery.ts'
import { setComposerValue, submitComposer } from './helpers/composer.ts'
import { expectAssistantReply, installMockScenario } from './helpers/mock-scenario.ts'
import { turnHostPids } from './helpers/turn-host-processes.ts'
import { sshControlDir } from '../../src/main/services/ssh-workspace/ssh-paths.ts'
import { copseUserDataDir } from '../../src/main/services/storage/copse-paths.ts'
import {
  readSeededSettings,
  resetUserData,
  seedEmptyProject,
  writeSettings,
} from './helpers/seed-config.ts'

/**
 * The R8 exit gate (docs/plans/harness-worker-roadmap.md): a turn on a Copse
 * machine on this computer's Docker finishes once, whole, through the app
 * being killed twice and the machine's worker restarting in between.
 *
 * 1. The turn on the machine asks before it runs its command and waits
 *    there; the app is killed (with its own turn host and SSH masters), and
 *    the worker container restarted, which cuts the turn off on the machine
 *    as well.
 * 2. The relaunched app finds the machine let go of the turn unfinished and
 *    continues it there, on the machine, as a crash here would be. Its
 *    command, which waits for a file, starts; the app is killed again while
 *    it runs.
 * 3. Relaunched once more, the app follows the turn still running on the
 *    machine; the file is written, the command finishes there, and the
 *    turn's last answer comes from the app.
 *
 * Then: one prompt, one continuation, one run of the command, one answer.
 *
 * Model calls are relayed to the app (no key goes to the machine here), so
 * the mock scenario goes with each app and is installed again.
 */

const PROJECT_ID = 'e2e-copse-machine-exit-gate'
const REMOTE_ROOT = '/home/copse/project'
const PROMPT = 'Run the slow check on the machine.'
const REPLY = 'The slow check printed machine-check-ok.'
const COMMAND = [
  'echo started >> tool.log',
  'while [ ! -e release-tool ]; do sleep 0.2; done',
  'echo ran >> tool.log',
  'echo machine-check-ok',
].join('; ')

function dockerWorks(): boolean {
  if (process.platform !== 'linux') return false
  try {
    execFileSync('docker', ['version', '--format', '{{.Server.Version}}'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

function docker(...args: string[]): string {
  return execFileSync('docker', args, { encoding: 'utf8' }).trim()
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
async function killApp(): Promise<void> {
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
async function relaunch(): Promise<void> {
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

const resultSchema = z.object({ ok: z.boolean(), error: z.string().optional() })

/** Start a Copse machine from the app, as Settings does. */
async function startMachine(): Promise<void> {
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
async function approveWorker(): Promise<void> {
  const dialog = $('#approval-dialog')
  await browser.waitUntil(
    async () =>
      (await dialog.isDisplayed()) &&
      /^Run Copse's worker on /.test(await dialog.$('.approval-heading').getText()),
    { timeout: 120_000, timeoutMsg: 'the app never asked to run its worker on the machine' },
  )
  await dialog.$('.approval-approve').click()
}

/** Wait for the turn's question before it runs the command. */
async function waitForCommandQuestion(): Promise<void> {
  const dialog = $('#approval-dialog')
  await browser.waitUntil(
    async () =>
      (await dialog.isDisplayed()) &&
      /^Run (shell command|without sandbox)\?$/.test(await dialog.$('.approval-heading').getText()),
    { timeout: 120_000, timeoutMsg: 'the turn never asked to run its command' },
  )
}

/** Approve the command, when the turn asks before running it. */
async function approveCommandIfAsked(worker: string): Promise<void> {
  const dialog = $('#approval-dialog')
  await browser.waitUntil(
    async () => {
      if (
        (await dialog.isDisplayed()) &&
        /^Run (shell command|without sandbox)\?$/.test(
          await dialog.$('.approval-heading').getText(),
        )
      ) {
        await dialog.$('.approval-approve').click()
      }
      return toolLog(worker).includes('started')
    },
    { timeout: 120_000, interval: 250, timeoutMsg: 'the command never started on the machine' },
  )
}

function toolLog(worker: string): string {
  try {
    return docker('exec', worker, 'sh', '-c', `cat ${REMOTE_ROOT}/tool.log 2>/dev/null || true`)
  } catch {
    return ''
  }
}

async function openThread(threadId: string, hostId: string): Promise<void> {
  await $('.prompt-input').waitForExist({ timeout: 60_000 })
  const row = $(`.chat-row[data-thread-id="${threadId}"]`)
  await row.waitForExist({ timeout: 60_000 })
  await row.click()
  await browser.waitUntil(
    async () =>
      (await browser.execute(() => window.api.sshWorkspace.getStates())).some(
        (state) => state.hostId === hostId && state.status === 'connected',
      ),
    { timeout: 60_000, timeoutMsg: 'the machine never connected' },
  )
}

describe('a turn on a Copse machine through kills and a worker restart', function () {
  this.timeout(30 * 60_000)
  let machineId = ''

  before(function () {
    if (!dockerWorks()) this.skip()
  })

  after(async () => {
    if (machineId !== '') {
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
    resetUserData()
  })

  it('finishes once, whole', async () => {
    // A machine, started from the app with Copse machines turned on.
    resetUserData()
    seedEmptyProject(mkdtempSync(join(tmpdir(), 'copse-e2e-machine-local-')), PROJECT_ID)
    writeSettings({ ...readSeededSettings(), copseMachinesEnabled: true })
    await browser.reloadSession()
    await $('.prompt-input').waitForExist({ timeout: 60_000 })
    await startMachine()
    const hosts = z
      .array(z.object({ id: z.string(), copseMachineId: z.string().optional() }).loose())
      .parse(readSeededSettings()['sshWorkspaceHosts'])
    const host = hosts.find((entry) => entry.copseMachineId !== undefined)
    assert.ok(host?.copseMachineId)
    machineId = host.copseMachineId
    const worker = `copse-m-${machineId}-worker`
    docker('exec', '--user', 'copse', worker, 'mkdir', '-p', REMOTE_ROOT)

    // The project on the machine, its turns run there.
    seedEmptyProject(REMOTE_ROOT, PROJECT_ID, { sshHost: host.id })
    writeSettings({
      ...readSeededSettings(),
      sshWorkspaceEnabled: true,
      sshWorkspaceHosts: hosts,
      copseMachinesEnabled: true,
      model: 'claude-sonnet-4-6',
      subagentsEnabled: false,
      turnsRunInHost: true,
    })
    await browser.reloadSession()
    await $('.chat-row.selected').waitForExist({ timeout: 60_000 })
    const threadId = await $('.chat-row.selected').getAttribute('data-thread-id')
    assert.ok(threadId)
    await openThread(threadId, host.id)
    await browser.execute(async (hostId: string) => {
      const bridge = window.__copseE2e
      if (!bridge) throw new Error('__copseE2e.startSshWorker unavailable')
      void bridge.startSshWorker(hostId)
    }, host.id)
    await approveWorker()

    // 1. The machine's turn asks before it runs the command and waits there;
    // the app dies, then the worker restarts and loses the turn.
    const first = await installMockScenario({
      title: 'A slow check on a Copse machine',
      turns: [
        {
          user: PROMPT,
          responses: [
            { toolCalls: [{ name: 'run_shell', args: { command: COMMAND } }] },
            { text: REPLY },
          ],
        },
      ],
    })
    await setComposerValue(PROMPT)
    await submitComposer()
    await waitForCommandQuestion()
    first.lostWithApp()
    await killApp()
    docker('restart', '--time', '1', worker)

    // 2. Relaunched: the machine let go of the turn unfinished, so it is
    // continued there. Its model call is released and its command starts.
    await relaunch()
    const second = await installMockScenario({
      title: 'The slow check, continued',
      turns: [
        {
          user: INTERRUPTED_TURN_CONTINUATION,
          responses: [
            { toolCalls: [{ name: 'run_shell', args: { command: COMMAND } }] },
            { text: REPLY },
          ],
        },
      ],
    })
    await openThread(threadId, host.id)
    await approveWorker()
    await approveCommandIfAsked(worker)
    second.lostWithApp()
    await killApp()

    // 3. Relaunched once more: the command finishes on the machine, and the
    // answer comes from this app.
    await relaunch()
    const rest = await installMockScenario({
      title: 'The rest of the slow check',
      turns: [
        {
          user: INTERRUPTED_TURN_CONTINUATION,
          responses: [{ text: REPLY }],
        },
      ],
    })
    await openThread(threadId, host.id)
    await approveWorker()
    docker('exec', '--user', 'copse', worker, 'touch', `${REMOTE_ROOT}/release-tool`)
    await rest.waitForComplete(180_000)
    await expectAssistantReply(REPLY)
    await $('.stop-btn').waitForDisplayed({ reverse: true, timeout: 60_000 })

    // Once, and whole.
    expect(toolLog(worker).split('\n')).toEqual(['started', 'ran'])
    const users = await $$('.messages-list .msg-user .message-text').map((node) => node.getText())
    expect(users.filter((text) => text.trim() === PROMPT)).toHaveLength(1)
    await expect($('[data-turn-recovery-card]')).not.toExist()
    const replies = await $$('.msg-assistant .message-text').map((node) => node.getText())
    expect(replies.filter((text) => text.includes(REPLY))).toHaveLength(1)
    expect(await $('.messages-list').getText()).toContain('machine-check-ok')
  })
})
