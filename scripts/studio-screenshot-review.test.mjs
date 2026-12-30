import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import test from 'node:test'
import { reviewScreenshot } from './studio-screenshot-review.mjs'

const repo = 'copse-dev/agent-pane',
  github = 'https://github.com/' + repo
const head = 'a'.repeat(40),
  compare = 'b'.repeat(40)
const pr = '23',
  comment = '41',
  item = 'demo.png'
const input = { pr, comment, item, head }
const branch = 'screenshot-compare/pr-23/' + head.slice(0, 12)
const path = 'tests/e2e/screenshots/manifest.json'
function png(marker) {
  const bytes = Buffer.alloc(33)
  Buffer.from('89504e470d0a1a0a', 'hex').copy(bytes)
  bytes.writeUInt32BE(13, 8)
  bytes.write('IHDR', 12)
  bytes.writeUInt32BE(25, 16)
  bytes.writeUInt32BE(50, 20)
  bytes.writeUInt8(marker, 32)
  return bytes
}
const images = new Map(
  [png(1), png(2)].map((b) => [createHash('sha256').update(b).digest('hex'), b]),
)
const [before, after] = images.keys()
function manifest(sha256) {
  const raw = Buffer.from(
    JSON.stringify({ version: 1, screenshots: { [item]: { sha256, bytes: 33 } } }),
  )
  const sha = createHash('sha1')
    .update('blob ' + raw.length + '\0')
    .update(raw)
    .digest('hex')
  return {
    sha,
    type: 'file',
    path,
    encoding: 'base64',
    size: raw.length,
    content: raw.toString('base64'),
  }
}
function fixture() {
  return new Map([
    [
      'pulls/23',
      {
        state: 'open',
        head: { sha: head, repo: { full_name: repo } },
        base: { repo: { full_name: repo } },
      },
    ],
    [
      'issues/comments/41',
      {
        user: { login: 'github-actions[bot]' },
        performed_via_github_app: { slug: 'github-actions' },
        issue_url: 'https://api.github.com/repos/' + repo + '/issues/23',
        body: [
          '<!-- copse-e2e-screenshot-review -->',
          '**[View the changed reference screenshots](' +
            github +
            '/compare/' +
            head +
            '...' +
            branch +
            ')**',
          'git fetch origin ' + branch + ' && git cherry-pick ' + compare,
          'The same candidates are in [the screenshot artifact](' +
            github +
            '/actions/runs/51/artifacts/52) from [CI run 51](' +
            github +
            '/actions/runs/51).',
        ].join('\n'),
      },
    ],
    [
      'actions/runs/51',
      {
        head_sha: head,
        path: '.github/workflows/ci.yml',
        status: 'completed',
        event: 'pull_request',
        repository: { full_name: repo },
        head_repository: { full_name: repo },
        conclusion: 'success',
        run_attempt: 2,
        pull_requests: [{ number: 23 }],
      },
    ],
    [
      'actions/runs/51/jobs?filter=latest&per_page=100',
      {
        jobs: [
          {
            name: 'screenshot-artifacts',
            conclusion: 'success',
            run_id: 51,
            run_attempt: 2,
            started_at: '2026-12-03T10:00:00Z',
            completed_at: '2026-12-03T10:05:00Z',
          },
        ],
      },
    ],
    [
      'actions/artifacts/52',
      {
        id: 52,
        workflow_run: { id: 51, head_sha: head },
        name: 'reference-screenshot-candidates-51',
        created_at: '2026-12-03T10:04:00Z',
        expired: false,
        digest: 'sha256:' + 'b'.repeat(64),
      },
    ],
    ['git/ref/heads/' + branch, { object: { sha: compare } }],
    [
      'commits/' + compare + '?per_page=100',
      {
        sha: compare,
        parents: [{ sha: head }],
        commit: {
          message:
            'chore(e2e): update reference screenshots for #23\n\nRendered by CI run 51 at ' +
            head.slice(0, 12) +
            '.',
        },
        files: [{ status: 'modified', filename: path }],
      },
    ],
    ['contents/' + path + '?ref=' + head, manifest(before)],
    ['contents/' + path + '?ref=' + compare, manifest(after)],
  ])
}
async function request(url, options) {
  assert.equal(options.redirect, 'error')
  if (url.endsWith('/models'))
    return globalThis.Response.json({
      models: [
        {
          key: 'google/gemma-4-31b',
          capabilities: { vision: true },
          loaded_instances: [{ id: 'google/gemma-4-31b' }],
        },
      ],
    })
  if (url.endsWith('/chat/completions')) {
    assert.equal(url, 'http://127.0.0.1:1234/v1/chat/completions')
    const payload = JSON.parse(options.body)
    assert.equal(payload.model, 'google/gemma-4-31b')
    assert.equal(payload.tools, undefined)
    assert.deepEqual(
      payload.messages[0].content.filter((c) => c.type === 'image_url').map((c) => c.image_url.url),
      [...images.values()].map((b) => 'data:image/png;base64,' + b.toString('base64')),
    )
    return globalThis.Response.json({
      choices: [
        {
          finish_reason: 'stop',
          message: {
            content:
              '```json\n' +
              JSON.stringify({
                verdict: 'regression',
                before: 'Visible buttons',
                after: 'Buttons clipped',
              }) +
              '\n```',
          },
        },
      ],
    })
  }
  const key = /\/([a-f0-9]{64})\.png$/.exec(url)?.[1]
  assert.ok(
    url.startsWith('https://pub-7ec931b58a7b480ba1cd3e535dc12f3c.r2.dev/') && images.has(key),
  )
  return new globalThis.Response(images.get(key))
}
test('only data PNGs are sent to loopback and a one-pair response is not PR approval', async () => {
  const github = fixture()
  const result = await reviewScreenshot(input, (p) => github.get(p), request)
  assert.equal(result.status, 'one-pair-reviewed')
  assert.equal(result.result.verdict, 'regression')
  assert.equal(result.evidence.comparison, 'committed head reference to CI-rendered candidate')
})
test('read-only evidence verifies both digests and requires no local model', async () => {
  const github = fixture()
  const checks = []
  const result = await reviewScreenshot(
    { ...input, evidenceOnly: true },
    (p) => github.get(p),
    (url, opts) => {
      checks.push(url)
      return request(url, opts)
    },
  )
  assert.equal(result.pixelInference, false)
  assert.equal(checks.length, 2)
  assert.ok(checks.every((url) => url.startsWith('https://')))
})
test('untrusted, stale, expired and tampered evidence sends no images for inference', async () => {
  for (const [key, mutate, expected] of [
    [
      'pulls/23',
      (o) => {
        o.head.sha = compare
      },
      /exact head/,
    ],
    [
      'issues/comments/41',
      (o) => {
        o.user.login = 'author'
      },
      /canonical/,
    ],
    [
      'actions/artifacts/52',
      (o) => {
        o.expired = true
      },
      /artifact identity/,
    ],
    [
      'actions/artifacts/52',
      (o) => {
        o.created_at = '2026-12-03T09:00:00Z'
      },
      /artifact identity/,
    ],
    [
      'actions/runs/51',
      (o) => {
        o.run_attempt = 3
      },
      /exact CI run attempt/i,
    ],
    [
      'git/ref/heads/' + branch,
      (o) => {
        o.object.sha = head
      },
      /Compare commit/,
    ],
    [
      'commits/' + compare + '?per_page=100',
      (o) => {
        o.commit.message = 'another run'
      },
      /Compare commit/,
    ],
    [
      'contents/' + path + '?ref=' + compare,
      (o) => {
        o.sha = head
      },
      /manifest blob/,
    ],
  ]) {
    const github = fixture()
    mutate(github.get(key))
    await assert.rejects(
      reviewScreenshot(
        input,
        (p) => github.get(p),
        () => assert.fail('no downloads'),
      ),
      expected,
    )
  }
  const github = fixture()
  await assert.rejects(
    reviewScreenshot(
      input,
      (p) => github.get(p),
      async () => new globalThis.Response(png(0)),
    ),
    /digest/,
  )
})
test('unloaded or truncated model yields incomplete, never clean', async () => {
  const github = fixture()
  for (const endpoint of ['/models', '/chat/completions']) {
    const result = await reviewScreenshot(
      input,
      (p) => github.get(p),
      (url, opts) =>
        url.endsWith(endpoint)
          ? Promise.resolve(
              globalThis.Response.json(
                endpoint === '/models'
                  ? { models: [] }
                  : { choices: [{ finish_reason: 'length' }] },
              ),
            )
          : request(url, opts),
    )
    assert.equal(result.status, 'incomplete')
    assert.equal(result.pixelInference, false)
  }
})
