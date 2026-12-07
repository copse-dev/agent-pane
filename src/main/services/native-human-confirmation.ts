import { type WebContents } from 'electron'
import { nativeConfirmationPages } from './native-confirmation-pages.ts'
import { showProtectedConfirmation } from './protected-confirmation-overlay.ts'

const MAX_PENDING_CONFIRMATIONS = 32
const confirmationQueues = new WeakMap<WebContents, { tail: Promise<void>; pending: number }>()

/** A renderer request is not proof of a human decision. An isolated view owns this final step. */
export async function confirmNativeAction(
  sender: WebContents,
  options: { title: string; detail: string; approveLabel?: string },
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) return false
  if (options.title.length > 512) {
    throw new Error('The requested action is too large to confirm safely')
  }
  nativeConfirmationPages(options.detail)
  let queue = confirmationQueues.get(sender)
  if (!queue) {
    queue = { tail: Promise.resolve(), pending: 0 }
    confirmationQueues.set(sender, queue)
  }
  if (queue.pending >= MAX_PENDING_CONFIRMATIONS) return false
  const previous = queue.tail
  let release = (): void => undefined
  queue.tail = new Promise<void>((resolve) => {
    release = resolve
  })
  queue.pending += 1
  try {
    await previous
    if (signal?.aborted) return false
    return await showProtectedConfirmation(sender, options, signal)
  } finally {
    queue.pending -= 1
    release()
    if (queue.pending === 0) confirmationQueues.delete(sender)
  }
}
