import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { hostname, platform, release, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { PROTOCOL_VERSION } from '@agentclientprotocol/sdk/unstable'
import { KNOWN_ACP_AGENTS } from '../src/shared/acp-known-agents.ts'
import {
  probeAgentCapabilities,
  type AcpCapabilityReport,
} from '../src/main/services/acp/acp-capability-probe.ts'
import {
  buildMatrixJson,
  renderMatrixMarkdown,
} from '../src/main/services/acp/acp-support-matrix.ts'
import { probeAgentContinuity } from '../src/main/services/acp/acp-continuity-probe.ts'

/**
 * Tier-1 ACP eval runner (`npm run probe:acp`): probe the installed known ACP
 * agents (Claude, Codex, Cursor, Gemini, …), then write a Markdown support
 * matrix and a JSON snapshot and echo the matrix. No prompt is sent — this
 * records what each agent+adapter negotiates at connect time.
 *
 * Flags:
 *   --agent <id>   Probe only this catalog agent (repeatable). Default: all installed.
 *   --all          Also attempt agents not found on PATH (they show as failed).
 *   --out <path>   Basename for outputs; writes <path>.md and <path>.json.
 *                  Default: docs/acp-support-matrix
 *   --no-write     Print only; don't write files.
 *   --settle <ms>  Post-connect update drain window (default 750).
 *   --protocol <n> Protocol version to request in initialize (default: SDK's v1).
 *                  The forward hook for ACP v2 — see docs/acp-v2-readiness.md.
 *   --continuity   Also run the Tier-2 session-continuity trials (restart the
 *                  agent, reattach with session/load and session/resume, in the
 *                  same and in a different cwd). SPENDS MODEL TOKENS — a few
 *                  short prompts per trial. See acp-continuity-probe.ts.
 *   --model <id>=<substring>
 *                  Run that agent's continuity trials on the model whose name
 *                  contains <substring> (repeatable), instead of its default.
 */

const run = promisify(execFile)

interface Args {
  agents: string[]
  all: boolean
  out: string
  write: boolean
  settleMs: number
  protocolVersion: number | undefined
  continuity: boolean
  models: Map<string, string>
}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    agents: [],
    all: false,
    out: 'docs/acp-support-matrix',
    write: true,
    settleMs: 750,
    protocolVersion: undefined,
    continuity: false,
    models: new Map(),
  }
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]
    if (flag === '--agent') args.agents.push(argv[++i] ?? '')
    else if (flag === '--all') args.all = true
    else if (flag === '--no-write') args.write = false
    else if (flag === '--out') args.out = argv[++i] ?? args.out
    else if (flag === '--settle') args.settleMs = Number(argv[++i] ?? args.settleMs)
    else if (flag === '--protocol') args.protocolVersion = Number(argv[++i])
    else if (flag === '--continuity') args.continuity = true
    else if (flag === '--model') {
      const [id, model] = (argv[++i] ?? '').split('=', 2)
      if (id && model) args.models.set(id, model)
    }
  }
  args.agents = args.agents.filter(Boolean)
  return args
}

async function resolveOnPath(command: string): Promise<string | null> {
  const finder = process.platform === 'win32' ? 'where' : 'which'
  try {
    const { stdout } = await run(finder, [command], { timeout: 4000 })
    const first = stdout.split(/\r?\n/).find((line) => line.trim().length > 0)
    return first ? first.trim() : null
  } catch {
    return null
  }
}

/** Build the env overlay for an agent from its declared env hints, if set. */
function envFor(envHints: readonly string[] | undefined): Record<string, string> | undefined {
  if (!envHints || envHints.length === 0) return undefined
  const env: Record<string, string> = {}
  for (const name of envHints) {
    const value = process.env[name]
    if (value) env[name] = value
  }
  return Object.keys(env).length > 0 ? env : undefined
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  if (args.protocolVersion === 2 && (!args.agents.length || args.continuity)) {
    throw new Error(
      'Preview requires explicit --agent selections and does not support --continuity',
    )
  }
  const cwd = process.cwd()

  const catalog = args.agents.length
    ? KNOWN_ACP_AGENTS.filter((a) => args.agents.includes(a.id))
    : KNOWN_ACP_AGENTS

  if (args.agents.length) {
    const unknown = args.agents.filter((id) => !KNOWN_ACP_AGENTS.some((a) => a.id === id))
    if (unknown.length) {
      console.warn(`Unknown agent id(s), skipping: ${unknown.join(', ')}`)
    }
  }

  const targets = await Promise.all(
    catalog.map(async (agent) => ({ agent, path: await resolveOnPath(agent.command) })),
  )

  const toProbe = args.all ? targets : targets.filter((t) => t.path !== null)

  if (toProbe.length === 0) {
    console.log('No known ACP agents found on PATH. Install one (see `npm run detect:acp`),')
    console.log('or pass --all to record them as unavailable in the matrix.')
    return
  }

  console.log(
    `Probing ${String(toProbe.length)} agent(s): ${toProbe.map((t) => t.agent.id).join(', ')}\n`,
  )

  const reports: AcpCapabilityReport[] = []
  for (const { agent, path } of toProbe) {
    process.stdout.write(`  ${agent.title} … `)
    if (path === null) {
      reports.push({
        agentId: agent.id,
        title: agent.title,
        command: agent.command,
        args: agent.args,
        requestedProtocolVersion: args.protocolVersion ?? PROTOCOL_VERSION,
        ok: false,
        error: 'not installed (not on PATH)',
      })
      console.log('not installed')
      continue
    }
    const env = envFor(agent.envHints)
    const report = await probeAgentCapabilities(
      {
        agentId: agent.id,
        title: agent.title,
        command: agent.command,
        args: agent.args,
        ...(env ? { env } : {}),
        cwd,
      },
      {
        settleMs: args.settleMs,
        ...(args.protocolVersion !== undefined ? { protocolVersion: args.protocolVersion } : {}),
      },
    )
    console.log(report.ok ? 'ok' : `failed (${report.error ?? 'unknown'})`)
    if (args.continuity && report.ok) {
      process.stdout.write(`  ${agent.title} continuity trials … `)
      // Two throwaway directories: the session is created in the first and
      // reattached from the second, as a thread moving into a worktree would.
      const base = await mkdtemp(join(tmpdir(), 'copse-acp-continuity-'))
      const originCwd = join(base, 'origin')
      const otherCwd = join(base, 'worktree')
      await mkdir(originCwd)
      await mkdir(otherCwd)
      try {
        const model = args.models.get(agent.id)
        const continuity = await probeAgentContinuity(
          {
            agentId: agent.id,
            title: agent.title,
            command: agent.command,
            args: agent.args,
            ...(env ? { env } : {}),
            originCwd,
            otherCwd,
          },
          model ? { model } : {},
        )
        report.continuity = continuity.ok ? continuity.snapshot : { error: continuity.error }
        console.log(
          continuity.ok
            ? continuity.snapshot.trials
                .map((trial) => `${trial.method}/${trial.cwd}=${trial.outcome}`)
                .join(' ')
            : `failed (${continuity.error})`,
        )
      } finally {
        await rm(base, { recursive: true, force: true })
      }
    }
    reports.push(report)
  }

  const meta = {
    probedAt: new Date().toISOString(),
    host: `${platform()} ${release()} (${hostname()})`,
  }
  const markdown = renderMatrixMarkdown(reports, meta)
  const json = buildMatrixJson(reports, meta)

  console.log(`\n${markdown}`)

  if (args.write) {
    const mdPath = resolve(cwd, `${args.out}.md`)
    const jsonPath = resolve(cwd, `${args.out}.json`)
    await mkdir(dirname(mdPath), { recursive: true })
    await writeFile(mdPath, markdown, 'utf-8')
    await writeFile(jsonPath, `${JSON.stringify(json, null, 2)}\n`, 'utf-8')
    console.log(`Wrote ${args.out}.md and ${args.out}.json`)
  }
}

if (require.main === module) {
  main().catch((err: unknown) => {
    console.error(err)
    process.exit(1)
  })
}
