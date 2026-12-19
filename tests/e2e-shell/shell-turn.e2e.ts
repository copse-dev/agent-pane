import { $, $$, browser, expect } from '@wdio/globals'
import { expectAssistantReply, prepareMockToolTurn } from '../e2e/helpers/mock-scenario.ts'
import { seedEmptyProject, seedStableWorkspace } from '../e2e/helpers/seed-config.ts'
import { sendPrompt, turnOffWhatTheShellLacks } from './helpers/send-prompt.ts'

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
    await turnOffWhatTheShellLacks()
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
