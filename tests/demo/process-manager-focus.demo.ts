import { $, browser, expect } from '@wdio/globals'
import type { ProcessManagerSnapshot } from '@shared/types/process-manager.ts'
import { saveElementScreenshot } from '../e2e/helpers/screenshot.ts'

describe('Process Manager keyboard navigation', () => {
  it('keeps actions focused across reordering and falls back to the group on process replacement', async () => {
    await browser.url('/')
    await $('.prompt-input').waitForExist()
    await browser.execute(() => {
      let reordered = false
      let replaced = false
      document.addEventListener('reorder', () => {
        reordered = true
      })
      document.addEventListener('replace-process', () => {
        replaced = true
      })
      window.api.processManager.snapshot = async (): Promise<ProcessManagerSnapshot> => ({
        sampledAt: Date.now(),
        processes: [42, 43].map((pid) => ({
          pid,
          startedAt: replaced ? 2 : 1,
          label: 'Terminal',
          type: 'Terminal',
          threadId: null,
          managed: { kind: 'terminal', id: String(pid) },
          cpuPercent: pid === 42 ? (reordered ? 0 : 3) : 1,
          memoryMiB: 2,
        })),
      })
    })
    await browser.keys(['Control', 'Shift', 'p'])
    const toggle = '.process-manager-group-toggle'
    await $(toggle).click()
    await browser.keys('Tab')
    const actions = 'tr[data-pid="42"] .process-manager-actions-button'
    await expect($(actions)).toBeFocused()
    await browser.execute(() => {
      document.dispatchEvent(new Event('reorder'))
    })
    await expect($('.process-manager-process')).toHaveAttribute('data-pid', '43')
    await expect($(actions)).toBeFocused()
    await saveElementScreenshot('#process-manager-dialog', 'process-manager-focus.png')
    await browser.execute(() => {
      document.dispatchEvent(new Event('replace-process'))
    })
    await expect($(toggle)).toBeFocused()
  })
})
