import { setTimeout as delay } from 'node:timers/promises'

/**
 * A thread's external agent lives in one process at a time: two processes must
 * never write one agent session (`acp-session-pool.ts`). With turns in the
 * resident turn host, the host's pool may still hold the thread's agent from
 * its last turn when a turn of the thread runs in the app (a machine
 * continuation, a turn the host cannot take). The app asks the host to let it
 * go first, here. The app lets its own go before it sends the host a turn
 * (`turn-host-link.ts`), and a turn the host starts itself asks the attached
 * apps through this same hook (`turn-host.ts` `releaseInApp`).
 */
let releaseElsewhere: ((threadId: string) => Promise<boolean>) | null = null

/**
 * How long a turn waits before it asks once more, and then is refused as busy.
 * A refused turn is queued again at once, so a busy answer comes no sooner.
 */
let busyRetryMs = 2_000

/** How this process asks another to let a thread's agent go; null for none. */
export function setAcpSessionElsewhere(
  release: ((threadId: string) => Promise<boolean>) | null,
  options: { busyRetryMs?: number } = {},
): void {
  releaseElsewhere = release
  busyRetryMs = options.busyRetryMs ?? 2_000
}

/** Whether no other process holds the thread's agent now: false while one still works there. */
export async function releaseAcpSessionElsewhere(
  threadId: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const release = releaseElsewhere
  if (release === null) return true
  if (await release(threadId)) return true
  try {
    await delay(busyRetryMs, undefined, signal ? { signal } : {})
  } catch {
    // Stopped while waiting: refused at once, which records nothing.
    return false
  }
  return release(threadId)
}
