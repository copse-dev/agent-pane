import { $, browser, expect } from '@wdio/globals'
import { resetUserData, seedStableWorkspace, writeSeedConfig } from './helpers/seed-config.ts'
import { saveAppScreenshot } from './helpers/screenshot.ts'

const PROJECT_ID = 'e2e-composer-reload-project'
const THREAD_ID = 'e2e-composer-reload-thread'
const SAVED_DRAFT = 'Plan a small reading list.'
const EDITED_DRAFT = `${SAVED_DRAFT} Keep the final edit after reloading.`

describe('composer draft on window reload', () => {
  before(async () => {
    resetUserData()
    const now = Date.now()
    writeSeedConfig({
      projects: [{ id: PROJECT_ID, path: seedStableWorkspace(), name: 'workspace' }],
      activeProjectId: PROJECT_ID,
      activeThreadId: THREAD_ID,
      [`threads:${PROJECT_ID}`]: [
        {
          id: THREAD_ID,
          title: 'Reading list draft',
          status: 'idle',
          draftPrompt: SAVED_DRAFT,
          messages: [],
          usage: { inputTokens: 0, outputTokens: 0 },
          createdAt: now,
          updatedAt: now,
        },
      ],
    })
    await browser.reloadSession()
    await expect($('.prompt-input')).toHaveText(SAVED_DRAFT)
  })

  after(() => {
    resetUserData()
  })

  it('keeps the final edit when reloading before the draft debounce finishes', async () => {
    await browser.execute((draft) => {
      const composer = document.querySelector('.prompt-input')
      if (!(composer instanceof HTMLElement)) throw new Error('.prompt-input not found')
      composer.focus()
      composer.textContent = draft

      // Keep timers scheduled by this input pending until navigation discards the
      // old document. This ensures slow WebDriver or navigation cannot let the
      // draft debounce save the edit before the real pagehide handler runs.
      const pageWindow: Window = window
      const nativeSetTimeout = pageWindow.setTimeout.bind(pageWindow)
      pageWindow.setTimeout = (
        handler: TimerHandler,
        _delay?: number,
        ...args: unknown[]
      ): number => nativeSetTimeout(handler, 2_147_483_647, ...args)
      try {
        composer.dispatchEvent(new Event('input', { bubbles: true }))
      } finally {
        pageWindow.setTimeout = nativeSetTimeout
      }
      document.documentElement.dataset['composerReloadPending'] = 'true'
      window.location.reload()
    }, EDITED_DRAFT)
    // Do not accept the edited DOM in the old document while reload is pending.
    await browser.waitUntil(
      async () =>
        await browser.execute(() => {
          const root = document.querySelector('html')
          return root !== null && !root.dataset['composerReloadPending']
        }),
      { timeoutMsg: 'The composer document did not reload' },
    )
    await expect($('.prompt-input')).toHaveText(EDITED_DRAFT)
    await expect($('.chat-row.selected .chat-title')).toHaveText('Reading list draft')
    await saveAppScreenshot('composer-reload-draft.png')
  })
})
