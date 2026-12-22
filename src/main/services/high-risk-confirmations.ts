import {
  lineList,
  type HighRiskConfirmation,
  type HighRiskConfirmRow,
} from '@shared/high-risk-confirm.ts'
import type { McpServerConfig } from '@shared/types/mcp.ts'
import { maskSecret } from './storage/high-risk-settings.ts'

/**
 * Text for the high-risk confirmations (`windows/high-risk-confirm.ts`). Each
 * builder takes values main already validated and returns plain words, never
 * JSON, so the window stays short and readable.
 */

function shellWord(word: string): string {
  return /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`
}

export function commandLine(command: string, args: readonly string[] = []): string {
  return [command, ...args].map(shellWord).join(' ')
}

function mcpServerLine(server: McpServerConfig): string {
  if (server.transport === 'http' || server.url !== undefined) return server.url ?? '(no address)'
  return commandLine(server.command ?? '', server.args ?? [])
}

/** An MCP server's environment, one masked `NAME=value` per line. */
function mcpEnvRow(label: string, server: McpServerConfig): HighRiskConfirmRow[] {
  const env = Object.entries(server.env ?? {}).sort(([a], [b]) => a.localeCompare(b))
  if (env.length === 0) return []
  return [
    {
      label,
      value: lineList(env.map(([key, value]) => `${key}=${maskSecret(key, value)}`)),
      multiline: true,
    },
  ]
}

/**
 * A repository-supplied MCP server as it will start: its command or address,
 * and the folder and environment it starts with, since both change what the
 * command does.
 */
function mcpServerRows(server: McpServerConfig): HighRiskConfirmRow[] {
  const rows: HighRiskConfirmRow[] = [
    { label: `MCP server “${server.name}”`, value: mcpServerLine(server) },
  ]
  if (server.cwd) rows.push({ label: `Folder for “${server.name}”`, value: server.cwd })
  return [...rows, ...mcpEnvRow(`Environment for “${server.name}”`, server)]
}

/**
 * Trusting a folder lets its MCP servers and hooks run with the user's access.
 * Hooks that opt out of the sandbox are listed, and without an active sandbox
 * the summary says the project's commands get full account access.
 */
export function workspaceTrustConfirmation(
  root: string,
  configs: readonly McpServerConfig[],
  hooks: readonly { event: string; command: string }[] = [],
  sandboxEnabled = true,
): HighRiskConfirmation {
  return {
    title: 'Trust this project?',
    summary: sandboxEnabled
      ? 'Copse will use its instructions and let its hooks and MCP servers run. Sandboxed commands can be approved automatically by your permissions. Only trust folders you know.'
      : 'Copse will use its instructions and let its hooks and MCP servers run with your full filesystem and network access, because no sandbox is active. Only trust folders you know.',
    rows: [
      { label: 'Folder', value: root },
      ...hooks.map((hook) => ({
        label: `Hook outside the sandbox (${hook.event})`,
        value: hook.command,
      })),
      ...configs.flatMap(mcpServerRows),
    ],
    approveLabel: 'Trust project',
  }
}

/** Reloading starts a trusted project's MCP servers that changed since approval. */
export function projectMcpReloadConfirmation(
  root: string,
  configs: readonly McpServerConfig[],
): HighRiskConfirmation {
  return {
    title: 'Start this project’s changed MCP servers?',
    summary:
      'The project’s MCP configuration changed since you approved it. These commands will run with your full account access.',
    rows: [{ label: 'Folder', value: root }, ...configs.flatMap(mcpServerRows)],
    approveLabel: 'Start servers',
  }
}

/**
 * Turning a saved stdio server back on starts its command, which may have been
 * saved before this window existed. A remote server needs no extra question.
 */
export function enableMcpServerConfirmation(server: McpServerConfig): HighRiskConfirmation | null {
  if (server.transport === 'http' || server.url !== undefined) return null
  const rows: HighRiskConfirmRow[] = [
    { label: 'Server', value: server.name },
    { label: 'Command', value: mcpServerLine(server) },
  ]
  if (server.cwd) rows.push({ label: 'Folder', value: server.cwd })
  rows.push(...mcpEnvRow('Environment', server))
  return {
    title: 'Start this MCP server?',
    summary:
      'Copse will start this command now and whenever MCP servers load. It runs with your full account access.',
    rows,
    approveLabel: 'Enable and start',
  }
}

interface SecretEntry {
  key: string
  value?: string | undefined
}

function secretLines(entries: readonly SecretEntry[]): string {
  return lineList(entries.map((entry) => `${entry.key}=${entry.value ?? '(saved value kept)'}`))
}

/**
 * A stdio server is a command Copse starts; an HTTP server that keeps a saved
 * header sends that secret to the (possibly new) address. Other HTTP servers
 * only receive tool calls and need no extra confirmation.
 */
export function userMcpServerConfirmation(
  input:
    | {
        transport: 'stdio'
        name: string
        command: string
        args: string[]
        cwd?: string | undefined
        env: SecretEntry[]
      }
    | { transport: 'http'; name: string; url: string; headers: SecretEntry[] },
): HighRiskConfirmation | null {
  if (input.transport === 'http') {
    const kept = input.headers.filter((header) => header.value === undefined)
    if (kept.length === 0) return null
    return {
      title: 'Send saved MCP credentials to this address?',
      summary: 'The saved header values below will be sent with every request to this server.',
      rows: [
        { label: 'Server', value: input.name },
        { label: 'Address', value: input.url },
        { label: 'Saved headers sent', value: kept.map((header) => header.key).join(', ') },
      ],
      approveLabel: 'Save server',
    }
  }
  const rows: HighRiskConfirmRow[] = [
    { label: 'Server', value: input.name },
    { label: 'Command', value: commandLine(input.command, input.args) },
  ]
  if (input.cwd) rows.push({ label: 'Folder', value: input.cwd })
  if (input.env.length > 0)
    rows.push({ label: 'Environment', value: secretLines(input.env), multiline: true })
  return {
    title: 'Run this MCP server?',
    summary:
      'Copse will start this command now and whenever MCP servers load. It runs with your full account access.',
    rows,
    approveLabel: 'Save and start',
  }
}

/** A terminal PTY is outside the sandbox; asked once per folder until Copse quits. */
export function unsandboxedTerminalConfirmation(
  root: string,
  options: { warning?: string | undefined; remembered?: boolean } = {},
): HighRiskConfirmation {
  const rows: HighRiskConfirmRow[] = [{ label: 'Folder', value: root }]
  if (options.warning) rows.push({ label: 'Warning', value: options.warning })
  return {
    title: 'Open a terminal outside the sandbox?',
    summary:
      options.remembered === false
        ? 'Commands in this terminal run with your full account access.'
        : 'Commands in this terminal run with your full account access. Copse asks once per folder until you quit.',
    rows,
    approveLabel: 'Open terminal',
  }
}

/** Build tooling runs project scripts outside the sandbox; asked once per checkout per run. */
export function hostToolingConfirmation(
  tool: 'app' | 'apple',
  action: string,
  root: string,
): HighRiskConfirmation {
  return {
    title:
      tool === 'apple' ? 'Run Xcode outside the sandbox?' : 'Run app tooling outside the sandbox?',
    summary:
      'Project build scripts may run with your full account access. Copse asks once per checkout until you quit.',
    rows: [
      { label: 'Action', value: action },
      { label: 'Checkout', value: root },
    ],
    approveLabel: 'Continue',
  }
}

export function alwaysAllowToolsConfirmation(toolIds: readonly string[]): HighRiskConfirmation {
  return {
    title: toolIds.length === 1 ? 'Always allow this tool?' : 'Always allow these tools?',
    summary: 'They will run without asking, in every thread, until you change this in Settings.',
    rows: [
      { label: toolIds.length === 1 ? 'Tool' : 'Tools', value: lineList(toolIds), multiline: true },
    ],
    approveLabel: 'Always allow',
  }
}

/** Text that may span lines, each line escaped, as a multiline row. */
function textRow(label: string, text: string): HighRiskConfirmRow {
  return { label, value: lineList(text.split(/\r?\n/)), multiline: true }
}

/**
 * Everything the in-app question showed, in the same order (warning, request,
 * details, scope note), so a lasting grant is never made on less than the
 * one-off answer would have shown.
 */
export function rememberedApprovalConfirmation(request: {
  title: string
  body?: string | undefined
  bodyAdvice?: string | undefined
  bodyMarkdown?: string | undefined
  bodyFooter?: string | undefined
  rememberSubject?: string | undefined
  rememberLabel?: string | undefined
}): HighRiskConfirmation {
  const rows: HighRiskConfirmRow[] = [
    {
      label: 'Allow from now on',
      value: request.rememberSubject ?? request.rememberLabel ?? request.title,
    },
  ]
  if (request.bodyAdvice) rows.push(textRow('Warning', request.bodyAdvice))
  if (request.body) rows.push(textRow('This request', request.body))
  if (request.bodyMarkdown) rows.push(textRow('Details', request.bodyMarkdown))
  if (request.bodyFooter) rows.push(textRow('Note', request.bodyFooter))
  return {
    title: 'Stop asking for this?',
    summary: 'Copse will allow matching requests without asking, until you remove it in Settings.',
    rows,
    approveLabel: 'Always allow',
  }
}

export function environmentPermissionsConfirmation(
  root: string,
  changes: readonly { kind: string; value: string; label: string }[],
): HighRiskConfirmation {
  return {
    title: 'Apply these environment permissions?',
    summary: 'Commands in this project will get the access below without asking.',
    rows: [
      { label: 'Project', value: root },
      ...changes.map((change) => ({
        label: change.label,
        value: change.value,
      })),
    ],
    approveLabel: 'Apply permissions',
  }
}

export type AutomationPermission =
  | { kind: 'copse-action' | 'mcp-tool'; toolName: string }
  | { kind: 'worktree-preparation'; toolName: 'prepare_worktree'; directory: string }

function automationPermissionKey(permission: AutomationPermission): string {
  return permission.kind === 'worktree-preparation'
    ? `${permission.kind}\0${permission.directory}`
    : `${permission.kind}\0${permission.toolName}`
}

function automationPermissionText(permission: AutomationPermission): string {
  if (permission.kind === 'worktree-preparation')
    return `Prepare worktrees in ${permission.directory}`
  return permission.kind === 'mcp-tool' ? `MCP tool ${permission.toolName}` : permission.toolName
}

/** What the user reviews about an automation alongside its new grants. */
export interface AutomationReviewDetails {
  project: string
  cron: string
  model: string
  prompt: string
  maxLiveWorktrees: number | string
  maxRunCostUsd?: number | null | undefined
}

/**
 * An automation runs unattended; a grant it did not have before is asked about.
 * The window then replaces the ordinary save confirmation, so it also shows the
 * schedule, model and prompt the grants will run with.
 */
export function automationGrantConfirmation(
  name: string,
  before: readonly AutomationPermission[],
  after: readonly AutomationPermission[],
  details?: AutomationReviewDetails,
): HighRiskConfirmation | null {
  const had = new Set(before.map(automationPermissionKey))
  const added = after.filter((permission) => !had.has(automationPermissionKey(permission)))
  if (added.length === 0) return null
  const kept = after.filter((permission) => had.has(automationPermissionKey(permission)))
  // The grants come first: they are why this window asks, and a long prompt
  // below them must not be able to scroll them out of view.
  const rows: HighRiskConfirmRow[] = [
    { label: 'Automation', value: name },
    {
      label: 'New permissions',
      value: lineList(added.map(automationPermissionText)),
      multiline: true,
    },
  ]
  if (details) {
    if (kept.length > 0)
      rows.push({
        label: 'Permissions it keeps',
        value: lineList(kept.map(automationPermissionText)),
        multiline: true,
      })
    rows.push(
      { label: 'Project', value: details.project },
      { label: 'Schedule', value: details.cron },
      { label: 'Model', value: details.model },
    )
    if (details.maxRunCostUsd !== undefined && details.maxRunCostUsd !== null)
      rows.push({ label: 'Model allowance per run', value: `$${String(details.maxRunCostUsd)}` })
    rows.push(
      { label: 'Worktrees at once', value: String(details.maxLiveWorktrees) },
      { label: 'Prompt', value: details.prompt, multiline: true },
    )
  }
  return {
    title: 'Let this automation act without asking?',
    summary: 'It runs unattended, and will use these tools without a prompt.',
    rows,
    approveLabel: 'Save automation',
  }
}

/**
 * The renderer's review card is not consent, so this window shows what the
 * approval pins: the plugin's id, revision and content hash, and every skill.
 */
export function pluginInstallConfirmation(review: {
  operation: 'install' | 'update'
  pluginId: string
  name: string
  publisher: string
  revision: string
  contentHash: string
  skillCount: number
  skills: readonly string[]
  mcpServers: readonly { name: string; transport: string; target: string }[]
  warnings: readonly string[]
}): HighRiskConfirmation {
  const rows: HighRiskConfirmRow[] = [
    { label: 'Plugin', value: `${review.name} by ${review.publisher}` },
    { label: 'Plugin ID', value: review.pluginId },
    { label: 'Revision', value: review.revision },
    { label: 'Content hash', value: review.contentHash },
  ]
  if (review.mcpServers.length > 0) {
    rows.push({
      label: 'MCP servers it starts',
      value: lineList(review.mcpServers.map((server) => `${server.name}: ${server.target}`)),
      multiline: true,
    })
  }
  rows.push({
    label: `Skills (${String(review.skillCount)})`,
    value: review.skills.length > 0 ? lineList(review.skills) : 'none',
    multiline: review.skills.length > 0,
  })
  for (const warning of review.warnings) rows.push({ label: 'Warning', value: warning })
  const verb = review.operation === 'install' ? 'Install' : 'Update'
  return {
    title: `${verb} ${review.name}?`,
    summary:
      review.mcpServers.length > 0
        ? 'Its MCP servers will run with your full account access.'
        : 'Its skills will be available to agents in every project.',
    rows,
    approveLabel: `${verb} plugin`,
  }
}

/** A device with control access can send prompts and answer approvals. */
export function mobileControlConfirmation(
  device: string,
  pairingCode?: string,
): HighRiskConfirmation {
  const rows: HighRiskConfirmRow[] = [{ label: 'Device', value: device }]
  if (pairingCode) rows.push({ label: 'Pairing code', value: pairingCode })
  return {
    title: 'Let this phone control Copse?',
    summary:
      'It will be able to send prompts and answer permission requests for you. Check the code matches the one on the phone.',
    rows,
    approveLabel: 'Allow control',
  }
}

/** Remembers which once-per-run questions were already answered yes. */
export class OncePerRun {
  private readonly approved = new Set<string>()

  has(scope: string, key: string): boolean {
    return this.approved.has(`${scope}\0${key}`)
  }

  add(scope: string, key: string): void {
    this.approved.add(`${scope}\0${key}`)
  }

  /** Ask unless already answered yes this run; a yes is remembered. */
  async confirm(scope: string, key: string, ask: () => Promise<boolean>): Promise<boolean> {
    if (this.has(scope, key)) return true
    if (!(await ask())) return false
    this.add(scope, key)
    return true
  }
}

export const unsandboxedHostApprovals = new OncePerRun()
