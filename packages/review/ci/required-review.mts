import { execFileSync } from 'node:child_process'
import { appendFile, readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'
import { safeJsonParse, decodeWithSchema } from '@copse/std/safe-json.ts'
import { findingSchema } from '../src/finding.ts'
import { decodeActionRequest } from './action-policy.mts'
import { uxDiffPriority, uxReviewSignals, type UxReviewSignal } from '../src/ux-review-signals.ts'
import { splitDiff } from '../src/context.ts'

export function uxReviewSignalsFromPatch(patch: string): UxReviewSignal[] {
  return uxReviewSignals(splitDiff(patch))
}

const reportSchema = z.object({
  version: z.literal(2),
  stage0: z.object({ headCommit: z.string(), dirtyWorkingTree: z.literal(false) }),
  reviews: z.array(
    z.object({
      lens: z.string(),
      model: z.string(),
      outcome: z.literal('completed'),
      stopReason: z.literal('end_turn'),
      completion: z.object({
        checked: z.string().trim().min(1),
        productTradeoff: z.string().trim().min(12).max(800).optional(),
      }),
    }),
  ),
  models: z.array(z.object({ role: z.string(), model: z.string(), provider: z.string() })),
  context: z.object({ dropped: z.array(z.object({ path: z.string(), reason: z.string() })) }),
  findings: z.array(findingSchema),
  appendix: z.array(findingSchema),
})

/** Accept only a completed model review of the authorized commit. UX findings are
 * often established by tracing the flow, not by writing an executable reproducer. */
export function requiredReviewVerdict(
  text: string,
  head: string,
  patch = '',
): 'pass' | 'blocked' | 'incomplete' | 'needs-decision' {
  const report = safeJsonParse(text, decodeWithSchema(reportSchema))
  const actualModels = report?.models.filter(
    (route) => route.role === 'reviewer' && route.provider !== 'mock',
  )
  if (
    report === null ||
    report.stage0.headCommit !== head ||
    report.models.some((route) => route.provider === 'mock') ||
    !report.reviews.every((run) => actualModels?.some((route) => route.model === run.model)) ||
    !['correctness', 'ux-sanity'].every((lens) => report.reviews.some((run) => run.lens === lens))
  ) {
    return 'incomplete'
  }
  const blocking = [...report.findings, ...report.appendix].some((finding) => {
    if (finding.verdict.status === 'refuted') return false
    const materialUx =
      (finding.class === 'contract' || finding.class === 'visual') &&
      finding.severity !== 'low' &&
      (finding.confidence === 'high' || finding.verdict.status === 'confirmed') &&
      finding.anchor.startLine !== undefined &&
      [...finding.provenance.raisedBy, ...finding.provenance.corroboratedBy].some(
        (reviewer) => reviewer.lens === 'ux-sanity',
      )
    return (
      materialUx ||
      (finding.verdict.status === 'confirmed' &&
        (finding.severity === 'high' || finding.severity === 'critical'))
    )
  })
  if (blocking) return 'blocked'
  if (
    report.context.dropped.some(
      ({ path, reason }) => reason === 'diff budget exhausted' && uxDiffPriority(path) === 2,
    )
  ) {
    return 'incomplete'
  }
  if (
    report.reviews.some(
      (run) => run.lens === 'ux-sanity' && run.completion.productTradeoff !== undefined,
    ) ||
    uxReviewSignalsFromPatch(patch).length > 0
  ) {
    return 'needs-decision'
  }
  return 'pass'
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const request = decodeActionRequest(process.env['COPSE_REVIEW_REQUEST'] ?? '')
  const temp = process.env['RUNNER_TEMP']
  const output = process.env['GITHUB_OUTPUT']
  const cwd = process.env['COPSE_REVIEW_TARGET']
  if (!temp || !output || !cwd)
    throw new Error('The review gate needs the prepared Git repository and runner-owned outputs')
  const report = await readFile(`${temp}/copse-review-findings/report.json`, 'utf8')
  const options = { cwd, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 } as const
  const mergeBase = execFileSync('git', ['merge-base', request.base, request.head], options).trim()
  if (!/^[0-9a-f]{40}$/.test(mergeBase)) throw new Error('Invalid review merge base')
  const patch = execFileSync(
    'git',
    [
      '-c',
      'core.quotePath=false',
      'diff',
      '--no-ext-diff',
      '--no-textconv',
      '--no-color',
      '--src-prefix=a/',
      '--dst-prefix=b/',
      '--unified=0',
      mergeBase,
      request.head,
      '--',
      'src',
      'packages',
      'tests/e2e',
    ],
    options,
  )
  const verdict = requiredReviewVerdict(report, request.head, patch)
  await appendFile(output, `verdict=${verdict}\n`)
  console.log(
    `Required Copse review: ${verdict} (${String(uxReviewSignalsFromPatch(patch).length)} UX signals)`,
  )
  const summary = process.env['GITHUB_STEP_SUMMARY']
  if (summary && verdict === 'needs-decision') {
    await appendFile(
      summary,
      '### Copse Reviewer: product decision needed\nSee the UX sanity result in the same-run findings report before approving.\n',
    )
  }
}
