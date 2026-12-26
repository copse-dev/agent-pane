import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { $, $$, browser, expect } from '@wdio/globals'
import { assertNoErrorToasts, collectErrorToasts } from './helpers/assert-no-error-toasts.ts'
import { E2E_SCREENSHOT_DIR, saveElementScreenshot } from './helpers/screenshot.ts'
import { writeE2eEnv } from './helpers/e2e-env.ts'
import {
  readSeededSettings,
  resetUserData,
  seedEmptyProject,
  seedStableWorkspace,
  writeSettings,
} from './helpers/seed-config.ts'

describe('settings save', () => {
  before(async () => {
    mkdirSync(E2E_SCREENSHOT_DIR, { recursive: true })
    resetUserData()
    seedEmptyProject(process.cwd(), 'e2e-settings-save')
    await browser.reloadSession()
  })

  after(() => {
    resetUserData()
  })

  it('saves the settings dialog without an error toast', async () => {
    await $('.prompt-input').waitForExist({ timeout: 30_000 })
    await $('[aria-label="Settings"]').click()
    await expect($('#settings-dialog')).toBeDisplayed()

    // Exercise a single dirty security preference through the real form.
    await browser.execute(() => {
      const autoRun = document.querySelector<HTMLInputElement>(
        'input[name="autoRunSandboxCommands"]',
      )
      if (!autoRun) throw new Error('Security preference missing')
      autoRun.checked = !autoRun.checked
      autoRun.dispatchEvent(new Event('change', { bubbles: true }))
    })

    await $('#settings-dialog button[type="submit"]').click()
    await $('#settings-dialog').waitForDisplayed({ timeout: 30_000, reverse: true })

    const toasts = await collectErrorToasts()
    await assertNoErrorToasts('settings save')

    // Re-open to prove state persisted and capture a screenshot of the saved dialog.
    await $('[aria-label="Settings"]').click()
    await expect($('#settings-dialog')).toBeDisplayed()
    await saveElementScreenshot('#settings-dialog', 'settings-save-no-error.png')

    expect(toasts).toEqual([])
    await $('#settings-close').click()
  })

  it('persists a mixed ordinary and security Save through the real Settings form', async () => {
    await $('[aria-label="Settings"]').click()
    await expect($('#settings-dialog')).toBeDisplayed()

    // Exercise the covered ordinary + security fields through the actual form
    // and preload. Hosted/headless E2E auto-answers confirmation; button count
    // and keyboard focus still need observed native-window acceptance.
    const expected = await browser.execute(() => {
      const autoRun = document.querySelector<HTMLInputElement>(
        'input[name="autoRunSandboxCommands"]',
      )
      const instructions = document.querySelector<HTMLTextAreaElement>(
        '[name="customInstructions"]',
      )
      if (!autoRun || !instructions) throw new Error('Settings fields missing')
      autoRun.checked = !autoRun.checked
      autoRun.dispatchEvent(new Event('change', { bubbles: true }))
      instructions.value = 'E2E Settings transaction'
      instructions.dispatchEvent(new Event('input', { bubbles: true }))
      return autoRun.checked
    })

    await $('#settings-dialog button[type="submit"]').click()
    await $('#settings-dialog').waitForDisplayed({ timeout: 30_000, reverse: true })

    await $('[aria-label="Settings"]').click()
    await expect($('#settings-dialog')).toBeDisplayed()
    const autoRun = await $('input[name="autoRunSandboxCommands"]')
    const instructions = await $('[name="customInstructions"]')
    assert.equal(await autoRun.getProperty('checked'), expected)
    await expect(instructions).toHaveValue('E2E Settings transaction')
    await assertNoErrorToasts('mixed settings save')
  })
})

describe('Settings appearance and SSH decisions', () => {
  const originalPath = process.env['PATH']
  const originalPreservePath = process.env['COPSE_PRESERVE_PATH']
  before(async function () {
    this.timeout(60_000)
    resetUserData()
    // Apply the disposable seed with the launcher before turning off its
    // confirmation auto-answers. Keep installed agent CLIs out of detection.
    seedEmptyProject(seedStableWorkspace(), 'settings-ssh-decisions')
    writeSettings({
      fontSize: 16,
      sshWorkspaceEnabled: false,
      sshWorkspaceHosts: [],
      trustedSshHosts: [],
    })
    await browser.reloadSession()
    await $('[aria-label="Settings"]').waitForDisplayed({ timeout: 20_000 })
    writeE2eEnv({
      COPSE_E2E: '0',
      COPSE_PRESERVE_PATH: '1',
      PATH: (process.platform === 'win32'
        ? [join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32')]
        : ['/usr/bin', '/bin']
      ).join(delimiter),
    })
    await browser.reloadSession()
    await $('[aria-label="Settings"]').waitForDisplayed({ timeout: 20_000 })
    assert.equal(await browser.execute(() => typeof window.__copseE2e), 'undefined')
    // Startup can separately offer an optional global agent adapter. Decline
    // that one offer before checking that Settings has no other prompts.
    const install = $('#approval-dialog[open]')
    if (
      await install.waitForDisplayed({ timeout: 5_000 }).then(
        () => true,
        () => false,
      )
    ) {
      assert.match(await install.getText(), /Install software to connect your coding agents/)
      await install.$('.approval-reject').click()
      await install.waitForExist({ reverse: true })
    }
  })

  after(() => {
    writeE2eEnv({ COPSE_E2E: '1', PATH: originalPath, COPSE_PRESERVE_PATH: originalPreservePath })
    resetUserData()
  })

  async function editFont(size: number): Promise<void> {
    await $('[aria-label="Settings"]').click()
    await $('#settings-dialog button[data-section="appearance"]').click()
    const field = $('#settings-dialog input[name="fontSize"]')
    await field.waitForDisplayed()
    await field.setValue(String(size))
  }

  it('saves appearance alone without a decision', async () => {
    await editFont(17)
    const before = readSeededSettings()
    await $('#settings-dialog button[type="submit"]').click()
    await $('#settings-dialog').waitForDisplayed({ reverse: true, timeout: 8_000 })
    assert.deepEqual(readSeededSettings(), { ...before, fontSize: 17 })
    assert.equal((await browser.getWindowHandles()).length, 1)
  })

  for (const key of ['trustedSshHosts', 'sshWorkspaceEnabled'] as const) {
    it(`waits for one decision before writing ${key} and appearance together`, async function () {
      this.timeout(40_000)
      const trust = key === 'trustedSshHosts'
      const size = trust ? 18 : 19
      const owner = await browser.getWindowHandle()
      const before = readSeededSettings()
      await editFont(size)
      if (trust) {
        await $('#settings-dialog button[data-section="permissions"]').click()
        await $('#settings-dialog textarea[name="trustedSshHosts"]').setValue('studio.invalid')
      } else {
        await $('#settings-dialog button[data-section="ssh"]').click()
        const toggle = $('#settings-dialog input[name="sshWorkspaceEnabled"]')
        await toggle.scrollIntoView({ block: 'center' })
        assert.equal(await toggle.isSelected(), false)
        await toggle.click()
      }

      for (const approve of [false, true]) {
        await $('#settings-dialog button[type="submit"]').click()
        await browser.waitUntil(async () => (await browser.getWindowHandles()).length === 2, {
          timeout: 8_000,
          timeoutMsg: 'Expected a single in-app review',
        })
        const child = (await browser.getWindowHandles()).find((id) => id !== owner)
        assert.ok(child)
        try {
          await browser.switchToWindow(child)
          const choice = trust ? '#hrc-approve' : '#confirmation-choices button'
          await $(choice).waitForEnabled()
          await expect($$(choice)).toBeElementsArrayOfSize(1)
          await expect($(choice)).toHaveText(trust ? 'Apply change' : 'Turn on SSH workspaces')
          await expect($(trust ? '#hrc-deny' : '#confirmation-deny')).toBeDisplayed()
          const detail = await $(trust ? '#hrc-rows' : '#confirmation-detail').getText()
          assert.match(detail, trust ? /studio\.invalid/ : /no sandbox/)
          assert.ok(detail.includes(`Font size: ${String(before['fontSize'])} → ${String(size)}`))
          assert.deepEqual(readSeededSettings(), before)
          if (approve) await $(choice).click()
          else await browser.keys('Escape')
        } finally {
          await browser.switchToWindow(owner)
        }
        await browser.waitUntil(async () => (await browser.getWindowHandles()).length === 1)
        if (!approve) {
          await expect($('#settings-save-status')).toHaveText(expect.stringContaining('Cancelled'))
          await expect($('#settings-dialog button[type="submit"]')).toBeFocused()
          assert.deepEqual(readSeededSettings(), before)
        }
      }
      await $('#settings-dialog').waitForDisplayed({ reverse: true, timeout: 8_000 })
      assert.deepEqual(readSeededSettings(), {
        ...before,
        fontSize: size,
        [key]: trust ? ['studio.invalid'] : true,
      })
      assert.deepEqual(await browser.execute(() => window.api.sshWorkspace.getStates()), [])
    })
  }
})
