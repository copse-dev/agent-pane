import { appendFile, readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'
import { safeJsonParse, decodeWithSchema } from '@copse/std/safe-json.ts'
import { findingSchema } from '../src/finding.ts'
import { decodeActionRequest } from './action-policy.mts'

const reportSchema = z.object({
  version: z.literal(2),
  stage0: z.object({ headCommit: z.string(), dirtyWorkingTree: z.literal(false) }),
  reviews: z.array(
    z.object({
      lens: z.string(),
      model: z.string(),
      outcome: z.literal('completed'),
      stopReason: z.literal('end_turn'),
      completion: z.object({ checked: z.string().trim().min(1) }),
    }),
  ),
  models: z.array(z.object({ role: z.string(), model: z.string(), provider: z.string() })),
  findings: z.array(findingSchema),
  appendix: z.array(findingSchema),
})

/** Accept only a completed model review of the authorized commit. UX findings are
 * often established by tracing the flow, not by writing an executable reproducer. */
export function requiredReviewVerdict(
  text: string,
  head: string,
): 'pass' | 'blocked' | 'incomplete' {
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
  return blocking ? 'blocked' : 'pass'
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const request = decodeActionRequest(process.env['COPSE_REVIEW_REQUEST'] ?? '')
  const temp = process.env['RUNNER_TEMP']
  const output = process.env['GITHUB_OUTPUT']
  if (!temp || !output) throw new Error('The review gate needs runner-owned scratch and outputs')
  const report = await readFile(`${temp}/copse-review-findings/report.json`, 'utf8')
  await appendFile(output, `verdict=${requiredReviewVerdict(report, request.head)}\n`)
}
