import assert from 'node:assert/strict'
import { $, browser } from '@wdio/globals'
import { z } from 'zod'
import { resetUserData, writeSeedConfig } from './helpers/seed-config.ts'
import { writeE2eEnv } from './helpers/e2e-env.ts'
import {
  captureProtectedOverlay,
  currentProtectedOverlayFixture,
  evaluateProtectedOverlay,
  waitForProtectedOverlay,
} from './helpers/protected-overlay.ts'

describe('protected in-window confirmation', () => {
  before(async () => {
    resetUserData()
    writeSeedConfig({ projects: [], activeProjectId: null })
    writeE2eEnv({ COPSE_E2E_AUTOCONFIRM: '0' })
    await browser.reloadSession()
  })

  after(() => {
    writeE2eEnv({ COPSE_E2E_AUTOCONFIRM: '1' })
    resetUserData()
  })

  it('keeps a security-setting decision in Copse and applies only an approved change', async () => {
    await $('.welcome-open-btn').waitForDisplayed({ timeout: 30_000 })
    const stored = await browser.execute(() => window.api.settings.get('autoRunSandboxCommands'))
    assert.ok(stored === null || typeof stored === 'boolean')
    const initial = stored ?? true
    const handles = await browser.getWindowHandles()
    const decide = async (next: boolean): Promise<void> => {
      await browser.execute((value) => {
        void window.api.settings
          .set('autoRunSandboxCommands', value)
          .then(() => {
            sessionStorage.setItem('protected-setting-result', 'approved')
          })
          .catch(() => {
            sessionStorage.setItem('protected-setting-result', 'denied')
          })
      }, next)
    }
    const fixtureDir = currentProtectedOverlayFixture()

    await decide(!initial)
    await waitForProtectedOverlay(fixtureDir, 'confirmation', true)
    assert.deepEqual(await browser.getWindowHandles(), handles)
    const state = await captureProtectedOverlay(
      fixtureDir,
      'confirmation',
      'protected-confirmation.png',
    )
    assert.equal(state.title, 'Change Copse setting?')
    assert.equal(state.dialogVisible, true)
    assert.equal(state.pickerVisible, false)
    const detail = await evaluateProtectedOverlay(
      fixtureDir,
      'confirmation',
      "document.querySelector('#confirmation-detail')?.textContent ?? ''",
      z.string(),
    )
    assert.match(detail, /autoRunSandboxCommands/)
    await evaluateProtectedOverlay(
      fixtureDir,
      'confirmation',
      "(() => { setTimeout(() => document.querySelector('#confirmation-deny')?.click(), 0); return true })()",
      z.literal(true),
    )
    await waitForProtectedOverlay(fixtureDir, 'confirmation', false)
    await browser.waitUntil(
      () => browser.execute(() => sessionStorage.getItem('protected-setting-result') === 'denied'),
      { timeout: 15_000 },
    )
    assert.equal(
      await browser.execute(() => window.api.settings.get('autoRunSandboxCommands')),
      stored,
    )

    await decide(!initial)
    await waitForProtectedOverlay(fixtureDir, 'confirmation', true)
    await browser.waitUntil(
      () =>
        evaluateProtectedOverlay(
          fixtureDir,
          'confirmation',
          "document.querySelector('#confirmation-approve')?.disabled === false",
          z.boolean(),
        ),
      { timeout: 10_000, timeoutMsg: 'Protected confirmation action never became ready' },
    )
    await evaluateProtectedOverlay(
      fixtureDir,
      'confirmation',
      "(() => { setTimeout(() => document.querySelector('#confirmation-approve')?.click(), 0); return true })()",
      z.literal(true),
    )
    await waitForProtectedOverlay(fixtureDir, 'confirmation', false)
    await browser.waitUntil(
      () =>
        browser.execute(() => sessionStorage.getItem('protected-setting-result') === 'approved'),
      { timeout: 15_000 },
    )
    assert.equal(
      await browser.execute(() => window.api.settings.get('autoRunSandboxCommands')),
      !initial,
    )
  })
})
