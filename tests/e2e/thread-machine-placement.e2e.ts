import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { $, $$, browser, expect } from '@wdio/globals'
import { E2E_SCREENSHOT_DIR, saveElementScreenshot } from './helpers/screenshot.ts'
import {
  readSeededSettings,
  resetUserData,
  writeSeedConfig,
  writeSettings,
} from './helpers/seed-config.ts'

/**
 * A thread placed on a Copse machine (`docs/plans/harness-worker-roadmap.md`,
 * R10 step 3), seeded rather than moved, so no machine or Docker is needed:
 * the row's badge, the composer's chip (at a compact width too), the menu of
 * a placed thread whose machine is gone ("Let go of the machine…"), one on its
 * way back, and the move entry greyed or explained for threads that cannot go.
 */

const PROJECT_ID = 'e2e-thread-machine-placement'
const PLACED = 'placed-thread'
const COMING_BACK = 'coming-back-thread'
const SHARED = 'shared-folder-thread'
const OWN = 'own-checkout-thread'

function thread(
  id: string,
  title: string,
  at: number,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    title,
    status: 'idle',
    messages: [{ id: `${id}-prompt`, role: 'user', content: title, toolCalls: [], createdAt: at }],
    usage: { inputTokens: 0, outputTokens: 0 },
    createdAt: at,
    updatedAt: at,
    ...extra,
  }
}

async function openMenuOf(threadId: string): Promise<string[]> {
  await $(`.chat-row[data-thread-id="${threadId}"]`).click({ button: 'right' })
  await $('.context-menu').waitForDisplayed({ timeout: 5_000 })
  return $$('.context-menu-item').map((item) => item.getText())
}

async function closeMenu(): Promise<void> {
  await browser.keys('Escape')
  await $('.context-menu').waitForDisplayed({ reverse: true, timeout: 5_000 })
}

describe('a thread on a Copse machine', function () {
  this.timeout(90_000)

  before(async () => {
    mkdirSync(E2E_SCREENSHOT_DIR, { recursive: true })
    resetUserData()
    const now = Date.now()
    const checkout = mkdtempSync(join(tmpdir(), 'copse-e2e-own-checkout-'))
    const worktree = (path: string): Record<string, unknown> => ({
      path,
      branch: 'copse/own-checkout',
      baseBranch: 'main',
      baseCommit: '0'.repeat(40),
      createdAt: now,
      seededFromDirtyProject: false,
    })
    writeSeedConfig({
      projects: [{ id: PROJECT_ID, path: process.cwd(), name: 'workspace' }],
      activeProjectId: PROJECT_ID,
      expandedProjectId: PROJECT_ID,
      activeThreadId: PLACED,
      [`threads:${PROJECT_ID}`]: [
        thread(PLACED, 'Port the parser to the new grammar', now - 4_000),
        thread(COMING_BACK, 'Tidy the release notes', now - 3_000),
        thread(SHARED, 'Answer a question about the build', now - 2_000),
        thread(OWN, 'Rename the config loader', now - 1_000, { worktree: worktree(checkout) }),
      ],
      // No machine record names these hosts: the machines are gone.
      threadPlacements: [
        {
          projectId: PROJECT_ID,
          threadId: PLACED,
          hostId: 'copse-machine-abcdef123456',
          root: `/home/copse/checkouts/${PROJECT_ID}/${PLACED}`,
          placedAt: now - 60_000,
          phase: 'placed',
        },
        {
          projectId: PROJECT_ID,
          threadId: COMING_BACK,
          hostId: 'copse-machine-fedcba654321',
          root: `/home/copse/checkouts/${PROJECT_ID}/${COMING_BACK}`,
          placedAt: now - 60_000,
          phase: 'coming-back',
        },
      ],
    })
    writeSettings({ ...readSeededSettings(), copseMachinesEnabled: true })
    await browser.reloadSession()
  })

  after(() => {
    resetUserData()
  })

  it('badges the placed thread’s row and says in the composer where its turns run', async () => {
    await $('.prompt-input').waitForExist({ timeout: 30_000 })
    const placed = $(`.chat-row[data-thread-id="${PLACED}"] .chat-placement-badge`)
    await placed.waitForDisplayed({ timeout: 10_000 })
    await expect(placed).toHaveText('Machine')
    await expect(placed).toHaveAttribute(
      'aria-label',
      expect.stringContaining('Bring it back from its menu'),
    )
    await expect($(`.chat-row[data-thread-id="${COMING_BACK}"] .chat-placement-badge`)).toHaveText(
      'Coming back',
    )
    await expect(
      $(`.chat-row[data-thread-id="${SHARED}"] .chat-placement-badge`),
    ).not.toBeExisting()

    const chip = $('[data-testid="footer-placement"]')
    await expect(chip).toBeDisplayed()
    await expect(chip).toHaveText('Runs on a Copse machine')
    await saveElementScreenshot('#pane-projects', 'thread-machine-placement-sidebar.png')
    await saveElementScreenshot('.input-footer', 'thread-machine-placement-footer.png')
  })

  it('keeps the chip inside a compact composer footer', async () => {
    await browser.execute(() => {
      const pane = document.getElementById('pane-chat')
      if (!pane) return
      pane.style.flex = '0 0 auto'
      pane.style.width = '360px'
      pane.style.maxWidth = '360px'
    })
    await browser.waitUntil(
      async () => (await $('.input-footer').getAttribute('class'))?.includes('is-compact') ?? false,
      { timeout: 10_000, timeoutMsg: 'expected the narrow composer footer to go compact' },
    )
    const inside = await browser.execute(() => {
      const footer = document.querySelector('.input-footer')?.getBoundingClientRect()
      const chip = document.querySelector('[data-testid="footer-placement"]')
      const rect = chip?.getBoundingClientRect()
      if (!footer || !rect || chip?.hasAttribute('hidden')) return null
      return rect.left >= footer.left - 1 && rect.right <= footer.right + 1
    })
    assert.equal(inside, true)
    await saveElementScreenshot('.input-footer', 'thread-machine-placement-footer-compact.png')
    await browser.execute(() => {
      const pane = document.getElementById('pane-chat')
      if (!pane) return
      pane.style.flex = ''
      pane.style.width = ''
      pane.style.maxWidth = ''
    })
  })

  it('offers bringing a placed thread back, and letting go of a machine that is gone', async () => {
    const items = await openMenuOf(PLACED)
    assert.ok(items.includes('Bring back to this computer'), items.join(', '))
    assert.ok(items.includes('Let go of the machine…'), items.join(', '))
    assert.ok(!items.some((item) => item.startsWith('Move to machine')), items.join(', '))
    await saveElementScreenshot('.context-menu', 'thread-machine-placement-menu-placed.png')
    await closeMenu()

    const back = await openMenuOf(COMING_BACK)
    assert.ok(back.includes('Bring back to this computer'), back.join(', '))
    assert.ok(back.includes('Let go of the machine…'), back.join(', '))
    await closeMenu()
  })

  it('greys the move for a thread on the project’s shared folder, with the reason', async () => {
    const items = await openMenuOf(SHARED)
    assert.ok(
      items.some((item) => item.startsWith('Move to machine…')),
      items.join(', '),
    )
    const move = $('.context-menu-item*=Move to machine')
    await expect(move).toBeDisabled()
    await expect(move).toHaveText(expect.stringContaining('own worktree'))
    await saveElementScreenshot('.context-menu', 'thread-machine-placement-menu-shared.png')
    await closeMenu()
  })

  it('explains what a move needs when no machine can take the thread', async () => {
    await openMenuOf(OWN)
    const move = $('.context-menu-item*=Move to machine')
    await expect(move).toBeEnabled()
    await move.click()
    await $('.context-menu-heading*=Move to machine').waitForDisplayed({ timeout: 10_000 })
    const choice = $('.context-menu-item')
    await expect(choice).toBeDisabled()
    // Turns in the background and on hosts are off by default, so no machine is offered yet.
    await expect(choice).toHaveText(
      expect.stringMatching(/in the background and on hosts|No Copse machine is running/),
    )
    await saveElementScreenshot('.context-menu', 'thread-machine-placement-menu-choose.png')
    await closeMenu()
  })
})
