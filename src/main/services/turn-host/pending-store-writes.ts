import { appendFileSync, mkdirSync, rmSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { z } from 'zod'
import {
  deletePath,
  setPath,
  type ProfileStoreChange,
} from '../turn-worker/read-only-profile-store.ts'

/**
 * Shared-store writes a host turn made while no app was attached
 * (`docs/plans/harness-worker-roadmap.md`, R6 step 1).
 *
 * The app owns the profile's shared stores (`local-turn-worker.md`, "Every turn
 * in a turn host", decision 5), so a host never writes them. A write made with
 * no app to apply it is kept here instead: one JSON line per write, in a file
 * only the host writes. The next app to attach gets them, in order, and the
 * file is cleared. Until then the host reads the profile with them on top, so
 * a reread does not lose them, and a host that exits first leaves them for the
 * next host to hand over.
 */

export interface PendingStoreWrite {
  store: string
  changes: ProfileStoreChange[]
}

const changeSchema = z.union([
  z.object({ key: z.string().min(1), deleted: z.literal(true) }),
  z.object({ key: z.string().min(1), value: z.unknown() }),
])
const lineSchema = z.object({ store: z.string().min(1), changes: z.array(changeSchema) })

export class PendingStoreWrites {
  private readonly file: string
  private readonly log: (line: string) => void
  private writes: PendingStoreWrite[]

  private constructor(file: string, log: (line: string) => void, writes: PendingStoreWrite[]) {
    this.file = file
    this.log = log
    this.writes = writes
  }

  /** The writes kept at `file` so far, by this host or one before it. */
  static async load(file: string, log: (line: string) => void): Promise<PendingStoreWrites> {
    return new PendingStoreWrites(file, log, await readPending(file, log))
  }

  /** Whether any write is waiting for an app. */
  get size(): number {
    return this.writes.length
  }

  /** Keep a write for the next app. */
  add(store: string, changes: readonly ProfileStoreChange[]): void {
    const write: PendingStoreWrite = { store, changes: structuredClone([...changes]) }
    this.writes.push(write)
    try {
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 })
      appendFileSync(this.file, `${JSON.stringify(write)}\n`, { mode: 0o600 })
    } catch (error) {
      this.log(`could not keep a write to ${store}.json for the app: ${String(error)}`)
    }
  }

  /** Every write kept so far, oldest first, now handed to an app: none is kept after. */
  take(): PendingStoreWrite[] {
    const taken = this.writes
    this.writes = []
    rmSync(this.file, { force: true })
    return taken
  }

  /** The profile's stores as they will be once the app has applied the kept writes. */
  overlay(
    stores: ReadonlyMap<string, Record<string, unknown>>,
  ): Map<string, Record<string, unknown>> {
    const next = new Map(stores)
    for (const { store, changes } of this.writes) {
      const root = structuredClone(next.get(store) ?? {})
      for (const change of changes) {
        if ('deleted' in change) deletePath(root, change.key)
        else setPath(root, change.key, structuredClone(change.value))
      }
      next.set(store, root)
    }
    return next
  }
}

async function readPending(
  file: string,
  log: (line: string) => void,
): Promise<PendingStoreWrite[]> {
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch {
    return []
  }
  const writes: PendingStoreWrite[] = []
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    try {
      const parsed = lineSchema.safeParse(JSON.parse(line))
      if (parsed.success) {
        writes.push({
          store: parsed.data.store,
          changes: parsed.data.changes.map((change) =>
            'deleted' in change ? { key: change.key, deleted: true } : change,
          ),
        })
        continue
      }
    } catch {
      // Reported below, as a line that does not parse.
    }
    // A line cut short by a host that died mid-write: the writes before it stand.
    log(`skipped an unreadable kept write in ${file}`)
  }
  return writes
}
