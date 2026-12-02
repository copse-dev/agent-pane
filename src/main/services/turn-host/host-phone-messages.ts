/**
 * Messages a paired phone sends while Copse is closed
 * (`docs/plans/harness-worker-roadmap.md`, R7 step 3). The host runs each as
 * a turn on the thread it names, after any turn already running there, so the
 * phone can keep a conversation going with no desktop window.
 *
 * Starting a new thread, and sending an image, still need the desktop: a new
 * thread needs its checkout set up, which the app does.
 */

import type { MobileChatCommand, MobileChatResult } from '../../../shared/mobile-chat.ts'

/** How long the host waits before looking again at a thread a turn still holds. */
const BUSY_RETRY_MS = 1_000

export interface HostPhoneMessageDependencies {
  /** Whether a turn holds the thread now. */
  busy: (projectId: string, threadId: string) => boolean
  /** Whether the thread is saved in the profile. */
  exists: (projectId: string, threadId: string) => Promise<boolean>
  /** Add the message to the thread's transcript and run the turn it starts. */
  run: (projectId: string, threadId: string, text: string) => Promise<void>
  log: (line: string) => void
  /** Tests replace it. */
  wait?: (ms: number) => Promise<void>
}

type PhoneMessage = Omit<MobileChatCommand, 'id' | 'expiresAt'>

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms).unref()
  })
}

export class HostPhoneMessages {
  private readonly deps: HostPhoneMessageDependencies
  /** The last message waiting or running for each thread; the next runs after it. */
  private readonly tails = new Map<string, Promise<void>>()

  constructor(deps: HostPhoneMessageDependencies) {
    this.deps = deps
  }

  /** Whether a phone message is waiting or running on any thread. */
  get pending(): boolean {
    return this.tails.size > 0
  }

  async submit(message: PhoneMessage): Promise<MobileChatResult> {
    const { projectId, threadId, text } = message
    if (threadId === null)
      return { ok: false, error: 'Open Copse on the desktop to start a new thread.' }
    if (message.image !== undefined)
      return { ok: false, error: 'Open Copse on the desktop to send an image.' }
    if (!(await this.deps.exists(projectId, threadId)))
      return { ok: false, error: 'That thread is not on this computer.' }
    const key = `${projectId}\0${threadId}`
    const before = this.tails.get(key)
    const queued = before !== undefined || this.deps.busy(projectId, threadId)
    const next = (before ?? Promise.resolve()).then(async () => {
      await this.whenFree(projectId, threadId)
      await this.deps.run(projectId, threadId, text)
    })
    const tail = next.catch((error: unknown) => {
      this.deps.log(
        `thread ${threadId}: phone message failed: ${error instanceof Error ? error.message : String(error)}`,
      )
    })
    this.tails.set(key, tail)
    void tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key)
    })
    return { ok: true, threadId, queued }
  }

  /** Settles once no turn holds the thread: a schedule or a wake may be running there. */
  private async whenFree(projectId: string, threadId: string): Promise<void> {
    while (this.deps.busy(projectId, threadId)) await (this.deps.wait ?? delay)(BUSY_RETRY_MS)
  }
}
