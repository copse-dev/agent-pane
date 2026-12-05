import { expectArray, isRecord } from '@copse/std/unknown-value.ts'

/**
 * Thread fields only the main process may write.
 *
 * `remoteAgentLink` is the authorization anchor for remote-artifact image
 * downloads (docs/plans/sandboxed-artifact-image-downloads.md): main records it
 * when it launches or imports a cloud agent. A renderer-supplied value, or a
 * stale renderer copy sent as `undefined`, must never set or erase it.
 *
 * `worktree` belongs to main's checkout lifecycle. Renderer copies of prepare,
 * rename or completion results cannot allocate or revive a checkout through
 * create/autosave. Its policy choice, deferred allocation marker and resolved
 * branch are equally main-owned: renderer values must not steer a pending
 * automation back into the shared project checkout. Explicit native
 * restore/adopt/clear operations write directly.
 *
 * `importedSession` records which external session main imported a thread from;
 * the renderer must not be able to claim or forge that provenance.
 */
const MAIN_OWNED_THREAD_FIELDS: readonly string[] = [
  'remoteAgentLink',
  'cursorAgentIds',
  'worktree',
  'worktreeChoice',
  'deferredWorktree',
  'gitBranch',
  'automation',
  'importedSession',
]

/** Strip display projection provenance that only main may grant after review. */
export function withoutMainOwnedMessageFields(
  payload: Record<string, unknown>,
): Record<string, unknown> {
  const { promptRepresentation: _promptRepresentation, ...withoutRepresentation } = payload
  const attachmentValue = payload['attachments']
  if (!Array.isArray(attachmentValue)) return withoutRepresentation
  const attachments = expectArray(attachmentValue)
  return {
    ...withoutRepresentation,
    attachments: attachments.map((attachment) => {
      if (!isRecord(attachment)) return attachment
      const { projection: _projection, ...rendererFields } = attachment
      return rendererFields
    }),
  }
}

/** `payload` without the fields only main may write. */
export function withoutMainOwnedThreadFields(
  payload: Record<string, unknown>,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(payload).filter(([key]) => !MAIN_OWNED_THREAD_FIELDS.includes(key)),
  )
}

/** Renderer-created threads cannot mint projection provenance in first messages. */
export function withoutMainOwnedThreadCreateFields(
  payload: Record<string, unknown>,
): Record<string, unknown> {
  const rendererFields = withoutMainOwnedThreadFields(payload)
  const messageValue = rendererFields['messages']
  if (!Array.isArray(messageValue)) return rendererFields
  const messages = expectArray(messageValue)
  return {
    ...rendererFields,
    messages: messages.map((message) =>
      isRecord(message) ? withoutMainOwnedMessageFields(message) : message,
    ),
  }
}

/**
 * `patch` plus the renderer's `gitBranch` when main reads that same branch in
 * the thread's own checkout. The renderer binds a thread to the branch it saw
 * on its first message and follows a shell `git checkout`; dropping those
 * left the stored thread without its branch. Main checks the live checkout
 * instead of trusting the value, so a renderer still cannot name a branch
 * the thread is not on, nor erase the stored one.
 */
export async function withVerifiedGitBranch(
  payload: Record<string, unknown>,
  patch: Record<string, unknown>,
  readCheckoutBranch: () => Promise<string | null>,
): Promise<Record<string, unknown>> {
  const claimed = payload['gitBranch']
  if (typeof claimed !== 'string' || claimed.length === 0) return patch
  const live = await readCheckoutBranch().catch(() => null)
  return live === claimed ? { ...patch, gitBranch: claimed } : patch
}
