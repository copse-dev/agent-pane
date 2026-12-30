import { $, browser, expect } from '@wdio/globals'
import { saveElementScreenshot } from '../e2e/helpers/screenshot.ts'

describe('First-run setup', () => {
  it('keeps a refused key visible and lets the user retry', async () => {
    await browser.url('/?scenario=settings-footer')
    await $('.prompt-input').waitForExist()
    await browser.execute(() => {
      window.api.settings.setKey = async (): ReturnType<typeof window.api.settings.setKey> => ({
        ok: false,
        reason: 'plaintext-storage-disabled',
      })
      const dialog = document.querySelector<HTMLDialogElement>('#onboarding-dialog')
      dialog?.showModal()
      dialog?.dispatchEvent(new Event('onboarding-open'))
    })
    const panel = $('#onboarding-fallback-panel')
    await panel.waitForDisplayed()
    await panel.$('.provider-chip[data-provider="anthropic"]').click()
    const field = panel.$('input[type="password"]')
    await field.setValue('synthetic-demo-value')
    await $('#onboarding-finish').click()
    await expect($('#onboarding-save-error')).toBeDisplayed()
    await expect($('#onboarding-finish')).toHaveText('Retry')
    await expect(field).toBeFocused()
    await saveElementScreenshot('#onboarding-dialog', 'onboarding-save-recovery.png')
    await browser.execute(() => {
      window.api.settings.setKey = async (): ReturnType<typeof window.api.settings.setKey> => ({
        ok: true,
      })
    })
    await $('#onboarding-finish').click()
    await expect($('#onboarding-dialog')).not.toBeDisplayed()
  })
})
