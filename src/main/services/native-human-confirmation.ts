import { type WebContents } from 'electron'
import { nativeConfirmationPages } from './native-confirmation-pages.ts'
import {
  showProtectedChoices,
  showProtectedConfirmation,
  type ProtectedChoice,
} from './protected-confirmation-overlay.ts'

const MAX_PENDING_CONFIRMATIONS = 32
const confirmationQueues = new WeakMap<WebContents, { tail: Promise<void>; pending: number }>()

type ConfirmationOptions = { title: string; detail: string; approveLabel?: string }

/** A renderer request is not proof of a human decision. An isolated view owns this final step. */
export function confirmNativeAction(
  sender: WebContents,
  options: ConfirmationOptions,
  signal?: AbortSignal,
): Promise<boolean> {
  return queuedDecision(sender, options, signal, false, () =>
    showProtectedConfirmation(sender, options, signal),
  )
}

export function chooseNativeAction(
  sender: WebContents,
  options: ConfirmationOptions & { choices: readonly ProtectedChoice[] },
  signal: AbortSignal,
): Promise<string | null> {
  return queuedDecision(sender, options, signal, null, () =>
    showProtectedChoices(sender, options, signal),
  )
}

async function queuedDecision<T>(
  sender: WebContents,
  options: ConfirmationOptions,
  signal: AbortSignal | undefined,
  refusal: T,
  show: () => Promise<T>,
): Promise<T> {
  if (signal?.aborted) return refusal
  if (options.title.length > 512) {
    throw new Error('The requested action is too large to confirm safely')
  }
  nativeConfirmationPages(options.detail)
  let queue = confirmationQueues.get(sender)
  if (!queue) {
    queue = { tail: Promise.resolve(), pending: 0 }
    confirmationQueues.set(sender, queue)
  }
  if (queue.pending >= MAX_PENDING_CONFIRMATIONS) return refusal
  const previous = queue.tail
  let release = (): void => undefined
  queue.tail = new Promise<void>((resolve) => {
    release = resolve
  })
  queue.pending += 1
  try {
    await previous
    if (signal?.aborted) return refusal
    return await show()
  } finally {
    queue.pending -= 1
    release()
    if (queue.pending === 0) confirmationQueues.delete(sender)
  }
}
