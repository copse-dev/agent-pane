import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { $, browser, expect } from '@wdio/globals'
import { resetUserData, writeSeedConfig } from './helpers/seed-config.ts'
import { writeE2eEnv } from './helpers/e2e-env.ts'
import {
  captureProtectedOverlay,
  evaluateProtectedOverlay,
  installProtectedOverlayFixture,
  removeProtectedOverlayFixture,
  waitForProtectedOverlay,
} from './helpers/protected-overlay.ts'
import { z } from 'zod'
let fixtureDir = ''

describe('protected in-window picker', () => {
  before(async () => {
    fixtureDir = installProtectedOverlayFixture()
    writeE2eEnv({ COPSE_E2E_AUTOCONFIRM: '0' })
    resetUserData()
    writeSeedConfig({ projects: [], activeProjectId: null })
    await browser.reloadSession()
  })

  after(() => {
    writeE2eEnv({ COPSE_E2E_AUTOCONFIRM: '1' })
    removeProtectedOverlayFixture(fixtureDir)
    resetUserData()
  })

  it('opens Copse’s picker inside the existing window', async () => {
    await $('.welcome-open-btn').waitForDisplayed({ timeout: 30_000 })
    const handles = await browser.getWindowHandles()
    await $('.welcome-open-btn').click()

    assert.deepEqual(await browser.getWindowHandles(), handles)
    await expect($('.welcome-open-btn')).toBeDisplayed()
    await waitForProtectedOverlay(fixtureDir, 'confirmation', true)
    const state = await captureProtectedOverlay(
      fixtureDir,
      'confirmation',
      'protected-path-picker.png',
    )
    assert.equal(state.title, 'Open folder')
    assert.equal(state.dialogVisible, true)
    assert.equal(state.pickerVisible, true)
    assert.ok(state.path.length > 0)
    await evaluateProtectedOverlay(
      fixtureDir,
      'confirmation',
      `(() => {
        setTimeout(() => document.querySelector('#confirmation-deny')?.click(), 0);
        return true;
      })()`,
      z.literal(true),
    )
    await waitForProtectedOverlay(fixtureDir, 'confirmation', false)
  })

  it('requires a fresh Replace file decision after editing the save path', async () => {
    const root = mkdtempSync(join(tmpdir(), 'copse-picker-overwrite-'))
    const existing = join(root, 'existing.html')
    writeFileSync(existing, 'original', 'utf8')
    try {
      await browser.execute(() => {
        void window.api.browser.exportArtefact({
          title: 'Overwrite example',
          mimeType: 'text/html',
          body: '<h1>Replacement</h1>',
        })
      })
      await waitForProtectedOverlay(fixtureDir, 'confirmation', true)
      const setPathAndChoose = async (path: string): Promise<void> => {
        await evaluateProtectedOverlay(
          fixtureDir,
          'confirmation',
          `(() => {
            const input = document.querySelector('#picker-path');
            if (!input) throw new Error('Save path is missing');
            input.value = ${JSON.stringify(path)};
            input.dispatchEvent(new Event('input', { bubbles: true }));
            setTimeout(() => document.querySelector('#confirmation-approve')?.click(), 0);
            return true;
          })()`,
          z.literal(true),
        )
      }
      const approveLabel = (): Promise<string> =>
        evaluateProtectedOverlay(
          fixtureDir,
          'confirmation',
          "document.querySelector('#confirmation-approve')?.textContent ?? ''",
          z.string(),
        )
      await setPathAndChoose(existing)
      await browser.waitUntil(async () => (await approveLabel()) === 'Replace file', {
        timeout: 10_000,
      })
      const state = await captureProtectedOverlay(
        fixtureDir,
        'confirmation',
        'protected-path-picker-overwrite.png',
      )
      assert.equal(state.title, 'Download canvas')
      assert.equal(state.pickerVisible, true)
      await evaluateProtectedOverlay(
        fixtureDir,
        'confirmation',
        `(() => {
          const input = document.querySelector('#picker-path');
          if (!input) throw new Error('Save path is missing');
          input.value = ${JSON.stringify(join(root, 'other.html'))};
          input.dispatchEvent(new Event('input', { bubbles: true }));
          input.value = ${JSON.stringify(existing)};
          input.dispatchEvent(new Event('input', { bubbles: true }));
          return true;
        })()`,
        z.literal(true),
      )
      assert.equal(await approveLabel(), 'Save')
      await evaluateProtectedOverlay(
        fixtureDir,
        'confirmation',
        "(() => { setTimeout(() => document.querySelector('#confirmation-approve')?.click(), 0); return true })()",
        z.literal(true),
      )
      await browser.waitUntil(async () => (await approveLabel()) === 'Replace file', {
        timeout: 10_000,
      })
      assert.equal(readFileSync(existing, 'utf8'), 'original')
      await evaluateProtectedOverlay(
        fixtureDir,
        'confirmation',
        "(() => { setTimeout(() => document.querySelector('#confirmation-deny')?.click(), 0); return true })()",
        z.literal(true),
      )
      await waitForProtectedOverlay(fixtureDir, 'confirmation', false)
      assert.equal(readFileSync(existing, 'utf8'), 'original')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
