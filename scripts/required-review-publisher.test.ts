import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import { runInNewContext } from 'node:vm'
import { load } from 'js-yaml'
import { z } from 'zod'

const workflow = z
  .object({
    jobs: z.object({
      'publish-required-review': z.object({
        if: z.string(),
        environment: z.string(),
        permissions: z.record(z.string(), z.unknown()),
        steps: z.array(z.object({ with: z.record(z.string(), z.string()) })),
      }),
    }),
  })
  .parse(load(readFileSync('.github/workflows/reviewer.yml', 'utf8')))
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
    const [approved] = await publish(pull, 'success', 'needs-decision', 'success')
    assert.equal(approved?.state, 'success')
    for (const verdict of ['blocked', 'incomplete']) {
      const [status] = await publish(pull, 'success', verdict, 'success')
      assert.equal(status?.state, 'failure')
    }
    assert.deepEqual(
      await publish(
        { ...pull, head: { ...pull.head, sha: 'c'.repeat(40) } },
        'success',
        'needs-decision',
        'success',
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
