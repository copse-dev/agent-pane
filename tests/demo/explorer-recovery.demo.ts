import { $, browser, expect } from '@wdio/globals'
import { saveAppScreenshot } from '../e2e/helpers/screenshot.ts'

describe('Explorer recovery', () => {
  it('retries a failed folder and keeps selection on the open file after a read error', async () => {
    await browser.url('/?scenario=thread-context')
    await $('.prompt-input').waitForExist()
    await browser.execute(() => {
      let reads = 0
      const list = window.api.fs.listDir
      window.api.fs.listDir = async (project, thread, path): ReturnType<typeof list> => {
        if (path !== 'src') return list(project, thread, path)
        if (++reads === 1) throw new Error('Folder temporarily unavailable.')
        return [{ name: 'guide.md', isDir: false }]
      }
      window.api.fs.readFile = async (_project, _thread, path): Promise<string> => {
        if (path === 'src/guide.md')
          throw new Error("Error invoking remote method 'fs:read-file': Error: File moved.")
        return '{"name":"widgets"}'
      }
    })
    if (!(await $('.file-tree').isDisplayed()))
      await $('.titlebar-btn[aria-label="Toggle right panel"]').click()
    const current = '.tree-row[title="package.json"]'
    const folder = '.tree-row[title="src"]'
    const guide = '.tree-row[title="src/guide.md"]'
    await $(current).click()
    await expect($(current)).toHaveAttribute('aria-selected', 'true')
    await $(folder).click()
    await expect($('.tree-children .sidebar-empty')).toHaveText('Folder temporarily unavailable.')
    await browser.keys('ArrowLeft')
    await expect($(folder)).toHaveAttribute('aria-expanded', 'false')
    await browser.keys('ArrowRight')
    await $(guide).waitForDisplayed()
    await browser.keys('ArrowRight')
    await expect($(guide)).toBeFocused()
    await browser.keys('Enter')
    await expect($('#toast-host')).toHaveText(
      expect.stringContaining('Could not open src/guide.md: File moved.'),
    )
    await expect($(current)).toHaveAttribute('aria-selected', 'true')
    await expect($(guide)).toHaveAttribute('aria-selected', 'false')
    await saveAppScreenshot('explorer-read-failure.png')
    await browser.keys('ArrowLeft')
    await expect($(folder)).toBeFocused()
    await browser.keys('End')
    await expect($(current)).toBeFocused()
    await browser.keys('Home')
    await expect($(folder)).toBeFocused()
  })
})
