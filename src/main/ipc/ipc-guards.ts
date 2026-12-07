import type { BrowserWindow, IpcMainInvokeEvent, WebContents } from 'electron'
import { z } from 'zod'
import {
  MAX_FOLLOW_UP_OPEN_TODO_CHARS,
  MAX_FOLLOW_UP_OPEN_TODOS,
} from '@shared/follow-ups/types.ts'
import { ASK_USER_ANSWER_MAX_LENGTH } from '@copse/agent/ask-user-format.ts'
import { isTrustedAppFrame } from '../windows/app-frames.ts'
import { RENDERER_STORAGE_KEYS } from '@shared/storage-keys.ts'
import type { MachineAgentRunRequest } from '@shared/types/machine-dispatch.ts'
import type { ProtectedHumanTurnDisplay } from '@shared/types'
import type { SubthreadRunDelegation } from '@shared/thread-prompt.ts'
import type { VncDiscoveryHost, VncTarget } from '@shared/types/vnc.ts'

export class IpcValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'IpcValidationError'
  }
}

/** A request scoped to one project may act only on the project open in its window. */
export function projectIsActiveForSender(
  activeProjectId: string | null,
  requestedProjectId: string,
): boolean {
  return activeProjectId !== null && activeProjectId === requestedProjectId
}

type SenderWindow = Pick<BrowserWindow, 'isDestroyed'> & {
  readonly webContents: Pick<WebContents, 'mainFrame'>
}

export function assertMainFrameSender(
  event: Pick<IpcMainInvokeEvent, 'senderFrame'>,
  win: SenderWindow,
): void {
  if (isMainFrameSender(event, win)) return
  throw new IpcValidationError('Request rejected: it did not come from the app window')
}

/** Non-throwing sender gate for event-style IPC, which has no rejection promise. */
export function isMainFrameSender(
  event: Pick<IpcMainInvokeEvent, 'senderFrame'>,
  win: SenderWindow,
): boolean {
  const frame = event.senderFrame
  // Any main window's main frame, or a pane pop-out window we created — all
  // load our renderer; sub-frames and <webview> guests are still rejected.
  // `win` is the boot-time window the handlers were registered with. It can be
  // closed while another main window stays open, and Electron throws on
  // reading `webContents` after destroy, so consult the registry first and
  // only touch `win` while it is alive.
  return isTrustedAppFrame(frame) || (!win.isDestroyed() && frame === win.webContents.mainFrame)
}

/** Utility replies belong to one live window's main frame, not all app windows. */
export function isWindowMainFrameSender(
  event: { sender: Pick<WebContents, 'mainFrame'>; senderFrame: IpcMainInvokeEvent['senderFrame'] },
  win: SenderWindow | null,
): boolean {
  if (!win || win.isDestroyed()) return false
  const contents = win.webContents
  return (
    event.senderFrame != null &&
    event.sender === contents &&
    event.senderFrame === contents.mainFrame
  )
}

export function parseIpcArgs<T extends z.ZodType>(schema: T, args: unknown[]): z.infer<T> {
  const parsed = schema.safeParse(args.length === 1 ? args[0] : args)
  if (!parsed.success) {
    throw new IpcValidationError(parsed.error.message)
  }
  return parsed.data
}

/** One bounded array payload, not a tuple around that payload. */
export function parseAcpAuthStatusArgs(args: unknown[]): string[] {
  return parseIpcArgs(z.array(z.string().min(1).max(128)).max(32), args)
}

const zPortNumber = z.number().int().min(1).max(65535)

export const vncTargetSchema: z.ZodType<VncTarget> = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('loopback'), port: zPortNumber }),
  z.object({
    kind: z.literal('ssh'),
    hostId: z.string().regex(/^[\w.-]{1,128}$/),
    remotePort: zPortNumber,
    display: z.string().max(128).optional(),
  }),
  z.object({
    kind: z.literal('network'),
    host: z
      .string()
      .trim()
      .min(1)
      .max(253)
      .regex(/^[\w.:%-]+$/),
    port: zPortNumber,
    confirmedUnencrypted: z.literal(true),
  }),
])

export const vncDiscoveryHostSchema: z.ZodType<VncDiscoveryHost> = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('local') }),
  z.object({ kind: z.literal('ssh'), hostId: z.string().regex(/^[\w.-]{1,128}$/) }),
])

/** Decode the single positional argument accepted by `ports:kill`. */
export function parsePortKillArgs(args: unknown[]): number {
  return parseIpcArgs(zPortNumber, args)
}

export const zNonEmptyString = z.string().min(1)
/** A Git branch name handed to `git switch` or used as a worktree base. */
export const zGitBranchName = z.string().min(1).max(256)
export const zPathString = z.string().max(4096)
export const zSessionId = z.uuid()

// Thread ids name on-disk directories and historically composed electron-store
// keys (`llm-history:${threadId}`); keep them charset/length-safe to avoid
// path/key injection.
export const zThreadId = z.string().regex(/^[\w-]{1,128}$/)

// An outbound URL the main process will fetch (e.g. a local LM Studio server).
// Restrict to http(s) to deny file:/other schemes used as an SSRF/exfil sink.
export const zHttpUrl = z
  .url()
  .max(2048)
  .refine((u) => u.startsWith('http://') || u.startsWith('https://'), {
    message: 'URL must be http or https',
  })

// Optional provider API key — bounded so a malformed/oversized value is rejected
// before it reaches the outbound request.
export const zOptionalApiKey = z.string().max(4096).optional()

// LM Studio model identifier — a bounded non-empty string.
export const zModelId = z.string().min(1).max(256)

// MCP server name — a bounded non-empty string.
export const zMcpServerName = z.string().min(1).max(256)

export const lmStudioTestSchema = z.tuple([zHttpUrl, zOptionalApiKey])
export const lmStudioDetectSchema = z.tuple([zHttpUrl.optional(), zOptionalApiKey])
export const lmStudioDownloadSchema = z.tuple([zModelId, zHttpUrl.optional(), zOptionalApiKey])
export const lmStudioDownloadStatusSchema = z.tuple([
  z.string().min(1).max(256),
  zHttpUrl.optional(),
  zOptionalApiKey,
])

export const estimateContextPayloadSchema = z.object({
  draftText: z.string().optional(),
  invokedSkills: z.array(z.string()).optional(),
  invokedAgent: z.string().optional(),
  imageCount: z.number().optional(),
  model: z.string().optional(),
})

export const retryReviewPayloadSchema = z.object({
  workingBrief: z.string().max(8192).optional(),
  model: z.string().max(256).optional(),
})

/**
 * A finding the renderer asks to dismiss: the reviewer's content-derived id
 * plus the path, claim and class the knowledge note is titled and tagged with.
 * Bounded so a compromised renderer cannot stuff the note store.
 */
export const reviewDismissalSchema = z.object({
  findingId: z.string().regex(/^[0-9a-f]{16}$/),
  path: z.string().min(1).max(1024),
  claim: z.string().min(1).max(2000),
  class: z.string().min(1).max(64),
})

export const reviewFindingIdSchema = z.string().regex(/^[0-9a-f]{16}$/)

export const followUpContextSchema = z.object({
  userMessage: z.string(),
  assistantMessage: z.string(),
  toolNames: z.array(z.string()),
  // Open task-plan item contents at turn end; bounded so a runaway plan cannot
  // balloon the IPC payload or the suggestion prompts built from it.
  openTodos: z
    .array(z.string().min(1).max(MAX_FOLLOW_UP_OPEN_TODO_CHARS))
    .max(MAX_FOLLOW_UP_OPEN_TODOS)
    .optional(),
})

/**
 * `gh:create-pr-for-thread` request: the "Create PR" dialog's title, body and
 * draft flag, nothing more. Every field reaches `gh pr create` as an argument,
 * so the shape is pinned and bounded rather than forwarded — and the target
 * (owner/repo) and branches (head/base) are not accepted at all. The channel
 * has a native approval gate, and the main process resolves those from the thread's
 * own checkout; a compromised renderer must not be able to point a create at a
 * different repository. The agent tool's wider `PrCreateRequest` stays on the
 * tool path, where explicit targets are the point.
 */
export const zPrComposerCreateRequest = z.object({
  title: z.string().trim().min(1).max(300),
  body: z.string().max(20_000).optional(),
  draft: z.boolean().optional(),
})

/**
 * `hooks:test` request (G2 dry-run tester). The renderer echoes back a
 * discovered hook's identity from Sources. This only pins the shape: the
 * handler resolves the identity against main-process hook discovery and spawns
 * what discovery surfaced, so a compromised renderer cannot name an arbitrary
 * command or cwd. `sandbox` is deliberately absent — a renderer-sent
 * `sandbox: false` is stripped; the escape comes from the discovered hook.
 */
export const zHookTestRequest = z.object({
  family: z.enum(['cursor', 'claude', 'copse']),
  event: z.string().min(1).max(256),
  command: z.string().min(1).max(8192),
  source: z.string().max(4096),
  scope: z.enum(['user', 'project']),
})

/**
 * A spine `hook_run` id (`hooks:run-detail`). Recorded ids are UUIDs, but seeded
 * fixtures and older records use plain slugs — pin the character class rather
 * than the UUID shape, which is enough to keep an id from becoming a path.
 */
export const zHookRunId = z.string().regex(/^[\w-]{1,128}$/)

export const INDEX_QUERY_PATTERN = /^[\w.\-/+$@ ]{0,128}$/

export function isIndexQueryPattern(pattern: string): boolean {
  return INDEX_QUERY_PATTERN.test(pattern)
}

export const MAX_FS_WRITE_BYTES = 16 * 1024 * 1024

export function assertFsWriteContent(content: string): void {
  if (Buffer.byteLength(content, 'utf8') > MAX_FS_WRITE_BYTES) {
    throw new IpcValidationError('File content exceeds size limit')
  }
}

// Derived from the shared list rather than restated here: a renderer key that is
// not in the allowlist fails at runtime during boot, not in any renderer test
// (see src/shared/storage-keys.ts).
const STORAGE_KEY = z.enum(RENDERER_STORAGE_KEYS)

export const zProjectId = z.string().regex(/^[\w-]{1,128}$/)

const transcriptAttachmentSchema = z.object({
  kind: z.enum(['paste', 'file', 'thread', 'shell', 'video', 'archive']),
  label: z.string().max(1_024),
  placement: z.literal('inline').optional(),
  content: z.string().max(1_000_000).optional(),
  path: z.string().max(16_384).optional(),
})

const machineAgentRunInputSchema = z.object({
  projectId: zProjectId,
  threadId: zThreadId,
  operationId: z.string().min(1).max(256),
  turnTreeId: z.string().min(1).max(256),
  payload: z.string().min(1).max(2_000_000),
  display: z.object({
    content: z.string().max(100_000),
    attachments: z.array(transcriptAttachmentSchema).max(10).optional(),
    startingCommit: z
      .string()
      .regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/)
      .optional(),
    dirty: z.boolean().optional(),
  }),
})

export const machineAgentRunSchema: z.ZodType<MachineAgentRunRequest> =
  machineAgentRunInputSchema.transform((request): MachineAgentRunRequest => ({
    projectId: request.projectId,
    threadId: request.threadId,
    operationId: request.operationId,
    turnTreeId: request.turnTreeId,
    payload: request.payload,
    display: {
      content: request.display.content,
      ...(request.display.attachments !== undefined
        ? {
            attachments: request.display.attachments.map((attachment) => ({
              kind: attachment.kind,
              label: attachment.label,
              ...(attachment.placement !== undefined ? { placement: attachment.placement } : {}),
              ...(attachment.content !== undefined ? { content: attachment.content } : {}),
              ...(attachment.path !== undefined ? { path: attachment.path } : {}),
            })),
          }
        : {}),
      ...(request.display.startingCommit !== undefined
        ? { startingCommit: request.display.startingCommit }
        : {}),
      ...(request.display.dirty !== undefined ? { dirty: request.display.dirty } : {}),
    },
  }))

/** `agent:run`'s optional marker that the run is a parent's delegated subthread prompt. */
export const subthreadRunDelegationSchema: z.ZodType<SubthreadRunDelegation> = z
  .strictObject({
    parentThreadId: zThreadId,
    promptGrantId: z.uuid().optional(),
  })
  .transform(({ parentThreadId, promptGrantId }): SubthreadRunDelegation => ({
    parentThreadId,
    ...(promptGrantId !== undefined ? { promptGrantId } : {}),
  }))

const imageDataUrlSchema = z
  .string()
  .max(12 * 1024 * 1024)
  .regex(/^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/]*={0,2}$/)

const protectedDisplayAttachmentSchema = z.strictObject({
  kind: z.enum(['paste', 'file', 'thread', 'shell', 'video', 'archive']),
  label: z.string(),
  placement: z.literal('inline').optional(),
  content: z.string().optional(),
  path: z.string().optional(),
})

/** Untrusted hint used only to reconcile an optimistic user bubble after review. */
const protectedHumanTurnDisplayInputSchema = z
  .strictObject({
    messageId: z.string().min(1).max(200).optional(),
    snapshot: z
      .strictObject({
        content: z.string(),
        attachments: z.array(protectedDisplayAttachmentSchema).optional(),
      })
      .optional(),
  })
  .optional()

export const protectedHumanTurnDisplaySchema: z.ZodType<ProtectedHumanTurnDisplay | undefined> =
  protectedHumanTurnDisplayInputSchema.transform(
    (display): ProtectedHumanTurnDisplay | undefined =>
      display
        ? {
            ...(display.messageId !== undefined ? { messageId: display.messageId } : {}),
            ...(display.snapshot
              ? {
                  snapshot: {
                    content: display.snapshot.content,
                    ...(display.snapshot.attachments !== undefined
                      ? {
                          attachments: display.snapshot.attachments.map((attachment) => ({
                            kind: attachment.kind,
                            label: attachment.label,
                            ...(attachment.placement !== undefined
                              ? { placement: attachment.placement }
                              : {}),
                            ...(attachment.content !== undefined
                              ? { content: attachment.content }
                              : {}),
                            ...(attachment.path !== undefined ? { path: attachment.path } : {}),
                          })),
                        }
                      : {}),
                  },
                }
              : {}),
          }
        : undefined,
  )

export const mainWindowNavigationSchema = z.object({
  activeProjectId: zProjectId.nullable(),
  activeThreadId: zThreadId.nullable(),
})

export const describeImagesSchema = z.tuple([
  zProjectId,
  zThreadId,
  z.string().min(1).max(500),
  z.string().max(1_000_000),
  z.array(imageDataUrlSchema).min(1).max(5),
])

export function assertStorageKey(key: string): void {
  const parsed = STORAGE_KEY.safeParse(key)
  if (!parsed.success) {
    throw new IpcValidationError('Storage key not allowed')
  }
}

export const approvalOpenProtectedSchema = z.tuple([z.uuid()])

export const approvalRespondSchema = z.tuple([
  z.uuid(),
  z.boolean(),
  z.boolean().optional(),
  z.enum(['once', 'turn-tree']).optional(),
])

// Answer payload for a pending ask_user question: the request id plus one answer
// string per question, in order. Answers are bounded so a runaway/hostile
// renderer can't feed an unbounded blob back into the agent's context.
export const askRespondSchema = z.tuple([
  z.uuid(),
  z.array(z.string().max(ASK_USER_ANSWER_MAX_LENGTH)).max(10),
])

// Third element: remember the secret (OS-keyring-backed for a configured host,
// session-only otherwise). Always sent by preload so the tuple stays fixed-arity.
export const sshPromptRespondSchema = z.tuple([z.uuid(), z.string().max(8192), z.boolean()])

export const updatePromptRespondSchema = z.tuple([z.uuid(), z.number().int().min(-1).max(10)])

// The renderer's verdict on a close/quit it was asked to confirm: `true` lets
// the app go down, `false` keeps it up.
export const closeConfirmRespondSchema = z.tuple([z.uuid(), z.boolean()])

export const zSshHostId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/)

// Any provider key slug: built-in providers plus arbitrary user-added custom
// provider slugs (URL-safe, derived from a base-URL hostname). Not a Copse
// machine's cloud secret (`COPSE_MACHINES_KEY_PREFIX`), which only its own
// confirmed channel writes, and which must never be read, leased or replaced here.
export const keyProviderSchema = z.string().regex(/^(?!copse-machines-)[a-z0-9-]{1,64}$/)

// Model ids to resolve card links for. Bounded because the renderer batches a
// whole chart's worth, and each unknown id can cost a network probe.
export const modelCardIdsSchema = z.array(z.string().min(1).max(512)).max(128)

// Per-save consent for storing a key unencrypted when OS secure storage is
// unavailable. Defaults to no consent so the plaintext write is always opt-in.
export const setKeyOptionsSchema = z
  .object({ allowPlaintext: z.boolean().optional() })
  .optional()
  .transform((v) => ({ allowPlaintext: v?.allowPlaintext === true }))
