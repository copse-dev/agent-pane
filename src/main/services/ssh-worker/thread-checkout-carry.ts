import { lstat, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, posix, resolve, sep } from 'node:path'
import {
  internalGit,
  internalGitBundleCreate,
  internalGitRaw,
} from '../security/internal-git-exec.ts'
import { filterOffArgs } from '../security/git-invocation.ts'
import { isRecord } from '@shared/unknown-value.ts'
import { createSnapshotCommit } from '../container-runtime/thread-container.ts'
import {
  configuredWorkspacePaths,
  GUARDED_AGENT_CONFIG_DIRS,
  GUARDED_AGENT_CONFIG_FILES,
} from '../../project-sandbox/workspace-integrity.ts'
import {
  DANGEROUS_CONFIG_DIR_NAMES,
  DANGEROUS_CONFIG_FILENAMES,
} from '../../project-sandbox/mandatory-write-deny.ts'

/**
 * A placed thread's checkout, carried to its machine and back
 * (`docs/plans/harness-worker-roadmap.md`, R10 step 2). The machine has no
 * clone and may not reach the repository, so the checkout travels as a git
 * bundle, as a container run's does: in, the branch with a snapshot commit
 * of what was uncommitted; out, a snapshot commit of what the machine left
 * uncommitted, on top of its commits since the base.
 *
 * While the thread is away its worktree here is parked: what was uncommitted
 * is kept under `refs/copse/parked/<thread>` and the worktree returns to its
 * HEAD, so the change lives in one place and cannot arrive twice. Parking is
 * the move's last step before its placement is recorded, and a park that
 * fails part way puts the changes back.
 *
 * Coming back, the machine's work is always fetched first, under
 * `refs/copse/runs/<thread>`. It is laid into the worktree only when the
 * worktree is still parked (clean, on its branch, at the base), the machine's
 * branch follows on from the base, and the change from the base passes every
 * check here: each path inside the checkout and none under `.git`, no symlink
 * or submodule added or changed, no file that configures a program this
 * computer runs outside the sandbox (the workspace-integrity guard list, the
 * mandatory write denies, and `.gitattributes`), and under 256 MB. That
 * checkout runs with every content filter this computer's Git configuration
 * defines turned off (Git LFS's included), so none of its programs runs on
 * the machine's files. Otherwise the machine's work is put on a branch of its
 * own, the parked changes go back into the worktree, and the user is told
 * where each is. Hooks and fsmonitor are off as for all internal Git; there
 * is no stash, reset, clean or checkout here.
 */

/** What went to the machine, kept with the placement for the way back. */
export interface CarriedCheckout {
  /** The thread's worktree here. */
  workspace: string
  branch: string
  /** HEAD here when it moved: the machine's commits follow on from it. */
  base: string
  /** HEAD plus what was uncommitted, or `base` when nothing was. */
  snapshot: string
  /** What was uncommitted here, parked while the thread is away, or null when nothing was. */
  parked: string | null
  /** The machine's checkout came back, with what the user was told; a move back run again skips it. */
  back?: { notice: string }
}

/** A carry Copse would not make, with a sentence for the user. */
export class CheckoutCarryRefused extends Error {
  override name = 'CheckoutCarryRefused'
}

/** A carried checkout's bundle, either way, and the change it brings back are at most this big. */
export const MAX_CHECKOUT_BYTES = 256 * 1024 * 1024

const SHA = /^[a-f0-9]{40}$/
const BRANCH = /^(?!-)[\w./-]{1,200}$/
const CARRY_IN_REF = 'refs/copse/carry-in/'
const CARRY_OUT_REF = 'refs/copse/runs/'
const PARKED_REF = 'refs/copse/parked/'
const KEPT_BRANCH = 'copse-from-machine/'
const IDENTITY = { name: 'Copse', email: 'copse@copse.invalid' }
const NO_SHA = '0'.repeat(40)
/** Paths a notice names before "and N more". */
const LISTED_PATHS = 12

function git(cwd: string, args: string[]): Promise<string> {
  return internalGit(cwd, args)
}

/** The branch the folder is on, or null for a detached checkout. */
async function branchOf(workspace: string): Promise<string | null> {
  const branch = await git(workspace, ['symbolic-ref', '--quiet', '--short', 'HEAD']).catch(
    () => '',
  )
  return BRANCH.test(branch) ? branch : null
}

function treeOf(workspace: string, commit: string): Promise<string> {
  return git(workspace, ['rev-parse', '--verify', `${commit}^{tree}`])
}

/** Files and nested repositories (`dir/`) git neither tracks nor ignores, relative to the folder. */
async function untrackedEntries(workspace: string): Promise<string[]> {
  const listed = await internalGitRaw(workspace, [
    'ls-files',
    '--others',
    '--exclude-standard',
    '-z',
  ])
  return listed.split('\0').filter((path) => path !== '')
}

/**
 * Bundle the folder's branch with a snapshot of what is uncommitted, for the
 * machine. Nothing here changes. Refuses a detached checkout, an untracked
 * repository inside it (a snapshot keeps only its commit, so parking would
 * lose it), and a bundle over {@link MAX_CHECKOUT_BYTES}.
 */
export async function packCheckout(
  workspace: string,
  threadId: string,
): Promise<{ bundle: Buffer; carried: Omit<CarriedCheckout, 'parked'> }> {
  const branch = await branchOf(workspace)
  if (branch === null)
    throw new CheckoutCarryRefused('The thread’s checkout is not on a branch, so it cannot move.')
  const nested = (await untrackedEntries(workspace)).find((path) => path.endsWith('/'))
  if (nested !== undefined)
    throw new CheckoutCarryRefused(
      `The thread’s checkout holds a repository that git does not track (${nested}). Move it out or ignore it, then move the thread.`,
    )
  const base = await git(workspace, ['rev-parse', '--verify', 'HEAD^{commit}'])
  const snapshot = await createSnapshotCommit(workspace)
  const ref = `${CARRY_IN_REF}${threadId}`
  const dir = await mkdtemp(join(tmpdir(), 'copse-carry-'))
  try {
    await git(workspace, ['update-ref', ref, snapshot.sha])
    const path = join(dir, 'in.bundle')
    await internalGitBundleCreate(workspace, path, [ref])
    if ((await stat(path)).size > MAX_CHECKOUT_BYTES)
      throw new CheckoutCarryRefused(
        'The thread’s branch and changes are over 256 MB as a bundle, too large to move.',
      )
    return {
      bundle: await readFile(path),
      carried: { workspace, branch, base, snapshot: snapshot.sha },
    }
  } finally {
    await git(workspace, ['update-ref', '-d', ref]).catch(() => undefined)
    await rm(dir, { recursive: true, force: true })
  }
}

/** Where a thread's parked changes are kept. */
export function parkedRef(threadId: string): string {
  return `${PARKED_REF}${threadId}`
}

/** Lay the parked snapshot back over the worktree, its untracked files untracked again. */
async function restoreParkedTree(workspace: string, parked: string): Promise<void> {
  await git(workspace, ['read-tree', '--reset', '-u', parked])
  await git(workspace, ['read-tree', 'HEAD'])
}

/**
 * Park what is uncommitted in the worktree while the thread is away: keep
 * the snapshot under {@link parkedRef}, and return the worktree to its HEAD.
 * Refuses, changing nothing, when the worktree is no longer what went to the
 * machine. A park that fails part way puts the changes back before it
 * throws. Resolves what was parked, or null when nothing was.
 */
export async function parkChanges(
  carried: Omit<CarriedCheckout, 'parked'>,
  threadId: string,
): Promise<string | null> {
  const { workspace, base, snapshot, branch } = carried
  const now = await createSnapshotCommit(workspace)
  if (
    (await branchOf(workspace)) !== branch ||
    (await git(workspace, ['rev-parse', 'HEAD'])) !== base ||
    (await treeOf(workspace, now.sha)) !== (await treeOf(workspace, snapshot))
  )
    throw new CheckoutCarryRefused(
      'The thread’s folder changed while it was being copied to the machine. Try again.',
    )
  if (snapshot === base) return null
  // Never over an earlier park: that would lose it.
  await git(workspace, ['update-ref', parkedRef(threadId), snapshot, NO_SHA]).catch(() => {
    throw new CheckoutCarryRefused(
      `An earlier move left this thread’s changes under ${parkedRef(threadId)}. Take them back first.`,
    )
  })
  try {
    await git(workspace, ['read-tree', '--reset', '-u', 'HEAD'])
    for (const path of await untrackedEntries(workspace))
      await rm(join(workspace, path), { force: true })
  } catch (error) {
    await restoreParkedTree(workspace, snapshot)
    await git(workspace, ['update-ref', '-d', parkedRef(threadId), snapshot])
    throw error
  }
  return snapshot
}

/**
 * What a parked ref points at, or '' when it does not exist; any other
 * failure throws, since it says nothing about the ref.
 */
export async function parkedAt(run: typeof internalGit, cwd: string, ref: string): Promise<string> {
  try {
    return await run(cwd, ['rev-parse', '--verify', '--quiet', ref])
  } catch (error) {
    // `--verify --quiet` says a ref is missing with exit 1 and nothing written.
    if (isRecord(error) && error['code'] === 1 && (error['stdout'] ?? '') === '') return ''
    throw error
  }
}

/**
 * Take the parked changes back into the worktree, and drop their ref. Only
 * over a worktree that is still as parking left it: on its branch at the
 * base, with nothing uncommitted. Otherwise, or when the restore fails, the
 * ref is kept and this throws a `CheckoutCarryRefused` saying where they are.
 */
export async function unparkChanges(
  checkout: Pick<CarriedCheckout, 'workspace' | 'branch' | 'base' | 'parked'>,
  threadId: string,
): Promise<void> {
  const { workspace, parked } = checkout
  if (parked === null) return
  const ref = parkedRef(threadId)
  const at = await parkedAt(internalGit, workspace, ref)
  if (at === '') return
  if (
    at !== parked ||
    (await branchOf(workspace)) !== checkout.branch ||
    (await git(workspace, ['rev-parse', 'HEAD'])) !== checkout.base ||
    (await git(workspace, ['status', '--porcelain'])) !== ''
  )
    throw new CheckoutCarryRefused(
      `Your uncommitted changes from before the move are kept under ${ref}, since the thread’s folder changed meanwhile.`,
    )
  try {
    await restoreParkedTree(workspace, parked)
  } catch {
    throw new CheckoutCarryRefused(
      `Your uncommitted changes from before the move could not be put back, and are kept under ${ref}.`,
    )
  }
  await git(workspace, ['update-ref', '-d', ref, parked])
}

/** One entry of `git diff --raw -z`. */
interface ChangedPath {
  oldMode: string
  newMode: string
  path: string
}

async function changedPaths(workspace: string, from: string, to: string): Promise<ChangedPath[]> {
  const raw = await internalGitRaw(
    workspace,
    ['diff', '--raw', '-z', '--no-renames', '--no-abbrev', from, to],
    { maxBuffer: MAX_CHECKOUT_BYTES },
  )
  const fields = raw.split('\0')
  const changes: ChangedPath[] = []
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const [oldMode = '', newMode = ''] = (fields[index] ?? '').slice(1).split(' ')
    changes.push({ oldMode, newMode, path: fields[index + 1] ?? '' })
  }
  return changes
}

function segmentsOf(path: string): string[] {
  return path.toLowerCase().split('/')
}

function startsWithSegments(segments: readonly string[], prefix: string): boolean {
  return segmentsOf(prefix).every((segment, index) => segments[index] === segment)
}

function containsSegments(segments: readonly string[], run: string): boolean {
  const wanted = segmentsOf(run)
  for (let start = 0; start + wanted.length <= segments.length; start += 1)
    if (wanted.every((segment, index) => segments[start + index] === segment)) return true
  return false
}

/**
 * Why a path the machine changed may not be written here, or null. Case is
 * ignored, as a macOS folder ignores it.
 */
export function guardedCarriedPath(path: string): string | null {
  const segments = segmentsOf(path)
  if (path.startsWith('/') || segments.some((part) => part === '' || part === '.' || part === '..'))
    return 'outside the checkout'
  if (segments.some((part) => part.replace(/[ .]+$/, '') === '.git')) return 'inside .git'
  const last = segments.at(-1) ?? ''
  const whole = segments.join('/')
  if (
    last === '.gitattributes' ||
    GUARDED_AGENT_CONFIG_FILES.some((file) => whole === file.toLowerCase()) ||
    GUARDED_AGENT_CONFIG_DIRS.some(
      (dir) => segments.length > segmentsOf(dir).length && startsWithSegments(segments, dir),
    ) ||
    DANGEROUS_CONFIG_FILENAMES.some((name) => last === name.toLowerCase()) ||
    DANGEROUS_CONFIG_DIR_NAMES.some((dir) => containsSegments(segments.slice(0, -1), dir))
  )
    return 'a file that configures a program this computer runs'
  return null
}

const SYMLINK = '120000'
const GITLINK = '160000'
const DELETED = '000000'

/** Bytes of the blobs a change writes, listed in chunks of paths. */
async function writtenBytes(workspace: string, to: string, paths: string[]): Promise<number> {
  let total = 0
  for (let start = 0; start < paths.length; start += 200) {
    const listed = await internalGitRaw(workspace, [
      'ls-tree',
      '-l',
      '-z',
      to,
      '--',
      ...paths.slice(start, start + 200).map((path) => `:(literal)${path}`),
    ])
    for (const entry of listed.split('\0')) {
      const size = Number(entry.split('\t')[0]?.trim().split(/\s+/)[3])
      if (Number.isFinite(size)) total += size
    }
  }
  return total
}

/** Why a change from the base may not be laid into the worktree, or null. */
async function whyNotApplied(
  workspace: string,
  to: string,
  changes: readonly ChangedPath[],
): Promise<string | null> {
  for (const change of changes) {
    const guarded = guardedCarriedPath(change.path)
    if (guarded !== null) return `${shownPath(change.path)} is ${guarded}`
    if (change.newMode === DELETED) continue
    if ([change.oldMode, change.newMode].includes(SYMLINK))
      return `it adds or changes a symbolic link (${shownPath(change.path)})`
    if ([change.oldMode, change.newMode].includes(GITLINK))
      return `it adds or changes a submodule (${shownPath(change.path)})`
  }
  const loaded = (await namedByEnvrc(workspace, changes)) ?? (await loadedHere(workspace, changes))
  if (loaded !== null) return loaded
  const written = changes.filter((change) => change.newMode !== DELETED).map((c) => c.path)
  if ((await writtenBytes(workspace, to, written)) > MAX_CHECKOUT_BYTES)
    return 'its changes are over 256 MB'
  // The worktree is clean, so anything already where the machine adds a file
  // is something git ignores here, such as a `.env`, which must not be replaced.
  for (const change of changes) {
    if (change.oldMode !== DELETED) continue
    const parts = change.path.split('/')
    for (let length = 1; length <= parts.length; length += 1) {
      const found = await lstat(join(workspace, ...parts.slice(0, length))).catch(() => null)
      if (found === null) break
      if (length === parts.length || !found.isDirectory())
        return `it would replace ${parts.slice(0, length).join('/')}, which git ignores here`
    }
  }
  return null
}

/** direnv commands whose arguments are paths it loads, runs, adds to a search path or watches. */
const ENVRC_PATH_COMMANDS = new Set([
  'dotenv',
  'dotenv_if_exists',
  'source_env',
  'source_env_if_exists',
  'source_up',
  'source_up_if_exists',
  'source',
  '.',
  'PATH_add',
  'MANPATH_add',
  'load_prefix',
  'watch_file',
  'watch_dir',
])
/**
 * direnv commands whose arguments are names, not paths. `use` and `layout`
 * are not: they load workspace files (`flake.nix`, `node_modules/.bin`) and
 * run the user's own `use_*` functions, so an `.envrc` with them is not simple.
 */
const ENVRC_NAME_COMMANDS = new Set(['env_vars_required', 'log_status', 'log_error'])

const ENVRC_TOO_COMPLEX = 'this checkout’s .envrc is too complex to check safely'
const ENVRC_WHOLE = 'this checkout’s .envrc names the whole checkout'

/**
 * One word of a simple `.envrc` line, unquoted, with a leading `$PWD/` as
 * the checkout's root; null when it is not a literal.
 */
function literalWord(word: string): string | null {
  const unquoted = /^"[^"]*"$|^'[^']*'$/.test(word) ? word.slice(1, -1) : word
  const rooted = unquoted.replace(/^\$(?:PWD|\{PWD\})(?=\/|$)/, '.')
  return /[;&|`$*?[\]<>(){}\\~'"\s]/.test(rooted) ? null : rooted
}

/**
 * The paths a simple `.envrc` names, relative to the checkout ('' for the
 * checkout itself), or null when it is not simple. Simple is, line by line
 * after joining continuations and dropping comments, a literal assignment
 * (`NAME=value`, `export NAME=value`; only PATH and MANPATH may hold a
 * path) or one known direnv command with literal arguments: anything else
 * is shell no parse can follow.
 */
function envrcPaths(envrc: string, roots: readonly string[]): string[] | null {
  const paths: string[] = []
  function add(argument: string): boolean {
    let path = argument
    for (const root of roots)
      if (path === root || path.startsWith(`${root}/`)) path = `.${path.slice(root.length)}`
    if (posix.isAbsolute(path)) return true
    const normalized = posix.normalize(path).replace(/\/+$/, '')
    if (normalized === '..' || normalized.startsWith('../')) return false
    paths.push(normalized === '.' ? '' : normalized)
    return true
  }
  for (const raw of envrc.replace(/\\\r?\n/g, ' ').split('\n')) {
    const line = raw.replace(/(^|\s)#.*$/, '').trim()
    if (line === '') continue
    const words = line.split(/\s+/)
    const [first = '', ...rest] = words
    const assignment = /^([A-Za-z_]\w*)=(.*)$/.exec(first === 'export' ? (rest[0] ?? '') : first)
    if (first === 'export' && rest.length === 1 && /^[A-Za-z_]\w*$/.test(rest[0] ?? '')) continue
    if (assignment !== null && words.length === (first === 'export' ? 2 : 1)) {
      const value = literalWord(assignment[2] ?? '')
      if (value === null) return null
      if (assignment[1] === 'PATH' || assignment[1] === 'MANPATH') {
        for (const part of value.split(/[:,]/)) if (part !== '' && !add(part)) return null
        continue
      }
      // A value with a path or an option in it (`--require=./x.js`) can make a
      // program load a file in ways no reading follows.
      if (/[/=]/.test(value)) return null
      // A list (`PYTHONPATH=lib:src`) names each of its parts.
      for (const part of value.split(/[:,]/)) if (part !== '' && !add(part)) return null
      continue
    }
    const literal = rest.map(literalWord)
    if (literal.some((word) => word === null)) return null
    const args = literal.filter((word) => word !== null)
    if (ENVRC_NAME_COMMANDS.has(first)) continue
    if (first === 'path_add') {
      // `path_add VAR path…`: the first is a variable's name.
      if (args.slice(1).some((arg) => !add(arg))) return null
      continue
    }
    if (!ENVRC_PATH_COMMANDS.has(first)) return null
    if (args.some((arg) => !add(arg))) return null
  }
  return paths
}

/**
 * Why a change touches a path this checkout's `.envrc` names, or null. The
 * `.envrc` is a shell script run on `cd`: only one simple enough to read
 * line by line is followed, and with any other every change is kept aside.
 */
async function namedByEnvrc(
  workspace: string,
  changes: readonly ChangedPath[],
): Promise<string | null> {
  if (changes.length === 0) return null
  let envrc: string
  try {
    envrc = await readFile(join(workspace, '.envrc'), 'utf8')
  } catch (error) {
    if (isRecord(error) && error['code'] === 'ENOENT') return null
    return 'this checkout’s .envrc could not be read'
  }
  const roots = [resolve(workspace), await realpath(workspace).catch(() => workspace)]
  const named = envrcPaths(envrc, roots)
  if (named === null) return ENVRC_TOO_COMPLEX
  if (named.includes('')) return ENVRC_WHOLE
  const lowered = new Set(named.map((path) => path.toLowerCase()))
  for (const change of changes) {
    const parts = change.path.toLowerCase().split('/')
    for (let length = 1; length <= parts.length; length += 1)
      if (lowered.has(parts.slice(0, length).join('/')))
        return `${shownPath(change.path)} is named in this checkout’s .envrc`
  }
  return null
}

/**
 * Why a change touches a file this checkout's own `.envrc` or Git config
 * loads or runs (a `dotenv` file, an included config, the hooks folder),
 * or null. The workspace guard derives them, as it does for a run.
 */
async function loadedHere(
  workspace: string,
  changes: readonly ChangedPath[],
): Promise<string | null> {
  let configured: { path: string; tree: boolean }[]
  try {
    configured = await configuredWorkspacePaths(workspace)
  } catch {
    return 'this checkout’s Git configuration could not be read in full'
  }
  const guarded = configured.map(({ path, tree }) => ({ path: path.toLowerCase(), tree }))
  const roots = new Set([resolve(workspace), await realpath(workspace).catch(() => workspace)])
  for (const change of changes)
    for (const root of roots) {
      const path = join(root, change.path).toLowerCase()
      if (
        guarded.some(
          (target) => target.path === path || (target.tree && path.startsWith(target.path + sep)),
        )
      )
        return `${shownPath(change.path)} is a file this checkout’s configuration loads or runs`
    }
  return null
}

/** The name of every content filter this checkout's Git configuration defines, in any scope. */
async function configuredFilters(workspace: string): Promise<string[]> {
  const listed = await git(workspace, [
    'config',
    '--name-only',
    '--get-regexp',
    '^filter\\.',
  ]).catch(() => '')
  const names = new Set<string>()
  for (const key of listed.split('\n')) {
    const name = key.slice('filter.'.length, key.lastIndexOf('.'))
    if (key.startsWith('filter.') && name !== '') names.add(name)
  }
  return [...names]
}

/**
 * The tree of everything in the worktree that git does not ignore, read with
 * the given filters off, through a throwaway index.
 */
async function worktreeTree(workspace: string, filtersOff: string[]): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'copse-carry-index-'))
  try {
    const env = { GIT_INDEX_FILE: join(dir, 'index') }
    await internalGit(workspace, [...filtersOff, 'read-tree', 'HEAD'], { env })
    await internalGit(workspace, [...filtersOff, 'add', '-A'], { env })
    return await internalGit(workspace, [...filtersOff, 'write-tree'], { env })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/**
 * A path the machine chose, as the user is shown it: quoted, with anything
 * that is not plain text escaped, so a name cannot read as part of a message.
 */
function shownPath(path: string): string {
  const quoted = JSON.stringify(path.length > 200 ? `${path.slice(0, 200)}…` : path)
  return quoted.replace(
    /[\u007f-\u009f\u2028\u2029\u200b-\u200f\u202a-\u202e]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
  )
}

function listPaths(paths: readonly string[]): string {
  const shown = paths.slice(0, LISTED_PATHS).map(shownPath).join(', ')
  return paths.length > LISTED_PATHS
    ? `${shown}, and ${String(paths.length - LISTED_PATHS)} more`
    : shown
}

async function dropRefs(
  workspace: string,
  threadId: string,
  parked: string | null,
  refs: readonly string[],
): Promise<void> {
  if (parked !== null)
    await git(workspace, ['update-ref', '-d', parkedRef(threadId), parked]).catch(() => undefined)
  for (const ref of refs) await git(workspace, ['update-ref', '-d', ref]).catch(() => undefined)
}

/**
 * The machine's work could not come into the worktree: put it on a branch of
 * its own (its commits, then one commit of what it left uncommitted), take
 * the parked changes back, and say where each is.
 */
async function keepAside(
  carried: CarriedCheckout,
  threadId: string,
  uncommitted: string,
  why: string,
): Promise<string> {
  const { workspace } = carried
  let kept = `${KEPT_BRANCH}${threadId}`
  const made = await git(workspace, ['update-ref', `refs/heads/${kept}`, uncommitted, NO_SHA])
    .then(() => true)
    .catch(() => false)
  // A move back run again finds the branch it made the first time.
  const same =
    made ||
    (await git(workspace, ['rev-parse', '--verify', '-q', `refs/heads/${kept}^{commit}`])
      .then((at) => at === uncommitted)
      .catch(() => false))
  if (!same) {
    kept = `${kept}-${uncommitted.slice(0, 8)}`
    await git(workspace, ['update-ref', `refs/heads/${kept}`, uncommitted])
  }
  let parked = ''
  try {
    await unparkChanges(carried, threadId)
    if (carried.parked !== null)
      parked = ' Your uncommitted changes from before the move are back in the folder.'
  } catch (error) {
    parked = ` ${error instanceof Error ? error.message : String(error)}`
  }
  return `The machine’s work did not come into the thread’s folder, because ${why}. It is on the branch ${kept}, with what it left uncommitted as that branch’s last commit.${parked}`
}

/**
 * Take the machine's bundle back. The machine's work is fetched first, and
 * kept whatever happens. When it may be laid into the worktree (see the
 * module comment), the branch fast-forwards to the machine's commits, the
 * worktree takes the machine's uncommitted changes, and the parked ref is
 * dropped: those changes went to the machine with the thread. Otherwise the
 * machine's work goes on a branch of its own, the parked changes go back
 * into the worktree, and the notice says where each is. A worktree that
 * already holds exactly the machine's work (a move back run again) is left
 * as it is. Resolves what to tell the user ('' for nothing).
 */
export async function adoptMachineCheckout(
  carried: CarriedCheckout,
  threadId: string,
  bundle: Buffer,
): Promise<{ notice: string; applied: string[] }> {
  const { workspace, base, branch } = carried
  const dir = await mkdtemp(join(tmpdir(), 'copse-carry-'))
  const head = `${CARRY_OUT_REF}${threadId}`
  const dirty = `${head}-uncommitted`
  try {
    const path = join(dir, 'out.bundle')
    await writeFile(path, bundle)
    await git(workspace, [
      'fetch',
      '--no-tags',
      '--force',
      path,
      `refs/copse/carry-out/uncommitted:${dirty}`,
    ])
    const uncommitted = await git(workspace, ['rev-parse', '--verify', `${dirty}^{commit}`])
    const [, machineHead, ...extra] = (
      await git(workspace, ['rev-list', '--parents', '-n', '1', uncommitted])
    ).split(' ')
    if (machineHead === undefined || extra.length > 0)
      throw new Error('The machine’s checkout came back malformed.')
    await git(workspace, ['update-ref', head, machineHead])
    // Every read of the worktree from here on runs with no content filter:
    // it may hold the machine's files. A filter that cannot be named on the
    // command line cannot be turned off, so nothing is laid into the worktree.
    let filtersOff: string[]
    try {
      filtersOff = filterOffArgs(await configuredFilters(workspace))
    } catch {
      return {
        notice: await keepAside(
          carried,
          threadId,
          uncommitted,
          'a content filter configured here could not be turned off',
        ),
        applied: [],
      }
    }
    const unfiltered = (args: string[]): Promise<string> => git(workspace, [...filtersOff, ...args])

    const here = await git(workspace, ['rev-parse', 'HEAD'])
    const onBranch = (await branchOf(workspace)) === branch
    if (onBranch && here === machineHead) {
      if ((await worktreeTree(workspace, filtersOff)) === (await treeOf(workspace, uncommitted))) {
        // A run that stopped after moving the branch may have left the
        // change staged: what was uncommitted there is unstaged here.
        await unfiltered(['read-tree', 'HEAD'])
        await dropRefs(workspace, threadId, carried.parked, [head, dirty])
        return { notice: '', applied: [] }
      }
    }
    const follows = await internalGitRaw(workspace, [
      'merge-base',
      '--is-ancestor',
      base,
      machineHead,
    ])
      .then(() => true)
      .catch(() => false)
    const changes = follows ? await changedPaths(workspace, base, uncommitted) : []
    const why = !follows
      ? `the machine’s ${branch} does not follow on from this computer’s`
      : !onBranch || here !== base
        ? `${branch} moved on this computer meanwhile`
        : (await unfiltered(['status', '--porcelain'])) !== ''
          ? 'the thread’s folder changed on this computer meanwhile'
          : await whyNotApplied(workspace, uncommitted, changes)
    if (why !== null)
      return { notice: await keepAside(carried, threadId, uncommitted, why), applied: [] }

    const log = await git(workspace, [
      'log',
      '--reverse',
      '--format=%h %s',
      `${base}..${machineHead}`,
    ])
    // A fast-forward in plumbing: the worktree (clean, as checked above) to
    // the machine's, then the branch, then the index.
    await unfiltered(['read-tree', '--reset', '-u', uncommitted])
    try {
      await git(workspace, ['update-ref', `refs/heads/${branch}`, machineHead, base])
    } catch (error) {
      // Rolled back only while the branch is still at the base. Moved, it is
      // another move back's doing, whose worktree this is now: left alone.
      const now = await git(workspace, ['rev-parse', 'HEAD']).catch(() => null)
      if (now === base) await unfiltered(['read-tree', '--reset', '-u', 'HEAD'])
      else if (
        now === machineHead &&
        (await worktreeTree(workspace, filtersOff)) === (await treeOf(workspace, uncommitted))
      ) {
        // The other move back won, and this one's read-tree may have staged
        // the change again after it unstaged it: the same result either way.
        await unfiltered(['read-tree', 'HEAD'])
        return { notice: '', applied: [] }
      }
      throw error
    }
    await unfiltered(['read-tree', 'HEAD'])
    await dropRefs(workspace, threadId, carried.parked, [head, dirty])
    const applied = log === '' ? [] : log.split('\n')
    const paths = changes.map((change) => change.path)
    const commits = `${String(applied.length)} commit${applied.length === 1 ? '' : 's'}`
    const notice =
      applied.length === 0 && paths.length === 0
        ? ''
        : `From the machine: ${commits} on ${branch}${paths.length === 0 ? '' : `, changing ${listPaths(paths)}`}.`
    return { notice, applied }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------
// On the machine: scripts run with the worker's Node, which calls its git.
// ---------------------------------------------------------------------------

const MACHINE_GIT_JS = `
const { execFileSync } = require('child_process')
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 }).trim()
`

/**
 * Make the thread's checkout there from the bundle on stdin: the branch at
 * the base, with the snapshot's changes uncommitted on top, as they were here.
 */
const UNPACK_CHECKOUT_JS = `
const fs = require('fs'), path = require('path')
${MACHINE_GIT_JS}
const [root, branch, base, snapshot] = process.argv.slice(1)
const chunks = []
process.stdin.on('data', (chunk) => chunks.push(chunk))
process.stdin.on('end', () => {
  const bundle = path.join(root, '..', path.basename(root) + '.in.bundle')
  try {
    fs.writeFileSync(bundle, Buffer.from(Buffer.concat(chunks).toString('latin1'), 'base64'), { mode: 0o600 })
    if (!fs.existsSync(path.join(root, '.git'))) git(root, 'init', '-q')
    git(root, 'fetch', '-q', '--no-tags', '--force', bundle, '${CARRY_IN_REF}*:${CARRY_IN_REF}*')
    git(root, 'checkout', '-q', '-f', '-B', branch, base)
    git(root, 'clean', '-q', '-f', '-d')
    if (snapshot !== base) {
      git(root, 'read-tree', '-m', '-u', 'HEAD', snapshot)
      git(root, 'reset', '-q')
    }
    try { git(root, 'config', 'user.email') } catch {
      git(root, 'config', 'user.name', '${IDENTITY.name}')
      git(root, 'config', 'user.email', '${IDENTITY.email}')
    }
  } catch (error) {
    console.error(String((error && error.stderr) || (error && error.message) || error))
    process.exitCode = 4
  } finally {
    fs.rmSync(bundle, { force: true })
  }
})
`

/**
 * Print the machine's checkout as a bundle in base64: a commit of what it
 * left uncommitted on top of its HEAD, with only the history past the base
 * (which this computer has), without moving its HEAD.
 */
const PACK_CHECKOUT_JS = `
const fs = require('fs'), fsp = require('fs/promises'), os = require('os'), path = require('path')
${MACHINE_GIT_JS}
const [root, base] = process.argv.slice(1)
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'copse-carry-'))
;(async () => {
  try {
    const head = git(root, 'rev-parse', '--verify', 'HEAD^{commit}')
    const index = { ...process.env, GIT_INDEX_FILE: path.join(dir, 'index') }
    const run = (...args) => require('child_process').execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', env: index }).trim()
    run('read-tree', head)
    run('add', '-A')
    const tree = run('write-tree')
    const uncommitted = git(root, '-c', 'user.name=${IDENTITY.name}', '-c', 'user.email=${IDENTITY.email}', 'commit-tree', tree, '-p', head, '-m', 'copse: uncommitted on the machine')
    git(root, 'update-ref', 'refs/copse/carry-out/uncommitted', uncommitted)
    const bundle = path.join(dir, 'out.bundle')
    git(root, 'bundle', 'create', '-q', bundle, 'refs/copse/carry-out/uncommitted', '^' + base)
    const text = (await fsp.readFile(bundle)).toString('base64')
    process.stdout.write(text + '\\nend ' + text.length + '\\n')
  } catch (error) {
    console.error(String((error && error.stderr) || (error && error.message) || error))
    process.exitCode = 4
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})()
`

function checkedArgs(carried: Pick<CarriedCheckout, 'branch' | 'base' | 'snapshot'>): void {
  if (!BRANCH.test(carried.branch) || !SHA.test(carried.base) || !SHA.test(carried.snapshot))
    throw new Error('The carried checkout is malformed.')
}

export function unpackCheckoutArgv(
  execPath: string,
  root: string,
  carried: Pick<CarriedCheckout, 'branch' | 'base' | 'snapshot'>,
): string[] {
  checkedArgs(carried)
  return [execPath, '-e', UNPACK_CHECKOUT_JS, root, carried.branch, carried.base, carried.snapshot]
}

export function packCheckoutArgv(execPath: string, root: string, base: string): string[] {
  if (!SHA.test(base)) throw new Error('The carried checkout is malformed.')
  return [execPath, '-e', PACK_CHECKOUT_JS, root, base]
}

/** The bundle {@link packCheckoutArgv} printed; throws for one cut short. */
export function readPackedCheckout(stdout: string): Buffer {
  const out = stdout.trim()
  const cut = out.lastIndexOf('\nend ')
  const text = cut < 0 ? '' : out.slice(0, cut)
  if (cut < 0 || out.slice(cut + 5) !== String(text.length))
    throw new Error('The machine’s checkout did not come back whole.')
  return Buffer.from(text, 'base64')
}
