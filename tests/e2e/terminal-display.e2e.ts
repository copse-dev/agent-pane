import { $, browser, expect } from '@wdio/globals'
import { mkdirSync } from 'node:fs'
import { resetUserData, seedEmptyProject, seedStableWorkspace } from './helpers/seed-config.ts'
import { saveAppScreenshot, saveElementScreenshot } from './helpers/screenshot.ts'
import {
  COPSE_TINT_COLOR,
  applyAppearanceViaSettings,
  channelDistance,
  editorSurfacePaint,
} from './helpers/appearance.ts'
const PROJECT_ID = 'e2e-terminal-project'

async function xtermText(): Promise<string> {
  return browser.execute(() => document.querySelector('.xterm-rows')?.textContent ?? '')
}

async function openTerminalReviewLink(url: string): Promise<void> {
  const screen = $('.terminal-container .xterm-screen')
  // The burn-in also runs this case alone, before any other test opens a PTY.
  if (!(await screen.isDisplayed())) {
    await $('.titlebar-btn[aria-label="Open terminal"]').click()
    await screen.waitForDisplayed({ timeout: 5_000 })
    const approval = $('#approval-dialog')
    const unsandboxed = await approval
      .waitForDisplayed({ timeout: 5_000 })
      .then(() => true)
      .catch(() => false)
    if (unsandboxed) {
      await expect(approval.$('.approval-heading')).toHaveText('Open unsandboxed terminal?')
      await approval.$('.approval-approve').click()
      await approval.waitForDisplayed({ reverse: true, timeout: 5_000 })
    }
    await browser.waitUntil(async () => (await xtermText()).trimEnd().endsWith('$'), {
      timeout: 5_000,
      timeoutMsg: 'expected the fixture shell prompt before typing the OSC 8 link',
    })
  }

  await screen.click()
  await browser.keys([
    `printf '\\033[2J\\033[H\\033]8;;${url}\\007Review PR #42\\033]8;;\\007\\n'`,
    '\uE007',
  ])
  const firstRow = await $('.terminal-container .xterm-rows > div:first-child').getElement()
  await expect(firstRow).toHaveText('Review PR #42')
  const { width } = await firstRow.getSize()
  const point = { x: 32 - Math.floor(width / 2), y: 0 }
  await firstRow.moveTo({ xOffset: point.x })
  await $('.terminal-container .xterm-cursor-pointer').waitForExist()
  await firstRow.click(point)
}

describe('integrated terminal', () => {
  before(async function () {
    this.timeout(90_000)
    resetUserData()
    seedEmptyProject(seedStableWorkspace(), PROJECT_ID)
    await browser.reloadSession()
  })

  after(() => {
    resetUserData()
  })

  it('opens a PTY shell, runs echo hello, and shows no spawn error', async function () {
    this.timeout(90_000)
    await $('.prompt-input').waitForExist({ timeout: 30_000 })

    const terminalBtn = await $('.titlebar-btn[aria-label="Open terminal"]').getElement()
    await terminalBtn.click()

    await $('#pane-files').waitForDisplayed({ timeout: 10_000 })
    await expect(terminalBtn).toHaveElementClass('active')

    await $('.terminal-container .xterm').waitForExist({ timeout: 30_000 })
    // User-initiated integrated terminals always spawn outside the project
    // sandbox. `ensureTerminalPermitted` only warns about that when there is no
    // sandbox to be outside of — `decideTerminalPermission` returns `allow` once
    // `isProjectSandboxEnabled()` is true (permission-gate.ts).
    //
    // So the prompt tracks whether the sandbox actually came up, not the
    // platform. This used to key on `process.platform !== 'darwin'` because
    // Linux had no backend at all; now it does, and whether ASRT starts depends
    // on the host having bubblewrap and socat — the app degrades quietly when
    // either is missing. A platform check cannot express that; only observing
    // the dialog can. Assert the wording whenever it does appear, so an
    // unexpected *different* prompt still fails.
    const approval = await $('#approval-dialog').getElement()
    const unsandboxed = await approval
      .waitForDisplayed({ timeout: 5_000 })
      .then(() => true)
      .catch(() => false)
    if (unsandboxed) {
      await expect(approval.$('.approval-heading')).toHaveText('Open unsandboxed terminal?')
      await approval.$('.approval-approve').click()
      await approval.waitForDisplayed({ reverse: true, timeout: 10_000 })
    }

    const chrome = await browser.execute(() => {
      const viewer = document.querySelector('.terminals-viewer-host')
      const container = document.querySelector('.terminal-container')
      if (!viewer || !container) return null
      const viewerStyle = getComputedStyle(viewer)
      const containerStyle = getComputedStyle(container)
      return {
        viewerBorderTopWidth: viewerStyle.borderTopWidth,
        containerPaddingTop: containerStyle.paddingTop,
        containerPaddingLeft: containerStyle.paddingLeft,
      }
    })
    expect(chrome).toEqual({
      viewerBorderTopWidth: '0px',
      containerPaddingTop: '0px',
      containerPaddingLeft: '0px',
    })

    // Shell text is inset from the pane divider like the agent-task output
    // panel, and the inset lives on the xterm element so FitAddon still sizes
    // the grid to the space left inside it (no clipped last column).
    const inset = await browser.execute(() => {
      const container = document.querySelector<HTMLElement>('.terminal-container')
      const screen = container?.querySelector<HTMLElement>('.xterm-screen')
      if (!container || !screen) return null
      const probe = document.createElement('div')
      probe.style.width = 'var(--spacing-sm)'
      probe.style.position = 'absolute'
      container.append(probe)
      const spacingSm = probe.getBoundingClientRect().width
      probe.remove()
      const containerRect = container.getBoundingClientRect()
      const screenRect = screen.getBoundingClientRect()
      return {
        spacingSm,
        left: screenRect.left - containerRect.left,
        right: containerRect.right - screenRect.right,
      }
    })
    expect(inset).not.toBeNull()
    expect(inset?.left).toBeGreaterThan(0)
    expect(inset?.left).toBe(inset?.spacingSm)
    expect(inset?.right).toBeGreaterThanOrEqual(inset?.spacingSm ?? Infinity)

    const viewportPaint = await browser.execute(() => {
      const container = document.querySelector<HTMLElement>('.terminal-container')
      const viewport = container?.querySelector<HTMLElement>('.xterm-viewport')
      if (!container || !viewport) return null

      // Resolve the custom property through a real CSS color declaration so the
      // comparison stays correct if the terminal palette changes later.
      const probe = document.createElement('span')
      probe.style.color = 'var(--xterm-bg)'
      container.append(probe)
      const themeBackground = getComputedStyle(probe).color
      probe.remove()

      return {
        themeBackground,
        viewportBackground: getComputedStyle(viewport).backgroundColor,
      }
    })
    expect(viewportPaint).not.toBeNull()
    expect(viewportPaint?.viewportBackground).toBe(viewportPaint?.themeBackground)
    expect(viewportPaint?.viewportBackground).not.toBe('rgb(0, 0, 0)')

    await browser.waitUntil(
      async () => {
        const text = await xtermText()
        return (
          text.length > 0 &&
          !/posix_spawnp failed/i.test(text) &&
          !/Failed to start terminal/i.test(text)
        )
      },
      {
        timeout: 20_000,
        timeoutMsg: 'expected integrated terminal to spawn without posix_spawnp error',
      },
    )

    // Leave the canvas cursor unfocused at its steady outline for capture.
    await $('.titlebar-btn[aria-label="Open terminal"]').execute((button) => {
      button.focus()
    })
    await expect($('.titlebar-btn[aria-label="Open terminal"]')).toBeFocused()
    await saveAppScreenshot('terminal-shell-prompt.png')

    // xterm's hidden textarea receives keyboard input after its visible screen is focused.
    await $('.terminal-container .xterm-screen').click()
    await browser.waitUntil(
      () =>
        browser.execute(
          () => document.activeElement?.classList.contains('xterm-helper-textarea') === true,
        ),
      { timeout: 5_000, timeoutMsg: 'clicking the terminal screen must focus its keyboard input' },
    )
    await browser.keys(['echo', ' ', 'hello', '\uE007'])

    await browser.waitUntil(async () => (await xtermText()).includes('hello'), {
      timeout: 30_000,
      timeoutMsg: 'expected echo hello output in xterm buffer',
    })

    // Leave the canvas cursor unfocused at its steady outline for capture.
    await $('.titlebar-btn[aria-label="Open terminal"]').execute((button) => {
      button.focus()
    })
    await expect($('.titlebar-btn[aria-label="Open terminal"]')).toBeFocused()
    await saveAppScreenshot('terminal-echo-hello.png')
  })

  // The xterm canvas takes its colours from a JS theme, not the cascade, so it
  // used to stay VS Code grey inside a teal pane under Strong + Copse (#3065).
  // Switching through Settings also proves the open terminal re-themes live.
  for (const theme of ['dark', 'light'] as const) {
    it(`paints the terminal from --bg-base under Strong + Copse (${theme})`, async function () {
      this.timeout(90_000)
      // Test-session amber must not override the user's requested Copse tint.
      await browser.execute(() => {
        document.documentElement.removeAttribute('data-automation-active')
      })
      await applyAppearanceViaSettings({
        theme,
        tintColor: COPSE_TINT_COLOR,
        tintStrength: 'strong',
      })
      const viewport = '.terminal-container .xterm-viewport'
      const scrollable = '.terminal-container .xterm-scrollable-element'
      await browser.waitUntil(
        async () => {
          const paint = await editorSurfacePaint([viewport, scrollable])
          return (
            channelDistance(paint.surfaces[viewport] ?? null, paint.token) <= 1 &&
            channelDistance(paint.surfaces[scrollable] ?? null, paint.token) <= 1
          )
        },
        { timeout: 10_000, timeoutMsg: `expected the ${theme} terminal to match --bg-base` },
      )
      const paint = await editorSurfacePaint([viewport])
      if (theme === 'dark') {
        // The exact marketing-site surface themes.css pins for this combination.
        expect(paint.token).toEqual([0, 46, 43])
      } else {
        // Light washes the teal into white: no longer the old flat #ffffff.
        const [red = 0, green = 0] = paint.token
        expect(paint.token).not.toEqual([255, 255, 255])
        expect(green).toBeGreaterThan(red)
      }
      await saveAppScreenshot(`terminal-copse-strong-${theme}.png`)
    })
  }

  it('shows the protected review for a valid terminal link and Escape returns focus', async function () {
    this.timeout(45_000)
    const url = 'https://github.invalid/org/repo/pull/42'
    const mainHandle = await browser.getWindowHandle()
    const handlesBefore = await browser.getWindowHandles()
    await openTerminalReviewLink(url)

    await browser.waitUntil(
      async () =>
        (await browser.getWindowHandles()).some((handle) => !handlesBefore.includes(handle)),
      { timeout: 10_000, timeoutMsg: 'expected the isolated terminal link review target' },
    )
    const child = (await browser.getWindowHandles()).find(
      (handle) => !handlesBefore.includes(handle),
    )
    if (!child) throw new Error('Protected terminal link review target is missing')
    await browser.switchToWindow(child)
    try {
      await expect($('#confirmation-title')).toHaveText('Open in system browser?')
      await expect($('#confirmation-detail')).toHaveText(`Destination: github.invalid\n${url}`)
      await expect($('#confirmation-deny')).toHaveText('Deny')
      const open = $('#confirmation-choices button')
      await expect(open).toHaveText('Open link')
      await expect(open).toBeEnabled()
      // Capture this separate view as diagnostic evidence, not a baseline update.
      mkdirSync('tests/e2e/artifacts', { recursive: true })
      await browser.saveScreenshot('tests/e2e/artifacts/terminal-link-protected-review.png')
      // Like the protected composer helper, let ChromeDriver leave the child
      // before it destroys itself. The Escape handler runs inside the real
      // isolated view; the primary renderer cannot dispatch to this document.
      await browser.execute(() => {
        window.setTimeout(() => {
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
        }, 250)
      })
    } finally {
      await browser.switchToWindow(mainHandle)
    }
    await browser.waitUntil(async () => !(await browser.getWindowHandles()).includes(child), {
      timeout: 10_000,
      timeoutMsg: 'Escape did not close the protected terminal link review',
    })
    await expect($('.terminal-container .xterm-helper-textarea')).toBeFocused()
  })

  it('sends an OSC 8 pull request link straight to main for review', async function () {
    this.timeout(30_000)
    // A userinfo URL exercises the real link click but must be refused before any view.
    await openTerminalReviewLink('https://user@github.invalid/org/repo/pull/42')
    const firstRow = await $('.terminal-container .xterm-rows > div:first-child').getElement()
    await expect(await $('#confirm-dialog').getElement()).not.toBeDisplayed()
    await expect($('.terminal-container .xterm-helper-textarea')).toBeFocused()
    await saveElementScreenshot(
      '.terminal-container .xterm-rows > div:first-child',
      'terminal-pr-link.png',
    )
  })
})
