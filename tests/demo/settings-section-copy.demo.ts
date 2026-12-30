import assert from 'node:assert/strict'
import { $, browser, expect } from '@wdio/globals'
import { E2E_VIEWPORT, saveAppScreenshot } from '../e2e/helpers/screenshot.ts'

async function assertSettingsCaptureFrame(): Promise<void> {
  const geometry = await browser.execute(() => {
    const app = document.getElementById('app')?.getBoundingClientRect()
    const footer = document.querySelector('.settings-buttons')?.getBoundingClientRect()
    const buttons = [...document.querySelectorAll<HTMLButtonElement>('.settings-buttons button')]
      .filter((button) => button.checkVisibility())
      .map((button) => {
        const rect = button.getBoundingClientRect()
        return {
          label: button.textContent.trim(),
          left: rect.left,
          right: rect.right,
          top: rect.top,
          bottom: rect.bottom,
          ownsCentre:
            document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2) ===
            button,
        }
      })
    return {
      width: innerWidth,
      height: innerHeight,
      appTop: app?.top,
      appLeft: app?.left,
      appRight: app?.right,
      appBottom: app?.bottom,
      footerTop: footer?.top,
      footerLeft: footer?.left,
      footerRight: footer?.right,
      footerBottom: footer?.bottom,
      buttons,
    }
  })
  assert.equal(geometry.width, E2E_VIEWPORT.width)
  assert.equal(geometry.height, E2E_VIEWPORT.height)
  assert.ok(
    geometry.appTop !== undefined &&
      geometry.appLeft !== undefined &&
      geometry.appRight !== undefined &&
      geometry.appBottom !== undefined &&
      geometry.footerTop !== undefined &&
      geometry.footerLeft !== undefined &&
      geometry.footerRight !== undefined &&
      geometry.footerBottom !== undefined,
  )
  assert.ok(
    geometry.footerTop >= geometry.appTop &&
      geometry.footerLeft >= geometry.appLeft &&
      geometry.footerRight <= geometry.appRight,
    JSON.stringify(geometry),
  )
  assert.ok(geometry.footerBottom <= geometry.appBottom, JSON.stringify(geometry))
  assert.deepEqual(
    geometry.buttons.map((button) => button.label),
    ['Save', 'Cancel'],
  )
  for (const button of geometry.buttons) {
    assert.ok(button.top >= 0 && button.bottom <= geometry.appBottom, JSON.stringify(geometry))
    assert.ok(
      button.left >= geometry.appLeft && button.right <= geometry.appRight,
      JSON.stringify(geometry),
    )
    assert.equal(button.ownsCentre, true, JSON.stringify(geometry))
  }
}

// Settings descriptions say what a section is in one line; the detail lives in
// the rows themselves. Re-scan keeps its key-import disclosure, because clicking
// it is the opt-in for that import (models-agents-list.ts, rescanAll).
describe('Settings section copy', () => {
  before(async () => {
    await browser.url('/?scenario=settings-footer')
    await $('.prompt-input').waitForExist({ timeout: 30_000 })
    await $('[aria-label="Settings"]').click()
  })

  beforeEach(async () => {
    // WDIO config hooks log resize failures without failing a Mocha case.
    // Own this dialog's viewport before checking copy or capturing its footer.
    await browser.setWindowSize(E2E_VIEWPORT.width, E2E_VIEWPORT.height)
    await assertSettingsCaptureFrame()
  })

  it('keeps General to one line per section', async () => {
    await $('#settings-dialog button[data-section="general"]').click()
    const fieldset = $('[data-testid="models-agents-fieldset"]')
    await fieldset.waitForDisplayed({ timeout: 15_000 })
    await expect(fieldset.$('.settings-fieldset-desc')).toHaveText(
      'Plans, agents and API keys Copse can use. Agents and model servers on this machine appear on their own. Re-scan also imports new API keys from your environment and shell startup files, without overwriting saved ones.',
    )
    await expect($('#settings-models-section > .settings-fieldset-desc')).toHaveText(
      'The chat model, and the models used for background tasks.',
    )
    await expect($('#settings-models-section select[name="model"] ~ .field-hint')).toHaveText(
      "Best value picks the model that gives the most for what it costs on your plans, and sends each turn to that model's provider. Pin one here or from the chat picker.",
    )
    await saveAppScreenshot('settings-general-copy.png', undefined, assertSettingsCaptureFrame)
  })

  it('keeps Customise to one line per section', async () => {
    await $('#settings-dialog button[data-section="customise"]').click()
    const section = $('.settings-section[data-section="customise"]')
    await section.waitForDisplayed({ timeout: 15_000 })
    await expect(section.$('.settings-section-desc')).toHaveText(
      'What Copse loads for this project. Edit the files to change it.',
    )
    await expect($('#sources-instructions-list')).toHaveText(
      'No instruction files yet. Add AGENTS.md to the project root.',
      { wait: 15_000 },
    )
    await expect(
      $('#sources-instructions-list').parentElement().$('.settings-fieldset-desc'),
    ).toHaveText('Added to the system prompt, in the order they load.')
    await expect($('#sources-agents-list').parentElement().$('.settings-fieldset-desc')).toHaveText(
      'Subagents from agents/ folders in .copse, .cursor and .claude. Project agents load once you trust the project.',
    )
    await expect($('#sources-skills-fieldset > .settings-fieldset-desc')).toHaveText(
      'Skills the agent can use. They refresh when Sources opens or you reload, and apply from the next turn.',
    )
    await saveAppScreenshot('settings-customise-copy.png', undefined, assertSettingsCaptureFrame)
  })
})
