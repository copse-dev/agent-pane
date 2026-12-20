import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { $, $$, browser, expect } from '@wdio/globals'
import { z } from 'zod'
import { setComposerValue, submitComposer } from './helpers/composer.ts'
import { installFakeSshHost, type FakeSshHost } from './helpers/fake-ssh.ts'
import { expectAssistantReply, installMockScenario } from './helpers/mock-scenario.ts'
import {
  readSeededSettings,
  resetUserData,
  seedEmptyProject,
  seedSshWorkspaceSettings,
  writeSettings,
} from './helpers/seed-config.ts'

const HOST_ID = 'dev'
const PROJECT_ID = 'e2e-ssh-turn-laptop-closed'
const PROMPT = 'Run the check script on the server.'
const COMMAND = 'echo ssh-host-check-ok'
const REPLY = 'The check printed ssh-host-check-ok.'

const startSchema = z.object({
  ok: z.boolean(),
  reason: z.string().optional(),
  hello: z.object({ pid: z.number() }).nullable().optional(),
})

/** Start the worker on the host, approving its install, and return its pid. */
async function startWorker(): Promise<number> {
  await browser.execute((hostId: string) => {
    const bridge = window.__copseE2e
    if (!bridge) throw new Error('__copseE2e.startSshWorker unavailable')
    window.__sshWorkerStart = undefined
    void bridge.startSshWorker(hostId).then(
      (value) => {
        window.__sshWorkerStart = value
      },
      (error: unknown) => {
        window.__sshWorkerStart = { ok: false, reason: String(error) }
      },
    )
  }, HOST_ID)
  const dialog = $('#approval-dialog')
  await dialog.waitForDisplayed({ timeout: 60_000 })
  await dialog.$('.approval-approve').click()
  let pid: number | undefined
  await browser.waitUntil(
    async () => {
      const parsed = startSchema.safeParse(await browser.execute(() => window.__sshWorkerStart))
      if (!parsed.success) return false
      assert.equal(parsed.data.ok, true, parsed.data.reason ?? '')
      pid = parsed.data.hello?.pid
      return true
    },
    { timeout: 150_000, timeoutMsg: 'starting the worker never finished' },
  )
  assert.ok(pid !== undefined, 'the worker said hello')
  return pid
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

async function waitConnected(): Promise<void> {
  await browser.waitUntil(
    async () =>
      (await browser.execute(() => window.api.sshWorkspace.getStates())).some(
        (state) => state.hostId === 'dev' && state.status === 'connected',
      ),
    { timeout: 30_000, timeoutMsg: 'the SSH project never connected' },
  )
}

async function selectedThreadId(): Promise<string> {
  const row = await $('.chat-row.selected').getElement()
  await row.waitForExist({ timeout: 30_000 })
  const threadId = await row.getAttribute('data-thread-id')
  assert.ok(threadId, 'a thread is selected')
  return threadId
}

/**
 * The R3 exit gate (docs/plans/harness-worker-roadmap.md): a turn on an SSH
 * thread keeps going with the laptop closed and is found finished once, with
 * its transcript complete, when the laptop comes back.
 *
 * "Closed" is every process of the app killed outright, and its forwards to
 * the host with it, while the turn waits on the host for an approval; the
 * worker there, started detached, holds the turn. The reopened app finds the
 * note it kept of the turn, follows it on the host once that is connected,
 * answers the question the host asks again, and copies the finished thread
 * back. The fake host is this machine with its own home, so the worker runs
 * from what the app uploaded.
 *
 * Model calls are relayed to the app here (no key is leased in e2e), so the
 * mock scenario lives in the app and goes with it: after the relaunch the
 * test installs the turn's remaining response again.
 */
describe('a turn on an SSH host with the laptop closed', function () {
  this.timeout(300_000)
  let host: FakeSshHost
  let workerPid: number | undefined

  before(async () => {
    resetUserData()
    const remoteHome = mkdtempSync(join(tmpdir(), 'copse-e2e-ssh-closed-home-'))
    host = installFakeSshHost({ remoteHome })
    seedEmptyProject(host.remoteRoot, PROJECT_ID, { sshHost: HOST_ID })
    seedSshWorkspaceSettings({ hosts: true })
    // The host settings replace the file: the turn's own settings go on top.
    writeSettings({
      ...readSeededSettings(),
      model: 'claude-sonnet-4-6',
      subagentsEnabled: false,
      // SSH workers are set up only when turns run in the background process,
      // which is off by default; only then do an SSH project's turns go to
      // its host's worker.
      turnsRunInHost: true,
      sshTurnsRunOnHost: true,
    })
    await browser.reloadSession()
  })

  after(() => {
    if (workerPid !== undefined)
      try {
        process.kill(workerPid)
      } catch {
        // already gone
      }
    host.remove()
    resetUserData()
  })

  it('finishes once, transcript complete, after the app was gone mid-turn', async () => {
    await $('.prompt-input').waitForExist({ timeout: 60_000 })
    await waitConnected()
    workerPid = await startWorker()
    const threadId = await selectedThreadId()

    // The app answers the host's model calls (no key goes to the host here),
    // and its scenario goes with it.
    const first = await installMockScenario({
      title: 'Check on the server, across a closed laptop',
      turns: [
        {
          user: PROMPT,
          responses: [
            { toolCalls: [{ name: 'run_shell', args: { command: COMMAND } }] },
            {
              expectToolResults: [{ name: 'run_shell', includes: 'ssh-host-check-ok' }],
              text: REPLY,
            },
          ],
        },
      ],
    })
    await setComposerValue(PROMPT)
    await submitComposer()

    // The host's turn asks before it runs the command, and waits there.
    const dialog = $('#approval-dialog')
    await dialog.waitForDisplayed({ timeout: 60_000 })
    await expect(dialog.$('.approval-heading')).toHaveText(
      /^Run (shell command|without sandbox)\?$/,
    )
    // It served the command the host now asks about; the reply comes from the next app.
    first.lostWithApp()

    // Close the laptop: every process of the app dies at once, the window's
    // too, as it would with the lid shut and the battery gone. The worker on
    // the host, started detached, keeps the turn.
    const mainPid = await browser.execute(
      async () =>
        (await window.api.processManager.snapshot()).processes.find((row) => row.type === 'App')
          ?.pid ?? null,
    )
    assert.ok(mainPid !== null && mainPid > 1)
    const doomed = processTree(mainPid).filter((pid) => pid !== workerPid)
    for (const pid of doomed)
      try {
        process.kill(pid, 'SIGKILL')
      } catch {
        // already gone
      }
    host.dropForwards()
    process.kill(workerPid, 0)

    // Open it again.
    await browser.reloadSession()
    await $('.prompt-input').waitForExist({ timeout: 60_000 })
    await $(`.chat-row[data-thread-id="${threadId}"]`).waitForExist({ timeout: 60_000 })
    await $(`.chat-row[data-thread-id="${threadId}"]`).click()
    await waitConnected()

    // The scenario went with the app; the turn's last response comes back.
    const rest = await installMockScenario({
      title: 'The rest of the server check',
      turns: [{ user: PROMPT, responses: [{ text: REPLY }] }],
    })
    // Reaching the host again asks, once in this app's run, to use its worker;
    // then the host's own question, still waiting, comes back to the new app.
    const again = $('#approval-dialog')
    await again.waitForDisplayed({ timeout: 90_000 })
    await expect(again.$('.approval-heading')).toHaveText(/^Run Copse's worker on /)
    await again.$('.approval-approve').click()
    await browser.waitUntil(
      async () =>
        (await again.isDisplayed()) &&
        /^Run (shell command|without sandbox)\?$/.test(
          await again.$('.approval-heading').getText(),
        ),
      { timeout: 90_000, timeoutMsg: "the host's question did not come back" },
    )
    await again.$('.approval-approve').click()
    await again.waitForDisplayed({ reverse: true, timeout: 10_000 })
    await rest.waitForComplete(60_000)
    await expectAssistantReply(REPLY)
    await $('.stop-btn').waitForDisplayed({ reverse: true, timeout: 30_000 })

    // Once, and whole: the prompt, the command it ran, one reply, no Retry card.
    const users = await $$('.messages-list .msg-user .message-text').map((node) => node.getText())
    expect(users.map((text) => text.trim())).toEqual([PROMPT])
    await expect($('[data-turn-recovery-card]')).not.toExist()
    const replies = await $$('.msg-assistant .message-text').map((node) => node.getText())
    expect(replies.filter((text) => text.includes(REPLY))).toHaveLength(1)
    expect(await $('.messages-list').getText()).toContain('ssh-host-check-ok')
  })
})
