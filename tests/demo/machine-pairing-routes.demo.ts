import assert from 'node:assert/strict'
import { $, browser, expect } from '@wdio/globals'
import { saveElementScreenshot } from '../e2e/helpers/screenshot.ts'
import type { MachinesState } from '../../src/shared/machines.ts'
import type { SshWorkspaceHost } from '../../src/shared/types/ssh-workspace.ts'

describe('machine pairing routes', () => {
  it('shows both routes and a single connected SSH status', async () => {
    await browser.url('/?scenario=settings-footer')
    await $('.prompt-input').waitForExist()
    // Use the same Settings renderer with a saved host and a synthetic peer.
    // No invitation, credentials or network requests are needed.
    await browser.execute(async () => {
      const state = await window.api.machines.state()
      const host = { id: 'dev-server', label: 'Dev Server', host: 'dev.example', user: 'ubuntu' }
      window.api.sshWorkspace.listHosts = async (): Promise<SshWorkspaceHost[]> => [host]
      window.api.machines.state = async (): Promise<MachinesState> => ({
        ...state,
        featureEnabled: true,
        secureStorage: true,
        machines: [
          {
            id: 'model-computer',
            name: 'Model computer',
            address: 'over SSH through Dev Server',
            viaSsh: { hostId: host.id, label: host.label },
            status: 'connected',
            detail: 'Connected',
            models: [
              { id: 'fixture', label: 'Local model', model: 'model-fixture', timeoutMs: 5000 },
            ],
          },
        ],
      })
    })
    await $('[aria-label="Settings"]').click()
    await $('#settings-dialog button[data-section="ssh"]').click()
    const via = $('select[name="machinePairVia"]')
    await via.waitForDisplayed()
    const row = $('.machines-overview .machine-row')
    await row.scrollIntoView({ block: 'center' })
    await expect(row.$('.machine-summary-status')).toHaveText('Connected')
    await saveElementScreenshot('.machines-overview .machine-row', 'machine-route-connected.png')
    await via.scrollIntoView({ block: 'center' })
    assert.deepEqual(await via.$$('option').map((option) => option.getText()), [
      'This network (no SSH)',
      'SSH: Dev Server (dev.example)',
    ])
    await expect(via).toHaveValue('')
    await via.selectByAttribute('value', 'dev-server')
    await expect(via).toHaveValue('dev-server')
    await saveElementScreenshot('.machines-settings fieldset', 'machine-route-invitation.png')
    const text = await row.getText()
    assert.equal(text.match(/through Dev Server/gi)?.length, 1)
    assert.equal(text.match(/connected/gi)?.length, 1)
    await expect($('.machines-settings .settings-fieldset-desc')).toHaveText(
      expect.stringContaining('this network or through a saved SSH connection'),
    )
  })
})
