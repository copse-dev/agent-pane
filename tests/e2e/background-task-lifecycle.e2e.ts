import { installMockScenario } from './helpers/mock-scenario.ts'
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { $, $$, browser, expect } from '@wdio/globals'
import {
  E2E_WORKSPACE_ROOT,
  resetUserData,
  seedEmptyProject,
  seedStableWorkspace,
} from './helpers/seed-config.ts'
import { setComposerValue, submitComposer } from './helpers/composer.ts'
import { waitForAgentIdle } from './helpers.ts'
import { expectCleanSidebarCheckout } from './helpers/sidebar-readiness.ts'
import { E2E_SCREENSHOT_DIR, parkPointer, saveAppScreenshot } from './helpers/screenshot.ts'

const COMPLETION_SIGNAL = join(E2E_WORKSPACE_ROOT, '.e2e-background-task-complete')
const COMMAND = `node -e "const fs=require('node:fs');const timer=setInterval(()=>{if(fs.existsSync(process.argv[1])){clearInterval(timer);console.log('background-complete')}},50)" ${JSON.stringify(COMPLETION_SIGNAL)}`

async function startBackgroundTask(args: Record<string, unknown>): Promise<void> {
  const user = 'Run the workspace check in the background and let me know when it finishes.'
  await installMockScenario({
    title: 'Background workspace check',
    turns: [
      {
        user,
        responses: [
          { toolCalls: [{ name: 'run_background', args }] },
          { text: 'The workspace check is running in the background.' },
        ],
      },
      {
        user: { includes: 'exited with code 0' },
        responses: [
          {
            text: 'The bounded background task completed successfully after the renderer reloaded.',
          },
        ],
      },
    ],
  })
  await setComposerValue(user)
  await submitComposer()
  await browser.waitUntil(
    async () => {
      const stop = $('.stop-btn')
      return (await stop.isExisting()) && (await stop.getProperty('hidden')) !== true
    },
    { timeout: 15_000, interval: 100, timeoutMsg: 'agent did not start' },
  )
  await browser.waitUntil(
    async () => {
      const dialog = $('#approval-dialog')
      if ((await dialog.isExisting()) && (await dialog.getProperty('open')) === true) {
        await dialog.$('.approval-approve').click()
      }
      const stop = $('.stop-btn')
      return (await stop.getProperty('hidden')) === true
    },
    { timeout: 30_000, interval: 100, timeoutMsg: 'agent did not return to idle' },
  )
  await waitForAgentIdle(30_000)
}

async function latestToolResult(): Promise<WebdriverIO.Element> {
  // Disclosure interaction is not under test here. Open the lazy rollup/card
  // bodies directly so headless Chrome cannot reject a covered summary click.
  await browser.execute(() => {
    const rollups = document.querySelectorAll<HTMLDetailsElement>('details.tool-card-rollup')
    const rollup = rollups[rollups.length - 1]
    if (rollup) rollup.open = true
  })
  await browser.waitUntil(
    async () => (await $$('details.tool-card[data-tool-id]').getElements()).length > 0,
    {
      timeout: 5_000,
      interval: 100,
      timeoutMsg: 'expected a background tool card',
    },
  )
  await browser.execute(() => {
    const cards = document.querySelectorAll<HTMLDetailsElement>('details.tool-card[data-tool-id]')
    const card = cards[cards.length - 1]
    if (!card) return
    card.open = false
    card
      .querySelector(':scope > summary')
      ?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
  })
  await browser.waitUntil(async () => (await $$('.tool-result').getElements()).length > 0, {
    timeout: 5_000,
    interval: 100,
    timeoutMsg: 'expected a background tool result',
  })
  const results = await $$('.tool-result').getElements()
  const result = results.at(-1)
  assert.ok(result)
  return result
}

describe('session-scoped background task lifecycle', function () {
  this.timeout(90_000)

  before(async () => {
    mkdirSync(E2E_SCREENSHOT_DIR, { recursive: true })
    rmSync(COMPLETION_SIGNAL, { force: true })
    resetUserData()
    // The completion signal is test coordination, not uncommitted project work.
    // Keep Git's cached and fresh answers identical across the renderer reload.
    const root = seedStableWorkspace({ files: { '.gitignore': '.e2e-background-task-complete\n' } })
    seedEmptyProject(root, 'e2e-background-task-lifecycle', {
      subagentsEnabled: false,
    })
    await browser.reloadSession()
    await $('.prompt-input').waitForExist({ timeout: 30_000 })
  })

  after(async () => {
    writeFileSync(COMPLETION_SIGNAL, '')
    await new Promise((resolve) => setTimeout(resolve, 100))
    rmSync(COMPLETION_SIGNAL, { force: true })
    resetUserData()
  })

  it('survives a renderer reload and wakes the agent exactly once when it exits', async () => {
    await startBackgroundTask({
      action: 'start',
      command: COMMAND,
      wake_on_completion: true,
      timeout_ms: 60_000,
    })
    await expect(await latestToolResult()).toHaveText(expect.stringContaining('running'))

    const assistantCount = (await $$('.msg-assistant').getElements()).length
    await browser.execute(() => {
      window.location.reload()
    })
    await $('.prompt-input').waitForExist({ timeout: 30_000 })
    writeFileSync(COMPLETION_SIGNAL, '')
    await browser.waitUntil(
      async () => (await $$('.msg-assistant').getElements()).length === assistantCount + 1,
      {
        timeout: 20_000,
        interval: 100,
        timeoutMsg: 'background completion did not dispatch exactly one continuation',
      },
    )
    const assistants = await $$('.msg-assistant').getElements()
    const latestAssistant = assistants.at(-1)
    assert.ok(latestAssistant)
    await expect(latestAssistant.$('.message-text')).toHaveText(
      expect.stringContaining('completed successfully after the renderer reloaded'),
    )
    // The wake's turn ends before the frame is taken: a capture straight after
    // the reply appears races the stop button and the turn's closing re-render.
    await waitForAgentIdle(30_000)
    assert.equal((await $$('.msg-assistant').getElements()).length, assistantCount + 1)
    await parkPointer()
    await saveAppScreenshot('background-task-completion-wake.png', undefined, async () => {
      await expectCleanSidebarCheckout('e2e-background-task-lifecycle')
    })
    // Still exactly one continuation once the capture's settle has passed.
    assert.equal((await $$('.msg-assistant').getElements()).length, assistantCount + 1)
  })
})
