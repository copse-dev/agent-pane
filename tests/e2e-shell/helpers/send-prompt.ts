import { $, browser } from '@wdio/globals'
import { composerText } from '../../e2e/helpers/composer.ts'

/**
 * Send what the composer holds as the user sends it, through the branch
 * question a seeded checkout can raise first. Unlike the Electron suite's
 * `submitComposer`, no protected review window follows: the shell cannot open
 * it yet, so the specs turn it off.
 */
export async function sendPrompt(): Promise<void> {
  await $('.submit-btn').click()
  await browser.waitUntil(
    async () => {
      const continueHere = $('.composer-branch-continue-btn')
      if (await continueHere.isDisplayed()) {
        await continueHere.click()
        await continueHere.waitForDisplayed({ reverse: true })
        await $('.submit-btn').click()
      }
      const sendAnyway = $('.composer-dirty-send-btn')
      if (await sendAnyway.isDisplayed()) await sendAnyway.click()
      return (await composerText()).trim() === ''
    },
    { timeout: 30_000, interval: 200, timeoutMsg: 'the prompt was not sent' },
  )
}

/** Turn off what the shell does not offer: the agent's browser and protected prompt review. */
export async function turnOffWhatTheShellLacks(): Promise<void> {
  await browser.execute(async () => {
    await window.api.settings.set('browserToolsEnabled', false)
    await window.api.settings.set('protectedConfirmationsEnabled', false)
  })
}
