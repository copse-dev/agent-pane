import { execFileSync } from 'node:child_process'
import { submitComposer } from './helpers/composer.ts'
import { $, browser, expect } from '@wdio/globals'
import {
  readSeededSettings,
  resetUserData,
  seedEmptyProject,
  seedStableWorkspace,
  writeSettings,
} from './helpers/seed-config.ts'
import { waitForAgentIdle } from './helpers.ts'
import { prepareMockTurn } from './helpers/mock-scenario.ts'
import { writeE2eEnv } from './helpers/e2e-env.ts'
import { saveAppScreenshot, waitForSettledLayout } from './helpers/screenshot.ts'
import { isDisplayFace, readHeadingStyle } from './helpers/heading-style.ts'
import { assertNoErrorToasts } from './helpers/assert-no-error-toasts.ts'

/**
 * The "Create PR" follow-up chip and the dialog behind it.
 *
 * `mockFollowUps` seeds the chip without a model or a real `gh` (the same
 * fixture follow-up-suggestions.e2e.ts drives), and it makes `suggestPrBody`
 * return `mockPrBody()` so the description lands in the dialog deterministically.
 * The create itself goes through `createPrForThread` against the in-memory
 * GitHub backend (`COPSE_PANEL_MOCK_GH=1`), so confirming publishes nothing
 * outside this machine and is cheap enough to exercise end to end.
 */

const DIALOG = '#create-pr-dialog'
const TITLE_INPUT = `${DIALOG} .create-pr-dialog-title-input`
const BODY_INPUT = `${DIALOG} .create-pr-dialog-body-input`
const CREATE_BUTTON = `${DIALOG} .create-pr-dialog-create`
const CREATE_PR_CHIP = '.follow-up-bubble[data-id="create-pr"]'

async function completeMockTurn(): Promise<void> {
  await $('.prompt-input').waitForExist({ timeout: 30_000 })
  await prepareMockTurn('roll up tool activity', [
    { text: 'The tool activity rollup is ready for review.' },
  ])
  await submitComposer()

  await waitForAgentIdle(20_000)

  await $(CREATE_PR_CHIP).waitForDisplayed({ timeout: 30_000 })
  // The mock offers Changes before the real clean-checkout refresh removes it.
  // That leading chip moves Create PR while WebDriver computes its click point.
  await expect($('.follow-up-bubble-changes')).not.toExist()
  await waitForSettledLayout(CREATE_PR_CHIP)
}

/** Set the title field the way a user would: value plus the input event the button listens to. */
async function setTitle(value: string): Promise<void> {
  await browser.execute(
    (selector: string, next: string) => {
      const input = document.querySelector<HTMLInputElement>(selector)
      if (!input) throw new Error(`missing ${selector}`)
      input.value = next
      input.dispatchEvent(new Event('input', { bubbles: true }))
    },
    TITLE_INPUT,
    value,
  )
}

describe('create PR dialog', function () {
  this.timeout(90_000)
  before(async () => {
    resetUserData()
    writeE2eEnv({ COPSE_PANEL_MOCK_GH: '1', COPSE_PANEL_MOCK_GH_STATUS: 'ready' })
    const root = seedStableWorkspace()
    execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/copse-mock/demo.git'], {
      cwd: root,
      stdio: 'pipe',
    })
    seedEmptyProject(root, 'e2e-create-pr-dialog-project', {
      subagentsEnabled: false,
      model: 'claude-sonnet-4-6',
      mockFollowUps: true,
    })
    // GitHub is mocked and origin is deliberately fake; keep this fixture offline.
    writeSettings({ ...readSeededSettings(), backgroundDefaultBranchFetch: false })
    await browser.reloadSession()
  })

  after(() => {
    resetUserData()
  })

  it('opens from the chip, needs a title, and records the create as a card', async () => {
    await completeMockTurn()

    const chip = await $(CREATE_PR_CHIP).getElement()
    await expect(chip).toBeDisplayed()
    await expect(chip).toHaveText('Create PR')
    await chip.click()

    // Clicking offers a form; it must not publish on its own.
    const dialog = await $(DIALOG).getElement()
    await dialog.waitForDisplayed({ timeout: 10_000 })
    await expect($(`${DIALOG} h3`)).toHaveText('Create pull request')
    await expect($(TITLE_INPUT)).toBeDisplayed()
    await expect($(TITLE_INPUT)).toHaveAttribute('placeholder', 'Summarise the change')
    const publishHint = $(`${DIALOG} .create-pr-dialog-hint`)
    await expect(publishHint).toHaveText('Pushes committed changes on', { containing: true })
    await expect(publishHint).toHaveText('Uncommitted changes are not included.', {
      containing: true,
    })
    await expect($(`${DIALOG} .create-pr-dialog-draft-input`)).toExist()
    await expect($(`${DIALOG} .create-pr-dialog-draft-input`)).not.toBeSelected()
    await expect($(`.tool-card[data-tool-id^="create-pr-"]`)).not.toExist()

    // The description is proposed while the dialog is open; under the mock
    // fixture that is `mockPrBody()`, which arrives without a model.
    const body = await $(BODY_INPUT).getElement()
    await browser.waitUntil(
      async () => (await body.getValue()).includes('Rolls tool activity up'),
      { timeout: 10_000, timeoutMsg: 'the proposed description did not land in the dialog' },
    )

    // Nothing writes a title for the user, so a blank one cannot be submitted —
    // whitespace included.
    await setTitle('   ')
    await expect($(CREATE_BUTTON)).toBeDisabled()
    await $(CREATE_BUTTON).click()
    await expect(dialog).toBeDisplayed()

    await setTitle('Roll up tool activity')
    await expect($(CREATE_BUTTON)).toBeEnabled()
    await expect($(CREATE_BUTTON)).toHaveText('Create pull request')

    // The dialog title is display tier: Averia at its only weight, never a
    // synthetic bold.
    const title = await readHeadingStyle('.create-pr-dialog h3')
    expect(title).not.toBeNull()
    if (!title) throw new Error('Missing fixture measurement: title')
    expect(isDisplayFace(title.family)).toBe(true)
    expect(title.weight).toBe('400')

    await saveAppScreenshot('create-pr-dialog.png')

    // Confirming runs no model: the create goes straight to the mock backend
    // and lands in the transcript as the same `gh_pr_create` card the agent's
    // own call would leave.
    await $(CREATE_BUTTON).click()
    await expect(dialog).not.toBeDisplayed()
    const card = await $('.tool-card[data-tool-id^="create-pr-"]').getElement()
    await card.waitForExist({ timeout: 15_000 })
    await browser.waitUntil(async () => (await card.getAttribute('data-status')) !== 'running', {
      timeout: 15_000,
      timeoutMsg: 'the create card did not settle',
    })
    if ((await card.getAttribute('data-status')) === 'error') {
      throw new Error(`PR creation failed: ${await card.getHTML()}`)
    }
    await expect(card).toHaveAttribute('data-status', 'done')
    await expect($('.follow-up-suggestions')).not.toBeDisplayed()
    await saveAppScreenshot('create-pr-completed.png', undefined, async () => {
      // Tool completion precedes smoothed prose and the disclosure's natural
      // collapse. Capture the visible completion state, not an intermediate card.
      await expect(
        $('.message-text a[href="https://github.com/copse-mock/demo/pull/1001"]'),
      ).toBeDisplayed()
      await expect($('.tool-card[data-tool-id^="create-pr-"]')).not.toHaveAttribute('open')
    })
    await assertNoErrorToasts('create PR from the composer')
  })
})
