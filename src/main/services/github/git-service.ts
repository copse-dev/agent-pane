import * as fsp from 'node:fs/promises'
import { constants as fsConstants } from 'node:fs'
import { createHash } from 'node:crypto'
import { join, posix, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { errorMessage } from '@shared/errors.ts'
import { resolvePathWithinRoot, toRelativePathWithinRoot } from '../workspace.ts'
import { getActiveWorkspaceFs } from '../workspace-fs/get-workspace-fs.ts'
import { runCommand, type CommandResult, type RunCommandOptions } from '../exec/command-runner.ts'
import { snapshotWorkingTree, type WorkingTreeSnapshotHead } from '../git-snapshot.mts'
import { envForRendererChildProcess } from '../exec/child-process-env.ts'
import { afterSandboxedCommand, spawnInProjectSandbox } from '../../project-sandbox/spawn.ts'
import { isSpawnableWorkingDirectory } from '../../project-sandbox/spawn-cwd.ts'
import { isProjectSandboxEnabled } from '../../project-sandbox/enabled.ts'
import {
  ensureWorkspaceTmpDir,
  gitBackupSandboxOverlay,
  readOnlyWorkspaceSandboxOverlay,
} from '../../project-sandbox/config.ts'
import { leaseGitSshEnv } from '../ssh-workspace/git-ssh-env.ts'
import { internalGitEnv, withGitInvocationArgs } from '../security/git-invocation.ts'
import { isActiveSshWorkspace } from '../ssh-workspace/execution-target.ts'
import { isGitAvailableForTarget } from '../tool-availability.ts'
import { detectLanguage } from '../language.ts'
import { parseGithubRepoSlug } from '@shared/git/github-link-steering.ts'
import { describeBranchCheckoutFailure } from '@shared/git/branch-held.ts'
import { imageMimeType } from '@shared/fs/image-path.ts'
import { computeLineDiffStats } from '@shared/diff/line-stats.ts'
import {
  DEFAULT_GIT_BRANCH,
  type GitBranchInfo,
  type GitChange,
  type GitChangeStatus,
  type GitCommittedChanges,
  type GitFileDiff,
  type GitLineSelection,
  type GitPromptState,
  type GitStageResult,
  type GitStatusResult,
  type SessionBackup,
  type ThreadChangeSummary,
} from '@shared/types/git.ts'
import { isNonNull } from '@shared/nullish.ts'
import { selectHunks } from './git-hunk-select.ts'

/**
 * A local checkout can vanish while the app still holds a path to it — a
 * deleted scratch worktree, an unmounted volume, a project record that outlived
 * its folder. Git cannot even start there, and the raw spawn failure escapes as
 * an opaque `spawn /bin/bash ENOENT` rejection (see
 * {@link isSpawnableWorkingDirectory}) rather than something a caller handles.
 * Report it as what it is instead: a failed git command, which every caller in
 * this module already copes with. Remote roots live on the SSH host, so they
 * are never probed against this filesystem.
 */
async function isRootReachable(root: string): Promise<boolean> {
  return isActiveSshWorkspace() || (await isSpawnableWorkingDirectory(root))
}

function unreachableRootResult(root: string): CommandResult {
  return {
    stdout: '',
    stderr: `Workspace path no longer exists: ${root}`,
    code: 1,
    stdoutTruncated: false,
  }
}

type RunGitOptions = Pick<RunCommandOptions, 'env' | 'sandboxConfig' | 'stdin'>

async function runGit(
  args: string[],
  root: string | null,
  options: RunGitOptions = {},
): Promise<{ stdout: string; stderr: string; code: number }> {
  const cwd = root
  if (!cwd) return { stdout: '', stderr: 'No workspace open.', code: 1 }
  if (!(await isRootReachable(cwd))) return unreachableRootResult(cwd)
  return runCommand('git', args, { cwd, ...options })
}

/**
 * Every Git command that only reads goes through here. The read-only overlay
 * keeps the workspace's read confinement but has no write rules, so Linux
 * bubblewrap creates no placeholders for the mandatory write-deny paths
 * (.bashrc, .gitconfig, .vscode, ...) in the checkout being inspected. Those
 * placeholders stay on the host while any sandbox is active, and the Changes
 * pane or `git status` would report them as untracked files. Keep {@link runGit}
 * for commands that write.
 */
async function runGitRead(
  args: string[],
  root: string | null,
  extra: { timeoutMs?: number; env?: NodeJS.ProcessEnv; stdin?: Buffer } = {},
): Promise<{ stdout: string; stderr: string; code: number }> {
  const cwd = root
  if (!cwd) return { stdout: '', stderr: 'No workspace open.', code: 1 }
  if (!(await isRootReachable(cwd))) return unreachableRootResult(cwd)
  return runCommand('git', args, {
    cwd,
    sandboxConfig: readOnlyWorkspaceSandboxOverlay(cwd),
    ...(extra.timeoutMs !== undefined ? { timeout_ms: extra.timeoutMs } : {}),
    ...(extra.env ? { env: extra.env } : {}),
    ...(extra.stdin ? { stdin: extra.stdin } : {}),
  })
}

/**
 * Per-root cache of the two `rev-parse` probes that bracket every
 * {@link getGitStatus}: whether `root` is inside a work tree, and its path
 * relative to the repo top. Both are constants for a fixed root — a checkout
 * does not stop being a work tree, and a fixed cwd does not move within its
 * repo — but they were re-spawning on every call, so a `git status` cost three
 * sandboxed `git` subprocesses where only one reads live state.
 *
 * That is invisible at human pace and expensive at agent pace: `canApplyDirectly`
 * in the diff queue runs this per file operation, so a worktree thread renaming
 * fifty files paid a hundred avoidable spawns.
 *
 * **Only positive results are cached.** A negative is the one answer that
 * legitimately flips — `git init` in a plain directory makes it a work tree —
 * and caching that would strand the workspace as permanently git-less.
 *
 * **The cache serves {@link getGitStatus}, not {@link isInsideGitWorkTree}.** A
 * stale positive is safe here because the `git status` that follows fails on its
 * own, so the caller sees the same `null` the probe would have given it. The bare
 * boolean has no such backstop, and #1686 pins the case that proves it matters: a
 * project folder deleted under a running app must answer "no repository" rather
 * than a cached yes. So that entry point always probes live, and a live negative
 * evicts any stale entry — the cache heals the moment anything observes the truth.
 */
const workTreeProbes = new Map<string, { prefix?: string }>()

/**
 * Drop cached probes for `root`, or for every root when called with none.
 * Belt-and-braces for the one case a stale positive is not self-correcting: a
 * root path reused by a *different* repo after its worktree is released.
 */
export function invalidateGitWorkTreeProbe(root?: string): void {
  if (root === undefined) workTreeProbes.clear()
  else workTreeProbes.delete(resolve(root))
}

/**
 * `rev-parse --is-inside-work-tree`, live unless `allowCached`. A positive always
 * populates the cache; a live negative evicts it.
 */
async function confirmInsideWorkTree(root: string, allowCached: boolean): Promise<boolean> {
  const key = resolve(root)
  if (allowCached && workTreeProbes.has(key)) return true
  const { stdout, code } = await runGitRead(['rev-parse', '--is-inside-work-tree'], root)
  if (code !== 0 || stdout.trim() !== 'true') {
    workTreeProbes.delete(key)
    return false
  }
  if (!workTreeProbes.has(key)) workTreeProbes.set(key, {})
  return true
}

/**
 * Cached `rev-parse --show-prefix` — `root`'s path relative to the repo top,
 * used to report status paths workspace-relative. Filled on demand rather than
 * alongside the work-tree probe so callers that only want the boolean still
 * cost one subprocess on a cold cache.
 */
async function workTreePrefix(root: string): Promise<string | null> {
  const key = resolve(root)
  const cached = workTreeProbes.get(key)
  if (cached?.prefix !== undefined) return cached.prefix
  const { stdout, code } = await runGitRead(['rev-parse', '--show-prefix'], root)
  if (code !== 0) return null
  const prefix = stdout.trim()
  if (cached) cached.prefix = prefix
  else workTreeProbes.set(key, { prefix })
  return prefix
}

function toWorkspaceRelativeGitPath(path: string, workspacePrefix: string): string | null {
  const prefix = workspacePrefix.replace(/\/+$/, '')
  if (!prefix) return path
  if (path === prefix) return ''
  const prefixWithSlash = `${prefix}/`
  if (!path.startsWith(prefixWithSlash)) return null
  return path.slice(prefixWithSlash.length)
}

/** Path for `git show ref:path` when cwd is the workspace root (may be a repo subdirectory). */
export function toGitShowPath(workspaceRelativePath: string): string {
  if (workspaceRelativePath.startsWith('./')) return workspaceRelativePath
  return `./${workspaceRelativePath}`
}

function normalizeGitStatusForWorkspace(
  status: GitStatusResult,
  workspacePrefix: string,
): GitStatusResult {
  const normalize = (change: GitChange): GitChange | null => {
    const path = toWorkspaceRelativeGitPath(change.path, workspacePrefix)
    if (!path) return null
    return { ...change, path }
  }
  return {
    staged: status.staged.map(normalize).filter(isNonNull),
    unstaged: status.unstaged.map(normalize).filter(isNonNull),
  }
}

function mapStatus(code: string): GitChangeStatus {
  switch (code) {
    case 'M':
      return 'modified'
    case 'A':
    case 'C':
      return 'added'
    case 'D':
      return 'deleted'
    case 'R':
      return 'renamed'
    case '?':
      return 'untracked'
    default:
      return 'modified'
  }
}

const STATUS_CODES = new Set([' ', 'M', 'A', 'D', 'R', 'C', 'U', 'T', '?', '!'])

/**
 * Heuristic: does this `-z` token look like a fresh "XY <path>" status record
 * rather than the bare source-path token that follows a rename/copy? Used to
 * keep `-z` parsing aligned when a rename record is missing its source token.
 */
function looksLikeStatusRecord(token: string): boolean {
  const [x, y, sep] = token
  if (token.length < 3 || sep !== ' ' || x === undefined || y === undefined) return false
  return STATUS_CODES.has(x) && STATUS_CODES.has(y)
}

/** Parse `git status --porcelain=v1 -z` into staged and unstaged file lists. */
export function parsePorcelainV1(raw: string): GitStatusResult {
  const staged: GitChange[] = []
  const unstaged: GitChange[] = []
  if (!raw) return { staged, unstaged }

  const entries = raw.split('\0').filter(Boolean)
  for (let i = 0; i < entries.length;) {
    const entry = entries[i]
    if (entry === undefined || entry.length < 3) {
      i++
      continue
    }

    const x = entry[0]
    const y = entry[1]
    if (x === undefined || y === undefined) {
      i++
      continue
    }
    const pathPart = entry.slice(3)

    if (x === '?' && y === '?') {
      // Default `--untracked-files=normal` collapses a wholly-untracked
      // directory into a single `?? dir/` record. Mark it so consumers can
      // render a directory instead of treating the path as an unreadable file.
      if (pathPart.endsWith('/')) {
        unstaged.push({
          path: pathPart.replace(/\/+$/, ''),
          status: 'untracked',
          isDirectory: true,
        })
      } else {
        unstaged.push({ path: pathPart, status: 'untracked' })
      }
      i++
      continue
    }

    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      // `-z` rename/copy records span two NUL-delimited tokens:
      //   "XY <path>\0<origPath>\0". The destination path is on the record
      //   line; the following token is the original path. A malformed or
      //   truncated record can be missing that source token. Blindly advancing
      //   by 2 would then swallow the next real status record and mis-align the
      //   rest of the parse (#130). Only consume the paired token when it does
      //   not itself look like a status record; otherwise advance by one.
      const next = entries[i + 1]
      const pairedIsSource = next !== undefined && !looksLikeStatusRecord(next)
      if (x !== ' ' && x !== '?') {
        staged.push({ path: pathPart, status: x === 'R' ? 'renamed' : 'added' })
      }
      if (y !== ' ' && y !== '?') {
        unstaged.push({ path: pathPart, status: y === 'R' ? 'renamed' : mapStatus(y) })
      }
      i += pairedIsSource ? 2 : 1
      continue
    }

    if (x !== ' ' && x !== '?') {
      staged.push({ path: pathPart, status: mapStatus(x) })
    }
    if (y !== ' ' && y !== '?') {
      unstaged.push({ path: pathPart, status: mapStatus(y) })
    }
    i++
  }

  return { staged, unstaged }
}

const BINARY_PLACEHOLDER = '[Binary file — cannot display as text]'

function containsNul(text: string): boolean {
  return text.indexOf('\0') !== -1
}

export interface GitBlobResult {
  /** Decoded text, or a placeholder when binary. Empty string when missing. */
  content: string
  /** True when the blob exists in the given ref (code 0), false on a git error. */
  exists: boolean
  isBinary: boolean
}

/**
 * Classify the result of `git show <ref>:<path>` (#130). A non-zero exit (e.g.
 * the path is absent in `ref`) yields `exists: false`; a clean exit with empty
 * output yields `exists: true` with an empty string, distinguishing a genuinely
 * empty file from a read error. Binary content (NUL bytes survive UTF-8 decode)
 * is replaced with a placeholder rather than mangled into the diff view.
 */
export function classifyGitBlob(stdout: string, code: number): GitBlobResult {
  if (code !== 0) return { content: '', exists: false, isBinary: false }
  if (containsNul(stdout)) {
    return { content: BINARY_PLACEHOLDER, exists: true, isBinary: true }
  }
  return { content: stdout, exists: true, isBinary: false }
}

/**
 * Resolve a renderer-supplied path against the workspace boundary (throws when
 * it escapes the root) and return it workspace-relative, so blob pathspecs are
 * normalized the same way working-tree reads are (`resolveWorkspacePath`).
 */
export async function resolveWorkspaceRelativeGitPath(
  path: string,
  root: string | null,
): Promise<string> {
  if (!root) throw new Error('No workspace open.')
  return toRelativePathWithinRoot(await resolvePathWithinRoot(path, root), root)
}

async function gitObjectSpec(ref: string, path: string, root: string | null): Promise<string> {
  const gitPath = toGitShowPath(await resolveWorkspaceRelativeGitPath(path, root))
  return ref === ':' ? `:${gitPath}` : `${ref}:${gitPath}`
}

async function readGitBlob(ref: string, path: string, root: string | null): Promise<GitBlobResult> {
  const { stdout, code } = await runGitRead(['show', await gitObjectSpec(ref, path, root)], root)
  return classifyGitBlob(stdout, code)
}

/** Cap on directory file listings sent to the viewer (IPC payload size). */
export const UNTRACKED_DIR_LIST_CAP = 500
/**
 * Directories with more untracked files than this are treated as generated or
 * vendored (node_modules, dist) and excluded from line-count stats rather than
 * half-counted: the stats run on every filesystem change, and reading
 * thousands of files each time is not affordable there.
 */
const UNTRACKED_DIR_STATS_CAP = 200

/**
 * Untracked files inside an untracked directory, relative to `root`.
 * `git status` collapses the directory to one `?? dir/` record; this expands
 * it on demand.
 */
async function listUntrackedFiles(dirPath: string, root: string): Promise<string[]> {
  const { stdout, code } = await runGitRead(
    ['ls-files', '--others', '--exclude-standard', '-z', '--', `${dirPath}/`],
    root,
  )
  if (code !== 0) return []
  return stdout.split('\0').filter(Boolean)
}

async function readWorkingTree(path: string, root: string): Promise<string> {
  try {
    const abs = await resolvePathWithinRoot(path, root)
    return await getActiveWorkspaceFs().readFile(abs, 'utf-8')
  } catch {
    return ''
  }
}

const GIT_IMAGE_MAX_BYTES = 50 * 1024 * 1024
interface TemporaryGitIndex {
  path: string
  cleanup(): Promise<void>
}

type BackupFailureStage =
  | 'allocate-index'
  | 'inspect'
  | 'read-tree'
  | 'add'
  | 'write-tree'
  | 'commit-tree'
  | 'update-ref'
  | 'unknown'

class WorktreeBackupFailure extends Error {
  readonly stage: BackupFailureStage
  readonly code: number | string | undefined

  constructor(stage: BackupFailureStage, code?: number | string) {
    super('worktree backup failed')
    this.name = 'WorktreeBackupFailure'
    this.stage = stage
    this.code = code
  }
}

function failureCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !Object.hasOwn(error, 'code')) return undefined
  const code: unknown = Object.getOwnPropertyDescriptor(error, 'code')?.value
  if (typeof code === 'number' && Number.isSafeInteger(code)) return String(code)
  if (
    code === 'EACCES' ||
    code === 'EPERM' ||
    code === 'ENOSPC' ||
    code === 'ENOENT' ||
    code === 'EEXIST'
  )
    return code
  return undefined
}

function backupStage(args: string[]): BackupFailureStage {
  switch (args[0]) {
    case 'read-tree':
      return 'read-tree'
    case 'add':
      return 'add'
    case 'write-tree':
      return 'write-tree'
    case 'update-ref':
      return 'update-ref'
    case 'rev-parse':
      return 'inspect'
    default:
      if (args.includes('commit-tree')) return 'commit-tree'
      return 'unknown'
  }
}

function reportBackupFailure(error: unknown): void {
  if (error instanceof WorktreeBackupFailure) {
    const code = error.code === undefined ? '' : ` (${String(error.code)})`
    console.warn(`[git-backup] checkpoint failed at ${error.stage}${code}`)
    return
  }
  console.warn('[git-backup] checkpoint failed at unknown stage')
}

/**
 * Allocate the throwaway Git index on the filesystem where Git will run. A
 * remote command cannot use a client-local tmpdir path, and must never fall
 * back to the user's real index when the override is unavailable.
 */
async function createTemporaryGitIndex(root: string): Promise<TemporaryGitIndex> {
  if (!isActiveSshWorkspace()) {
    // Sandboxed Git can only write to the workspace and the shared Copse
    // scratch directory. `os.tmpdir()` is outside that allow-list on macOS and
    // Linux, so an index there makes the first dirty-worktree checkpoint fail
    // before it can protect the user's edits. Use the same helper that spawn
    // uses for TMPDIR and the sandbox overlay.
    // Unsandboxed hosts can use the ordinary OS temp dir.
    let dir: string
    try {
      const scratchRoot = isProjectSandboxEnabled() ? ensureWorkspaceTmpDir() : tmpdir()
      dir = await fsp.mkdtemp(join(scratchRoot, 'copse-backup-'))
    } catch (error) {
      throw new WorktreeBackupFailure('allocate-index', failureCode(error))
    }
    const path = join(dir, 'index')
    return {
      path,
      cleanup: async (): Promise<void> => {
        await fsp.rm(dir, { recursive: true, force: true }).catch(() => {})
      },
    }
  }

  let result: Awaited<ReturnType<typeof runCommand>>
  try {
    result = await runCommand('mktemp', ['-d', '-t', 'copse-backup.XXXXXX'], {
      cwd: root,
    })
  } catch (error) {
    throw new WorktreeBackupFailure('allocate-index', failureCode(error))
  }
  const { stdout, code } = result
  const dir = stdout.trim()
  if (code !== 0 || !dir) throw new WorktreeBackupFailure('allocate-index', code)
  return {
    path: `${dir}/index`,
    cleanup: async (): Promise<void> => {
      await runCommand('rm', ['-rf', '--', dir], { cwd: root }).catch(() => undefined)
    },
  }
}

async function runGitBuffer(
  args: string[],
  root: string | null,
): Promise<{ stdout: Buffer; code: number }> {
  const cwd = root
  if (!cwd) return { stdout: Buffer.alloc(0), code: 1 }
  if (!(await isRootReachable(cwd))) return { stdout: Buffer.alloc(0), code: 1 }
  const baseEnv = envForRendererChildProcess()
  const gitSsh = leaseGitSshEnv(internalGitEnv(baseEnv))
  try {
    const prepared = withGitInvocationArgs(args)
    const proc = await spawnInProjectSandbox('git', prepared, {
      cwd,
      env: gitSsh.env,
      stdio: 'pipe',
      sandboxConfig: readOnlyWorkspaceSandboxOverlay(cwd),
    })
    return await new Promise<{ stdout: Buffer; code: number }>((resolve, reject) => {
      const chunks: Buffer[] = []
      let total = 0
      proc.stdout?.on('data', (chunk: Buffer) => {
        total += chunk.length
        if (total <= GIT_IMAGE_MAX_BYTES) chunks.push(chunk)
      })
      proc.on('close', (code) => {
        resolve({ stdout: Buffer.concat(chunks), code: code ?? 1 })
      })
      proc.on('error', (err) => {
        reject(err)
      })
    })
  } finally {
    gitSsh.release()
    // Raw binary Git reads bypass command-runner, so release the same per-wrap
    // ASRT lifecycle bookkeeping here. The read-only overlay creates no Linux
    // write-deny mount points of its own.
    afterSandboxedCommand()
  }
}

function bufferToDataUrl(buf: Buffer, mime: string): string {
  return `data:${mime};base64,${buf.toString('base64')}`
}

async function readGitBlobImage(
  ref: string,
  path: string,
  mime: string,
  root: string,
): Promise<string | null> {
  const { stdout, code } = await runGitBuffer(['show', await gitObjectSpec(ref, path, root)], root)
  if (code !== 0 || stdout.length === 0) return null
  return bufferToDataUrl(stdout, mime)
}

async function readWorkingTreeImage(
  path: string,
  mime: string,
  root: string,
): Promise<string | null> {
  try {
    const abs = await resolvePathWithinRoot(path, root)
    const buf = await getActiveWorkspaceFs().readFileBytes(abs)
    if (buf.length === 0) return null
    return bufferToDataUrl(buf, mime)
  } catch {
    return null
  }
}

async function blobWithFallbackImage(
  path: string,
  mime: string,
  root: string,
): Promise<string | null> {
  const index = await readGitBlobImage(':', path, mime, root)
  if (index) return index
  return readGitBlobImage('HEAD', path, mime, root)
}

async function getGitImageDiff(
  path: string,
  staged: boolean,
  mime: string,
  root: string,
): Promise<GitFileDiff> {
  let beforeImage: string | null = null
  let afterImage: string | null = null

  if (staged) {
    beforeImage = await readGitBlobImage('HEAD', path, mime, root)
    afterImage = await readGitBlobImage(':', path, mime, root)
  } else {
    const status = await getGitStatus(root)
    const change = status?.unstaged.find((c) => c.path === path)
    if (change?.status === 'untracked') {
      afterImage = await readWorkingTreeImage(path, mime, root)
    } else if (change?.status === 'deleted') {
      beforeImage = await blobWithFallbackImage(path, mime, root)
    } else {
      beforeImage = await blobWithFallbackImage(path, mime, root)
      afterImage = await readWorkingTreeImage(path, mime, root)
    }
  }

  return {
    path,
    before: '',
    after: '',
    language: detectLanguage(path),
    beforeImage,
    afterImage,
  }
}

export async function isInsideGitWorkTree(root: string | null): Promise<boolean> {
  if (!(await isGitAvailableForTarget()) || !root) return false
  // Deliberately uncached: callers gate real work on this answer, and a checkout
  // that vanished under the app has to say so (#1686).
  return confirmInsideWorkTree(root, false)
}

/** `org/repo` from `origin` when the workspace remote is GitHub. */
export async function getGithubRepoSlug(root: string | null): Promise<string | null> {
  if (!(await isGitAvailableForTarget()) || !root) return null
  const inside = await runGitRead(['rev-parse', '--is-inside-work-tree'], root)
  if (inside.code !== 0 || inside.stdout.trim() !== 'true') return null
  const { stdout, code } = await runGitRead(['remote', 'get-url', 'origin'], root)
  if (code !== 0 || !stdout.trim()) return null
  return parseGithubRepoSlug(stdout.trim())
}

export interface CreateWorktreeBackupOptions {
  /**
   * The caller just completed a live Git operation that proves this same root
   * is a worktree. Snapshot commands still fail closed if it disappears; this
   * only avoids immediately repeating the membership probe.
   */
  workTreeAlreadyVerified?: boolean
  /** HEAD commit/tree pair just read from this checkout. */
  snapshotHead?: WorkingTreeSnapshotHead
}

/**
 * Snapshot the ENTIRE working tree — tracked modifications, staged changes, and
 * untracked files — into a commit object, protected from garbage collection
 * behind a `refs/copse/backups/*` ref, WITHOUT touching the user's index or
 * working tree. Returns the ref name (a durable restore point) or null when git
 * is unavailable or the snapshot could not be created.
 *
 * `git stash create` is deliberately not used: it silently omits untracked
 * files, which Copse's ownership check counts as unowned changes — so a stash
 * backup would leave a user's brand-new file unprotected when the agent writes
 * over it. Staging into a throwaway `GIT_INDEX_FILE` with `add -A` captures
 * untracked files too and never disturbs the real index. This is the safety net
 * that lets edits apply/auto-approve over a dirty worktree without prompting:
 * anything the agent overwrites is recoverable from the returned ref.
 */
export async function createWorktreeBackup(
  label: string,
  root: string | null,
  options: CreateWorktreeBackupOptions = {},
): Promise<string | null> {
  if (!(await isGitAvailableForTarget()) || !root) return null
  if (!options.workTreeAlreadyVerified && !(await isInsideGitWorkTree(root))) return null

  let tempIndex: TemporaryGitIndex | undefined
  try {
    // The throwaway index is allocated where git runs (a remote workspace
    // cannot use a client-local path), then the shared snapshot does the rest.
    tempIndex = await createTemporaryGitIndex(root)
    const sandboxOptions: Pick<RunCommandOptions, 'sandboxConfig'> =
      isProjectSandboxEnabled() && !isActiveSshWorkspace()
        ? { sandboxConfig: gitBackupSandboxOverlay(root) }
        : {}
    const run = async (args: string[], env?: Record<string, string>): Promise<string> => {
      let result: Awaited<ReturnType<typeof runCommand>>
      try {
        result = await runCommand('git', args, { cwd: root, env: { ...env }, ...sandboxOptions })
      } catch (error) {
        throw new WorktreeBackupFailure(backupStage(args), failureCode(error))
      }
      if (result.code !== 0) throw new WorktreeBackupFailure(backupStage(args), result.code)
      return result.stdout.trim()
    }
    const snapshot = await snapshotWorkingTree(run, {
      message: `copse backup: ${label}`,
      identity: { name: 'Copse', email: 'copse@localhost' },
      indexPath: tempIndex.path,
      ...(options.snapshotHead ? { head: options.snapshotHead } : {}),
    })
    // Linked worktrees share refs. The empty expected value makes creation
    // atomic, so a same-millisecond backup cannot replace a saved restore point.
    const timestamp = Date.now()
    for (let offset = 0; ; offset++) {
      const ref = `refs/copse/backups/${String(timestamp + offset)}`
      try {
        await run(['update-ref', '--no-deref', ref, snapshot.sha, ''])
        return ref
      } catch (error) {
        // Keep the numeric ordering used by pruning. Retry only a collision,
        // at most once for each of the ten normally retained refs.
        if (offset >= 10) throw error
        const existing = await runGitRead(['show-ref', '--verify', '--quiet', ref], root)
        if (existing.code !== 0) throw error
      }
    }
  } catch (error) {
    reportBackupFailure(error)
    return null
  } finally {
    await tempIndex?.cleanup()
  }
}

/**
 * Revert `paths` (workspace-relative) to the content held in a
 * `refs/copse/backups/*` snapshot, undoing whatever Copse or the agent wrote
 * over the user's pre-session work. Only the listed paths are touched — files
 * the agent newly created outside the snapshot are left alone. A path the
 * snapshot did not contain (a pre-session deletion) is removed from the worktree
 * so the result matches the snapshot exactly for those paths. Returns true when
 * every path restored, false when git is unavailable or any restore failed.
 *
 * `git restore --worktree` touches only the working tree, never the user's
 * index, mirroring how {@link createWorktreeBackup} snapshots without disturbing
 * staged state. `--no-overlay` is git's default but is passed explicitly because
 * it is what lets a captured-but-since-recreated path be deleted back to its
 * pre-session absence.
 */
export async function restoreWorktreeBackup(
  ref: string,
  paths: string[],
  root: string | null,
): Promise<boolean> {
  if (!(await isGitAvailableForTarget()) || !root || !(await isInsideGitWorkTree(root)))
    return false
  if (paths.length === 0) return true
  // A missing snapshot (pruned, or never written) must abort before anything is
  // touched: every per-path restore below would fail, and treating those
  // failures as "absent from the snapshot" would delete the user's files.
  const snapshot = await runGitRead(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], root)
  if (snapshot.code !== 0) return false
  // Restore one path at a time so a single path git cannot match (a pre-session
  // deletion the agent left absent, which the snapshot also lacks — nothing to
  // recover) never aborts recovery of the paths that DO have work to restore.
  let ok = true
  for (const path of paths) {
    const { code } = await runGit(
      ['restore', '--source', ref, '--worktree', '--no-overlay', '--', path],
      root,
    )
    // A matched path either reverts to the snapshot or, when absent from it, is
    // deleted from the worktree — both are code 0. A non-zero code is either git
    // having nothing to match (the path is in neither the snapshot nor the
    // index) or a real failure such as a held `index.lock`. Only when the
    // snapshot positively lacks the path — the pre-session truth — drop any
    // agent-created file left there; any other failure keeps the file and
    // reports the restore as incomplete.
    if (code === 0) continue
    const listed = await runGitRead(['ls-tree', '--name-only', ref, '--', path], root)
    if (listed.code !== 0 || listed.stdout.trim() !== '') {
      ok = false
      continue
    }
    try {
      await getActiveWorkspaceFs().rm(await resolvePathWithinRoot(path, root), { force: true })
    } catch {
      ok = false
    }
  }
  return ok
}

// A verified pair of commit IDs is immutable. Keep it only as long as the
// owning restore point, and still read both live refs before every edit.
const verifiedBackups = new WeakMap<SessionBackup, { root: string; head: string; sha: string }>()

/** Whether a retained snapshot still belongs to this checkout's current HEAD. */
export async function getWorktreeBackupState(
  backup: SessionBackup,
  root: string,
): Promise<'current' | 'stale' | 'unavailable'> {
  if (!(await isGitAvailableForTarget())) return 'unavailable'
  const { ref } = backup
  const verified = verifiedBackups.get(backup)
  if (verified?.root === root) {
    // One round trip, especially on SSH. A mismatch, missing ref or unborn
    // branch falls through to the precise checks below before retiring anything.
    const live = await runGitRead(
      ['rev-parse', '--is-inside-work-tree', 'HEAD^{commit}', `${ref}^{commit}`],
      root,
    )
    if (live.code === 0 && live.stdout.trim() === `true\n${verified.head}\n${verified.sha}`)
      return 'current'
  }
  if (!(await isInsideGitWorkTree(root))) return 'unavailable'
  const snapshot = await runGitRead(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], root)
  if (snapshot.code === 1) return (await isInsideGitWorkTree(root)) ? 'stale' : 'unavailable'
  if (snapshot.code !== 0) return 'unavailable'
  const sha = snapshot.stdout.trim()
  const head = await runGitRead(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], root)
  const current = (): 'current' => {
    verifiedBackups.set(backup, { root, head: head.stdout.trim(), sha })
    return 'current'
  }
  if (head.code === 0 && sha === head.stdout.trim()) return current()
  if (head.code !== 0) {
    if (head.code !== 1) return 'unavailable'
    // A failed HEAD read alone is not proof of an unborn repository. Confirm
    // that HEAD names a branch whose ref has not been created yet.
    const branch = await runGitRead(['symbolic-ref', '--quiet', 'HEAD'], root)
    if (branch.code !== 0) return 'unavailable'
    const branchRef = await runGitRead(
      ['show-ref', '--verify', '--quiet', branch.stdout.trim()],
      root,
    )
    if (branchRef.code !== 1 || !(await isInsideGitWorkTree(root))) return 'unavailable'
  }
  const commit = await runGitRead(['show', '-s', '--format=%P%x00%s', sha], root)
  if (commit.code !== 0) return 'unavailable'
  const [parents, subject] = commit.stdout.trim().split('\0')
  // A clean/index-only snapshot can be HEAD itself. Its ordinary first parent
  // is not the snapshot's baseline if the user later checks out that parent.
  if (!subject?.startsWith('copse backup: ')) return 'stale'
  if (head.code === 0) return parents === head.stdout.trim() ? current() : 'stale'
  return parents === '' ? 'current' : 'stale'
}

/**
 * Delete all but the newest `keep` `refs/copse/backups/*` refs so per-turn
 * snapshots don't pile up unboundedly in the user's repository. Refs are named
 * by creation timestamp; the newest `keep` are retained and the rest deleted
 * (their now-unreferenced commits become eligible for git's own GC). No-op when
 * git is unavailable or there is nothing to prune.
 */
export async function pruneWorktreeBackups(keep: number, root: string | null): Promise<void> {
  if (!(await isGitAvailableForTarget()) || !root || !(await isInsideGitWorkTree(root))) return
  const { stdout, code } = await runGitRead(
    ['for-each-ref', '--format=%(refname)', 'refs/copse/backups'],
    root,
  )
  if (code !== 0) return
  const refs = stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
  if (refs.length <= keep) return
  // Sort by the trailing timestamp so "newest" is robust even if ref names ever
  // vary in length; fall back to lexicographic when a name has no numeric tail.
  const stamp = (ref: string): number => Number.parseInt(ref.split('/').pop() ?? '', 10) || 0
  const stale = refs.sort((a, b) => stamp(b) - stamp(a)).slice(keep)
  for (const ref of stale) {
    await runGit(['update-ref', '-d', ref], root)
  }
}

/**
 * Working-tree status, normalized to workspace-relative paths.
 *
 * `untrackedFiles` chooses how untracked paths are reported. Git's default
 * (`normal`) collapses an untracked directory into a single `dir/` entry — the
 * right shape for the Changes pane, which shows one row for a new folder rather
 * than a row per file inside it. `all` lists every untracked file individually,
 * which is what ownership bookkeeping needs: Copse keys its own edits by file
 * path, so a collapsed `dir/` matches nothing it recorded, and the two halves of
 * that mismatch compound — the prototype Copse just created reads as the user's
 * uncommitted work, and once `dir/` is itself marked owned, every file the user
 * later drops into that directory reads as Copse's. It costs a full walk of
 * untracked directories, which is the price of telling those two apart.
 */
export async function getGitStatus(
  root: string | null,
  opts: { untrackedFiles?: 'normal' | 'all' } = {},
): Promise<GitStatusResult | null> {
  if (!(await isGitAvailableForTarget()) || !root || !(await confirmInsideWorkTree(root, true)))
    return null
  const prefix = await workTreePrefix(root)
  if (prefix === null) return null
  const args = ['status', '--porcelain=v1', '-z']
  if (opts.untrackedFiles === 'all') args.push('-uall')
  const { stdout, code } = await runGitRead(args, root)
  if (code !== 0) return null
  return normalizeGitStatusForWorkspace(parsePorcelainV1(stdout), prefix)
}

/** What git holds of a changed file's current content (#4006). */
export type GitContentState = 'only-copy' | 'in-git'

/** The largest file {@link findGitContentStates} hashes; a larger one is left unknown. */
export const GIT_CONTENT_STATE_FILE_MAX_BYTES = 16 * 1024 * 1024
/** The most bytes one {@link findGitContentStates} call hashes across all its files. */
export const GIT_CONTENT_STATE_TOTAL_MAX_BYTES = 64 * 1024 * 1024

/**
 * Git's hold on the current content of `paths` (workspace-relative, as
 * {@link getGitStatus} reports them). `only-copy`: git has no object for it, so
 * no commit can contain this version and the copy on disk is the only one.
 * `in-git`: git has the object, so it can give it back, even if no commit
 * holds it yet (staged only, or written with `hash-object -w`). A path left out
 * of the map is unknown, and callers must claim nothing about it.
 *
 * Nothing here runs a program or follows a link. Copse reads each file itself,
 * opened without following a final symlink and without blocking on a FIFO, and
 * hashes the bytes of a regular file as git's blob id. A path git would convert
 * on `add` (a clean `filter`, `text` or its legacy `crlf`, `eol`, `ident` or `working-tree-encoding`
 * attribute, or `core.autocrlf`) would hash differently from what git stores,
 * so it is left unknown, as are links, special files and anything that stops
 * being a regular file before it is read. Returns null when git can't answer,
 * including for a path that is no longer there.
 *
 * Hashing reads every byte, and the end-of-turn audit waits for it, so the work
 * is bounded: a file over {@link GIT_CONTENT_STATE_FILE_MAX_BYTES} is left
 * unknown, and once {@link GIT_CONTENT_STATE_TOTAL_MAX_BYTES} are spoken for,
 * so is every later one. Paths are taken in the order given.
 */
export async function findGitContentStates(
  root: string | null,
  paths: readonly string[],
): Promise<Map<string, GitContentState> | null> {
  if (paths.length === 0) return new Map()
  if (!root) return null
  const kinds = await Promise.all(
    paths.map((path) =>
      fsp.lstat(join(root, path)).then(
        (stat) =>
          stat.isFile() ? { kind: 'file' as const, size: stat.size } : { kind: 'other' as const },
        () => ({ kind: 'gone' as const }),
      ),
    ),
  )
  if (kinds.some((entry) => entry.kind === 'gone')) return null
  const sizes = new Map<string, number>()
  paths.forEach((path, index) => {
    const entry = kinds[index]
    if (entry?.kind === 'file') sizes.set(path, entry.size)
  })
  const regular = paths.filter((path) => sizes.has(path))
  if (regular.length === 0) return new Map()
  const convertible = await unconvertedPaths(root, regular)
  if (convertible === null) return null
  let budget = GIT_CONTENT_STATE_TOTAL_MAX_BYTES
  const unconverted = convertible.filter((path) => {
    const size = sizes.get(path) ?? Infinity
    if (size > GIT_CONTENT_STATE_FILE_MAX_BYTES || size > budget) return false
    budget -= size
    return true
  })
  if (unconverted.length === 0) return new Map()
  const format = await runGitRead(['rev-parse', '--show-object-format'], root)
  const algorithm = format.code === 0 ? format.stdout.trim() : ''
  if (algorithm !== 'sha1' && algorithm !== 'sha256') return null
  const ids = await Promise.all(
    unconverted.map((path) =>
      gitBlobIdOfRegularFile(join(root, path), algorithm, sizes.get(path) ?? 0),
    ),
  )
  const files: string[] = []
  const hashes: string[] = []
  unconverted.forEach((path, index) => {
    const id = ids[index]
    if (id) {
      files.push(path)
      hashes.push(id)
    }
  })
  if (files.length === 0) return new Map()
  const checked = await runGitRead(['cat-file', '--batch-check=%(objectname)'], root, {
    stdin: Buffer.from(hashes.map((hash) => `${hash}\n`).join('')),
  })
  if (checked.code !== 0) return null
  const lines = checked.stdout.split('\n').filter(Boolean)
  if (lines.length !== hashes.length) return null
  const states = new Map<string, GitContentState>()
  lines.forEach((line, index) => {
    const path = files[index]
    if (path !== undefined) states.set(path, line.endsWith(' missing') ? 'only-copy' : 'in-git')
  })
  return states
}

/**
 * Git's blob id for the regular file at `path`, read through one descriptor:
 * opened without following a final symlink (where the platform can refuse one)
 * or blocking on a FIFO, then checked to be a regular file on that same
 * descriptor and to be the file `path` itself names, so a path swapped for a
 * link or device after an earlier check is refused rather than read. Null when it is
 * not a regular file, is larger than `maxBytes` (it grew after the caller
 * budgeted for it), cannot be read, or changes while being read: the
 * descriptor is checked again afterwards, and a different size, modification
 * time or change time means the bytes read may be no version the file ever
 * held whole. The path is checked again last, so a file renamed over it
 * during the read (an editor's atomic save) is not reported as the path's.
 */
export async function gitBlobIdOfRegularFile(
  path: string,
  algorithm: 'sha1' | 'sha256',
  maxBytes: number,
): Promise<string | null> {
  // Windows defines neither flag; there `fstat` refuses a non-file and the
  // identity check below refuses a link.
  const flags =
    process.platform === 'win32'
      ? fsConstants.O_RDONLY
      : fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK
  let handle: fsp.FileHandle
  try {
    handle = await fsp.open(path, flags)
  } catch {
    return null
  }
  try {
    const stat = await handle.stat({ bigint: true })
    if (!stat.isFile() || stat.size > BigInt(maxBytes)) return null
    // The path must still name this same regular file. On Windows the open
    // follows a final symlink, so a link swapped in before it would otherwise
    // hash its target as this path; elsewhere this repeats `O_NOFOLLOW`.
    const pathNamesThisFile = async (): Promise<boolean> => {
      const named = await fsp.lstat(path, { bigint: true })
      return named.isFile() && named.dev === stat.dev && named.ino === stat.ino
    }
    if (!(await pathNamesThisFile())) return null
    const size = Number(stat.size)
    const hash = createHash(algorithm).update(`blob ${String(size)}\0`)
    const buffer = Buffer.alloc(Math.min(1024 * 1024, Math.max(1, size)))
    let position = 0
    while (position < size) {
      const { bytesRead } = await handle.read(
        buffer,
        0,
        Math.min(buffer.length, size - position),
        position,
      )
      if (bytesRead === 0) return null
      hash.update(buffer.subarray(0, bytesRead))
      position += bytesRead
    }
    const after = await handle.stat({ bigint: true })
    if (
      after.size !== stat.size ||
      after.mtimeNs !== stat.mtimeNs ||
      after.ctimeNs !== stat.ctimeNs
    ) {
      return null
    }
    // An atomic save renames a new file over the path and leaves this
    // descriptor on the unlinked old one, whose size and times need not move:
    // the hash is the path's only if the path still names this file.
    if (!(await pathNamesThisFile())) return null
    return hash.digest('hex')
  } catch {
    return null
  } finally {
    await handle.close()
  }
}

/** Attributes that make `git add` store something other than the file's bytes. */
// `crlf` is git's legacy spelling of `text` (`crlf` = `text`, `crlf=input` =
// `eol=lf`, `-crlf` = `-text`); `check-attr` reports it apart from `text`.
const CONVERSION_ATTRIBUTES = [
  'filter',
  'text',
  'crlf',
  'eol',
  'ident',
  'working-tree-encoding',
] as const

/**
 * The subset of `paths` (relative to `root`) git would store byte for byte:
 * none of {@link CONVERSION_ATTRIBUTES} applies and `core.autocrlf` is off.
 * Paths travel NUL-separated, so no name needs quoting. Null when git can't
 * answer, including when any path lacks a record: the command runner caps
 * output, and a path cut off the end must not read as unconverted. A record
 * cut mid-value reads as converted, which only leaves the path unknown.
 *
 * `unspecified` and `unset` are also the values of a filter literally named
 * that, so a driver configured under either name makes every path count as
 * filtered: with such a repository the audit claims nothing.
 */
async function unconvertedPaths(root: string, paths: readonly string[]): Promise<string[] | null> {
  const autocrlf = await runGitRead(['config', '--get', 'core.autocrlf'], root)
  if (autocrlf.code !== 0 && autocrlf.code !== 1) return null
  if (autocrlf.code === 0 && autocrlf.stdout.trim().toLowerCase() !== 'false') return []
  const drivers = await runGitRead(
    ['config', '--name-only', '--get-regexp', '^filter\\.(unspecified|unset)\\.(clean|process)$'],
    root,
  )
  if (drivers.code !== 0 && drivers.code !== 1) return null
  if (drivers.code === 0 && drivers.stdout.trim() !== '') return []
  const attrs = await runGitRead(['check-attr', '-z', '--stdin', ...CONVERSION_ATTRIBUTES], root, {
    stdin: Buffer.from(paths.map((path) => `${path}\0`).join('')),
  })
  if (attrs.code !== 0) return null
  // Records are `<path> NUL <attribute> NUL <value> NUL`, one per attribute.
  const fields = attrs.stdout.split('\0')
  const converted = new Set<string>()
  const records = new Map<string, number>()
  for (let index = 0; index + 2 < fields.length; index += 3) {
    const path = fields[index]
    const attribute = fields[index + 1]
    const value = fields[index + 2]
    if (path === undefined || attribute === undefined || value === undefined) continue
    records.set(path, (records.get(path) ?? 0) + 1)
    if (value !== 'unspecified' && !(value === 'unset' && attribute !== 'eol')) converted.add(path)
  }
  if (!paths.every((path) => records.get(path) === CONVERSION_ATTRIBUTES.length)) return null
  return paths.filter((path) => !converted.has(path))
}

const THREAD_CHANGE_GIT_TIMEOUT_MS = 10_000

/**
 * Cheap "does this checkout hold unlanded work" read for a sidebar row: a
 * `git status` without optional locks plus a few ref reads. Deliberately smaller than
 * {@link getGitStatus} (no path normalisation) and free of PR lookups. Untracked
 * files count as dirty, matching the Changes pane: new files are uncommitted work.
 *
 * `unpushed` is only reported when it is meaningful. With no remote, or a branch
 * whose configured upstream is gone (e.g. squash-merged and deleted), the count
 * is unknown, so only `dirty` is reported rather than the whole history. A
 * transient failure resolving a real upstream also reports `dirty` only; it does
 * not fall back to the looser comparison. Null when `root` is not a work tree.
 */
export async function readThreadChangeSummary(root: string): Promise<ThreadChangeSummary | null> {
  if (isActiveSshWorkspace()) return null
  if (!(await isGitAvailableForTarget()) || !(await confirmInsideWorkTree(root, true))) return null
  const read = (args: string[]): ReturnType<typeof runGitRead> =>
    // GIT_OPTIONAL_LOCKS=0: a background status must not take the index lock and
    // race the user's or agent's own git commands.
    runGitRead(args, root, {
      timeoutMs: THREAD_CHANGE_GIT_TIMEOUT_MS,
      env: { GIT_OPTIONAL_LOCKS: '0' },
    })
  const status = await read(['status', '--porcelain=v1', '-z'])
  if (status.code !== 0) return null
  const dirty = status.stdout.length > 0
  const withUnpushed = (count: { stdout: string; code: number }): ThreadChangeSummary => {
    const unpushed = count.code === 0 ? Number.parseInt(count.stdout.trim(), 10) : Number.NaN
    return Number.isFinite(unpushed) && unpushed > 0 ? { dirty, unpushed } : { dirty }
  }

  if ((await read(['remote'])).stdout.trim() === '') return { dirty }
  if ((await read(['rev-parse', '--verify', '--quiet', '@{u}'])).code === 0) {
    return withUnpushed(await read(['rev-list', '--count', '@{u}..HEAD']))
  }
  const branch = (await read(['symbolic-ref', '--short', '-q', 'HEAD'])).stdout.trim()
  if (branch === '') return { dirty }
  // An upstream is configured but its ref is gone: unknown, not "everything".
  if ((await read(['config', '--get', `branch.${branch}.merge`])).code === 0) return { dirty }
  // Never published: commits no remote-tracking ref has.
  return withUnpushed(await read(['rev-list', '--count', 'HEAD', '--not', '--remotes']))
}

/**
 * Parse `git diff --name-status -z` into file changes. Records are NUL-separated
 * `<code>\0<path>`; rename and copy records carry two paths
 * (`R100\0<old>\0<new>`), and the destination is the file as it exists at HEAD,
 * so that is the one reported. Pure, so it is unit-tested without a repository.
 */
export function parseNameStatusZ(raw: string): GitChange[] {
  const changes: GitChange[] = []
  const tokens = raw.split('\0').filter(Boolean)
  for (let i = 0; i < tokens.length;) {
    const code = tokens[i]?.[0]
    if (code === undefined) break
    const paired = code === 'R' || code === 'C'
    const path = tokens[i + (paired ? 2 : 1)]
    i += paired ? 3 : 2
    if (path === undefined) break
    changes.push({ path, status: mapStatus(code) })
  }
  return changes
}

/** True when `ref` resolves to a commit in this repository. */
async function commitRefExists(ref: string, root: string): Promise<boolean> {
  const { code } = await runGitRead(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], root)
  return code === 0
}

/** True only when a full hexadecimal SHA resolves to a commit in this repository. */
export async function commitShaExists(sha: string, root: string): Promise<boolean> {
  if (!/^[a-f0-9]{40}$/i.test(sha)) return false
  const { stdout, code } = await runGitRead(
    ['rev-parse', '--verify', '--quiet', '--end-of-options', `${sha}^{commit}`],
    root,
    { env: { GIT_NO_REPLACE_OBJECTS: '1' } },
  )
  return code === 0 && stdout.trim().toLowerCase() === sha.toLowerCase()
}

/** True when `ancestor` is a real ancestor of (or equal to) `ref`. */
async function isAncestor(ancestor: string, ref: string, root: string): Promise<boolean> {
  const { code } = await runGitRead(['merge-base', '--is-ancestor', ancestor, ref], root)
  return code === 0
}

export interface CommittedChangesOptions {
  /**
   * Whether an open pull request already carries `branch`. Injected by the
   * caller rather than imported: the PR lookup lives in `pr-context-service`,
   * which imports this module. Defaults to "no PR", which is also what a
   * missing/unauthenticated `gh` means — the safe direction, since it widens the
   * comparison to the default branch rather than hiding committed work.
   */
  hasOpenPr?: (branch: string) => Promise<boolean>
  /**
   * The branch's own HEAD at the moment a pull request carrying it merged, when
   * one did. Injected the same way as `hasOpenPr`, for the same reason. A merged
   * PR's commits are not necessarily ancestors of the default branch — GitHub's
   * squash and rebase merges create a new commit on the base rather than
   * replaying the branch's own — so once `hasOpenPr` goes false on merge, the
   * default-branch fallback below would otherwise keep reporting the same
   * already-landed files as "committed" forever. The branch's pre-merge HEAD
   * does not have that problem: it is a real ancestor of HEAD by construction
   * (barring a rebase after the merge, guarded for below), so diffing against it
   * shows only the empty set, or commits truly made after the merge.
   */
  mergedThrough?: (branch: string) => Promise<{ sha: string; label: string } | null>
}

/**
 * What committed work should be compared against, as a display label plus the
 * commit to diff from.
 *
 * A branch whose commits are already published *and* carried by an open PR is
 * reviewed in the PR panel, so only what is local to this checkout is still
 * "not in a PR" — compare against `origin/<branch>`. A branch whose PR has
 * since merged compares against that PR's recorded head instead — see
 * `mergedThrough` on {@link CommittedChangesOptions}. Anything else (never
 * pushed, pushed with no PR opened, or rebased since the merge) compares
 * against the default branch, so work that has no PR to appear in stays
 * visible.
 */
async function resolveCommittedBase(
  root: string,
  options: CommittedChangesOptions,
): Promise<{ label: string; commit: string } | null> {
  const branch = await getCurrentBranchName(root)
  let ref: string | null = null
  let label: string | null = null
  if (branch) {
    const remoteBranch = `origin/${branch}`
    // Probe the local ref first: it costs one `rev-parse` and rules out every
    // branch that was never pushed, so `gh` is only consulted when a PR could
    // actually exist.
    if (
      (await commitRefExists(remoteBranch, root)) &&
      (await (options.hasOpenPr?.(branch) ?? Promise.resolve(false)))
    ) {
      ref = remoteBranch
      label = remoteBranch
    } else {
      const merged = await (options.mergedThrough?.(branch) ?? Promise.resolve(null))
      if (
        merged &&
        (await commitRefExists(merged.sha, root)) &&
        (await isAncestor(merged.sha, 'HEAD', root))
      ) {
        ref = merged.sha
        label = merged.label
      }
    }
  }
  if (!ref) {
    const defaultBranch = (await getDefaultBranch(root)) ?? DEFAULT_GIT_BRANCH
    for (const candidate of [`origin/${defaultBranch}`, defaultBranch]) {
      if (await commitRefExists(candidate, root)) {
        ref = candidate
        label = candidate
        break
      }
    }
  }
  if (!ref || !label) return null
  // Three-dot semantics: a branch that is behind its base must not report the
  // base's own commits as this branch's work.
  const { stdout, code } = await runGitRead(['merge-base', ref, 'HEAD'], root)
  const commit = stdout.trim()
  if (code !== 0 || !commit) return null
  return { label, commit }
}

/**
 * Files changed by commits on HEAD that no pull request carries yet. Committing
 * empties `git status`, so without this the Changes panel goes blank the moment
 * an agent commits, and the work is invisible until a PR exists.
 *
 * Null when this is not a repository, or when nothing sensible can be compared
 * against (a repo with no default branch and no remote, where no ref
 * distinguishes landed work from unlanded work).
 */
export async function getCommittedChanges(
  root: string | null,
  options: CommittedChangesOptions = {},
): Promise<GitCommittedChanges | null> {
  if (!(await isGitAvailableForTarget()) || !root || !(await confirmInsideWorkTree(root, true)))
    return null
  const prefix = await workTreePrefix(root)
  if (prefix === null) return null
  const base = await resolveCommittedBase(root, options)
  if (!base) return null
  const { stdout, code } = await runGitRead(
    ['diff', '--name-status', '-z', base.commit, 'HEAD'],
    root,
  )
  if (code !== 0) return null
  const changes = parseNameStatusZ(stdout)
    .map((change) => {
      const path = toWorkspaceRelativeGitPath(change.path, prefix)
      return path ? { ...change, path } : null
    })
    .filter(isNonNull)
  return { baseLabel: base.label, changes }
}

/**
 * Base → HEAD diff for one committed file, against the same base
 * {@link getCommittedChanges} listed it from. The base is re-resolved rather
 * than passed in from the renderer so a ref never crosses the IPC boundary.
 */
export async function getCommittedFileDiff(
  path: string,
  root: string | null,
  options: CommittedChangesOptions = {},
): Promise<GitFileDiff | null> {
  if (!(await isGitAvailableForTarget()) || !root || !(await isInsideGitWorkTree(root))) return null
  const base = await resolveCommittedBase(root, options)
  if (!base) return null

  const mime = imageMimeType(path)
  if (mime) {
    return {
      path,
      before: '',
      after: '',
      language: detectLanguage(path),
      beforeImage: await readGitBlobImage(base.commit, path, mime, root),
      afterImage: await readGitBlobImage('HEAD', path, mime, root),
    }
  }

  const before = await readGitBlob(base.commit, path, root)
  const after = await readGitBlob('HEAD', path, root)
  return {
    path,
    before: normalizeGitDiffText(before.content),
    after: normalizeGitDiffText(after.content),
    language: detectLanguage(path),
  }
}

/** Sum added/deleted line counts from `git diff --numstat` output (binary rows use `-`). */
export function sumDiffNumstat(raw: string): { additions: number; deletions: number } {
  let additions = 0
  let deletions = 0
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    const [add, del] = line.split('\t')
    if (!add || !del) continue
    if (add !== '-') additions += Number.parseInt(add, 10) || 0
    if (del !== '-') deletions += Number.parseInt(del, 10) || 0
  }
  return { additions, deletions }
}

/**
 * Count added + removed lines in a unified diff (the `+`/`-` body lines, skipping
 * the `+++`/`---` file headers). Operates on the exact text a diff consumer sees,
 * so it correctly counts untracked new files (which `git diff --numstat` omits) as
 * long as they're present in the diff — unlike `sumDiffNumstat`, which reads a
 * separate `--numstat` invocation. Used to gate the post-turn review (#584).
 */
export function countDiffChangedLines(diff: string): number {
  let changed = 0
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++') || line.startsWith('---')) continue
    if (line.startsWith('+') || line.startsWith('-')) changed++
  }
  return changed
}

/**
 * Count lines in untracked text files. `git diff --numstat` omits them entirely
 * (#584), which left the Changes chip stuck at tiny tracked-only totals (often
 * `+1 -1`) while a worktree was full of new agent-authored files.
 */
async function sumUntrackedAdditions(root: string): Promise<number> {
  const status = await getGitStatus(root)
  let additions = 0
  for (const change of status?.unstaged ?? []) {
    if (change.status !== 'untracked') continue
    // An untracked directory is one status record hiding many files; expand it
    // so its contents count, but skip huge (generated/vendored) directories
    // entirely — see UNTRACKED_DIR_STATS_CAP.
    let files = [change.path]
    if (change.isDirectory) {
      files = await listUntrackedFiles(change.path, root)
      if (files.length > UNTRACKED_DIR_STATS_CAP) continue
    }
    for (const file of files) {
      if (imageMimeType(file)) continue
      const text = await readWorkingTree(file, root)
      if (text.includes('\0')) continue
      additions += computeLineDiffStats('', text).additions
    }
  }
  return additions
}

/**
 * Live staged, unstaged and untracked totals, optionally including the Changes
 * pane's committed section. The chip opts into that review scope; PR drafting
 * and advisor context still describe only uncommitted work by default. Review
 * totals sum the separate layers rather than a single net diff.
 */
export async function getGitChangeStats(
  root: string | null,
  options: CommittedChangesOptions & { includeCommitted?: boolean } = {},
): Promise<{
  additions: number
  deletions: number
} | null> {
  if (!(await isGitAvailableForTarget()) || !root || !(await isInsideGitWorkTree(root))) return null
  const base = options.includeCommitted ? await resolveCommittedBase(root, options) : null
  const unstaged = await runGitRead(['diff', '--numstat', '--', '.'], root)
  const staged = await runGitRead(['diff', '--cached', '--numstat', '--', '.'], root)
  const committed = base
    ? await runGitRead(['diff', '--numstat', base.commit, 'HEAD', '--', '.'], root)
    : null
  const u = unstaged.code === 0 ? sumDiffNumstat(unstaged.stdout) : { additions: 0, deletions: 0 }
  const s = staged.code === 0 ? sumDiffNumstat(staged.stdout) : { additions: 0, deletions: 0 }
  const c =
    committed?.code === 0 ? sumDiffNumstat(committed.stdout) : { additions: 0, deletions: 0 }
  const untrackedAdditions = await sumUntrackedAdditions(root)
  const additions = c.additions + u.additions + s.additions + untrackedAdditions
  const deletions = c.deletions + u.deletions + s.deletions
  return additions + deletions > 0 ? { additions, deletions } : null
}

export async function checkoutGitBranch(branch: string, root: string | null): Promise<void> {
  if (!(await isGitAvailableForTarget()) || !root || !(await isInsideGitWorkTree(root))) {
    throw new Error('No git repository is open.')
  }

  const { stdout, stderr, code } = await runGit(['switch', '--', branch], root)
  if (code !== 0) {
    const message = (stderr || stdout).trim()
    if (!message) throw new Error(`git switch exited with code ${String(code)}`)
    throw new Error(describeBranchCheckoutFailure(branch, message))
  }
}

function gitFailure(
  result: { stdout: string; stderr: string; code: number },
  verb: string,
): string {
  return (
    (result.stderr || result.stdout).trim() || `git ${verb} exited with code ${String(result.code)}`
  )
}

/** The empty tree for this repository's object format, to unstage before the first commit. */
const EMPTY_TREE = {
  sha1: '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
  sha256: '6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321',
} as const

/**
 * The row's own path, relative to `root`. Only the parent directory is resolved
 * against the workspace boundary: resolving the row itself would follow a
 * symlink row to its target, and stage the target instead of the link.
 */
async function stageTarget(path: string, root: string | null): Promise<string> {
  if (!(await isGitAvailableForTarget()) || !root || !(await isInsideGitWorkTree(root))) {
    throw new Error('No git repository is open.')
  }
  const normalized = posix.normalize(path.replaceAll('\\', '/'))
  if (
    posix.isAbsolute(normalized) ||
    normalized === '.' ||
    normalized === '..' ||
    normalized.startsWith('../')
  ) {
    throw new Error(`${path} is outside the workspace.`)
  }
  const name = posix.basename(normalized)
  const parent = posix.dirname(normalized)
  if (parent === '.') return name
  const resolvedParent = (await resolveWorkspaceRelativeGitPath(parent, root)).replaceAll('\\', '/')
  return resolvedParent === '' || resolvedParent === '.' ? name : `${resolvedParent}/${name}`
}

/**
 * The old path of a staged rename whose new path is `rel`, so unstaging the
 * row also unstages the deletion that came with it.
 */
async function stagedRenameSource(rel: string, root: string | null): Promise<string | null> {
  const result = await runGitRead(
    ['diff', '--cached', '--name-status', '-z', '-M', '--relative', '--no-color'],
    root,
  )
  if (result.code !== 0) return null
  const fields = result.stdout.split('\0')
  for (let i = 0; i < fields.length;) {
    const status = fields[i] ?? ''
    if (status.startsWith('R')) {
      if (fields[i + 2] === rel) return fields[i + 1] ?? null
      i += 3
    } else {
      i += 2
    }
  }
  return null
}

/** A pathspec that matches `rel` alone, even when it contains glob characters. */
function literalPathspec(rel: string): string {
  return `:(literal)${rel}`
}

/**
 * Stage or unstage one Changes pane row: a file, a deletion, or a collapsed
 * untracked directory. Only the index changes; the working tree is never written.
 */
export async function setGitPathStaged(
  path: string,
  staged: boolean,
  root: string | null,
): Promise<GitStageResult> {
  const rel = await stageTarget(path, root)
  const spec = literalPathspec(rel)
  if (staged) {
    const result = await runGit(['add', '-A', '--', spec], root)
    if (result.code !== 0) return { ok: false, message: gitFailure(result, 'add') }
    return { ok: true, message: `Staged ${rel}.` }
  }
  // Before the first commit there is no HEAD, so restore from the empty tree:
  // a path missing from the source is dropped from the index.
  const head = await runGitRead(['rev-parse', '--verify', '--quiet', 'HEAD'], root)
  let source = 'HEAD'
  if (head.code !== 0) {
    const format = await runGitRead(['rev-parse', '--show-object-format'], root)
    source = format.stdout.trim() === 'sha256' ? EMPTY_TREE.sha256 : EMPTY_TREE.sha1
  }
  const renamedFrom = await stagedRenameSource(rel, root)
  const specs = renamedFrom ? [spec, literalPathspec(renamedFrom)] : [spec]
  const result = await runGit(['restore', '--staged', `--source=${source}`, '--', ...specs], root)
  if (result.code !== 0) return { ok: false, message: gitFailure(result, 'restore') }
  return { ok: true, message: `Unstaged ${rel}.` }
}

/**
 * Stage (or, from the staged diff, unstage) only the changes a line selection
 * touches. The patch goes to the index alone, so unstaging keeps the edit in
 * the file.
 */
export async function setGitLinesStaged(
  path: string,
  staged: boolean,
  selection: GitLineSelection,
  root: string | null,
): Promise<GitStageResult> {
  const rel = await stageTarget(path, root)
  // Staging reads index→worktree; unstaging reads HEAD→index and reverses it.
  const diff = await runGitRead(
    [
      'diff',
      '--no-color',
      '--no-renames',
      // The patch must name the file the same way `git apply` reads it, whatever
      // the user's diff.noprefix, diff.mnemonicPrefix or diff.relative say.
      '--src-prefix=a/',
      '--dst-prefix=b/',
      '--no-relative',
      '-U0',
      ...(staged ? [] : ['--cached']),
      '--',
      literalPathspec(rel),
    ],
    root,
  )
  if (diff.code !== 0) return { ok: false, message: gitFailure(diff, 'diff') }
  if (!diff.stdout.trim()) {
    return {
      ok: false,
      message: staged
        ? 'Nothing to stage here. Untracked files are staged whole.'
        : 'Nothing staged here to unstage.',
    }
  }
  const patch = selectHunks(diff.stdout, selection, !staged)
  if (!patch) return { ok: false, message: 'The selection does not touch a changed line.' }
  const result = await runGit(
    [
      'apply',
      '--cached',
      '--unidiff-zero',
      '--whitespace=nowarn',
      ...(staged ? [] : ['--reverse']),
      '-',
    ],
    root,
    { stdin: Buffer.from(patch) },
  )
  if (result.code !== 0) return { ok: false, message: gitFailure(result, 'apply') }
  return {
    ok: true,
    message: staged ? 'Staged the selected changes.' : 'Unstaged the selected changes.',
  }
}

/**
 * E2E screenshot determinism: when COPSE_PANEL_MOCK_BRANCH is set under e2e, the
 * main process reports this fixed branch instead of the live checkout so the
 * committed reference images don't churn with whatever branch a PR is built
 * from. See docs/testing-strategy.md ("Deterministic screenshots").
 */
function e2eBranchOverride(): string | null {
  if (process.env['COPSE_E2E'] !== '1') return null
  const name = process.env['COPSE_PANEL_MOCK_BRANCH']
  return name && name.length > 0 ? name : null
}

export async function getBranches(root: string | null): Promise<GitBranchInfo[]> {
  if (!root) return []
  const override = e2eBranchOverride()
  if (override) {
    // Fixed two-branch list (override + default) keeps the picker menu stable;
    // the rendered menu shows names only, so the date is a placeholder.
    return [
      { name: override, lastCommitDate: '2020-01-01 00:00:00 +0000' },
      { name: DEFAULT_GIT_BRANCH, lastCommitDate: '2020-01-01 00:00:00 +0000' },
    ]
  }
  const { stdout, code } = await runGitRead(
    [
      'for-each-ref',
      '--sort=-committerdate',
      '--format=%(refname:short) %(committerdate:iso8601)',
      'refs/heads',
    ],
    root,
  )
  if (code !== 0) return []
  const lines = stdout.trim().split('\n').filter(Boolean)
  const branches: GitBranchInfo[] = []
  for (const line of lines) {
    // Format: "<branch> <date>" — date contains spaces, so split on first space
    const spaceIndex = line.indexOf(' ')
    if (spaceIndex === -1) continue
    branches.push({
      name: line.slice(0, spaceIndex),
      lastCommitDate: line.slice(spaceIndex + 1),
    })
  }
  return branches
}

/**
 * Parse `git rev-list --left-right --count <base>...HEAD` output ("<behind>\t<ahead>"):
 * the left side counts commits on `base` not in HEAD (how far behind), the right
 * side commits on HEAD not in base (how far ahead). Pure, so it's unit-tested
 * without a repo. Returns null on a malformed line.
 */
export function parseAheadBehind(raw: string): { ahead: number; behind: number } | null {
  const parts = raw.trim().split(/\s+/)
  if (parts.length !== 2) return null
  const behind = Number.parseInt(parts[0] ?? '', 10)
  const ahead = Number.parseInt(parts[1] ?? '', 10)
  if (Number.isNaN(behind) || Number.isNaN(ahead)) return null
  return { ahead, behind }
}

/**
 * How far the current HEAD is ahead of / behind a base branch, preferring the
 * remote-tracking `origin/<base>` (the true "behind main" the user cares about)
 * and falling back to a local `<base>` ref. Null when neither ref resolves or
 * the counts can't be read.
 */
export async function getAheadBehind(
  base: string,
  root: string | null,
): Promise<{ ahead: number; behind: number } | null> {
  if (!(await isGitAvailableForTarget()) || !root || !(await isInsideGitWorkTree(root))) return null
  for (const ref of [`origin/${base}`, base]) {
    const { stdout, code } = await runGitRead(
      ['rev-list', '--left-right', '--count', `${ref}...HEAD`],
      root,
    )
    if (code === 0) {
      const parsed = parseAheadBehind(stdout)
      if (parsed) return parsed
    }
  }
  return null
}

export interface GitPushResult {
  ok: boolean
  message: string
}

/**
 * Publish one local branch to the same-named branch on `origin`.
 *
 * Pull-request creation resolves its head through GitHub, not through this
 * checkout. Waiting for this command to finish gives the create path a real
 * remote ref to address, while the fully-qualified refspec keeps a branch name
 * beginning with punctuation from being interpreted as an option.
 */
export async function pushBranchToOrigin(
  branch: string,
  root: string | null,
  expectedRemoteSha?: string,
): Promise<GitPushResult> {
  if (!root) return { ok: false, message: 'No workspace open.' }
  if (expectedRemoteSha !== undefined && !/^[a-f0-9]{40}$/i.test(expectedRemoteSha)) {
    return { ok: false, message: 'Expected remote SHA must be a full 40-character commit SHA.' }
  }
  if (!(await localBranchExists(root, branch))) {
    return { ok: false, message: `Local branch ${branch} does not exist.` }
  }

  const ref = `refs/heads/${branch}`
  const lease =
    expectedRemoteSha === undefined ? [] : [`--force-with-lease=${ref}:${expectedRemoteSha}`]
  const { stdout, stderr, code } = await runCommand(
    'git',
    ['push', '--set-upstream', ...lease, 'origin', `${ref}:${ref}`],
    {
      cwd: root,
      // Callers require an approved `gh_pr_create` / `gh_push` / `git_push` action (or an
      // exact automation grant), or a confirmed composer dialog. A sandboxed push
      // cannot reach the remote.
      unsandboxed: true,
      timeout_ms: 120_000,
    },
  )
  const detail = (stderr.trim() || stdout.trim()).replace(/\s+/g, ' ')
  if (code !== 0) {
    return { ok: false, message: detail || `git push exited with code ${String(code)}.` }
  }
  return { ok: true, message: detail || `Pushed ${branch} to origin.` }
}

/** What HEAD names in a checkout. */
export interface CheckoutHead {
  /** The checked-out branch, or null when there is none to name. */
  branch: string | null
  /**
   * Git answered and HEAD is on no branch (`rev-parse --abbrev-ref HEAD`
   * printed `HEAD`). Only that positive reading counts: no root, a folder that
   * is not a repository, an unborn branch and a failed read are all false, and
   * so is the e2e branch override, which always names a branch.
   */
  detached: boolean
}

/** Read HEAD once: the checked-out branch and whether Git reports it detached. */
export async function readCheckoutHead(root: string | null): Promise<CheckoutHead> {
  if (!root) return { branch: null, detached: false }
  const override = e2eBranchOverride()
  if (override) return { branch: override, detached: false }
  const { stdout, code } = await runGitRead(['rev-parse', '--abbrev-ref', 'HEAD'], root)
  if (code !== 0) return { branch: null, detached: false }
  const branch = stdout.trim()
  if (branch === 'HEAD') return { branch: null, detached: true }
  return { branch: branch || null, detached: false }
}

/** Current checked-out branch, or null when detached / outside a repo. */
export async function getCurrentBranchName(root: string | null): Promise<string | null> {
  return (await readCheckoutHead(root)).branch
}

/**
 * Whether a `git rebase` is stopped in this checkout: at a conflict, an
 * `edit`/`break` stop or a failed `exec`. `--git-path` resolves a linked
 * worktree's own state directory, relative to `root`. An unanswered read
 * counts as no rebase.
 */
export async function isRebaseInProgress(root: string): Promise<boolean> {
  const { stdout, code } = await runGitRead(
    ['rev-parse', '--git-path', 'rebase-merge', '--git-path', 'rebase-apply'],
    root,
  )
  if (code !== 0) return false
  const states = stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  const present = await Promise.all(
    states.map((state) =>
      fsp.lstat(resolve(root, state)).then(
        () => true,
        () => false,
      ),
    ),
  )
  return present.includes(true)
}

/** Full SHA of the current `HEAD` commit, or null when unavailable / no commits yet. */
export async function getCurrentCommitHash(root: string | null): Promise<string | null> {
  if (!root) return null
  const { stdout, code } = await runGitRead(['rev-parse', 'HEAD'], root)
  if (code !== 0) return null
  const hash = stdout.trim()
  return hash || null
}

/** Paths that differ between two commits, or null when Git cannot compare them. */
export async function getChangedPathsBetween(
  root: string,
  from: string,
  to: string,
): Promise<string[] | null> {
  const { stdout, code } = await runGitRead(['diff', '--name-only', '-z', from, to, '--'], root)
  if (code !== 0) return null
  return stdout.split('\0').filter((path) => path.length > 0)
}

/**
 * Snapshot the repository state a prompt is about to be sent against: the HEAD
 * commit it starts from and whether the working tree is dirty. Captured once per
 * submit so the spine can record what state a turn started from.
 */
export async function getGitPromptState(root: string | null): Promise<GitPromptState> {
  const [startingCommit, status] = await Promise.all([
    getCurrentCommitHash(root),
    getGitStatus(root),
  ])
  return {
    startingCommit,
    dirty: Boolean(status && (status.staged.length > 0 || status.unstaged.length > 0)),
  }
}

const ORIGIN_HEAD_PREFIX = 'refs/remotes/origin/'

/**
 * Whether `name` is a plain branch name: one `git check-ref-format --branch`
 * accepts, without the `@{-N}` shorthands, and not `HEAD` or a bare `@`
 * (Git's own name for HEAD), which would mean the checkout rather than a branch.
 *
 * The default branch is read from refs and configuration that processes
 * inside the project can change, and many callers pass it to Git as a bare
 * argument. A full ref name may begin with `-`; a branch name may not, so the
 * resolver refuses anything Git would not take as a branch.
 */
export function isPlainBranchName(name: string): boolean {
  if (!name || name === '@' || name === 'HEAD' || name.startsWith('-')) return false
  if (name.startsWith('/') || name.endsWith('/') || name.endsWith('.')) return false
  if (name.includes('..') || name.includes('//') || name.includes('@{')) return false
  if (/[~^:?*[\\]/.test(name)) return false
  for (const char of name) {
    const code = char.codePointAt(0) ?? 0
    if (code <= 0x20 || code === 0x7f) return false
  }
  return name.split('/').every((part) => !part.startsWith('.') && !part.endsWith('.lock'))
}

/** Parse `git symbolic-ref refs/remotes/origin/HEAD` into a branch name. */
export function parseOriginHeadSymbolicRef(ref: string): string | null {
  const trimmed = ref.trim()
  if (!trimmed.startsWith(ORIGIN_HEAD_PREFIX)) return null
  const branch = trimmed.slice(ORIGIN_HEAD_PREFIX.length)
  return isPlainBranchName(branch) ? branch : null
}

/**
 * Cache of resolved default branches, keyed by repository root. Callers on a UI
 * refresh path (the footer branch status re-reads it on every `message_added`
 * and file-watcher tick) would otherwise spawn up to three `git` processes a
 * second for a value that changes about once in a repository's lifetime.
 */
const defaultBranchCache = new Map<string, { branch: string | null; checkedAt: number }>()

/**
 * A resolved name is effectively immutable: `refs/remotes/origin/HEAD` is a local
 * ref that `git fetch` does not update, so it only moves on an explicit
 * `git remote set-head` (or a re-clone). The TTL exists so a rename still
 * surfaces without an app restart, not because we expect churn.
 */
export const DEFAULT_BRANCH_TTL_MS = 5 * 60 * 1000

/**
 * A `null` result means no remote and no resolvable local default — a freshly
 * `git init`ed project before its first commit, or a configured default naming
 * a branch the repository never created. Users add a remote or a commit within
 * minutes, so re-check that case far sooner than a resolved name.
 */
export const DEFAULT_BRANCH_MISS_TTL_MS = 30 * 1000

/** Test hook — drop every cached default branch. */
export function resetDefaultBranchCache(): void {
  defaultBranchCache.clear()
}

/** Return the default branch name for the current repository. */
export async function getDefaultBranch(root: string | null): Promise<string | null> {
  if (!root) return null
  if (e2eBranchOverride()) return DEFAULT_GIT_BRANCH

  const cached = defaultBranchCache.get(root)
  if (cached) {
    const ttl = cached.branch === null ? DEFAULT_BRANCH_MISS_TTL_MS : DEFAULT_BRANCH_TTL_MS
    if (Date.now() - cached.checkedAt < ttl) return cached.branch
  }

  const branch = await resolveDefaultBranch(root)
  defaultBranchCache.set(root, { branch, checkedAt: Date.now() })
  return branch
}

/**
 * Whether the repository actually holds this branch. Deliberately reads refs
 * rather than any reported branch name: `getCurrentBranchName` can answer with
 * a name the repository does not have — the e2e suite mocks it wholesale — so
 * callers that turn a branch name into real Git work need the ref checked.
 */
export async function localBranchExists(root: string, branch: string): Promise<boolean> {
  const { code } = await runGitRead(
    ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`],
    root,
  )
  return code === 0
}

/**
 * Commits on `branch` that origin does not have yet and that carry no
 * signature, when the checkout requires signing (`commit.gpgsign`). Presence of
 * a `gpgsig` header is checked rather than `%G?`, which reports SSH signatures
 * as unverifiable without an allowed-signers file. Returns null when the
 * commits cannot be listed, so callers fail closed.
 */
export async function unsignedCommitsToPublish(
  root: string,
  branch: string,
): Promise<string[] | null> {
  const signing = await runGitRead(['config', '--bool', '--get', 'commit.gpgsign'], root)
  if (signing.stdout.trim() !== 'true') return []
  const pending = await runGitRead(
    ['rev-list', `refs/heads/${branch}`, '--not', '--remotes=origin'],
    root,
  )
  if (pending.code !== 0) return null
  const unsigned: string[] = []
  for (const sha of pending.stdout.split('\n').filter(Boolean)) {
    const object = await runGitRead(['cat-file', 'commit', sha], root)
    if (object.code !== 0) return null
    const header = object.stdout.split('\n\n', 1)[0] ?? ''
    if (!/^gpgsig(-sha256)? /m.test(header)) unsigned.push(sha)
  }
  return unsigned
}

async function resolveDefaultBranch(root: string): Promise<string | null> {
  const { stdout: originHeadStdout, code: originHeadCode } = await runGitRead(
    ['symbolic-ref', 'refs/remotes/origin/HEAD'],
    root,
  )
  if (originHeadCode === 0) {
    const fromOriginHead = parseOriginHeadSymbolicRef(originHeadStdout)
    if (fromOriginHead) return fromOriginHead
  }

  const { stdout: remoteStdout, code: remoteCode } = await runGitRead(
    ['remote', 'show', 'origin', '-n'],
    root,
  )
  if (remoteCode === 0) {
    const match = remoteStdout.match(/HEAD branch:\s*(.+)/m)
    const remoteDefault = match?.[1]?.trim()
    if (remoteDefault && !remoteDefault.startsWith('(') && isPlainBranchName(remoteDefault))
      return remoteDefault
  }

  // Without a remote, `init.defaultBranch` answers — but a global value follows
  // the machine, not this repository, so the name can be a branch this repo
  // never had (`git branch -M main` renames the branch without touching it).
  // Verify the candidate against the repository's own refs. The checked-out
  // branch is deliberately not a fallback: this function also defines trunk
  // semantics for merge status and the Changes UI, so a feature checkout must
  // not silently become the repository default.
  const { stdout: configStdout, code: configCode } = await runGitRead(
    ['config', '--get', 'init.defaultBranch'],
    root,
  )
  if (configCode === 0 && configStdout.trim()) {
    const configured = configStdout.trim()
    if (isPlainBranchName(configured) && (await localBranchExists(root, configured)))
      return configured
  }

  if (await localBranchExists(root, DEFAULT_GIT_BRANCH)) return DEFAULT_GIT_BRANCH

  return null
}

export async function getGitFileDiff(
  path: string,
  staged: boolean,
  root: string | null,
): Promise<GitFileDiff | null> {
  if (!(await isGitAvailableForTarget()) || !root || !(await isInsideGitWorkTree(root))) return null

  const mime = imageMimeType(path)
  if (mime) return getGitImageDiff(path, staged, mime, root)

  let before = ''
  let after = ''

  // Prefer the index blob, falling back to HEAD only when the path is genuinely
  // absent from the index (not merely an empty file) so empty staged files are
  // not silently replaced by their HEAD version (#130).
  const blobWithFallback = async (path: string): Promise<string> => {
    const index = await readGitBlob(':', path, root)
    if (index.exists) return index.content
    const head = await readGitBlob('HEAD', path, root)
    return head.content
  }

  if (staged) {
    before = (await readGitBlob('HEAD', path, root)).content
    after = (await readGitBlob(':', path, root)).content
  } else {
    const status = await getGitStatus(root)
    const change = status?.unstaged.find((c) => c.path === path)
    if (change?.status === 'untracked' && change.isDirectory) {
      // No text diff exists for a collapsed `?? dir/` record; reading it used
      // to EISDIR into an empty-vs-empty diff (a blank editor). Return the
      // contained files so the viewer can list them instead.
      const files = await listUntrackedFiles(path, root)
      return {
        path,
        before: '',
        after: '',
        language: 'plaintext',
        directoryFiles: files.slice(0, UNTRACKED_DIR_LIST_CAP),
        directoryFileCount: files.length,
      }
    }
    if (change?.status === 'untracked') {
      after = await readWorkingTree(path, root)
    } else if (change?.status === 'deleted') {
      before = await blobWithFallback(path)
    } else {
      before = await blobWithFallback(path)
      after = await readWorkingTree(path, root)
    }
  }

  before = normalizeGitDiffText(before)
  after = normalizeGitDiffText(after)

  if (before === after) {
    const diffArgs = ['diff', ...(staged ? ['--cached'] : []), '--', path]
    const { stdout } = await runGitRead(diffArgs, root)
    if (stdout.trim()) {
      if (staged) {
        before = normalizeGitDiffText((await readGitBlob('HEAD', path, root)).content)
        after = normalizeGitDiffText((await readGitBlob(':', path, root)).content)
      } else {
        before = normalizeGitDiffText((await readGitBlob(':', path, root)).content)
        after = normalizeGitDiffText(await readWorkingTree(path, root))
      }
    }
  }

  return {
    path,
    before,
    after,
    language: detectLanguage(path),
  }
}

function normalizeGitDiffText(text: string): string {
  return text.replace(/\r\n/g, '\n')
}

/**
 * Combined HEAD → working-tree diff for a single file (staged and unstaged
 * changes together), or null when git is unavailable, the file is an image,
 * or the working tree matches HEAD. Powers the file viewer's "Changes" view.
 */
export async function getGitWorkingFileDiff(
  path: string,
  root: string | null,
): Promise<GitFileDiff | null> {
  if (!(await isGitAvailableForTarget()) || !root || !(await isInsideGitWorkTree(root))) return null
  if (imageMimeType(path)) return null

  const before = normalizeGitDiffText((await readGitBlob('HEAD', path, root)).content)
  const after = normalizeGitDiffText(await readWorkingTree(path, root))
  if (before === after) return null

  return {
    path,
    before,
    after,
    language: detectLanguage(path),
  }
}

export async function getGitStatusText(root: string | null): Promise<string> {
  if (!(await isGitAvailableForTarget())) return 'git is not available on this system.'
  if (!root) return 'No workspace open.'
  const { stdout, stderr, code } = await runGitRead(['status', '--short'], root)
  if (code !== 0) return stderr.trim() || `git exited with code ${String(code)}`
  return stdout.trim() || '(no output)'
}

/** Untracked files don't appear in `git diff`; synthesize an add-all diff via --no-index. */
async function getUntrackedDiff(paths: string[], root: string): Promise<string> {
  const diffs: string[] = []
  for (const p of paths) {
    const rhs = p.startsWith('-') ? `./${p}` : p
    // --no-index always exits 1 when files differ; ignore the code, use the output.
    const { stdout } = await runGitRead(['diff', '--no-index', '/dev/null', rhs], root)
    if (stdout.trim()) diffs.push(stdout.trimEnd())
  }
  return diffs.join('\n')
}

export async function getGitDiffText(
  path: string | undefined,
  staged: boolean,
  root: string | null,
): Promise<string> {
  if (!(await isGitAvailableForTarget())) return 'git is not available on this system.'
  if (!root) return 'No workspace open.'
  const args = ['diff', ...(staged ? ['--cached'] : []), '--', ...(path ? [path] : [])]
  const { stdout, stderr, code } = await runGitRead(args, root)
  if (code !== 0) return stderr.trim() || `git exited with code ${String(code)}`

  let combined = stdout.trimEnd()

  // `git diff` omits untracked files entirely; include them so `git_diff path=newfile`
  // doesn't misreport "(no output)" for a brand-new file (only for the working-tree view).
  if (!staged) {
    const status = await getGitStatus(root)
    let untracked = (status?.unstaged ?? [])
      .filter((c) => c.status === 'untracked')
      .map((c) => c.path)
    if (path) untracked = untracked.filter((p) => p === path)
    if (untracked.length) {
      const extra = await getUntrackedDiff(untracked, root)
      if (extra) combined = combined ? `${combined}\n${extra}` : extra
    }
  }

  return combined || '(no output)'
}

/**
 * `git show` for read-only inspection, scoped to the workspace. With a `path`,
 * returns that file's contents at `ref` (`git show <ref>:<path>`); the path is
 * resolved through the workspace boundary (via {@link gitObjectSpec}) so it
 * cannot escape the root and is scoped correctly when the workspace is a repo
 * subdirectory. Without a `path`, returns the commit (message + diff) limited to
 * the workspace subtree (`git show <ref> -- .`). A `ref` may not embed an inline
 * `:<path>` — paths must go through the validated `path` argument so the boundary
 * check can't be bypassed.
 */
export async function getGitShowText(
  ref: string,
  path: string | undefined,
  root: string | null,
): Promise<string> {
  if (!(await isGitAvailableForTarget())) return 'git is not available on this system.'
  if (!root) return 'No workspace open.'
  const trimmedRef = ref.trim()
  if (!trimmedRef) return 'A git ref (commit, tag, or branch) is required.'
  if (trimmedRef.includes(':')) {
    return "Invalid ref: pass a file path via the `path` argument instead of embedding ':<path>' in the ref."
  }
  // A ref beginning with `-` would be parsed by git as an option, not a revision
  // (e.g. `--output=<file>` writes the diff to an arbitrary path, `--ext-diff`
  // runs an external driver). git parses options positionally before `--`, so the
  // trailing `-- .` below does not contain it. Reject up front — no real ref name
  // starts with a dash.
  if (trimmedRef.startsWith('-')) {
    return 'Invalid ref: a git ref cannot start with "-".'
  }

  let args: string[]
  if (path === undefined) {
    args = ['show', trimmedRef, '--', '.']
  } else {
    try {
      // Resolves + validates the path against the workspace boundary; throws when
      // it escapes the root. Caught here so the service is self-contained even if
      // a caller skips its own validation.
      args = ['show', await gitObjectSpec(trimmedRef, path, root)]
    } catch (err) {
      return errorMessage(err)
    }
  }
  const { stdout, stderr, code } = await runGitRead(args, root)
  if (code !== 0) return stderr.trim() || `git exited with code ${String(code)}`
  if (path !== undefined) return stdout
  return stdout.trim() || '(no output)'
}

export async function getGitLogText(
  maxCount: number,
  path: string | undefined,
  root: string | null,
  ref?: string,
): Promise<string> {
  if (!(await isGitAvailableForTarget())) return 'git is not available on this system.'
  if (!root) return 'No workspace open.'
  let commit: string | undefined
  if (ref !== undefined) {
    const revision = ref.trim()
    if (!revision || revision.startsWith('-')) return 'A non-option Git revision is required.'
    const resolved = await runGitRead(
      ['rev-parse', '--verify', '--end-of-options', `${revision}^{commit}`],
      root,
    )
    if (resolved.code !== 0) {
      return resolved.stderr.trim() || `Cannot resolve Git revision: ${revision}`
    }
    commit = resolved.stdout.trim()
  }
  const args = [
    'log',
    `--max-count=${String(maxCount)}`,
    '--format=%h %cI %s',
    ...(commit ? [commit] : []),
    '--',
    ...(path ? [path] : []),
  ]
  const { stdout, stderr, code } = await runGitRead(args, root)
  if (code !== 0) return stderr.trim() || `git exited with code ${String(code)}`
  let history = stdout.trim()
  if (!history && path) {
    history = `No commits touched file path ${JSON.stringify(path)} in this history. The file filter does not establish whether the branch has commits.`
    if (ref === undefined) {
      const revision = await runGitRead(
        ['rev-parse', '--verify', '--quiet', '--end-of-options', `${path}^{commit}`],
        root,
      )
      if (revision.code === 0) {
        history += ` This path also resolves to a Git revision. To read that history, use git_log with ${JSON.stringify({ ref: path })} and omit path.`
      }
    }
  }
  if (!history) history = '(no output)'
  return commit
    ? `History at ${ref ?? 'HEAD'} (${commit}):\nLocal checkout history; this does not establish the current remote tip. Compare this SHA with get_ci_status(branch) before combining history and CI evidence.\n${history}`
    : history
}

/** Recent commits since an ISO timestamp (or the newest `maxCount` when `since` is empty). */
export async function getGitLogSinceText(
  since: string | null,
  maxCount: number,
  root: string | null,
  path?: string,
): Promise<string> {
  if (!(await isGitAvailableForTarget())) return 'git is not available on this system.'
  if (!root) return 'No workspace open.'
  const args = ['log', `--max-count=${String(maxCount)}`, '--oneline']
  if (since) args.push(`--since=${since}`)
  args.push('--', ...(path ? [path] : []))
  const { stdout, stderr, code } = await runGitRead(args, root)
  if (code !== 0) return stderr.trim() || `git exited with code ${String(code)}`
  return stdout.trim() || '(no commits in this window)'
}
