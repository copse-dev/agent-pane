import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { $, $$, browser, expect } from '@wdio/globals'
import { copseUserDataDir } from '../../src/main/services/storage/copse-paths.ts'
import { setComposerValue, submitComposer } from './helpers/composer.ts'
import { fixtureHostPids } from './helpers/foreground-fixture-processes.ts'
import { expectAssistantReply, installMockScenario } from './helpers/mock-scenario.ts'
import {
  e2eWorkspaceDir,
  resetUserData,
  seedEmptyProject,
  seedStableWorkspace,
} from './helpers/seed-config.ts'
import { turnHostPids } from './helpers/turn-host-processes.ts'
import { waitForAgentIdle } from './helpers.ts'

/**
 * A host turn's background command is the turn host's
 * (`docs/plans/desktop-shell-client.md`, step 2): its handle, its task record
 * and its completion wake are all in the host. The app reads the task over
 * the host's line. So the command can end while the app is gone: the host
 * records the task completed and starts the wake with no app attached, and
 * the next app shows that one wake and its reply.
 */
const PROJECT_ID = 'e2e-turn-host-background-wake'
const PROMPT = 'Run the long check in the background and tell me when it is done.'
const STILL_RUNNING = 'The check is running in the background. I will report when it ends.'
const WAKE_REPLY = 'The background check finished cleanly.'

// Started once; waits for the spec's release, then exits 0. Its cap is a fail-safe.
const FIXTURE = `const fs = require('node:fs')
fs.writeFileSync('pids.json', JSON.stringify({ parent: process.pid }))
fs.appendFileSync('starts.txt', 'once\\n')
console.log('long check started')
const cap = setTimeout(() => process.exit(2), 120000)
const timer = setInterval(() => {
  if (!fs.existsSync('release.txt')) return
  clearInterval(timer)
  clearTimeout(cap)
  fs.writeFileSync('finished.txt', 'checked\\n')
  console.log('long check finished')
}, 50)
`

let root = ''

/** The task's state as the host's own task store has it on disk. */
function hostTaskState(taskId: string): string | null {
  const path = join(e2eWorkspaceDir(), PROJECT_ID, 'host-tasks', taskId, 'meta.json')
  if (!existsSync(path)) return null
  try {
    const meta: unknown = JSON.parse(readFileSync(path, 'utf8'))
    if (typeof meta !== 'object' || meta === null || !('state' in meta)) return null
    return typeof meta.state === 'string' ? meta.state : null
  } catch {
    // Read mid-write; the next poll reads it whole.
    return null
  }
}

function hostLog(): string {
  const path = join(copseUserDataDir(), 'logs', 'turn-host.log')
  return existsSync(path) ? readFileSync(path, 'utf8') : ''
}

async function approvePending(): Promise<void> {
  const dialog = $('#approval-dialog')
  if ((await dialog.isExisting()) && (await dialog.getProperty('open')) === true)
    await dialog.$('.approval-approve').click()
}

async function selectedThreadId(): Promise<string> {
  const row = $('.chat-row.selected')
  await row.waitForExist({ timeout: 30_000 })
  const threadId = await row.getAttribute('data-thread-id')
  assert.ok(threadId, 'a thread is selected')
  return threadId
}

/** The project's background tasks as the Background tasks control reads them. */
async function listedTasks(): Promise<{ taskId: string; state: string; handler: string }[]> {
  return browser.execute(
    async (projectId) => (await window.api.supervisor.list(projectId)).tasks,
    PROJECT_ID,
  )
}

describe("a host turn's background command across an app kill", function () {
  this.timeout(240_000)

  before(async function () {
    // The host and the fixture are found and stopped with POSIX tools.
    if (process.platform === 'win32') this.skip()
    resetUserData()
    root = seedStableWorkspace({ files: { 'hold.cjs': FIXTURE } })
    seedEmptyProject(root, PROJECT_ID, {
      model: 'claude-sonnet-4-6',
      subagentsEnabled: false,
      turnsRunInHost: true,
    })
    await browser.reloadSession()
    await $('.prompt-input').waitForExist({ timeout: 60_000 })
  })

  after(() => {
    for (const pid of [...fixtureHostPids(root), ...turnHostPids(copseUserDataDir())]) {
      try {
        process.kill(pid, 'SIGTERM')
      } catch {
        // Already gone.
      }
    }
    resetUserData()
  })

  it('settles the task in the host and wakes its thread once when the command ends while the app is gone', async () => {
    const threadId = await selectedThreadId()
    const scenario = await installMockScenario({
      title: 'Background check across an app kill',
      turns: [
        {
          user: PROMPT,
          responses: [
            {
              toolCalls: [
                {
                  name: 'run_shell',
                  args: { command: 'node hold.cjs', timeout_ms: 120_000, yield_after_ms: 1_000 },
                },
              ],
            },
            { text: STILL_RUNNING },
          ],
        },
        { user: { includes: 'exited with code 0' }, responses: [{ text: WAKE_REPLY }] },
      ],
    })
    await setComposerValue(PROMPT)
    await submitComposer()
    await browser.waitUntil(
      async () => {
        await approvePending()
        return existsSync(join(root, 'pids.json'))
      },
      { timeout: 30_000, interval: 100, timeoutMsg: 'the background command did not start' },
    )
    await expectAssistantReply(STILL_RUNNING)
    await waitForAgentIdle(30_000)
    expect(hostLog()).toContain(`thread ${threadId}: turn starting`)

    // The window lists the host's task, read over the host's line.
    let taskId = ''
    await browser.waitUntil(
      async () => {
        const task = (await listedTasks()).find(
          (row) => row.handler === 'shell_process' && row.state === 'running',
        )
        taskId = task?.taskId ?? ''
        return taskId !== ''
      },
      { timeout: 15_000, timeoutMsg: "the host's background task is not listed" },
    )
    expect(hostTaskState(taskId)).toBe('running')

    // A crash, not a quit: the command and its host carry on without the app.
    const mainPid = await browser.execute(
      async () =>
        (await window.api.processManager.snapshot()).processes.find((row) => row.type === 'App')
          ?.pid ?? null,
    )
    assert.ok(mainPid !== null && mainPid > 1)
    process.kill(mainPid, 'SIGKILL')

    // The command ends while no app is there: the host settles its task.
    writeFileSync(join(root, 'release.txt'), '')
    await browser.waitUntil(() => existsSync(join(root, 'finished.txt')), {
      timeout: 30_000,
      interval: 100,
      timeoutMsg: 'the background command did not finish',
    })
    // With no app there, the host records the outcome and starts the wake itself.
    await browser.waitUntil(() => hostTaskState(taskId) === 'completed', {
      timeout: 30_000,
      interval: 100,
      timeoutMsg: "the host did not record the command's task as completed",
    })
    await browser.waitUntil(
      () => hostLog().includes(`thread ${threadId}: background command finished, waking its turn`),
      { timeout: 30_000, interval: 100, timeoutMsg: 'the host did not start the wake' },
    )

    // The relaunched app shows the wake the host ran, and only that one.
    await browser.reloadSession()
    const row = $(`.chat-row[data-thread-id="${threadId}"]`)
    await row.waitForExist({ timeout: 60_000 })
    await row.click()
    await browser.waitUntil(
      async () => {
        // The wake asks again before it runs: the host keeps that for this app.
        await approvePending()
        return (await $$('.msg-assistant .message-text').map((node) => node.getText())).some(
          (text) => text.includes(WAKE_REPLY),
        )
      },
      { timeout: 60_000, interval: 200, timeoutMsg: 'the completion wake did not run' },
    )
    await scenario.waitForComplete(30_000)
    await waitForAgentIdle(30_000)

    // Once: one wake, one reply to it, and the command started once.
    await expect($$('.msg-user.msg-machine-origin')).toBeElementsArrayOfSize(1)
    const replies = await $$('.msg-assistant .message-text').map((node) => node.getText())
    expect(replies.filter((text) => text.includes(WAKE_REPLY))).toHaveLength(1)
    expect(readFileSync(join(root, 'starts.txt'), 'utf8')).toBe('once\n')
    expect((await listedTasks()).filter((task) => task.state === 'running')).toEqual([])
  })
})
