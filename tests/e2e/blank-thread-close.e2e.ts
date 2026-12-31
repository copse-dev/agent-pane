import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { $, browser, expect } from '@wdio/globals'
import { resetUserData, seedThreadRenameArchiveFixture } from './helpers/seed-config.ts'
import { removeE2eTree } from './helpers/remove-tree.ts'

describe('closing an unused conversation', () => {
  let root: string
  let projectId: string
  let keepTitle: string

  before(async () => {
    resetUserData()
    root = mkdtempSync(join(tmpdir(), 'copse-blank-close-'))
    const workspace = join(root, 'workspace')
    mkdirSync(workspace)
    const seeded = seedThreadRenameArchiveFixture(workspace)
    projectId = seeded.projectId
    keepTitle = seeded.keepTitle
    await browser.reloadSession()
  })

  after(() => {
    resetUserData()
    removeE2eTree(root)
  })

  async function closeShortcut(): Promise<void> {
    await browser.execute(() => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'w', ctrlKey: true, bubbles: true, cancelable: true }),
      )
    })
  }

  it('discards a new empty composer without a prompt and keeps the history on disk', async () => {
    await expect($('.chat-row.selected .chat-title')).toHaveText(keepTitle)
    await $('.project-new-thread-btn').click()
    await expect($('.chat-row.selected .chat-title')).toHaveText('New Thread')
    await browser.waitUntil(async () =>
      browser.execute(
        async (id) =>
          (await window.api.threads.loadProject(id)).some(
            (thread) => thread.title === 'New Thread',
          ),
        projectId,
      ),
    )
    await closeShortcut()
    await expect($('#confirm-dialog[open]')).not.toExist()
    await expect($('.chat-row.selected .chat-title')).toHaveText(keepTitle)
    const stored = await browser.execute(
      async (id) => window.api.threads.loadProject(id),
      projectId,
    )
    expect(stored.some((thread) => thread.title === 'New Thread')).toBe(false)
    expect(stored.some((thread) => thread.title === keepTitle)).toBe(true)
  })

  it('preserves a historical thread and an unsent composer when delete is declined', async () => {
    await closeShortcut()
    await expect($('#confirm-dialog[open]')).toExist()
    await $('#confirm-dialog .confirm-dialog-cancel').click()
    await expect($('.chat-row.selected .chat-title')).toHaveText(keepTitle)
    await $('.project-new-thread-btn').click()
    const composer = await $('.prompt-input').getElement()
    await composer.click()
    await browser.keys('Keep this unsent')
    await closeShortcut()
    await expect($('#confirm-dialog[open]')).toExist()
    await $('#confirm-dialog .confirm-dialog-cancel').click()
    await expect(composer).toHaveText('Keep this unsent')
    await expect($('.chat-row.selected .chat-title')).toHaveText('New Thread')
  })
})
