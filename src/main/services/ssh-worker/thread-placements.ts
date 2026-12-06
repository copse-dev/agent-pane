import { z } from 'zod'
import { storageGet, storageUpdate } from '../storage/storage.ts'
import type { SeededProject } from './ssh-worker-seed.ts'
import type { CarriedCheckout } from './thread-checkout-carry.ts'

/**
 * Threads of a project on this computer that live on an SSH host for now
 * (`docs/plans/harness-worker-roadmap.md`, R10 step 1). A placed thread's
 * turns run on that host as an SSH project's do, rooted at the thread's own
 * checkout there; its other threads stay here.
 */
export interface ThreadPlacement {
  projectId: string
  threadId: string
  hostId: string
  /** The thread's checkout on the host. */
  root: string
  placedAt: number
  /** The checkout that went with it (R10 step 2), to bring back by. */
  checkout?: CarriedCheckout
}

export const THREAD_PLACEMENTS_KEY = 'threadPlacements'

const id = z.string().regex(/^[\w-]{1,128}$/)
const sha = z.string().regex(/^[a-f0-9]{40}$/)
const placementSchema = z.object({
  projectId: id,
  threadId: id,
  hostId: z.string().min(1).max(256),
  root: z.string().startsWith('/').max(4096),
  placedAt: z.number().int().nonnegative(),
  checkout: z
    .object({
      workspace: z.string().startsWith('/').max(4096),
      branch: z.string().min(1).max(200),
      base: sha,
      snapshot: sha,
      setAside: sha.nullable(),
    })
    .optional(),
})

function parsePlacements(value: unknown): ThreadPlacement[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((entry) => {
    const parsed = placementSchema.safeParse(entry)
    if (!parsed.success) return []
    const { checkout, ...placement } = parsed.data
    return [checkout === undefined ? placement : { ...placement, checkout }]
  })
}

/** Every placed thread, as the profile records them. */
export function threadPlacements(
  read: () => unknown = () => storageGet(THREAD_PLACEMENTS_KEY),
): ThreadPlacement[] {
  return parsePlacements(read())
}

export function threadPlacementOf(
  projectId: string,
  threadId: string,
  placements: readonly ThreadPlacement[] = threadPlacements(),
): ThreadPlacement | null {
  return (
    placements.find((entry) => entry.projectId === projectId && entry.threadId === threadId) ?? null
  )
}

/** Record a thread as living on a host, replacing where it was before. */
export function recordThreadPlacement(placement: ThreadPlacement): Promise<void> {
  return storageUpdate(THREAD_PLACEMENTS_KEY, (current) => [
    ...parsePlacements(current).filter(
      (entry) => entry.projectId !== placement.projectId || entry.threadId !== placement.threadId,
    ),
    placement,
  ])
}

/** The thread lives on this computer again. */
export function forgetThreadPlacement(projectId: string, threadId: string): Promise<void> {
  return storageUpdate(THREAD_PLACEMENTS_KEY, (current) =>
    parsePlacements(current).filter(
      (entry) => entry.projectId !== projectId || entry.threadId !== threadId,
    ),
  )
}

const projectSchema = z.looseObject({
  id: z.string().min(1),
  name: z.string(),
  path: z.string().min(1),
  sshHost: z.string().min(1).optional(),
  missing: z.boolean().optional(),
})

/**
 * Where a thread's turns run when it is not this computer: its project's SSH
 * host, or the host it was placed on, as the project the worker there sees.
 */
export function sshTurnPlaceOf(
  projects: unknown,
  projectId: string,
  threadId: string | undefined,
  placements: readonly ThreadPlacement[] = threadPlacements(),
): { hostId: string; project: SeededProject; placed: boolean } | null {
  if (!Array.isArray(projects)) return null
  for (const entry of projects) {
    const parsed = projectSchema.safeParse(entry)
    if (!parsed.success || parsed.data.id !== projectId) continue
    const found = parsed.data
    if (found.missing === true) return null
    if (found.sshHost !== undefined)
      return {
        hostId: found.sshHost,
        project: { id: found.id, name: found.name, path: found.path },
        placed: false,
      }
    const placed =
      threadId === undefined ? null : threadPlacementOf(projectId, threadId, placements)
    if (placed === null) return null
    return {
      hostId: placed.hostId,
      project: { id: found.id, name: found.name, path: placed.root },
      placed: true,
    }
  }
  return null
}
