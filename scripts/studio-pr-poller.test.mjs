import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  identity,
  boundedDiff,
  sourceSignals,
  findingsFrom,
  review,
  commentCandidates,
  publishInline,
} from './studio-pr-poller.mjs'
const repo = 'copse-dev/agent-pane',
  base = 'a'.repeat(40),
  head = 'b'.repeat(40),
  other = 'c'.repeat(40)
const pr = {
  number: 23,
  state: 'open',
  draft: false,
  base: { repo: { full_name: repo }, ref: 'main', sha: base },
  head: { repo: { full_name: repo }, sha: head },
  changed_files: 1,
}
const diff = {
  merge_base_commit: { sha: base },
  commits: [{ sha: head }],
  files: [{ filename: 'send.ts', patch: '-send()\n+confirm() && send()' }],
}
const good = {
  choices: [
    {
      finish_reason: 'stop',
      message: {
        content: JSON.stringify({
          findings: [
            { kind: 'routine-confirmation', path: 'send.ts', detail: 'Routine send is now gated.' },
          ],
        }),
      },
    },
  ],
}
test('identity accepts only full same-repository main PR identities and excludes drafts', () => {
  assert.equal(identity(pr), base + ':' + head)
  assert.equal(identity({ ...pr, draft: true }), null)
  assert.equal(identity({ ...pr, head: { repo: { full_name: 'fork/repo' }, sha: head } }), null)
  assert.equal(identity({ ...pr, head: { ...pr.head, sha: 'bad' } }), null)
})
test('flags missing, over-budget, and unrepresented files', () => {
  assert.equal(boundedDiff(diff, 1).incomplete, false)
  assert.equal(boundedDiff(diff, 2).incomplete, true)
  assert.equal(boundedDiff(diff, 1, 1).files.length, 0)
  assert.equal(boundedDiff({ files: [{ filename: 'binary.png' }] }, 1).incomplete, true)
})
test('rejects unfinished, invented-path, and malformed findings', () => {
  assert.equal(findingsFrom(good, new Set(['send.ts'])).length, 1)
  assert.throws(() => findingsFrom(good, new Set(['other.ts'])))
  assert.throws(() => findingsFrom({ choices: [{ finish_reason: 'length' }] }, new Set()))
})
test('exact commit paths, no model tools and no stale publication', async () => {
  let reads = 0
  const request = async (path) => {
    if (path.startsWith('/compare/')) {
      assert.equal(path, '/compare/' + base + '...' + head + '?per_page=1&page=1')
      return { data: diff }
    }
    assert.equal(path, '/pulls/23')
    return { data: ++reads === 1 ? pr : { ...pr, head: { ...pr.head, sha: other } } }
  }
  const infer = async (body) => {
    assert.equal(body.tools, undefined)
    assert.match(body.messages[1].content, /confirm/)
    return { data: good }
  }
  const result = await review(pr, { request, infer })
  assert.deepEqual([result.status, result.findings], ['stale', []])
})
test('timeout and partial coverage never imply a pass', async () => {
  const request = async (path) => ({ data: path.startsWith('/compare/') ? diff : pr })
  assert.equal(
    (
      await review(pr, {
        request,
        infer: async () => {
          throw new Error('deadline')
        },
      })
    ).status,
    'incomplete',
  )
  const partial = { ...pr, changed_files: 2 }
  assert.equal(
    (
      await review(partial, {
        request: async (path) => ({ data: path.startsWith('/compare/') ? diff : partial }),
        infer: async () => ({ data: good }),
      })
    ).status,
    'partial-input',
  )
})

test('reserves source interaction and consent slices before large test fixtures', () => {
  const oversized =
    '@@ -10,2 +10,130 @@\n' + '+const placeholder = "long fixture content"\n'.repeat(100)
  const dispatch =
    oversized + '+const confirmation = await protectedPromptReview.review(win, options)\n'
  const input = boundedDiff(
    {
      files: [
        {
          filename: 'src/main/services/protected-prompt.test.ts',
          patch: oversized,
          status: 'modified',
        },
        {
          filename: 'src/main/windows/protected-prompt-review.ts',
          patch: '@@ -1 +1 @@\n+export function openReview() {}',
          status: 'added',
        },
        { filename: 'src/main/index.ts', patch: dispatch, status: 'modified' },
        {
          filename: 'src/renderer/controller/message-queue.ts',
          patch: '@@ -1 +1 @@\n+dispatchAgentRun()',
          status: 'modified',
        },
      ],
    },
    4,
    4200,
  )
  const paths = input.files.map((file) => file.path)
  assert.ok(paths.indexOf('src/main/index.ts') >= 0)
  assert.ok(paths.indexOf('src/main/windows/protected-prompt-review.ts') >= 0)
  assert.ok(paths.indexOf('src/renderer/controller/message-queue.ts') >= 0)
  assert.match(
    input.files.find((file) => file.path === 'src/main/index.ts').patch,
    /protectedPromptReview\.review/,
  )
  assert.ok(JSON.stringify(input.files).length <= 4200)
  assert.ok(input.incomplete)
})

test('flags only exact added review and cancellation on the human non-scheduled branch', () => {
  const sample = {
    path: 'src/main/dispatch.ts',
    patch: [
      '@@ -1 +1 @@',
      '+if (!scheduled) {',
      '+  const result = await protectedPromptReview.review(win, {',
      "+    kind: 'human',",
      '+  })',
      "+  if (!result) return 'cancelled'",
      '+}',
    ].join('\n'),
  }
  assert.deepEqual(sourceSignals([sample]), [
    { kind: 'review-before-human-send', path: sample.path },
  ])
  for (const patch of [
    sample.patch.replace("'human'", "'machine'"),
    sample.patch.replace('!result', '!permission'),
    sample.patch.replace('!scheduled', 'enableBackgroundAccess'),
  ]) {
    assert.deepEqual(sourceSignals([{ ...sample, patch }]), [])
  }
  assert.deepEqual(sourceSignals([{ ...sample, path: 'src/main/dispatch.test.ts' }]), [])
})

test('inline candidate uses reviewed RIGHT line and ignores removed or incomplete hunks', () => {
  const result = {
    pr: 100,
    base: 'a'.repeat(40),
    head: 'b'.repeat(40),
    status: 'completed',
    sourceSignals: [{ kind: 'review-before-human-send', path: 'src/main/index.ts' }],
  }
  const good = makeCommentPatch()
  const records = commentCandidates(result, { files: [good] }, 1)
  assert.deepEqual(
    records.map(({ path, line }) => ({ path, line })),
    [{ path: 'src/main/index.ts', line: 12 }],
  )
  assert.equal(
    commentCandidates({ ...result, status: 'partial-input' }, { files: [good] }, 1).length,
    0,
  )
  assert.equal(
    commentCandidates({ ...result, status: 'incomplete' }, { files: [good] }, 1).length,
    0,
  )
  assert.equal(commentCandidates(result, { files: [{ ...good, deletions: 2 }] }, 1).length, 0)
  assert.equal(
    commentCandidates(
      result,
      { files: [{ ...good, patch: good.patch.replace("'human'", "'machine'") }] },
      1,
    ).length,
    0,
  )
  assert.equal(
    commentCandidates(
      result,
      {
        files: [
          { ...good, patch: good.patch.replace('const input = draft', 'if (!optedIn) return') },
        ],
      },
      1,
    ).length,
    0,
  )
  assert.equal(
    commentCandidates(
      result,
      { files: [{ ...good, patch: good.patch.replace('!reply', '!different') }] },
      1,
    ).length,
    0,
  )
  assert.equal(commentCandidates(result, { files: [good] }, 2).length, 0)
  assert.equal(commentCandidates({ ...result, sourceSignals: [] }, { files: [good] }, 1).length, 0)
})

function makeCommentPatch() {
  return {
    filename: 'src/main/index.ts',
    status: 'modified',
    additions: 4,
    deletions: 1,
    patch: [
      '@@ -10,4 +10,7 @@',
      ' if (!scheduled) {',
      '   const input = draft',
      '-  submit(input)',
      '+  const reply = await protectedPromptReview.review(input, {',
      "+    kind: 'human',",
      '+  })',
      "+  if (!reply) return 'cancelled'",
      ' }',
    ].join('\n'),
  }
}
const inlineResult = {
  pr: 100,
  base: 'a'.repeat(40),
  head: 'b'.repeat(40),
  status: 'completed',
  sourceSignals: [{ kind: 'review-before-human-send', path: 'src/main/index.ts' }],
  findings: [{ detail: '@copse-dev [malicious](https://example.org)' }],
}
const snapshot = async () => ({ compare: { files: [makeCommentPatch()] }, changedFiles: 1 })
test('inline publisher opts in, never copies inference output, dedupes from App history across heads', async () => {
  const existing = []
  const request = async (path, method, payload) => {
    if (!method) return { data: existing }
    assert.equal(path, '/repos/copse-dev/agent-pane/pulls/100/comments')
    assert.equal(method, 'POST')
    existing.push({ body: payload.body, performed_via_github_app: { id: 55 }, payload })
    return { data: {} }
  }
  const opts = {
    enabled: false,
    stillCurrent: async () => true,
    readSnapshot: snapshot,
    request,
    appId: 55,
  }
  await publishInline(inlineResult, opts)
  assert.equal(existing.length, 0)
  opts.enabled = true
  await publishInline(inlineResult, opts)
  assert.equal(existing.length, 1)
  const { body, ...anchor } = existing[0].payload
  assert.deepEqual(anchor, {
    commit_id: inlineResult.head,
    path: 'src/main/index.ts',
    line: 12,
    side: 'RIGHT',
  })
  assert.doesNotMatch(body, /@|example\.org|malicious/u)
  await publishInline({ ...inlineResult, head: 'c'.repeat(40) }, opts)
  assert.equal(existing.length, 1)
})
test('inline publisher stops if head moves during the read or history cap prevents dedupe', async () => {
  let calls = 0
  let writes = 0
  const opts = {
    enabled: true,
    stillCurrent: async () => ++calls === 1,
    readSnapshot: snapshot,
    request: async (_p, method) => {
      if (method) writes++
      return { data: [] }
    },
    appId: 55,
  }
  await publishInline(inlineResult, opts)
  assert.equal(writes, 0)
  let pages = 0
  opts.stillCurrent = async () => true
  opts.request = async (_p, method) => {
    if (method) writes++
    pages++
    return { data: Array(100).fill({}) }
  }
  await publishInline(inlineResult, opts)
  assert.equal(pages, 3)
  assert.equal(writes, 0)
})
