import type { ApprovalRequest } from '../approval.ts'
import { getAcpAgent } from '../acp/acp-agent-registry.ts'
import { permissionKindLabel } from '../acp/acp-approval-presentation.ts'
import { rememberAcpPermission } from '../acp/acp-permission-grants.ts'
import { rememberProjectPortBinding } from '../security/project-port-grants.ts'
import { savedGrantSchema, type SavedGrant } from '../security/saved-grant.ts'
import { projectPortBindingApproval } from '@shared/approval-copy.ts'

/**
 * Remembered grants for a turn host's approvals. The host's own write of a
 * grant is refused (`host-store-write-policy.ts`), so the app saves it where
 * the user answered, as it does a thread's access (`turn-host-launch.ts`).
 *
 * The host names the grant (`saved-grant.ts`); the app offers it in its own
 * words, built from that name alone, so the grant saved is the one the user
 * read, whatever else the host's prompt says.
 */

/** The fields of a prompt that offer to remember a grant. */
export type SavedGrantOffer = Pick<
  ApprovalRequest,
  'allowRemember' | 'rememberLabel' | 'approveLabel' | 'approveOnceLabel'
>

/** The grant a host's prompt names, when it names one this app knows. */
export function savedGrantOf(request: ApprovalRequest): SavedGrant | null {
  const parsed = savedGrantSchema.safeParse(request.savedGrant)
  return parsed.success ? parsed.data : null
}

/** How this app offers the grant; null when it offers none. */
export function savedGrantOffer(grant: SavedGrant): SavedGrantOffer | null {
  switch (grant.kind) {
    case 'project-port-binding': {
      const copy = projectPortBindingApproval(grant.root, '')
      return {
        allowRemember: true,
        rememberLabel: copy.rememberLabel,
        approveLabel: copy.approveLabel,
        approveOnceLabel: copy.approveOnceLabel,
      }
    }
    case 'acp-permission': {
      // A command is never remembered: each must reach the shell gate.
      if (grant.toolKind === 'execute') return null
      // Named as this app knows the agent, and only one it has enabled.
      const agent = getAcpAgent(grant.agentId)
      if (agent === null) return null
      return {
        allowRemember: true,
        rememberLabel: `Always allow ${agent.title} ${permissionKindLabel(grant.toolKind)}`,
      }
    }
  }
}

/** Save the grant to this app's profile, as the in-process gate would. */
export async function saveGrant(grant: SavedGrant): Promise<void> {
  switch (grant.kind) {
    case 'project-port-binding':
      await rememberProjectPortBinding(grant.root)
      return
    case 'acp-permission':
      await rememberAcpPermission(
        grant.agentId,
        grant.toolKind,
        grant.remoteHostId === undefined
          ? { kind: 'local' }
          : { kind: 'remote', hostId: grant.remoteHostId },
      )
      return
  }
}
