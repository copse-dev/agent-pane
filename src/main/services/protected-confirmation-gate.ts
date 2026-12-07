import { PROTECTED_CONFIRMATION_SETTLE_MS } from '@shared/protected-confirmation-settle.ts'

/** Each positive decision must refer to the current, already-presented page. */
export class ConfirmationPresentation {
  private page = 1
  private presentedAt: number | null = null

  private readonly now: () => number

  constructor(now: () => number = () => performance.now()) {
    this.now = now
  }

  reset(page: number): void {
    this.page = page
    this.presentedAt = null
  }

  acknowledge(page: unknown): boolean {
    if (page !== this.page || this.presentedAt !== null) return false
    this.presentedAt = this.now()
    return true
  }

  canAccept(page: unknown): boolean {
    return (
      page === this.page &&
      this.presentedAt !== null &&
      this.now() - this.presentedAt >= PROTECTED_CONFIRMATION_SETTLE_MS
    )
  }
}
