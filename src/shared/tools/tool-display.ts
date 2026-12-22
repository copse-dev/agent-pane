import { truncateLine } from '@copse/std/one-line-text.ts'
import { summarizePatch, type PatchFileSummary } from '../patch/apply-patch.ts'
import type { ToolCall } from '@shared/types'
import { isRecord } from '@shared/unknown-value.ts'
import { humanizeIdentifier } from '@shared/humanize-identifier.ts'
import { isThreadProposalCall } from '@shared/threads/thread-proposal.ts'
import { isReviewerInputCall } from '@shared/threads/reviewer-input.ts'
import type { ToolRun, ToolRunStep } from './tool-runs.ts'
import {
  acpDelegateKind,
  copseToolCallName,
  isAcpDelegateToolCall,
  isCopseToolCall,
  normalizeCopseToolName,
} from './copse-tool-call.ts'

/** Progressive while a tool is in flight; past once it settles (done/error). */
export type ToolLabelTense = 'running' | 'done'

interface DualLabel {
  running: string
  done: string
}

function pickLabel(label: DualLabel | string, tense: ToolLabelTense): string {
  return typeof label === 'string' ? label : label[tense]
}

function tenseFromStatus(status: ToolCall['status']): ToolLabelTense {
  return status === 'running' ? 'running' : 'done'
}

const TOOL_DISPLAY_NAMES: Record<string, DualLabel | string> = {
  explore: { running: 'Exploring files', done: 'Explored files' },
  read_explored: { running: 'Quoting explored lines', done: 'Quoted explored lines' },
  read_file: { running: 'Reading file', done: 'Read file' },
  read_thread: { running: 'Reading conversation', done: 'Read conversation' },
  search_project_context: {
    running: 'Searching project history',
    done: 'Searched project history',
  },
  read_project_context: { running: 'Reading project history', done: 'Read project history' },
  list_dir: { running: 'Listing directory', done: 'Listed directory' },
  search_code: { running: 'Searching code', done: 'Searched code' },
  search_codebase: { running: 'Searching codebase', done: 'Searched codebase' },
  semantic_search: { running: 'Searching codebase', done: 'Searched codebase' },
  find_files: { running: 'Finding files', done: 'Found files' },
  web_search: { running: 'Searching the web', done: 'Searched the web' },
  fetch_url: { running: 'Fetching page', done: 'Fetched page' },
  browser_preview: { running: 'Opening preview', done: 'Opened preview' },
  browser_navigate: { running: 'Opening browser', done: 'Opened browser' },
  browser_snapshot: { running: 'Taking page snapshot', done: 'Took page snapshot' },
  browser_screenshot: { running: 'Taking screenshot', done: 'Took screenshot' },
  image_gen: { running: 'Generating image', done: 'Generated image' },
  ask_classifier: { running: 'Asking classifier', done: 'Asked classifier' },
  browser_click: { running: 'Clicking element', done: 'Clicked element' },
  browser_type: { running: 'Typing text', done: 'Typed text' },
  browser_tabs: { running: 'Listing browser tabs', done: 'Listed browser tabs' },
  present_visual_evidence: {
    running: 'Presenting visual evidence',
    done: 'Presented visual evidence',
  },
  init_submodules: { running: 'Checking out submodules', done: 'Checked out submodules' },
  git_status: { running: 'Checking git status', done: 'Checked git status' },
  git_diff: { running: 'Viewing git diff', done: 'Viewed git diff' },
  git_log: { running: 'Viewing git log', done: 'Viewed git log' },
  git_show: { running: 'Viewing git commit', done: 'Viewed git commit' },
  git_fetch: { running: 'Fetching from origin', done: 'Fetched from origin' },
  gh_pr_list: { running: 'Listing pull requests', done: 'Listed pull requests' },
  gh_pr_view: { running: 'Viewing pull request', done: 'Viewed pull request' },
  gh_run_list: { running: 'Listing CI runs', done: 'Listed CI runs' },
  gh_run_view: { running: 'Viewing CI run logs', done: 'Viewed CI run logs' },
  gh_api_read: { running: 'Reading GitHub API', done: 'Read GitHub API' },
  investigate_ci: { running: 'Investigating CI', done: 'Investigated CI' },
  delegate_step: { running: 'Delegating step', done: 'Delegated step' },
  task: { running: 'Running agent', done: 'Ran agent' },
  get_ci_status: { running: 'Checking CI status', done: 'Checked CI status' },
  wait_for_ci_checks: { running: 'Waiting for CI', done: 'Waited for CI' },
  get_ci_failure_logs: { running: 'Fetching CI failure logs', done: 'Fetched CI failure logs' },
  write_file: { running: 'Writing file', done: 'Wrote file' },
  str_replace: { running: 'Replacing in file', done: 'Replaced in file' },
  apply_patch: { running: 'Applying patch', done: 'Applied patch' },
  delete_file: { running: 'Deleting file', done: 'Deleted file' },
  rename_file: { running: 'Renaming file', done: 'Renamed file' },
  make_directory: { running: 'Creating directory', done: 'Created directory' },
  run_shell: { running: 'Running command', done: 'Ran command' },
  run_background: { running: 'Starting background task', done: 'Started background task' },
  run_code: { running: 'Running code', done: 'Ran code' },
  read_terminal: { running: 'Reading shell', done: 'Read shell' },
  video_frames: { running: 'Reading video', done: 'Read video' },
  ask_user: { running: 'Asking user', done: 'Asked user' },
  request_review_input: { running: 'Saving question', done: 'Saved question' },
  propose_thread: { running: 'Proposing a thread', done: 'Proposed a thread' },
  lookup_saved_machine: {
    running: 'Looking up a saved machine',
    done: 'Looked up a saved machine',
  },
  update_todos: { running: 'Updating plan', done: 'Updated plan' },
  run_checkup: { running: 'Running checkup', done: 'Ran checkup' },
  container_run: {
    running: 'Running unattended in a container',
    done: 'Ran unattended in a container',
  },
  preflight_worktree: { running: 'Checking worktree', done: 'Checked worktree' },
  prepare_worktree: { running: 'Preparing worktree', done: 'Prepared worktree' },
  coordination_check: { running: 'Checking overlapping work', done: 'Checked overlapping work' },
  coordination_note: { running: 'Sending peer note', done: 'Sent peer note' },
  coordination_read: { running: 'Reading peer notes', done: 'Read peer notes' },
  // Deliberately ungrouped: the switch from reading the user's checkout to the
  // thread's own worktree should stand out in the transcript.
  request_write_access: { running: 'Creating worktree', done: 'Created worktree' },
}

interface ToolGroupDef {
  tools: string[]
  label: DualLabel
}

const TOOL_GROUPS: Record<string, ToolGroupDef> = {
  reading: {
    tools: [
      'explore',
      'read_explored',
      'read_file',
      'list_dir',
      'video_frames',
      'preflight_worktree',
    ],
    label: { running: 'Reading files', done: 'Read files' },
  },
  searching: {
    tools: ['search_code', 'search_codebase', 'semantic_search', 'find_files'],
    label: { running: 'Searching', done: 'Searched' },
  },
  web: {
    tools: ['web_search', 'fetch_url'],
    label: { running: 'Fetching from web', done: 'Fetched from web' },
  },
  browser: {
    tools: [
      'browser_preview',
      'browser_navigate',
      'browser_snapshot',
      'browser_screenshot',
      'browser_click',
      'browser_type',
      'browser_tabs',
      'present_visual_evidence',
    ],
    label: { running: 'Using browser', done: 'Used browser' },
  },
  git: {
    tools: [
      'git_status',
      'git_diff',
      'git_log',
      'git_show',
      'git_fetch',
      'gh_pr_list',
      'gh_pr_view',
      'gh_run_list',
      'gh_run_view',
      'gh_api_read',
      'get_ci_status',
      'wait_for_ci_checks',
      'get_ci_failure_logs',
    ],
    label: { running: 'Checking git', done: 'Checked git' },
  },
  writing: {
    tools: [
      'write_file',
      'str_replace',
      'apply_patch',
      'delete_file',
      'rename_file',
      'make_directory',
    ],
    label: { running: 'Editing files', done: 'Edited files' },
  },
  shell: {
    tools: ['run_shell', 'run_background', 'read_terminal', 'prepare_worktree'],
    label: { running: 'Running commands', done: 'Ran commands' },
  },
}

const TOOL_TO_GROUP = new Map<string, string>(
  Object.entries(TOOL_GROUPS).flatMap(([key, { tools }]) => tools.map((name) => [name, key])),
)

// External ACP agents don't use the built-in tool names, but they do tag each
// call with a coarse ACP `kind`. Mapping the kind onto the same group keys lets
// their cards collapse and read like the native ones (e.g. a run of reads →
// "Read files"). `'other'`/`'think'` stay ungrouped (they never reach here —
// the adapter only carries meaningful kinds).
const ACP_KIND_TO_GROUP: Record<string, string> = {
  execute: 'shell',
  read: 'reading',
  edit: 'writing',
  delete: 'writing',
  move: 'writing',
  search: 'searching',
  fetch: 'web',
}

export type ToolCallDisplayItem =
  | {
      type: 'rollup'
      key: string
      label: string
      children: ToolCallDisplayItem[]
      toolCalls: ToolCall[]
    }
  // One member message of a cross-message run, nested inside the run's rollup.
  // Carries its message id so the view can hang that message's reasoning trail
  // (which streams separately) on the right step.
  | {
      type: 'step'
      key: string
      label: string
      messageId: string
      children: ToolCallDisplayItem[]
      toolCalls: ToolCall[]
    }
  | { type: 'group'; key: string; label: string; toolCalls: ToolCall[] }
  | { type: 'individual'; toolCall: ToolCall; label: string }

const MCP_GROUP_PREFIX = 'mcp:'
const TURN_ROLLUP_KEY = 'turn'
export const RUN_ROLLUP_KEY = 'run'

interface ParsedMcp {
  server: string
  tool: string
}

function parseMcp(name: string): ParsedMcp | null {
  const match =
    /^mcp__([\w.-]+?)__([\w.-]+)$/i.exec(name) ?? /^mcp\.([\w-]+)\.([\w.-]+)$/i.exec(name)
  const server = match?.[1]
  const tool = match?.[2]
  return server && tool ? { server, tool } : null
}

/** Human label for a tool name. Defaults to past/settled tense. */
export function getToolDisplayName(name: string, tense: ToolLabelTense = 'done'): string {
  const known = TOOL_DISPLAY_NAMES[normalizeCopseToolName(name)]
  if (known) return pickLabel(known, tense)
  const mcp = parseMcp(name)
  // Codex reports connection failures as synthetic MCP startup calls. Their
  // server is the useful identity; stripping it makes every failure "Startup".
  if (mcp?.tool === 'startup') return `${humanizeIdentifier(mcp.server)} startup`
  if (mcp) return humanizeIdentifier(mcp.tool)
  // Strip known MCP/ACP server prefixes (dot or underscore notation) so the
  // user sees just the tool name, not the internal server alias.
  const stripped = name.replace(/^(?:Mcp\.[^.]+\.|mcp__[^_]+__)/i, '')
  if (stripped !== name) return humanizeIdentifier(stripped)
  return humanizeIdentifier(normalizeCopseToolName(name))
}

function stringArg(args: unknown, key: string): string | null {
  if (!isRecord(args)) return null
  const value = args[key]
  return typeof value === 'string' && value.length > 0 ? value : null
}

function fileEditPath(args: unknown): string | null {
  return stringArg(args, 'path')
}

// File-edit tools surface a workspace-relative path so the card can deep-link to
// the file's diff. `rename_file` keys its source on `from` instead of `path`.
const FILE_EDIT_PATH_ARG: Record<string, string> = {
  write_file: 'path',
  str_replace: 'path',
  delete_file: 'path',
  rename_file: 'from',
  make_directory: 'path',
}

/** Files an `apply_patch` call names, read tolerantly from its (possibly still streaming) input. */
export function getApplyPatchFiles(tc: ToolCall): PatchFileSummary[] {
  const input = stringArg(tc.args, 'input')
  return input === null ? [] : summarizePatch(input)
}

/** Workspace-relative path a file-edit tool touched, or null for non-edit tools. */
export function getToolEditPath(tc: ToolCall): string | null {
  const name = copseToolCallName(tc)
  if (name === 'apply_patch') return getApplyPatchFiles(tc)[0]?.path ?? null
  const key = FILE_EDIT_PATH_ARG[name]
  if (!key) return null
  return stringArg(tc.args, key)
}

// Commands are almost always prefixed with `cd <workspace> && ` so the agent
// runs from the project root. That prefix is noise in the UI — strip a single
// leading `cd <path> && ` (quoted or bare path).
const SHELL_CD_PREFIX_RE = /^\s*cd\s+(?:'[^']*'|"[^"]*"|[^\s&|;]+)\s*&&\s*/

export function stripShellCdPrefix(command: string): string {
  return command.replace(SHELL_CD_PREFIX_RE, '')
}

const SHELL_LABEL_MAX = 96

/** A compact, single-line command for a tool header: cd-prefix stripped, collapsed, capped. */
export function shellCommandLabel(command: string): string {
  return truncateLine(stripShellCdPrefix(command), SHELL_LABEL_MAX)
}

function shellCommandArg(args: unknown): string | null {
  if (!isRecord(args)) return null
  const command = args['command']
  return typeof command === 'string' && command.trim() ? command : null
}

/** The cd-stripped command strings for any run_shell tool calls in `toolCalls`. */
export function shellCommandsFromToolCalls(toolCalls: ToolCall[]): string[] {
  const commands: string[] = []
  for (const tc of toolCalls) {
    if (!isCopseToolCall(tc, 'run_shell') || tc.status === 'error') continue
    const command = shellCommandArg(tc.args)
    if (command) commands.push(stripShellCdPrefix(command).trim())
  }
  return commands
}

/** `Deferred <path>`: a held-back edit names what it would have changed, never `Edited`. */
function deferredCallLabel(tc: ToolCall): string {
  const patchFiles = copseToolCallName(tc) === 'apply_patch' ? getApplyPatchFiles(tc) : []
  if (patchFiles.length > 1) return `Deferred ${String(patchFiles.length)} files`
  const path = getToolEditPath(tc)
  return path ? `Deferred ${path}` : 'Deferred edit'
}

/**
 * Human label for a tool card — file edits show `Edited <path>` (or progressive
 * while running) and shell commands surface the actual (cd-stripped) command
 * instead of a generic name, so the user can see what ran without expanding.
 */
export function getToolCallLabel(tc: ToolCall): string {
  if (tc.deferred === true) return deferredCallLabel(tc)
  const tense = tenseFromStatus(tc.status)
  // ACP can repeat the raw MCP identifier as its title. That is an identity,
  // not a human description, and must follow the same formatting as `name`.
  const mcpTitle =
    tc.title &&
    (parseMcp(tc.title) || (normalizeCopseToolName(tc.title) !== tc.title && !/\s/.test(tc.title)))
      ? tc.title
      : undefined
  const name = copseToolCallName({ ...tc, name: mcpTitle ?? tc.name })
  const title = tc.title && !mcpTitle && !/^MCP\s*:\s*tool$/i.test(tc.title) ? tc.title : undefined
  if (name === 'run_background' && tc.commandPhase?.state === 'not_started') {
    return 'Did not start background task'
  }
  if (name === 'read_skill') {
    const skillName = stringArg(tc.args, 'name')
    if (skillName) {
      if (tc.status === 'running') return `Loading skill ${skillName}`
      if (tc.status === 'error') return `Skill ${skillName}`
      if (tc.result?.startsWith('Skill activated by the model: ')) {
        return `Activated skill ${skillName}`
      }
      return `Read skill ${skillName}`
    }
  }
  if (name === 'write_file' || name === 'str_replace') {
    const path = fileEditPath(tc.args)
    if (path) return tense === 'running' ? `Editing ${path}` : `Edited ${path}`
  }
  if (name === 'apply_patch') {
    const files = getApplyPatchFiles(tc)
    if (files.length === 1) {
      const only = files[0]?.path ?? ''
      return tense === 'running' ? `Patching ${only}` : `Patched ${only}`
    }
    if (files.length > 1) {
      return tense === 'running'
        ? `Patching ${String(files.length)} files`
        : `Patched ${String(files.length)} files`
    }
  }
  if (name === 'delete_file') {
    const path = fileEditPath(tc.args)
    if (path) return tense === 'running' ? `Deleting ${path}` : `Deleted ${path}`
  }
  if (name === 'rename_file') {
    const from = stringArg(tc.args, 'from')
    const to = stringArg(tc.args, 'to')
    if (from && to) {
      return tense === 'running' ? `Renaming ${from} → ${to}` : `Renamed ${from} → ${to}`
    }
  }
  if (name === 'make_directory') {
    const path = fileEditPath(tc.args)
    if (path) {
      return tense === 'running' ? `Creating directory ${path}` : `Created directory ${path}`
    }
  }
  // A custom agent's identity is the point of its card, so the label carries the
  // agent's name rather than a generic "Ran agent". The session is authoritative
  // (it survives a reload); `subagent_type` is the fallback while the call is
  // still being streamed and no session has been attached yet.
  if (name === 'task') {
    const agentName = tc.subagent?.agentName ?? stringArg(tc.args, 'subagent_type')
    if (agentName) {
      return tense === 'running' ? `Running ${agentName}` : `Ran ${agentName}`
    }
  }
  if (name === 'run_shell' || tc.kind === 'execute') {
    // ACP shells (`kind: 'execute'`) may carry the command in `rawInput`; when
    // they don't, the ACP title (the tool's `name`) is already the command.
    // Commands are tenseless — the same string works while running and after.
    const command = shellCommandArg(tc.args)
    if (command) return shellCommandLabel(command)
    // Claude's ACP titles shells with the full command, so cap it like `command`.
    if (title) return shellCommandLabel(title)
  }
  // ACP keeps a user-facing title distinct from its programmatic identity.
  // Use it for display without sacrificing `name` for grouping and behavior.
  if (title) return title
  // An ACP agent's own subagent dispatch (Claude Code's `Agent` tool) reports
  // no title before it picks a task, so name it the way the native `task`
  // tool's agentName fallback does, just above.
  if (isAcpDelegateToolCall(tc)) {
    const agentKind = acpDelegateKind(tc)
    return tense === 'running' ? `Running ${agentKind ?? 'agent'}` : `Ran ${agentKind ?? 'agent'}`
  }
  return getToolDisplayName(tc.programmaticName ?? mcpTitle ?? tc.name, tense)
}

export function getToolGroupKey(name: string, kind?: string): string | null {
  const builtIn = TOOL_TO_GROUP.get(normalizeCopseToolName(name))
  if (builtIn) return builtIn
  const mcp = parseMcp(name)
  if (mcp) {
    if (mcp.server === 'copse.git') return 'git'
    if (mcp.server === 'copse.run') return 'shell'
    return `${MCP_GROUP_PREFIX}${mcp.server}`
  }
  if (kind && ACP_KIND_TO_GROUP[kind]) return ACP_KIND_TO_GROUP[kind]
  return null
}

export function getToolGroupLabel(key: string, tense: ToolLabelTense = 'done'): string {
  if (key.startsWith(MCP_GROUP_PREFIX)) {
    return humanizeIdentifier(key.slice(MCP_GROUP_PREFIX.length))
  }
  const group = TOOL_GROUPS[key]
  if (!group) return key
  return pickLabel(group.label, tense)
}

export function aggregateToolStatus(toolCalls: ToolCall[]): ToolCall['status'] {
  if (toolCalls.some((tc) => tc.status === 'running')) return 'running'
  if (toolCalls.some((tc) => tc.status === 'error')) return 'error'
  return 'done'
}

// Successful and failed calls aggregate into separate cards so a batch of
// identical failures collapses into one error group rather than spamming the
// timeline with indistinguishable rows. The suffix keeps the two buckets'
// group keys (and thus their DOM ids / expansion state) distinct.
const ERROR_BUCKET_SUFFIX = '::errors'

function bucketKey(groupKey: string, isError: boolean): string {
  return isError ? `${groupKey}${ERROR_BUCKET_SUFFIX}` : groupKey
}

/** A deferred call did none of its group's work, so it never joins or counts toward one. */
function displayGroupKey(tc: ToolCall): string | null {
  return tc.deferred === true ? null : getToolGroupKey(tc.programmaticName ?? tc.name, tc.kind)
}

function buildGroupedDisplayItems(toolCalls: ToolCall[]): ToolCallDisplayItem[] {
  if (toolCalls.length === 0) return []

  const groupMembers = new Map<string, ToolCall[]>()
  for (const tc of toolCalls) {
    const groupKey = displayGroupKey(tc)
    if (!groupKey) continue
    const key = bucketKey(groupKey, tc.status === 'error')
    const members = groupMembers.get(key) ?? []
    members.push(tc)
    groupMembers.set(key, members)
  }

  const result: ToolCallDisplayItem[] = []
  const emittedGroups = new Set<string>()

  for (const tc of toolCalls) {
    const groupKey = displayGroupKey(tc)
    if (!groupKey) {
      result.push({ type: 'individual', toolCall: tc, label: getToolCallLabel(tc) })
      continue
    }

    const key = bucketKey(groupKey, tc.status === 'error')
    const members = groupMembers.get(key)
    if (members && members.length >= 2) {
      if (!emittedGroups.has(key)) {
        emittedGroups.add(key)
        const tense = tenseFromStatus(aggregateToolStatus(members))
        result.push({
          type: 'group',
          key,
          label: getToolGroupLabel(groupKey, tense),
          toolCalls: members,
        })
      }
      continue
    }

    result.push({ type: 'individual', toolCall: tc, label: getToolCallLabel(tc) })
  }

  return result
}

/**
 * Collapsed summary for a turn's tools. Progressive while any call is running
 * (`Using 12 tools` / `Reading files`); past once settled (`Used 12 tools` /
 * `Read files`). Failures stay visible on the collapsed line.
 */
export function summarizeToolTurn(toolCalls: ToolCall[], items: ToolCallDisplayItem[]): string {
  const n = toolCalls.length
  if (n === 0) return ''
  if (n === 1) {
    const only = toolCalls[0]
    return only ? getToolCallLabel(only) : ''
  }

  const status = aggregateToolStatus(toolCalls)
  const failed = toolCalls.filter((tc) => tc.status === 'error').length
  let base: string
  if (status === 'running') {
    base = `Using ${String(n)} tools`
  } else if (items.length === 1 && items[0]?.type === 'group') {
    base = items[0].label
  } else {
    base = `Used ${String(n)} tools`
  }

  if (failed > 0) {
    return `${base} · ${String(failed)} failed`
  }
  return base
}

export interface ToolDisplayOptions {
  /**
   * Wrap even a single regular tool so a co-located reasoning trail can nest
   * inside the rollup summary (rather than floating above it).
   */
  forceRollup?: boolean
  /**
   * Calls the user interrupted. The host records them as errors so the next
   * model never assumes they completed, but they are not failures to surface:
   * they stay inside the rollup rather than beside it. Only the renderer knows
   * the turn outcome that makes this call.
   */
  isInterrupted?: (toolCall: ToolCall) => boolean
}

/** A genuine failure: it stays visible beside the rollup instead of inside it. */
function isSurfacedFailure(tc: ToolCall, opts: ToolDisplayOptions | undefined): boolean {
  return tc.status === 'error' && opts?.isInterrupted?.(tc) !== true
}

/**
 * Build the cards for a message's tool calls. Subagent runs stay as top-level
 * cards (they have their own timeline). Everything else collapses into one
 * quiet turn rollup when there are two or more calls — including Cursor cloud /
 * ACP titles that never map onto a built-in group — unless every call failed:
 * failures stay visible beside the rollup, so it would be empty.
 *
 * `forceRollup` wraps even a single regular tool so a co-located reasoning trail
 * can nest inside the rollup summary (rather than floating above it).
 */
export function buildToolCallDisplayItems(
  toolCalls: ToolCall[],
  opts?: ToolDisplayOptions,
): ToolCallDisplayItem[] {
  if (toolCalls.length === 0) return []
  const isVisibleFailure = (tc: ToolCall): boolean => isSurfacedFailure(tc, opts)

  const subagents: ToolCall[] = []
  const proposals: ToolCall[] = []
  const regular: ToolCall[] = []
  for (const tc of toolCalls) {
    if (tc.subagent) subagents.push(tc)
    // A proposed thread is an offer addressed to the user, so it keeps a
    // top-level card for the same reason a subagent does: folded into
    // `Used 12 tools` it is an offer nobody is ever shown.
    else if (isThreadProposalCall(tc) || isReviewerInputCall(tc)) proposals.push(tc)
    else regular.push(tc)
  }

  const result: ToolCallDisplayItem[] = []
  const grouped = buildGroupedDisplayItems(regular)
  // When every call failed, nothing would sit inside the rollup: it would only
  // repeat the failure count above the cards that already show it. A forced
  // rollup is kept because it hosts nested reasoning even with no calls inside.
  const hasQuietCall = regular.some((tc) => !isVisibleFailure(tc))
  if (
    (hasQuietCall && regular.length >= 2) ||
    (opts?.forceRollup === true && regular.length >= 1)
  ) {
    result.push({
      type: 'rollup',
      key: TURN_ROLLUP_KEY,
      label: summarizeToolTurn(regular, grouped),
      // One disclosure for quiet work; failed calls stay visible beside it.
      // A call the user interrupted is not a failure, so it stays folded in.
      children: buildGroupedDisplayItems(regular.filter((tc) => !isVisibleFailure(tc))),
      toolCalls: regular,
    })
    result.push(...buildGroupedDisplayItems(regular.filter(isVisibleFailure)))
  } else {
    result.push(...grouped)
  }

  for (const tc of [...subagents, ...proposals]) {
    result.push({ type: 'individual', toolCall: tc, label: getToolCallLabel(tc) })
  }
  return result
}

/**
 * Subagent runs keep their own top-level timeline card on the message that
 * started them, even when that message's regular tools have moved into a
 * cross-message run rollup anchored elsewhere.
 */
export function buildSubagentDisplayItems(toolCalls: ToolCall[]): ToolCallDisplayItem[] {
  return toolCalls
    .filter((tc) => tc.subagent)
    .map((tc) => ({ type: 'individual', toolCall: tc, label: getToolCallLabel(tc) }))
}

/**
 * Collapsed summary for a whole run. The small-model polish leads once it has
 * landed, with the operation count, step depth and failures trailing it as
 * secondary metadata; until then the deterministic `Used N tools` holds the
 * line, exactly as a single-message rollup does.
 */
export function summarizeToolRun(run: ToolRun): string {
  const n = run.toolCalls.length
  const status = aggregateToolStatus(run.toolCalls)
  const failed = run.toolCalls.filter((tc) => tc.status === 'error').length
  const polished = run.summary?.trim()
  const parts: string[] = []
  if (polished) {
    parts.push(polished, `${String(n)} ${n === 1 ? 'tool' : 'tools'}`)
  } else {
    parts.push(status === 'running' ? `Using ${String(n)} tools` : `Used ${String(n)} tools`)
  }
  parts.push(`${String(run.steps.length)} steps`)
  if (failed > 0) parts.push(`${String(failed)} failed`)
  return parts.join(' · ')
}

/**
 * Heading for one step. Prefers that message's own rollup polish; otherwise the
 * same canned label a single-message rollup would have shown. A step that
 * contributed only reasoning has no tools to name.
 */
function summarizeToolRunStep(step: ToolRunStep, children: ToolCallDisplayItem[]): string {
  const polished = step.summary?.trim()
  if (!polished) return summarizeToolTurn(step.toolCalls, children) || 'Reasoned'
  // summarizeToolTurn appends the failure count itself; the polished label
  // replaces it, so carry the failures over rather than losing them.
  const failed = step.toolCalls.filter((tc) => tc.status === 'error').length
  return failed > 0 ? `${polished} · ${String(failed)} failed` : polished
}

/**
 * Build the cards for a whole presentation run. A single-step run is exactly
 * the per-message rollup it replaces — the nesting only appears once the run
 * actually spans more than one assistant message, where each member becomes a
 * step inside the shared summary. The run rollup is always kept (it hosts the
 * steps' reasoning trails); failed calls leave their step and sit beside it,
 * as they do beside a single-message rollup.
 *
 * Only the run's *regular* calls are covered here; subagent cards stay on their
 * own message (see {@link buildSubagentDisplayItems}).
 */
export function buildToolRunDisplayItems(
  run: ToolRun,
  opts?: ToolDisplayOptions,
): ToolCallDisplayItem[] {
  if (run.steps.length < 2) return buildToolCallDisplayItems(run.toolCalls, opts)
  const isVisibleFailure = (tc: ToolCall): boolean => isSurfacedFailure(tc, opts)

  const children: ToolCallDisplayItem[] = run.steps.map((step) => ({
    type: 'step',
    key: `step:${step.messageId}`,
    label: summarizeToolRunStep(step, buildGroupedDisplayItems(step.toolCalls)),
    messageId: step.messageId,
    children: buildGroupedDisplayItems(step.toolCalls.filter((tc) => !isVisibleFailure(tc))),
    toolCalls: step.toolCalls,
  }))

  return [
    {
      type: 'rollup',
      key: RUN_ROLLUP_KEY,
      label: summarizeToolRun(run),
      children,
      toolCalls: run.toolCalls,
    },
    ...buildGroupedDisplayItems(run.toolCalls.filter(isVisibleFailure)),
  ]
}
