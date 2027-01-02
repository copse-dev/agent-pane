import assert from 'node:assert/strict'
import { $, browser, expect } from '@wdio/globals'

/** Await the actual seeded checkout and its thread binding before capturing the footer. */
export async function expectSeededMainBranch(projectId: string): Promise<void> {
  await browser.waitUntil(
    async () => {
      const state = await browser.execute(async (project) => {
        const threads = await window.api.threads.loadProject(project)
        if (threads.length !== 1) return null
        const thread = threads[0]
        if (!thread) return null
        const status = await window.api.git.branchStatus(project, thread.id, thread.gitBranch)
        return { branch: thread.gitBranch, currentBranch: status.currentBranch }
      }, projectId)
      return state?.branch === 'main' && state.currentBranch === 'main'
    },
    { timeout: 10_000, timeoutMsg: 'The seeded thread and actual checkout must both be on main' },
  )
  const trigger = $('#input-bar .footer-branch-status')
  await expect(trigger.$('.footer-branch-label')).toHaveText('main')
  await expect(trigger).not.toHaveElementClass('is-mismatch')
  assert.equal(await trigger.isDisplayed(), true)
}
