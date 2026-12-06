import type { HighRiskConfirmation } from '@shared/high-risk-confirm.ts'
import type { McpServerConfig } from '@shared/types/mcp.ts'
import {
  automationGrantConfirmation,
  enableMcpServerConfirmation,
  mobileControlConfirmation,
  projectMcpReloadConfirmation,
  userMcpServerConfirmation,
  type AutomationPermission,
} from './high-risk-confirmations.ts'

/** A question for the OS-owned native confirmation. */
export interface NativeConfirmation {
  title: string
  detail: string
  approveLabel?: string
}

/**
 * The one question a renderer-requested step asks. A high-risk step is asked
 * in Copse's own window, which then stands in for the ordinary native
 * confirmation so nothing is asked twice; `null` means the step asks nothing.
 */
export type ConfirmStep = { window: HighRiskConfirmation } | { native: NativeConfirmation } | null

/**
 * Reloading MCP servers. A trusted project whose MCP configuration changed
 * since it was approved would start new repository-supplied commands.
 */
export function mcpReloadStep(
  project: { root: string; configs: readonly McpServerConfig[] } | null,
  projectApproved: boolean,
): ConfirmStep {
  if (project && project.configs.length > 0 && !projectApproved) {
    return { window: projectMcpReloadConfirmation(project.root, project.configs) }
  }
  return {
    native: {
      title: 'Reload MCP servers?',
      detail: `Reloading can start commands from enabled user and trusted project MCP configuration.${project ? `\n\nProject: ${project.root}\nProject MCP configuration:\n${JSON.stringify(project.configs, null, 2)}` : ''}`,
    },
  }
}

/** Turning an MCP server on; turning one off asks nothing. */
export function mcpEnableStep(
  name: string,
  enabled: boolean,
  config: McpServerConfig | null | undefined,
): ConfirmStep {
  if (!enabled) return null
  const window = config ? enableMcpServerConfirmation(config) : null
  if (window) return { window }
  return {
    native: {
      title: 'Enable MCP server?',
      detail: `Enable ${name} and reload MCP servers? Enabled servers may run commands or access external services.`,
    },
  }
}

/** Saving a user MCP server. */
export function mcpSaveStep(input: Parameters<typeof userMcpServerConfirmation>[0]): ConfirmStep {
  const window = userMcpServerConfirmation(input)
  if (window) return { window }
  return {
    native: {
      title: 'Save MCP server?',
      detail: `Save and load this user MCP server configuration?\n\n${JSON.stringify(input, null, 2)}`,
      approveLabel: 'Save server',
    },
  }
}

/**
 * Saving an automation. One that gains a tool grant uses it unattended with no
 * prompt, so it is asked about in Copse's own window.
 */
export function automationSaveStep(
  reviewed: {
    name: string
    cron: string
    model: string
    prompt: string
    permissions: readonly AutomationPermission[]
    maxLiveWorktrees: number | string
    maxRunCostUsd?: number | null | undefined
  },
  before: readonly AutomationPermission[],
  project: { id: string; root: string | null },
): ConfirmStep {
  const { prompt, ...summary } = reviewed
  const window = automationGrantConfirmation(reviewed.name, before, reviewed.permissions, {
    project: project.root ?? project.id,
    cron: reviewed.cron,
    model: reviewed.model,
    prompt,
    maxLiveWorktrees: reviewed.maxLiveWorktrees,
    maxRunCostUsd: reviewed.maxRunCostUsd,
  })
  if (window) return { window }
  return {
    native: {
      title: 'Save automation?',
      detail: `Project: ${JSON.stringify(project.root)}\n\nThis automation may run unattended. Confirm its schedule, prompt, model, permissions and model allowance:\n\n${JSON.stringify(summary, null, 2)}\n\nPrompt:\n${prompt}`,
      approveLabel: 'Save automation',
    },
  }
}

/**
 * Saving a model provider. A new or changed endpoint receives prompts and the
 * provider's stored API key; other edits (models, pricing, label) do not.
 */
export function providerSaveStep(
  provider: { slug?: string | undefined; label?: string | undefined; baseUrl?: string | undefined },
  existing: { label?: string | undefined; baseUrl?: string | undefined } | null,
): ConfirmStep {
  const { baseUrl } = provider
  if (baseUrl !== undefined && baseUrl !== existing?.baseUrl) {
    return {
      window: {
        title: existing ? 'Send this provider’s requests somewhere new?' : 'Add a model provider?',
        summary:
          'Copse will send prompts, and any API key saved for this provider, to this address. Only continue if you trust it.',
        rows: [
          {
            label: 'Provider',
            value: provider.label ?? existing?.label ?? provider.slug ?? 'New provider',
          },
          existing?.baseUrl
            ? { label: 'Endpoint', value: baseUrl, previous: existing.baseUrl }
            : { label: 'Endpoint', value: baseUrl },
        ],
        approveLabel: 'Save provider',
      },
    }
  }
  return {
    native: {
      title: 'Save model provider?',
      detail: `Save this provider configuration? Requests to its endpoint may include prompts and its stored API key.\n\n${JSON.stringify(provider, null, 2)}`,
      approveLabel: 'Save provider',
    },
  }
}

/**
 * Changing a paired phone's access; control lets it send prompts and approve.
 * The phone is named from main's own device list, not from the renderer, and
 * an unknown id is not offered as a grant.
 */
export function mobileAccessStep(
  id: string,
  access: 'read' | 'control',
  device: { label: string } | undefined,
): ConfirmStep {
  if (!device) return null
  if (access === 'control') {
    return { window: mobileControlConfirmation(`${device.label} (${id})`) }
  }
  return {
    native: {
      title: 'Change mobile device access?',
      detail: `Give device ${id} ${access} access to Copse?`,
      approveLabel: 'Grant access',
    },
  }
}

/** Answering a phone's pairing request; denying asks nothing. */
export function mobilePairingStep(
  decision: 'read' | 'control' | 'deny',
  code: string,
  pairingId: string,
  rootTrusted: boolean | undefined,
): ConfirmStep {
  if (decision === 'deny') return null
  if (decision === 'control') return { window: mobileControlConfirmation('New phone', code) }
  return {
    native: {
      title: 'Pair mobile device?',
      detail: `Pairing code: ${code}\nDevice request: ${pairingId}\nAccess: ${decision}\nLocal root acknowledged: ${rootTrusted === true ? 'yes' : 'no'}`,
      approveLabel: 'Pair device',
    },
  }
}
