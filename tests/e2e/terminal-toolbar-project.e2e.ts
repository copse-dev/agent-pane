import { $, browser, expect } from '@wdio/globals'
import { existsSync, mkdtempSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { removeE2eTree } from './helpers/remove-tree.ts'
import { saveAppScreenshot } from './helpers/screenshot.ts'
import { approveUnsandboxedTerminalIfPrompted } from './helpers/terminal-approval.ts'
import { resetUserData, seedEmptyProject, seedStableWorkspace } from './helpers/seed-config.ts'

// Provisional shard weight follows the 3.1s focused macOS run.
describe('Terminal toolbar on a local project', () => {
  let root = ''
  let outside = ''

  before(async function () {
    this.timeout(90_000)
    resetUserData()
    root = seedStableWorkspace()
    outside = mkdtempSync(join(homedir(), '.copse-terminal-toolbar-test-'))
    seedEmptyProject(root, 'terminal-toolbar-project')
    await browser.reloadSession()
    await $('.prompt-input').waitForExist({ timeout: 30_000 })
  })

  after(() => {
    if (outside) removeE2eTree(outside)
    resetUserData()
  })

  it('opens a working toolbar terminal and confines it on macOS', async () => {
    const windows = await browser.getWindowHandles()
    const outsidePath = join(outside, 'must-not-exist')
    const insidePath = join(root, 'toolbar-confined-probe.txt')
    const quoted = (path: string): string => "'" + path.replaceAll("'", "'\\''") + "'"

    await $('.titlebar-btn[aria-label="Open terminal"]').click()
    if (process.platform !== 'darwin') await approveUnsandboxedTerminalIfPrompted()
    const terminal = $('.terminal-container .xterm-screen')
    await terminal.waitForDisplayed({ timeout: 30_000 })
    await browser.waitUntil(
      () =>
        browser.execute(
          () => (document.querySelector('.xterm-rows')?.textContent ?? '').trim().length > 0,
        ),
      { timeout: 10_000, timeoutMsg: 'Project terminal produced no shell output' },
    )
    if (process.platform !== 'darwin') return
    const startup = await browser.execute(() => document.querySelector('.xterm-rows')?.textContent)
    expect(startup).not.toContain('The default interactive shell is now zsh')
    await saveAppScreenshot('terminal-toolbar-project.png')
    await terminal.click()
    const command =
      'printf ok > ' +
      quoted(insidePath) +
      '; printf no > ' +
      quoted(outsidePath) +
      ' 2>/dev/null || printf "\\nCOPSE_PROJECT_TERMINAL_READY\\n"'
    await browser.execute((text) => {
      const input = document.querySelector('.xterm-helper-textarea')
      if (!input) throw new Error('Terminal input missing')
      const data = new DataTransfer()
      data.setData('text/plain', text)
      input.dispatchEvent(
        new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }),
      )
    }, command)
    await browser.keys('Enter')
    await browser
      .waitUntil(
        () =>
          browser.execute(() =>
            Array.from(document.querySelectorAll('.xterm-rows > div')).some(
              (row) => row.textContent.trim() === 'COPSE_PROJECT_TERMINAL_READY',
            ),
          ),
        {
          timeout: 14_000,
          timeoutMsg: 'The toolbar did not open a working project-confined shell',
        },
      )
      .catch(async (error: unknown) => {
        console.error(
          'Terminal rows:',
          await browser.execute(() => document.querySelector('.xterm-rows')?.textContent),
        )
        console.error('Fixture files:', {
          inside: existsSync(insidePath),
          outside: existsSync(outsidePath),
        })
        throw error
      })
    expect(existsSync(insidePath)).toBe(true)
    expect(existsSync(outsidePath)).toBe(false)
    await expect($('#approval-dialog')).not.toBeDisplayed()
    expect(await browser.getWindowHandles()).toEqual(windows)
  })
})
