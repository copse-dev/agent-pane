import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import { runInNewContext } from 'node:vm'
import { load } from 'js-yaml'
import { z } from 'zod'

const workflow = z
  .object({
    jobs: z.object({
      'product-decision': z.object({
        if: z.string(),
        environment: z.string(),
        permissions: z.record(z.string(), z.string()),
        outputs: z.record(z.string(), z.string()),
        steps: z.array(
          z.object({
            id: z.string().optional(),
            with: z.record(z.string(), z.string()).optional(),
          }),
        ),
      }),
      'publish-required-review': z.object({
        if: z.string(),
        environment: z.string(),
        permissions: z.record(z.string(), z.unknown()),
        steps: z.array(
          z.object({
            env: z.record(z.string(), z.string()).optional(),
            with: z.record(z.string(), z.string()),
          }),
        ),
      }),
    }),
  })
  .parse(load(readFileSync('.github/workflows/reviewer.yml', 'utf8')))
const productJob = workflow.jobs['product-decision']
const ownerStep = productJob.steps.find((entry) => entry.id === 'owner-approval')
const ownerScript = z.string().parse(ownerStep?.with?.['script'])
const job = workflow.jobs['publish-required-review']
const step = job.steps.find((entry) => entry.with['script'] !== undefined)
const script = z.string().parse(step?.with['script'])
const repo = { id: 1274237362 }
const request = {
  repository: 'copse-dev/agent-pane',
  pr: 4325,
  head: 'a'.repeat(40),
  base: 'b'.repeat(40),
}
const pull = {
  state: 'open',
  draft: false,
  user: { id: 338988 },
  head: { sha: request.head, repo },
  base: { ref: 'main', sha: request.base, repo },
  labels: [],
}
const statusSchema = z.object({
  sha: z.string(),
  context: z.string(),
  state: z.string(),
  description: z.string(),
})

async function publish(
  livePull: unknown,
  outcome = 'success',
  verdict = 'pass',
  productDecision = 'skipped',
  ownerApproval = '',
  runAttempt = '1',
): Promise<Array<z.infer<typeof statusSchema>>> {
  const published: Array<z.infer<typeof statusSchema>> = []
  const run: unknown = runInNewContext(`(async () => {\n${script}\n})()`, {
    context: { repo: { owner: 'copse-dev', repo: 'agent-pane' }, runId: 10 },
    core: { notice: () => {} },
    process: {
      env: {
        COPSE_REVIEW_REQUEST: JSON.stringify(request),
        COPSE_REVIEW_OUTCOME: outcome,
        COPSE_REVIEW_VERDICT: verdict,
        COPSE_REVIEW_PRODUCT_DECISION: productDecision,
        COPSE_REVIEW_OWNER_APPROVAL: ownerApproval,
        GITHUB_RUN_ATTEMPT: runAttempt,
        GITHUB_SERVER_URL: 'https://github.com',
      },
    },
    github: {
      rest: {
        pulls: {
          get: async ({ pull_number }: { pull_number: number }) => {
            assert.equal(pull_number, request.pr)
            return { data: livePull }
          },
        },
        repos: {
          createCommitStatus: async (status: unknown) => {
            published.push(statusSchema.parse(status))
          },
        },
      },
    },
  })
  await run
  return published
}

const ownerReview = {
  state: 'approved',
  environments: [{ name: 'copse-review-product-decision' }],
  user: { id: 338988 },
}

async function verifyOwnerApproval(history: unknown): Promise<{ output: string; failed: boolean }> {
  let output = ''
  let failed = false
  const run: unknown = runInNewContext(
    `(async () => {
${ownerScript}
})()`,
    {
      context: { repo: { owner: 'copse-dev', repo: 'agent-pane' }, runId: 10 },
      core: {
        setOutput: (key: string, value: string) => {
          assert.equal(key, 'approved')
          output = value
        },
        setFailed: () => {
          failed = true
        },
      },
      github: {
        request: async (route: string, params: { owner: string; repo: string; run_id: number }) => {
          assert.equal(route, 'GET /repos/{owner}/{repo}/actions/runs/{run_id}/approvals')
          assert.equal(params.owner, 'copse-dev')
          assert.equal(params.repo, 'agent-pane')
          assert.equal(params.run_id, 10)
          if (history instanceof Error) throw history
          return { data: history }
        },
      },
    },
  )
  await run
  return { output, failed }
}

describe('required Copse owner approval source', () => {
  it('uses a separate Actions-read job and connects only its verified output to the publisher', () => {
    assert.equal(productJob.environment, 'copse-review-product-decision')
    assert.deepEqual(productJob.permissions, { actions: 'read' })
    assert.match(productJob.if, /github\.run_attempt == '1'/)
    assert.equal(
      productJob.outputs['owner-approved'],
      '${{ steps.owner-approval.outputs.approved }}',
    )
    assert.equal(ownerStep?.with?.['github-token'], undefined)
    assert.equal(
      step?.env?.['COPSE_REVIEW_OWNER_APPROVAL'],
      '${{ needs.product-decision.outputs.owner-approved }}',
    )
  })

  it('accepts only current-run approval from the owner for the product-decision environment', async () => {
    assert.deepEqual(await verifyOwnerApproval([ownerReview]), { output: 'true', failed: false })
    for (const history of [
      [],
      {},
      [null, { ...ownerReview, environments: {} }],
      [{ ...ownerReview, user: { id: 42 } }],
      [{ ...ownerReview, environments: [{ name: 'copse-review-status' }] }],
      [{ ...ownerReview, state: 'rejected' }],
      [ownerReview, { ...ownerReview, state: 'rejected' }],
    ]) {
      assert.deepEqual(await verifyOwnerApproval(history), { output: '', failed: true })
    }
    await assert.rejects(
      verifyOwnerApproval(new Error('Actions history unavailable')),
      /history unavailable/,
    )
  })
})

describe('required Copse status publisher', () => {
  it('uses the separate protected App and publishes only on the reviewed PR head', async () => {
    assert.equal(job.environment, 'copse-review-status')
    assert.deepEqual(job.permissions, {})
    assert.match(job.if, /review-trigger\.yml@refs\/heads\/main/)
    assert.equal(step?.with['github-token'], '${{ steps.status-token.outputs.token }}')
    const [result] = await publish(pull)
    assert.equal(result?.context, 'Copse Reviewer')
    assert.equal(result.sha, request.head)
    assert.equal(result.state, 'success')
  })

  it('fails for blocking UX, missing inference, or an unsuccessful finding job', async () => {
    for (const [outcome, verdict, message] of [
      ['success', 'blocked', 'merge-blocking issue'],
      ['success', 'incomplete', 'did not complete'],
      ['skipped', '', 'did not complete'],
      ['failure', 'pass', 'did not complete'],
    ]) {
      assert.ok(outcome && verdict !== undefined && message)
      const [result] = await publish(pull, outcome, verdict)
      assert.equal(result?.state, 'failure')
      assert.match(result.description, new RegExp(message))
    }
  })

  it('requires a protected decision, without a way to waive incomplete inference or a defect', async () => {
    for (const result of ['skipped', 'failure', 'cancelled']) {
      const [status] = await publish(pull, 'success', 'needs-decision', result)
      assert.equal(status?.state, 'failure')
      assert.match(status.description, /owner product decision/)
    }
    for (const [proof, attempt] of [
      ['', '1'],
      ['false', '1'],
      ['true', '2'],
    ]) {
      const [unverified] = await publish(
        pull,
        'success',
        'needs-decision',
        'success',
        proof,
        attempt,
      )
      assert.equal(unverified?.state, 'failure')
    }
    const [approved] = await publish(pull, 'success', 'needs-decision', 'success', 'true')
    assert.equal(approved?.state, 'success')
    for (const verdict of ['blocked', 'incomplete']) {
      const [status] = await publish(pull, 'success', verdict, 'success', 'true')
      assert.equal(status?.state, 'failure')
    }
    assert.deepEqual(
      await publish(
        { ...pull, head: { ...pull.head, sha: 'c'.repeat(40) } },
        'success',
        'needs-decision',
        'success',
        'true',
      ),
      [],
    )
  })

  it('never posts on stale, opted-out, fork, draft or wrong-author pull requests', async () => {
    for (const invalid of [
      { ...pull, state: 'closed' },
      { ...pull, draft: true },
      { ...pull, labels: [{ name: 'copse-review-skip' }] },
      { ...pull, head: { ...pull.head, sha: 'c'.repeat(40) } },
      { ...pull, head: { ...pull.head, repo: { id: 999 } } },
      { ...pull, base: { ...pull.base, sha: 'c'.repeat(40) } },
      { ...pull, base: { ...pull.base, ref: 'release' } },
      { ...pull, user: { id: 999 } },
    ]) {
      assert.deepEqual(await publish(invalid), [])
    }
  })
})
