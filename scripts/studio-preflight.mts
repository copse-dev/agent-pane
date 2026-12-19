import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import ts from 'typescript'
import { isDirectExecution } from './lib/direct-execution.mts'
import { safeJsonParse } from './lib/safe-json.mts'
import { listCiSpecs, SHARD_WEIGHTS_FILE, type OracleFiles } from './test-oracle.mts'

const OID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u
const BLOB_ROW = /^(100644|100755) blob ([a-f0-9]+)\t([^\0]+)$/u
const MAX_BYTES = 64 * 1024 * 1024
const TIMEOUT = 15_000
// Exact commit evidence is local-only, including when the object store is a partial clone.
const LOCAL_GIT_ENV = { ...process.env, GIT_NO_LAZY_FETCH: '1' }

function git(repo: string, args: string[], input?: string): Buffer {
  return execFileSync('git', ['--no-replace-objects', '-C', repo, ...args], {
    input,
    env: LOCAL_GIT_ENV,
    maxBuffer: MAX_BYTES,
    timeout: TIMEOUT,
  })
}

function assertRefreshedCommits(repo: string, base: string, head: string): void {
  for (const [label, value] of [
    ['base', base],
    ['head', head],
  ] as const) {
    if (
      !value ||
      !OID.test(value) ||
      git(repo, ['cat-file', '-t', value]).toString().trim() !== 'commit'
    )
      throw new Error(`Expected a full, locally available ${label} commit ID`)
  }
  const ancestor = spawnSync(
    'git',
    ['--no-replace-objects', '-C', repo, 'merge-base', '--is-ancestor', base, head],
    {
      env: LOCAL_GIT_ENV,
      encoding: 'utf8',
      timeout: TIMEOUT,
    },
  )
  if (ancestor.error || ancestor.status === null || ancestor.status > 1)
    throw new Error('Could not verify the base/candidate relationship')
  if (ancestor.status !== 0)
    throw new Error('Base is not an ancestor of candidate; refresh against the exact target first')
}

function committedFiles(repo: string, oid: string, root: string): string[] {
  return git(repo, ['ls-tree', '-r', '-z', '--name-only', oid, '--', root])
    .toString('utf8')
    .split('\0')
    .filter(Boolean)
}

function view(repo: string, oid: string): OracleFiles {
  return {
    paths: (root) => committedFiles(repo, oid, root),
    read: (path) => git(repo, ['show', `${oid}:${path}`]).toString('utf8'),
    exists: (path) =>
      spawnSync('git', ['--no-replace-objects', '-C', repo, 'cat-file', '-e', `${oid}:${path}`], {
        env: LOCAL_GIT_ENV,
        timeout: TIMEOUT,
        stdio: 'ignore',
      }).status === 0,
  }
}

type Inventory = {
  newMissing: string[]
  missingBefore: number
  missingAfter: number
}

function weightNames(text: string): Set<string> {
  const names = safeJsonParse(text, (value) => {
    if (typeof value !== 'object' || value === null || !('seconds' in value)) return null
    const { seconds } = value
    if (typeof seconds !== 'object' || seconds === null || Array.isArray(seconds)) return null
    for (const amount of Object.values(seconds)) {
      if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0) return null
    }
    return new Set(Object.keys(seconds))
  })
  if (!names) throw new Error(`${SHARD_WEIGHTS_FILE} is invalid; duration evidence unavailable`)
  return names
}

export function inspectInventory(repo: string, base: string, head: string): Inventory {
  assertRefreshedCommits(repo, base, head)
  const previous = view(repo, base)
  const candidate = view(repo, head)
  const previousWeights = weightNames(previous.read(SHARD_WEIGHTS_FILE))
  const candidateWeights = weightNames(candidate.read(SHARD_WEIGHTS_FILE))
  const before = listCiSpecs(previous)
  const old = new Set(before)
  const after = listCiSpecs(candidate)
  const missing = after.filter((path) => !candidateWeights.has(path))
  return {
    newMissing: missing.filter((path) => !old.has(path)),
    missingBefore: before.filter((path) => !previousWeights.has(path)).length,
    missingAfter: missing.length,
  }
}

function senderAuditSources(repo: string, head: string, directory: string): void {
  const entries = git(repo, ['ls-tree', '-r', '-z', head, '--', 'src/main'])
    .toString('utf8')
    .split('\0')
    .filter((entry) => entry.endsWith('.ts'))
    .map((entry) => {
      const match = BLOB_ROW.exec(entry)
      const hash = match?.[2]
      const path = match?.[3]
      if (
        !hash ||
        !OID.test(hash) ||
        !path ||
        !path.startsWith('src/main/') ||
        path.split('/').some((component) => !component || component === '.' || component === '..')
      )
        throw new Error('Sender audit source is not a regular in-tree TypeScript file')
      return { hash, path }
    })
  if (!entries.length) throw new Error('No committed sender-audit sources')
  const batches = git(
    repo,
    ['cat-file', '--batch'],
    entries.map(({ hash }) => hash + '\n').join(''),
  )
  let offset = 0
  for (const { hash, path } of entries) {
    const end = batches.indexOf(10, offset)
    if (end < 0) throw new Error('Truncated Git blob response')
    const [actual, type, size] = batches.toString('ascii', offset, end).split(' ')
    const bytes = Number(size)
    const bodyEnd = end + 1 + bytes
    if (
      actual !== hash ||
      type !== 'blob' ||
      !Number.isSafeInteger(bytes) ||
      bytes < 0 ||
      batches[bodyEnd] !== 10
    )
      throw new Error('Unexpected Git blob response')
    const file = join(directory, path)
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    writeFileSync(file, batches.subarray(end + 1, bodyEnd), { mode: 0o600, flag: 'wx' })
    offset = bodyEnd + 1
  }
  if (offset !== batches.length) throw new Error('Unexpected trailing Git blob response')
}

function compileTrustedSenderAudit(directory: string): string {
  const source = fileURLToPath(new URL('./ipc-sender-checks.test.ts', import.meta.url))
  const compiled = ts.transpileModule(readFileSync(source, 'utf8'), {
    fileName: source,
    compilerOptions: {
      esModuleInterop: true,
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
    reportDiagnostics: true,
  })
  if (compiled.diagnostics?.some(({ category }) => category === ts.DiagnosticCategory.Error))
    throw new Error('Could not compile the existing trusted sender audit')

  // The repository is a CommonJS package. Transpile only the installed audit
  // and resolve its imports from its trusted location, not the candidate tree.
  const runner = join(directory, 'trusted-sender-audit.cjs')
  const body =
    '(function (require) {\n' +
    compiled.outputText +
    "\n})(require('node:module').createRequire(" +
    JSON.stringify(source) +
    '))\n'
  writeFileSync(runner, body, { mode: 0o600, flag: 'wx' })
  return runner
}

export function auditSenders(repo: string, head: string): { ok: boolean; output: string } {
  if (!OID.test(head)) throw new Error('Expected a full candidate commit ID')
  const directory = mkdtempSync(join(tmpdir(), 'copse-sender-audit-'))
  try {
    senderAuditSources(repo, head, directory)
    // Only this tool's installed audit executes. Candidate TypeScript is data read
    // from this private directory; dependencies resolve beside the trusted audit.
    const runner = compileTrustedSenderAudit(directory)
    const env = { ...process.env }
    delete env['NODE_TEST_CONTEXT']
    const audited = spawnSync(process.execPath, ['--test', '--test-reporter=tap', runner], {
      env,
      cwd: directory,
      encoding: 'utf8',
      timeout: TIMEOUT,
      maxBuffer: MAX_BYTES,
    })
    if (audited.error || audited.status === null)
      throw new Error('Existing sender audit could not finish')
    if (audited.status === 0 && !/^# tests [1-9]\d*$/mu.test(audited.stdout))
      throw new Error('Existing sender audit ran no tests')
    return { ok: audited.status === 0, output: audited.stdout + audited.stderr }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

function main(): void {
  const { values } = parseArgs({
    options: {
      repo: { type: 'string', default: process.cwd() },
      base: { type: 'string' },
      head: { type: 'string' },
      'sender-audit': { type: 'boolean', default: false },
    },
  })
  if (!values.base || !values.head)
    throw new Error(
      'Usage: node scripts/studio-preflight.mts --base <full SHA> --head <full SHA> [--repo <path>] [--sender-audit]',
    )
  const repo = resolve(values.repo)
  const inventory = inspectInventory(repo, values.base, values.head)
  const sender = values['sender-audit'] ? auditSenders(repo, values.head) : null
  console.log(
    JSON.stringify(
      {
        base: values.base,
        head: values.head,
        ...inventory,
        sender: sender ? (sender.ok ? 'passed' : 'failed') : 'not-run',
        advisory: true,
      },
      null,
      2,
    ),
  )
  if (sender && !sender.ok) console.error(sender.output)
  if (inventory.newMissing.length || sender?.ok === false) process.exitCode = 1
}

if (isDirectExecution(import.meta.url, 'studio-preflight')) {
  try {
    main()
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 2
  }
}
