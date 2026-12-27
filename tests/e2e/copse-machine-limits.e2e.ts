import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { $, $$, browser, expect } from '@wdio/globals'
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
 * Settings → Machines → Copse machines shows each machine's limits (R8 step 3):
 * a stopped machine stays stopped until started, and one past its end time
 * keeps its files until it is torn down and cannot be started again. Seeded
 * records, so no Docker is needed: with Docker absent the rows are the
 * records; with it present and the containers gone, both show as stopped.
 */

const RECORDS_FILE = join(copseUserDataDir(), 'copse-machines.json')
const HOUR = 60 * 60_000

function machine(id: string, sshPort: number, createdAt: number, endsAt: number): object {
  return {
    id,
    provider: 'docker',
    createdAt,
    sshPort,
    hostId: `copse-machine-${id}`,
    state: 'stopped',
    egressRules: ['github.com:443'],
    idleMinutes: 240,
    endsAt,
  }
}

describe('Copse machine limits', function () {
  this.timeout(90_000)
  before(async () => {
    mkdirSync(E2E_SCREENSHOT_DIR, { recursive: true })
    resetUserData()
    seedEmptyProject(seedStableWorkspace(), 'e2e-copse-machine-limits')
    writeSettings({ copseMachinesEnabled: true })
    const now = Date.now()
    writeFileSync(
      RECORDS_FILE,
      JSON.stringify({
        machines: [
          machine('aaaaaaaaaaaa', 40123, now - 2 * HOUR, now + 22 * HOUR),
          machine('bbbbbbbbbbbb', 40124, now - 25 * HOUR, now - HOUR),
        ],
      }),
    )
    await browser.reloadSession()
  })

  after(() => {
    rmSync(RECORDS_FILE, { force: true })
    resetUserData()
  })

  it('shows when each machine stops, and offers Start only before its end time', async () => {
    await $('.prompt-input').waitForExist({ timeout: 30_000 })
    await $('[aria-label="Settings"]').click()
    await $('.settings-nav-btn[data-section="ssh"]').click()
    const section = $('[data-testid="copse-machines"]')
    await expect(section).toBeDisplayed()
    await expect($$('.copse-machine-row')).toBeElementsArrayOfSize(2)

    const live = $('.copse-machine-row[data-machine-id="aaaaaaaaaaaa"]')
    await expect(live.$('.copse-machine-limits')).toHaveText(
      expect.stringMatching(
        /^Stays stopped, also after Docker restarts, until you start it\. Ends in 2[12] h \d+ min · No charge on this computer's Docker$/,
      ),
    )
    await expect(live.$('.copse-machine-resume')).toBeDisplayed()

    const ended = $('.copse-machine-row[data-machine-id="bbbbbbbbbbbb"]')
    await expect(ended.$('.copse-machine-limits')).toHaveText(
      expect.stringContaining(
        'Reached its end time and stopped. Its files stay on it until you tear it down',
      ),
    )
    await expect(ended.$('.copse-machine-resume')).not.toBeExisting()
    await expect(ended.$('.copse-machine-teardown')).toBeDisplayed()

    // A destructive action belongs to its own machine, away from the next
    // title and the controls for starting a new machine.
    const gaps = await browser.execute(() => {
      const rect = (selector: string): DOMRect => {
        const element = document.querySelector(selector)
        if (!element) throw new Error(`Missing ${selector}`)
        return element.getBoundingClientRect()
      }
      return {
        nextMachine:
          rect('.copse-machine-row + .copse-machine-row strong').top -
          rect('.copse-machine-teardown').bottom,
        startMachine:
          rect('.copse-machine-start').top -
          rect('.copse-machine-row:last-child .copse-machine-teardown').bottom,
        scaleway:
          rect('.copse-scaleway summary').top - rect('.copse-machine-start-scaleway').bottom,
      }
    })
    for (const [group, gap] of Object.entries(gaps)) {
      assert.ok(gap >= 12, `Expected space before ${group}, got ${String(gap)}px`)
    }

    // The durations follow the wall clock; pin them so the capture is stable.
    const restore = await pinTextForCapture(
      '[data-testid="copse-machines"]',
      /\d+ h \d+ min/g,
      '2 h 0 min',
    )
    try {
      await section.scrollIntoView({ block: 'start' })
      await saveElementScreenshot('[data-testid="copse-machines"]', 'copse-machine-limits.png')
    } finally {
      await restore()
    }
  })
})
