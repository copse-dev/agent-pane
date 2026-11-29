import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mockGitHubBackend, resetMockBackendStateForTest } from './mock-backend.ts'
import { MOCK_GH_PR_NUMBER, MOCK_GH_WORKSPACE_PR_NUMBER } from '../gh-pr-mock.ts'

const REF = { owner: 'copse-dev', repo: 'copse-panel', number: MOCK_GH_PR_NUMBER }
const WORKSPACE_REF = {
  owner: 'copse-dev',
  repo: 'copse-panel',
  number: MOCK_GH_WORKSPACE_PR_NUMBER,
}

beforeEach(() => {
  process.env['COPSE_PANEL_MOCK_GH'] = '1'
  process.env['COPSE_PANEL_MOCK_GH_STATUS'] = 'ready'
  resetMockBackendStateForTest()
})

afterEach(() => {
  delete process.env['COPSE_PANEL_MOCK_GH']
  delete process.env['COPSE_PANEL_MOCK_GH_STATUS']
  delete process.env['COPSE_PANEL_MOCK_GH_ACTIONS']
  delete process.env['COPSE_PANEL_MOCK_GH_MANY_ISSUES']
  resetMockBackendStateForTest()
})

describe('mockGitHubBackend', () => {
  it('merges only the displayed head and then refreshes to merged', async () => {
    await mockGitHubBackend.enableAutoMerge(null, REF)
    const before = await mockGitHubBackend.getPrDetails(null, REF)
    assert.ok(before?.headRefOid)
    assert.equal((await mockGitHubBackend.mergePr(null, REF, 'b'.repeat(40))).ok, false)
    assert.equal((await mockGitHubBackend.getPrDetails(null, REF))?.state, 'OPEN')
    assert.equal((await mockGitHubBackend.mergePr(null, REF, before.headRefOid)).ok, true)
    assert.equal((await mockGitHubBackend.getPrDetails(null, REF))?.state, 'MERGED')
    assert.equal((await mockGitHubBackend.getPrDetails(null, REF))?.autoMergeEnabled, false)
  })
  it('returns a SAML authorization failure for the linked PR fixture', async () => {
    await assert.rejects(
      mockGitHubBackend.getPrDetails(null, {
        owner: 'duckduckgo',
        repo: 'privacy-configuration',
        number: 6059,
      }),
      /Resource protected by organization SAML enforcement/,
    )
  })

  it('pages through all open-issue fixtures without a total ceiling', async () => {
    process.env['COPSE_PANEL_MOCK_GH_MANY_ISSUES'] = '1'
    const first = await mockGitHubBackend.listWorkspaceOpenIssues(null, 1, 20)
    const second = await mockGitHubBackend.listWorkspaceOpenIssues(null, 2, 20)
    assert.equal(first.issues.length, 20)
    assert.equal(first.hasMore, true)
    assert.equal(second.issues.length, 5)
    assert.equal(second.hasMore, false)
  })

  it('records an approval on the PR details', async () => {
    const result = await mockGitHubBackend.approvePr(null, REF)
    assert.equal(result.ok, true)
    assert.equal(result.backend, 'mock')
    const details = await mockGitHubBackend.getPrDetails(null, REF)
    assert.equal(details?.reviewDecision, 'APPROVED')
  })

  it('shows replies and resolution changes on the PR details, only for its own threads', async () => {
    const threadId = 'PRRT_mock_failed_first'
    assert.equal(
      (await mockGitHubBackend.replyToReviewThread(null, REF, threadId, 'Sorted now.')).ok,
      true,
    )
    assert.equal(
      (await mockGitHubBackend.setReviewThreadResolved(null, REF, threadId, true)).ok,
      true,
    )
    const thread = (await mockGitHubBackend.getPrDetails(null, REF))?.activity?.reviewThreads.find(
      (item) => item.id === threadId,
    )
    assert.ok(thread)
    assert.equal(thread.isResolved, true)
    assert.equal(thread.comments.at(-1)?.body, 'Sorted now.')
    const elsewhere = await mockGitHubBackend.replyToReviewThread(
      null,
      WORKSPACE_REF,
      threadId,
      'x',
    )
    assert.equal(elsewhere.ok, false)
  })

  it('enables auto-merge idempotently', async () => {
    const first = await mockGitHubBackend.enableAutoMerge(null, REF)
    assert.equal(first.strategy, 'squash')
    assert.equal(first.noop, undefined)
    assert.equal((await mockGitHubBackend.getPrDetails(null, REF))?.autoMergeEnabled, true)
    const second = await mockGitHubBackend.enableAutoMerge(null, REF)
    assert.equal(second.noop, true)
  })

  it('re-runs the seeded failed run on the workspace PR', async () => {
    const result = await mockGitHubBackend.rerunFailedRuns(null, WORKSPACE_REF)
    assert.equal(result.rerunCount, 1)
    // Second run finds nothing left to re-run.
    const again = await mockGitHubBackend.rerunFailedRuns(null, WORKSPACE_REF)
    assert.equal(again.noop, true)
    assert.equal(again.rerunCount, 0)
  })

  it('is a no-op for mark-ready unless the actions fixture seeds a draft', async () => {
    assert.equal((await mockGitHubBackend.markPrReady(null, REF)).noop, true)
  })

  it('transitions a seeded draft to ready under COPSE_PANEL_MOCK_GH_ACTIONS', async () => {
    process.env['COPSE_PANEL_MOCK_GH_ACTIONS'] = '1'
    resetMockBackendStateForTest()
    assert.equal((await mockGitHubBackend.getPrDetails(null, REF))?.isDraft, true)
    const result = await mockGitHubBackend.markPrReady(null, REF)
    assert.equal(result.ok, true)
    assert.equal(result.noop, undefined)
    assert.equal((await mockGitHubBackend.getPrDetails(null, REF))?.isDraft, false)
  })
})
