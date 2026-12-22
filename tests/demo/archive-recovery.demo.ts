import { $, $$, browser, expect } from '@wdio/globals'
import { saveElementScreenshot } from '../e2e/helpers/screenshot.ts'

describe('Archived threads', () => {
  it('keeps partial results, filters locally and retries the missing project', async () => {
    await browser.url('/?scenario=sidebar-other-projects')
    await $('.chat-row[data-thread-id="demo-other-projects-api-0"]').waitForExist()
    await browser.execute(() => {
      let reads = 0
      window.api.threads.archiveState = async (
        id,
      ): ReturnType<typeof window.api.threads.archiveState> => {
        document.body.dataset['archiveReads'] = String(++reads)
        if (reads === 2) throw new Error('Project offline')
        return {
          archived: [
            {
              id,
              title: reads === 4 ? 'Recovered work' : 'Finished work',
              archivedAt: reads,
              status: 'idle',
              messages: [],
              usage: { inputTokens: 0, outputTokens: 0 },
              createdAt: 1,
              updatedAt: 2,
            },
          ],
          review: [],
        }
      }
    })
    await $('.projects-filter-btn').click()
    await $('.context-menu-item-label=Archived').click()
    await expect($$('.archived-thread-row')).toBeElementsArrayOfSize(2)
    await expect($('.projects-sort-btn')).not.toBeDisplayed()
    await expect($('.projects-filter-label')).toHaveText('Archived · All projects')
    const retry = $('.archived-threads .sidebar-empty button')
    await expect(retry).toHaveText('Retry')
    await saveElementScreenshot('#pane-projects', 'archive-project-retry.png')
    const input = $('.projects-search-input')
    await input.setValue('recovered')
    await expect($('.archived-threads')).toHaveText(
      expect.stringContaining('No archived threads match'),
    )
    await expect($('body')).toHaveAttribute('data-archive-reads', '3')
    await retry.click()
    await expect($('body')).toHaveAttribute('data-archive-reads', '4')
    await expect($('.archived-thread-title')).toHaveText('Recovered work')
    await expect($('.archived-thread-row button')).toBeEnabled()
    await saveElementScreenshot('#pane-projects', 'archive-project-filtered.png')
  })
})
