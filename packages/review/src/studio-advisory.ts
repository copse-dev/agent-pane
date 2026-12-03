// One-shot, read-only shadow reviewer. Never publishes a forge review or status.
import { parseArgs } from 'node:util'
import { z } from 'zod'
import { HEADLESS_EXIT, type HeadlessExitCode } from '@copse/agent/headless-contract.ts'
import { errorMessage } from '@copse/std/errors.ts'
import { decodeWithSchema, safeJsonParse } from '@copse/std/safe-json.ts'
import { main, type CliIo } from './cli.ts'
import { probeLocalModel, requiredContextTokens } from './local-model-probe.ts'

const model = 'google/gemma-4-31b'
const lens = 'ux-sanity'
const baseUrl = 'http://127.0.0.1:1234/v1'
const budgetChars = 24_000
const minContext = requiredContextTokens(budgetChars)
const maxSteps = 24
const timeLimitMinutes = 8
const commit = /^[a-f0-9]{40}$/
const usage =
  'Usage: copse-review studio-advisory --base <40-character SHA> --head <40-character SHA>\nRead-only Gemma UX advisory; no PR attachments or screenshot inspection attestation.\n'

const reportShape = z.object({
  stage0: z.object({
    baseRef: z.string(),
    headCommit: z.string().nullable(),
    dirtyWorkingTree: z.literal(false),
    execution: z.object({ decision: z.object({ execute: z.literal(false) }) }),
  }),
  reviews: z.array(
    z.object({
      model: z.literal(model),
      lens: z.literal(lens),
      outcome: z.string(),
      stopReason: z.string(),
      completion: z.object({}).nullable(),
    }),
  ),
  findings: z.array(z.unknown()),
  verification: z.null(),
})
const decodeReport = decodeWithSchema(reportShape)

interface AdvisoryDependencies {
  readonly review?: typeof main
  readonly probe?: typeof probeLocalModel
}

export async function studioAdvisoryMain(
  args: readonly string[],
  io: CliIo,
  dependencies: AdvisoryDependencies = {},
): Promise<HeadlessExitCode> {
  let parsed
  try {
    parsed = parseArgs({
      args: [...args],
      options: { base: { type: 'string' }, head: { type: 'string' }, help: { type: 'boolean' } },
    }).values
  } catch (err) {
    io.stderr(`copse-review studio-advisory: ${errorMessage(err)}\n${usage}`)
    return HEADLESS_EXIT.USAGE
  }
  if (parsed.help) {
    io.stdout(usage)
    return HEADLESS_EXIT.SUCCESS
  }
  const { base, head } = parsed
  if (!base || !head || !commit.test(base) || !commit.test(head) || base === head) {
    io.stderr(usage)
    return HEADLESS_EXIT.USAGE
  }

  const envelope = {
    version: 1,
    kind: 'studio-ux-advisory',
    authoritative: false,
    screenshotCoverage: 'not-attested',
    model,
    lens,
    endpoint: baseUrl,
    requestedBase: base,
    requestedHead: head,
    budgetChars,
    maxSteps,
  }
  const emit = (payload: Record<string, unknown>): void => {
    io.stdout(`${JSON.stringify({ ...envelope, ...payload }, null, 2)}\n`)
  }
  const local = await (dependencies.probe ?? probeLocalModel)(
    { kind: 'lmstudio', baseUrl, apiKey: 'lm-studio' },
    model,
    { timeoutMs: 2_000 },
  )
  if (
    local.status !== 'found' ||
    !local.info.loaded ||
    (local.info.loadedContextLength ?? 0) < minContext
  ) {
    emit({
      status: 'unavailable',
      detail: `Run LM Studio on the Studio loopback and load ${model} with at least ${String(minContext)} context tokens; no hosted fallback was used.`,
      local,
    })
    return HEADLESS_EXIT.USAGE
  }

  let raw = ''
  const routeIo = {
    cwd: io.cwd,
    ...(io.signal === undefined ? {} : { signal: io.signal }),
    // Do not inherit a model URL, hosted key, or publication client.
    env: { PATH: io.env['PATH'], HOME: io.env['HOME'], TMPDIR: io.env['TMPDIR'] },
    stdout: (text: string): void => {
      raw += text
    },
    stderr: io.stderr,
  }
  let code: HeadlessExitCode
  try {
    code = await (dependencies.review ?? main)(
      [
        '--base',
        base,
        '--head',
        head,
        '--foreign',
        '--backend',
        'host',
        '--no-verify',
        '--provider',
        'lmstudio',
        '--base-url',
        baseUrl,
        '--model',
        model,
        '--lenses',
        lens,
        '--budget-chars',
        String(budgetChars),
        '--max-steps',
        String(maxSteps),
        '--min-context',
        String(minContext),
        '--time-limit',
        String(timeLimitMinutes),
        '--json',
        '-',
      ],
      routeIo,
    )
  } catch (err) {
    emit({ status: 'incomplete', detail: errorMessage(err), local: local.info })
    return HEADLESS_EXIT.FAILURE
  }

  const data = safeJsonParse(raw)
  const pinned = decodeReport(data)
  if (!pinned || pinned.stage0.baseRef !== base || pinned.stage0.headCommit !== head) {
    emit({
      status: 'incomplete',
      detail: 'No valid read-only report for the requested revisions.',
      local: local.info,
    })
    return code === HEADLESS_EXIT.CANCELLED ? code : HEADLESS_EXIT.FAILURE
  }
  const [review] = pinned.reviews
  // The core CLI returns APPROVAL_REQUIRED even for completed model reviews
  // when execution was intentionally refused. Judge completion from the report.
  const completed =
    pinned.reviews.length === 1 &&
    review?.outcome === 'completed' &&
    review.stopReason === 'end_turn' &&
    review.completion !== null
  emit({ status: completed ? 'completed' : 'incomplete', local: local.info, report: data })
  return completed ? HEADLESS_EXIT.SUCCESS : HEADLESS_EXIT.FAILURE
}
