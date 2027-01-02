import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { isDirectExecution } from './lib/direct-execution.mts'
import { LINT_SHARDS, shardEslintArgs, type LintShard } from './lib/lint-shards.mts'

/**
 * `eslint .`, run as the bounded shards in `lib/lint-shards.mts` so that no
 * single invocation holds every typed program at once. Together the shards lint
 * exactly the files `eslint .` would (`lib/lint-shards.test.ts`).
 *
 * `--shard=<index>` lints one shard only. `scripts/check-local.mts` runs the
 * shards that way, side by side, on a host with the memory for it.
 */
function selectedShards(argv: readonly string[]): readonly LintShard[] {
  const flag = argv.find((arg) => arg.startsWith('--shard='))
  if (flag === undefined) return LINT_SHARDS
  const shard = LINT_SHARDS[Number(flag.slice('--shard='.length))]
  if (shard === undefined || !/^--shard=\d+$/.test(flag)) {
    console.error(`[lint] ${flag}: expected an index below ${String(LINT_SHARDS.length)}`)
    process.exit(2)
  }
  return [shard]
}

function main(): void {
  const root = resolve('.')
  const eslintCli = resolve('node_modules/eslint/bin/eslint.js')
  const argv = process.argv.slice(2)
  const forwardedArgs = argv.filter((arg) => !arg.startsWith('--shard='))
  for (const shard of selectedShards(argv)) {
    console.log(`[lint] ${shard.label}`)
    const args = [eslintCli, ...forwardedArgs, ...shardEslintArgs(shard, root)]
    const result = spawnSync(process.execPath, args, { stdio: 'inherit' })
    if (result.error) throw result.error
    if (result.status !== 0) process.exit(result.status ?? 1)
  }
}

if (isDirectExecution(import.meta.url, 'run-lint')) main()
