import { dirname, join, resolve } from 'node:path'
import { commandName } from './shell-argv.ts'
import { secretFileName } from './secrets.ts'

/**
 * The commands a task runner will run for one invocation: the recipe a `just`, `task` or
 * package-manager `run` names, read from the project file in the directory it runs in.
 * `make` is not read here; release target names are caught by `release-actions.ts`.
 *
 * Used only by the Guarded YOLO harm gate, which asks about the release, secret and
 * outward-effect reasons those lines carry. A file it cannot read or parse yields nothing,
 * so the invocation is judged as written, as before.
 */
export interface TaskRecipe {
  /** How the runner was invoked, for reasons: `just preflight`, `pnpm run prepare:dist`. */
  label: string
  /** Shell command lines the recipe runs, dependencies first. */
  lines: string[]
  /** Reasons the runner's own settings carry, such as loading a `.env` file. */
  reasons: string[]
  /** The directory the recipe's lines run in: where its project file was found. */
  dir: string
}

type Read = (path: string) => string | null

const LISTING =
  /^(?:--list|-l|--summary|--show|-s|--dry-run|-n|--help|-h|--version|--evaluate|--dump|--choose|--edit|--init|--fmt)$/
const MAX_RECIPE_LINES = 200

/**
 * The first of `names` in `cwd` or a parent directory, as `just`, `task` and npm search for
 * their project file.
 */
function findUp(
  names: readonly string[],
  cwd: string,
  read: Read,
): { text: string; dir: string } | null {
  // Up to the filesystem root, as the runners do: a limit would miss a file the runner finds.
  for (let dir = cwd; ; dir = dirname(dir)) {
    for (const name of names) {
      const text = read(join(dir, name))
      if (text !== null) return { text, dir }
    }
    if (dirname(dir) === dir) return null
  }
}

/**
 * The value of the last of `flags` in `argv` (`-f FILE`, `--justfile FILE`, `--justfile=FILE`):
 * undefined when absent, null when present but not a literal path this reader can place.
 */
function optionValue(argv: readonly string[], flags: readonly string[]): string | null | undefined {
  let value: string | null | undefined
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i] ?? ''
    if (arg === '--') break
    const flag = flags.find((name) => arg === name || arg.startsWith(`${name}=`))
    if (flag === undefined) continue
    const raw = arg === flag ? argv[(i += 1)] : arg.slice(flag.length + 1)
    value = raw === undefined || raw === '' || /[$`*?[{~]|:\/\//.test(raw) ? null : raw
  }
  return value
}

function firstOperand(
  argv: readonly string[],
  valueOptions: ReadonlySet<string>,
): string | undefined {
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i] ?? ''
    if (valueOptions.has(arg)) {
      i += 1
      continue
    }
    if (arg.startsWith('-') || /^[A-Za-z_]\w*=/.test(arg)) continue
    return arg
  }
  return undefined
}

// --- just ---------------------------------------------------------------------------------

const JUST_VALUE_OPTIONS = new Set([
  '-f',
  '--justfile',
  '-d',
  '--working-directory',
  '--set',
  '--shell',
  '--dotenv-filename',
  '--dotenv-path',
  '--color',
])

const DIRECTORY_OPTION: Partial<Record<string, RegExp>> = {
  npm: /^(?:-C|--prefix)(?:=(.*))?$/,
  pnpm: /^(?:-C|--dir|--prefix)(?:=(.*))?$/,
  yarn: /^--cwd(?:=(.*))?$/,
  bun: /^--cwd(?:=(.*))?$/,
}

const UNPLACED = (runner: string): string =>
  `${runner} reads a project file named by a value the gate cannot place`

function justRecipe(argv: readonly string[], cwd: string, read: Read): TaskRecipe | null {
  if (argv.slice(1).some((arg) => LISTING.test(arg))) return null
  const reasons: string[] = []
  for (let i = 1; i < argv.length; i += 1) {
    const option = /^(--dotenv-path|--dotenv-filename)(?:=(.*))?$/.exec(argv[i] ?? '')
    if (!option) continue
    const file = option[2] ?? argv[i + 1] ?? ''
    if (secretFileName(file)) {
      reasons.push(`loads a secret file into the recipe's environment (just: ${file})`)
    }
  }
  // `--justfile` names the file, and recipes run beside it or in `--working-directory`.
  const file = optionValue(argv, ['-f', '--justfile'])
  const workdir = optionValue(argv, ['-d', '--working-directory'])
  if (file === null || workdir === null) {
    return { label: 'just', lines: [], reasons: [...reasons, UNPLACED('just')], dir: cwd }
  }
  const named = file === undefined ? null : resolve(cwd, file)
  const text = named === null ? null : read(named)
  const located =
    named === null
      ? // just refuses `-d` without `--justfile`; reading from there asks no less.
        findUp(['justfile', 'Justfile', '.justfile'], resolve(cwd, workdir ?? '.'), read)
      : text === null
        ? null
        : { text, dir: dirname(named) }
  const found =
    located && workdir !== undefined ? { ...located, dir: resolve(cwd, workdir) } : located
  if (!found) return reasons.length > 0 ? { label: 'just', lines: [], reasons, dir: cwd } : null
  // A trailing backslash continues a recipe line.
  const lines = found.text.replace(/[ \t]*\\\r?\n[ \t]*/g, ' ').split(/\r?\n/)
  const recipes = new Map<string, { deps: string[]; body: string[] }>()
  let first: string | undefined
  let current: { deps: string[]; body: string[] } | null = null
  let dotenv = false
  let dotenvFile = '.env'
  for (const line of lines) {
    const setting =
      /^set\s+(dotenv-load|dotenv-filename|dotenv-path|dotenv-required)\s*(?::=\s*(.+))?$/.exec(
        line.trim(),
      )
    if (setting && !/^\s/.test(line)) {
      const value = (setting[2] ?? 'true').trim().replace(/^(['"])(.*)\1$/, '$2')
      if (setting[1] === 'dotenv-load' || setting[1] === 'dotenv-required')
        dotenv = value !== 'false'
      else {
        dotenv = true
        dotenvFile = value
      }
      continue
    }
    const header = /^@?([A-Za-z_][\w-]*)(?:\s+[^:=]*)?:(?!=)\s*(.*)$/.exec(line)
    if (header && !/^\s/.test(line)) {
      const deps = (header[2] ?? '')
        .replace(/#.*$/, '')
        .split(/\s+/)
        .filter((dep) => /^[A-Za-z_][\w-]*$/.test(dep))
      current = { deps, body: [] }
      recipes.set(header[1] ?? '', current)
      first ??= header[1]
      continue
    }
    if (current && /^\s+\S/.test(line)) {
      const body = line.trim().replace(/^[@-]+/, '')
      if (!body.startsWith('#')) current.body.push(body)
      continue
    }
    if (line.trim() !== '' && !line.trim().startsWith('#')) current = null
  }
  if (dotenv && !argv.includes('--no-dotenv') && secretFileName(dotenvFile)) {
    reasons.push(`loads a secret file into the recipe's environment (just: ${dotenvFile})`)
  }
  const name = firstOperand(argv, JUST_VALUE_OPTIONS) ?? first
  if (name === undefined) {
    return reasons.length > 0 ? { label: 'just', lines: [], reasons, dir: found.dir } : null
  }
  return {
    label: `just ${name}`,
    lines: expand(name, (n) => recipes.get(n)),
    reasons,
    dir: found.dir,
  }
}

// --- go-task --------------------------------------------------------------------------------

const TASK_VALUE_OPTIONS = new Set([
  '-t',
  '--taskfile',
  '-d',
  '--dir',
  '-o',
  '--output',
  '-c',
  '--concurrency',
  '--interval',
])

function goTaskRecipe(argv: readonly string[], cwd: string, read: Read): TaskRecipe | null {
  if (
    argv
      .slice(1)
      .some(
        (arg) =>
          LISTING.test(arg) ||
          arg === '--list-all' ||
          arg === '-a' ||
          arg === '--dry' ||
          arg === '--status',
      )
  )
    return null
  // `--dir` moves where Task runs and searches; `--taskfile` names a file or its directory.
  const names = ['Taskfile.yml', 'Taskfile.yaml', 'taskfile.yml', 'taskfile.yaml']
  const file = optionValue(argv, ['-t', '--taskfile'])
  const workdir = optionValue(argv, ['-d', '--dir'])
  if (file === null || workdir === null) {
    return { label: 'task', lines: [], reasons: [UNPLACED('task')], dir: cwd }
  }
  const base = workdir === undefined ? cwd : resolve(cwd, workdir)
  let found = file === undefined ? findUp(names, base, read) : null
  if (file !== undefined) {
    const path = resolve(base, file)
    const text = read(path)
    const inside = text === null ? names.map((name) => join(path, name)) : []
    const hit = inside.find((candidate) => read(candidate) !== null)
    if (text !== null) found = { text, dir: workdir === undefined ? dirname(path) : base }
    else if (hit !== undefined)
      found = { text: read(hit) ?? '', dir: workdir === undefined ? path : base }
  }
  if (!found) return null
  const text = found.text
  const tasks = new Map<string, { deps: string[]; body: string[]; reasons: string[] }>()
  const reasons: string[] = []
  const dotenvReasons = (value: string): string[] =>
    value
      .replace(/^\[|\]$/g, '')
      .split(',')
      .map((file) => secretFileName(unquote(file)))
      .filter((name) => name !== null)
      .map((name) => `loads a secret file into the task's environment (Taskfile: ${name})`)
  let inTasks = false
  let taskIndent = -1
  let current: { deps: string[]; body: string[]; reasons: string[] } | null = null
  let list: 'cmds' | 'deps' | 'dotenv' | null = null
  // A `- |` or `cmd: >` block scalar: its deeper-indented lines are one command.
  let block: { indent: number; lines: string[] } | null = null
  const endBlock = (): void => {
    if (block && current && block.lines.length > 0) current.body.push(block.lines.join('\n'))
    block = null
  }
  for (const raw of text.split(/\r?\n/)) {
    if (/^\s*$/.test(raw)) continue
    const indent = raw.length - raw.trimStart().length
    const line = raw.trim()
    if (block) {
      if (indent > block.indent) {
        block.lines.push(line)
        continue
      }
      endBlock()
    }
    if (line.startsWith('#')) continue
    if (indent === 0) {
      inTasks = line === 'tasks:'
      current = null
      const dotenv = /^dotenv:\s*(\[.*\])/.exec(line)
      if (dotenv?.[1]) reasons.push(...dotenvReasons(dotenv[1]))
      continue
    }
    if (!inTasks) continue
    const key = /^([\w:.-]+):\s*(.*)$/.exec(line)
    if (key && (taskIndent === -1 || indent === taskIndent) && !line.startsWith('-')) {
      taskIndent = indent
      current = { deps: [], body: [], reasons: [] }
      tasks.set(key[1] ?? '', current)
      list = null
      continue
    }
    if (!current) continue
    const field = /^(cmds|deps|cmd|dotenv):\s*(.*)$/.exec(line)
    if (field) {
      const value = (field[2] ?? '').trim()
      list =
        field[1] === 'cmd'
          ? null
          : field[1] === 'cmds'
            ? 'cmds'
            : field[1] === 'deps'
              ? 'deps'
              : 'dotenv'
      if (/^[|>][-+]?$/.test(value)) {
        block = { indent, lines: [] }
        list = null
      } else if (field[1] === 'cmd' && value) current.body.push(unquote(value))
      else if (field[1] === 'dotenv' && value.startsWith('['))
        current.reasons.push(...dotenvReasons(value))
      else if (value.startsWith('[')) {
        // A YAML-quoted item keeps its commas; a plain one ends at the next comma.
        const items = [
          ...value.slice(1, -1).matchAll(/\s*('(?:[^']|'')*'|"(?:[^"\\]|\\.)*"|[^,]*)\s*(?:,|$)/g),
        ]
          .map((match) => unquote(match[1] ?? ''))
          .filter(Boolean)
        if (field[1] === 'deps') current.deps.push(...items)
        else current.body.push(...items)
      }
      continue
    }
    const item = /^-\s+(?:(cmd|task):\s*)?(.+)$/.exec(line)
    if (item && list) {
      const value = (item[2] ?? '').trim()
      if (/^[|>][-+]?$/.test(value)) block = { indent, lines: [] }
      else if (list === 'dotenv') current.reasons.push(...dotenvReasons(value))
      else if (list === 'deps' || item[1] === 'task') current.deps.push(unquote(value))
      else current.body.push(unquote(value))
    } else if (/^[\w-]+:/.test(line)) list = null
  }
  endBlock()
  const name = firstOperand(argv, TASK_VALUE_OPTIONS) ?? 'default'
  // A dependency's `dotenv` loads its files before the requested task runs.
  for (const task of reachableTasks(name, (n) => tasks.get(n))) reasons.push(...task.reasons)
  return {
    label: `task ${name}`,
    lines: expand(name, (n) => tasks.get(n)),
    reasons,
    dir: found.dir,
  }
}

/** The task `name` names and every task its `deps` reach, each once. */
function reachableTasks<T extends { deps: string[] }>(
  name: string,
  lookup: (name: string) => T | undefined,
): T[] {
  const found: T[] = []
  const seen = new Set<string>()
  const pending = [name]
  while (pending.length > 0) {
    const next = pending.pop() ?? ''
    if (seen.has(next)) continue
    seen.add(next)
    const task = lookup(next)
    if (!task) continue
    found.push(task)
    pending.push(...task.deps)
  }
  return found
}

/** Whether `words` already hold the script's name: `run <name>`, or a shorthand `<name>`. */
function scriptNamed(words: readonly string[]): boolean {
  const positional = words.filter((word) => !word.startsWith('-'))
  if (positional.length >= 2) return true
  return positional.length === 1 && !/^run(?:-script)?$/.test(positional[0] ?? '')
}

function unquote(value: string): string {
  return value.trim().replace(/^(['"])(.*)\1$/, '$2')
}

// --- package scripts --------------------------------------------------------------------------

/** Package-manager commands that are not scripts, for the bare `yarn <script>` form. */
const YARN_BUILTINS = new Set([
  'add',
  'install',
  'remove',
  'upgrade',
  'up',
  'why',
  'info',
  'init',
  'link',
  'unlink',
  'pack',
  'publish',
  'dlx',
  'exec',
  'workspace',
  'workspaces',
  'config',
  'cache',
  'set',
  'version',
  'npm',
  'plugin',
  'constraints',
  'dedupe',
  'explain',
  'patch',
  'rebuild',
  'run',
  'node',
  'bin',
  'audit',
  'outdated',
  'login',
  'logout',
  'global',
  'create',
  'import',
  'list',
  'licenses',
  'owner',
  'tag',
  'team',
  'test',
  'help',
])

const PNPM_BUILTINS = new Set([
  'add',
  'install',
  'i',
  'remove',
  'rm',
  'uninstall',
  'update',
  'up',
  'upgrade',
  'link',
  'ln',
  'unlink',
  'import',
  'rebuild',
  'rb',
  'prune',
  'fetch',
  'patch',
  'patch-commit',
  'exec',
  'dlx',
  'create',
  'run',
  'run-script',
  'test',
  't',
  'start',
  'publish',
  'pack',
  'list',
  'ls',
  'll',
  'outdated',
  'why',
  'audit',
  'licenses',
  'store',
  'env',
  'setup',
  'init',
  'config',
  'c',
  'root',
  'bin',
  'deploy',
  'doctor',
  'server',
  'recursive',
  'm',
  'multi',
  'help',
  'dedupe',
  'approve-builds',
  'self-update',
  'cat-file',
  'cat-index',
  'find-hash',
])
const BUN_BUILTINS = new Set([
  'run',
  'install',
  'i',
  'add',
  'a',
  'remove',
  'rm',
  'update',
  'x',
  'build',
  'test',
  'pm',
  'init',
  'create',
  'c',
  'upgrade',
  'link',
  'unlink',
  'patch',
  'publish',
  'outdated',
  'audit',
  'info',
  'repl',
  'exec',
  'help',
])

function packageScript(
  head: string,
  argv: readonly string[],
  cwd: string,
  read: Read,
): TaskRecipe | null {
  // Scripts across several packages are not one recipe. `--if-present` still runs the script.
  if (
    argv.some((arg) =>
      /^(?:--filter|-F|-r|--recursive|--workspace|-w|-ws|--workspaces|--help|-h)(?:=|$)/.test(arg),
    )
  ) {
    return null
  }
  // `pnpm -C dir`, `npm --prefix dir` and `yarn --cwd dir` run the script of another package.
  // Each reads only its own spelling: npm warns about `--dir` and runs the current package.
  const rest: string[] = []
  let from = cwd
  // pnpm, yarn and bun pass options after the script's name to the script; npm reads its own
  // options anywhere before `--`, so `npm run wipe --prefix dir` runs `dir`'s script.
  for (let index = 1; index < argv.length; index += 1) {
    const arg = argv[index] ?? ''
    const chooses = !rest.includes('--') && (head === 'npm' || !scriptNamed(rest))
    const dir = chooses ? DIRECTORY_OPTION[head]?.exec(arg) : null
    if (dir) {
      const value = dir[1] ?? argv[(index += 1)]
      if (value === undefined || /[$`*?[{~]/.test(value)) return null
      // A repeated option replaces the earlier one, as npm's and pnpm's config does.
      from = resolve(cwd, value)
    } else rest.push(arg)
  }
  const words = rest.filter((arg) => !arg.startsWith('-'))
  let name: string | undefined
  // `pnpm <script>` and `bun <script>` run a script of that name when no command has it.
  const shorthand =
    (head === 'yarn' && !YARN_BUILTINS.has(words[0] ?? '')) ||
    (head === 'pnpm' && !PNPM_BUILTINS.has(words[0] ?? '')) ||
    (head === 'bun' && !BUN_BUILTINS.has(words[0] ?? '') && !/[./]/.test(words[0] ?? ''))
  if (words[0] === 'run' || words[0] === 'run-script') name = words[1]
  else if (words[0] && shorthand) name = words[0]
  else if (/^(?:test|start)$/.test(words[0] ?? '') && head !== 'bun') name = words[0]
  if (!name) return null
  const found = findUp(['package.json'], from, read)
  if (!found) return null
  const text = found.text
  let scripts: Record<string, unknown>
  try {
    const parsed: unknown = JSON.parse(text)
    const found =
      typeof parsed === 'object' && parsed !== null && 'scripts' in parsed ? parsed.scripts : null
    scripts = typeof found === 'object' && found !== null ? { ...found } : {}
  } catch {
    return null
  }
  const lines: string[] = []
  for (const key of [`pre${name}`, name, `post${name}`]) {
    const body = scripts[key]
    if (typeof body === 'string') lines.push(body)
  }
  return lines.length > 0
    ? { label: `${head} run ${name}`, lines, reasons: [], dir: found.dir }
    : null
}

// ---------------------------------------------------------------------------------------------

function expand(
  name: string,
  lookup: (name: string) => { deps: string[]; body: string[] } | undefined,
  seen = new Set<string>(),
): string[] {
  if (seen.has(name)) return []
  seen.add(name)
  const recipe = lookup(name)
  if (!recipe) return []
  const lines: string[] = []
  for (const dep of recipe.deps) lines.push(...expand(dep, lookup, seen))
  lines.push(...recipe.body)
  return lines
}

/** The recipe one unwrapped argv runs, read relative to `cwd`; null when it names none. */
export function taskRecipe(argv: readonly string[], cwd: string, read: Read): TaskRecipe | null {
  const recipe = unboundedRecipe(argv, cwd, read)
  if (recipe === null || recipe.lines.length <= MAX_RECIPE_LINES) return recipe
  // The lines past the cap are not read, so the recipe cannot be allowed on what was.
  return {
    ...recipe,
    lines: recipe.lines.slice(0, MAX_RECIPE_LINES),
    reasons: [
      ...recipe.reasons,
      `${recipe.label} runs more than ${String(MAX_RECIPE_LINES)} commands, which are not all read`,
    ],
  }
}

function unboundedRecipe(argv: readonly string[], cwd: string, read: Read): TaskRecipe | null {
  const head = commandName(argv[0])
  if (head === 'just') return justRecipe(argv, cwd, read)
  if (head === 'task' || head === 'go-task') return goTaskRecipe(argv, cwd, read)
  if (head === 'npm' || head === 'pnpm' || head === 'yarn' || head === 'bun') {
    return packageScript(head, argv, cwd, read)
  }
  return null
}
