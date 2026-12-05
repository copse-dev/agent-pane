/**
 * Messages a paired phone sends while Copse is closed
 * (`docs/plans/harness-worker-roadmap.md`, R7 step 3). The host runs each as
 * a turn on the thread it names, after any turn already running there, so the
 * phone can keep a conversation going with no desktop window.
 *
 * A message with no thread starts a new one in the project, and a blank
 * thread gets its checkout before the first message, as the app's phone path
 * does (R9 step 2). One image may come with the text. Archived threads are
 * refused, as the app refuses them.
 */

import type {
  MobileChatRequest,
  MobileChatResult,
  MobilePlanReview,
} from '../../../shared/mobile-chat.ts'

/** How long the host waits before trying again on a thread a turn still holds. */
const BUSY_RETRY_MS = 1_000
/** Messages one thread may have waiting or running at once. */
const PER_THREAD_LIMIT = 3

/** Why the host leaves a thread to the desktop, or null when it can run the message. */
export type ThreadRefusal = 'missing' | 'archived' | 'model-elsewhere' | 'plan-changed' | null

/** What one phone message carries into a turn. */
export interface PhoneTurnInput {
  text: string
  /** A validated `data:image/...` URL, as the mobile server accepts it. */
  image?: string
  /** The plan revision the sender reviewed, checked again when the turn starts. */
  planReview?: MobilePlanReview
}

export interface HostPhoneMessageDependencies {
  /** Whether a turn holds the thread now. */
  busy: (projectId: string, threadId: string) => boolean
  /** Whether the host can take messages at all: not while it is retiring. */
  accepting: () => boolean
  /**
   * Whether the host can run a message on this thread. `planReview` is the plan
   * revision the sender reviewed, which must still be the thread's, as the app
   * checks it (`admitReviewedMobilePlan`).
   */
  refusal: (
    projectId: string,
    threadId: string,
    planReview: MobilePlanReview | undefined,
  ) => Promise<ThreadRefusal>
  /** Start a new thread in the project for a message that names none; resolves its id. */
  create: (projectId: string) => Promise<string>
  /**
   * Claim the thread, then write the message and run the turn it starts.
   * Resolves `busy`, having written nothing, when a turn took the thread first.
   */
  run: (projectId: string, threadId: string, input: PhoneTurnInput) => Promise<'ran' | 'busy'>
  log: (line: string) => void
  /** Tests replace it. */
  wait?: (ms: number) => Promise<void>
}

/** What the phone sent, as the mobile server hands it to the host. */
type PhoneMessage = MobileChatRequest

const REFUSALS: Record<Exclude<ThreadRefusal, null>, string> = {
  missing: 'That thread is not on this computer.',
  archived: 'Thread unavailable.',
  'plan-changed': 'The thread plan changed. Refresh it on your phone and review it before sending.',
  'model-elsewhere': "Open Copse on the desktop to use this thread's model.",
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms).unref()
  })
}

export class HostPhoneMessages {
  private readonly deps: HostPhoneMessageDependencies
  /** Each thread's last message waiting or running; the next runs after it. */
  private readonly tails = new Map<string, { tail: Promise<void>; count: number }>()

  constructor(deps: HostPhoneMessageDependencies) {
    this.deps = deps
  }

  /** Whether a phone message is waiting or running on any thread. */
  get pending(): boolean {
    return this.tails.size > 0
  }

  async submit(message: PhoneMessage): Promise<MobileChatResult> {
    const { projectId } = message
    if (!this.deps.accepting())
      return { ok: false, error: 'Open the Copse desktop window to send a message.' }
    const input: PhoneTurnInput = {
      text: message.text || 'Please look at this image.',
      ...(message.image === undefined ? {} : { image: message.image }),
      ...(message.planReview === undefined ? {} : { planReview: message.planReview }),
    }
    // A new thread has no plan, so no plan review can be current for it.
    if (message.threadId === null && message.planReview !== undefined)
      return { ok: false, error: REFUSALS['plan-changed'] }
    const threadId = message.threadId ?? (await this.newThread(projectId))
    if (threadId === null)
      return { ok: false, error: 'Copse could not start a new thread. Try sending again.' }
    const refusal = await this.deps.refusal(projectId, threadId, message.planReview)
    if (refusal !== null) return { ok: false, error: REFUSALS[refusal] }
    const key = `${projectId}\0${threadId}`
    const before = this.tails.get(key)
    if ((before?.count ?? 0) >= PER_THREAD_LIMIT)
      return {
        ok: false,
        error: 'Messages are already waiting on this thread. Try again once they have run.',
      }
    const queued = before !== undefined || this.deps.busy(projectId, threadId)
    const tail = (before?.tail ?? Promise.resolve())
      .then(() => this.runWhenFree(projectId, threadId, input))
      .catch((error: unknown) => {
        this.deps.log(
          `thread ${threadId}: phone message failed: ${error instanceof Error ? error.message : String(error)}`,
        )
      })
    const entry = { tail, count: (before?.count ?? 0) + 1 }
    this.tails.set(key, entry)
    void tail.then(() => {
      const current = this.tails.get(key)
      if (current === undefined) return
      if (current.tail === tail) this.tails.delete(key)
      else current.count--
    })
    return { ok: true, threadId, queued }
  }

  private async newThread(projectId: string): Promise<string | null> {
    try {
      return await this.deps.create(projectId)
    } catch (error) {
      this.deps.log(
        `project ${projectId}: could not start a phone thread: ${error instanceof Error ? error.message : String(error)}`,
      )
      return null
    }
  }

  /** Run once no turn holds the thread: a schedule or a wake may be running there. */
  private async runWhenFree(
    projectId: string,
    threadId: string,
    input: PhoneTurnInput,
  ): Promise<void> {
    const wait = this.deps.wait ?? delay
    for (;;) {
      if (!this.deps.busy(projectId, threadId)) {
        if ((await this.deps.run(projectId, threadId, input)) === 'ran') return
      }
      await wait(BUSY_RETRY_MS)
    }
  }
}
