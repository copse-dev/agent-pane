import { INTERNAL_GIT_CONFIG } from './git-invocation.ts'

/** A shell-safe `owner/repo`, as GitHub names a repository. */
export const GITHUB_REPO_PATH = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/

/** Main's validated per-command plan, reduced to the values the worker needs. */
export interface ScopedGitEnvironmentPlan {
  readonly github: boolean
  readonly disableGitHooks: boolean
  readonly hooksPath: string | null
  readonly programs: readonly string[]
  /**
   * For a push: the only github.com `owner/repo` paths the token is given for.
   * Empty for every other shape, which publishes nothing.
   */
  readonly githubRepos: readonly string[]
}

/**
 * Git config every scoped git run gets at execution time. A shared checkout's
 * `.git/config` is writable by contained commands, so the gate's scan
 * ({@link RepoNetworkFacts}) is only advisory there: a background task can
 * rewrite the config between the scan and git's own read. These entries outrank
 * every config file and switch off the keys that make fetch or push run a
 * program — the same set internal git uses (`INTERNAL_GIT_CONFIG`), with hooks
 * handled per plan. Submodule recursion is off so no other repository's config
 * is read.
 */
const SCOPED_GIT_OVERRIDES: ReadonlyArray<[string, string]> = [
  ...INTERNAL_GIT_CONFIG.filter((entry) => !entry.startsWith('core.hooksPath=')).map(
    (entry): [string, string] => {
      const eq = entry.indexOf('=')
      return [entry.slice(0, eq), entry.slice(eq + 1)]
    },
  ),
  // `true` (a shell builtin) lists no alternate refs; an empty value makes some
  // git versions print "cannot run".
  ['core.alternateRefsCommand', 'true'],
  ['core.askPass', ''],
  ['fetch.recurseSubmodules', 'false'],
  ['push.recurseSubmodules', 'no'],
]

/**
 * The empty tree: attributes read from it name no filter driver, so a checkout
 * (a scoped clone, or git run by gh) never starts one. `GIT_ATTR_SOURCE` needs
 * git 2.40; on older git the dropped global and system config below still
 * leaves no driver defined.
 */
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'

/**
 * A credential helper that answers only from `GH_TOKEN`. For a push it answers
 * only for the repositories the gate pinned: a contained command can rewrite
 * `remote.*.pushurl` in a shared checkout after the gate, and git would then
 * push the scanned commits to another github.com repository with the token.
 * `repos` are `owner/repo` paths the planner checked against
 * {@link GITHUB_REPO_PATH}, so they are safe in a `case` pattern.
 */
function githubCredentialHelper(repos: readonly string[]): string {
  const answer = 'echo username=x-access-token; echo "password=$GH_TOKEN"'
  if (repos.length === 0) return `!f() { test "$1" = get || exit 0; ${answer}; }; f`
  for (const repo of repos) {
    if (!GITHUB_REPO_PATH.test(repo)) throw new Error(`not an owner/repo path: ${repo}`)
  }
  return (
    '!f() { test "$1" = get || exit 0; p=; ' +
    'while IFS= read -r l; do case "$l" in path=*) p="${l#path=}";; esac; done; ' +
    'p="${p#/}"; p="${p%/}"; p="${p%.git}"; ' +
    `case "$p" in ${repos.join('|')}) ;; *) exit 0;; esac; ${answer}; }; f`
  )
}

/**
 * Environment for a network-scoped command. Git config travels as
 * `GIT_CONFIG_COUNT` entries, which outrank every config file.
 *
 *  - {@link SCOPED_GIT_OVERRIDES} neutralise program-running config, and
 *    `GIT_ALLOW_PROTOCOL` limits transports to HTTPS and SSH, which refuses
 *    `ext::`, `file://` and every remote helper a `remote.*.vcs` could name.
 *    `GIT_SSH_COMMAND` and `GIT_ASKPASS` outrank `core.sshCommand` and
 *    `core.askPass`.
 *  - Hooks are switched off for shapes that never mean to run one. A push gets
 *    the hooks directory the gate judged write-protected, pinned here.
 *  - With a GitHub token: SSH remotes on github.com are rewritten to HTTPS (the
 *    contained process cannot read `~/.ssh`), and a credential helper that only
 *    answers from `GH_TOKEN` replaces every configured one for github.com.
 *  - gh is given a fresh config directory by the spawn (`freshGhConfig`): the
 *    contained process cannot read `~/.config/gh`, and gh fails rather than
 *    starting empty when that read is denied.
 *  - Attributes come from the empty tree, and every shape but push drops the
 *    global and system config, so a checkout runs no filter driver.
 */
export function scopedNetworkEnv(
  plan: ScopedGitEnvironmentPlan,
  options: { githubToken: string | null },
): Record<string, string> {
  const config: Array<[string, string]> = [...SCOPED_GIT_OVERRIDES]
  config.push([
    'core.hooksPath',
    plan.disableGitHooks ? '/dev/null' : (plan.hooksPath ?? '/dev/null'),
  ])
  const env: Record<string, string> = {
    GIT_TERMINAL_PROMPT: '0',
    GIT_ALLOW_PROTOCOL: 'https:ssh',
    // Absolute, so a planted `ssh` earlier on PATH cannot stand in.
    GIT_SSH_COMMAND: '/usr/bin/ssh',
    GIT_ASKPASS: '/usr/bin/false',
    SSH_ASKPASS: '/usr/bin/false',
    GIT_ATTR_SOURCE: EMPTY_TREE,
  }
  if (plan.disableGitHooks) {
    // Every shape but push. A clone checks files out, and a filter driver in
    // the user's global or system config (`filter.<name>.smudge`) would run
    // for any path the cloned repository's `.gitattributes` assigns to that
    // name, with this run's egress and token. Without those files no driver
    // is defined. A push checks nothing out and keeps them (push.default).
    env['GIT_CONFIG_NOSYSTEM'] = '1'
    env['GIT_CONFIG_GLOBAL'] = '/dev/null'
  }
  // An empty helper resets the list collected from every config file. The
  // user's helpers (osxkeychain, store) cannot reach their stores from inside
  // the sandbox anyway; left in place they only fail noisily after each fetch.
  config.push(['credential.helper', ''])
  if (plan.github && options.githubToken !== null) {
    env['GH_TOKEN'] = options.githubToken
    config.push(
      ['url.https://github.com/.insteadOf', 'git@github.com:'],
      ['url.https://github.com/.insteadOf', 'ssh://git@github.com/'],
      ['credential.https://github.com.helper', githubCredentialHelper(plan.githubRepos)],
    )
    // Git only tells the helper the repository path when asked to.
    if (plan.githubRepos.length > 0)
      config.push(['credential.https://github.com.useHttpPath', 'true'])
  }
  if (plan.programs.includes('gh')) {
    // GH_CONFIG_DIR is set by the spawn, inside the command's own temp directory.
    env['GH_PROMPT_DISABLED'] = '1'
    env['GH_NO_UPDATE_NOTIFIER'] = '1'
  }
  env['GIT_CONFIG_COUNT'] = String(config.length)
  config.forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${String(index)}`] = key
    env[`GIT_CONFIG_VALUE_${String(index)}`] = value
  })
  return env
}
