import { isAbsolute } from 'node:path'
import { z } from 'zod'
import { decodeWithSchema, safeJsonParse } from '@shared/safe-json.ts'
import { GITHUB_REPO_PATH } from '../services/security/scoped-network-env.ts'

export const PORT_BINDING_REQUEST_ENV = 'COPSE_PORT_BINDING_REQUEST'

/**
 * A public host a per-command network scope may open: a DNS name, optionally one
 * leading `*.` wildcard label. Never loopback, an IP literal or a bare label, so a
 * scoped command cannot reach a local service through this policy.
 */
export const SCOPED_NETWORK_DOMAIN =
  /^(?:\*\.)?(?!localhost$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.[a-z][a-z0-9-]*[a-z0-9]$/

// Main builds this exact workspace policy while it still has the validated
// worktree registration and active thread's read-root ledger. The worker may
// accept only two network overlays across the process boundary: loopback with
// binding (an approved dev server), or a short list of public hosts without
// binding (one network-scoped command, `network-scoped-shell.ts`).
const loopbackNetworkSchema = z.object({
  allowedDomains: z.array(z.enum(['localhost', '127.0.0.1', '::1'])),
  deniedDomains: z.array(z.string()),
  allowLocalBinding: z.literal(true),
})
const scopedNetworkSchema = z.object({
  allowedDomains: z.array(z.string().regex(SCOPED_NETWORK_DOMAIN)).min(1).max(8),
  deniedDomains: z.array(z.string()),
  allowLocalBinding: z.literal(false),
})
const overlaySchema = z
  .object({
    network: z.union([loopbackNetworkSchema, scopedNetworkSchema]),
    /**
     * macOS only: let the command reach trustd, which Go programs (`gh`) need to
     * verify TLS certificates. Accepted only with a scoped public-host network,
     * never with loopback binding.
     */
    enableWeakerNetworkIsolation: z.literal(true).optional(),
    filesystem: z.object({
      denyRead: z.array(z.string()),
      allowRead: z.array(z.string()),
      allowWrite: z.array(z.string()),
      denyWrite: z.array(z.string()),
      allowGitConfig: z.boolean(),
    }),
  })
  .refine(
    (overlay) =>
      overlay.enableWeakerNetworkIsolation !== true || !overlay.network.allowLocalBinding,
    { message: 'trust evaluation is only for a scoped public-host network' },
  )

/** Only Main's gate and token resolver populate this separate authority field.
 * The generic caller env can never opt into credential preservation. */
export const scopedGitSchema = z
  .object({
    githubToken: z.string().min(1).max(16_384).nullable(),
    disableGitHooks: z.boolean(),
    hooksPath: z.string().refine(isAbsolute).nullable(),
    usesGh: z.boolean(),
    /** For a push: the github.com `owner/repo` paths the token may be given for. */
    githubRepos: z.array(z.string().regex(GITHUB_REPO_PATH)).max(32),
  })
  .strict()
export type ScopedGitRequest = z.infer<typeof scopedGitSchema>
const githubCredentialDomains = new Set(['github.com', 'api.github.com', '*.githubusercontent.com'])

const requestSchema = z
  .object({
    command: z.string().min(1),
    cwd: z.string().refine(isAbsolute),
    // Selected by main with its thread identity, never from the command's env.
    tmpDir: z.string().refine(isAbsolute),
    env: z.record(z.string(), z.string()).optional(),
    overlay: overlaySchema,
    scopedGit: scopedGitSchema.optional(),
    violationId: z.string().optional(),
    /** A foreground command: give it EOF on stdin instead of a held-open pipe. */
    closeStdin: z.boolean().optional(),
  })
  .refine(
    (request) => {
      const git = request.scopedGit
      if (!git) return true
      const network = request.overlay.network
      if (network.allowLocalBinding) return false
      if (!git.disableGitHooks && git.hooksPath === null) return false
      if (git.usesGh && !git.disableGitHooks) return false
      // Only a push names repositories, and a push carrying the token must.
      if (git.disableGitHooks && git.githubRepos.length > 0) return false
      if (!git.disableGitHooks && git.githubToken !== null && git.githubRepos.length === 0)
        return false
      if (git.githubToken !== null) {
        if (
          !network.allowedDomains.some((host) => host === 'github.com' || host === 'api.github.com')
        )
          return false
        if (!network.allowedDomains.every((host) => githubCredentialDomains.has(host))) return false
      }
      return true
    },
    { message: 'scoped Git credentials require their dedicated validated network plan' },
  )

export type PortBindingRequest = z.infer<typeof requestSchema>

export function parsePortBindingRequest(raw: string): PortBindingRequest | null {
  return safeJsonParse(raw, decodeWithSchema(requestSchema))
}

const messageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('network-denial'), host: z.string(), port: z.number().optional() }),
  z.object({ type: z.literal('violations'), count: z.number().int().nonnegative() }),
])

export type PortBindingMessage = z.infer<typeof messageSchema>

export function parsePortBindingMessage(value: unknown): PortBindingMessage | null {
  const result = messageSchema.safeParse(value)
  return result.success ? result.data : null
}
