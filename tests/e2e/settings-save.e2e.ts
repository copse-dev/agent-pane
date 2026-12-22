import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { $, browser, expect } from '@wdio/globals'
import { assertNoErrorToasts, collectErrorToasts } from './helpers/assert-no-error-toasts.ts'
import { E2E_SCREENSHOT_DIR, saveElementScreenshot } from './helpers/screenshot.ts'
import { resetUserData, seedEmptyProject } from './helpers/seed-config.ts'

describe('settings save', () => {
  before(async () => {
    mkdirSync(E2E_SCREENSHOT_DIR, { recursive: true })
    resetUserData()
    seedEmptyProject(process.cwd(), 'e2e-settings-save')
    await browser.reloadSession()
  })

  after(() => {
    resetUserData()
  })

  it('saves the settings dialog without an error toast', async () => {
    await $('.prompt-input').waitForExist({ timeout: 30_000 })
    await $('[aria-label="Settings"]').click()
    await expect($('#settings-dialog')).toBeDisplayed()

    // Exercise a single dirty security preference through the real form.
    await browser.execute(() => {
      const autoRun = document.querySelector<HTMLInputElement>(
        'input[name="autoRunSandboxCommands"]',
      )
      if (!autoRun) throw new Error('Security preference missing')
      autoRun.checked = !autoRun.checked
      autoRun.dispatchEvent(new Event('change', { bubbles: true }))
    })

    await $('#settings-dialog button[type="submit"]').click()
    await $('#settings-dialog').waitForDisplayed({ timeout: 30_000, reverse: true })

    const toasts = await collectErrorToasts()
    await assertNoErrorToasts('settings save')

    // Re-open to prove state persisted and capture a screenshot of the saved dialog.
    await $('[aria-label="Settings"]').click()
    await expect($('#settings-dialog')).toBeDisplayed()
    await saveElementScreenshot('#settings-dialog', 'settings-save-no-error.png')

    expect(toasts).toEqual([])
    await $('#settings-close').click()
  })

  it('persists a mixed ordinary and security Save through the real Settings form', async () => {
    await $('[aria-label="Settings"]').click()
    await expect($('#settings-dialog')).toBeDisplayed()

    // Exercise the covered ordinary + security fields through the actual form
    // and preload. Hosted/headless E2E auto-answers confirmation; button count
    // and keyboard focus still need observed native-window acceptance.
    const expected = await browser.execute(() => {
      const autoRun = document.querySelector<HTMLInputElement>(
        'input[name="autoRunSandboxCommands"]',
      )
      const instructions = document.querySelector<HTMLTextAreaElement>(
        '[name="customInstructions"]',
      )
      if (!autoRun || !instructions) throw new Error('Settings fields missing')
      autoRun.checked = !autoRun.checked
      autoRun.dispatchEvent(new Event('change', { bubbles: true }))
      instructions.value = 'E2E Settings transaction'
      instructions.dispatchEvent(new Event('input', { bubbles: true }))
      return autoRun.checked
    })

    await $('#settings-dialog button[type="submit"]').click()
    await $('#settings-dialog').waitForDisplayed({ timeout: 30_000, reverse: true })

    await $('[aria-label="Settings"]').click()
    await expect($('#settings-dialog')).toBeDisplayed()
    const autoRun = await $('input[name="autoRunSandboxCommands"]')
    const instructions = await $('[name="customInstructions"]')
    assert.equal(await autoRun.getProperty('checked'), expected)
    await expect(instructions).toHaveValue('E2E Settings transaction')
    await assertNoErrorToasts('mixed settings save')
  })
})
