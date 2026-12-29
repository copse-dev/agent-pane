import {
  screenshotHash,
  serializeScreenshotManifest,
  SCREENSHOT_PUBLIC_URL,
} from './lib/screenshot-manifest.mts'
import * as manifestModule from './lib/screenshot-manifest.mts'
import type { validateManifestCompare } from './lib/screenshot-review-manifest.mts'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { runInNewContext } from 'node:vm'
import { load } from 'js-yaml'
import { z } from 'zod'

// Exercise the scripts Actions actually executes, including their API decisions.
const stepsSchema = z.array(
  z.object({
    name: z.string().optional(),
    id: z.string().optional(),
    uses: z.string().optional(),
    if: z.string().optional(),
    'continue-on-error': z.boolean().optional(),
    env: z.record(z.string(), z.string()).optional(),
    run: z.string().optional(),
    with: z.record(z.string(), z.unknown()).optional(),
  }),
)
const steps = z
  .object({ jobs: z.object({ publish: z.object({ steps: stepsSchema }) }) })
  .parse(load(readFileSync('.github/workflows/publish-screenshot-candidates.yml', 'utf8'))).jobs
  .publish.steps
const closeSteps = z
  .object({ jobs: z.object({ close: z.object({ steps: stepsSchema }) }) })
  .parse(load(readFileSync('.github/workflows/close-orphaned-screenshot-reviews.yml', 'utf8'))).jobs
  .close.steps

async function runScript(script: unknown, bindings: Record<string, unknown>): Promise<void> {
  const source = z.string().parse(script)
  assert.doesNotMatch(source, /\$\{\{/)
  const execution: unknown = runInNewContext(`(async () => {\n${source}\n})()`, bindings)
  await execution
}

async function execute(name: string, bindings: Record<string, unknown>): Promise<void> {
  await runScript(steps.find((candidate) => candidate.name === name)?.with?.['script'], bindings)
}

// A full object id: the discovery step refuses anything else before deriving refs.
const SHA = 'abc123abc123abc123abc123abc123abc123abc1'
const COMPARE_BRANCH = 'screenshot-compare/pr-123/abc123abc123'
const COMPARE_URL = `https://github.com/copse-dev/agent-pane/compare/${SHA}...${COMPARE_BRANCH}`
const COMPARE_COMMIT = 'def456def456def456def456def456def456def4'
const RAW = `${SCREENSHOT_PUBLIC_URL}/screenshots/sha256`
const previewHash = (name: string, old = false): string =>
  screenshotHash(Buffer.from(`${old ? 'before:' : 'after:'}${name}`))

function candidateNames(entries: { name: string; new: boolean; focus?: boolean }[]): string {
  return JSON.stringify(
    entries.map((entry) => ({
      ...entry,
      sha256: previewHash(entry.name),
      ...(entry.new ? {} : { beforeSha256: previewHash(entry.name, true) }),
    })),
  )
}

interface Parent {
  state: string
  body: string | null
  labels: { name: string }[]
  head: { ref: string; sha: string; repo: { full_name: string } }
  base: { ref: string }
}

function parent(
  overrides: {
    labels?: string[]
    sha?: string
    state?: string
    repo?: string
    ref?: string
    body?: string
    base?: string
  } = {},
): Parent {
  return {
    state: overrides.state ?? 'open',
    body: overrides.body ?? null,
    labels: (overrides.labels ?? []).map((name) => ({ name })),
    head: {
      ref: overrides.ref ?? 'codex/feature',
      sha: overrides.sha ?? SHA,
      repo: { full_name: overrides.repo ?? 'copse-dev/agent-pane' },
    },
    base: { ref: overrides.base ?? 'main' },
  }
}

const core = { notice: (): void => {}, setFailed: assert.fail }
const context = {
  repo: { owner: 'copse-dev', repo: 'agent-pane' },
  payload: { workflow_run: { pull_requests: [{ number: 123 }] } },
}

interface PrFile {
  filename: string
  status: string
}

interface WorkflowArtifact {
  id: number
  name: string
  expired: boolean
  expires_at?: string
}

interface WorkflowJob {
  name: string
  conclusion: string | null
  steps?: { name: string; conclusion: string | null }[]
}

function evidenceJobs(
  scope = 'render',
  mode = 'subset',
  total = 1,
  candidates = false,
): WorkflowJob[] {
  return [
    {
      name: 'precheck',
      conclusion: 'success',
      steps: [
        {
          name: `Screenshot evidence plan: ${scope} / ${mode} / ${String(total)} shards`,
          conclusion: 'success',
        },
      ],
    },
    {
      name: 'build',
      conclusion: total > 0 ? 'success' : 'skipped',
      steps: [
        'Build browser reference app',
        'Render browser reference screenshots',
        'Render isolated browser motion screenshots',
        'Collect changed browser reference screenshots',
        'Upload rendered browser screenshots',
      ].map((name) => ({ name, conclusion: 'success' })),
    },
    ...Array.from({ length: total }, (_, i) => ({
      name: `e2e (${String(i + 1)})`,
      conclusion: 'success',
      steps: [
        {
          name: `e2e shard ${String(i + 1)}/${String(total)} (oracle-gated, retry on flaky session startup)`,
          conclusion: 'success',
        },
        { name: 'Collect changed reference screenshots', conclusion: 'success' },
        { name: 'Upload rendered screenshot shard', conclusion: 'success' },
      ],
    })),
    {
      name: 'screenshot-artifacts',
      conclusion: total > 0 ? 'success' : 'skipped',
      steps: [
        ...[
          'Download rendered screenshot candidates',
          'Verify complete screenshot producer inputs',
          'Drop render noise from the candidate set',
          'Summarize candidate screenshots',
        ].map((name) => ({ name, conclusion: 'success' })),
        {
          name: 'Upload immutable screenshot candidates',
          conclusion: candidates ? 'success' : 'skipped',
        },
      ],
    },
  ]
}

interface PublishedWorkflowRun {
  id: number
  run_number: number
  workflow_id?: number
  head_sha?: string
  head_branch?: string
  pull_requests?: { number: number }[]
}

async function discover(
  liveParent = parent(),
  artifacts: WorkflowArtifact[] = [
    {
      id: 42,
      name: 'reference-screenshot-candidates-99',
      expired: false,
      expires_at: '2026-09-27T03:11:41Z',
    },
  ],
  runHeadSha = SHA,
  setFailed: (message: string) => void = assert.fail,
  files: PrFile[] | Error = [],
  run: {
    conclusion?: string
    jobs?: WorkflowJob[]
    latest?: { id: number; run_attempt: number; status?: string } | null
    source?: { id: number; run_attempt: number } | null
    publishedStatuses?: StatusWrite[]
    publishedRun?: PublishedWorkflowRun
    publishedRuns?: PublishedWorkflowRun[]
    lookupFailure?: boolean
  } = {},
): Promise<Map<string, string>> {
  const outputs = new Map<string, string>()
  const listWorkflowRunArtifacts = (): void => {}
  const listFiles = (): void => {}
  const listJobsForWorkflowRun = (): void => {}
  await execute('Resolve the live parent PR and exact artifact', {
    context,
    process: {
      env: {
        RUN_ID: '99',
        RUN_HEAD_SHA: runHeadSha,
        RUN_CONCLUSION: run.conclusion ?? 'success',
        RUN_ATTEMPT: '1',
        SOURCE_WORKFLOW_ID: '7',
      },
    },
    core: {
      ...core,
      setFailed,
      setOutput: (key: string, value: string) => outputs.set(key, value),
    },
    github: {
      rest: {
        pulls: { get: async () => ({ data: liveParent }), listFiles },
        repos: {
          listCommitStatusesForRef: async ({ ref }: { ref: string }) => {
            assert.equal(ref, runHeadSha)
            return { data: run.publishedStatuses ?? [] }
          },
        },
        actions: {
          listWorkflowRunArtifacts,
          listJobsForWorkflowRun,
          getWorkflowRun: async (args: Record<string, unknown>) => {
            assert.equal(args['owner'], 'copse-dev')
            assert.equal(args['repo'], 'agent-pane')
            if (args['run_id'] === 99) {
              return {
                data:
                  run.source === null
                    ? null
                    : {
                        id: 99,
                        run_attempt: 1,
                        workflow_id: 7,
                        run_number: 99,
                        head_sha: runHeadSha,
                        ...run.source,
                      },
              }
            }
            const publishedRun =
              run.publishedRuns?.find((entry) => entry.id === args['run_id']) ?? run.publishedRun
            assert.equal(args['run_id'], publishedRun?.id)
            if (run.lookupFailure) throw new Error('Published run lookup unavailable')
            return {
              data: {
                workflow_id: 7,
                head_sha: runHeadSha,
                head_branch: liveParent.head.ref,
                head_repository: { full_name: 'copse-dev/agent-pane' },
                pull_requests: [{ number: 123 }],
                ...publishedRun,
              },
            }
          },
          listWorkflowRuns: async (args: Record<string, unknown>) => {
            assert.deepEqual(JSON.parse(JSON.stringify(args)), {
              owner: 'copse-dev',
              repo: 'agent-pane',
              workflow_id: 7,
              branch: liveParent.head.ref,
              head_sha: runHeadSha,
              event: 'pull_request',
              per_page: 100,
            })
            if (run.lookupFailure) throw new Error('Published run lookup unavailable')
            return {
              data: {
                workflow_runs: [
                  ...(run.publishedRuns ?? (run.publishedRun ? [run.publishedRun] : [])),
                  ...(run.latest ? [{ ...run.latest, run_number: run.latest.id }] : []),
                ]
                  .map((entry) => ({
                    workflow_id: 7,
                    head_sha: runHeadSha,
                    head_branch: liveParent.head.ref,
                    head_repository: { full_name: 'copse-dev/agent-pane' },
                    pull_requests: [{ number: 123 }],
                    ...entry,
                  }))
                  .filter(
                    (entry) =>
                      entry.workflow_id === 7 &&
                      entry.head_sha === runHeadSha &&
                      entry.head_branch === liveParent.head.ref,
                  ),
              },
            }
          },
        },
      },
      paginate: async (method: unknown, params: { run_id?: number; filter?: string }) => {
        if (method === listJobsForWorkflowRun) {
          assert.deepEqual([params.run_id, params.filter], [99, 'latest'])
          return (
            run.jobs ??
            evidenceJobs(
              'render',
              'subset',
              1,
              artifacts.some((artifact) => artifact.name === 'reference-screenshot-candidates-99'),
            )
          )
        }
        if (method === listWorkflowRunArtifacts) return artifacts
        assert.equal(method, listFiles)
        if (files instanceof Error) throw files
        return files
      },
    },
  })
  return outputs
}

describe('screenshot publication', () => {
  it('rejects an obsolete or missing exact source attempt without any evidence writes', async () => {
    for (const source of [{ id: 100, run_attempt: 1 }, { id: 99, run_attempt: 2 }, null]) {
      const outputs = await discover(parent(), undefined, SHA, assert.fail, [], { source })
      assert.equal(outputs.get('superseded'), 'true')
      assert.equal(outputs.get('eligible'), 'false')
      assert.equal(outputs.get('has-artifact'), 'false')
      assert.equal(outputs.get('gate-sha'), undefined)
      assert.equal(outputs.get('artifact-id'), undefined)
    }
    assert.equal(
      (await discover()).get('eligible'),
      'true',
      'the latest source attempt remains resumable',
    )
  })

  it('preserves valid source evidence when another same-head metadata run is newer', async () => {
    for (const status of ['queued', 'in_progress', 'completed']) {
      const outputs = await discover(parent(), undefined, SHA, assert.fail, [], {
        latest: { id: 100, run_attempt: 1, status },
      })
      assert.equal(outputs.get('eligible'), 'true', status)
      assert.equal(outputs.get('artifact-id'), '42', status)
      assert.equal(outputs.get('superseded'), undefined, status)
    }
  })

  it('does not replace evidence already published by a newer render of the same head', async () => {
    for (const count of ['0', '2']) {
      const newer = await gate({ RUN_ID: '100', CANDIDATE_COUNT: count })
      for (const decided of [false, true]) {
        const publishedStatuses = [
          ...(decided
            ? [
                {
                  sha: SHA,
                  context: 'Screenshot review',
                  state: 'success',
                  description: 'Declined by @reviewer',
                  target_url: 'https://github.com/copse-dev/agent-pane/pull/123',
                },
              ]
            : []),
          ...newer.writes,
        ]
        const outputs = await discover(
          parent({ labels: ['screenshots-need-review'] }),
          undefined,
          SHA,
          assert.fail,
          [],
          { publishedStatuses, publishedRun: { id: 100, run_number: 100 } },
        )
        assert.equal(outputs.get('superseded'), 'true')
        assert.equal(outputs.get('eligible'), 'false')
        assert.equal(outputs.get('gate-sha'), undefined, 'no gate, label or compare write can run')
        assert.equal(outputs.get('not-rendered'), undefined, 'no stale evidence comment can run')
        assert.equal(outputs.get('artifact-id'), undefined)
      }
    }
  })

  it('does not treat older, foreign-workflow or other-head statuses as replacement evidence', async () => {
    const publishedStatuses = (await gate({ RUN_ID: '100' })).writes
    for (const publishedRun of [
      { id: 100, run_number: 98 },
      { id: 100, run_number: 100, workflow_id: 8 },
      { id: 100, run_number: 100, head_sha: 'b'.repeat(40) },
      { id: 100, run_number: 100, head_branch: 'codex/another-pr' },
      { id: 100, run_number: 100, pull_requests: [{ number: 456 }] },
    ]) {
      const outputs = await discover(parent(), undefined, SHA, assert.fail, [], {
        publishedStatuses,
        publishedRun,
      })
      assert.equal(outputs.get('eligible'), 'true')
      assert.equal(outputs.get('superseded'), undefined)
    }
    const same = await discover(parent(), undefined, SHA, assert.fail, [], {
      publishedStatuses: (await gate()).writes,
    })
    assert.equal(same.get('eligible'), 'true', 'the published source run itself remains resumable')
  })

  it('finds newer published evidence beneath a later old-source retry', async () => {
    const newer = (await gate({ RUN_ID: '100' })).writes
    for (const prefix of [(await gate()).writes, (await gate({ RUN_ID: '98' })).writes]) {
      const outputs = await discover(parent(), undefined, SHA, assert.fail, [], {
        publishedStatuses: [...prefix, ...newer],
        publishedRuns: [
          { id: 98, run_number: 98 },
          { id: 100, run_number: 100 },
        ],
      })
      assert.equal(outputs.get('superseded'), 'true')
      assert.equal(outputs.get('gate-sha'), undefined)
    }
  })

  it('preserves the combined-stack pending verdict even after an earlier individual decision', async () => {
    const description = 'Combined stack needs explicit screenshot review'
    assert.ok(
      readFileSync('scripts/screenshot-stack.mts', 'utf8').includes(
        `description: '${description}'`,
      ),
    )
    const outputs = await discover(parent(), undefined, SHA, assert.fail, [], {
      publishedStatuses: [
        {
          sha: SHA,
          context: 'Screenshot review',
          state: 'success',
          description: 'Accepted by @reviewer',
        },
        {
          sha: SHA,
          context: 'Screenshot review',
          state: 'pending',
          description,
          target_url: 'https://github.com/copse-dev/agent-pane/actions/runs/100',
        },
      ],
      publishedRun: { id: 100, run_number: 100 },
    })
    assert.equal(outputs.get('superseded'), 'true')
    assert.equal(outputs.get('gate-sha'), undefined)
    assert.equal(outputs.get('not-rendered'), undefined)
  })

  it('batches ordinary published verdicts without imposing the foreign lookup cap on them', async () => {
    const pending = (await gate()).writes[0]
    assert.ok(pending)
    const publishedRuns = Array.from({ length: 6 }, (_, index) => ({
      id: 100 + index,
      run_number: 80 + index,
    }))
    const outputs = await discover(parent(), undefined, SHA, assert.fail, [], {
      publishedRuns,
      publishedStatuses: publishedRuns.map((run) => ({
        ...pending,
        target_url: `https://github.com/copse-dev/agent-pane/actions/runs/${String(run.id)}`,
      })),
    })
    assert.equal(outputs.get('eligible'), 'true')
  })

  it('preserves the current review when publication history or source association is unknown', async () => {
    const newer = (await gate({ RUN_ID: '100' })).writes
    const unrelated: StatusWrite = {
      sha: SHA,
      context: 'Other check',
      state: 'success',
      description: 'Passed',
    }
    for (const run of [
      { publishedStatuses: Array.from({ length: 100 }, () => unrelated) },
      { publishedStatuses: newer, publishedRun: { id: 100, run_number: 100, pull_requests: [] } },
    ]) {
      const failures: string[] = []
      const outputs = await discover(
        parent(),
        undefined,
        SHA,
        (message) => failures.push(message),
        [],
        run,
      )
      assert.equal(failures.length, 1)
      assert.equal(outputs.get('eligible'), 'false')
      assert.equal(outputs.get('gate-sha'), undefined)
      assert.equal(outputs.get('not-rendered'), undefined)
    }
    await assert.rejects(
      discover(parent(), undefined, SHA, assert.fail, [], {
        publishedStatuses: newer,
        publishedRun: { id: 100, run_number: 100 },
        lookupFailure: true,
      }),
      /Published run lookup unavailable/,
    )
  })

  it('bounds distinct proof lookups and does not spend the bound on duplicate or current-source statuses', async () => {
    const pending = (await gate({ RUN_ID: '100' })).writes[0]
    assert.ok(pending)
    const publishedRuns = Array.from({ length: 4 }, (_, index) => ({
      id: 100 + index,
      run_number: 100 + index,
      workflow_id: 8,
    }))
    const foreign = publishedRuns.map((run) => ({
      ...pending,
      target_url: `https://github.com/copse-dev/agent-pane/actions/runs/${String(run.id)}`,
    }))
    const failures: string[] = []
    const blocked = await discover(
      parent(),
      undefined,
      SHA,
      (message) => failures.push(message),
      [],
      {
        publishedRuns,
        publishedStatuses: foreign,
      },
    )
    assert.match(failures[0] ?? '', /bounded evidence lookup/)
    assert.equal(blocked.get('gate-sha'), undefined)
    const resumed = await discover(parent(), undefined, SHA, assert.fail, [], {
      publishedRuns,
      publishedStatuses: [...foreign.slice(0, 3), ...foreign.slice(0, 3), ...(await gate()).writes],
    })
    assert.equal(resumed.get('eligible'), 'true')
  })

  it('binds zero and nonzero evidence to the actual conditional immutable-upload outcome', async () => {
    for (const state of ['success', 'failure', 'missing', 'duplicate']) {
      const jobs = evidenceJobs().map((job) =>
        job.name === 'screenshot-artifacts'
          ? {
              ...job,
              steps: [
                ...(job.steps ?? []).filter(
                  (step) => step.name !== 'Upload immutable screenshot candidates',
                ),
                ...(state === 'missing'
                  ? []
                  : [
                      {
                        name: 'Upload immutable screenshot candidates',
                        conclusion: state === 'duplicate' ? 'skipped' : state,
                      },
                    ]),
                ...(state === 'duplicate'
                  ? [{ name: 'Upload immutable screenshot candidates', conclusion: 'skipped' }]
                  : []),
              ],
            }
          : job,
      )
      assert.equal(
        (await discover(parent(), [], SHA, assert.fail, [], { jobs })).get('eligible'),
        'false',
        state,
      )
    }
    const artifact = [{ id: 42, name: 'reference-screenshot-candidates-99', expired: false }]
    assert.equal(
      (await discover(parent(), artifact, SHA, assert.fail, [], { jobs: evidenceJobs() })).get(
        'eligible',
      ),
      'false',
    )
    assert.equal(
      (await discover(parent(), [], SHA, assert.fail, [], { jobs: evidenceJobs() })).get(
        'eligible',
      ),
      'true',
    )
  })

  it('publishes evidence for an ordinary run without any review-PR outputs', async () => {
    const outputs = await discover()
    assert.equal(outputs.get('eligible'), 'true')
    assert.equal(outputs.get('has-artifact'), 'true')
    assert.equal(outputs.get('artifact-id'), '42')
    assert.equal(outputs.get('artifact-expires-at'), '2026-09-27T03:11:41.000Z')
    assert.equal(outputs.get('compare-branch'), COMPARE_BRANCH)
    assert.deepEqual(
      [...outputs.keys()].filter((key) => /review/.test(key)),
      [],
    )
  })

  it('keeps a complete collection eligible after short-lived raw producer artifacts expire', async () => {
    for (const candidates of [false, true]) {
      const artifacts = [
        { id: 40, name: 'screenshots-shard-1', expired: true },
        { id: 41, name: 'screenshots-demo', expired: false },
        ...(candidates
          ? [{ id: 42, name: 'reference-screenshot-candidates-99', expired: false }]
          : []),
      ]
      const outputs = await discover(parent(), artifacts, SHA, assert.fail, [], {
        jobs: evidenceJobs('render', 'subset', 1, candidates),
      })
      assert.equal(outputs.get('eligible'), 'true')
      assert.equal(outputs.get('has-artifact'), String(candidates))
    }
  })

  it('names the reference PNGs and e2e specs the PR changes for the preview order', async () => {
    const outputs = await discover(parent(), undefined, SHA, assert.fail, [
      { filename: 'tests/e2e/screenshots/touched.png', status: 'modified' },
      { filename: 'tests/e2e/screenshots/added.png', status: 'added' },
      { filename: 'tests/e2e/screenshots/gone.png', status: 'removed' },
      { filename: 'tests/e2e/screenshots/nested/deep.png', status: 'modified' },
      { filename: 'tests/e2e/settings-styling.e2e.ts', status: 'modified' },
      { filename: 'tests/e2e/browser/pane.e2e.ts', status: 'added' },
      { filename: 'tests/e2e/../../etc/passwd.e2e.ts', status: 'modified' },
      { filename: 'tests/e2e/helpers/screenshot.ts', status: 'modified' },
      { filename: 'src/renderer/styles/brand.css', status: 'modified' },
    ])
    assert.equal(outputs.get('focus-screenshots'), 'touched.png\nadded.png')
    assert.equal(
      outputs.get('focus-specs'),
      'tests/e2e/settings-styling.e2e.ts\ntests/e2e/browser/pane.e2e.ts',
    )
  })

  it('still publishes, in name order, when the PR file listing fails', async () => {
    const outputs = await discover(parent(), undefined, SHA, assert.fail, new Error('boom'))
    assert.equal(outputs.get('has-artifact'), 'true')
    assert.equal(outputs.get('focus-screenshots'), '')
    assert.equal(outputs.get('focus-specs'), '')
  })

  it('treats a labelled refresh like any other run with candidates', async () => {
    const outputs = await discover(parent({ labels: ['update-screenshots'] }))
    assert.deepEqual(outputs, await discover())
  })

  it('refuses to derive bot refs from anything but a full hex head SHA', async () => {
    for (const runHeadSha of ['', 'abc123', `${SHA.slice(0, 39)}/`, SHA.toUpperCase()]) {
      const failures: string[] = []
      const outputs = await discover(
        parent({ sha: runHeadSha }),
        undefined,
        runHeadSha,
        (message) => {
          failures.push(message)
        },
      )
      assert.equal(failures.length, 1, runHeadSha)
      assert.equal(outputs.get('eligible'), 'false')
      assert.equal(outputs.has('compare-branch'), false)
    }
  })

  it('allows no artifact only after complete coverage, never when candidate evidence expired', async () => {
    for (const artifacts of [
      [],
      [{ id: 42, name: 'reference-screenshot-candidates-99', expired: true }],
    ]) {
      const outputs = await discover(parent({ labels: ['update-screenshots'] }), artifacts)
      assert.equal(outputs.get('eligible'), artifacts.length === 0 ? 'true' : 'false')
      assert.equal(outputs.get('has-artifact'), 'false')
    }
  })

  it('does not equate a green draft run that skipped rendering with complete screenshot evidence', async () => {
    const outputs = await discover(parent(), [], SHA, assert.fail, [], {
      jobs: [
        { name: 'precheck', conclusion: 'success' },
        { name: 'build', conclusion: 'skipped' },
        { name: 'e2e', conclusion: 'skipped' },
        { name: 'screenshot-artifacts', conclusion: 'skipped' },
      ],
    })
    assert.equal(outputs.get('eligible'), 'false')
    assert.equal(outputs.has('gate-sha'), false)
  })

  it('requires every successful eligible shard and the collection job for full or subset coverage', async () => {
    for (const [mode, total] of [
      ['full', 9],
      ['subset', 3],
    ] satisfies [string, number][]) {
      const complete = evidenceJobs('render', mode, total)
      const outputs = await discover(parent(), [], SHA, assert.fail, [], { jobs: complete })
      assert.equal(outputs.get('screenshot-evidence'), 'render')
      assert.equal(outputs.get('gate-sha'), SHA)
      for (const jobs of [
        complete.filter((job) => job.name !== 'e2e (1)'),
        complete.filter((job) => job.name !== 'screenshot-artifacts'),
        complete.map((job) => (job.name === 'precheck' ? { ...job, steps: [] } : job)),
        complete.map((job) => (job.name === 'e2e (1)' ? { ...job, conclusion: 'skipped' } : job)),
        complete.map((job) =>
          job.name === 'e2e (1)'
            ? {
                ...job,
                steps: (job.steps ?? []).map((step) => ({ ...step, conclusion: 'failure' })),
              }
            : job,
        ),
        complete.map((job) =>
          job.name === 'screenshot-artifacts' ? { ...job, conclusion: 'failure' } : job,
        ),
        [...complete, complete[2] ?? assert.fail('missing shard')],
      ]) {
        const missing = await discover(parent(), [], SHA, assert.fail, [], { jobs })
        assert.equal(missing.get('eligible'), 'false')
        assert.equal(missing.has('gate-sha'), false)
      }
    }
  })

  it('does not conflate an unproven or suppressed skip with an oracle no-eligible plan', async () => {
    for (const jobs of [
      evidenceJobs('render', 'skip', 0),
      evidenceJobs('draft', 'skip', 0),
      evidenceJobs('cosmetic', 'skip', 0),
      evidenceJobs('no-eligible', 'full', 0),
      evidenceJobs('render', 'full', 0),
      evidenceJobs('render', 'full', 1),
      [{ name: 'precheck', conclusion: 'success' }],
    ]) {
      const outputs = await discover(parent(), [], SHA, assert.fail, [], { jobs })
      assert.equal(outputs.get('eligible'), 'false')
    }
    const proven = await discover(parent(), [], SHA, assert.fail, [], {
      jobs: evidenceJobs('no-eligible', 'skip', 0),
    })
    assert.equal(proven.get('screenshot-evidence'), 'no-eligible')
    assert.equal(proven.get('gate-sha'), SHA)
  })

  it('rejects nominal collector success with missing, skipped, failed or duplicated required collection steps', async () => {
    const required = [
      'Download rendered screenshot candidates',
      'Verify complete screenshot producer inputs',
      'Drop render noise from the candidate set',
      'Summarize candidate screenshots',
    ]
    for (const name of required) {
      for (const state of ['missing', 'skipped', 'failure', 'duplicate']) {
        const jobs = evidenceJobs().map((job) => {
          if (job.name !== 'screenshot-artifacts') return job
          const steps = (job.steps ?? []).filter((step) => step.name !== name)
          if (state !== 'missing')
            steps.push({ name, conclusion: state === 'duplicate' ? 'success' : state })
          if (state === 'duplicate') steps.push({ name, conclusion: 'skipped' })
          return { ...job, steps }
        })
        const artifacts = [
          { id: 40, name: 'screenshots-shard-1', expired: true },
          { id: 41, name: 'screenshots-demo', expired: false },
        ]
        const outputs = await discover(parent(), artifacts, SHA, assert.fail, [], { jobs })
        assert.equal(outputs.get('eligible'), 'false', `${name}/${state}`)
        assert.equal(outputs.has('gate-sha'), false)
        // The real workflow skips its gate without gate-sha. Even if invoked,
        // its missing evidence must not convert a skipped upload into zero.
        const result = await gate({
          CANDIDATE_COUNT: '0',
          SCREENSHOT_EVIDENCE: outputs.get('screenshot-evidence') ?? '',
        })
        assert.equal(result.writes[0]?.state, 'pending', `${name}/${state}`)
      }
    }
  })

  it('rejects missing shard collection and ambiguous precheck or plan metadata before granting coverage', async () => {
    const complete = evidenceJobs()
    for (const jobs of [
      complete.map((job) =>
        job.name === 'e2e (1)'
          ? {
              ...job,
              steps: (job.steps ?? []).map((step) =>
                step.name === 'Collect changed reference screenshots'
                  ? { ...step, conclusion: 'skipped' }
                  : step,
              ),
            }
          : job,
      ),
      [...complete, { name: 'precheck', conclusion: 'failure' }],
      complete.map((job) =>
        job.name === 'precheck'
          ? {
              ...job,
              steps: [
                ...(job.steps ?? []),
                {
                  name: 'Screenshot evidence plan: render / subset / 1 shards',
                  conclusion: 'failure',
                },
              ],
            }
          : job,
      ),
    ]) {
      const outputs = await discover(parent(), [], SHA, assert.fail, [], { jobs })
      assert.equal(outputs.get('eligible'), 'false')
      assert.equal(outputs.has('gate-sha'), false)
    }
  })

  it('requires actual shard transport and every browser screenshot producer step before interpreting zero candidates', async () => {
    for (const [jobName, name] of [
      ['e2e (1)', 'Upload rendered screenshot shard'],
      ...[
        'Build browser reference app',
        'Render browser reference screenshots',
        'Render isolated browser motion screenshots',
        'Collect changed browser reference screenshots',
        'Upload rendered browser screenshots',
      ].map((name) => ['build', name]),
    ]) {
      for (const state of ['missing', 'skipped', 'duplicate']) {
        const jobs = evidenceJobs().map((job) => {
          if (job.name !== jobName) return job
          const steps = (job.steps ?? []).filter((step) => step.name !== name)
          if (state !== 'missing')
            steps.push({ name: name ?? '', conclusion: state === 'duplicate' ? 'success' : state })
          if (state === 'duplicate') steps.push({ name: name ?? '', conclusion: 'success' })
          return { ...job, steps }
        })
        const outputs = await discover(parent(), [], SHA, assert.fail, [], { jobs })
        assert.equal(outputs.get('eligible'), 'false', `${jobName ?? ''}/${name ?? ''}/${state}`)
      }
    }
  })

  it('keeps the ready reset pending when an older same-head skipped completion arrives afterward', async () => {
    const statuses: StatusWrite[] = []
    const pushWorkflow = z
      .object({ jobs: z.object({ retire: z.object({ steps: stepsSchema }) }) })
      .parse(load(readFileSync('.github/workflows/screenshot-review-push.yml', 'utf8')))
    const readyScript = pushWorkflow.jobs.retire.steps.find(
      (candidate) => candidate.name === "Retire the previous head's screenshot evidence",
    )?.with?.['script']
    const listComments = (): void => {}
    await runScript(readyScript, {
      context,
      core: { ...core, info: () => {} },
      process: { env: { PR_NUMBER: '123', HEAD_SHA: SHA, EVENT_ACTION: 'ready_for_review' } },
      github: {
        rest: {
          pulls: { get: async () => ({ data: parent() }) },
          repos: {
            listCommitStatusesForRef: async () => ({
              data: [
                {
                  context: 'Screenshot review',
                  state: 'success',
                  description: 'No changed reference screenshots',
                  creator: { login: 'github-actions[bot]', id: 41898282 },
                  target_url: 'https://github.com/copse-dev/agent-pane/pull/123',
                },
              ],
            }),
            createCommitStatus: async (status: StatusWrite) => {
              statuses.push(status)
            },
          },
          issues: { listComments },
        },
        paginate: async () => [],
      },
    })
    assert.equal(statuses[0]?.state, 'pending')
    const outputs = await discover(parent(), [], SHA, assert.fail, [], {
      jobs: evidenceJobs('render', 'full', 9).map((job) =>
        job.name === 'precheck' ? job : { ...job, conclusion: 'skipped', steps: [] },
      ),
    })
    const gateStep = steps.find((candidate) => candidate.id === 'gate')
    assert.match(gateStep?.if ?? '', /discover.outputs.gate-sha != ''/)
    assert.equal(outputs.has('gate-sha'), false, 'the old completion cannot reach a success writer')
    assert.equal(statuses.at(-1)?.state, 'pending')
  })

  it('leaves expiry unset when the artifact metadata does not provide it', async () => {
    const outputs = await discover(parent(), [
      { id: 42, name: 'reference-screenshot-candidates-99', expired: false },
    ])
    assert.equal(outputs.get('has-artifact'), 'true')
    assert.equal(outputs.has('artifact-expires-at'), false)
  })

  it('does not publish evidence for stale, closed, external, or integration parents', async () => {
    for (const overrides of [
      { sha: 'new-tip' },
      { state: 'closed' },
      { repo: 'fork/agent-pane' },
      { ref: 'main' },
      { ref: 'release' },
    ]) {
      const outputs = await discover(parent({ ...overrides, labels: ['update-screenshots'] }))
      assert.equal(outputs.get('eligible'), 'false')
      assert.equal(outputs.get('has-artifact'), 'false')
    }
  })

  it('gates every live same-repository head, passing integration heads unasked', async () => {
    assert.equal((await discover()).get('gate-sha'), SHA)
    assert.equal((await discover()).has('integration'), false)
    for (const ref of ['main', 'release']) {
      const outputs = await discover(parent({ ref }))
      assert.equal(outputs.get('gate-sha'), SHA)
      assert.equal(outputs.get('integration'), 'true')
    }
    for (const overrides of [
      { sha: 'new-tip' },
      { state: 'closed' },
      { repo: 'fork/agent-pane' },
      { ref: 'main', sha: 'new-tip' },
      { ref: 'main', repo: 'fork/agent-pane' },
    ]) {
      assert.equal(
        (await discover(parent(overrides))).has('gate-sha'),
        false,
        JSON.stringify(overrides),
      )
    }
  })

  it('publishes a red run that rendered its screenshots like a green one', async () => {
    // `screenshot-artifacts` needs only precheck, build and e2e; a lint or unit failure
    // must not leave the head without evidence.
    for (const conclusion of ['failure', 'timed_out']) {
      const outputs = await discover(parent(), undefined, SHA, assert.fail, [], {
        conclusion,
        jobs: [
          { name: 'check', conclusion: 'failure' },
          ...evidenceJobs('render', 'subset', 1, true),
        ],
      })
      assert.deepEqual(outputs, await discover())
    }
  })

  it('reports a red run that rendered nothing without publishing evidence or a gate', async () => {
    for (const jobs of [
      [],
      [{ name: 'screenshot-artifacts', conclusion: 'skipped' }],
      [{ name: 'screenshot-artifacts', conclusion: 'failure' }],
      [{ name: 'screenshot-artifacts', conclusion: null }],
      [{ name: 'e2e (1)', conclusion: 'success' }],
    ]) {
      const outputs = await discover(parent(), undefined, SHA, assert.fail, [], {
        conclusion: 'failure',
        jobs,
      })
      assert.equal(outputs.get('not-rendered'), 'e2e', JSON.stringify(jobs))
      assert.equal(outputs.get('parent-number'), '123')
      assert.equal(outputs.get('head-sha'), SHA)
      assert.equal(outputs.get('eligible'), 'false')
      assert.equal(outputs.get('has-artifact'), 'false')
      assert.equal(outputs.has('gate-sha'), false)
    }
  })

  it('preserves original publication on reused runs, including late stack-tip failures', async () => {
    for (const conclusion of ['success', 'failure']) {
      for (const body of ['', `<!-- copse-screenshot-stack: #122@${SHA} tip=#123 -->`]) {
        const outputs = await discover(parent({ body }), undefined, SHA, assert.fail, [], {
          conclusion,
          jobs: [
            {
              name: 'precheck',
              conclusion: 'success',
              steps: [{ name: 'Reusing verified native suites', conclusion: 'success' }],
            },
          ],
        })
        // No output can authorize publication, not-rendered reporting, a new
        // gate, or clearing the original publisher's error/review label.
        assert.deepEqual(
          [...outputs],
          [
            ['eligible', 'false'],
            ['has-artifact', 'false'],
          ],
        )
      }
    }
  })

  it('publishes stacked PRs only from a green run, reporting the tip', async () => {
    const run = {
      conclusion: 'failure',
      jobs: [{ name: 'screenshot-artifacts', conclusion: 'success' }],
    }
    const lower = await discover(
      parent({ body: `<!-- copse-screenshot-stack: #123@${SHA} tip=#124 -->` }),
      undefined,
      SHA,
      assert.fail,
      [],
      run,
    )
    assert.equal(lower.has('not-rendered'), false)
    assert.equal(lower.get('eligible'), 'false')
    assert.equal(lower.has('gate-sha'), false)
    const tip = await discover(
      parent({ body: `<!-- copse-screenshot-stack: #122@${SHA} tip=#123 -->` }),
      undefined,
      SHA,
      assert.fail,
      [],
      run,
    )
    assert.equal(tip.get('not-rendered'), 'stack')
    assert.equal(tip.get('eligible'), 'false')
    assert.equal(tip.has('stack-artifact-id'), false)
    assert.equal(tip.has('gate-sha'), false)
  })

  it('passes integration heads, and reports anything, only for a live parent', async () => {
    const red = { conclusion: 'failure', jobs: [] }
    for (const overrides of [
      { ref: 'main' },
      { ref: 'release' },
      { sha: 'new-tip' },
      { state: 'closed' },
      { repo: 'fork/agent-pane' },
    ]) {
      const outputs = await discover(parent(overrides), undefined, SHA, assert.fail, [], red)
      assert.equal(outputs.has('gate-sha'), false, JSON.stringify(overrides))
      assert.equal(outputs.has('not-rendered'), false, JSON.stringify(overrides))
    }
  })

  it('never opens a PR or mints an App token', () => {
    assert.doesNotMatch(
      JSON.stringify(steps),
      /create-pull-request|create-github-app-token|app-token|pulls\.create\b/,
    )
  })

  it('gates artifact handling on the artifact and every API step on eligibility', () => {
    const artifactSteps = steps.filter(
      (step) =>
        ['candidates', 'compare'].includes(step.id ?? '') ||
        (['actions/checkout@v7.0.1', 'actions/download-artifact@v8'].includes(step.uses ?? '') &&
          ![
            'Load trusted screenshot stack policy',
            'Load trusted screenshot storage policy',
            'Download screenshot stack coverage request',
          ].includes(step.name ?? '')),
    )
    assert.equal(artifactSteps.length, 4)
    for (const step of artifactSteps)
      assert.equal(
        step.if,
        "steps.stack-request.outputs.current != 'false' && steps.discover.outputs.has-artifact == 'true'",
      )
    for (const name of [
      'Close legacy screenshot review PRs',
      'Delete superseded screenshot compare branches',
      'Link screenshot evidence from the parent',
    ]) {
      const step = steps.find((candidate) => candidate.name === name)
      assert.ok(step)
      assert.equal(
        step.if,
        "steps.stack-request.outputs.current != 'false' && steps.discover.outputs.eligible == 'true'",
      )
      assert.equal(step.with?.['github-token'], undefined)
    }
  })

  it('pushes the compare branch with the job token after validation, without blocking publication', () => {
    const index = (predicate: (step: (typeof steps)[number]) => boolean): number =>
      steps.findIndex(predicate)
    const compare = steps[index((step) => step.id === 'compare')]
    assert.ok(compare)
    assert.ok(index((step) => step.id === 'candidates') < index((step) => step.id === 'compare'))
    assert.equal(compare['continue-on-error'], true)
    assert.equal(compare.env?.['PUSH_TOKEN'], '${{ github.token }}')
    assert.match(compare.run ?? '', /git commit-tree "\$tree" -p HEAD/)
    assert.match(compare.run ?? '', /"\$commit:refs\/heads\/\$COMPARE_BRANCH"/)
    assert.doesNotMatch(compare.run ?? '', /git (?:config|commit |checkout|remote)/)
    assert.doesNotMatch(compare.run ?? '', /\$\{\{/)
    const checkout = steps.find((step) => step.uses === 'actions/checkout@v7.0.1')
    assert.ok(checkout?.with)
    assert.equal(checkout.with['persist-credentials'], false)
    assert.equal(checkout.with['fetch-depth'], 1, 'nothing needs the full PNG history')
  })
})

interface StatusWrite {
  sha: string
  state: string
  context: string
  description: string
  target_url?: string
}

async function gate(
  env: Record<string, string> = {},
  existing: { context: string; state: string; description: string }[] = [],
  options: {
    parent?: Parent
    missingLabel?: boolean
    createRace?: boolean
    removeMissing?: boolean
  } = {},
): Promise<{
  writes: StatusWrite[]
  outputs: Map<string, string>
  added: string[]
  removed: string[]
  created: string[]
}> {
  const writes: StatusWrite[] = []
  const outputs = new Map<string, string>()
  const added: string[] = []
  const removed: string[] = []
  const created: string[] = []
  await execute('Gate the parent on screenshot review', {
    context,
    core: {
      ...core,
      info: () => {},
      setOutput: (key: string, value: string) => outputs.set(key, value),
    },
    process: {
      env: {
        PARENT_NUMBER: '123',
        GATE_SHA: SHA,
        CANDIDATE_COUNT: '2',
        SCREENSHOT_EVIDENCE: 'render',
        RUN_ID: '99',
        ...env,
      },
    },
    github: {
      rest: {
        repos: {
          listCommitStatusesForRef: async ({ ref }: { ref: string }) => {
            assert.equal(ref, env['GATE_SHA'] ?? SHA)
            return { data: existing }
          },
          createCommitStatus: async (status: StatusWrite) => {
            writes.push(status)
          },
        },
        pulls: {
          get: async () => ({ data: options.parent ?? parent({ sha: env['GATE_SHA'] ?? SHA }) }),
        },
        issues: {
          getLabel: async () => {
            if (options.missingLabel) throw Object.assign(new Error('Not Found'), { status: 404 })
          },
          createLabel: async ({ name }: { name: string }) => {
            created.push(name)
            if (options.createRace)
              throw Object.assign(new Error('Already exists'), { status: 422 })
          },
          addLabels: async ({ labels }: { labels: string[] }) => {
            added.push(...labels)
          },
          removeLabel: async ({ name }: { name: string }) => {
            removed.push(name)
            if (options.removeMissing) throw Object.assign(new Error('Not Found'), { status: 404 })
          },
        },
      },
    },
  })
  return { writes, outputs, added, removed, created }
}

function statusOf(write: StatusWrite | undefined): string[] {
  assert.ok(write)
  assert.equal(write.sha, SHA)
  assert.equal(write.context, 'Screenshot review')
  assert.ok(write.description.length <= 140, write.description)
  return [write.state, write.description]
}

describe('blocking screenshot review gate', () => {
  it('serializes publication and decisions without replacing pending runs', () => {
    const concurrencySchema = z.object({
      concurrency: z.object({
        group: z.string(),
        queue: z.literal('max'),
        'cancel-in-progress': z.literal(false),
      }),
    })
    const publisher = concurrencySchema.parse(
      load(readFileSync('.github/workflows/publish-screenshot-candidates.yml', 'utf8')),
    )
    assert.match(
      publisher.concurrency.group,
      /format\('screenshot-review-\{0\}', github\.event\.workflow_run\.pull_requests\[0\]\.number\)/,
    )
    for (const name of ['screenshot-review-labels', 'screenshot-review-selection']) {
      const workflow = concurrencySchema.parse(
        load(readFileSync(`.github/workflows/${name}.yml`, 'utf8')),
      )
      assert.match(workflow.concurrency.group, /^screenshot-review-/)
    }
  })

  it('holds a head with candidates pending until a label decides', async () => {
    const { writes, outputs, added, removed } = await gate()
    assert.deepEqual(added, ['screenshots-need-review'])
    assert.deepEqual(removed, [])
    assert.equal(writes.length, 1)
    assert.deepEqual(statusOf(writes[0]), [
      'pending',
      '2 changed screenshots await review: label accept-screenshots or decline-screenshots',
    ])
    assert.equal(outputs.get('pending'), 'true')
    assert.deepEqual(statusOf((await gate({ CANDIDATE_COUNT: '1' })).writes[0]), [
      'pending',
      '1 changed screenshot awaits review: label accept-screenshots or decline-screenshots',
    ])
  })

  it('creates the review label when missing, including a concurrent creation', async () => {
    for (const createRace of [false, true]) {
      const result = await gate({}, [], { missingLabel: true, createRace })
      assert.deepEqual(result.created, ['screenshots-need-review'])
      assert.deepEqual(result.added, ['screenshots-need-review'])
    }
  })

  it('keeps the existing reminder without adding it again', async () => {
    const result = await gate({}, [], { parent: parent({ labels: ['screenshots-need-review'] }) })
    assert.deepEqual(result.added, [])
    assert.deepEqual(result.removed, [])
    assert.equal(result.writes[0]?.state, 'pending')
  })

  it('clears the reminder when no candidates remain or this head was reviewed', async () => {
    for (const description of [
      '',
      'Declined by @reviewer; no candidate committed',
      'Accepted by @reviewer; committed as def456def456',
    ]) {
      const result = await gate(
        { CANDIDATE_COUNT: description ? '2' : '0' },
        description ? [{ context: 'Screenshot review', state: 'success', description }] : [],
        { parent: parent({ labels: ['screenshots-need-review', 'ci-full'] }) },
      )
      assert.deepEqual(result.removed, ['screenshots-need-review'])
      assert.deepEqual(result.added, [])
    }
  })

  it('tolerates an already-removed reminder', async () => {
    const result = await gate({ CANDIDATE_COUNT: '0' }, [], {
      parent: parent({ labels: ['screenshots-need-review'] }),
      removeMissing: true,
    })
    assert.deepEqual(result.removed, ['screenshots-need-review'])
  })

  it('rechecks a pushed head independently of the previous head’s decision', async () => {
    const reviewed = await gate({}, [
      { context: 'Screenshot review', state: 'success', description: 'Declined by @reviewer' },
    ])
    assert.deepEqual(reviewed.added, [])
    const pushed = await gate({ GATE_SHA: 'f'.repeat(40) })
    assert.equal(pushed.writes[0]?.sha, 'f'.repeat(40))
    assert.equal(pushed.writes[0].state, 'pending')
    assert.deepEqual(pushed.added, ['screenshots-need-review'])
  })

  it('leaves labels alone if the PR moved, closed, or became external', async () => {
    for (const override of [
      { sha: 'f'.repeat(40) },
      { state: 'closed' },
      { repo: 'fork/agent-pane' },
    ]) {
      for (const count of ['0', '2']) {
        const result = await gate({ CANDIDATE_COUNT: count }, [], {
          parent: parent({ ...override, labels: ['screenshots-need-review'] }),
        })
        assert.deepEqual(result.removed, [])
        assert.deepEqual(result.added, [])
      }
    }
  })

  it('passes a head with no candidates, and an integration head unasked', async () => {
    for (const env of [{ CANDIDATE_COUNT: '' }, { CANDIDATE_COUNT: '0' }]) {
      const { writes, outputs } = await gate(env)
      assert.deepEqual(statusOf(writes[0]), ['success', 'No changed reference screenshots'])
      assert.equal(outputs.has('pending'), false)
    }
    const { writes } = await gate({ INTEGRATION: 'true', PARENT_NUMBER: '' })
    assert.deepEqual(statusOf(writes[0]), [
      'success',
      'Integration branch: screenshots were reviewed on the source PRs',
    ])
  })

  it('passes a proven no-eligible plan without E2E and pins automatic zero results to the source run', async () => {
    const result = await gate({ CANDIDATE_COUNT: '0', SCREENSHOT_EVIDENCE: 'no-eligible' })
    assert.deepEqual(statusOf(result.writes[0]), [
      'success',
      'No eligible reference screenshot specs (oracle plan)',
    ])
    for (const evidence of ['render', 'no-eligible']) {
      const current = await gate({ CANDIDATE_COUNT: '0', SCREENSHOT_EVIDENCE: evidence })
      assert.equal(
        current.writes[0]?.target_url,
        'https://github.com/copse-dev/agent-pane/actions/runs/99',
      )
    }
  })

  it('never treats missing evidence or an unreviewed reference-only follow-up as zero-candidate approval', async () => {
    for (const evidence of ['', 'reference-followup']) {
      const result = await gate({ CANDIDATE_COUNT: '0', SCREENSHOT_EVIDENCE: evidence })
      assert.equal(result.writes[0]?.state, 'pending')
    }
    const reviewed = await gate(
      { CANDIDATE_COUNT: '0', SCREENSHOT_EVIDENCE: 'reference-followup' },
      [
        {
          context: 'Screenshot review',
          state: 'success',
          description: 'Accepted by @reviewer; screenshot-only follow-up of abc123abc123',
        },
      ],
    )
    assert.deepEqual(reviewed.writes, [])
    assert.match(reviewed.outputs.get('decision') ?? '', /^Accepted by @reviewer/)
  })

  it('keeps a decision already recorded for this head when CI re-runs on it', async () => {
    for (const description of [
      'Declined by @reviewer; no candidate committed',
      'Accepted by @reviewer; committed as def456def456',
    ]) {
      const { writes, outputs } = await gate({}, [
        { context: 'CI Passed', state: 'success', description: 'Declined by @x' },
        { context: 'Screenshot review', state: 'success', description },
        { context: 'Screenshot review', state: 'pending', description: '2 changed…' },
      ])
      assert.deepEqual(writes, [])
      assert.equal(outputs.get('decision'), description)
    }
  })

  it('reopens a head whose latest review state is not a decision', async () => {
    for (const existing of [
      {
        context: 'Screenshot review',
        state: 'success',
        description: 'No changed reference screenshots',
      },
      { context: 'Screenshot review', state: 'error', description: 'Declined by @x' },
      { context: 'Screenshot review', state: 'pending', description: '2 changed…' },
    ]) {
      const { writes } = await gate({}, [existing])
      assert.equal(writes[0]?.state, 'pending', JSON.stringify(existing))
    }
  })

  it('sets the gate before best-effort cleanup and fails it closed if the job breaks first', () => {
    const index = (name: string): number => steps.findIndex((step) => step.name === name)
    const gateStep = steps.find((step) => step.name === 'Gate the parent on screenshot review')
    assert.equal(gateStep?.id, 'gate')
    assert.equal(
      gateStep.if,
      "steps.stack-request.outputs.current != 'false' && steps.discover.outputs.gate-sha != ''",
    )
    assert.ok(
      index('Validate and apply candidate PNGs') < index('Gate the parent on screenshot review'),
    )
    assert.ok(
      index('Gate the parent on screenshot review') < index('Close legacy screenshot review PRs'),
    )
    const failClosed = steps.at(-1)
    assert.equal(failClosed?.name, 'Fail the screenshot review closed')
    assert.equal(
      failClosed.if,
      "steps.stack-request.outputs.current != 'false' && failure() && steps.discover.outputs.gate-sha != ''",
    )
    assert.match(z.string().parse(failClosed.with?.['script']), /state: 'error'/)
  })
})

async function closeLegacyReviews(
  liveParent = parent(),
): Promise<{ closed: number[]; deleted: string[] }> {
  const closed: number[] = []
  const deleted: string[] = []
  const list = (): void => {}
  const repo = { full_name: 'copse-dev/agent-pane' }
  await execute('Close legacy screenshot review PRs', {
    context,
    core: { ...core, info: () => {} },
    process: { env: { PARENT_NUMBER: '123', EXPECTED_HEAD_SHA: SHA } },
    github: {
      rest: {
        pulls: {
          get: async () => ({ data: liveParent }),
          list,
          update: async ({ pull_number }: { pull_number: number }) => {
            closed.push(pull_number)
          },
        },
        git: {
          deleteRef: async ({ ref }: { ref: string }) => {
            deleted.push(ref)
            if (ref.endsWith('gone')) throw new Error('Reference does not exist')
          },
        },
      },
      paginate: async (method: unknown) => {
        assert.equal(method, list)
        return [
          { number: 455, head: { ref: 'screenshots/pr-123/gone', repo } },
          { number: 456, head: { ref: 'screenshots/pr-123/abc123abc123', repo } },
          { number: 457, head: { ref: 'screenshots/pr-123/abc', repo: { full_name: 'fork/x' } } },
          { number: 789, head: { ref: 'screenshots/pr-1234/abc123abc123', repo } },
          { number: 790, head: { ref: COMPARE_BRANCH, repo } },
        ]
      },
    },
  })
  return { closed, deleted }
}

describe('legacy screenshot review PR cleanup', () => {
  it('closes every open legacy review PR for a live parent and deletes its branch', async () => {
    assert.deepEqual(await closeLegacyReviews(), {
      closed: [455, 456],
      deleted: ['heads/screenshots/pr-123/gone', 'heads/screenshots/pr-123/abc123abc123'],
    })
  })

  it('does nothing when the parent moved or closed', async () => {
    for (const liveParent of [parent({ sha: 'new-tip' }), parent({ state: 'closed' })])
      assert.deepEqual(await closeLegacyReviews(liveParent), { closed: [], deleted: [] })
  })
})

async function cleanUpCompareBranches(
  env: Record<string, string> = {},
  liveParent = parent(),
  refs = [
    `refs/heads/${COMPARE_BRANCH}`,
    'refs/heads/screenshot-compare/pr-123/000000000000',
    'refs/heads/screenshot-compare/pr-123/111111111111',
  ],
): Promise<{ deleted: string[]; listed: string[]; failures: string[] }> {
  const deleted: string[] = []
  const listed: string[] = []
  const failures: string[] = []
  const listMatchingRefs = (): void => {}
  await execute('Delete superseded screenshot compare branches', {
    context,
    core: {
      ...core,
      info: () => {},
      setFailed: (message: string) => {
        failures.push(message)
      },
    },
    process: {
      env: {
        PARENT_NUMBER: '123',
        EXPECTED_HEAD_SHA: SHA,
        COMPARE_BRANCH,
        COMPARE_PUSHED: 'true',
        ...env,
      },
    },
    github: {
      rest: {
        pulls: { get: async () => ({ data: liveParent }) },
        git: {
          listMatchingRefs,
          deleteRef: async ({ ref }: { ref: string }) => {
            deleted.push(ref)
            // A concurrent deletion must not stop the rest of the cleanup.
            if (ref.endsWith('000000000000')) throw new Error('Reference does not exist')
          },
        },
      },
      paginate: async (method: unknown, params: { ref: string }) => {
        assert.equal(method, listMatchingRefs)
        listed.push(params.ref)
        return refs.map((ref) => ({ ref }))
      },
    },
  })
  return { deleted, listed, failures }
}

describe('screenshot compare branch cleanup', () => {
  it('deletes only superseded branches for the same parent while it is live at the expected head', async () => {
    const result = await cleanUpCompareBranches(undefined, undefined, [
      `refs/heads/${COMPARE_BRANCH}`,
      'refs/heads/screenshot-compare/pr-123/000000000000',
      'refs/heads/screenshot-compare/pr-123/111111111111',
      'refs/heads/screenshot-compare/pr-1234/222222222222',
      'refs/heads/screenshots/pr-123/333333333333',
    ])
    assert.deepEqual(result, {
      listed: ['heads/screenshot-compare/pr-123/'],
      deleted: [
        'heads/screenshot-compare/pr-123/000000000000',
        'heads/screenshot-compare/pr-123/111111111111',
      ],
      failures: [],
    })
  })

  it('keeps the same-head branch even when this run pushed nothing new', async () => {
    const { deleted } = await cleanUpCompareBranches({ COMPARE_PUSHED: '' })
    assert.equal(deleted.includes(`heads/${COMPARE_BRANCH}`), false)
    assert.equal(deleted.length, 2)
  })

  it('deletes only the just-pushed branch when the parent moved or closed', async () => {
    for (const liveParent of [parent({ sha: 'new-tip' }), parent({ state: 'closed' })]) {
      const result = await cleanUpCompareBranches(undefined, liveParent)
      assert.deepEqual(result, { deleted: [`heads/${COMPARE_BRANCH}`], listed: [], failures: [] })
    }
    const unpushed = await cleanUpCompareBranches(
      { COMPARE_PUSHED: '' },
      parent({ sha: 'new-tip' }),
    )
    assert.deepEqual(unpushed, { deleted: [], listed: [], failures: [] })
  })

  it('refuses a compare branch outside the parent prefix', async () => {
    for (const env of [
      { COMPARE_BRANCH: 'screenshot-compare/pr-1234/abc123abc123' },
      { COMPARE_BRANCH: 'main' },
      { PARENT_NUMBER: 'abc' },
    ]) {
      const result = await cleanUpCompareBranches(env)
      assert.deepEqual(result.deleted, [])
      assert.equal(result.failures.length, 1)
    }
  })
})

const PNG = Buffer.from('89504e470d0a1a0a0000', 'hex')

function writeFile(root: string, relative: string, content: string | Buffer): void {
  const path = join(root, relative)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
}

// Runs the real candidate step in a throwaway repository standing in for the
// shallow head checkout.
function applyCandidates(env: { FOCUS_SCREENSHOTS: string; FOCUS_SPECS: string }): string {
  const script = z
    .string()
    .parse(steps.find((step) => step.name === 'Validate and apply candidate PNGs')?.run)
  assert.doesNotMatch(script, /\$\{\{/)
  const root = mkdtempSync(join(tmpdir(), 'screenshot-candidates-'))
  try {
    const checkout = join(root, 'checkout')
    const candidates = join(root, 'candidates')
    const runnerTemp = join(root, 'runner')
    writeFile(checkout, 'package.json', JSON.stringify({ type: 'commonjs' }))
    mkdirSync(runnerTemp)
    writeFile(checkout, 'tests/e2e/screenshots/existing.png', PNG)
    writeFile(
      checkout,
      'tests/e2e/screenshots/manifest.json',
      serializeScreenshotManifest({
        version: 1,
        screenshots: { 'existing.png': { sha256: screenshotHash(PNG), bytes: PNG.length } },
      }),
    )
    for (const file of [
      'scripts/screenshot-candidates.mts',
      'scripts/lib/screenshot-manifest.mts',
      'scripts/lib/screenshot-review-manifest.mts',
      'scripts/lib/safe-json.mts',
      'scripts/lib/direct-execution.mts',
      'packages/std/package.json',
      'packages/std/src/unknown-value.ts',
      'packages/std/src/nullish.ts',
    ]) {
      const target = join(checkout, '.screenshot-policy', file)
      mkdirSync(dirname(target), { recursive: true })
      cpSync(file, target)
    }

    writeFile(
      checkout,
      'tests/e2e/pane.e2e.ts',
      "await saveElementScreenshot('.pane', 'spec-named.png')\nconst other = `${name}-dynamic.png`\n",
    )
    writeFile(checkout, 'tests/e2e/unchanged.e2e.ts', "await save('a-drift.png')\n")
    const git = (...args: string[]): void => {
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: checkout })
    }
    git('init', '-q')
    git('add', '.')
    git('commit', '-qm', 'head')
    for (const name of ['a-drift.png', 'existing.png', 'spec-named.png', 'z-touched.png']) {
      writeFile(
        candidates,
        `tests/e2e/screenshots/${name}`,
        Buffer.concat([PNG, Buffer.from(name)]),
      )
    }
    const output = join(runnerTemp, 'output')
    execFileSync('bash', ['-e', '-c', script], {
      cwd: checkout,
      env: {
        PATH: process.env['PATH'],
        CANDIDATE_ROOT: candidates,
        RUNNER_TEMP: runnerTemp,
        GITHUB_OUTPUT: output,
        ...env,
      },
    })
    return readFileSync(output, 'utf8')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

describe('screenshot candidate validation', () => {
  it('lists screenshots the PR touches first, each group in name order', () => {
    const output = applyCandidates({
      FOCUS_SCREENSHOTS: 'z-touched.png\n../escape.png',
      FOCUS_SPECS: 'tests/e2e/pane.e2e.ts\ntests/e2e/../../etc/passwd.e2e.ts',
    })
    assert.match(output, /^count=4$/m)
    const names = /^names=(.*)$/m.exec(output)?.[1] ?? ''
    assert.deepEqual(JSON.parse(names), [
      {
        name: 'spec-named.png',
        new: true,
        focus: true,
        sha256: screenshotHash(Buffer.concat([PNG, Buffer.from('spec-named.png')])),
      },
      {
        name: 'z-touched.png',
        new: true,
        focus: true,
        sha256: screenshotHash(Buffer.concat([PNG, Buffer.from('z-touched.png')])),
      },
      {
        name: 'a-drift.png',
        new: true,
        focus: false,
        sha256: screenshotHash(Buffer.concat([PNG, Buffer.from('a-drift.png')])),
      },
      {
        name: 'existing.png',
        new: false,
        focus: false,
        sha256: screenshotHash(Buffer.concat([PNG, Buffer.from('existing.png')])),
        beforeSha256: screenshotHash(PNG),
      },
    ])
  })

  it('keeps plain name order when the PR touches no screenshots', () => {
    const output = applyCandidates({ FOCUS_SCREENSHOTS: '', FOCUS_SPECS: '' })
    const names = /^names=(.*)$/m.exec(output)?.[1] ?? ''
    assert.deepEqual(
      z.array(z.object({ name: z.string(), focus: z.boolean() })).parse(JSON.parse(names)),
      ['a-drift.png', 'existing.png', 'spec-named.png', 'z-touched.png'].map((name) => ({
        name,
        focus: false,
      })),
    )
  })
})

async function publish(
  env: Record<string, string> = {},
  liveParent = parent(),
  previous = false,
  accepted: { parentSha?: string; invalid?: boolean } = {},
): Promise<{ bodies: string[]; deleted: string[]; disposition: string | undefined }> {
  let disposition: string | undefined
  const bodies: string[] = []
  const deleted: string[] = []
  const recordBody = async ({ body }: { body: string }): Promise<void> => {
    bodies.push(body)
  }
  await execute('Link screenshot evidence from the parent', {
    require: (path: string) => {
      if (path.endsWith('/screenshot-manifest.mts')) return manifestModule
      assert.match(path, /\/\.screenshot-policy\/scripts\/lib\/screenshot-review-manifest\.mts$/)
      return {
        validateManifestCompare: async (): ReturnType<typeof validateManifestCompare> => {
          if (accepted.invalid) throw new Error('Non-manifest change')
          const entry = (name: string, old = false): manifestModule.ScreenshotEntry => ({
            sha256: previewHash(name, old),
            bytes: 1,
          })
          return {
            before: {
              version: 1,
              screenshots: { 'accepted-existing.png': entry('accepted-existing.png', true) },
            },
            after: {
              version: 1,
              screenshots: {
                'accepted-existing.png': entry('accepted-existing.png'),
                'accepted-new.png': entry('accepted-new.png'),
              },
            },
            changed: ['accepted-existing.png', 'accepted-new.png'],
          }
        },
      }
    },
    context,
    core: {
      ...core,
      setOutput: (key: string, value: string) => {
        if (key === 'disposition') disposition = value
      },
    },
    process: {
      env: {
        GITHUB_WORKSPACE: '/workspace',
        PARENT_NUMBER: '123',
        EXPECTED_HEAD_SHA: SHA,
        ARTIFACT_ID: '42',
        ARTIFACT_EXPIRES_AT: '2026-09-27T03:11:41.000Z',
        COMPARE_BRANCH,
        COMPARE_PUSHED: 'true',
        COMPARE_COMMIT,
        CANDIDATE_NAMES: candidateNames([
          { name: 'b-new.png', new: true },
          { name: 'a-changed.png', new: false },
        ]),
        CANDIDATE_COUNT: '2',
        RUN_ID: '99',
        RUN_URL: 'https://github.com/copse-dev/agent-pane/actions/runs/99',
        ...env,
      },
    },
    github: {
      rest: {
        pulls: { get: async () => ({ data: liveParent }) },
        git: {
          getCommit: async ({ commit_sha }: { commit_sha: string }) => ({
            data: {
              parents: commit_sha === SHA ? [{ sha: accepted.parentSha ?? COMPARE_COMMIT }] : [],
              tree: { sha: commit_sha },
            },
          }),
          deleteRef: async ({ ref }: { ref: string }) => {
            deleted.push(ref)
          },
        },
        issues: { listComments: () => {}, updateComment: recordBody, createComment: recordBody },
      },
      paginate: async () =>
        previous
          ? [{ id: 7, user: { type: 'Bot' }, body: '<!-- copse-e2e-screenshot-review -->' }]
          : [],
    },
  })
  return { bodies, deleted, disposition }
}

describe('parent screenshot evidence comment', () => {
  it('links the compare view first, keeps the artifact, and gives the exact cherry-pick command', async () => {
    const { bodies } = await publish()
    assert.equal(bodies.length, 1)
    const body = bodies[0] ?? ''
    assert.ok(body.includes(`](${COMPARE_URL})`), body)
    assert.ok(body.indexOf(COMPARE_URL) < body.indexOf('actions/runs/99/artifacts/42'))
    assert.match(body, /for viewing only/)
    assert.ok(
      body.includes(
        '```sh\n' +
          `git fetch origin ${COMPARE_BRANCH} && git cherry-pick ${COMPARE_COMMIT}\n` +
          '```',
      ),
      body,
    )
    assert.ok(body.includes(`pnpm screenshots:accept --from ${COMPARE_COMMIT} <name>.png`))
    assert.match(body, /actions\/runs\/99\/artifacts\/42/)
    assert.match(body, /abc123abc123/)
    assert.match(body, /expires at `2026-09-27 03:11:41 UTC`/)
    assert.doesNotMatch(body, /14 days/)
    assert.match(body, /add `update-screenshots`, then remove it after that run/)
    assert.match(body, /Do not refresh references merely to absorb unrelated rendering drift/)
    assert.doesNotMatch(body, /review PR|screenshot PR|PNG review|merge (?:it|this)/i)
  })

  it('tells a labelled refresh to drop the label now that the full set is rendered', async () => {
    const body = (await publish({}, parent({ labels: ['update-screenshots'] }))).bodies[0] ?? ''
    assert.match(body, /rendered every reference because `update-screenshots` is set/)
    assert.match(body, /Remove the label now to avoid repeating full runs/)
    assert.ok(body.includes(`git cherry-pick ${COMPARE_COMMIT}`))
    assert.doesNotMatch(body, /review PR|screenshot PR/i)
  })

  it('tells the nightly drift refresh PR to commit stable drift, not to avoid it', async () => {
    const body = (await publish({}, parent({ ref: 'screenshot-refresh/main' }))).bodies[0] ?? ''
    assert.match(body, /This is the nightly screenshot drift refresh/)
    assert.match(body, /no ownership scoping/)
    assert.match(body, /Commit only stable, intended screenshots/)
    assert.doesNotMatch(
      body,
      /Do not refresh references merely to absorb unrelated rendering drift/,
    )
    assert.doesNotMatch(body, /add `update-screenshots`/)
    assert.ok(body.includes(`git cherry-pick ${COMPARE_COMMIT}`))
    // The same branch name into another base is an ordinary PR.
    const stacked =
      (await publish({}, parent({ ref: 'screenshot-refresh/main', base: 'release' }))).bodies[0] ??
      ''
    assert.match(stacked, /Do not refresh references merely to absorb unrelated rendering drift/)
  })

  it('uses neutral retention wording when artifact expiry metadata is absent', async () => {
    const body = (await publish({ ARTIFACT_EXPIRES_AT: '' })).bodies[0] ?? ''
    assert.match(body, /Artifact expiry is governed by repository retention/)
    assert.doesNotMatch(body, /retained for|expires at/)
  })

  it('previews before and after images pinned to immutable commits', async () => {
    const body = (await publish()).bodies[0] ?? ''
    const rows = body.split('\n').filter((line) => line.startsWith('| '))
    assert.deepEqual(rows, [
      '| Screenshot | Before | After |',
      '| --- | --- | --- |',
      `| \`a-changed.png\` | <img src="${RAW}/${previewHash('a-changed.png', true)}.png" width="360"> | ` +
        `<img src="${RAW}/${previewHash('a-changed.png')}.png" width="360"> |`,
      `| \`b-new.png\` | *new* | ` +
        `<img src="${RAW}/${previewHash('b-new.png')}.png" width="360"> |`,
    ])
    assert.doesNotMatch(
      body,
      /\/raw\/screenshot-compare/,
      'raw URLs must never name the mutable branch',
    )
    assert.doesNotMatch(body, /and \d+ more/)
    assert.ok(body.indexOf('| Screenshot |') < body.indexOf('actions/runs/99/artifacts/42'))
  })

  it('caps the preview at 20 sorted rows and points the rest at the compare view', async () => {
    const entries = Array.from({ length: 25 }, (_, index) => ({
      name: `shot-${String(24 - index).padStart(2, '0')}.png`,
      new: index % 2 === 0,
    }))
    const body =
      (await publish({ CANDIDATE_NAMES: candidateNames(entries), CANDIDATE_COUNT: '60' }))
        .bodies[0] ?? ''
    const names = body
      .split('\n')
      .filter((line) => line.startsWith('| `'))
      .map((line) => /^\| `([^`]+)`/.exec(line)?.[1])
    assert.deepEqual(
      names,
      Array.from({ length: 20 }, (_, index) => `shot-${String(index).padStart(2, '0')}.png`),
    )
    assert.ok(body.includes(`…and 40 more — see [the compare view](${COMPARE_URL}).`), body)
  })

  it('leads with screenshots the PR touches, even past the 20-row cap', async () => {
    const drift = Array.from({ length: 30 }, (_, index) => ({
      name: `a-drift-${String(index).padStart(2, '0')}.png`,
      new: false,
      focus: false,
    }))
    const touched = [
      { name: 'z-touched.png', new: false, focus: true },
      { name: 'y-touched.png', new: true, focus: true },
    ]
    const body =
      (
        await publish({
          CANDIDATE_NAMES: candidateNames([...drift, ...touched]),
          CANDIDATE_COUNT: '32',
        })
      ).bodies[0] ?? ''
    const names = body
      .split('\n')
      .filter((line) => line.startsWith('| `'))
      .map((line) => /^\| `([^`]+)`/.exec(line)?.[1])
    assert.deepEqual(names, [
      'y-touched.png',
      'z-touched.png',
      ...drift.slice(0, 18).map((entry) => entry.name),
    ])
    const touchedHeading = body.indexOf('**Screenshots this PR touches**')
    const otherHeading = body.indexOf('**Other changed screenshots**')
    assert.ok(touchedHeading > 0 && touchedHeading < body.indexOf('y-touched.png'), body)
    assert.ok(body.indexOf('z-touched.png') < otherHeading, body)
    assert.ok(otherHeading < body.indexOf('a-drift-00.png'), body)
    assert.ok(body.includes('…and 12 more'), body)
  })

  it('omits the other-screenshots heading when every preview is touched by the PR', async () => {
    const body =
      (
        await publish({
          CANDIDATE_NAMES: candidateNames([{ name: 'touched.png', new: false, focus: true }]),
          CANDIDATE_COUNT: '1',
        })
      ).bodies[0] ?? ''
    assert.ok(body.includes('**Screenshots this PR touches**'), body)
    assert.doesNotMatch(body, /Other changed screenshots/)
  })

  it('keeps a single untitled table when nothing is linked to the PR', async () => {
    const body = (await publish()).bodies[0] ?? ''
    assert.doesNotMatch(body, /Screenshots this PR touches|Other changed screenshots/)
  })

  it('keeps the comment far below GitHub’s size limit with the longest allowed names', async () => {
    const entries = Array.from({ length: 50 }, (_, index) => ({
      name: `${String(index).padStart(2, '0')}${'x'.repeat(240)}.png`,
      new: false,
    }))
    for (const labels of [[], ['update-screenshots']]) {
      const body =
        (
          await publish(
            { CANDIDATE_NAMES: candidateNames(entries), CANDIDATE_COUNT: '4096' },
            parent({ labels }),
          )
        ).bodies[0] ?? ''
      assert.equal(body.split('\n').filter((line) => line.startsWith('| `')).length, 20)
      assert.ok(body.includes('…and 4076 more'))
      assert.ok(body.length < 32_768, String(body.length))
    }
  })

  it('omits the preview rather than render unvalidated names or a mutable after-ref', async () => {
    for (const env of [
      { CANDIDATE_NAMES: candidateNames([{ name: '<script>.png', new: false }]) },
      {
        CANDIDATE_NAMES: candidateNames([
          { name: 'a.png', new: false },
          { name: '../x.png', new: true },
        ]),
      },
      { CANDIDATE_NAMES: '[{"name":"a.png","new":"yes"}]' },
      { CANDIDATE_NAMES: '[{"name":"a.png","new":false,"focus":"yes"}]' },
      { CANDIDATE_NAMES: 'not json' },
      { CANDIDATE_NAMES: '' },
    ]) {
      const body = (await publish(env)).bodies[0] ?? ''
      assert.doesNotMatch(body, /\| Screenshot \||<img/, JSON.stringify(env))
      assert.ok(body.includes(COMPARE_URL))
    }
  })

  it('never offers a cherry-pick or preview without an immutable compare commit', async () => {
    for (const env of [{ COMPARE_COMMIT: COMPARE_BRANCH }, { COMPARE_COMMIT: '' }]) {
      const body = (await publish(env)).bodies[0] ?? ''
      assert.doesNotMatch(body, /\| Screenshot \||<img|cherry-pick|compare\//, JSON.stringify(env))
      assert.match(
        body,
        /download the artifact, upload intended PNGs, and commit their manifest hashes/,
      )
    }
  })

  it('asks for a label decision in a replaceable block while the review is pending', async () => {
    const body = (await publish({ REVIEW_PENDING: 'true' })).bodies[0] ?? ''
    const start = body.indexOf('<!-- copse-screenshot-review-state -->')
    const end = body.indexOf('<!-- /copse-screenshot-review-state -->')
    assert.ok(start > body.indexOf('### Screenshot evidence') && end > start, body)
    const block = body.slice(start, end)
    assert.match(block, /`Screenshot review` check blocks merging/)
    assert.match(block, /`accept-screenshots` commits every candidate/)
    assert.match(block, /`decline-screenshots` passes the check and commits nothing/)
    assert.match(block, /Any push starts a new review/)
    assert.ok(end < body.indexOf(COMPARE_URL), 'the decision request leads the comment')
  })

  it('lists each candidate as a checkbox pinned to the head, ending with the trigger box', async () => {
    const body = (await publish({ REVIEW_PENDING: 'true' })).bodies[0] ?? ''
    const start = body.indexOf('<!-- copse-screenshot-review-state -->')
    const block = body.slice(start, body.indexOf('<!-- /copse-screenshot-review-state -->'))
    assert.match(block, /<!-- copse-screenshot-selection:[0-9a-f]{12} -->/)
    const lines = block.split('\n')
    assert.ok(
      lines.some((line) => /^- \[ \] `[A-Za-z0-9._-]+\.png`/.test(line)),
      block,
    )
    assert.equal(
      lines.filter((line) => line === '- [ ] **Commit the ticked screenshots**').length,
      1,
    )
    for (const env of [
      { COMPARE_PUSHED: '' },
      { COMPARE_COMMIT: '' },
      { CANDIDATE_NAMES: 'not json' },
    ]) {
      const without = (await publish({ REVIEW_PENDING: 'true', ...env })).bodies[0] ?? ''
      assert.doesNotMatch(
        without,
        /copse-screenshot-selection|Commit the ticked/,
        JSON.stringify(env),
      )
    }
    assert.doesNotMatch((await publish()).bodies[0] ?? '', /Commit the ticked/)
  })

  it('names the candidates the checklist cannot tick when the listing is capped', async () => {
    // screenshot-candidates.mts lists at most 50 names; CANDIDATE_COUNT is the
    // whole change. The note is presentation only: the compare commit still
    // carries every candidate, and the labels still accept or decline all.
    const entries = Array.from({ length: 50 }, (_, index) => ({
      name: `shot-${String(index).padStart(2, '0')}.png`,
      new: false,
      focus: index < 3,
    }))
    const capped =
      (
        await publish({
          REVIEW_PENDING: 'true',
          CANDIDATE_NAMES: candidateNames(entries),
          CANDIDATE_COUNT: '63',
        })
      ).bodies[0] ?? ''
    const boxes = capped.split('\n').filter((line) => /^- \[ \] `/.test(line))
    assert.equal(boxes.length, 50)
    const note = capped.indexOf('…and 13 more that this list cannot tick')
    assert.ok(note > 0, capped)
    assert.ok(note > capped.indexOf(boxes[49] ?? ''), 'the note follows the last checkbox')
    assert.ok(note < capped.indexOf('- [ ] **Commit the ticked screenshots**'))
    assert.ok(capped.slice(note).includes(`[the compare view](${COMPARE_URL})`), capped)
    assert.match(capped.slice(note), /pnpm screenshots:accept/)
    const complete =
      (
        await publish({
          REVIEW_PENDING: 'true',
          CANDIDATE_NAMES: candidateNames(entries),
          CANDIDATE_COUNT: '50',
        })
      ).bodies[0] ?? ''
    assert.doesNotMatch(complete, /cannot tick/)
    assert.equal(complete.split('\n').filter((line) => /^- \[ \] `/.test(line)).length, 50)
  })

  it('keeps a capped checklist with the longest allowed names below the comment limit', async () => {
    const entries = Array.from({ length: 50 }, (_, index) => ({
      name: `${String(index).padStart(2, '0')}${'x'.repeat(240)}.png`,
      new: false,
    }))
    const body =
      (
        await publish({
          REVIEW_PENDING: 'true',
          CANDIDATE_NAMES: candidateNames(entries),
          CANDIDATE_COUNT: '4096',
        })
      ).bodies[0] ?? ''
    assert.equal(body.split('\n').filter((line) => /^- \[ \] `/.test(line)).length, 50)
    assert.ok(body.includes('…and 4046 more that this list cannot tick'), body)
    assert.ok(body.length < 65_536, String(body.length))
  })

  it('puts each checkbox beside its before/after images instead of a separate table', async () => {
    const body = (await publish({ REVIEW_PENDING: 'true' })).bodies[0] ?? ''
    const lines = body.split('\n')
    const at = lines.indexOf('- [ ] `a-changed.png`')
    assert.ok(at >= 0, body)
    assert.equal(
      lines[at + 1],
      `  <img src="${RAW}/${previewHash('a-changed.png', true)}.png" width="360"> ` +
        `<img src="${RAW}/${previewHash('a-changed.png')}.png" width="360">`,
    )
    assert.equal(lines[at + 2], '- [ ] `b-new.png` *(new)*')
    assert.equal(lines[at + 3], `  <img src="${RAW}/${previewHash('b-new.png')}.png" width="360">`)
    assert.doesNotMatch(body, /\| Screenshot \|/)
  })

  it('offers accept only when there is a compare commit to fast-forward to', async () => {
    for (const env of [{ COMPARE_PUSHED: '' }, { COMPARE_COMMIT: '' }]) {
      const body = (await publish({ REVIEW_PENDING: 'true', ...env })).bodies[0] ?? ''
      assert.match(body, /`decline-screenshots` passes the check/)
      assert.doesNotMatch(body, /accept-screenshots/, JSON.stringify(env))
    }
  })

  it('shows a recorded decision instead of asking again, without markup from the status', async () => {
    const body =
      (await publish({ REVIEW_DECISION: 'Declined by @<b>x</b>`; no candidate committed' }))
        .bodies[0] ?? ''
    assert.match(body, /\*\*Reviewed:\*\* Declined by @bx\/b; no candidate committed\./)
    assert.doesNotMatch(body, /Review required|accept-screenshots/)
    assert.doesNotMatch((await publish()).bodies[0] ?? '', /copse-screenshot-review-state/)
  })

  it('passes candidate names to the comment through env, never the script text', () => {
    const step = steps.find(
      (candidate) => candidate.name === 'Link screenshot evidence from the parent',
    )
    assert.ok(step?.env)
    assert.equal(step.env['CANDIDATE_NAMES'], '${{ steps.candidates.outputs.names }}')
    assert.equal(step.env['CANDIDATE_COUNT'], '${{ steps.candidates.outputs.count }}')
    assert.equal(step.env['COMPARE_COMMIT'], '${{ steps.compare.outputs.commit }}')
    assert.doesNotMatch(z.string().parse(step.with?.['script']), /\$\{\{/)
  })

  it('falls back to the artifact alone when no compare branch was pushed', async () => {
    const { bodies } = await publish({ COMPARE_PUSHED: '' })
    assert.match(bodies[0] ?? '', /Changed reference candidates for `abc123abc123` are in/)
    assert.match(bodies[0] ?? '', /actions\/runs\/99\/artifacts\/42/)
    assert.doesNotMatch(bodies[0] ?? '', /compare\/|cherry-pick|<img/)
    assert.match(
      bodies[0] ?? '',
      /download the artifact, upload intended PNGs, and commit their manifest hashes/,
    )
  })

  it('deletes the just-pushed compare branch and posts no stale link when the parent advances', async () => {
    const result = await publish({}, parent({ sha: 'new-tip' }), true)
    assert.deepEqual(result, {
      bodies: [],
      deleted: [`heads/${COMPARE_BRANCH}`],
      disposition: 'superseded',
    })
    const unpushed = await publish({ COMPARE_PUSHED: '' }, parent({ state: 'closed' }), true)
    assert.deepEqual(unpushed, { bodies: [], deleted: [], disposition: 'superseded' })
  })

  it('links only accepted before/after images from a manifest-only follow-up', async () => {
    const decision = 'Accepted by @maintainer; screenshot-only follow-up of def456def456'
    const { bodies } = await publish(
      {
        ARTIFACT_ID: '',
        SCREENSHOT_EVIDENCE: 'reference-followup',
        REVIEW_DECISION: decision,
        TRUSTED_REVIEW_DECISION: decision,
      },
      parent(),
      true,
    )
    const body = bodies[0] ?? ''
    assert.match(body, /Accepted reference screenshots/)
    assert.ok(body.includes(`/commit/${SHA}`))
    assert.ok(body.includes(`${RAW}/${previewHash('accepted-existing.png', true)}.png`))
    assert.ok(body.includes(`${RAW}/${previewHash('accepted-existing.png')}.png`))
    assert.match(body, /accepted-new\.png.*\*new\*/)
    assert.doesNotMatch(body, /cherry-pick|compare\/|Commit the ticked|a-changed\.png|no filtered/)
  })

  it('does not publish accepted images from an untrusted or mismatched decision', async () => {
    const env = { ARTIFACT_ID: '', SCREENSHOT_EVIDENCE: 'reference-followup' }
    const decision = 'Accepted by @maintainer; screenshot-only follow-up of def456def456'
    const untrusted = await publish({ ...env, REVIEW_DECISION: decision }, parent(), true)
    const trusted = { ...env, TRUSTED_REVIEW_DECISION: decision }
    const mismatch = await publish(trusted, parent(), true, { parentSha: 'a'.repeat(40) })
    const invalid = await publish(trusted, parent(), true, { invalid: true })
    for (const result of [untrusted, mismatch, invalid]) {
      assert.match(result.bodies[0] ?? '', /no filtered screenshot candidates/)
      assert.doesNotMatch(result.bodies[0] ?? '', /Accepted reference screenshots|<img/)
    }
  })

  it('does not add no-change comments, but replaces an older evidence comment', async () => {
    const empty = await publish({ ARTIFACT_ID: '' })
    assert.deepEqual(empty.bodies, [])
    assert.equal(empty.disposition, 'no-comment-needed')
    assert.equal((await publish()).disposition, 'published')
    const { bodies } = await publish({ ARTIFACT_ID: '' }, parent(), true)
    assert.match(bodies[0] ?? '', /no filtered screenshot candidates/)
  })
})

async function report(
  scenario: {
    reason?: string
    statuses?: { context: string; state: string }[]
    comments?: { id: number; user: { type: string }; body: string }[]
    parent?: Parent
    removeLabel?: Error
  } = {},
): Promise<{ bodies: string[]; removed: string[] }> {
  const bodies: string[] = []
  const removed: string[] = []
  const listComments = (): void => {}
  await execute('Report a run that rendered no screenshots', {
    context,
    core: { ...core, info: () => {} },
    process: {
      env: {
        PARENT_NUMBER: '123',
        EXPECTED_HEAD_SHA: SHA,
        REASON: scenario.reason ?? 'e2e',
        RUN_ID: '99',
        RUN_URL: 'https://github.com/copse-dev/agent-pane/actions/runs/99',
      },
    },
    github: {
      rest: {
        repos: {
          listCommitStatusesForRef: async ({ ref }: { ref: string }) => {
            assert.equal(ref, SHA)
            return { data: scenario.statuses ?? [] }
          },
          // Reporting never writes a status: the head must keep reading as waiting.
          createCommitStatus: assert.fail,
        },
        pulls: {
          get: async () => ({
            data: scenario.parent ?? parent({ labels: ['screenshots-need-review'] }),
          }),
        },
        issues: {
          listComments,
          createComment: assert.fail,
          updateComment: async ({ comment_id, body }: { comment_id: number; body: string }) => {
            assert.equal(comment_id, 7)
            bodies.push(body)
          },
          removeLabel: async ({ name }: { name: string }) => {
            if (scenario.removeLabel) throw scenario.removeLabel
            removed.push(name)
          },
        },
      },
      paginate: async (method: unknown) => {
        assert.equal(method, listComments)
        return (
          scenario.comments ?? [
            {
              id: 7,
              user: { type: 'Bot' },
              body: '<!-- copse-e2e-screenshot-review -->\n**Waiting for CI on `abc123abc123`.**',
            },
          ]
        )
      },
    },
  })
  return { bodies, removed }
}

describe('reporting a run that rendered no screenshots', () => {
  it('replaces the waiting notice with what happened, keeping the comment markers', async () => {
    const { bodies, removed } = await report()
    assert.equal(bodies.length, 1)
    const body = bodies[0] ?? ''
    assert.ok(body.startsWith('<!-- copse-e2e-screenshot-review -->\n### Screenshot evidence\n'))
    assert.match(
      body,
      /<!-- copse-screenshot-review-state -->\n\*\*No screenshots for `abc123abc123`\.\*\* \[CI run 99\]\(https:\/\/github\.com\/copse-dev\/agent-pane\/actions\/runs\/99\) has no complete screenshot evidence: the run did not establish complete eligible screenshot coverage/,
    )
    assert.match(body, /<!-- \/copse-screenshot-review-state -->$/)
    assert.doesNotMatch(body, /- \[ \]|cherry-pick/)
    assert.deepEqual(removed, ['screenshots-need-review'])
  })

  it('names the green-run rule for a stack tip', async () => {
    const { bodies } = await report({ reason: 'stack' })
    assert.match(
      bodies[0] ?? '',
      /a declared stack tip publishes its combined screenshots only from a green run/,
    )
  })

  it('keeps evidence or a decision an earlier run recorded for this head', async () => {
    for (const state of ['pending', 'success']) {
      const { bodies, removed } = await report({
        statuses: [
          { context: 'CLA', state: 'success' },
          { context: 'Screenshot review', state },
        ],
      })
      assert.deepEqual(bodies, [], state)
      assert.deepEqual(removed, [])
    }
  })

  it('reports over a failed publication, which recorded no evidence', async () => {
    // Newest first: the fail-closed `error` replaced an older pending review.
    const { bodies } = await report({
      statuses: [
        { context: 'Screenshot review', state: 'error' },
        { context: 'Screenshot review', state: 'pending' },
      ],
    })
    assert.equal(bodies.length, 1)
    assert.match(bodies[0] ?? '', /\*\*No screenshots for `abc123abc123`\.\*\*/)
  })

  it('opens no comment, and leaves a moved or closed parent to a later run', async () => {
    assert.deepEqual((await report({ comments: [] })).bodies, [])
    for (const moved of [parent({ sha: 'new-tip' }), parent({ state: 'closed' })]) {
      const { bodies, removed } = await report({ parent: moved })
      assert.deepEqual(bodies, [])
      assert.deepEqual(removed, [])
    }
  })

  it('tolerates a reminder that is already gone', async () => {
    const { bodies } = await report({
      removeLabel: Object.assign(new Error('gone'), { status: 404 }),
    })
    assert.equal(bodies.length, 1)
    await assert.rejects(report({ removeLabel: Object.assign(new Error('boom'), { status: 500 }) }))
  })

  it('runs only when discovery found nothing rendered, and binds the run link to the event', () => {
    const step = steps.find(
      (candidate) => candidate.name === 'Report a run that rendered no screenshots',
    )
    assert.equal(step?.if, "steps.discover.outputs.not-rendered != ''")
    assert.equal(step.env?.['RUN_URL'], '${{ github.event.workflow_run.html_url }}')
    assert.equal(step.env['REASON'], '${{ steps.discover.outputs.not-rendered }}')
    const discover = steps.find((candidate) => candidate.id === 'discover')
    assert.equal(discover?.env?.['RUN_CONCLUSION'], '${{ github.event.workflow_run.conclusion }}')
  })

  it('keys rendering on the CI job that uploads the candidates', () => {
    // Discovery looks this job up by name; renaming it would silently report
    // every red run as unrendered.
    const ci = z
      .object({
        jobs: z.record(
          z.string(),
          z.object({
            name: z.string().optional(),
            needs: z.union([z.string(), z.array(z.string())]).optional(),
          }),
        ),
      })
      .parse(load(readFileSync('.github/workflows/ci.yml', 'utf8')))
    const job = ci.jobs['screenshot-artifacts']
    assert.ok(job)
    assert.equal(job.name, undefined)
    assert.deepEqual(job.needs, ['precheck', 'build', 'e2e'])
    assert.match(
      readFileSync('.github/workflows/ci.yml', 'utf8'),
      /name: reference-screenshot-candidates-\$\{\{ github\.run_id \}\}/,
    )
  })
})

async function closeParent(
  pulls: { number: number; head: { ref: string; repo: { full_name: string } } }[],
  refs: string[],
): Promise<{ closed: number[]; deleted: string[]; comments: number[] }> {
  const closed: number[] = []
  const deleted: string[] = []
  const comments: number[] = []
  const list = (): void => {}
  const listMatchingRefs = (): void => {}
  const script = closeSteps.find((step) => step.uses === 'actions/github-script@v9')?.with?.[
    'script'
  ]
  await runScript(script, {
    context,
    core: { ...core, info: () => {} },
    process: { env: { PARENT_NUMBER: '123' } },
    github: {
      rest: {
        pulls: {
          list,
          update: async ({ pull_number }: { pull_number: number }) => {
            closed.push(pull_number)
          },
        },
        issues: {
          createComment: async ({ issue_number }: { issue_number: number }) => {
            comments.push(issue_number)
          },
        },
        git: {
          listMatchingRefs,
          deleteRef: async ({ ref }: { ref: string }) => {
            deleted.push(ref)
            if (ref.endsWith('000000000000')) throw new Error('Reference does not exist')
          },
        },
      },
      paginate: async (method: unknown, params: { ref?: string }) => {
        if (method === listMatchingRefs) {
          assert.equal(params.ref, 'heads/screenshot-compare/pr-123/')
          return refs.map((ref) => ({ ref }))
        }
        assert.equal(method, list)
        return pulls
      },
    },
  })
  return { closed, deleted, comments }
}

describe('closing a screenshot parent', () => {
  const repo = { full_name: 'copse-dev/agent-pane' }

  it('deletes every compare branch for the parent even when no review PR is open', async () => {
    const result = await closeParent(
      [{ number: 789, head: { ref: 'screenshots/pr-789/abc123abc123', repo } }],
      [
        'refs/heads/screenshot-compare/pr-123/000000000000',
        'refs/heads/screenshot-compare/pr-123/abc123abc123',
        'refs/heads/screenshot-compare/pr-1234/abc123abc123',
      ],
    )
    assert.deepEqual(result, {
      closed: [],
      comments: [],
      deleted: [
        'heads/screenshot-compare/pr-123/000000000000',
        'heads/screenshot-compare/pr-123/abc123abc123',
      ],
    })
  })

  it('still closes orphaned review PRs and deletes their branches', async () => {
    const result = await closeParent(
      [
        { number: 456, head: { ref: 'screenshots/pr-123/abc123abc123', repo } },
        {
          number: 457,
          head: { ref: 'screenshots/pr-123/abc123abc123', repo: { full_name: 'fork/agent-pane' } },
        },
      ],
      ['refs/heads/screenshot-compare/pr-123/abc123abc123'],
    )
    assert.deepEqual(result, {
      closed: [456],
      comments: [456],
      deleted: [
        'heads/screenshot-compare/pr-123/abc123abc123',
        'heads/screenshots/pr-123/abc123abc123',
      ],
    })
  })
})

// A slow source run may finish after a body edit on the same commit. Its
// publication must not replace the evidence from the current declaration.
describe('superseded stack publications', () => {
  const declaration = `<!-- copse-screenshot-stack: #122@${'a'.repeat(40)} tip=#123 -->`
  const manifest = JSON.stringify({ declaration, number: 123, head: SHA, base: COMPARE_COMMIT })
  const live = { ...parent(), body: declaration, draft: false }

  async function preflight(
    text: string,
    pr = live,
    file: { symlink?: boolean; size?: number } = {},
  ): Promise<Map<string, string>> {
    const outputs = new Map<string, string>()
    await execute('Reject superseded screenshot stack publications', {
      context,
      process: { env: { PR_NUMBER: '123', HEAD_SHA: SHA, MANIFEST_PATH: '/coverage.json' } },
      core: { ...core, setOutput: (key: string, value: string) => outputs.set(key, value) },
      github: { rest: { pulls: { get: async () => ({ data: pr }) } } },
      require: (name: string) => {
        assert.equal(name, 'node:fs')
        return {
          lstatSync: (): {
            isFile: () => boolean
            isSymbolicLink: () => boolean
            size: number
          } => ({
            isFile: (): boolean => true,
            isSymbolicLink: (): boolean => file.symlink ?? false,
            size: file.size ?? Buffer.byteLength(text),
          }),
          readFileSync: (): string => text,
        }
      },
    })
    return outputs
  }

  it('admits only the live declaration and head before any publication writes', async () => {
    const current = await preflight(manifest)
    assert.equal(current.get('current'), 'true')
    assert.equal(current.get('declaration'), declaration)
    for (const changed of [
      { ...live, body: declaration.replace('a'.repeat(40), 'c'.repeat(40)) },
      { ...live, body: 'Stack removed' },
      { ...live, head: { ...live.head, sha: COMPARE_COMMIT } },
      { ...live, state: 'closed' },
      { ...live, draft: true },
    ]) {
      const result = await preflight(manifest, changed)
      assert.equal(result.get('current'), 'false')
      assert.equal(result.has('declaration'), false)
    }
  })

  it('keeps malformed, misattributed, oversized and symlinked manifests fail-closed', async () => {
    for (const text of [
      'not json',
      '{}',
      manifest.replace('"number":123', '"number":124'),
      manifest.replace(SHA, COMPARE_COMMIT),
      manifest + ' '.repeat(4097),
    ])
      await assert.rejects(preflight(text))
    await assert.rejects(preflight(manifest, live, { symlink: true }))
    await assert.rejects(preflight(manifest, { ...live, body: `${declaration}\n${declaration}` }))
  })

  it('guards every evidence/status mutation and checks staleness before candidate checkout', () => {
    const preflightIndex = steps.findIndex((step) => step.id === 'stack-request')
    const candidateCheckout = steps.findIndex(
      (step) => step.with?.['ref'] === '${{ steps.discover.outputs.head-sha }}',
    )
    assert.ok(preflightIndex >= 0 && preflightIndex < candidateCheckout)
    for (const name of [
      'Validate and apply candidate PNGs',
      'Push the view-only screenshot compare branch',
      'Gate the parent on screenshot review',
      'Close legacy screenshot review PRs',
      'Delete superseded screenshot compare branches',
      'Link screenshot evidence from the parent',
      'Attest combined screenshot stack coverage',
      'Fail the screenshot review closed',
    ])
      assert.match(
        steps.find((step) => step.name === name)?.if ?? '',
        /steps\.stack-request\.outputs\.current != 'false'/,
        name,
      )
  })

  it('does not overwrite a newer review if the declaration changes during a failed publication', async () => {
    for (const body of [
      declaration,
      declaration.replace('a'.repeat(40), 'c'.repeat(40)),
      'Stack removed',
    ]) {
      const writes: unknown[] = []
      await execute('Fail the screenshot review closed', {
        context,
        core,
        process: { env: { PR_NUMBER: '123', GATE_SHA: SHA, STACK_DECLARATION: declaration } },
        github: {
          rest: {
            pulls: { get: async () => ({ data: { ...live, body } }) },
            repos: {
              createCommitStatus: async (payload: unknown) => {
                writes.push(payload)
              },
            },
          },
        },
      })
      assert.equal(writes.length, body === declaration ? 1 : 0)
    }
  })
})
