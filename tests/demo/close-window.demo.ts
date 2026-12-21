import { $, browser, expect } from '@wdio/globals'
import { saveElementScreenshot } from '../e2e/helpers/screenshot.ts'

describe('Window close shortcut', () => {
  it('defers to the host outside dialogs without starting a thread deletion', async () => {
    await browser.url('/?scenario=thread-context')
    await $('.prompt-input').waitForExist()
    const allowed = await browser.execute(() =>
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'w', metaKey: true, cancelable: true, bubbles: true }),
      ),
    )
    expect(allowed).toBe(true)
    await expect($('#confirm-dialog')).not.toBeDisplayed()
    await browser.execute(() => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: '/', metaKey: true, bubbles: true }),
      )
    })
    const help = $('#keyboard-shortcuts-dialog')
    await expect(help).toBeDisplayed()
    expect(await help.getText()).not.toContain('Close thread')
    const guarded = await browser.execute(() =>
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'w', metaKey: true, cancelable: true, bubbles: true }),
      ),
    )
    expect(guarded).toBe(false)
    await saveElementScreenshot('#keyboard-shortcuts-dialog', 'shortcut-window-help.png')
  })
})
