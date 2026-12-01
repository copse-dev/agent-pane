import { z } from 'zod'

/** A repository's allowed merge methods, as reported by the GitHub API. */
export interface RepoMergeConfig {
  squash?: boolean | undefined
  merge?: boolean | undefined
  rebase?: boolean | undefined
}

export type AutoMergeStrategy = 'squash' | 'merge' | 'rebase'

const repositorySchema = z.object({
  allow_squash_merge: z.boolean().optional(),
  allow_merge_commit: z.boolean().optional(),
  allow_rebase_merge: z.boolean().optional(),
  allow_auto_merge: z.boolean().optional(),
  archived: z.boolean().optional(),
  disabled: z.boolean().optional(),
  permissions: z.object({ push: z.boolean().optional() }).optional(),
})

/** Unknown repository settings never advertise a write action. */
export function repositoryMergeSupport(value: unknown): {
  merge: boolean
  autoMerge: boolean
  strategy: AutoMergeStrategy | null
} {
  const repo = repositorySchema.safeParse(value).data
  const strategy = repo?.allow_squash_merge
    ? 'squash'
    : repo?.allow_merge_commit
      ? 'merge'
      : repo?.allow_rebase_merge
        ? 'rebase'
        : null
  const merge = !!strategy && repo?.permissions?.push === true && !repo.archived && !repo.disabled
  return { merge, autoMerge: merge && repo.allow_auto_merge === true, strategy }
}

/**
 * Pick an auto-merge strategy from the repo's allowed methods, preferring
 * squash → merge → rebase (copse's ordering). Returns null when the repo
 * permits none — enabling auto-merge would just error. When the config is
 * unknown (empty object, e.g. the settings call failed) we optimistically
 * default to squash, since it is GitHub's most common default.
 */
export function chooseAutoMergeStrategy(config: RepoMergeConfig): AutoMergeStrategy | null {
  const known =
    config.squash !== undefined || config.merge !== undefined || config.rebase !== undefined
  if (!known) return 'squash'
  if (config.squash) return 'squash'
  if (config.merge) return 'merge'
  if (config.rebase) return 'rebase'
  return null
}
