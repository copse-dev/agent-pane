import { $, browser, expect } from '@wdio/globals'
import { saveElementScreenshot } from '../e2e/helpers/screenshot.ts'

describe('Quick Open', () => {
  it('retries an unavailable index and only opens the current match on fast Enter', async () => {
    await browser.url('/?scenario=thread-context')
    await $('.prompt-input').waitForExist()
    await browser.execute(() => {
      const query = window.api.index.query
      window.api.index.query = async (): Promise<string[]> => {
        window.api.index.query = query
        throw new Error('Unavailable')
      }
      window.api.fs.readFile = async (_projectId, _threadId, path): Promise<string> => {
        document.body.dataset['openedPath'] = path
        return 'demo'
      }
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'p', metaKey: true, ctrlKey: true, bubbles: true }),
      )
    })
    const dialog = $('#file-search-dialog')
    await expect($('.file-search-empty')).toHaveText(
      expect.stringContaining('Couldn’t search files'),
    )
    await saveElementScreenshot('#file-search-dialog', 'quick-open-index-retry.png')
    await $('.file-search-empty button').click()
    await expect($('.file-search-item[aria-selected="true"] .file-search-name')).toHaveText(
      'main.ts',
    )
    await expect($('.file-search-input')).toBeFocused()
    await browser.execute(() => {
      const input = document.querySelector<HTMLInputElement>('.file-search-input')
      if (!input) throw new Error('Missing file search')
      input.value = 'package.json'
      input.dispatchEvent(new Event('input', { bubbles: true }))
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    await expect(dialog).not.toBeDisplayed()
    await expect($('body')).toHaveAttribute('data-opened-path', 'package.json')
  })
})
