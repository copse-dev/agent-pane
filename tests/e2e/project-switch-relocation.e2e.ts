import assert from 'node:assert/strict'
import { mkdirSync, realpathSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { $, $$, browser, expect } from '@wdio/globals'
import type { Thread } from '@shared/types'
import { collectErrorToasts } from './helpers/assert-no-error-toasts.ts'
import { parkPointer, saveElementScreenshot } from './helpers/screenshot.ts'
import {
  resetUserData,
  seedE2eViewport,
  seedStableWorkspace,
  writeSeedConfig,
} from './helpers/seed-config.ts'

const message = 'Could not open project: The folder is missing. Relocate it from the sidebar.'

function thread(id: string, title: string): Thread {
  return {
    id,
    title,
    status: 'idle',
    draftPrompt: 'Continue ' + title,
    messages: [{ id: id + '-message', role: 'user', content: title, toolCalls: [], createdAt: 1 }],
    createdAt: 1,
    updatedAt: 1,
    usage: { inputTokens: 0, outputTokens: 0 },
  }
}

describe('a resident project whose folder moved', () => {
  after(() => {
    resetUserData()
  })

  it('shows one relocation notice and keeps the outgoing chat and draft after restart', async () => {
    process.env['COPSE_PANEL_MOCK_LLM'] = '1'
    resetUserData()
    const root = seedStableWorkspace()
    const target = join(root, 'temporary-project')
    mkdirSync(target)
    writeSeedConfig({
      projects: [
        { id: 'alpha', path: root, name: 'Alpha' },
        { id: 'beta', path: target, name: 'Beta' },
      ],
      activeProjectId: 'alpha',
      activeThreadId: 'plan',
      'threads:alpha': [thread('plan', 'the plan')],
      'threads:beta': [thread('notes', 'the notes')],
    })
    seedE2eViewport({ width: 1280, height: 800 }, { theme: 'dark' })
    await browser.reloadSession()
    const checkAlpha = async (): Promise<void> => {
      await expect($('.chat-row.selected')).toHaveAttribute('data-thread-id', 'plan')
      await expect($('.msg-user .message-text')).toHaveText('the plan')
      await expect($('.prompt-input')).toHaveText('Continue the plan')
      assert.equal(await browser.execute(() => window.api.workspace.get()), realpathSync(root))
    }
    await checkAlpha()

    // Warm Beta so the composer requests workspace reads before opening it settles.
    await $('[data-project-id="beta"] .project-row').click()
    await expect($('.msg-user .message-text')).toHaveText('the notes')
    assert.equal(await browser.execute(() => window.api.workspace.get()), realpathSync(target))
    await $('[data-project-id="alpha"] .project-row').click()
    await checkAlpha()
    renameSync(target, join(root, 'relocated-project'))

    await $('[data-project-id="beta"] .project-row').click()
    await $('[data-project-id="beta"] .project-row.missing').waitForDisplayed()
    await expect($('.toast-error')).toHaveText(message)
    assert.equal(await $$('.toast-error').length, 1)
    await parkPointer()
    await saveElementScreenshot('.toast-error', 'project-switch-relocation-notice.png')
    await checkAlpha()
    assert.deepEqual(await collectErrorToasts(), [message])

    await browser.reloadSession()
    await checkAlpha()
    await expect($('[data-project-id="beta"] .project-row.missing')).toBeDisplayed()
    assert.deepEqual(await collectErrorToasts(), [])
  })
})
