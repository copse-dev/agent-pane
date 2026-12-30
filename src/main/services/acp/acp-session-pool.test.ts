import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  agent,
  ndJsonStream,
  PROTOCOL_VERSION,
  type NewSessionRequest,
  type SessionUpdate,
} from '@agentclientprotocol/sdk/unstable'
import { z } from 'zod'
import type { StreamChunk } from '@shared/types'
import { buildAcpAgentApp, type AcpTurnRunner } from './acp-agent-server.ts'
import {
  cancelAgentInitiatedTurn,
  runAcpSessionPrompt,
  type AcpClientHandlers,
  type AcpTransport,
} from './acp-client.ts'
import { ToolRegistry } from '../tool-registry.ts'
import { setSshHostWorker } from './acp-host-worker.ts'
import { setSetting } from '../storage/settings.ts'
import { storageSet } from '../storage/storage.ts'
import { checkpointAcpTranscript } from './acp-transcript-checkpoint.ts'
import { listAcpSessionProcesses } from './acp-process-registry.ts'
import { createAgentInitiatedTurnLease } from './agent-initiated-turn.ts'
import { setWorkspaceRootForTest } from '../workspace.ts'
import {
  clearUnrepairableOpenFileFault,
  unrepairableOpenFileFault,
  type AcpAgentResourceFault,
} from './acp-resource-fault.ts'
import {
  acquireAcpSession,
  acpSessionPoolSize,
  disposeAcpSession,
  disposeAllAcpSessions,
  cancelAllAgentInitiatedAcpTurns,
  hasActiveAcpTurn,
  reapIdleAcpSessions,
  releaseIdleAcpSession,
  ACP_TOOLS_STALE_MS,
  withIdleAcpSession,
} from './acp-session-pool.ts'
import { noteAcpSessionActivity } from './acp-session-activity.ts'

/**
 * Persistent per-thread ACP sessions (issue #605), tested against Copse's own
 * in-process ACP agent over real ndjson framing — the same loopback pattern as
 * acp-loopback.test.ts, injected through the pool's transport seam. What the
 * old spawn-per-turn flow could never do — a second turn arriving on the SAME
 * agent session — is exactly what these tests assert.
 */

interface AgentLog {
  spawns: number
  promptSessions: string[]
}

function makeTransportFactory(
  log: AgentLog,
  run?: AcpTurnRunner,
): () => Promise<{
  stream: ReturnType<typeof ndJsonStream>
  dispose: () => void
}> {
  const runner: AcpTurnRunner =
    run ??
    (async (ctx): ReturnType<AcpTurnRunner> => {
      log.promptSessions.push(ctx.sessionId)
      await ctx.emit({ type: 'text', text: `echo:${ctx.prompt}` })
      return { stopReason: 'end_turn' }
    })
  return () => {
    log.spawns++
    const c2a = new TransformStream<Uint8Array, Uint8Array>()
    const a2c = new TransformStream<Uint8Array, Uint8Array>()
    const agentConnection = buildAcpAgentApp(runner, { name: 'pool-test-agent' }).connect(
      ndJsonStream(a2c.writable, c2a.readable),
    )
    return Promise.resolve({
      stream: ndJsonStream(c2a.writable, a2c.readable),
      dispose: () => {
        agentConnection.close()
      },
    })
  }
}

/**
 * Keep one agent app alive while each transport connection is replaced.
 * `faultForSpawn` stands in for a process reporting descriptor exhaustion on
 * its stderr (acp-resource-fault.ts) — it is asked per spawn, so a test can
 * poison one process and leave its replacement healthy.
 */
function makeResumableTransportFactory(
  log: AgentLog,
  faultForSpawn: (spawn: number) => AcpAgentResourceFault | null = () => null,
): () => Promise<AcpTransport> {
  const runner: AcpTurnRunner = async (ctx) => {
    log.promptSessions.push(ctx.sessionId)
    await ctx.emit({ type: 'text', text: `echo:${ctx.prompt}` })
    return { stopReason: 'end_turn' }
  }
  const app = buildAcpAgentApp(runner, { name: 'resumable-pool-test-agent', resume: true })
  return () => {
    log.spawns++
    const fault = faultForSpawn(log.spawns)
    const c2a = new TransformStream<Uint8Array, Uint8Array>()
    const a2c = new TransformStream<Uint8Array, Uint8Array>()
    const agentConnection = app.connect(ndJsonStream(a2c.writable, c2a.readable))
    return Promise.resolve({
      stream: ndJsonStream(c2a.writable, a2c.readable),
      dispose: () => {
        agentConnection.close()
      },
      resourceFault: () => fault,
    })
  }
}

function sink(into: StreamChunk[]): AcpClientHandlers {
  return {
    onChunk: (chunk) => into.push(chunk),
    requestPermission: () => Promise.resolve({ outcome: { outcome: 'cancelled' as const } }),
  }
}

const CONFIG = { command: 'unused-in-tests', cwd: '/tmp/pool-test' }

describe('acp-session-pool', () => {
  afterEach(async () => {
    await disposeAllAcpSessions()
  })

  it('revokes every self-started bridge turn synchronously before disposing sessions', async () => {
    const signals: AbortSignal[] = []
    const entries = []
    for (const threadId of ['quit-a', 'quit-b']) {
      const { entry } = await acquireAcpSession({
        threadId,
        config: CONFIG,
        createTransport: makeTransportFactory({ spawns: 0, promptSessions: [] }),
      })
      entry.open.agentInitiated = createAgentInitiatedTurnLease({
        projectId: 'quit-project',
        threadId,
        bridge: {
          setExecutionContext: (_context: string | null) => {},
          setTurnSignal: (signal) => {
            if (signal) signals.push(signal)
          },
          setPendingExecutionContext: () => {},
        },
        resolveContext: async () => 'context',
        confirmContinue: async () => false,
        beginWriter: () => (): void => {},
        getAuthority: () => null,
      })
      entry.open.agentInitiated.begin()
      entries.push(entry)
    }
    assert.equal(signals.length, 2)
    cancelAllAgentInitiatedAcpTurns()
    assert.ok(signals.every((signal) => signal.aborted))
    for (const entry of entries) {
      assert.equal(entry.open.agentInitiated?.isActive(), false)
      assert.equal(entry.open.suppressChunks, true)
      entry.open.agentInitiatedCancel?.acknowledge()
    }
  })

  for (const update of [
    {
      sessionUpdate: 'tool_call',
      toolCallId: 'arriving-helper',
      title: 'Background helper',
      status: 'in_progress',
    },
    {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Resuming after the prompt returned' },
    },
  ] satisfies SessionUpdate[]) {
    it(`protects a received ${update.sessionUpdate} before the update pump consumes it`, async () => {
      const { entry } = await acquireAcpSession({
        threadId: 'received-update',
        config: CONFIG,
        createTransport: makeTransportFactory({ spawns: 0, promptSessions: [] }),
      })
      await new Promise<void>((resolve) => setImmediate(resolve))
      let mutations = 0
      const cleanup = withIdleAcpSession('received-update', async () => {
        mutations++
      })
      // Resolving the pump's waiter queues its continuation after the already
      // requested close. The received update still owns this delivery gap.
      entry.open.updates.enqueue(update)
      assert.deepEqual(await cleanup, { status: 'busy' })
      assert.equal(mutations, 0)
      assert.equal(entry.open.isClosed(), false)
    })
  }

  it('lets another process have an agent whose unsettled tool call went quiet long ago', async (context) => {
    const { entry } = await acquireAcpSession({
      threadId: 'dangling-tool',
      config: CONFIG,
      createTransport: makeTransportFactory({ spawns: 0, promptSessions: [] }),
    })
    noteAcpSessionActivity(entry.open, {
      sessionUpdate: 'tool_call',
      toolCallId: 'never-settled',
      title: 'Run a command',
      status: 'in_progress',
    })
    // Its own checkout cleanup still waits on it, and so does another process, for now.
    assert.deepEqual(await withIdleAcpSession('dangling-tool', async () => 'unsafe'), {
      status: 'busy',
    })
    assert.equal(await releaseIdleAcpSession('dangling-tool'), false)
    context.mock.timers.enable({ apis: ['Date'], now: Date.now() + ACP_TOOLS_STALE_MS })
    assert.equal(await releaseIdleAcpSession('dangling-tool'), true)
    assert.equal(entry.open.isClosed(), true)
  })

  it('refuses automatic checkout changes while a prompt is outstanding', async () => {
    const entered = Promise.withResolvers<undefined>()
    const finish = Promise.withResolvers<undefined>()
    const { entry } = await acquireAcpSession({
      threadId: 'prompt-owner',
      config: CONFIG,
      createTransport: makeTransportFactory({ spawns: 0, promptSessions: [] }, async () => {
        entered.resolve(undefined)
        await finish.promise
        return { stopReason: 'end_turn' }
      }),
    })
    entry.open.handlers.current = sink([])
    const prompt = runAcpSessionPrompt(entry.open, 'work', undefined)
    try {
      await entered.promise
      assert.deepEqual(await withIdleAcpSession('prompt-owner', async () => 'unsafe'), {
        status: 'busy',
      })
      assert.equal(entry.open.isClosed(), false)
    } finally {
      finish.resolve(undefined)
      await prompt
    }
  })

  it('never mutates a checkout after an uncertain idle shutdown, including a second attempt', async () => {
    const factory = makeTransportFactory({ spawns: 0, promptSessions: [] })
    await acquireAcpSession({
      threadId: 'uncertain-close',
      config: CONFIG,
      createTransport: async () => {
        const transport = await factory()
        return {
          ...transport,
          dispose: async (): Promise<void> => {
            transport.dispose()
            throw new Error('Shutdown could not be confirmed')
          },
        }
      },
    })
    await new Promise<void>((resolve) => setImmediate(resolve))
    let mutations = 0
    const mutate = async (): Promise<void> => {
      mutations++
    }
    await assert.rejects(
      withIdleAcpSession('uncertain-close', mutate),
      /Shutdown could not be confirmed/,
    )
    const healthy = await acquireAcpSession({
      threadId: 'healthy-idle',
      config: CONFIG,
      createTransport: factory,
    })
    healthy.entry.lastUsedAt = 0
    await assert.rejects(
      reapIdleAcpSessions(Date.now() + 11 * 60_000),
      /Shutdown could not be confirmed/,
    )
    assert.equal(
      healthy.entry.open.isClosed(),
      true,
      'one uncertain writer cannot starve unrelated idle cleanup',
    )
    await assert.rejects(
      acquireAcpSession({
        threadId: 'uncertain-close',
        config: CONFIG,
        createTransport: async () => {
          throw new Error('An uncertain old writer must not be replaced')
        },
      }),
      /Shutdown could not be confirmed/,
    )
    const second = await withIdleAcpSession('uncertain-close', mutate).then(
      () => 'released',
      () => 'rejected',
    )
    assert.equal(second, 'rejected', 'reaping or replacement cannot forget the uncertain writer')
    assert.equal(mutations, 0)
    assert.equal(acpSessionPoolSize(), 1)
    // Explicit shutdown still reports the same failure, while clearing the
    // isolated pool so the next test cannot inherit this intentional fault.
    await assert.rejects(disposeAllAcpSessions(), /Shutdown could not be confirmed/)
  })

  it('retries a failed idle shutdown on the next acquire instead of replaying it', async () => {
    const log: AgentLog = { spawns: 0, promptSessions: [] }
    const factory = makeResumableTransportFactory(log)
    let disposals = 0
    const first = await acquireAcpSession({
      threadId: 'temporary-wedge',
      config: CONFIG,
      createTransport: async () => {
        const transport = await factory()
        return {
          ...transport,
          // The SSH host is unreachable for the first attempt only.
          dispose: async (): Promise<void> => {
            disposals++
            if (disposals === 1) {
              throw new Error('Cannot clean up remote process group: SSH host dev is disconnected')
            }
            await transport.dispose()
          },
        }
      },
    })
    await new Promise<void>((resolve) => setImmediate(resolve))
    first.entry.lastUsedAt = 0
    await assert.rejects(reapIdleAcpSessions(Date.now() + 11 * 60_000), /is disconnected/)
    assert.equal(acpSessionPoolSize(), 1, 'the unconfirmed writer stays pooled')

    const second = await acquireAcpSession({
      threadId: 'temporary-wedge',
      config: CONFIG,
      createTransport: factory,
    })
    assert.equal(disposals, 2, 'the acquire asked the old transport to stop again')
    assert.notEqual(second.entry, first.entry)
    assert.equal(log.spawns, 2)
    // The agent could resume, but the old process outlived a failed stop.
    assert.equal(second.fresh, true)
    assert.equal(second.handover, null)
    assert.notEqual(second.entry.open.session.sessionId, first.entry.open.session.sessionId)
  })

  it('reports the current shutdown failure on every retry until one succeeds', async () => {
    const log: AgentLog = { spawns: 0, promptSessions: [] }
    const factory = makeTransportFactory(log)
    const failures = ['first failure', 'second failure', 'third failure']
    let disposals = 0
    const { entry } = await acquireAcpSession({
      threadId: 'stuck-close',
      config: CONFIG,
      createTransport: async () => {
        const transport = await factory()
        return {
          ...transport,
          dispose: async (): Promise<void> => {
            const failure = failures[disposals]
            disposals++
            if (failure !== undefined) throw new Error(`Shutdown not confirmed: ${failure}`)
            transport.dispose()
          },
        }
      },
    })
    await new Promise<void>((resolve) => setImmediate(resolve))
    let mutations = 0
    const mutate = async (): Promise<void> => {
      mutations++
    }
    await assert.rejects(withIdleAcpSession('stuck-close', mutate), /first failure/)
    await assert.rejects(
      acquireAcpSession({
        threadId: 'stuck-close',
        config: CONFIG,
        createTransport: async () => {
          throw new Error('An unconfirmed old writer must not be replaced')
        },
      }),
      /second failure/,
    )
    await assert.rejects(reapIdleAcpSessions(Date.now() + 11 * 60_000), /third failure/)
    assert.equal(mutations, 0, 'no automatic checkout change while the writer may be alive')
    assert.equal(log.spawns, 1)
    assert.equal(acpSessionPoolSize(), 1)

    const recovered = await acquireAcpSession({
      threadId: 'stuck-close',
      config: CONFIG,
      createTransport: factory,
    })
    assert.equal(disposals, 4)
    assert.notEqual(recovered.entry, entry)
    assert.equal(recovered.fresh, true)
    assert.equal(log.spawns, 2)
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.deepEqual(await withIdleAcpSession('stuck-close', mutate), {
      status: 'released',
      value: undefined,
    })
    assert.equal(mutations, 1)
  })

  it('discounts only its own idle mutation reservation for canonical liveness', async () => {
    const threadId = 'maintenance-liveness'
    const entered = Promise.withResolvers<undefined>()
    const inspect = Promise.withResolvers<undefined>()
    const mutation = withIdleAcpSession(threadId, async () => {
      entered.resolve(undefined)
      assert.equal(hasActiveAcpTurn(threadId), false, 'its maintenance lock is not an agent turn')
      await inspect.promise
      assert.equal(hasActiveAcpTurn(threadId), true, 'a later queued owner is still busy')
      return 'checked'
    })
    try {
      await entered.promise
      assert.equal(hasActiveAcpTurn(threadId), true, 'external observers still see the reservation')
      const replacement = acquireAcpSession({
        threadId,
        config: CONFIG,
        createTransport: makeTransportFactory({ spawns: 0, promptSessions: [] }),
      })
      inspect.resolve(undefined)
      assert.deepEqual(await mutation, { status: 'released', value: 'checked' })
      await replacement
    } finally {
      inspect.resolve(undefined)
    }
  })

  it('keeps a replacement acquire behind the entire idle checkout mutation', async () => {
    const log = { spawns: 0, promptSessions: [] }
    const createTransport = makeTransportFactory(log)
    const { entry } = await acquireAcpSession({
      threadId: 'handover',
      config: CONFIG,
      createTransport,
    })
    await new Promise<void>((resolve) => setImmediate(resolve))
    const entered = Promise.withResolvers<undefined>()
    const finish = Promise.withResolvers<undefined>()
    const mutation = withIdleAcpSession('handover', async () => {
      assert.equal(entry.open.isClosed(), true)
      entered.resolve(undefined)
      await finish.promise
      return 'checkout moved'
    })
    await entered.promise
    const replacement = acquireAcpSession({ threadId: 'handover', config: CONFIG, createTransport })
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.equal(log.spawns, 1, 'the old root cannot be reopened while it is moving')
    finish.resolve(undefined)
    assert.deepEqual(await mutation, { status: 'released', value: 'checkout moved' })
    assert.notEqual((await replacement).entry, entry)
    assert.equal(log.spawns, 2)
  })

  it('does not wait for an opening session before refusing automatic cleanup', async () => {
    const entered = Promise.withResolvers<undefined>()
    const finish = Promise.withResolvers<undefined>()
    const factory = makeTransportFactory({ spawns: 0, promptSessions: [] })
    const opening = acquireAcpSession({
      threadId: 'opening',
      config: CONFIG,
      createTransport: async () => {
        entered.resolve(undefined)
        await finish.promise
        return factory()
      },
    })
    await entered.promise
    let mutations = 0
    assert.deepEqual(
      await withIdleAcpSession('opening', async () => {
        mutations++
      }),
      { status: 'busy' },
    )
    assert.equal(mutations, 0)
    finish.resolve(undefined)
    const { entry } = await opening
    assert.equal(entry.open.isClosed(), false)
  })

  it('protects the cancellation acknowledgement after a self-started lease ends', async () => {
    const { entry } = await acquireAcpSession({
      threadId: 'cancelling',
      config: CONFIG,
      createTransport: makeTransportFactory({ spawns: 0, promptSessions: [] }),
    })
    await new Promise<void>((resolve) => setImmediate(resolve))
    const lease = createAgentInitiatedTurnLease({
      projectId: 'project',
      threadId: 'cancelling',
      bridge: {
        setExecutionContext: () => {},
        setTurnSignal: () => {},
        setPendingExecutionContext: () => {},
      },
      resolveContext: async () => 'context',
      confirmContinue: async () => false,
      beginWriter: () => (): void => {},
      getAuthority: () => null,
    })
    entry.open.agentInitiated = lease
    lease.begin()
    assert.equal(cancelAgentInitiatedTurn(entry.open, 2000), true)
    assert.equal(lease.isActive(), false)
    assert.deepEqual(await withIdleAcpSession('cancelling', async () => 'unsafe'), {
      status: 'busy',
    })
    assert.equal(entry.open.isClosed(), false)
    entry.open.updates.enqueue({
      sessionUpdate: 'usage_update',
      used: 1,
      size: 2,
      _meta: { '_claude/origin': { kind: 'task-notification' } },
    })
    await entry.open.agentInitiatedCancel?.settled
    assert.deepEqual(await withIdleAcpSession('cancelling', async () => 'safe'), {
      status: 'released',
      value: 'safe',
    })
  })

  it('rechecks a self-started lease that begins after automatic cleanup was requested', async () => {
    const { entry } = await acquireAcpSession({
      threadId: 'late-self-resume',
      config: CONFIG,
      createTransport: makeTransportFactory({ spawns: 0, promptSessions: [] }),
    })
    await new Promise<void>((resolve) => setImmediate(resolve))
    const lease = createAgentInitiatedTurnLease({
      projectId: 'project',
      threadId: 'late-self-resume',
      bridge: {
        setExecutionContext: () => {},
        setTurnSignal: () => {},
        setPendingExecutionContext: () => {},
      },
      resolveContext: async () => 'context',
      confirmContinue: async () => false,
      beginWriter: () => (): void => {},
      getAuthority: () => null,
    })
    entry.open.agentInitiated = lease
    let mutations = 0
    const cleanup = withIdleAcpSession('late-self-resume', async () => {
      mutations++
    })
    // The update pump begins a lease synchronously, before its asynchronous
    // context/budget claim finishes. It must beat a previously requested close.
    lease.begin()
    assert.deepEqual(await cleanup, { status: 'busy' })
    assert.equal(mutations, 0)
    assert.equal(entry.open.isClosed(), false)
    assert.deepEqual(await reapIdleAcpSessions(Date.now() + 11 * 60_000), [])
    lease.end()
    assert.deepEqual(await reapIdleAcpSessions(Date.now() + 11 * 60_000), ['late-self-resume'])
  })

  it('reports a self-started lease and pending tools after the prompt has returned', async () => {
    const { entry } = await acquireAcpSession({
      threadId: 'self-started',
      config: CONFIG,
      createTransport: makeTransportFactory({ spawns: 0, promptSessions: [] }),
    })
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.equal(hasActiveAcpTurn('self-started'), false, 'a warm idle session is not a turn')
    const lease = createAgentInitiatedTurnLease({
      projectId: 'project',
      threadId: 'self-started',
      bridge: {
        setExecutionContext: () => {},
        setTurnSignal: () => {},
        setPendingExecutionContext: () => {},
      },
      resolveContext: async () => 'context',
      confirmContinue: async () => false,
      beginWriter: () => (): void => {},
      getAuthority: () => null,
    })
    entry.open.agentInitiated = lease
    lease.begin()
    assert.equal(entry.open.turnStop, null, 'no Copse prompt owns this turn')
    assert.equal(hasActiveAcpTurn('self-started'), true)
    lease.end()
    assert.equal(hasActiveAcpTurn('self-started'), false)
    delete entry.open.agentInitiated
    entry.open.updates.enqueue({
      sessionUpdate: 'tool_call',
      toolCallId: 'pending-helper',
      title: 'Background helper',
      status: 'in_progress',
    })
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.equal(hasActiveAcpTurn('self-started'), true)
    entry.open.updates.enqueue({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'pending-helper',
      status: 'completed',
    })
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.equal(hasActiveAcpTurn('self-started'), false)
    assert.equal(hasActiveAcpTurn('another-thread'), false)
  })

  it('registers the local agent process with its thread until disposal', async () => {
    const factory = makeTransportFactory({ spawns: 0, promptSessions: [] })
    await acquireAcpSession({
      threadId: 'owned-thread',
      projectId: 'owned-project',
      config: CONFIG,
      createTransport: async () => ({ ...(await factory()), processId: (): number => 12345 }),
    })
    assert.deepEqual(listAcpSessionProcesses(), [
      {
        pid: 12345,
        label: 'unused-in-tests',
        threadId: 'owned-thread',
        projectId: 'owned-project',
      },
    ])
    await disposeAcpSession('owned-thread')
    assert.deepEqual(listAcpSessionProcesses(), [])
  })

  it('reuses one agent process and one session across turns', async () => {
    const log: AgentLog = { spawns: 0, promptSessions: [] }
    const createTransport = makeTransportFactory(log)

    const first = await acquireAcpSession({ threadId: 't1', config: CONFIG, createTransport })
    assert.equal(first.fresh, true)
    const chunks: StreamChunk[] = []
    first.entry.open.handlers.current = sink(chunks)
    const turn1 = await runAcpSessionPrompt(first.entry.open, 'one', undefined)
    assert.equal(turn1.stopReason, 'end_turn')

    const second = await acquireAcpSession({ threadId: 't1', config: CONFIG, createTransport })
    assert.equal(second.fresh, false)
    assert.equal(second.entry, first.entry)
    const turn2 = await runAcpSessionPrompt(second.entry.open, 'two', undefined)
    assert.equal(turn2.stopReason, 'end_turn')

    assert.equal(log.spawns, 1, 'both turns must share one agent process')
    assert.equal(log.promptSessions.length, 2)
    assert.equal(
      log.promptSessions[0],
      log.promptSessions[1],
      'both prompts must land on the same ACP session',
    )
    assert.deepEqual(
      chunks.filter((c) => c.type === 'text'),
      [
        { type: 'text', text: 'echo:one' },
        { type: 'text', text: 'echo:two' },
      ],
    )
  })

  it('keeps bridged tool names out of the ordinary app log', async () => {
    const log: AgentLog = { spawns: 0, promptSessions: [] }
    const registry = new ToolRegistry()
    registry.register({
      name: 'read_file',
      description: 'Read a workspace file',
      parameters: z.object({}),
      execute: () => Promise.resolve('contents'),
    })
    const messages: string[] = []
    const originalInfo = console.info
    console.info = (...args: unknown[]): void => {
      messages.push(args.map(String).join(' '))
    }
    try {
      await acquireAcpSession({
        threadId: 'bridge-log-thread',
        config: CONFIG,
        createTransport: makeTransportFactory(log),
        registry,
      })
    } finally {
      console.info = originalInfo
    }

    const bridgeLog = messages.find((message) => message.startsWith('[acp-bridge] offering'))
    assert.ok(bridgeLog)
    assert.match(bridgeLog, /offering 1 native tool/)
    assert.doesNotMatch(bridgeLog, /read_file/)
  })

  it('threads do not share sessions, and a config change respawns', async () => {
    const log: AgentLog = { spawns: 0, promptSessions: [] }
    const createTransport = makeTransportFactory(log)

    await acquireAcpSession({ threadId: 'a', config: CONFIG, createTransport })
    await acquireAcpSession({ threadId: 'b', config: CONFIG, createTransport })
    assert.equal(log.spawns, 2)
    assert.equal(acpSessionPoolSize(), 2)

    // Same thread, different spawn-relevant config → evict + respawn.
    const changed = await acquireAcpSession({
      threadId: 'a',
      config: { ...CONFIG, args: ['--different'] },
      createTransport,
    })
    assert.equal(changed.fresh, true)
    assert.equal(log.spawns, 3)
    assert.equal(acpSessionPoolSize(), 2)
  })

  it('starts a new agent session when the thread changes execution mode', async () => {
    const log: AgentLog = { spawns: 0, promptSessions: [] }
    const createTransport = makeResumableTransportFactory(log)
    const first = await acquireAcpSession({
      threadId: 'mode-thread',
      config: CONFIG,
      createTransport,
    })
    await runAcpSessionPrompt(first.entry.open, 'managed', undefined)

    const switched = await acquireAcpSession({
      threadId: 'mode-thread',
      config: { ...CONFIG, executionMode: 'agent' },
      createTransport,
    })
    assert.equal(switched.fresh, true)
    assert.equal(switched.handover, null)
    await runAcpSessionPrompt(switched.entry.open, 'native', undefined)
    assert.equal(log.spawns, 2)
    assert.notEqual(log.promptSessions[0], log.promptSessions[1])
  })

  it('waits for the old agent transport to stop before reattaching its session', async () => {
    const log: AgentLog = { spawns: 0, promptSessions: [] }
    const underlying = makeResumableTransportFactory(log)
    let releaseShutdown!: () => void
    const shutdown = new Promise<void>((resolve) => {
      releaseShutdown = resolve
    })
    let markShutdownStarted!: () => void
    const shutdownStarted = new Promise<void>((resolve) => {
      markShutdownStarted = resolve
    })
    const createTransport = async (): Promise<AcpTransport> => {
      const transport = await underlying()
      if (log.spawns !== 1) return transport
      return {
        ...transport,
        dispose: async (): Promise<void> => {
          transport.dispose()
          markShutdownStarted()
          await shutdown
        },
      }
    }

    const first = await acquireAcpSession({
      threadId: 'single-writer',
      config: CONFIG,
      createTransport,
    })
    first.entry.open.handlers.current = sink([])
    await runAcpSessionPrompt(first.entry.open, 'one', undefined)

    const replacement = acquireAcpSession({
      threadId: 'single-writer',
      config: { ...CONFIG, cwd: '/tmp/pool-test-moved' },
      createTransport,
    })
    await shutdownStarted
    await new Promise<void>((resolve) => setImmediate(resolve))
    try {
      assert.equal(log.spawns, 1, 'the replacement must wait until the old writer has stopped')
    } finally {
      releaseShutdown()
      await replacement
    }
    assert.equal(log.spawns, 2)
  })

  it('serializes simultaneous first acquires for one thread', async () => {
    const log: AgentLog = { spawns: 0, promptSessions: [] }
    const createTransport = makeTransportFactory(log)

    const [first, second] = await Promise.all([
      acquireAcpSession({ threadId: 'same-thread', config: CONFIG, createTransport }),
      acquireAcpSession({ threadId: 'same-thread', config: CONFIG, createTransport }),
    ])

    assert.equal(log.spawns, 1)
    assert.equal(first.entry, second.entry)
    assert.equal(acpSessionPoolSize(), 1)
  })

  it('waits for an idle-reaped writer to stop before reattaching its session', async () => {
    const log: AgentLog = { spawns: 0, promptSessions: [] }
    const underlying = makeResumableTransportFactory(log)
    let releaseShutdown!: () => void
    const shutdown = new Promise<void>((resolve) => {
      releaseShutdown = resolve
    })
    let markShutdownStarted!: () => void
    const shutdownStarted = new Promise<void>((resolve) => {
      markShutdownStarted = resolve
    })
    const createTransport = async (): Promise<AcpTransport> => {
      const transport = await underlying()
      if (log.spawns !== 1) return transport
      return {
        ...transport,
        dispose: async (): Promise<void> => {
          transport.dispose()
          markShutdownStarted()
          await shutdown
        },
      }
    }

    const first = await acquireAcpSession({
      threadId: 'reap-single-writer',
      config: CONFIG,
      createTransport,
    })
    first.entry.open.handlers.current = sink([])
    await runAcpSessionPrompt(first.entry.open, 'one', undefined)
    first.entry.lastUsedAt = 0

    const reaping = reapIdleAcpSessions(Date.now() + 1_000, 1)
    await shutdownStarted
    const replacement = acquireAcpSession({
      threadId: 'reap-single-writer',
      config: CONFIG,
      createTransport,
    })
    await new Promise<void>((resolve) => setImmediate(resolve))
    try {
      assert.equal(log.spawns, 1, 'reattach must wait until the reaped writer has stopped')
    } finally {
      releaseShutdown()
    }

    assert.deepEqual(await reaping, ['reap-single-writer'])
    const resumed = await replacement
    assert.equal(log.spawns, 2)
    assert.equal(resumed.fresh, false)
  })

  it('dispose and idle-reap evict; non-resumable agents reacquire fresh', async () => {
    const log: AgentLog = { spawns: 0, promptSessions: [] }
    const createTransport = makeTransportFactory(log)

    await acquireAcpSession({ threadId: 't1', config: CONFIG, createTransport })
    await disposeAcpSession('t1')
    assert.equal(acpSessionPoolSize(), 0)

    const reacquired = await acquireAcpSession({ threadId: 't1', config: CONFIG, createTransport })
    assert.equal(reacquired.fresh, true)

    // Idle reaping: nothing at now, evicted once past the idle window.
    assert.deepEqual(await reapIdleAcpSessions(Date.now(), 60_000), [])
    const reaped = await reapIdleAcpSessions(Date.now() + 61_000, 60_000)
    assert.deepEqual(reaped, ['t1'])
    assert.equal(acpSessionPoolSize(), 0)

    // Agents without session/resume still need a full history replay after reap.
    const afterReap = await acquireAcpSession({ threadId: 't1', config: CONFIG, createTransport })
    assert.equal(afterReap.fresh, true)
    assert.equal(afterReap.entry.open.resumed, false)
  })

  it('does not idle-reap a session with an in-flight turn (blocked on permission)', async () => {
    const log: AgentLog = { spawns: 0, promptSessions: [] }
    const createTransport = makeTransportFactory(log)
    const { entry } = await acquireAcpSession({
      threadId: 't-busy',
      config: CONFIG,
      createTransport,
    })
    // Simulate an open turn the way runAcpSessionPrompt does — turnStop non-null
    // means the session is actively serving a prompt (including one waiting on
    // session/request_permission).
    entry.open.turnStop = {
      resolve: (): void => {},
      reject: (): void => {},
    }
    entry.lastUsedAt = Date.now() - 120_000
    assert.deepEqual(await reapIdleAcpSessions(Date.now(), 60_000), [])
    assert.equal(acpSessionPoolSize(), 1)
    entry.open.turnStop = null
    assert.deepEqual(await reapIdleAcpSessions(Date.now(), 60_000), ['t-busy'])
  })

  it('idle-reaps a resumable session then restores it via session/resume (#830)', async () => {
    const log: AgentLog = { spawns: 0, promptSessions: [] }
    const createTransport = makeResumableTransportFactory(log)
    const first = await acquireAcpSession({ threadId: 't1', config: CONFIG, createTransport })
    first.entry.open.handlers.current = sink([])
    await runAcpSessionPrompt(first.entry.open, 'one', undefined)
    const checkpoint = await checkpointAcpTranscript([], 'one')
    first.entry.transcriptCheckpoint = checkpoint
    const originalSessionId = first.entry.open.session.sessionId

    // Idle reaper tears down the live process but keeps the opaque session ID
    // so the next turn can resume without Copse replaying the transcript.
    assert.deepEqual(await reapIdleAcpSessions(Date.now() + 61_000, 60_000), ['t1'])
    assert.equal(acpSessionPoolSize(), 0)

    const resumed = await acquireAcpSession({ threadId: 't1', config: CONFIG, createTransport })
    assert.equal(resumed.fresh, false)
    assert.equal(resumed.entry.open.resumed, true)
    assert.equal(resumed.entry.open.session.sessionId, originalSessionId)
    assert.deepEqual(resumed.entry.transcriptCheckpoint, checkpoint)
    resumed.entry.open.handlers.current = sink([])
    await runAcpSessionPrompt(resumed.entry.open, 'two', undefined)
    assert.equal(log.spawns, 2)
    assert.deepEqual(log.promptSessions, [originalSessionId, originalSessionId])
  })

  it('bounds the resumable warm cache oldest-first and resumes an evicted session', async () => {
    const log: AgentLog = { spawns: 0, promptSessions: [] }
    const createTransport = makeResumableTransportFactory(log)
    const now = Date.now()
    const original = await acquireAcpSession({
      threadId: 'warm-0',
      config: CONFIG,
      createTransport,
    })
    original.entry.open.handlers.current = sink([])
    await runAcpSessionPrompt(original.entry.open, 'one', undefined)
    for (let i = 1; i < 7; i++) {
      const { entry } = await acquireAcpSession({
        threadId: `warm-${String(i)}`,
        config: CONFIG,
        createTransport,
      })
      entry.lastUsedAt = now + i * 1_000
    }
    assert.deepEqual(
      await reapIdleAcpSessions(now + 30_000),
      [],
      'preserve the startup grace period',
    )
    assert.deepEqual(await reapIdleAcpSessions(now + 90_000), ['warm-0', 'warm-1', 'warm-2'])
    assert.equal(acpSessionPoolSize(), 4)
    const resumed = await acquireAcpSession({ threadId: 'warm-0', config: CONFIG, createTransport })
    assert.equal(resumed.fresh, false)
    assert.equal(resumed.entry.open.session.sessionId, original.entry.open.session.sessionId)
  })

  it('does not evict non-resumable sessions early or count active turns against the warm cache', async () => {
    const log: AgentLog = { spawns: 0, promptSessions: [] }
    const resumable = makeResumableTransportFactory(log)
    const nonResumable = makeTransportFactory(log)
    for (let i = 0; i < 6; i++) {
      const { entry } = await acquireAcpSession({
        threadId: `protected-${String(i)}`,
        config: CONFIG,
        createTransport: resumable,
      })
      if (i < 2) entry.open.turnStop = { resolve: (): void => {}, reject: (): void => {} }
      await acquireAcpSession({
        threadId: `legacy-${String(i)}`,
        config: CONFIG,
        createTransport: nonResumable,
      })
    }
    assert.deepEqual(await reapIdleAcpSessions(Date.now() + 90_000), [])
    assert.equal(acpSessionPoolSize(), 12)
  })

  it('protects background tools between turns and restarts the idle clock on their completion', async () => {
    const log: AgentLog = { spawns: 0, promptSessions: [] }
    const { entry } = await acquireAcpSession({
      threadId: 'background',
      config: CONFIG,
      createTransport: makeResumableTransportFactory(log),
    })
    entry.open.updates.enqueue({
      sessionUpdate: 'tool_call',
      toolCallId: 'helper',
      title: 'Background helper',
      status: 'in_progress',
    })
    await new Promise<void>((resolve) => setImmediate(resolve))
    const now = Date.now()
    assert.deepEqual(await reapIdleAcpSessions(now + 20 * 60_000), [])
    entry.open.updates.enqueue({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'helper',
      status: 'completed',
    })
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.deepEqual(await reapIdleAcpSessions(Date.now()), [])
    assert.deepEqual(await reapIdleAcpSessions(Date.now() + 11 * 60_000), ['background'])
  })

  it('reaps a closed transport despite unfinished tool activity and resumes its session', async () => {
    const log: AgentLog = { spawns: 0, promptSessions: [] }
    const createTransport = makeResumableTransportFactory(log)
    const { entry } = await acquireAcpSession({
      threadId: 'closed-background',
      config: CONFIG,
      createTransport,
    })
    entry.open.handlers.current = sink([])
    await runAcpSessionPrompt(entry.open, 'one', undefined)
    entry.open.updates.enqueue({
      sessionUpdate: 'tool_call',
      toolCallId: 'unfinished',
      title: 'Background tool',
      status: 'in_progress',
    })
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.deepEqual(await reapIdleAcpSessions(), [])
    entry.open.connection.close()
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.equal(entry.open.isClosed(), true)
    assert.deepEqual(await reapIdleAcpSessions(), ['closed-background'])
    assert.equal(acpSessionPoolSize(), 0)
    const resumed = await acquireAcpSession({
      threadId: 'closed-background',
      config: CONFIG,
      createTransport,
    })
    assert.equal(resumed.fresh, false)
    assert.equal(resumed.entry.open.session.sessionId, entry.open.session.sessionId)
  })

  it('resumes a dropped resumable session without replaying history', async () => {
    const log: AgentLog = { spawns: 0, promptSessions: [] }
    const createTransport = makeResumableTransportFactory(log)
    const first = await acquireAcpSession({ threadId: 't1', config: CONFIG, createTransport })
    first.entry.open.handlers.current = sink([])
    await runAcpSessionPrompt(first.entry.open, 'one', undefined)
    const originalSessionId = first.entry.open.session.sessionId

    // This mirrors a connection-closed turn: preserve the agent's opaque
    // session ID while replacing its dead stdio transport.
    await disposeAcpSession('t1', { preserveForResume: true })
    const resumed = await acquireAcpSession({ threadId: 't1', config: CONFIG, createTransport })

    assert.equal(resumed.fresh, false)
    assert.equal(resumed.entry.open.resumed, true)
    assert.equal(resumed.entry.open.session.sessionId, originalSessionId)
    resumed.entry.open.handlers.current = sink([])
    await runAcpSessionPrompt(resumed.entry.open, 'two', undefined)
    assert.equal(log.spawns, 2)
    assert.deepEqual(log.promptSessions, [originalSessionId, originalSessionId])
  })

  it('starts fresh when the old writer cannot be confirmed stopped', async () => {
    const log: AgentLog = { spawns: 0, promptSessions: [] }
    const underlying = makeResumableTransportFactory(log)
    const createTransport = async (): Promise<AcpTransport> => {
      const transport = await underlying()
      if (log.spawns !== 1) return transport
      return {
        ...transport,
        dispose: async (): Promise<void> => {
          transport.dispose()
          throw new Error('remote stop failed')
        },
      }
    }

    const first = await acquireAcpSession({
      threadId: 'failed-stop',
      config: CONFIG,
      createTransport,
    })
    first.entry.open.handlers.current = sink([])
    await runAcpSessionPrompt(first.entry.open, 'one', undefined)
    const originalSessionId = first.entry.open.session.sessionId

    await assert.rejects(
      () => disposeAcpSession('failed-stop', { preserveForResume: true }),
      /remote stop failed/,
    )
    const reacquired = await acquireAcpSession({
      threadId: 'failed-stop',
      config: CONFIG,
      createTransport,
    })

    assert.equal(reacquired.fresh, true)
    assert.equal(reacquired.entry.open.resumed, false)
    assert.notEqual(reacquired.entry.open.session.sessionId, originalSessionId)
  })

  it('replaces an agent process that ran out of file descriptors, resuming its session', async () => {
    const log: AgentLog = { spawns: 0, promptSessions: [] }
    const fault: AcpAgentResourceFault = {
      code: 'EMFILE',
      detail: "EMFILE: too many open files, open '/tmp/pool-test/package.json'",
      limitLabel: 'inherited open-file limit 10240 soft / 10240 hard',
      observedAt: Date.now(),
    }
    // Only the first process is out of descriptors; its replacement is healthy.
    const createTransport = makeResumableTransportFactory(log, (spawn) =>
      spawn === 1 ? fault : null,
    )

    const first = await acquireAcpSession({ threadId: 't1', config: CONFIG, createTransport })
    first.entry.open.handlers.current = sink([])
    await runAcpSessionPrompt(first.entry.open, 'one', undefined)
    const originalSessionId = first.entry.open.session.sessionId
    // The faulted process is still connected and would otherwise be reused —
    // that is the whole failure mode: it answers, it just cannot open anything.
    assert.equal(first.entry.open.isClosed(), false)
    // Long-running, so it plausibly leaked its way to the limit; a replacement
    // starts from an empty descriptor table and is worth spawning.
    first.entry.openedAt = Date.now() - 10 * 60_000

    const replaced = await acquireAcpSession({ threadId: 't1', config: CONFIG, createTransport })
    assert.equal(log.spawns, 2, 'the faulted process must be replaced, not reused')
    assert.notEqual(replaced.entry, first.entry)
    // Resumed, so the user keeps the thread: no transcript replay is asked for.
    assert.equal(replaced.fresh, false)
    assert.equal(replaced.entry.open.resumed, true)
    assert.equal(replaced.entry.open.session.sessionId, originalSessionId)
    assert.equal(replaced.entry.open.resourceFault(), null)

    // A healthy replacement is pooled again like any other session.
    replaced.entry.open.handlers.current = sink([])
    await runAcpSessionPrompt(replaced.entry.open, 'two', undefined)
    const third = await acquireAcpSession({ threadId: 't1', config: CONFIG, createTransport })
    assert.equal(third.entry, replaced.entry)
    assert.equal(log.spawns, 2)
    assert.deepEqual(log.promptSessions, [originalSessionId, originalSessionId])
  })

  it('gives a just-started faulted agent one fresh process, then stops respawning', async () => {
    const log: AgentLog = { spawns: 0, promptSessions: [] }
    // Every process this factory hands out is out of descriptors from the
    // start — the inherited-ceiling case, where no replacement is any better.
    const createTransport = makeResumableTransportFactory(log, () => ({
      code: 'EMFILE',
      detail: 'EMFILE: too many open files, open',
      limitLabel: 'inherited open-file limit 256 soft / 256 hard',
      observedAt: Date.now(),
    }))

    // A known-faulted process is never simply handed the next turn: the first
    // fault always buys a fresh process, even this early in its life.
    const first = await acquireAcpSession({ threadId: 't1', config: CONFIG, createTransport })
    const second = await acquireAcpSession({ threadId: 't1', config: CONFIG, createTransport })
    assert.notEqual(second.entry, first.entry)
    assert.equal(log.spawns, 2)

    // That replacement ran out just as fast, so respawning is established as
    // useless here and the pool stops churning through processes.
    const third = await acquireAcpSession({ threadId: 't1', config: CONFIG, createTransport })
    assert.equal(third.entry, second.entry)
    assert.equal(log.spawns, 2)

    // …until a process reports it only after running long enough that it
    // reads as accumulation again, which a replacement really can clear.
    second.entry.openedAt = Date.now() - 10 * 60_000
    const fourth = await acquireAcpSession({ threadId: 't1', config: CONFIG, createTransport })
    assert.notEqual(fourth.entry, second.entry)
    assert.equal(log.spawns, 3)
  })

  it('records an unrepairable fault for /checkup', async () => {
    clearUnrepairableOpenFileFault()
    const log: AgentLog = { spawns: 0, promptSessions: [] }
    const createTransport = makeResumableTransportFactory(log, () => ({
      code: 'EMFILE',
      detail: 'EMFILE: too many open files, open',
      limitLabel: 'inherited open-file limit 256 soft / 256 hard',
      observedAt: Date.now(),
    }))
    await acquireAcpSession({ threadId: 't1', config: CONFIG, createTransport })
    await acquireAcpSession({ threadId: 't1', config: CONFIG, createTransport })
    // Nothing is recorded while replacing the process is still worth trying.
    assert.equal(unrepairableOpenFileFault(), null)

    await acquireAcpSession({ threadId: 't1', config: CONFIG, createTransport })
    const stuck = unrepairableOpenFileFault()
    assert.ok(stuck)
    assert.equal(stuck.command, CONFIG.command)
    assert.equal(stuck.fault.code, 'EMFILE')
    assert.equal(stuck.fault.limitLabel, 'inherited open-file limit 256 soft / 256 hard')
    clearUnrepairableOpenFileFault()
  })

  it('stops respawning startup faults even when the turns are minutes apart', async () => {
    clearUnrepairableOpenFileFault()
    const log: AgentLog = { spawns: 0, promptSessions: [] }
    const faults: AcpAgentResourceFault[] = []
    // Every process runs out moments after it starts, which a replacement
    // cannot fix. The age that tells this apart from a leak is the process's
    // age at the fault, not at the user's next turn.
    const createTransport = makeResumableTransportFactory(log, () => {
      const fault: AcpAgentResourceFault = {
        code: 'EMFILE',
        detail: 'EMFILE: too many open files, open',
        limitLabel: 'inherited open-file limit 256 soft / 256 hard',
        observedAt: Date.now(),
      }
      faults.push(fault)
      return fault
    })
    const waitTenMinutes = (entry: { openedAt: number }): void => {
      entry.openedAt -= 10 * 60_000
      for (const fault of faults) fault.observedAt -= 10 * 60_000
    }

    const first = await acquireAcpSession({ threadId: 't1', config: CONFIG, createTransport })
    waitTenMinutes(first.entry)
    const second = await acquireAcpSession({ threadId: 't1', config: CONFIG, createTransport })
    assert.notEqual(second.entry, first.entry, 'one fresh process is still worth trying')
    waitTenMinutes(second.entry)
    const third = await acquireAcpSession({ threadId: 't1', config: CONFIG, createTransport })
    assert.equal(third.entry, second.entry, 'the replacement faulted at startup too')
    assert.equal(log.spawns, 2)
    assert.ok(unrepairableOpenFileFault())
    clearUnrepairableOpenFileFault()
  })

  it('does not replace a faulted process under an unfinished background tool', async () => {
    const log: AgentLog = { spawns: 0, promptSessions: [] }
    const fault: AcpAgentResourceFault = {
      code: 'EMFILE',
      detail: 'EMFILE: too many open files, open',
      limitLabel: 'inherited open-file limit 10240 soft / 10240 hard',
      observedAt: Date.now(),
    }
    const createTransport = makeResumableTransportFactory(log, (spawn) =>
      spawn === 1 ? fault : null,
    )
    const first = await acquireAcpSession({ threadId: 't1', config: CONFIG, createTransport })
    // A long-running process that leaked to its limit: worth replacing, but
    // not while the helper it started last turn is still running in it.
    first.entry.openedAt = Date.now() - 10 * 60_000
    first.entry.open.updates.enqueue({
      sessionUpdate: 'tool_call',
      toolCallId: 'helper',
      title: 'Background helper',
      status: 'in_progress',
    })
    await new Promise<void>((resolve) => setImmediate(resolve))

    const during = await acquireAcpSession({ threadId: 't1', config: CONFIG, createTransport })
    assert.equal(during.entry, first.entry, 'replacing it now would kill the helper')
    assert.equal(log.spawns, 1)

    first.entry.open.updates.enqueue({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'helper',
      status: 'completed',
    })
    await new Promise<void>((resolve) => setImmediate(resolve))
    const after = await acquireAcpSession({ threadId: 't1', config: CONFIG, createTransport })
    assert.notEqual(after.entry, first.entry)
    assert.equal(log.spawns, 2)
    assert.equal(after.fresh, false, 'the replacement resumes the same agent session')
  })

  it('a disposed session reports closed so acquire never reuses it', async () => {
    const log: AgentLog = { spawns: 0, promptSessions: [] }
    const createTransport = makeTransportFactory(log)
    const { entry } = await acquireAcpSession({ threadId: 't1', config: CONFIG, createTransport })
    await entry.dispose()
    assert.equal(entry.open.isClosed(), true)
    const next = await acquireAcpSession({ threadId: 't1', config: CONFIG, createTransport })
    assert.equal(next.fresh, true)
    assert.equal(log.spawns, 2)
  })

  it('forwards image content blocks when the agent advertises prompt.image (issue #831)', async () => {
    const received: Array<{ type: string; mimeType?: string; data?: string; text?: string }> = []
    const runner: AcpTurnRunner = async (ctx) => {
      for (const block of ctx.promptBlocks) {
        if (block.type === 'text') received.push({ type: 'text', text: block.text })
        else if (block.type === 'image') {
          received.push({ type: 'image', mimeType: block.mimeType, data: block.data })
        }
      }
      await ctx.emit({ type: 'text', text: 'saw-image' })
      return { stopReason: 'end_turn' }
    }
    const createTransport = (): Promise<{
      stream: ReturnType<typeof ndJsonStream>
      dispose: () => void
    }> => {
      const c2a = new TransformStream<Uint8Array, Uint8Array>()
      const a2c = new TransformStream<Uint8Array, Uint8Array>()
      buildAcpAgentApp(runner, { name: 'image-capable-agent', promptImage: true }).connect(
        ndJsonStream(a2c.writable, c2a.readable),
      )
      return Promise.resolve({
        stream: ndJsonStream(c2a.writable, a2c.readable),
        dispose: () => {},
      })
    }

    const { entry } = await acquireAcpSession({
      threadId: 'img-thread',
      config: CONFIG,
      createTransport,
    })
    assert.equal(entry.open.promptImage, true)
    entry.open.handlers.current = sink([])
    await runAcpSessionPrompt(
      entry.open,
      [
        { type: 'text', text: 'describe' },
        { type: 'image', mimeType: 'image/png', data: 'abc123' },
      ],
      undefined,
    )
    assert.equal(received.length, 2)
    const textBlock = received[0]
    assert.ok(textBlock)
    assert.equal(textBlock.type, 'text')
    assert.match(textBlock.text ?? '', /describe/)
    assert.deepEqual(received[1], { type: 'image', mimeType: 'image/png', data: 'abc123' })
  })

  it('records promptImage=false when the agent omits the capability', async () => {
    const log: AgentLog = { spawns: 0, promptSessions: [] }
    const createTransport = makeTransportFactory(log)
    const { entry } = await acquireAcpSession({
      threadId: 't-no-img',
      config: CONFIG,
      createTransport,
    })
    assert.equal(entry.open.promptImage, false)
  })
})

/**
 * The native-tool bridge listens on this machine's loopback. A remote
 * (ACP-over-SSH) agent resolves that address on its own host, so it must never
 * be handed the bridge's URL or bearer token (docs/plans/acp-over-ssh.md; real
 * remote bridging is #771).
 */
describe('acp-session-pool native bridge on SSH workspaces', () => {
  const REMOTE_ROOT = '/remote/project'

  beforeEach(async () => {
    await setSetting('sshWorkspaceEnabled', true)
    await setSetting('sshWorkspaceHosts', [
      { id: 'dev', label: 'Dev', host: 'dev.example.com', user: 'alice' },
    ])
    await setSetting('acpOverSshEnabled', true)
    storageSet('activeProjectId', 'p1')
    storageSet('projects', [{ id: 'p1', path: REMOTE_ROOT, sshHost: 'dev' }])
    setWorkspaceRootForTest(REMOTE_ROOT)
  })

  afterEach(async () => {
    await disposeAllAcpSessions()
    setWorkspaceRootForTest(null)
    storageSet('activeProjectId', null)
    storageSet('projects', [])
    await setSetting('sshWorkspaceEnabled', false)
    await setSetting('sshWorkspaceHosts', [])
    await setSetting('acpOverSshEnabled', false)
  })

  /** An agent that can mount an http MCP server and records what `session/new` offered it. */
  function httpCapableAgent(offered: NewSessionRequest[]): () => Promise<AcpTransport> {
    const app = agent({ name: 'bridge-capture-agent' })
      .onRequest('initialize', () => ({
        protocolVersion: PROTOCOL_VERSION,
        agentCapabilities: { mcpCapabilities: { http: true } },
      }))
      .onRequest('session/new', (ctx) => {
        offered.push(ctx.params)
        return { sessionId: `s-${String(offered.length)}` }
      })
    return () => {
      const c2a = new TransformStream<Uint8Array, Uint8Array>()
      const a2c = new TransformStream<Uint8Array, Uint8Array>()
      const agentConnection = app.connect(ndJsonStream(a2c.writable, c2a.readable))
      return Promise.resolve({
        stream: ndJsonStream(c2a.writable, a2c.readable),
        dispose: () => {
          agentConnection.close()
        },
      })
    }
  }

  function registryWithOneTool(): ToolRegistry {
    const registry = new ToolRegistry()
    registry.register({
      name: 'read_file',
      description: 'Read a workspace file',
      parameters: z.object({}),
      execute: () => Promise.resolve('contents'),
    })
    return registry
  }

  it('offers a remote agent no bridge and no bearer token', async () => {
    const offered: NewSessionRequest[] = []
    const { entry } = await acquireAcpSession({
      threadId: 'remote-bridge',
      config: { command: 'unused-in-tests', cwd: REMOTE_ROOT },
      createTransport: httpCapableAgent(offered),
      registry: registryWithOneTool(),
    })
    assert.equal(entry.bridge, null, 'no loopback bridge is started for a remote agent')
    assert.equal(offered.length, 1)
    assert.deepEqual(offered[0]?.mcpServers, [])
    assert.doesNotMatch(JSON.stringify(offered[0]), /Bearer|127\.0\.0\.1/)
  })

  it('still offers the bridge to a local agent on the same machine', async () => {
    const offered: NewSessionRequest[] = []
    const { entry } = await acquireAcpSession({
      threadId: 'local-bridge',
      config: CONFIG,
      createTransport: httpCapableAgent(offered),
      registry: registryWithOneTool(),
    })
    assert.ok(entry.bridge, 'a local agent keeps its bridge')
    const servers = offered[0]?.mcpServers ?? []
    assert.equal(servers.length, 1)
    assert.match(JSON.stringify(servers[0]), /Bearer /)
  })

  it("offers an agent in Copse's worker on an SSH host no bridge either", async () => {
    const offered: NewSessionRequest[] = []
    setSshHostWorker('dev box')
    try {
      const { entry } = await acquireAcpSession({
        threadId: 'worker-bridge',
        config: CONFIG,
        createTransport: httpCapableAgent(offered),
        registry: registryWithOneTool(),
      })
      assert.equal(entry.bridge, null)
      assert.deepEqual(offered[0]?.mcpServers, [])
    } finally {
      setSshHostWorker(null)
    }
  })
})
