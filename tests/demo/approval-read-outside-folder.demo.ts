import { $, browser, expect } from '@wdio/globals'
import { saveElementScreenshot } from '../e2e/helpers/screenshot.ts'

describe('read-outside approval for a folder the project may keep', () => {
  it('keeps the chat grant primary and offers the project grant as an unticked box', async () => {
    await browser.url('/?scenario=approval-read-outside-folder')
    const dialog = $('#approval-dialog')
    await dialog.waitForDisplayed()
    await expect(dialog.$('.approval-heading')).toHaveText(
      'Allow read access outside of the project?',
    )
    await expect(dialog.$('.approval-approve')).toHaveText('Allow reads for this chat')
    const keep = dialog.$('.approval-turn-tree')
    await expect(keep).toBeDisplayed()
    await expect(keep).toHaveText('Keep this folder readable in every chat in this project')
    await expect(dialog.$('.approval-turn-tree-input')).not.toBeSelected()
    await expect(dialog.$('.approval-footer')).toHaveText(
      expect.stringContaining('whichever approve button you press'),
    )
    await saveElementScreenshot('#approval-dialog', 'approval-read-outside-folder.png')
  })
})
