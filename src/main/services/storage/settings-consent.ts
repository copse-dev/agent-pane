import { z } from 'zod'

/** Settings that only affect local presentation and notifications. */
const PRESENTATION_SETTINGS = new Set([
  'acknowledgedProductAnnouncements',
  'alertBounce',
  'alertOnInteraction',
  'alertOnThreadFinished',
  'alertSound',
  'alertSystemNotification',
  'animateAgentAvatars',
  'appIconVariant',
  'appearanceDefaultsMigrationVersion',
  'autoPortraitRightPanel',
  'chatGptPlanWelcomeSeen',
  'conciseThreadsDefaultMigrated',
  'fontSize',
  'layout',
  'onboardingCompleted',
  'rightPanelPosition',
  'sidebarThreadGroup',
  'sidebarThreadSort',
  'sidebarThreadSortReverse',
  'theme',
  'uiAccentColor',
  'uiScale',
  'uiTintColor',
  'uiTintStrength',
])

/**
 * Fields of a registered ACP agent that Copse fills in from the agent's own
 * probe ("Detect models", auto-setup). They describe what the agent offers, so
 * refreshing them grants nothing: picking one of those values is a separate,
 * confirmed change to `model`/`configOptions`/`permissionMode`.
 */
const ACP_AGENT_PROBE_CACHE_FIELDS = new Set([
  'availableModels',
  'availablePermissionModes',
  'availableConfigOptions',
  'modelsProbedAt',
])

type PathSegment = string | { id: string }

function isProbeCachePath(key: string, path: readonly PathSegment[]): boolean {
  return (
    key === 'registeredAcpAgents' &&
    path.length === 2 &&
    typeof path[0] === 'object' &&
    typeof path[1] === 'string' &&
    ACP_AGENT_PROBE_CACHE_FIELDS.has(path[1])
  )
}

const recordSchema = z.record(z.string(), z.unknown())
const idListSchema = z.array(z.looseObject({ id: z.string() }))

function asRecord(value: unknown): Record<string, unknown> | null {
  if (Array.isArray(value)) return null
  const parsed = recordSchema.safeParse(value)
  return parsed.success ? parsed.data : null
}

function isPrimitive(value: unknown): boolean {
  return value === null || (typeof value !== 'object' && typeof value !== 'function')
}

function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => sameValue(item, b[index]))
  }
  const left = asRecord(a)
  const right = asRecord(b)
  if (left && right) {
    const keys = new Set([...Object.keys(left), ...Object.keys(right)])
    return [...keys].every((key) => sameValue(left[key], right[key]))
  }
  return false
}

/** Arrays of `{ id }` records (agents, servers, …) diff per record, not per index. */
function asIdList(value: unknown): z.infer<typeof idListSchema> | null {
  const parsed = idListSchema.safeParse(value)
  if (!parsed.success) return null
  const ids = parsed.data.map((item) => item.id)
  return new Set(ids).size === ids.length ? parsed.data : null
}

function show(value: unknown): string {
  if (value === undefined) return '(unset)'
  return JSON.stringify(value)
}

const PLAIN_NAME = /^[A-Za-z_$][\w$-]*$/

/**
 * Record keys come from the renderer (agent `env` names, model parameters, …),
 * so anything but a plain name is JSON-quoted: a key holding newlines or
 * text that looks like another change line cannot forge lines in the prompt.
 */
function formatPath(key: string, path: readonly PathSegment[]): string {
  const root = PLAIN_NAME.test(key) ? key : JSON.stringify(key)
  return path.reduce<string>((out, segment) => {
    if (typeof segment !== 'string') return `${out}[${JSON.stringify(segment.id)}]`
    return PLAIN_NAME.test(segment) ? `${out}.${segment}` : `${out}[${JSON.stringify(segment)}]`
  }, root)
}

/**
 * Describe `before → after` as one line per changed leaf, so the prompt shows
 * what this write changes rather than the whole stored value. Every change is
 * listed in full; only probe-cache fields of ACP agents are left out.
 */
function diffLines(
  key: string,
  path: PathSegment[],
  before: unknown,
  after: unknown,
  out: string[],
): void {
  if (sameValue(before, after) || isProbeCachePath(key, path)) return
  const label = formatPath(key, path)
  const afterRecord = asRecord(after)
  const beforeRecord = before === undefined ? {} : asRecord(before)
  if (afterRecord && beforeRecord) {
    const fields = new Set([...Object.keys(beforeRecord), ...Object.keys(afterRecord)])
    for (const field of [...fields].sort()) {
      diffLines(key, [...path, field], beforeRecord[field], afterRecord[field], out)
    }
    return
  }
  const afterList = asIdList(after)
  const beforeList = before === undefined ? [] : asIdList(before)
  if (afterList && beforeList) {
    const prev = new Map(beforeList.map((item) => [item.id, item]))
    const next = new Map(afterList.map((item) => [item.id, item]))
    for (const [id, item] of prev) {
      if (!next.has(id)) out.push(`${label}: removed ${JSON.stringify(id)}`)
      else diffLines(key, [...path, { id }], item, next.get(id), out)
    }
    for (const [id, item] of next) {
      if (prev.has(id)) continue
      out.push(`${label}: added ${JSON.stringify(id)}`)
      diffLines(key, [...path, { id }], {}, item, out)
    }
    const prevOrder = [...prev.keys()].filter((id) => next.has(id))
    const nextOrder = [...next.keys()].filter((id) => prev.has(id))
    if (!sameValue(prevOrder, nextOrder)) out.push(`${label}: reordered to ${show(nextOrder)}`)
    // Only `unset → []` falls through, so it is still shown as a change.
    if (afterList.length > 0 || beforeList.length > 0) return
  }
  if (
    Array.isArray(after) &&
    (before === undefined || Array.isArray(before)) &&
    after.every(isPrimitive) &&
    (before ?? []).every(isPrimitive)
  ) {
    const prev = before ?? []
    const added = after.filter((item) => !prev.some((old) => old === item))
    const removed = prev.filter((item) => !after.some((now) => now === item))
    // Order can matter (agent `args`), so a list whose kept entries moved is
    // shown whole rather than as additions and removals.
    const keptBefore = prev.filter((item) => after.some((now) => now === item))
    const keptAfter = after.filter((item) => prev.some((old) => old === item))
    if ((added.length > 0 || removed.length > 0) && sameValue(keptBefore, keptAfter)) {
      for (const item of removed) out.push(`${label}: removed ${show(item)}`)
      for (const item of added) out.push(`${label}: added ${show(item)}`)
      return
    }
  }
  out.push(`${label}: ${show(before)} → ${show(after)}`)
}

/**
 * Text for the native prompt guarding a renderer settings write, or null when
 * the write changes nothing that needs a human decision. Future settings
 * require confirmation unless explicitly classified as presentation-only.
 *
 * `current` reads the stored value, so the prompt lists only what changes. The
 * whole value used to be dumped, which made a one-field edit of an ACP agent
 * (with its cached model list) taller than the screen.
 */
export function settingsConsentDetail(
  changes: Record<string, unknown>,
  current: (key: string) => unknown = () => undefined,
): string | null {
  const lines: string[] = []
  for (const [key, value] of Object.entries(changes).sort(([a], [b]) => a.localeCompare(b))) {
    if (value === undefined || PRESENTATION_SETTINGS.has(key)) continue
    diffLines(key, [], current(key), value, lines)
  }
  if (lines.length === 0) return null
  const detail = lines.join('\n')
  return `Allow these Copse setting changes?\n\n${detail}`
}
