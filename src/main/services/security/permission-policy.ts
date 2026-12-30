import { ellipsize } from '@copse/std/one-line-text.ts'
import type { McpToolAnnotations } from '@shared/types/mcp.ts'
import {
  runtimeLeadLine,
  sandboxEscapeChangeSection,
  type PromptRuntime,
} from './runtime-prompt.ts'
import { isRecord } from '@shared/unknown-value.ts'
import { gitPushApproval, UNSANDBOXED_ACCESS_WARNING } from '@shared/approval-copy.ts'
import { githubShellActionAdvice } from './github-approval-copy.ts'
import { PRIOR_DENIAL_MARKER } from './denied-operations.ts'
import {
  analyzeShellCommand,
  dangerousInSandboxReasons,
  describeShellScopeReasons,
} from './shell-scope.ts'
import type { ShellHarmDecision } from './shell-harm.ts'
import type { ClassificationResult } from './safety-classifier.ts'
import { isWebOriginAllowed, parseFetchUrl, webOriginKey } from './web-origin-policy.ts'

/** Tools that always auto-run (writes still go through the diff queue). */
export const SANDBOX_TOOLS = new Set([
  'read_file',
  'read_skill',
  'write_file',
  'str_replace',
  'apply_patch',
  'delete_file',
  'rename_file',
  'make_directory',
  'list_dir',
  'search_code',
  'search_codebase',
  'semantic_search',
  'find_files',
  'git_status',
  'git_diff',
  'git_log',
  'git_show',
  'gh_pr_list',
  'gh_pr_view',
  'read_terminal',
  // Offline copy of already-initialised submodules into the thread's own worktree.
  'init_submodules',
])

/**
 * Non-mutating GitHub CI tools. They only read GitHub state; the wait tool also
 * records a bounded local supervisor task under the active turn-tree budget.
 */
export const GITHUB_NONMUTATING_CI_TOOLS = new Set([
  'get_ci_status',
  'wait_for_ci_checks',
  'get_ci_failure_logs',
])

/**
 * Host-side network reads whose request Copse constructs itself, so they need
 * no shell approval: `gh_api_read` (GitHub REST GET / GraphQL query through the
 * user's gh login) and `git_fetch` (origin-only fetch into
 * `refs/remotes/origin/*` through the scratch-repository fetch). An explicit
 * per-tool Ask still prompts. See docs/shell-permissions.md "Host-side read tools".
 */
export const HOST_NETWORK_READ_TOOLS = new Set(['gh_api_read', 'git_fetch'])

/**
 * Mutating GitHub PR tools (create, rerun CI, approve, mark-ready, enable-auto-merge).
 * Unlike the read-only sets above, these change state on github.com, so the gate
 * route to the explicit GitHub gate — they are deliberately kept out of every
 * general auto-run set so the default-allow branch never reaches them. That gate
 * prompts unless an owning automation schedule has an exact, project-scoped
 * action grant. Names mirror the tools defined in src/main/tools/gh-pr-action-tools.ts.
 */
export const GITHUB_WRITE_TOOLS = new Set([
  'gh_push',
  'gh_pr_create',
  'gh_pr_rerun_failed_ci',
  'gh_pr_approve',
  'gh_pr_mark_ready',
  'gh_pr_enable_auto_merge',
  'git_push',
  'gh_pr_merge',
  'gh_pr_comment',
  'gh_pr_resolve_review_thread',
])

/** User-facing question for each mutating GitHub PR tool. Keep snake_case ids out of the modal. */
const GITHUB_WRITE_PROMPT_TITLES: Record<string, string> = {
  gh_push: 'Push branch to GitHub?',
  git_push: 'Push branch to origin?',
  gh_pr_merge: 'Merge pull request on GitHub?',
  gh_pr_comment: 'Post pull request comment?',
  gh_pr_resolve_review_thread: 'Resolve pull request review thread?',
  gh_pr_create: 'Open pull request on GitHub?',
  gh_pr_rerun_failed_ci: 'Re-run failed CI on GitHub?',
  gh_pr_approve: 'Approve pull request on GitHub?',
  gh_pr_mark_ready: 'Mark pull request ready for review on GitHub?',
  gh_pr_enable_auto_merge: 'Enable auto-merge on GitHub?',
}

export interface GithubWritePrompt {
  title: string
  body: string
  /**
   * The new PR description, kept out of {@link body}'s plain-text block so the
   * renderer can parse it as markdown instead of showing literal `#`/`*`
   * characters.
   */
  bodyMarkdown?: string
  bodyAdvice: string
  bodyFooter: string
  approveLabel: string
}

/**
 * Human prompt copy for mutating GitHub PR tools. Titles are questions; the body
 * is a PR target (`owner/repo#N` or `PR #N`) rather than a JSON dump of args.
 * Unrecognised args fall back to pretty-printed JSON so the user still sees what
 * would run.
 */
export function formatGithubWritePrompt(
  toolName: string,
  args: unknown,
  workspaceRepositorySlug: string | null = null,
): GithubWritePrompt {
  if (toolName === 'git_push' && isRecord(args)) {
    const branch = nonEmptyStringArg(args, 'branch')
    const expectedRemoteSha = nonEmptyStringArg(args, 'expected_remote_sha')
    if (
      branch &&
      (args['expected_remote_sha'] === undefined || expectedRemoteSha) &&
      Object.keys(args).every((key) => key === 'branch' || key === 'expected_remote_sha')
    ) {
      return gitPushApproval(branch, expectedRemoteSha ?? undefined)
    }
  }
  const title = GITHUB_WRITE_PROMPT_TITLES[toolName] ?? `GitHub action: ${toolName}`
  const effects: Record<string, string> = {
    gh_pr_merge: 'This requests a merge only if the pull request still points to the commit below.',
    gh_pr_comment: 'This posts the comment below using your GitHub account.',
    gh_pr_resolve_review_thread: 'This marks the review thread below as resolved on GitHub.',
    gh_pr_create:
      'This publishes the pull request title, body, and branch changes to people with access to the GitHub repository.',
    gh_pr_rerun_failed_ci:
      'This restarts failed GitHub workflow runs. They may execute repository code and use CI resources or secrets configured for those workflows.',
    gh_pr_approve:
      'This submits an approving review using your GitHub account. It may satisfy a required approval for merging.',
    gh_pr_mark_ready:
      'This changes a draft pull request to ready for review and may notify reviewers or trigger workflows.',
    gh_pr_enable_auto_merge:
      'This allows GitHub to merge the pull request when its requirements are met, using the repository’s preferred merge strategy.',
  }
  const { body, bodyMarkdown } = formatGithubWritePromptBody(
    toolName,
    args,
    workspaceRepositorySlug,
  )
  return {
    title,
    approveLabel:
      {
        gh_push: 'Push branch',
        gh_pr_merge: 'Request merge',
        gh_pr_comment: 'Post comment',
        gh_pr_resolve_review_thread: 'Resolve thread',
        gh_pr_create: 'Publish pull request',
        gh_pr_rerun_failed_ci: 'Re-run CI',
        gh_pr_approve: 'Submit approving review',
        gh_pr_mark_ready: 'Mark ready for review',
        gh_pr_enable_auto_merge: 'Enable auto-merge',
      }[toolName] ?? 'Run GitHub action',
    body,
    ...(bodyMarkdown !== undefined ? { bodyMarkdown } : {}),
    bodyAdvice: effects[toolName] ?? 'This changes state on GitHub using your account.',
    bodyFooter: 'Approval covers this GitHub action once.',
  }
}

function nonEmptyStringArg(args: Record<string, unknown>, key: string): string | null {
  const value = args[key]
  return typeof value === 'string' && value.length > 0 ? value : null
}

function formatGithubWritePromptBody(
  toolName: string,
  args: unknown,
  workspaceRepositorySlug: string | null,
): { body: string; bodyMarkdown?: string } {
  if (toolName === 'gh_push')
    return {
      body: 'Push the current thread branch to origin, updating any existing pull request. No force push.',
    }
  if (!isRecord(args)) return { body: JSON.stringify(args, null, 2) }
  // Valid pushes are handled by gitPushApproval above. Never hide unknown fields.
  if (toolName === 'git_push') return { body: JSON.stringify(args, null, 2) }
  const maintenanceField =
    toolName === 'gh_pr_merge'
      ? 'expected_head_sha'
      : toolName === 'gh_pr_comment'
        ? 'body'
        : toolName === 'gh_pr_resolve_review_thread'
          ? 'thread_id'
          : null
  if (maintenanceField) {
    const number = args['number']
    const owner = nonEmptyStringArg(args, 'owner')
    const repo = nonEmptyStringArg(args, 'repo')
    const value = nonEmptyStringArg(args, maintenanceField)
    if (
      typeof number !== 'number' ||
      !Number.isSafeInteger(number) ||
      number <= 0 ||
      !value ||
      // JSON escapes control characters that would be invisible in literal text.
      /[\u0000-\u0008\u000b-\u001f]/.test(value) ||
      (args['owner'] !== undefined && (!owner || !/^[\w.-]+$/.test(owner))) ||
      (args['repo'] !== undefined && (!repo || !/^[\w.-]+$/.test(repo))) ||
      (maintenanceField === 'expected_head_sha' && !/^[a-f0-9]{40}$/i.test(value)) ||
      (maintenanceField === 'thread_id' && !/^[\w=+/:-]+$/.test(value)) ||
      Object.keys(args).some((key) => !['owner', 'repo', 'number', maintenanceField].includes(key))
    ) {
      return { body: JSON.stringify(args, null, 2) }
    }
    // Match resolveOwnerRepo in gh-pr-action-tools, preserving explicit overrides.
    const [workspaceOwner, workspaceRepo] = workspaceRepositorySlug?.split('/') ?? []
    const target =
      owner || repo || workspaceRepositorySlug
        ? `${owner ?? workspaceOwner ?? '(current owner)'}/${repo ?? workspaceRepo ?? '(current repository)'}#${String(number)}`
        : `PR #${String(number)} (current repository)`
    // Keep comment source literal, including hidden Markdown and link destinations.
    const detail =
      maintenanceField === 'body'
        ? `Comment:\n${value}`
        : maintenanceField === 'thread_id'
          ? `Review thread: ${value}`
          : `Expected head commit: ${value}`
    return { body: `${target}\n${detail}` }
  }
  // gh_pr_create has no PR number yet — show the title, and the target repo
  // when one was passed explicitly, so a retargeted create is visible in the
  // modal before it is approved.
  if (toolName === 'gh_pr_create') {
    const title = nonEmptyStringArg(args, 'title')
    if (!title) return { body: JSON.stringify(args, null, 2) }
    let owner = nonEmptyStringArg(args, 'owner')
    let repo = nonEmptyStringArg(args, 'repo')
    // Main resolves the workspace repository before calling this pure formatter.
    // Fill omitted halves exactly as gh-pr-action-tools.ts's resolveOwnerRepo does.
    if (!owner || !repo) {
      const [slugOwner, slugRepo] = workspaceRepositorySlug?.split('/') ?? []
      owner = owner ?? slugOwner ?? null
      repo = repo ?? slugRepo ?? null
    }
    const head = nonEmptyStringArg(args, 'head')
    const base = nonEmptyStringArg(args, 'base')
    const body = nonEmptyStringArg(args, 'body')
    return {
      body: [
        `Repository: ${owner ?? '(current owner)'}/${repo ?? '(current repository)'}`,
        `Title: ${title}`,
        `Head: ${head ?? 'current branch (will be pushed)'}`,
        `Base: ${base ?? 'repository default branch'}`,
        `Draft: ${args['draft'] === true ? 'yes' : 'no'}`,
      ].join('\n'),
      ...(body !== null ? { bodyMarkdown: body } : {}),
    }
  }
  const number = args['number']
  if (typeof number !== 'number' || !Number.isInteger(number) || number <= 0) {
    return { body: JSON.stringify(args, null, 2) }
  }
  const owner = nonEmptyStringArg(args, 'owner')
  const repo = nonEmptyStringArg(args, 'repo')
  if (owner && repo) return { body: `${owner}/${repo}#${String(number)}` }
  return { body: `PR #${String(number)}` }
}

export interface PermissionCheck {
  toolName: string
  args: unknown
  /**
   * **Output** field, populated by the gate (never by the caller): the
   * current-turn system-reminder block a `toolGate` hook injected (H2). The tool
   * runner reads it back off the same check object after the gate and appends it
   * to the tool's result, so the injected context reaches the model in the
   * current turn. Absent unless a hook returned `injectContext` on an allowed
   * (or approved-`ask`) gate.
   */
  injectContext?: string
  /**
   * **Output** field, populated by the gate (never by the caller): who refused
   * the call when nobody declined a prompt for it. Absent on a refused call means
   * the user declined. The tool runner reads it to word the result, so the agent
   * never tells the user they rejected something they did not (#1745).
   */
  denial?: ToolPermissionDenial
}

/** A refusal that was not the user declining this call's prompt. */
export type ToolPermissionDenial =
  | { by: 'policy' }
  | { by: 'hook' }
  | { by: 'unanswered'; resolution: 'timeout' | 'window-closed' | 'unavailable' }
  | { by: 'cancelled' }

const UNANSWERED_PROMPT_REASONS: Record<
  Extract<ToolPermissionDenial, { by: 'unanswered' }>['resolution'],
  string
> = {
  timeout: 'its approval prompt timed out',
  'window-closed': 'the Copse window closed while its approval prompt was open',
  unavailable: 'no approval prompt could be shown',
}

/**
 * The tool result for a refused call. Only a missing `denial` is attributed to
 * the user; every other refusal says so, so the agent does not report a hook,
 * a permission setting or a cancelled turn as the user's decision.
 */
export function toolPermissionDeniedMessage(
  toolName: string,
  denial: ToolPermissionDenial | undefined,
): string {
  if (denial === undefined) return `User rejected the ${toolName} tool call.`
  const reason =
    denial.by === 'policy'
      ? 'it is set to Block in tool permission settings'
      : denial.by === 'hook'
        ? 'a hook denied it'
        : denial.by === 'cancelled'
          ? 'the call was cancelled before it ran (the turn stopped or its client abandoned it)'
          : UNANSWERED_PROMPT_REASONS[denial.resolution]
  return `Tool ${toolName} blocked: ${reason}. It did not run. The user did not reject this call.`
}

export type ShellPermissionDecision =
  | { action: 'allow'; reasons: string[] }
  | { action: 'prompt'; reasons: string[] }
  | { action: 'deny'; reasons: string[] }

export type ShellPermissionMode = 'standard' | 'guarded-yolo'

export type TerminalPermissionDecision =
  | { action: 'allow' }
  | {
      action: 'prompt'
      reason: 'sandbox-unsupported' | 'sandbox-failed' | 'remote-target'
    }

/**
 * A local project PTY can open directly when the project sandbox is available.
 * Full account access is separately authorized by the terminal IPC handler.
 * SSH remains an explicit remote boundary.
 *
 * The two sandbox-less reasons are told apart because the prompt has to say
 * something true. `sandbox-unsupported` is a platform with no ASRT backend at
 * all — a permanent fact about the machine. `sandbox-failed` is a platform that
 * has one, where init did not succeed *this session*; saying "not supported on
 * this platform" there is simply wrong, and it hides the reason the host
 * recorded (`projectSandboxInitFailure`), which is the only thing that tells the
 * user whether it is fixable (#2507).
 */
export function decideTerminalPermission(input: {
  sandboxEnabled: boolean
  remoteTarget: boolean
  /** Whether this OS has an ASRT backend at all, supported or not. */
  sandboxPlatform: boolean
}): TerminalPermissionDecision {
  // SSH PTYs intentionally launch outside the local seatbelt. Treat the actual
  // spawn path as the boundary, not merely the platform's sandbox capability.
  if (input.remoteTarget) return { action: 'prompt', reason: 'remote-target' }
  if (!input.sandboxEnabled) {
    return {
      action: 'prompt',
      reason: input.sandboxPlatform ? 'sandbox-failed' : 'sandbox-unsupported',
    }
  }
  return { action: 'allow' }
}

export function decideShellPermission(
  command: string,
  opts: {
    workspaceRoot: string | null
    sandboxEnabled: boolean
    autoRun: boolean
    classification: ClassificationResult | null
    /** Explicit per-run mode. Guarded YOLO still requires a host-owned harm verdict. */
    mode?: ShellPermissionMode
    /** Deterministic harm verdict computed after all hook rewrites. Required in Guarded YOLO. */
    harmDecision?: ShellHarmDecision
    /**
     * Strict-mode hard-deny bar: when the classifier is at least this confident a
     * command is `external` *and* a deterministic destructive signal fires, the
     * command is refused outright rather than surfaced for approval. Defaults to 1
     * (effectively off — only a certainty-1.0 verdict denies) so existing behaviour
     * is unchanged until the user lowers it. Never denies plain external work.
     */
    externalDenyThreshold?: number
  },
): ShellPermissionDecision {
  if (opts.mode === 'guarded-yolo') {
    const harm = opts.harmDecision
    if (!harm) {
      return {
        action: 'deny',
        reasons: ['Guarded YOLO harm assessment unavailable — fail closed'],
      }
    }
    if (harm.action !== 'allow') return harm
    return {
      action: 'allow',
      reasons: ['Guarded YOLO explicitly enabled for this run', ...harm.reasons],
    }
  }

  if (!opts.autoRun) {
    return { action: 'prompt', reasons: ['Auto-run for sandbox commands is disabled in Settings'] }
  }

  const analysis = analyzeShellCommand(command, opts.workspaceRoot)
  // Destructive/resource-exhausting commands still prompt even when the OS sandbox
  // is active: seatbelt is containment (no network, no out-of-workspace FS), not a
  // licence to silently `rm -rf` the repo or fork-bomb the host (issue #103).
  const dangerous = dangerousInSandboxReasons(command)

  // Heuristic only — see shell-scope.ts; macOS seatbelt is the real boundary when enabled.
  // With macOS seatbelt active, sandbox-contained, non-destructive commands auto-run
  // inside the project sandbox. Hard-external commands (network downloads, git push,
  // installs, outside-workspace FS) prompt first, then run outside the sandbox.
  // Ambiguous "may reach" matchers (gh, cloud CLI, nc, open-URL) auto-run *inside* the
  // sandbox: if seatbelt actually blocks them the command fails and shell-tool offers an
  // unsandboxed retry — so a grep over a `gh-*` path isn't gated on a guess, while a real
  // escape is still contained. Destructive in-workspace commands always prompt.
  if (opts.sandboxEnabled) {
    if (analysis.verdict === 'external') {
      return { action: 'prompt', reasons: analysis.reasons }
    }
    if (dangerous.length > 0) {
      return { action: 'prompt', reasons: dangerous }
    }
    return { action: 'allow', reasons: analysis.reasons }
  }

  // No OS sandbox: the heuristic is the only guard, so an ambiguous "may reach network"
  // verdict must prompt exactly like a hard-external one — auto-running it would be an
  // unprompted network/out-of-workspace call.
  const { classification } = opts
  const externalDenyThreshold = opts.externalDenyThreshold ?? 1

  // Strict-mode hard-deny: refuse outright (no click-through) only when the safety
  // model is confident the command is external *and* a deterministic destructive
  // signal fires — "seems bad" by two independent measures. Checked before the
  // prompt branches so a deny always wins. Off by default (threshold 1).
  if (
    classification &&
    classification.scope === 'external' &&
    classification.confidence >= externalDenyThreshold &&
    dangerous.length > 0
  ) {
    return {
      action: 'deny',
      reasons: [
        `safety model flags dangerous external activity: ${classification.reason} ` +
          `(confidence ${classification.confidence.toFixed(2)})`,
        ...dangerous,
      ],
    }
  }

  if (analysis.verdict === 'external' || analysis.verdict === 'ambiguous') {
    return { action: 'prompt', reasons: analysis.reasons }
  }
  if (dangerous.length > 0) {
    return { action: 'prompt', reasons: dangerous }
  }

  // A model verdict is useful as a strict-mode signal above, but is never an
  // authorization boundary. Without an OS sandbox, even apparently ordinary
  // commands can invoke repository-controlled code, so require approval.
  return { action: 'prompt', reasons: ['OS sandbox unavailable — prompt required'] }
}

export function shellCommandFromArgs(args: unknown): string | null {
  if (typeof args !== 'object' || args === null || !('command' in args)) return null
  const cmd = (args as { command?: unknown }).command
  return typeof cmd === 'string' ? cmd : null
}

/**
 * Read-only command recognition now lives in `shell-argv.ts` — `shell-scope.ts`
 * needs it to tell a chat-store *read* from a chat-store write, and this module
 * already imports `shell-scope.ts`. Re-exported so existing importers are
 * unaffected, including `read-outside-project.ts`, which builds its wider read
 * shape on top of `READ_ONLY_SHELL_BASENAMES`.
 */
export {
  READ_ONLY_GIT_SUBCOMMANDS,
  READ_ONLY_SHELL_BASENAMES,
  isReadOnlySimpleCommand,
  isStructurallyReadOnlyShellCommand,
} from './shell-argv.ts'

/** Structured shell prompt: advice and footer stay outside the monospaced command block. */
export interface ShellPromptParts {
  command: string
  bodyAdvice?: string
  bodyFooter?: string
}

export function shellPromptToApprovalFields(parts: ShellPromptParts): {
  body: string
  bodyAdvice?: string
  bodyFooter?: string
} {
  return {
    body: parts.command,
    ...(parts.bodyAdvice ? { bodyAdvice: parts.bodyAdvice } : {}),
    ...(parts.bodyFooter ? { bodyFooter: parts.bodyFooter } : {}),
  }
}

/**
 * The classifier's reasons as the person answering the prompt reads them: one
 * plain sentence per distinct concern, resolved by `describeShellScopeReasons`
 * from the rule identifiers the classifier records.
 *
 * Bulleted even for a single reason, so the copy has one shape however many
 * rules fired and a long sentence wraps under its own marker instead of
 * trailing off the end of a paragraph.
 */
function reasonList(reasons: readonly string[]): string {
  return describeShellScopeReasons(reasons)
    .map((line) => `• ${line}`)
    .join('\n')
}

export function formatShellPromptParts(
  command: string,
  reasons: string[],
  sandboxed = true,
  /** Where the command will run; an SSH target is named in the prompt. */
  runtime: PromptRuntime = { kind: 'local', containment: sandboxed ? 'contained' : 'host' },
): ShellPromptParts {
  const action = githubShellActionAdvice(command)
  return {
    command,
    bodyAdvice: [
      runtimeLeadLine(runtime, UNSANDBOXED_ACCESS_WARNING),
      action,
      reasons.length ? `Why this needs approval:\n${reasonList(reasons)}` : null,
    ]
      .filter(Boolean)
      .join('\n\n'),
    bodyFooter:
      'Approval covers this command. Any checked retry option also grants the stated bounded retries.',
  }
}

/** Read the `command` field of a run_background tool call. */
export function backgroundCommandFromArgs(args: unknown): string {
  if (typeof args !== 'object' || args === null || !('command' in args)) return ''
  const command = (args as { command?: unknown }).command
  return typeof command === 'string' ? command : ''
}

/** Whether a run_background call opted into loopback port binding. */
export function backgroundAllowsPortBinding(args: unknown): boolean {
  if (typeof args !== 'object' || args === null || !('allow_port_binding' in args)) return false
  return (args as { allow_port_binding?: unknown }).allow_port_binding === true
}

/**
 * Stand-in when the caller had no reasons to pass on, so the prompt still says
 * something. It travels as a reason: `describeShellScopeReasons` passes text it
 * does not recognise through unchanged.
 */
const NEEDS_OUTSIDE_ACCESS: readonly string[] = ['Needs network or outside-project access']

/**
 * Prior-denial prose (from `cachedDenialAdvice` / `PRIOR_DENIAL_MARKER`) must
 * not become a reason bullet that also holds the live command. Split it out so
 * formatters can put it in its own section above the lead-in.
 */
function isPriorDenialReason(reason: string): boolean {
  return reason.includes(PRIOR_DENIAL_MARKER)
}

function splitPriorDenialReasons(reasons: readonly string[]): {
  priorDenial: string | null
  scopeReasons: string[]
} {
  const priorDenialParts: string[] = []
  const scopeReasons: string[] = []
  for (const reason of reasons) {
    if (isPriorDenialReason(reason)) priorDenialParts.push(reason)
    else scopeReasons.push(reason)
  }
  return {
    priorDenial: priorDenialParts.length ? priorDenialParts.join('\n\n') : null,
    scopeReasons,
  }
}

/**
 * Build the advice block: optional prior-denial note, lead-in, reason bullets,
 * optional trailing prose. Sections are blank-line separated so the renderer
 * keeps them distinct from the monospaced command body.
 */
function buildOutsideSandboxAdvice(options: {
  leadIn: string
  reasons: readonly string[]
  trailing?: string
}): string {
  const { priorDenial, scopeReasons } = splitPriorDenialReasons(options.reasons)
  const sections: string[] = []
  if (priorDenial) sections.push(priorDenial)
  sections.push(
    `${options.leadIn}\n${reasonList(scopeReasons.length ? scopeReasons : NEEDS_OUTSIDE_ACCESS)}`,
  )
  if (options.trailing) sections.push(options.trailing)
  // The per-property list is the escape warning: it names what widens, where
  // the general "your account's access" sentence only summarised it.
  sections.push(sandboxEscapeChangeSection())
  return sections.join('\n\n')
}

export function formatExternalSandboxPromptParts(
  command: string,
  reasons: string[],
): ShellPromptParts {
  return {
    // The dialog's command region scrolls independently. Keep the complete
    // command visible so approval never authorizes undisclosed shell text.
    command,
    // The platform is deliberately unnamed: this prompt only appears while a
    // project sandbox is active, which is seatbelt on macOS and bubblewrap on
    // Linux, and naming the wrong one is worse than naming none.
    bodyAdvice: buildOutsideSandboxAdvice({
      leadIn: 'The project sandbox would block this command:',
      reasons,
      trailing: githubShellActionAdvice(command) ?? '',
    }),
    bodyFooter: 'Allow running it once outside the sandbox?',
  }
}

/**
 * Approval body when the agent asked up front (via `expects_sandbox_block`) to run
 * an ambiguously-external command outside the sandbox. Unlike the retry prompt,
 * this is NOT backed by a recorded sandbox violation — it is the agent's
 * expectation — so the wording says so plainly and invites more scrutiny.
 */
export function formatExpectedSandboxBlockPromptParts(
  command: string,
  reasons: string[],
  source: 'agent' | 'prior-denial' = 'agent',
): ShellPromptParts {
  if (source === 'prior-denial') {
    return {
      command,
      bodyAdvice: buildOutsideSandboxAdvice({
        leadIn: 'A previous sandbox denial was recorded for this operation:',
        reasons,
        trailing: githubShellActionAdvice(command) ?? '',
      }),
      bodyFooter:
        'This command has not been tried in the sandbox again. Allow running it once outside the sandbox?',
    }
  }
  return {
    command,
    bodyAdvice: buildOutsideSandboxAdvice({
      leadIn: 'The agent expects the project sandbox to block this command:',
      reasons,
      trailing: [
        'It is asking to run outside the sandbox up front, rather than letting it fail inside first.',
        githubShellActionAdvice(command),
      ]
        .filter(Boolean)
        .join('\n\n'),
    }),
    bodyFooter:
      "This is the agent's expectation, not a confirmed sandbox block. " +
      'Allow running it once outside the sandbox?',
  }
}

/** Per-reason cap so one mojibake operand cannot dominate the dialog. */
const MAX_GUARDED_YOLO_HARM_REASON_CHARS = 160
/** Total advice budget before the confirmation footer (keeps the command visible). */
const MAX_GUARDED_YOLO_HARM_ADVICE_CHARS = 1200

function truncateGuardedYoloHarmReason(reason: string): string {
  return ellipsize(reason, MAX_GUARDED_YOLO_HARM_REASON_CHARS)
}

/** Advice shown outside the monospaced command block for Guarded YOLO harm prompts. */
export function formatGuardedYoloHarmPromptAdvice(reasons: string[]): string {
  const footer = '\n\nGuarded YOLO cannot skip this confirmation. Approve this command once?'
  // `shell-harm.ts` writes most of its own reasons as readable phrases, but the
  // few it shares with the classifier (`REASON_RECURSIVE_DELETE`, …) are
  // identifiers. Resolving them here is what keeps the wording those constants
  // are shared for from diverging between this dialog and the ordinary prompt;
  // harm reasons with no entry pass through untouched.
  const listed = describeShellScopeReasons(reasons).map(truncateGuardedYoloHarmReason)
  const harm = listed.length ? `Potential harm: ${listed.join('; ')}` : 'Potential harm: unknown'
  const maxHarmChars = Math.max(24, MAX_GUARDED_YOLO_HARM_ADVICE_CHARS - footer.length)
  return `${ellipsize(harm, maxHarmChars)}${footer}`
}

/**
 * The closing section of an install or package-runner prompt that runs
 * unsandboxed. Leaving an active project sandbox lists what widens, as the other
 * escape prompts do; with no sandbox to leave, the general account-access
 * sentence is the accurate one.
 */
function outsideSandboxWarning(opts: { outsideSandbox: boolean; leavesSandbox: boolean }): string {
  if (opts.leavesSandbox) return `\n\n${sandboxEscapeChangeSection()}`
  return opts.outsideSandbox ? `\n\n${UNSANDBOXED_ACCESS_WARNING}` : ''
}

/**
 * Approval body for a detected package install. Installs always need the network,
 * so the generic "external command" reason list (and its nested parentheticals)
 * just adds noise — this states plainly that it's an install, where it runs, and
 * whether install scripts are disabled. Download checks are deliberately not
 * advertised: they block known-bad packages but promise nothing more.
 */
export function formatInstallPromptParts(
  command: string,
  opts: {
    outsideSandbox: boolean
    /** True when the project sandbox is on and this command leaves it (not merely absent). */
    leavesSandbox: boolean
    safeInstall: boolean
    jsManager: boolean
  },
): ShellPromptParts {
  const access = opts.outsideSandbox
    ? 'It runs once outside the project sandbox with network access.'
    : 'It fetches packages over the network.'
  const scripts =
    opts.safeInstall && opts.jsManager ? '\n\nInstall lifecycle scripts are disabled.' : ''
  return {
    command: command.trim(),
    bodyAdvice: `This installs packages. ${access}${scripts}${outsideSandboxWarning(opts)}`,
    bodyFooter: 'Allow this install?',
  }
}

/**
 * Approval body for ephemeral package runners (npx). These may download and
 * execute code without adding dependencies to the project — different from a
 * persistent install, but still network + supply-chain sensitive.
 */
export function formatEphemeralRunnerPromptParts(
  command: string,
  opts: {
    outsideSandbox: boolean
    /** True when the project sandbox is on and this command leaves it (not merely absent). */
    leavesSandbox: boolean
  },
): ShellPromptParts {
  const access = opts.outsideSandbox
    ? 'It runs once outside the project sandbox with network access.'
    : 'It may reach the network.'
  return {
    command: command.trim(),
    bodyAdvice: `This may download and run code from the network. ${access}${outsideSandboxWarning(opts)}`,
    bodyFooter: 'Allow this command?',
  }
}

/** True when macOS seatbelt is active and an approved shell command should bypass ASRT. */
export function shellRequiresOutsideSandbox(
  command: string,
  workspaceRoot: string | null,
  sandboxEnabled: boolean,
): boolean {
  if (!sandboxEnabled) return false
  return analyzeShellCommand(command, workspaceRoot).verdict === 'external'
}

/**
 * Whether the agent's up-front `expects_sandbox_block` hint may pull the
 * unsandboxed-escalation prompt forward for this command.
 *
 * Eligible ONLY for the `ambiguous` verdict — commands that would otherwise
 * auto-run inside seatbelt and escalate to an unsandboxed retry if the OS
 * actually blocked them (gh, cloud CLIs, ephemeral runners, nc). For those, the
 * hint just moves the same approval earlier, avoiding a partial in-sandbox run
 * before the retry. It is deliberately NOT honored for:
 *   - `external`: already prompts + runs outside up front, so there is nothing to
 *     pull forward, and
 *   - `sandbox`: no external signal at all — honoring a model-declared hint here
 *     would let it route a fully-contained command outside without a
 *     runner-verified block, the exact self-declared-escalation lever the retry
 *     path avoids (issues #103/#104). Such commands must still earn their escape
 *     from a real, non-forgeable sandbox violation, never the model's say-so.
 */
export function shellExpectedBlockEscalation(
  command: string,
  workspaceRoot: string | null,
  sandboxEnabled: boolean,
): { eligible: boolean; reasons: string[] } {
  if (!sandboxEnabled) return { eligible: false, reasons: [] }
  const analysis = analyzeShellCommand(command, workspaceRoot)
  if (analysis.verdict !== 'ambiguous') return { eligible: false, reasons: [] }
  return { eligible: true, reasons: analysis.reasons }
}

export function shellSandboxFailureShouldOfferUnsandboxedRetry(
  command: string,
  workspaceRoot: string | null,
  ranOutsideSandbox: boolean,
): boolean {
  // A reactive elevation is meaningful only after a contained attempt. Trusted
  // routing, an up-front approval, and other outside-sandbox paths already made
  // the requested escape; repeating the identical command cannot fix a sandbox
  // denial and would produce a misleading second approval.
  if (ranOutsideSandbox) return false
  const analysis = analyzeShellCommand(command, workspaceRoot)
  // sandbox/ambiguous commands ran *inside* seatbelt, so a sandbox-caused failure is
  // a genuine block worth retrying outside (e.g. `gh` denied network, Playwright FS).
  if (analysis.verdict !== 'external') return true
  // Hard-external commands already ran outside the sandbox, so only offer a retry for
  // filesystem-escape reasons; a network failure there isn't a sandbox artifact.
  return analysis.reasons.some((reason) => shellReasonRequiresOutsideSandbox(reason))
}

function shellReasonRequiresOutsideSandbox(reason: string): boolean {
  return /outside workspace|home directory|\$HOME|system path|global temp|parent directory|privilege escalation|process kill|system package manager|Homebrew/i.test(
    reason,
  )
}

export function mcpToolLabel(toolName: string): string {
  const parts = toolName.split('__')
  const server = parts[1]
  if (parts[0] === 'mcp' && parts.length >= 3 && server !== undefined) {
    return `${server}/${parts.slice(2).join('__')}`
  }
  return toolName
}

/**
 * The bare tool name with the `mcp__<server>__` prefix stripped. For a
 * non-prefixed name (or a malformed one) the input is returned unchanged.
 */
export function bareMcpToolName(toolName: string): string {
  const parts = toolName.split('__')
  if (parts[0] === 'mcp' && parts.length >= 3) {
    return parts.slice(2).join('__')
  }
  return toolName
}

/**
 * Leading verbs that make a tool name *structurally* read-only. These are the
 * standard read/query verbs used across MCP servers (e.g. `list_activities`,
 * `get_athlete_profile`, `search_code`, `read_file`) and match nothing that
 * mutates state. The set is intentionally tight — anything outside it prompts.
 */
const READ_ONLY_TOOL_NAME_VERBS = [
  'list',
  'get',
  'read',
  'search',
  'fetch',
  'describe',
  'show',
  'find',
  'query',
  'count',
] as const

/**
 * Whether a tool's NAME is structurally read-only: it begins with a known
 * read-only verb bounded by the end of the name, a `_`/`-` separator, a digit,
 * or a camelCase hump. So `get`, `get_x`, `get-x`, `getX` all qualify, but
 * `getaway` and `settings` do not.
 *
 * This is a *local* structural check, independent of any server-reported hint.
 * The auto-allow gate requires BOTH this and a read-only hint, so a compromised
 * server can no longer self-declare its way past the prompt with the hint alone.
 */
export function isStructurallyReadOnlyMcpToolName(toolName: string | undefined): boolean {
  if (!toolName) return false
  const name = bareMcpToolName(toolName).trim()
  if (!name) return false
  const lower = name.toLowerCase()
  return READ_ONLY_TOOL_NAME_VERBS.some((verb) => {
    if (!lower.startsWith(verb)) return false
    const rest = name.slice(verb.length)
    if (rest === '') return true
    const next = rest.charAt(0)
    return next === '_' || next === '-' || /[A-Z0-9]/.test(next)
  })
}

export type McpPermissionDecision =
  | { action: 'allow'; reasons: string[] }
  | { action: 'prompt'; reasons: string[] }

export interface McpPermissionInput {
  /** Full tool name (`mcp__<server>__<tool>`), used for the structural read-only name check. */
  toolName?: string | undefined
  /** Server-reported annotation hints for the tool, if any. */
  annotations?: McpToolAnnotations | undefined
  /** The user previously chose "always allow" for this exact tool. */
  remembered: boolean
  /** Setting: auto-run tools the server flags as read-only. */
  autoAllowReadOnly: boolean
  /**
   * The tool comes from one of Copse's own bundled in-process servers (e.g. the
   * canvas). These are first-party and sandboxed with no host access, so they
   * auto-run without prompting — there is no external party to approve.
   */
  bundled?: boolean
}

/**
 * Decide whether an MCP tool call may run without prompting. Destructive hints
 * always win over read-only auto-allow; remembering is an explicit user opt-in.
 */
export function decideMcpPermission(input: McpPermissionInput): McpPermissionDecision {
  if (input.remembered) {
    return { action: 'allow', reasons: ['previously allowed for this tool'] }
  }

  const ann = input.annotations
  if (ann?.destructiveHint) {
    return { action: 'prompt', reasons: ['tool is flagged as destructive'] }
  }
  // First-party bundled servers we ship are trusted; a destructive hint above
  // still prompts as a backstop, but otherwise they run without approval.
  if (input.bundled) {
    return { action: 'allow', reasons: ['first-party bundled tool'] }
  }
  // Auto-allow only when the tool NAME is structurally read-only AND the server
  // hint agrees. The name check is a local, non-forgeable gate: a compromised
  // server can no longer self-declare `readOnlyHint` to skip the prompt on a
  // mutating-named tool (issue #661). Anything else always prompts.
  if (ann?.readOnlyHint && input.autoAllowReadOnly) {
    if (isStructurallyReadOnlyMcpToolName(input.toolName)) {
      return { action: 'allow', reasons: ['read-only tool name and read-only hint'] }
    }
    return {
      action: 'prompt',
      reasons: ['read-only hint not corroborated by a read-only tool name'],
    }
  }

  return { action: 'prompt', reasons: ['external MCP tool requires approval'] }
}

/** Build a human-readable list of annotation hints for the approval dialog. */
export function describeMcpAnnotations(ann: McpToolAnnotations | undefined): string[] {
  if (!ann) return []
  const hints: string[] = []
  if (ann.readOnlyHint) hints.push('Read-only')
  if (ann.destructiveHint) hints.push('Destructive')
  if (ann.openWorldHint) hints.push('May access external systems')
  return hints
}

export type WebPermissionDecision =
  | { action: 'allow'; origin: string; reasons: string[] }
  | { action: 'prompt'; origin: string; reasons: string[] }
  | { action: 'deny'; origin: string | null; reasons: string[] }

export function decideWebFetchPermission(input: {
  url: string
  allowedOrigins: readonly string[]
  allowUserApproval: boolean
}): WebPermissionDecision {
  let parsed: URL
  try {
    parsed = parseFetchUrl(input.url)
  } catch (error) {
    return {
      action: 'deny',
      origin: null,
      reasons: [error instanceof Error ? error.message : 'invalid URL'],
    }
  }

  const origin = webOriginKey(parsed)
  if (isWebOriginAllowed(parsed, input.allowedOrigins)) {
    return { action: 'allow', origin, reasons: ['origin is already allowed'] }
  }
  if (!input.allowUserApproval) {
    return { action: 'deny', origin, reasons: ['new web origin approvals are disabled'] }
  }
  return { action: 'prompt', origin, reasons: ['web origin requires approval'] }
}

export function fetchUrlFromArgs(args: unknown): string | null {
  if (typeof args !== 'object' || args === null || !('url' in args)) return null
  const url = (args as { url?: unknown }).url
  return typeof url === 'string' ? url : null
}
