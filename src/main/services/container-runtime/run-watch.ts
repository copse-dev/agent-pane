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

export const realSchedule: Schedule = (run, ms) => {
  const timer = setTimeout(run, ms)
  return () => {
    clearTimeout(timer)
  }
}

/** The run so far, as a bounded snapshot (`boundSnapshot`). */
export function liveTranscript(turns: readonly GuestTurn[]): SubagentMessage[] {
  return boundSnapshot(
    foldGuestTurns(turns, {
      messageLimit: LIVE_MESSAGE_LIMIT,
      // Room for the note a result was already cut with when it was kept.
      resultLimit: LIVE_RESULT_LIMIT + 100,
      live: true,
    }),
  )
}

/**
 * A live snapshot within the live view's bounds: the recent messages, each
 * with its fields cut, its latest calls and arguments a window can show, and
 * the whole under the size a snapshot may cross in, with fewer messages when
 * the recent ones are large. The guest applies it to what it sends and the
 * host again to what it is sent, since the guest is the side to distrust.
 */
export function boundSnapshot(messages: readonly SubagentMessage[]): SubagentMessage[] {
  const bounded = messages.slice(-(LIVE_MESSAGE_LIMIT + 1)).map(boundMessage)
  for (let count = bounded.length; count >= 1; count = Math.floor(count / 2)) {
    const recent = bounded.slice(-count)
    if (fits(recent)) return recent
  }
  return []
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

/** Longest prose, reasoning or tool arguments one message carries. */
const LIVE_FIELD_LIMIT = 100_000
/** Most tool calls one message carries; the latest are kept. */
const LIVE_CALL_LIMIT = 20
/**
 * Deepest arguments carried as they are; deeper ones are shown as text. Well
 * inside what JSON and the structured clone of an IPC send will write.
 */
const LIVE_ARGS_DEPTH = 32

/** One message cut to the live view's bounds. */
function boundMessage(message: SubagentMessage): SubagentMessage {
  const calls = message.toolCalls.slice(-LIVE_CALL_LIMIT).map((call) => {
    // Images are not carried: the host's decoder drops them anyway.
    const { images: _images, ...rest } = call
    return {
      ...rest,
      args: boundArgs(call.args),
      result: call.result === null ? null : cutText(call.result, LIVE_RESULT_LIMIT + 100),
    }
  })
  return {
    ...message,
    // A message still being written is watched at its end, not its start.
    content: keepEnd(message.content, LIVE_FIELD_LIMIT),
    ...(message.reasoning !== undefined
      ? { reasoning: keepEnd(message.reasoning, LIVE_FIELD_LIMIT) }
      : {}),
    toolCalls: calls,
  }
}

/** The recent end of `text`, at most `limit` characters, saying how much was cut. */
function keepEnd(text: string, limit: number): string {
  if (text.length <= limit) return text
  return `… (${String(text.length - limit)} earlier characters not carried)\n${text.slice(-limit)}`
}

/** A call's arguments as the live view carries them: as they are, or as cut text. */
function boundArgs(args: unknown): unknown {
  if (args === undefined) return args
  if (depthOver(args, LIVE_ARGS_DEPTH)) return '(arguments nested too deep to show)'
  const text = JSON.stringify(args)
  return text.length <= LIVE_FIELD_LIMIT ? args : cutText(text, LIVE_FIELD_LIMIT)
}

/** Whether a JSON value nests deeper than `limit`, found without recursion. */
function depthOver(value: unknown, limit: number): boolean {
  const stack: { value: unknown; depth: number }[] = [{ value, depth: 0 }]
  for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
    if (next.value === null || typeof next.value !== 'object') continue
    if (next.depth >= limit) return true
    for (const child of Object.values(next.value)) {
      stack.push({ value: child, depth: next.depth + 1 })
    }
  }
  return false
}

/**
 * The guest's end: keep the turn's stream compact and say what it amounts to,
 * at most once an interval while it moves.
 */
export class GuestStreamWatch {
  private readonly turns: { followUp: string | null; chunks: StreamChunk[] }[] = [
    { followUp: null, chunks: [] },
  ]
  /** Characters cut from the start of a long run of text, by the chunk that holds the rest. */
  private readonly dropped = new WeakMap<StreamChunk, number>()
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
    this.send(
      liveTranscript(
        this.turns.map((turn) => ({
          ...turn,
          chunks: turn.chunks.map((chunk) => this.withDropped(chunk)),
        })),
      ),
    )
  }

  /** The turn is over: the record carries the rest. */
  close(): void {
    this.flush()
    this.closed = true
    this.cancel?.()
    this.cancel = null
  }

  /**
   * Add to the last chunk, keeping only the recent end of a long run of text,
   * so one long reply costs the same to keep and to fold as a short one.
   */
  private merge(
    chunks: StreamChunk[],
    last: Extract<StreamChunk, { type: 'text' | 'reasoning' }>,
    more: string,
  ): void {
    let text = last.text + more
    let dropped = this.dropped.get(last) ?? 0
    if (text.length > LIVE_TEXT_KEEP) {
      dropped += text.length - LIVE_TEXT_KEEP
      text = text.slice(-LIVE_TEXT_KEEP)
    }
    const next = { ...last, text }
    if (dropped > 0) this.dropped.set(next, dropped)
    chunks[chunks.length - 1] = next
  }

  /** A chunk as folded: one cut at its start says so. */
  private withDropped(chunk: StreamChunk): StreamChunk {
    const dropped = this.dropped.get(chunk)
    if (dropped === undefined || (chunk.type !== 'text' && chunk.type !== 'reasoning')) return chunk
    return {
      ...chunk,
      text: `… (${String(dropped)} earlier characters not carried)\n${chunk.text}`,
    }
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
      this.merge(chunks, last, chunk.text)
      return
    }
    if (chunk.type === 'reasoning' && last?.type === 'reasoning') {
      this.merge(chunks, last, chunk.text)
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

/** Longest run of text or reasoning kept while it streams; the recent end is kept. */
export const LIVE_TEXT_KEEP = LIVE_FIELD_LIMIT - 1_000

function author(chunk: Extract<StreamChunk, { type: 'text' }>): string | undefined {
  return 'author' in chunk ? chunk.author : undefined
}
