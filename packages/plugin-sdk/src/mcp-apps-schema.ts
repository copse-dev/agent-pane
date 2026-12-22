import { isRecord } from '@copse/std/unknown-value.ts'

// SEP-1865 (2026-01-26) defaults an omitted visibility to both audiences.
// Never grant visibility from an empty, mixed or otherwise invalid declaration.
export function mcpToolVisibleTo(meta: unknown, audience: 'model' | 'app'): boolean {
  if (!isRecord(meta) || !Object.hasOwn(meta, 'ui')) return true
  const ui = meta['ui']
  if (!isRecord(ui)) return false
  if (!Object.hasOwn(ui, 'visibility')) return true
  const visibility = ui['visibility']
  return (
    Array.isArray(visibility) &&
    visibility.every((value: unknown) => value === 'model' || value === 'app') &&
    visibility.includes(audience)
  )
}
