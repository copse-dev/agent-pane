import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  cachingGitHubBackend,
  invalidateGitHubReadCache,
  resetGitHubReadCacheForTest,
} from './github-read-cache.ts'
import { branchMergedPrCache, branchPrCache, type BranchPrResult } from '../branch-pr-cache.ts'
import type { GitHubBackend, PrRef } from './backend.ts'
import type {
  GhCliStatus,
  GhIssueSummary,
  GhPrChecksState,
  GhPrDetails,
  GhPrFileDiff,
  PrActionResult,
} from '@shared/types/git.ts'

const REF: PrRef = { owner: 'octo', repo: 'demo', number: 7 }
const ROOT = '/projects/demo'

const status: GhCliStatus = {
  installed: true,
  authenticated: true,
  username: 'octo',
  message: null,
}

function emptyBackend(calls: { status: number; details: number; approve: number }): GitHubBackend {
  const ok: PrActionResult = { ok: true, backend: 'api', message: 'ok' }
  return {
    kind: 'api',
    getStatus: async (): Promise<GhCliStatus> => {
      calls.status++
      return status
    },
    listMyOpenPrs: async () => [],
    listWorkspaceOpenPrs: async () => [],
    getPrDetails: async (): Promise<GhPrDetails> => {
      calls.details++
      const details: GhPrDetails = {
        owner: REF.owner,
        repo: REF.repo,
        number: REF.number,
        title: 'T',
        url: 'https://github.com/octo/demo/pull/7',
        state: 'OPEN',
        body: '',
        files: [],
      }
      return details
    },
    getPrFileDiff: async (): Promise<GhPrFileDiff | null> => null,
    getPrChecksState: async (): Promise<GhPrChecksState> => 'success',
    listWorkspaceOpenIssues: async () => ({ issues: [], hasMore: false }),
    getIssue: async (): Promise<GhIssueSummary | null> => null,
    searchWorkspaceIssues: async () => [],
    createPr: async () => ok,
    rerunFailedRuns: async () => ok,
    approvePr: async (): Promise<PrActionResult> => {
      calls.approve++
      return ok
    },
    markPrReady: async () => ok,
    mergePr: async () => ok,
    enableAutoMerge: async () => ok,
    replyToReviewThread: async () => ok,
    setReviewThreadResolved: async () => ok,
  }
}

afterEach((): void => {
  resetGitHubReadCacheForTest()
})

describe('cachingGitHubBackend', () => {
  it('serves a second status read from cache', async () => {
    const calls = { status: 0, details: 0, approve: 0 }
    const backend = cachingGitHubBackend(emptyBackend(calls))
    await backend.getStatus(ROOT)
    await backend.getStatus(ROOT)
    assert.equal(calls.status, 1)
  })

  it('refetches after invalidateGitHubReadCache', async () => {
    const calls = { status: 0, details: 0, approve: 0 }
    const backend = cachingGitHubBackend(emptyBackend(calls))
    await backend.getStatus(ROOT)
    invalidateGitHubReadCache()
    await backend.getStatus(ROOT)
    assert.equal(calls.status, 2)
  })

  it('refetches when the refresh lands while a read is in flight', async () => {
    // `clear` used to drop only the stored entry, so a refresh during a read was
    // handed that same pre-refresh promise — and its answer then filled the slot
    // for the whole 60s TTL, with GitHub never asked again.
    const calls = { status: 0, details: 0, approve: 0 }
    let release = (): void => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const inner = emptyBackend(calls)
    const backend = cachingGitHubBackend({
      ...inner,
      getStatus: async (): Promise<GhCliStatus> => {
        calls.status++
        if (calls.status === 1) await gate
        return status
      },
    })

    const inFlight = backend.getStatus(ROOT)
    await Promise.resolve()
    invalidateGitHubReadCache()

    const afterRefresh = backend.getStatus(ROOT)
    release()
    await Promise.all([inFlight, afterRefresh])

    assert.equal(calls.status, 2, 'the refresh must issue its own read')
    // And the first read's late answer must not have re-filled the cleared slot.
    await backend.getStatus(ROOT)
    assert.equal(calls.status, 2, 'the refreshed value is what stays cached')
  })

  for (const ok of [true, false]) {
    it(`invalidates branch observations only after a successful PR mutation (${String(ok)})`, async () => {
      const calls = { status: 0, details: 0, approve: 0 }
      const result: PrActionResult = { ok, backend: 'api', message: 'result' }
      const backend = cachingGitHubBackend({
        ...emptyBackend(calls),
        createPr: async () => result,
        approvePr: async () => result,
        mergePr: async () => result,
        markPrReady: async () => result,
        enableAutoMerge: async () => result,
        rerunFailedRuns: async () => result,
      })
      const actions: Array<() => Promise<PrActionResult>> = [
        (): Promise<PrActionResult> =>
          backend.createPr(ROOT, {
            owner: 'octo',
            repo: 'demo',
            title: 'PR',
            body: 'Body',
            head: 'feature',
            base: 'main',
          }),
        (): Promise<PrActionResult> => backend.approvePr(ROOT, REF),
        (): Promise<PrActionResult> => backend.mergePr(ROOT, REF, 'a'.repeat(40)),
        (): Promise<PrActionResult> => backend.markPrReady(ROOT, REF),
        (): Promise<PrActionResult> => backend.enableAutoMerge(ROOT, REF),
        (): Promise<PrActionResult> => backend.rerunFailedRuns(ROOT, REF),
      ]
      for (const action of actions) {
        let reads = 0
        let mergedReads = 0
        const load = async (): Promise<BranchPrResult> => {
          reads++
          return { ok: false, pr: null }
        }
        const loadMerged = async (): Promise<BranchPrResult<{ sha: string; label: string }>> => {
          mergedReads++
          return { ok: false, pr: null }
        }
        await branchPrCache.get('branch', load)
        await branchMergedPrCache.get('branch', loadMerged)
        await action()
        await branchPrCache.get('branch', load)
        await branchMergedPrCache.get('branch', loadMerged)
        assert.equal(reads, ok ? 2 : 1)
        assert.equal(mergedReads, ok ? 2 : 1, 'the merged-PR base is re-read alongside')
        branchPrCache.invalidate()
        branchMergedPrCache.invalidate()
      }
    })
  }

  it('drops PR details after a write', async () => {
    const calls = { status: 0, details: 0, approve: 0 }
    const backend = cachingGitHubBackend(emptyBackend(calls))
    await backend.getPrDetails(ROOT, REF)
    await backend.getPrDetails(ROOT, REF)
    assert.equal(calls.details, 1)
    await backend.approvePr(ROOT, REF)
    await backend.getPrDetails(ROOT, REF)
    assert.equal(calls.details, 2)
    assert.equal(calls.approve, 1)
  })
})
