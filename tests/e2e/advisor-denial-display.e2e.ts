import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { $, browser, expect } from '@wdio/globals'
import { resetUserData, seedAdvisorDenialFixture, writeSeedConfig } from './helpers/seed-config.ts'
import { E2E_SCREENSHOT_DIR, saveElementScreenshot } from './helpers/screenshot.ts'
import type { ToolCall } from '../../src/shared/types/index.ts'

const denial = 'This action was rejected due to unacceptable risk.'

function deniedCall(id: string): ToolCall {
  return {
    id,
    name: 'read_file',
    args: { path: `${id}.txt` },
    status: 'error',
    result: denial,
  }
}

function seedGroupedErrors(workspaceRoot: string, calls: ToolCall[]): void {
  const projectId = 'e2e-advisor-denial-project'
  const threadId = 'e2e-advisor-denial-thread'
  const now = Date.now()
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'Denial display fixture' }],
    activeProjectId: projectId,
    activeThreadId: threadId,
    [`threads:${projectId}`]: [
      {
        id: threadId,
        title: 'Read fixture notes',
        status: 'idle',
        messages: [
          {
            id: 'msg-grouped-errors',
            role: 'assistant',
            content: '',
            toolCalls: calls,
            createdAt: now,
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: now,
        updatedAt: now,
      },
    ],
  })
}

describe('advisor denial tool card', () => {
  let workspaceRoot: string
  before(async () => {
    workspaceRoot = mkdtempSync(join(tmpdir(), 'copse-denial-display-'))
    mkdirSync(E2E_SCREENSHOT_DIR, { recursive: true })
    process.env['COPSE_PANEL_MOCK_LLM'] = '1'
    process.env['ANTHROPIC_API_KEY'] = ''
    process.env['OPENAI_API_KEY'] = ''
    resetUserData()
    seedAdvisorDenialFixture(workspaceRoot)
    await browser.reloadSession()
  })

  after(() => {
    resetUserData()
    rmSync(workspaceRoot, { recursive: true, force: true })
  })

  it('shows the denial as readable paragraphs while keeping the call arguments separate', async () => {
    const card = await $('[data-tool-id="tc-advisor-denial"]').getElement()
    await card.waitForExist({ timeout: 30_000 })
    await expect(card).toHaveAttribute('data-status', 'error')
    await expect(card).not.toHaveAttribute('open')
    await expect(card.$('.tool-result-error-message')).not.toExist()
    await card.scrollIntoView()
    await saveElementScreenshot('[data-tool-id="tc-advisor-denial"]', 'advisor-denial-compact.png')
    await card.$(':scope > summary').click()
    await expect(card).toHaveAttribute('open')
    const result = card.$('.tool-result-error-message')
    await expect(result.$$('p')).toBeElementsArrayOfSize(5)
    await expect(result.$('p:first-child')).toHaveText(
      'This action was rejected due to unacceptable risk.',
    )
    const visibleText = await result.getText()
    expect(visibleText).toContain('full transcript and verified repository state')
    expect(visibleText).not.toContain('"result"')
    expect(visibleText).not.toContain('\\n')
    await expect(card.$('.tool-args summary')).toHaveText('Arguments')
    await card.scrollIntoView()
    await saveElementScreenshot('[data-tool-id="tc-advisor-denial"]', 'advisor-denial-readable.png')
  })

  it('keeps a denied pair compact and lets the user expand the group and its details', async () => {
    resetUserData()
    seedGroupedErrors(workspaceRoot, [deniedCall('denied-a'), deniedCall('denied-b')])
    await browser.reloadSession()
    const group = await $('.tool-card-group').getElement()
    await group.waitForExist({ timeout: 30_000 })
    await expect(group).toHaveAttribute('data-status', 'error')
    await expect(group.$$('.tool-group-item')).toBeElementsArrayOfSize(2)
    expect(await group.getAttribute('open')).toBeNull()
    await expect(group.$('.tool-result')).not.toExist()
    await group.scrollIntoView()
    await saveElementScreenshot('.tool-card-group', 'advisor-denial-group-compact.png')
    await group.$(':scope > summary').click()
    await expect(group).toHaveAttribute('open')
    const entry = group.$('[data-tool-id="denied-a"]')
    await expect(entry).not.toHaveAttribute('open')
    await entry.$(':scope > summary').click()
    await expect(entry.$('.tool-result')).toBeDisplayed()
    await expect(entry.$('.tool-result')).toHaveText(denial)
    await expect(entry.$('.tool-args summary')).toHaveText('Arguments')
    await expect(group.$('[data-tool-id="denied-b"]')).not.toHaveAttribute('open')
    await saveElementScreenshot('.tool-card-group', 'advisor-denial-group-expanded.png')
    await group.$(':scope > summary').click()
    await expect(group).not.toHaveAttribute('open')
  })

  it('automatically shows an ordinary error in a mixed group while keeping its denial compact', async () => {
    resetUserData()
    seedGroupedErrors(workspaceRoot, [
      deniedCall('denied-a'),
      { ...deniedCall('ordinary-error'), result: 'ENOENT: fixture file does not exist' },
    ])
    await browser.reloadSession()
    const group = await $('.tool-card-group').getElement()
    await group.waitForExist({ timeout: 30_000 })
    await expect(group).toHaveAttribute('data-status', 'error')
    await expect(group).toHaveAttribute('open')
    await expect(group.$('[data-tool-id="denied-a"]')).not.toHaveAttribute('open')
    const ordinary = group.$('[data-tool-id="ordinary-error"]')
    await expect(ordinary).toHaveAttribute('open')
    await expect(ordinary.$('.tool-result')).toBeDisplayed()
    await expect(ordinary.$('.tool-result')).toHaveText('ENOENT: fixture file does not exist')
    await group.scrollIntoView()
    await saveElementScreenshot('.tool-card-group', 'advisor-denial-group-mixed-error.png')
  })
})
