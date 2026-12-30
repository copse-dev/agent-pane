import { $, $$, browser, expect } from '@wdio/globals'
import type { ExternalSessionImportResult, ExternalSessionList } from '@shared/types'
import { saveElementScreenshot } from '../e2e/helpers/screenshot.ts'

describe('Session import recovery', () => {
  it('retries the scan, locks the selection while importing and retries only failures', async () => {
    await browser.url('/?scenario=thread-context')
    await $('.prompt-input').waitForExist()
    await browser.execute(() => {
      let scans = 0
      window.api.threads.listExternalSessions = async (): Promise<ExternalSessionList> => {
        if (++scans === 1) throw new Error('The session folder is unavailable.')
        return {
          sourcesFound: ['codex'],
          sessions: [
            'Docs',
            'Build',
            ...Array.from({ length: 22 }, (_, i) => 'Review design ' + String(i + 1)),
          ].map((key) => ({
            key,
            title: key,
            source: 'codex',
            relativeCwd: '',
            startedAt: Date.now(),
            updatedAt: Date.now(),
          })),
        }
      }
      window.api.threads.importExternalSessions = async (
        _project,
        keys,
      ): Promise<ExternalSessionImportResult> => {
        if (keys.length === 2)
          await new Promise<void>((resolve) => {
            document.addEventListener(
              'finish-import',
              () => {
                resolve()
              },
              { once: true },
            )
          })
        return {
          imported: [],
          alreadyImported: keys
            .filter((key) => key === 'Docs')
            .map((key) => ({ key, threadId: 'existing' })),
          failed: keys.includes('Build')
            ? [
                {
                  key: 'Build',
                  reason: keys.length === 2 ? 'No conversation found.' : 'Still unavailable.',
                },
              ]
            : [],
        }
      }
    })
    await $('.project-entry').moveTo()
    await $('.project-menu-btn').click()
    await $('.context-menu-item=Import sessions…').click()
    await expect($('.import-sessions-empty')).toHaveText('The session folder is unavailable.')
    await $('.import-sessions-body button').click()
    await $('[data-key="Docs"] .import-session-check').click()
    await $('[data-key="Build"] .import-session-check').click()
    await $('.import-sessions-confirm').click()
    await expect($('.import-session-check')).toBeDisabled()
    await expect($('.import-sessions-confirm')).toBeDisabled()
    await browser.execute(() => {
      document.dispatchEvent(new Event('finish-import'))
    })
    await expect($('.import-session-error')).toHaveText('No conversation found.')
    await expect($$('.import-session-check')).toBeElementsArrayOfSize(23)
    await expect($$('.import-session-check:checked')).toBeElementsArrayOfSize(1)
    await expect($('[data-key="Build"] .import-session-check')).toBeSelected()
    await expect($('.import-session-open')).toBeDisplayed()
    await expect($('.import-sessions-confirm')).toHaveText('Import 1 session')
    await saveElementScreenshot('#import-sessions-dialog', 'import-sessions-retry.png')
    await $('.import-sessions-confirm').click()
    await expect($('.import-session-error')).toHaveText('Still unavailable.')
    await browser.setWindowSize(880, 600)
    await browser.execute(() => {
      document.documentElement.style.setProperty('--ui-scale', '1.5')
      document.documentElement.dataset['theme'] = 'light'
      window.dispatchEvent(new Event('resize'))
    })

    expect(
      await browser.execute(() => {
        const action = document.querySelector('.import-sessions-confirm')
        if (!action) return false
        const rect = action.getBoundingClientRect()
        return action.contains(
          document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2),
        )
      }),
    ).toBe(true)
    await saveElementScreenshot('#import-sessions-dialog', 'import-sessions-large-text.png', {
      frameSize: { width: 880, height: 600 },
    })
    await browser.keys('Escape')
  })
})
