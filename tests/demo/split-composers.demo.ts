import { $, browser, expect } from '@wdio/globals'
import { saveElementScreenshot, waitForSettledLayout } from '../e2e/helpers/screenshot.ts'

describe('Main and side composers in a split view', () => {
  it('keeps the two recipients and their actions reachable at both text sizes', async () => {
    await browser.url('/?scenario=side-chats')
    await $('.msg-side-chat-chip').click()
    await $('.side-chat-input').waitForDisplayed()
    await $('.prompt-input').click()
    await browser.keys('A main question')
    await $('.side-chat-input').setValue('A side question')
    for (const width of [1280, 960, 880, 800]) {
      await browser.setWindowSize(width, 680)
      for (const scale of [1, 1.5]) {
        await browser.execute((size) => {
          document.documentElement.style.setProperty('--ui-scale', String(size))
          window.dispatchEvent(new Event('resize'))
        }, scale)
        await waitForSettledLayout('#body')
        const blocked = await browser.execute(() => {
          const issues: string[] = []
          for (const selector of [
            '.side-chat-input',
            '.side-chat-send',
            '.attach-btn',
            '.submit-btn',
            '.prompt-input',
            '[data-action="promote-side-chat"]',
            '[data-action="archive-side-chat"]',
          ]) {
            const control = document.querySelector(selector)
            const pane = control
              ?.closest('.pane-chat,.side-chat-viewer-host')
              ?.getBoundingClientRect()
            const bounds = control?.getBoundingClientRect()
            if (
              !bounds ||
              !pane ||
              bounds.left < pane.left ||
              bounds.right > pane.right ||
              bounds.bottom > pane.bottom ||
              !control?.contains(
                document.elementFromPoint(
                  bounds.left + bounds.width / 2,
                  bounds.top + bounds.height / 2,
                ),
              )
            )
              issues.push(selector)
          }
          const attach = document.querySelector('.attach-btn')?.getBoundingClientRect()
          const send = document.querySelector('.submit-btn')?.getBoundingClientRect()
          if (!attach || !send || attach.right > send.left) issues.push('overlap')
          return issues
        })
        expect({ width, scale, blocked }).toEqual({ width, scale, blocked: [] })
      }
    }
    await saveElementScreenshot('#body', 'split-composers-large-text.png')
  })
})
