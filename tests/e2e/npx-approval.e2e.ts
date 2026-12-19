import { expectSeededMainBranch } from './helpers/branch-readiness.ts'
import { writeE2eEnv } from './helpers/e2e-env.ts'
import { $, browser, expect } from '@wdio/globals'
import { resetUserData, seedEmptyProject, seedStableWorkspace } from './helpers/seed-config.ts'
import { setComposerValue, submitComposer } from './helpers/composer.ts'
import { expectAssistantReply, installMockScenario } from './helpers/mock-scenario.ts'
import { saveAppScreenshot } from './helpers/screenshot.ts'
import { waitForAgentIdle } from './helpers.ts'

describe('npx package command approval', () => {
  before(async () => {
    resetUserData()
    writeE2eEnv({ COPSE_PANEL_MOCK_BRANCH: '' })
    seedEmptyProject(seedStableWorkspace(), 'e2e-npx-approval-project', {
      subagentsEnabled: false,
      model: 'claude-sonnet-4-6',
      // `npx` is an *ambiguous* external matcher (shell-scope.ts, #500 option 1):
      // when an OS sandbox is the real boundary it deliberately auto-runs inside
      // the sandbox instead of prompting, and only escalates if the sandbox
      // actually blocks it. So this dialog exists only where auto-run does not
      // apply — and this spec used to get that for free on Linux CI, because
      // there was no sandbox to auto-run into. Since the ASRT Linux backend was
      // enabled there is one, and `npx tsc --noEmit` is allowed outright with
      // no dialog at all.
      //
      // Seed the setting that reaches this prompt on every platform rather than
      // keying on host capability. The dialog's wording is this spec's subject;
      // which of the two configurations opens it is not.
      autoRunSandboxCommands: false,
    })
    await browser.reloadSession()
    await $('.prompt-input').waitForExist({ timeout: 30_000 })
  })

  after(() => {
    resetUserData()
  })

  it('shows fetch-and-run wording for npx commands', async () => {
    const scenario = await installMockScenario({
      title: 'Run TypeScript checks',
      turns: [
        {
          user: 'Run the TypeScript checks.',
          responses: [
            { toolCalls: [{ name: 'run_shell', args: { command: 'npx tsc --noEmit' } }] },
            { text: "Okay, I won't run the TypeScript checks." },
          ],
        },
      ],
    })
    await setComposerValue('Run the TypeScript checks.')
    await submitComposer()

    const dialog = await $('#approval-dialog').getElement()
    await dialog.waitForDisplayed({ timeout: 30_000 })

    await expect(dialog.$('.approval-heading')).toHaveText('Run package command?')

    const body = await dialog.$('.approval-body').getText()
    expect(body).toContain('npx tsc --noEmit')
    expect(body).not.toContain('download and run code')
    const advice = await dialog.$('.approval-advice').getText()
    expect(advice).toContain('download and run code from the network')
    const footer = await dialog.$('.approval-footer').getText()
    expect(footer).toContain('Allow this command?')
    expect(body).not.toContain('installs packages')

    await expectSeededMainBranch('e2e-npx-approval-project')
    await saveAppScreenshot('npx-approval-dialog.png')
    await dialog.$('.approval-reject').click()
    await waitForAgentIdle(30_000)
    await expectAssistantReply("Okay, I won't run the TypeScript checks.")
    await scenario.assertComplete()
  })
})
