import { randomUUID } from 'node:crypto'
import type { RendererPromptTarget } from '../renderer-prompt-target.ts'
import type { SshPromptRequest, SshPromptResponse } from './ssh-prompt.ts'

type Review = (signal: AbortSignal) => Promise<boolean>

/** Main owns expiry; renderer dismissal follows the exact request and owner. */
export class SshPromptLifecycle {
  private readonly pending = new Map<
    string,
    {
      request: SshPromptRequest
      owner: RendererPromptTarget
      review?: AbortController
      resolve: (result: SshPromptResponse) => void
    }
  >()

  request(
    req: SshPromptRequest,
    dest: RendererPromptTarget,
    reviewHostKey?: Review,
  ): Promise<SshPromptResponse> {
    if (dest.isDestroyed()) return Promise.resolve({ value: '' })
    return new Promise((resolve) => {
      const id = randomUUID()
      const direct = req.kind === 'confirm' && reviewHostKey
      const timer = setTimeout(() => {
        this.settle(id, { value: '' })
      }, 60_000)
      timer.unref()
      this.pending.set(id, {
        request: req,
        owner: dest,
        resolve: (result) => {
          clearTimeout(timer)
          try {
            if (!direct && !dest.isDestroyed()) dest.send('ssh-prompt:dismissed', id)
          } finally {
            resolve(result)
          }
        },
      })
      // Host trust is one decision. Never send the request or its ID to the
      // ordinary renderer when the isolated review can take it directly.
      if (direct) {
        void this.review(id, { value: 'yes' }, direct)
        return
      }
      try {
        dest.send('ssh:prompt-request', { ...req, id })
      } catch {
        this.settle(id, { value: '' })
      }
    })
  }

  requestFor(id: string, sender: RendererPromptTarget): SshPromptRequest | undefined {
    const entry = this.pending.get(id)
    return entry?.owner === sender && !entry.review ? entry.request : undefined
  }

  /** A pending answer is only a proposal until its main-owned review succeeds. */
  async review(id: string, answer: SshPromptResponse, decide: Review): Promise<void> {
    const entry = this.pending.get(id)
    if (!entry || entry.review) return
    entry.review = new AbortController()
    try {
      const accepted = await decide(entry.review.signal)
      this.settle(id, accepted && !entry.owner.isDestroyed() ? answer : { value: '' })
    } catch {
      this.settle(id, { value: '' })
    }
  }

  settle(id: string, result: SshPromptResponse): void {
    const entry = this.pending.get(id)
    if (!entry) return
    this.pending.delete(id)
    entry.review?.abort()
    // A renderer can disappear between the isDestroyed check and send.
    try {
      entry.resolve(result)
    } catch {
      // The promise was settled in the callback's finally block.
    }
  }

  cancelAll(): void {
    for (const id of this.pending.keys()) this.settle(id, { value: '' })
  }
}
