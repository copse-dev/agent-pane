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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isPrimitive(value: unknown): boolean {
  return value === null || (typeof value !== 'object' && typeof value !== 'function')
}

function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => sameValue(item, b[index]))
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)])
    return [...keys].every((key) => sameValue(a[key], b[key]))
  }
  return false
}

function idOf(value: unknown): string | null {
  return isPlainObject(value) && typeof value['id'] === 'string' ? value['id'] : null
}

/** Arrays of `{ id }` records (agents, servers, …) diff per record, not per index. */
type IdRecord = Record<string, unknown> & { id: string }

function isIdList(value: unknown): value is IdRecord[] {
  if (!Array.isArray(value)) return false
  const ids = value.map(idOf)
  return ids.every((id) => id !== null) && new Set(ids).size === ids.length
}

function show(value: unknown): string {
  if (value === undefined) return '(unset)'
  return JSON.stringify(value)
}

function formatPath(key: string, path: readonly PathSegment[]): string {
  return path.reduce<string>(
    (out, segment) =>
      typeof segment === 'string' ? `${out}.${segment}` : `${out}[${JSON.stringify(segment.id)}]`,
    key,
  )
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
  if ((isPlainObject(before) || before === undefined) && isPlainObject(after)) {
    const prev = before ?? {}
    for (const field of [...new Set([...Object.keys(prev), ...Object.keys(after)])].sort()) {
      diffLines(key, [...path, field], prev[field], after[field], out)
    }
    return
  }
  if (isIdList(after) && (before === undefined || isIdList(before))) {
    const prev = new Map((before ?? []).map((item) => [item.id, item]))
    const next = new Map(after.map((item) => [item.id, item]))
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
    return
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
    if (added.length > 0 || removed.length > 0) {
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
  if (detail.length > 12_000) throw new Error('Setting change is too large to confirm safely')
  return `Allow these Copse setting changes?\n\n${detail}`
}
