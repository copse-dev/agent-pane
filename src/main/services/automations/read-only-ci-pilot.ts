import type { BranchCiAutomation } from '@shared/types'
import { decodeWithSchema, safeJsonParse } from '@shared/safe-json.ts'
import { Agent, fetch as directFetch } from 'undici'
import { z } from 'zod'
import { runGh } from '../github/gh-service.ts'

export const READ_ONLY_CI_PROMPT = '@copse/read-only-ci-v1'
const RESERVED_PREFIX = '@copse/read-only-ci'
const LOOPBACK = 'http://127.0.0.1:18160/v1/chat/completions'
const MODEL = 'glimmer_1_5'
// Never inherit a global dispatcher or an HTTP proxy for the local model request.
const DIRECT_MODEL_DISPATCHER = new Agent({ keepAliveTimeout: 1_000 })

const targetsSchema = z
  .array(
    z
      .object({
        slug: z
          .string()
          .max(160)
          .regex(/^[a-z0-9](?:[a-z0-9-]{0,38})\/[a-z0-9_][a-z0-9_.-]{0,99}$/i),
        workflow: z.string().regex(/^\.github\/workflows\/[a-z0-9_-]{1,80}\.ya?ml$/i),
      })
      .strict(),
  )
  .min(1)
  .max(4)
type RepositoryTarget = z.infer<typeof targetsSchema>[number]
export type ReadOnlyCiTargets = readonly RepositoryTarget[]

/** Launch configuration only. Nothing configured defaults to no repositories. */
export function readOnlyCiTargets(raw: string | undefined): ReadOnlyCiTargets {
  if (!raw || raw.length > 2048) return []
  const targets = safeJsonParse(raw, decodeWithSchema(targetsSchema))
  if (!targets) return []
  const slugs = new Set(targets.map(({ slug }) => slug.toLowerCase()))
  return slugs.size === targets.length ? targets : []
}

function repositoryConfig(
  repository: string,
  targets: ReadOnlyCiTargets,
): RepositoryTarget | undefined {
  return targets.find(({ slug }) => `github.com/${slug.toLowerCase()}` === repository.toLowerCase())
}

export function isReadOnlyCiPrompt(prompt: string): boolean {
  return prompt.trimStart().startsWith(RESERVED_PREFIX)
}

export function requireReadOnlyCiPilot(
  definition: Pick<BranchCiAutomation, 'prompt' | 'trigger'>,
  targets: ReadOnlyCiTargets,
): void {
  if (!isReadOnlyCiPrompt(definition.prompt)) return
  const trigger = definition.trigger
  if (
    definition.prompt.trim() !== READ_ONLY_CI_PROMPT ||
    trigger.kind !== 'github-ci-failed' ||
    trigger.branch !== 'main' ||
    trigger.pullRequest !== undefined ||
    !repositoryConfig(trigger.repository, targets)
  )
    throw new Error(
      'The read-only CI pilot requires explicit Studio opt-in and an allowlisted main branch',
    )
}

const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER)
const sha = z.string().regex(/^[a-f0-9]{40}$/i)
const boundedText = z.string().max(200)
const activeRunSchema = z.object({
  id,
  run_attempt: id,
  path: boundedText,
  event: boundedText,
  head_branch: boundedText,
  head_sha: sha,
  status: boundedText,
  conclusion: boundedText.nullable(),
})
const jobsSchema = z.object({
  total_count: z.number().int().nonnegative(),
  jobs: z.array(z.object({ id, name: boundedText, conclusion: boundedText.nullable() })).max(100),
})

const knownJobs = [
  'Pinned Linux verification',
  'Pinned Linux certificates',
  'Quick checks',
  'precheck',
  'check',
  'test',
  'lint',
  'build',
  'e2e burn-in',
  'screenshot-baselines',
  'screenshot-artifacts',
  'e2e',
] as const

const kinds = [
  'job-timeout',
  'dependency-timeout',
  'test-failed',
  'format-failed',
  'compile-failed',
  'job-failed',
] as const
const guidance = {
  'job-timeout': {
    cause: 'GitHub marked the job as timed out.',
    next: 'Open the job and check its duration and the last completed step before retrying.',
  },
  'job-failed': {
    cause: 'GitHub marked the job as failed. No supported diagnostic was identified.',
    next: 'Open the job and inspect the first failed step.',
  },
  'dependency-timeout': {
    cause: 'The job logged a dependency download or connection timeout.',
    next: 'Check the pinned dependency is reachable, then retry only the failed job on the same commit.',
  },
  'test-failed': {
    cause: 'The job logged a failed test or assertion.',
    next: 'Open the failed step, find the first named failure, and run that test in isolation.',
  },
  'format-failed': {
    cause: 'The job logged a formatting check failure.',
    next: 'Run the matching formatter check on the changed files before rerunning CI.',
  },
  'compile-failed': {
    cause: 'The job logged a compilation or type-checking failure.',
    next: 'Open the first compiler diagnostic and rerun the same build or type check locally.',
  },
} satisfies Record<(typeof kinds)[number], { cause: string; next: string }>

const diagnosisSchema = z
  .object({ jobId: id, job: z.enum([...knownJobs, 'CI job']), kind: z.enum(kinds) })
  .strict()
type Diagnosis = z.infer<typeof diagnosisSchema>
type InspectionOptions = {
  readonly rankWithModel?: boolean
  readonly fetcher?: typeof directFetch
}
const requestSchema = z.object({ runId: id, attempt: id, headSha: sha })
type Request = z.infer<typeof requestSchema>
const modelResponseSchema = z.object({
  choices: z.tuple([
    z.object({
      finish_reason: z.literal('stop'),
      message: z.object({ content: z.string().max(256), tool_calls: z.null().optional() }),
    }),
  ]),
})
const selectionSchema = z.object({ choice: z.number().int().nonnegative().nullable() }).strict()

function classify(log: string): Diagnosis['kind'] | null {
  // Raw logs never appear in model requests or transcripts. Restrict the classifier to
  // ordinary build/test diagnostics, and strip ANSI before inspecting bounded text.
  const body = log.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
  if (
    /(?:download|fetch|dependency)[^\n]{0,160}(?:request timeout|connection timed out|failed to connect)/i.test(
      body,
    ) ||
    /failed to connect to (?:github\.com|registry\.npmjs\.org) port 443/i.test(body)
  )
    return 'dependency-timeout'
  if (
    /\btest result:\s*FAILED\b|\bAssertionError(?:\s*[:[]|\b)|\bSpec Files:[^\n]*\bfailed\b/i.test(
      body,
    )
  )
    return 'test-failed'
  if (/\bformat(?:ting)? check failed\b|\bcode style issues found\b/i.test(body))
    return 'format-failed'
  if (/\berror\[E\d{4}\]:|\berror TS\d{4}:|\berror: could not compile\b/i.test(body))
    return 'compile-failed'
  return null
}

async function modelChoice(
  candidates: readonly Diagnosis[],
  fetcher: typeof directFetch,
): Promise<number | null> {
  const response = await fetcher(LOOPBACK, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    redirect: 'error',
    dispatcher: DIRECT_MODEL_DISPATCHER,
    signal: AbortSignal.timeout(35_000),
    body: JSON.stringify({
      model: MODEL,
      temperature: 0,
      max_tokens: 160,
      reasoning_effort: 'low',
      messages: [
        {
          role: 'system',
          content:
            'Choose the earliest actionable CI diagnostic, preferring a dependency failure over downstream symptoms. Return just JSON {"choice":0} with a zero-based index, or {"choice":null} if none. No tools.',
        },
        {
          role: 'user',
          content: JSON.stringify(candidates.map(({ job, kind }) => ({ job, kind }))),
        },
      ],
    }),
  })
  if (!response.ok || !response.body) throw new Error('Local CI pilot model unavailable')
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let total = 0
  let body = ''
  try {
    for (;;) {
      const part = await reader.read()
      if (part.done) break
      const value: unknown = part.value
      if (!(value instanceof Uint8Array)) throw new Error('Invalid local CI pilot model stream')
      total += value.byteLength
      if (total > 16_384) throw new Error('Local CI pilot model response too large')
      body += decoder.decode(value, { stream: true })
    }
    body += decoder.decode()
  } finally {
    await reader.cancel().catch(() => {})
  }
  const parsed = safeJsonParse(body, decodeWithSchema(modelResponseSchema))
  const choice =
    parsed && safeJsonParse(parsed.choices[0].message.content, decodeWithSchema(selectionSchema))
  if (!choice || (choice.choice !== null && choice.choice >= candidates.length))
    throw new Error('Local CI pilot model returned an invalid selection')
  return choice.choice
}

export async function inspectReadOnlyCiRun(
  root: string,
  repository: string,
  request: Request,
  targets: ReadOnlyCiTargets,
  gh: typeof runGh = runGh,
  options: InspectionOptions = {},
): Promise<Diagnosis | null> {
  const config = repositoryConfig(repository, targets)
  const checked = requestSchema.safeParse(request)
  if (!config || !checked.success) return null
  const { runId, attempt, headSha } = checked.data
  const base = `repos/${config.slug}/actions/runs/${String(runId)}`
  const read = async (path: string, fields: string): Promise<string> => {
    const result = await gh(
      ['api', '--method', 'GET', path, '--hostname', 'github.com', '--jq', fields],
      {
        cwd: root,
        timeout_ms: 12_000,
        stdoutMaxBytes: 65_536,
      },
    )
    if (result.code !== 0) throw new Error('Read-only GitHub CI request failed')
    return result.stdout
  }
  // First verify the latest attempt itself; an earlier failure cannot authorize a job read.
  const current = async (): Promise<boolean> => {
    const run = safeJsonParse(
      await read(base, '{id,run_attempt,path,event,head_branch,head_sha,status,conclusion}'),
      decodeWithSchema(activeRunSchema),
    )
    if (!run) throw new Error('GitHub returned invalid CI run metadata')
    return (
      run.id === runId &&
      run.run_attempt === attempt &&
      run.head_sha === headSha &&
      run.head_branch === 'main' &&
      run.event === 'push' &&
      run.path === config.workflow &&
      run.status === 'completed' &&
      (run.conclusion === 'failure' || run.conclusion === 'timed_out')
    )
  }
  if (!(await current())) return null
  const jobs = safeJsonParse(
    await read(
      `${base}/attempts/${String(attempt)}/jobs?per_page=100`,
      '{total_count,jobs:[.jobs[]|{id,name,conclusion}]}',
    ),
    decodeWithSchema(jobsSchema),
  )
  if (!jobs || jobs.total_count !== jobs.jobs.length)
    throw new Error('GitHub returned incomplete CI job metadata')
  const choices: Diagnosis[] = []
  let logsRead = 0
  let fallback: Diagnosis | undefined
  for (const job of [...jobs.jobs].sort((a, b) => a.id - b.id)) {
    if (job.conclusion !== 'failure' && job.conclusion !== 'timed_out') continue
    const name = knownJobs.find(
      (known) => known === job.name || (known === 'e2e' && /^e2e \([1-9][0-9]?\)$/.test(job.name)),
    )
    const label = name ?? 'CI job'
    if (job.conclusion === 'timed_out') {
      choices.push({ jobId: job.id, job: label, kind: 'job-timeout' })
      continue
    }
    fallback ??= { jobId: job.id, job: label, kind: 'job-failed' }
    if (!name || logsRead >= 5 || choices.length >= 3) continue
    logsRead++
    const log = await gh(
      [
        'run',
        'view',
        '--attempt',
        String(attempt),
        '--job',
        String(job.id),
        '--log-failed',
        '--repo',
        `github.com/${config.slug}`,
      ],
      { cwd: root, timeout_ms: 15_000, stdoutMaxBytes: 96_000 },
    )
    const kind = log.code === 0 ? classify(log.stdout) : null
    if (kind) choices.push({ jobId: job.id, job: name, kind })
  }
  // Rank verified structured timeouts first. Explicitly opt in to a model only for
  // genuinely ambiguous log diagnoses. An unavailable model cannot suppress the report.
  const firstTimeout = choices.find(({ kind }) => kind === 'job-timeout')
  const logChoices = choices.filter(({ kind }) => kind !== 'job-timeout')
  let selected =
    firstTimeout ??
    logChoices.find(({ kind }) => kind === 'dependency-timeout') ??
    logChoices[0] ??
    fallback
  if (!firstTimeout && options.rankWithModel === true && logChoices.length > 1) {
    const index = await modelChoice(logChoices, options.fetcher ?? directFetch).catch(() => null)
    if (index !== null) selected = logChoices[index] ?? selected
  }
  if (!selected || !(await current())) return null
  return selected
}

export function readOnlyCiReport(
  repository: string,
  runId: number,
  evidence: unknown,
  targets: ReadOnlyCiTargets,
): string | null {
  const config = repositoryConfig(repository, targets)
  const checked = diagnosisSchema.safeParse(evidence)
  if (!config || !id.safeParse(runId).success || !checked.success) return null
  const { jobId, job, kind } = checked.data
  const { cause, next } = guidance[kind]
  return `**CI needs attention:** [${job}](https://github.com/${config.slug}/actions/runs/${String(runId)}/job/${String(jobId)})\n\n${cause}\n\n**Next step:** ${next}`
}
