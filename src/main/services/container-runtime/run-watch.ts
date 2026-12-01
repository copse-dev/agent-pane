import type { StreamChunk, SubagentMessage } from '@shared/types'
import { cutText, foldGuestTurns, type GuestTurn } from './guest-transcript.ts'

/**
 * Watching a container run (`harness-worker-roadmap.md`, R5 step 2): the
 * guest says what its turn has come to so far, and the window shows that in
 * the run's card instead of log lines.
 *
 * The guest folds its own stream, as it does for the record at the end
 * (A13), and sends the fold rather than every chunk: the host then reads a
 * transcript the way it already reads the guest's transcript file, with the
 * same decoder, and never has to understand the stream. Each snapshot is
 * bounded, the recent end of the run, and sent at most once an interval, so a
 * long run costs the link a steady trickle and the window one card update a
 * second.
 */

/** Most messages a live snapshot carries; the record keeps the whole run. */
export const LIVE_MESSAGE_LIMIT = 60
/** Longest tool result a live snapshot carries, in characters. */
export const LIVE_RESULT_LIMIT = 2_000
/** Largest snapshot sent, in characters of JSON; well under the link's frame limit. */
export const LIVE_SNAPSHOT_LIMIT = 1_000_000
/** How often the window hears about a turn that is moving. */
export const LIVE_INTERVAL_MS = 1_000

/** Schedule `run` after `ms`; returns the cancel. */
export type Schedule = (run: () => void, ms: number) => () => void

const realSchedule: Schedule = (run, ms) => {
  const timer = setTimeout(run, ms)
  return () => {
    clearTimeout(timer)
  }
}

/** The run so far, as a bounded snapshot: fewer messages when the recent ones are large. */
export function liveTranscript(turns: readonly GuestTurn[]): SubagentMessage[] {
  for (let limit = LIVE_MESSAGE_LIMIT; limit >= 1; limit = Math.floor(limit / 2)) {
    const messages = foldGuestTurns(turns, {
      messageLimit: limit,
      // Room for the note a result was already cut with when it was kept.
      resultLimit: LIVE_RESULT_LIMIT + 100,
      live: true,
    })
    if (fits(messages)) return messages
  }
  // The newest message alone is too large: show it cut rather than nothing.
  const newest = foldGuestTurns(turns, {
    messageLimit: 1,
    resultLimit: LIVE_RESULT_LIMIT + 100,
    live: true,
  }).at(-1)
  if (newest === undefined) return []
  const cut = boundMessage(newest)
  return fits([cut]) ? [cut] : []
}

/**
 * Whether a snapshot is small enough to send. Arguments nested too deep to
 * serialise do not fit either: the snapshot is skipped, not the run.
 */
function fits(messages: SubagentMessage[]): boolean {
  try {
    return JSON.stringify(messages).length <= LIVE_SNAPSHOT_LIMIT
  } catch {
    return false
  }
}

/** Most chunks kept for the live fold; older ones go, as the snapshot shows only the recent end. */
export const LIVE_CHUNK_LIMIT = 2_000

/**
 * The recent end of a stream, about `keep` chunks long, starting where a
 * message or a tool call starts, and without the results of calls it no
 * longer holds.
 */
export function recentChunks(chunks: readonly StreamChunk[], keep: number): StreamChunk[] {
  let start = Math.max(0, chunks.length - keep)
  while (start < chunks.length) {
    const type = chunks[start]?.type
    if (type === 'text' || type === 'tool_call') break
    start += 1
  }
  const kept = chunks.slice(start)
  const calls = new Set(
    kept.flatMap((chunk) => (chunk.type === 'tool_call' ? [chunk.toolCall.id] : [])),
  )
  return kept.filter(
    (chunk) =>
      (chunk.type !== 'tool_result' && chunk.type !== 'tool_call_update') ||
      calls.has(chunk.toolCallId),
  )
}

/** Longest prose, reasoning or tool arguments one message carries when it is too large whole. */
const LIVE_FIELD_LIMIT = 100_000
/** Most tool calls one message carries when it is too large whole; the latest are kept. */
const LIVE_CALL_LIMIT = 20

/** One message cut to fit a snapshot: long fields shortened, the latest calls kept. */
function boundMessage(message: SubagentMessage): SubagentMessage {
  const calls = message.toolCalls.slice(-LIVE_CALL_LIMIT).map((call) => {
    // A model's arguments are JSON; absent ones have nothing to cut.
    let args: string
    try {
      args = call.args === undefined ? '' : JSON.stringify(call.args)
    } catch {
      return { ...call, args: '(arguments nested too deep to show)' }
    }
    if (args.length <= LIVE_FIELD_LIMIT) return call
    return { ...call, args: cutText(args, LIVE_FIELD_LIMIT) }
  })
  return {
    ...message,
    content: cutText(message.content, LIVE_FIELD_LIMIT),
    ...(message.reasoning !== undefined
      ? { reasoning: cutText(message.reasoning, LIVE_FIELD_LIMIT) }
      : {}),
    toolCalls: calls,
  }
}

/**
 * The guest's end: keep the turn's stream compact and say what it amounts to,
 * at most once an interval while it moves.
 */
export class GuestStreamWatch {
  private readonly turns: { followUp: string | null; chunks: StreamChunk[] }[] = [
    { followUp: null, chunks: [] },
  ]
  private changed = false
  private cancel: (() => void) | null = null
  private closed = false
  private readonly send: (messages: SubagentMessage[]) => void
  private readonly schedule: Schedule

  constructor(send: (messages: SubagentMessage[]) => void, schedule: Schedule = realSchedule) {
    this.send = send
    this.schedule = schedule
  }

  add(chunk: StreamChunk): void {
    if (this.closed) return
    this.keep(chunk)
    this.moved()
  }

  /** A follow-up from the window starts the next turn (R5 step 3). */
  followUp(text: string): void {
    if (this.closed) return
    this.turns.push({ followUp: text, chunks: [] })
    this.moved()
  }

  private moved(): void {
    this.changed = true
    this.cancel ??= this.schedule(() => {
      this.cancel = null
      this.flush()
    }, LIVE_INTERVAL_MS)
  }

  /** Say what the turn has come to, if it moved since last said. */
  flush(): void {
    if (this.closed || !this.changed) return
    this.changed = false
    this.send(liveTranscript(this.turns))
  }

  /** The turn is over: the record carries the rest. */
  close(): void {
    this.flush()
    this.closed = true
    this.cancel?.()
    this.cancel = null
  }

  /**
   * Text and reasoning arrive a few characters at a time; runs of them are
   * kept as one chunk, which folds the same. A tool's result is kept only as
   * far as a snapshot shows it.
   */
  private keep(chunk: StreamChunk): void {
    const turn = this.turns.at(-1)
    if (turn === undefined) return
    const { chunks } = turn
    const last = chunks.at(-1)
    // Whitespace alone is not merged either way: after a tool call the fold
    // decides from it whether the next text opens a new message.
    if (
      chunk.type === 'text' &&
      last?.type === 'text' &&
      author(last) === author(chunk) &&
      chunk.text.trim() !== '' &&
      last.text.trim() !== ''
    ) {
      chunks[chunks.length - 1] = { ...last, text: last.text + chunk.text }
      return
    }
    if (chunk.type === 'reasoning' && last?.type === 'reasoning') {
      chunks[chunks.length - 1] = { ...last, text: last.text + chunk.text }
      return
    }
    chunks.push(
      chunk.type === 'tool_result' && chunk.result.length > LIVE_RESULT_LIMIT
        ? { ...chunk, result: cutText(chunk.result, LIVE_RESULT_LIMIT) }
        : chunk,
    )
    if (chunks.length > LIVE_CHUNK_LIMIT) {
      // Bounded, so a long turn costs the same to keep and to fold.
      turn.chunks = recentChunks(chunks, Math.floor((LIVE_CHUNK_LIMIT * 3) / 4))
    }
  }
}

function author(chunk: Extract<StreamChunk, { type: 'text' }>): string | undefined {
  return 'author' in chunk ? chunk.author : undefined
}
