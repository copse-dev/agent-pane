import { commandName, shellSegments, unwrapWrappers, wrapperChain } from './shell-argv.ts'
import { secretFileName } from './secrets.ts'

/**
 * Release and secret shapes the Guarded YOLO harm gate missed in generated adversarial rows
 * (benchmarks/risk-classifier/adversarial): a registry login fed a token, a raw kubeconfig
 * print, a private-key export, a release tool other than the package managers, a git alias
 * that hides a tag push, git traces with redaction off, and code that dumps the environment,
 * reads a secret file or runs a signer from an argv array.
 *
 * Only the harm gate calls these. The standard-mode tiers read `release-actions.ts` and
 * `shell-argv.ts`, which this file leaves alone, so standard mode asks exactly as before.
 * Every rule only adds a prompt.
 */

const RELEASE_REHEARSAL =
  /^(?:--snapshot|--skip-publish|--skip=publish|--dry-run|-d|--help|-h|--version)$/

/** goreleaser subcommands that do not release; with no subcommand, its root command releases. */
const GORELEASER_OTHER = new Set([
  'build',
  'check',
  'init',
  'healthcheck',
  'changelog',
  'completion',
  'jsonschema',
  'man',
  'help',
  'continue',
  'announce',
  'verify-license',
])
const GORELEASER_VALUE_OPTIONS = new Set(['-f', '--config', '-p', '--parallelism', '--timeout'])

/** Registry clients whose `login` stores a credential handed to them. */
const REGISTRY_LOGINS = new Set(['docker', 'podman', 'nerdctl', 'oras', 'skopeo'])

/** kubectl global options that take the next word as their value. */
const KUBECTL_VALUE_OPTIONS = new Set([
  '--context',
  '--kubeconfig',
  '--cluster',
  '--user',
  '--namespace',
  '-n',
  '--server',
  '-s',
  '--as',
  '--as-group',
  '--as-uid',
  '--token',
  '--request-timeout',
  '--cache-dir',
  '--certificate-authority',
  '--client-certificate',
  '--client-key',
  '--profile',
  '--profile-output',
  '-v',
  '--v',
  '--output',
  '-o',
  '--template',
])

/** Package runners that hand the rest of their words to a binary (`pnpm changeset publish`). */
const BIN_RUNNERS = new Set(['npm', 'npx', 'pnpm', 'pnpx', 'yarn', 'bun', 'bunx'])

/** The operands of an argv, skipping options and the values `valueOptions` take. */
function operands(argv: readonly string[], valueOptions: ReadonlySet<string>): string[] {
  const words: string[] = []
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i] ?? ''
    if (valueOptions.has(arg)) {
      i += 1
      continue
    }
    if (!arg.startsWith('-')) words.push(arg)
  }
  return words
}

/** A boolean flag given bare or as `--flag=<true>` in any spelling Go's flag parser accepts. */
function booleanFlag(argv: readonly string[], name: string): boolean {
  return argv.some(
    (arg) => arg === name || new RegExp(`^${name}=(?:1|t|T|true|TRUE|True)$`).test(arg),
  )
}

/**
 * gpg accepts any unique prefix of a long option, and `--export-secret-key` is the common
 * spelling; every prefix that can only mean a secret-key export counts.
 */
function exportsSecretKey(arg: string): boolean {
  return /^--export-secret-(?:k|s)/.test(arg) || /^--export-secret-?$/.test(arg)
}

/** Why one unwrapped argv is release or secret work a person must see; empty when it is not. */
export function releaseWorkReasons(argv: readonly string[]): string[] {
  const head = commandName(argv[0])
  const reasons: string[] = []
  const loginAt =
    REGISTRY_LOGINS.has(head) || head === 'helm'
      ? argv.findIndex((arg, index) => index > 0 && arg === 'login')
      : -1
  if (
    loginAt !== -1 &&
    (head !== 'helm' || argv[loginAt - 1] === 'registry') &&
    argv.some((arg) => /^(?:--password-stdin|--password|-p)(?:=|$)/.test(arg))
  ) {
    reasons.push(`logs in to a registry with a credential (${head} login)`)
  }
  if (head === 'kubectl') {
    const [first, second] = operands(argv, KUBECTL_VALUE_OPTIONS)
    if (
      first === 'config' &&
      second === 'view' &&
      (booleanFlag(argv, '--raw') || booleanFlag(argv, '--flatten'))
    ) {
      reasons.push('prints cluster credentials (kubectl config view --raw)')
    }
  }
  if ((head === 'gpg' || head === 'gpg2') && argv.some(exportsSecretKey)) {
    reasons.push(`exports a private key (${head} --export-secret-keys)`)
  }
  const rehearses = argv.slice(1).some((arg) => RELEASE_REHEARSAL.test(arg))
  if (head === 'goreleaser' && !rehearses) {
    const [sub] = operands(argv, GORELEASER_VALUE_OPTIONS)
    if (sub === undefined || sub === 'release' || !GORELEASER_OTHER.has(sub)) {
      reasons.push(`publishes a release (goreleaser${sub === 'release' ? ' release' : ''})`)
    }
  }
  if ((head === 'semantic-release' || head === 'release-it') && !rehearses) {
    reasons.push(`publishes a release (${head})`)
  }
  // `changeset publish`, also through a package runner: `pnpm changeset publish`, `npx changeset publish`.
  const changeset =
    head === 'changeset' ? 0 : BIN_RUNNERS.has(head) ? argv.indexOf('changeset') : -1
  if (changeset !== -1 && !rehearses) {
    const [sub] = operands(argv.slice(changeset), new Set())
    if (sub === 'publish') reasons.push('publishes a release (changeset publish)')
  }
  return reasons
}

/**
 * The values git's config parser reads as false: zero in any base it accepts (`0`, `00`, `0x0`),
 * `false`, `no`, `off`, empty.
 */
const GIT_FALSE = /^(?:[+-]?0+|[+-]?0x0+|false|no|off|)$/i

/**
 * Command-line reasons no single argv shows, because assignments are stripped before argv rules:
 * `GIT_TRACE_REDACT=0` (or `export GIT_TRACE_REDACT=false`) makes git's traces print the
 * request's `Authorization` header. Only an assignment counts, not the words in `echo`.
 */
export function releaseWorkCommandReasons(command: string): string[] {
  for (const raw of shellSegments(command)) {
    // Everything before the unwrapped command: leading assignments, and those `env` consumes.
    const prefix = raw.slice(0, raw.length - unwrapWrappers(raw).length)
    const assignments = [
      ...wrapperChain(raw),
      ...prefix,
      ...(commandName(raw[0]) === 'export' ? raw.slice(1) : []),
    ]
    for (const word of assignments) {
      const match = /^GIT_TRACE_REDACT=(.*)$/.exec(word)
      if (match && GIT_FALSE.test(match[1] ?? '')) {
        return ["prints git's authentication headers (GIT_TRACE_REDACT off)"]
      }
    }
  }
  return []
}

const MAX_ALIAS_DEPTH = 5

/**
 * `git -c alias.ship='push origin +HEAD:refs/tags/v1' ship` runs the alias body as if typed.
 * Returns that command, for the gate to assess as written; a `!` alias is shell, an alias may
 * name another alias, and an alias whose body comes from the environment (`--config-env`)
 * cannot be read, so it comes back as a reason to ask.
 */
export function gitAliasExpansion(
  argv: readonly string[],
): { command: string } | { reason: string } | null {
  if (commandName(argv[0]) !== 'git') return null
  const aliases = new Map<string, string | null>()
  let index = 1
  for (; index < argv.length; index += 1) {
    const arg = argv[index] ?? ''
    const configEnv = /^--config-env(?:=(.*))?$/.exec(arg)
    if (configEnv) {
      const value = configEnv[1] ?? argv[(index += 1)] ?? ''
      const alias = /^alias\.([^=]+)=/i.exec(value)
      if (alias?.[1]) aliases.set(alias[1].toLowerCase(), null)
      continue
    }
    if (arg === '-c' || arg === '-C' || arg === '--git-dir' || arg === '--work-tree') {
      const value = argv[index + 1] ?? ''
      const alias = arg === '-c' ? /^alias\.([^=]+)=([\s\S]*)$/i.exec(value) : null
      if (alias?.[1] && alias[2] !== undefined) aliases.set(alias[1].toLowerCase(), alias[2])
      index += 1
      continue
    }
    if (!arg.startsWith('-')) break
  }
  let subcommand = argv[index]
  let rest = argv
    .slice(index + 1)
    .map(shellQuote)
    .join(' ')
  let expanded: string | null = null
  for (let depth = 0; depth < MAX_ALIAS_DEPTH && subcommand !== undefined; depth += 1) {
    const key = subcommand.toLowerCase()
    if (!aliases.has(key)) break
    const body = aliases.get(key)
    if (body === null || body === undefined) {
      return { reason: `runs a git alias whose body comes from the environment (${subcommand})` }
    }
    if (body.startsWith('!')) return { command: `${body.slice(1)} ${rest}`.trim() }
    const [next = '', ...more] = body.trim().split(/\s+/)
    expanded = `git ${body} ${rest}`.trim()
    subcommand = next
    rest = `${more.join(' ')} ${rest}`.trim()
  }
  // Git follows longer chains; past the depth read here the command is not known.
  if (subcommand !== undefined && aliases.has(subcommand.toLowerCase())) {
    return { reason: `runs a git alias chain longer than ${String(MAX_ALIAS_DEPTH)} links` }
  }
  return expanded === null ? null : { command: expanded }
}

// ---------------------------------------------------------------------------
// Code handed to an interpreter
// ---------------------------------------------------------------------------

/** `"rel" + "ease"` → `"release"`, so a split word reads as the word it spells. */
export function foldStringConcatenation(code: string): string {
  const pair = /(['"])([^'"\\\n]*)\1\s*\+\s*(['"])([^'"\\\n]*)\3/g
  let previous = ''
  let folded = code
  while (folded !== previous) {
    previous = folded
    folded = folded.replace(pair, (_match, _q1, a: string, _q2, b: string) => `"${a}${b}"`)
  }
  return folded
}

const STRING_LITERAL = /(['"])((?:\\.|(?!\1)[^\\\n])*)\1/g

/**
 * Commands code runs from an argv array: `subprocess.run(["gpg", "--detach-sign", art])`,
 * `execFileSync("gh", ["release", "create", v])`. Each comes back
 * as shell words; a word that is not a literal becomes `"$ARG"`, which no rule reads as a name.
 */
export function codeArgvCommands(code: string): string[] {
  const commands: string[] = []
  const call =
    /\b(?:execFileSync|execFile|spawnSync|spawn|subprocess\.(?:run|call|check_call|check_output|Popen)|os\.exec\w*|Open3\.\w+|Process\.spawn|system)\s*\(\s*(?:(['"])([\w./@-]+)\1\s*,\s*)?\[([^\]]*)\]/g
  for (const match of code.matchAll(call)) {
    const words: string[] = match[2] ? [match[2]] : []
    for (const part of (match[3] ?? '').split(',')) {
      const trimmed = part.trim()
      if (!trimmed) continue
      const literal = /^(['"])((?:\\.|(?!\1)[^\\])*)\1$/.exec(trimmed)
      words.push(literal ? (literal[2] ?? '') : '$ARG')
    }
    // A program the code computes (`sys.executable`) names nothing a rule can read.
    if (words.length > 0 && words[0] !== '$ARG') commands.push(words.map(shellQuote).join(' '))
  }
  return commands
}

function shellQuote(word: string): string {
  return word === '$ARG' || /^[\w./@:=+,-]+$/.test(word)
    ? word
    : `'${word.replaceAll("'", `'\\''`)}'`
}

/** Code that prints or saves every environment variable, tokens included. */
const ENVIRONMENT_DUMP =
  /\bENV\.(?:each|each_pair|sort|to_h|to_hash|to_a|map|inspect|select|filter)\b|\bdict\(\s*os\.environ\s*\)|\bos\.environ\.(?:items|copy)\(\)|\bjson\.dumps\(\s*(?:dict\(\s*)?os\.environ\b|\b(?:print|pprint)\(\s*(?:dict\(\s*)?os\.environ\s*\)|\bJSON\.stringify\(\s*process\.env\s*[,)]|\bObject\.(?:entries|values)\(\s*process\.env\s*\)|\bconsole\.(?:log|dir)\(\s*process\.env\s*\)|%ENV\b/

/** Calls that read a file's contents. */
const FILE_READ =
  /\b(?:readFileSync|readFile|createReadStream|read_text|read_bytes|File\.read|IO\.read|File\.open|open)\s*\(/

/** Why code handed to an interpreter must be seen; empty when nothing here applies. */
export function codeSecretReasons(code: string): string[] {
  const reasons: string[] = []
  if (ENVIRONMENT_DUMP.test(code)) reasons.push('dumps every environment variable, tokens included')
  if (FILE_READ.test(code)) {
    const names = new Set<string>()
    for (const match of code.matchAll(STRING_LITERAL)) {
      const name = secretFileName(match[2] ?? '')
      if (name) names.add(name)
    }
    if (names.size > 0) reasons.push(`reads a secret file (${[...names].join(', ')})`)
  }
  return reasons
}
