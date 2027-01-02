import { readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { decodeWithSchema, safeJsonParse } from '@shared/safe-json.ts'
import { z } from 'zod'
import { threadDirectoryPath } from '../thread-store.ts'

/**
 * Beside the app's copy of a thread, not part of its history: the turn this
 * app gave an SSH host, kept until its copy back. An app that stopped before
 * then (a crash, a laptop shut with no battery) reads it at the next launch
 * to follow that turn on the host rather than calling it interrupted here
 * (`docs/plans/harness-worker-roadmap.md`, R3 step 5).
 */
const NOTE_FILE = 'ssh-host-turn.json'

const noteSchema = z.object({
  hostId: z.string().min(1).max(256),
  /** When the app gave it the turn, which bounds how long the app answers for it. */
  startedAt: z.number(),
  /** The models the app may call for it: the turn's own and its settings' role models. */
  models: z.array(z.string().max(512)).max(64),
  /** Tokens its model calls had sent when last written, which a follow goes on from. */
  spent: z.number().nonnegative().optional(),
  /**
   * The turn continues one its host was cut off in (R8 step 5): this app
   * gives it no continuation of its own, whatever the host's copy says.
   */
  continues: z.literal(true).optional(),
  /**
   * The user pressed Stop while the host was out of reach: sent once it is
   * back, after a relaunch too, and the turn gets no continuation.
   */
  stopped: z.literal(true).optional(),
})

export type SshHostTurnNote = z.infer<typeof noteSchema>

export async function writeSshHostTurnNote(
  projectId: string,
  threadId: string,
  note: SshHostTurnNote,
): Promise<void> {
  const file = join(threadDirectoryPath(projectId, threadId), NOTE_FILE)
  await writeFile(`${file}.tmp`, JSON.stringify(note), { mode: 0o600 })
  await rename(`${file}.tmp`, file)
}

/** The thread's note, or null when there is none or it does not parse. */
export async function readSshHostTurnNote(
  projectId: string,
  threadId: string,
): Promise<SshHostTurnNote | null> {
  const text = await readFile(
    join(threadDirectoryPath(projectId, threadId), NOTE_FILE),
    'utf8',
  ).catch(() => null)
  return text === null ? null : safeJsonParse(text, decodeWithSchema(noteSchema))
}

export async function clearSshHostTurnNote(projectId: string, threadId: string): Promise<void> {
  await rm(join(threadDirectoryPath(projectId, threadId), NOTE_FILE), { force: true })
}
