import { mkdirSync } from 'node:fs'
import { $, $$, browser, expect } from '@wdio/globals'
import { resetUserData, seedE2eViewport, seedEmptyProject } from './helpers/seed-config.ts'
import { E2E_SCREENSHOT_DIR, saveElementScreenshot } from './helpers/screenshot.ts'

const PROJECT_ID = 'e2e-ssh-prompt-project'

type SshPromptKind = 'confirm' | 'secret'

async function requestPrompt(prompt: string, kind: SshPromptKind): Promise<void> {
  await browser.execute(
    (requestPromptText: string, requestKind: SshPromptKind) => {
      const bridge = window.__copseE2e
      if (!bridge) throw new Error('__copseE2e.requestSshPrompt unavailable')
      document.body.dataset['sshOutcome'] = 'pending'
      void bridge.requestSshPrompt(requestPromptText, requestKind).then((answer) => {
        // Record the outcome, never the credential, in the owning document.
        if (!answer || typeof answer !== 'object' || !('value' in answer)) return
        const remember = 'remember' in answer && answer.remember === true
        document.body.dataset['sshOutcome'] = remember
          ? 'remember'
          : answer.value === ''
            ? 'cancelled'
            : requestKind === 'confirm' && answer.value === 'yes'
              ? 'trusted'
              : 'once'
      })
    },
    prompt,
    kind,
  )
}

/** Drive the main-owned surface, without answering through the app renderer. */
async function review(
  title: string,
  detail: string,
  action: string,
  decision: 'escape' | 'approve',
  capture = false,
): Promise<void> {
  const owner = await browser.getWindowHandle()
  await browser.waitUntil(async () => (await browser.getWindowHandles()).length === 2, {
    timeout: 10_000,
    timeoutMsg: 'Expected exactly one isolated SSH review',
  })
  await expect($('#ssh-prompt-dialog')).not.toBeDisplayed()
  const child = (await browser.getWindowHandles()).find((handle) => handle !== owner)
  if (!child) throw new Error('Missing isolated SSH review')
  await browser.switchToWindow(child)
  try {
    await expect($('#confirmation-title')).toHaveText(title)
    await expect($('#confirmation-detail')).toHaveText(detail)
    await expect($('#confirmation-deny')).toBeDisplayed()
    await expect($$('#confirmation-choices button')).toBeElementsArrayOfSize(1)
    const approve = $('#confirmation-choices button')
    await expect(approve).toHaveText(action)
    await approve.waitForEnabled()
    if (capture) {
      await saveElementScreenshot('main[role="dialog"]', 'ssh-prompt-host-key.png', {
        frame: 'document',
      })
    }
    if (decision === 'escape') await browser.keys('Escape')
    else await approve.click()
  } finally {
    await browser.switchToWindow(owner)
  }
  await browser.waitUntil(async () => !(await browser.getWindowHandles()).includes(child))
}

describe('SSH prompt dialog', () => {
  before(async function () {
    this.timeout(90_000)
    mkdirSync(E2E_SCREENSHOT_DIR, { recursive: true })
    resetUserData()
    seedEmptyProject(process.cwd(), PROJECT_ID)
    seedE2eViewport()
    await browser.reloadSession()
    await $('.prompt-input').waitForExist({ timeout: 30_000 })
  })

  after(() => {
    resetUserData()
  })

  it('renders authentication prompts and treats Escape as cancellation', async function () {
    this.timeout(60_000)

    await requestPrompt("Enter passphrase for key '/Users/test/.ssh/id_ed25519':", 'secret')
    const dialog = await $('#ssh-prompt-dialog').getElement()
    await dialog.waitForDisplayed({ timeout: 10_000 })
    await expect(await dialog.$('.ssh-prompt-title').getElement()).toHaveText('SSH authentication')
    await expect(await dialog.$('.ssh-prompt-body').getElement()).toHaveText(
      expect.stringContaining('id_ed25519'),
    )
    await expect(await dialog.$('.ssh-prompt-input').getElement()).toHaveAttribute(
      'type',
      'password',
    )
    const secretInput = await dialog.$('.ssh-prompt-input').getElement()
    const mask = await secretInput.getCSSProperty('-webkit-text-security')
    expect(mask.value).toBe('disc')
    const fontSize = Number.parseFloat((await secretInput.getCSSProperty('font-size')).value ?? '')
    expect(fontSize).toBeGreaterThanOrEqual(16)
    // An ordinary submission must not request retention.
    await expect(await dialog.$('.ssh-prompt-remember').getElement()).toBeDisplayed()
    await expect(await dialog.$('.ssh-prompt-remember-input').getElement()).not.toBeSelected()
    await expect(await dialog.$('.ssh-prompt-remember-label').getElement()).toHaveText(
      'Remember for this session',
    )
    await saveElementScreenshot('#ssh-prompt-dialog', 'ssh-prompt-secret.png')

    await browser.keys(['Escape'])
    await dialog.waitForDisplayed({ reverse: true, timeout: 10_000 })
    await expect($('body')).toHaveAttribute('data-ssh-outcome', 'cancelled')
  })

  it('uses one isolated decision per host-key request and returns an empty answer on Escape', async () => {
    const prompt =
      'The authenticity of host dev.example cannot be established.\nED25519 key fingerprint is SHA256:EXAMPLE.\nContinue connecting?'
    await requestPrompt(prompt, 'confirm')
    await review('Trust SSH host key?', prompt, 'Trust host key', 'escape', true)
    await expect($('body')).toHaveAttribute('data-ssh-outcome', 'cancelled')
    await requestPrompt(prompt, 'confirm')
    await review('Trust SSH host key?', prompt, 'Trust host key', 'approve')
    await expect($('body')).toHaveAttribute('data-ssh-outcome', 'trusted')
    await requestPrompt(prompt, 'confirm')
    await review('Trust SSH host key?', prompt, 'Trust host key', 'escape')
    await expect($('body')).toHaveAttribute('data-ssh-outcome', 'cancelled')
  })

  it('uses ordinary answers once and requests independent consent only for explicit retention', async () => {
    const prompt = 'Passphrase for dev.example'
    const enter = async (remember: boolean): Promise<void> => {
      await requestPrompt(prompt, 'secret')
      await $('#ssh-prompt-dialog').waitForDisplayed()
      await expect($('.ssh-prompt-remember-input')).not.toBeSelected()
      await $('.ssh-prompt-input').setValue('fixture')
      if (remember) await $('.ssh-prompt-remember-input').click()
      await $('#ssh-prompt-form button[type="submit"]').click()
    }
    await enter(false)
    await expect($('body')).toHaveAttribute('data-ssh-outcome', 'once')
    expect(await browser.getWindowHandles()).toHaveLength(1)
    await enter(true)
    await review(
      'Remember SSH secret?',
      prompt + '\n\nRemember this secret for this session?',
      'Remember secret',
      'escape',
    )
    await expect($('body')).toHaveAttribute('data-ssh-outcome', 'cancelled')
    await enter(false)
    await expect($('body')).toHaveAttribute('data-ssh-outcome', 'once')
  })
})
