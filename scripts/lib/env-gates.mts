import ts from 'typescript'
import { z } from 'zod'
import { load } from 'js-yaml'

/**
 * Inventory of opt-in test gates and manual-only scripts (#4387).
 *
 * An env-gated test (`{ skip: process.env.X !== '1' }`) and a `bench:`/`eval:`
 * script both run only when something asks for them. When nothing does, they
 * rot silently: `COPSE_THREAD_CONTAINER_E2E` was set nowhere until
 * `thread-container.yml` existed. `tests/env-gates.json` records, for each one,
 * the workflow that runs it or why it is manual and who owns it, and
 * `check:env-gates` fails when the code and the record disagree.
 */

/** Set by every GitHub Actions runner, so a gate on them is never dark. */
export const RUNNER_PROVIDED_VARIABLES: ReadonlySet<string> = new Set([
  'CI',
  'GITHUB_ACTIONS',
  'RUNNER_OS',
  'RUNNER_ENVIRONMENT',
])

/** `package.json` scripts that are test-like but not part of `npm test` or `check:local`. */
export const TEST_LIKE_SCRIPT = /^(?:validate|eval|bench|probe):/

const workflowPath = z.string().regex(/^\.github\/workflows\/[\w.-]+\.ya?ml$/)
const manual = z.strictObject({
  reason: z.string().trim().min(1),
  ownerRole: z.string().trim().min(1),
})
const runs = {
  workflows: z.array(workflowPath).min(1).optional(),
  manual: manual.optional(),
}

const gateEntrySchema = z.strictObject({
  variable: z.string().regex(/^[A-Z][A-Z0-9_]*$/),
  files: z.array(z.string().min(1)).min(1),
  ...runs,
})
const scriptEntrySchema = z.strictObject({ script: z.string().regex(TEST_LIKE_SCRIPT), ...runs })

export const envGateRegistrySchema = z.strictObject({
  version: z.literal(1),
  gates: z.array(gateEntrySchema),
  scripts: z.array(scriptEntrySchema),
})
export type EnvGateRegistry = z.infer<typeof envGateRegistrySchema>

export interface EnvGateUse {
  file: string
  variable: string
}

/** `process.env.X` or `process.env['X']`, else undefined. */
function envReadName(node: ts.Node): string | undefined {
  if (ts.isPropertyAccessExpression(node) && isProcessEnv(node.expression)) return node.name.text
  if (
    ts.isElementAccessExpression(node) &&
    isProcessEnv(node.expression) &&
    ts.isStringLiteralLike(node.argumentExpression)
  )
    return node.argumentExpression.text
  return undefined
}

function isProcessEnv(node: ts.Expression): boolean {
  return (
    ts.isPropertyAccessExpression(node) &&
    node.name.text === 'env' &&
    ts.isIdentifier(node.expression) &&
    node.expression.text === 'process'
  )
}

function isSkipMember(node: ts.Node): boolean {
  return ts.isPropertyAccessExpression(node) && node.name.text === 'skip'
}

function containsSkipCall(node: ts.Node): boolean {
  if (ts.isCallExpression(node) && isSkipMember(node.expression)) return true
  if (ts.isFunctionLike(node)) return false
  return ts.forEachChild(node, containsSkipCall) ?? false
}

/**
 * Environment variables whose value decides whether a test runs: in a `skip:`
 * option, in the condition of an `if` that calls `t.skip()` / `this.skip()`,
 * or in `cond ? describe : describe.skip`. A condition may go through local
 * constants (`const E2E = process.env.X === '1'`), but not into functions: a
 * probe such as `ptySpawnAvailable()` asks whether the machine can run the
 * test, not whether someone opted in. String contents are never read, so a
 * fixture that mentions `skip:` is not a gate.
 */
export function collectEnvGates(sources: ReadonlyMap<string, string>): EnvGateUse[] {
  const uses: EnvGateUse[] = []
  for (const [path, text] of sources) {
    const kind = path.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
    const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, kind)

    const variablesIn = (root: ts.Node, seen: Set<ts.Node>): Set<string> => {
      const found = new Set<string>()
      const walk = (node: ts.Node): void => {
        const name = envReadName(node)
        if (name !== undefined) {
          found.add(name)
          return
        }
        if (ts.isIdentifier(node) && isValueReference(node) && !seen.has(node)) {
          const bound = constantInitializer(node)
          if (bound) {
            seen.add(node)
            for (const variable of variablesIn(bound, seen)) found.add(variable)
          }
        }
        ts.forEachChild(node, walk)
      }
      walk(root)
      return found
    }

    const variables = new Set<string>()
    const add = (condition: ts.Node): void => {
      for (const variable of variablesIn(condition, new Set())) variables.add(variable)
    }
    const visit = (node: ts.Node): void => {
      if (ts.isPropertyAssignment(node) && propertyName(node.name) === 'skip') add(node.initializer)
      if (ts.isShorthandPropertyAssignment(node) && node.name.text === 'skip') add(node.name)
      if (
        ts.isIfStatement(node) &&
        (containsSkipCall(node.thenStatement) ||
          (node.elseStatement !== undefined && containsSkipCall(node.elseStatement)))
      )
        add(node.expression)
      if (
        ts.isConditionalExpression(node) &&
        (isSkipMember(node.whenTrue) || isSkipMember(node.whenFalse))
      )
        add(node.condition)
      ts.forEachChild(node, visit)
    }
    visit(file)
    for (const variable of variables)
      if (!RUNNER_PROVIDED_VARIABLES.has(variable)) uses.push({ file: path, variable })
  }
  return uses.sort((a, b) => a.variable.localeCompare(b.variable) || a.file.localeCompare(b.file))
}

/** Not the `b` of `a.b`, nor a property or declaration name. */
function isValueReference(identifier: ts.Identifier): boolean {
  const parent = identifier.parent
  if (ts.isPropertyAccessExpression(parent) && parent.name === identifier) return false
  const named =
    ts.isPropertyAssignment(parent) ||
    ts.isVariableDeclaration(parent) ||
    ts.isParameter(parent) ||
    ts.isBindingElement(parent) ||
    ts.isFunctionDeclaration(parent) ||
    ts.isMethodDeclaration(parent) ||
    ts.isPropertyDeclaration(parent)
  return !(named && parent.name === identifier)
}

/**
 * The initializer of the variable `identifier` names, found by walking out
 * through enclosing blocks, or undefined when it names a parameter, a
 * function, an import or nothing local.
 */
function constantInitializer(identifier: ts.Identifier): ts.Expression | undefined {
  const name = identifier.text
  let scope: ts.Node = identifier
  do {
    scope = scope.parent
    if (
      ts.isFunctionLike(scope) &&
      scope.parameters.some((p) => ts.isIdentifier(p.name) && p.name.text === name)
    )
      return undefined
    if (!ts.isBlock(scope) && !ts.isSourceFile(scope) && !ts.isModuleBlock(scope)) continue
    for (const statement of scope.statements) {
      if (!ts.isVariableStatement(statement)) continue
      for (const declaration of statement.declarationList.declarations)
        if (ts.isIdentifier(declaration.name) && declaration.name.text === name)
          return declaration.initializer && !ts.isFunctionLike(declaration.initializer)
            ? declaration.initializer
            : undefined
    }
  } while (!ts.isSourceFile(scope))
  return undefined
}

function propertyName(name: ts.PropertyName): string | undefined {
  return ts.isIdentifier(name) || ts.isStringLiteralLike(name) ? name.text : undefined
}

/** A value that leaves an opt-in gate off: null, '', 0, '0', false or 'false'. */
function isOffValue(value: unknown): boolean {
  if (value === null || value === false || value === 0) return true
  return typeof value === 'string' && /^\s*(?:|0|false)\s*$/.test(value)
}

/** `if: false`, `if: 'false'` or `if: ${{ false }}`. */
function isLiteralFalse(condition: unknown): boolean {
  if (condition === false) return true
  if (typeof condition !== 'string') return false
  return /^\s*(?:\$\{\{\s*)?false(?:\s*\}\})?\s*$/.test(condition)
}

/** Inspect YAML run/env fields rather than workflow descriptions or comments. */
function workflowExecution(workflow: string): { runs: string[]; variables: Set<string> } {
  const runs: string[] = []
  const variables = new Set<string>()
  const record = z.record(z.string(), z.unknown())
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const child of value) visit(child)
      return
    }
    const parsed = record.safeParse(value)
    if (!parsed.success) return
    // A job or step that can never run establishes no coverage. Conditions on
    // inputs or vars cannot be evaluated here, so only a literal false is dropped.
    if (isLiteralFalse(parsed.data['if'])) return
    const env = record.safeParse(parsed.data['env'])
    // An empty, '0' or 'false' value does not opt a test in.
    if (env.success)
      for (const [name, value] of Object.entries(env.data))
        if (!isOffValue(value)) variables.add(name)
    const run = parsed.data['run']
    if (typeof run === 'string') runs.push(run)
    for (const child of Object.values(parsed.data)) visit(child)
  }
  try {
    visit(load(workflow))
  } catch {
    // A malformed workflow cannot establish coverage for a registry entry.
  }
  return { runs, variables }
}

/** Offsets that are outside shell quotes, comments and backslash escapes. */
function unquotedOffsets(code: string): Set<number> {
  const offsets = new Set<number>()
  let quote: "'" | '"' | null = null
  let comment = false
  let wordStarted = false
  const continuedLineStarts = new Set<number>()
  const heredocs: { delimiter: string; stripTabs: boolean }[] = []
  let arithmetic = 0
  for (let index = 0; index < code.length; index++) {
    const char = code.charAt(index)
    if (comment) {
      if (char !== '\n') continue
      comment = false
    }
    if (quote === null && char === '\n' && heredocs.length > 0) {
      // A heredoc body is input data, even when it contains shell-looking lines.
      // Recognize simple delimiters; refuse coverage for syntax we cannot prove.
      for (const heredoc of heredocs) {
        let start = index + 1
        let closed = false
        while (start < code.length) {
          const end = code.indexOf('\n', start)
          const stop = end === -1 ? code.length : end
          const line = code.slice(start, stop)
          if ((heredoc.stripTabs ? line.replace(/^\t+/, '') : line) === heredoc.delimiter) {
            index = stop
            closed = true
            break
          }
          start = stop + 1
        }
        if (!closed) return new Set()
      }
      heredocs.length = 0
      wordStarted = false
      continue
    }
    if (quote === null && code.startsWith('$((', index)) {
      arithmetic++
      offsets.add(index)
      index += 2
      wordStarted = true
      continue
    }
    if (quote === null && arithmetic > 0 && code.startsWith('))', index)) {
      arithmetic--
      index++
      wordStarted = true
      continue
    }
    // A here-string (`<<<`) and a shift inside `$(( ))` are not heredocs.
    if (
      quote === null &&
      (code.startsWith('<<<', index) || (arithmetic > 0 && code.startsWith('<<', index)))
    ) {
      offsets.add(index)
      index += code.startsWith('<<<', index) ? 2 : 1
      wordStarted = false
      continue
    }
    if (quote === null && code.startsWith('<<', index)) {
      const declaration = /^<<(-?)[\t ]*(?:'([^'\n]+)'|"([^"\n]+)"|([\w]+))(?=[\t ;&|\n]|$)/.exec(
        code.slice(index),
      )
      if (declaration === null) return new Set()
      heredocs.push({
        delimiter: declaration[2] ?? declaration[3] ?? declaration[4] ?? '',
        stripTabs: declaration[1] === '-',
      })
      index += declaration[0].length - 1
      wordStarted = true
      continue
    }
    if (char === '\\' && quote !== "'") {
      if (code.charAt(index + 1) === '\n') continuedLineStarts.add(index + 2)
      else wordStarted = true
      index++
      continue
    }
    if (quote !== null) {
      if (char === quote) quote = null
      continue
    }
    if (char === '#' && !wordStarted) {
      comment = true
      continue
    }
    if (!continuedLineStarts.has(index)) offsets.add(index)
    if (char === "'" || char === '"') {
      quote = char
      wordStarted = true
    } else {
      wordStarted = !/[\s;&|()<>]/.test(char)
    }
  }
  // Unterminated quoting cannot establish execution coverage.
  return quote === null && heredocs.length === 0 ? offsets : new Set()
}

const escapeRegExp = (value: string): string => value.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&')
const COMMAND_START = String.raw`(?:^[\t ]*|(?:&&|\|\||;)[\t ]*)(?:[A-Z_][A-Z0-9_]*=\S*[\t ]+)*`

function runsCommand(code: string, command: string): boolean {
  const offsets = unquotedOffsets(code)
  const expression = new RegExp(`${COMMAND_START}(?:${command})`, 'gm')
  return [...code.matchAll(expression)].some((match) => offsets.has(match.index))
}

/** The workflow sets an env key or starts a shell command with an assignment. */
export function workflowSetsVariable(workflow: string, variable: string): boolean {
  const { runs, variables } = workflowExecution(workflow)
  return (
    variables.has(variable) ||
    runs.some((run) => runsCommand(run, `(?:export[\\t ]+)?${escapeRegExp(variable)}=`))
  )
}

/** Match simple command starts, excluding operators inside quotes and comments. */
export function workflowRunsScript(workflow: string, script: string, command: string): boolean {
  const byName = `(?:npm run|pnpm run|pnpm) ${escapeRegExp(script)}(?![\\w:-])`
  const byCommand = `${escapeRegExp(command)}(?![\\w./-])`
  // A display wrapper still runs the script: `xvfb-run -a npm run validate:browser-tools`.
  const wrapper = String.raw`(?:xvfb-run(?:[\t ]+-\S+)*[\t ]+)?`
  return workflowExecution(workflow).runs.some((run) =>
    runsCommand(run, `${wrapper}(?:${byName}|${byCommand})`),
  )
}

export interface EnvGateInputs {
  /** Test files, by repository path. */
  sources: ReadonlyMap<string, string>
  /** Workflow files, by repository path. */
  workflows: ReadonlyMap<string, string>
  /** `package.json` scripts. */
  scripts: Readonly<Record<string, string>>
}

export function validateEnvGateRegistry(
  registry: EnvGateRegistry,
  inputs: EnvGateInputs,
): string[] {
  const errors: string[] = []
  const runsProblem = (
    label: string,
    entry: { workflows?: string[] | undefined; manual?: unknown },
  ): void => {
    if (!entry.workflows && !entry.manual)
      errors.push(`${label}: record the workflows that run it, or why it is manual and who owns it`)
  }

  const actual = new Map<string, Set<string>>()
  for (const use of collectEnvGates(inputs.sources)) {
    const files = actual.get(use.variable) ?? new Set<string>()
    files.add(use.file)
    actual.set(use.variable, files)
  }

  const recorded = new Map<string, EnvGateRegistry['gates'][number]>()
  for (const gate of registry.gates) {
    if (recorded.has(gate.variable)) errors.push(`${gate.variable}: recorded twice`)
    recorded.set(gate.variable, gate)
  }
  for (const [variable, files] of actual) {
    const gate = recorded.get(variable)
    if (!gate) {
      for (const file of files)
        errors.push(
          `${file}: skips tests on ${variable}, which tests/env-gates.json does not record. Run it in a workflow, or record it as manual with a reason and an owner.`,
        )
      continue
    }
    for (const file of files)
      if (!gate.files.includes(file))
        errors.push(`${file}: skips tests on ${variable}; add it to that gate's files`)
  }
  for (const gate of registry.gates) {
    const label = `gate ${gate.variable}`
    runsProblem(label, gate)
    const files = actual.get(gate.variable)
    for (const file of gate.files)
      if (!files?.has(file))
        errors.push(`${label}: ${file} no longer skips on it; remove it from the record`)
    for (const path of gate.workflows ?? []) {
      const workflow = inputs.workflows.get(path)
      if (workflow === undefined) errors.push(`${label}: ${path} does not exist`)
      else if (!workflowSetsVariable(workflow, gate.variable))
        errors.push(`${label}: ${path} no longer sets ${gate.variable}, so its tests skip there`)
    }
  }

  const scriptNames = Object.keys(inputs.scripts).filter((name) => TEST_LIKE_SCRIPT.test(name))
  const recordedScripts = new Map<string, EnvGateRegistry['scripts'][number]>()
  for (const entry of registry.scripts) {
    if (recordedScripts.has(entry.script)) errors.push(`script ${entry.script}: recorded twice`)
    recordedScripts.set(entry.script, entry)
  }
  for (const name of scriptNames)
    if (!recordedScripts.has(name))
      errors.push(
        `script ${name}: not recorded in tests/env-gates.json. Run it in a workflow, or record it as manual with a reason and an owner.`,
      )
  for (const entry of registry.scripts) {
    const label = `script ${entry.script}`
    runsProblem(label, entry)
    const command = inputs.scripts[entry.script]
    if (command === undefined) {
      errors.push(`${label}: no longer in package.json; remove it from the record`)
      continue
    }
    for (const path of entry.workflows ?? []) {
      const workflow = inputs.workflows.get(path)
      if (workflow === undefined) errors.push(`${label}: ${path} does not exist`)
      else if (!workflowRunsScript(workflow, entry.script, command))
        errors.push(`${label}: ${path} no longer runs it`)
    }
  }
  return errors
}
