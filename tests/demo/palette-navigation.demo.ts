import { $, browser, expect } from '@wdio/globals'
import { saveElementScreenshot } from '../e2e/helpers/screenshot.ts'

describe('Keyboard selection in the command palette', () => {
  it('keeps the chosen Review destination as late thread results arrive', async () => {
    await browser.url('/?scenario=thread-context')
    await $('.prompt-input').waitForExist()
    await browser.execute(() => {
      const catalog = window.api.threads.catalog
      window.api.threads.catalog = async (id): ReturnType<typeof catalog> => {
        await new Promise<void>((resolve) => {
          window.addEventListener(
            'release-catalog',
            () => {
              resolve()
            },
            { once: true },
          )
        })
        const hits = await catalog(id)
        return hits.map((hit) => ({ ...hit, title: 'Review branch' }))
      }
      document.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'k',
          metaKey: true,
          ctrlKey: true,
          shiftKey: true,
          bubbles: true,
        }),
      )
    })
    await $('.command-palette-input').setValue('review')
    await browser.keys('ArrowDown')
    const selected = $('.command-palette-item[aria-selected="true"] .command-palette-name')
    await expect(selected).toHaveText('Review: Pull requests')
    await browser.execute(() => {
      window.dispatchEvent(new Event('release-catalog'))
    })
    await $('.command-palette-item-thread').waitForDisplayed()
    await expect($('.command-palette-item.selected .command-palette-name')).toHaveText(
      'Review: Pull requests',
    )
    await saveElementScreenshot('#command-palette-dialog', 'palette-late-catalog.png')
  })
})
