import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { $, $$, browser, expect } from '@wdio/globals'
import { z } from 'zod'
import { INTERRUPTED_TURN_CONTINUATION } from '@shared/turn-recovery.ts'
import { setComposerValue, submitComposer } from './helpers/composer.ts'
import { expectAssistantReply, installMockScenario } from './helpers/mock-scenario.ts'
import {
  approveWorker,
  docker,
  dockerWorks,
  killApp,
  relaunch,
  removeMachine,
  startMachine,
} from './helpers/copse-machine.ts'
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

  after(() => {
    removeMachine(machineId)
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
      // The project's turns run on the machine: SSH turns on hosts, a switch
      // of its own, saved off at the first launch above.
      sshTurnsRunOnHost: true,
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
