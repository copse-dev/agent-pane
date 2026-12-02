import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { BackingStore } from '@copse/store-kit/cached-store.ts'
import type { PersistentStoreFactory } from '../storage/persistent-store.ts'
import { isRecord } from '@shared/unknown-value.ts'

/**
 * The profile's key-value stores (`config.json` and friends) as the turn worker
 * sees them (`docs/plans/local-turn-worker.md` decision 4).
 *
 * Each store is one JSON file that every process caches and rewrites whole, so a
 * second writer would silently drop the desktop's changes. The worker reads the
 * files once at start ({@link readProfileStores}), keeps anything it sets in
 * memory for the rest of its run, and never writes them. `onWrite` hears each key it would have written, once, so the
 * log shows what a handed-off turn could not keep.
 */
/**
 * What a key held before a change: `{ value }`, or `{}` when it was absent.
 * A write kept for a later app is saved there only if the key still holds this.
 */
export interface ProfileStorePrior {
  value?: unknown
}

/** One key a process set or deleted in a store, as it would have written it. */
export type ProfileStoreChange =
  | { key: string; value: unknown; prior?: ProfileStorePrior }
  | { key: string; deleted: true; prior?: ProfileStorePrior }

/** What `path` holds in `root` now, as a change's `prior`. */
function priorOf(root: Record<string, unknown>, path: string): ProfileStorePrior {
  const value = getPath(root, path)
  return value === undefined ? {} : { value: structuredClone(value) }
}

export type ReloadableProfileStoreFactory = PersistentStoreFactory & {
  /**
   * Replace every open store's contents with a fresh read of the profile.
   * Cached values above them must be dropped too (`forgetCachedStoreValues`).
   */
  reload: (stores: ReadonlyMap<string, Record<string, unknown>>) => void
}

export function readOnlyProfileStoreFactory(
  stores: ReadonlyMap<string, Record<string, unknown>>,
  onWrite: (store: string, key: string) => void = (): void => undefined,
  /** Every change, with its value: the turn host sends these to the app (decision 5). */
  onChange: (store: string, changes: ProfileStoreChange[]) => void = (): void => undefined,
): ReloadableProfileStoreFactory {
  const roots: { name: string; root: Record<string, unknown> }[] = []
  const factory: PersistentStoreFactory = (options) => {
    const name = options.name ?? 'config'
    const root: Record<string, unknown> = structuredClone(stores.get(name) ?? {})
    roots.push({ name, root })
    const reported = new Set<string>()
    const noteWrite = (key: string): void => {
      if (reported.has(key)) return
      reported.add(key)
      onWrite(name, key)
    }
    // As electron-store's: `get`, `set` and `delete` take a dotted path
    // (`apiKey.anthropic` is a field of the one `apiKey` object), while
    // `setMany`, `listKeys` and `deleteKeys` work on top-level keys.
    const backing: BackingStore = {
      get: (key): unknown => getPath(root, key),
      set: (key, value): void => {
        noteWrite(key)
        const prior = priorOf(root, key)
        setPath(root, key, structuredClone(value))
        onChange(name, [{ key, value: structuredClone(value), prior }])
      },
      setMany: (patch): void => {
        const changes: ProfileStoreChange[] = []
        for (const [key, value] of Object.entries(patch)) {
          noteWrite(key)
          changes.push({ key, value: structuredClone(value), prior: priorOf(root, key) })
          root[key] = structuredClone(value)
        }
        onChange(name, changes)
      },
      delete: (key): void => {
        noteWrite(key)
        const prior = priorOf(root, key)
        deletePath(root, key)
        onChange(name, [{ key, deleted: true, prior }])
      },
      listKeys: (): string[] => Object.keys(root),
      deleteKeys: (keys): void => {
        const changes: ProfileStoreChange[] = []
        for (const key of keys) {
          noteWrite(key)
          changes.push({ key, deleted: true, prior: priorOf(root, key) })
          Reflect.deleteProperty(root, key)
        }
        onChange(name, changes)
      },
    }
    return backing
  }
  return Object.assign(factory, {
    reload: (next: ReadonlyMap<string, Record<string, unknown>>): void => {
      for (const { name, root } of roots) {
        for (const key of Object.keys(root)) Reflect.deleteProperty(root, key)
        Object.assign(root, structuredClone(next.get(name) ?? {}))
      }
    },
  })
}

/** Read a dotted path, as the profile stores take one. */
export function getPath(root: Record<string, unknown>, path: string): unknown {
  let node: unknown = root
  for (const part of path.split('.')) {
    if (!isRecord(node)) return undefined
    node = node[part]
  }
  return node
}

/** The object at `parts`, made where it is missing or not an object. */
function parentOf(
  root: Record<string, unknown>,
  parts: readonly string[],
): Record<string, unknown> {
  let node = root
  for (const part of parts) {
    const next = node[part]
    if (isRecord(next)) node = next
    else {
      const made: Record<string, unknown> = {}
      node[part] = made
      node = made
    }
  }
  return node
}

/** Set a dotted path, as the profile stores take one. */
export function setPath(root: Record<string, unknown>, path: string, value: unknown): void {
  const parts = path.split('.')
  const last = parts.pop() ?? path
  parentOf(root, parts)[last] = value
}

/** Delete a dotted path, as the profile stores take one. */
export function deletePath(root: Record<string, unknown>, path: string): void {
  const parts = path.split('.')
  const last = parts.pop() ?? path
  const parent = getPath(root, parts.join('.'))
  const target = parts.length === 0 ? root : parent
  if (isRecord(target)) Reflect.deleteProperty(target, last)
}

/**
 * Every store file at the top of the profile, by store name. A file that is
 * missing, unreadable or not a JSON object reads as an empty store.
 */
export async function readProfileStores(
  userDataPath: string,
): Promise<Map<string, Record<string, unknown>>> {
  const stores = new Map<string, Record<string, unknown>>()
  let names: string[]
  try {
    names = await readdir(userDataPath)
  } catch {
    return stores
  }
  for (const file of names) {
    if (!file.endsWith('.json')) continue
    try {
      const parsed: unknown = JSON.parse(await readFile(join(userDataPath, file), 'utf8'))
      if (isRecord(parsed)) stores.set(file.slice(0, -'.json'.length), parsed)
    } catch {
      // Not a store this worker can read; it starts empty.
    }
  }
  return stores
}
