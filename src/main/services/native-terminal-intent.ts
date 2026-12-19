/** A native Menu action authorizes one terminal in its exact window and checkout. */
export interface NativeTerminalTarget {
  projectId: string
  threadId: string | null
  root: string
}

export class NativeTerminalIntent<Owner extends object> {
  private readonly pending = new WeakMap<Owner, { target: NativeTerminalTarget; at: number }>()

  private readonly now: () => number

  constructor(now: () => number = Date.now) {
    this.now = now
  }

  record(owner: Owner, target: NativeTerminalTarget): void {
    this.pending.set(owner, { target, at: this.now() })
  }

  clear(owner: Owner): void {
    this.pending.delete(owner)
  }

  consume(owner: Owner, target: NativeTerminalTarget): boolean {
    const grant = this.pending.get(owner)
    if (!grant) return false
    this.clear(owner)
    return (
      this.now() - grant.at < 3_000 &&
      grant.target.projectId === target.projectId &&
      grant.target.threadId === target.threadId &&
      grant.target.root === target.root
    )
  }
}
