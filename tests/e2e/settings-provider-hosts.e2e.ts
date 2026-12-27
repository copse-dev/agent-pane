import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { $, browser, expect } from '@wdio/globals'
import { E2E_SCREENSHOT_DIR, parkPointer, saveAppScreenshot } from './helpers/screenshot.ts'
import { saveSettingsSection } from './helpers/settings-scroll-capture.ts'
import {
  resetUserData,
  seedEmptyProject,
  seedStableWorkspace,
  readSeededSettings,
  writeSettings,
} from './helpers/seed-config.ts'

describe('provider host allowlist settings', () => {
  before(async () => {
    mkdirSync(E2E_SCREENSHOT_DIR, { recursive: true })
    resetUserData()
    seedEmptyProject(process.cwd(), 'e2e-settings-provider-hosts')
    await browser.reloadSession()
  })

  after(() => {
    resetUserData()
  })

  it('surfaces approved provider hosts controls in Settings → Permissions', async () => {
    await $('.prompt-input').waitForExist({ timeout: 30_000 })
    await $('[aria-label="Settings"]').click()

    const dialog = $('#settings-dialog')
    await expect(dialog).toBeDisplayed()
    await dialog.$('button[data-section="permissions"]').click()

    const approval = dialog.$('input[name="providerAllowUserApproval"]')
    const hosts = dialog.$('textarea[name="approvedProviderHosts"]')
    await expect(approval).toBeExisting()
    await expect(hosts).toBeExisting()
    assert.equal(await approval.isSelected(), true)
    assert.match(await dialog.getText(), /Allowed provider addresses/)
    assert.match(await dialog.getText(), /Ask before allowing a new provider address/)

    await saveSettingsSection(
      'fieldset:has(textarea[name="approvedProviderHosts"])',
      'settings-provider-hosts.png',
    )
  })

  it('shows a provider-host approval above the open settings dialog', async () => {
    await $('.prompt-input').waitForExist({ timeout: 30_000 })
    const settings = $('#settings-dialog')
    if (!(await settings.isDisplayed())) await $('[aria-label="Settings"]').click()
    await expect(settings).toBeDisplayed()
    await settings.$('button[data-section="permissions"]').click()
    await browser.execute(() => {
      const content = document.querySelector('#settings-dialog .settings-content')
      if (!content) throw new Error('Settings scrollport missing')
      content.scrollTop = 0
    })
    await parkPointer()

    await browser.execute(() => {
      void window.api.settings
        .saveExtraProvider({
          slug: 'poolside',
          label: 'Poolside',
          baseUrl: 'https://api.poolside.ai/v1',
          models: [{ id: 'malibu' }],
        })
        .catch(() => undefined)
    })

    const approval = $('#approval-dialog')
    await approval.waitForDisplayed({ timeout: 15_000 })
    await expect(approval.$('.approval-heading')).toHaveText('Allow model provider host?')
    await expect(approval.$('.approval-body')).toHaveText(
      expect.stringContaining('api.poolside.ai'),
    )
    const openDialogs = await browser.execute(() => ({
      settings: document.querySelector<HTMLDialogElement>('#settings-dialog')?.open ?? false,
      approval: document.querySelector<HTMLDialogElement>('#approval-dialog')?.open ?? false,
    }))
    assert.deepEqual(openDialogs, { settings: true, approval: true })

    await saveAppScreenshot('settings-provider-host-approval.png')

    await approval.$('.approval-reject').click()
    await expect(approval).not.toBeDisplayed()
    await expect(settings).toBeDisplayed()
  })
  it('saves small edits and clearing an existing long provider allow-list', async () => {
    const hosts = Array.from(
      { length: 160 },
      (_, index) => `h${String(index).padStart(4, '0')}.test`,
    )
    resetUserData()
    seedEmptyProject(
      seedStableWorkspace({
        files: { 'README.md': '# Provider hosts\n' },
      }),
      'e2e-settings-provider-hosts-long',
    )
    writeSettings({ ...readSeededSettings(), approvedProviderHosts: hosts })
    await browser.reloadSession()
    await $('.prompt-input').waitForDisplayed({ timeout: 30_000 })
    const open = async (): Promise<void> => {
      await $('[aria-label="Settings"]').click()
      await $('#settings-dialog').waitForDisplayed()
      await $('#settings-dialog button[data-section="permissions"]').click()
    }
    await open()
    const selector = '#settings-dialog textarea[name="approvedProviderHosts"]'
    assert.equal(await $(selector).getValue(), hosts.join('\n'))
    const added = 'new-host.test'
    const appended = [...hosts, added]
    // Exercise small edits to the seeded list. Retyping every host on every
    // save can exhaust a WebDriver command timeout on a busy runner.
    for (const [edit, next] of [
      ['append', appended],
      ['remove first', appended.slice(1)],
      ['clear', []],
    ] as const) {
      const field = $(selector)
      if (edit === 'append') {
        await field.addValue('\n' + added)
      } else if (edit === 'remove first') {
        await browser.execute((name) => {
          const list = document.querySelector<HTMLTextAreaElement>(name)
          if (!list) throw new Error('Provider hosts field missing')
          list.focus()
          list.setSelectionRange(0, list.value.indexOf('\n') + 1)
        }, selector)
        await browser.keys('Backspace')
      } else {
        await field.clearValue()
      }
      assert.equal(await field.getValue(), next.join('\n'))
      await $('#settings-dialog button[type="submit"]').click()
      await $('#settings-dialog').waitForDisplayed({ timeout: 30_000, reverse: true })
      await open()
      assert.equal(await $(selector).getValue(), next.join('\n'))
      if (edit === 'append') {
        await saveSettingsSection(
          'fieldset:has(textarea[name="approvedProviderHosts"])',
          'settings-provider-hosts-long-list.png',
        )
      }
    }
    await browser.reloadSession()
    await $('.prompt-input').waitForDisplayed({ timeout: 30_000 })
    await open()
    assert.equal(await $(selector).getValue(), '')
  })
})
