import { $, browser, expect } from '@wdio/globals'
import { saveElementScreenshot } from '../e2e/helpers/screenshot.ts'

describe('Side chat recipients and recovery', () => {
  it('keeps drafts with their recipients and opens archived siblings for restore', async () => {
    await browser.url('/?scenario=side-chats')
    await $('.msg-side-chat-chip').click()
    const input = $('.side-chat-input')
    const first = $('.side-chat-row[data-side-chat-id="sc-side-1"]')
    await input.setValue('Why does the original test fail?')
    await $('.side-chat-new-btn').click()
    await $('.side-chat-suggestion').waitForDisplayed()
    await expect(input).toHaveValue('')
    await expect(first.$('.side-chat-chip')).toHaveText('Draft')
    await saveElementScreenshot('#body', 'side-chat-draft-owner.png')
    await input.setValue('A different question')
    await $('.side-chat-row[data-archived="true"]').click()
    await expect(input).not.toBeEnabled()
    await expect(input).toHaveValue('')
    const restore = $('[data-action="restore-side-chat"]')
    await expect(restore).toBeDisplayed()
    await saveElementScreenshot('#pane-files', 'side-chat-archived-selection.png')
    await restore.click()
    await expect(input).toBeEnabled()
    await first.click()
    await expect(input).toHaveValue('Why does the original test fail?')
    await $('.side-chat-send').click()
    await expect(input).toHaveValue('')
    await $('.side-chat-row:not([data-side-chat-id="sc-side-1"]) .side-chat-chip').click()
    await expect(input).toHaveValue('A different question')
    await first.click()
    await expect(input).toHaveValue('')
  })

  it('retries a failed read before allowing promotion', async () => {
    await browser.url('/?scenario=side-chats-restored')
    await $('.msg-side-chat-chip').waitForDisplayed()
    await browser.execute(() => {
      const load = window.api.threads.loadMessages
      window.api.threads.loadMessages = async (): ReturnType<
        typeof window.api.threads.loadMessages
      > => {
        window.api.threads.loadMessages = load
        throw new Error('Temporary read failure')
      }
    })
    await $('.msg-side-chat-chip').click()
    const reload = $('[data-side-chat-loading] button')
    await expect(reload).toHaveText('Reload messages')
    await expect($('[data-action="promote-side-chat"]')).not.toBeEnabled()
    await saveElementScreenshot('#pane-files', 'side-chat-reload.png')
    await reload.click()
    await expect($('.side-chat-msg.is-assistant code')).toHaveText('waitForExist')
    await expect($('[data-action="promote-side-chat"]')).toBeEnabled()
  })
})
