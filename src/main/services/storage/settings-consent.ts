import { z } from 'zod'
import { nativeConfirmationPages } from '../native-confirmation-pages.ts'

// The appearance controls that can accompany an SSH decision. Keep the
// authority check separate from the labels we show in the review.
const APPEARANCE_LABELS = new Map([
  ['fontSize', 'Font size'],
  ['theme', 'Theme'],
  ['uiScale', 'Interface scale'],
  ['uiAccentColor', 'Accent color'],
  ['uiTintColor', 'Tint color'],
  ['uiTintStrength', 'Tint strength'],
  ['rightPanelPosition', 'Right panel position'],
  ['autoPortraitRightPanel', 'Automatic portrait layout'],
  ['appIconVariant', 'App icon'],
])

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
  // Native text layout must agree with the pager about line boundaries. Make
  // invisible format characters visible too, without changing the stored value.
  return JSON.stringify(value).replace(
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu,
    (character) =>
      character
        .split('')
        .map((unit) => '\\u' + unit.charCodeAt(0).toString(16).padStart(4, '0'))
        .join(''),
  )
}

function formatPath(key: string, path: readonly PathSegment[]): string {
  const identifier = /^[A-Za-z_$][\w$]*$/
  const root = identifier.test(key) ? key : `[${show(key)}]`
  return path.reduce<string>((out, segment) => {
    if (typeof segment !== 'string') return `${out}[${show(segment.id)}]`
    return identifier.test(segment) ? `${out}.${segment}` : `${out}[${show(segment)}]`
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
  redactAcpEnvironment: boolean,
): void {
  if (sameValue(before, after) || isProbeCachePath(key, path)) return
  const label = formatPath(key, path)
  const afterRecord = asRecord(after)
  const beforeRecord = before === undefined ? {} : asRecord(before)
  // The separate high-risk confirmation already shows a masked environment
  // preview. The aggregate row names the changed entries, never their values.
  if (
    redactAcpEnvironment &&
    key === 'registeredAcpAgents' &&
    typeof path[0] === 'object' &&
    path[1] === 'env' &&
    (path.length > 2 || !afterRecord || !beforeRecord)
  ) {
    const hidden = (value: unknown): string => (value === undefined ? '(unset)' : '(hidden)')
    out.push(`${label}: ${hidden(before)} → ${hidden(after)}`)
    return
  }
  if (afterRecord && beforeRecord) {
    const fields = new Set([...Object.keys(beforeRecord), ...Object.keys(afterRecord)])
    for (const field of [...fields].sort()) {
      diffLines(
        key,
        [...path, field],
        beforeRecord[field],
        afterRecord[field],
        out,
        redactAcpEnvironment,
      )
    }
    return
  }
  const afterList = asIdList(after)
  const beforeList = before === undefined ? [] : asIdList(before)
  if (afterList && beforeList) {
    const prev = new Map(beforeList.map((item) => [item.id, item]))
    const next = new Map(afterList.map((item) => [item.id, item]))
    for (const [id, item] of prev) {
      if (!next.has(id)) out.push(`${label}: removed ${show(id)}`)
      else diffLines(key, [...path, { id }], item, next.get(id), out, redactAcpEnvironment)
    }
    for (const [id, item] of next) {
      if (prev.has(id)) continue
      out.push(`${label}: added ${show(id)}`)
      diffLines(key, [...path, { id }], {}, item, out, redactAcpEnvironment)
    }
    const prevOrder = [...prev.keys()].filter((id) => next.has(id))
    const nextOrder = [...next.keys()].filter((id) => prev.has(id))
    if (!sameValue(prevOrder, nextOrder)) out.push(`${label}: reordered to ${show(nextOrder)}`)
    // Only `unset → []` falls through, so it is still shown as a change.
    if (afterList.length > 0 || beforeList.length > 0) return
  }
  // Argument values derive their meaning from adjacent flags. Keep the full
  // invocation context even when only one item changes; oversized writes still
  // fail closed under the same native confirmation page limit.
  if (path.at(-1) === 'args' && Array.isArray(after)) {
    out.push(`${label}: ${show(before)} → ${show(after)}`)
    return
  }
  if (
    Array.isArray(after) &&
    (before === undefined || Array.isArray(before)) &&
    after.every(isPrimitive) &&
    (before ?? []).every(isPrimitive)
  ) {
    const prev = before ?? []
    // Describe one exact ordered splice. Unchanged prefixes/suffixes need
    // not be re-confirmed; indices preserve duplicates and list order.
    if (prev.length > 0 && after.length > 0) {
      let start = 0
      while (start < prev.length && start < after.length && prev[start] === after[start]) start += 1
      let beforeEnd = prev.length
      let afterEnd = after.length
      while (beforeEnd > start && afterEnd > start && prev[beforeEnd - 1] === after[afterEnd - 1]) {
        beforeEnd -= 1
        afterEnd -= 1
      }
      if (start > 0 || beforeEnd < prev.length || afterEnd < after.length) {
        out.push(
          `${label} (replace at index ${String(start)}): ${show(prev.slice(start, beforeEnd))} → ${show(after.slice(start, afterEnd))}`,
        )
        return
      }
    } else {
      const items = prev.length > 0 ? prev : after
      if (items.length > 0) {
        const operation = prev.length > 0 ? 'removed' : 'added'
        out.push(`${label}: ${operation} ${show(items.length === 1 ? items[0] : items)}`)
        return
      }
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
/** One line per changed field, as the ordinary settings confirmation lists them. */
export function settingsChangeLines(
  changes: Record<string, unknown>,
  current: (key: string) => unknown = () => undefined,
  options: { redactAcpEnvironment?: boolean } = {},
): string[] {
  const lines: string[] = []
  for (const [key, value] of Object.entries(changes).sort(([a], [b]) => a.localeCompare(b))) {
    if (value === undefined || PRESENTATION_SETTINGS.has(key)) continue
    diffLines(key, [], current(key), value, lines, options.redactAcpEnvironment === true)
  }
  return lines
}

/** Include display edits in a review without making them require one on their own. */
export function appearanceChangeLines(
  changes: Record<string, unknown>,
  current: (key: string) => unknown,
): ReadonlyMap<string, string> {
  const lines = new Map<string, string>()
  for (const [key, label] of APPEARANCE_LABELS) {
    const next = changes[key]
    if (next === undefined || !PRESENTATION_SETTINGS.has(key)) continue
    const before = current(key)
    if (!sameValue(before, next)) lines.set(key, `${label}: ${show(before)} → ${show(next)}`)
  }
  return lines
}

export function settingsConsentDetail(
  changes: Record<string, unknown>,
  current: (key: string) => unknown = () => undefined,
): string | null {
  const lines = settingsChangeLines(changes, current)
  if (lines.length === 0) return null
  const detail = `Allow these Copse setting changes?\n\n${lines.join('\n')}`
  if (nativeConfirmationPages(detail).length > 3) {
    throw new Error('Too many settings to confirm at once. Save a smaller change.')
  }
  return detail
}
