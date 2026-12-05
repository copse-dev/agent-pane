import {
  remoteReadAllowed,
  remoteThreadSchema,
  type RemoteRead,
  type RemoteView,
  type RemoteWatchedThread,
} from '../../../shared/remote-interface.ts'
import { getSetting } from '../storage/settings.ts'
import { storageGet } from '../storage/storage.ts'
import { loadProjectThreadMetas, loadThreadMessages } from '../thread-store.ts'
import { mobileProjects } from './mobile-activity.ts'
import { RemoteInterface } from './remote-interface.ts'

/**
 * The shared chat's live state, published by the turn host while the app is
 * closed (`docs/plans/harness-worker-roadmap.md`, R9 step 1). With the app
 * open its renderer publishes this; with it closed nothing did, so a paired
 * browser's `/remote/` stopped while the companion page beside it went on.
 *
 * The host publishes from its own stores what the renderer would: every
 * project's threads as metadata, and the transcripts of the threads a client
 * is watching. It answers the shared chat's reads from the same stores. It is
 * still a snapshot: sends, stops and answers go through the host's phone path.
 */

const SAFE_ID = /^[\w-]{1,128}$/

/** How often the published state is read again from the stores while served. */
export const HOST_REMOTE_REFRESH_MS = 1_000

export interface HostRemoteChatDependencies {
  projects: () => Array<{ id: string }>
  threads: (projectId: string) => Promise<unknown[]>
  messages: (projectId: string, threadId: string) => Promise<unknown[]>
  setting: (key: string) => unknown
  storage: (key: string) => unknown
  running: () => string[]
}

export const defaultHostRemoteChatDependencies = (
  running: () => string[],
): HostRemoteChatDependencies => ({
  projects: mobileProjects,
  threads: (projectId) => loadProjectThreadMetas(projectId),
  messages: loadThreadMessages,
  setting: (key) => getSetting<unknown>(key, undefined),
  storage: storageGet,
  running,
})

/**
 * A thread's `updatedAt` while it is settled, or null while its turn runs: a
 * running turn can rewrite its last message without moving `updatedAt`.
 */
function settledAt(meta: object): unknown {
  if ('status' in meta && meta.status === 'running') return null
  return 'updatedAt' in meta && meta.updatedAt !== undefined ? meta.updatedAt : null
}

export class HostRemoteChat {
  readonly remote = new RemoteInterface()
  private readonly published = new Map<string, string>()
  /** Watched transcripts as last read, with the thread's `updatedAt` then. */
  private readonly transcripts = new Map<string, { updatedAt: unknown; messages: unknown[] }>()
  private refreshing: Promise<void> | null = null
  private timer: ReturnType<typeof setInterval> | null = null
  private readonly detach: () => void
  private readonly stopWatching: () => void
  private readonly deps: HostRemoteChatDependencies

  constructor(deps: HostRemoteChatDependencies) {
    this.deps = deps
    this.detach = this.remote.attach((id, request) => {
      void this.answer(request).then(
        (value) => {
          this.remote.reply({ id, ok: true, value })
        },
        (error: unknown) => {
          this.remote.reply({
            id,
            ok: false,
            error: (error instanceof Error ? error.message : String(error)).slice(0, 2000),
          })
        },
      )
    })
    // A newly watched chat gets its transcript at once, not at the next tick.
    this.stopWatching = this.remote.onWatchedChange(() => {
      void this.refresh()
    })
  }

  /** Publish now and then every {@link HOST_REMOTE_REFRESH_MS} until closed. */
  start(): void {
    if (this.timer !== null) return
    void this.refresh()
    this.timer = setInterval(() => void this.refresh(), HOST_REMOTE_REFRESH_MS)
    this.timer.unref()
  }

  close(): void {
    if (this.timer !== null) clearInterval(this.timer)
    this.timer = null
    this.stopWatching()
    this.detach()
  }

  /** Read the stores again and publish each project whose view changed. */
  refresh(): Promise<void> {
    // One read at a time; a tick that finds one under way skips.
    this.refreshing ??= this.publishAll().finally(() => {
      this.refreshing = null
    })
    return this.refreshing
  }

  private async publishAll(): Promise<void> {
    const watched = this.remote.watched()
    for (const { id: projectId } of this.deps.projects()) {
      const view = await this.view(projectId, watched).catch(() => null)
      if (view === null) continue
      // Publishing bumps the revision every client compares, so only on change.
      const text = JSON.stringify(view)
      if (this.published.get(projectId) === text) continue
      this.published.set(projectId, text)
      this.remote.publish(view)
    }
  }

  private async view(projectId: string, watched: RemoteWatchedThread[]): Promise<RemoteView> {
    const metas = await this.deps.threads(projectId)
    const threads: RemoteView['threads'] = []
    for (const meta of metas) {
      if (typeof meta !== 'object' || meta === null) continue
      if ('archivedAt' in meta && meta.archivedAt !== undefined) continue
      const threadId = 'id' in meta ? meta.id : undefined
      const open = watched.some(
        (entry) => entry.projectId === projectId && entry.threadId === threadId,
      )
      const messages =
        open && typeof threadId === 'string'
          ? await this.transcript(projectId, threadId, settledAt(meta))
          : []
      const parsed = remoteThreadSchema.safeParse({
        ...meta,
        messages,
        ...(open ? {} : { messagesLoaded: false }),
      })
      if (parsed.success) threads.push(parsed.data)
    }
    return { projectId, threads }
  }

  /**
   * A watched thread's transcript, read from disk again only when its
   * `updatedAt` moved or its turn runs: a read goes through the project's store
   * queue, where the host's own turns write.
   */
  private async transcript(
    projectId: string,
    threadId: string,
    updatedAt: unknown,
  ): Promise<unknown[]> {
    const key = `${projectId}/${threadId}`
    const cached = this.transcripts.get(key)
    if (cached !== undefined && updatedAt !== null && cached.updatedAt === updatedAt) {
      return cached.messages
    }
    const messages = await this.deps.messages(projectId, threadId)
    this.transcripts.set(key, { updatedAt, messages })
    return messages
  }

  /** Whether a client's project id is one of this profile's projects. */
  private knownProject(projectId: unknown): projectId is string {
    return (
      typeof projectId === 'string' &&
      SAFE_ID.test(projectId) &&
      this.deps.projects().some((project) => project.id === projectId)
    )
  }

  /** The shared chat's reads, from this profile's stores. */
  private async answer(request: RemoteRead): Promise<unknown> {
    if (!remoteReadAllowed(request)) throw new Error('This setting is available only on the Mac.')
    const [first, second] = request.args
    switch (request.channel) {
      case 'settings:get':
        return typeof first === 'string' ? this.deps.setting(first) : undefined
      case 'storage:get':
        return typeof first === 'string' ? this.deps.storage(first) : undefined
      case 'threads:load-messages':
        if (!this.knownProject(first) || typeof second !== 'string' || !SAFE_ID.test(second)) {
          return []
        }
        return this.deps.messages(first, second)
      case 'threads:load-project':
        if (!this.knownProject(first)) return []
        return (await this.view(first, [])).threads
      case 'agent:running-thread-ids':
        return this.deps.running()
      default:
        // Suggestions, model lists and the rest need the app.
        throw new Error('Open Copse on the desktop for this.')
    }
  }
}
