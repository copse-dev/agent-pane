import { randomUUID } from 'node:crypto'
import { sha256Hex } from '@copse/std/sha256.ts'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync as writeRawFileSync,
  constants,
  openSync,
  closeSync,
} from 'node:fs'
import { promises as fsPromises } from 'node:fs'
import { setImmediate as yieldToEventLoop } from 'node:timers/promises'
import { basename, dirname, join, relative, resolve as resolvePath, sep } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { LLMMessage } from '@copse/llm/wire-types.ts'
import type { AcpToolCallContent } from '@copse/agent/wire-types.ts'
import type {
  Message,
  QueuedUserMessage,
  OrphanProjectStore,
  ToolCall,
  Thread,
  ThreadCatalogEntry,
  ThreadCatalogHit,
  ThreadLink,
} from './thread-types.ts'
import { isHumanUserPrompt, sortThreadsNewestFirst } from './thread-sort.ts'
import { stripToolResultImages } from '@copse/llm/tool-result-images.ts'
import {
  attachHookCards,
  explodeMessage,
  explodeThread,
  foldThread,
  refsOfLine,
  slimToolContent,
  type FileToWrite,
  type RefResolver,
  type StoredImageOnDisk,
} from './fold.ts'
import { parseOkfMessage } from './okf-message.ts'
import type { TurnOutcome } from './turn-outcome.ts'
import { withImmutableMessageFiles } from './immutable-message-files.ts'
import { jsonArrayElements } from './json-array-elements.ts'
import {
  isStoredToolImageUrl,
  parseStoredToolImageUrl,
  storedToolImageUrl,
} from './stored-tool-image.ts'
import { parseThreadMetaValue, parseThreadValue } from './thread-boundary.ts'
import {
  parseSpine,
  parseSpineEntries,
  rebuildSpinePreservingNonMessageLines,
  serializeSpineEntries,
  serializeSpineLine,
  type ContentRef,
  type SpineHookRunLine,
  type SpineQueuedMessageDeletedLine,
  type SpineUserMessageLifecycleLine,
  type SpineMachineContinuationLine,
  type SpineModelSelectedLine,
  type SpineContextCompactionLine,
  type SpineDecisionLine,
  type SpineEntry,
  type SpineLine,
  type SpineMessageLine,
  type SpinePermissionDecisionLine,
  type ThreadMeta,
  SPINE_SCHEMA_VERSION,
  type SpinePlanLine,
} from './spine-schema.ts'
import {
  remoteAgentPrIndexKey,
  isImportedCursorAgentThread,
  MAX_CURSOR_AGENT_IDS,
  MAX_CURSOR_AGENT_ID_LENGTH,
  type RemoteAgentLink,
  type RemoteAgentPrIndexEntry,
} from './remote-agent-link.ts'
import type { GithubPrRef } from './github-pr-url.ts'
import type { ModelSelectionEvent } from './thread-types.ts'
import { isRemoteAgentProvider } from './remote-agent-provider.ts'
import {
  extractGithubPrUrls,
  githubPrKey,
  githubPrKeyMatchesTerm,
  githubRepoKey,
} from './github-pr-url.ts'
import { collectThreadPrRefs } from './thread-pr-status.ts'
import {
  backlinksFor,
  extractThreadLinks,
  mergeThreadLinks,
  type ThreadBacklink,
} from './thread-links.ts'
import { isRecord, parseJsonUnknown } from '@copse/std/unknown-value.ts'
import { decodeWithSchema, safeJsonParse } from '@copse/std/safe-json.ts'
import { z } from 'zod'
import { userSteeringReceiptSchema, type UserSteeringReceipt } from './user-steering.ts'
import {
  ThreadPrRelationshipIndex,
  prProductionSchema,
  commitProductionSchema,
  type PrProduction,
  type CommitProduction,
  type PrThreadRelationship,
} from './thread-pr-relations.ts'
import {
  resolveProjectDir,
  resolveStrictlyInside,
  resolveInsideWithoutSymlinks,
  threadStoreEnvironment,
} from './environment.ts'
import { runSerialized } from './write-queue.ts'
import { isWriterLeasePath } from './writer-lease.ts'
import { isDefined, isNonNull } from '@copse/std/nullish.ts'
import { SqliteThreadIndex, THREAD_INDEX_FILE } from './sqlite-thread-index.ts'
import {
  planStateSchema,
  planCriteria,
  parsePlanDocument,
  REQUIRED_PLAN_SECTIONS,
  planApprovalPath,
  planCommentsPath,
  planMetaPath,
  planRevisionPath,
  type PlanApproval,
  type PlanComment,
  type PlanMeta,
  type PlanState,
  type PlanDraft,
  type PlanCompletion,
  type StoredThreadPlan,
} from './plan-schema.ts'

/**
 * Filesystem-native thread store (issue #644). Each thread is a self-contained
 * directory under `~/.copse/workspace/<projectId>/<threadId>/`:
 *
 *   meta.json           mutable thread metadata (everything except messages)
 *   events.jsonl        append-only spine, one line per finalized message
 *   agent-history.json  provider-format LLM resume snapshot (issue #993)
 *   acp-session.json    private external-agent session binding
 *   acp-debug.jsonl     opt-in ACP wire trace (COPSE_DEBUG_ACP_UPDATES=1 only)
 *   messages/*.md       OKF prose (message content + reasoning)
 *   blobs/*             tool results, oversized tool args, decision detail, images
 *   subagents/**        nested subagent sessions, same structure recursively
 *
 * A per-project `catalog.jsonl` indexes threads for fast cross-thread lookup
 * (rebuildable from the thread dirs). Prose/blob split, 1:1 fidelity, and the
 * fold/explode round-trip live in `@shared/threads`.
 *
 * This module keeps the same public surface the old single-JSON-blob store
 * exposed (`loadProjectThreads`/`saveProjectThread`/…), so IPC and the renderer
 * are unchanged; event-level appends and streaming come in later phases.
 */

const EVENTS_FILE = 'events.jsonl'
const META_FILE = 'meta.json'
const AGENT_HISTORY_FILE = 'agent-history.json'
const AGENT_HISTORY_VERSION = 1
const ACP_SESSION_FILE = 'acp-session.json'
const AGENT_EPOCH_FILE = 'agent-epoch.json'
const HISTORY_EDIT_TRANSACTION_FILE = 'history-edit-transaction.json'
const HISTORY_EDIT_UNDO_FILE = 'history-edit-undo.json'
const HISTORY_EDIT_VERSION = 1
const CATALOG_FILE = 'catalog.jsonl'
const AGENT_PR_INDEX_FILE = 'agent-pr-index-v2.jsonl'
const STREAM_STATS_FILE = 'stream-stats.jsonl'
const REASONING_CHECKPOINTS_FILE = 'reasoning-checkpoints.jsonl'
const CONTENT_DIRS = ['messages', 'blobs', 'subagents']
/**
 * Subdirectories of `blobs/` written outside the spine: user-attached media
 * ({@link threadMediaDir}) and extracted archives ({@link threadArchivesDir}).
 * Their files are never spine refs, so {@link pruneStaleFiles} leaves them alone.
 */
const UNREFERENCED_BLOB_PREFIXES = ['blobs/media/', 'blobs/archives/']
/** Directories a spine ref may point into (plan artifacts are refs but never pruned). */
const REF_DIRS = [...CONTENT_DIRS, 'plans']

function projectDir(projectId: string): string {
  return resolveProjectDir(threadStoreEnvironment().workspaceRoot(), projectId)
}

/** Root of the chat store, as the host configured it (see `environment.ts`). */
const workspaceRoot = (): string => threadStoreEnvironment().workspaceRoot()

/** Root of the chat store, for callers that need to authorise a path against it. */
export const chatStoreRoot = workspaceRoot

export interface AgentTurnEpoch {
  turnTreeId: string
  continuationUsed: number
}

function threadDir(projectId: string, threadId: string): string {
  const project = projectDir(projectId)
  const dir = resolveStrictlyInside(project, threadId)
  // A thread id names exactly one directory directly under its project.
  if (
    dir === null ||
    dirname(dir) !== project ||
    resolveInsideWithoutSymlinks(project, threadId) === null
  ) {
    throw new Error('Thread id resolves outside its project store')
  }
  return dir
}

function catalogPath(projectId: string): string {
  return join(projectDir(projectId), CATALOG_FILE)
}

function agentPrIndexPath(projectId: string): string {
  return join(projectDir(projectId), AGENT_PR_INDEX_FILE)
}

function streamStatsPath(projectId: string): string {
  return join(projectDir(projectId), STREAM_STATS_FILE)
}

function reasoningCheckpointsPath(projectId: string): string {
  return join(projectDir(projectId), REASONING_CHECKPOINTS_FILE)
}

function metaOf(thread: Thread): ThreadMeta {
  // Load state and plan presence are derived for this session, not mutable
  // metadata. Recompute them from the committed spine on the next launch.
  const {
    messages: _messages,
    messagesLoaded: _messagesLoaded,
    hasSavedPlan: _hasSavedPlan,
    nativeSteeringRunId: _nativeSteeringRunId,
    ...meta
  } = thread
  return meta
}

/**
 * Absolute path of a spine ref inside `dir`, or null when it would land outside
 * {@link REF_DIRS}. Refs are built from ids that model endpoints and ACP agents
 * supply, and on load they are read back from a spine file on disk, so every ref
 * is checked here before it touches the filesystem. Existing symlink components are rejected.
 */
function contentFilePath(dir: string, ref: string): string | null {
  const full = resolveInsideWithoutSymlinks(dir, ref)
  if (full === null) return null
  const [top, ...rest] = relative(resolvePath(dir), full).split(sep)
  return top !== undefined && REF_DIRS.includes(top) && rest.length > 0 ? full : null
}

/** {@link contentFilePath} for a write: an escaping ref fails the whole write. */
function contentFilePathForWrite(dir: string, ref: string): string {
  const full = contentFilePath(dir, ref)
  if (full === null) throw new Error('Refusing to write a thread file outside its directory')
  return full
}

/** Guard store paths again at I/O; no-follow opens also protect the leaf. */
function assertStorePath(path: string): void {
  const root = threadStoreEnvironment().workspaceRoot()
  if (resolveInsideWithoutSymlinks(root, relative(resolvePath(root), resolvePath(path))) === null) {
    throw new Error('Refusing a thread-store path with an unsafe or symlink component')
  }
}

function writeStoreFileSync(path: string, data: string, mode?: number): void {
  assertStorePath(path)
  markIndexSourceWrite(path)
  const fd = openSync(
    path,
    constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW,
    mode,
  )
  try {
    writeRawFileSync(fd, data)
  } finally {
    closeSync(fd)
  }
}

/** A string, or pieces written in turn so that main can run between them. */
type StoreFileData = string | Iterable<string>

async function writeStoreFileAsync(
  path: string,
  data: StoreFileData,
  mode?: number,
): Promise<void> {
  assertStorePath(path)
  markIndexSourceWrite(path)
  await fsPromises.writeFile(path, data, {
    flag: constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW,
    ...(mode === undefined ? {} : { mode }),
  })
}

function writeFileEnsuringDir(fullPath: string, contents: string): void {
  assertStorePath(fullPath)
  mkdirSync(dirname(fullPath), { recursive: true })
  atomicWriteFile(fullPath, contents)
}

async function writeFileEnsuringDirAsync(fullPath: string, contents: string): Promise<void> {
  assertStorePath(fullPath)
  await fsPromises.mkdir(dirname(fullPath), { recursive: true })
  await atomicWriteFileAsync(fullPath, contents)
}

/**
 * Append one JSONL record without reading or rewriting the existing file.
 * App-written files already end in a newline; the one-byte read only repairs a
 * legacy/truncated final line before the new record is appended. Resolves to
 * the number of bytes appended, repair separator included.
 */
async function appendJsonlLine(path: string, line: string): Promise<number> {
  assertStorePath(path)
  await fsPromises.mkdir(dirname(path), { recursive: true })
  assertStorePath(path)
  markIndexSourceWrite(path)
  const handle = await fsPromises.open(
    path,
    constants.O_RDWR | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW,
  )
  try {
    const { size } = await handle.stat()
    let prefix = ''
    if (size > 0) {
      const lastByte = Buffer.allocUnsafe(1)
      const { bytesRead } = await handle.read(lastByte, 0, 1, size - 1)
      if (bytesRead === 1 && lastByte[0] !== 0x0a) prefix = '\n'
    }
    const appended = `${prefix}${line}\n`
    await handle.appendFile(appended, 'utf8')
    return Buffer.byteLength(appended)
  } finally {
    await handle.close()
  }
}

/** Atomic replace so a crash never leaves a half-written sidecar. */
function atomicWriteFile(path: string, data: string, mode?: number): void {
  assertStorePath(path)
  const tmp = `${path}.copse-${String(process.pid)}.tmp`
  try {
    if (mode === undefined) writeStoreFileSync(tmp, data)
    else writeStoreFileSync(tmp, data, mode)
    markIndexSourceWrite(path)
    renameSync(tmp, path)
  } catch (error) {
    rmSync(tmp, { force: true })
    throw error
  }
}

/**
 * Async atomic replace with an operation-unique temp path, safe across yielded
 * writes. Resolves to the inode the file has once it is in place, so a caller
 * can tell its own write from one another process renamed over it later.
 */
async function atomicWriteFileAsync(
  path: string,
  data: StoreFileData,
  mode?: number,
): Promise<number> {
  assertStorePath(path)
  const tmp = `${path}.copse-${String(process.pid)}-${randomUUID()}.tmp`
  try {
    if (mode === undefined) await writeStoreFileAsync(tmp, data)
    else await writeStoreFileAsync(tmp, data, mode)
    const { ino } = await fsPromises.stat(tmp)
    markIndexSourceWrite(path)
    await fsPromises.rename(tmp, path)
    return ino
  } catch (error) {
    await fsPromises.rm(tmp, { force: true }).catch(() => undefined)
    throw error
  }
}

const acpSessionExecutionTargetSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('local') }).strict(),
  z
    .object({
      kind: z.literal('ssh'),
      hostId: z.string().min(1),
      remoteCwd: z.string().min(1),
    })
    .strict(),
])

const acpSessionBindingSchema = z
  .object({
    v: z.literal(1),
    agentId: z.string().min(1),
    sessionId: z.string().min(1),
    protocolVersion: z.number().int().positive(),
    executionTarget: acpSessionExecutionTargetSchema,
    workspaceIdentity: z.string().min(1),
    agentConfigGeneration: z.number().int().nonnegative(),
    createdBy: z.enum(['copse', 'external']),
    lastAttachedAt: z.number().int().nonnegative(),
    /**
     * How much of the thread's provider history the linked session already
     * holds, so a turn that resumes it sends only what came after.
     */
    transcriptCheckpoint: z
      .object({
        messageCount: z.number().int().nonnegative(),
        prefixHash: z.string().min(1),
      })
      .strict()
      .optional(),
    /**
     * A session file the agent shares with its own CLI (a Codex rollout in
     * `~/.codex`), and when it was last written as of a Copse turn. Another
     * write after that means the session went on outside Copse, so the thread's
     * transcript no longer matches what resuming it would bring back.
     */
    sharedSessionFile: z
      .object({
        path: z.string().min(1),
        modifiedAt: z.number().nonnegative(),
      })
      .strict()
      .optional(),
  })
  .strict()

/**
 * Private durable link from a Copse thread to one external ACP agent session.
 * The opaque session id stays out of thread metadata, spine events, exports,
 * logs, and telemetry; only this owner-readable sidecar persists it.
 */
export type AcpSessionBinding = z.infer<typeof acpSessionBindingSchema>

const sessionBackupBindingSchema = z
  .object({
    v: z.literal(1),
    root: z.string().min(1),
    backup: z
      .object({
        ref: z.string().regex(/^refs\/copse\/backups\/[0-9]+$/),
        createdAt: z.number().int().nonnegative(),
        paths: z
          .array(
            z
              .string()
              .min(1)
              .refine(
                (path) =>
                  !path.startsWith('/') &&
                  !path.startsWith(':') &&
                  !/^[A-Za-z]:/.test(path) &&
                  !path.split(/[\\/]/).some((part) => part === '..') &&
                  !path.includes('\0'),
              ),
          )
          .min(1),
      })
      .strict(),
  })
  .strict()

/** Private restore pointer; the snapshot itself remains in the repository. */
export type SessionBackupBinding = z.infer<typeof sessionBackupBindingSchema>

function isAgentHistoryMessage(value: unknown): value is LLMMessage {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { role?: unknown }).role === 'string'
  )
}

const providerStateMessageSchema = z.object({
  role: z.literal('provider_state'),
  state: z.object({
    kind: z.literal('openai-responses-compaction'),
    v: z.literal(1),
    model: z.string().min(1),
    endpoint: z.string(),
    itemId: z.string().min(1),
    encryptedContent: z.string().min(1),
  }),
})

/**
 * `agent-history.json` as {@link agentHistoryFileChunks} writes it:
 * `{"v":1,"messages":[…]}` and a newline, with no other whitespace.
 */
const AGENT_HISTORY_FILE_PREFIX = `{"v":${String(AGENT_HISTORY_VERSION)},"messages":[`
const AGENT_HISTORY_FILE_PREFIX_BYTES = Buffer.from(AGENT_HISTORY_FILE_PREFIX)
const AGENT_HISTORY_FILE_SUFFIX = ']}\n'
/**
 * Serialized history gathered into each write when saving. A thread whose
 * history holds prompt images can reach tens of megabytes, so the save writes
 * it in pieces this size and main runs between them.
 */
const AGENT_HISTORY_WRITE_CHUNK_CHARS = 1 << 20
/** Bytes of history parsed between turns of the event loop when loading. */
const AGENT_HISTORY_PARSE_SLICE_BYTES = 2 << 20

/**
 * The exact bytes of `agent-history.json`, in pieces of about
 * {@link AGENT_HISTORY_WRITE_CHUNK_CHARS}. Each message is stringified on its
 * own, which is byte for byte what one `JSON.stringify` of the whole envelope
 * gives, but no single call or string spans the whole history.
 */
function* agentHistoryFileChunks(messages: readonly LLMMessage[]): Generator<string> {
  let chunk = AGENT_HISTORY_FILE_PREFIX
  for (const [index, message] of messages.entries()) {
    chunk += `${index === 0 ? '' : ','}${JSON.stringify(message)}`
    if (chunk.length >= AGENT_HISTORY_WRITE_CHUNK_CHARS) {
      yield chunk
      chunk = ''
    }
  }
  yield `${chunk}${AGENT_HISTORY_FILE_SUFFIX}`
}

/**
 * One stored history message, `'drop'` for provider state that no longer
 * decodes, or null when the value is not a message at all, which makes the
 * whole file invalid.
 */
function decodeAgentHistoryEntry(value: unknown): LLMMessage | 'drop' | null {
  if (isRecord(value) && value['role'] === 'provider_state') {
    // Invalid opaque state must not break the retained neutral fallback.
    const decoded = providerStateMessageSchema.safeParse(value)
    return decoded.success ? decoded.data : 'drop'
  }
  return isAgentHistoryMessage(value) ? value : null
}

/**
 * Parse `agent-history.json`. Corrupt JSON, missing fields, or a future
 * `v` fail closed to `null` (callers treat that as fresh provider history)
 * without touching the human transcript.
 */
function parseAgentHistoryFile(raw: string): LLMMessage[] | null {
  const parsed = safeJsonParse(
    raw,
    decodeWithSchema(
      z.object({ v: z.literal(AGENT_HISTORY_VERSION), messages: z.array(z.unknown()) }),
    ),
  )
  if (!parsed) return null
  const messages: LLMMessage[] = []
  for (const value of parsed.messages) {
    const entry = decodeAgentHistoryEntry(value)
    if (entry === null) return null
    if (entry !== 'drop') messages.push(entry)
  }
  return messages
}

/** True when only `}` and whitespace follow the messages array, as the writer leaves it. */
function endsAgentHistoryEnvelope(bytes: Buffer, from: number): boolean {
  let closed = false
  for (let at = from; at < bytes.length; at++) {
    const byte = bytes[at]
    if (byte === 0x7d && !closed) closed = true
    else if (byte !== 0x20 && byte !== 0x0a && byte !== 0x0d && byte !== 0x09) return false
  }
  return closed
}

/**
 * {@link parseAgentHistoryFile} from the file's bytes, one message at a time,
 * letting the event loop run every {@link AGENT_HISTORY_PARSE_SLICE_BYTES}. A
 * file in the layout the writer produces is split without decoding it whole;
 * any other layout (hand-edited, say) takes the whole-file parse. Both give the
 * same messages and fail closed the same way.
 */
async function parseAgentHistoryBytes(bytes: Buffer): Promise<LLMMessage[] | null> {
  const prefixLength = AGENT_HISTORY_FILE_PREFIX_BYTES.length
  const array = bytes.subarray(0, prefixLength).equals(AGENT_HISTORY_FILE_PREFIX_BYTES)
    ? jsonArrayElements(bytes, prefixLength - 1)
    : null
  if (array === null || !endsAgentHistoryEnvelope(bytes, array.end)) {
    return parseAgentHistoryFile(bytes.toString('utf8'))
  }
  const messages: LLMMessage[] = []
  let sinceYield = 0
  for (const [start, end] of array.elements) {
    const entry = safeJsonParse(bytes.toString('utf8', start, end), decodeAgentHistoryEntry)
    if (entry === null) return null
    if (entry !== 'drop') messages.push(entry)
    sinceYield += end - start
    if (sinceYield >= AGENT_HISTORY_PARSE_SLICE_BYTES) {
      sinceYield = 0
      await yieldToEventLoop()
    }
  }
  return messages
}

/** Every file under `dir`, as thread-relative posix paths (excludes directories). */
function listFilesRecursive(dir: string, base: string = dir): string[] {
  const out: string[] = []
  let entries: import('node:fs').Dirent[]
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...listFilesRecursive(full, base))
    } else {
      out.push(relative(base, full).split(sep).join('/'))
    }
  }
  return out
}

/**
 * Message ids already present in a thread's `events.jsonl`, keyed by the
 * thread's directory path. Seeded by one full parse per thread directory per
 * process lifetime, this lets `appendMessage`'s common case (a brand-new
 * finalized message id) skip parsing and re-serializing the whole spine on
 * every call — see #1222. Anything that rewrites or removes the file outside
 * `appendMessage` must invalidate its entry so the next append reseeds. Other
 * lines this process appends go through {@link appendOwnSpineLine}, which
 * keeps the entry.
 */
interface KnownMessageIds {
  ids: Set<string>
  deleted: Set<string>
  userStates: Map<string, 'unaccepted' | 'accepted'>
  /** The spine file as this process last saw it, or null when it was absent. */
  stamp: EventsStamp | null
}

interface EventsStamp {
  size: number
  mtimeMs: number
  /**
   * Every writer that replaces the whole spine (this store, the SSH worker's
   * copy back) writes a temporary file and renames it over, so a new inode
   * means the file was replaced, whatever its size and mtime say.
   */
  ino: number
}

const knownMessageIdsByDir = new Map<string, KnownMessageIds>()

function messageIdsFromSpine(raw: string): Omit<KnownMessageIds, 'stamp'> {
  const ids = new Set<string>()
  const deleted = new Set<string>()
  const userStates = new Map<string, 'unaccepted' | 'accepted'>()
  for (const { line } of parseSpineEntries(raw)) {
    if (line?.type === 'message') ids.add(line.id)
    if (line?.type === 'user_message_lifecycle') {
      if (line.state === 'accepted' || !userStates.has(line.id)) userStates.set(line.id, line.state)
    }
    if (line?.type === 'queued_message_deleted') {
      ids.add(line.id)
      deleted.add(line.id)
    }
  }
  return { ids, deleted, userStates }
}

/** Retirement must fail closed on unreadable storage, rather than treating it as empty. */
function readSpineForDeletionGuard(dir: string): string {
  const path = join(dir, EVENTS_FILE)
  assertStorePath(path)
  let fd: number
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  } catch (error) {
    if (isRecord(error) && error['code'] === 'ENOENT') return ''
    throw error
  }
  try {
    return readFileSync(fd, 'utf8')
  } finally {
    closeSync(fd)
  }
}

function eventsStampSync(dir: string): EventsStamp | null {
  try {
    const stat = statSync(join(dir, EVENTS_FILE))
    return { size: stat.size, mtimeMs: stat.mtimeMs, ino: stat.ino }
  } catch {
    return null
  }
}

function deletedMessageIdsFor(dir: string): ReadonlySet<string> {
  const cached = knownMessageIdsByDir.get(dir)
  if (cached && sameStamp(cached.stamp, eventsStampSync(dir))) return cached.deleted
  // Another process can write the spine too, so stamp what was read (see knownMessageIdsFor).
  const before = eventsStampSync(dir)
  const raw = readSpineForDeletionGuard(dir)
  const known: KnownMessageIds = {
    ...messageIdsFromSpine(raw),
    stamp: before === null || before.size === Buffer.byteLength(raw) ? before : UNMATCHED_STAMP,
  }
  // Seed the existing cache on ordinary reads too. A legacy missing newline
  // must still reach the append path's one-time normalization before caching.
  if (raw === '' || raw.endsWith('\n')) knownMessageIdsByDir.set(dir, known)
  return known.deleted
}

function withoutDeletedQueueFromDisk<T extends ThreadMeta>(meta: T, dir: string): T {
  return meta.pendingMessages?.length ? withoutDeletedQueue(meta, deletedMessageIdsFor(dir)) : meta
}

function withoutDeletedQueue<T extends ThreadMeta>(meta: T, deleted: ReadonlySet<string>): T {
  if (!meta.pendingMessages?.some((item) => deleted.has(item.messageId))) return meta
  const pendingMessages = meta.pendingMessages.filter((item) => !deleted.has(item.messageId))
  const next = { ...meta }
  if (pendingMessages.length > 0) next.pendingMessages = pendingMessages
  else delete next.pendingMessages
  return next
}

function invalidateKnownMessageIds(dir: string): void {
  knownMessageIdsByDir.delete(dir)
}

async function eventsStamp(dir: string): Promise<EventsStamp | null> {
  try {
    const stat = await fsPromises.stat(join(dir, EVENTS_FILE))
    return { size: stat.size, mtimeMs: stat.mtimeMs, ino: stat.ino }
  } catch {
    return null
  }
}

/** A stamp no file has: the cache it is on is seeded again on next use. */
const UNMATCHED_STAMP: EventsStamp = { size: -1, mtimeMs: -1, ino: -1 }

const sameStamp = (a: EventsStamp | null, b: EventsStamp | null): boolean =>
  a === null || b === null
    ? a === b
    : a.size === b.size && a.mtimeMs === b.mtimeMs && a.ino === b.ino

/**
 * This process just wrote the spine and expects it to be \`expectedSize\` bytes.
 * Keep the cache only when it is, and, after an append, only when it is still
 * the same file: any other size, or a file another process (a turn host, say)
 * renamed over it in the meantime, and the next append reseeds. \`ino\` is the
 * new file this process's own whole-spine rewrite put in place: the spine must
 * still be that file, not one another process renamed over it since.
 */
async function noteOwnSpineWrite(
  dir: string,
  expectedSize: number,
  { ino }: { ino?: number } = {},
): Promise<void> {
  const cached = knownMessageIdsByDir.get(dir)
  if (!cached) return
  const stamp = await eventsStamp(dir)
  const sameFile =
    ino === undefined
      ? cached.stamp === null || cached.stamp.ino === stamp?.ino
      : stamp?.ino === ino
  if (stamp?.size === expectedSize && sameFile) cached.stamp = stamp
  else knownMessageIdsByDir.delete(dir)
}

/**
 * Append one non-message line (hook run, decision, plan, ...) to a thread's
 * spine. It adds no message id, so the known-id cache stays right as long as
 * its stamp moves past exactly these bytes. Without that, the next
 * `appendMessage` would see a changed file and re-read the whole spine.
 *
 * The cache moves on only when the file is still the one it was seeded from:
 * another process may have rewritten it since, even to the same length, and
 * then the next append must reseed. A rewrite that lands between that check and
 * the append replaces the file, which {@link noteOwnSpineWrite} sees.
 */
async function appendOwnSpineLine(
  dir: string,
  line: Exclude<SpineLine, SpineMessageLine>,
): Promise<void> {
  const cached = knownMessageIdsByDir.get(dir)
  const current = cached ? await eventsStamp(dir) : null
  const appended = await appendJsonlLine(join(dir, EVENTS_FILE), serializeSpineLine(line))
  if (!cached) return
  if (!sameStamp(cached.stamp, current)) {
    knownMessageIdsByDir.delete(dir)
    return
  }
  await noteOwnSpineWrite(dir, (current?.size ?? 0) + appended)
}

/**
 * Get (seeding from disk on first use) the known message ids for a thread.
 * Another process can write the same thread (the app and its turn host), so
 * a cache whose file changed since this process last saw it is seeded again.
 */
async function knownMessageIdsFor(dir: string): Promise<KnownMessageIds> {
  const cached = knownMessageIdsByDir.get(dir)
  if (cached && sameStamp(cached.stamp, await eventsStamp(dir))) return cached
  const eventsPath = join(dir, EVENTS_FILE)
  // Taken before the read: a write that lands between the two leaves sizes
  // that differ, and the cache is then seeded again on the next append.
  const before = await eventsStamp(dir)
  // Strict: seeding from a spine that failed to read would treat every
  // message on it as new, and an append would then store one a second time.
  const raw = (await readOrNull(eventsPath, true)) ?? ''
  let stamp: EventsStamp | null =
    before === null || before.size === Buffer.byteLength(raw) ? before : UNMATCHED_STAMP
  if (raw !== '' && !raw.endsWith('\n')) {
    // Normalize a legacy file with no trailing newline before switching to
    // true appends below, which assume one is already there.
    const ino = await atomicWriteFileAsync(eventsPath, `${raw}\n`)
    const after = await eventsStamp(dir)
    // Another process may have replaced the file since, or appended to it:
    // then reseed next time.
    stamp =
      after?.ino === ino && after.size === Buffer.byteLength(raw) + 1 ? after : UNMATCHED_STAMP
  }
  const known: KnownMessageIds = { ...messageIdsFromSpine(raw), stamp }
  knownMessageIdsByDir.set(dir, known)
  return known
}

/** Options supplied only by trusted main-process callers, never renderer payloads. */
export interface UserMessageWriteOptions {
  source?: 'renderer'
  /** Runs inside the write queue, only for a genuinely new unaccepted user ID. */
  onUnacceptedCreated?: (messageId: string) => void
}

export interface MessageAppendResult {
  /** First committed introduction of this identity, rather than a retry or reserved ID. */
  created: boolean
  unacceptedUser: boolean
}

function freshRendererFirstPrompt(
  thread: Thread,
  options: UserMessageWriteOptions,
  existingRaw: string,
): Message | undefined {
  const first = thread.messages.length === 1 ? thread.messages[0] : undefined
  return options.source === 'renderer' && existingRaw === '' && first?.role === 'user'
    ? first
    : undefined
}

function userMessageLifecycleLine(
  id: string,
  state: 'unaccepted' | 'accepted',
): SpineUserMessageLifecycleLine {
  return {
    v: SPINE_SCHEMA_VERSION,
    type: 'user_message_lifecycle',
    id,
    state,
    recordedAt: Date.now(),
  }
}

/** Stored identity, not the incoming role, determines whether a write is allowed. */
function assertUserMessageReplacement(
  message: Message,
  known: Pick<KnownMessageIds, 'userStates'>,
  existingRole: Message['role'] | undefined,
  source?: 'renderer',
): void {
  const state = known.userStates.get(message.id)
  const storedUser = state !== undefined || existingRole === 'user'
  if (storedUser && source === 'renderer' && state !== 'unaccepted')
    throw new Error('An accepted user message cannot be replaced by the renderer')
  if (
    (storedUser && message.role !== 'user') ||
    (existingRole !== undefined && existingRole !== 'user' && message.role === 'user')
  ) {
    throw new Error('An existing message cannot change its user role')
  }
}

/**
 * Write a thread directory. Files are written first, then the spine, then meta;
 * because the spine (`events.jsonl`) is written only after the files it
 * references exist, a crash mid-write never leaves the spine pointing at a
 * missing file (the previous spine still resolves against the still-present old
 * files). Stale files from a shrunk message set are pruned last (best-effort).
 *
 * The spine is regenerated from `thread.messages` alone, but non-message lines
 * (hook_run records, future line types) live only in `events.jsonl` — so the
 * rewrite read-merges the existing file to carry them through (decision 6 of
 * docs/plans/hooks-and-feature-packs.md; see
 * {@link rebuildSpinePreservingNonMessageLines} for why read-merge-write was
 * chosen over carrying them in memory). Blobs those preserved lines reference
 * are exempted from pruning.
 */
function writeThread(
  projectId: string,
  thread: Thread,
  options: UserMessageWriteOptions = {},
): Thread {
  const dir = threadDir(projectId, thread.id)
  for (const contentDir of REF_DIRS) assertStorePath(join(dir, contentDir))
  mkdirSync(dir, { recursive: true })

  const existingRaw = readSpineForDeletionGuard(dir)
  const known = messageIdsFromSpine(existingRaw)
  const { deleted } = known
  const existingRoles = new Map<string, Message['role']>()
  const lifecycle: SpineUserMessageLifecycleLine[] = []
  // Before a full save can drop an old user ID, retain its conservative accepted
  // status. Legacy or renderer-supplied queue metadata is never unsent proof.
  for (const { line } of parseSpineEntries(existingRaw)) {
    if (line?.type === 'message') existingRoles.set(line.id, line.role)
    if (
      line?.type === 'message' &&
      line.role === 'user' &&
      !known.userStates.has(line.id) &&
      !deleted.has(line.id)
    ) {
      const accepted = userMessageLifecycleLine(line.id, 'accepted')
      lifecycle.push(accepted)
      known.userStates.set(line.id, 'accepted')
    }
  }
  const firstPrompt = freshRendererFirstPrompt(thread, options, existingRaw)
  for (const message of thread.messages) {
    if (deleted.has(message.id)) continue
    assertUserMessageReplacement(message, known, existingRoles.get(message.id), options.source)
    existingRoles.set(message.id, message.role)
    if (message.role !== 'user') continue
    const previous = known.userStates.get(message.id)
    if (previous === 'accepted' || (previous === 'unaccepted' && options.source !== 'renderer'))
      continue
    const state =
      firstPrompt?.id === message.id && !known.ids.has(message.id) ? 'unaccepted' : 'accepted'
    if (previous === state) continue
    const line = userMessageLifecycleLine(message.id, state)
    lifecycle.push(line)
    known.userStates.set(message.id, state)
  }
  const durable = withoutDeletedQueue(
    {
      ...thread,
      messages: thread.messages.filter((message) => !deleted.has(message.id)),
    },
    deleted,
  )
  const { spine, files } = explodeThread(durable.messages.map(withStoredImagesRead), sha256Hex)
  // Resolve every path before writing any, so a bad ref leaves nothing behind.
  const targets = files.map((file) => ({
    path: contentFilePathForWrite(dir, file.ref),
    contents: file.contents,
  }))
  for (const target of targets) writeFileEnsuringDir(target.path, target.contents)
  const withLifecycle =
    existingRaw +
    (existingRaw && !existingRaw.endsWith('\n') ? '\n' : '') +
    lifecycle
      .map(serializeSpineLine)
      .map((raw) => `${raw}\n`)
      .join('')
  const { body, preservedRefs } = rebuildSpinePreservingNonMessageLines(withLifecycle, spine)
  atomicWriteFile(join(dir, EVENTS_FILE), body)
  invalidateKnownMessageIds(dir)
  const previous = readMeta(dir)
  atomicWriteFile(
    join(dir, META_FILE),
    `${JSON.stringify({
      ...metaOf(durable),
      ...(previous?.prProductions ? { prProductions: previous.prProductions } : {}),
      ...(previous?.commitProductions ? { commitProductions: previous.commitProductions } : {}),
    })}\n`,
  )
  pruneStaleFiles(dir, files, preservedRefs)
  return durable
}

function pruneStaleFiles(dir: string, files: FileToWrite[], preservedRefs: string[] = []): void {
  const keep = new Set([...files.map((f) => f.ref), ...preservedRefs])
  for (const contentDir of CONTENT_DIRS) {
    const root = join(dir, contentDir)
    if (!existsSync(root)) continue
    for (const rel of listFilesRecursive(root, dir)) {
      if (!keep.has(rel) && !UNREFERENCED_BLOB_PREFIXES.some((prefix) => rel.startsWith(prefix))) {
        try {
          unlinkSync(join(dir, rel))
        } catch {
          // Best-effort cleanup; an orphaned blob is harmless (the spine ignores it).
        }
      }
    }
  }
}

/** Parse a thread's `meta.json`, or null if missing/malformed. */
function readMeta(dir: string): ThreadMeta | null {
  const meta = parseMeta(safeRead(join(dir, META_FILE)))
  return meta?.pendingMessages?.length ? withoutDeletedQueue(meta, deletedMessageIdsFor(dir)) : meta
}

/** Validate `meta.json` contents, however they were read. Null if malformed. */
function parseMeta(raw: string | null): ThreadMeta | null {
  if (raw === null) return null
  try {
    const parsed = safeJsonParse(raw, decodeWithSchema(z.unknown()))
    const meta = parseThreadMetaValue(parsed)
    if (!meta) return null
    const { nativeSteeringRunId: _nativeSteeringRunId, ...durable } = meta
    return durable
  } catch {
    return null
  }
}

/**
 * How many file reads are in flight at once while prefetching a thread (and how
 * many threads load concurrently in {@link readProjectThreads}). Enough to keep
 * the disk busy and overlap latency; low enough that a project with thousands of
 * message files cannot exhaust file descriptors.
 */
const READ_CONCURRENCY = 32

/** Run `worker` over `items` with at most {@link READ_CONCURRENCY} in flight. */
async function mapConcurrent<T, R>(
  items: T[],
  worker: (item: T) => Promise<R>,
  concurrency: number = READ_CONCURRENCY,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let cursor = 0
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    for (let i = cursor++; i < items.length; i = cursor++) {
      // `i` is always in range, but `noUncheckedIndexedAccess` widens the element
      // type — read it out and narrow rather than asserting the index is safe.
      const item = items[i]
      if (item === undefined) continue
      results[i] = await worker(item)
    }
  })
  await Promise.all(runners)
  return results
}

/**
 * The size from which a stored tool image is left on disk when a thread is
 * read: a screenshot or generated image, not an icon. Below it the image is
 * inlined as before, which keeps small fixtures and thumbnails self-contained.
 */
export const STORED_IMAGE_MIN_BYTES = 64 * 1024

/** How many ACP content blobs that repeat a stored image a read slims at once. */
const SLIM_CONTENT_CONCURRENCY = 4

async function fileSizeOrNull(path: string): Promise<number | null> {
  try {
    assertStorePath(path)
    const stats = await fsPromises.lstat(path)
    return stats.isFile() ? stats.size : null
  } catch {
    return null
  }
}

async function readOrNull(path: string, strict = false): Promise<string | null> {
  try {
    assertStorePath(path)
    const handle = await fsPromises.open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      // One buffer, decoded once. readFile('utf8') builds a large file as a rope
      // of 512 KiB pieces, and the first hash of it flattens a second copy.
      return (await handle.readFile()).toString('utf8')
    } finally {
      await handle.close()
    }
  } catch (error) {
    if (strict && !(isRecord(error) && error['code'] === 'ENOENT')) throw error
    return null
  }
}

/** {@link readOrNull} as bytes, for a file the caller decodes in pieces. */
async function readBytesOrNull(path: string): Promise<Buffer | null> {
  try {
    assertStorePath(path)
    const handle = await fsPromises.open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      return await handle.readFile()
    } finally {
      await handle.close()
    }
  } catch {
    return null
  }
}

/**
 * Read every file the fold will ask for into memory, so the fold itself can stay
 * synchronous and fs-free while the I/O happens off the main thread.
 *
 * Refs are discovered by walking the spine with {@link refsOfLine}, then
 * recursing into each nested subagent directory (whose own `events.jsonl` has to
 * be read before its refs are knowable). Only referenced files are read —
 * notably NOT `agent-history.json` or `attachments/`, which can be large and
 * which the fold never touches.
 *
 * A ref that fails to read is simply absent from the map; the resolver below
 * then throws exactly the `Missing thread file` error the synchronous resolver
 * used to throw, so a corrupt thread is still skipped rather than half-loaded.
 */
async function prefetchThreadFiles(
  dir: string,
  spineRaw: string,
  reference: (ref: ContentRef) => string,
): Promise<{
  contents: Map<string, string>
  storedImageSizes: Map<string, number>
  storedImageContent: Map<string, AcpToolCallContent[]>
}> {
  const contents = new Map<string, string>()
  // Large top-level tool images stay on disk (`stored-tool-image.ts`): sized,
  // not read. The ACP content that repeats one is slimmed as it is read.
  const storedImageSizes = new Map<string, number>()
  const storedImageContent = new Map<string, AcpToolCallContent[]>()
  // Directory prefixes still to walk, paired with the spine already read for them.
  let frontier: Array<{ prefix: string; raw: string }> = [{ prefix: '', raw: spineRaw }]

  while (frontier.length > 0) {
    const fileRefs: string[] = []
    const nested: string[] = []
    const imageCalls: Array<{ images: ContentRef[]; content: ContentRef | undefined }> = []
    for (const { prefix, raw } of frontier) {
      for (const line of parseSpine(raw)) {
        const { files, subagentDirs } = refsOfLine(line)
        for (const ref of files) fileRefs.push(prefix + ref)
        for (const sub of subagentDirs) nested.push(prefix + sub)
        if (prefix !== '') continue
        for (const call of line.toolCalls) {
          const images = (call.images ?? []).map((image) => image.dataUrl)
          if (images.length > 0) imageCalls.push({ images, content: call.content })
        }
      }
    }

    // A subagent's spine must be read before the next round can walk its refs.
    // A ref outside the thread's ref dirs is never read: it stays absent,
    // so the fold fails with `Missing thread file` and the thread is skipped.
    const nestedSpines = await mapConcurrent(nested, async (prefix) => {
      const path = contentFilePath(dir, prefix + EVENTS_FILE)
      return { prefix, raw: path === null ? null : await readOrNull(path) }
    })
    await mapConcurrent(
      imageCalls.flatMap((call) => call.images),
      async (image) => {
        const path = contentFilePath(dir, image.ref)
        const size = path === null ? null : await fileSizeOrNull(path)
        if (size !== null && size >= STORED_IMAGE_MIN_BYTES) storedImageSizes.set(image.ref, size)
      },
    )
    const slimmed = new Map<string, { content: ContentRef; leftOnDisk: StoredImageOnDisk[] }>()
    for (const call of imageCalls) {
      const leftOnDisk = call.images.flatMap((ref) => {
        const size = storedImageSizes.get(ref.ref)
        return size === undefined ? [] : [{ ref, size, reference: reference(ref) }]
      })
      if (call.content !== undefined && leftOnDisk.length > 0)
        slimmed.set(call.content.ref, { content: call.content, leftOnDisk })
    }
    await mapConcurrent(
      fileRefs.filter((ref) => !storedImageSizes.has(ref) && !slimmed.has(ref)),
      async (ref) => {
        const path = contentFilePath(dir, ref)
        const body = path === null ? null : await readOrNull(path)
        if (body !== null) contents.set(ref, body)
      },
    )
    // A few at a time: each of these holds a repeated image until it is slimmed.
    await mapConcurrent(
      [...slimmed.entries()],
      async ([ref, { content, leftOnDisk }]) => {
        const path = contentFilePath(dir, ref)
        const body = path === null ? null : await readOrNull(path)
        if (body === null) return
        const slim = slimToolContent(body, content, leftOnDisk, sha256Hex)
        // A blob that fails its hash goes to the fold as read, which reports it.
        if (slim === null) contents.set(ref, body)
        else storedImageContent.set(ref, slim)
      },
      SLIM_CONTENT_CONCURRENCY,
    )

    frontier = []
    for (const { prefix, raw } of nestedSpines) {
      if (raw === null) continue
      contents.set(prefix + EVENTS_FILE, raw)
      frontier.push({ prefix, raw })
    }
  }
  return { contents, storedImageSizes, storedImageContent }
}

/**
 * How much of a project's history a load pulls into memory.
 *
 * Archived threads are soft-hidden: the sidebar and the `@`-catalog both drop
 * them, but their directories stay on disk and every message, tool result and
 * base64 image in them used to be folded back into the renderer's store on each
 * project load — a heap that only ever grew, holding history no surface could
 * show. `includeArchived` defaults to true so whole-history readers, agent
 * discovery, and metadata-only all-time usage totals remain complete; the
 * renderer's `threads:load-project` opts out.
 */
export interface ThreadLoadOptions {
  includeArchived?: boolean
}

/**
 * How many times {@link readThread} folds a thread whose spine changed while it
 * was being read. A message replacement removes the prose its old line
 * referenced once the new line commits, and a whole-thread save prunes, so a
 * read outside the store queue can find a file of the spine it took gone.
 */
const SPINE_READ_ATTEMPTS = 3

async function readThread(
  projectId: string,
  threadId: string,
  options: ThreadLoadOptions = {},
  strict = false,
): Promise<Thread | null> {
  recoverPendingHistoryEdit(projectId, threadId)
  const dir = threadDir(projectId, threadId)
  for (let attempt = 1; ; attempt++) {
    const [metaRaw, eventsRaw] = await Promise.all([
      readOrNull(join(dir, META_FILE), strict),
      readOrNull(join(dir, EVENTS_FILE), strict),
    ])
    const parsedMeta = parseMeta(metaRaw)
    const meta =
      parsedMeta === null
        ? null
        : withoutDeletedQueue(parsedMeta, messageIdsFromSpine(eventsRaw ?? '').deleted)
    if (meta === null) return null
    // Bail before the prefetch: skipping an archived thread is only worth doing if
    // its message bodies are never read, and that is where the bytes are.
    if (options.includeArchived === false && meta.archivedAt != null) return null

    const raw = eventsRaw ?? ''
    const entries = parseSpineEntries(raw)
    const spine = parseSpine(raw)
    // DEBUG BRANCH: `prefetchThreadFiles` is where the bytes are — one read per
    // referenced message/blob file. Counted rather than spanned: at hundreds of
    // threads a span each would swamp the trace, while the totals (calls, ms,
    // bytes) are what actually identify the cost.
    const prefetchStart = process.hrtime.bigint()
    const reference = (ref: ContentRef): string =>
      storedToolImageUrl({ projectId, threadId, ref: ref.ref, sha256: ref.sha256 })
    const { contents, storedImageSizes, storedImageContent } = await prefetchThreadFiles(
      dir,
      raw,
      reference,
    )
    let prefetchedBytes = 0
    for (const body of contents.values()) prefetchedBytes += body.length
    threadStoreEnvironment().perf.count(
      'store:thread-prefetch',
      Number(process.hrtime.bigint() - prefetchStart) / 1e6,
      prefetchedBytes + raw.length,
    )
    const resolve: RefResolver = (ref) => {
      const body = contents.get(ref)
      if (body === undefined) throw new Error(`Missing thread file: ${ref}`)
      return body
    }
    try {
      const thread = foldThread(meta, spine, resolve, {
        hash: sha256Hex,
        storedImages: { sizes: storedImageSizes, reference, content: storedImageContent },
        onIntegrityFailure: (ref) => {
          console.warn(
            `[thread-store] Thread ${threadId}: ${ref} failed its hash check; showing that tool call as unavailable`,
          )
        },
      })
      // Surface the always-on `hook_run` records (decision 6) as display-only hook
      // cards on the messages they fired within (decisions 10 & 17). Derived from
      // the spine — never from live hook registration — so history stays honest.
      return {
        ...thread,
        messages: attachHookCards(thread.messages, entries),
        ...(entries.some((entry) => entry.line?.type === 'plan') ? { hasSavedPlan: true } : {}),
      }
    } catch (err) {
      // A spine that changed since it was read can name files that are gone.
      // Fold the committed one rather than skip a thread that is intact.
      const latest = await readOrNull(join(dir, EVENTS_FILE))
      if (attempt < SPINE_READ_ATTEMPTS && latest !== eventsRaw) continue
      console.warn(`[thread-store] Skipping unreadable thread ${threadId}:`, err)
      return null
    }
  }
}

function safeRead(path: string): string | null {
  try {
    assertStorePath(path)
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      return readFileSync(fd, 'utf8')
    } finally {
      closeSync(fd)
    }
  } catch {
    return null
  }
}

function listThreadIds(projectId: string): string[] {
  const dir = projectDir(projectId)
  if (!existsSync(dir)) return []
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
}

/**
 * Read only what the sidebar draws: `meta.json`, plus a `stat` of the spine to
 * tell a genuinely empty thread from one whose transcript is merely unread.
 * That distinction is why this stats the spine rather than skipping it entirely
 * — `isBlankThread` and the autosave reconciler between them delete threads that
 * look blank, so "no messages" and "messages not loaded" must not be conflated.
 *
 * Plan presence is also retained before message-only hydration: plan tasks
 * must not turn into prunable blanks when their empty transcript finishes
 * loading. Only tasks with a plans directory need their spine read here.
 *
 * Cost per ordinary thread is one small read and two stats, against the old path's two
 * reads plus a file read per referenced message and blob, a full fold, and a
 * SHA-256 per ref.
 */
async function readThreadMetaOnly(
  projectId: string,
  threadId: string,
  options: ThreadLoadOptions = {},
  strict = false,
): Promise<Thread | null> {
  const dir = threadDir(projectId, threadId)
  const parsedMeta = parseMeta(await readOrNull(join(dir, META_FILE), strict))
  const meta = parsedMeta === null ? null : withoutDeletedQueueFromDisk(parsedMeta, dir)
  if (meta === null) return null
  if (options.includeArchived === false && meta.archivedAt != null) return null
  let spineBytes = 0
  try {
    spineBytes = (await fsPromises.stat(join(dir, EVENTS_FILE))).size
  } catch (error) {
    if (strict && !(isRecord(error) && error['code'] === 'ENOENT')) throw error
    // No spine file at all — a brand-new thread with nothing written yet.
  }
  // An empty spine means the transcript really is empty, and saying so lets
  // blank-thread pruning keep working exactly as before for new threads.
  const plansDirectory = await fsPromises.stat(join(dir, 'plans')).catch(() => null)
  const hasSavedPlan =
    plansDirectory?.isDirectory() &&
    parseSpineEntries((await readOrNull(join(dir, EVENTS_FILE))) ?? '').some(
      (entry) => entry.line?.type === 'plan',
    )
  return {
    ...meta,
    messages: [],
    messagesLoaded: spineBytes === 0,
    ...(hasSavedPlan ? { hasSavedPlan: true } : {}),
  }
}

/**
 * Union this message's PR links into the thread's cached `prRefs`.
 *
 * Append-only: a link mentioned once stays linked even if a later edit removes
 * the text, which matches how the chip behaved when it re-scraped the whole
 * transcript every time. Silent on failure — a missing chip must never fail a
 * message write.
 */
function mergeGithubPrRefs(
  existing: readonly GithubPrRef[],
  found: readonly GithubPrRef[],
): { refs: GithubPrRef[]; added: boolean } {
  const refs = [...existing]
  const seen = new Set(refs.map(githubPrKey))
  let added = false
  for (const ref of found) {
    const key = githubPrKey(ref)
    if (seen.has(key)) continue
    seen.add(key)
    refs.push(ref)
    added = true
  }
  return { refs, added }
}

/**
 * The shared read-merge-write for `prRefs`, with no queueing of its own. Callers
 * must either hold the project's write queue already ({@link mergePrRefsIntoMeta}
 * runs inside `appendMessage`'s queued op, where re-entering `runStoreWrite`
 * would deadlock) or wrap it themselves ({@link recordThreadPrRefs}).
 */
async function mergePrRefsIntoMetaUnqueued(
  projectId: string,
  threadId: string,
  found: readonly GithubPrRef[],
  foundLinks: readonly ThreadLink[] = [],
): Promise<GithubPrRef[] | null> {
  if (found.length === 0 && foundLinks.length === 0) return null
  const path = join(threadDir(projectId, threadId), META_FILE)
  const meta = parseMeta(await readOrNull(path))
  if (meta === null) return null
  const { refs, added } = mergeGithubPrRefs(meta.prRefs ?? [], found)
  // Links ride the same read-merge-write: one meta write per message, not two.
  const { links, added: linksAdded } = mergeThreadLinks(meta.links ?? [], foundLinks)
  if (!added && !linksAdded) return null
  await atomicWriteFileAsync(
    path,
    JSON.stringify(
      { ...meta, ...(added ? { prRefs: refs } : {}), ...(linksAdded ? { links } : {}) },
      null,
      2,
    ),
  )
  return added ? refs : null
}

/**
 * Union known PR refs into a thread's cached `prRefs` and report the result.
 *
 * This is the deterministic counterpart to {@link mergePrRefsIntoMeta}: a
 * caller that already holds the PR's coordinates — `gh_pr_create`, which just
 * opened it — records them directly instead of hoping the agent repeats the
 * URL in prose the scraper can parse. Returns the merged set when something
 * was added, so the caller can push the sidebar update, and null otherwise.
 * Queued via `runStoreWrite` like every other exported meta writer, so it
 * cannot interleave with a concurrent title/status/usage update and the
 * project's meta cache is invalidated when it lands.
 */
export function recordThreadPrRefs(
  projectId: string,
  threadId: string,
  found: readonly GithubPrRef[],
): Promise<GithubPrRef[] | null> {
  if (found.length === 0) return Promise.resolve(null)
  return runStoreWrite(projectId, () => mergePrRefsIntoMetaUnqueued(projectId, threadId, found))
}

/**
 * Recorded links are append-only. A renderer patch carries the renderer's copy,
 * which can lag a link the main process just recorded, so union rather than replace.
 */
function mergedLinksField(
  current: ThreadMeta,
  patch: Partial<ThreadMeta>,
): { links?: ThreadLink[] } {
  if (current.links === undefined && patch.links === undefined) return {}
  return { links: mergeThreadLinks(current.links ?? [], patch.links ?? []).links }
}

async function mergePrRefsIntoMeta(
  projectId: string,
  threadId: string,
  message: Message,
): Promise<void> {
  try {
    await mergePrRefsIntoMetaUnqueued(
      projectId,
      threadId,
      extractGithubPrUrls(message.content),
      extractThreadLinks(message.content),
    )
  } catch {
    // Diagnostic metadata; never worth failing the write it rides along with.
  }
}

/**
 * Fill in `prRefs` for legacy threads requested by visible sidebar rows.
 * The caller supplies a bounded page of ids; opening a project must not scan
 * every transcript just to populate chips for rows the user has not seen.
 * Cached and archived threads are skipped, and each successful scan records
 * even an empty result so later visits do not repeat the read.
 */
export function backfillThreadPrRefs(
  projectId: string,
  threadIds: readonly string[],
  onBatch: (refs: Array<{ threadId: string; prRefs: GithubPrRef[] }>) => void,
): Promise<void> {
  // Serialize batches across projects too, so overlapping viewport requests
  // cannot multiply the transcript-read concurrency limit below.
  return runSerialized('pr-ref-backfill:global', () =>
    backfillSelectedThreadPrRefs(projectId, threadIds, onBatch),
  )
}

async function backfillSelectedThreadPrRefs(
  projectId: string,
  threadIds: readonly string[],
  onBatch: (refs: Array<{ threadId: string; prRefs: GithubPrRef[] }>) => void,
): Promise<void> {
  const pending: string[] = []
  for (const threadId of new Set(threadIds)) {
    const meta = parseMeta(await readOrNull(join(threadDir(projectId, threadId), META_FILE), true))
    if (meta === null || meta.prRefs !== undefined || meta.archivedAt != null) continue
    pending.push(threadId)
  }
  if (pending.length === 0) return

  const batch: Array<{ threadId: string; prRefs: GithubPrRef[] }> = []
  const flush = (): void => {
    if (batch.length === 0) return
    onBatch([...batch])
    batch.length = 0
  }
  // Deliberately low concurrency: this runs while the user is working, and the
  // point of the whole change is to stop thread reads monopolising the loop.
  const failures = await mapConcurrent(
    pending,
    async (threadId) => {
      try {
        const thread = await readThread(projectId, threadId, {}, true)
        if (!thread) throw new Error(`Could not read thread ${threadId}`)
        const prRefs = collectThreadPrRefs(thread)
        // Transcript scanning stays concurrent and outside the foreground queue,
        // but the final read-merge-write joins the same per-project chain as every
        // other metadata mutation. Re-read at commit time so a title/status/usage
        // update that landed during the scan cannot be overwritten.
        const committedRefs = await runStoreWrite(projectId, async () => {
          const path = join(threadDir(projectId, threadId), META_FILE)
          const meta = parseMeta(await readOrNull(path, true))
          if (meta === null) return null
          const merged = mergeGithubPrRefs(meta.prRefs ?? [], prRefs)
          // Write even an empty list: `undefined` means "never scanned", `[]`
          // means "scanned, no PRs" — otherwise this would re-run forever.
          if (meta.prRefs === undefined || merged.added) {
            await atomicWriteFileAsync(
              path,
              JSON.stringify({ ...meta, prRefs: merged.refs }, null, 2),
            )
          }
          return merged.refs
        })
        // Empty refs also settle the renderer's "not scanned yet" state.
        if (committedRefs !== null) {
          batch.push({ threadId, prRefs: committedRefs })
        }
        if (batch.length >= 25) flush()
        return null
      } catch (error) {
        return { threadId, error }
      }
    },
    BACKFILL_CONCURRENCY,
  )
  flush()
  const failed = failures.filter(isNonNull)
  if (failed.length > 0) {
    throw new AggregateError(
      failed.map(({ error }) => error),
      `Could not backfill PR refs for ${failed.map(({ threadId }) => threadId).join(', ')}`,
    )
  }
}

/** Keep transcript folding from competing heavily with foreground reads. */
const BACKFILL_CONCURRENCY = 2

/** The transcript for one thread, folded on demand when it is opened. */
export function loadThreadMessages(projectId: string, threadId: string): Promise<Message[]> {
  return runSerialized(queueKey(projectId), async () => {
    const thread = await readThread(projectId, threadId)
    return thread?.messages ?? []
  })
}

export interface ThreadTranscriptPage {
  title: string
  status: Thread['status']
  updatedAt: number
  messages: Array<{
    id: string
    role: Message['role']
    createdAt: number
    content: string
    contentTruncated: boolean
    turnOutcome: Pick<TurnOutcome, 'status' | 'stopReason'> | null
    unavailable: boolean
    contentPath: string | null
    toolCalls: Array<Pick<Message['toolCalls'][number], 'name' | 'status'>>
    toolCallCount: number
  }>
  totalMessages: number
  offset: number
  nextOffset: number | null
}

/** Recent prose, oldest first within each page; offset counts back from the newest message.
 * Only selected message bodies are read. Tool blobs, images, reasoning and nested agents stay lazy.
 */
export function readThreadTranscriptPage(
  projectId: string,
  threadId: string,
  options: { limit: number; offset: number },
): Promise<ThreadTranscriptPage | null> {
  if (
    !Number.isSafeInteger(options.limit) ||
    options.limit < 1 ||
    options.limit > 20 ||
    !Number.isSafeInteger(options.offset) ||
    options.offset < 0
  ) {
    throw new RangeError('Transcript pages require limit 1–20 and a nonnegative integer offset')
  }
  return runSerialized(queueKey(projectId), async () => {
    recoverPendingHistoryEdit(projectId, threadId)
    const dir = threadDir(projectId, threadId)
    const meta = parseMeta(await readOrNull(join(dir, META_FILE)))
    if (meta === null) return null
    const spine = parseSpine((await readOrNull(join(dir, EVENTS_FILE))) ?? '')
    const end = Math.max(0, spine.length - options.offset)
    const start = Math.max(0, end - options.limit)
    const messages = await mapConcurrent(spine.slice(start, end), async (line) => {
      const path = contentFilePath(dir, line.content.ref)
      const raw = path === null ? null : await readOrNull(path)
      const parsed = raw === null ? null : parseOkfMessage(raw)
      let unavailable = true
      let content = '[Message unavailable: missing or failed integrity check.]'
      if (parsed !== null && sha256Hex(parsed.body) === line.content.sha256) {
        unavailable = false
        content = parsed.body
      }
      return {
        content: content.slice(0, 4000),
        turnOutcome: line.turnOutcome
          ? { status: line.turnOutcome.status, stopReason: line.turnOutcome.stopReason }
          : null,
        role: line.role,
        createdAt: line.createdAt ?? 0,
        id: line.id,
        contentTruncated: content.length > 4000,
        unavailable,
        contentPath: path,
        toolCalls: line.toolCalls
          .slice(0, 20)
          .map((call) => ({ name: call.name.slice(0, 128), status: call.status })),
        toolCallCount: line.toolCalls.length,
      }
    })
    return {
      title: meta.title,
      status: meta.status,
      updatedAt: meta.updatedAt,
      messages,
      totalMessages: spine.length,
      offset: options.offset,
      nextOffset: start > 0 ? options.offset + messages.length : null,
    }
  })
}

async function readProjectThreads(
  projectId: string,
  options: ThreadLoadOptions = {},
): Promise<Thread[]> {
  // DEBUG BRANCH: this is the whole-project read that `threads:load-project`
  // performs on every open and every switch back. It reads and folds each
  // non-archived thread in full — meta, spine, and every referenced message and
  // blob file — so its cost is a function of the project's entire chat history,
  // not of what the sidebar will actually display. Recording the directory count
  // alongside the surviving thread count separates "many threads" from "few but
  // enormous threads", which need different fixes.
  const threadIds = listThreadIds(projectId)
  return threadStoreEnvironment().perf.span(
    'store:read-project-threads',
    async () => {
      const loaded = await mapConcurrent(threadIds, (threadId) =>
        readThread(projectId, threadId, options),
      )
      return sortThreadsNewestFirst(loaded.filter(isNonNull))
    },
    (threads) => ({
      dirs: threadIds.length,
      returned: threads?.length ?? 0,
      includeArchived: options.includeArchived !== false,
    }),
  )
}

/**
 * Every thread's metadata, without any transcript. What the sidebar needs.
 *
 * Deliberately a separate function from {@link loadProjectThreads} rather than a
 * mode on it. Main-process callers such as release smoke, the automation
 * scheduler, cursor-agent discovery, and whole-history search genuinely want the
 * messages, and a load that quietly stopped returning them would break each in a
 * way no type checks: `messages` would simply be empty. The names now say which
 * one a caller is asking for.
 */
async function readProjectThreadMetas(
  projectId: string,
  options: ThreadLoadOptions = {},
  strict = false,
): Promise<Thread[]> {
  const threadIds = listThreadIds(projectId)
  return threadStoreEnvironment().perf.span(
    'store:read-project-metas',
    async () => {
      const loaded = await mapConcurrent(threadIds, (threadId) =>
        readThreadMetaOnly(projectId, threadId, options, strict),
      )
      return sortThreadsNewestFirst(loaded.filter(isNonNull))
    },
    (threads) => ({
      dirs: threadIds.length,
      returned: threads?.length ?? 0,
      includeArchived: options.includeArchived !== false,
    }),
  )
}

/** Store dir ids directly under the workspace root (each is a project's thread store). */
function listProjectStoreIds(): string[] {
  const root = workspaceRoot()
  if (!existsSync(root)) return []
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
}

/** How many thread dirs (a subdir holding a `meta.json`) a store id contains. */
function countThreadDirs(projectId: string): number {
  let count = 0
  for (const threadId of listThreadIds(projectId)) {
    if (existsSync(join(threadDir(projectId, threadId), META_FILE))) count += 1
  }
  return count
}

// --- Catalog (fast cross-thread index; derived, rebuildable) ----------------

export type CatalogEntry = ThreadCatalogEntry

function digestOf(thread: Thread): string {
  const firstUser = thread.messages.find((m) => m.role === 'user')?.content ?? ''
  return [thread.title, thread.workingBrief ?? '', firstUser]
    .filter(Boolean)
    .join(' — ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 280)
}

function catalogEntryOf(thread: Thread): CatalogEntry | null {
  // Archived threads leave the `@`-picker index; the directory stays on disk.
  if (thread.archivedAt != null) return null
  return {
    id: thread.id,
    title: thread.title,
    createdAt: thread.createdAt,
    updatedAt: thread.updatedAt,
    digest: digestOf(thread),
    path: thread.id,
    prRefs: thread.prRefs ?? [],
  }
}

/**
 * Validate a catalog line's `prRefs`. Null (not `[]`) when the field is absent
 * or malformed, so the caller drops the line rather than indexing it as "this
 * thread has no PRs" — a line written before `prRefs` existed is stale, not
 * PR-free, and must be rebuilt from meta to become searchable by PR number.
 */
function parseCatalogPrRefs(value: unknown): GithubPrRef[] | null {
  if (!Array.isArray(value)) return null
  const refs: GithubPrRef[] = []
  for (const item of value) {
    if (
      !isRecord(item) ||
      typeof item['owner'] !== 'string' ||
      typeof item['repo'] !== 'string' ||
      typeof item['number'] !== 'number' ||
      typeof item['url'] !== 'string'
    ) {
      return null
    }
    refs.push({
      owner: item['owner'],
      repo: item['repo'],
      number: item['number'],
      url: item['url'],
    })
  }
  return refs
}

function readCatalog(projectId: string): Map<string, CatalogEntry> {
  const raw = safeRead(catalogPath(projectId))
  const map = new Map<string, CatalogEntry>()
  if (raw === null) return map
  for (const line of raw.split('\n')) {
    if (line.trim() === '') continue
    try {
      const value = parseJsonUnknown(line)
      if (
        !isRecord(value) ||
        typeof value['id'] !== 'string' ||
        typeof value['title'] !== 'string' ||
        typeof value['createdAt'] !== 'number' ||
        typeof value['updatedAt'] !== 'number' ||
        typeof value['digest'] !== 'string' ||
        typeof value['path'] !== 'string'
      ) {
        continue
      }
      const prRefs = parseCatalogPrRefs(value['prRefs'])
      if (prRefs === null) continue
      const entry: CatalogEntry = {
        id: value['id'],
        title: value['title'],
        createdAt: value['createdAt'],
        updatedAt: value['updatedAt'],
        digest: value['digest'],
        path: value['path'],
        prRefs,
      }
      map.set(entry.id, entry)
    } catch {
      // Skip malformed line; the catalog is rebuildable.
    }
  }
  return map
}

function writeCatalog(projectId: string, entries: Map<string, CatalogEntry>): void {
  const sorted = [...entries.values()].sort((a, b) => b.updatedAt - a.updatedAt)
  mkdirSync(projectDir(projectId), { recursive: true })
  atomicWriteFile(catalogPath(projectId), sorted.map((e) => JSON.stringify(e)).join('\n') + '\n')
}

function upsertCatalogEntry(projectId: string, thread: Thread): void {
  // Read through {@link ensureCatalogMap}, not `readCatalog`: a missing file
  // (external seed — thread dirs without catalog.jsonl) or one whose lines this
  // build rejects wholesale (a pre-`prRefs` catalog) must rebuild from dirs
  // first, or writing back would collapse the index to this one entry.
  const entries = ensureCatalogMap(projectId)
  const entry = catalogEntryOf(thread)
  if (entry === null) entries.delete(thread.id)
  else entries.set(thread.id, entry)
  writeCatalog(projectId, entries)
}

/** First user message body, read straight from disk (O(1) — no whole-thread fold). */
function firstUserContent(dir: string): string {
  const spine = parseSpine(safeRead(join(dir, EVENTS_FILE)) ?? '')
  const line = spine.find((l) => l.role === 'user')
  if (!line) return ''
  const path = contentFilePath(dir, line.content.ref)
  const raw = path === null ? null : safeRead(path)
  if (raw === null) return ''
  return parseOkfMessage(raw)?.body ?? ''
}

/**
 * Build a catalog entry from a thread's on-disk `meta.json` + its first user
 * message, without folding the whole thread. Used by the event-level API so an
 * append/patch refreshes the catalog in O(1) rather than O(messages).
 */
function catalogEntryFromDisk(projectId: string, threadId: string): CatalogEntry | null {
  const dir = threadDir(projectId, threadId)
  const meta = readMeta(dir)
  if (meta === null) return null
  // Soft-archived threads drop out of the `@`-picker index.
  if (meta.archivedAt != null) return null
  const digest = [meta.title, meta.workingBrief ?? '', firstUserContent(dir)]
    .filter(Boolean)
    .join(' — ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 280)
  return {
    id: meta.id,
    title: meta.title,
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
    digest,
    path: meta.id,
    prRefs: meta.prRefs ?? [],
  }
}

function refreshCatalogLine(projectId: string, threadId: string): void {
  // Rebuild-on-read for the same reason as {@link upsertCatalogEntry}.
  const entries = ensureCatalogMap(projectId)
  const entry = catalogEntryFromDisk(projectId, threadId)
  if (entry === null) {
    // Missing meta or archived — drop any stale catalog line.
    if (entries.delete(threadId)) writeCatalog(projectId, entries)
    return
  }
  entries.set(threadId, entry)
  writeCatalog(projectId, entries)
}

/**
 * Rebuild `catalog.jsonl` from on-disk thread dirs (O(threads), no full fold).
 * Used when the index is missing or was partially written by a single-thread
 * upsert/refresh before a full rebuild — see {@link ensureCatalogMap}.
 */
function rebuildCatalogFromDisk(projectId: string): Map<string, CatalogEntry> {
  const entries = new Map<string, CatalogEntry>()
  for (const threadId of listThreadIds(projectId)) {
    const entry = catalogEntryFromDisk(projectId, threadId)
    if (entry) entries.set(threadId, entry)
  }
  writeCatalog(projectId, entries)
  return entries
}

/** True when an on-disk, non-archived thread is absent from the catalog map. */
function catalogMissingIndexedThreads(
  projectId: string,
  entries: Map<string, CatalogEntry>,
): boolean {
  for (const threadId of listThreadIds(projectId)) {
    if (entries.has(threadId)) continue
    if (catalogEntryFromDisk(projectId, threadId) !== null) return true
  }
  return false
}

/**
 * Read the project catalog, rebuilding from thread dirs when the file is
 * missing **or** incomplete. A lone `upsertCatalogEntry` /
 * `refreshCatalogLine` after an external seed (e2e fixtures, import) used to
 * write a one-line `catalog.jsonl` from an empty read — after that,
 * `loadProjectCatalog` trusted the file and the `@`-picker hid every other
 * thread even though the sidebar still listed them from the dirs.
 */
function ensureCatalogMap(projectId: string): Map<string, CatalogEntry> {
  if (!existsSync(catalogPath(projectId))) return rebuildCatalogFromDisk(projectId)
  const entries = readCatalog(projectId)
  if (catalogMissingIndexedThreads(projectId, entries)) {
    return rebuildCatalogFromDisk(projectId)
  }
  return entries
}

// --- Agent-run ↔ PR reverse index (derived, rebuildable) --------------------
// Mirrors the catalog: a per-project JSONL index folded off the thread metas
// (issue #690, Q6) so the PR pane can resolve `prUrl → { threadId, agentId,
// provider }` without folding every thread. Source of truth is each thread's
// `meta.json.remoteAgentLink`; this index is always rebuildable from those.

function readAgentPrIndex(projectId: string): Map<string, RemoteAgentPrIndexEntry> {
  const raw = safeRead(agentPrIndexPath(projectId))
  const map = new Map<string, RemoteAgentPrIndexEntry>()
  if (raw === null) return map
  for (const line of raw.split('\n')) {
    if (line.trim() === '') continue
    try {
      const value = parseJsonUnknown(line)
      if (
        !isRecord(value) ||
        typeof value['prUrl'] !== 'string' ||
        typeof value['threadId'] !== 'string' ||
        typeof value['agentId'] !== 'string' ||
        !isRemoteAgentProvider(value['provider'])
      ) {
        continue
      }
      const entry: RemoteAgentPrIndexEntry = {
        prUrl: value['prUrl'],
        threadId: value['threadId'],
        agentId: value['agentId'],
        provider: value['provider'],
      }
      const key = remoteAgentPrIndexKey(entry.prUrl)
      if (key && typeof entry.threadId === 'string') map.set(`${key}\0${entry.threadId}`, entry)
    } catch {
      // Skip malformed line; the index is rebuildable.
    }
  }
  return map
}

function writeAgentPrIndex(projectId: string, entries: Map<string, RemoteAgentPrIndexEntry>): void {
  mkdirSync(projectDir(projectId), { recursive: true })
  const body = [...entries.values()].map((e) => JSON.stringify(e)).join('\n')
  atomicWriteFile(agentPrIndexPath(projectId), body ? `${body}\n` : '')
}

/** Fold a link into an in-memory index map. No-op when the link has no PR yet. */
function indexAgentLink(
  map: Map<string, RemoteAgentPrIndexEntry>,
  threadId: string,
  link: RemoteAgentLink,
): void {
  if (!link.prUrl) return
  const key = remoteAgentPrIndexKey(link.prUrl)
  if (!key) return
  map.set(`${key}\0${threadId}`, {
    prUrl: link.prUrl,
    threadId,
    agentId: link.agentId,
    provider: link.provider,
  })
}

/** Drop every reverse-index entry pointing at a thread. Returns whether it changed. */
function removeThreadFromIndex(
  map: Map<string, RemoteAgentPrIndexEntry>,
  threadId: string,
): boolean {
  let changed = false
  for (const [key, entry] of map) {
    if (entry.threadId === threadId) {
      map.delete(key)
      changed = true
    }
  }
  return changed
}

/** Rebuild the reverse index by scanning every thread's `meta.json`. */
function rebuildAgentPrIndexInner(projectId: string): Map<string, RemoteAgentPrIndexEntry> {
  const map = new Map<string, RemoteAgentPrIndexEntry>()
  for (const threadId of listThreadIds(projectId)) {
    const meta = readMeta(threadDir(projectId, threadId))
    if (meta?.remoteAgentLink) indexAgentLink(map, threadId, meta.remoteAgentLink)
  }
  writeAgentPrIndex(projectId, map)
  return map
}

/** Read the reverse index, rebuilding it from thread metas when the file is absent. */
function loadOrRebuildAgentPrIndex(projectId: string): Map<string, RemoteAgentPrIndexEntry> {
  return existsSync(agentPrIndexPath(projectId))
    ? readAgentPrIndex(projectId)
    : rebuildAgentPrIndexInner(projectId)
}

function canonicalPrUrl(ref: GithubPrRef): string {
  return `https://github.com/${ref.owner}/${ref.repo}/pull/${String(ref.number)}`
}

/**
 * Pick which PR the agent actually opened from the URLs scraped out of its reply.
 * When the launch recorded a repo, keep only PRs in that repo and take the last
 * mention (the PR it just opened tends to follow any it merely references) — and
 * if none match, attach nothing rather than mislink a referenced PR. With no
 * launch repo (git lookup failed), fall back to the last PR mentioned.
 */
function pickPrUrlForRepo(refs: GithubPrRef[], repo: string | undefined): string | undefined {
  const normalizedRepo = repo?.toLowerCase()
  const candidates = normalizedRepo ? refs.filter((r) => githubRepoKey(r) === normalizedRepo) : refs
  const chosen = candidates.length > 0 ? candidates[candidates.length - 1] : undefined
  return chosen ? canonicalPrUrl(chosen) : undefined
}

// --- Public API (mirrors the former thread-persistence surface) -------------

const queueKey = (projectId: string): string => `thread-store:${projectId}`

// SQLite is a disposable, project-scoped projection. The existing decoded-meta
// LRU remains above it for project switches; relationship queries go straight to
// SQL and do not build a second all-project relationship map.
const threadIndexes = new Map<string, SqliteThreadIndex>()
const activeIndexDirs = new Set<string>()

function trimThreadIndexes(protectedDir?: string): void {
  while (threadIndexes.size > 16) {
    const oldest = [...threadIndexes.keys()].find(
      (dir) => dir !== protectedDir && !activeIndexDirs.has(dir),
    )
    if (oldest === undefined) return // Concurrent rebuilds are pinned until they settle.
    threadIndexes.get(oldest)?.close()
    threadIndexes.delete(oldest)
  }
}

function indexPaths(dir: string): string[] {
  const path = join(dir, THREAD_INDEX_FILE)
  return [path, `${path}-wal`, `${path}-shm`, `${path}-journal`]
}

function discardThreadIndex(dir: string): void {
  threadIndexes.get(dir)?.close()
  threadIndexes.delete(dir)
  // Validate every path before removing any artifact. Never follow cache symlinks.
  const paths = indexPaths(dir)
  for (const path of paths) assertStorePath(path)
  for (const path of paths) rmSync(path, { force: true })
}

function openThreadIndex(dir: string): SqliteThreadIndex {
  for (const path of indexPaths(dir)) assertStorePath(path)
  const cached = threadIndexes.get(dir)
  if (cached && existsSync(join(dir, THREAD_INDEX_FILE))) {
    threadIndexes.delete(dir)
    threadIndexes.set(dir, cached)
    return cached
  }
  if (cached) {
    cached.close()
    threadIndexes.delete(dir)
  }
  let index: SqliteThreadIndex
  try {
    index = new SqliteThreadIndex(join(dir, THREAD_INDEX_FILE))
  } catch {
    discardThreadIndex(dir)
    index = new SqliteThreadIndex(join(dir, THREAD_INDEX_FILE))
  }
  threadIndexes.set(dir, index)
  trimThreadIndexes(dir)
  return index
}

function markIndexSourceWrite(path: string): void {
  if (basename(path) !== META_FILE && basename(path) !== EVENTS_FILE) return
  const parts = relative(resolvePath(workspaceRoot()), resolvePath(path)).split(sep)
  if (parts.length < 3) return
  const dir = dirname(dirname(path))
  if (!existsSync(join(dir, THREAD_INDEX_FILE))) return // No projection to stale yet.
  const threadId = basename(dirname(path))
  try {
    openThreadIndex(dir).markPending(threadId)
  } catch (error) {
    // If journaling fails, remove the projection BEFORE allowing the file write.
    // Failure to safely invalidate it aborts the write instead of hiding changes.
    discardThreadIndex(dir)
    console.warn('[thread-index] Invalidated failed cache before source write', error)
  }
}

async function flushThreadIndex(projectId: string): Promise<void> {
  const dir = projectDir(projectId)
  if (!existsSync(join(dir, THREAD_INDEX_FILE))) return
  activeIndexDirs.add(dir)
  try {
    const index = openThreadIndex(dir)
    if (index.ready) await index.repair((id) => readThreadMetaOnly(projectId, id, {}, true))
  } catch (error) {
    discardThreadIndex(dir)
    console.warn('[thread-index] Invalidated failed projection after source write', error)
  } finally {
    activeIndexDirs.delete(dir)
    trimThreadIndexes()
  }
}

async function withThreadIndex<T>(
  projectId: string,
  query: (index: SqliteThreadIndex) => T | Promise<T>,
  fallback: () => T | Promise<T>,
): Promise<T> {
  const dir = projectDir(projectId)
  if (!existsSync(dir)) return fallback()
  activeIndexDirs.add(dir)
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const index = openThreadIndex(dir)
        if (!index.ready) {
          threadStoreEnvironment().perf.count('store:sqlite-rebuild')
          await index.replaceAll(await readProjectThreadMetas(projectId, {}, true))
        } else {
          await index.repair((id) => readThreadMetaOnly(projectId, id, {}, true))
        }
        return await query(index)
      } catch (error) {
        try {
          discardThreadIndex(dir)
        } catch {
          // Unsafe/unwritable cache artifacts stay untouched; reads use source files.
          console.warn('[thread-index] Using authoritative files; cache unavailable', error)
          return await fallback()
        }
        if (attempt === 1) {
          console.warn('[thread-index] Using authoritative files; cache rebuild failed', error)
        }
      }
    }
    return await fallback()
  } finally {
    activeIndexDirs.delete(dir)
    trimThreadIndexes()
  }
}

type CompletePrReferenceRead<T> = { kind: 'unscanned'; ids: string[] } | { kind: 'ready'; value: T }

/**
 * Metadata-only project opening stays lazy. Relationship queries, however, must
 * account for legacy transcripts even if their sidebar rows have never appeared.
 * Release the project queue before backfill: its commits join that same queue.
 * Recheck and query together so an intervening write cannot publish an unscanned
 * thread as a complete result. Persisted empty lists make the warm check cheap.
 */
async function withCompletePrReferences<T>(
  projectId: string,
  threadId: string | undefined,
  query: (index: SqliteThreadIndex) => T,
  fallback: (index: ThreadPrRelationshipIndex) => T,
): Promise<T> {
  const attempted = new Set<string>()
  for (;;) {
    const result = await runSerialized(queueKey(projectId), () =>
      withThreadIndex<CompletePrReferenceRead<T>>(
        projectId,
        (index) => {
          const ids = index.unscannedPrRefIds(threadId)
          return ids.length ? { kind: 'unscanned', ids } : { kind: 'ready', value: query(index) }
        },
        async () => {
          const threads = await readProjectThreadMetas(projectId, { includeArchived: false })
          const ids = threads
            .filter(
              (thread) =>
                thread.prRefs === undefined && (threadId === undefined || thread.id === threadId),
            )
            .map((thread) => thread.id)
          return ids.length
            ? { kind: 'unscanned', ids }
            : { kind: 'ready', value: fallback(new ThreadPrRelationshipIndex(threads)) }
        },
      ),
    )
    if (result.kind === 'ready') return result.value
    if (result.ids.some((id) => attempted.has(id))) {
      throw new Error('Could not complete PR reference backfill; source metadata is unavailable')
    }
    for (const id of result.ids) attempted.add(id)
    await backfillThreadPrRefs(projectId, result.ids, () => {})
  }
}

export function lookupPrThreadRelationships(
  projectId: string,
  pr: GithubPrRef,
): Promise<PrThreadRelationship[]> {
  return withCompletePrReferences(
    projectId,
    undefined,
    (index) => index.forPr(pr),
    (index) => index.forPr(pr),
  )
}

export function lookupCommitThreadProductions(
  projectId: string,
  repository: string,
  sha: string,
): Promise<ReturnType<ThreadPrRelationshipIndex['forCommit']>> {
  return runSerialized(queueKey(projectId), () =>
    withThreadIndex(
      projectId,
      (index) => index.forCommit(repository, sha),
      async () =>
        new ThreadPrRelationshipIndex(await readProjectThreadMetas(projectId)).forCommit(
          repository,
          sha,
        ),
    ),
  )
}

export function lookupThreadPrRelationships(
  projectId: string,
  threadId: string,
): Promise<ReturnType<ThreadPrRelationshipIndex['forThread']>> {
  return withCompletePrReferences(
    projectId,
    threadId,
    (index) => index.forThread(threadId),
    (index) => index.forThread(threadId),
  )
}

/**
 * Active threads that mention a URL or another thread. Complete only for threads
 * whose links were recorded (on append); legacy transcripts are not scanned.
 */
export function lookupThreadBacklinks(
  projectId: string,
  kind: ThreadLink['kind'],
  target: string,
): Promise<ThreadBacklink[]> {
  return runSerialized(queueKey(projectId), () =>
    withThreadIndex(
      projectId,
      (index) => index.backlinks(kind, target),
      async () => backlinksFor(await readProjectThreadMetas(projectId), kind, target),
    ),
  )
}

/** Direct source reader for diagnostics/rebuilds; deliberately bypasses the projection. */
export function loadProjectThreadMetasFromFiles(
  projectId: string,
  options: ThreadLoadOptions = {},
): Promise<Thread[]> {
  return runSerialized(queueKey(projectId), () => readProjectThreadMetas(projectId, options))
}

/** Release native cache handles on shutdown; the next read is a persistent-index restart. */
export function closeThreadStoreIndexes(): void {
  for (const index of threadIndexes.values()) index.close()
  threadIndexes.clear()
  activeIndexDirs.clear()
  metaCacheByDir.clear()
  metaCacheVersionsByDir.clear()
}

/** Native structured results only; source evidence survives later renderer metadata writes. */
export function recordThreadPrProduction(
  projectId: string,
  threadId: string,
  input: PrProduction,
): Promise<void> {
  const production = prProductionSchema.parse(input)
  return runStoreWrite(projectId, async () => {
    const path = join(threadDir(projectId, threadId), META_FILE)
    const meta = readMeta(threadDir(projectId, threadId))
    if (!meta) throw new Error('Cannot record PR production for a missing thread')
    const entries = meta.prProductions ?? []
    const previous = entries.find((item) => item.eventId === production.eventId)
    if (previous && JSON.stringify(previous) !== JSON.stringify(production))
      throw new Error('Conflicting PR production event')
    if (previous) return
    const { refs } = mergeGithubPrRefs(meta.prRefs ?? [], [production.pr])
    await atomicWriteFileAsync(
      path,
      JSON.stringify({ ...meta, prRefs: refs, prProductions: [...entries, production] }),
    )
    refreshCatalogLine(projectId, threadId)
  })
}

export function recordThreadCommitProduction(
  projectId: string,
  threadId: string,
  input: CommitProduction,
): Promise<void> {
  const production = commitProductionSchema.parse(input)
  return runStoreWrite(projectId, async () => {
    const path = join(threadDir(projectId, threadId), META_FILE)
    const meta = readMeta(threadDir(projectId, threadId))
    if (!meta) throw new Error('Cannot record commit production for a missing thread')
    const entries = meta.commitProductions ?? []
    const previous = entries.find((item) => item.eventId === production.eventId)
    if (previous && JSON.stringify(previous) !== JSON.stringify(production))
      throw new Error('Conflicting commit production event')
    if (previous) return
    await atomicWriteFileAsync(
      path,
      JSON.stringify({ ...meta, commitProductions: [...entries, production] }),
    )
  })
}

// --- Decoded per-project meta cache above the persistent projection --------
//
// SQLite removes per-thread file reads on a restart. These decoded snapshots
// additionally avoid JSON parsing on project switches; the
// per-project write queue is the invalidation hook: every entry point that
// writes `meta.json` or the spine goes through {@link runStoreWrite}, which
// drops the project's snapshots when the queued op settles. The version check
// additionally prevents any future unqueued writer from publishing an in-flight
// stale read. The index assumes one store-writing process. Out-of-band edits
// require removing the SQLite cache (including sidecars) with the app stopped.

interface CachedMetas {
  /** {@link metaCacheVersionsByDir} value the snapshot was read at. */
  version: number
  threads: Thread[]
}

/** How many projects keep warm snapshots before the least recent is dropped. */
const META_CACHE_DIR_LIMIT = 16
const metaCacheVersionsByDir = new Map<string, number>()
/** Keyed by project store dir (not id) so a changed `COPSE_WORKSPACE_DIR` misses. */
const metaCacheByDir = new Map<string, Map<boolean, CachedMetas>>()

/**
 * A serial per settled store write, by project store dir. Unlike
 * {@link metaCacheVersionsByDir} it is never reset or reused, so a value seen
 * once names one moment of that store for the life of the process.
 */
let storeWriteSerial = 0
const storeWriteSerialByDir = new Map<string, number>()

/** Drop a project's snapshots; the bump also strips in-flight reads of their right to cache. */
function invalidateProjectMetaCache(projectId: string): void {
  const dir = projectDir(projectId)
  metaCacheVersionsByDir.set(dir, (metaCacheVersionsByDir.get(dir) ?? 0) + 1)
  metaCacheByDir.delete(dir)
  storeWriteSerial += 1
  storeWriteSerialByDir.set(dir, storeWriteSerial)
}

async function fileSignature(path: string): Promise<string> {
  try {
    const stats = await fsPromises.stat(path)
    return `${String(stats.size)}@${String(stats.mtimeMs)}`
  } catch {
    return 'absent'
  }
}

/**
 * An opaque token for a reader that keeps a thread's folded transcript between
 * reads: while the token is unchanged, {@link loadThreadMessages} would return
 * the same transcript, so the reader may reuse the one it has.
 *
 * Take the token BEFORE the read it will label. A write that lands in between
 * then leaves newer content under an older token, which costs one extra read;
 * the other order would label older content as current.
 *
 * Two signals, because neither covers every writer alone. The project's write
 * serial changes when any queued store write settles, which covers a nested
 * subagent transcript growing without its parent spine changing. The size and
 * mtime of the thread's own `meta.json` and spine cover the writers that
 * bypass that queue's invalidation: history-edit recovery rewrites both files.
 * The same single-writer-process assumption as the meta cache applies.
 */
export async function threadReadRevision(projectId: string, threadId: string): Promise<string> {
  const dir = threadDir(projectId, threadId)
  // Read the serial first, for the same reason the token precedes the read.
  const serial = storeWriteSerialByDir.get(projectDir(projectId)) ?? 0
  const [meta, spine] = await Promise.all([
    fileSignature(join(dir, META_FILE)),
    fileSignature(join(dir, EVENTS_FILE)),
  ])
  return [dir, String(serial), meta, spine].join('\n')
}

/**
 * Run a store write on the project's queue, dropping the meta cache once the
 * op settles. Failed ops invalidate too: one that threw may still have
 * half-written the store, and the cache must never claim to describe it.
 */
function runStoreWrite<T>(projectId: string, op: () => T | Promise<T>): Promise<T> {
  return runSerialized(queueKey(projectId), async () => {
    try {
      return await op()
    } finally {
      invalidateProjectMetaCache(projectId)
      try {
        await flushThreadIndex(projectId)
      } finally {
        threadStoreEnvironment().onProjectWrite?.(projectId)
      }
    }
  })
}

/** Refresh LRU order and return the project's cached snapshots, if any. */
function cachedMetasFor(dir: string): Map<boolean, CachedMetas> | undefined {
  const cached = metaCacheByDir.get(dir)
  if (!cached) return undefined
  metaCacheByDir.delete(dir)
  metaCacheByDir.set(dir, cached)
  return cached
}

async function readProjectThreadMetasCached(
  projectId: string,
  options: ThreadLoadOptions,
): Promise<Thread[]> {
  const includeArchived = options.includeArchived !== false
  const dir = projectDir(projectId)
  const version = metaCacheVersionsByDir.get(dir) ?? 0
  const hit = cachedMetasFor(dir)?.get(includeArchived)
  if (hit && hit.version === version) {
    threadStoreEnvironment().perf.count('store:meta-cache-hit')
    return hit.threads
  }
  threadStoreEnvironment().perf.count('store:meta-cache-miss')
  const threads = await withThreadIndex(
    projectId,
    (index) => index.metas(includeArchived),
    () => readProjectThreadMetas(projectId, options),
  )
  // Cache only if nothing wrote the project while the read was in flight;
  // otherwise let the next read retry.
  if ((metaCacheVersionsByDir.get(dir) ?? 0) === version) {
    let entries = metaCacheByDir.get(dir)
    if (!entries) {
      if (metaCacheByDir.size >= META_CACHE_DIR_LIMIT) {
        const oldest: string | undefined = metaCacheByDir.keys().next().value
        if (oldest !== undefined) metaCacheByDir.delete(oldest)
      }
      entries = new Map()
      metaCacheByDir.set(dir, entries)
    }
    entries.set(includeArchived, { version, threads })
  }
  return threads
}

/** Logical bytes retained in this thread's store; never follow links outside it. */
export async function measureThreadStorage(
  projectId: string,
  threadId: string,
): Promise<{ bytes: number; truncated: boolean }> {
  const root = threadDir(projectId, threadId)
  const pending = [root]
  let bytes = 0
  let visited = 0
  while (pending.length > 0) {
    const path = pending.pop()
    if (path === undefined) break
    if (++visited > 100_000) return { bytes, truncated: true }
    try {
      const stat = await fsPromises.lstat(path)
      if (stat.isSymbolicLink()) continue
      if (stat.isFile()) bytes += stat.size
      else if (stat.isDirectory()) {
        for (const name of await fsPromises.readdir(path)) pending.push(join(path, name))
      }
    } catch (error) {
      if (!(isRecord(error) && error['code'] === 'ENOENT')) throw error
    }
  }
  return { bytes, truncated: false }
}

/** A thread's on-disk metadata (`meta.json`), or null if missing/malformed. */
export function getThreadMeta(projectId: string, threadId: string): Promise<ThreadMeta | null> {
  return runSerialized(queueKey(projectId), () => readMeta(threadDir(projectId, threadId)))
}

/**
 * Read a legacy missing prompt timestamp from responded-to spine metadata.
 * Callers choose the ambiguous history that needs this read; ordinary metadata
 * loads never scan transcripts. The project queue preserves newer draft/status
 * writes, and no message body or tool blob is loaded to establish submission.
 */
export function getThreadMetaWithRespondedPrompt(
  projectId: string,
  threadId: string,
): Promise<{ meta: ThreadMeta; lastPromptAt?: number } | null> {
  return runSerialized(queueKey(projectId), () => {
    const dir = threadDir(projectId, threadId)
    const current = readMeta(dir)
    if (
      !current ||
      current.lastPromptAt !== undefined ||
      current.status === 'running' ||
      current.interruptedTurnAt !== undefined
    )
      return current ? { meta: current } : null
    const raw = safeRead(join(dir, EVENTS_FILE))
    if (raw === null) return { meta: current }
    const entries = parseSpineEntries(raw)
    // An unreadable, malformed or future record cannot authorize admission.
    if (entries.some((entry) => entry.line === null)) return { meta: current }
    let responded = false
    for (let index = entries.length - 1; index >= 0; index--) {
      const line = entries[index]?.line
      if (line?.type !== 'message') continue
      if (line.role === 'assistant') {
        responded = true
        continue
      }
      // A human message can be committed before main admits its run. Only
      // an actual model response proves this was more than an unsent draft.
      if (!responded || !isHumanUserPrompt(line)) continue
      // Matches folding's fallback for messages written before timestamps.
      return { meta: current, lastPromptAt: line.createdAt ?? 0 }
    }
    return { meta: current }
  })
}

/** A fully folded thread, serialized with writes for an authoritative blank-thread check. */
export function getProjectThread(projectId: string, threadId: string): Promise<Thread | null> {
  return runSerialized(queueKey(projectId), () => readThread(projectId, threadId))
}

/**
 * Record the launch link on a thread, replacing any prior one — a fresh launch
 * supersedes the previous run, so its stale reverse-index entries are dropped
 * (the new link has no `prUrl` yet; {@link attachThreadPrUrl} fills it in). Runs
 * on the same per-project queue as every other meta write so a concurrent
 * renderer reconcile can't clobber it.
 */
function recordThreadAgentLinkInner(
  projectId: string,
  threadId: string,
  link: RemoteAgentLink,
  rememberCursorLaunch: boolean,
): Promise<void> {
  return runStoreWrite(projectId, () => {
    const dir = threadDir(projectId, threadId)
    const current = readMeta(dir)
    // Only patch an existing thread; the renderer writes the initial meta.json.
    if (current === null) return
    // Only an actual main-process launch may extend this history. The latest
    // link remains independently usable for imported and older threads.
    const cursorCandidates = [
      ...(current.cursorAgentIds ?? []),
      ...(current.remoteAgentLink?.provider === 'cursor' ? [current.remoteAgentLink.agentId] : []),
      ...(link.provider === 'cursor' ? [link.agentId] : []),
    ].filter((id) => id.length > 0 && id.length <= MAX_CURSOR_AGENT_ID_LENGTH)
    // Keep the most recent occurrence when the same agent is relaunched.
    const cursorAgentIds = rememberCursorLaunch
      ? cursorCandidates
          .filter((id, index) => cursorCandidates.lastIndexOf(id) === index)
          .slice(-MAX_CURSOR_AGENT_IDS)
      : null
    const nextMeta: ThreadMeta = {
      ...current,
      remoteAgentLink: { ...link },
      ...(cursorAgentIds && cursorAgentIds.length > 0 ? { cursorAgentIds } : {}),
      id: threadId,
    }
    atomicWriteFile(join(dir, META_FILE), `${JSON.stringify(nextMeta)}\n`)
    const index = loadOrRebuildAgentPrIndex(projectId)
    let changed = removeThreadFromIndex(index, threadId)
    if (link.prUrl) {
      indexAgentLink(index, threadId, link)
      changed = true
    }
    if (changed) writeAgentPrIndex(projectId, index)
  })
}

/** Replace the current cloud link without changing launch provenance. */
export function recordThreadAgentLink(
  projectId: string,
  threadId: string,
  link: RemoteAgentLink,
): Promise<void> {
  return recordThreadAgentLinkInner(projectId, threadId, link, false)
}

/** Main-owned launch: retain a bounded list of this chat's Cursor agent IDs. */
export function recordThreadAgentLaunchLink(
  projectId: string,
  threadId: string,
  link: RemoteAgentLink,
): Promise<void> {
  return recordThreadAgentLinkInner(projectId, threadId, link, true)
}

/**
 * Persist a terminal snapshot for an imported cloud-agent run.
 *
 * The stored link is re-read while holding the project's write queue. A
 * snapshot fetched for a thread that has since started another run therefore
 * cannot be appended to the wrong conversation. `message.id` is supplied by
 * the caller as a stable provider-run key, which also makes a retry reuse the
 * same completed answer rather than duplicating it.
 */
export function appendImportedRemoteAgentRunResult(
  projectId: string,
  threadId: string,
  input: {
    provider: RemoteAgentLink['provider']
    agentId: string
    runId: string
    message: Message
    canPersist?: () => boolean
  },
): Promise<Message | null> {
  return runStoreWrite(projectId, async () => {
    if (input.canPersist && !input.canPersist()) return null
    const current = await readThread(projectId, threadId)
    // The running-agent registry is in memory rather than on this queue. It
    // can change while readThread awaits the transcript, so test it again at
    // the last point before preparing an append.
    if (input.canPersist && !input.canPersist()) return null
    const currentLink = current?.remoteAgentLink
    if (
      !current ||
      current.status !== 'idle' ||
      current.queuePaused === true ||
      (current.pendingMessages?.length ?? 0) > 0 ||
      !currentLink ||
      !isImportedCursorAgentThread(current, input.message.id) ||
      currentLink.provider !== input.provider ||
      currentLink.agentId !== input.agentId ||
      currentLink.runId !== input.runId
    ) {
      return null
    }

    const existing = current.messages.find((message) => message.id === input.message.id)
    if (existing) {
      // A crash can land the spine before its PR metadata, migrated provenance,
      // or catalog row. Reapply every derived write on retry instead of treating
      // the deterministic message id as a complete no-op.
      await mergePrRefsIntoMeta(projectId, threadId, existing)
      const dir = threadDir(projectId, threadId)
      const latestMeta = readMeta(dir)
      const latestLink = latestMeta?.remoteAgentLink
      if (
        !latestMeta ||
        !latestLink ||
        !isImportedCursorAgentThread(
          { ...current, remoteAgentLink: latestLink },
          input.message.id,
        ) ||
        latestLink.provider !== input.provider ||
        latestLink.agentId !== input.agentId ||
        latestLink.runId !== input.runId
      ) {
        return null
      }
      const updatedAt = Math.max(current.updatedAt, existing.createdAt)
      const nextMeta: ThreadMeta = {
        ...latestMeta,
        remoteAgentLink: { ...latestLink, imported: true },
        updatedAt: Math.max(latestMeta.updatedAt, updatedAt),
        id: threadId,
      }
      atomicWriteFile(join(dir, META_FILE), `${JSON.stringify(nextMeta)}\n`)
      upsertCatalogEntry(projectId, { ...current, ...nextMeta, messages: current.messages })
      return existing
    }

    const committed = await appendMessageUnqueued(
      projectId,
      threadId,
      input.message,
      input.canPersist,
    )
    if (!committed) return null

    // `appendMessageUnqueued` may have refreshed cached PR refs. Re-read the
    // metadata before recording completion so that write is preserved.
    const dir = threadDir(projectId, threadId)
    const latestMeta = readMeta(dir)
    const latestLink = latestMeta?.remoteAgentLink
    if (
      !latestMeta ||
      !latestLink ||
      !isImportedCursorAgentThread(
        {
          ...current,
          remoteAgentLink: latestLink,
        },
        input.message.id,
      ) ||
      latestLink.provider !== input.provider ||
      latestLink.agentId !== input.agentId ||
      latestLink.runId !== input.runId
    ) {
      return null
    }
    const nextMeta: ThreadMeta = {
      ...latestMeta,
      remoteAgentLink: { ...latestLink, imported: true },
      updatedAt: Math.max(latestMeta.updatedAt, input.message.createdAt),
      id: threadId,
    }
    atomicWriteFile(join(dir, META_FILE), `${JSON.stringify(nextMeta)}\n`)
    upsertCatalogEntry(projectId, {
      ...current,
      ...nextMeta,
      messages: [...current.messages, input.message],
    })
    return input.message
  })
}

/**
 * Attach the PR the agent opened, chosen from the URLs scraped out of its reply.
 * Write-once: it no-ops unless a launch was recorded and no PR is linked yet, so
 * a follow-up turn that mentions another PR can't repoint the link. See
 * {@link pickPrUrlForRepo} for how the PR is selected.
 */
export function attachThreadPrUrl(
  projectId: string,
  threadId: string,
  refs: GithubPrRef[],
): Promise<void> {
  return runStoreWrite(projectId, () => {
    if (refs.length === 0) return
    const dir = threadDir(projectId, threadId)
    const current = readMeta(dir)
    const link = current?.remoteAgentLink
    if (!current || !link || link.prUrl) return
    const prUrl = pickPrUrlForRepo(refs, link.repo)
    if (!prUrl) return
    const merged: RemoteAgentLink = { ...link, prUrl }
    const nextMeta: ThreadMeta = { ...current, remoteAgentLink: merged, id: threadId }
    atomicWriteFile(join(dir, META_FILE), `${JSON.stringify(nextMeta)}\n`)
    const index = loadOrRebuildAgentPrIndex(projectId)
    indexAgentLink(index, threadId, merged)
    writeAgentPrIndex(projectId, index)
  })
}

/** Resolve `prUrl → { threadId, agentId, provider }`, rebuilding the index if absent. */
export function lookupThreadByPrUrl(
  projectId: string,
  prUrl: string,
): Promise<RemoteAgentPrIndexEntry | null> {
  return runSerialized(queueKey(projectId), () => {
    const key = remoteAgentPrIndexKey(prUrl)
    if (!key) return null
    const matches = [...loadOrRebuildAgentPrIndex(projectId).values()].filter(
      (entry) => remoteAgentPrIndexKey(entry.prUrl) === key,
    )
    return matches.length === 1 ? (matches[0] ?? null) : null
  })
}

/** Rebuild the reverse index from thread metas (recovery / migration). */
export function rebuildAgentPrIndex(projectId: string): Promise<RemoteAgentPrIndexEntry[]> {
  return runSerialized(queueKey(projectId), () => [...rebuildAgentPrIndexInner(projectId).values()])
}

/** Every `prUrl → thread` link for a project, rebuilding the index if absent. */
export function listAgentPrLinks(projectId: string): Promise<RemoteAgentPrIndexEntry[]> {
  return runSerialized(queueKey(projectId), () => [
    ...loadOrRebuildAgentPrIndex(projectId).values(),
  ])
}

/** Every thread in a project, transcripts included. */
export function loadProjectThreads(
  projectId: string,
  options: ThreadLoadOptions = {},
): Promise<Thread[]> {
  return runSerialized(queueKey(projectId), () => readProjectThreads(projectId, options))
}

/**
 * Every thread in a project as metadata only — `messages: []` plus
 * `messagesLoaded`. The renderer's project open uses this and fetches each
 * transcript with {@link loadThreadMessages} when its thread is opened.
 */
export function loadProjectThreadMetas(
  projectId: string,
  options: ThreadLoadOptions = {},
): Promise<Thread[]> {
  return runSerialized(queueKey(projectId), () => readProjectThreadMetasCached(projectId, options))
}

export function saveProjectThread(projectId: string, thread: Thread): Promise<void> {
  return runStoreWrite(projectId, () => {
    const durable = writeThread(projectId, thread)
    upsertCatalogEntry(projectId, durable)
  })
}

export function saveProjectThreads(projectId: string, threads: Thread[]): Promise<void> {
  return runStoreWrite(projectId, () => {
    const keepIds = new Set<string>()
    const entries = new Map<string, CatalogEntry>()
    for (const thread of threads) {
      keepIds.add(thread.id)
      const durable = writeThread(projectId, thread)
      const entry = catalogEntryOf(durable)
      if (entry) entries.set(thread.id, entry)
    }
    for (const threadId of listThreadIds(projectId)) {
      if (!keepIds.has(threadId)) {
        const dir = threadDir(projectId, threadId)
        markIndexSourceWrite(join(dir, META_FILE))
        rmSync(dir, { recursive: true, force: true })
        invalidateKnownMessageIds(dir)
      }
    }
    writeCatalog(projectId, entries)
  })
}

// --- Event-level API (Phase 2) ----------------------------------------------
// The renderer maps store events onto these instead of rewriting whole threads:
// `createThread` on a new thread, `appendMessage` on each finalized message, and
// debounced `updateMeta` for draft/usage/status/todos/title changes. All run
// through the same per-project queue as the whole-thread paths to keep ordering.

/**
 * Create a thread once. A rejected create may already have committed its spine
 * and metadata before its rebuildable catalog failed; retrying must not replace
 * messages or runtime metadata main appended since that partial success.
 */
export function createThreadWithResult(
  projectId: string,
  thread: Thread,
  options: UserMessageWriteOptions = {},
): Promise<boolean> {
  return runStoreWrite(projectId, () => {
    const dir = threadDir(projectId, thread.id)
    if (readMeta(dir) !== null) {
      refreshCatalogLine(projectId, thread.id)
      return false
    }
    if (options.source === 'renderer' && existsSync(dir)) {
      throw new Error('Renderer cannot create a thread over existing store data')
    }
    if (existsSync(join(dir, META_FILE)))
      throw new Error('Cannot create a thread over unreadable existing metadata')
    if (
      options.source === 'renderer' &&
      (thread.messages.length > 1 ||
        (thread.messages.length === 1 && thread.messages[0]?.role !== 'user'))
    ) {
      throw new Error('Renderer thread creation may contain only one unaccepted user message')
    }
    const existingRaw = readSpineForDeletionGuard(dir)
    const firstPrompt = freshRendererFirstPrompt(thread, options, existingRaw)
    const durable = writeThread(projectId, thread, options)
    upsertCatalogEntry(projectId, durable)
    if (firstPrompt) options.onUnacceptedCreated?.(firstPrompt.id)
    return true
  })
}

export async function createThread(
  projectId: string,
  thread: Thread,
  options: UserMessageWriteOptions = {},
): Promise<void> {
  await createThreadWithResult(projectId, thread, options)
}

/**
 * Persist one finalized message: its OKF/blob files, then its spine line. A
 * brand-new message id (the common case) is a true append — no read, parse,
 * or re-serialization of the rest of the spine, using the {@link
 * knownMessageIdsFor} cache to tell new ids from re-finalized ones without
 * paying an O(n) parse per call (#1222). A re-finalized/edited message id
 * (rare) still replaces its existing line in place, working on verbatim spine
 * entries so non-message lines (hook_run and unknown future types) keep their
 * exact bytes and positions. Writing files before the spine keeps a crash
 * from leaving the spine pointing at a missing file. `meta.json` is left to
 * `updateMeta` — the renderer bumps `updatedAt` through it around the same
 * time.
 */
async function appendMessageUnqueued(
  projectId: string,
  threadId: string,
  message: Message,
  canCommit?: () => boolean,
  source?: 'renderer',
): Promise<boolean> {
  const dir = threadDir(projectId, threadId)
  const knownIds = await knownMessageIdsFor(dir)
  if (canCommit && !canCommit()) return false
  if (knownIds.deleted.has(message.id))
    throw new Error('Cannot append a deleted queued message; send a new message instead')
  // Read the authoritative replacement snapshot before touching referenced files.
  // A denied/transient read must not erase lifecycle lines or change the old body.
  const existingEntries = knownIds.ids.has(message.id)
    ? parseSpineEntries((await readOrNull(join(dir, EVENTS_FILE), true)) ?? '')
    : undefined
  if (canCommit && !canCommit()) return false
  const existingMessage = existingEntries?.find(
    (entry) => entry.line?.type === 'message' && entry.line.id === message.id,
  )?.line
  assertUserMessageReplacement(
    message,
    knownIds,
    existingMessage?.type === 'message' ? existingMessage.role : undefined,
    source,
  )
  await fsPromises.mkdir(dir, { recursive: true })
  const exploded = explodeMessage(withStoredImagesRead(message), sha256Hex)
  const { line, files } =
    existingEntries === undefined ? exploded : withImmutableMessageFiles(exploded)
  const targets = files.map((file) => ({
    path: contentFilePathForWrite(dir, file.ref),
    contents: file.contents,
  }))
  // Keep each referenced-file write inside this queued operation. Sequential
  // awaits are deliberate: Promise.all rejects before its surviving siblings
  // settle, which could release the project queue while a failed batch still
  // has writes in flight.
  for (const target of targets) {
    await writeFileEnsuringDirAsync(target.path, target.contents)
  }
  const raw = serializeSpineLine(line)
  const previousState = knownIds.userStates.get(message.id)
  const userState =
    message.role !== 'user'
      ? undefined
      : source === 'renderer' &&
          (previousState === 'unaccepted' ||
            (!knownIds.ids.has(message.id) && previousState === undefined))
        ? 'unaccepted'
        : 'accepted'
  const lifecycle =
    userState !== undefined && userState !== previousState
      ? userMessageLifecycleLine(message.id, userState)
      : undefined
  // File bodies are unreachable until a spine line refers to them. Recheck
  // ownership after the referenced-file writes, just before the visible commit,
  // so a local dispatch accepted in that interval keeps sole ownership.
  if (canCommit && !canCommit()) return false
  // Let a dispatch accepted in a microtask queued by the final check take
  // ownership before starting the append. The recheck below is immediately
  // followed by the durable write, which is this operation's linearization
  // point for imported results.
  if (canCommit) {
    await Promise.resolve()
    if (!canCommit()) return false
  }
  if (existingEntries === undefined) {
    assertStorePath(join(dir, EVENTS_FILE))
    markIndexSourceWrite(join(dir, EVENTS_FILE))
    const sizeBefore = knownMessageIdsByDir.get(dir)?.stamp?.size ?? 0
    const appended = `${raw}\n${lifecycle ? `${serializeSpineLine(lifecycle)}\n` : ''}`
    await fsPromises.appendFile(join(dir, EVENTS_FILE), appended, {
      flag: constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW,
    })
    // Do not teach the cache about an id until the append is durable enough
    // for Node to resolve it. A rejected append must take this path again.
    knownIds.ids.add(message.id)
    await noteOwnSpineWrite(dir, sizeBefore + Buffer.byteLength(appended))
  } else {
    const entries = existingEntries
    // Preserve a dispatch that became active while the replacement snapshot
    // or its referenced files were being written.
    if (canCommit && !canCommit()) return false
    if (canCommit) {
      await Promise.resolve()
      if (!canCommit()) return false
    }
    const existingIndex = entries.findIndex(
      (entry) => entry.line?.type === 'message' && entry.line.id === message.id,
    )
    const previous = existingIndex >= 0 ? entries[existingIndex]?.line : undefined
    if (existingIndex >= 0) entries[existingIndex] = { raw, line }
    else entries.push({ raw, line })
    if (lifecycle) entries.push({ raw: serializeSpineLine(lifecycle), line: lifecycle })
    const spine = serializeSpineEntries(entries)
    const ino = await atomicWriteFileAsync(join(dir, EVENTS_FILE), spine)
    // The spine just written was read again above, so it can hold a message
    // another process appended after the cache was seeded. Its ids are now
    // the true set.
    const cached = knownMessageIdsByDir.get(dir)
    if (cached) {
      cached.ids = new Set(
        entries.flatMap((entry) => (entry.line?.type === 'message' ? [entry.line.id] : [])),
      )
    }
    await noteOwnSpineWrite(dir, Buffer.byteLength(spine), { ino })
    if (previous?.type === 'message') await removeSupersededProse(dir, previous, entries)
  }
  if (userState !== undefined) knownIds.userStates.set(message.id, userState)
  // The sidebar's PR chip is derived from links in message text, which a
  // metadata-only load never reads. Derive it only after the spine commit, so
  // a rejected imported result cannot leave stale cloud PR refs in metadata.
  await mergePrRefsIntoMeta(projectId, threadId, message)
  return true
}

/**
 * After a replacement line has committed, remove the prose and reasoning files
 * and the nested subagent directories the replaced line referenced and the
 * committed spine no longer does, `messages/<id>.md` and `subagents/<id>/`
 * included. Without this every re-finalisation of a growing message left one
 * more full copy behind until a whole-thread save pruned it.
 *
 * Only files directly in `messages/` are removed. Their OKF header carries the
 * message id, so no other message shares them; the check against every
 * committed line still keeps one a duplicate line refers to. A subagent
 * directory is removed whole, and only when it sits directly in `subagents/`;
 * its name covers the subagent id, so the same check keeps one another line
 * shares. Blob revisions (rich blocks, images, attachment snapshots) can be
 * shared between messages and wait for the whole-thread prune.
 *
 * A failed removal only leaves an orphan for that prune, so it is logged and
 * never fails the write. A reader holding the replaced line cannot be broken:
 * transcript loads on this project's store queue run wholly before or after
 * this operation; {@link readThread}, the one transcript fold that also runs
 * outside it (the PR-ref backfill), folds again when its spine changed under
 * it; and the prompt-search worker and the project-context search already
 * discard a thread whose spine changed during their read and read it again on
 * their next pass.
 */
async function removeSupersededProse(
  dir: string,
  replaced: SpineMessageLine,
  committed: SpineEntry[],
): Promise<void> {
  const live = new Set<string>()
  const liveSubagents = new Set<string>()
  for (const entry of committed) {
    if (entry.line?.type !== 'message') continue
    const refs = refsOfLine(entry.line)
    for (const ref of refs.files) live.add(ref)
    for (const ref of refs.subagentDirs) liveSubagents.add(ref)
  }
  for (const ref of refsOfLine(replaced).subagentDirs) {
    if (liveSubagents.has(ref)) continue
    const path = contentFilePath(dir, ref)
    const parts = path === null ? [] : relative(resolvePath(dir), path).split(sep)
    if (path === null || parts.length !== 2 || parts[0] !== 'subagents') continue
    try {
      assertStorePath(path)
      await fsPromises.rm(path, { recursive: true, force: true })
    } catch (error) {
      console.warn(
        `[thread-store] Could not remove superseded ${ref}; the next whole-thread save prunes it:`,
        error,
      )
    }
  }
  for (const ref of [replaced.content.ref, replaced.reasoning?.ref]) {
    if (ref === undefined || live.has(ref)) continue
    const path = contentFilePath(dir, ref)
    const parts = path === null ? [] : relative(resolvePath(dir), path).split(sep)
    if (path === null || parts.length !== 2 || parts[0] !== 'messages') continue
    try {
      assertStorePath(path)
      await fsPromises.unlink(path)
    } catch (error) {
      if (isRecord(error) && error['code'] === 'ENOENT') continue
      console.warn(
        `[thread-store] Could not remove superseded ${ref}; the next whole-thread save prunes it:`,
        error,
      )
    }
  }
}

export function appendMessage(
  projectId: string,
  threadId: string,
  message: Message,
  options: UserMessageWriteOptions = {},
): Promise<MessageAppendResult> {
  return runStoreWrite(projectId, async () => {
    const dir = threadDir(projectId, threadId)
    if (options.source === 'renderer' && readMeta(dir) === null) {
      throw new Error('Thread is not persisted yet; retry sending the message')
    }
    const known = await knownMessageIdsFor(dir)
    const created = !known.ids.has(message.id) && !known.userStates.has(message.id)
    await appendMessageUnqueued(projectId, threadId, message, undefined, options.source)
    const unacceptedUser =
      message.role === 'user' && known.userStates.get(message.id) === 'unaccepted'
    if (created && unacceptedUser) options.onUnacceptedCreated?.(message.id)
    return { created, unacceptedUser }
  })
}

/** Reserve the canonical ID only after protected review and dispatcher ownership. */
export function acceptReviewedUserMessage(
  projectId: string,
  threadId: string,
  optimistic?: { messageId: string; claim: () => boolean },
): Promise<string> {
  return runStoreWrite(projectId, async () => {
    const dir = threadDir(projectId, threadId)
    if (readMeta(dir) === null) throw new Error('Cannot accept a prompt for a missing thread')
    const entries = parseSpineEntries((await readOrNull(join(dir, EVENTS_FILE), true)) ?? '')
    const known = messageIdsFromSpine(serializeSpineEntries(entries))
    const canReuse =
      optimistic !== undefined &&
      !known.deleted.has(optimistic.messageId) &&
      known.userStates.get(optimistic.messageId) === 'unaccepted' &&
      entries.some(
        (entry) =>
          entry.line?.type === 'message' &&
          entry.line.id === optimistic.messageId &&
          entry.line.role === 'user',
      ) &&
      optimistic.claim()
    let messageId = canReuse ? optimistic.messageId : randomUUID()
    while (!canReuse && (known.ids.has(messageId) || known.userStates.has(messageId)))
      messageId = randomUUID()
    const line = userMessageLifecycleLine(messageId, 'accepted')
    entries.push({ raw: serializeSpineLine(line), line })
    await atomicWriteFileAsync(join(dir, EVENTS_FILE), serializeSpineEntries(entries))
    invalidateKnownMessageIds(dir)
    return messageId
  })
}

export interface QueuedUserMessageSnapshot {
  message: Omit<Message, 'hookCards'>
  queued: QueuedUserMessage
}

/** Hook cards are derived audit records, not part of the saved human prompt revision. */
function queuedPromptSource(message: Message): Omit<Message, 'hookCards'> {
  const { hookCards: _derivedAudit, ...source } = message
  return source
}

/** Freeze the saved, still-unaccepted identity; queue metadata alone grants no authority. */
export function freezeQueuedUserMessage(
  projectId: string,
  threadId: string,
  messageId: string,
): Promise<QueuedUserMessageSnapshot> {
  return runSerialized(queueKey(projectId), async () => {
    const dir = threadDir(projectId, threadId)
    const known = await knownMessageIdsFor(dir)
    const thread = await readThread(projectId, threadId, {}, true)
    const message = thread?.messages.find((entry) => entry.id === messageId)
    const queued = thread?.pendingMessages?.find((entry) => entry.messageId === messageId)
    if (
      known.deleted.has(messageId) ||
      known.userStates.get(messageId) !== 'unaccepted' ||
      message?.role !== 'user' ||
      !queued
    )
      throw new Error('Only a saved, unaccepted queued user message can be steered')
    return { message: queuedPromptSource(message), queued }
  })
}

/**
 * Strict acceptance for an existing queued identity: never allocate a replacement ID.
 * Retirement, revision validation, canonical body and acceptance share the project queue.
 */
export function acceptReviewedQueuedUserMessage(
  projectId: string,
  threadId: string,
  snapshot: QueuedUserMessageSnapshot,
  text: string,
  canAccept: () => boolean,
  claim: () => boolean,
): Promise<boolean> {
  return runStoreWrite(projectId, async () => {
    const dir = threadDir(projectId, threadId)
    const events = join(dir, EVENTS_FILE)
    const entries = parseSpineEntries((await readOrNull(events, true)) ?? '')
    const known = messageIdsFromSpine(serializeSpineEntries(entries))
    const current = await readThread(projectId, threadId, {}, true)
    const messageId = snapshot.message.id
    const message = current?.messages.find((entry) => entry.id === messageId)
    const queued = current?.pendingMessages?.find((entry) => entry.messageId === messageId)
    if (
      !message ||
      known.deleted.has(messageId) ||
      known.userStates.get(messageId) !== 'unaccepted' ||
      !isDeepStrictEqual(queuedPromptSource(message), snapshot.message) ||
      !isDeepStrictEqual(queued, snapshot.queued) ||
      !canAccept()
    )
      return false
    const index = entries.findIndex(
      (entry) =>
        entry.line?.type === 'message' && entry.line.id === messageId && entry.line.role === 'user',
    )
    if (index < 0) return false
    // Native steering reviews plain text only. Its admission path rejects
    // images and attachment-bearing notes, so no optimistic media descriptor
    // is part of the reviewed provider payload at this durable boundary.
    // Drop any stale descriptor defensively instead of letting a changed review
    // inherit display claims that Main did not authenticate.
    const {
      attachments: _optimisticAttachments,
      images: _optimisticImages,
      ...reviewedSource
    } = message
    const reviewed: Message = {
      ...reviewedSource,
      content: text,
      // Only Main reaches this atomic acceptance after protected review and
      // the live claim both succeed. Crash recovery and later replay must not
      // reinterpret authored U+FFFC bytes as optimistic attachment sentinels.
      promptRepresentation: 'canonical-provider',
    }
    const exploded = explodeMessage(reviewed, sha256Hex)
    const { line, files } = withImmutableMessageFiles(exploded)
    const body = files.find((file) => file.ref === line.content.ref)
    if (!body) throw new Error('Cannot prepare the reviewed steering body')
    const previousRefs = new Set(exploded.files.map((file) => file.ref))
    // Never overwrite a strictly validated file referenced by the old spine.
    // A cancelled write or failed spine rename leaves only unreachable new
    // revisions; readers keep the complete original message until the atomic
    // spine commit. Tool-call blobs retain their old refs and need no rewrite.
    for (const file of files) {
      if (!previousRefs.has(file.ref))
        await writeFileEnsuringDirAsync(contentFilePathForWrite(dir, file.ref), file.contents)
    }
    // Keep the sender-bound one-use proof available while immutable body files
    // are prepared. Stop can still win until this synchronous final cutover;
    // once the claim succeeds, acceptance owns the atomic spine commit.
    if (!canAccept() || !claim()) return false
    entries[index] = { raw: serializeSpineLine(line), line }
    const accepted = userMessageLifecycleLine(messageId, 'accepted')
    entries.push({ raw: serializeSpineLine(accepted), line: accepted })
    await atomicWriteFileAsync(events, serializeSpineEntries(entries))
    invalidateKnownMessageIds(dir)
    await mergePrRefsIntoMeta(projectId, threadId, reviewed)
    return true
  })
}

/**
 * Accept a separately reviewed prompt only while its related Main-owned
 * authority is live at the exact store-write cutover. An optimistic receipt is
 * used solely to retain that display identity; protected review may still mint
 * a fresh identity if the optimistic bubble was retired or changed.
 */
export function acceptAuthorizedReviewedUserMessage(
  projectId: string,
  threadId: string,
  options: {
    authorize: () => boolean
    requireLiveThreadIds?: string[]
    optimistic?: { messageId: string; claim: () => boolean }
  },
): Promise<string | null> {
  return runStoreWrite(projectId, async () => {
    const dir = threadDir(projectId, threadId)
    const meta = readMeta(dir)
    if (meta === null) throw new Error('Cannot accept a prompt for a missing thread')
    if (
      meta.archivedAt !== undefined ||
      options.requireLiveThreadIds?.some((id) => {
        const required = readMeta(threadDir(projectId, id))
        return required === null || required.archivedAt !== undefined
      }) === true ||
      !options.authorize()
    )
      return null
    const entries = parseSpineEntries((await readOrNull(join(dir, EVENTS_FILE), true)) ?? '')
    if (!options.authorize()) return null
    const known = messageIdsFromSpine(serializeSpineEntries(entries))
    const optimistic = options.optimistic
    const canReuse =
      optimistic !== undefined &&
      !known.deleted.has(optimistic.messageId) &&
      known.userStates.get(optimistic.messageId) === 'unaccepted' &&
      entries.some(
        (entry) =>
          entry.line?.type === 'message' &&
          entry.line.id === optimistic.messageId &&
          entry.line.role === 'user',
      ) &&
      optimistic.claim()
    let messageId = canReuse ? optimistic.messageId : randomUUID()
    while (!canReuse && (known.ids.has(messageId) || known.userStates.has(messageId)))
      messageId = randomUUID()
    const line = userMessageLifecycleLine(messageId, 'accepted')
    entries.push({ raw: serializeSpineLine(line), line })
    await atomicWriteFileAsync(join(dir, EVENTS_FILE), serializeSpineEntries(entries))
    invalidateKnownMessageIds(dir)
    return messageId
  })
}

/**
 * Accept an already-reviewed existing user identity under the same project queue
 * as retirement. Unlike ordinary desktop review, this never mints a fallback ID.
 * The caller supplies its Main-read prompt snapshot and one-use claim; only
 * derived hook audit cards may change before this write wins the queue.
 */
export function acceptExactReviewedUserMessage(
  projectId: string,
  threadId: string,
  optimistic: {
    message: Message
    claim: () => boolean
    requireLiveThreadIds?: string[]
  },
): Promise<string | null> {
  const { hookCards: _derivedAudit, ...snapshot } = structuredClone(optimistic.message)
  const claim = optimistic.claim
  return runStoreWrite(projectId, async () => {
    const dir = threadDir(projectId, threadId)
    const meta = readMeta(dir)
    if (meta === null) throw new Error('Cannot accept a prompt for a missing thread')
    if (
      meta.archivedAt !== undefined ||
      optimistic.requireLiveThreadIds?.some((id) => {
        const required = readMeta(threadDir(projectId, id))
        return required === null || required.archivedAt !== undefined
      }) === true
    )
      return null
    const events = join(dir, EVENTS_FILE)
    const entries = parseSpineEntries((await readOrNull(events, true)) ?? '')
    if (entries.some((entry) => entry.line === null))
      throw new Error('Reviewed user message source is incomplete')
    const known = messageIdsFromSpine(serializeSpineEntries(entries))
    const thread = await readThread(projectId, threadId, {}, true)
    const message = thread?.messages.find((entry) => entry.id === snapshot.id)
    if (
      snapshot.role !== 'user' ||
      message?.role !== 'user' ||
      known.deleted.has(snapshot.id) ||
      known.userStates.get(snapshot.id) !== 'unaccepted'
    )
      return null
    const { hookCards: _currentAudit, ...current } = message
    if (!isDeepStrictEqual(current, snapshot) || !claim()) return null
    const line = userMessageLifecycleLine(snapshot.id, 'accepted')
    entries.push({ raw: serializeSpineLine(line), line })
    await atomicWriteFileAsync(events, serializeSpineEntries(entries))
    invalidateKnownMessageIds(dir)
    return snapshot.id
  })
}

/**
 * Commit a schedule-owned first prompt only while its main-created run thread
 * is still pristine. A renderer append that wins the project queue makes this
 * fail closed; it can never become prior context for an unattended turn.
 */
export function appendScheduledFirstUserMessage(
  projectId: string,
  threadId: string,
  prompt: string,
  automation: NonNullable<Thread['automation']>,
): Promise<Message> {
  return runStoreWrite(projectId, async () => {
    const current = await readThread(projectId, threadId)
    const dir = threadDir(projectId, threadId)
    const historyRaw = safeRead(agentHistoryPath(projectId, threadId))
    if (
      !current ||
      current.messages.length !== 0 ||
      (current.pendingMessages?.length ?? 0) > 0 ||
      current.automation?.scheduleId !== automation.scheduleId ||
      current.automation.triggeredAt !== automation.triggeredAt ||
      historyRaw !== null ||
      latestStoredPlan(dir, threadId) !== null
    ) {
      throw new Error('Scheduled run thread is no longer pristine')
    }
    const now = Date.now()
    const message: Message = {
      id: randomUUID(),
      role: 'user',
      content: prompt,
      toolCalls: [],
      createdAt: now,
    }
    const next: Thread = {
      ...current,
      messages: [message],
      lastPromptAt: now,
      updatedAt: Math.max(current.updatedAt, now),
    }
    const durable = writeThread(projectId, next)
    upsertCatalogEntry(projectId, durable)
    return message
  })
}

/** Retire one still-queued user message without editing accepted provider history. */
export function deleteQueuedMessage(
  projectId: string,
  threadId: string,
  messageId: string,
  onRetired?: () => void,
): Promise<void> {
  return runStoreWrite(projectId, async () => {
    const dir = threadDir(projectId, threadId)
    const meta = readMeta(dir)
    if (meta === null)
      throw new Error('Thread is not persisted yet; retry deleting the queued message')
    const entries = parseSpineEntries((await readOrNull(join(dir, EVENTS_FILE), true)) ?? '')
    const known = messageIdsFromSpine(serializeSpineEntries(entries))
    if (known.userStates.get(messageId) === 'accepted')
      throw new Error('An accepted user message cannot be deleted from the queue')
    const retired = known.deleted.has(messageId)
    if (!retired) {
      const index = entries.findIndex(
        (entry) =>
          entry.line?.type === 'message' &&
          entry.line.id === messageId &&
          entry.line.role === 'user',
      )
      if (
        index < 0 ||
        known.userStates.get(messageId) !== 'unaccepted' ||
        !meta.pendingMessages?.some((item) => item.messageId === messageId)
      ) {
        throw new Error('Only a saved queued user message can be deleted')
      }
      const line: SpineQueuedMessageDeletedLine = {
        v: SPINE_SCHEMA_VERSION,
        type: 'queued_message_deleted',
        id: messageId,
        recordedAt: Date.now(),
      }
      entries[index] = { raw: serializeSpineLine(line), line }
      // This atomic replacement is the deletion commit. Every later append,
      // metadata load and full save observes the retired ID, even if meta fails.
      await atomicWriteFileAsync(join(dir, EVENTS_FILE), serializeSpineEntries(entries))
      invalidateKnownMessageIds(dir)
    }
    onRetired?.()
    // Read again: the spine write above was awaited, and another process may
    // have settled this thread's metadata meanwhile (see
    // {@link appliedSteeringMessageIds}). The copy read before that await
    // would put its fields back.
    const latest = readMeta(dir) ?? meta
    const next = withoutDeletedQueue(latest, deletedMessageIdsFor(dir))
    atomicWriteFile(join(dir, META_FILE), `${JSON.stringify(next)}\n`)
    refreshCatalogLine(projectId, threadId)
  })
}

/** Place an applied steering note after its completed step, retaining spine attachments. */
export function placeMessageAfter(
  projectId: string,
  threadId: string,
  messageId: string,
  previousMessageId: string,
): Promise<void> {
  return runStoreWrite(projectId, async () => {
    const path = join(threadDir(projectId, threadId), EVENTS_FILE)
    const raw = (await readOrNull(path)) ?? ''
    const messages = parseSpineEntries(raw).flatMap((entry) =>
      entry.line?.type === 'message' ? [entry.line] : [],
    )
    const note = messages.find((message) => message.id === messageId)
    const ordered = messages.filter((message) => message.id !== messageId)
    const previousIndex = ordered.findIndex((message) => message.id === previousMessageId)
    if (!note || previousIndex < 0)
      throw new Error('Cannot place the steering note beside its completed step.')
    ordered.splice(previousIndex + 1, 0, note)
    const { body } = rebuildSpinePreservingNonMessageLines(raw, ordered)
    await atomicWriteFileAsync(path, body)
  })
}

/**
 * Append one hook execution record (decision 6: always-on spine recording).
 * Blobs (raw stdout/stderr, toolset fingerprint) are written before the line so
 * a crash never leaves the spine pointing at a missing file — the same commit
 * ordering as message appends. Content-addressed blobs (`blobs/toolset-*.json`)
 * are deduped by skipping the write when the file already exists.
 */
export function appendHookRun(
  projectId: string,
  threadId: string,
  line: SpineHookRunLine,
  blobs: FileToWrite[] = [],
): Promise<void> {
  return runStoreWrite(projectId, async () => {
    const dir = threadDir(projectId, threadId)
    await fsPromises.mkdir(dir, { recursive: true })
    const targets = blobs.map((blob) => ({ ...blob, full: contentFilePathForWrite(dir, blob.ref) }))
    for (const blob of targets) {
      const full = blob.full
      try {
        await fsPromises.access(full)
      } catch {
        await writeFileEnsuringDirAsync(full, blob.contents)
      }
    }
    await appendOwnSpineLine(dir, line)
  })
}

/** One blob a `hook_run` line points at; `text` is null when it is gone from disk. */
export interface StoredHookRunBlob {
  ref: string
  text: string | null
}

/** A `hook_run` line plus the bodies it references — the raw record behind a hook card. */
export interface StoredHookRun {
  line: SpineHookRunLine
  payload: StoredHookRunBlob | null
  stdout: StoredHookRunBlob | null
  stderr: StoredHookRunBlob | null
  outcome: StoredHookRunBlob | null
}

/**
 * Read one hook execution back out of a thread's spine, by its `hook_run` id.
 * Backs the hook-card inspector: the transcript carries only the compact card,
 * so the bodies (stdin payload, raw streams, applied outcome) are fetched on
 * demand — the store stays the single source of truth and history never grows a
 * second copy of a hook's output.
 *
 * Returns null when no such run is recorded — an id from a live card whose spine
 * append has not landed yet, or a thread whose store was pruned. Each blob is
 * read independently so a missing file degrades to `text: null` on that one
 * stream rather than losing the whole record.
 */
export function readHookRun(
  projectId: string,
  threadId: string,
  runId: string,
): Promise<StoredHookRun | null> {
  return runSerialized(queueKey(projectId), () => {
    const dir = threadDir(projectId, threadId)
    const raw = safeRead(join(dir, EVENTS_FILE))
    if (raw === null) return null
    let line: SpineHookRunLine | null = null
    for (const entry of parseSpineEntries(raw)) {
      if (entry.line?.type === 'hook_run' && entry.line.id === runId) line = entry.line
    }
    if (!line) return null
    // Refs are app-written, but they are still data read back off disk: keep the
    // read inside the thread's own blobs dir so a corrupted spine line can never
    // turn an inspector open into an arbitrary file read.
    const blob = (ref: ContentRef | undefined): StoredHookRunBlob | null => {
      if (!ref) return null
      const isThreadBlob = ref.ref.startsWith('blobs/') && !ref.ref.includes('..')
      const path = isThreadBlob ? contentFilePath(dir, ref.ref) : null
      return { ref: ref.ref, text: path === null ? null : safeRead(path) }
    }
    return {
      line,
      payload: blob(line.payload),
      stdout: blob(line.stdout),
      stderr: blob(line.stderr),
      outcome: blob(line.outcome),
    }
  })
}

/**
 * Where a stored-image reference's blob lives, or null for anything but a
 * `.dataurl` file directly in that thread's own `blobs/`. A reference can come
 * back from a window, so it is checked like a ref read off disk.
 */
const STORED_IMAGE_ID = /^[\w-]{1,128}$/

function storedImagePath(projectId: string, threadId: string, ref: string): string | null {
  if (!STORED_IMAGE_ID.test(projectId) || !STORED_IMAGE_ID.test(threadId)) return null
  const [top, name, ...rest] = ref.split('/')
  if (top !== 'blobs' || name === undefined || rest.length > 0 || !name.endsWith('.dataurl')) {
    return null
  }
  try {
    return contentFilePath(threadDir(projectId, threadId), ref)
  } catch {
    // An id that does not name a thread directory under its project.
    return null
  }
}

/** `body` when it is still the image the spine recorded, else null. */
function storedImageBody(body: string | null, sha256: string): string | null {
  return body !== null && body.startsWith('data:image/') && sha256Hex(body) === sha256 ? body : null
}

/**
 * The image a `copse-stored-image:` reference names, or null when the reference
 * is malformed or the blob is gone or no longer hashes to what it recorded. It
 * reads off the project's write queue: a blob that is mid-rewrite fails the
 * hash check, and a window shows it unavailable rather than wait behind a
 * turn's writes.
 */
export async function readStoredToolImage(reference: string): Promise<string | null> {
  const address = parseStoredToolImageUrl(reference)
  if (address === null) return null
  const path = storedImagePath(address.projectId, address.threadId, address.ref)
  return path === null ? null : storedImageBody(await readOrNull(path), address.sha256)
}

function callHoldsReference(call: ToolCall): boolean {
  return (
    (call.images ?? []).some((image) => isStoredToolImageUrl(image.dataUrl)) ||
    (call.content ?? []).some(
      (item) =>
        item.type === 'content' &&
        item.content.type === 'image' &&
        isStoredToolImageUrl(item.content.dataUrl),
    )
  )
}

/**
 * `message` with each stored-image reference read back into the image it names,
 * so a write stores bytes and never a reference. A message folded from this
 * store, edited, or copied from another thread can carry them. An image whose
 * blob is gone is dropped, as a fold drops one that fails its hash check.
 */
function withStoredImagesRead(message: Message): Message {
  if (!message.toolCalls.some(callHoldsReference)) return message
  const read = new Map<string, string | null>()
  const image = (reference: string): string | null => {
    if (!read.has(reference)) {
      const address = parseStoredToolImageUrl(reference)
      const path =
        address === null ? null : storedImagePath(address.projectId, address.threadId, address.ref)
      read.set(
        reference,
        address === null || path === null ? null : storedImageBody(safeRead(path), address.sha256),
      )
    }
    return read.get(reference) ?? null
  }
  const toolCalls = message.toolCalls.map((call): ToolCall => {
    if (!callHoldsReference(call)) return call
    const images = (call.images ?? []).flatMap((entry) => {
      if (!isStoredToolImageUrl(entry.dataUrl)) return [entry]
      const dataUrl = image(entry.dataUrl)
      return dataUrl === null ? [] : [{ ...entry, dataUrl }]
    })
    const content = call.content?.flatMap((item) => {
      if (
        item.type !== 'content' ||
        item.content.type !== 'image' ||
        !isStoredToolImageUrl(item.content.dataUrl)
      ) {
        return [item]
      }
      const dataUrl = image(item.content.dataUrl)
      return dataUrl === null ? [] : [{ ...item, content: { ...item.content, dataUrl } }]
    })
    const { images: _images, content: _content, ...rest } = call
    return {
      ...rest,
      ...(images.length > 0 ? { images } : {}),
      ...(content !== undefined ? { content } : {}),
    }
  })
  return { ...message, toolCalls }
}

/**
 * `thread` with the stored-image references of each message outside `keep`
 * read back into image bytes. A whole-thread write deletes the blobs of the
 * messages it drops, so a copy kept to restore them later (a history edit's
 * rollback and Undo) must hold their images, not references to those blobs.
 */
export function withDroppedImagesRead(thread: Thread, keep: ReadonlySet<string>): Thread {
  return {
    ...thread,
    messages: thread.messages.map((message) =>
      keep.has(message.id) ? message : withStoredImagesRead(message),
    ),
  }
}

/** Append one control-plane decision (and optional detail blob) to the thread spine. */
export function appendSpineDecision(
  projectId: string,
  threadId: string,
  line: SpineDecisionLine | SpinePermissionDecisionLine,
  detailContents?: string,
): Promise<void> {
  return runStoreWrite(projectId, async () => {
    const dir = threadDir(projectId, threadId)
    await fsPromises.mkdir(dir, { recursive: true })
    if (detailContents !== undefined && line.type === 'decision' && line.detail) {
      await writeFileEnsuringDirAsync(contentFilePathForWrite(dir, line.detail.ref), detailContents)
    }
    await appendOwnSpineLine(dir, line)
  })
}

/** Append one compact machine-continuation audit record. */
export function appendMachineContinuation(
  projectId: string,
  threadId: string,
  line: SpineMachineContinuationLine,
): Promise<void> {
  return runStoreWrite(projectId, async () => {
    const dir = threadDir(projectId, threadId)
    await appendOwnSpineLine(dir, line)
  })
}

/** Append the boundary of a server-side context compaction to the thread spine. */
export function appendContextCompaction(
  projectId: string,
  threadId: string,
  line: SpineContextCompactionLine,
): Promise<void> {
  return runStoreWrite(projectId, async () => {
    const dir = threadDir(projectId, threadId)
    await appendOwnSpineLine(dir, line)
  })
}

/** Append a model-selection event and mirror its compact history into thread metadata. */
export function recordModelSelection(
  projectId: string,
  threadId: string,
  line: SpineModelSelectedLine,
): Promise<void> {
  return runStoreWrite(projectId, async () => {
    const dir = threadDir(projectId, threadId)
    await appendOwnSpineLine(dir, line)

    const current = readMeta(dir)
    if (current === null) return
    const selection: ModelSelectionEvent = {
      id: line.id,
      recordedAt: line.recordedAt,
      by: line.by,
      ...(line.from !== undefined ? { from: line.from } : {}),
      to: line.to,
    }
    const modelSelections = [...(current.modelSelections ?? []), selection]
    const next: ThreadMeta = { ...current, model: line.to, modelSelections, id: threadId }
    atomicWriteFile(
      join(dir, META_FILE),
      `${JSON.stringify(withoutDeletedQueueFromDisk(next, dir))}\n`,
    )
    refreshCatalogLine(projectId, threadId)
  })
}

/** Append one stream-cut observability record (project-level eval source). */
export function appendStreamStat(projectId: string, line: unknown): Promise<void> {
  return runStoreWrite(projectId, async () => {
    await appendJsonlLine(streamStatsPath(projectId), JSON.stringify(line))
  })
}

/** Append one reasoning-checkpoint decision (project-level eval source). */
export function appendReasoningCheckpoint(projectId: string, line: unknown): Promise<void> {
  return runStoreWrite(projectId, async () => {
    await appendJsonlLine(reasoningCheckpointsPath(projectId), JSON.stringify(line))
  })
}

/** Preserve the legacy completion proxy before a metadata write changes updatedAt. */
function completionTimeForPatch(
  current: ThreadMeta,
  patch: Partial<ThreadMeta>,
): number | undefined {
  if (patch.lastSettledAt !== undefined) return patch.lastSettledAt
  if (current.status === 'running' && patch.status !== undefined && patch.status !== 'running') {
    return patch.updatedAt ?? Date.now()
  }
  return current.lastSettledAt ?? (current.status !== 'running' ? current.updatedAt : undefined)
}

/** Patch a thread's mutable metadata in place and refresh its catalog line. */
export function updateMeta(
  projectId: string,
  threadId: string,
  patch: Partial<ThreadMeta>,
): Promise<void> {
  return runStoreWrite(projectId, async () => {
    const dir = threadDir(projectId, threadId)
    // Read before the metadata, so the read and the write below are not parted
    // by an await (see {@link appliedSteeringMessageIds}).
    const applied = await appliedSteeringMessageIds(dir)
    const current = readMeta(dir)
    // updateMeta only patches an existing thread; `createThread` writes the
    // initial meta.json, so a missing base means there is nothing to patch.
    if (current === null) return
    const lastSettledAt = completionTimeForPatch(current, patch)
    const merged: ThreadMeta = {
      ...current,
      ...patch,
      ...(lastSettledAt !== undefined ? { lastSettledAt } : {}),
      id: threadId,
      ...(current.prProductions ? { prProductions: current.prProductions } : {}),
      ...(current.commitProductions ? { commitProductions: current.commitProductions } : {}),
      ...mergedLinksField(current, patch),
    }
    const durable = withoutAppliedSteering(applied, withoutDeletedQueueFromDisk(merged, dir))
    atomicWriteFile(join(dir, META_FILE), `${JSON.stringify(durable)}\n`)
    refreshCatalogLine(projectId, threadId)
  })
}

/**
 * Commit a background metadata decision only while its observed record is current.
 * The synchronous guard runs inside the store write queue immediately before the
 * write, so live runtime state can veto a decision made during asynchronous I/O.
 */
export function updateMetaIfUnchanged(
  projectId: string,
  threadId: string,
  expected: ThreadMeta,
  patch: Partial<Omit<ThreadMeta, 'archivedAt'>> & { archivedAt?: number | undefined },
  allowed: () => boolean,
): Promise<boolean> {
  return runStoreWrite(projectId, () => {
    const dir = threadDir(projectId, threadId)
    const current = readMeta(dir)
    if (current === null || JSON.stringify(current) !== JSON.stringify(expected) || !allowed()) {
      return false
    }
    const { archivedAt, ...fields } = patch
    const lastSettledAt = completionTimeForPatch(current, fields)
    const next: ThreadMeta = {
      ...current,
      ...fields,
      ...(lastSettledAt !== undefined ? { lastSettledAt } : {}),
      id: threadId,
    }
    if (Object.hasOwn(patch, 'archivedAt')) {
      if (archivedAt === undefined) delete next.archivedAt
      else next.archivedAt = archivedAt
    }
    atomicWriteFile(
      join(dir, META_FILE),
      `${JSON.stringify(withoutDeletedQueueFromDisk(next, dir))}\n`,
    )
    refreshCatalogLine(projectId, threadId)
    return true
  })
}

/** Patch metadata, failing if the renderer has not persisted the thread yet. */
export function updateMetaOrThrow(
  projectId: string,
  threadId: string,
  patch: Partial<ThreadMeta>,
): Promise<void> {
  return runStoreWrite(projectId, async () => {
    const dir = threadDir(projectId, threadId)
    // As in `updateMeta`: nothing is awaited between the read and the write.
    const applied = await appliedSteeringMessageIds(dir)
    const current = readMeta(dir)
    if (current === null) throw new Error('Thread is not persisted yet; retry sending the message')
    const lastSettledAt = completionTimeForPatch(current, patch)
    const merged: ThreadMeta = {
      ...current,
      ...patch,
      ...(lastSettledAt !== undefined ? { lastSettledAt } : {}),
      id: threadId,
      ...(current.prProductions ? { prProductions: current.prProductions } : {}),
      ...(current.commitProductions ? { commitProductions: current.commitProductions } : {}),
      ...mergedLinksField(current, patch),
    }
    const durable = withoutAppliedSteering(applied, withoutDeletedQueueFromDisk(merged, dir))
    atomicWriteFile(join(dir, META_FILE), `${JSON.stringify(durable)}\n`)
    refreshCatalogLine(projectId, threadId)
  })
}

/**
 * Forget a thread's linked checkout after that checkout has been removed from
 * disk. `updateMeta` cannot express this: it merges a patch, and an absent
 * worktree has to actually leave `meta.json`. Without it the thread is bricked
 * — {@link import('./thread-checkout-transaction.ts')} validates recorded
 * worktree metadata on every send and deliberately never falls back to shared
 * mode. Dropping the field (and keeping `worktreeChoice`) lets the thread carry
 * on in the project checkout instead. Returns false when there was nothing to
 * clear, so callers can tell a no-op from a real reversion.
 */
export function clearThreadWorktree(projectId: string, threadId: string): Promise<boolean> {
  return runStoreWrite(projectId, () => {
    const dir = threadDir(projectId, threadId)
    const current = readMeta(dir)
    if (current === null || current.worktree === undefined) return false
    const { worktree: _removed, ...rest } = current
    atomicWriteFile(join(dir, META_FILE), `${JSON.stringify({ ...rest, id: threadId })}\n`)
    refreshCatalogLine(projectId, threadId)
    return true
  })
}

/**
 * Replace a thread's files with a copy kept on another machine (an SSH host's
 * worker runs the thread's turns there), in the project's write order, so no
 * write here interleaves with it and every cache and index sees the copy.
 */
export function adoptThreadFiles(
  projectId: string,
  threadId: string,
  write: (threadDir: string) => Promise<void>,
): Promise<void> {
  return runStoreWrite(projectId, async () => {
    const dir = threadDir(projectId, threadId)
    markIndexSourceWrite(join(dir, META_FILE))
    try {
      await write(dir)
    } finally {
      invalidateKnownMessageIds(dir)
      refreshCatalogLine(projectId, threadId)
    }
  })
}

function deleteProjectThreadInner(projectId: string, threadId: string): void {
  const dir = threadDir(projectId, threadId)
  markIndexSourceWrite(join(dir, META_FILE))
  rmSync(dir, { recursive: true, force: true })
  invalidateKnownMessageIds(dir)
  // Same rebuild-on-read invariant as the other catalog writers: a stale
  // (pre-`prRefs`) index read directly would be written back as empty.
  const entries = ensureCatalogMap(projectId)
  if (entries.delete(threadId)) writeCatalog(projectId, entries)
  // Drop the thread's reverse-index entries too, so a deleted thread can't
  // keep badging a PR / offering an "open thread" jump to a ghost thread.
  if (existsSync(agentPrIndexPath(projectId))) {
    const index = readAgentPrIndex(projectId)
    if (removeThreadFromIndex(index, threadId)) writeAgentPrIndex(projectId, index)
  }
}

export function deleteProjectThread(projectId: string, threadId: string): Promise<void> {
  return runStoreWrite(projectId, () => {
    deleteProjectThreadInner(projectId, threadId)
  })
}

/** Remove only the on-disk shape of a default untouched composer, under its write lock. */
export function discardPristineProjectThread(
  projectId: string,
  threadId: string,
  stillInactive: () => boolean,
): Promise<boolean> {
  return runStoreWrite(projectId, async () => {
    const dir = threadDir(projectId, threadId)
    assertStorePath(dir)
    // A child may still point to an apparently empty parent. Inspect sibling
    // metadata (including archived chats) under the same serialized write as
    // deletion. Unreadable metadata cannot establish that the parent is unused.
    const siblings = listThreadIds(projectId).filter((id) => id !== threadId)
    const safe = await mapConcurrent(siblings, async (id) => {
      const meta = parseMeta(await readOrNull(join(threadDir(projectId, id), META_FILE)))
      return meta !== null && meta.id === id && meta.sideChat?.parentThreadId !== threadId
    })
    if (!safe.every(Boolean)) return false
    if (!existsSync(dir)) return stillInactive()
    const files = readdirSync(dir, { withFileTypes: true })
    if (
      files.length !== 2 ||
      !files.every((entry) => entry.isFile() && [META_FILE, EVENTS_FILE].includes(entry.name))
    )
      return false
    // Check the raw spine, not the folded transcript: erased messages, audit
    // entries and malformed records do not make a previously used chat blank.
    if (readSpineForDeletionGuard(dir) !== '') return false
    const raw = safeRead(join(dir, META_FILE))
    if (raw === null) return false
    const candidate = parseJsonUnknown(raw)
    if (!isRecord(candidate)) return false
    const plainFields = new Set([
      'id',
      'title',
      'status',
      'createdAt',
      'updatedAt',
      'usage',
      'model',
      'draftPrompt',
      'prRefs',
      'links',
      'lastSettledAt',
    ])
    if (
      !Object.keys(candidate).every((key) => plainFields.has(key)) ||
      candidate['id'] !== threadId ||
      candidate['title'] !== 'New Thread' ||
      candidate['status'] !== 'idle' ||
      typeof candidate['createdAt'] !== 'number' ||
      typeof candidate['updatedAt'] !== 'number' ||
      // The first metadata-only save may backfill this field from the blank's
      // own creation/update clock. A distinct settlement is not that sentinel.
      (candidate['lastSettledAt'] !== undefined &&
        (candidate['lastSettledAt'] !== candidate['updatedAt'] ||
          candidate['updatedAt'] - candidate['createdAt'] < 0 ||
          candidate['updatedAt'] - candidate['createdAt'] > 1)) ||
      (candidate['draftPrompt'] !== undefined && candidate['draftPrompt'] !== '') ||
      (candidate['model'] !== undefined && typeof candidate['model'] !== 'string') ||
      (candidate['prRefs'] !== undefined && !isDeepStrictEqual(candidate['prRefs'], [])) ||
      (candidate['links'] !== undefined && !isDeepStrictEqual(candidate['links'], [])) ||
      !isDeepStrictEqual(candidate['usage'], { inputTokens: 0, outputTokens: 0 }) ||
      !stillInactive()
    )
      return false
    deleteProjectThreadInner(projectId, threadId)
    return true
  })
}

// --- Provider-format agent history sidecar (issue #993) ---------------------
//
// Snapshot (not append-only): context trimming replaces the whole history.
// Always addressed by trusted `(projectId, threadId)` — never by a globally
// unique threadId assumption.

function agentHistoryPath(projectId: string, threadId: string): string {
  return join(threadDir(projectId, threadId), AGENT_HISTORY_FILE)
}

function agentEpochPath(projectId: string, threadId: string): string {
  return join(threadDir(projectId, threadId), AGENT_EPOCH_FILE)
}

function historyEditTransactionPath(projectId: string, threadId: string): string {
  return join(threadDir(projectId, threadId), HISTORY_EDIT_TRANSACTION_FILE)
}

function historyEditUndoPath(projectId: string, threadId: string): string {
  return join(threadDir(projectId, threadId), HISTORY_EDIT_UNDO_FILE)
}

export interface ThreadHistoryStateSnapshot {
  thread: Thread
  agentHistory: LLMMessage[]
  hadAgentHistory: boolean
}

export interface ThreadHistoryUndoSnapshot extends ThreadHistoryStateSnapshot {
  resultingRevision: string
}

function parseThreadHistoryState(value: unknown): ThreadHistoryStateSnapshot | null {
  if (!isRecord(value) || typeof value['hadAgentHistory'] !== 'boolean') return null
  const thread = parseThreadValue(value['thread'])
  const agentHistory = value['agentHistory']
  if (
    thread === null ||
    !Array.isArray(agentHistory) ||
    !agentHistory.every(isAgentHistoryMessage)
  ) {
    return null
  }
  return { thread, agentHistory, hadAgentHistory: value['hadAgentHistory'] }
}

function parseHistoryEditTransaction(raw: string): ThreadHistoryStateSnapshot | null {
  try {
    const value = parseJsonUnknown(raw)
    if (!isRecord(value) || value['v'] !== HISTORY_EDIT_VERSION) return null
    return parseThreadHistoryState(value['rollback'])
  } catch {
    return null
  }
}

function parseHistoryEditUndo(raw: string): ThreadHistoryUndoSnapshot | null {
  try {
    const value = parseJsonUnknown(raw)
    if (
      !isRecord(value) ||
      value['v'] !== HISTORY_EDIT_VERSION ||
      typeof value['resultingRevision'] !== 'string'
    ) {
      return null
    }
    const state = parseThreadHistoryState(value['previous'])
    return state ? { ...state, resultingRevision: value['resultingRevision'] } : null
  } catch {
    return null
  }
}

function writeAgentHistorySnapshot(
  projectId: string,
  threadId: string,
  messages: LLMMessage[],
): void {
  const dir = threadDir(projectId, threadId)
  mkdirSync(dir, { recursive: true })
  const body = [...agentHistoryFileChunks(stripToolResultImages(messages))].join('')
  atomicWriteFile(join(dir, AGENT_HISTORY_FILE), body)
}

function unlinkIfPresent(path: string): void {
  if (!existsSync(path)) return
  try {
    unlinkSync(path)
  } catch {
    // Best-effort cleanup; a later recovery/read retries stale sidecar cleanup.
  }
}

/** Threads whose staged history journal belongs to a mutation still in flight in this process. */
const activeHistoryMutations = new Set<string>()

function historyMutationKey(projectId: string, threadId: string): string {
  return `${projectId}/${threadId}`
}

/** Roll back an interrupted transcript/provider-history replacement before reads resume. */
function recoverPendingHistoryEdit(projectId: string, threadId: string, force = false): void {
  // A journal owned by a mutation still running in this process is live, not
  // stale: a read between its separate writes must not roll it back.
  if (!force && activeHistoryMutations.has(historyMutationKey(projectId, threadId))) return
  const path = historyEditTransactionPath(projectId, threadId)
  const raw = safeRead(path)
  if (raw === null) return
  const rollback = parseHistoryEditTransaction(raw)
  if (rollback === null || rollback.thread.id !== threadId) {
    throw new Error(`Thread history recovery data for "${threadId}" is invalid`)
  }
  const durable = writeThread(projectId, rollback.thread)
  upsertCatalogEntry(projectId, durable)
  if (rollback.hadAgentHistory) {
    writeAgentHistorySnapshot(projectId, threadId, rollback.agentHistory)
  } else {
    unlinkIfPresent(agentHistoryPath(projectId, threadId))
  }
  unlinkIfPresent(agentEpochPath(projectId, threadId))
  unlinkSync(path)
}

/** Durably record the state restored if the following history mutation is interrupted. */
export function stageThreadHistoryMutation(
  projectId: string,
  threadId: string,
  rollback: ThreadHistoryStateSnapshot,
): Promise<void> {
  return runSerialized(queueKey(projectId), () => {
    const key = historyMutationKey(projectId, threadId)
    if (activeHistoryMutations.has(key))
      throw new Error('A history mutation is already in progress')
    recoverPendingHistoryEdit(projectId, threadId)
    if (rollback.thread.id !== threadId) throw new Error('History rollback thread id mismatch')
    atomicWriteFile(
      historyEditTransactionPath(projectId, threadId),
      `${JSON.stringify({ v: HISTORY_EDIT_VERSION, rollback })}\n`,
      0o600,
    )
    activeHistoryMutations.add(key)
  })
}

/** Save the one-step Undo snapshot, then make the staged replacement authoritative. */
export function commitThreadHistoryMutation(
  projectId: string,
  threadId: string,
  resultingRevision: string,
  previous: ThreadHistoryStateSnapshot,
): Promise<void> {
  return runSerialized(queueKey(projectId), () => {
    const transaction = historyEditTransactionPath(projectId, threadId)
    if (!existsSync(transaction)) throw new Error('History mutation transaction is missing')
    atomicWriteFile(
      historyEditUndoPath(projectId, threadId),
      `${JSON.stringify({ v: HISTORY_EDIT_VERSION, resultingRevision, previous })}\n`,
      0o600,
    )
    // The rollback journal must be gone before success becomes observable.
    unlinkSync(transaction)
    activeHistoryMutations.delete(historyMutationKey(projectId, threadId))
  })
}

export function loadThreadHistoryUndo(
  projectId: string,
  threadId: string,
): Promise<ThreadHistoryUndoSnapshot | null> {
  return runSerialized(queueKey(projectId), () => {
    recoverPendingHistoryEdit(projectId, threadId)
    const raw = safeRead(historyEditUndoPath(projectId, threadId))
    if (raw === null) return null
    const parsed = parseHistoryEditUndo(raw)
    if (parsed === null || parsed.thread.id !== threadId) return null
    return parsed
  })
}

export function clearThreadHistoryUndo(projectId: string, threadId: string): Promise<void> {
  return runSerialized(queueKey(projectId), () => {
    unlinkIfPresent(historyEditUndoPath(projectId, threadId))
  })
}

/** Finish a successful Undo: its restored state is live, so no rollback remains pending. */
export function finishThreadHistoryUndo(projectId: string, threadId: string): Promise<void> {
  return runSerialized(queueKey(projectId), () => {
    // A surviving journal would roll this successful Undo back on the next read.
    unlinkSync(historyEditTransactionPath(projectId, threadId))
    unlinkIfPresent(historyEditUndoPath(projectId, threadId))
    activeHistoryMutations.delete(historyMutationKey(projectId, threadId))
  })
}

/** Explicit recovery for a failed in-process mutation; reads also call this automatically. */
export function recoverThreadHistoryMutation(projectId: string, threadId: string): Promise<void> {
  return runSerialized(queueKey(projectId), () => {
    try {
      recoverPendingHistoryEdit(projectId, threadId, true)
    } finally {
      activeHistoryMutations.delete(historyMutationKey(projectId, threadId))
    }
  })
}

/**
 * A thread's blob directory — verbatim tool results, images, and the videos a
 * user attaches to the chat. It sits inside the chat store, which the agent's
 * read tools already treat as a readable root, so a stored video is addressable
 * by absolute path without granting any new filesystem authority.
 */
export function threadBlobsDir(projectId: string, threadId: string): string {
  return join(threadDir(projectId, threadId), 'blobs')
}

/**
 * Where the attachment stores keep media a user drops into a thread
 * (`blobs/media/`). Files here are not spine refs; a whole-thread save keeps
 * them, and they go away only with the thread directory.
 */
export function threadMediaDir(projectId: string, threadId: string): string {
  return join(threadBlobsDir(projectId, threadId), 'media')
}

/**
 * Where `read_archive` unpacks an attached archive (`blobs/archives/`). Like
 * {@link threadMediaDir}, a whole-thread save keeps it.
 */
export function threadArchivesDir(projectId: string, threadId: string): string {
  return join(threadBlobsDir(projectId, threadId), 'archives')
}

/**
 * A thread's own directory in the chat store.
 *
 * Exposed for sidecar writers that are not part of the thread model and must
 * not become part of it — today the opt-in ACP wire trace
 * (`acp-wire-trace.ts`), which appends `acp-debug.jsonl` beside `events.jsonl`.
 * A root-level file like that is safe by construction: {@link writeThread}
 * regenerates only the spine and prunes only {@link CONTENT_DIRS}, and
 * {@link readThread} reads only `meta.json` and the spine, so a full save keeps
 * it and a load ignores it.
 */
export function threadDirectoryPath(projectId: string, threadId: string): string {
  return threadDir(projectId, threadId)
}

/** UI mutations recheck idleness at the commit point, after asynchronous writes. */
export interface PlanWriteOptions {
  assertIdle?: () => void
}
export type { StoredThreadPlan, PlanDraft } from './plan-schema.ts'

function planLines(dir: string): SpinePlanLine[] {
  return parseSpineEntries(safeRead(join(dir, EVENTS_FILE)) ?? '').flatMap(({ line }) =>
    line?.type === 'plan' ? [line] : [],
  )
}

function validatePlanId(planId: string): void {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(planId)) {
    throw new Error('Invalid plan id')
  }
}

function readPlanBody(
  dir: string,
  planId: string,
  revision: number,
  artifact: ContentRef | undefined,
): string {
  if (!artifact || artifact.ref !== planRevisionPath(planId, revision))
    throw new Error('Invalid plan revision reference')
  const body = safeRead(join(dir, artifact.ref))
  if (body === null || sha256Hex(body) !== artifact.sha256)
    throw new Error('Plan revision integrity check failed')
  return body
}

function readStoredPlan(dir: string, threadId: string, planId: string): StoredThreadPlan | null {
  validatePlanId(planId)
  const line = planLines(dir)
    .reverse()
    .find((entry) => entry.planId === planId)
  if (!line) return null
  validatePlanId(line.id)
  // Legacy P1 lines were schema fixtures only. Never infer approval from mutable mirrors.
  if (!line.state || line.state.ref !== `plans/${planId}/states/${line.id}.json`) {
    throw new Error('Plan has no committed state snapshot')
  }
  const raw = safeRead(join(dir, line.state.ref))
  const state = raw === null ? null : safeJsonParse(raw, decodeWithSchema(planStateSchema))
  if (
    !state ||
    sha256Hex(raw ?? '') !== line.state.sha256 ||
    state.meta.planId !== planId ||
    state.meta.threadId !== threadId ||
    state.meta.currentRevision !== line.revision
  ) {
    throw new Error('Plan state integrity check failed')
  }
  const body = readPlanBody(dir, planId, state.meta.currentRevision, line.artifact)
  const contentHash = sha256Hex(body)
  const { meta, approval, completion } = state
  if (meta.status === 'draft' && approval) throw new Error('Draft plan has an approval record')
  if (
    meta.status === 'approved' &&
    (!approval ||
      approval.planId !== planId ||
      approval.approvedRevision !== meta.currentRevision ||
      meta.approvedRevision !== meta.currentRevision ||
      approval.contentHash !== contentHash ||
      meta.contentHash !== contentHash ||
      approval.executionProfileId !== meta.executionProfileId)
  ) {
    throw new Error('Approved plan content does not match its approval')
  }
  if (
    completion &&
    (!approval ||
      completion.planId !== planId ||
      completion.revision !== approval.approvedRevision ||
      completion.contentHash !== approval.contentHash)
  )
    throw new Error('Completion does not match approval')
  return { ...state, body, contentHash }
}

function latestStoredPlan(dir: string, threadId: string): StoredThreadPlan | null {
  const latest = planLines(dir)
    .reverse()
    .find((line) => line.action === 'create')
  return latest ? readStoredPlan(dir, threadId, latest.planId) : null
}

export function getLatestThreadPlan(
  projectId: string,
  threadId: string,
): Promise<StoredThreadPlan | null> {
  return runSerialized(queueKey(projectId), () =>
    latestStoredPlan(threadDir(projectId, threadId), threadId),
  )
}

export function getThreadPlan(
  projectId: string,
  threadId: string,
  planId: string,
): Promise<StoredThreadPlan | null> {
  return runSerialized(queueKey(projectId), () =>
    readStoredPlan(threadDir(projectId, threadId), threadId, planId),
  )
}

/** Earlier revisions must have a committed spine record and matching bytes. */
export function getThreadPlanRevision(
  projectId: string,
  threadId: string,
  planId: string,
  revision: number,
): Promise<string | null> {
  return runSerialized(queueKey(projectId), () => {
    validatePlanId(planId)
    const dir = threadDir(projectId, threadId)
    const line = planLines(dir)
      .reverse()
      .find((entry) => entry.planId === planId && entry.revision === revision)
    return line ? readPlanBody(dir, planId, revision, line.artifact) : null
  })
}

function requirePlanDraft(input: PlanDraft): void {
  if (!input.title.trim() || !input.body.trim()) throw new Error('Plan title and body are required')
  const document = parsePlanDocument(input.body)
  for (const label of REQUIRED_PLAN_SECTIONS) {
    if (!document.sections.get(label)) throw new Error(`Plan needs a nonempty ${label} section`)
  }
  if (document.criteria.length === 0)
    throw new Error('Definition of done needs at least one bullet criterion')
}

async function commitPlan(
  dir: string,
  plan: StoredThreadPlan,
  action: SpinePlanLine['action'],
  options: PlanWriteOptions = {},
  commentId?: string,
): Promise<StoredThreadPlan> {
  options.assertIdle?.()
  const { meta, comments, approval, completion, body } = plan
  const id = randomUUID()
  const artifact = {
    ref: planRevisionPath(meta.planId, meta.currentRevision),
    sha256: sha256Hex(body),
  }
  // A failed pre-commit write can leave an orphan revision. Only committed refs are readable.
  if (action === 'create' || action === 'revise')
    await writeFileEnsuringDirAsync(join(dir, artifact.ref), body)
  const state: PlanState = { meta, comments, approval, completion }
  const raw = `${JSON.stringify(state)}\n`
  const stateRef = { ref: `plans/${meta.planId}/states/${id}.json`, sha256: sha256Hex(raw) }
  await writeFileEnsuringDirAsync(join(dir, stateRef.ref), raw)
  options.assertIdle?.()
  await appendOwnSpineLine(dir, {
    v: SPINE_SCHEMA_VERSION,
    type: 'plan',
    action,
    id,
    planId: meta.planId,
    revision: meta.currentRevision,
    createdAt: meta.updatedAt,
    artifact,
    state: stateRef,
    ...(commentId ? { commentId } : {}),
    ...(approval
      ? { executionProfileId: approval.executionProfileId, contentHash: approval.contentHash }
      : {}),
  })
  // Convenience projections only. Recovery always reads the committed snapshot above.
  const projections: Array<readonly [string, unknown]> = [
    [planMetaPath(meta.planId), meta],
    [planCommentsPath(meta.planId), { comments }],
  ]
  if (approval) projections.push([planApprovalPath(meta.planId), approval])
  for (const [path, value] of projections) {
    await atomicWriteFileAsync(join(dir, path), `${JSON.stringify(value)}\n`).catch(() => {})
  }
  return plan
}

export function createThreadPlan(
  projectId: string,
  threadId: string,
  input: PlanDraft,
  options: PlanWriteOptions = {},
): Promise<StoredThreadPlan> {
  return runStoreWrite(projectId, async () => {
    requirePlanDraft(input)
    const dir = threadDir(projectId, threadId)
    if (readMeta(dir) === null) throw new Error('Thread does not exist')
    const previous = latestStoredPlan(dir, threadId)
    if (previous && previous.meta.status !== 'abandoned')
      throw new Error('End the current plan before starting another')
    const now = Date.now()
    const meta: PlanMeta = {
      ...(previous ? { supersedesPlanId: previous.meta.planId } : {}),
      planId: randomUUID(),
      threadId,
      title: input.title.trim(),
      status: 'draft',
      currentRevision: 1,
      createdAt: now,
      updatedAt: now,
    }
    return commitPlan(
      dir,
      {
        meta,
        body: input.body,
        contentHash: sha256Hex(input.body),
        comments: [],
        approval: null,
        completion: null,
      },
      'create',
      options,
    )
  })
}

function requireCurrentPlan(
  dir: string,
  threadId: string,
  planId: string,
  revision: number,
): StoredThreadPlan {
  const current = readStoredPlan(dir, threadId, planId)
  if (!current || current.meta.currentRevision !== revision)
    throw new Error('Plan revision changed')
  return current
}

export function reviseThreadPlan(
  projectId: string,
  threadId: string,
  planId: string,
  expectedRevision: number,
  input: PlanDraft,
  options: PlanWriteOptions = {},
): Promise<StoredThreadPlan> {
  return runStoreWrite(projectId, async () => {
    const dir = threadDir(projectId, threadId)
    const current = requireCurrentPlan(dir, threadId, planId, expectedRevision)
    if (current.meta.status !== 'draft') throw new Error('No editable draft plan')
    requirePlanDraft(input)
    return commitPlan(
      dir,
      {
        ...current,
        body: input.body,
        contentHash: sha256Hex(input.body),
        meta: {
          ...current.meta,
          title: input.title.trim(),
          currentRevision: expectedRevision + 1,
          updatedAt: Date.now(),
        },
      },
      'revise',
      options,
    )
  })
}

export function commentOnThreadPlan(
  projectId: string,
  threadId: string,
  planId: string,
  revision: number,
  body: string,
  anchor: { start: number; end: number },
  options: PlanWriteOptions = {},
): Promise<PlanComment> {
  return runStoreWrite(projectId, async () => {
    const dir = threadDir(projectId, threadId)
    const current = requireCurrentPlan(dir, threadId, planId, revision)
    if (current.meta.status !== 'draft') throw new Error('No editable draft plan')
    if (
      !body.trim() ||
      !Number.isInteger(anchor.start) ||
      !Number.isInteger(anchor.end) ||
      anchor.start < 0 ||
      anchor.end <= anchor.start ||
      anchor.end > current.body.length
    )
      throw new Error('Select a passage and enter feedback')
    const comment: PlanComment = {
      id: randomUUID(),
      revision,
      body: body.trim(),
      createdAt: Date.now(),
      author: 'user',
      quote: current.body.slice(anchor.start, anchor.end),
      anchor,
    }
    await commitPlan(
      dir,
      {
        ...current,
        comments: [...current.comments, comment],
        meta: { ...current.meta, updatedAt: comment.createdAt },
      },
      'comment',
      options,
      comment.id,
    )
    return comment
  })
}

export function approveThreadPlan(
  projectId: string,
  threadId: string,
  planId: string,
  expectedRevision: number,
  expectedContentHash: string,
  executionProfileId: string,
  options: PlanWriteOptions = {},
): Promise<StoredThreadPlan> {
  return runStoreWrite(projectId, async () => {
    const dir = threadDir(projectId, threadId)
    const current = requireCurrentPlan(dir, threadId, planId, expectedRevision)
    if (current.meta.status !== 'draft') throw new Error('No approvable draft plan')
    if (current.contentHash !== expectedContentHash) throw new Error('Plan revision changed')
    if (executionProfileId !== 'implementation') throw new Error('Unknown execution profile')
    const now = Date.now()
    const approval: PlanApproval = {
      planId,
      approvedRevision: expectedRevision,
      approvedAt: now,
      executionProfileId,
      contentHash: expectedContentHash,
    }
    return commitPlan(
      dir,
      {
        ...current,
        approval,
        meta: {
          ...current.meta,
          status: 'approved',
          updatedAt: now,
          approvedAt: now,
          approvedRevision: expectedRevision,
          executionProfileId,
          contentHash: expectedContentHash,
        },
      },
      'approve',
      options,
    )
  })
}

export function abandonThreadPlan(
  projectId: string,
  threadId: string,
  planId: string,
  revision: number,
  options: PlanWriteOptions = {},
): Promise<StoredThreadPlan> {
  return runStoreWrite(projectId, async () => {
    const dir = threadDir(projectId, threadId)
    const current = requireCurrentPlan(dir, threadId, planId, revision)
    return commitPlan(
      dir,
      { ...current, meta: { ...current.meta, status: 'abandoned', updatedAt: Date.now() } },
      'abandon',
      options,
    )
  })
}

export function reportThreadPlanCompletion(
  projectId: string,
  threadId: string,
  input: Omit<PlanCompletion, 'reportedAt'>,
): Promise<StoredThreadPlan> {
  return runStoreWrite(projectId, async () => {
    const dir = threadDir(projectId, threadId)
    const current = requireCurrentPlan(dir, threadId, input.planId, input.revision)
    if (current.meta.status !== 'approved' || current.approval?.contentHash !== input.contentHash)
      throw new Error('Completion requires the exact approved plan')
    const ids = planCriteria(current.body).map((criterion) => criterion.id)
    if (
      input.results.length !== ids.length ||
      new Set(input.results.map((result) => result.criterionId)).size !== ids.length ||
      input.results.some((result) => !ids.includes(result.criterionId) || !result.evidence.trim())
    )
      throw new Error('Report every criterion exactly once with evidence or a verification gap')
    const now = Date.now()
    return commitPlan(
      dir,
      {
        ...current,
        completion: { ...input, reportedAt: now },
        meta: { ...current.meta, updatedAt: now },
      },
      'report',
    )
  })
}

/** Ceiling on a thread-directory snapshot, so an export cannot exhaust memory. */
export const MAX_THREAD_DIRECTORY_BYTES = 512 * 1024 * 1024

export interface ThreadDirectoryFile {
  /** Path relative to the thread directory, POSIX-separated. */
  path: string
  data: Uint8Array
  modifiedAt: Date
}

/**
 * Snapshot every file in a thread's directory — meta, spine, OKF prose, blobs,
 * plans and nested subagents, exactly as they sit on disk. Backs the "export
 * the whole thread folder" download, which is a superset of the portable JSONL
 * export. Runs on the project's write queue so the snapshot cannot catch a save
 * mid-flight, and refuses anything over `MAX_THREAD_DIRECTORY_BYTES` rather
 * than pulling an unbounded amount of blob data into memory.
 */
export function readThreadDirectory(
  projectId: string,
  threadId: string,
): Promise<ThreadDirectoryFile[]> {
  return runSerialized(queueKey(projectId), async () => {
    const dir = threadDir(projectId, threadId)
    if (!existsSync(join(dir, META_FILE))) {
      throw new Error(`No stored thread directory for ${threadId}`)
    }
    const dirents = await fsPromises.readdir(dir, { withFileTypes: true, recursive: true })
    // `isFile()` reflects lstat, so a symlink is skipped rather than followed
    // out of the store.
    const paths = dirents
      .filter((dirent) => dirent.isFile())
      .map((dirent) => relative(dir, join(dirent.parentPath, dirent.name)).split(sep).join('/'))
      // The writer lease names this machine's process; an export must not carry it.
      .filter((path) => !isWriterLeasePath(path))
      .sort()
    const files: ThreadDirectoryFile[] = []
    let total = 0
    for (const path of paths) {
      const full = join(dir, path)
      assertStorePath(full)
      const handle = await fsPromises.open(full, constants.O_RDONLY | constants.O_NOFOLLOW)
      try {
        const stats = await handle.stat()
        total += stats.size
        if (total > MAX_THREAD_DIRECTORY_BYTES) {
          throw new Error('This thread is too large to export as an archive')
        }
        files.push({ path, data: await handle.readFile(), modifiedAt: stats.mtime })
      } finally {
        await handle.close()
      }
    }
    return files
  })
}

/**
 * Load provider history for a thread. Missing/corrupt/future-version → `[]`.
 *
 * A history that carries prompt images can be tens of megabytes, so the read is
 * asynchronous and the parse goes a message at a time, letting main run between
 * slices. Only the read holds the project's write queue: the parse works on the
 * bytes it got, and other writes to the project need not wait for it.
 */
export async function loadAgentHistory(projectId: string, threadId: string): Promise<LLMMessage[]> {
  const bytes = await runSerialized(queueKey(projectId), () => {
    recoverPendingHistoryEdit(projectId, threadId)
    return readBytesOrNull(agentHistoryPath(projectId, threadId))
  })
  if (bytes === null) return []
  return (await parseAgentHistoryBytes(bytes)) ?? []
}

/**
 * Atomically replace the provider-history snapshot for a thread: the new file
 * is written beside the old one and renamed over it, so a crash leaves either
 * version whole. The write is asynchronous and in pieces, so a large history
 * does not hold main for the whole serialize-and-write.
 */
export function saveAgentHistory(
  projectId: string,
  threadId: string,
  messages: readonly LLMMessage[],
): Promise<void> {
  // Images a tool produced (video frames) are regenerable from the paths its
  // text result names, so they never reach the sidecar — see
  // `stripToolResultImages` for why that matters to file size. The copy it
  // returns is taken now, so a caller that goes on to extend its array cannot
  // change what this save writes while it waits for the queue.
  const snapshot = stripToolResultImages(messages)
  return runSerialized(queueKey(projectId), async () => {
    const dir = threadDir(projectId, threadId)
    assertStorePath(dir)
    await fsPromises.mkdir(dir, { recursive: true })
    await atomicWriteFileAsync(join(dir, AGENT_HISTORY_FILE), agentHistoryFileChunks(snapshot))
  })
}

/**
 * Rewrite a thread's provider history in one operation of the project's write
 * queue, so nothing else writes it between the read and the write. Nothing for
 * a thread with none, or when `rewrite` returns what it was given; a history
 * that does not parse (which every reader treats as none) is removed.
 */
export function rewriteAgentHistory(
  projectId: string,
  threadId: string,
  rewrite: (messages: readonly LLMMessage[]) => LLMMessage[],
): Promise<void> {
  return runSerialized(queueKey(projectId), async () => {
    recoverPendingHistoryEdit(projectId, threadId)
    const path = agentHistoryPath(projectId, threadId)
    assertStorePath(path)
    const bytes = await readBytesOrNull(path)
    if (bytes === null) return
    const messages = await parseAgentHistoryBytes(bytes)
    if (messages === null) {
      await fsPromises.rm(path, { force: true })
      return
    }
    const rewritten = rewrite(messages)
    if (isDeepStrictEqual(rewritten, messages)) return
    await atomicWriteFileAsync(path, agentHistoryFileChunks(stripToolResultImages(rewritten)))
  })
}

/** Ordered human-steering evidence. These receipts never schedule work. */
export function appendUserSteeringReceipt(
  projectId: string,
  threadId: string,
  receipt: UserSteeringReceipt,
): Promise<void> {
  return runStoreWrite(projectId, async () => {
    const validated = userSteeringReceiptSchema.parse(receipt)
    const dir = threadDir(projectId, threadId)
    if (validated.state === 'applied') {
      const current = readMeta(dir)
      if (!current) throw new Error('Cannot settle steering for a missing thread.')
      // History is already durable. Remove the held item before publishing an
      // applied receipt, without depending on a connected renderer. Both writes
      // share the project queue, so an autosave cannot interleave here.
      const pendingMessages = (current.pendingMessages ?? []).filter(
        (item) => item.messageId !== validated.messageId,
      )
      atomicWriteFile(join(dir, META_FILE), `${JSON.stringify({ ...current, pendingMessages })}\n`)
      refreshCatalogLine(projectId, threadId)
    }
    await appendJsonlLine(join(dir, STEERING_RECEIPTS_FILE), JSON.stringify(validated))
  })
}

async function readUserSteeringReceipts(
  dir: string,
  skipInvalidLines = false,
): Promise<UserSteeringReceipt[]> {
  const raw = await readOrNull(join(dir, STEERING_RECEIPTS_FILE), true)
  if (raw === null) return []
  return raw
    .split('\n')
    .filter((line) => line.trim())
    .flatMap((line) => {
      const result = safeJsonParse(line, decodeWithSchema(userSteeringReceiptSchema))
      if (result === null) {
        if (skipInvalidLines) return []
        throw new Error('Cannot read the steering delivery receipts.')
      }
      return [result]
    })
}

/** Where a thread's steering delivery receipts live. */
const STEERING_RECEIPTS_FILE = 'user-steering.jsonl'

/**
 * The notes a turn has already delivered, or the error reading them hit.
 *
 * A metadata write reads this *before* it reads the `meta.json` it rewrites, so
 * nothing is awaited between that read and the write: another process writes
 * the same file (a turn host or turn worker settling the thread it runs), and
 * an await in between loses what it wrote, because the whole file is rewritten
 * from the copy read first. The error is raised only when the write actually
 * carries queued notes, as it was when this read came after the merge.
 */
async function appliedSteeringMessageIds(dir: string): Promise<ReadonlySet<string> | Error> {
  // A thread with no receipts at all has nothing to filter, and this check
  // keeps the common write free of an await altogether.
  if (!existsSync(join(dir, STEERING_RECEIPTS_FILE))) return new Set<string>()
  try {
    const receipts = await readUserSteeringReceipts(dir, true)
    return new Set(
      receipts.filter((receipt) => receipt.state === 'applied').map((receipt) => receipt.messageId),
    )
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error))
  }
}

/** A late renderer autosave must not resurrect an already delivered note. */
function withoutAppliedSteering(
  applied: ReadonlySet<string> | Error,
  meta: ThreadMeta,
): ThreadMeta {
  const { nativeSteeringRunId: _nativeSteeringRunId, ...durable } = meta
  if (!durable.pendingMessages?.length) return durable
  if (applied instanceof Error) throw applied
  return {
    ...durable,
    pendingMessages: durable.pendingMessages.filter((item) => !applied.has(item.messageId)),
  }
}

export function loadUserSteeringReceipts(
  projectId: string,
  threadId: string,
): Promise<UserSteeringReceipt[]> {
  return runSerialized(queueKey(projectId), () =>
    readUserSteeringReceipts(threadDir(projectId, threadId)),
  )
}

/**
 * Create a main-owned fork and its provider history as one fresh-target write.
 *
 * Unlike {@link saveAgentHistory}, this never targets an existing thread. The
 * invariant is what lets the renderer request a fork without gaining a general
 * provider-history replacement capability: even a compromised renderer can
 * only create a new conversation, never rewrite the context of one that
 * already owns approvals, automation state, or an accepted prompt.
 */
export function createThreadWithAgentHistory(
  projectId: string,
  thread: Thread,
  messages: LLMMessage[],
  sourceSnapshots: readonly Thread[] = [],
  providerSource?: { threadId: string; history: readonly LLMMessage[] },
): Promise<void> {
  return runStoreWrite(projectId, async () => {
    for (const snapshot of sourceSnapshots) {
      if (activeHistoryMutations.has(historyMutationKey(projectId, snapshot.id))) {
        throw new Error('Fork source history is currently being edited')
      }
      const current = await readThread(projectId, snapshot.id)
      if (!current || !isDeepStrictEqual(current, snapshot)) {
        throw new Error('Fork source changed while its history was being copied')
      }
    }
    if (providerSource !== undefined) {
      const raw = safeRead(agentHistoryPath(projectId, providerSource.threadId))
      const current = raw === null ? [] : (parseAgentHistoryFile(raw) ?? [])
      if (!isDeepStrictEqual(current, providerSource.history)) {
        throw new Error('Fork source provider history changed while it was being copied')
      }
    }
    const dir = threadDir(projectId, thread.id)
    if (existsSync(dir)) throw new Error('Fork target storage already exists')
    const durable = writeThread(projectId, thread)
    writeAgentHistorySnapshot(projectId, thread.id, messages)
    upsertCatalogEntry(projectId, durable)
  })
}

/** Load the latest durable machine-continuation epoch for a thread. */
export function loadAgentTurnEpoch(
  projectId: string,
  threadId: string,
): Promise<AgentTurnEpoch | null> {
  return runSerialized(queueKey(projectId), () => {
    const raw = safeRead(agentEpochPath(projectId, threadId))
    if (raw === null) return null
    try {
      const value = parseJsonUnknown(raw)
      if (!isRecord(value)) return null
      const turnTreeId = value['turnTreeId']
      const continuationUsed = value['continuationUsed']
      if (
        typeof turnTreeId !== 'string' ||
        turnTreeId.length === 0 ||
        typeof continuationUsed !== 'number' ||
        !Number.isInteger(continuationUsed) ||
        continuationUsed < 0
      ) {
        return null
      }
      return { turnTreeId, continuationUsed }
    } catch {
      return null
    }
  })
}

/** Persist the current turn-tree epoch before machine work can rely on it. */
export function saveAgentTurnEpoch(
  projectId: string,
  threadId: string,
  epoch: AgentTurnEpoch,
): Promise<void> {
  return runSerialized(queueKey(projectId), () => {
    const dir = threadDir(projectId, threadId)
    if (readMeta(dir) === null) return
    atomicWriteFile(join(dir, AGENT_EPOCH_FILE), `${JSON.stringify(epoch)}\n`)
  })
}

/** Remove the provider-history sidecar (clear-history / fresh resume). */
export function clearAgentHistory(projectId: string, threadId: string): Promise<void> {
  return runSerialized(queueKey(projectId), () => {
    for (const path of [
      agentHistoryPath(projectId, threadId),
      agentEpochPath(projectId, threadId),
    ]) {
      if (!existsSync(path)) continue
      try {
        unlinkSync(path)
      } catch {
        // Best-effort: a missing file is the desired end state.
      }
    }
  })
}

/** Remove only the machine-continuation epoch after transcript reconstruction. */
export function clearAgentTurnEpoch(projectId: string, threadId: string): Promise<void> {
  return runSerialized(queueKey(projectId), () => {
    const path = agentEpochPath(projectId, threadId)
    if (!existsSync(path)) return
    try {
      unlinkSync(path)
    } catch {
      // Best-effort: a missing file is the desired end state.
    }
  })
}

/** True when an `agent-history.json` sidecar already exists for the thread. */
export function agentHistoryExists(projectId: string, threadId: string): Promise<boolean> {
  return runSerialized(queueKey(projectId), () => existsSync(agentHistoryPath(projectId, threadId)))
}

/**
 * Require every selected stored user identity to have reached accepted state.
 * Legacy user messages without a lifecycle line are conservatively accepted;
 * an explicit `unaccepted` line is never eligible for main-owned fork copying.
 */
export function assertAcceptedUserMessageIds(
  projectId: string,
  threadId: string,
  messageIds: readonly string[],
): Promise<void> {
  return runSerialized(queueKey(projectId), () => {
    const dir = threadDir(projectId, threadId)
    if (readMeta(dir) === null) throw new Error('Fork source thread does not exist')
    const entries = parseSpineEntries(readSpineForDeletionGuard(dir))
    const known = messageIdsFromSpine(serializeSpineEntries(entries))
    const storedUsers = new Set(
      entries
        .filter((entry) => entry.line?.type === 'message' && entry.line.role === 'user')
        .map((entry) => entry.line?.id)
        .filter(isDefined),
    )
    for (const messageId of messageIds) {
      if (!storedUsers.has(messageId) || known.userStates.get(messageId) === 'unaccepted') {
        throw new Error('A fork can copy only accepted user messages')
      }
    }
  })
}

/** Load the last successful restore point without trusting corrupt or future records. */
export function loadSessionBackupBinding(
  projectId: string,
  threadId: string,
): SessionBackupBinding | null {
  const raw = safeRead(join(threadDir(projectId, threadId), 'session-backup.json'))
  return raw === null ? null : safeJsonParse(raw, decodeWithSchema(sessionBackupBindingSchema))
}

/** Keep the live owner and its cache aligned with the serialized durable write. */
export interface SessionBackupBindingMutation {
  canCommit: () => boolean
  didCommit: () => void
}

/** Save only after the Git snapshot exists, using the store's containment and atomic writer. */
export function saveSessionBackupBinding(
  projectId: string,
  threadId: string,
  binding: SessionBackupBinding,
  mutation?: SessionBackupBindingMutation,
): Promise<boolean> {
  return runSerialized(queueKey(projectId), () => {
    if (mutation && !mutation.canCommit()) return false
    const dir = threadDir(projectId, threadId)
    mkdirSync(dir, { recursive: true })
    atomicWriteFile(join(dir, 'session-backup.json'), `${JSON.stringify(binding)}\n`, 0o600)
    mutation?.didCommit()
    return true
  })
}

/** Retire an obsolete pointer before editing a checkout whose Git baseline is clean. */
export function clearSessionBackupBinding(
  projectId: string,
  threadId: string,
  expected?: SessionBackupBinding,
  mutation?: SessionBackupBindingMutation,
): Promise<boolean> {
  return runSerialized(queueKey(projectId), () => {
    if (mutation && !mutation.canCommit()) return false
    if (expected) {
      const current = loadSessionBackupBinding(projectId, threadId)
      if (
        current?.root !== expected.root ||
        current.backup.ref !== expected.backup.ref ||
        current.backup.createdAt !== expected.backup.createdAt
      )
        return false
    }
    rmSync(join(threadDir(projectId, threadId), 'session-backup.json'), { force: true })
    mutation?.didCommit()
    return true
  })
}

// --- External ACP session sidecar -------------------------------------------

function acpSessionBindingPath(projectId: string, threadId: string): string {
  return join(threadDir(projectId, threadId), ACP_SESSION_FILE)
}

/**
 * Load an exact external-agent binding. Missing, corrupt, unknown-version, or
 * structurally invalid files fail closed to `null`; callers then require a new
 * session or explicit recovery rather than guessing from `session/list`.
 */
export function loadAcpSessionBinding(
  projectId: string,
  threadId: string,
): Promise<AcpSessionBinding | null> {
  return runSerialized(queueKey(projectId), () => {
    const raw = safeRead(acpSessionBindingPath(projectId, threadId))
    if (raw === null) return null
    return safeJsonParse(raw, decodeWithSchema(acpSessionBindingSchema))
  })
}

/** Atomically persist a private exact-session binding before the first prompt. */
export function saveAcpSessionBinding(
  projectId: string,
  threadId: string,
  binding: AcpSessionBinding,
): Promise<void> {
  return runSerialized(queueKey(projectId), () => {
    const dir = threadDir(projectId, threadId)
    mkdirSync(dir, { recursive: true })
    atomicWriteFile(join(dir, ACP_SESSION_FILE), `${JSON.stringify(binding)}\n`, 0o600)
  })
}

/** Remove a confirmed-stale or explicitly abandoned external ACP binding. */
export function clearAcpSessionBinding(projectId: string, threadId: string): Promise<void> {
  return runSerialized(queueKey(projectId), () => {
    const path = acpSessionBindingPath(projectId, threadId)
    if (!existsSync(path)) return
    try {
      unlinkSync(path)
    } catch {
      // Best-effort: a missing file is the desired end state.
    }
  })
}

/**
 * Project store ids that own a thread directory for `threadId` (have
 * `meta.json`). Used by the #993 legacy `llm-history:*` migration to resolve
 * exactly one owner before writing a sidecar.
 */
export function findThreadOwners(threadId: string): Promise<string[]> {
  return runSerialized('thread-store:owners', () => {
    const owners: string[] = []
    for (const projectId of listProjectStoreIds()) {
      if (existsSync(join(threadDir(projectId, threadId), META_FILE))) {
        owners.push(projectId)
      }
    }
    return owners
  })
}

/**
 * Catalog entries for a project, newest first, optionally filtered by a query.
 * Each hit carries its absolute `events.jsonl` path (resolved here, not stored)
 * so the `@`-thread picker can hand the agent an absolute reference.
 */
export function loadProjectCatalog(projectId: string, query?: string): Promise<ThreadCatalogHit[]> {
  return runSerialized(queueKey(projectId), () => {
    const map = ensureCatalogMap(projectId)
    const entries = [...map.values()].sort((a, b) => b.updatedAt - a.updatedAt)
    const terms = (query ?? '').trim().toLowerCase().split(/\s+/).filter(Boolean)
    const matched =
      terms.length === 0
        ? entries
        : entries.filter((e) => {
            const haystack = `${e.title}\n${e.digest}`.toLowerCase()
            // PR keys are `owner/repo#number`: a bare `2262`, a `#2262`, and a
            // full `owner/repo#2262` all reach the same key, with a numeric term
            // pinned to the whole number so `2262` does not also find #22620.
            const keys = e.prRefs.map(githubPrKey)
            return terms.every(
              (term) =>
                haystack.includes(term) || keys.some((key) => githubPrKeyMatchesTerm(key, term)),
            )
          })
    return matched.map((e) => ({
      ...e,
      spinePath: join(threadDir(projectId, e.path), EVENTS_FILE),
    }))
  })
}

/**
 * Store directories with threads but no matching project entry — the invisible
 * orphans from issue #997. `knownProjectIds` are the ids currently in config; a
 * store id not among them (and holding at least one thread) is surfaced so it
 * can be re-attached. Empty stores are skipped (nothing to recover).
 *
 * Each row carries a few recent titles from the store catalog so the sidebar can
 * show what would be recovered instead of only a bare count.
 */
export function listOrphanProjectStores(knownProjectIds: string[]): Promise<OrphanProjectStore[]> {
  const known = new Set(knownProjectIds)
  return runSerialized('thread-store:orphans', () => {
    const orphans: OrphanProjectStore[] = []
    for (const id of listProjectStoreIds()) {
      if (known.has(id)) continue
      const threadCount = countThreadDirs(id)
      if (threadCount === 0) continue
      const entries = [...ensureCatalogMap(id).values()].sort((a, b) => b.updatedAt - a.updatedAt)
      const sampleTitles = entries
        .map((entry) => entry.title.trim())
        .filter((title) => title.length > 0)
        .slice(0, 3)
      orphans.push({
        id,
        threadCount,
        sampleTitles,
        updatedAt: entries[0]?.updatedAt ?? null,
      })
    }
    orphans.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || a.id.localeCompare(b.id))
    return orphans
  })
}

/**
 * Load every transcript across configured projects for whole-history callers.
 *
 * Must go through {@link loadProjectThreads} (the per-project write queue), not
 * {@link readProjectThreads} directly: once reads are async and yield to the
 * event loop, an unqueued load can interleave with `saveProjectThread` and
 * observe a torn thread directory.
 */
export async function loadAllProjectThreads(): Promise<Thread[]> {
  const threads: Thread[] = []
  for (const projectId of configuredProjectIds()) {
    threads.push(...(await loadProjectThreads(projectId)))
  }
  return threads
}

/**
 * Load every thread's metadata across configured projects, without folding any
 * transcript bodies. Usage summaries consume only `thread.usage`, so paying for
 * messages, tool results, and blobs here would make opening Usage scale with
 * unrelated conversation history and let one corrupt body hide valid totals.
 */
export async function loadAllProjectThreadMetas(): Promise<Thread[]> {
  const threads: Thread[] = []
  for (const projectId of configuredProjectIds()) {
    threads.push(...(await loadProjectThreadMetas(projectId)))
  }
  return threads
}

function configuredProjectIds(): string[] {
  return threadStoreEnvironment().listProjectIds()
}
