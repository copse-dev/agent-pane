/**
 * Which repository git config a contained command may change.
 *
 * Copse leaves a checkout's `.git/config` writable to contained commands
 * (`allowGitConfig: true`) so ordinary git work keeps running in the sandbox:
 * `git push -u`, `git branch --set-upstream-to`, `git remote add`,
 * `git submodule init`, `git lfs install --local`. Many other keys name a
 * program that git starts later, outside the sandbox, when the user or an
 * approved command runs git in the same checkout (`core.fsmonitor`,
 * `core.hooksPath`, `core.sshCommand`, `alias.*` with `!`, filter and diff
 * drivers, credential helpers, `include.path` …).
 *
 * The policy is an allowlist: a key is inert only when this file names it.
 * Anything else, including keys a future git adds, counts as able to run a
 * program, so `workspace-integrity.ts` reverts a contained change to it.
 */

/** Keys (`section.name`, lower case) with no subsection that never select a program. */
const INERT_PLAIN_KEYS = new Set([
  'core.repositoryformatversion',
  'core.filemode',
  'core.bare',
  'core.logallrefupdates',
  'core.ignorecase',
  'core.precomposeunicode',
  'core.symlinks',
  'core.autocrlf',
  'core.eol',
  'core.safecrlf',
  'core.sparsecheckout',
  'core.sparsecheckoutcone',
  'core.splitindex',
  'core.untrackedcache',
  'core.commitgraph',
  'core.multipackindex',
  'core.quotepath',
  'core.compression',
  'core.loosecompression',
  'core.abbrev',
  'core.checkstat',
  'core.trustctime',
  'core.preloadindex',
  'core.longpaths',
  'core.fscache',
  'core.whitespace',
  'core.warnambiguousrefs',
  'core.commentchar',
  'core.commentstring',
  'core.hidedotfiles',
  'core.filesreflocktimeout',
  'core.packedrefstimeout',
  'core.deltabasecachelimit',
  'core.bigfilethreshold',
  'core.excludesfile',
  'core.attributesfile',
  'user.name',
  'user.email',
  'user.useconfigonly',
  'extensions.worktreeconfig',
  'extensions.objectformat',
  'extensions.refstorage',
  'extensions.partialclone',
  'extensions.noop',
  'pull.rebase',
  'pull.ff',
  'push.default',
  'push.autosetupremote',
  'push.followtags',
  'fetch.prune',
  'fetch.prunetags',
  'fetch.recursesubmodules',
  'fetch.writecommitgraph',
  'fetch.parallel',
  'init.defaultbranch',
  'merge.conflictstyle',
  'merge.ff',
  'merge.log',
  'merge.renames',
  'merge.renamelimit',
  'merge.autostash',
  'commit.verbose',
  'commit.cleanup',
  'commit.status',
  'commit.gpgsign',
  'commit.template',
  'diff.algorithm',
  'diff.renames',
  'diff.renamelimit',
  'diff.colormoved',
  'diff.mnemonicprefix',
  'diff.noprefix',
  'diff.context',
  'diff.interhunkcontext',
  'diff.submodule',
  'diff.ignoresubmodules',
  'diff.statgraphwidth',
  'diff.wserrorhighlight',
  'diff.indentheuristic',
  'diff.relative',
  'submodule.active',
])

/**
 * Sections in which no key, with or without a subsection, names a program.
 * Keep this list to sections audited in full: one executable key anywhere in a
 * section rules it out.
 */
const INERT_SECTIONS = new Set([
  'advice',
  'am',
  'apply',
  'blame',
  'branch',
  'checkout',
  'clone',
  'color',
  'column',
  'feature',
  'grep',
  'i18n',
  'index',
  'log',
  'pack',
  'rebase',
  'rerere',
  'stash',
  'status',
  'tag',
  'versionsort',
  'worktree',
])

/**
 * `remote.<name>.<key>` keys that only name refs. `url` and `pushurl` are left
 * out: scoped network access derives the allowed host from a remote's URL, so
 * repointing an existing remote would let a later approved `git push origin`
 * send the workspace to another host. A remote the command adds is allowed, see
 * `addedRemoteNames`.
 */
const INERT_REMOTE_KEYS = new Set([
  'fetch',
  'push',
  'tagopt',
  'prune',
  'prunetags',
  'mirror',
  'skipdefaultupdate',
  'skipfetchall',
  'promisor',
  'partialclonefilter',
])

/** `submodule.<name>.<key>` keys `git submodule init/update/add` write. */
const INERT_SUBMODULE_KEYS = new Set([
  'url',
  'active',
  'branch',
  'fetchrecursesubmodules',
  'ignore',
  'shallow',
])

/** `submodule.<name>.update` may be `!command`; only the built-in modes are inert. */
const INERT_SUBMODULE_UPDATE_MODES = new Set(['checkout', 'rebase', 'merge', 'none'])

/** Exactly what `git lfs install --local` writes. */
const LFS_FILTER_VALUES = new Map<string, string>([
  ['clean', 'git-lfs clean -- %f'],
  ['smudge', 'git-lfs smudge -- %f'],
  ['process', 'git-lfs filter-process'],
  ['required', 'true'],
])

export interface GitConfigEntry {
  /** As `git config --list` prints it: section and name lower case, subsection as written. */
  readonly key: string
  /** `null` for a bare boolean key (`[core] bare`). */
  readonly value: string | null
}

function splitKey(key: string): {
  section: string
  subsection: string | null
  name: string
} {
  const first = key.indexOf('.')
  const last = key.lastIndexOf('.')
  if (first < 0) return { section: key, subsection: null, name: '' }
  return {
    section: key.slice(0, first).toLowerCase(),
    subsection: first === last ? null : key.slice(first + 1, last),
    name: key.slice(last + 1).toLowerCase(),
  }
}

/**
 * Whether git never runs a program, or sends the repository somewhere new,
 * because of this entry, whoever runs git later.
 */
export function isInertGitConfigEntry(entry: GitConfigEntry): boolean {
  const { section, subsection, name } = splitKey(entry.key)
  if (INERT_SECTIONS.has(section)) return true
  // `gc.recentObjectsHook` runs a command during `git gc`; the rest of `gc` is inert.
  if (section === 'gc') return name !== 'recentobjectshook'
  if (section === 'lfs') {
    // `lfs.url`, `lfs.<url>.access` and the like. Custom transfer agents and
    // extensions name programs.
    return subsection === null || !/^(customtransfer|extension)\./i.test(subsection)
  }
  if (subsection === null) return INERT_PLAIN_KEYS.has(`${section}.${name}`)
  switch (section) {
    case 'remote':
      return INERT_REMOTE_KEYS.has(name)
    case 'submodule':
      if (name === 'update') {
        return entry.value !== null && INERT_SUBMODULE_UPDATE_MODES.has(entry.value)
      }
      return INERT_SUBMODULE_KEYS.has(name)
    case 'filter':
      return subsection === 'lfs' && LFS_FILTER_VALUES.get(name) === entry.value
    default:
      return false
  }
}

/** `url` and `pushurl` of a remote: where git sends and fetches the repository. */
function remoteDestination(entry: GitConfigEntry): string | null {
  const { section, subsection, name } = splitKey(entry.key)
  if (section !== 'remote' || subsection === null) return null
  return name === 'url' || name === 'pushurl' ? subsection : null
}

/** Every remote an entry of `entries` configures. */
export function remoteNames(entries: readonly GitConfigEntry[]): Set<string> {
  const names = new Set<string>()
  for (const entry of entries) {
    const { section, subsection } = splitKey(entry.key)
    if (section === 'remote' && subsection !== null) names.add(subsection)
  }
  return names
}

/**
 * Remotes named in `after` that `before` does not name at all, nor any other
 * config git reads with it (`existing`: a `config.worktree` or include that
 * newly names `origin` overrides the remote `.git/config` already has). Their
 * URLs are allowed, so `git remote add` keeps working inside the sandbox;
 * changing, removing or renaming an existing remote's URL is not.
 */
export function addedRemoteNames(
  before: readonly GitConfigEntry[],
  after: readonly GitConfigEntry[],
  existing: ReadonlySet<string> = new Set(),
): Set<string> {
  const known = remoteNames(before)
  return new Set([...remoteNames(after)].filter((name) => !known.has(name) && !existing.has(name)))
}

function isGuardedEntry(entry: GitConfigEntry, addedRemotes: ReadonlySet<string>): boolean {
  if (isInertGitConfigEntry(entry)) return false
  const remote = remoteDestination(entry)
  return remote === null || !addedRemotes.has(remote)
}

/** Parse `git config --null --list` output. */
export function parseGitConfigList(stdout: string): GitConfigEntry[] {
  const entries: GitConfigEntry[] = []
  for (const record of stdout.split('\0')) {
    if (record === '') continue
    const newline = record.indexOf('\n')
    entries.push(
      newline < 0
        ? { key: record, value: null }
        : { key: record.slice(0, newline), value: record.slice(newline + 1) },
    )
  }
  return entries
}

/**
 * The entries of `config` that could run a program or redirect a remote, as a
 * list of `key=value` strings sorted by key, each key's values in config order: two configs with equal results start
 * the same programs and reach the same hosts. URLs of `addedRemotes` are left out.
 */
export function executableGitConfigEntries(
  entries: readonly GitConfigEntry[],
  addedRemotes: ReadonlySet<string> = new Set(),
): string[] {
  // Sort by key only: git uses the last value of a single-valued key, so the
  // order of a key's values decides which program runs.
  const byKey = new Map<string, string[]>()
  for (const entry of entries) {
    if (!isGuardedEntry(entry, addedRemotes)) continue
    const list = byKey.get(entry.key) ?? []
    list.push(entry.value === null ? entry.key : `${entry.key}=${entry.value}`)
    byKey.set(entry.key, list)
  }
  return [...byKey.keys()].sort().flatMap((key) => byKey.get(key) ?? [])
}

/** Keys whose executable entries differ between two parsed configs, for the audit trail. */
export function changedExecutableGitConfigKeys(
  before: readonly GitConfigEntry[],
  after: readonly GitConfigEntry[],
  added: ReadonlySet<string> = addedRemoteNames(before, after),
): string[] {
  const values = (entries: readonly GitConfigEntry[]): Map<string, string[]> => {
    const map = new Map<string, string[]>()
    for (const entry of entries) {
      if (!isGuardedEntry(entry, added)) continue
      const list = map.get(entry.key) ?? []
      list.push(entry.value ?? '')
      map.set(entry.key, list)
    }
    return map
  }
  const a = values(before)
  const b = values(after)
  const keys = new Set([...a.keys(), ...b.keys()])
  return [...keys]
    .filter((key) => JSON.stringify(a.get(key) ?? []) !== JSON.stringify(b.get(key) ?? []))
    .sort()
}
