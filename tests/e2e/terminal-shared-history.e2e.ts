import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { $, browser, expect } from '@wdio/globals'
import { saveAppScreenshot } from './helpers/screenshot.ts'
import { approveUnsandboxedTerminalIfPrompted } from './helpers/terminal-approval.ts'
import {
  e2eWorkspaceDir,
  resetUserData,
  seedStableWorkspace,
  writeSeedConfig,
} from './helpers/seed-config.ts'
import { TERMINAL_HISTORY_FILENAME } from '../../src/shared/terminal/terminal-history.ts'

const PROJECT_ID = 'e2e-shared-terminal-history-project'
const THREAD_A_ID = 'e2e-shared-terminal-history-thread-a'
const THREAD_B_ID = 'e2e-shared-terminal-history-thread-b'
const HISTORY_MARKER = 'copse-shared-history-marker-2433'

// Only one thread's Shells tab is ever shown at a time, but a background
// thread's tab stays mounted (hidden) so its shell survives the switch
// (terminals-pane.ts, issue #502) — a bare `.xterm-rows`/`.xterm-helper-textarea`
// query would silently grab the wrong thread's terminal once a second tab
// exists. `is-active` is exclusive across every tab in the pane (`setActiveTab`),
// so scoping every query to it always resolves the terminal currently on screen.
async function activeTerminalText(): Promise<string> {
  return browser.execute(
    () => document.querySelector('.terminals-tab-panel.is-active .xterm-rows')?.textContent ?? '',
  )
}

function activeTerminalScreen(): ReturnType<typeof $> {
  return $('.terminals-tab-panel.is-active .xterm-screen')
}

async function enterTerminalCommand(command: string): Promise<void> {
  await activeTerminalScreen().click()
  await browser.execute((text) => {
    const input = document.querySelector('.terminals-tab-panel.is-active .xterm-helper-textarea')
    if (!input) throw new Error('Active terminal input missing')
    const clipboardData = new DataTransfer()
    clipboardData.setData('text/plain', text)
    input.dispatchEvent(
      new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }),
    )
  }, command)
  await browser.keys('Enter')
}

async function composerIsFocused(): Promise<boolean> {
  return browser.execute(() => {
    const el = document.activeElement
    return el instanceof HTMLElement && el.classList.contains('prompt-input')
  })
}

async function waitForShellReady(label: string): Promise<void> {
  await browser.waitUntil(
    async () => {
      const text = await activeTerminalText()
      return (
        text.length > 0 &&
        !/posix_spawnp failed/i.test(text) &&
        !/Failed to start terminal/i.test(text)
      )
    },
    { timeout: 20_000, timeoutMsg: `expected ${label} shell to spawn without error` },
  )
}

describe('terminal command history across threads', function () {
  this.timeout(120_000)

  before(async function () {
    this.timeout(90_000)
    resetUserData()
    const workspaceRoot = seedStableWorkspace()
    const now = Date.now()
    writeSeedConfig({
      projects: [{ id: PROJECT_ID, path: workspaceRoot, name: 'workspace' }],
      activeProjectId: PROJECT_ID,
      activeThreadId: THREAD_A_ID,
      [`threads:${PROJECT_ID}`]: [
        {
          id: THREAD_A_ID,
          title: 'Thread A',
          status: 'idle',
          messages: [],
          // Both threads are otherwise "blank" (no messages, idle) — without an
          // unsubmitted draft, `normalizeBlankThreads` (thread-helpers.ts) prunes
          // every empty blank thread except the active one, so thread B would
          // never make it into the sidebar to switch to. Mirrors
          // thread-worktree-terminal.e2e.ts's fixture for the same reason.
          draftPrompt: 'keep thread A fixture',
          usage: { inputTokens: 0, outputTokens: 0 },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: THREAD_B_ID,
          title: 'Thread B',
          status: 'idle',
          messages: [],
          draftPrompt: 'keep thread B fixture',
          usage: { inputTokens: 0, outputTokens: 0 },
          createdAt: now + 1,
          updatedAt: now + 1,
        },
      ],
    })
    await browser.reloadSession()
  })

  after(() => {
    resetUserData()
  })

  it('isolates confined terminal history and preserves approved shell history', async function () {
    this.timeout(120_000)
    await $('.prompt-input').waitForExist({ timeout: 30_000 })
    const threadARow = await $(`.chat-row[data-thread-id="${THREAD_A_ID}"]`).getElement()
    await expect(threadARow).toHaveElementClass('selected')

    const terminalBtn = await $('.titlebar-btn[aria-label="Open terminal"]').getElement()
    await terminalBtn.click()
    const confined = process.platform === 'darwin'
    if (!confined) await approveUnsandboxedTerminalIfPrompted()

    const shellA = await $('.terminals-tab-panel.is-active .terminal-container .xterm').getElement()
    await shellA.waitForExist({ timeout: 30_000 })
    await waitForShellReady('thread A')

    const historyCommand = `echo ${HISTORY_MARKER}`
    await enterTerminalCommand(historyCommand)
    await browser.waitUntil(async () => (await activeTerminalText()).includes(HISTORY_MARKER), {
      timeout: 30_000,
      timeoutMsg: 'expected the marker echoed in thread A shell',
    })
    const historyPath = join(e2eWorkspaceDir(), PROJECT_ID, TERMINAL_HISTORY_FILENAME)
    if (confined) {
      assert.ok(
        !existsSync(historyPath),
        'the confined shell must not write the shared history file',
      )
    } else {
      await browser.waitUntil(
        () => existsSync(historyPath) && readFileSync(historyPath, 'utf8').includes(HISTORY_MARKER),
        { timeout: 15_000, timeoutMsg: 'expected the approved shell to update its shared history' },
      )
    }

    // Simulate the user having been typing in the composer before switching
    // threads; `.chat-row` is a plain (non-focusable) div, so a native click on
    // it leaves focus exactly where it was unless app code moves it. Earlier
    // code (`onScopeSwitch`/`setActiveTab` in terminals-pane.ts) unconditionally
    // called `tab.term.focus()` on every thread switch while terminal mode was
    // active, stealing focus from the composer the instant a thread's Shells
    // tab was restored or spawned.
    await $('.prompt-input').click()
    await expect(composerIsFocused()).resolves.toBe(true)

    // Switch to thread B: it has no Shells tab yet, so the terminal pane
    // (already open from thread A) spawns a fresh PTY for it automatically
    // (`onScopeSwitch` in terminals-pane.ts).
    const threadBRow = await $(`.chat-row[data-thread-id="${THREAD_B_ID}"]`).getElement()
    await threadBRow.click()
    await expect(threadBRow).toHaveElementClass('selected')
    if (!confined) await approveUnsandboxedTerminalIfPrompted()
    await expect(composerIsFocused()).resolves.toBe(true)

    const shellB = await $('.terminals-tab-panel.is-active .terminal-container .xterm').getElement()
    await shellB.waitForExist({ timeout: 30_000 })
    await waitForShellReady('thread B')
    await expect(composerIsFocused()).resolves.toBe(true)

    await activeTerminalScreen().click()
    await browser.keys(['\uE013'])
    if (confined) {
      assert.ok(!(await activeTerminalText()).includes(HISTORY_MARKER))
      assert.ok(!existsSync(historyPath))
      return
    }
    await browser.waitUntil(async () => (await activeTerminalText()).includes(HISTORY_MARKER), {
      timeout: 15_000,
      timeoutMsg: "expected thread B's approved shell to recall thread A's command",
    })

    // Leave the canvas cursor unfocused at its steady outline for capture.
    await $('.titlebar-btn[aria-label="Open terminal"]').execute((button) => {
      button.focus()
    })
    await expect($('.titlebar-btn[aria-label="Open terminal"]')).toBeFocused()
    await saveAppScreenshot('terminal-shared-history-recalled.png')
  })
})
