import assert from 'node:assert/strict'
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { $, $$, browser, expect } from '@wdio/globals'
import { copseUserDataDir } from '../../src/main/services/storage/copse-paths.ts'
import { composerText, setComposerValue } from './helpers/composer.ts'
import { writeE2eEnv } from './helpers/e2e-env.ts'
import { removeE2eTree } from './helpers/remove-tree.ts'
import {
  e2eWorkspaceDir,
  resetUserData,
  seedEmptyProject,
  seedStableWorkspace,
} from './helpers/seed-config.ts'
import { turnHostPids } from './helpers/turn-host-processes.ts'

/**
 * The R4 exit gate for this computer (docs/plans/harness-worker-roadmap.md):
 * with turns in the background host, an external coding agent's session is the
 * host's child, not the app's. A turn that waits on the agent's permission
 * request keeps going while the app is gone, its question comes back to the
 * next window, and the next turn finds the same live agent session.
 *
 * The agent is the mock ACP agent (tests/fixtures/mock-acp-agent.mjs): `ask`
 * asks permission and replies with the answer, `which-session` names its
 * session and its process.
 */
const PROJECT_ID = 'e2e-turn-host-acp'
const ROUTE = 'acp:host-fixture#fixture-sonnet'
const ASK = 'ask before you delete anything'
const WHICH = 'which-session please'

function threadStatus(threadId: string): string | null {
  const path = join(e2eWorkspaceDir(), PROJECT_ID, threadId, 'meta.json')
  if (!existsSync(path)) return null
  return /"status"\s*:\s*"(\w+)"/.exec(readFileSync(path, 'utf8'))?.[1] ?? null
}

async function selectedThreadId(): Promise<string> {
  const row = await $('.chat-row.selected').getElement()
  await row.waitForExist({ timeout: 30_000 })
  const threadId = await row.getAttribute('data-thread-id')
  assert.ok(threadId, 'a thread is selected')
  return threadId
}

/**
 * Send the composer's prompt. With the e2e branch mock (`COPSE_PANEL_MOCK_BRANCH`)
 * naming a branch the seeded repository lacks, the first turn can bind the
 * thread to the default branch, and the next send then asks whether to
 * continue on the mocked one: it does.
 */
async function submit(): Promise<void> {
  await $('.submit-btn').click()
  await browser.waitUntil(
    async () => {
      const proceed = $('.composer-branch-continue-btn')
      if (await proceed.isDisplayed()) {
        await proceed.click()
        if ((await composerText()).trim() !== '') await $('.submit-btn').click()
      }
      const dirty = $('.composer-dirty-send-btn')
      if (await dirty.isDisplayed()) await dirty.click()
      return (await composerText()).trim() === ''
    },
    { timeout: 30_000, interval: 200, timeoutMsg: 'The composer prompt did not submit' },
  )
}

async function replyContaining(text: string): Promise<void> {
  await browser.waitUntil(
    async () =>
      (await $$('.msg-assistant .message-text').map((node) => node.getText())).some((reply) =>
        reply.includes(text),
      ),
    { timeout: 60_000, timeoutMsg: `no reply with "${text}"` },
  )
}

/** What each `which-session` reply named: the agent's session and its process. */
async function sessionReplies(): Promise<string[]> {
  const texts = await $$('.msg-assistant .message-text').map((node) => node.getText())
  return texts.flatMap((text) => /session:\S+ agent:\d+/.exec(text)?.[0] ?? [])
}

async function settled(threadId: string): Promise<void> {
  await browser.waitUntil(() => threadStatus(threadId) === 'idle', {
    timeout: 60_000,
    timeoutMsg: 'the host turn did not finish',
  })
  await $('.stop-btn').waitForDisplayed({ reverse: true, timeout: 30_000 })
}

describe('an external agent turn in the background host', function () {
  this.timeout(240_000)
  const originalPath = process.env['PATH']
  const originalPreservePath = process.env['COPSE_PRESERVE_PATH']
  let fixtureBin = ''

  before(async () => {
    resetUserData()
    fixtureBin = mkdtempSync(join(tmpdir(), 'copse-host-acp-bin-'))
    const fixturePath = join(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs')
    const executable = join(fixtureBin, 'fixture-acp')
    writeFileSync(
      executable,
      `#!${process.execPath}\nimport(${JSON.stringify(pathToFileURL(fixturePath).href)})\n`,
    )
    chmodSync(executable, 0o755)
    writeE2eEnv({
      COPSE_PRESERVE_PATH: '1',
      PATH: [fixtureBin, '/usr/bin', '/bin'].join(delimiter),
    })
    seedEmptyProject(seedStableWorkspace(), PROJECT_ID, {
      model: ROUTE,
      subagentsEnabled: false,
      turnsRunInHost: true,
      registeredAcpAgents: [
        // Keep an ambient Codex CLI's adapter-install approval out of this journey.
        { id: 'codex-acp', title: 'Codex', command: 'codex-acp', enabled: false },
        {
          id: 'host-fixture',
          title: 'Host fixture agent',
          command: 'fixture-acp',
          enabled: true,
          model: 'fixture-sonnet',
          availableModels: [{ value: 'fixture-sonnet', label: 'Fixture model' }],
          modelsProbedAt: Date.now(),
        },
      ],
    })
    await browser.reloadSession()
    await $('.prompt-input').waitForExist({ timeout: 60_000 })
  })

  // A failure in CI leaves only the job log: say what the window and the host showed.
  afterEach(async function () {
    if (this.currentTest?.state !== 'failed') return
    const shown = await browser.execute(() => ({
      composer: document.querySelector('.prompt-input')?.textContent ?? null,
      alerts: [
        ...document.querySelectorAll('[role="alert"], [role="status"], .toast, .composer-banner'),
      ]
        .filter((node) => node instanceof HTMLElement && node.offsetParent !== null)
        .map((node) => node.textContent.trim()),
      messages: [...document.querySelectorAll('.messages-list .message-text')].map((node) =>
        node.textContent.trim().slice(0, 200),
      ),
      submitDisabled: document.querySelector('.submit-btn')?.hasAttribute('disabled') ?? null,
      banners: [...document.querySelectorAll('.composer-banner')]
        .filter((node) => node instanceof HTMLElement && !node.hidden)
        .map((node) => node.textContent.trim()),
      inputBar: (
        document.querySelector('.prompt-input')?.closest('form, .input-bar, .composer') ??
        document.body
      ).outerHTML
        .replace(/<svg[\s\S]*?<\/svg>/g, '')
        .slice(0, 4000),
    }))
    console.log(`[turn-host-acp] window: ${JSON.stringify(shown)}`)
    for (const threadId of readdirSync(join(e2eWorkspaceDir(), PROJECT_ID))) {
      const meta = join(e2eWorkspaceDir(), PROJECT_ID, threadId, 'meta.json')
      if (existsSync(meta))
        console.log(`[turn-host-acp] ${threadId} meta: ${readFileSync(meta, 'utf8')}`)
    }
    const log = join(copseUserDataDir(), 'logs', 'turn-host.log')
    if (existsSync(log))
      console.log(
        `[turn-host-acp] host log:\n${readFileSync(log, 'utf8').split('\n').slice(-80).join('\n')}`,
      )
  })

  after(() => {
    writeE2eEnv({ COPSE_PRESERVE_PATH: originalPreservePath, PATH: originalPath })
    resetUserData()
    if (fixtureBin) removeE2eTree(fixtureBin)
  })

  it('keeps going while the app is gone, and keeps its agent session', async () => {
    const threadId = await selectedThreadId()
    await setComposerValue(WHICH)
    await submit()
    await replyContaining('session:mock-session-1')
    await settled(threadId)
    assert.ok(turnHostPids(copseUserDataDir()).length > 0, 'the turn ran in a host')
    const hostLog = join(copseUserDataDir(), 'logs', 'turn-host.log')
    assert.ok(
      existsSync(hostLog) &&
        readFileSync(hostLog, 'utf8').includes(`thread ${threadId}: turn starting`),
      'the host ran this turn',
    )
    const first = (await sessionReplies())[0]
    assert.ok(first, 'the agent named its session and process')

    // The agent asks; the app goes away while it waits.
    await setComposerValue(ASK)
    await submit()
    await $('#approval-dialog').waitForDisplayed({ timeout: 60_000 })
    const mainPid = await browser.execute(
      async () =>
        (await window.api.processManager.snapshot()).processes.find((row) => row.type === 'App')
          ?.pid ?? null,
    )
    assert.ok(mainPid !== null && mainPid > 1)
    process.kill(mainPid, 'SIGKILL')

    // The next window gets the agent's question, still waiting, and the answer reaches it.
    await browser.reloadSession()
    await $(`.chat-row[data-thread-id="${threadId}"]`).waitForExist({ timeout: 60_000 })
    await $(`.chat-row[data-thread-id="${threadId}"]`).click()
    const again = $('#approval-dialog')
    await again.waitForDisplayed({ timeout: 60_000 })
    await again.$('.approval-approve').click()
    await again.waitForDisplayed({ reverse: true, timeout: 10_000 })
    await replyContaining('client answered allow')
    await settled(threadId)

    // The same agent session in the same agent process, not a respawned one.
    await setComposerValue(WHICH)
    await submit()
    await browser.waitUntil(async () => (await sessionReplies()).length === 2, {
      timeout: 60_000,
      timeoutMsg: 'the second turn did not name its session',
    })
    await settled(threadId)
    expect(await sessionReplies()).toEqual([first, first])
    const replies = await $$('.msg-assistant .message-text').map((node) => node.getText())

    // Once each: three prompts, one answer to the question, no Retry card.
    const users = await $$('.messages-list .msg-user .message-text').map((node) => node.getText())
    expect(users.map((text) => text.trim())).toEqual([WHICH, ASK, WHICH])
    expect(replies.filter((reply) => reply.includes('client answered allow'))).toHaveLength(1)
    await expect($('[data-turn-recovery-card]')).not.toExist()
  })
})
