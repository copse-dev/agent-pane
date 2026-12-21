import { $, browser, expect } from '@wdio/globals'

type TerminalApproval = { kind: 'legacy' | 'protected'; handle: string }
const PROTECTED_TITLE = 'Open an unsandboxed terminal?'
const LEGACY_TITLE = 'Open unsandboxed terminal?'

/** Locate a matching approval and restore the current WebDriver target. */
async function terminalApprovalTarget(): Promise<TerminalApproval | null> {
  const owner = await browser.getWindowHandle()
  // Electron exposes each WebContentsView as another page target, not as a
  // child of #app. Match the isolated document and the exact prompt title.
  for (const handle of await browser.getWindowHandles()) {
    if (handle === owner) continue
    try {
      await browser.switchToWindow(handle)
      const url = new URL(await browser.getUrl())
      if (url.protocol !== 'file:' || !url.pathname.endsWith('/protected-confirmation.html')) {
        continue
      }
      if ((await $('#confirmation-title').getText()) === PROTECTED_TITLE) {
        return { kind: 'protected', handle }
      }
    } finally {
      await browser.switchToWindow(owner)
    }
  }
  const legacy = await $('#approval-dialog')
    .isDisplayed()
    .catch(() => false)
  if (legacy) return { kind: 'legacy', handle: owner }
  return null
}

/** Is an integrated-terminal approval up right now? Does not answer it. */
export async function approvalDialogShowing(): Promise<boolean> {
  return (await terminalApprovalTarget()) !== null
}

/**
 * Drive the visible controls, never a renderer API or a test-mode auto-answer.
 * A caller must explicitly choose; discovery itself has no decision side effect.
 */
export async function decideUnsandboxedTerminal(
  approve: boolean,
  options: { beforeDecision?: () => Promise<void>; requireProtected?: boolean } = {},
): Promise<'protected' | 'legacy' | null> {
  const found: { target: TerminalApproval | null } = { target: null }
  const present = await browser
    .waitUntil(
      async () => {
        found.target = await terminalApprovalTarget()
        return found.target !== null
      },
      { timeout: process.platform === 'darwin' ? 1_000 : 10_000 },
    )
    .then(() => true)
    .catch((error: unknown) => {
      if (options.requireProtected) throw error
      return false
    })
  const target = found.target
  if (!present || !target) return null
  const owner = await browser.getWindowHandle()
  if (target.kind === 'protected') {
    if (options.requireProtected) await expect($('#approval-dialog')).not.toBeDisplayed()
    try {
      await browser.switchToWindow(target.handle)
      await expect($('#confirmation-title')).toHaveText(PROTECTED_TITLE)
      await options.beforeDecision?.()
      const action = approve ? $('#confirmation-choices button') : $('#confirmation-deny')
      if (approve) await expect(action).toHaveText('Open terminal')
      await action.waitForEnabled()
      await action.click()
    } finally {
      await browser.switchToWindow(owner)
    }
    await browser.waitUntil(async () => !(await browser.getWindowHandles()).includes(target.handle))
    return 'protected'
  }
  if (options.requireProtected)
    throw new Error('Expected the isolated terminal approval, not the legacy dialog')
  const dialog = $('#approval-dialog')
  await expect(dialog.$('.approval-heading')).toHaveText(LEGACY_TITLE)
  await options.beforeDecision?.()
  await dialog.$(approve ? '.approval-approve' : '.approval-reject').click()
  await dialog.waitForDisplayed({ reverse: true, timeout: 10_000 })
  return 'legacy'
}

/** Ordinary project terminals often need no approval. Existing specs opt in to approval. */
export async function approveUnsandboxedTerminalIfPrompted(): Promise<void> {
  await decideUnsandboxedTerminal(true)
}
