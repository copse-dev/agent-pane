import { $, browser, expect } from '@wdio/globals'
import { rmSync, writeFileSync } from 'node:fs'
import { copseUserDataDir } from '@copse/store-kit/copse-paths.ts'
import { delimiter, join } from 'node:path'
import { resetUserData, seedE2eViewport, seedEmptyProject } from './helpers/seed-config.ts'
import { saveElementScreenshot } from './helpers/screenshot.ts'
import { writeE2eEnv } from './helpers/e2e-env.ts'

describe('global OpenAI service tier', () => {
  const receiptFile = join(copseUserDataDir(), 'persistent-clock.json')
  const originalPath = process.env['PATH']
  const originalPreservePath = process.env['COPSE_PRESERVE_PATH']
  before(async () => {
    resetUserData()
    // Keep host adapters out of detection so every platform exercises the
    // same genuine fresh-install consent path, without mutating the machine.
    writeE2eEnv({
      COPSE_PRESERVE_PATH: '1',
      PATH: (process.platform === 'win32'
        ? [join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32')]
        : ['/usr/bin', '/bin']
      ).join(delimiter),
    })
    seedEmptyProject(process.cwd(), 'e2e-openai-service-tier')
    // The tier applies to OpenAI API-key requests, so it lives under the saved
    // OpenAI key's Options in Models & agents.
    seedE2eViewport(
      { width: 1280, height: 800 },
      {
        openAiServiceTier: 'flex',
        apiKey: {
          openai: {
            v: 1,
            enc: Buffer.from('sk-e2e-openai', 'utf8').toString('base64'),
            plain: true,
          },
        },
      },
    )
    await browser.reloadSession()
  })

  after(() => {
    rmSync(receiptFile, { force: true })
    writeE2eEnv({ COPSE_PRESERVE_PATH: originalPreservePath, PATH: originalPath })
    resetUserData()
  })

  it('explains, saves, and restores the first-party OpenAI default', async function () {
    this.timeout(60_000)
    await $('.prompt-input').waitForExist({ timeout: 30_000 })
    await $('[aria-label="Settings"]').click()

    const providers = $('[data-testid="models-agents-list"] [data-row="key:openai"]')
    await providers.waitForExist({ timeout: 15_000 })
    await providers.$('button=Options').click()

    const picker = providers.$('select[name="openAiServiceTier"]')
    await expect(picker).toBeDisplayed()
    await expect(picker).toHaveValue('flex')
    await expect(picker.$$('option')).toBeElementsArrayOfSize(4)
    await expect(picker.$$('option')[0]).toHaveText('Project default')
    await expect(picker.$$('option')[1]).toHaveText('Standard')
    await expect(picker.$$('option')[2]).toHaveText('Flex')
    await expect(picker.$$('option')[3]).toHaveText('Fast')
    await expect(providers.$('.openai-service-tier-scope')).toHaveText(
      'Applies to OpenAI API-key requests',
      { containing: true },
    )

    const clock = providers.$('[data-testid="persistent-clock"]')
    await expect(clock.$('button=Run persistently')).toBeDisplayed()
    await expect(clock).toHaveText('OpenAI stores this background response', { containing: true })
    await saveElementScreenshot('[data-testid="persistent-clock"]', 'persistent-clock.png')

    await picker.selectByAttribute('value', 'fast')
    await expect(providers.$('copse-ui-field[label="Global OpenAI service tier"]')).toHaveText(
      'higher per-token price',
      { containing: true },
    )
    await saveElementScreenshot(
      '[data-testid="openai-service-tier-block"]',
      'settings-openai-service-tier.png',
    )

    await $('.settings-buttons button[type="submit"]').click()
    await $('#settings-dialog').waitForDisplayed({ reverse: true, timeout: 30_000 })
    // Reopen a terminal receipt without contacting any provider.
    writeFileSync(
      receiptFile,
      JSON.stringify({
        latest: {
          id: 'resp_clock_demo',
          status: 'incomplete',
          detail: 'reasoning_deadline_exceeded',
          deadline: '2026-12-08T14:00:00Z',
          answer: '',
          usage: { input_tokens: 18, output_tokens: 24, total_tokens: 42 },
        },
      }),
    )

    await browser.reloadSession()
    await $('.prompt-input').waitForExist({ timeout: 30_000 })
    await $('[aria-label="Settings"]').click()
    const row = $('[data-testid="models-agents-list"] [data-row="key:openai"]')
    await row.waitForExist({ timeout: 15_000 })
    await row.$('button=Options').click()
    await expect(row.$('select[name="openAiServiceTier"]')).toHaveValue('fast')
    const receipt = row.$('[data-testid="persistent-clock"]')
    await expect(receipt).toHaveText('incomplete · resp_clock_demo', { containing: true })
    await expect(receipt).toHaveText('The reasoning deadline expired', { containing: true })
    await expect(receipt).toHaveText('42 total tokens', { containing: true })
    await expect(receipt).toHaveText('2026-12-08T14:00:00Z', { containing: true })
    await saveElementScreenshot('[data-testid="persistent-clock"]', 'persistent-clock-receipt.png')
  })
})
