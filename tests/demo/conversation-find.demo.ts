import { $, browser, expect } from '@wdio/globals'
import { saveElementScreenshot } from '../e2e/helpers/screenshot.ts'

describe('Find in a split conversation', () => {
  it('keeps the query visible, ignores action labels and returns to the draft insertion point', async () => {
    await browser.setWindowSize(960, 680)
    await browser.url('/?scenario=side-chats')
    await $('.msg-side-chat-chip').click()
    await $('.side-chat-input').waitForDisplayed()
    await browser.execute(() => {
      document.documentElement.style.setProperty('--ui-scale', '1.5')
      window.dispatchEvent(new Event('resize'))
    })
    const composer = $('.prompt-input')
    await composer.click()
    await browser.keys('both ends')
    await browser.keys(Array<string>(5).fill('ArrowLeft'))
    await browser.execute(() => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'f', metaKey: true, ctrlKey: true, bubbles: true }),
      )
    })
    const input = $('.chat-search-input')
    await input.setValue('Copy')
    await expect($('.chat-search-count')).toHaveText('No matches')
    await expect($('.chat-search-nav')).not.toBeEnabled()
    await input.setValue('mermaid')
    await expect($('.chat-search-count')).toHaveText('1/2')
    await browser.keys('Enter')
    await expect($('.chat-search-count')).toHaveText('2/2')
    expect(
      await browser.execute(() => {
        const pane = document.querySelector('.pane-chat')?.getBoundingClientRect()
        const bar = document.querySelector('.chat-search')?.getBoundingClientRect()
        const field = document.querySelector('.chat-search-input')?.getBoundingClientRect()
        const transcript = document.querySelector('.messages-list')?.getBoundingClientRect()
        return !!(
          pane &&
          bar &&
          field &&
          transcript &&
          field.width > 100 &&
          bar.left >= pane.left &&
          bar.right <= pane.right &&
          bar.bottom <= transcript.top
        )
      }),
    ).toBe(true)
    await browser.waitUntil(
      async () =>
        browser.execute(() => {
          const match = [...(CSS.highlights.get('chat-search-current') ?? [])][0]
          const viewport = document.querySelector('.messages-list')?.getBoundingClientRect()
          const line = match instanceof Range ? match.getClientRects()[0] : undefined
          return !!(viewport && line && line.top >= viewport.top && line.bottom <= viewport.bottom)
        }),
      { timeoutMsg: 'the active word must be visible, even within a very long paragraph' },
    )
    await saveElementScreenshot('#pane-chat', 'conversation-find-split.png')
    await browser.keys('Escape')
    await expect(composer).toBeFocused()
    await browser.keys(' middle')
    await expect(composer).toHaveText('both middle ends')
  })
})
