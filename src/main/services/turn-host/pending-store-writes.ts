import { appendFileSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { refusesHostChange } from './host-store-write-policy.ts'
import {
  deletePath,
  getPath,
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
 * only the host writes. The next app to attach gets them, in order, and says
 * which it saved; only those leave the file, so an app that exits mid-handover
 * gets them again next time. Until then the host reads the profile with them
 * on top, so a reread does not lose them, and a host that exits first leaves
 * them for the next host to hand over.
 *
 * Each change carries what the key held before it (`prior`). The app saves a
 * kept change only if the key still holds that, so a change the user made in
 * the meantime is never overwritten by an older one from here.
 */

export interface PendingStoreWrite {
  /** Its place in the order kept, for the app to say it saved it. */
  seq: number
  store: string
  changes: ProfileStoreChange[]
}

const priorSchema = z.object({ value: z.unknown() }).partial()
const changeSchema = z.union([
  z.object({ key: z.string().min(1), deleted: z.literal(true), prior: priorSchema.optional() }),
  z.object({ key: z.string().min(1), value: z.unknown(), prior: priorSchema.optional() }),
])
const lineSchema = z.object({
  seq: z.number().int().nonnegative().optional(),
  store: z.string().min(1),
  changes: z.array(changeSchema),
})

/** Where a profile's host keeps the writes no app has taken yet. */
export function keptStoreWritesPath(userDataPath: string): string {
  return join(userDataPath, 'turn-host', 'pending-store-writes.jsonl')
}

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
    const { writes, unreadable } = await readPending(file, log)
    const pending = new PendingStoreWrites(file, log, writes)
    // Rewrite a file with a line cut short, so the next write is not appended
    // to that line and lost with it.
    if (unreadable) pending.rewrite()
    return pending
  }

  /** Whether any write is waiting for an app. */
  get size(): number {
    return this.writes.length
  }

  /** Keep a write for the next app. */
  add(store: string, changes: readonly ProfileStoreChange[]): void {
    // The app would refuse these (`applyHostStoreWrite`); keeping them would
    // only let this host's own later reads see them.
    const kept = changes.filter((change) => {
      if (!refusesHostChange(store, change, change.prior?.value)) return true
      this.log(`kept no write to ${store}.json "${change.key}": a host may not change it`)
      return false
    })
    if (kept.length === 0) return
    const write: PendingStoreWrite = {
      seq: (this.writes.at(-1)?.seq ?? 0) + 1,
      store,
      changes: structuredClone(kept),
    }
    this.writes.push(write)
    try {
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 })
      appendFileSync(this.file, `${JSON.stringify(write)}\n`, { mode: 0o600 })
    } catch (error) {
      this.log(`could not keep a write to ${store}.json for the app: ${String(error)}`)
    }
  }

  /** Every write kept so far, oldest first, to hand an app. They stay until it saves them. */
  peek(): PendingStoreWrite[] {
    return structuredClone(this.writes)
  }

  /** An app saved every write up to `seq`: keep only those after it. */
  saved(seq: number): void {
    const left = this.writes.filter((write) => write.seq > seq)
    if (left.length === this.writes.length) return
    this.writes = left
    this.rewrite()
  }

  /** Replace the file with the writes kept now; with none, remove it. */
  private rewrite(): void {
    try {
      if (this.writes.length === 0) {
        rmSync(this.file, { force: true })
        return
      }
      const next = `${this.file}.next`
      writeFileSync(next, this.writes.map((write) => `${JSON.stringify(write)}\n`).join(''), {
        mode: 0o600,
      })
      renameSync(next, this.file)
    } catch (error) {
      this.log(`could not rewrite the kept writes in ${this.file}: ${String(error)}`)
    }
  }

  /**
   * The profile's stores as they will be once the app has applied the kept
   * writes. Like the app, it leaves out a write to a key that no longer holds
   * what the host saw before it: the app changed it since, and its value
   * stands (`applyHostStoreWrite`).
   */
  overlay(
    stores: ReadonlyMap<string, Record<string, unknown>>,
  ): Map<string, Record<string, unknown>> {
    const next = new Map(stores)
    for (const { store, changes } of this.writes) {
      const root = structuredClone(next.get(store) ?? {})
      for (const change of changes) {
        if (refusesHostChange(store, change, getPath(root, change.key))) continue
        if (
          change.prior !== undefined &&
          !isDeepStrictEqual(getPath(root, change.key), change.prior.value)
        )
          continue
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
): Promise<{ writes: PendingStoreWrite[]; unreadable: boolean }> {
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch {
    return { writes: [], unreadable: false }
  }
  const writes: PendingStoreWrite[] = []
  let unreadable = false
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    try {
      const parsed = lineSchema.safeParse(JSON.parse(line))
      if (parsed.success) {
        const last = writes.at(-1)?.seq ?? 0
        writes.push({
          // Kept in order; a line without one (or out of order) follows the last.
          seq: parsed.data.seq !== undefined && parsed.data.seq > last ? parsed.data.seq : last + 1,
          store: parsed.data.store,
          changes: parsed.data.changes.map((change): ProfileStoreChange => {
            const prior = change.prior === undefined ? {} : { prior: change.prior }
            return 'deleted' in change
              ? { key: change.key, deleted: true, ...prior }
              : { key: change.key, value: change.value, ...prior }
          }),
        })
        continue
      }
    } catch {
      // Reported below, as a line that does not parse.
    }
    // A line cut short by a host that died mid-write: the writes before it stand.
    log(`skipped an unreadable kept write in ${file}`)
    unreadable = true
  }
  return { writes, unreadable }
}
