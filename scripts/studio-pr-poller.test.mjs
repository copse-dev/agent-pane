import { test } from 'node:test'
import assert from 'node:assert/strict'
import { identity, boundedDiff, findingsFrom, review } from './studio-pr-poller.mjs'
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
