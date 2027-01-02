import { at } from '@copse/std/array-utils.ts'
import { mkdirSync } from 'node:fs'
import { $, $$, browser, expect } from '@wdio/globals'
import { resetUserData, seedCodeBlockCopyFixture } from './helpers/seed-config.ts'
import { approveUnsandboxedTerminalIfPrompted } from './helpers/terminal-approval.ts'
import { expectAssistantReply, installMockScenario } from './helpers/mock-scenario.ts'
import { E2E_SCREENSHOT_DIR, saveAppScreenshot } from './helpers/screenshot.ts'
import { acceptProtectedPrompt } from './helpers/composer.ts'

describe('code block actions', () => {
  before(async () => {
    mkdirSync(E2E_SCREENSHOT_DIR, { recursive: true })
    resetUserData()
    seedCodeBlockCopyFixture(process.cwd())
    await browser.reloadSession()
  })

  after(() => {
    resetUserData()
  })

  it('copies examples, and runs shell commands into inline output sent to the agent', async function () {
    this.timeout(90_000)
    const message = await $(
      '[data-message-id="msg-assistant-code-blocks"] .message-text',
    ).getElement()
    await message.waitForExist({ timeout: 30_000 })

    const codeBlocks = await $$(
      '[data-message-id="msg-assistant-code-blocks"] pre.code-block',
    ).getElements()
    expect(codeBlocks).toHaveLength(3)
    await expect($('[data-message-id="msg-assistant-code-blocks"] .hljs-keyword')).toExist()

    const copyButtons = await $$(
      '[data-message-id="msg-assistant-code-blocks"] .code-block-copy',
    ).getElements()
    expect(copyButtons).toHaveLength(3)
    const runButtons = await $$(
      '[data-message-id="msg-assistant-code-blocks"] .code-block-run',
    ).getElements()
    expect(runButtons).toHaveLength(2)

    // An unlabelled fence starting with a common POSIX utility (`find`) still
    // offers Run, same as an explicit ```bash fence.
    const unlabelledRunButton = at([...runButtons], 1)
    await at([...codeBlocks], 2).moveTo()
    await expect(unlabelledRunButton).toHaveAttribute('aria-label', 'Run command')
    await expect(unlabelledRunButton.$('svg[data-icon="play"]')).toExist()
    await saveAppScreenshot('code-block-run-unlabelled-command.png')

    const firstBlock = at([...codeBlocks], 0)
    const firstCopy = at([...copyButtons], 0)
    const runButton = at([...runButtons], 0)
    await firstBlock.moveTo()
    await expect(firstCopy).toHaveText('Copy')

    const msgCopyOpacity = await browser.execute(() => {
      const btn = document.querySelector('[data-message-id="msg-assistant-code-blocks"] .msg-copy')
      return btn ? getComputedStyle(btn).opacity : null
    })
    expect(msgCopyOpacity).toBe('0')

    await at([...codeBlocks], 1).moveTo()
    await expect(runButton).toHaveAttribute('aria-label', 'Run command')
    await expect(runButton.$('svg[data-icon="play"]')).toExist()
    await saveAppScreenshot('code-block-run-hover.png')

    await firstCopy.click()
    await expect(firstCopy).toHaveText('Copied')
    const clipboardText = await browser.execute(async () => navigator.clipboard.readText())
    expect(clipboardText).toMatch(/^export function greet/)
    expect(clipboardText).toContain('Hello, ${name}!')

    const reply = 'The command printed 424242 and exited cleanly.'
    await installMockScenario({
      title: 'Read a Play result',
      turns: [{ user: { includes: '424242' }, responses: [{ text: reply }] }],
    })
    await runButton.click()
    await approveUnsandboxedTerminalIfPrompted()

    const output = await $(
      '[data-message-id="msg-assistant-code-blocks"] .code-block-shell > .code-block-output',
    ).getElement()
    await output.waitForDisplayed({ timeout: 30_000 })
    await browser.waitUntil(
      async () => (await output.getAttribute('data-run-state')) !== 'running',
      {
        timeout: 30_000,
        timeoutMsg: 'the run never reported its exit',
      },
    )
    await acceptProtectedPrompt()
    await expect(runButton).toHaveAttribute('data-run-state', 'succeeded')
    await expect(output.$('summary')).toHaveText('Output · exit 0')
    await expect(output.$('.code-block-output-text')).toHaveText(expect.stringContaining('424242'))

    // The result goes to the agent as the next user message; nothing is left
    // waiting on the draft for a Send.
    const sent = await $('.msg-user .transcript-attachment-shell').getElement()
    await sent.waitForDisplayed({ timeout: 30_000 })
    await expect(sent.$('.transcript-attachment-label')).toHaveText(
      expect.stringContaining('exit 0'),
    )
    await expect($('.attachment-chip.shell-chip')).not.toExist()

    // The reviewed bubble can be replaced by its persisted copy just after it
    // renders, so a first click may land on the row being swapped out.
    const preview = $('dialog.attachment-preview-dialog[open]')
    await browser.waitUntil(
      async () => {
        if (await preview.isDisplayed()) return true
        await $('.msg-user .transcript-attachment-shell')
          .click()
          .catch(() => undefined)
        return preview.isDisplayed()
      },
      { timeout: 15_000, interval: 500, timeoutMsg: 'the sent output never opened its preview' },
    )
    await expect(preview.$('.attachment-preview-text')).toHaveText(
      expect.stringContaining('424242'),
    )
    await preview.$('.attachment-preview-close').click()
    await expectAssistantReply(reply)

    await output.scrollIntoView({ block: 'center' })
    await saveAppScreenshot('code-block-run-output-sent.png')
  })
})
