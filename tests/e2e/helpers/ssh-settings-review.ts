import { $, $$, browser, expect } from '@wdio/globals'
import { saveElementScreenshot } from './screenshot.ts'

/** Real main-owned decision. The chat document cannot answer for this view. */
export async function reviewSshSetting(
  kind: 'enable' | 'alias',
  decision: 'approve' | 'escape',
  capture?: string,
): Promise<void> {
  const owner = await browser.getWindowHandle()
  await browser.waitUntil(async () => (await browser.getWindowHandles()).length === 2, {
    timeout: 10_000,
    timeoutMsg: 'Expected exactly one protected SSH setting decision',
  })
  await expect($('.ssh-consent')).not.toBeExisting()
  const child = (await browser.getWindowHandles()).find((handle) => handle !== owner)
  if (!child) throw new Error('SSH setting review missing')
  await browser.switchToWindow(child)
  try {
    const enabling = kind === 'enable'
    await expect($('#confirmation-title')).toHaveText(
      enabling ? 'Turn on SSH workspaces?' : 'Save SSH machine?',
    )
    await expect($('#confirmation-detail')).toHaveText(
      expect.stringContaining(enabling ? 'no sandbox' : 'SSH host: "studio"'),
    )
    await expect($('#confirmation-deny')).toBeDisplayed()
    await expect($$('#confirmation-choices button')).toBeElementsArrayOfSize(1)
    const approve = $('#confirmation-choices button')
    await expect(approve).toHaveText(enabling ? 'Turn on SSH workspaces' : 'Save machine')
    await approve.waitForEnabled()
    if (capture) await saveElementScreenshot('main[role="dialog"]', capture, { frame: 'document' })
    if (decision === 'escape') await browser.keys('Escape')
    else await approve.click()
  } finally {
    await browser.switchToWindow(owner)
  }
  await browser.waitUntil(async () => (await browser.getWindowHandles()).length === 1)
}
