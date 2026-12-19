import { execFileSync } from 'node:child_process'
import { globSync, readFileSync } from 'node:fs'
import { packageScripts } from './check-local.mts'
import { envGateRegistrySchema, validateEnvGateRegistry } from './lib/env-gates.mts'
import { decodeWithSchema, safeJsonParse } from './lib/safe-json.mts'

// Every env-gated test and every test-like `package.json` script either runs
// in a named workflow or is recorded as manual with a reason and an owner
// (#4387). See scripts/lib/env-gates.mts.
const REGISTRY = 'tests/env-gates.json'

const read = (path: string): [string, string] => [path, readFileSync(path, 'utf8')]
const testFiles = execFileSync(
  'git',
  [
    'ls-files',
    '--cached',
    '--others',
    '--exclude-standard',
    '*.test.ts',
    '*.test.mts',
    '*.test.tsx',
    '*.e2e.ts',
  ],
  { encoding: 'utf8' },
)
  .split('\n')
  .filter(Boolean)
const sources = new Map(testFiles.map(read))
const workflows = new Map(globSync('.github/workflows/*.{yml,yaml}').map(read))
const registry = safeJsonParse(
  readFileSync(REGISTRY, 'utf8'),
  decodeWithSchema(envGateRegistrySchema),
)
if (!registry)
  throw new Error(`Invalid ${REGISTRY}; see envGateRegistrySchema in scripts/lib/env-gates.mts.`)

const errors = validateEnvGateRegistry(registry, {
  sources,
  workflows,
  scripts: packageScripts(),
})
for (const error of errors) console.error(`check-env-gates: ${error}`)
const manual = [...registry.gates, ...registry.scripts].filter((entry) => !entry.workflows).length
console.log(
  `check-env-gates: ${String(registry.gates.length)} env gates, ${String(registry.scripts.length)} test-like scripts, ${String(manual)} manual only. Manual is not the same as covered.`,
)
if (errors.length > 0) process.exitCode = 1
