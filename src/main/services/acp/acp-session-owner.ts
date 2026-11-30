/**
 * A thread's external agent lives in one process at a time: two processes must
 * never write one agent session (`acp-session-pool.ts`). With turns in the
 * resident turn host, the host's pool may still hold the thread's agent from
 * its last turn when a turn of the thread runs in the app (a machine
 * continuation, a turn the host cannot take). The app asks the host to let it
 * go first, here; the host has no such check, since the app lets its own go
 * before it sends the host a turn (`turn-host-link.ts`).
 */
let releaseElsewhere: ((threadId: string) => Promise<boolean>) | null = null

/** How this process asks another to let a thread's agent go; null for none. */
export function setAcpSessionElsewhere(
  release: ((threadId: string) => Promise<boolean>) | null,
): void {
  releaseElsewhere = release
}

/** Whether no other process holds the thread's agent now: false while one still works there. */
export function releaseAcpSessionElsewhere(threadId: string): Promise<boolean> {
  return releaseElsewhere?.(threadId) ?? Promise.resolve(true)
}
