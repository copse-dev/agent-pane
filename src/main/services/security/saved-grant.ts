import { z } from 'zod'

/**
 * What an approval's remembered answer saves, named so another process can
 * save it. A turn in the turn host cannot save a grant itself: its write of
 * one is refused (`host-store-write-policy.ts`). So its gate names the grant
 * on the approval, and the app saves it where the user answered, offering it
 * in its own words (`turn-host/host-saved-grants.ts`).
 *
 * An in-process gate saves its own grant and this goes unread.
 */
export type SavedGrant =
  /** Every later task in this project may bind a loopback port (`project-port-grants.ts`). */
  | { kind: 'project-port-binding'; root: string }
  /** Every later request of this tool kind from this agent (`acp-permission-grants.ts`). */
  | {
      kind: 'acp-permission'
      agentId: string
      toolKind: string
      /** The SSH host the agent runs on, when not this computer. */
      remoteHostId?: string
    }

const text = z.string().min(1).max(4_096)

export const savedGrantSchema: z.ZodType<SavedGrant> = z.union([
  z.object({ kind: z.literal('project-port-binding'), root: text }).strict(),
  z
    .object({
      kind: z.literal('acp-permission'),
      agentId: text,
      toolKind: z.string().min(1).max(256),
      remoteHostId: text.optional(),
    })
    .strict()
    .transform(({ remoteHostId, ...grant }): SavedGrant =>
      remoteHostId === undefined ? grant : { ...grant, remoteHostId },
    ),
])
