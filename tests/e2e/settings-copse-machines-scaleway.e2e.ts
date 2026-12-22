import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { $, browser, expect } from '@wdio/globals'
import { copseUserDataDir } from '../../src/main/services/storage/copse-paths.ts'
import {
  E2E_SCREENSHOT_DIR,
  pinTextForCapture,
  saveElementScreenshot,
} from './helpers/screenshot.ts'
import {
  resetUserData,
  seedEmptyProject,
  seedStableWorkspace,
  writeSettings,
} from './helpers/seed-config.ts'

/**
 * Settings → Machines → Copse machines with a Scaleway machine on record
 * (R8 step 4): the Scaleway form, the Start on Scaleway button, and the
 * machine's row, which says what it bills and names the server to delete in
 * Scaleway's console. No secret key is saved, so nothing reaches Scaleway.
 */
const MACHINES_STORE = join(copseUserDataDir(), 'copse-machines.json')
const MACHINE_ID = 'abcdef123456'

describe('Copse machines on Scaleway in Settings', function () {
  this.timeout(90_000)

  async function openWithMachine(expired: boolean): Promise<void> {
    mkdirSync(E2E_SCREENSHOT_DIR, { recursive: true })
    resetUserData()
    seedEmptyProject(seedStableWorkspace(), 'e2e-copse-machines-scaleway')
    writeSettings({ copseMachinesEnabled: true })
    const now = Date.now()
    writeFileSync(
      MACHINES_STORE,
      JSON.stringify({
        scaleway: {
          projectId: '66666666-7777-4888-9999-000000000000',
          zone: 'fr-par-2',
          commercialType: 'PLAY2-MICRO',
        },
        machines: [
          {
            id: MACHINE_ID,
            provider: 'scaleway',
            scaleway: {
              zone: 'fr-par-2',
              serverId: '00000000-0000-4000-8000-000000000003',
              address: '203.0.113.7',
              commercialType: 'PLAY2-MICRO',
              hourlyPrice: 0.04,
            },
            createdAt: now - 60 * 60_000,
            sshPort: 2222,
            hostId: `copse-machine-${MACHINE_ID}`,
            state: expired ? 'stopped' : 'running',
            egressRules: ['github.com:443'],
            idleMinutes: 240,
            endsAt: expired ? now - 60_000 : now + 23 * 60 * 60_000,
          },
        ],
      }),
      'utf8',
    )
    await browser.reloadSession()
  }

  after(() => {
    rmSync(MACHINES_STORE, { force: true })
    resetUserData()
  })

  it('shows the Scaleway form and a row that says what bills and where to delete it', async () => {
    await openWithMachine(false)
    await $('.prompt-input').waitForExist({ timeout: 30_000 })
    await $('[aria-label="Settings"]').click()
    await $('#settings-dialog button[data-section="ssh"]').click()
    const section = $('[data-testid="copse-machines"]')
    await section.waitForDisplayed({ timeout: 15_000 })

    const row = section.$(`.copse-machine-row[data-machine-id="${MACHINE_ID}"]`)
    await row.waitForDisplayed({ timeout: 15_000 })
    await expect(row.$('strong')).toHaveText(
      `Copse machine ${MACHINE_ID} (Scaleway, PLAY2-MICRO in fr-par-2)`,
    )
    await expect(row.$('.copse-machine-limits')).toHaveText(
      expect.stringContaining('About €0.040 an hour for the server'),
    )
    await expect(row.$('.copse-machine-console')).toHaveText(
      expect.stringContaining(
        `delete the server copse-m-${MACHINE_ID} in fr-par-2, with its IP and volume, in Scaleway's console`,
      ),
    )
    // One machine per profile, and no key saved: Start on Scaleway waits.
    await expect(section.$('.copse-machine-start-scaleway')).toBeDisabled()

    const form = section.$('details.copse-scaleway')
    await form.$('summary').click()
    await expect(form.$('.copse-scaleway-project')).toHaveValue(
      '66666666-7777-4888-9999-000000000000',
    )
    await expect(form.$('.copse-scaleway-zone')).toHaveValue('fr-par-2')
    assert.equal(await form.$('.copse-scaleway-secret').getAttribute('placeholder'), 'Secret key')

    // Leave room for either Start button but not both on the same line.
    const wrapped = await browser.execute(() => {
      const local = document.querySelector('.copse-machine-start')
      const cloud = document.querySelector('.copse-machine-start-scaleway')
      const actions = local?.parentElement
      if (!local || !cloud || !actions) throw new Error('Machine actions missing')
      actions.style.inlineSize = '220px'
      try {
        return {
          gap: cloud.getBoundingClientRect().top - local.getBoundingClientRect().bottom,
          overflow: actions.scrollWidth - actions.clientWidth,
        }
      } finally {
        actions.style.removeProperty('inline-size')
      }
    })
    assert.ok(wrapped.gap >= 8, 'Start buttons must wrap with space between them')
    assert.ok(wrapped.overflow <= 1)

    // Exercise the form at the normal settings width and in a narrow column.
    try {
      for (const width of ['', '320px']) {
        const layout = await browser.execute((size) => {
          const panel = document.querySelector<HTMLElement>('.copse-scaleway')
          const save = panel?.querySelector('.copse-scaleway-save')
          if (!panel || !save) throw new Error('Scaleway form missing')
          panel.style.inlineSize = size
          const boxes = [...panel.querySelectorAll('.copse-scaleway-fields > *')].map((field) =>
            field.getBoundingClientRect(),
          )
          boxes.push(save.getBoundingClientRect())
          return {
            overflow: panel.scrollWidth - panel.clientWidth,
            gaps: boxes.slice(1).map((box, i) => {
              const previous = boxes[i]
              if (!previous) throw new Error('Missing previous control')
              return Math.max(box.left - previous.right, box.top - previous.bottom)
            }),
          }
        }, width)
        assert.equal(layout.gaps.length, 4)
        assert.ok(
          layout.gaps.every((gap) => gap >= 8),
          `Scaleway gaps: ${layout.gaps.join(', ')}`,
        )
        assert.ok(layout.overflow <= 1)
      }
      await saveElementScreenshot('.copse-scaleway', 'settings-copse-machines-scaleway-narrow.png')
    } finally {
      await browser.execute(() => {
        document.querySelector<HTMLElement>('.copse-scaleway')?.style.removeProperty('inline-size')
      })
    }

    await section.scrollIntoView({ block: 'start' })
    // The row's times move with the clock; pin them so the capture is stable.
    const restoreUp = await pinTextForCapture(
      '.copse-machine-row .field-hint',
      /up \d+ h \d+ min|up \d+ min/,
      'up 1 h 0 min',
    )
    const restoreLimits = await pinTextForCapture(
      '.copse-machine-limits',
      /in \d+ h \d+ min at the latest · About €0\.040 an hour for the server, €[\d.]+ so far/,
      'in 23 h 0 min at the latest · About €0.040 an hour for the server, €0.04 so far',
    )
    await saveElementScreenshot(
      '[data-testid="copse-machines"]',
      'settings-copse-machines-scaleway.png',
    )
    await restoreLimits()
    await restoreUp()
  })

  it('explains possible retention and costs on an expired Scaleway row', async () => {
    await openWithMachine(true)
    await $('.prompt-input').waitForExist({ timeout: 30_000 })
    await $('[aria-label="Settings"]').click()
    await $('#settings-dialog button[data-section="ssh"]').click()
    const row = $(`.copse-machine-row[data-machine-id="${MACHINE_ID}"]`)
    await row.waitForDisplayed({ timeout: 15_000 })
    await expect(row.$('.copse-machine-limits')).toHaveText(
      'Expired. Copse keeps this machine if it can’t recover its thread work. Retained disks and IPs can still incur charges.',
    )
    await expect(row.$('.copse-machine-console')).toHaveText(
      `Server in Scaleway's console: copse-m-${MACHINE_ID} in fr-par-2.`,
    )
    await expect(row.$('.copse-machine-resume')).not.toExist()
    await row.scrollIntoView({ block: 'center' })
    const restoreUp = await pinTextForCapture(
      '.copse-machine-row .field-hint',
      /up \d+ h \d+ min|up \d+ min/,
      'up 1 h 0 min',
    )
    await saveElementScreenshot(
      '.copse-machine-row',
      'settings-copse-machines-scaleway-expired.png',
    )
    await restoreUp()
  })
})
