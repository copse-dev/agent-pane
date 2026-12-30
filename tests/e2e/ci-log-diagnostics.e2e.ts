import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { $, browser, expect } from '@wdio/globals'
import {
  COMMAND_OUTPUT_MAX_BYTES,
  commandStdout,
} from '../../src/main/services/exec/subprocess-output-cap.ts'
import { resetUserData, seedStableWorkspace, writeSeedConfig } from './helpers/seed-config.ts'
import { E2E_SCREENSHOT_DIR, parkPointer, saveAppScreenshot } from './helpers/screenshot.ts'

const diagnostic = 'src/cart.ts:42:7 error TS2322: A string was passed where a number was required.'

describe('CI run log in a saved conversation', () => {
  before(async () => {
    mkdirSync(E2E_SCREENSHOT_DIR, { recursive: true })
    resetUserData()
    const now = Date.now()
    const output = commandStdout(COMMAND_OUTPUT_MAX_BYTES, { maxChars: 20_000 })
    const progress = 'Build    Compiling application modules\n'.repeat(3500)
    output.append(progress)
    output.append(diagnostic + '\n')
    output.append(progress)
    output.append('Build finished with exit code 1')
    writeSeedConfig({
      projects: [{ id: 'store', path: seedStableWorkspace(), name: 'Storefront' }],
      activeProjectId: 'store',
      activeThreadId: 'build',
      'threads:store': [
        {
          id: 'build',
          title: 'Check the failed build',
          status: 'idle',
          messages: [
            {
              id: 'request',
              role: 'user',
              content: 'Why did the storefront build fail?',
              toolCalls: [],
              createdAt: now,
            },
            {
              id: 'answer',
              role: 'assistant',
              content: '',
              toolCalls: [
                {
                  id: 'build-log',
                  name: 'gh_run_view',
                  args: { run_id: 142 },
                  status: 'done',
                  result: output.toString(),
                },
              ],
              createdAt: now + 1,
            },
          ],
          usage: { inputTokens: 0, outputTokens: 0 },
          createdAt: now,
          updatedAt: now + 1,
        },
      ],
    })
    await browser.reloadSession()
  })

  after(() => {
    resetUserData()
  })

  it('shows the retained error and the true end in the expanded tool result', async () => {
    const card = $('[data-tool-id="build-log"]')
    await card.waitForDisplayed({ timeout: 30_000 })
    await card.$('summary.tool-card-header').click()
    await expect(card).toHaveAttribute('open')
    const result = card.$('.tool-result')
    await result.waitForDisplayed()
    const text = await result.getText()
    assert.ok(text.includes(diagnostic))
    assert.ok(text.trimEnd().endsWith('Build finished with exit code 1'))
    // The fixture has equal stretches of progress output on both sides.
    await result.scrollIntoView({ block: 'center' })
    await browser.execute(() => {
      const log = document.querySelector('[data-tool-id="build-log"] .tool-result')
      if (!log) throw new Error('No expanded log')
      log.scrollTop = (log.scrollHeight - log.clientHeight) / 2
    })
    await parkPointer()
    await saveAppScreenshot('ci-log-diagnostics.png')
  })
})
