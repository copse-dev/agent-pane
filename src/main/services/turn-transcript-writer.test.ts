import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentHost } from '@copse/agent/agent-host.ts'
import type { CommandPhase } from '@copse/agent/wire-types.ts'
import type { StreamChunk, TranscriptStamp, TranscriptSnapshot } from '@shared/types'
import { createStore } from '@shared/store/store.ts'
import { getThreadById } from '@shared/store/thread-helpers.ts'
import { createTranscriptReducer } from '@shared/store/transcript-reducer.ts'
import {
  comparable,
  humanPrompt,
  recordedTurn,
  threadWith,
} from '@shared/store/transcript-stream.test-support.ts'
import { AgentDispatcher, type AgentDispatcherDependencies } from './agent-dispatcher.ts'
import { recoverAgentHistory } from './history-recovery.ts'
import type { ThreadExecutionContext } from './thread-execution-context.ts'
import {
  acceptReviewedUserMessage,
  appendMessage,
  placeMessageAfter,
  createThread,
  getProjectThread,
  threadDirectoryPath,
  updateMeta,
} from './thread-store.ts'
import { ToolRegistry } from './tool-registry.ts'
import {
  TRANSCRIPT_SETTLEMENT_TIMEOUT_MS,
  TranscriptSettlementTimeoutError,
  TurnTranscriptWriter,
  type TurnTranscriptWriterDependencies,
} from './turn-transcript-writer.ts'
import { claimThreadWriter } from './thread-writer-lease.ts'

const PROJECT = 'project-1'
const writeErrors: unknown[] = []
const THREAD = 'thread-1'

const context: ThreadExecutionContext = {
  projectId: PROJECT,
  threadId: THREAD,
  projectRoot: '/workspace',
  root: '/workspace',
  checkoutMode: 'shared',
  branch: null,
}

interface Delivery {
  threadId: string
  chunk: StreamChunk
  stamp: TranscriptStamp | undefined
}

/** A dispatcher whose turn streams `chunks`, writing through a real store. */
function harness(
  chunks: () => StreamChunk[],
  forward: (delivery: Delivery) => void = () => undefined,
  snapshot: (snapshot: TranscriptSnapshot) => void = () => undefined,
  overrides: Partial<AgentDispatcherDependencies> = {},
  writerOverrides: Partial<TurnTranscriptWriterDependencies> = {},
): {
  dispatcher: AgentDispatcher
  writer: TurnTranscriptWriter
  windowHost: AgentHost<StreamChunk>
} {
  let ids = 0
  const writer = new TurnTranscriptWriter({
    forward: (threadId, chunk, stamp): void => {
      forward({ threadId, chunk, stamp })
    },
    loadThread: getProjectThread,
    snapshot,
    appendMessage,
    placeMessageAfter,
    updateMeta,
    defaultModel: (): string | undefined => undefined,
    createId: (): string => {
      ids += 1
      return `msg-${String(ids)}`
    },
    onError: (error): void => {
      writeErrors.push(error)
    },
    ...writerOverrides,
  })
  // What the window would receive for chunks main does not own.
  const windowHost: AgentHost<StreamChunk> = {
    emit: (threadId, chunk) => {
      forward({ threadId, chunk, stamp: undefined })
    },
  }
  const dependencies: AgentDispatcherDependencies = {
    loadHistory: async () => [],
    saveHistory: async () => undefined,
    recoverHistory: async () => [],
    loadEpoch: async () => null,
    saveEpoch: async () => undefined,
    appendMachineContinuation: async () => undefined,
    now: () => 100,
    createId: () => 'audit-id',
    loadPlan: async () => null,
    prepareExecutionContext: async () => context,
    isScheduledAutomationRun: () => false,
    transcriptLength: async () => 0,
    loadThreadSelection: async () => null,
    run: async (threadId, userContent, priorMessages, host) => {
      for (const chunk of chunks()) host.emit(threadId, chunk)
      return {
        usage: { inputTokens: 0, outputTokens: 0 },
        messages: [...priorMessages, { role: 'user', content: userContent }],
      }
    },
    ...overrides,
  }
  return {
    dispatcher: new AgentDispatcher(windowHost, new ToolRegistry(), dependencies, writer),
    writer,
    windowHost,
  }
}

/** Run one turn and wait until main's writes for it have landed. */
async function dispatch(turn: {
  dispatcher: AgentDispatcher
  writer: TurnTranscriptWriter
}): Promise<void> {
  await turn.dispatcher.dispatch({
    projectId: PROJECT,
    threadId: THREAD,
    payload: { userContent: 'What does the plan say?', invokedSkills: [], priorTodos: [] },
  })
  await turn.writer.settled(THREAD)
}

async function stored(): Promise<NonNullable<Awaited<ReturnType<typeof getProjectThread>>>> {
  const thread = await getProjectThread(PROJECT, THREAD)
  if (!thread) throw new Error('expected the thread on disk')
  return thread
}

describe('TurnTranscriptWriter', () => {
  let root: string
  let previousRoot: string | undefined

  beforeEach(async () => {
    previousRoot = process.env['COPSE_WORKSPACE_DIR']
    root = mkdtempSync(join(tmpdir(), 'copse-turn-transcript-'))
    process.env['COPSE_WORKSPACE_DIR'] = root
    // The window wrote the thread and the human prompt before starting the turn.
    await createThread(PROJECT, threadWith(THREAD))
    await appendMessage(PROJECT, THREAD, humanPrompt('u1', 'What does the plan say?'))
  })

  afterEach(() => {
    assert.deepEqual(writeErrors.splice(0), [], 'no transcript write failed')
    if (previousRoot === undefined) delete process.env['COPSE_WORKSPACE_DIR']
    else process.env['COPSE_WORKSPACE_DIR'] = previousRoot
    rmSync(root, { recursive: true, force: true })
  })

  it('makes the completed transcript durable before releasing its writer lease', async () => {
    const observed: { status: string; reply: string | undefined; doneDelivered: boolean }[] = []
    let doneDelivered = false
    const turn = harness(
      () => [],
      ({ chunk }) => {
        if (chunk.type === 'done') doneDelivered = true
      },
      () => undefined,
      {
        claimWriter: async (projectId, threadId, onLost) => {
          const result = await claimThreadWriter(projectId, threadId, { onLost })
          assert.equal(result.status, 'claimed')
          return {
            status: 'claimed',
            claim: {
              lease: result.claim.lease,
              release: async (): Promise<void> => {
                assert.match(
                  readFileSync(join(threadDirectoryPath(PROJECT, THREAD), 'meta.json'), 'utf8'),
                  /"status"\s*:\s*"idle"/,
                  'observe physical disk before joining the store read queue',
                )
                const thread = await stored()
                observed.push({
                  status: thread.status,
                  reply: thread.messages.at(-1)?.content,
                  doneDelivered,
                })
                await result.claim.release()
              },
            },
          }
        },
        run: async (threadId, _content, messages, host) => {
          await turn.writer.attach(PROJECT, [THREAD])
          assert.equal((await stored()).status, 'running')
          host.emit(threadId, { type: 'text', text: 'The plan is complete.' })
          host.emit(threadId, { type: 'done' })
          return { usage: { inputTokens: 0, outputTokens: 0 }, messages }
        },
      },
    )
    await dispatch(turn)
    assert.deepEqual(
      observed,
      [
        {
          status: 'idle',
          reply: 'The plan is complete.',
          doneDelivered: false,
        },
      ],
      'a released lease must mean the final disk snapshot is settled; done waits for admission',
    )
    assert.equal(doneDelivered, true)
  })

  for (const failed of [false, true]) {
    it(`holds writer ownership until the ${failed ? 'failed' : 'completed'} turn's closing write lands`, async () => {
      const closingStarted = Promise.withResolvers<undefined>()
      const releaseClosing = Promise.withResolvers<undefined>()
      let released = false
      let metadataAtRelease = ''
      const failure = new Error('provider run failed')
      const turn = harness(
        () => [],
        () => undefined,
        () => undefined,
        {
          claimWriter: async (projectId, threadId, onLost) => {
            const result = await claimThreadWriter(projectId, threadId, { onLost })
            assert.equal(result.status, 'claimed')
            return {
              status: 'claimed',
              claim: {
                lease: result.claim.lease,
                release: async (): Promise<void> => {
                  metadataAtRelease = readFileSync(
                    join(threadDirectoryPath(PROJECT, THREAD), 'meta.json'),
                    'utf8',
                  )
                  released = true
                  await result.claim.release()
                },
              },
            }
          },
          run: async (threadId, _content, messages, host) => {
            await turn.writer.attach(PROJECT, [THREAD])
            await stored()
            host.emit(threadId, { type: 'text', text: 'Accepted output.' })
            if (failed) throw failure
            host.emit(threadId, { type: 'done' })
            return { usage: { inputTokens: 0, outputTokens: 0 }, messages }
          },
        },
        {
          updateMeta: async (projectId, threadId, patch): Promise<void> => {
            if (patch.status === 'idle') {
              closingStarted.resolve(undefined)
              await releaseClosing.promise
            }
            await updateMeta(projectId, threadId, patch)
          },
        },
      )
      const running = turn.dispatcher.dispatch({
        projectId: PROJECT,
        threadId: THREAD,
        payload: { userContent: 'Finish.', invokedSkills: [], priorTodos: [] },
      })
      void running.catch(() => undefined)
      try {
        await closingStarted.promise
        await new Promise<void>((resolve) => setImmediate(resolve))
        assert.equal(released, false, 'an issued closing write still owns the physical lease')
        assert.equal(turn.dispatcher.isActive(PROJECT, THREAD), true)
        assert.match(
          readFileSync(join(threadDirectoryPath(PROJECT, THREAD), 'meta.json'), 'utf8'),
          /"status"\s*:\s*"running"/,
        )
      } finally {
        releaseClosing.resolve(undefined)
        if (failed) await assert.rejects(running, failure)
        else await running
        await turn.writer.settled(THREAD)
      }
      assert.equal(released, true)
      assert.match(metadataAtRelease, /"status"\s*:\s*"idle"/)
      assert.equal((await stored()).messages.at(-1)?.content, 'Accepted output.')
    })
  }

  it('abandons an unwritten stalled seed without letting its late read touch a later turn', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const seedStarted = Promise.withResolvers<undefined>()
    const releaseSeed = Promise.withResolvers<undefined>()
    const leaseReleased = Promise.withResolvers<undefined>()
    let loads = 0
    let turns = 0
    let releases = 0
    const turn = harness(
      () => [
        { type: 'text', text: ++turns === 1 ? 'Old queued output.' : 'New answer.' },
        { type: 'done' },
      ],
      () => undefined,
      () => undefined,
      {
        claimWriter: async (projectId, threadId, onLost) => {
          const result = await claimThreadWriter(projectId, threadId, { onLost })
          assert.equal(result.status, 'claimed')
          return {
            status: 'claimed',
            claim: {
              lease: result.claim.lease,
              release: async (): Promise<void> => {
                await result.claim.release()
                releases += 1
                leaseReleased.resolve(undefined)
              },
            },
          }
        },
      },
      {
        loadThread: async (projectId, threadId) => {
          if (++loads === 1) {
            seedStarted.resolve(undefined)
            await releaseSeed.promise
          }
          return getProjectThread(projectId, threadId)
        },
      },
    )
    const request = {
      projectId: PROJECT,
      threadId: THREAD,
      payload: { userContent: 'Finish.', invokedSkills: [], priorTodos: [] },
    }
    const running = turn.dispatcher.dispatch(request)
    void running.catch(() => undefined)
    try {
      await seedStarted.promise
      turn.writer.interruptThreadForShutdown(THREAD)
      await new Promise<void>((resolve) => setImmediate(resolve))
      t.mock.timers.tick(TRANSCRIPT_SETTLEMENT_TIMEOUT_MS)
      await assert.rejects(running, TranscriptSettlementTimeoutError)
      await leaseReleased.promise
      await new Promise<void>((resolve) => setImmediate(resolve))
      assert.equal(turn.dispatcher.isActive(PROJECT, THREAD), false)
      assert.equal(releases, 1)
      await turn.dispatcher.dispatch(request)
      releaseSeed.resolve(undefined)
      await new Promise<void>((resolve) => setImmediate(resolve))
      await turn.writer.settled(THREAD)
      assert.deepEqual(
        (await stored()).messages
          .filter((message) => message.role === 'assistant')
          .map((message) => message.content),
        ['New answer.'],
      )
      assert.equal((await stored()).status, 'idle')
    } finally {
      t.mock.timers.reset()
      releaseSeed.resolve(undefined)
      await running.catch(() => undefined)
      await turn.writer.settled(THREAD)
    }
  })

  it('fails stalled closing callers promptly but retains ownership until issued writes settle', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const closingStarted = Promise.withResolvers<undefined>()
    const releaseClosing = Promise.withResolvers<undefined>()
    const leaseReleased = Promise.withResolvers<undefined>()
    const deliveries: StreamChunk[] = []
    let released = false
    let historyWrites = 0
    const turn = harness(
      () => [],
      ({ chunk }) => deliveries.push(chunk),
      () => undefined,
      {
        claimWriter: async (projectId, threadId, onLost) => {
          const result = await claimThreadWriter(projectId, threadId, { onLost })
          assert.equal(result.status, 'claimed')
          return {
            status: 'claimed',
            claim: {
              lease: result.claim.lease,
              release: async (): Promise<void> => {
                await result.claim.release()
                released = true
                leaseReleased.resolve(undefined)
              },
            },
          }
        },
        run: async (threadId, _content, messages, host) => {
          await turn.writer.attach(PROJECT, [THREAD])
          await stored()
          host.emit(threadId, { type: 'text', text: 'Accepted output.' })
          host.emit(threadId, { type: 'done' })
          return { usage: { inputTokens: 0, outputTokens: 0 }, messages }
        },
      },
      {
        updateMeta: async (projectId, threadId, patch): Promise<void> => {
          if (patch.status === 'idle') {
            closingStarted.resolve(undefined)
            await releaseClosing.promise
          }
          await updateMeta(projectId, threadId, patch)
        },
      },
    )
    const request = {
      projectId: PROJECT,
      threadId: THREAD,
      payload: { userContent: 'Finish.', invokedSkills: [], priorTodos: [] },
    }
    const running = turn.dispatcher.dispatch(request)
    void running.catch(() => undefined)
    try {
      await closingStarted.promise
      const waiting = turn.dispatcher.waitForIdle(PROJECT, THREAD)
      void waiting.catch(() => undefined)
      const waitingHistory = turn.dispatcher.withExclusiveHistory(PROJECT, THREAD, async () => {
        historyWrites += 1
      })
      void waitingHistory.catch(() => undefined)
      t.mock.timers.tick(TRANSCRIPT_SETTLEMENT_TIMEOUT_MS)
      await assert.rejects(running, TranscriptSettlementTimeoutError)
      await assert.rejects(waiting, TranscriptSettlementTimeoutError)
      await assert.rejects(waitingHistory, TranscriptSettlementTimeoutError)
      await assert.rejects(
        turn.dispatcher.waitForIdle(PROJECT, THREAD),
        TranscriptSettlementTimeoutError,
      )
      await assert.rejects(turn.dispatcher.dispatch(request), TranscriptSettlementTimeoutError)
      await assert.rejects(
        turn.dispatcher.withExclusiveHistory(PROJECT, THREAD, async () => {
          historyWrites += 1
        }),
        TranscriptSettlementTimeoutError,
      )
      assert.equal(historyWrites, 0, 'a review exchange cannot bypass pending transcript ownership')
      assert.equal(turn.dispatcher.beginThreadHistoryEdit(PROJECT, THREAD), false)
      assert.equal(turn.dispatcher.isActive(PROJECT, THREAD), true)
      assert.equal(released, false, 'a timeout cannot cancel an already-issued write')
      assert.equal(
        deliveries.some((chunk) => chunk.type === 'done'),
        false,
      )
    } finally {
      t.mock.timers.reset()
      releaseClosing.resolve(undefined)
      await running.catch(() => undefined)
      await turn.writer.settled(THREAD)
      await leaseReleased.promise
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
    assert.equal(turn.dispatcher.isActive(PROJECT, THREAD), false)
    assert.equal(
      deliveries.some((chunk) => chunk.type === 'done'),
      false,
    )
    assert.equal(turn.dispatcher.beginThreadHistoryEdit(PROJECT, THREAD), true)
    turn.dispatcher.endThreadHistoryEdit(PROJECT, THREAD)
    await turn.dispatcher.withExclusiveHistory(PROJECT, THREAD, async () => {
      historyWrites += 1
    })
    assert.equal(historyWrites, 1)
    await turn.dispatcher.dispatch(request)
  })

  it('admits an immediate next turn when the sealed completion is published', async () => {
    let followUp: Promise<void> | undefined
    let completions = 0
    const turn = harness(
      () => [{ type: 'text', text: 'Complete.' }, { type: 'done' }],
      ({ chunk }) => {
        if (chunk.type !== 'done') return
        completions += 1
        if (completions !== 1) return
        assert.equal(turn.dispatcher.isActive(PROJECT, THREAD), false)
        followUp = turn.dispatcher.dispatch({
          projectId: PROJECT,
          threadId: THREAD,
          payload: { userContent: 'Next.', invokedSkills: [], priorTodos: [] },
        })
        void followUp.catch(() => undefined)
      },
      () => undefined,
      {
        claimWriter: (projectId, threadId, onLost) =>
          claimThreadWriter(projectId, threadId, { onLost }),
      },
    )
    await turn.dispatcher.dispatch({
      projectId: PROJECT,
      threadId: THREAD,
      payload: { userContent: 'First.', invokedSkills: [], priorTodos: [] },
    })
    assert.ok(followUp)
    await followUp
    await turn.writer.settled(THREAD)
    assert.equal(completions, 2)
    assert.equal((await stored()).status, 'idle')
    assert.deepEqual(
      (await stored()).messages
        .filter((message) => message.role === 'assistant')
        .map((message) => message.content),
      ['Complete.', 'Complete.'],
    )
  })

  it('does not publish buffered completion after losing its lease during closing writes', async () => {
    const closingStarted = Promise.withResolvers<undefined>()
    const releaseClosing = Promise.withResolvers<undefined>()
    const received: StreamChunk[] = []
    const writer = new TurnTranscriptWriter({
      forward: (_threadId, chunk): void => {
        received.push(chunk)
      },
      loadThread: getProjectThread,
      appendMessage,
      placeMessageAfter,
      updateMeta: async (projectId, threadId, patch): Promise<void> => {
        if (patch.status === 'idle') {
          closingStarted.resolve(undefined)
          await releaseClosing.promise
        }
        await updateMeta(projectId, threadId, patch)
      },
      defaultModel: (): string | undefined => undefined,
      createId: (): string => 'answer',
    })
    const transcript = writer.begin(PROJECT, THREAD)
    await writer.attach(PROJECT, [THREAD])
    transcript.emit({ type: 'text', text: 'Complete.' })
    const closing = transcript.seal([{ type: 'done' }])
    await closingStarted.promise
    assert.equal(
      received.some((chunk) => chunk.type === 'done'),
      false,
    )
    transcript.fence()
    releaseClosing.resolve(undefined)
    const publish = await closing
    publish()
    publish()
    assert.equal(
      received.some((chunk) => chunk.type === 'done'),
      false,
    )
  })

  it('keeps a quit-interrupted turn recoverable when sealing its closing chunks', async () => {
    const received: StreamChunk[] = []
    const { writer } = harness(
      () => [],
      ({ chunk }) => received.push(chunk),
    )
    const transcript = writer.begin(PROJECT, THREAD)
    await writer.attach(PROJECT, [THREAD])
    transcript.emit({ type: 'text', text: 'Partial answer.' })
    writer.interruptThreadForShutdown(THREAD)
    const publish = await transcript.seal([{ type: 'done' }])
    publish()
    assert.equal((await stored()).status, 'running')
    assert.equal((await stored()).messages.at(-1)?.content, 'Partial answer.')
    assert.equal(
      received.some((chunk) => chunk.type === 'done'),
      false,
    )
  })

  it('persists running status before any output or window is attached', async () => {
    await updateMeta(PROJECT, THREAD, { status: 'idle' })
    const { writer } = harness(() => [])
    const transcript = writer.begin(PROJECT, THREAD)
    try {
      await writer.attach(PROJECT, [THREAD])
      assert.equal((await stored()).status, 'running')
    } finally {
      transcript.end()
      await writer.settled(THREAD)
    }
    assert.equal((await stored()).status, 'idle')
  })

  it('places a pre-saved steering note after the step that finished before its application', async () => {
    const { writer } = harness(() => [])
    // The renderer durably queues the note while the main-owned assistant is
    // still streaming and has not reached its first persistence boundary.
    await appendMessage(PROJECT, THREAD, humanPrompt('note', 'Unreviewed original'))
    await updateMeta(PROJECT, THREAD, {
      pendingMessages: [
        {
          messageId: 'note',
          payload: { content: 'Keep the API.' },
          createdAt: 20,
          autoDispatch: false,
          steeringRequested: 'live-run',
        },
      ],
    })
    const transcript = writer.begin(PROJECT, THREAD)
    await writer.attach(PROJECT, [THREAD])
    transcript.emit({ type: 'text', text: 'Reading the files.' })
    transcript.emit({
      type: 'steering_applied',
      messageId: 'note',
      text: 'Keep the API.',
      promptRepresentation: 'canonical-provider',
    })
    transcript.emit({ type: 'text', text: 'The API is unchanged.' })
    transcript.emit({ type: 'done' })
    transcript.end()
    await writer.settled(THREAD)
    assert.equal(
      (await stored()).messages.find((message) => message.id === 'note')?.content,
      'Keep the API.',
    )
    assert.equal(
      (await stored()).messages.find((message) => message.id === 'note')?.promptRepresentation,
      'canonical-provider',
    )
    assert.deepEqual(
      (await stored()).messages.map((message) => [message.id, message.role]),
      [
        ['u1', 'user'],
        ['msg-1', 'assistant'],
        ['note', 'user'],
        ['msg-2', 'assistant'],
      ],
    )
  })

  it('writes nothing more once the turn is fenced, not even its closing status', async () => {
    await updateMeta(PROJECT, THREAD, { status: 'idle' })
    const forwarded: Delivery[] = []
    const { writer } = harness(
      () => [],
      (delivery) => forwarded.push(delivery),
    )
    const transcript = writer.begin(PROJECT, THREAD)
    transcript.fence()
    transcript.emit({ type: 'text', text: 'Written by a turn that lost its lease.' })
    transcript.emit({ type: 'done' })
    transcript.end()
    await writer.settled(THREAD)
    const thread = await stored()
    assert.equal(thread.status, 'idle')
    assert.deepEqual(
      thread.messages.map((message) => message.id),
      ['u1'],
    )
    assert.deepEqual(
      forwarded.filter((delivery) => delivery.chunk.type === 'text'),
      [],
    )
  })

  it('does not restore an old interruption in an ordinary human turn snapshot', async () => {
    // The renderer clears its marker after its user-message save has already
    // captured the old metadata. Main must not echo that stale disk marker.
    await updateMeta(PROJECT, THREAD, {
      status: 'idle',
      interruptedTurnAt: 20,
      draftPrompt: 'Keep the separate draft.',
    })
    const snapshots: TranscriptSnapshot[] = []
    const turn = harness(
      () => [{ type: 'text', text: 'The fresh human request is complete.' }, { type: 'done' }],
      () => {},
      (snapshot) => snapshots.push(snapshot),
    )
    await dispatch(turn)
    const first = snapshots[0]
    assert.ok(first)
    assert.equal(first.source, 'runtime')
    assert.equal(first.thread.status, 'running')
    assert.equal(first.thread.interruptedTurnAt, undefined)
    assert.equal((await stored()).interruptedTurnAt, undefined)
    assert.equal((await stored()).draftPrompt, 'Keep the separate draft.')
  })

  it('writes the whole turn with no window to deliver it to', async () => {
    // The window closed before the turn started streaming: nothing is received.
    const turn = harness(recordedTurn)
    await dispatch(turn)

    const thread = await stored()
    assert.deepEqual(
      thread.messages.map((message) => [message.id, message.role]),
      [
        ['u1', 'user'],
        ['msg-1', 'assistant'],
        ['msg-2', 'assistant'],
      ],
    )
    assert.equal(thread.messages.at(1)?.content, 'Checking the plan before answering.')
    assert.equal(thread.messages.at(1)?.toolCalls.at(0)?.result, '1. Ship it')
    assert.equal(thread.messages.at(2)?.content, 'The plan has one step: ship it. Done.')
    assert.equal(thread.messages.at(2)?.turnOutcome?.status, 'completed')
    assert.equal(thread.status, 'idle')
    assert.deepEqual(
      [thread.usage.inputTokens, thread.usage.outputTokens],
      [280, 70],
      'usage from both calls',
    )
    assert.equal(thread.todos?.[0]?.content, 'Ship it')
  })

  it('persists the accepted main identity when protected review cannot reuse a bubble', async () => {
    const turn = harness(() => [{ type: 'done' }])
    let acceptedId = ''
    await turn.dispatcher.dispatch({
      projectId: PROJECT,
      threadId: THREAD,
      payload: { userContent: 'Reviewed exact prompt', invokedSkills: [], priorTodos: [] },
      protectedHumanStart: {
        content: 'Reviewed exact prompt',
        acceptMessageId: async () => {
          acceptedId = await acceptReviewedUserMessage(PROJECT, THREAD)
          return acceptedId
        },
      },
    })
    await turn.writer.settled(THREAD)

    assert.match(acceptedId, /^[0-9a-f-]{36}$/)
    const accepted = (await stored()).messages.find((message) => message.id === acceptedId)
    assert.ok(accepted)
    assert.equal(accepted.role, 'user')
    assert.equal(accepted.content, 'Reviewed exact prompt')
  })

  it('persists reviewed text while forwarding an unchanged optimistic display hint', async () => {
    const optimistic = humanPrompt('u1', 'Unreviewed renderer text')
    optimistic.attachments = [
      {
        kind: 'paste',
        placement: 'inline',
        label: 'Reviewed notes',
        content: 'exact snapshot',
      },
    ]
    await appendMessage(PROJECT, THREAD, optimistic)
    const deliveries: Delivery[] = []
    const turn = harness(
      () => [{ type: 'done' }],
      (delivery) => deliveries.push(delivery),
    )
    await turn.dispatcher.dispatch({
      projectId: PROJECT,
      threadId: THREAD,
      payload: { userContent: 'Reviewed safe text', invokedSkills: [], priorTodos: [] },
      protectedHumanStart: {
        content: 'Reviewed safe text',
        preserveOptimisticDisplay: true,
        attachments: [
          {
            kind: 'paste',
            placement: 'inline',
            label: 'Reviewed notes',
            content: 'exact snapshot',
            projection: 'canonical-block',
          },
        ],
        acceptMessageId: async () => 'u1',
      },
    })
    await turn.writer.settled(THREAD)

    const accepted = (await stored()).messages.find((message) => message.id === 'u1')
    assert.ok(accepted)
    assert.equal(accepted.content, 'Reviewed safe text')
    assert.equal(accepted.promptRepresentation, 'canonical-provider')
    assert.deepEqual(accepted.attachments, [
      {
        kind: 'paste',
        placement: 'inline',
        label: 'Reviewed notes',
        content: 'exact snapshot',
        projection: 'canonical-block',
      },
    ])
    assert.deepEqual(recoverAgentHistory([accepted, humanPrompt('pending', 'Continue')]), [
      { role: 'user', content: 'Reviewed safe text' },
    ])
    const start = deliveries.find(({ chunk }) => chunk.type === 'protected_human_turn_start')
    assert.deepEqual(start?.chunk, {
      type: 'protected_human_turn_start',
      content: 'Reviewed safe text',
      messageId: 'u1',
      promptRepresentation: 'canonical-provider',
      preserveOptimisticDisplay: true,
      attachments: [
        {
          kind: 'paste',
          placement: 'inline',
          label: 'Reviewed notes',
          content: 'exact snapshot',
          projection: 'canonical-block',
        },
      ],
    })
  })

  for (const retryId of ['call_0', 'retry_1']) {
    it(`persists a performed retry ${retryId} without a stale deferred marker`, async () => {
      const write = (id: string): StreamChunk => ({
        type: 'tool_call',
        toolCall: { id, name: 'write_file', args: { path: 'packages/api/first.ts' } },
      })
      let chunks: StreamChunk[] = [
        write('call_0'),
        {
          type: 'tool_result',
          toolCallId: 'call_0',
          result: 'Edit deferred.',
          isError: false,
          deferred: true,
        },
        { type: 'done' },
      ]
      const turn = harness(() => chunks)
      await dispatch(turn)
      const spine = join(threadDirectoryPath(PROJECT, THREAD), 'events.jsonl')
      assert.match(readFileSync(spine, 'utf8'), /"deferred"\s*:\s*true/)
      assert.equal((await stored()).messages.at(-1)?.toolCalls[0]?.deferred, true)

      // The first result is already durable. The next turn replaces that
      // message's full spine line when a provider reuses the id.
      chunks = [
        write(retryId),
        { type: 'tool_result', toolCallId: retryId, result: 'File written.', isError: false },
        { type: 'done' },
      ]
      await dispatch(turn)
      const calls = (await stored()).messages.flatMap((message) => message.toolCalls)
      const applied = calls.find((call) => call.result === 'File written.')
      assert.ok(applied)
      assert.equal(applied.status, 'done')
      assert.equal(Object.hasOwn(applied, 'deferred'), false)
      const raw = readFileSync(spine, 'utf8')
      assert.doesNotMatch(raw, /"deferred"\s*:\s*false/)
      if (retryId === 'call_0') assert.doesNotMatch(raw, /"deferred"\s*:/)
      else {
        assert.equal(calls[0]?.deferred, true)
        assert.match(raw, /"deferred"\s*:\s*true/)
      }
    })
  }

  it('stamps every chunk so an open window draws the same messages it wrote', async () => {
    const window = createStore({
      threads: [threadWith(THREAD, [humanPrompt('u1', 'What does the plan say?')])],
      activeThreadId: THREAD,
    })
    let stamped: string[] = []
    const reducer = createTranscriptReducer(window, { createMessageId: () => stamped.shift() })
    const deliveries: Delivery[] = []
    const turn = harness(recordedTurn, (delivery) => {
      deliveries.push(delivery)
      stamped = [...(delivery.stamp?.messageIds ?? [])]
      reducer.apply(delivery.threadId, delivery.chunk)
    })
    await dispatch(turn)

    assert.ok(deliveries.length > 0)
    assert.ok(
      deliveries.every((delivery) => delivery.stamp !== undefined),
      'every chunk of a dispatched turn is main-owned',
    )
    const thread = await stored()
    assert.deepEqual(
      comparable(getThreadById(window, THREAD)?.messages ?? []),
      comparable(thread.messages),
    )
  })

  it('keeps output of a turn that dies before done', async () => {
    const turn = harness(() => recordedTurn().slice(0, 6))
    await dispatch(turn)

    const thread = await stored()
    assert.deepEqual(
      thread.messages.map((message) => message.id),
      ['u1', 'msg-1'],
    )
    assert.equal(thread.messages.at(1)?.toolCalls.at(0)?.status, 'done')
  })

  it('preserves accepted output and interrupted status when quit cancels a still-seeding turn', async () => {
    const turn = harness(() => [])
    const transcript = turn.writer.begin(PROJECT, THREAD)
    transcript.emit({ type: 'text', text: 'Saved checkpoint.' })
    const drained = turn.writer.interruptForShutdown()
    transcript.emit({ type: 'text', text: 'Late output must not complete the turn.' })
    transcript.emit({ type: 'done', stopReason: 'cancelled' })
    transcript.end()
    await drained
    const thread = await stored()
    assert.equal(thread.status, 'running', 'restart must detect an interrupted turn')
    assert.equal(thread.messages.at(-1)?.content, 'Saved checkpoint.')
    assert.throws(() => turn.writer.begin(PROJECT, 'late-thread'), /closing/)
  })

  it("keeps one thread's turn recoverable when a quit stops it in the host", async () => {
    const turn = harness(() => [])
    const transcript = turn.writer.begin(PROJECT, THREAD)
    transcript.emit({ type: 'text', text: 'Saved checkpoint.' })
    turn.writer.interruptThreadForShutdown(THREAD)
    transcript.emit({ type: 'text', text: 'Late output must not complete the turn.' })
    transcript.emit({ type: 'done', stopReason: 'cancelled' })
    transcript.end()
    await turn.writer.settled(THREAD)
    const thread = await stored()
    assert.equal(thread.status, 'running', 'restart must detect an interrupted turn')
    assert.equal(thread.messages.at(-1)?.content, 'Saved checkpoint.')
    // The host stays up: the thread's next turn ends as usual.
    assert.doesNotThrow(() => turn.writer.begin(PROJECT, 'next-thread'))
  })

  it('labels a user Stop the way the window does, on disk and on the wire', async () => {
    const outcome = {
      status: 'cancelled' as const,
      stopReason: 'cancelled' as const,
      source: 'user' as const,
      executor: 'local' as const,
      provider: 'openai',
      model: 'openai:gpt-5.5',
      endedAt: 10,
    }
    const deliveries: Delivery[] = []
    const turn = harness(
      () => [
        { type: 'text', text: 'Partial' },
        { type: 'turn_outcome', outcome },
        { type: 'done' },
      ],
      (delivery) => deliveries.push(delivery),
    )
    // Recorded while the turn runs, as `agent:abort` does; `begin` forgets any
    // reason left over from an earlier turn.
    const running = dispatch(turn)
    turn.writer.noteUserAbort(THREAD, 'send_now')
    await running

    const thread = await stored()
    assert.equal(thread.messages.at(-1)?.turnOutcome?.userAbort, 'send_now')
    const wire = deliveries.find((delivery) => delivery.chunk.type === 'turn_outcome')?.chunk
    assert.equal(wire?.type === 'turn_outcome' ? wire.outcome.userAbort : undefined, 'send_now')
  })

  it('merges a summary label into a message after the turn', async () => {
    const turn = harness(recordedTurn)
    await dispatch(turn)

    await turn.writer.annotate(PROJECT, THREAD, 'msg-1', { commandSummary: 'Read the plan' })

    const thread = await stored()
    assert.equal(thread.messages.at(1)?.commandSummary, 'Read the plan')
    assert.equal(thread.messages.at(1)?.toolCalls.at(0)?.result, '1. Ship it')
    assert.equal(thread.messages.length, 3)
  })

  it('records a background task ending on its card after the turn, without the window writing it', async () => {
    const deliveries: Delivery[] = []
    const turn = harness(recordedTurn, (delivery) => deliveries.push(delivery))
    await dispatch(turn)
    deliveries.length = 0

    const phase = {
      state: 'exited' as const,
      since: 50,
      launched: true,
      exitCode: 1,
      backgroundTaskId: 'bg-1',
    }
    await turn.writer.updateCommandPhase(PROJECT, THREAD, 'call-read', phase)

    const thread = await stored()
    const call = thread.messages.at(1)?.toolCalls.find((candidate) => candidate.id === 'call-read')
    assert.deepEqual(call?.commandPhase, phase)
    assert.equal(call.result, '1. Ship it', 'the rest of the call is untouched')
    assert.equal(thread.messages.length, 3)
    assert.deepEqual(deliveries, [
      {
        threadId: THREAD,
        chunk: { type: 'tool_call_update', toolCallId: 'call-read', commandPhase: phase },
        stamp: { messageIds: [] },
      },
    ])
  })

  it('keeps both endings when two tasks on one message finish together', async () => {
    const turn = harness(() => [
      { type: 'tool_call', toolCall: { id: 'call-a', name: 'run_background', args: {} } },
      { type: 'tool_call', toolCall: { id: 'call-b', name: 'run_background', args: {} } },
      { type: 'tool_result', toolCallId: 'call-a', result: 'Started a.', isError: false },
      { type: 'tool_result', toolCallId: 'call-b', result: 'Started b.', isError: false },
      { type: 'done' },
    ])
    await dispatch(turn)

    const ending = (taskId: string, exitCode: number): CommandPhase => ({
      state: 'exited',
      since: 50,
      launched: true,
      exitCode,
      backgroundTaskId: taskId,
    })
    await Promise.all([
      turn.writer.updateCommandPhase(PROJECT, THREAD, 'call-a', ending('bg-a', 1)),
      turn.writer.updateCommandPhase(PROJECT, THREAD, 'call-b', ending('bg-b', 2)),
    ])

    const calls = (await stored()).messages.flatMap((message) => message.toolCalls)
    assert.deepEqual(
      calls.map((call) => [call.id, call.commandPhase?.exitCode]),
      [
        ['call-a', 1],
        ['call-b', 2],
      ],
    )
  })

  it('ignores an ending for a tool call the thread does not hold', async () => {
    const deliveries: Delivery[] = []
    const turn = harness(recordedTurn, (delivery) => deliveries.push(delivery))
    await dispatch(turn)
    deliveries.length = 0
    const before = await stored()

    await turn.writer.updateCommandPhase(PROJECT, THREAD, 'call-missing', {
      state: 'cancelled',
      since: 50,
      launched: true,
    })

    assert.deepEqual(await stored(), before)
    assert.deepEqual(deliveries, [])
  })

  it('distinguishes cold disk attachment from an empty live runtime seed', async () => {
    const snapshots: TranscriptSnapshot[] = []
    const turn = harness(
      () => [],
      () => {},
      (snapshot) => snapshots.push(snapshot),
    )
    await turn.writer.attach(PROJECT, [THREAD])
    assert.equal(snapshots.at(-1)?.source, 'disk')
    const transcript = turn.writer.begin(PROJECT, THREAD)
    await turn.writer.attach(PROJECT, [THREAD])
    assert.equal(snapshots.at(-1)?.source, 'runtime')
    assert.deepEqual(snapshots.at(-1)?.checkpoint, { stream: null, pendingTurn: null })
    transcript.end()
    await turn.writer.settled(THREAD)
  })

  it('attaches a running turn the window did not list, and no other project', async () => {
    const snapshots: TranscriptSnapshot[] = []
    const turn = harness(
      () => [],
      () => {},
      (snapshot) => snapshots.push(snapshot),
    )
    const transcript = turn.writer.begin(PROJECT, THREAD)
    // The window may not know yet that this turn is running, so it lists only
    // the threads it holds stale; the running one is attached anyway.
    await turn.writer.attach(PROJECT, [])
    const forThread = snapshots.filter((snapshot) => snapshot.thread.id === THREAD)
    assert.equal(forThread.at(-1)?.source, 'runtime')
    const count = snapshots.length
    await turn.writer.attach('project-2', [])
    assert.equal(snapshots.length, count, 'a running turn is attached only to its own project')
    transcript.end()
    await turn.writer.settled(THREAD)
    await turn.writer.attach(PROJECT, [])
    assert.equal(snapshots.length, count, 'a finished turn is not attached unless listed')
  })

  it('persists interruption removal after a hidden main-owned continuation', async () => {
    await updateMeta(PROJECT, THREAD, {
      status: 'idle',
      interruptedTurnAt: 20,
      draftPrompt: 'Keep this human follow-up unsent.',
    })
    const turn = harness(() => [
      { type: 'text', text: 'The accepted change is verified.' },
      { type: 'done' },
    ])
    assert.equal(
      await turn.dispatcher.dispatchMachine({
        projectId: PROJECT,
        threadId: THREAD,
        operationId: 'accept-change',
        turnTreeId: THREAD,
        display: 'hidden',
        payload: { userContent: 'The user accepted a.txt.', invokedSkills: [], priorTodos: [] },
      }),
      'completed',
    )
    await turn.writer.settled(THREAD)
    const thread = await stored()
    assert.equal(thread.status, 'idle')
    assert.equal(thread.interruptedTurnAt, undefined)
    assert.equal(thread.draftPrompt, 'Keep this human follow-up unsent.')
    assert.equal(thread.messages.filter((message) => message.role === 'user').length, 1)
    assert.equal(thread.messages.at(-1)?.content, 'The accepted change is verified.')

    const snapshots: TranscriptSnapshot[] = []
    const cold = harness(
      () => [],
      () => {},
      (snapshot) => snapshots.push(snapshot),
    )
    await cold.writer.attach(PROJECT, [THREAD])
    assert.equal(snapshots.at(-1)?.source, 'disk')
    assert.equal(snapshots.at(-1)?.thread.interruptedTurnAt, undefined)
  })

  it('restores an in-flight bubble and continues with the same identity and full prefix', async () => {
    const window = createStore({ threads: [threadWith(THREAD)] })
    let ids: string[] = []
    const reducer = createTranscriptReducer(window, { createMessageId: () => ids.shift() })
    let attached = false
    const turn = harness(
      () => [],
      ({ threadId, chunk, stamp }) => {
        if (!attached) return
        ids = [...(stamp?.messageIds ?? [])]
        reducer.apply(threadId, chunk)
      },
      (snapshot) => {
        if (!attached) return
        window.setState({ threads: [snapshot.thread] })
        reducer.restore(THREAD, snapshot.checkpoint)
      },
    )
    const transcript = turn.writer.begin(PROJECT, THREAD)
    transcript.emit({ type: 'text', text: 'Complete prefix ' })
    // attach waits for seeding, then snapshots the already-reduced prefix.
    await turn.writer.attach(PROJECT, [THREAD])
    assert.equal(
      getThreadById(window, THREAD)?.messages.length,
      0,
      'the first prefix was not delivered',
    )
    attached = true
    await turn.writer.attach(PROJECT, [THREAD])
    transcript.emit({ type: 'text', text: 'and suffix.' })
    transcript.emit({ type: 'done' })
    transcript.end()
    await turn.writer.settled(THREAD)
    assert.deepEqual(
      comparable(getThreadById(window, THREAD)?.messages ?? []),
      comparable((await stored()).messages),
    )
    assert.equal(
      getThreadById(window, THREAD)?.messages.at(-1)?.content,
      'Complete prefix and suffix.',
    )
    assert.equal(getThreadById(window, THREAD)?.messages.length, 2)
  })

  for (const failed of [false, true]) {
    it(`attaches between ${failed ? 'failed' : 'completed'} transcript settlement and publication without duplicating an outcome`, async () => {
      const window = createStore({ threads: [threadWith(THREAD)] })
      let ids: string[] = []
      let fallbackId = 0
      const reducer = createTranscriptReducer(window, {
        createMessageId: () => ids.shift() ?? `window-${String(++fallbackId)}`,
      })
      let attached = false
      const turn = harness(
        () => [],
        ({ threadId, chunk, stamp }) => {
          if (!attached) return
          ids = [...(stamp?.messageIds ?? [])]
          reducer.apply(threadId, chunk)
        },
        (snapshot) => {
          if (!attached) return
          window.setState({ threads: [snapshot.thread] })
          reducer.restore(THREAD, snapshot.checkpoint)
        },
      )
      const transcript = turn.writer.begin(PROJECT, THREAD)
      transcript.emit({ type: 'text', text: 'One answer.' })
      const publish = await transcript.seal([
        {
          type: 'turn_outcome',
          outcome: {
            status: failed ? 'failed' : 'completed',
            stopReason: failed ? 'error' : 'end_turn',
            source: 'provider',
            executor: 'local',
            provider: 'mock',
            model: 'mock',
            endedAt: 20,
            ...(failed ? { error: { message: 'One provider error.' } } : {}),
          },
        },
        { type: 'done' },
      ])
      attached = true
      await turn.writer.attach(PROJECT, [THREAD])
      publish()
      publish()
      transcript.end()
      assert.deepEqual(
        comparable(getThreadById(window, THREAD)?.messages ?? []),
        comparable((await stored()).messages),
      )
      assert.equal(getThreadById(window, THREAD)?.messages.length, 2)
      assert.equal(fallbackId, 0, 'terminal delivery reuses the restored streaming identity')
    })
  }

  it('persists context and resolved model metadata without a renderer', async () => {
    await updateMeta(PROJECT, THREAD, {
      automation: { scheduleId: 'schedule', scheduleName: 'Scheduled task', triggeredAt: 1 },
    })
    const turn = harness(() => [
      { type: 'turn_parameters', parameters: {}, model: 'openai:gpt-5.5' },
      {
        type: 'context_pressure',
        contextWindow: 1000,
        conversationBudget: 800,
        conversationTokens: 400,
        fillRatio: 0.5,
      },
      { type: 'text', text: 'Finished.' },
      {
        type: 'turn_outcome',
        outcome: {
          status: 'failed',
          stopReason: 'error',
          source: 'provider',
          executor: 'local',
          provider: 'openai',
          model: 'openai:gpt-5.5',
          endedAt: 20,
          error: { message: 'Provider unavailable' },
        },
      },
      { type: 'done' },
    ])
    await dispatch(turn)
    const thread = await stored()
    assert.equal(thread.resolvedModel, 'openai:gpt-5.5')
    assert.equal(thread.contextSnapshot?.conversationTokens, 400)
    assert.equal(thread.contextSnapshot.fillRatio, 0.5)
    assert.equal(thread.automation?.failure?.message, 'Provider unavailable')
  })

  it('leaves an unknown thread to the window, unstamped', async () => {
    const deliveries: Delivery[] = []
    const { writer } = harness(recordedTurn, (delivery) => deliveries.push(delivery))
    const transcript = writer.begin(PROJECT, 'not-on-disk')
    for (const chunk of recordedTurn()) transcript.emit(chunk)
    transcript.end()
    await writer.settled('not-on-disk')

    assert.equal(deliveries.length, recordedTurn().length)
    assert.ok(deliveries.every((delivery) => delivery.stamp === undefined))
  })
})
