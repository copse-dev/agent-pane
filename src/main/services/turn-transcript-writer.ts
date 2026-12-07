import { createStore, type AppStore } from '@shared/store/store.ts'
import {
  transcriptMeta,
  transcriptMetaPatch,
  type TranscriptMeta,
} from '@shared/store/transcript-state.ts'
import {
  createTranscriptReducer,
  type TranscriptReducer,
} from '@shared/store/transcript-reducer.ts'
import {
  getThreadById,
  setMessageCommandSummary,
  setMessageRunSummary,
  setMessageToolSummary,
  setThreadStatus,
} from '@shared/store/thread-helpers.ts'
import type { CommandPhase } from '@copse/agent/wire-types.ts'
import type {
  Message,
  StreamChunk,
  Thread,
  TranscriptAnnotation,
  TranscriptStamp,
  TranscriptSnapshot,
} from '@shared/types'

export const TRANSCRIPT_SETTLEMENT_TIMEOUT_MS = 30_000

/** The caller may fail, but issued writes still own the thread until settled. */
export class TranscriptSettlementTimeoutError extends Error {
  readonly settled: Promise<void>

  constructor(settled: Promise<void>) {
    super(
      'Saving the turn did not finish within 30 seconds. Retry and deletion are unavailable until its pending writes settle.',
    )
    this.name = 'TranscriptSettlementTimeoutError'
    this.settled = settled
  }
}

/**
 * Main is the writer of a dispatched turn's transcript.
 *
 * Until this existed the window reduced `agent:chunk`s into messages and was the
 * only caller of `appendMessage`, so closing it mid-turn lost the rest of the
 * turn while the agent kept running (mobile-web-experience.md L1). Now the
 * dispatcher hands each turn's chunks here first. A headless store seeded from
 * disk runs the same reducer the window runs (`transcript-reducer.ts`); its
 * finalized messages and the turn's closing status are written from here, and
 * every chunk is forwarded with a {@link TranscriptStamp} naming the ids of the
 * messages it created, so the window draws the same messages and writes none.
 *
 * This is the first step toward a window that only ever attaches to a runtime
 * it does not own (client-server-split.md). It does not fence writers across
 * processes: the dispatcher's per-thread slot is the only exclusion, which holds
 * while one process runs turns (cross-device-harness-offload.md O1).
 */
export interface TurnTranscriptWriterDependencies {
  /** Deliver a chunk to the window. A missing stamp means the window writes it. */
  forward: (threadId: string, chunk: StreamChunk, stamp?: TranscriptStamp) => void
  snapshot?: (snapshot: TranscriptSnapshot) => void
  loadThread: (projectId: string, threadId: string) => Promise<Thread | null>
  appendMessage: (projectId: string, threadId: string, message: Message) => Promise<unknown>
  placeMessageAfter: (
    projectId: string,
    threadId: string,
    messageId: string,
    previousMessageId: string,
  ) => Promise<void>
  updateMeta: (
    projectId: string,
    threadId: string,
    patch: Partial<Omit<Thread, 'messages'>>,
  ) => Promise<void>
  /** The model a bubble records when neither the turn nor the thread names one. */
  defaultModel: () => string | undefined
  createId: () => string
  onError?: (error: unknown) => void
}

/** One turn's transcript, from dispatch to its terminal chunk. */
export interface TurnTranscript {
  emit(chunk: StreamChunk): void
  /**
   * Apply the closing chunks and settle this session's writes while its lease
   * is still held. The returned publisher delivers those chunks once the
   * dispatcher has released the lease and its in-process admission slot.
   */
  seal(chunks: readonly StreamChunk[]): Promise<() => void>
  /** The turn stopped producing chunks. Write anything unwritten, then detach. */
  end(): void
  /**
   * Another process took the thread's writer lease over: write nothing more for
   * this turn, not even its closing status. Chunks after this are dropped.
   */
  fence(): void
}

interface Session {
  projectId: string
  threadId: string
  store: AppStore
  reducer: TranscriptReducer
  /** Null once seeded; chunks wait here until then so order is kept. */
  pending: StreamChunk[] | null
  /** Seeding found no thread: forward unstamped and leave writing to the window. */
  passthrough: boolean
  /** Ids the chunk being applied created, in order. */
  created: string[]
  /** Messages this turn changed, with the JSON last written for each. */
  touched: Set<string>
  written: Map<string, string>
  /** Writes this session has issued and not yet seen settle. */
  writes: Set<Promise<void>>
  done: boolean
  ended: boolean
  /** The writer lease was lost; this session no longer writes the thread. */
  fenced: boolean
  unsubscribe: () => void
  /** Resolves once the session has ended and every write it issued settled. */
  drained: Promise<void>
  markDrained: () => void
  seeded: Promise<void>
  markSeeded: () => void
  initialMeta: TranscriptMeta | null
}

export class TurnTranscriptWriter {
  private shuttingDown = false
  /** Threads stopped for a quit (\`interruptThreadForShutdown\`). */
  private readonly quitInterrupted = new Set<string>()
  private readonly deps: TurnTranscriptWriterDependencies
  private readonly sessions = new Map<string, Session>()
  /** A late-attaching window must restore the same prefix as held terminal chunks. */
  private readonly publications = new Map<
    string,
    { session: Session; snapshot: TranscriptSnapshot | undefined }
  >()
  private revision = 0
  private readonly userAborts = new Map<string, 'send_now' | 'stop'>()
  /**
   * Per thread, the last session's drain. Writes are issued only once a
   * session's seed read returns, so a later read of the same thread — the next
   * turn's seed, an annotation — waits for this rather than racing ahead of
   * them on the store's queue.
   */
  private readonly drains = new Map<string, Promise<void>>()

  constructor(deps: TurnTranscriptWriterDependencies) {
    this.deps = deps
  }

  /**
   * Per thread, the tail of the command stages written after their turn. Each
   * one reads the stored message and rewrites it, so they run one at a time:
   * two tasks ending together on one message must not each write over the
   * other's ending.
   */
  private readonly lateWrites = new Map<string, Promise<void>>()

  /** Resolves once everything main has written for the thread has landed. */
  settled(threadId: string): Promise<void> {
    const drain = this.drains.get(threadId)
    const late = this.lateWrites.get(threadId)
    if (!late) return drain ?? Promise.resolve()
    return Promise.all([drain, late]).then(() => undefined)
  }

  /**
   * Remember how the user stopped a thread's run, so the outcome main writes
   * says Stop or send-now just as the window's copy does.
   */
  noteUserAbort(threadId: string, reason: 'send_now' | 'stop'): void {
    this.userAborts.set(threadId, reason)
  }

  /**
   * Stop one thread's turn for a quit rather than a user Stop: it ends like a
   * turn the app's own quit interrupted, still \`running\` on disk, so the next
   * launch offers Retry. The turn host does this for a quit that keeps no turns.
   */
  interruptThreadForShutdown(threadId: string): void {
    this.quitInterrupted.add(threadId)
  }

  /**
   * A stop that reached a turn which then never ran: forget it, so the
   * thread's next turn is not treated as stopped. A turn writing now keeps it.
   */
  forgetStop(threadId: string): void {
    if (this.sessions.has(threadId)) return
    this.quitInterrupted.delete(threadId)
    this.userAborts.delete(threadId)
  }

  /** Keep quit-interrupted turns recoverable while their accepted writes drain. */
  interruptForShutdown(): Promise<void> {
    this.shuttingDown = true
    return Promise.all([...this.drains.values(), ...this.lateWrites.values()]).then(() => undefined)
  }

  /**
   * Snapshot and subsequent chunks use the same ordered IPC sender.
   *
   * The window lists the threads whose copy may be behind main. Every turn
   * main is running in the project is attached as well, so a window that does
   * not yet know a turn is running still receives its checkpoint.
   */
  async attach(projectId: string, threadIds: readonly string[]): Promise<void> {
    const listed = new Set(threadIds)
    const running = [
      ...new Set([
        ...this.sessions.values(),
        ...[...this.publications.values()].map((entry) => entry.session),
      ]),
    ]
      .filter((session) => session.projectId === projectId && !listed.has(session.threadId))
      .map((session) => session.threadId)
    for (const threadId of [...threadIds, ...running]) {
      // A turn may start or finish during a disk read. Retry until the read
      // and the active session agree, then send without another await.
      for (;;) {
        const publication = this.publications.get(threadId)
        if (publication && publication.session.projectId === projectId) {
          if (publication.snapshot) this.deps.snapshot?.(structuredClone(publication.snapshot))
          break
        }
        const before = this.sessions.get(threadId)
        if (before?.pending) {
          await before.seeded
          continue
        }
        if (before && before.projectId === projectId) {
          this.sendSnapshot(before)
          break
        }
        const drain = this.settled(threadId)
        await drain
        const revision = this.revision
        const thread = await this.deps.loadThread(projectId, threadId)
        if (
          revision !== this.revision ||
          this.sessions.get(threadId) !== before ||
          this.drains.has(threadId)
        )
          continue
        if (thread)
          this.deps.snapshot?.({
            projectId,
            source: 'disk',
            thread,
            checkpoint: { stream: null, pendingTurn: null },
          })
        break
      }
    }
  }

  private sendSnapshot(session: Session): void {
    const snapshot = this.runtimeSnapshot(session)
    if (snapshot) this.deps.snapshot?.(snapshot)
  }

  private runtimeSnapshot(session: Session): TranscriptSnapshot | undefined {
    const thread = getThreadById(session.store, session.threadId)
    return thread
      ? structuredClone({
          projectId: session.projectId,
          source: 'runtime',
          thread,
          checkpoint: session.reducer.checkpoint(session.threadId),
        })
      : undefined
  }

  private forgetPublication(session: Session): void {
    if (this.publications.get(session.threadId)?.session === session) {
      this.publications.delete(session.threadId)
      this.revision += 1
    }
  }

  begin(projectId: string, threadId: string): TurnTranscript {
    if (this.shuttingDown) throw new Error('Copse is closing; the turn was not started.')
    this.revision += 1
    const store = createStore()
    const drained: PromiseWithResolvers<void> = Promise.withResolvers()
    const seeded: PromiseWithResolvers<void> = Promise.withResolvers()
    const session: Session = {
      projectId,
      threadId,
      store,
      reducer: createTranscriptReducer(store, {
        createMessageId: () => {
          const id = this.deps.createId()
          session.created.push(id)
          return id
        },
        defaultModel: this.deps.defaultModel,
        userAbort: (id) => this.userAborts.get(id) ?? 'stop',
      }),
      pending: [],
      passthrough: false,
      created: [],
      touched: new Set(),
      written: new Map(),
      writes: new Set(),
      done: false,
      ended: false,
      fenced: false,
      unsubscribe: () => undefined,
      drained: drained.promise,
      markDrained: drained.resolve,
      seeded: seeded.promise,
      markSeeded: seeded.resolve,
      initialMeta: null,
    }
    session.unsubscribe = this.watch(session)
    const previous = this.settled(threadId)
    this.sessions.set(threadId, session)
    this.drains.set(threadId, session.drained)
    this.userAborts.delete(threadId)

    void previous
      .then(() => this.deps.loadThread(projectId, threadId))
      .then((thread) => {
        if (session.fenced) return
        if (thread) {
          // This is an admitted turn, including ordinary human retries. Clear
          // recovery metadata before its authoritative runtime snapshot so an
          // older disk seed cannot restore the interruption in the renderer.
          const { interruptedTurnAt: _interruptedTurnAt, ...uninterruptedThread } = thread
          const runningThread: Thread = { ...uninterruptedThread, status: 'running' }
          store.setState({
            threads: [runningThread],
            activeThreadId: threadId,
          })
          session.initialMeta = structuredClone(transcriptMeta(thread))
          // Attachment tells the renderer this status is runtime-owned. Write
          // it on the store queue before output so a held turn is recoverable.
          this.track(
            session,
            this.deps
              .updateMeta(projectId, threadId, {
                status: 'running',
                // The next launch continues only turns from the run before it
                // (`interrupted-turn-resume.ts`), told apart by this time.
                updatedAt: Date.now(),
                ...transcriptMetaPatch(session.initialMeta, transcriptMeta(runningThread)),
              })
              .catch((error: unknown) => {
                this.deps.onError?.(error)
              }),
          )
        } else session.passthrough = true
      })
      .catch((error: unknown) => {
        session.passthrough = true
        this.deps.onError?.(error)
      })
      .finally(() => {
        if (session.fenced) {
          session.pending = null
          if (session.ended && this.sessions.get(threadId) === session) this.finish(session)
          session.markSeeded()
          return
        }
        const queued = session.pending ?? []
        session.pending = null
        this.sendSnapshot(session)
        for (const chunk of queued) this.process(session, chunk)
        if (session.ended) this.finish(session)
        session.markSeeded()
      })

    const end = (): void => {
      if (session.ended) return
      session.ended = true
      if (!session.pending) this.finish(session)
    }
    const fence = (): void => {
      session.fenced = true
      session.unsubscribe()
      this.forgetPublication(session)
      // A read that has not returned issued no writes. Abandon it without
      // pretending an already-issued write was canceled; its continuation
      // checks fenced before it can touch the store.
      if (session.pending !== null && session.writes.size === 0) {
        session.pending = null
        session.markSeeded()
        if (this.sessions.get(threadId) === session) {
          this.sessions.delete(threadId)
          this.userAborts.delete(threadId)
          this.quitInterrupted.delete(threadId)
        }
        this.revision += 1
        session.markDrained()
        if (this.drains.get(threadId) === session.drained) this.drains.delete(threadId)
      }
    }
    return {
      emit: (chunk): void => {
        // A quit drops what the stopped turn says next, its idle status among it.
        if (this.shuttingDown || this.quitInterrupted.has(session.threadId)) return
        if (session.pending) session.pending.push(chunk)
        else this.process(session, chunk)
      },
      seal: async (chunks): Promise<() => void> => {
        let timer: ReturnType<typeof setTimeout> | undefined
        const deadline = new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            fence()
            end()
            reject(new TranscriptSettlementTimeoutError(session.drained))
          }, TRANSCRIPT_SETTLEMENT_TIMEOUT_MS)
          timer.unref()
        })
        const closing = async (): Promise<() => void> => {
          await session.seeded
          if (!session.fenced) {
            this.publications.set(threadId, { session, snapshot: this.runtimeSnapshot(session) })
            this.revision += 1
          }
          const deliveries: (() => void)[] = []
          for (const chunk of chunks) {
            if (this.shuttingDown || this.quitInterrupted.has(session.threadId)) break
            this.process(session, chunk, (threadId, forwarded, stamp) => {
              const copy = structuredClone(forwarded)
              const copiedStamp = structuredClone(stamp)
              deliveries.push(() => {
                this.deps.forward(threadId, copy, copiedStamp)
              })
            })
          }
          end()
          // As for settled(), write failures retain the existing onError policy.
          // Await this session only; a timeout cannot cancel its issued writes.
          await session.drained
          let published = false
          return (): void => {
            if (published || session.fenced) return
            published = true
            this.forgetPublication(session)
            for (const deliver of deliveries) deliver()
          }
        }
        try {
          return await Promise.race([closing(), deadline])
        } finally {
          clearTimeout(timer)
        }
      },
      end: (): void => {
        end()
        this.forgetPublication(session)
      },
      fence,
    }
  }

  /**
   * Merge a window-derived label into a message and persist it. During the turn
   * the live copy is patched (and written by the same path as everything else);
   * afterwards the stored message is read back and rewritten.
   */
  async annotate(
    projectId: string,
    threadId: string,
    messageId: string,
    annotation: TranscriptAnnotation,
  ): Promise<void> {
    const session = this.sessions.get(threadId)
    if (
      session &&
      session.projectId === projectId &&
      !session.passthrough &&
      !session.pending &&
      getThreadById(session.store, threadId)?.messages.some((m) => m.id === messageId)
    ) {
      session.touched.add(messageId)
      applyAnnotation(session.store, messageId, annotation)
      return
    }
    await this.settled(threadId)
    const thread = await this.deps.loadThread(projectId, threadId)
    const message = thread?.messages.find((candidate) => candidate.id === messageId)
    if (!message) return
    await this.deps.appendMessage(projectId, threadId, { ...message, ...annotation })
  }

  /**
   * Record a command's new stage on a tool call main already wrote, from
   * outside the call: a `run_background` task exits on its own schedule,
   * usually after its turn ended (#3956). A live session holding the call takes
   * it as an ordinary update; otherwise the stored message is read back,
   * patched and rewritten, and the window is told without writing it.
   */
  updateCommandPhase(
    projectId: string,
    threadId: string,
    toolCallId: string,
    commandPhase: CommandPhase,
  ): Promise<void> {
    const chunk: StreamChunk = { type: 'tool_call_update', toolCallId, commandPhase }
    const session = this.sessions.get(threadId)
    if (
      session &&
      session.projectId === projectId &&
      !session.passthrough &&
      !session.done &&
      (session.pending !== null ||
        getThreadById(session.store, threadId)?.messages.some((message) =>
          message.toolCalls.some((call) => call.id === toolCallId),
        ))
    ) {
      if (session.pending) session.pending.push(chunk)
      else this.process(session, chunk)
      return Promise.resolve()
    }
    const write = (this.lateWrites.get(threadId) ?? Promise.resolve()).then(async () => {
      // Not `settled`: that waits on this write's own tail.
      await this.drains.get(threadId)
      const thread = await this.deps.loadThread(projectId, threadId)
      const message = thread?.messages.find((candidate) =>
        candidate.toolCalls.some((call) => call.id === toolCallId),
      )
      if (!message) return
      await this.deps.appendMessage(projectId, threadId, {
        ...message,
        toolCalls: message.toolCalls.map((call) =>
          call.id === toolCallId ? { ...call, commandPhase } : call,
        ),
      })
      this.deps.forward(threadId, chunk, { messageIds: [] })
    })
    const tail = write.catch(() => undefined)
    this.lateWrites.set(threadId, tail)
    void tail.then(() => {
      if (this.lateWrites.get(threadId) === tail) this.lateWrites.delete(threadId)
    })
    return write
  }

  private process(session: Session, chunk: StreamChunk, forward = this.deps.forward): void {
    if (session.fenced) return
    if (session.passthrough || session.done) {
      forward(session.threadId, chunk)
      return
    }
    session.created = []
    const before = getThreadById(session.store, session.threadId)
    const previousMessageId =
      chunk.type === 'steering_applied'
        ? before?.messages
            .filter(
              (message) =>
                message.id !== chunk.messageId &&
                !before.pendingMessages?.some((pending) => pending.messageId === message.id),
            )
            .at(-1)?.id
        : undefined
    try {
      session.reducer.apply(session.threadId, this.forPersistence(chunk))
    } catch (error) {
      // A chunk the reducer cannot place must not take the turn down with it.
      this.deps.onError?.(error)
    }
    if (chunk.type === 'steering_applied' && previousMessageId) {
      // The window saved the queued note before this step was finalized. Its
      // existing spine entry must move behind the step, just as the live reducer
      // does. Earlier finalized-message writes are already on the store queue.
      this.track(
        session,
        this.deps
          .placeMessageAfter(
            session.projectId,
            session.threadId,
            chunk.messageId,
            previousMessageId,
          )
          .catch((error: unknown) => this.deps.onError?.(error)),
      )
    }
    const stamp: TranscriptStamp = { messageIds: session.created }
    session.created = []
    forward(session.threadId, this.forWindow(session.threadId, chunk), stamp)
    if (chunk.type === 'done') this.complete(session)
  }

  /** Keep renderer-only presentation hints out of Main's canonical transcript. */
  private forPersistence(chunk: StreamChunk): StreamChunk {
    if (chunk.type !== 'protected_human_turn_start' || chunk.preserveOptimisticDisplay !== true)
      return chunk
    const { preserveOptimisticDisplay: _displayOnly, ...canonical } = chunk
    return canonical
  }

  /** The chunk as the window should see it: a user Stop carries main's label. */
  private forWindow(threadId: string, chunk: StreamChunk): StreamChunk {
    if (chunk.type !== 'turn_outcome' || chunk.outcome.userAbort !== undefined) return chunk
    if (chunk.outcome.status !== 'cancelled' || chunk.outcome.source !== 'user') return chunk
    return {
      ...chunk,
      outcome: { ...chunk.outcome, userAbort: this.userAborts.get(threadId) ?? 'stop' },
    }
  }

  /** Subscribe the persistence triggers the window's autosave used to own. */
  private watch(session: Session): () => void {
    const { store, threadId } = session
    const owned = (messageId: string): Message | undefined =>
      getThreadById(store, threadId)?.messages.find((m) => m.id === messageId)
    const touch = (messageId: string): void => {
      session.touched.add(messageId)
    }
    const unsubscribes = [
      store.on('message_added', (_tid, messageId) => {
        touch(messageId)
        // A machine turn's prompt is complete when added; an assistant bubble
        // waits for `message_done`.
        if (owned(messageId)?.role === 'user') this.persist(session, messageId)
      }),
      store.on('message_token', touch),
      store.on('message_reasoning', touch),
      store.on('message_acp_content', touch),
      store.on('message_canvas_artefacts_changed', touch),
      store.on('message_visual_evidence_changed', touch),
      store.on('tool_call_started', touch),
      store.on('hook_card_added', (_tid, messageId) => {
        touch(messageId)
      }),
      store.on('review_changed', (_tid, messageId) => {
        touch(messageId)
      }),
      store.on('message_done', (messageId) => {
        touch(messageId)
        this.persist(session, messageId)
      }),
      store.on('tool_call_updated', (messageId, toolCallId) => {
        touch(messageId)
        const message = owned(messageId)
        if (!message) return
        // The v1 spine has no running tool status: a settled call (or a label,
        // which arrives with an empty id) re-finalizes its message.
        if (toolCallId) {
          const toolCall = message.toolCalls.find((candidate) => candidate.id === toolCallId)
          if (!toolCall || toolCall.status === 'running') return
        }
        this.persist(session, messageId)
      }),
      store.on('review_report_changed', (_tid, messageId) => {
        if (messageId === null) return
        touch(messageId)
        const message = owned(messageId)
        // A `running` card is transient; the settled report replaces it.
        if (!message || message.reviewReport?.status === 'running') return
        if (message.toolCalls.some((toolCall) => toolCall.status === 'running')) return
        this.persist(session, messageId)
      }),
    ]
    return () => {
      for (const unsubscribe of unsubscribes) unsubscribe()
    }
  }

  private persist(session: Session, messageId: string): void {
    const message = getThreadById(session.store, session.threadId)?.messages.find(
      (candidate) => candidate.id === messageId,
    )
    if (!message) return
    const json = JSON.stringify(message)
    if (session.written.get(messageId) === json) return
    session.written.set(messageId, json)
    // A snapshot, not the live object: the reducer keeps mutating the message
    // while the write waits on the store's queue.
    const snapshot: Message = structuredClone(message)
    this.track(
      session,
      this.deps
        .appendMessage(session.projectId, session.threadId, snapshot)
        .then(() => undefined)
        .catch((error: unknown) => {
          if (session.written.get(messageId) === json) session.written.delete(messageId)
          this.deps.onError?.(error)
        }),
    )
  }

  private track(session: Session, write: Promise<void>): void {
    session.writes.add(write)
    void write.finally(() => session.writes.delete(write))
  }

  /** Write every message the turn changed and has not written in its final form. */
  private flushTouched(session: Session): void {
    for (const messageId of session.touched) this.persist(session, messageId)
  }

  private complete(session: Session): void {
    session.done = true
    this.flushTouched(session)
    this.persistMeta(session)
  }

  private persistMeta(session: Session): void {
    const thread = getThreadById(session.store, session.threadId)
    if (thread) {
      // The run-owned fields of the closing metadata. The window's autosave
      // still owns everything else (drafts, queue, title).
      this.track(
        session,
        this.deps
          .updateMeta(session.projectId, session.threadId, {
            ...(session.initialMeta
              ? transcriptMetaPatch(session.initialMeta, transcriptMeta(thread))
              : transcriptMeta(thread)),
            status: thread.status,
          })
          .catch((error: unknown) => {
            this.deps.onError?.(error)
          }),
      )
    }
  }

  private finish(session: Session): void {
    this.revision += 1
    // A turn that failed before `done` still keeps what it produced.
    if (!session.done && !session.passthrough && !session.fenced) {
      this.flushTouched(session)
      if (!this.shuttingDown && !this.quitInterrupted.has(session.threadId))
        setThreadStatus(session.store, session.threadId, 'idle')
      this.persistMeta(session)
    }
    session.unsubscribe()
    if (this.sessions.get(session.threadId) === session) {
      this.sessions.delete(session.threadId)
      this.userAborts.delete(session.threadId)
      this.quitInterrupted.delete(session.threadId)
    }
    void Promise.allSettled([...session.writes]).then(() => {
      session.markDrained()
      if (this.drains.get(session.threadId) === session.drained) {
        this.drains.delete(session.threadId)
      }
    })
  }
}

function applyAnnotation(
  store: AppStore,
  messageId: string,
  annotation: TranscriptAnnotation,
): void {
  if (annotation.commandSummary !== undefined) {
    setMessageCommandSummary(store, messageId, annotation.commandSummary)
  }
  if (annotation.toolSummary !== undefined) {
    setMessageToolSummary(store, messageId, annotation.toolSummary)
  }
  if (annotation.runSummary !== undefined) {
    setMessageRunSummary(store, messageId, annotation.runSummary)
  }
}
