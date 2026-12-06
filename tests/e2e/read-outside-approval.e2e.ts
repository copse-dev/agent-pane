import { expectSeededMainBranch } from './helpers/branch-readiness.ts'
import { writeE2eEnv } from './helpers/e2e-env.ts'
import { submitComposer } from './helpers/composer.ts'
import {
  prepareMockToolTurn,
  prepareMockTurn,
  expectAssistantReply,
} from './helpers/mock-scenario.ts'
import { $, browser, expect } from '@wdio/globals'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resetUserData, seedEmptyProject, seedStableWorkspace } from './helpers/seed-config.ts'
import { saveAppScreenshot, saveElementScreenshot } from './helpers/screenshot.ts'

// A command that only reads outside the project asks the read-access question
// instead of the generic "Run outside sandbox?" escape hatch: the decision leads,
// the command sits behind "Show details", and expanding it reveals the narrower
// "Approve this command" answer next to the thread-wide Approve.
describe('read access outside the project approval', () => {
  before(async () => {
    resetUserData()
    writeE2eEnv({ COPSE_PANEL_MOCK_BRANCH: '' })
    // First-send checkout must use real local refs, independent of the CI source checkout.
    seedEmptyProject(seedStableWorkspace(), 'e2e-read-outside-project', {
      subagentsEnabled: false,
      model: 'claude-sonnet-4-6',
    })
    await browser.reloadSession()
    await $('.prompt-input').waitForExist({ timeout: 30_000 })
  })

  after(() => {
    resetUserData()
  })

  it('collapses the command and offers a per-command answer on expand', async () => {
    await prepareMockToolTurn(
      'List the files in my Copse profile.',
      { name: 'run_shell', args: { command: 'ls -la ~/.copse' } },
      'The profile directory listing was declined.',
    )
    await submitComposer()

    const dialog = await $('#approval-dialog').getElement()
    await dialog.waitForDisplayed({ timeout: 30_000 })

    await expect(dialog.$('.approval-heading')).toHaveText(
      'Allow read access outside of the project?',
    )
    const advice = await dialog.$('.approval-advice').getText()
    expect(advice).toContain('~/.copse')
    const grantedPaths = await dialog.$$('.approval-reasons li')
    expect(grantedPaths).toHaveLength(1)
    await expect(grantedPaths[0]).toHaveText('~/.copse')
    expect(advice).toContain('A listed directory can contain sensitive files')
    const footer = await dialog.$('.approval-footer').getText()
    expect(footer).toContain('Other paths ask again')

    // Collapsed: the command is in the DOM but not shown, and the per-command
    // button waits for the details it refers to.
    expect(await dialog.$('.approval-body').isDisplayed()).toBe(false)
    expect(await dialog.$('.approval-approve-once').isDisplayed()).toBe(false)
    await expectSeededMainBranch('e2e-read-outside-project')
    await saveAppScreenshot('read-outside-approval-collapsed.png')

    await dialog.$('.approval-details-toggle').click()
    expect(await dialog.$('.approval-body').getText()).toContain('ls -la ~/.copse')
    const approveOnce = dialog.$('.approval-approve-once')
    await approveOnce.waitForDisplayed({ timeout: 5_000 })
    await expect(approveOnce).toHaveText('Approve this command')
    await expectSeededMainBranch('e2e-read-outside-project')
    await saveAppScreenshot('read-outside-approval-expanded.png')

    await dialog.$('.approval-reject').click()
  })

  it('approves an external file read and reuses only that path for search', async function () {
    if (process.platform === 'win32') this.skip()
    // /etc/hosts is a non-credential, stable external file on both supported
    // sandbox platforms. Assert the actual tool result, not the mock reply.
    const scenario = await prepareMockTurn('Read the hosts file, then find localhost in it.', [
      { toolCalls: [{ name: 'read_file', args: { path: '/etc/hosts' } }] },
      {
        expectToolResults: [{ name: 'read_file', includes: 'localhost' }],
        toolCalls: [
          {
            name: 'search_code',
            args: { path: '/etc/hosts', pattern: 'localhost', fixed_string: true },
          },
        ],
      },
      {
        text: 'The approved hosts file contains localhost.',
        expectToolResults: [{ name: 'search_code', includes: 'localhost' }],
      },
    ])
    await submitComposer()
    const dialog = await $('#approval-dialog')
    await dialog.waitForDisplayed({ timeout: 30_000 })
    await expect(dialog.$('.approval-heading')).toHaveText(
      'Allow read access outside of the project?',
    )
    expect(await dialog.$('.approval-advice').getText()).toContain('/etc/hosts')
    await dialog.$('.approval-details-toggle').click()
    await expect(dialog.$('.approval-approve-once')).toHaveText('Approve this read')
    expect(await dialog.$('.approval-body').getText()).toContain('read_file: /etc/hosts')
    await saveAppScreenshot('external-file-read-approval.png')
    await dialog.$('.approval-approve').click()
    await scenario.waitForComplete()
    await scenario.assertComplete()
  })

  it('asks again when a linked directory precedes a parent segment', async function () {
    this.timeout(90_000)
    const root = mkdtempSync(
      join(process.platform === 'darwin' ? '/private/tmp' : tmpdir(), 'copse-e2e-read-link-'),
    )
    try {
      const granted = join(root, 'granted')
      mkdirSync(granted)
      const outside = join(root, 'outside')
      const sub = join(outside, 'sub')
      mkdirSync(sub, { recursive: true })
      writeFileSync(join(outside, 'note.txt'), 'outside the granted directory')
      symlinkSync(sub, join(granted, 'link'))
      const rawPath = `${granted}/link/../note.txt`

      await prepareMockToolTurn(
        'List this notes directory.',
        { name: 'run_shell', args: { command: `ls -la ${granted}` } },
        'The notes directory was listed.',
      )
      await submitComposer()
      const dialog = $('#approval-dialog')
      await dialog.waitForDisplayed({ timeout: 30_000 })
      await expect(dialog.$('.approval-heading')).toHaveText(
        'Allow read access outside of the project?',
      )
      await dialog.$('.approval-approve').click()
      await expectAssistantReply('The notes directory was listed.')

      await prepareMockToolTurn(
        'Read the linked note.',
        { name: 'run_shell', args: { command: `cat ${rawPath}` } },
        'The traversal read was declined.',
      )
      await submitComposer()
      await dialog.waitForDisplayed({ timeout: 30_000 })
      await expect(dialog.$('.approval-heading')).not.toHaveText(
        'Allow read access outside of the project?',
      )
      await expect(dialog).toHaveText(expect.stringContaining(rawPath))
      await saveElementScreenshot(
        '#approval-dialog .approval-heading',
        'read-outside-parent-traversal-reprompt.png',
      )
      await dialog.$('.approval-reject').click()
      await expectAssistantReply('The traversal read was declined.')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('names the destination of a symlink before granting read access', async function () {
    this.timeout(90_000)
    const root = mkdtempSync(
      join(process.platform === 'darwin' ? '/private/tmp' : tmpdir(), 'copse-e2e-read-dest-'),
    )
    try {
      const destination = join(root, 'notes.txt')
      const link = join(root, 'current.txt')
      writeFileSync(destination, 'ordinary notes')
      symlinkSync(destination, link)
      await prepareMockToolTurn(
        'Read the linked notes.',
        { name: 'run_shell', args: { command: `cat ${link}` } },
        'The linked notes were declined.',
      )
      await submitComposer()
      const dialog = $('#approval-dialog')
      await dialog.waitForDisplayed({ timeout: 30_000 })
      await expect(dialog.$('.approval-heading')).toHaveText(
        'Allow read access outside of the project?',
      )
      const advice = await dialog.$('.approval-advice').getText()
      expect(advice).toContain(`→ ${destination}`)
      // Keep the temporary directory's random suffix out of the reference
      // image after asserting the real destination shown to the user.
      await browser.execute((temporaryRoot) => {
        for (const item of document.querySelectorAll(
          '#approval-dialog .approval-advice, #approval-dialog .approval-reasons li',
        )) {
          const walker = document.createTreeWalker(item, NodeFilter.SHOW_TEXT)
          while (walker.nextNode()) {
            const node = walker.currentNode
            if (node.textContent) {
              node.textContent = node.textContent.replaceAll(temporaryRoot, '/outside/read-dest')
            }
          }
        }
      }, root)
      await saveElementScreenshot('#approval-dialog', 'read-outside-symlink-destination.png')
      await dialog.$('.approval-reject').click()
      await expectAssistantReply('The linked notes were declined.')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
