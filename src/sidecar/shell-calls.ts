/**
 * Requests to the shell and their answers, over the line in `./shell-link.ts`.
 *
 * Every native call here fails closed (`docs/plans/desktop-shell-client.md`,
 * "Native confirmations stay native"): with no shell attached, a shell whose
 * `hello` names another protocol or never comes, a shell that answers with an
 * error or with something that does not fit the request, or a shell that
 * exits before it answers, the request settles as `null`, which each caller
 * turns into its own cancel. An `error` fails only its own request (a dialog
 * that could not open); an answer that fits no request breaks the protocol,
 * and every later request is cancelled without being sent. Nothing but the shell's line reaches this module:
 * the renderer's WebSocket has no path to `receive`.
 */
import {
  SHELL_PROTOCOL_VERSION,
  type ShellInMessage,
  type ShellOutMessage,
  type ShellRequestMessage,
} from './shell-link.ts'

/** How long an attached shell has to say `hello` before it is taken for one too old to. */
export const SHELL_HELLO_DEADLINE_MS = 5_000

/** The answers a request can settle with, by the request it answers. */
export type ShellAnswer = Extract<
  ShellInMessage,
  { op: 'confirm-answer' } | { op: 'dialog-answer' } | { op: 'trash-answer' }
>

/** A request that has an answer, without its id, which `request` assigns. */
type Unnumbered<T> = T extends { id: number } ? Omit<T, 'id'> : never
export type ShellRequest = Unnumbered<Exclude<ShellRequestMessage, { op: 'notify' }>>

const ANSWER_FOR = {
  confirm: 'confirm-answer',
  'open-dialog': 'dialog-answer',
  'save-dialog': 'dialog-answer',
  trash: 'trash-answer',
} as const satisfies Record<ShellRequest['op'], ShellAnswer['op']>

type LinkState =
  | { kind: 'detached' }
  | { kind: 'waiting'; queued: Array<() => void> }
  | { kind: 'ready' }
  | { kind: 'unsupported'; protocol: number | null }
  // The shell answered something no request asked for.
  | { kind: 'broken' }
  | { kind: 'gone' }

export interface ShellCallsOptions {
  /** Whether a shell is on the other end of the line at all. */
  attached: boolean
  send: (message: ShellOutMessage) => void
  helloDeadlineMs?: number
  log?: (line: string) => void
}

export class ShellCalls {
  private state: LinkState
  private nextId = 1
  private readonly pending = new Map<
    number,
    { answer: ShellAnswer['op']; settle: (answer: ShellAnswer | null) => void }
  >()
  private readonly send: (message: ShellOutMessage) => void
  private readonly log: (line: string) => void
  private readonly deadline: ReturnType<typeof setTimeout> | null = null

  constructor(options: ShellCallsOptions) {
    this.send = options.send
    this.log =
      options.log ??
      ((line): void => {
        console.error(line)
      })
    if (!options.attached) {
      this.state = { kind: 'detached' }
      return
    }
    this.state = { kind: 'waiting', queued: [] }
    this.deadline = setTimeout(() => {
      if (this.state.kind !== 'waiting') return
      this.log('[shell-link] the shell never said hello: native dialogs will cancel')
      this.become({ kind: 'unsupported', protocol: null })
    }, options.helloDeadlineMs ?? SHELL_HELLO_DEADLINE_MS)
    this.deadline.unref()
  }

  /** Whether requests reach a shell that can answer them. */
  get ready(): boolean {
    return this.state.kind === 'ready'
  }

  /**
   * Whether a request made now may still be answered: the shell has said
   * hello, or is attached and still due to (a request waits for the hello or
   * its deadline).
   */
  get mayAnswer(): boolean {
    return this.state.kind === 'ready' || this.state.kind === 'waiting'
  }

  /**
   * Settles once the wait for the shell's hello is over: true when requests now
   * reach a shell that can answer them, false otherwise.
   */
  untilHello(): Promise<boolean> {
    if (this.state.kind !== 'waiting') return Promise.resolve(this.ready)
    const { queued } = this.state
    return new Promise((resolve) => {
      queued.push(() => {
        resolve(this.ready)
      })
    })
  }

  /** Feed one decoded message from the shell. Returns whether it was an answer or hello. */
  receive(message: ShellInMessage): boolean {
    if (message.op === 'hello') {
      this.hello(message.protocol)
      return true
    }
    if (message.op === 'error') {
      this.log(
        `[shell-link] the shell could not answer request ${String(message.id)}: ${message.message}`,
      )
      this.settle(message.id, null)
      return true
    }
    if (
      message.op === 'confirm-answer' ||
      message.op === 'dialog-answer' ||
      message.op === 'trash-answer'
    ) {
      const entry = this.pending.get(message.id)
      if (entry?.answer === message.op) {
        this.settle(message.id, message)
        return true
      }
      // An answer for no request, or of the wrong kind: the shell does not
      // keep to the protocol, so nothing more is asked of it.
      if (this.state.kind === 'ready') {
        this.log(
          `[shell-link] the shell sent ${message.op} for ${entry === undefined ? 'no request' : `a ${entry.answer} request`} (id ${String(message.id)}): native dialogs will cancel`,
        )
        this.become({ kind: 'broken' })
      }
      return true
    }
    return false
  }

  /** The shell's end of the line closed: everything outstanding is a cancel. */
  closed(): void {
    this.become({ kind: 'gone' })
  }

  /**
   * Send `request` once the shell has said hello, and settle with its answer:
   * null when no shell can answer it.
   */
  request(request: ShellRequest): Promise<ShellAnswer | null> {
    return new Promise((resolve) => {
      const go = (): void => {
        if (this.state.kind !== 'ready') {
          resolve(null)
          return
        }
        // The id is assigned here, so no caller can name another request's answer.
        const id = this.nextId++
        this.pending.set(id, { answer: ANSWER_FOR[request.op], settle: resolve })
        this.send({ ...request, id })
      }
      if (this.state.kind === 'waiting') this.state.queued.push(go)
      else go()
    })
  }

  /** Show a notification; its id pairs it with a later `notification-click`. Null when not shown. */
  notify(title: string, body: string): number | null {
    if (this.state.kind !== 'ready') return null
    const id = this.nextId++
    this.send({ op: 'notify', id, title, body })
    return id
  }

  /** Send a message that wants no answer, if the shell speaks this protocol. */
  notice(message: ShellOutMessage): boolean {
    if (this.state.kind !== 'ready') return false
    this.send(message)
    return true
  }

  private hello(protocol: number): void {
    // A shell that missed the deadline but then says hello in this version is
    // taken at its word: requests made before then have already cancelled.
    const late = this.state.kind === 'unsupported' && this.state.protocol === null
    if (late && protocol === SHELL_PROTOCOL_VERSION) {
      this.log('[shell-link] the shell said hello after the deadline: native dialogs from now on')
      this.become({ kind: 'ready' })
      return
    }
    if (this.state.kind !== 'waiting') return
    if (protocol !== SHELL_PROTOCOL_VERSION) {
      this.log(
        `[shell-link] the shell speaks protocol ${String(protocol)}, this sidecar ${String(SHELL_PROTOCOL_VERSION)}: native dialogs will cancel`,
      )
      this.become({ kind: 'unsupported', protocol })
      return
    }
    this.become({ kind: 'ready' })
  }

  private become(next: LinkState): void {
    const previous = this.state
    this.state = next
    if (this.deadline !== null && next.kind !== 'waiting') clearTimeout(this.deadline)
    if (previous.kind === 'waiting') for (const go of previous.queued) go()
    if (next.kind !== 'ready') {
      for (const id of [...this.pending.keys()]) this.settle(id, null)
    }
  }

  private settle(id: number, answer: ShellAnswer | null): void {
    const entry = this.pending.get(id)
    if (!entry) return
    this.pending.delete(id)
    entry.settle(answer)
  }
}
