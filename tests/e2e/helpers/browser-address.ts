import { $, browser } from '@wdio/globals'

const ACTIVE_ADDRESS = '.browser-tab-panel.is-active .browser-url-input'

/**
 * Navigate the active Browser tab the way a user does: type the address and
 * press Enter. Enter is the submit path at every pane width. The text Go
 * button hides when the toolbar is narrow (360px or less; see
 * `.browser-go-btn` in layout.css), so a spec that clicks it breaks whenever
 * the pane is narrow. Enter and Go both call the same `navigateTab`.
 */
export async function navigateActiveBrowserTab(url: string): Promise<void> {
  const input = $(ACTIVE_ADDRESS)
  await input.waitForDisplayed({ timeout: 10_000 })
  await input.setValue(url)
  await browser.keys('Enter')
}

/**
 * Show a fixed port in the active Browser tab's address bar for a capture.
 * Fixture servers listen on an ephemeral port, so the address
 * (`http://127.0.0.1:43120/page`) changed on every run and every capture that
 * showed it drifted (#3693). The text pins in `screenshot.ts` rewrite text
 * nodes and cannot reach an input's value, so this swaps the value directly.
 * Setting `value` fires no `input` event, so the app does not navigate or
 * re-render. Returns a restore function to call once the capture is saved.
 */
export async function pinBrowserAddressPortForCapture(): Promise<() => Promise<void>> {
  const real = await browser.execute((selector: string) => {
    const input = document.querySelector<HTMLInputElement>(selector)
    if (!input) throw new Error(`pinBrowserAddressPortForCapture: no ${selector}`)
    const live = input.value
    const pinned = live.replace(/^(https?:\/\/(?:127\.0\.0\.1|localhost)):\d+(?=\/|$)/, '$1:4000')
    if (pinned === live) {
      throw new Error(
        `pinBrowserAddressPortForCapture: ${live} has no loopback port, so there is nothing to pin`,
      )
    }
    input.value = pinned
    return live
  }, ACTIVE_ADDRESS)
  return async () => {
    await browser.execute(
      (selector: string, value: string) => {
        const input = document.querySelector<HTMLInputElement>(selector)
        if (input) input.value = value
      },
      ACTIVE_ADDRESS,
      real,
    )
  }
}
