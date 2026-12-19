import { $, browser } from '@wdio/globals'

/**
 * The chat composer is a contenteditable (`composer-editor.ts`), not a
 * `<textarea>`: WDIO's `setValue`/`getValue` operate on the `value` property
 * and are no-ops on it. Specs seed and read composer text through these
 * helpers, which go through the DOM the way the editor itself reads it.
 */
export async function setComposerValue(text: string): Promise<void> {
  await $('.prompt-input').waitForExist({ timeout: 30_000 })
  await browser.execute((t) => {
    const composer = document.querySelector('.prompt-input')
    if (!(composer instanceof HTMLElement)) throw new Error('.prompt-input not found')
    composer.focus()
    composer.textContent = t
    // Place the caret at the end before `input` so slash autocomplete
    // (`skill-picker` / mentions) sees the full query. A caret left at offset 0
    // or just after `/` yields an empty filter and lists every skill — Enter
    // then inserts the alphabetically-first match (e.g. `/agent-run-eval`)
    // instead of `/checkup`.
    const selection = window.getSelection()
    if (selection) {
      const range = document.createRange()
      range.selectNodeContents(composer)
      range.collapse(false)
      selection.removeAllRanges()
      selection.addRange(range)
    }
    composer.dispatchEvent(new Event('input', { bubbles: true }))
  }, text)
}

/** Visible composer text (paste chips read as their label + ✕). */
export async function composerText(): Promise<string> {
  return browser.execute(() => {
    const composer = document.querySelector('.prompt-input')
    return composer instanceof HTMLElement ? composer.textContent : ''
  })
}

/**
 * Accept the isolated native review opened by a human-originated prompt.
 *
 * Callers must opt in at the exact UI action that is expected to dispatch a
 * prompt. Keeping this explicit prevents unrelated security specs from
 * silently approving a forged renderer request.
 */
export async function acceptProtectedPrompt(
  mainHandleArg?: string,
  handlesBeforeArg?: string[],
): Promise<void> {
  const mainHandle = mainHandleArg ?? (await browser.getWindowHandle())
  const handlesBefore = new Set([mainHandle, ...(handlesBeforeArg ?? [])])
  const review: { handle?: string } = {}
  await browser.waitUntil(
    async () => {
      for (const handle of await browser.getWindowHandles()) {
        if (handlesBefore.has(handle)) continue
        try {
          await browser.switchToWindow(handle)
          const scheduled = await browser.execute(() => {
            // Electron advertises the new target before loadFile finishes. A
            // handle (or even a rendered form) alone is not a ready review:
            // onSeed populates the model label once the review can accept input.
            if (
              location.protocol !== 'file:' ||
              !location.pathname.endsWith('/protected-prompt.html') ||
              document.readyState !== 'complete' ||
              !document.querySelector('#protected-prompt-model')?.textContent.trim()
            ) {
              return false
            }
            const send = document.querySelector('#protected-prompt-send')
            if (!(send instanceof HTMLButtonElement) || send.disabled) return false
            // Electron destroys the modal when Main accepts. Let ChromeDriver
            // leave the child before sending so its session stays alive.
            window.setTimeout(() => {
              send.click()
            }, 250)
            return true
          })
          if (scheduled) {
            review.handle = handle
            return true
          }
        } catch (error: unknown) {
          // A transient target can disappear while ChromeDriver switches to it.
          // Real session or transport failures still fail the test.
          if (!(error instanceof Error) || !/no such window/i.test(error.message)) throw error
        } finally {
          await browser.switchToWindow(mainHandle)
        }
      }
      return false
    },
    {
      timeout: 15_000,
      timeoutMsg: 'Protected prompt window did not become ready',
    },
  )
  const protectedHandle = review.handle
  if (!protectedHandle) throw new Error('Protected prompt window handle is missing')
  await browser.waitUntil(
    async () => !(await browser.getWindowHandles()).includes(protectedHandle),
    {
      timeout: 15_000,
      timeoutMsg: 'Protected prompt window did not close after sending',
    },
  )
}

/** Submit a fixture prompt, accepting the real dirty-checkout warning if needed. */
export async function submitComposer(): Promise<void> {
  const handlesBefore = await browser.getWindowHandles()
  const mainHandle = await browser.getWindowHandle()
  if (!mainHandle) throw new Error('Main window handle is missing')
  const browserDemo = await browser.execute(
    () => document.documentElement.dataset['demoScenario'] !== undefined,
  )
  const dispatchesImmediately = await browser.execute(async () => {
    const activeThreadId =
      document.querySelector<HTMLElement>('.chat-row.selected')?.dataset['threadId']
    if (!activeThreadId) return true
    return !(await window.api.agent.runningThreadIds()).includes(activeThreadId)
  })
  await $('.submit-btn').click()
  let confirmedDirtyCheckout = false
  let confirmedCurrentBranch = false
  await browser.waitUntil(
    async () => {
      const continueHere = $('.composer-branch-continue-btn')
      if (!confirmedCurrentBranch && (await continueHere.isDisplayed())) {
        confirmedCurrentBranch = true
        await continueHere.click()
        await continueHere.waitForDisplayed({ reverse: true })
        await $('.submit-btn').click()
      }
      const sendAnyway = $('.composer-dirty-send-btn')
      if (!confirmedDirtyCheckout && (await sendAnyway.isDisplayed())) {
        confirmedDirtyCheckout = true
        await sendAnyway.click()
      }
      return (await composerText()).trim() === ''
    },
    { timeout: 30_000, interval: 100, timeoutMsg: 'The composer prompt did not submit' },
  )
  // Human prompts that dispatch now cross the real isolated entry surface.
  // Queued prompts open it later when their active turn finishes, so leave
  // those queued for the owning spec to observe.
  // The browser demo's supported API is an in-renderer mock: it has no main
  // process or native windows, and its composer call has already dispatched
  // the selected trace by this point. Electron E2E must cross the real
  // protected surface before the owning spec observes a turn.
  if (dispatchesImmediately && !browserDemo) {
    await acceptProtectedPrompt(mainHandle, handlesBefore)
  }
}
