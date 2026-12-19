import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { $, browser, expect } from '@wdio/globals'
import { E2E_SCREENSHOT_DIR, saveElementScreenshot } from './helpers/screenshot.ts'
import {
  readSeededSettings,
  resetUserData,
  seedEmptyProject,
  seedStableWorkspace,
  writeSettings,
} from './helpers/seed-config.ts'

/**
 * Copse machines in Settings (`docs/plans/harness-worker-roadmap.md`, R8 step
 * 1), with the Experimental switch on. Nothing here starts a machine: the
 * section is asserted with whatever Docker the runner has (up: "Start a
 * machine" is offered; down: it is disabled and says why), and a seeded
 * machine's SSH host row is checked for what it must not offer until step 2.
 */

const MACHINE_ID = 'abcdef123456'

function sshSection(): ReturnType<typeof $> {
  return $('.settings-section[data-section="ssh"]')
}

/** Open Settings at a section; each case does this, so it also passes run alone. */
async function openSettingsAt(section: string): Promise<void> {
  await $('.prompt-input').waitForExist({ timeout: 15_000 })
  const nav = $(`.settings-nav-btn[data-section="${section}"]`)
  if (!(await nav.isDisplayed())) await $('[aria-label="Settings"]').click()
  await nav.waitForClickable({ timeout: 10_000 })
  await nav.click()
}

describe('Copse machines settings', function () {
  this.timeout(90_000)
  before(async () => {
    mkdirSync(E2E_SCREENSHOT_DIR, { recursive: true })
    resetUserData()
    seedEmptyProject(seedStableWorkspace(), 'e2e-settings-copse-machines')
    writeSettings({
      ...readSeededSettings(),
      copseMachinesEnabled: true,
      sshWorkspaceEnabled: true,
      sshWorkspaceHosts: [
        { id: 'dev', label: 'Dev Server', host: 'dev.example', user: 'ubuntu' },
        {
          id: `copse-machine-${MACHINE_ID}`,
          label: 'Copse machine (Docker)',
          host: '127.0.0.1',
          port: 40123,
          user: 'copse',
          copseMachineId: MACHINE_ID,
        },
      ],
    })
    await browser.reloadSession()
  })

  after(() => {
    resetUserData()
  })

  it('shows the Experimental switch on', async () => {
    await openSettingsAt('experimental')
    const toggle = $(
      '.settings-section[data-section="experimental"] input[name="copseMachinesEnabled"]',
    )
    await expect(toggle).toBeDisplayed()
    assert.equal(await toggle.isSelected(), true)
    const fieldset =
      '.settings-section[data-section="experimental"] fieldset:has(input[name="copseMachinesEnabled"])'
    await expect($(fieldset)).toHaveText(
      expect.stringContaining('destinations you allow for the machine'),
    )
    await browser.execute((selector) => {
      document.querySelector(selector)?.scrollIntoView({ block: 'center' })
    }, fieldset)
    await saveElementScreenshot(fieldset, 'settings-copse-machines-experimental.png')
  })

  it('lists Copse machines under Machines, and gives a machine’s SSH host no keys', async () => {
    await openSettingsAt('ssh')
    const section = $('[data-testid="copse-machines"]')
    await expect(section).toBeDisplayed()
    await expect(section.$('legend')).toHaveText('Copse machines')
    const start = section.$('.copse-machine-start')
    await expect(start).toHaveText('Start a machine')

    // The view answers once Docker has been probed: either Start is offered,
    // or it is disabled with the reason beside it.
    const docker = await browser.waitUntil(
      async () => {
        const status = await section.$('.copse-machine-status').getText()
        if (status.includes('Docker is not running')) return 'down'
        return (await start.isEnabled()) ? 'up' : false
      },
      { timeout: 20_000, timeoutMsg: 'the Copse machines view never loaded' },
    )
    if (docker === 'down') assert.equal(await start.isEnabled(), false)
    // No record names the seeded machine, so it has no row of its own here.
    await expect(section.$$('.copse-machine-row')).toBeElementsArrayOfSize(0)
    await browser.execute(() => {
      document.querySelector('[data-testid="copse-machines"]')?.scrollIntoView({ block: 'center' })
    })
    await saveElementScreenshot(
      '[data-testid="copse-machines"]',
      `settings-copse-machines-docker-${docker}.png`,
    )

    await expect(sshSection().$$('.ssh-host-row')).toBeElementsArrayOfSize(2)
    const [plain, machine] = await sshSection().$$('.ssh-host-row').getElements()
    assert.ok(plain && machine)
    await expect(plain.$('.ssh-host-keys')).toBeExisting()
    await expect(plain.$('.ssh-host-delete')).toBeExisting()
    await expect(machine.$('.ssh-host-machine-badge')).toHaveText(
      expect.stringContaining('Copse machine'),
    )
    await expect(machine.$('.ssh-host-machine-note')).toHaveText(
      expect.stringContaining('Keys its turns take also let it reach'),
    )
    // Step 2 gives a machine's host its keys and while-closed switch back, off by default.
    await expect(machine.$('.ssh-host-keys')).toBeExisting()
    await expect(machine.$('.ssh-host-own-keys')).toBeExisting()
    assert.equal(await machine.$('.ssh-host-own-keys').isSelected(), false)
    await expect(machine.$('.ssh-host-delete')).not.toBeExisting()
    await browser.execute(() => {
      document.querySelector('.ssh-host-list')?.scrollIntoView({ block: 'center' })
    })
    await saveElementScreenshot(
      '.settings-section[data-section="ssh"] .ssh-host-list',
      'settings-copse-machines-ssh-hosts.png',
    )
  })
})
