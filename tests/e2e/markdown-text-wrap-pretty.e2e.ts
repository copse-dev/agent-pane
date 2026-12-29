import { $, browser, expect } from '@wdio/globals'
import { resetUserData, writeSeedConfig } from './helpers/seed-config.ts'
import { saveAppScreenshot } from './helpers/screenshot.ts'

// Static prose keeps pretty wrapping (#2461). A reply restored from history
// must wrap like the live reply, including its lists. Code stays literal.
function seedMarkdownTextWrapPrettyFixture(workspaceRoot: string): void {
  const projectId = 'e2e-markdown-text-wrap-pretty-project'
  const threadId = 'e2e-markdown-text-wrap-pretty-thread'
  const content = [
    '### Rollout notes',
    '',
    'The migration moved every long-running background worker off the shared connection pool and onto its own dedicated pool, which removed the head-of-line blocking that made unrelated jobs stall whenever a single slow report query held a connection open for several minutes at a time.',
    '',
    'Rollback stays simple because the old pool configuration is still read from the same settings file, so reverting is just a matter of flipping the feature flag back off and restarting the affected worker processes one at a time during the next maintenance window.',
    '',
    '- Dedicated pool sizing is now driven by the worker concurrency setting instead of a single shared constant that every deployment had to tune by hand',
    '- Slow queries are logged with the worker name attached so an operator can tell at a glance which pool needs more headroom',
    '- The old shared pool metric was renamed rather than removed, so existing dashboards keep working without any changes',
    '',
    '```ts',
    'const pool = createWorkerPool({ name: workerName, size: concurrency })',
    'await pool.run(job)',
    '```',
  ].join('\n')
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    [`threads:${projectId}`]: [
      {
        id: threadId,
        title: 'Connection pool rollout',
        status: 'idle',
        messages: [
          {
            id: 'msg-user-text-wrap-pretty',
            role: 'user',
            content: 'Summarise the rollout and explain how to roll it back.',
            createdAt: Date.now(),
          },
          {
            id: 'msg-assistant-text-wrap-pretty',
            role: 'assistant',
            content,
            toolCalls: [],
            createdAt: Date.now(),
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    ],
  })
}

describe('markdown prose text-wrap: pretty', () => {
  before(async () => {
    resetUserData()
    seedMarkdownTextWrapPrettyFixture(process.cwd())
    await browser.reloadSession()
  })

  after(() => {
    resetUserData()
  })

  it('balances prompts and restores stable reply wrapping while leaving code literal', async () => {
    await $('.msg-user .message-text p').waitForExist({ timeout: 30_000 })
    await $('.message-text pre code').waitForExist({ timeout: 30_000 })

    const style = await browser.execute(() => {
      const prompt = document.querySelector('.msg-user .message-text p')
      const messageText = document.querySelector('.msg-assistant .message-text')
      const paragraphs = [...document.querySelectorAll('.msg-assistant .message-text p')]
      const listItem = document.querySelector('.message-text li')
      const pre = document.querySelector('.message-text pre')
      const code = document.querySelector('.message-text pre code')
      if (!prompt || !messageText || paragraphs.length < 2 || !listItem || !pre || !code) {
        throw new Error('missing fixture element')
      }
      return {
        promptTextWrap: getComputedStyle(prompt).textWrapStyle,
        hostTextWrap: getComputedStyle(messageText).textWrapStyle,
        paragraphTextWrap: paragraphs.map((p) => getComputedStyle(p).textWrapStyle),
        listItemTextWrap: getComputedStyle(listItem).textWrapStyle,
        preTextWrap: getComputedStyle(pre).textWrapStyle,
        codeTextWrap: getComputedStyle(code).textWrapStyle,
      }
    })

    expect(style).not.toHaveProperty('error')
    expect(style.promptTextWrap).toBe('pretty')
    expect(style.hostTextWrap).toBe('stable')
    for (const value of style.paragraphTextWrap) {
      expect(value).toBe('stable')
    }
    expect(style.listItemTextWrap).toBe('stable')
    expect(style.preTextWrap).toBe('auto')
    expect(style.codeTextWrap).toBe('auto')

    await saveAppScreenshot('markdown-text-wrap-pretty.png')
  })
})
