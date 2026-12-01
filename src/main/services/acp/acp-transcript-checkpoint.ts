import { createHash, type Hash } from 'node:crypto'
import { setImmediate as yieldToEventLoop } from 'node:timers/promises'
import type { LLMMessage, UserContent } from '@copse/llm/wire-types.ts'

export interface AcpTranscriptCheckpoint {
  messageCount: number
  prefixHash: string
}

/**
 * A prefix's hash state: SHA-256 fed `[` and the JSON of `messages`, comma
 * separated, still open for more. Finishing a copy with `]` gives the hash of
 * `JSON.stringify(messages)`, the value checkpoints have always stored.
 */
interface PrefixHashState {
  messages: readonly LLMMessage[]
  hash: Hash
  /** The last message of the remembered prefix this one extended. */
  extendedFrom?: LLMMessage
}

/**
 * Prefix states, keyed by the prefix's last message. A thread's history only
 * grows between turns, so the next check usually extends one of these by a
 * message or two instead of rehashing every message (tens of megabytes when
 * the history holds prompt images).
 *
 * Matching is by message identity. History messages are built once, and an
 * edit or reload makes new objects, so an identical object serializes to the
 * bytes it was hashed with. The one in-place edit is
 * `repairToolUseToolResultPairing`, which adds a synthetic result to a tool
 * message; a prefix hashed before that repair then still matches, so the agent
 * is sent only the tail it would otherwise have had resent in full.
 *
 * The map is weak: an entry, and the messages its snapshot holds, stays only
 * while the caller still holds the prefix's last message. Once the dispatcher
 * forgets or reloads a thread's history, its entries go with it.
 */
const knownPrefixes = new WeakMap<LLMMessage, PrefixHashState>()
/** Serialized messages hashed between turns of the event loop. */
const HASH_SLICE_CHARS = 4 << 20

function sharesPrefix(messages: readonly LLMMessage[], prefix: readonly LLMMessage[]): boolean {
  if (prefix.length > messages.length) return false
  for (let index = 0; index < prefix.length; index++) {
    if (prefix[index] !== messages[index]) return false
  }
  return true
}

function longestKnownPrefix(messages: readonly LLMMessage[]): PrefixHashState | undefined {
  for (let end = messages.length; end > 0; end--) {
    const last = messages[end - 1]
    const state = last && knownPrefixes.get(last)
    if (state && state.messages.length === end && sharesPrefix(messages, state.messages)) {
      return state
    }
  }
  return undefined
}

function rememberPrefix(state: PrefixHashState, extended: PrefixHashState | undefined): void {
  const last = state.messages.at(-1)
  if (!last) return
  // A thread's checks alternate between the checkpointed slice and the prior
  // history, each extending the one before. Keeping the prefix this one grew
  // from, and dropping the one before that, holds two snapshots per thread
  // instead of one per turn. Two, because a stopped turn keeps its old
  // checkpoint: the retry checks that same shorter slice again.
  const extendedLast = extended?.messages.at(-1)
  if (extendedLast === last) return
  const older = extended?.extendedFrom
  if (older && older !== last) knownPrefixes.delete(older)
  if (extendedLast) state.extendedFrom = extendedLast
  knownPrefixes.set(last, state)
}

/** Feed one message, comma first unless it opens the array. */
function feed(hash: Hash, message: LLMMessage, first: boolean): number {
  const json = JSON.stringify(message)
  hash.update(first ? json : `,${json}`)
  return json.length
}

/**
 * The open hash state of `messages`, resumed from the longest prefix already
 * hashed. Main runs between slices of new messages, so even a cold hash of a
 * large history never holds it for the whole transcript.
 */
async function prefixState(messages: readonly LLMMessage[]): Promise<Hash> {
  const snapshot = messages.slice()
  const known = longestKnownPrefix(snapshot)
  const hash = known ? known.hash.copy() : createHash('sha256').update('[')
  const start = known?.messages.length ?? 0
  let sinceYield = 0
  for (const [offset, message] of snapshot.slice(start).entries()) {
    sinceYield += feed(hash, message, start + offset === 0)
    if (sinceYield >= HASH_SLICE_CHARS) {
      sinceYield = 0
      await yieldToEventLoop()
    }
  }
  rememberPrefix({ messages: snapshot, hash: hash.copy() }, known)
  return hash
}

function finish(hash: Hash): string {
  return hash.update(']').digest('hex')
}

/** SHA-256 of `JSON.stringify(messages)`, without building that string. */
async function transcriptHash(messages: readonly LLMMessage[]): Promise<string> {
  return finish(await prefixState(messages))
}

/** The prefix delivered to the agent, excluding its not-yet-generated answer. */
export async function checkpointAcpTranscript(
  priorMessages: readonly LLMMessage[],
  prompt: UserContent,
): Promise<AcpTranscriptCheckpoint> {
  // The prompt message is built here, so it never matches a later history's
  // own copy by identity: only the prior messages are worth remembering.
  const hash = await prefixState(priorMessages)
  feed(hash, { role: 'user', content: prompt }, priorMessages.length === 0)
  return { messageCount: priorMessages.length + 1, prefixHash: finish(hash) }
}

/** A checkpoint for history the agent already holds in full, such as an imported session's. */
export async function checkpointAcpHistory(
  delivered: readonly LLMMessage[],
): Promise<AcpTranscriptCheckpoint> {
  return { messageCount: delivered.length, prefixHash: await transcriptHash(delivered) }
}

/** Catch up another provider's turns without resending this agent's own answers. */
export async function unseenAcpTranscript(
  priorMessages: LLMMessage[],
  checkpoint: AcpTranscriptCheckpoint | undefined,
): Promise<LLMMessage[]> {
  if (
    !checkpoint ||
    priorMessages.length < checkpoint.messageCount ||
    (await transcriptHash(priorMessages.slice(0, checkpoint.messageCount))) !==
      checkpoint.prefixHash
  )
    return priorMessages
  const tail = priorMessages.slice(checkpoint.messageCount)
  const firstUnseenUser = tail.findIndex((message) => message.role === 'user')
  return firstUnseenUser < 0 ? [] : tail.slice(firstUnseenUser)
}
