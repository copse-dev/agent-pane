import type { GhPrSummary } from '@shared/types/git.ts'
import { githubPrKey } from '@shared/git/github-pr-url.ts'

/** A pull request identified only by repo + number (e.g. parsed from chat). */
export interface PrRef {
  owner: string
  repo: string
  number: number
}

/**
 * Synthetic title for a chat-linked PR we couldn't enrich from a listing —
 * cross-repo, or closed/merged so it's absent from the open-PR pools. The row's
 * number column already shows `#<n>`, so this stands in only until (if ever) a
 * real title is known.
 */
export function placeholderPrTitle(number: number): string {
  return `PR #${String(number)}`
}

/** Whether `pr` carries only the synthetic placeholder title, not a real one. */
export function isPlaceholderPr(pr: GhPrSummary): boolean {
  return pr.title === placeholderPrTitle(pr.number)
}

/**
 * Text shown in a list row's title slot. An unenriched PR's placeholder title
 * just restates the `#<n>` number column beside it, so show the source repo
 * instead — real context for cross-repo references, and no duplication.
 */
export function prListDisplayTitle(pr: GhPrSummary): string {
  return isPlaceholderPr(pr) ? `${pr.owner}/${pr.repo}` : pr.title
}

/**
 * Whether `pr` matches a user-typed filter query (issue #2482). Case-insensitive
 * against the PR number (with or without a leading `#`), title, head branch name,
 * and author login. An empty/whitespace-only query matches everything.
 */
export function prMatchesFilter(pr: GhPrSummary, query: string): boolean {
  const trimmed = query.trim()
  if (!trimmed) return true
  const needle = (trimmed.startsWith('#') ? trimmed.slice(1) : trimmed).toLocaleLowerCase()
  if (!needle) return true
  const haystacks = [String(pr.number), pr.title, pr.headRefName, pr.authorLogin]
  return haystacks.some((value) => value?.toLocaleLowerCase().includes(needle) ?? false)
}

/**
 * Merge chat-linked refs with fetched PR pools into one de-duplicated list.
 * Linked refs lead (enriched from the pools when present, else a placeholder
 * summary); remaining pool PRs follow in order.
 */
export function mergePrLists(linked: PrRef[], pools: GhPrSummary[][]): GhPrSummary[] {
  const seen = new Set<string>()
  const merged: GhPrSummary[] = []
  const known = pools.flat()
  for (const ref of linked) {
    const key = githubPrKey(ref)
    if (seen.has(key)) continue
    seen.add(key)
    const fromPools = known.find((pr) => githubPrKey(pr) === key)
    merged.push(
      fromPools ?? {
        ...ref,
        title: placeholderPrTitle(ref.number),
        url: `https://github.com/${ref.owner}/${ref.repo}/pull/${String(ref.number)}`,
        state: 'OPEN',
      },
    )
  }
  for (const pool of pools) {
    for (const pr of pool) {
      const key = githubPrKey(pr)
      if (seen.has(key)) continue
      seen.add(key)
      merged.push(pr)
    }
  }
  return merged
}

/** Suggested next steps from known signals. None of these establish merge eligibility. */
export const PR_INBOX_GROUPS = [
  'Needs a fix',
  'For review',
  'Waiting on CI',
  'Drafts',
  'Check status',
  'Closed or merged',
] as const

export type PrInboxGroup = (typeof PR_INBOX_GROUPS)[number]

export function prInboxGroup(
  lifecycle: string,
  checks: GhPrSummary['checks'] | 'unavailable',
  title: { conflicts?: boolean; isDraft?: boolean } | undefined,
): PrInboxGroup {
  if (lifecycle === 'CLOSED' || lifecycle === 'MERGED') return 'Closed or merged'
  if (lifecycle !== 'OPEN') return 'Check status'
  if (title?.conflicts || checks === 'failure') return 'Needs a fix'
  if (checks === 'pending') return 'Waiting on CI'
  if (title?.isDraft) return 'Drafts'
  return checks === 'success' ? 'For review' : 'Check status'
}
