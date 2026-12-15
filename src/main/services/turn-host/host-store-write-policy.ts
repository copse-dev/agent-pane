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
import { isAcpTuningCategory } from '@shared/acp.ts'
import { isRecord } from '@shared/unknown-value.ts'
import { runPromptDigest } from '../automations/run-prompt-digest.ts'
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

/** `configId → category` of the config options an agent row caches. */
function optionCategories(row: unknown): Map<unknown, unknown> {
  const options = isRecord(row) ? row['availableConfigOptions'] : undefined
  const pairs = Array.isArray(options)
    ? options
        .filter(isRecord)
        .map((option): [unknown, unknown] => [option['configId'], option['category']])
    : []
  return new Map(pairs)
}

/**
 * A cached option's category decides whether changing its selection asks in
 * Copse's own window (`high-risk-settings.ts`), so a host may add options it
 * probed but not relabel one already stored, such as a mode as reasoning
 * effort. Nor may it drop an option that is asked about: dropping it in one
 * write and adding its `configId` back as effort in the next would relabel it
 * all the same. Only an effort or tuning option may be dropped.
 */
function keepsOptionCategories(current: unknown, next: unknown): boolean {
  const before = rowsOf(current) ?? []
  return before.every((row, index) => {
    const after = optionCategories(Array.isArray(next) ? next[index] : undefined)
    return [...optionCategories(row)].every(([id, category]) =>
      after.has(id) ? after.get(id) === category : isAcpTuningCategory(category),
    )
  })
}

const SCHEDULE_RUN_FIELDS: ReadonlySet<string> = new Set([
  'updatedAt',
  'lastRunAt',
  'lastCreatedThreadId',
  'lastWorktreeLimitAt',
  'lastWorktreeLimitBlockedBy',
  'lastProblem',
])

/**
 * The unattended grant a run's permissions spend once: its prompt's digest and
 * whether it was claimed. Starting a run sets both (a later `lastRunAt`, an
 * unclaimed grant); the run then claims it. A host may not hand a run its grant
 * back without starting a new run, and a new run's grant is only ever for the
 * schedule's own prompt and model, which the host cannot change.
 */
const RUN_GRANT_FIELDS: ReadonlySet<string> = new Set([
  ...SCHEDULE_RUN_FIELDS,
  'lastRunPromptDigest',
  'lastRunGrantClaimed',
])

function scheduleRunChange(current: unknown, next: unknown): boolean {
  if (!sameExcept(current, next, RUN_GRANT_FIELDS) || !isRecord(current) || !isRecord(next)) {
    return false
  }
  const grantSame =
    current['lastRunPromptDigest'] === next['lastRunPromptDigest'] &&
    current['lastRunGrantClaimed'] === next['lastRunGrantClaimed']
  if (grantSame) return true
  const claimed =
    current['lastRunPromptDigest'] === next['lastRunPromptDigest'] &&
    current['lastRunGrantClaimed'] === false &&
    next['lastRunGrantClaimed'] === true
  if (claimed) return true
  const before = current['lastRunAt']
  const after = next['lastRunAt']
  return (
    typeof after === 'number' &&
    (before === undefined || (typeof before === 'number' && after > before)) &&
    typeof next['prompt'] === 'string' &&
    typeof next['model'] === 'string' &&
    next['lastRunPromptDigest'] === runPromptDigest(next['prompt'], next['model']) &&
    typeof next['lastRunGrantClaimed'] === 'boolean'
  )
}

/**
 * A host records its own schedule runs already claimed and spends their
 * grants in memory (`dispatchScheduled`), so the app never needs to spend a
 * grant a host's run record armed. A schedule row a host write starts a new
 * run on (a new `lastRunAt` or thread) is saved claimed whatever it says: a
 * host write can record when a run started, never hand the app a run to start
 * unattended. Real host writes already say claimed, so they land as written.
 */
export function spendHostStartedRuns(
  store: string,
  key: string,
  current: unknown,
  value: unknown,
): unknown {
  if (store !== 'config' || key !== AUTOMATIONS_STORAGE_KEY || !Array.isArray(value)) return value
  const before = rowsOf(current) ?? []
  return value.map((row: unknown, index) => {
    const prior: unknown = before[index]
    if (!isRecord(row)) return row
    const sameRun =
      isRecord(prior) &&
      prior['lastRunAt'] === row['lastRunAt'] &&
      prior['lastCreatedThreadId'] === row['lastCreatedThreadId']
    if (sameRun) return row
    return { ...row, lastRunGrantClaimed: true }
  })
}

/** The same schedules, in order, each changed only as a run changes it. */
function scheduleRunsChange(current: unknown, next: unknown): boolean {
  const before = rowsOf(current)
  if (before === null || !Array.isArray(next) || next.length !== before.length) return false
  return before.every((row, index) => scheduleRunChange(row, next[index]))
}

const PENDING_CREATION: ReadonlySet<string> = new Set(['pendingCreation'])

const OWNER_FIELDS = ['projectId', 'parentThreadId', 'threadId', 'key'] as const

/**
 * Every owner kept in order (a pending one may be committed), with new ones
 * only added after them: each a reservation (`pendingCreation`) for a thread
 * no row names yet. Whether that thread is new is the app's to say
 * (`refusesOwnerThreads`).
 */
function subthreadOwnersGrow(current: unknown, next: unknown): boolean {
  const before = rowsOf(current)
  if (before === null || !Array.isArray(next) || next.length < before.length) return false
  const kept = before.every((row, index) => {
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
  if (!kept) return false
  const named = new Set(before.map((row) => (isRecord(row) ? row['threadId'] : undefined)))
  return next.slice(before.length).every((row: unknown) => {
    if (!isRecord(row) || row['pendingCreation'] !== true) return false
    if (!OWNER_FIELDS.every((field) => typeof row[field] === 'string')) return false
    if (named.has(row['threadId'])) return false
    named.add(row['threadId'])
    return true
  })
}

const SUBTHREAD_OWNERS = 'threadSubthreadOwners'

/** Settings a host turn writes. */
const HOST_SETTINGS: ReadonlyMap<string, NarrowCheck | null> = new Map<string, NarrowCheck | null>([
  // Caches of what a model or provider offers.
  ['modelCardProbeCache', null],
  ['openRouterPricing', null],
  // A subthread a host turn starts is recorded under its parent.
  [SUBTHREAD_OWNERS, subthreadOwnersGrow],
  // An agent's probed models are stamped on its existing entry.
  [
    'registeredAcpAgents',
    (current, next): boolean =>
      rowsSameExcept(current, next, ACP_PROBED_FIELDS) && keepsOptionCategories(current, next),
  ],
])

/** Config keys a host turn writes, exactly. */
const HOST_CONFIG: ReadonlyMap<string, NarrowCheck | null> = new Map<string, NarrowCheck | null>([
  // A schedule's run record, on the schedules there are.
  [AUTOMATIONS_STORAGE_KEY, scheduleRunsChange],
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

/** Whether `refusesOwnerThreads` has anything to look up for this key. */
export function namesOwners(store: string, key: string): boolean {
  return store === 'settings' && key === SUBTHREAD_OWNERS
}

/** A thread as the app's thread store has it: how many messages, or null if none. */
export type ThreadLookup = (
  projectId: string,
  threadId: string,
) => Promise<{ messages: number } | null>

/**
 * What only the app's thread store can say of a host's subthread owners, once
 * `refusesHostChange` has passed the change: a reserved child is a thread the
 * project does not have yet, or has only just created (no messages), and a
 * committed one exists. So no row can claim a thread the user already has.
 * A lookup that throws refuses the change.
 */
export async function refusesOwnerThreads(
  store: string,
  change: ProfileStoreChange,
  current: unknown,
  lookup: ThreadLookup,
): Promise<boolean> {
  if (!namesOwners(store, change.key) || 'deleted' in change) return false
  const before = rowsOf(current) ?? []
  if (!Array.isArray(change.value)) return false
  for (const [index, row] of change.value.entries()) {
    const prior: unknown = before[index]
    const reserved = index >= before.length
    const committed = !reserved && isRecord(prior) && prior['pendingCreation'] === true
    if (!isRecord(row) || (!reserved && (!committed || 'pendingCreation' in row))) continue
    const { projectId, threadId } = row
    if (typeof projectId !== 'string' || typeof threadId !== 'string') return true
    // An id the store cannot name (outside the project) is refused.
    const thread = await lookup(projectId, threadId).catch(() => undefined)
    if (thread === undefined) return true
    if (reserved ? thread !== null && thread.messages > 0 : thread === null) return true
  }
  return false
}
