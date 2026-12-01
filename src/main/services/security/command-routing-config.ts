import { getSetting, updateSetting } from '../storage/settings.ts'
import type { AgentRoots } from '../execution-root.ts'
import { isProjectSandboxEnabled } from '../../project-sandbox/index.ts'
import { isWorkspaceTrusted } from './workspace-trust.ts'
import {
  TRUSTED_COMMANDS_SETTING,
  isValidTrustedCommand,
  sanitizeTrustedCommands,
} from '@shared/command-routing.ts'
import {
  resolveCommandRouting,
  trustableCommandHead,
  type CommandRouting,
} from './command-routing.ts'
import { shellRequiresOutsideSandbox } from './permission-policy.ts'
import { readOutsideProjectGrantTargets } from './read-outside-project.ts'
import { safeCanonicalReadTarget, standingCanonicalReadTargets } from './read-outside-grant.ts'
import { isGuardedYoloActive } from './guarded-yolo.ts'
import { getActiveRunThread } from '../active-run-identity.ts'
import type { ToolPermissionPolicy } from '@shared/types/tool-permissions.ts'

export { TRUSTED_COMMANDS_SETTING } from '@shared/command-routing.ts'

// Cache the parsed allow-list Set, rebuilt only when the persisted value changes.
// getSetting validates+returns a fresh array each call, so key the cache on the
// serialized value rather than reference identity.
let cache: { key: string; set: Set<string> } | null = null

/** The native shell tools whose own per-tool setting decides trusted-command routing. */
export type ShellRoutingTool = 'run_shell' | 'run_background'

function trustedCommandSet(): Set<string> {
  const list = sanitizeTrustedCommands(getSetting<unknown>(TRUSTED_COMMANDS_SETTING, []))
  const key = list.join('\n')
  if (!cache || cache.key !== key) cache = { key, set: new Set(list) }
  return cache.set
}

/**
 * Resolve a shell command's trusted-command routing, applying the two gates that
 * make the allow-list safe to honour: it is ignored unless auto-run is enabled
 * AND the workspace is explicitly trusted (a cloned, untrusted repo can ship a
 * routing table but never gets its commands auto-run — the same trust model that
 * keeps project MCP servers inert). Returns `defer` when either gate is closed.
 *
 * Both the permission gate (does it prompt?) and the shell tool / todo checks
 * (does it run unsandboxed?) call this on the SAME raw command, so the prompt
 * decision and the execution context can never disagree. Trust is read from the
 * caller's project root and paths are judged against its execution root, the
 * same roots the gate uses, so a worktree or background thread is not judged
 * against whichever checkout the window happens to show.
 */
export function routeShellCommand(
  command: string,
  roots: AgentRoots,
  toolName: ShellRoutingTool = 'run_shell',
): CommandRouting {
  // The gate suppresses trusted auto-approval for Always ask. The runner must
  // suppress the same outside routing, or its contained prompt would authorize
  // a different execution boundary. Each shell tool owns its own override, so
  // the gate and the runner must both pass the tool actually being run.
  // These two fixed native ids need no MCP identity or custom-tool resolution.
  // Keep this settings-only path independent of the full tool registry:
  // tool-permissions.ts reaches tool-registry.ts, and this module is part of
  // the preload/renderer type graph through background-process.ts.
  const toolPolicy = getSetting<Record<string, ToolPermissionPolicy>>(
    'toolPermissionOverrides',
    {},
  )[`copse:${toolName}`]
  if (toolPolicy === 'ask') {
    return { outcome: 'defer', reasons: ['tool permission requires approval for every invocation'] }
  }
  if (!getSetting<boolean>('autoRunSandboxCommands', true)) {
    return { outcome: 'defer', reasons: ['auto-run disabled'] }
  }
  if (!isWorkspaceTrusted(roots.projectRoot)) {
    return { outcome: 'defer', reasons: ['workspace not trusted'] }
  }
  return resolveCommandRouting(command, roots.executionRoot, trustedCommandSet())
}

/**
 * Whether a shell command should run outside the project sandbox: true for a
 * trusted allow-listed command (runs unsandboxed with no prompt) or, failing
 * that, for a command the static heuristic flags as needing network / outside
 * access. Single source of truth for run_shell and todo verification.
 */
export function shellRunsOutsideSandbox(
  command: string,
  roots: AgentRoots,
  toolName: ShellRoutingTool = 'run_shell',
): boolean {
  if (routeShellCommand(command, roots, toolName).outcome === 'allow') return true
  return shellRequiresOutsideSandbox(command, roots.executionRoot, isProjectSandboxEnabled())
}

/** Opt-in: Guarded YOLO runs external commands in the project sandbox first. Off by default. */
export const GUARDED_YOLO_CONTAIN_FIRST_SETTING = 'guardedYoloContainFirst'

/**
 * Whether this thread's Guarded YOLO keeps every command in the project sandbox
 * until a person approves leaving it: the opt-in setting is on, the thread is in
 * Guarded YOLO, and there is a project sandbox to contain it.
 *
 * With it on, a command the harm gate lets through that would otherwise run
 * outside the sandbox runs inside it instead, and only a block the sandbox
 * actually reported (runner violation, or a known denial signature) can lead to
 * running it outside, always through a prompt. The agent's own
 * `expects_sandbox_block` hint no longer moves a command outside unasked.
 */
export function guardedYoloContainsFirst(threadId: string | null): boolean {
  return isProjectSandboxEnabled() && guardedYoloContainFirstRequested(threadId)
}

/**
 * The contain-first setting is on and this thread is in Guarded YOLO, whether
 * or not a sandbox is there to honour it. With no project sandbox (Windows, or
 * one that failed to start) the permission gate fails safe on this: a command
 * that would reach outside the project asks instead of running unasked.
 */
export function guardedYoloContainFirstRequested(threadId: string | null): boolean {
  if (threadId === null || !isGuardedYoloActive(threadId)) return false
  return getSetting<boolean>(GUARDED_YOLO_CONTAIN_FIRST_SETTING, false)
}

/**
 * Whether contain-first moves THIS command's first attempt into the sandbox:
 * {@link guardedYoloContainsFirst} holds and the command is not one the user put
 * on the trusted-command list. A trusted command keeps its unsandboxed routing;
 * the user listed it precisely so it runs outside with no prompt. Callers apply
 * this only to a command `shellRunsOutsideSandbox` routed outside.
 */
export function guardedYoloContainsShellCommand(
  command: string,
  roots: AgentRoots,
  toolName: ShellRoutingTool,
  threadId: string | null,
): boolean {
  if (!guardedYoloContainsFirst(threadId)) return false
  return routeShellCommand(command, roots, toolName).outcome !== 'allow'
}

/**
 * The paths a command's seatbelt may be widened to so an approved
 * read-outside-the-project command runs CONTAINED instead of unsandboxed, or
 * null when it must keep today's routing.
 *
 * Layers the two host-side gates on top of the pure analysis:
 *
 * - **No sandbox, nothing to relax.** Off macOS (or with the project sandbox
 *   off) the read grant already contains the case as well as it can; there is no
 *   seatbelt to widen.
 * - **An explicitly trusted command keeps its unsandboxed routing.** The user
 *   put that binary on the allow-list precisely so it runs outside; silently
 *   containing it would break the grant they made, and it already runs with no
 *   prompt either way.
 *
 * Called by the shell tool on the same RAW command the permission gate analysed,
 * so the approval and the execution overlay stay in lockstep. `roots` decide the
 * trusted-command routing; `executionRoot` is the directory the command runs in.
 */
export function shellReadGrantTargets(
  command: string,
  roots: AgentRoots,
  executionRoot: string | null,
  toolName: ShellRoutingTool = 'run_shell',
): string[] | null {
  if (!isProjectSandboxEnabled()) return null
  if (routeShellCommand(command, roots, toolName).outcome === 'allow') return null
  const targets = readOutsideProjectGrantTargets(command, executionRoot)
  if (targets === null) return null
  // A standing grant pins each target's identity and destination. Use that
  // canonical destination in the per-spawn overlay, so ordinary symlinked
  // paths work without allowing a link swapped after the gate to widen reads.
  // Guarded YOLO has no ledger entry, but the permission gate already resolved
  // and rejected sensitive destinations for this command. Canonicalize again
  // immediately before spawning so an ordinary system link remains usable
  // without widening to a credential or broad filesystem root.
  // One-command approvals have no pinned identity and keep the conservative
  // link refusal in readAllowedSandboxOverlay.
  const threadId = getActiveRunThread()
  // Contain-first: only a read the user explicitly granted widens the seatbelt.
  // Any other read meets the ordinary sandbox boundary, and leaving it asks.
  if (guardedYoloContainFirstRequested(threadId)) {
    return standingCanonicalReadTargets(threadId, targets)
  }
  return targets.map((target) => {
    const standing = standingCanonicalReadTargets(threadId, [target])?.[0]
    if (standing !== undefined) return standing
    if (threadId !== null && isGuardedYoloActive(threadId)) {
      return safeCanonicalReadTarget(target) ?? target
    }
    return target
  })
}

/**
 * The binary an escalation prompt may offer to remember as trusted, or null when
 * nothing is eligible. Layers the workspace-trust gate and the already-listed
 * check on top of the pure {@link trustableCommandHead}: we only offer the tick
 * box in a trusted workspace (an untrusted repo can't benefit from the allow-list,
 * so remembering there would be a dead grant) and only for a binary not already
 * on the list. Returns the exact basename that {@link addTrustedShellCommand}
 * would store, so the prompt label and the stored grant can't drift apart.
 */
export function offerableTrustedCommand(
  command: string,
  projectRoot: string | null,
): string | null {
  if (!isWorkspaceTrusted(projectRoot)) return null
  const head = trustableCommandHead(command)
  if (!head) return null
  return trustedCommandSet().has(head) ? null : head
}

/**
 * Append a binary to the global trusted-command allow-list (the setting written by
 * the Settings textarea). Idempotent and validated through the same sanitizer, so
 * a duplicate or malformed entry is a no-op. The workspace-trust gate still applies
 * at USE time via {@link routeShellCommand}, so this grant is global-but-gated: the
 * command auto-runs only in trusted workspaces.
 */
export async function addTrustedShellCommand(name: string): Promise<void> {
  // The setting carries a store schema, so an invalid entry would throw on
  // write rather than being dropped on read. Keep the documented no-op instead.
  if (!isValidTrustedCommand(name)) return
  await updateSetting<unknown>(TRUSTED_COMMANDS_SETTING, [], (current) => {
    const list = sanitizeTrustedCommands(current)
    return list.includes(name) ? list : [...list, name]
  })
}
