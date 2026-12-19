import { z } from 'zod'
import { decodeWithSchema, safeJsonParse } from '@shared/safe-json.ts'
import type { SubagentMessage } from '@shared/types'
import type { ApprovalRequest, ApprovalResponse } from '../approval.ts'
import { decodeGuestTranscript, relocateTranscript } from './guest-transcript.ts'
import { boundSnapshot, LIVE_INTERVAL_MS, realSchedule, type Schedule } from './run-watch.ts'

/**
 * Who answers a container run's questions (`harness-worker-roadmap.md`, R5
 * step 1), as `CONTROL` messages on the run's stdio link (`egress-link.ts`).
 *
 * A run starts unattended: the guest defers whatever the contained-effect
 * rules do not settle. The host says when someone is answering (`attend`),
 * and while someone is, the guest sends its approvals across (`approval`) and
 * waits for the `answer`. Attending changes who answers a prompt the gate
 * would raise, never what the gate allows, and an answer lets the command run
 * inside the container only.
 *
 * The guest also says what its turn has come to so far (`transcript`, R5
 * step 2, `run-watch.ts`), whoever attends, so a window can watch the run.
 *
 * The guest is the side to distrust: what an agent in it writes reaches the
 * user's approval dialog. The host keeps only the fields a dialog lays out,
 * says where the question comes from, and answers only questions it was asked.
 */

/** An approval answer as it crosses a line: what the asking gate reads, nothing about who gave it. */
export interface RunApprovalAnswer {
  approved: boolean
  remember: boolean
  grantScope?: ApprovalResponse['grantScope'] | undefined
  resolution?: ApprovalResponse['resolution'] | undefined
}

export type HostToGuestControl =
  | { t: 'attend'; on: boolean }
  | { t: 'answer'; id: number; response: RunApprovalAnswer }
  /** A follow-up from the window, run as the next turn once this one ends (R5 step 3). */
  | { t: 'follow-up'; id: number; text: string }

export type GuestToHostControl =
  | { t: 'approval'; id: number; request: ApprovalRequest }
  | { t: 'transcript'; messages: SubagentMessage[] }
  /** Whether a follow-up will run: not once the guest has stopped taking them. */
  | { t: 'follow-up-taken'; id: number; taken: boolean }

const short = z.string().max(1_000)

/** The fields of a guest's approval the window lays out; the rest are dropped. */
const guestRequestSchema = z.object({
  title: z.string().max(10_000),
  body: z.string().max(200_000),
  bodyMarkdown: z.string().max(200_000).optional(),
  bodyAdvice: z.string().max(10_000).optional(),
  type: z.enum(['shell', 'mcp', 'web', 'pii', 'review-spend']),
  allowRemember: z.boolean().optional(),
  rememberLabel: short.optional(),
  rememberDefault: z.boolean().optional(),
  rememberSubject: short.optional(),
  approveLabel: short.optional(),
  approveOnceLabel: short.optional(),
  collapseDetails: z.boolean().optional(),
  allowTurnTreeLease: z.boolean().optional(),
  turnTreeLeaseLabel: short.optional(),
  turnTreeLeaseDefault: z.boolean().optional(),
  turnTreeLeaseSubject: short.optional(),
  subject: short.optional(),
  scope: short.optional(),
  reasons: z.array(short).max(20).optional(),
})

const guestToHostSchema = z.discriminatedUnion('t', [
  z.object({
    t: z.literal('approval'),
    id: z.number().int().nonnegative(),
    request: z.unknown(),
  }),
  // Read with the transcript file's own decoder, below.
  z.object({ t: z.literal('transcript'), messages: z.unknown() }),
  z.object({
    t: z.literal('follow-up-taken'),
    id: z.number().int().nonnegative(),
    taken: z.boolean(),
  }),
])

/** Longest follow-up a run takes, in characters. */
export const FOLLOW_UP_LIMIT = 100_000

export const runApprovalAnswerSchema = z.object({
  approved: z.boolean(),
  remember: z.boolean(),
  grantScope: z.enum(['once', 'turn-tree']).optional(),
  resolution: z.enum(['user', 'timeout', 'window-closed', 'unavailable']).optional(),
})

const hostToGuestSchema = z.discriminatedUnion('t', [
  z.object({ t: z.literal('attend'), on: z.boolean() }),
  z.object({
    t: z.literal('answer'),
    id: z.number().int().nonnegative(),
    response: runApprovalAnswerSchema,
  }),
  z.object({
    t: z.literal('follow-up'),
    id: z.number().int().nonnegative(),
    text: z.string().min(1).max(FOLLOW_UP_LIMIT),
  }),
])

/** Said under every question a run asks, in place of anything the guest wrote there. */
export const GUEST_APPROVAL_FOOTER =
  'Asked by the container run. Allowing it lets the command run inside the container only.'

const UNAVAILABLE: ApprovalResponse = {
  approved: false,
  remember: false,
  resolution: 'unavailable',
}

/** A crossed answer as the gate takes it. */
export function receivedAnswer(answer: RunApprovalAnswer): ApprovalResponse {
  return {
    approved: answer.approved,
    remember: answer.remember,
    ...(answer.grantScope !== undefined ? { grantScope: answer.grantScope } : {}),
    ...(answer.resolution !== undefined ? { resolution: answer.resolution } : {}),
  }
}

/** A guest's approval request as the window may show it, or null when it is not one. */
export function guestApprovalRequest(value: unknown): ApprovalRequest | null {
  const parsed = guestRequestSchema.safeParse(value)
  if (!parsed.success) return null
  const request: ApprovalRequest = {
    title: parsed.data.title,
    body: parsed.data.body,
    type: parsed.data.type,
  }
  for (const [key, field] of Object.entries(parsed.data)) {
    if (field !== undefined) Object.assign(request, { [key]: field })
  }
  request.bodyFooter = GUEST_APPROVAL_FOOTER
  return request
}

/** An answer as it crosses a line. */
export function crossingAnswer(response: ApprovalResponse | RunApprovalAnswer): RunApprovalAnswer {
  return {
    approved: response.approved,
    remember: response.remember,
    ...(response.grantScope !== undefined ? { grantScope: response.grantScope } : {}),
    ...(response.resolution !== undefined ? { resolution: response.resolution } : {}),
  }
}

/** Who answers on the host side: the app's window while someone attends the run. */
export interface RunAttendance {
  attended: () => boolean
  /** Called on every change; returns the unsubscribe. */
  subscribe: (listener: (attended: boolean) => void) => () => void
  /** Ask the attending window; `signal` aborts when nobody attends any more. */
  ask: (request: ApprovalRequest, signal: AbortSignal) => Promise<ApprovalResponse>
}

/** Attendance for a run nobody can attend: every question waits for review. */
export const NOBODY_ATTENDS: RunAttendance = {
  attended: () => false,
  subscribe: () => () => undefined,
  ask: () => Promise.resolve(UNAVAILABLE),
}

/**
 * The host's end: tell the guest whether someone attends, and put its
 * questions to the attendant. A question with nobody to answer it is answered
 * `unavailable`, which the guest defers.
 */
/**
 * A guest's transcript with a message shown as the user's only when it is a
 * follow-up the user sent and the guest took. The guest writes the
 * transcript, so any other "user" message is its own text and is shown as
 * such, never as words the user said.
 */
export function attributeUserMessages(
  messages: readonly SubagentMessage[],
  sent: readonly string[],
): SubagentMessage[] {
  // Each follow-up sent shows as the user's once: a guest repeating its
  // text does not make the repeat the user's.
  const left = new Map<string, number>()
  for (const text of sent) left.set(text, (left.get(text) ?? 0) + 1)
  return messages.map((message) => {
    if (message.role !== 'user') return message
    const count = left.get(message.content) ?? 0
    if (count === 0) return { ...message, role: 'assistant' }
    left.set(message.content, count - 1)
    return message
  })
}

export class HostRunControl {
  private readonly pending = new Map<number, AbortController>()
  private readonly followUps = new Map<number, { text: string; settle: (taken: boolean) => void }>()
  /** What the user sent that the guest took: the only text a transcript may show as theirs. */
  private readonly taken: string[] = []
  private nextFollowUpId = 1
  private closed = false
  private readonly unsubscribe: () => void
  private readonly send: (payload: string) => void
  private readonly attendance: RunAttendance
  private readonly log: (line: string) => void
  private readonly onTranscript: ((messages: SubagentMessage[]) => void) | undefined
  private readonly pace: { now: () => number; schedule: Schedule }
  private held: SubagentMessage[] | null = null
  private lastPassedOn = Number.NEGATIVE_INFINITY
  private cancelPaced: (() => void) | null = null

  constructor(
    send: (payload: string) => void,
    attendance: RunAttendance,
    log: (line: string) => void,
    onTranscript?: (messages: SubagentMessage[]) => void,
    pace: { now: () => number; schedule: Schedule } = { now: Date.now, schedule: realSchedule },
  ) {
    this.pace = pace
    this.send = send
    this.attendance = attendance
    this.log = log
    this.onTranscript = onTranscript
    this.unsubscribe = attendance.subscribe((on) => {
      this.say({ t: 'attend', on })
      if (!on) for (const controller of this.pending.values()) controller.abort()
    })
    this.say({ t: 'attend', on: attendance.attended() })
  }

  receive(payload: string): void {
    const message = safeJsonParse(payload, decodeWithSchema(guestToHostSchema))
    if (message === null) {
      this.log('[run] dropped a control message from the guest it could not read')
      return
    }
    if (message.t === 'follow-up-taken') {
      const followUp = this.followUps.get(message.id)
      this.followUps.delete(message.id)
      if (followUp !== undefined && message.taken) this.taken.push(followUp.text)
      followUp?.settle(message.taken)
      return
    }
    if (message.t === 'transcript') {
      const messages = decodeGuestTranscript(message.messages)
      if (messages === null) {
        this.log('[run] dropped a transcript from the guest it could not read')
        return
      }
      // The guest's bounds, applied again here: it is the side to distrust.
      this.paceTranscript(boundSnapshot(relocateTranscript(this.attribute(messages))))
      return
    }
    if (this.pending.has(message.id)) return
    const request = guestApprovalRequest(message.request)
    if (request === null || !this.attendance.attended()) {
      this.say({ t: 'answer', id: message.id, response: UNAVAILABLE })
      return
    }
    const controller = new AbortController()
    this.pending.set(message.id, controller)
    this.log(`[run] asking the window: ${request.title}`)
    this.attendance.ask(request, controller.signal).then(
      (response) => {
        this.settle(message.id, controller.signal.aborted ? UNAVAILABLE : response)
      },
      () => {
        this.settle(message.id, UNAVAILABLE)
      },
    )
  }

  /**
   * Send the running guest a follow-up for its next turn. True once the guest
   * has taken it; false when it no longer takes them (its last turn is over)
   * or the link went first.
   */
  followUp(text: string): Promise<boolean> {
    if (this.closed || text.length === 0 || text.length > FOLLOW_UP_LIMIT) {
      return Promise.resolve(false)
    }
    const id = this.nextFollowUpId
    this.nextFollowUpId += 1
    return new Promise((resolve) => {
      this.followUps.set(id, { text, settle: resolve })
      this.say({ t: 'follow-up', id, text })
    })
  }

  /** `messages` with only what the user sent shown as theirs (`attributeUserMessages`). */
  attribute(messages: readonly SubagentMessage[]): SubagentMessage[] {
    return attributeUserMessages(messages, this.taken)
  }

  /** The follow-ups the guest took, for reading its record by. */
  takenFollowUps(): readonly string[] {
    return this.taken
  }

  /** The run ended: questions still open get no answer from here. */
  close(): void {
    this.closed = true
    for (const followUp of this.followUps.values()) followUp.settle(false)
    this.followUps.clear()
    this.unsubscribe()
    for (const controller of this.pending.values()) controller.abort()
    this.pending.clear()
    // The last word the guest sent still counts; nothing comes after it.
    this.cancelPaced?.()
    this.cancelPaced = null
    this.passOnHeld()
  }

  /**
   * Pass a snapshot on at most once an interval, as the guest should send
   * them: one that comes sooner is held, replacing any held already, and
   * passed on when the interval is up.
   */
  private paceTranscript(messages: SubagentMessage[]): void {
    this.held = messages
    if (this.cancelPaced !== null) return
    const wait = this.lastPassedOn + LIVE_INTERVAL_MS - this.pace.now()
    if (wait <= 0) {
      this.passOnHeld()
      return
    }
    this.cancelPaced = this.pace.schedule(() => {
      this.cancelPaced = null
      this.passOnHeld()
    }, wait)
  }

  private passOnHeld(): void {
    const messages = this.held
    if (messages === null) return
    this.held = null
    this.lastPassedOn = this.pace.now()
    // A throw on the way to the app is not thrown into the link's reader.
    try {
      this.onTranscript?.(messages)
    } catch (error) {
      this.log(
        `[run] could not pass on what the guest's turn came to: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  private settle(id: number, response: ApprovalResponse): void {
    if (!this.pending.delete(id)) return
    this.say({ t: 'answer', id, response: crossingAnswer(response) })
  }

  private say(message: HostToGuestControl): void {
    this.send(JSON.stringify(message))
  }
}

/**
 * The guest's end: switch deferral with the host's word, and send approvals
 * across while someone attends. A question open when the run goes unattended
 * again is answered `unavailable` once deferral is back on, so the gate defers
 * it (`approval.ts`).
 */
export class GuestRunControl {
  private on = false
  private nextId = 1
  private readonly waiting = new Map<number, (response: ApprovalResponse) => void>()
  private readonly followUps: string[] = []
  private takingFollowUps = true
  private readonly send: (payload: string) => void
  /** Turn the thread's deferral off while attended, and on again after. */
  private readonly setAttended: (attended: boolean) => void
  private readonly log: (line: string) => void

  constructor(
    send: (payload: string) => void,
    setAttended: (attended: boolean) => void,
    log: (line: string) => void,
  ) {
    this.send = send
    this.setAttended = setAttended
    this.log = log
  }

  get attended(): boolean {
    return this.on
  }

  receive(payload: string): void {
    const message = safeJsonParse(payload, decodeWithSchema(hostToGuestSchema))
    if (message === null) return
    if (message.t === 'attend') {
      if (message.on === this.on) return
      this.on = message.on
      this.setAttended(message.on)
      this.log(
        message.on
          ? '[worker] someone is answering questions in the window\n'
          : '[worker] nobody is answering questions; deferring them\n',
      )
      if (!message.on) for (const id of [...this.waiting.keys()]) this.answer(id, UNAVAILABLE)
      return
    }
    if (message.t === 'follow-up') {
      const taken = this.takingFollowUps
      if (taken) this.followUps.push(message.text)
      const reply: GuestToHostControl = { t: 'follow-up-taken', id: message.id, taken }
      this.send(JSON.stringify(reply))
      return
    }
    this.answer(message.id, receivedAnswer(message.response))
  }

  /**
   * The next follow-up to run, once a turn is over. With none waiting the run
   * is ending, so the guest stops taking them: a later one is refused rather
   * than lost.
   */
  nextFollowUp(): string | null {
    const next = this.followUps.shift()
    if (next !== undefined) return next
    this.takingFollowUps = false
    return null
  }

  /** The approval handler: ask across while attended, else nobody can answer. */
  approve(request: ApprovalRequest): Promise<ApprovalResponse> {
    if (!this.on) return Promise.resolve(UNAVAILABLE)
    const id = this.nextId
    this.nextId += 1
    return new Promise((resolve) => {
      this.waiting.set(id, resolve)
      const message: GuestToHostControl = { t: 'approval', id, request }
      this.send(JSON.stringify(message))
    })
  }

  /** Follow-ups taken that will not run now, because the run stopped first; how many. */
  dropFollowUps(): number {
    this.takingFollowUps = false
    return this.followUps.splice(0).length
  }

  /** The link is gone: nobody will answer what is open. */
  close(): void {
    this.takingFollowUps = false
    for (const id of [...this.waiting.keys()]) this.answer(id, UNAVAILABLE)
  }

  private answer(id: number, response: ApprovalResponse): void {
    const resolve = this.waiting.get(id)
    if (!resolve) return
    this.waiting.delete(id)
    resolve(response)
  }
}
