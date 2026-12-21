import { $, browser, expect } from '@wdio/globals'
import { saveAppScreenshot } from '../e2e/helpers/screenshot.ts'
import { pinDemoClock } from './helpers/fixed-clock.ts'

describe('Sidebar navigation', () => {
  before(async () => {
    await pinDemoClock()
  })
  it('opens a match in another project using only the keyboard', async () => {
    await browser.url('/?scenario=sidebar-other-projects')
    const search = $('.projects-search-input')
    await search.waitForDisplayed()
    await search.setValue('pagination')
    const row = $('.thread-filter-results .chat-row')
    await expect(row.$('.chat-title')).toHaveText('Add pagination to the list endpoint')
    await expect(row.$('.chat-thread-owner')).toHaveText('· api-server')
    await browser.keys('ArrowDown')
    await expect(row.$('.chat-title')).toBeFocused()
    await saveAppScreenshot('sidebar-keyboard-results.png')
    await browser.keys('Escape')
    await expect(search).toHaveValue('')
    await search.setValue('pagination')
    await browser.keys('ArrowDown')
    await browser.keys('Enter')
    await expect($('.workspace-name')).toHaveText('api-server')
    await expect($('.chat-row.selected .chat-title')).toHaveText(
      'Add pagination to the list endpoint',
    )
  })
  it('keeps attachment-only drafts out of a fresh composer', async () => {
    await browser.url('/?scenario=activity-home')
    await $('.prompt-input').waitForDisplayed()
    await browser.execute(() => {
      const input = document.querySelector<HTMLInputElement>('.attach-file-input')
      if (!input) throw new Error('Missing attachment picker')
      const transfer = new DataTransfer()
      transfer.items.add(new File(['demo text'], 'example.txt', { type: 'text/plain' }))
      input.files = transfer.files
      input.dispatchEvent(new Event('change', { bubbles: true }))
    })
    const chip = $('#input-bar .attachment-chip')
    await expect(chip).toBeDisplayed()
    await expect($('.chat-row.selected .chat-draft')).toBeDisplayed()
    await browser.execute(() => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 't', metaKey: true, bubbles: true }),
      )
    })
    await expect(chip).not.toExist()
    const original = $('.chat-row[data-thread-id="demo-activity-home-new"]')
    await expect(original.$('.chat-draft')).toBeDisplayed()
    await original.$('.chat-title').click()
    await expect(chip).toHaveText('example.txt')
    await saveAppScreenshot('sidebar-attachment-only.png')
    await chip.$('button').click()
    await expect($('.chat-draft')).not.toExist()
  })

  it('resumes a draft after leaving and returning to a project', async () => {
    await browser.url('/?scenario=activity-home')
    const prompt = $('.prompt-input')
    await prompt.waitForDisplayed()
    await prompt.setValue('Keep this private')
    const draft = $('.chat-row:has(.chat-draft)')
    await draft.waitForExist()
    for (const name of ['docs-site', 'copse-demo']) {
      await $('.workspace-name').click()
      await $('.context-menu-item-label=' + name).click()
      await expect($('.workspace-name')).toHaveText(name)
    }
    await expect(prompt).toHaveText('')
    await expect(draft).not.toHaveText(expect.stringContaining('Keep this private'))
    await expect(draft.$('.chat-draft')).toHaveText(expect.stringContaining('Draft'))
    await prompt.setValue('Another draft')
    await browser.waitUntil(async () =>
      browser.execute(
        () =>
          new Set([...document.querySelectorAll('.chat-draft')].map((b) => b.textContent)).size ===
          2,
      ),
    )
    await saveAppScreenshot('sidebar-distinguish-drafts.png')
    await prompt.click()
    await browser.keys('End')
    for (const _char of 'Another draft') await browser.keys('Backspace')
    await expect(prompt).toHaveText('')
    await saveAppScreenshot('sidebar-resume-draft.png')
    await draft.$('.chat-title').click()
    await expect(prompt).toHaveText('Keep this private')
    await prompt.click()
    await browser.keys('End')
    for (const _char of 'Keep this private') await browser.keys('Backspace')
    await expect(prompt).toHaveText('')
    await expect($('.chat-draft')).not.toExist()
  })
})
