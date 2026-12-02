/**
 * Which shared-store writes a turn host may make (#4617). A host's writes reach
 * the profile through the app, live or kept for the next app, and nothing on
 * the line proves who sent them. So this is an allowlist: the records a host
 * turn keeps for itself, and caches. Anything else, above all a credential, a
 * remembered grant or a setting that widens what runs without asking, changes
 * only where the user changes it, and a host's write to it is refused.
 *
 * Some keys a host must write could also widen access. For those only the
 * narrow change a turn makes is accepted, checked against what the key holds.
 */

import { isDeepStrictEqual } from 'node:util'
import { AUTOMATIONS_PLUGIN_ID } from '@copse/agent/plugins/automations-plugin.ts'
import { isRecord } from '@shared/unknown-value.ts'
import type { ProfileStoreChange } from '../turn-worker/read-only-profile-store.ts'

/**
 * A key as the host's store writes one: dotted plain names. The stores read a
 * key themselves (escapes, brackets), so any other spelling could save under
 * a name this check never saw.
 */
const PLAIN_SEGMENT = /^[A-Za-z0-9_:-]+$/
const UNSAFE_SEGMENTS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype'])

function isPlainKey(key: string): boolean {
  return key
    .split('.')
    .every((segment) => PLAIN_SEGMENT.test(segment) && !UNSAFE_SEGMENTS.has(segment))
}

/** A narrowed key: whether `next` is a change a host turn makes to `current`. */
type NarrowCheck = (current: unknown, next: unknown) => boolean

const AUTOMATIONS_STORAGE_KEY = `plugin.${AUTOMATIONS_PLUGIN_ID}.storage`

/** Per-thread config records a host turn keeps (`<prefix><threadId>`). */
const HOST_CONFIG_PREFIXES: readonly string[] = [
  'remote-agent-session:',
  'managed-agent-session:',
  'openai-agent-owner:',
]

function sameExcept(a: unknown, b: unknown, fields: ReadonlySet<string>): boolean {
  if (!isRecord(a) || !isRecord(b)) return false
  const strip = (row: Record<string, unknown>): Record<string, unknown> =>
    Object.fromEntries(Object.entries(row).filter(([field]) => !fields.has(field)))
  return isDeepStrictEqual(strip(a), strip(b))
}

/** What an array key holds now: absent reads as empty, anything else as itself. */
function rowsOf(current: unknown): unknown[] | null {
  if (current === undefined) return []
  return Array.isArray(current) ? current : null
}

/** The same rows, in order, each the same apart from `fields`. */
function rowsSameExcept(current: unknown, next: unknown, fields: ReadonlySet<string>): boolean {
  const before = rowsOf(current)
  if (before === null || !Array.isArray(next) || next.length !== before.length) return false
  return before.every((row, index) => sameExcept(row, next[index], fields))
}

const ACP_PROBED_FIELDS: ReadonlySet<string> = new Set([
  'availableModels',
  'modelsProbedAt',
  'availablePermissionModes',
  'availableConfigOptions',
])

const SCHEDULE_RUN_FIELDS: ReadonlySet<string> = new Set([
  'updatedAt',
  'lastRunAt',
  'lastCreatedThreadId',
  'lastWorktreeLimitAt',
  'lastWorktreeLimitBlockedBy',
  'lastProblem',
])

const PENDING_CREATION: ReadonlySet<string> = new Set(['pendingCreation'])

/**
 * Every owner kept in order (a pending one may be committed), with new ones
 * only added after them.
 */
function subthreadOwnersGrow(current: unknown, next: unknown): boolean {
  const before = rowsOf(current)
  if (before === null || !Array.isArray(next) || next.length < before.length) return false
  return before.every((row, index) => {
    const after: unknown = next[index]
    if (isDeepStrictEqual(row, after)) return true
    // Committing drops `pendingCreation`, and nothing else.
    return (
      isRecord(row) &&
      row['pendingCreation'] === true &&
      isRecord(after) &&
      !('pendingCreation' in after) &&
      sameExcept(row, after, PENDING_CREATION)
    )
  })
}

/** Settings a host turn writes. */
const HOST_SETTINGS: ReadonlyMap<string, NarrowCheck | null> = new Map<string, NarrowCheck | null>([
  // Caches of what a model or provider offers.
  ['modelCardProbeCache', null],
  ['openRouterPricing', null],
  // A subthread a host turn starts is recorded under its parent.
  ['threadSubthreadOwners', subthreadOwnersGrow],
  // An agent's probed models are stamped on its existing entry.
  [
    'registeredAcpAgents',
    (current, next): boolean => rowsSameExcept(current, next, ACP_PROBED_FIELDS),
  ],
])

/** Config keys a host turn writes, exactly. */
const HOST_CONFIG: ReadonlyMap<string, NarrowCheck | null> = new Map<string, NarrowCheck | null>([
  // A schedule's run record, on the schedules there are.
  [
    AUTOMATIONS_STORAGE_KEY,
    (current, next): boolean => rowsSameExcept(current, next, SCHEDULE_RUN_FIELDS),
  ],
])

function hostKey(store: string, key: string): { narrow: NarrowCheck | null } | null {
  if (!isPlainKey(key)) return null
  if (store === 'settings') {
    const narrow = HOST_SETTINGS.get(key)
    return narrow === undefined ? null : { narrow }
  }
  if (store !== 'config') return null
  const narrow = HOST_CONFIG.get(key)
  if (narrow !== undefined) return { narrow }
  const prefix = HOST_CONFIG_PREFIXES.find((candidate) => key.startsWith(candidate))
  // A thread's record is one top-level key.
  return prefix !== undefined && key.length > prefix.length && !key.includes('.')
    ? { narrow: null }
    : null
}

/**
 * Whether a host may not make `change` in `store`, where the key holds
 * `current` (undefined when absent). A narrowed key takes only the change a
 * turn makes to it, and is never deleted.
 */
export function refusesHostChange(
  store: string,
  change: ProfileStoreChange,
  current: unknown,
): boolean {
  const allowed = hostKey(store, change.key)
  if (allowed === null) return true
  if (allowed.narrow === null) return false
  if ('deleted' in change) return true
  return !allowed.narrow(current, change.value)
}
