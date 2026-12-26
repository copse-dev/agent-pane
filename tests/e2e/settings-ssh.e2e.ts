import { reviewSshSetting } from './helpers/ssh-settings-review.ts'
import { at } from '@copse/std/array-utils.ts'
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { $, browser, expect } from '@wdio/globals'
import { assertSettingsControlsVisible } from './helpers/settings-geometry.ts'
import {
  E2E_SCREENSHOT_DIR,
  saveAppScreenshot,
  saveElementScreenshot,
} from './helpers/screenshot.ts'
import { assertCheckboxBesideLabel } from './helpers/checkbox-row.ts'
import { resetUserData, seedEmptyProject, seedSshWorkspaceSettings } from './helpers/seed-config.ts'
import { assertErrorColor, assertKitButtonChrome } from './helpers/ui-kit-style.ts'

function settingsSection(section: 'ssh'): ReturnType<typeof $> {
  return $(`.settings-section[data-section="${section}"]`)
}

describe('SSH settings section', function () {
  this.timeout(90_000)
  before(async () => {
    mkdirSync(E2E_SCREENSHOT_DIR, { recursive: true })
    resetUserData()
    seedEmptyProject(process.cwd(), 'e2e-settings-ssh')
    // Start disabled to prove Cancel discards the ordinary enabled draft, while
    // Save turns it on. The remote action is in the project menu either way:
    // with SSH workspaces off it asks to turn them on (remote-folder-turn-on).
    seedSshWorkspaceSettings({ enabled: false })
    await browser.reloadSession()
  })

  after(() => {
    resetUserData()
  })

  it('shows SSH workspace host CRUD and enable toggle under Settings → Machines', async () => {
    await $('.prompt-input').waitForExist({ timeout: 15_000 })

    const addProjectButton = $('.projects-add-btn')
    await expect(addProjectButton).toHaveAttribute(
      'data-tooltip',
      'New project, open a folder, or connect remotely',
    )
    await addProjectButton.click()
    await expect($('.context-menu-item*=Open remote project')).toBeDisplayed()
    await browser.keys('Escape')

    await $('[aria-label="Settings"]').click()

    const navBtn = $('.settings-nav-btn[data-section="ssh"]')
    await expect(navBtn).toBeDisplayed()
    await expect(navBtn).toHaveText(expect.stringContaining('Machines'))
    await navBtn.click()

    const sshSection = settingsSection('ssh')
    await expect(sshSection).toBeDisplayed()
    await expect(sshSection.$('legend=SSH workspaces')).toBeDisplayed()
    const closeButton = $('#settings-close')
    await expect(closeButton.$('svg[data-icon="close"]')).toExist()
    assert.equal(await closeButton.getText(), '')

    const enabledToggle = await sshSection.$('input[name="sshWorkspaceEnabled"]').getElement()
    await expect(enabledToggle).toBeExisting()
    assert.equal(await enabledToggle.isSelected(), false)

    const hostRow = await sshSection.$('.ssh-host-row').getElement()
    await expect(hostRow).toBeDisplayed()
    assert.match(await hostRow.getText(), /Dev Server/)
    // Idle profile rows leave auth instructions to the form or a failed connection.
    await expect(hostRow.$('.ssh-host-auth')).not.toBeExisting()
    await expect(sshSection.$('#settings-ssh-workspace-host .settings-fieldset-desc')).toHaveText(
      expect.stringContaining('encrypted with the OS keychain'),
    )

    const editBtn = await hostRow.$('.ssh-host-edit').getElement()
    const removeBtn = await hostRow.$('.ssh-host-delete').getElement()
    await expect(editBtn).toBeDisplayed()
    await expect(removeBtn).toBeDisplayed()
    // Guard the EditRemove jam: actions must be separate flex items with gap.
    const editBox = await editBtn.getLocation()
    const editSize = await editBtn.getSize()
    const removeBox = await removeBtn.getLocation()
    assert.ok(
      removeBox.x >= editBox.x + editSize.width + 8,
      `expected ≥8px between Edit and Remove, got remove.x=${String(removeBox.x)} edit.right=${String(editBox.x + editSize.width)}`,
    )

    const labelInput = sshSection.$('input[name="sshHostLabel"]')
    const hostInput = sshSection.$('input[name="sshHostHost"]')
    const portInput = sshSection.$('input[name="sshHostPort"]')
    await labelInput.setValue('Invalid port host')
    await hostInput.setValue('invalid.example')
    await portInput.setValue('22garbage')
    await browser.execute(() => {
      document.querySelector('.ssh-host-form')?.scrollIntoView({ block: 'center' })
    })
    // "Forward SSH agent" is a checkbox line like every other `.checkbox-label`:
    // the host form's own label rule must not stack the box above its wording.
    const forwardAgentLabel = '.settings-section[data-section="ssh"] .ssh-host-form .checkbox-label'
    await assertCheckboxBesideLabel(forwardAgentLabel)
    await saveElementScreenshot(
      '.settings-section[data-section="ssh"] .ssh-host-form',
      'settings-ssh-host-form.png',
    )
    const saveHost = sshSection.$('.ssh-host-save')
    // The last visible action can clear the sticky bar while its error would
    // land in the fade. Check the real result before framing the screenshot.
    await saveHost.scrollIntoView({ block: 'end' })
    await saveHost.click()
    await expect(sshSection.$('.ssh-host-status')).toHaveText(
      'Port must be a whole number from 1 to 65535.',
    )
    await expect(sshSection.$$('.ssh-host-row')).toBeElementsArrayOfSize(1)
    await assertErrorColor('.ssh-host-status .ui-inline-status')
    await assertSettingsControlsVisible('.ssh-host-save', '.ssh-host-status .ui-inline-status')
    await assertKitButtonChrome('.ssh-host-save', 'primary')
    await assertKitButtonChrome('.ssh-host-clear', 'secondary')
    await assertKitButtonChrome('.ssh-import-config', 'secondary')
    // The rejected field itself is marked, in the error hue, not just the
    // status line; and every host field takes the Settings field recipe (#3065).
    const fields = await browser.execute(() => {
      const section = document.querySelector('.settings-section[data-section="ssh"]')
      const port = section?.querySelector<HTMLInputElement>('input[name="sshHostPort"]')
      const host = section?.querySelector<HTMLInputElement>('input[name="sshHostHost"]')
      const policy = section?.querySelector<HTMLSelectElement>('select[name="sshStrictHostKeys"]')
      if (!port || !host || !policy) return null
      const probe = document.createElement('span')
      probe.style.color = 'var(--error)'
      port.parentElement?.append(probe)
      const errorColor = getComputedStyle(probe).color
      probe.remove()
      const widths = ['sshHostLabel', 'sshHostHost', 'sshHostUser', 'sshHostPort']
        .map((name) => section?.querySelector<HTMLInputElement>(`input[name="${name}"]`))
        .map((input) => input?.getBoundingClientRect().width ?? 0)
      return {
        portInvalid: port.getAttribute('aria-invalid'),
        hostInvalid: host.getAttribute('aria-invalid'),
        portBorder: getComputedStyle(port).borderTopColor,
        errorColor,
        widths,
        policyWidth: policy.getBoundingClientRect().width,
      }
    })
    assert.ok(fields, 'SSH host form must render')
    assert.equal(fields.portInvalid, 'true', 'the bad port is marked aria-invalid')
    assert.equal(fields.hostInvalid, null, 'fields that passed stay unmarked')
    assert.equal(fields.portBorder, fields.errorColor, 'the invalid port draws in --error')
    for (const width of fields.widths) {
      assert.equal(width, at(fields.widths, 0), 'host text fields share the narrower text width')
    }
    assert.ok(
      fields.policyWidth > at(fields.widths, 0),
      'the host policy select stays wider than text fields',
    )
    await browser.execute(() => {
      document.querySelector('.ssh-host-status')?.scrollIntoView({ block: 'center' })
    })
    // Form actions are UI-kit buttons, not bare text (#3065). The Forward SSH
    // agent row is held by assertCheckboxBesideLabel above.
    await expect(sshSection.$('.ssh-host-save')).toHaveElementClass('ui-btn-primary')
    await expect(sshSection.$('.ssh-host-clear')).toHaveElementClass('ui-btn-secondary')
    await saveElementScreenshot('#settings-dialog', 'settings-ssh-invalid-port.png')

    // A host that ssh would read as an option is refused on the host field
    // before anything is saved.
    await portInput.setValue('2222')
    await hostInput.setValue('-oFoo=bar')
    // Follow the real keyboard path from the rejected field to Save host.
    await expect(hostInput).toBeFocused()
    for (const field of ['sshHostUser', 'sshHostPort', 'sshHostIdentity', 'sshHostForwardAgent']) {
      await browser.keys('Tab')
      await expect(sshSection.$(`[name="${field}"]`)).toBeFocused()
    }
    await browser.keys('Tab')
    await expect(saveHost).toBeFocused()
    await assertSettingsControlsVisible('.ssh-host-save')
    await browser.keys('Enter')
    await expect(sshSection.$('.ssh-host-status')).toHaveText(
      'Host cannot start with “-”; ssh would read it as an option.',
    )
    await expect(sshSection.$$('.ssh-host-row')).toBeElementsArrayOfSize(1)
    await expect(hostInput).toHaveAttribute('aria-invalid', 'true')
    await expect(portInput).not.toHaveAttribute('aria-invalid')
    await assertErrorColor('.ssh-host-status .ui-inline-status')
    await expect(saveHost).toBeFocused()
    await assertSettingsControlsVisible('.ssh-host-save', '.ssh-host-status .ui-inline-status')
    // Frame the marked field and its explanation together after testing visibility.
    // Native scrolling respects the Settings scrollport's sticky footer padding.
    await browser.execute(() => {
      document
        .querySelector('.ssh-host-status')
        ?.scrollIntoView({ block: 'end', behavior: 'instant' })
    })
    await assertSettingsControlsVisible(
      '[name="sshHostHost"]',
      '.ssh-host-save',
      '.ssh-host-clear',
      '.ssh-host-status .ui-inline-status',
    )
    await saveElementScreenshot('#settings-dialog', 'settings-ssh-option-host.png')
    await sshSection.$('.ssh-host-clear').click()

    await enabledToggle.click()
    assert.equal(await enabledToggle.isSelected(), true)

    await saveElementScreenshot('#settings-dialog', 'settings-ssh-workspace.png')

    // Cancel discards ordinary preferences while dedicated host edits persist.
    await $('#settings-cancel').click()
    await $('[aria-label="Settings"]').click()
    await $('.settings-nav-btn[data-section="ssh"]').click()
    const savedToggle = $('.settings-section[data-section="ssh"] input[name="sshWorkspaceEnabled"]')
    assert.equal(await savedToggle.isSelected(), false)
    await savedToggle.click()
    assert.equal(await savedToggle.isSelected(), true)
    const save = $('#settings-dialog button[type="submit"]')
    await save.click()
    await reviewSshSetting('enable', 'escape')
    await expect($('#settings-save-status')).toHaveText(expect.stringContaining('Cancelled'))
    assert.equal(await browser.execute(() => window.api.settings.get('sshWorkspaceEnabled')), false)
    await save.waitForEnabled()
    await save.click()
    await reviewSshSetting('enable', 'approve')
    await expect($('#settings-dialog')).not.toBeDisplayed()
    assert.equal(await browser.execute(() => window.api.settings.get('sshWorkspaceEnabled')), true)
    await expect(addProjectButton).toHaveAttribute(
      'data-tooltip',
      'New project, open a folder, or connect remotely',
    )
    await addProjectButton.click()
    await expect($('.context-menu-item*=Open remote project')).toBeDisplayed()
    await saveAppScreenshot('ssh-projects-pane-after-enable.png')
  })

  it("lays out a host's own keys under it, and saves one only where it can be encrypted", async () => {
    await browser.keys('Escape')
    await $('[aria-label="Settings"]').click()
    await $('.settings-nav-btn[data-section="ssh"]').click()
    const sshSection = settingsSection('ssh')
    const row = sshSection.$('.ssh-host-row')
    // Folded until opened, so the host list stays one line a host.
    await expect(row.$('.ssh-host-keys-summary')).toHaveText(
      'Runs while this computer is closed: off',
    )
    await expect(row.$('.ssh-host-keys .field-hint')).not.toBeDisplayed()
    await row.$('.ssh-host-keys-summary').click()
    await expect(row.$('.ssh-host-keys')).toBeDisplayed()
    await expect(row.$('.ssh-host-keys .field-hint')).toHaveText(
      expect.stringContaining('keep using them until you revoke them at the provider'),
    )
    // The key box takes a line of its own under the host, not a third column.
    const layout = await browser.execute(() => {
      const hostRow = document.querySelector('.settings-section[data-section="ssh"] .ssh-host-row')
      const summary = hostRow?.querySelector('.ssh-host-summary')?.getBoundingClientRect()
      const keys = hostRow?.querySelector('.ssh-host-keys')?.getBoundingClientRect()
      const rowBox = hostRow?.getBoundingClientRect()
      if (!summary || !keys || !rowBox) return null
      return {
        summaryBottom: summary.bottom,
        keysTop: keys.top,
        keysWidth: keys.width,
        rowWidth: rowBox.width,
      }
    })
    assert.ok(layout, 'the host row and its keys must render')
    assert.ok(layout.keysTop >= layout.summaryBottom, 'the keys sit below the host summary')
    assert.ok(layout.keysWidth >= layout.rowWidth - 1, "the keys take the row's full width")
    await assertKitButtonChrome('.ssh-host-key-save', 'secondary')

    await row.$('.ssh-host-key-provider').selectByAttribute('value', 'anthropic')
    await row.$('.ssh-host-key-input').setValue('sk-e2e-host-key')
    await browser.execute(() => {
      document.querySelector<HTMLButtonElement>('.ssh-host-key-save')?.click()
    })
    const saved = await browser.waitUntil(
      async () => {
        if (await sshSection.$('.ssh-host-key').isExisting()) return 'saved'
        const status = await sshSection.$('.ssh-host-status').getText()
        return status.includes('not saved') ? 'refused' : false
      },
      { timeout: 10_000, timeoutMsg: 'the key was neither saved nor refused' },
    )
    // The key itself never comes back to the window.
    assert.ok(!(await sshSection.getHTML()).includes('sk-e2e-host-key'))
    if (saved === 'saved') {
      await expect(sshSection.$('.ssh-host-key')).toHaveText(
        expect.stringContaining('Anthropic key saved'),
      )
      await expect(sshSection.$('.ssh-host-keys-summary')).toHaveText(
        'Runs while this computer is closed: on, with keys just for this host (Anthropic)',
      )
      await assertKitButtonChrome('.ssh-host-key-remove', 'secondary')
      await saveElementScreenshot(
        '.settings-section[data-section="ssh"] .ssh-host-row',
        'settings-ssh-host-key.png',
      )
      await browser.execute(() => {
        document.querySelector<HTMLButtonElement>('.ssh-host-key-remove')?.click()
      })
      await expect(sshSection.$('.ssh-host-key')).not.toBeExisting()
    } else {
      // A runner with no keyring stores nothing rather than plain text.
      await expect(sshSection.$('.ssh-host-status')).toHaveText(
        expect.stringContaining('no keychain to encrypt it'),
      )
      await saveElementScreenshot(
        '.settings-section[data-section="ssh"] .ssh-host-row',
        'settings-ssh-host-key-refused.png',
      )
    }
  })
})
