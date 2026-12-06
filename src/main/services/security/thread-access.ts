import { isAbsolute, join, relative, sep } from 'node:path'
import { threadAccessApproval } from '@shared/approval-copy.ts'
import { getActiveRunThread } from '../active-run-identity.ts'
import { currentThreadExecutionContext } from '../thread-execution-context-store.ts'
import { getSetting, updateSetting } from '../storage/settings.ts'

export type ThreadAccess = 'read' | 'send' | 'orchestrate'
const keys = {
  read: 'threadReadAccess',
  send: 'threadSendAccess',
  orchestrate: 'threadSubthreadAccess',
} as const
const revisions = new Map<string, number>()

export function hasThreadAccess(threadId: string | null, access: ThreadAccess): boolean {
  return threadId !== null && getSetting<string[]>(keys[access], []).includes(threadId)
}

export async function revokeThreadAccess(threadId: string, access: ThreadAccess): Promise<void> {
  const key = `${threadId}:${access}`
  revisions.set(key, (revisions.get(key) ?? 0) + 1)
  await updateSetting<string[]>(keys[access], [], (grants) =>
    grants.filter((id) => id !== threadId),
  )
}

/** The thread access an approval of this cause grants, if any. */
export function threadAccessFromCause(cause: string | undefined): ThreadAccess | null {
  switch (cause) {
    case 'thread-read-access':
      return 'read'
    case 'thread-send-access':
      return 'send'
    case 'thread-orchestration-access':
      return 'orchestrate'
    default:
      return null
  }
}

/**
 * Record a grant the user gave in this app's window for a thread whose turn
 * runs elsewhere (the turn host, `docs/plans/local-turn-worker.md` H6): that
 * process cannot save it, as no grant is taken from its writes.
 */
export async function grantThreadAccess(threadId: string, access: ThreadAccess): Promise<void> {
  await updateSetting<string[]>(keys[access], [], (grants) => [...new Set([...grants, threadId])])
}

export async function ensureThreadAccess(
  access: ThreadAccess,
  signal?: AbortSignal,
): Promise<boolean> {
  const threadId = getActiveRunThread()
  if (!threadId || signal?.aborted) return false
  if (hasThreadAccess(threadId, access)) return true
  const key = `${threadId}:${access}`
  const revision = revisions.get(key) ?? 0
  // The approval service coalesces prompts while tracking each caller's signal.
  // Sharing a Promise here would let one caller's cancellation deny its siblings.
  const { requestApproval } = await import('../approval.ts')
  const { approved } = await requestApproval(
    {
      ...threadAccessApproval(access),
      type: 'mcp',
      cause:
        access === 'read'
          ? 'thread-read-access'
          : access === 'send'
            ? 'thread-send-access'
            : 'thread-orchestration-access',
      scope: `thread-${access}`,
      subject: `thread-${access}-access`,
    },
    signal,
  )
  if (!approved || signal?.aborted || (revisions.get(key) ?? 0) !== revision) return false
  await updateSetting<string[]>(keys[access], [], (grants) =>
    signal?.aborted || (revisions.get(key) ?? 0) !== revision
      ? grants
      : [...new Set([...grants, threadId])],
  )
  return (
    !signal?.aborted && (revisions.get(key) ?? 0) === revision && hasThreadAccess(threadId, access)
  )
}

/**
 * Chat-store roots the active run may read. A follow-up also reads its declared parent.
 *
 * With no active run this is an app-owned operation (the user's terminal, the
 * fs server shared by every thread behind `ensureChatStoreRead`, git signing),
 * which keeps the whole store. An agent process must therefore never reach this
 * fallback: anything spawned outside the turn's async chain, such as an ACP
 * agent in its session host, resolves {@link chatReadRootsForThread} in the
 * main process and carries the answer instead.
 */
export function threadChatReadRoots(chatRoot: string): string[] {
  const threadId = getActiveRunThread()
  return threadId ? chatReadRootsForThread(threadId, chatRoot) : [chatRoot]
}

/**
 * Chat-store roots `threadId`'s agent may read: the whole store once the thread
 * holds read consent, otherwise its own transcript and a declared follow-up
 * parent. Those come from the turn's trusted execution context, so a caller
 * outside that turn (or naming another thread) without consent gets nothing.
 */
export function chatReadRootsForThread(threadId: string, chatRoot: string): string[] {
  if (hasThreadAccess(threadId, 'read')) return [chatRoot]
  const context = currentThreadExecutionContext()
  if (context?.threadId !== threadId) return []
  const own = join(chatRoot, context.projectId, context.threadId)
  return context.followUpParentThreadId
    ? [own, join(chatRoot, context.projectId, context.followUpParentThreadId)]
    : [own]
}

/** Own transcript and a declared follow-up parent remain readable; anything else needs consent. */
export function needsOtherThreadRead(path: string, chatRoot: string): boolean {
  const parts = relative(chatRoot, path).split(sep)
  if (parts[0] === '..' || isAbsolute(relative(chatRoot, path))) return false
  const context = currentThreadExecutionContext()
  return !(
    context &&
    context.threadId === getActiveRunThread() &&
    parts[0] === context.projectId &&
    (parts[1] === context.threadId ||
      (context.followUpParentThreadId !== undefined && parts[1] === context.followUpParentThreadId))
  )
}

export async function ensureChatStoreRead(path: string, chatRoot: string): Promise<void> {
  // Renderer browsing and store persistence are human/app operations, not agent reads.
  if (!getActiveRunThread() || !needsOtherThreadRead(path, chatRoot)) return
  if (!(await ensureThreadAccess('read')))
    throw new Error('Read access to other threads was declined.')
}
