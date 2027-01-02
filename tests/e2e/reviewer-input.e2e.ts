import { mkdirSync } from 'node:fs'
import { $, browser, expect } from '@wdio/globals'
import { acceptProtectedPrompt } from './helpers/composer.ts'
import { resetUserData, writeSeedConfig } from './helpers/seed-config.ts'
import { expectAssistantReply, installMockScenario } from './helpers/mock-scenario.ts'
import {
  E2E_SCREENSHOT_DIR,
  saveAppScreenshot,
  saveElementScreenshot,
} from './helpers/screenshot.ts'

const PROJECT_ID = 'e2e-reviewer-input-project'
const THREAD_ID = 'e2e-reviewer-input-thread'
const ANSWER_PROMPT = 'Answer to your review question “Block on the token over-count?”: Fix first'
const ANSWER_REPLY = 'I’ll fix the token count before proceeding.'

describe('saved reviewer input', () => {
  before(async () => {
    mkdirSync(E2E_SCREENSHOT_DIR, { recursive: true })
    process.env['COPSE_PANEL_MOCK_LLM'] = '1'
    process.env['ANTHROPIC_API_KEY'] = ''
    process.env['OPENAI_API_KEY'] = ''
    resetUserData()
    const now = Date.now()
    const requests = [
      {
        id: 'request-tokens',
        question: 'Block on the token over-count?',
        context: 'The worktree change looks ready; the count includes older messages.',
        options: ['Fix first', 'Track a follow-up'],
      },
      {
        id: 'request-title',
        question: 'Wrap or truncate long titles?',
        context: 'The title clips in the narrow screenshot.',
        recommendation: 'Allow two lines, then an ellipsis.',
        options: ['Wrap to two lines', 'One-line ellipsis'],
      },
      {
        id: 'request-footer',
        question: 'Fix the footer spacing too?',
        context: 'The footer overlaps the content and leaves blank space.',
        options: ['Fix both', 'Overlap only'],
      },
    ]
    const messages = [
      {
        id: 'review-prompt',
        role: 'user',
        content: 'Review the open pull requests.',
        toolCalls: [],
        createdAt: now,
      },
      ...requests.map((request, index) => ({
        id: `origin-${request.id}`,
        role: 'assistant',
        content: `I found a review decision for PR #${String(3241 - index)}.`,
        toolCalls: [
          {
            id: request.id,
            name: index === 1 ? 'mcp__copse__request_review_input' : 'request_review_input',
            args: request,
            status: 'done',
            result: 'Saved for review.',
          },
        ],
        createdAt: now + index + 1,
      })),
      ...Array.from({ length: 45 }, (_, index) => ({
        id: `review-progress-${String(index)}`,
        role: 'assistant',
        content: `Review progress: checked pull request #${String(3100 + index)}.`,
        toolCalls: [],
        createdAt: now + 10 + index,
      })),
      {
        id: 'latest-review',
        role: 'assistant',
        content: 'Batch 1 is still running. I have saved three decisions for you.',
        toolCalls: [],
        createdAt: now + 100,
      },
    ]
    writeSeedConfig({
      projects: [{ id: PROJECT_ID, path: process.cwd(), name: 'workspace' }],
      activeProjectId: PROJECT_ID,
      expandedProjectId: PROJECT_ID,
      activeThreadId: THREAD_ID,
      [`threads:${PROJECT_ID}`]: [
        {
          id: THREAD_ID,
          // Context documents this saved thread's branch, not a later send's binding.
          gitBranch: 'work',
          title: 'Review open pull requests',
          status: 'idle',
          usage: { inputTokens: 0, outputTokens: 0 },
          messages,
          createdAt: now,
          updatedAt: now + 100,
        },
      ],
    })
    await browser.reloadSession()
  })

  after(() => {
    resetUserData()
  })

  it('ships as a disabled experiment and can be enabled in Settings', async function () {
    this.timeout(90_000)
    await $('.prompt-input').waitForExist({ timeout: 30_000 })
    await $('[aria-label="Settings"]').click()
    const dialog = $('#settings-dialog')
    await dialog.waitForDisplayed()
    try {
      await dialog.$('button[data-section="customise"]').click()
      const row = dialog.$('.plugin-row[data-plugin-id="copse.reviewer-input"]')
      await row.waitForExist({ timeout: 15_000 })
      await row.scrollIntoView({ block: 'center' })
      await row.waitForDisplayed()
      await expect(row.$('.plugin-badge-experimental')).toHaveText('Experimental', {
        ignoreCase: true,
      })
      await expect(row).toHaveAttribute('data-enabled', 'false')
      await saveElementScreenshot(
        '.plugin-row[data-plugin-id="copse.reviewer-input"]',
        'reviewer-input-experimental.png',
      )
      await row.$('label.plugin-toggle').click()
      await expect(row).toHaveAttribute('data-enabled', 'true')
    } finally {
      await browser.keys('Escape')
      await dialog.waitForDisplayed({ reverse: true })
    }
  })

  it('lists compact questions and jumps to the exact saved tool call', async () => {
    await $('[aria-label="Open thread context"]').click()
    const panel = $('.reviewer-input-panel')
    await panel.waitForDisplayed({ timeout: 30_000 })
    await expect($('.reviewer-input-toggle')).toHaveText('3 questions')
    await expect(panel.$$('.reviewer-input-item')).toBeElementsArrayOfSize(3)
    await expect(panel.$('.reviewer-input-context')).not.toExist()
    await saveAppScreenshot('reviewer-input-list.png', undefined, async () => {
      // This reference documents the saved questions, not automatic scrolling.
      // Opening Context and resizing for capture change the transcript width;
      // choose the latest-message frame explicitly after both have settled.
      await browser.execute(() => {
        const list = document.querySelector('.messages-list')
        if (!list) throw new Error('Reviewer transcript is missing')
        list.scrollTop = list.scrollHeight
      })
      await browser.waitUntil(
        () =>
          browser.execute(() => {
            const list = document.querySelector('.messages-list')
            return list !== null && list.scrollHeight - list.clientHeight - list.scrollTop <= 1
          }),
        { timeout: 5_000, timeoutMsg: 'Reviewer transcript did not settle at the capture bottom' },
      )
    })

    await panel.$('[data-reviewer-input-id="request-tokens"] .reviewer-input-origin').click()
    const origin = $('.reviewer-input-card[data-tool-id="request-tokens"]')
    await origin.waitForDisplayed({ timeout: 30_000 })
    await expect(origin).toHaveAttribute('open')
    await expect(origin).toHaveElementClass('reviewer-input-highlight')
    await saveAppScreenshot('reviewer-input-origin.png', undefined, async () => {
      const state = await browser.execute(
        async ({ projectId, threadId }) => {
          const thread = (await window.api.threads.loadProject(projectId)).find(
            (candidate) => candidate.id === threadId,
          )
          if (!thread) throw new Error('Saved reviewer thread is missing')
          const status = await window.api.git.branchStatus(projectId, threadId, thread.gitBranch)
          return { branch: thread.gitBranch, currentBranch: status.currentBranch }
        },
        { projectId: PROJECT_ID, threadId: THREAD_ID },
      )
      expect(state).toEqual({ branch: 'work', currentBranch: 'work' })
      await expect($('.thread-context-repo .thread-context-meta')).toHaveText('Primary · work')
    })
  })

  it('sends a saved answer and keeps it after reopening the task', async () => {
    await expect($('.chat-row.selected')).toHaveAttribute('data-thread-id', THREAD_ID)
    if (!(await $('.reviewer-input-panel').isDisplayed())) {
      await $('[aria-label="Open thread context"]').click()
    }
    await $('.reviewer-input-panel').waitForDisplayed({ timeout: 30_000 })
    const scenario = await installMockScenario({
      title: 'Review answer',
      turns: [{ user: ANSWER_PROMPT, responses: [{ text: ANSWER_REPLY }] }],
    })
    const panel = $('.reviewer-input-panel')
    // Run on its own (burn-in isolation), the previous test has not opened Context.
    if (!(await panel.isDisplayed())) await $('[aria-label="Open thread context"]').click()
    await panel.waitForDisplayed({ timeout: 30_000 })
    const row = panel.$('[data-reviewer-input-id="request-tokens"]')
    await row.waitForDisplayed({ timeout: 30_000 })
    await row.$('.reviewer-input-question').click()
    await row.$('.reviewer-input-option').click()
    await row.$('.ui-btn-primary').click()
    await acceptProtectedPrompt()
    await expectAssistantReply(ANSWER_REPLY)
    await scenario.assertComplete()
    await expect($('.reviewer-input-toggle')).toHaveText('2 questions')
    await expect(panel.$('[data-reviewer-input-id="request-tokens"]')).not.toExist()
    await expect(panel.$$('.reviewer-input-item')).toBeElementsArrayOfSize(2)
    await expect(
      $('.reviewer-input-card[data-tool-id="request-tokens"] .tool-card-header'),
    ).toHaveText('Answered · Block on the token over-count?')
    const resolved = $(
      '[data-context-section="resolved-questions"] [data-reviewer-input-id="request-tokens"]',
    )
    await resolved.waitForDisplayed()
    await expect(resolved).not.toHaveAttribute('open')
    await expect(resolved.$('summary')).toHaveText('Block on the token over-count?')
    await saveAppScreenshot('reviewer-input-answered.png')
    await resolved.$('summary').click()
    await expect(resolved.$('.reviewer-input-answer')).toHaveText('Your answer: Fix first')
    await saveAppScreenshot('reviewer-input-resolved-open.png')

    await browser.reloadSession()
    if (!(await $('.reviewer-input-panel').isDisplayed())) {
      await $('[aria-label="Open thread context"]').click()
    }
    await $('.reviewer-input-panel').waitForDisplayed({ timeout: 30_000 })
    await expect($('.reviewer-input-toggle')).toHaveText('2 questions')
    await expect($('.reviewer-input-panel [data-reviewer-input-id="request-tokens"]')).not.toExist()
    const reloaded = $(
      '[data-context-section="resolved-questions"] [data-reviewer-input-id="request-tokens"]',
    )
    await reloaded.waitForDisplayed()
    await expect(reloaded).not.toHaveAttribute('open')
  })
})
