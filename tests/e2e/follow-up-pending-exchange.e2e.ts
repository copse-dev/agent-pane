import { $, browser, expect } from '@wdio/globals'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resetUserData, writeSeedConfig, writeSettings } from './helpers/seed-config.ts'
import { saveAppScreenshot } from './helpers/screenshot.ts'
import { removeE2eTree } from './helpers/remove-tree.ts'

describe('follow-up suggestions while a prompt awaits its reply', () => {
  let workspace = ''

  before(async () => {
    resetUserData()
    workspace = mkdtempSync(join(tmpdir(), 'copse-pending-exchange-'))
    const now = Date.now()
    writeSeedConfig({
      projects: [{ id: 'pending-project', path: workspace, name: 'Reading list' }],
      activeProjectId: 'pending-project',
      expandedProjectId: 'pending-project',
      activeThreadId: 'pending-thread',
      'threads:pending-project': [
        {
          id: 'pending-thread',
          title: 'Reading list steps',
          status: 'idle',
          createdAt: now,
          updatedAt: now,
          messages: [
            { id: 'first-user', role: 'user', content: 'What is the first step?', createdAt: now },
            {
              id: 'first-answer',
              role: 'assistant',
              content: 'Add a book to the list.',
              createdAt: now,
            },
            { id: 'pending-user', role: 'user', content: 'What comes next?', createdAt: now },
          ],
        },
      ],
    })
    // The real suggestion IPC returns the existing deterministic demo set if
    // asked. The renderer must not ask using a new question and an older reply.
    writeSettings({ mockFollowUps: true, nextStepSuggestionEnabled: false })
    await browser.reloadSession()
  })

  after(() => {
    resetUserData()
    if (workspace) removeE2eTree(workspace)
  })

  it('keeps the incomplete exchange visible without suggesting actions for a mismatched pair', async () => {
    await $('.prompt-input').waitForDisplayed({ timeout: 30_000 })
    await expect($('.messages-list')).toHaveText('Add a book to the list.', { containing: true })
    await expect($('.messages-list')).toHaveText('What comes next?', { containing: true })
    await expect($('.follow-up-suggestions')).not.toBeDisplayed({ wait: 2000 })
    await saveAppScreenshot('follow-up-pending-exchange.png')
  })
})
