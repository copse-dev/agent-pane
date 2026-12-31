import { execFileSync } from 'node:child_process'
import { accessSync, lstatSync, readdirSync, readlinkSync, realpathSync, statSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { SandboxRuntimeConfig } from '@anthropic-ai/sandbox-runtime'
import { hasParentTraversalSegment } from '@copse/shell-guard/read-outside-project.ts'
import { isPathWithin, relativeWithin } from '@copse/std/path-containment.ts'
import { expandScratchPath } from '@shared/acp-scratch-paths.ts'
import type { AcpAgentSandboxConfig } from '@shared/types/acp.ts'
import { getSetting } from '../services/storage/settings.ts'
import { copseManagedPreparationCacheDirs } from '../services/storage/copse-paths.ts'
import { sanctionedAgentScratchEntries } from './agent-scratch-roots.ts'
import { applySeccompBinaryPath, linuxSandboxBinaryPaths } from './sandbox-binaries.ts'
import { canonicalizePathCached } from './canonical-path-cache.ts'
import { createToolchainReadGuard, toolchainReadExceptions } from './toolchain-read-guard.ts'
import { ensureWorkspaceTmpDir } from './workspace-tmp.ts'
export { ensureWorkspaceTmpDir, workspaceTmpDir } from './workspace-tmp.ts'
import { DANGEROUS_CONFIG_DIR_NAMES, DANGEROUS_CONFIG_FILENAMES } from './mandatory-write-deny.ts'
import {
  getChatStoreRootSync,
  getInternalWorkspaceRootRegistration,
  type InternalWorkspaceRootRegistration,
} from '../services/workspace.ts'
import { activeThreadReadRoots } from '../services/security/thread-read-roots.ts'
import {
  currentReadGrantProjectRoot,
  projectReadFolders,
} from '../services/security/project-read-grants.ts'
import {
  approvedFolderReadPlan,
  currentStandingReadRoots,
  sandboxReadAccessPolicy,
} from './sandbox-read-access.ts'
import { threadChatReadRoots } from '../services/security/thread-access.ts'
import {
  WEB_ALLOWED_ORIGINS_SETTING,
  sandboxAllowedDomainsFromOrigins,
  webAllowedOriginsWithDefaults,
} from '../services/security/web-origin-policy.ts'

/**
 * Resolve the workspace root to its canonical, symlink-free path.
 *
 * macOS seatbelt enforces filesystem rules against the kernel's canonical path,
 * but `resolve()` leaves symlinks intact. Temp workspaces live under
 * `/var/folders/...`, where `/var` is a symlink to `/private/var`; without
 * canonicalization the allow/deny rules say `/var/folders/...` while the kernel
 * sees `/private/var/folders/...`, so writes to `.git` during `git commit` are
 * denied as EPERM. `realpathSync` collapses the symlink so the rules match.
 *
 * Falls back to `resolve()` when the path can't be canonicalized (e.g. it does
 * not exist yet), preserving prior behaviour.
 */
function canonicalizeWorkspaceRoot(workspaceRoot: string): string {
  return canonicalizePathCached(workspaceRoot)
}

/** The mandatory write denies, resolved against the workspace root. */
export function workspaceMandatoryWriteDenyPaths(workspaceRoot: string): string[] {
  const root = canonicalizeWorkspaceRoot(workspaceRoot)
  const denyPaths: string[] = []
  for (const fileName of DANGEROUS_CONFIG_FILENAMES) {
    denyPaths.push(join(root, fileName))
    denyPaths.push(`**/${fileName}`)
  }
  for (const dirName of DANGEROUS_CONFIG_DIR_NAMES) {
    denyPaths.push(join(root, dirName))
    denyPaths.push(`**/${dirName}/**`)
  }
  denyPaths.push(join(root, '.git/hooks'))
  denyPaths.push('**/.git/hooks/**')
  return [...new Set(denyPaths)]
}

/**
 * User-level git config files git reads on every invocation. They live under
 * the home directory, which the workspace overlay otherwise denies. macOS
 * seatbelt denials surface as EPERM ("Operation not permitted"), which git
 * treats as fatal (exit 128) — so these must stay readable or every git command
 * fails. A more-specific allowRead overrides the broad home denyRead.
 *
 * The whole XDG directory, not just `config`, `ignore` and `attributes`: an
 * `include.path` or `core.hooksPath` often points into it, and git also treats
 * EPERM on an included file as fatal. Its credential store is denied again by
 * `gitCredentialDenyReadPaths`.
 */
function gitConfigReadPaths(): string[] {
  const home = homedir()
  return [
    join(home, '.gitconfig'),
    join(home, '.config/git'),
    join(home, '.config/git/**'),
    join(home, '.gitignore'),
    join(home, '.gitignore_global'),
    ...gitConfigIncludeReadPaths,
  ]
}

/** The files the user's global git config includes, as last resolved. */
let gitConfigIncludeReadPaths: readonly string[] = []

/**
 * Re-resolve the files the user's global git config includes, for
 * {@link gitConfigReadPaths}. Overlays are built synchronously, so they read
 * the last result: Copse refreshes it when the project sandbox starts and
 * before it spawns each sandboxed agent.
 */
export async function refreshGitConfigIncludeReadPaths(): Promise<void> {
  gitConfigIncludeReadPaths = await resolveGitConfigIncludes(homedir())
}

/**
 * Files the global git config pulls in with `[include]` or `[includeIf "…"]`,
 * followed the way git follows them. Git reads each on every invocation, so on
 * macOS an unreadable include is as fatal as an unreadable `~/.gitconfig`.
 * Only regular files the user's own config names are returned, never a
 * directory.
 */
export async function resolveGitConfigIncludes(home: string): Promise<string[]> {
  const globalConfigs = [join(home, '.gitconfig'), join(home, '.config/git/config')]
  const targets = await Promise.all(
    globalConfigs.map((file) => gitConfigIncludeTargets(file, home)),
  )
  return [...new Set(targets.flat())]
}

/** Git's own limit on nested config includes. */
const GIT_MAX_INCLUDE_DEPTH = 10

async function gitConfigIncludeTargets(file: string, home: string, depth = 0): Promise<string[]> {
  if (depth >= GIT_MAX_INCLUDE_DEPTH) return []
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch {
    return []
  }
  const targets: string[] = []
  let inInclude = false
  for (const raw of text.split(/\r?\n/)) {
    let line = raw.trim()
    const header = /^\[\s*([A-Za-z0-9.-]+)(?:\s+"(?:[^"\\]|\\.)*")?\s*\]/.exec(line)
    if (header) {
      inInclude = /^include(?:if)?$/i.test(header[1] ?? '')
      line = line.slice(header[0].length).trim()
    }
    if (!inInclude) continue
    const entry = /^path\s*=\s*(.*)$/i.exec(line)
    const value = entry ? gitConfigValue(entry[1] ?? '') : ''
    if (!value) continue
    const target = value.startsWith('~/')
      ? join(home, value.slice(2))
      : isAbsolute(value)
        ? value
        : join(dirname(file), value)
    if (!(await isRegularFile(target))) continue
    targets.push(target, ...(await gitConfigIncludeTargets(target, home, depth + 1)))
  }
  return targets
}

/** A git config value without its quotes or a trailing comment. */
function gitConfigValue(raw: string): string {
  const value = raw.trim()
  if (value.startsWith('"')) {
    const end = value.indexOf('"', 1)
    return end > 0 ? value.slice(1, end) : ''
  }
  return (value.split(/[#;]/, 1)[0] ?? '').trim()
}

async function isRegularFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}

/**
 * Git's XDG credential store, which holds plaintext tokens, inside the
 * `.config/git` read grant above. ASRT re-emits a literal read deny nested in a
 * literal allow after the allows on macOS, so it beats the grant, and masks the
 * file with `/dev/null` on Linux. When the file does not exist Linux has
 * nothing to mask, and the directory is bound read-only, so a contained command
 * cannot create it either.
 */
function gitCredentialDenyReadPaths(): string[] {
  return [join(homedir(), '.config/git/credentials')]
}

/**
 * Deny the existing siblings around a nested execution root without masking
 * the whole checkout tree.
 *
 * ASRT's Linux backend implements a directory read deny with a tmpfs mount.
 * Denying `${checkoutRoot}/**` therefore hides the checkout and re-binds the
 * nested execution root on top. A later mandatory deny for a missing file such
 * as `.gitconfig` then cannot create its bind-mount target and bubblewrap
 * refuses to start. Enumerating siblings preserves the same read boundary while
 * leaving the ancestor chain mounted normally. The overlay is rebuilt for every
 * command, and only the execution root is writable, so a sandboxed command
 * cannot create a new sibling between enumeration and execution.
 */
function nestedCheckoutSiblingDenyPaths(checkoutRoot: string, executionRoot: string): string[] {
  const relativeRoot = relativeWithin(checkoutRoot, executionRoot)
  if (!relativeRoot) return []
  const segments = relativeRoot.split(sep).filter(Boolean)

  const denyPaths: string[] = []
  let cursor = checkoutRoot
  for (const segment of segments) {
    try {
      for (const entry of readdirSync(cursor, { withFileTypes: true })) {
        if (entry.name === segment || (cursor === checkoutRoot && entry.name === '.git')) continue
        const sibling = join(cursor, entry.name)
        denyPaths.push(sibling, `${sibling}/**`)
      }
    } catch {
      // Fail closed if the checkout changes or becomes unreadable while the
      // overlay is being built. This is the former broad-deny behaviour.
      return [`${checkoutRoot}/**`]
    }
    cursor = join(cursor, segment)
  }
  return [...new Set(denyPaths)]
}

/**
 * Whether a bare directory entry (no `/**`) in `allowRead` is safe to emit.
 *
 * macOS seatbelt is rule-based: a literal directory allow grants a listing of
 * that directory and nothing below it, and cannot disturb any other rule. ASRT's
 * Linux backend instead realizes an allowRead entry under a read-denied region
 * as a `--ro-bind` of that path, mounted AFTER the write binds — so a read entry
 * that is an ancestor of a writable path shadows the write bind and turns it
 * read-only (see the linked-worktree test: "Rebinding either ancestor here would
 * make the validated gitDir read-only again"). Listing-only entries are
 * therefore emitted everywhere except Linux, where the loss is only that `ls`
 * of that one directory fails while everything beneath it stays readable.
 */
function listingOnlyDirEntriesSupported(): boolean {
  return process.platform !== 'linux'
}

/**
 * Upper bound on the entries {@link readOnlyTreeExcluding} may add. A carve-out
 * chain through a directory holding hundreds of unregistered entries (a stale
 * `.claude/worktrees/`) would otherwise grow ASRT's inline seatbelt profile past
 * ARG_MAX, the same failure `uncoveredSiblingDenyPaths` guards against. Past
 * the cap the remaining chain directories are simply not opened: fail closed,
 * never a broader rule.
 */
const MAX_TREE_READ_ENTRIES = 400

/**
 * `allowRead` entries that expose `root` read-only EXCEPT the `carveOuts`
 * beneath it, without ever naming an ancestor of a carve-out with a `/**` rule.
 *
 * Every top-level child that is not on a carve-out's path gets `child` plus
 * `child/**`. A directory on the path to a carve-out is opened and its own
 * children handled the same way, so the carve-out itself (a sibling worktree,
 * the thread's own worktree, the shared `.git`) is never covered by any rule
 * and keeps whatever policy the rest of the overlay gives it. Directories on
 * such a path get a listing-only entry where the platform allows one
 * ({@link listingOnlyDirEntriesSupported}).
 *
 * A broad `${root}/**` would be simpler but wrong on both platforms: on macOS
 * a nested sibling's deny would rely on ASRT's late re-emission for every
 * shape, and on Linux the resulting `--ro-bind` of `root` would shadow the
 * write binds for `root/.git/objects` and a worktree nested under `root`.
 *
 * The tree is enumerated fresh for every spawn (like
 * {@link nestedCheckoutSiblingDenyPaths}); an unreadable directory yields no
 * entries at all rather than a guess.
 */
export function readOnlyTreeExcluding(root: string, carveOuts: readonly string[]): string[] {
  const carved = new Set<string>()
  const chainDirs = new Set<string>()
  for (const carveOut of carveOuts) {
    const rel = relativeWithin(root, carveOut)
    if (!rel) continue
    carved.add(rel)
    const segments = rel.split(sep)
    for (let i = 1; i < segments.length; i++) chainDirs.add(segments.slice(0, i).join(sep))
  }
  const listable = listingOnlyDirEntriesSupported()
  const paths: string[] = listable ? [root] : []
  const visit = (dirRel: string): boolean => {
    let entries
    try {
      entries = readdirSync(dirRel ? join(root, dirRel) : root, { withFileTypes: true })
    } catch {
      return false
    }
    for (const entry of entries) {
      if (paths.length >= MAX_TREE_READ_ENTRIES) return true
      const rel = dirRel ? join(dirRel, entry.name) : entry.name
      if (carved.has(rel)) continue
      const abs = join(root, rel)
      if (chainDirs.has(rel)) {
        if (listable) paths.push(abs)
        if (paths.length >= MAX_TREE_READ_ENTRIES) continue
        if (!visit(rel)) return false
        continue
      }
      const entryCount = entry.isDirectory() ? 2 : 1
      if (paths.length + entryCount > MAX_TREE_READ_ENTRIES) return true
      paths.push(abs)
      if (entry.isDirectory()) paths.push(`${abs}/**`)
    }
    return true
  }
  if (!visit('')) return []
  return [...new Set(paths)]
}

/**
 * Read-only view of the shared primary checkout for a linked-worktree thread.
 *
 * SECURITY TRADE-OFF. The primary working tree is the user's own checkout and
 * routinely holds uncommitted work. A thread running in a linked worktree
 * previously could not read it at all (`denyRead`), which is the strictest
 * reading but broke the tooling a worktree-based thread exists for: from the
 * worktree, `git worktree list --porcelain` reported only the primary with a
 * zero HEAD and no linked entries, and `git -C <primary> …` died with "Unable
 * to read current working directory" (reconcile-worktrees post-mortem,
 * 2026-09-09). Reading the primary is what such a thread needs — comparing
 * against `main`, listing worktrees, reading a config file the worktree does
 * not carry — and a read of the user's own project by the user's own agent is
 * the same exposure the thread already has to every committed file through
 * the shared object store. Writes are a different matter: a worktree thread
 * that could edit the primary would be editing the user's uncommitted work
 * behind their back, so the primary is NOT added to `allowWrite` (the write
 * policy is allow-list based on every platform, so nothing more is needed to
 * deny it) and its `.git` keeps the existing config/hooks write denies.
 *
 * Carved out of the read view, so they keep their own policy:
 * - the shared `.git` (`commonGitDir`): the narrow admin paths git needs are
 *   allowed individually by the caller — a wholesale read of the common
 *   directory would, on Linux, ro-bind over the per-worktree write binds;
 * - the thread's own checkout when it is nested inside the primary
 *   (`<primary>/.claude/worktrees/<thread>`): already writable via its own
 *   rules, and a read-only bind over its ancestor would shadow that;
 * - every registered sibling worktree nested inside the primary: another
 *   thread's in-progress work stays unreadable, exactly as it is outside the
 *   primary via `uncoveredSiblingDenyPaths`.
 */
export function primaryCheckoutReadPaths(
  internalRoot: InternalWorkspaceRootRegistration,
): string[] {
  const primary = internalRoot.primaryCheckoutRoot
  if (!primary || primary === internalRoot.root || primary === internalRoot.checkoutRoot) return []
  return readOnlyTreeExcluding(primary, [
    internalRoot.commonGitDir,
    internalRoot.checkoutRoot,
    ...internalRoot.siblingRoots,
  ])
}

/**
 * `allowRead` entries for the roots the active thread has been granted — the
 * directories of skills it invoked (`thread-read-roots.ts`). Reads only; the
 * shell-scope classifier waives the same roots for read-only commands, so a
 * command that names one auto-runs inside the seatbelt and must then succeed.
 *
 * Both the discovered spelling and the realpath are emitted: the kernel
 * enforces against the canonical path, and a symlinked `~/.codex/skills/x`
 * would otherwise be allowed by the classifier and denied by the seatbelt.
 * No ancestor traversal entries are added — ASRT already allows directory
 * metadata reads once any deny exists, which is all component-by-component
 * path resolution needs, and an ancestor entry is exactly the Linux
 * write-shadowing hazard {@link listingOnlyDirEntriesSupported} describes.
 */
export function threadReadRootAllowEntries(): string[] {
  const entries = new Set<string>()
  for (const root of activeThreadReadRoots()) {
    for (const spelling of new Set([root.path, root.canonical])) {
      entries.add(spelling)
      if (root.isDirectory) entries.add(`${spelling}/**`)
    }
  }
  return [...entries]
}

/**
 * Deny linked checkouts that are not already covered by the broad home-read deny.
 *
 * A busy repository can have hundreds of linked worktrees. Repeating every
 * home-contained sibling in both denyRead and denyWrite makes ASRT's inline
 * macOS Seatbelt profile grow past ARG_MAX even though `denyRead: [homedir()]`
 * already blocks those paths and the write policy is allow-list based. Keep
 * explicit rules only for external siblings, which need their own read deny.
 */
export function uncoveredSiblingDenyPaths(
  siblingRoots: readonly string[],
  broadReadDenyRoot: string = homedir(),
): string[] {
  const denyRoot = canonicalizeWorkspaceRoot(broadReadDenyRoot)
  return siblingRoots.flatMap((siblingRoot) => {
    const sibling = canonicalizeWorkspaceRoot(siblingRoot)
    return isPathWithin(denyRoot, sibling) ? [] : [sibling, `${sibling}/**`]
  })
}

/**
 * macOS per-user temp directory (`confstr(_CS_DARWIN_USER_TEMP_DIR)`).
 *
 * Several Apple host tools (`sips`, parts of ImageIO, `qlmanage`) stage through
 * this path even when `$TMPDIR` points at {@link workspaceTmpDir}. Without a
 * matching seatbelt write grant those converters fail with Error 13 under the
 * project sandbox. Returns null off Darwin or when the path cannot be resolved.
 *
 * Resolved via `/usr/bin/getconf` rather than `os.tmpdir()`, because spawn
 * redirects `$TMPDIR` into the workspace scratch dir and confstr still names
 * the real Darwin user temp. Result is memoized: overlay construction is hot.
 */
let cachedDarwinUserTempDir: string | null | undefined

export function darwinUserTempDir(): string | null {
  if (process.platform !== 'darwin') return null
  if (cachedDarwinUserTempDir !== undefined) return cachedDarwinUserTempDir
  cachedDarwinUserTempDir = resolveDarwinUserTempDir()
  return cachedDarwinUserTempDir
}

function resolveDarwinUserTempDir(): string | null {
  try {
    const raw = execFileSync('/usr/bin/getconf', ['DARWIN_USER_TEMP_DIR'], {
      encoding: 'utf8',
      timeout: 2_000,
      // Empty env so a redirected TMPDIR cannot change getconf's answer.
      env: {},
    }).trim()
    // getconf often returns a trailing slash; strip it so seatbelt entries and
    // dirname comparisons match Node path joins (`…/T` not `…/T/`).
    const normalized = raw.replace(/\/+$/, '')
    if (!normalized || !isAbsolute(normalized)) return null
    return canonicalizePathCached(normalized)
  } catch {
    return null
  }
}

/**
 * Seatbelt allowWrite entries for direct children of macOS's per-user temp dir,
 * or [] off Darwin.
 *
 * Apple converters stage files directly beneath this directory. `*` excludes
 * `/` in the macOS seatbelt glob syntax, so workspaces nested beneath the temp
 * root do not inherit this grant. Reads are already allowed outside the home
 * deny and need no matching exception.
 */
export function darwinUserTempWriteEntries(): string[] {
  const dir = darwinUserTempDir()
  if (!dir) return []
  return [`${dir}/*`]
}

function sandboxAllowedDomainsFromSettings(): string[] {
  return sandboxAllowedDomainsFromOrigins(
    webAllowedOriginsWithDefaults(getSetting<string[] | null>(WEB_ALLOWED_ORIGINS_SETTING, null)),
  )
}

export function sandboxNetworkConfig(
  allowedOrigins: readonly string[] | null | undefined = null,
): NonNullable<SandboxRuntimeConfig['network']> {
  const allowedDomains =
    allowedOrigins === null
      ? sandboxAllowedDomainsFromSettings()
      : sandboxAllowedDomainsFromOrigins(webAllowedOriginsWithDefaults(allowedOrigins))
  return {
    allowedDomains,
    deniedDomains: [],
    allowLocalBinding: allowedDomains.some((domain) =>
      ['localhost', '127.0.0.1', '::1'].includes(domain),
    ),
  }
}

/**
 * Network policy for the AUTO-RUN, sandbox-contained spawn path.
 *
 * Commands that auto-run without user approval reach the seatbelt only via
 * {@link workspaceSandboxOverlay} (commands the user explicitly approves for
 * network/outside-workspace access run fully UNSANDBOXED, never through this
 * overlay). The classifier/system prompt presents these contained commands as
 * "Network: denied", so the contained policy must actually deny network: no
 * allowed domains and no local socket binding. This closes the exfiltration
 * gap (M6) where an auto-run command could still reach a DuckDuckGo subdomain
 * or a local listener with no prompt.
 */
export function containedSandboxNetworkConfig(): NonNullable<SandboxRuntimeConfig['network']> {
  return {
    allowedDomains: [],
    deniedDomains: [],
    allowLocalBinding: false,
  }
}

/**
 * Base ASRT config; workspace-specific paths are passed per spawn via
 * `customConfig`. On Linux it names bubblewrap and socat by absolute path
 * ({@link linuxSandboxBinaryPaths}).
 */
export function baseSandboxConfig(): SandboxRuntimeConfig {
  return {
    network: containedSandboxNetworkConfig(),
    filesystem: {
      denyRead: [],
      allowWrite: [],
      denyWrite: [],
      allowGitConfig: true,
    },
    ...linuxSandboxBinaryPaths(),
  }
}

/** Where `path` sits relative to `home`: covering it (home or an ancestor), inside it, or apart. */
function placeAgainstHome(path: string, home: string): 'covers' | 'inside' | 'apart' {
  if (isPathWithin(path, home)) return 'covers'
  return isPathWithin(home, path) ? 'inside' : 'apart'
}

/**
 * `path`, as spelled and canonicalized, placed against each spelling of home.
 * A `PATH` entry can reach home through an alias (`/tmp/alias -> $HOME`) that
 * the spelling alone hides, so every home check looks at both.
 */
function homePlacements(
  path: string,
  homes: readonly string[],
): { path: string; home: string; place: 'covers' | 'inside' | 'apart' }[] {
  return [...new Set([path, canonicalizePathCached(path)])].flatMap((spelling) =>
    homes.map((home) => ({ path: spelling, home, place: placeAgainstHome(spelling, home) })),
  )
}

/** Whether `path` is home or one of its ancestors under any spelling of either. */
function coversHome(path: string, homes: readonly string[]): boolean {
  return homePlacements(path, homes).some(({ place }) => place === 'covers')
}

/**
 * How much of `versionRoot`, the parent of a node's `binDir`, is safe to
 * re-allow. `tree`: the whole root, a Node install such as the nvm/fnm
 * `.../versions/node/vX.Y.Z` shape, a Homebrew Cellar keg or a distro `/usr`.
 * `npm`: only its `lib/node_modules`, because the root is a shallow home
 * directory such as `~/.local` (an npm prefix), `~/.n` or an unpacked tarball,
 * whose other contents (`.local/share`, …) are not a toolchain. `null`:
 * nothing. A `~/bin/node` must not turn `~` (with `.ssh`, `.aws`, `.npmrc`, …)
 * into a read grant, so a root that covers home is never allowed; any grant
 * needs the root to hold npm's `lib/node_modules`, and `tree` needs it at least
 * two levels below home when inside it, judged on every spelling of the root
 * and of home (`homePlacements`).
 */
function nodeVersionRootGrant(
  versionRoot: string,
  binDir: string,
  homes: readonly string[],
): 'tree' | 'npm' | null {
  if (basename(binDir) !== 'bin' || versionRoot === binDir) return null
  let shallow = false
  for (const { path, home, place } of homePlacements(versionRoot, homes)) {
    if (place === 'covers') return null
    if (place === 'inside' && relative(home, path).split(sep).length < 2) shallow = true
  }
  try {
    if (!statSync(join(versionRoot, 'lib', 'node_modules')).isDirectory()) return null
  } catch {
    return null
  }
  return shallow ? 'npm' : 'tree'
}

/**
 * The read grants a shim-based version manager needs when `binDir`, the
 * directory holding a `node` on `PATH`, is its shim directory. The shim
 * re-executes the managed install, so the shim directory alone is not enough,
 * but the manager's whole directory is not needed either. Only the trees that
 * hold installs, plugins and the manager's own code are granted, plus asdf's
 * home-level version files. A manager root that is home or covers it grants
 * nothing.
 *
 * - Volta (`$VOLTA_HOME`, default `~/.volta`): shims in `bin`, installs and
 *   the default platform in `tools`.
 * - asdf (`$ASDF_DATA_DIR`, default `~/.asdf`): shims in `shims`, installs in
 *   `installs`, plugin scripts in `plugins`, and the pre-0.16 shell
 *   implementation in `bin` and `lib`.
 */
function shimManagerAllowRead(
  binDir: string,
  env: NodeJS.ProcessEnv,
  home: string,
  homes: readonly string[],
): string[] {
  const root = (name: string, fallback: string): string | null => {
    const value = env[name]
    const dir = value === undefined || value === '' ? fallback : value
    if (!isAbsolute(dir) || coversHome(dir, homes)) return null
    return dir
  }
  const existing = (paths: readonly string[], tree: boolean): string[] =>
    paths.flatMap((path) => {
      try {
        accessSync(path)
      } catch {
        return []
      }
      return tree ? [path, `${path}/**`] : [path]
    })

  const volta = root('VOLTA_HOME', join(home, '.volta'))
  if (volta && binDir === join(volta, 'bin')) return existing([join(volta, 'tools')], true)

  const asdf = root('ASDF_DATA_DIR', join(home, '.asdf'))
  if (asdf && binDir === join(asdf, 'shims')) {
    return [
      ...existing(
        ['installs', 'plugins', 'bin', 'lib'].map((dir) => join(asdf, dir)),
        true,
      ),
      ...existing([join(home, '.tool-versions'), join(home, '.asdfrc')], false),
    ]
  }
  return []
}

/**
 * Resolve Node/npm toolchain paths so sandboxed shells can run `npm test`, etc.
 *
 * Each `node` on `PATH` is allowed as found, with its bin directory unless
 * that is home or an ancestor. Its install root is added as far as
 * `nodeVersionRootGrant` allows, and a Volta or asdf shim directory adds that
 * manager's install trees (`shimManagerAllowRead`); otherwise the binary and
 * its bin directory are all a contained command can read.
 *
 * A symlinked `node` (`~/bin/node` into nvm, Homebrew's `bin/node` into its
 * Cellar) also grants its target's install, but only when the target is
 * itself a `node` in a whole-tree version root. A `PATH` directory a contained
 * command can write (a checkout's `node_modules/.bin`) could otherwise hold
 * `node -> ~/.ssh/id_ed25519` and turn the next overlay into a grant on
 * `~/.ssh`.
 */
export function resolveNodeToolchainAllowRead(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string[] {
  const pathVar = env['PATH'] ?? ''
  const dirs = pathVar.split(':').filter(Boolean)
  const allow = new Set<string>()
  const homes = [...new Set([home, canonicalizePathCached(home)])]
  const addTree = (path: string): void => {
    allow.add(path)
    allow.add(`${path}/**`)
  }

  for (const dir of dirs) {
    let nodePath: string
    try {
      nodePath = resolve(dir, 'node')
      accessSync(nodePath)
    } catch {
      continue
    }

    allow.add(nodePath)
    const binDir = dirname(nodePath)
    if (!coversHome(binDir, homes)) {
      addTree(binDir)
      for (const path of shimManagerAllowRead(binDir, env, home, homes)) allow.add(path)

      // nvm/fnm layout: .../versions/node/vX.Y.Z/bin/node — npm lives under ../lib.
      const versionRoot = dirname(binDir)
      const grant = nodeVersionRootGrant(versionRoot, binDir, homes)
      if (grant === 'tree') addTree(versionRoot)
      if (grant === 'npm') addTree(join(versionRoot, 'lib', 'node_modules'))
    }

    let realNodePath: string
    try {
      realNodePath = realpathSync(nodePath)
    } catch {
      continue
    }
    const realBinDir = dirname(realNodePath)
    const realRoot = dirname(realBinDir)
    if (
      realNodePath !== nodePath &&
      basename(realNodePath) === 'node' &&
      nodeVersionRootGrant(realRoot, realBinDir, homes) === 'tree'
    ) {
      allow.add(realNodePath)
      addTree(realBinDir)
      addTree(realRoot)
    }
  }

  return [...allow]
}

/**
 * Resolve the Rust toolchain rustup installs so sandboxed shells can run `cargo`,
 * `rustc`, and `rustfmt` the way they run `node`: the proxies in `$CARGO_HOME/bin`,
 * the toolchains they dispatch to, and the rustup settings that pick one.
 *
 * Read-only, and deliberately not the rest of `$CARGO_HOME`: `credentials.toml`
 * holds registry tokens, `config.toml` can, and the registry and git caches are
 * downloaded sources rather than a toolchain. A build that needs those still
 * fails contained and asks to run outside. Paths that do not exist, or an
 * override that is not absolute, add nothing.
 */
export function resolveRustToolchainAllowRead(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string[] {
  const override = (name: string, fallback: string): string | null => {
    const value = env[name]
    if (value === undefined || value === '') return fallback
    return isAbsolute(value) ? value : null
  }
  const cargoHome = override('CARGO_HOME', join(home, '.cargo'))
  const rustupHome = override('RUSTUP_HOME', join(home, '.rustup'))
  const allow: string[] = []
  const add = (path: string, tree: boolean): void => {
    try {
      accessSync(path)
    } catch {
      return
    }
    allow.push(path)
    if (tree) allow.push(`${path}/**`)
  }
  if (cargoHome) add(join(cargoHome, 'bin'), true)
  if (rustupHome) {
    add(join(rustupHome, 'toolchains'), true)
    add(join(rustupHome, 'settings.toml'), false)
  }
  return allow
}

/**
 * Interpreter installs under home that a project's `.venv/bin/python` symlinks
 * into, or that put `bun` on PATH. Worktree preparation reads the same roots.
 */
export const HOME_INTERPRETER_TOOLCHAIN_DIRS = [
  '.bun/bin',
  '.pyenv/versions',
  '.local/share/uv/python',
] as const

/**
 * Corepack's package-manager cache, resolved the way Corepack does: `$COREPACK_HOME`,
 * else `${XDG_CACHE_HOME:-~/.cache}/node/corepack`. macOS also gets
 * `~/Library/Caches/node/corepack`, where some installs keep it.
 */
function corepackCacheCandidates(env: NodeJS.ProcessEnv, home: string): string[] {
  const absolute = (value: string | undefined): string | null =>
    value !== undefined && isAbsolute(value) ? value : null
  const explicit = env['COREPACK_HOME']
  if (explicit !== undefined && explicit !== '') {
    const path = absolute(explicit)
    return path ? [path] : []
  }
  const cacheHome = absolute(env['XDG_CACHE_HOME']) ?? join(home, '.cache')
  return [
    join(cacheHome, 'node', 'corepack'),
    ...(process.platform === 'darwin' ? [join(home, 'Library', 'Caches', 'node', 'corepack')] : []),
  ]
}

/**
 * fnm's Node installs and version aliases, resolved the way fnm does: `$FNM_DIR`, else
 * `${XDG_DATA_HOME:-~/.local/share}/fnm`, plus macOS's `~/Library/Application Support/fnm`.
 * `fnm exec --using=<version> <cmd>` lists `node-versions` and reads `aliases` before it
 * runs anything, so without them it cannot start contained. Only those two subtrees: the
 * data root is never granted, and `fnm env`'s multishell links under `~/.local/state` stay
 * unwritable (a writable PATH directory would outlive the sandbox).
 */
function fnmDataCandidates(env: NodeJS.ProcessEnv, home: string): string[] {
  const explicit = env['FNM_DIR']
  const roots =
    explicit !== undefined && explicit !== ''
      ? isAbsolute(explicit)
        ? [explicit]
        : []
      : [
          join(
            env['XDG_DATA_HOME'] !== undefined && isAbsolute(env['XDG_DATA_HOME'])
              ? env['XDG_DATA_HOME']
              : join(home, '.local', 'share'),
            'fnm',
          ),
          ...(process.platform === 'darwin'
            ? [join(home, 'Library', 'Application Support', 'fnm')]
            : []),
        ]
  return roots.flatMap((root) => [join(root, 'node-versions'), join(root, 'aliases')])
}

/**
 * Resolve the user's installed package-manager and interpreter caches so contained
 * commands can start them: Corepack's cache (pinned pnpm/yarn), fnm's Node installs, `~/.bun/bin`, and
 * the pyenv and uv Python installs a `.venv` links into.
 *
 * Read-only: a writable shim directory on PATH would let a contained command
 * plant code that later runs unsandboxed. Only existing directories are added,
 * and a root is dropped when it, or its canonical target, is home, an ancestor of
 * home, or contains or sits inside a credential path such as `~/.npmrc`,
 * `~/.config/uv`, or `~/.pypirc`.
 */
export function resolveInterpreterToolchainAllowRead(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string[] {
  const readTarget = createToolchainReadGuard(env, home)
  const allow: string[] = []
  for (const path of [
    ...corepackCacheCandidates(env, home),
    ...fnmDataCandidates(env, home),
    ...HOME_INTERPRETER_TOOLCHAIN_DIRS.map((dir) => join(home, dir)),
  ]) {
    const canonical = readTarget(path, true)
    if (canonical === null || allow.includes(canonical)) continue
    allow.push(canonical, `${canonical}/**`)
  }
  return allow
}

/** ASRT native helpers that must remain executable inside a denied home tree. */
export function sandboxRuntimeHelperAllowReadPaths(
  seccompPath: string | null = applySeccompBinaryPath(),
): string[] {
  if (!seccompPath) return []
  const helper = resolve(seccompPath)
  const helperDir = dirname(helper)
  // Re-allow only this architecture directory. The rest of sandbox-runtime
  // and node_modules stay hidden by the broad home deny.
  return [helper, helperDir, `${helperDir}/**`]
}

/** Paths bundled workers and ASRT itself must read from inside a denied home tree. */
export function electronRuntimeAllowReadPaths(
  execPath: string = process.execPath,
  seccompPath: string | null = applySeccompBinaryPath(),
): string[] {
  const invokedExec = resolve(execPath)
  let canonicalExec = invokedExec
  try {
    canonicalExec = realpathSync.native(invokedExec)
  } catch {
    // Keep resolve() result when the binary is not stat-able yet.
  }

  // Linux bubblewrap hides broad denyRead roots with tmpfs mounts and then
  // re-binds allowRead paths. Preserve the path used to invoke Electron as
  // well as its realpath: pnpm installs expose Electron through a symlink, and
  // re-binding only the target leaves the symlink spelling absent inside the
  // mount namespace. macOS resolves filesystem policy against canonical paths,
  // but retaining both spellings is harmless and keeps the contract uniform.
  const paths: string[] = []
  for (const exec of new Set([invokedExec, canonicalExec])) {
    paths.push(exec, dirname(exec), `${dirname(exec)}/**`)
    if (process.platform === 'darwin' && exec.includes('.app/')) {
      const [appPrefix] = exec.split('.app/')
      const appRoot = `${appPrefix ?? exec}.app`
      try {
        const realAppRoot = realpathSync.native(resolve(appRoot))
        paths.push(appRoot, `${appRoot}/**`, realAppRoot, `${realAppRoot}/**`)
        const macOsDir = join(realAppRoot, 'Contents', 'MacOS')
        if (statSync(macOsDir).isDirectory()) {
          paths.push(macOsDir, `${macOsDir}/**`)
        }
      } catch {
        paths.push(resolve(appRoot), `${resolve(appRoot)}/**`)
      }
    }
  }
  // ASRT resolves apply-seccomp before constructing the bubblewrap command,
  // then invokes that absolute path *inside* the mount namespace. A broad
  // denyRead on $HOME hides pnpm's sandbox-runtime package unless this native
  // helper is rebound alongside the worker. Re-allow only its architecture
  // directory; the rest of node_modules remains hidden.
  paths.push(...sandboxRuntimeHelperAllowReadPaths(seccompPath))
  return [...new Set(paths)]
}

/** Workspace rules plus access for the fs worker script and Electron runtime. */
export function fsWorkerSandboxOverlay(
  workspaceRoot: string,
  workerJsPath: string,
): Partial<SandboxRuntimeConfig> {
  const workspace = workspaceSandboxOverlay(workspaceRoot)
  const workerDir = dirname(resolve(workerJsPath))
  const fs = workspace.filesystem
  if (!fs) {
    throw new Error('workspaceSandboxOverlay must define a filesystem config')
  }
  const allowRead = [
    ...new Set([
      ...(fs.allowRead ?? []),
      workerDir,
      `${workerDir}/**`,
      ...electronRuntimeAllowReadPaths(),
    ]),
  ]
  return {
    ...workspace,
    filesystem: {
      denyRead: fs.denyRead,
      allowWrite: fs.allowWrite,
      denyWrite: fs.denyWrite,
      allowGitConfig: fs.allowGitConfig,
      allowRead,
    },
  }
}

/**
 * Preserve workspace read confinement without creating Linux write-deny mount
 * points. Read-only commands cannot mutate the checkout, so an empty write
 * allow-list already provides the required boundary; retaining denyWrite would
 * make bubblewrap materialize protected dotfiles that commands such as
 * `git status` then report as untracked during their own execution.
 */
export function readOnlyWorkspaceSandboxOverlay(
  workspaceRoot: string,
): Partial<SandboxRuntimeConfig> {
  const workspace = workspaceSandboxOverlay(workspaceRoot)
  const fs = workspace.filesystem
  if (!fs) throw new Error('workspaceSandboxOverlay must define a filesystem config')
  return {
    ...workspace,
    filesystem: {
      ...fs,
      allowWrite: [],
      denyWrite: [],
    },
  }
}

/**
 * Strip every write grant at or under the checkout from an agent overlay.
 *
 * A deferred-worktree thread's execution root is the user's own project
 * checkout, which the thread must never modify. Everything else the ordinary
 * profile grants — reads, the workspace tmp dir (under `~/.copse`, outside the
 * checkout), agent scratch, the macOS user temp dir, and the no-network policy —
 * is kept, so read-only commands behave as they would in a worktree. A linked
 * checkout's per-worktree and common Git directories may live outside the
 * checkout, so their write grants are stripped too: changing a ref is still a
 * project write even when no working-tree file changes. Matching by prefix
 * rather than exact entry removes more rather than less if a grant was spelled
 * differently. `denyWrite` is emptied for the same reason as
 * {@link readOnlyWorkspaceSandboxOverlay}: with no checkout write to carve
 * exceptions from, Linux deny mounts would only litter the checkout. Ancestor
 * and glob grants must go too: a checkout beneath an agent scratch root would
 * otherwise inherit that root's broad write access.
 */
export function withoutCheckoutWrites(
  overlay: Partial<SandboxRuntimeConfig>,
  workspaceRoot: string,
): Partial<SandboxRuntimeConfig> {
  const root = canonicalizeWorkspaceRoot(workspaceRoot)
  const fs = overlay.filesystem
  if (!fs) throw new Error('An agent sandbox overlay must define a filesystem config')
  const registration = getInternalWorkspaceRootRegistration(root)
  const protectedRoots = [
    root,
    ...(registration ? [registration.gitDir, registration.commonGitDir] : []),
  ].map(canonicalizeProtectionPath)
  const overlapsProtectedRoot = (path: string): boolean => {
    const wildcardAt = path.search(/[?*[\]{}]/)
    const rawPrefix = (wildcardAt === -1 ? path : path.slice(0, wildcardAt)).replace(/\/+$/, '')
    if (!rawPrefix) return true
    const fixedPrefix =
      wildcardAt === -1 || path[wildcardAt - 1] === '/'
        ? canonicalizeProtectionPath(rawPrefix)
        : join(canonicalizeProtectionPath(dirname(rawPrefix)), basename(rawPrefix))
    return protectedRoots.some(
      (protectedRoot) =>
        protectedRoot === fixedPrefix ||
        fixedPrefix.startsWith(`${protectedRoot}/`) ||
        (wildcardAt === -1 && protectedRoot.startsWith(`${fixedPrefix}/`)) ||
        (wildcardAt !== -1 && protectedRoot.startsWith(fixedPrefix)),
    )
  }
  return {
    ...overlay,
    filesystem: {
      ...fs,
      allowWrite: fs.allowWrite.filter((path) => !overlapsProtectedRoot(path)),
      denyWrite: [],
    },
  }
}

/** Match missing protected paths through their deepest existing ancestor too. */
function canonicalizeProtectionPath(path: string): string {
  const resolved = resolve(path)
  let ancestor = resolved
  const missing: string[] = []
  for (;;) {
    try {
      return join(realpathSync.native(ancestor), ...missing)
    } catch {
      const parent = dirname(ancestor)
      if (parent === ancestor) return resolved
      missing.unshift(basename(ancestor))
      ancestor = parent
    }
  }
}

/**
 * Backups read the checkout and write only Git objects/refs and a scratch index.
 * Keeping the checkout read-only also avoids Linux's synthetic write-deny
 * mount points: `git add -A` must snapshot user files, not sandbox placeholders.
 */
export function gitBackupSandboxOverlay(workspaceRoot: string): Partial<SandboxRuntimeConfig> {
  const root = canonicalizeWorkspaceRoot(workspaceRoot)
  const overlay = readOnlyWorkspaceSandboxOverlay(root)
  const fs = overlay.filesystem
  if (!fs) throw new Error('readOnlyWorkspaceSandboxOverlay must define a filesystem config')
  const registration = getInternalWorkspaceRootRegistration(root)
  const commonGitDir = realpathSync.native(registration?.commonGitDir ?? join(root, '.git'))
  const commonInsideRoot = isPathWithin(root, commonGitDir)
  if (!registration && !commonInsideRoot) {
    throw new Error('Backup Git metadata escapes its allowed directory')
  }
  const gitWrites = ['objects', 'refs', 'logs'].map((entry) => join(commonGitDir, entry))
  // Only a validated linked-worktree registration may authorize metadata
  // outside the execution root. Never follow a project-created symlink there.
  for (const path of gitWrites) {
    const entry = lstatSync(path, { throwIfNoEntry: false })
    const canonical = entry ? realpathSync.native(path) : path
    if (entry?.isSymbolicLink() || !isPathWithin(commonGitDir, canonical)) {
      throw new Error('Backup Git metadata escapes its allowed directory')
    }
  }
  const scratch = ensureWorkspaceTmpDir()
  return {
    ...overlay,
    filesystem: {
      ...fs,
      // On Linux a read bind of the checkout would shadow the writable Git
      // subdirectories. Split that read tree around the metadata carve-outs.
      allowRead: commonInsideRoot
        ? [
            ...(fs.allowRead ?? []).filter((path) => path !== root && path !== `${root}/**`),
            ...readOnlyTreeExcluding(root, gitWrites),
            ...gitWrites.flatMap((path) => [path, `${path}/**`]),
          ]
        : fs.allowRead,
      allowWrite: [scratch, `${scratch}/**`, ...gitWrites.flatMap((path) => [path, `${path}/**`])],
    },
  }
}

/**
 * Read-only overlay for the persistent fs server.
 *
 * Linux bwrap materializes non-existent mandatory write-deny paths (such as
 * .bashrc and .vscode) in the real checkout. A long-lived writable worker keeps
 * those mount points alive for the whole app session, so Git reports them as
 * untracked. Writes use a short-lived worker with {@link fsWorkerSandboxOverlay};
 * the persistent server only needs reads and therefore needs no write mounts.
 */
export function fsServerSandboxOverlay(
  workspaceRoot: string,
  workerJsPath: string,
): Partial<SandboxRuntimeConfig> {
  const worker = fsWorkerSandboxOverlay(workspaceRoot, workerJsPath)
  const fs = worker.filesystem
  if (!fs) throw new Error('fsWorkerSandboxOverlay must define a filesystem config')
  return {
    ...worker,
    filesystem: {
      ...fs,
      allowWrite: [],
      denyWrite: [],
    },
  }
}

/**
 * Overlay for a one-shot fs worker. Only a write request gets the writable
 * workspace rules of {@link fsWorkerSandboxOverlay}. A read (the fallback when
 * the persistent server is unavailable) keeps the server's read-only overlay,
 * so listing or previewing a checkout never makes Linux bubblewrap create
 * write-deny placeholders (.bashrc, .vscode, ...) inside it.
 */
export function fsWorkerOneShotSandboxOverlay(
  workspaceRoot: string,
  workerJsPath: string,
  access: 'read' | 'write',
): Partial<SandboxRuntimeConfig> {
  return access === 'write'
    ? fsWorkerSandboxOverlay(workspaceRoot, workerJsPath)
    : fsServerSandboxOverlay(workspaceRoot, workerJsPath)
}

/**
 * Seatbelt overlay for an external ACP agent process (issue #590): the same
 * workspace-scoped filesystem rules native auto-run commands get, with two
 * agent-specific relaxations the contained profile can't afford to make:
 *
 * - **Network** is an allowlist of the agent's own endpoints instead of a full
 *   deny — the agent runs its model loop in-process and must reach its LLM/auth
 *   APIs. No local binding: the agent talks to Copse over stdio, not sockets.
 * - **Home dirs** the agent needs for its own config/credentials/state
 *   (e.g. `~/.claude`) are re-allowed for read *and* write; everything else
 *   under home stays denied, and the mandatory write-deny list (git hooks,
 *   shell rc files, …) still applies inside the workspace.
 */
/**
 * Re-exported so the seatbelt's own callers keep importing it from here; the
 * implementation lives in a renderer- and eval-safe shared leaf, which the
 * shell-scope classifier also reads so the two cannot drift.
 */
export { expandScratchPath } from '@shared/acp-scratch-paths.ts'

export function acpAgentSandboxOverlay(
  workspaceRoot: string,
  sandbox: AcpAgentSandboxConfig,
  opts?: {
    /**
     * Also allow loopback traffic — required when the turn runs the native-tool
     * MCP bridge (#602), which the agent reaches at `http://127.0.0.1:<port>`.
     */
    allowLocalhost?: boolean
    /**
     * `workspaceRoot` is the user's own checkout, which a deferred-worktree
     * thread must not modify: strip every write grant at or under it (see
     * {@link withoutCheckoutWrites}). The agent's home-scoped state and scratch
     * paths stay writable, so its session files still persist.
     */
    readonlyCheckout?: boolean
    /**
     * Chat-store directories the agent may read, resolved for its thread in
     * the main process (`chatReadRootsForThread`). Absent means none: the
     * overlay is often built in the session-host worker, which has no active
     * run, and the ambient no-run answer is the whole store, so an agent never
     * falls back to it.
     */
    chatReadRoots?: readonly string[]
    /**
     * Directories Copse created for this agent's own state, such as the
     * thread-scoped `CLAUDE_CONFIG_DIR`. They sit in the chat store, which is
     * otherwise read-only to the agent, so grant them read and write and keep
     * the store's read-only mounts off them.
     */
    stateDirs?: readonly string[]
    /**
     * The agent's own executable, as an absolute path where the sandboxed
     * shell finds it on PATH. Granted read-only, file by file, with the file
     * one symlink hop away (see {@link executableReadPaths}): an installer
     * such as Cursor's puts the command in `~/.local/bin`, under the home deny,
     * so the agent could not even start. Its directory stays unreadable, and
     * nothing in it becomes writable.
     */
    executables?: readonly string[]
    /**
     * The stdio relay an agent without http MCP spawns to reach the native-tool
     * bridge (`acp-bridge-stdio-relay.ts`). The agent runs it under Copse's own
     * executable, so the Electron runtime and the relay script become readable,
     * nothing writable. Only meaningful together with `allowLocalhost`.
     */
    nativeToolRelay?: { scriptPath: string }
    linkedWorktreeGitReadOnly?: boolean
  },
): Partial<SandboxRuntimeConfig> {
  const overlay = acpAgentSandboxOverlayWithCheckoutWrites(workspaceRoot, sandbox, opts)
  return opts?.readonlyCheckout ? withoutCheckoutWrites(overlay, workspaceRoot) : overlay
}

function acpAgentSandboxOverlayWithCheckoutWrites(
  workspaceRoot: string,
  sandbox: AcpAgentSandboxConfig,
  opts:
    | {
        allowLocalhost?: boolean
        chatReadRoots?: readonly string[]
        stateDirs?: readonly string[]
        executables?: readonly string[]
        nativeToolRelay?: { scriptPath: string }
        linkedWorktreeGitReadOnly?: boolean
      }
    | undefined,
): Partial<SandboxRuntimeConfig> {
  const stateDirs = grantableStateDirs(opts?.stateDirs ?? [])
  const base = workspaceSandboxOverlay(workspaceRoot, {
    chatReadRoots: opts?.chatReadRoots ?? [],
    chatStoreCarveOuts: stateDirs,
    ...(opts?.linkedWorktreeGitReadOnly ? { linkedWorktreeGitReadOnly: true } : {}),
  })
  const fs = base.filesystem
  if (!fs) throw new Error('workspaceSandboxOverlay must define a filesystem config')
  const home = homedir()
  const configuredHomePaths = (sandbox.homeDirs ?? []).flatMap((rel) => {
    const abs = join(home, rel)
    return [abs, `${abs}/**`]
  })
  // Never re-allow `home` itself. ASRT renders a literal allowRead entry as
  // `(subpath …)` on macOS (a read bind on Linux), and allows come after the
  // home deny, so a bare `home` re-opened the whole home tree to the agent:
  // ~/.ssh, cloud credentials and every other project. Stat and realpath
  // through home already work: ASRT allows `file-read-metadata` on every
  // directory whenever a read deny is in force.
  //
  // Claude keeps its macOS login in the login keychain, which
  // Security.framework opens in-process (`claude auth status` reads it), so an
  // agent that opts in gets the keychain directory, and nothing else above its
  // own home dirs.
  const keychainReadPaths =
    sandbox.allowMacOsKeychain === true && process.platform === 'darwin'
      ? [join(home, 'Library', 'Keychains'), join(home, 'Library', 'Keychains', '**')]
      : []
  const scratchPaths = [
    ...(sandbox.scratchPaths ?? []).flatMap(expandScratchPath),
    ...stateDirs,
  ].flatMap((abs) => [abs, `${abs}/**`])
  // Where the agent or the repository can write, and so can already read.
  const writableRoots = [
    workspaceRoot,
    ...fs.allowWrite,
    ...configuredHomePaths,
    ...scratchPaths,
  ].map(patternRoot)
  // Exact files, never their directories, and only absolute paths.
  const executables = (opts?.executables ?? [])
    .filter((path) => isAbsolute(path))
    .flatMap((path) => {
      try {
        return executableReadPaths(path, writableRoots)
      } catch {
        // A path the read-target canonicalizer refuses (unresolvable, or a
        // dangling link) loses its grant rather than aborting the sandbox:
        // the spawn then fails naming the command, as with no grant.
        return []
      }
    })
  // The relay's script and the `package.json` beside it, which stops Node's
  // ancestor walk inside the grant (see `StandaloneMainBundle.manifest`).
  const relayReadPaths =
    opts?.allowLocalhost === true && opts.nativeToolRelay
      ? [
          ...electronRuntimeAllowReadPaths(),
          opts.nativeToolRelay.scriptPath,
          join(dirname(opts.nativeToolRelay.scriptPath), 'package.json'),
        ]
      : []
  const homeReadPaths = [
    ...keychainReadPaths,
    ...configuredHomePaths,
    ...executables,
    ...relayReadPaths,
  ]
  const localDomains = opts?.allowLocalhost ? ['localhost', '127.0.0.1', '::1'] : []
  return {
    ...base,
    // The pinned ASRT patch honors this per-spawn flag. Never set it on the
    // global manager: other agents and ordinary shell commands stay confined.
    ...(sandbox.allowMacOsTrustd === true ? { enableWeakerNetworkIsolation: true } : {}),
    network: {
      allowedDomains: [...sandbox.allowedDomains, ...localDomains],
      deniedDomains: [],
      allowLocalBinding: opts?.allowLocalhost === true,
    },
    filesystem: {
      ...fs,
      allowRead: [...new Set([...(fs.allowRead ?? []), ...homeReadPaths, ...scratchPaths])],
      allowWrite: [...new Set([...fs.allowWrite, ...configuredHomePaths, ...scratchPaths])],
    },
  }
}

/** The directory a sandbox path pattern covers: everything before its first glob segment. */
function patternRoot(pattern: string): string {
  const glob = pattern.search(/[*?[\]{}]/)
  if (glob === -1) return pattern
  const prefix = pattern.slice(0, glob)
  return prefix.endsWith(sep) ? prefix.slice(0, -1) || sep : dirname(prefix)
}

/**
 * The read grants for an agent executable at `found`: that file, and when it is
 * a symlink, the file one hop away. Only regular files are granted. ASRT
 * renders an `allowRead` entry as `(subpath …)` on macOS and a read bind on
 * Linux, so a directory here would open its whole tree.
 *
 * A link under `writableRoots` (the workspace, the agent's home dirs, its
 * scratch paths) is never followed: the repository or the agent could point
 * it anywhere. The executable is readable there already, so nothing is granted
 * at all. One hop, not `realpath`, for the same reason: a further link may sit
 * where the agent can write. A target that is already readable, because it is
 * under `writableRoots` (Cursor's install tree is one of its home dirs), is
 * not granted again.
 */
function executableReadPaths(found: string, writableRoots: readonly string[]): string[] {
  const writable = (path: string): boolean => writableRoots.some((root) => isPathWithin(root, path))
  const linkDir = canonicalizeReadTarget(dirname(found))
  if (writable(found) || writable(join(linkDir, basename(found)))) return []
  const kind = (path: string): 'file' | 'link' | 'other' => {
    try {
      const stats = lstatSync(path)
      return stats.isFile() ? 'file' : stats.isSymbolicLink() ? 'link' : 'other'
    } catch {
      return 'other'
    }
  }
  const foundKind = kind(found)
  if (foundKind === 'file') return [found]
  if (foundKind !== 'link') return []
  let target: string
  try {
    target = resolve(linkDir, readlinkSync(found))
  } catch {
    return []
  }
  if (kind(target) !== 'file') return []
  return writable(target) || writable(canonicalizeReadTarget(target)) ? [found] : [found, target]
}

/**
 * The agent state dirs an ACP overlay may grant: each spelled the way the
 * kernel sees it, so a symlinked `COPSE_DIR` still matches the chat store's
 * canonical mounts, and only when it sits strictly inside the chat store. The
 * dir name is built from settings Copse does not fully validate (the agent
 * id), so anything that resolves elsewhere, home included, is dropped.
 */
function grantableStateDirs(stateDirs: readonly string[]): string[] {
  const chatStoreRoot = stateDirs.length > 0 ? getChatStoreRootSync() : undefined
  if (!chatStoreRoot) return []
  return stateDirs.flatMap((dir) => {
    try {
      const canonical = canonicalizeReadTarget(dir)
      return canonical !== chatStoreRoot && isPathWithin(chatStoreRoot, canonical)
        ? [canonical]
        : []
    } catch {
      // The agent id contributes to this path but is not fully validated.
      // A malformed or dangling state-dir alias must lose its carve-out rather
      // than aborting the entire agent sandbox.
      return []
    }
  })
}

/** Loopback hostnames a local dev server binds/serves on. */
const LOOPBACK_DOMAINS = ['localhost', '127.0.0.1', '::1'] as const

/**
 * Seatbelt overlay for a user-approved **loopback-binding background process**
 * (issue #691) — e.g. a local dev server.
 *
 * Same workspace-scoped filesystem rules as {@link workspaceSandboxOverlay},
 * with one deliberate relaxation: `allowLocalBinding: true` plus loopback-only
 * allowed domains, so the process can `listen()` on `localhost`/`127.0.0.1` and
 * be reached by the built-in browser. No public domains are added — this widens
 * the sandbox to loopback binding only, never to the open network. Only used
 * under an explicit per-workspace grant (see the permission gate), never for
 * auto-run commands.
 */
export function portBindingSandboxOverlay(workspaceRoot: string): Partial<SandboxRuntimeConfig> {
  const base = workspaceSandboxOverlay(workspaceRoot)
  return {
    ...base,
    network: {
      allowedDomains: [...LOOPBACK_DOMAINS],
      deniedDomains: [],
      allowLocalBinding: true,
    },
  }
}

/**
 * Canonicalize a granted read target the way {@link canonicalizeWorkspaceRoot}
 * canonicalizes the workspace root: seatbelt matches the kernel's symlink-free
 * path, so `~/foo` on a symlinked home (or a `/tmp/...` target) must be spelled
 * the way the kernel sees it or the allow rule silently never matches.
 *
 * A target that does not exist — a glob such as `~/notes/*.md`, or a file the
 * command is about to discover is absent — cannot be realpath'd, so the parent
 * is canonicalized instead and the leaf re-joined.
 */
function canonicalizeReadTarget(target: string): string {
  if (hasParentTraversalSegment(target)) {
    throw new Error('Read target contains a parent path segment; retry with its canonical path.')
  }
  const resolved = resolve(target)
  let existing = resolved
  const missing: string[] = []
  for (;;) {
    try {
      return resolve(realpathSync.native(existing), ...missing)
    } catch (error) {
      if (
        !(error instanceof Error) ||
        !Object.hasOwn(error, 'code') ||
        Reflect.get(error, 'code') !== 'ENOENT'
      )
        throw new Error(`Cannot resolve read target: ${target}`, { cause: error })
      try {
        if (lstatSync(existing).isSymbolicLink()) {
          throw new Error(`Read target traverses a dangling symlink: ${target}`, { cause: error })
        }
      } catch (linkError) {
        if (
          !(linkError instanceof Error) ||
          !Object.hasOwn(linkError, 'code') ||
          Reflect.get(linkError, 'code') !== 'ENOENT'
        )
          throw linkError
      }
      const parent = dirname(existing)
      if (parent === existing)
        throw new Error(`Cannot resolve read target: ${target}`, { cause: error })
      missing.unshift(basename(existing))
      existing = parent
    }
  }
}

/** macOS's fixed /var, /tmp and /etc aliases are not user-controlled links. */
function canonicalSystemAlias(target: string): string {
  if (process.platform !== 'darwin') return target
  for (const alias of ['/var', '/tmp', '/etc']) {
    if (target !== alias && !target.startsWith(`${alias}${sep}`)) continue
    return resolve(realpathSync.native(alias), relative(alias, target))
  }
  return target
}

function isDirectoryPath(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/**
 * Seatbelt overlay for a command the user approved through the **read-access
 * question** (`read-outside-project.ts`): the workspace rules with exactly the
 * granted paths added to `allowRead`.
 *
 * Without this, approving "Allow read access outside of the project?" still ran
 * the command fully UNSANDBOXED — the command names a path outside the
 * workspace, so `shellRunsOutsideSandbox` routes it out, and the read grant only
 * silenced the prompt. That handed the command writes and network the prompt
 * explicitly promised it was not granting. This overlay is the containment that
 * makes the prompt's wording true: reads of the named paths, and nothing else.
 *
 * Deliberately one axis only, mirroring {@link portBindingSandboxOverlay}:
 * `allowRead` gains the granted targets and `${target}/**` for directories. ASRT already permits
 * directory metadata traversal. Ancestor allows are recursive subpaths, not
 * literal metadata grants: they both expose siblings and trigger ASRT's late
 * home-deny rule, which can hide the approved target again. Network
 * stays on the contained deny-all, `allowWrite`/`denyWrite` are untouched, and
 * the mandatory write denies still apply. Credential and whole-home targets
 * never reach here: `sensitiveTargetReason`/`breadthBlocker` refuse them at
 * eligibility time, before a grant exists.
 *
 * Built fresh per spawn, so a relaxation can never outlive the one command whose
 * own targets earned it.
 */
export function readAllowedSandboxOverlay(
  workspaceRoot: string,
  readTargets: readonly string[],
): Partial<SandboxRuntimeConfig> {
  const base = workspaceSandboxOverlay(workspaceRoot)
  const fs = base.filesystem
  if (!fs) throw new Error('workspaceSandboxOverlay must define a filesystem config')

  const grantedRead: string[] = []
  for (const target of readTargets) {
    // Fail closed: a relative target means the caller resolved nothing, and
    // guessing a base here could widen a path the analysis never approved.
    if (!isAbsolute(target)) continue
    const canonical = canonicalizeReadTarget(target)
    // The prompt names the path the agent supplied, not a link's destination.
    // Reject a target that acquires a different read authority through a link,
    // including one planted between permission and this per-spawn overlay.
    if (canonical !== canonicalSystemAlias(resolve(target))) {
      throw new Error('Read target traverses a symlink; retry with its canonical path.')
    }
    grantedRead.push(canonical)
    if (isDirectoryPath(canonical)) grantedRead.push(`${canonical}/**`)
  }
  if (grantedRead.length === 0) return base

  return {
    ...base,
    filesystem: {
      ...fs,
      allowRead: [...new Set([...(fs.allowRead ?? []), ...grantedRead])],
    },
  }
}

/** Whether `path` is the chat store itself or lies beneath it. */
function isChatStorePath(chatStoreRoot: string, path: string): boolean {
  if (!isAbsolute(path)) return false
  return isPathWithin(chatStoreRoot, path)
}

export function workspaceSandboxOverlay(
  workspaceRoot: string,
  opts?: {
    /**
     * Chat-store directories to mount read-only, used instead of resolving the
     * ambient run's (see `threadChatReadRoots`). A process spawned outside its
     * turn's async chain, such as an ACP agent in its session host, has no run
     * to resolve, so its spawner resolves the roots in the main process and
     * passes them here. Entries outside the chat store are dropped: this
     * narrows the chat-store mount and can never widen the sandbox.
     */
    chatReadRoots?: readonly string[]
    /** Paths inside the chat store that keep their own grants, not its read-only mount. */
    chatStoreCarveOuts?: readonly string[]
    /** Inspect the registered worktree without granting Git administration writes. */
    linkedWorktreeGitReadOnly?: boolean
  },
): Partial<SandboxRuntimeConfig> {
  const root = canonicalizeWorkspaceRoot(workspaceRoot)
  const internalRoot = getInternalWorkspaceRootRegistration(root)
  const gitReadOnly = opts?.linkedWorktreeGitReadOnly === true
  const toolchainRead = [
    ...resolveNodeToolchainAllowRead(),
    ...resolveRustToolchainAllowRead(),
    ...resolveInterpreterToolchainAllowRead(),
  ]
  const sandboxRuntimeRead = sandboxRuntimeHelperAllowReadPaths()
  // Settings → Permissions → Sandbox read access. Default groups (toolchains,
  // caches) and the folders this project approved are readable, never
  // writable; credentials inside an approved folder stay denied. The
  // classifier lists the same roots as contained reads (shell-guard-environment.ts).
  const readPolicy = sandboxReadAccessPolicy()
  const standingRead = currentStandingReadRoots().flatMap((entry) => [
    entry.canonical,
    `${entry.canonical}/**`,
  ])
  const approvedFolders = readPolicy.approvedFolders
    ? projectReadFolders(currentReadGrantProjectRoot())
    : []
  // On Linux a folder whose credential walk failed is left out, never allowed
  // without its denies (see approvedFolderReadPlan).
  const approvedFolderPlan = approvedFolderReadPlan(approvedFolders)
  const approvedFolderRead = approvedFolderPlan.readable.flatMap((folder) => [
    folder,
    `${folder}/**`,
  ])
  const approvedFolderSecretDeny = approvedFolderPlan.deny
  // Prepared worktrees link dependencies and native runtimes into these fixed,
  // Copse-owned caches. Routine tests/builds need only read them; preparation is
  // the sole path that receives write access after one explicit approval.
  const preparationCacheRead = copseManagedPreparationCacheDirs().flatMap((path) => [
    path,
    `${path}/**`,
  ])
  // A workspace-owned scratch dir so commands writing to $TMPDIR stay on the
  // allow-list instead of hitting the system /tmp deny (issue #481). Created
  // here (best-effort) so the path the seatbelt allows actually exists; spawn
  // points $TMPDIR at it. Falls under the home denyRead, so it must be
  // re-allowed for both read and write.
  const tmpDir = ensureWorkspaceTmpDir()
  // macOS Apple converters (`sips`, ImageIO) ignore $TMPDIR and stage directly
  // under confstr(_CS_DARWIN_USER_TEMP_DIR). Grant only those direct children —
  // never nested workspaces or all of /var/folders — so SVG→PNG stays contained.
  const darwinUserTempWrite = darwinUserTempWriteEntries()
  // Scratch dirs a configured ACP agent hardcodes (see `agent-scratch-roots.ts`).
  // Allowed for every contained command, not only the declaring agent's own
  // process, because `shell-scope.ts` waives the same entries when it classifies
  // a command: a path that stops prompting must also stop EPERMing.
  const agentScratch = sanctionedAgentScratchEntries().flatMap((entry) => [entry, `${entry}/**`])
  // Read-only mount of the chat store (#644) so seatbelt-confined read tools
  // (rg for search_code / recursive list_dir) can open past-thread files. It
  // lives under $HOME, so `denyRead: [homedir()]` would block it without this
  // more-specific allow. NOT added to allowWrite — the sandbox denies chat-store
  // writes too, matching the workspace-only path guards.
  const chatStoreRoot = getChatStoreRootSync()
  const chatStores = !chatStoreRoot
    ? []
    : opts?.chatReadRoots
      ? opts.chatReadRoots.filter((path) => isChatStorePath(chatStoreRoot, path))
      : threadChatReadRoots(chatStoreRoot)
  // Linux read binds shadow writable descendants. The store contains scratch
  // and may also contain the active checkout; those retain their own grants.
  const chatStoreRead = chatStores.flatMap((chatStore) =>
    readOnlyTreeExcluding(chatStore, [
      root,
      tmpDir,
      ...(internalRoot ? [internalRoot.commonGitDir] : []),
      ...(opts?.chatStoreCarveOuts ?? []),
    ]),
  )
  // Git discovers a repository by probing `.git` while walking from cwd toward
  // the checkout top-level. A project may itself be a monorepo subdirectory, so
  // allow metadata reads on each ancestor directory without recursively exposing
  // sibling project content.
  const worktreeDiscoveryRead: string[] = []
  if (internalRoot) {
    let cursor = internalRoot.root
    while (cursor !== internalRoot.checkoutRoot) {
      cursor = dirname(cursor)
      worktreeDiscoveryRead.push(cursor)
    }
  }
  // Linked worktrees keep their index/HEAD in a per-worktree admin directory
  // and share objects/refs with the parent repository. These paths come only
  // from a main-process-validated internal-root registration. Linux bubblewrap
  // cannot bind a not-yet-created `packed-refs.lock` file, so that platform
  // receives the common directory as the atomic rename boundary and carves the
  // protected entries back out below. Other platforms keep the narrower paths.
  const gitAdminRead = internalRoot
    ? [
        join(internalRoot.checkoutRoot, '.git'),
        internalRoot.gitDir,
        `${internalRoot.gitDir}/**`,
        join(internalRoot.commonGitDir, 'objects/**'),
        join(internalRoot.commonGitDir, 'refs/**'),
        join(internalRoot.commonGitDir, 'logs/**'),
        join(internalRoot.commonGitDir, 'info/**'),
        join(internalRoot.commonGitDir, 'config'),
        join(internalRoot.commonGitDir, 'packed-refs'),
        join(internalRoot.commonGitDir, 'packed-refs.lock'),
        join(internalRoot.commonGitDir, 'packed-refs.new'),
        join(internalRoot.commonGitDir, 'shallow'),
        ...(gitReadOnly
          ? []
          : [
              // The primary checkout's own state, read-only: its HEAD (without it
              // `git worktree list` reported the primary at 0000000), its index (so
              // `git -C <primary> status/diff` work — the refresh write fails
              // silently), and the admin dir of every registered sibling so the
              // worktree list is complete. Their working trees stay denied.
              join(internalRoot.commonGitDir, 'HEAD'),
              join(internalRoot.commonGitDir, 'ORIG_HEAD'),
              join(internalRoot.commonGitDir, 'FETCH_HEAD'),
              join(internalRoot.commonGitDir, 'index'),
              join(internalRoot.commonGitDir, 'description'),
              ...internalRoot.siblingGitDirs.flatMap((dir) => [dir, `${dir}/**`]),
              // Listing `worktrees/` is what lets git enumerate them; a bare entry
              // for the ancestor of the writable per-worktree dir is only safe where
              // it cannot shadow that write bind.
              ...(listingOnlyDirEntriesSupported()
                ? [join(internalRoot.commonGitDir, 'worktrees')]
                : []),
            ]),
      ]
    : []
  const linuxAtomicGitAdminWrite =
    !gitReadOnly && internalRoot !== null && process.platform === 'linux'
  const gitAdminWrite =
    internalRoot && !gitReadOnly
      ? [
          internalRoot.gitDir,
          `${internalRoot.gitDir}/**`,
          join(internalRoot.commonGitDir, 'objects/**'),
          join(internalRoot.commonGitDir, 'refs/**'),
          join(internalRoot.commonGitDir, 'logs/**'),
          ...(linuxAtomicGitAdminWrite
            ? [internalRoot.commonGitDir]
            : [
                join(internalRoot.commonGitDir, 'packed-refs'),
                join(internalRoot.commonGitDir, 'packed-refs.lock'),
                join(internalRoot.commonGitDir, 'packed-refs.new'),
              ]),
        ]
      : []
  const siblingDeny = internalRoot ? uncoveredSiblingDenyPaths(internalRoot.siblingRoots) : []
  // The shared primary checkout is readable (never writable) from a linked
  // worktree — see primaryCheckoutReadPaths for the trade-off. The entries are
  // per-child allows with the shared `.git`, the thread's own nested worktree,
  // and nested sibling worktrees carved out, so under $HOME the home deny
  // still covers those, and outside $HOME `siblingDeny` above does. Sibling
  // packages inside a nested worktree checkout are handled separately below.
  const primaryCheckoutRead =
    internalRoot && !gitReadOnly ? primaryCheckoutReadPaths(internalRoot) : []
  // Nested execution root (e.g. `worktree/packages/app` under `worktree`):
  // deny siblings at every level of the ancestor chain. Do not broadly deny
  // `${checkoutRoot}/**`: Linux ASRT realizes that as a tmpfs and can no longer
  // materialize mandatory deny mounts inside the re-bound execution root.
  const nestedCheckoutDeny =
    internalRoot && internalRoot.root !== internalRoot.checkoutRoot
      ? nestedCheckoutSiblingDenyPaths(internalRoot.checkoutRoot, internalRoot.root)
      : []
  const gitAdminDenyWrite = internalRoot
    ? [
        ...(gitReadOnly ? [join(internalRoot.checkoutRoot, '.git')] : []),
        join(internalRoot.commonGitDir, 'config'),
        join(internalRoot.commonGitDir, 'config.worktree'),
        // With `extensions.worktreeConfig` git also reads the linked worktree's
        // own layer, from its otherwise writable git dir.
        ...(internalRoot.gitDir !== internalRoot.commonGitDir
          ? [join(internalRoot.gitDir, 'config.worktree')]
          : []),
        join(internalRoot.commonGitDir, 'hooks'),
        join(internalRoot.commonGitDir, 'hooks/**'),
        ...(linuxAtomicGitAdminWrite
          ? [
              join(internalRoot.commonGitDir, 'HEAD'),
              join(internalRoot.commonGitDir, 'ORIG_HEAD'),
              join(internalRoot.commonGitDir, 'FETCH_HEAD'),
              join(internalRoot.commonGitDir, 'index'),
              join(internalRoot.commonGitDir, 'description'),
              join(internalRoot.commonGitDir, 'shallow'),
              join(internalRoot.commonGitDir, 'info'),
              join(internalRoot.commonGitDir, 'info/**'),
              ...internalRoot.siblingGitDirs.flatMap((dir) => [dir, `${dir}/**`]),
            ]
          : []),
      ]
    : []
  const existingRead = [
    root,
    `${root}/**`,
    tmpDir,
    `${tmpDir}/**`,
    ...sandboxRuntimeRead,
    ...preparationCacheRead,
    ...gitConfigReadPaths(),
    ...chatStoreRead,
    ...worktreeDiscoveryRead,
    ...gitAdminRead,
    ...primaryCheckoutRead,
    ...agentScratch,
    ...threadReadRootAllowEntries(),
  ]
  const deniedRead = [
    homedir(),
    ...gitCredentialDenyReadPaths(),
    ...siblingDeny,
    ...nestedCheckoutDeny,
  ]
  const allowRead = [
    ...existingRead,
    ...toolchainReadExceptions(
      [...toolchainRead, ...standingRead, ...approvedFolderRead],
      deniedRead,
      existingRead,
    ),
  ]
  // Folders outside home are readable already (only home is denied), so the
  // approved-folder entries above may have been dropped as unnecessary; their
  // credential denies apply either way.
  const finalDeniedRead = [...deniedRead, ...approvedFolderSecretDeny]
  return {
    // Auto-run, sandbox-contained commands get NO network (see
    // containedSandboxNetworkConfig); only user-approved commands run with
    // network, and those run fully unsandboxed rather than through this overlay.
    network: containedSandboxNetworkConfig(),
    filesystem: {
      // Deny home reads, re-allow only this project plus the user's git config
      // files (ASRT deny-then-allow; a more-specific allow overrides the deny).
      denyRead: finalDeniedRead,
      allowRead,
      allowWrite: [
        root,
        `${root}/**`,
        tmpDir,
        `${tmpDir}/**`,
        ...darwinUserTempWrite,
        ...gitAdminWrite,
        ...agentScratch,
      ],
      denyWrite: [...workspaceMandatoryWriteDenyPaths(root), ...siblingDeny, ...gitAdminDenyWrite],
      allowGitConfig: true,
    },
  }
}
