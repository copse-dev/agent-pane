import type { SshConnectionState, SshWorkspaceHost } from '@shared/types/ssh-workspace.ts'
import type { PairedMachine } from '@shared/machines.ts'
import { normalizeSshHost } from '@shared/trusted-ssh-hosts.ts'
import { el } from '../../dom/helpers.ts'

/**
 * What one machine in Settings → Machines can do, and how it is connected.
 *
 * Settings brings machine records into one list (the multi-machine plan,
 * slice M2). The rows are sourced from the stores that already exist (saved
 * SSH hosts, paired Copse machines, the SSH hosts trusted in Guarded YOLO) and
 * these helpers only describe them; nothing here is stored.
 */
export interface MachineSummary {
  /** One line on the connection, e.g. "Connected" or "Connection lost". */
  status: string
  /** `ok` while connected, `warn` while it was lost or failed, `idle` otherwise. */
  tone: 'ok' | 'warn' | 'idle'
  /** What the machine can be used for here, in display order. */
  capabilities: string[]
  /** This destination can be used for SSH without an extra Guarded YOLO prompt. */
  trustedSsh?: true
}

export interface SshMachineContext {
  /** Live connection states from `sshWorkspace.getStates()`. */
  states: readonly SshConnectionState[]
  /** `acpOverSshEnabled`: vendor agents run next to the code. */
  agentsOnRemote: boolean
  /** `vncEnabled`: the Desktop pane can show this machine's screen. */
  desktop: boolean
  /** `trustedSshHosts`: host names Guarded YOLO treats as trusted destinations. */
  trustedHosts: readonly string[]
}

export function describeSshMachine(
  host: SshWorkspaceHost,
  context: SshMachineContext,
): MachineSummary {
  const state = context.states.find((entry) => entry.hostId === host.id)
  const capabilities = ['Files and shell']
  if (context.agentsOnRemote) capabilities.push('Agents')
  if (context.desktop) capabilities.push('Desktop')
  // The list only lets Guarded YOLO run ssh, scp and rsync to the host without
  // asking. The shell gate drops any `user@` and normalizes before it compares.
  const target = normalizeSshHost(host.host.slice(host.host.lastIndexOf('@') + 1))
  const access: Pick<MachineSummary, 'capabilities' | 'trustedSsh'> = { capabilities }
  if (context.trustedHosts.some((trusted) => normalizeSshHost(trusted) === target)) {
    access.trustedSsh = true
  }
  switch (state?.status) {
    case 'connected':
      return { status: 'Connected', tone: 'ok', ...access }
    case 'connecting':
      return { status: 'Connecting…', tone: 'idle', ...access }
    case 'disconnected':
      // A state that exists but is not connected was connected and then lost.
      return { status: 'Connection lost', tone: 'warn', ...access }
    case 'error':
      return {
        status: state.lastError ? `Could not connect: ${state.lastError}` : 'Could not connect',
        tone: 'warn',
        ...access,
      }
    default:
      return { status: 'Not connected', tone: 'idle', ...access }
  }
}

export function describePairedMachine(machine: PairedMachine): MachineSummary {
  const count = machine.models.length
  const capabilities = [count === 1 ? '1 shared model' : `${String(count)} shared models`]
  if (machine.viaSsh) capabilities.push(`Over SSH through ${machine.viaSsh.label}`)
  switch (machine.status) {
    case 'connected':
      return { status: 'Connected', tone: 'ok', capabilities }
    case 'reconnecting':
      return { status: 'Reconnecting', tone: 'warn', capabilities }
    default:
      return { status: 'Unavailable', tone: 'warn', capabilities }
  }
}

interface MachineIdentity {
  name: string
  address: string
  kind: string
  heading?: boolean
  kindClass?: string
}

/** Lay out the identity, connection state and uses without styling uses as controls. */
export function machineSummaryElement(
  summary: MachineSummary,
  identity?: MachineIdentity,
): HTMLElement {
  const status = el(
    'span',
    { class: `machine-summary-status machine-summary-${summary.tone}` },
    summary.status,
  )
  const uses = el(
    'ul',
    { class: 'machine-uses', 'aria-label': 'Can be used for' },
    ...summary.capabilities.map((label) => el('li', { class: 'machine-use' }, label)),
  )
  return el(
    'div',
    { class: 'machine-summary' },
    identity
      ? el(
          'div',
          { class: 'machine-summary-title' },
          el(identity.heading ? 'h4' : 'strong', {}, identity.name),
          status,
        )
      : status,
    identity
      ? el(
          'div',
          { class: 'machine-summary-meta' },
          el('span', { class: 'machine-summary-address' }, identity.address),
          el(
            'span',
            { class: `machine-summary-kind ${identity.kindClass ?? ''}`.trim() },
            identity.kind,
          ),
          uses,
        )
      : uses,
    ...(summary.trustedSsh
      ? [el('span', { class: 'machine-summary-trust' }, 'Trusted for ssh in Guarded YOLO')]
      : []),
  )
}
