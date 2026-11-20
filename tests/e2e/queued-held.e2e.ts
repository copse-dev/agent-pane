import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { $, browser, expect } from '@wdio/globals'
import {
  resetUserData,
  seedHeldQueueFixture,
  seedStableWorkspace,
  writeSeedConfig,
  writeSettings,
} from './helpers/seed-config.ts'
import { saveElementScreenshot, waitForSettledLayout } from './helpers/screenshot.ts'
import { AA_BODY_TEXT, fillContrast } from './helpers/fill-contrast.ts'
import { switchTheme } from './helpers/theme.ts'
import { expectAssistantReply, installMockScenario } from './helpers/mock-scenario.ts'
import { setComposerValue, submitComposer } from './helpers/composer.ts'
import { removeE2eTree } from './helpers/remove-tree.ts'

const SCREENSHOT_DIR = join(process.cwd(), 'tests/e2e/screenshots')
const ROW_SELECTOR = '.conversation-queued .msg-held .message-queued-actions'

interface HeldCaptureRect {
  x: number
  y: number
  width: number
  height: number
}

interface HeldCaptureGeometry {
  fonts: FontFaceSetLoadStatus
  dpr: number
  viewport: { width: number; height: number }
  reserve: number
  inset: number
  padding: number
  queueScrollTop: number
  queueScrollHeight: number
  queueClientHeight: number
  queueScrollWidth: number
  queueClientWidth: number
  cards: number
  rects: {
    app: HeldCaptureRect
    pane: HeldCaptureRect
    conversation: HeldCaptureRect
    input: HeldCaptureRect
    queue: HeldCaptureRect
    card: HeldCaptureRect
  }
}

async function heldCaptureGeometry(): Promise<HeldCaptureGeometry | null> {
  return browser.execute(() => {
    const app = document.getElementById('app')
    const pane = document.getElementById('pane-chat')
    const conversation = document.getElementById('conversation')
    const input = document.getElementById('input-bar')
    const queue = document.querySelector('.conversation-queued')
    const card = queue?.querySelector('.msg-queued.msg-held')
    if (
      !app ||
      !pane ||
      !conversation ||
      !input ||
      !(queue instanceof HTMLElement) ||
      !(card instanceof HTMLElement)
    )
      return null
    const rect = (element: HTMLElement): HeldCaptureRect => {
      const bounds = element.getBoundingClientRect()
      return { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height }
    }
    return {
      fonts: document.fonts.status,
      dpr: devicePixelRatio,
      viewport: { width: innerWidth, height: innerHeight },
      reserve: Number.parseFloat(getComputedStyle(pane).getPropertyValue('--chat-composer-height')),
      inset: Number.parseFloat(getComputedStyle(input).bottom),
      padding: Number.parseFloat(getComputedStyle(conversation).paddingBottom),
      queueScrollTop: queue.scrollTop,
      queueScrollHeight: queue.scrollHeight,
      queueClientHeight: queue.clientHeight,
      queueScrollWidth: queue.scrollWidth,
      queueClientWidth: queue.clientWidth,
      cards: queue.querySelectorAll('.msg-queued').length,
      rects: {
        app: rect(app),
        pane: rect(pane),
        conversation: rect(conversation),
        input: rect(input),
        queue: rect(queue),
        card: rect(card),
      },
    }
  })
}

function heldCaptureIssue(value: HeldCaptureGeometry | null): string | null {
  if (!value) return 'Held queue capture geometry is missing'
  const numbers = [
    value.dpr,
    ...Object.values(value.viewport),
    value.reserve,
    value.inset,
    value.padding,
    value.queueScrollTop,
    value.queueScrollHeight,
    value.queueClientHeight,
    value.queueScrollWidth,
    value.queueClientWidth,
    value.cards,
    ...[
      value.rects.app,
      value.rects.pane,
      value.rects.conversation,
      value.rects.input,
      value.rects.queue,
      value.rects.card,
    ].flatMap((rect) => [rect.x, rect.y, rect.width, rect.height]),
  ]
  if (!numbers.every(Number.isFinite)) return 'Held queue capture geometry is nonfinite'
  const { app, pane, conversation, input, queue, card } = value.rects
  if (
    value.dpr !== 2 ||
    app.x !== 0 ||
    app.y !== 0 ||
    app.width !== value.viewport.width ||
    app.height !== value.viewport.height
  )
    return 'Natural viewport framing changed; do not crop or resize the held queue capture'
  if (value.fonts !== 'loaded') return 'Held queue capture fonts are not loaded'
  if (value.reserve !== Math.max(Math.ceil(input.height), 72))
    return 'Composer reserve does not match its current border box'
  if (
    value.inset < 0 ||
    pane.y + pane.height - (input.y + input.height) !== value.inset ||
    value.padding !== value.reserve + value.inset ||
    queue.y + queue.height !== conversation.y + conversation.height - value.padding
  )
    return 'Conversation padding does not match composer reserve and bottom inset'
  const contains = (outer: typeof app, inner: typeof app): boolean =>
    inner.width > 0 &&
    inner.height > 0 &&
    inner.x >= outer.x &&
    inner.y >= outer.y &&
    inner.x + inner.width <= outer.x + outer.width &&
    inner.y + inner.height <= outer.y + outer.height
  if (
    !contains(app, pane) ||
    !contains(pane, conversation) ||
    !contains(pane, input) ||
    !contains(conversation, queue) ||
    !contains(queue, card) ||
    queue.y + queue.height > input.y
  )
    return 'Held queue or composer is clipped or overlapping'
  if (
    value.cards !== 1 ||
    value.queueScrollTop !== 0 ||
    value.queueScrollHeight > value.queueClientHeight ||
    value.queueScrollWidth > value.queueClientWidth
  )
    return 'Held queue capture is not the complete unscrolled single-card state'
  return null
}

async function saveStableHeldCapture(): Promise<void> {
  const samples: { phase: string; geometry: HeldCaptureGeometry | null; issue: string | null }[] =
    []
  let failure: string | null = null
  try {
    await browser.execute(async () => {
      await document.fonts.ready
    })
    await waitForSettledLayout('#app')
    let before: HeldCaptureGeometry | null = null
    let stableSamples = 0
    await browser.waitUntil(
      async () => {
        const geometry = await heldCaptureGeometry()
        const issue = heldCaptureIssue(geometry)
        samples.push({ phase: 'settling', geometry, issue })
        if (issue?.startsWith('Natural viewport')) throw new Error(issue)
        if (issue) {
          before = null
          stableSamples = 0
          return false
        }
        stableSamples = JSON.stringify(before) === JSON.stringify(geometry) ? stableSamples + 1 : 1
        before = geometry
        return stableSamples >= 3
      },
      { timeout: 5_000, interval: 50, timeoutMsg: 'Held queue capture geometry did not settle' },
    )
    assert.ok(before)
    samples.push({ phase: 'before-capture', geometry: before, issue: null })
    mkdirSync(SCREENSHOT_DIR, { recursive: true })
    // Keep the original natural viewport; a compensating resize could hide a stale reserve.
    await browser.saveScreenshot(join(SCREENSHOT_DIR, 'queued-held.png'))
    const after = await heldCaptureGeometry()
    const issue = heldCaptureIssue(after)
    samples.push({ phase: 'after-capture', geometry: after, issue })
    assert.equal(issue, null)
    assert.deepEqual(after, before, 'Held queue geometry changed during capture')
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error)
    throw error
  } finally {
    // Keep success/failure geometry in the owning job log too: at most nine snapshots
    // (first plus last eight) and 1024 failure characters, regardless of wait duration.
    console.log(
      `[queued-held-capture] ${JSON.stringify({
        spec: 'tests/e2e/queued-held.e2e.ts',
        capture: 'queued-held.png',
        sampleCount: samples.length,
        firstSnapshot: samples[0] ?? null,
        lastSnapshots: samples.slice(-8),
        failure: failure?.slice(0, 1024) ?? null,
        failureTruncated: (failure?.length ?? 0) > 1024,
      })}`,
    )
    const directory = join(process.cwd(), '.tmp/queued-held-capture')
    mkdirSync(directory, { recursive: true })
    writeFileSync(join(directory, 'geometry.json'), JSON.stringify({ samples, failure }, null, 2))
  }
}

// C2 held-state visual eval (decisions 5 & 16). A hook-originated queued message
// that was held (`autoDispatch: false`) renders in the pinned queue panel with a
// distinct "HELD" badge and a "Release" action instead of the plain queued
// "Send now" — the drain loop skips it, so only an explicit human release submits
// it. Drain-skip + release semantics are unit-tested in
// controller/message-queue.test.ts; the DOM shape in views/queued-held.test.ts.
// This captures the rendered state for visual inspection per AGENTS.md.

describe('held hook message in the queue', function () {
  this.timeout(90_000)
  let ownedWorkspaceRoot: string | null = null

  function seedHeldQueueWorkspace(): string {
    ownedWorkspaceRoot = seedStableWorkspace()
    return ownedWorkspaceRoot
  }

  afterEach(() => {
    resetUserData()
    if (ownedWorkspaceRoot !== null) {
      removeE2eTree(ownedWorkspaceRoot)
      ownedWorkspaceRoot = null
    }
  })

  it('renders a held badge + Release action and captures a screenshot', async function () {
    resetUserData()
    seedHeldQueueFixture(seedHeldQueueWorkspace())
    await browser.reloadSession()

    await $('.prompt-input').waitForExist({ timeout: 30_000 })
    const heldItem = await $('.conversation-queued .msg-queued.msg-held').getElement()
    await heldItem.waitForExist({ timeout: 10_000 })

    await expect($('.msg-held .message-queued-badge')).toHaveText('HELD')
    await expect($('.msg-held .queued-release')).toBeExisting()
    // A held item is released, not "Send now"-ed like a plain queued message.
    await expect($('.msg-held .queued-send-now')).not.toBeExisting()

    await saveStableHeldCapture()

    // The outlined chips carry almost no fill contrast, so the border is the only
    // thing marking where the button ends. Measure it against the surface behind
    // the row: too faint and the eye cannot place the edge, which is what made
    // the filled chip beside them read a size larger. Computed in the real app
    // because the tokens resolve through color-mix and the theme.
    const row = await browser.execute((rowSelector: string) => {
      const el = document.querySelector(rowSelector)
      if (!(el instanceof HTMLElement)) return null
      const canvas = document.createElement('canvas')
      canvas.width = canvas.height = 1
      const ctx = canvas.getContext('2d')
      if (!ctx) return null
      // Paint each colour into a canvas so color-mix/oklab resolve to sRGB.
      const toRgb = (colour: string): number[] => {
        ctx.fillStyle = '#000'
        ctx.fillRect(0, 0, 1, 1)
        ctx.fillStyle = colour
        ctx.fillRect(0, 0, 1, 1)
        return [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3)
      }
      const luminance = (rgb: number[]): number => {
        const [r, g, b] = rgb.map((v) => {
          const c = v / 255
          return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
        })
        if (r === undefined || g === undefined || b === undefined)
          throw new Error('Expected three RGB channels')
        return 0.2126 * r + 0.7152 * g + 0.0722 * b
      }
      const contrast = (a: number[], b: number[]): number => {
        const lightA = luminance(a)
        const lightB = luminance(b)
        const hi = Math.max(lightA, lightB)
        const lo = Math.min(lightA, lightB)
        return (hi + 0.05) / (lo + 0.05)
      }
      // Walk up to the nearest painted ancestor: that is the surface the chip
      // sits on, and so the thing its edge has to stand out from.
      const painted = (from: HTMLElement): number[] | null => {
        for (let node: HTMLElement | null = from; node; node = node.parentElement) {
          const bg = getComputedStyle(node).backgroundColor
          if (bg && !bg.startsWith('rgba(0, 0, 0, 0')) return toRgb(bg)
        }
        return null
      }
      const behind = painted(el)
      if (!behind) return null
      const chips = [...el.querySelectorAll('.queued-action')]
      return {
        heights: chips.map((c) => c.getBoundingClientRect().height),
        outlined: chips
          .filter(
            (c) =>
              !c.classList.contains('queued-send-now') && !c.classList.contains('queued-release'),
          )
          .map((c) => ({
            label: c.textContent,
            edge: Number(contrast(toRgb(getComputedStyle(c).borderTopColor), behind).toFixed(2)),
          })),
      }
    }, ROW_SELECTOR)
    if (!row) throw new Error('queued action row, or the surface behind it, not found')
    // Every chip in the row is the same box — the fix is that they now all draw it.
    expect(new Set(row.heights).size).toBe(1)
    for (const chip of row.outlined) {
      expect(chip.edge).toBeGreaterThan(1.6)
    }
    await saveElementScreenshot(ROW_SELECTOR, 'queued-held-actions-row.png')
  })

  it('keeps the HELD badge and Release labels readable in both themes, hovered too', async function () {
    resetUserData()
    seedHeldQueueFixture(seedHeldQueueWorkspace())
    await browser.reloadSession()
    await $('.conversation-queued .msg-queued.msg-held').waitForExist({ timeout: 30_000 })

    // Both painted white on a fill that is light in dark: the badge on --warning
    // measured 2.31:1 and Release on --accent 2.03:1. The badge takes
    // --text-on-warning now, and Release the Send-now recipe (--accent-fill +
    // --text-on-accent), whose hover lifts the fill instead of flipping the label.
    for (const theme of ['dark', 'light'] as const) {
      const current = await browser.execute(() => document.documentElement.dataset['theme'])
      if (current !== theme) await switchTheme(theme)
      await $('.conversation-queued .msg-held .queued-release').waitForDisplayed()

      const badge = await fillContrast('.conversation-queued .msg-held .message-queued-badge')
      const release = await fillContrast('.conversation-queued .msg-held .queued-release')
      if (!badge || !release) throw new Error('held badge or Release chip not found')
      expect(badge.ratio).toBeGreaterThanOrEqual(AA_BODY_TEXT)
      expect(release.ratio).toBeGreaterThanOrEqual(AA_BODY_TEXT)
      await saveElementScreenshot(
        '.conversation-queued .msg-queued.msg-held',
        `queued-held-contrast-${theme}.png`,
      )

      await $('.conversation-queued .msg-held .queued-release').moveTo()
      await browser.pause(200)
      const hovered = await fillContrast('.conversation-queued .msg-held .queued-release')
      if (!hovered) throw new Error('Release chip not found')
      expect(hovered.ratio).toBeGreaterThanOrEqual(AA_BODY_TEXT)
    }
  })

  it('holds an already queued hook when human Send now starts another task', async () => {
    resetUserData()
    const projectId = 'e2e-queue-task-boundary'
    const threadId = 'e2e-queue-task-thread'
    const firstPrompt = 'Review the auth module.'
    const humanPrompt = 'Explain how to test the settings page.'
    const hookPrompt = 'Finish the earlier auth module cleanup.'
    const origin = { kind: 'hook', hookId: 'todo-closeout', event: 'stop' }
    writeSettings({ model: 'claude-sonnet-4-6', subagentsEnabled: false })
    writeSeedConfig({
      projects: [
        { id: 'queue-fixture-lobby', path: process.cwd(), name: 'Copse' },
        { id: projectId, path: seedStableWorkspace(), name: 'workspace' },
      ],
      // Recovery intentionally clears saved queue pauses. Keep this project
      // unopened until its scoped model hold is installed instead.
      activeProjectId: 'queue-fixture-lobby',
      'threads:queue-fixture-lobby': [],
      [`threads:${projectId}`]: [
        {
          id: threadId,
          title: 'A new task with earlier work queued',
          status: 'idle',
          currentEpoch: 'earlier-task',
          messages: [
            {
              id: 'earlier-request',
              role: 'user',
              content: 'Refactor the auth module.',
              toolCalls: [],
              createdAt: 1,
            },
            {
              id: 'active-hook',
              role: 'user',
              content: firstPrompt,
              origin,
              toolCalls: [],
              createdAt: 2,
            },
            {
              id: 'earlier-hook',
              role: 'user',
              content: hookPrompt,
              origin,
              toolCalls: [],
              createdAt: 3,
            },
          ],
          pendingMessages: [
            {
              messageId: 'active-hook',
              payload: { content: firstPrompt },
              createdAt: 2,
              origin,
              epoch: 'earlier-task',
            },
            {
              messageId: 'earlier-hook',
              payload: { content: hookPrompt },
              createdAt: 3,
              origin,
              epoch: 'earlier-task',
            },
          ],
          usage: { inputTokens: 0, outputTokens: 0 },
          createdAt: 1,
          updatedAt: 3,
        },
      ],
    })
    await browser.reloadSession()
    const hookSelector = '.conversation-queued [data-message-id="earlier-hook"]'
    const reply = 'Test the settings page with a saved value and a changed value.'
    const scenario = await installMockScenario(
      {
        title: 'Settings page tests',
        turns: [
          {
            user: firstPrompt,
            allowAbort: true,
            responses: [{ waitFor: 'auth-review', text: 'The auth review is complete.' }],
          },
          { user: humanPrompt, responses: [{ text: reply }] },
        ],
      },
      threadId,
    )
    try {
      await $(`.project-entry[data-project-id="${projectId}"] .project-row`).click()
      await scenario.waitForHold('auth-review')
      await expect($(hookSelector).$('.message-queued-badge')).toHaveText('QUEUED')
      await setComposerValue(humanPrompt)
      await submitComposer()
      const humanSelector = '.conversation-queued .msg-queued:not(.msg-hook-origin)'
      await expect($(humanSelector).$('.message-text')).toHaveText(humanPrompt)
      await $(humanSelector).$('.queued-send-now').click()
      await expectAssistantReply(reply)
      await expect($(hookSelector).$('.message-queued-badge')).toHaveText('HELD')
      await expect($(hookSelector).$('.message-text')).toHaveText(hookPrompt)
      await expect($(hookSelector).$('.queued-release')).toBeDisplayed()
      await expect($(hookSelector).$('.queued-send-now')).not.toBeExisting()
      await scenario.assertComplete()
      await saveElementScreenshot(hookSelector, 'queued-hook-held-after-human-task.png')
    } finally {
      await scenario.release('auth-review')
    }
  })
})
