import assert from 'node:assert/strict'
import { $, browser, expect } from '@wdio/globals'

/** A read-only capture check: fixture commands must not leave unlanded project work. */
export async function expectCleanSidebarCheckout(projectId: string): Promise<void> {
  const summary = await browser.execute(async (project) => {
    const threads = await window.api.threads.loadProject(project)
    if (threads.length !== 1) throw new Error('Expected one fixture thread')
    const thread = threads[0]
    if (!thread) throw new Error('Expected the fixture thread')
    const summaries = await window.api.git.threadChangeSummary(
      [{ projectId: project, threadId: thread.id }],
      { fresh: true },
    )
    return summaries[0]
  }, projectId)
  assert.deepEqual(summary, { dirty: false }, 'The screenshot fixture checkout must remain clean')
  await expect($('.chat-row .chat-changes-status')).not.toExist()
}
