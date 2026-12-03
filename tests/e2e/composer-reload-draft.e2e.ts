import { $, browser, expect } from '@wdio/globals'
import { resetUserData, seedStableWorkspace, writeSeedConfig } from './helpers/seed-config.ts'
import { setComposerValue } from './helpers/composer.ts'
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
    await setComposerValue(EDITED_DRAFT)
    await browser.refresh()
    await expect($('.prompt-input')).toHaveText(EDITED_DRAFT)
    await expect($('.chat-row.selected .chat-title')).toHaveText('Reading list draft')
    await saveAppScreenshot('composer-reload-draft.png')
  })
})
