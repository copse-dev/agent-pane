import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { $, $$, browser, expect } from '@wdio/globals'
import { copseUserDataDir } from '../../src/main/services/storage/copse-paths.ts'
import { setComposerValue, submitComposer } from './helpers/composer.ts'
import { writeE2eEnv } from './helpers/e2e-env.ts'
import { expectAssistantReply, installMockScenario } from './helpers/mock-scenario.ts'
import { saveElementScreenshot } from './helpers/screenshot.ts'
import {
  e2eWorkspaceDir,
  resetUserData,
  seedEmptyProject,
  seedStableWorkspace,
} from './helpers/seed-config.ts'
import { turnHostPids } from './helpers/turn-host-processes.ts'

/**
 * Main as a client of the turn host only (`docs/plans/desktop-shell-client.md`,
 * step 1), under Electron: the mode the desktop shell's sidecar runs in.
 *
 * A turn the host cannot run is refused in the window, never run in the app;
 * a turn it can run runs there; quitting mid-turn asks nothing and detaches,
 * and the relaunched app follows the host's turn to one finish.
 */
const PROJECT_ID = 'e2e-client-only-main'
const REFUSED_PROMPT = 'Open the docs site and screenshot it.'
const HOST_PROMPT = 'Summarise the open work in this project.'
const HOST_REPLY = 'Nothing is open: the last change has landed.'

function metaPath(threadId: string): string {
  return join(e2eWorkspaceDir(), PROJECT_ID, threadId, 'meta.json')
}

function threadStatus(threadId: string): string | null {
  const path = metaPath(threadId)
  if (!existsSync(path)) return null
  return /"status"\s*:\s*"(\w+)"/.exec(readFileSync(path, 'utf8'))?.[1] ?? null
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
  } catch {
    return false
  }
  try {
    return !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${String(pid)}/stat`, 'utf8'))
  } catch {
    return true
  }
}

function hostLog(): string {
  const path = join(copseUserDataDir(), 'logs', 'turn-host.log')
  return existsSync(path) ? readFileSync(path, 'utf8') : ''
}

function hostPids(): number[] {
  return turnHostPids(copseUserDataDir()).filter(alive)
}

async function selectedThreadId(): Promise<string> {
  const row = await $('.chat-row.selected').getElement()
  await row.waitForExist({ timeout: 30_000 })
  const threadId = await row.getAttribute('data-thread-id')
  assert.ok(threadId, 'a thread is selected')
  return threadId
}

async function mainPid(): Promise<number> {
  const pid = await browser.execute(
    async () =>
      (await window.api.processManager.snapshot()).processes.find((row) => row.type === 'App')
        ?.pid ?? null,
  )
  assert.ok(pid !== null && pid > 1)
  return pid
}

describe('main as a client of the turn host only', function () {
  this.timeout(240_000)
  let fixtureDir = ''

  before(async function () {
    // The turn host's pids are read from its log and signalled with POSIX
    // signals; recorded in tests/e2e/exclusions.json.
    if (process.platform === 'win32') this.skip()
    fixtureDir = mkdtempSync(join(tmpdir(), 'copse-e2e-client-only-'))
    // The native-alerts fixture quits the app as the menu's Quit does.
    writeE2eEnv({ COPSE_CLIENT_ONLY: '1', COPSE_E2E_NATIVE_ALERTS: fixtureDir })
    // A new fixture: the launcher stops any host a previous app left running.
    resetUserData()
    // "Run each turn in a background process" stays off: a client-only app
    // sends its turns to the host whatever the switch says.
    seedEmptyProject(seedStableWorkspace(), PROJECT_ID, {
      model: 'claude-sonnet-4-6',
      subagentsEnabled: false,
      turnsRunInHost: false,
    })
    await browser.reloadSession()
    await $('.prompt-input').waitForExist({ timeout: 60_000 })
  })

  after(async () => {
    writeE2eEnv({ COPSE_CLIENT_ONLY: undefined, COPSE_E2E_NATIVE_ALERTS: undefined })
    // Only this isolated profile's host, recorded by the host itself.
    for (const pid of hostPids()) {
      try {
        process.kill(pid, 'SIGTERM')
      } catch {
        // It may have stopped already.
      }
    }
    if (fixtureDir) rmSync(fixtureDir, { recursive: true, force: true })
    resetUserData()
    await browser.reloadSession()
  })

  it("refuses a turn the host cannot run, with the agent's browser on", async () => {
    const threadId = await selectedThreadId()
    // The agent's browser is on by default, and the host has none to give it.
    await setComposerValue(REFUSED_PROMPT)
    await submitComposer()
    const toast = $(".toast-error*=This chat can't run from this window yet")
    await toast.waitForDisplayed({ timeout: 30_000 })
    const text = (await toast.getText()).replace(/\s+/g, ' ')
    expect(text).toContain("the agent's browser is on (Settings, Permissions)")
    expect(text).toContain('Open it in the Copse app to continue.')
    await saveElementScreenshot('.toast-host', 'client-only-turn-refused.png')
    // Nothing ran: no reply, and the thread is idle again. The window waited
    // for the host it started at launch, then sent it nothing.
    await $('.stop-btn').waitForDisplayed({ reverse: true, timeout: 15_000 })
    await expect($$('.messages-list .msg-assistant')).toBeElementsArrayOfSize(0)
    expect(threadStatus(threadId)).not.toBe('running')
    assert.ok(hostPids().length > 0, 'the host is up')
    expect(hostLog()).not.toContain(`thread ${threadId}:`)
    // The e2e error ledger keeps even an expected toast until a new session.
    await browser.reloadSession()
    await $('.prompt-input').waitForExist({ timeout: 60_000 })
  })

  it('runs a turn in the host, detaches on quit with no question, and finishes it once', async () => {
    await browser.execute(async () => {
      await window.api.settings.set('browserToolsEnabled', false)
    })
    // An empty thread, whatever ran before: the project's own while it is
    // still empty, a new one once an earlier prompt went to that.
    await $('.project-new-thread-btn').click()
    await expect($('.chat-row.selected .chat-title')).toHaveText('New Thread')
    await expect($$('.messages-list .msg-user')).toBeElementsArrayOfSize(0)
    const threadId = await selectedThreadId()
    const scenario = await installMockScenario({
      title: 'Open work held across a quit',
      turns: [{ user: HOST_PROMPT, responses: [{ waitFor: 'after-quit', text: HOST_REPLY }] }],
    })
    await setComposerValue(HOST_PROMPT)
    await submitComposer()
    await scenario.waitForHold('after-quit')
    const hosts = hostPids()
    assert.ok(hosts.length > 0, 'the turn runs in a host')
    expect(hostLog()).toContain(`thread ${threadId}: turn starting`)
    await browser.waitUntil(() => threadStatus(threadId) === 'running', {
      timeout: 10_000,
      timeoutMsg: 'the running status was not written before the quit',
    })

    // The menu's Quit, mid-turn. A client asks nothing: its turns run in the
    // host, so the quit detaches. A question would hold the app open here.
    const appPid = await mainPid()
    writeFileSync(
      join(fixtureDir, 'request.json'),
      JSON.stringify({ id: randomUUID(), action: 'quit' }),
    )
    await browser.waitUntil(() => !alive(appPid), {
      timeout: 60_000,
      interval: 100,
      timeoutMsg: 'the quit did not end the app without a question',
    })
    assert.ok(hosts.some(alive), 'the host outlives the quit')
    expect(threadStatus(threadId)).toBe('running')

    // The relaunched client follows the host's turn; releasing the hold lets
    // it finish where it ran.
    await browser.reloadSession()
    await $(`.chat-row[data-thread-id="${threadId}"]`).waitForExist({ timeout: 60_000 })
    await $(`.chat-row[data-thread-id="${threadId}"]`).click()
    await scenario.release('after-quit')
    await scenario.waitForComplete(30_000)
    await browser.waitUntil(() => threadStatus(threadId) === 'idle', {
      timeout: 30_000,
      timeoutMsg: 'the host turn did not finish',
    })
    await expectAssistantReply(HOST_REPLY)

    // Once: the prompt, one reply, no continuation and no Retry card.
    await $('.stop-btn').waitForDisplayed({ reverse: true, timeout: 15_000 })
    const users = await $$('.messages-list .msg-user .message-text').map((node) => node.getText())
    expect(users.map((text) => text.trim())).toEqual([HOST_PROMPT])
    await expect($('.msg-user.msg-machine-origin')).not.toExist()
    await expect($('[data-turn-recovery-card]')).not.toExist()
    await expect($$('.messages-list .msg-assistant')).toBeElementsArrayOfSize(1)
  })
})
