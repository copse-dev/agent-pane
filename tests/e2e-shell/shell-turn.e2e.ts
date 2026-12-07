import { $, $$, browser, expect } from '@wdio/globals'
import { composerText } from '../e2e/helpers/composer.ts'
import { expectAssistantReply, prepareMockToolTurn } from '../e2e/helpers/mock-scenario.ts'
import { seedEmptyProject, seedStableWorkspace } from '../e2e/helpers/seed-config.ts'

/**
 * Step 5's exit gate (`docs/plans/desktop-shell-client.md`): the Tauri shell's
 * own window, on the OS's webview, opens a seeded project, sends a message,
 * answers the command approval it raises, and shows the reply. The renderer is
 * the bundle the Electron suite drives; the turn runs in the turn host the
 * sidecar starts, as every turn from the shell does.
 */
const PROJECT_ID = 'e2e-shell-turn'
const PROMPT = 'Show what changed in the working tree.'
const COMMAND = 'git status --short'
const REPLY = 'The working tree is clean.'

/**
 * Send what the composer holds as the user sends it, through the branch
 * question a seeded checkout can raise first. Unlike the Electron suite's
 * `submitComposer`, no protected review window follows: it is off here.
 */
async function sendPrompt(): Promise<void> {
  await $('.submit-btn').click()
  await browser.waitUntil(
    async () => {
      const continueHere = $('.composer-branch-continue-btn')
      if (await continueHere.isDisplayed()) {
        await continueHere.click()
        await continueHere.waitForDisplayed({ reverse: true })
        await $('.submit-btn').click()
      }
      const sendAnyway = $('.composer-dirty-send-btn')
      if (await sendAnyway.isDisplayed()) await sendAnyway.click()
      return (await composerText()).trim() === ''
    },
    { timeout: 30_000, interval: 200, timeoutMsg: 'the prompt was not sent' },
  )
}

describe('the windowed desktop shell', function () {
  this.timeout(300_000)

  before(async () => {
    // With auto-run on, a command the OS sandbox contains runs without asking;
    // off, every command waits for the approval this spec answers.
    seedEmptyProject(seedStableWorkspace(), PROJECT_ID, {
      subagentsEnabled: false,
      autoRunSandboxCommands: false,
    })
    // The shell launched before the seed: start it again on the seeded profile.
    await browser.reloadSession()
    await $('.prompt-input').waitForExist({ timeout: 120_000 })
    // What the shell does not offer stays off: the host has no agent's
    // browser to give a turn, and protected prompt review's second window is
    // not the shell's to open (the app's defaults; the e2e seed turns them on).
    await browser.execute(async () => {
      await window.api.settings.set('browserToolsEnabled', false)
      await window.api.settings.set('protectedConfirmationsEnabled', false)
    })
  })

  it('opens a seeded project, runs an approved command in a turn, and shows the reply', async () => {
    await expect($('.chat-row.selected')).toExist()
    await prepareMockToolTurn(PROMPT, { name: 'run_shell', args: { command: COMMAND } }, REPLY)
    await sendPrompt()

    const dialog = $('#approval-dialog')
    await dialog.waitForDisplayed({ timeout: 60_000 })
    await expect(dialog).toHaveText(expect.stringContaining(COMMAND))
    await dialog.$('.approval-approve').click()
    await dialog.waitForDisplayed({ reverse: true, timeout: 15_000 })

    await expectAssistantReply(REPLY)
    await $('.stop-btn').waitForDisplayed({ reverse: true, timeout: 30_000 })
    const users = await $$('.messages-list .msg-user .message-text').map((node) => node.getText())
    expect(users.map((text) => text.trim())).toEqual([PROMPT])
  })
})
