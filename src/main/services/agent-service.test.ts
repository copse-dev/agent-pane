import { describe, it, mock } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { ndJsonStream } from '@agentclientprotocol/sdk/unstable'
import * as agentService from './agent-service.ts'
import * as providerSelection from './providers/provider-selection.ts'
import { suggestThreadTitle } from './title-generator.ts'
import { getSetting, setSetting, deleteSetting } from './storage/settings.ts'
import type { AgentHost } from '@copse/agent/agent-host.ts'
import type { LLMMessage, LLMProvider, StreamChunk, Message } from '@shared/types'
import { ToolRegistry } from './tool-registry.ts'
import { runWithActiveRunIdentity } from './thread-models.ts'
import { runWithThreadExecutionContext } from './thread-execution-context.ts'
import { PluginRegistry } from '@copse/agent/plugins/plugin-registry.ts'
import { agentsMdPlugin } from '@copse/agent/plugins/agents-md-plugin.ts'
import { definePlugin } from '@copse/agent/plugins/plugin-manifest.ts'
import {
  setDefaultPluginRegistry,
  getDefaultPluginRegistry,
} from '@copse/agent/plugins/default-plugin-registry.ts'
import { createFirstPartyPluginRegistry } from '@copse/agent/plugins/first-party-plugins.ts'
import { setRampartLoaderForTest, type PiiGuard } from './security/pii-redactor.ts'
import {
  setPluginToolRuntimeController,
  type PluginToolRuntimeController,
} from './plugins/plugin-tool-controller.ts'
import { pluginModelValue } from '@shared/plugin-model.ts'
import { defineTool } from '@shared/types'
import { runWithWorkspaceTrust } from './security/workspace-trust.ts'
import {
  buildAcpAgentApp,
  type AcpTurnContext,
  type AcpTurnRunner,
} from './acp/acp-agent-server.ts'
import { acquireAcpSession, disposeAllAcpSessions } from './acp/acp-session-pool.ts'
import { ACP_CANCELLED_TOOL_CALL_RESULT } from './acp/acp-turn-recovery.ts'
import { DEFAULT_CONTINUATION_BUDGET } from '@copse/agent/hooks/continuation-budget.ts'
import {
  createThread,
  getThreadMeta,
  deleteProjectThread,
  saveAgentTurnEpoch,
} from './thread-store.ts'
import { storageDelete, storageGet, storageSet } from './storage/storage.ts'
import { AgentDispatcher } from './agent-dispatcher.ts'
import { setAgentInitiatedTurnAuthority } from './acp/agent-initiated-turn.ts'
import { peerPromptSender } from '../tools/thread-tools.ts'
import { updateTodosTool } from '../tools/todo-tool.ts'
import { AGENT_RUN_HARD_MAX_MS, AGENT_RUN_IDLE_TIMEOUT_MS } from '@copse/agent/agent-loop-limits.ts'
import type { DesktopTransport } from './isolated-desktop/desktop-session.ts'
import {
  admitIsolatedDesktop,
  stopAllIsolatedDesktops,
} from './isolated-desktop/desktop-service.ts'
import { execFileSync } from 'node:child_process'
import { postTurnReviewPlugin } from '@copse/agent/plugins/post-turn-review-plugin.ts'
import { shellReplayLeaseStore } from './security/capability-lease.ts'
import { asTurnTreeId } from '@copse/agent/hooks/turn-tree.ts'
import {
  AbandonedCallAbort,
  ApprovalPendingError,
  discardApprovalsForThread,
  requestApproval,
  setApprovalHandler,
  type ApprovalResponse,
} from './approval.ts'
import { setActiveRunTurnTreeId } from './thread-models.ts'
import { AcpTurnEnded, type AcpTurnEndReason } from './acp/turn-end.ts'
import { safeJsonParse, decodeWithSchema } from '@copse/std/safe-json.ts'
import { runWithDecisionRecorder } from './security/decision-log-store.ts'

it('Stop revokes task retries from earlier turns without affecting another chat', () => {
  const identity = {
    projectId: 'stop-lease-project',
    threadId: 'stop-lease-thread',
    turnTreeId: asTurnTreeId('stop-lease-tree'),
    executionRoot: '/workspace',
    containment: 'project-sandbox' as const,
  }
  const other = { ...identity, threadId: 'other-lease-thread' }
  try {
    shellReplayLeaseStore.issue(identity, 'npm test', {})
    shellReplayLeaseStore.issue({ ...identity, containment: 'external' }, 'node check.mjs', {})
    shellReplayLeaseStore.issue(other, 'npm test', {})
    // Between machine turns there need not be a live AbortController. Stop is
    // still an explicit revocation of the task's previous replay approvals.
    agentService.abortAgent(identity.threadId)
    assert.equal(shellReplayLeaseStore.consume(identity, 'npm test', () => false).matched, false)
    assert.equal(
      shellReplayLeaseStore.consume(
        { ...identity, containment: 'external' },
        'node check.mjs',
        () => false,
      ).matched,
      false,
    )
    assert.equal(shellReplayLeaseStore.consume(other, 'npm test', () => false).matched, true)
  } finally {
    shellReplayLeaseStore.clear()
  }
})

it('send-now preserves task retries while interrupting an admitted turn', async () => {
  const threadId = `send-now-lease-${randomUUID()}`
  const root = process.cwd()
  const identity = {
    projectId: 'send-now-lease-project',
    threadId,
    turnTreeId: asTurnTreeId('send-now-lease-tree'),
    executionRoot: root,
    containment: 'project-sandbox' as const,
  }
  shellReplayLeaseStore.issue(identity, 'npm test', {})
  shellReplayLeaseStore.issue({ ...identity, containment: 'external' }, 'node check.mjs', {})
  const chunks: StreamChunk[] = []
  const pending = runWithThreadExecutionContext(
    {
      projectId: identity.projectId,
      threadId,
      projectRoot: root,
      root,
      checkoutMode: 'shared',
      branch: null,
    },
    () =>
      agentService.runAgent(
        threadId,
        'Continue the same task',
        [],
        { emit: (_id, chunk) => chunks.push(chunk) },
        new ToolRegistry(),
      ),
  )
  try {
    assert.ok(agentService.listRunningThreadIds().includes(threadId))
    // A hook can interrupt a turn with send-now and continue in the same
    // human task. Both the Stop entry point and admission listener see this.
    agentService.abortAgent(threadId, 'send_now')
    await pending
    assert.deepEqual(chunks, [{ type: 'done', stopReason: 'cancelled' }])
    assert.equal(shellReplayLeaseStore.consume(identity, 'npm test', () => false).matched, true)
    assert.equal(
      shellReplayLeaseStore.consume(
        { ...identity, containment: 'external' },
        'node check.mjs',
        () => false,
      ).matched,
      true,
    )
  } finally {
    agentService.abortAgent(threadId)
    await pending
    shellReplayLeaseStore.clear()
  }
})

function acpRunnerTransport(runner: AcpTurnRunner): () => Promise<{
  stream: ReturnType<typeof ndJsonStream>
  dispose: () => void
}> {
  return () => {
    const clientToAgent = new TransformStream<Uint8Array, Uint8Array>()
    const agentToClient = new TransformStream<Uint8Array, Uint8Array>()
    const connection = buildAcpAgentApp(runner, { name: 'send-now-test-agent' }).connect(
      ndJsonStream(agentToClient.writable, clientToAgent.readable),
    )
    return Promise.resolve({
      stream: ndJsonStream(clientToAgent.writable, agentToClient.readable),
      dispose: (): void => {
        connection.close()
      },
    })
  }
}

// Hooks plan decision 4: send-now keeps same-task retry authority; Stop and
// other cancellation, including a run timeout, revoke it.
for (const ending of ['send-now', 'stop', 'run-timeout'] as const) {
  const keeps = ending === 'send-now'
  it(`${ending} ${keeps ? 'keeps' : 'revokes'} saved ACP approval answers and task retries`, async (t) => {
    const previousWorkspace = process.env['COPSE_WORKSPACE_DIR']
    const root = await mkdtemp(join(tmpdir(), 'copse-agent-acp-ending-'))
    process.env['COPSE_WORKSPACE_DIR'] = root
    const suffix = randomUUID()
    const threadId = `thread-acp-ending-${suffix}`
    const agentId = `ending-agent-${suffix}`
    const command = `unused-ending-agent-${suffix}`
    const turnTreeId = `tree-${suffix}`
    const previousAgents = getSetting('registeredAcpAgents', [])
    const context = {
      projectId: `project-acp-ending-${suffix}`,
      threadId,
      projectRoot: root,
      root,
      checkoutMode: 'shared' as const,
      branch: null,
    }
    const lease = {
      projectId: context.projectId,
      threadId,
      turnTreeId: asTurnTreeId(turnTreeId),
      executionRoot: root,
      containment: 'project-sandbox' as const,
    }
    const started = Promise.withResolvers<undefined>()
    const runner: AcpTurnRunner = (ctx) => {
      started.resolve(undefined)
      return new Promise((resolve) => {
        ctx.signal.addEventListener(
          'abort',
          () => {
            resolve({ stopReason: 'cancelled' })
          },
          { once: true },
        )
      })
    }
    let prompts = 0
    let answer: (response: ApprovalResponse) => void = () => {}
    setApprovalHandler(() => {
      prompts++
      // A second prompt means the earlier answer was revoked: decline so the test ends.
      if (prompts > 1) return Promise.resolve({ approved: false, remember: false })
      return new Promise<ApprovalResponse>((resolve) => {
        answer = resolve
      })
    })
    const ask = (signal?: AbortSignal): Promise<ApprovalResponse> =>
      runWithThreadExecutionContext(context, () =>
        runWithActiveRunIdentity(threadId, () => {
          setActiveRunTurnTreeId(asTurnTreeId(turnTreeId))
          return requestApproval(
            { title: 'Run npm test?', body: 'npm test', type: 'shell' },
            signal,
          )
        }),
      )
    // The run deadline is real: only mocked time can reach it in a test.
    if (ending === 'run-timeout')
      t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
    try {
      await setSetting('registeredAcpAgents', [
        { id: agentId, title: 'Turn-ending test agent', command, enabled: true },
      ])
      // A bridgeable tool gives the session a real native-tool bridge to observe.
      const registry = new ToolRegistry()
      registry.register({
        name: 'run_shell',
        description: 'Run a shell command',
        parameters: z.object({ command: z.string() }),
        execute: () => Promise.resolve('not run in this test'),
      })
      const { entry } = await acquireAcpSession({
        threadId,
        config: { command, cwd: root },
        createTransport: acpRunnerTransport(runner),
        registry,
      })
      assert.ok(entry.bridge)
      // Every agent is offered the bridge (over stdio when it lacks http MCP).
      // This one mounts it at once, so the turn does not wait out the mount
      // window, whose timer the run-timeout case has mocked.
      t.mock.method(entry.bridge, 'whenToolsListed', () => Promise.resolve(true))
      const setTurnSignal = t.mock.method(entry.bridge, 'setTurnSignal')
      const pending = runWithThreadExecutionContext(context, () =>
        runWithActiveRunIdentity(threadId, () =>
          agentService.runAgent(
            threadId,
            'Keep going with the task.',
            [],
            { emit: () => {} },
            new ToolRegistry(),
            { model: `acp:${agentId}`, turnTreeId },
          ),
        ),
      )
      await started.promise
      // Close to the idle deadline, so the answer below is still inside its
      // replay window when the run times out.
      if (ending === 'run-timeout') t.mock.timers.tick(AGENT_RUN_IDLE_TIMEOUT_MS - 60_000)

      // Earlier in this task: an exact-command retry grant, and a call abandoned
      // with its prompt open that the user then approved.
      shellReplayLeaseStore.issue(lease, 'npm test', {})
      const call = new AbortController()
      const detached = assert.rejects(ask(call.signal), ApprovalPendingError)
      await Promise.resolve()
      call.abort(new AbandonedCallAbort('client gave up'))
      await detached
      answer({ approved: true, remember: false, resolution: 'user' })
      await Promise.resolve()

      if (ending === 'send-now') agentService.abortAgent(threadId, 'send_now')
      else if (ending === 'stop') agentService.abortAgent(threadId)
      else t.mock.timers.tick(61_000)
      await pending

      // The bridge keeps its parked prompts and saved answers only when it is
      // told the turn ended by send-now (or completed).
      const boundTurns = setTurnSignal.mock.calls.flatMap((call) => call.arguments[0] ?? [])
      assert.equal(boundTurns.length, 1)
      const ended: unknown = boundTurns[0]?.reason
      assert.ok(ended instanceof AcpTurnEnded)
      if (ending === 'send-now') assert.equal(ended.reason, 'send-now')
      else if (ending === 'stop') assert.equal(ended.reason, 'stopped')
      else assert.ok(ended.reason !== 'send-now' && ended.reason !== 'completed', ended.reason)

      assert.equal((await ask()).approved, keeps)
      assert.equal(
        prompts,
        keeps ? 1 : 2,
        'only send-now lets the same-task retry reuse the answer',
      )
      assert.equal(shellReplayLeaseStore.consume(lease, 'npm test', () => false).matched, keeps)
    } finally {
      t.mock.timers.reset()
      setApprovalHandler(null)
      discardApprovalsForThread(threadId, 'stopped')
      shellReplayLeaseStore.clear()
      await disposeAllAcpSessions()
      await setSetting('registeredAcpAgents', previousAgents)
      if (previousWorkspace === undefined) delete process.env['COPSE_WORKSPACE_DIR']
      else process.env['COPSE_WORKSPACE_DIR'] = previousWorkspace
      await rm(root, { recursive: true, force: true })
    }
  })
}

it('tells a self-started ACP turn whether send-now or Stop interrupted it', async (t) => {
  const threadId = `thread-self-started-${randomUUID()}`
  const ends: (AcpTurnEndReason | undefined)[] = []
  try {
    const { entry } = await acquireAcpSession({
      threadId,
      config: { command: 'unused-self-started-agent', cwd: tmpdir() },
      createTransport: acpRunnerTransport(() => Promise.resolve({ stopReason: 'end_turn' })),
    })
    // Only the lease's end reason matters here, not the session/cancel wire message.
    t.mock.method(entry.open.connection.agent, 'notify', () => Promise.resolve())
    let active = false
    entry.open.agentInitiated = {
      begin: (): void => {
        active = true
      },
      touch: (): void => {},
      end: (reason): void => {
        active = false
        ends.push(reason)
      },
      isActive: (): boolean => active,
    }
    for (const reason of ['send_now', undefined] as const) {
      entry.open.agentInitiated.begin()
      agentService.abortAgent(threadId, reason)
      // The agent acknowledges the cancel, so the session is not disposed.
      entry.open.agentInitiatedCancel?.acknowledge()
      await entry.open.agentInitiatedCancel?.settled
    }
    assert.deepEqual(ends, ['send-now', 'stopped'])
  } finally {
    await disposeAllAcpSessions()
  }
})

/** One MCP request to an ACP native-tool bridge, as the agent would send it. */
async function bridgeRequest(
  bridge: { url: string; token: string },
  body: Record<string, unknown>,
): Promise<string> {
  const response = await fetch(bridge.url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${bridge.token}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, ...body }),
  })
  return response.text()
}

// Hooks plan decision 5: the lease the ACP service installs binds the turn tree
// the budget claim names, and a thread without a dispatched epoch gets none.
for (const dispatched of [true, false]) {
  it(
    dispatched
      ? 'binds the dispatched turn tree to a turn the ACP agent starts itself'
      : 'binds no turn tree to a self-started ACP turn in a thread without a dispatched epoch',
    async (t) => {
      const previousWorkspace = process.env['COPSE_WORKSPACE_DIR']
      const root = await mkdtemp(join(tmpdir(), 'copse-agent-self-start-tree-'))
      process.env['COPSE_WORKSPACE_DIR'] = root
      const suffix = randomUUID()
      const projectId = `project-self-start-${suffix}`
      const threadId = `thread-self-start-${suffix}`
      const agentId = `self-start-agent-${suffix}`
      const command = `unused-self-start-agent-${suffix}`
      const turnTreeId = `tree-${suffix}`
      const previousAgents = getSetting('registeredAcpAgents', [])
      const previousProjects = storageGet('projects')
      const context = {
        projectId,
        threadId,
        projectRoot: root,
        root,
        checkoutMode: 'shared' as const,
        branch: null,
      }
      let agent: AcpTurnContext | undefined
      const senders: ReturnType<typeof peerPromptSender>[] = []
      try {
        await setSetting('registeredAcpAgents', [
          { id: agentId, title: 'Self-start test agent', command, enabled: true },
        ])
        storageSet('projects', [{ id: projectId, path: root }])
        await createThread(projectId, {
          id: threadId,
          title: 'Self-start',
          status: 'idle',
          messages: [],
          usage: { inputTokens: 0, outputTokens: 0 },
          createdAt: 1,
          updatedAt: 1,
        })
        // A human turn's dispatch persists its epoch; a headless automation run's does not.
        if (dispatched)
          await saveAgentTurnEpoch(projectId, threadId, { turnTreeId, continuationUsed: 0 })
        setAgentInitiatedTurnAuthority(
          new AgentDispatcher({ emit: (): void => {} }, new ToolRegistry()),
        )
        // Records which allowance and wake authority a bridged call would have.
        const registry = new ToolRegistry()
        registry.register({
          name: 'staged_diffs',
          description: 'List pending proposed file edits',
          parameters: z.object({}),
          execute: () => {
            senders.push(peerPromptSender())
            return Promise.resolve('no pending diffs')
          },
        })
        const { entry } = await acquireAcpSession({
          threadId,
          projectId,
          config: { command, cwd: root },
          createTransport: acpRunnerTransport((ctx) => {
            agent = ctx
            return Promise.resolve({ stopReason: 'end_turn' })
          }),
          registry,
        })
        const bridge = entry.bridge
        assert.ok(bridge)
        // This in-process agent mounts nothing; say it listed the tools so the
        // turn does not wait out the 5 s mount window.
        t.mock.method(bridge, 'whenToolsListed', () => Promise.resolve(true))
        // The Copse turn after which the ACP service installs its self-start lease.
        await runWithThreadExecutionContext(context, () =>
          runWithActiveRunIdentity(threadId, () =>
            agentService.runAgent(
              threadId,
              'Start the background build.',
              [],
              { emit: () => {} },
              new ToolRegistry(),
              { model: `acp:${agentId}`, ...(dispatched ? { turnTreeId } : {}) },
            ),
          ),
        )
        assert.ok(agent)
        // Only the binding matters here. Left attached, the finished run's sink
        // would re-arm that run's 15-minute deadline timer for the output below.
        entry.open.handlers.current = null
        // A background task re-enters the model with no Copse prompt outstanding.
        await agent.emit({ type: 'text', text: 'The background build finished.' })
        for (let i = 0; i < 200 && entry.open.agentInitiated?.isActive() !== true; i++) {
          await new Promise<void>((resolve) => setImmediate(resolve))
        }
        assert.equal(entry.open.agentInitiated?.isActive(), true)
        await bridgeRequest(bridge, {
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'test', version: '0' },
          },
        })
        // The bridge holds the call until the budget claim binds the thread.
        assert.match(
          await bridgeRequest(bridge, {
            method: 'tools/call',
            params: { name: 'staged_diffs', arguments: {} },
          }),
          /no pending diffs/,
        )
        assert.deepEqual(senders, [
          dispatched
            ? {
                sourceThreadId: threadId,
                sourceTurnTreeId: turnTreeId,
                crossThreadScope: JSON.stringify([threadId, turnTreeId]),
              }
            : // The headless fallback: no turn tree, so no wake and no destination epoch.
              { sourceThreadId: threadId, crossThreadScope: JSON.stringify([threadId, null]) },
        ])
      } finally {
        setAgentInitiatedTurnAuthority(null)
        await disposeAllAcpSessions()
        await deleteProjectThread(projectId, threadId)
        if (previousProjects === undefined) storageDelete('projects')
        else storageSet('projects', previousProjects)
        await setSetting('registeredAcpAgents', previousAgents)
        if (previousWorkspace === undefined) delete process.env['COPSE_WORKSPACE_DIR']
        else process.env['COPSE_WORKSPACE_DIR'] = previousWorkspace
        await rm(root, { recursive: true, force: true })
      }
    },
  )
}

it('Stop records an idle thread’s pending approval as stopped rather than deleted', async () => {
  const threadId = `stop-audit-${randomUUID()}`
  const context = {
    projectId: `stop-audit-project-${randomUUID()}`,
    threadId,
    projectRoot: tmpdir(),
    root: tmpdir(),
    checkoutMode: 'shared' as const,
    branch: null,
  }
  const started = Promise.withResolvers<undefined>()
  const cancellationSources: (string | undefined)[] = []
  let handlerSignal: AbortSignal | undefined
  setApprovalHandler((_request, signal) => {
    assert.ok(signal)
    handlerSignal = signal
    started.resolve(undefined)
    return new Promise<ApprovalResponse>((resolve) => {
      signal.addEventListener(
        'abort',
        () => {
          resolve({ approved: false, remember: false })
        },
        { once: true },
      )
    })
  })
  try {
    await runWithDecisionRecorder(
      (decision) => {
        if (decision.threadId === threadId && decision.line.verdict === 'cancelled')
          cancellationSources.push(decision.line.source)
      },
      () =>
        runWithThreadExecutionContext(context, () =>
          runWithActiveRunIdentity(threadId, async () => {
            const pending = requestApproval({
              title: 'Run local verification?',
              body: 'pnpm test',
              type: 'shell',
            })
            await started.promise
            agentService.abortAgent(threadId)
            assert.equal((await pending).approved, false)
            assert.equal(handlerSignal?.aborted, true)
          }),
        ),
    )
    assert.deepEqual(cancellationSources, ['stopped'])
  } finally {
    setApprovalHandler(null)
  }
})

it(
  'Stop deletes the thread’s isolated desktop, which send-now and other threads keep',
  { timeout: 5000 },
  async () => {
    // The desktop outlives the turn that started it, so the user's Stop must
    // reach it even when no run is active.
    let removed = 0
    let markRemoved: () => void = () => {}
    const deleted = new Promise<void>((resolve) => {
      markRemoved = resolve
    })
    let emit: (line: string) => void = () => {}
    const transport: DesktopTransport = {
      start(onLine) {
        emit = onLine
        queueMicrotask(() => {
          emit(JSON.stringify({ event: 'ready', title: 'Copse', width: 1280, height: 800 }))
        })
        return Promise.resolve()
      },
      send: () => Promise.resolve(),
      remove() {
        removed++
        markRemoved()
        return Promise.resolve()
      },
      revoke() {},
    }
    const threadId = 'thread-' + randomUUID()
    await admitIsolatedDesktop(
      { projectId: 'project', threadId },
      transport,
      new AbortController().signal,
    )
    try {
      agentService.abortAgent(threadId, 'send_now')
      agentService.abortAgent('thread-' + randomUUID())
      // Stop revokes synchronously and starts deletion at once; one turn is enough to see it.
      await new Promise((resolve) => setImmediate(resolve))
      assert.equal(removed, 0)
      agentService.abortAgent(threadId)
      await deleted
      assert.equal(removed, 1)
    } finally {
      await stopAllIsolatedDesktops()
    }
  },
)

async function runSilentAcpToolTurn(continuationBudgetUsed: number): Promise<{
  chunks: StreamChunk[]
  invocationCount: number
  result: agentService.RunAgentResult
}> {
  const root = await mkdtemp(join(tmpdir(), 'copse-agent-acp-recovery-budget-'))
  const suffix = randomUUID()
  const threadId = `thread-acp-recovery-${suffix}`
  const projectId = `project-acp-recovery-${suffix}`
  const agentId = `silent-tool-agent-${suffix}`
  const command = `unused-silent-tool-agent-${suffix}`
  const previousAgents = getSetting('registeredAcpAgents', [])
  const chunks: StreamChunk[] = []
  const registry = new ToolRegistry()
  let invocationCount = 0
  const runner: AcpTurnRunner = async (ctx) => {
    invocationCount++
    const toolCallId = `search-${String(invocationCount)}`
    await ctx.emit({
      type: 'tool_call',
      toolCall: { id: toolCallId, name: 'web_search', args: { query: 'latest PRs' } },
    })
    await ctx.emit({
      type: 'tool_result',
      toolCallId,
      result: 'Five matching pull requests',
      isError: false,
    })
    return { stopReason: 'end_turn' }
  }
  const createTransport = (): Promise<{
    stream: ReturnType<typeof ndJsonStream>
    dispose: () => void
  }> => {
    const clientToAgent = new TransformStream<Uint8Array, Uint8Array>()
    const agentToClient = new TransformStream<Uint8Array, Uint8Array>()
    const connection = buildAcpAgentApp(runner, { name: 'silent-tool-test-agent' }).connect(
      ndJsonStream(agentToClient.writable, clientToAgent.readable),
    )
    return Promise.resolve({
      stream: ndJsonStream(clientToAgent.writable, agentToClient.readable),
      dispose: (): void => {
        connection.close()
      },
    })
  }

  try {
    await setSetting('registeredAcpAgents', [
      { id: agentId, title: 'Silent tool test agent', command, enabled: true },
    ])
    await acquireAcpSession({
      threadId,
      config: { command, cwd: root },
      createTransport,
    })
    const host: AgentHost<StreamChunk> = {
      emit: (_threadId, chunk) => chunks.push(chunk),
    }
    const result = await runWithThreadExecutionContext(
      {
        projectId,
        threadId,
        projectRoot: root,
        root,
        checkoutMode: 'shared',
        branch: null,
      },
      () =>
        runWithActiveRunIdentity(threadId, () =>
          agentService.runAgent(
            threadId,
            'Summarize the matching pull requests.',
            [],
            host,
            registry,
            {
              model: `acp:${agentId}`,
              turnTreeId: `tree-${suffix}`,
              continuationBudgetUsed,
            },
          ),
        ),
    )
    return { chunks, invocationCount, result }
  } finally {
    await disposeAllAcpSessions()
    await setSetting('registeredAcpAgents', previousAgents)
    await rm(root, { recursive: true, force: true })
  }
}

// agent-service is now an orchestrator that re-exports the public surface from the
// focused modules it composes. These tests pin that public surface so IPC callers
// keep importing the same names regardless of where the implementation lives.
describe('agent-service public surface', () => {
  it('exposes the run/abort orchestration entry points', () => {
    assert.equal(typeof agentService.runAgent, 'function')
    assert.equal(typeof agentService.abortAgent, 'function')
  })

  it('re-exports provider-selection helpers from the same module', () => {
    assert.equal(agentService.isLocalChatModel, providerSelection.isLocalChatModel)
    assert.equal(agentService.buildSubagentRoute, providerSelection.buildSubagentRoute)
    assert.equal(agentService.listLmStudioModels, providerSelection.listLmStudioModels)
    assert.equal(
      agentService.invalidateLmStudioModelsCache,
      providerSelection.invalidateLmStudioModelsCache,
    )
    assert.equal(agentService.testLmStudio, providerSelection.testLmStudio)
  })

  it('re-exports the thread title generator', () => {
    assert.equal(agentService.suggestThreadTitle, suggestThreadTitle)
  })
})

// Phase 1 of ACP support decouples the agent core from Electron: runAgent streams
// its output through an injected AgentHost<StreamChunk> rather than a BrowserWindow. This proves
// a full turn can be driven with a mock host and no Electron present.
describe('runAgent AgentHost decoupling', () => {
  it('routes the first ask and pins the selected primary model', async () => {
    const previousRoot = process.env['COPSE_WORKSPACE_DIR']
    const root = await mkdtemp(join(tmpdir(), 'copse-first-ask-'))
    process.env['COPSE_WORKSPACE_DIR'] = root
    const previousMock = process.env['COPSE_PANEL_MOCK_LLM']
    process.env['COPSE_PANEL_MOCK_LLM'] = '1'
    const chunks: StreamChunk[] = []
    try {
      await createThread('project-routing', {
        id: 'thread-routing',
        title: 'Routing',
        status: 'idle',
        messages: [],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: 1,
        updatedAt: 1,
        model: 'auto:match-prompt',
      })
      await runWithThreadExecutionContext(
        {
          projectId: 'project-routing',
          threadId: 'thread-routing',
          projectRoot: '/workspace',
          root: '/workspace',
          checkoutMode: 'shared',
          branch: null,
        },
        () =>
          runWithActiveRunIdentity('thread-routing', () =>
            agentService.runAgent(
              'thread-routing',
              'Hello',
              [],
              { emit: (_id, chunk) => chunks.push(chunk) },
              new ToolRegistry(),
              { model: 'auto:match-prompt', maxLlmCalls: 1 },
            ),
          ),
      )
      assert.equal(
        chunks.some(
          (chunk) =>
            chunk.type === 'text' &&
            /Auto — match prompt:|Prompt assessment|using best value/.test(chunk.text),
        ),
        false,
        'routing must not add an assistant message',
      )
      const parameters = chunks.find((chunk) => chunk.type === 'turn_parameters')
      assert.ok(parameters?.type === 'turn_parameters')
      assert.equal(parameters.requestedModel, 'auto:match-prompt')
      assert.ok(!parameters.model.startsWith('auto:'))
      assert.equal(
        (await getThreadMeta('project-routing', 'thread-routing'))?.model,
        parameters.model,
      )
      assert.ok(chunks.some((chunk) => chunk.type === 'done'))
    } finally {
      await deleteProjectThread('project-routing', 'thread-routing')
      if (previousRoot === undefined) delete process.env['COPSE_WORKSPACE_DIR']
      else process.env['COPSE_WORKSPACE_DIR'] = previousRoot
      await rm(root, { recursive: true, force: true })
      if (previousMock === undefined) delete process.env['COPSE_PANEL_MOCK_LLM']
      else process.env['COPSE_PANEL_MOCK_LLM'] = previousMock
    }
  })
  it('reuses the persisted model on a later ask without another assessment', async () => {
    const previousRoot = process.env['COPSE_WORKSPACE_DIR']
    const root = await mkdtemp(join(tmpdir(), 'copse-later-ask-'))
    process.env['COPSE_WORKSPACE_DIR'] = root
    const previousMock = process.env['COPSE_PANEL_MOCK_LLM']
    process.env['COPSE_PANEL_MOCK_LLM'] = '1'
    const chunks: StreamChunk[] = []
    try {
      await createThread('project-routing', {
        id: 'thread-routing-followup',
        title: 'Routing',
        status: 'idle',
        messages: [],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: 1,
        updatedAt: 1,
        model: 'claude-sonnet-4-6',
        resolvedModel: 'claude-sonnet-4-6',
      })
      await runWithThreadExecutionContext(
        {
          projectId: 'project-routing',
          threadId: 'thread-routing-followup',
          projectRoot: '/workspace',
          root: '/workspace',
          checkoutMode: 'shared',
          branch: null,
        },
        () =>
          runWithActiveRunIdentity('thread-routing-followup', () =>
            agentService.runAgent(
              'thread-routing-followup',
              'Now redesign the whole architecture',
              [
                { role: 'user', content: 'Fix a typo' },
                { role: 'assistant', content: 'Done' },
              ],
              { emit: (_id, chunk) => chunks.push(chunk) },
              new ToolRegistry(),
              { model: 'auto:match-prompt', maxLlmCalls: 1 },
            ),
          ),
      )
      const parameters = chunks.find((chunk) => chunk.type === 'turn_parameters')
      assert.ok(parameters?.type === 'turn_parameters')
      assert.equal(parameters.model, 'claude-sonnet-4-6')
      assert.equal(
        chunks.some(
          (chunk) => chunk.type === 'text' && chunk.text.includes('Auto — match prompt:'),
        ),
        false,
      )
    } finally {
      await deleteProjectThread('project-routing', 'thread-routing-followup')
      if (previousRoot === undefined) delete process.env['COPSE_WORKSPACE_DIR']
      else process.env['COPSE_WORKSPACE_DIR'] = previousRoot
      await rm(root, { recursive: true, force: true })
      if (previousMock === undefined) delete process.env['COPSE_PANEL_MOCK_LLM']
      else process.env['COPSE_PANEL_MOCK_LLM'] = previousMock
    }
  })
  it('settles an ACP tool call left open when a successful turn ends', async () => {
    const root = await mkdtemp(join(tmpdir(), 'copse-agent-acp-open-tool-'))
    const threadId = 'thread-acp-open-tool'
    const projectId = 'project-acp-open-tool'
    const agentId = 'open-tool-agent'
    const command = 'unused-open-tool-agent'
    const previousAgents = getSetting('registeredAcpAgents', [])
    const received: StreamChunk[] = []
    const registry = new ToolRegistry()
    const runner: AcpTurnRunner = async (ctx) => {
      await ctx.emit({
        type: 'tool_call',
        toolCall: { id: 'orphaned-search', name: 'web_search', args: { query: 'latest PRs' } },
      })
      await ctx.emit({ type: 'text', text: 'Five pull requests landed this week.' })
      return { stopReason: 'end_turn' }
    }
    const createTransport = (): Promise<{
      stream: ReturnType<typeof ndJsonStream>
      dispose: () => void
    }> => {
      const clientToAgent = new TransformStream<Uint8Array, Uint8Array>()
      const agentToClient = new TransformStream<Uint8Array, Uint8Array>()
      const connection = buildAcpAgentApp(runner, { name: 'open-tool-test-agent' }).connect(
        ndJsonStream(agentToClient.writable, clientToAgent.readable),
      )
      return Promise.resolve({
        stream: ndJsonStream(clientToAgent.writable, agentToClient.readable),
        dispose: (): void => {
          connection.close()
        },
      })
    }

    try {
      await setSetting('registeredAcpAgents', [
        { id: agentId, title: 'Open tool test agent', command, enabled: true },
      ])
      await acquireAcpSession({
        threadId,
        config: { command, cwd: root },
        createTransport,
      })

      const host: AgentHost<StreamChunk> = {
        emit: (_threadId, chunk) => received.push(chunk),
      }
      await runWithThreadExecutionContext(
        {
          projectId,
          threadId,
          projectRoot: root,
          root,
          checkoutMode: 'shared',
          branch: null,
        },
        () =>
          runWithActiveRunIdentity(threadId, () =>
            agentService.runAgent(threadId, 'What landed this week?', [], host, registry, {
              model: `acp:${agentId}`,
            }),
          ),
      )

      const openedAt = received.findIndex(
        (chunk) => chunk.type === 'tool_call' && chunk.toolCall.id === 'orphaned-search',
      )
      const settledAt = received.findIndex(
        (chunk) =>
          chunk.type === 'tool_call_update' &&
          chunk.toolCallId === 'orphaned-search' &&
          chunk.status === 'error',
      )
      const doneAt = received.findIndex((chunk) => chunk.type === 'done')
      assert.ok(openedAt >= 0, 'the ACP tool call should reach the host')
      assert.ok(settledAt > openedAt, 'the open call should settle after it starts')
      assert.ok(doneAt > settledAt, 'the interrupted verdict should arrive before done')
      const settled = received[settledAt]
      assert.ok(settled?.type === 'tool_call_update')
      assert.equal(settled.result, ACP_CANCELLED_TOOL_CALL_RESULT)
      assert.ok(
        received.some(
          (chunk) => chunk.type === 'text' && chunk.text === 'Five pull requests landed this week.',
        ),
        'the final answer should remain intact',
      )
    } finally {
      await disposeAllAcpSessions()
      await setSetting('registeredAcpAgents', previousAgents)
      await rm(root, { recursive: true, force: true })
    }
  })

  it('names the continuation limit when the real recovery grant is denied', async () => {
    const { chunks, invocationCount, result } = await runSilentAcpToolTurn(
      DEFAULT_CONTINUATION_BUDGET,
    )

    assert.equal(invocationCount, 1, 'a denied grant must not start a recovery turn')
    assert.ok(
      chunks.some(
        (chunk) =>
          chunk.type === 'text' &&
          chunk.text.includes(
            'Copse could not request a final response automatically because this turn reached its continuation limit.',
          ),
      ),
    )
    assert.equal(result.turnOutcome?.recovery?.attempted, false)
    assert.equal(result.turnOutcome.recovery.recovered, false)
  })

  it('keeps failed recovery distinct from a denied recovery grant', async () => {
    const { chunks, invocationCount, result } = await runSilentAcpToolTurn(0)

    assert.equal(invocationCount, 2, 'an available grant should run one recovery turn')
    assert.ok(
      chunks.some(
        (chunk) =>
          chunk.type === 'text' &&
          chunk.text.includes(
            'The external agent stopped after using its tools without providing a final result.',
          ),
      ),
    )
    assert.equal(result.turnOutcome?.recovery?.attempted, true)
    assert.equal(result.turnOutcome.recovery.recovered, false)
  })

  it('streams a fallback notice when a remote agent is selected without a valid key', async () => {
    const priorCursorKey = process.env['CURSOR_API_KEY']
    const priorLmStudioUrl = process.env['COPSE_EVAL_LM_STUDIO_URL']
    delete process.env['CURSOR_API_KEY']
    // The fallback route probes the configured local model. Keep a developer's
    // running LM Studio server out of this unit test: it may accept the request
    // and leave the test waiting on a real generation instead of exercising the
    // unavailable-provider fallback deterministically.
    process.env['COPSE_EVAL_LM_STUDIO_URL'] = 'http://127.0.0.1:1/v1'
    await setSetting('model', 'remote-agent:cursor')

    const received: Array<{ threadId: string; chunk: StreamChunk }> = []
    const host: AgentHost<StreamChunk> = {
      emit: (threadId, chunk) => received.push({ threadId, chunk }),
    }
    const registry = new ToolRegistry()

    try {
      await runWithThreadExecutionContext(
        {
          projectId: 'project-1',
          threadId: 'thread-1',
          projectRoot: '/workspace',
          root: '/workspace',
          checkoutMode: 'shared',
          branch: null,
        },
        () =>
          runWithActiveRunIdentity('thread-1', () =>
            agentService.runAgent('thread-1', 'hello', [], host, registry),
          ),
      )

      assert.ok(received.length >= 1, 'expected the agent run to emit at least one chunk')
      assert.ok(
        received.some(
          (entry) =>
            entry.chunk.type === 'text' &&
            typeof entry.chunk.text === 'string' &&
            entry.chunk.text.includes('Could not run on **Cursor Cloud Agent**'),
        ),
        'expected a fallback notice when the Cursor key is missing',
      )
      assert.ok(
        received.some((entry) => entry.chunk.type === 'done'),
        'the turn should terminate with a done chunk',
      )
    } finally {
      if (priorCursorKey !== undefined) process.env['CURSOR_API_KEY'] = priorCursorKey
      if (priorLmStudioUrl === undefined) delete process.env['COPSE_EVAL_LM_STUDIO_URL']
      else process.env['COPSE_EVAL_LM_STUDIO_URL'] = priorLmStudioUrl
    }
  })

  it('runs a selected-plugin model with bounded history, current images, and usage', async () => {
    const received: StreamChunk[] = []
    const host: AgentHost<StreamChunk> = {
      emit: (_threadId, chunk) => received.push(chunk),
    }
    let invocation: unknown = null
    const runtime: PluginToolRuntimeController = {
      enable: () => Promise.resolve(),
      disable: () => Promise.resolve(),
      isRunning: (pluginId) => pluginId === 'personal.reference-model',
      registrations: () => ({ tools: [], models: [{ id: 'judge:default' }] }),
      invokeTool: () => Promise.reject(new Error('not a tool turn')),
      invokeHook: () => Promise.reject(new Error('not a hook dispatch')),
      invokeModel: (_pluginId, _routeId, input) => {
        invocation = input
        return Promise.resolve({ text: 'Personal judge answer', inputTokens: 12, outputTokens: 4 })
      },
    }
    const route = {
      id: 'judge:default',
      label: 'Reference judge',
      group: 'Personal models',
      supportsImages: true,
    }
    const plugins = new PluginRegistry()
    plugins.register(
      definePlugin(
        {
          name: 'personal.reference-model',
          trust: 'user',
          models: { provides: [route] },
        },
        { modelRoutes: [route] },
      ),
    )
    setDefaultPluginRegistry(plugins)
    setPluginToolRuntimeController(runtime)

    try {
      const result = await runWithThreadExecutionContext(
        {
          projectId: 'project-1',
          threadId: 'thread-personal',
          projectRoot: '/workspace',
          root: '/workspace',
          checkoutMode: 'shared',
          branch: null,
        },
        () =>
          runWithActiveRunIdentity('thread-personal', () =>
            agentService.runAgent(
              'thread-personal',
              [
                { type: 'image', dataUrl: 'data:image/png;base64,QUJD' },
                { type: 'text', text: 'judge this' },
              ],
              [
                { role: 'user', content: 'Long local-model discussion' },
                { role: 'assistant', content: 'Local conclusion to judge' },
              ],
              host,
              new ToolRegistry(),
              { model: pluginModelValue('personal.reference-model', 'judge:default') },
            ),
          ),
      )

      assert.deepEqual(invocation, {
        threadId: 'thread-personal',
        prompt: 'judge this',
        attachments: [{ mimeType: 'image/png', dataBase64: 'QUJD' }],
        history: [
          { role: 'user', text: 'Long local-model discussion' },
          { role: 'assistant', text: 'Local conclusion to judge' },
        ],
      })
      assert.deepEqual(result.usage, { inputTokens: 12, outputTokens: 4 })
      assert.ok(
        received.some((chunk) => chunk.type === 'text' && chunk.text === 'Personal judge answer'),
      )
      assert.ok(received.some((chunk) => chunk.type === 'done'))
    } finally {
      setPluginToolRuntimeController(null)
      setDefaultPluginRegistry(null)
    }
  })

  // The host commits history when the run returns, so a turn that never returns
  // takes the user's prompt with it. Checkpoints are what survive that.
  it('checkpoints the prompt before the provider answers, and again as the turn grows', async () => {
    const host: AgentHost<StreamChunk> = { emit: () => undefined }
    const provider: LLMProvider = {
      stream: async function* () {
        yield { type: 'text' as const, text: 'An answer.' }
      },
    }
    const checkpoints: LLMMessage[][] = []

    const result = await runWithThreadExecutionContext(
      {
        projectId: 'project-1',
        threadId: 'thread-checkpoint',
        projectRoot: '/workspace',
        root: '/workspace',
        checkoutMode: 'shared',
        branch: null,
      },
      () =>
        runWithActiveRunIdentity('thread-checkpoint', () =>
          agentService.runAgent(
            'thread-checkpoint',
            'why does this thread forget?',
            [{ role: 'user', content: 'earlier' }],
            host,
            new ToolRegistry(),
            {
              provider,
              contextWindow: 100_000,
              onHistoryCheckpoint: (messages) => checkpoints.push(messages),
            },
          ),
        ),
    )

    assert.ok(checkpoints.length >= 1, 'expected at least one checkpoint')
    // The first one lands before any provider call, and already carries the
    // prompt the old commit-at-the-end behaviour would have lost.
    assert.deepEqual(checkpoints[0], [
      { role: 'user', content: 'earlier' },
      { role: 'user', content: 'why does this thread forget?' },
    ])
    // System messages are stripped from every checkpoint, exactly as they are
    // from the committed history (developer steering is kept; decision 22).
    for (const snapshot of checkpoints) {
      assert.ok(!snapshot.some((message) => message.role === 'system'))
    }
    assert.deepEqual(checkpoints.at(-1), result.messages.slice(0, checkpoints.at(-1)?.length))
  })

  // #2519: a review the user ran reaches the model with the next prompt, and
  // stays in history with it — while hooks still see only what the user typed.
  it('leads the prompt with the review summary it carries and keeps it in history', async () => {
    const host: AgentHost<StreamChunk> = { emit: () => undefined }
    const sent: LLMMessage[][] = []
    const provider: LLMProvider = {
      stream: async function* (messages) {
        sent.push(messages)
        yield { type: 'text' as const, text: 'Fixing the high-severity finding.' }
      },
    }
    const reviewContext = '<copse_review_report>\n1 finding(s):\n…\n</copse_review_report>'

    const result = await runWithThreadExecutionContext(
      {
        projectId: 'project-1',
        threadId: 'thread-review-context',
        projectRoot: '/workspace',
        root: '/workspace',
        checkoutMode: 'shared',
        branch: null,
      },
      () =>
        runWithActiveRunIdentity('thread-review-context', () =>
          agentService.runAgent(
            'thread-review-context',
            'Fix what the review found.',
            [{ role: 'assistant', content: 'Done with the change.' }],
            host,
            new ToolRegistry(),
            { provider, contextWindow: 100_000, reviewContext },
          ),
        ),
    )

    const expected = `${reviewContext}\n\nFix what the review found.`
    const firstCall = sent[0] ?? []
    assert.deepEqual(
      firstCall.filter((message) => message.role === 'user').map((message) => message.content),
      [expected],
    )
    assert.deepEqual(result.messages.slice(0, 2), [
      { role: 'assistant', content: 'Done with the change.' },
      { role: 'user', content: expected },
    ])
  })

  it('defers every edit from one parent response until scoped instructions reach the next request', async () => {
    const root = await mkdtemp(join(tmpdir(), 'copse-agent-nested-instructions-'))
    await mkdir(join(root, 'packages', 'api'), { recursive: true })
    await writeFile(join(root, 'packages', 'api', 'AGENTS.md'), 'Never edit before reading this.')
    const writes: string[] = []
    const chunks: StreamChunk[] = []
    const registry = new ToolRegistry()
    registry.register(
      defineTool({
        name: 'write_file',
        description: 'Test edit tool',
        parameters: z.object({ path: z.string() }),
        execute: ({ path }) => {
          writes.push(path)
          return Promise.resolve('File written.')
        },
      }),
    )

    let calls = 0
    let writesBeforeDelivery: string[] = []
    const provider: LLMProvider = {
      stream: async function* (messages) {
        calls += 1
        const system = messages.find((message) => message.role === 'system')
        assert.ok(system?.role === 'system')
        if (calls === 1) {
          assert.doesNotMatch(system.content, /Never edit before reading this/)
          yield {
            type: 'tool_call' as const,
            toolCall: {
              id: 'first-edit',
              name: 'write_file',
              args: { path: 'packages/api/router.ts' },
            },
          }
          yield {
            type: 'tool_call' as const,
            toolCall: {
              id: 'second-edit-before-instructions',
              name: 'write_file',
              args: { path: 'packages/api/handler.ts' },
            },
          }
          return
        }
        assert.match(system.content, /Never edit before reading this/)
        if (calls === 2) {
          writesBeforeDelivery = [...writes]
          const deferred = messages.find(
            (message) =>
              message.role === 'tool' &&
              message.toolResults.some((result) => result.toolCallId === 'first-edit'),
          )
          assert.ok(deferred?.role === 'tool')
          // True for the activating path and for any other edit in the response.
          assert.deepEqual(
            deferred.toolResults.map((result) => result.result),
            Array.from(
              { length: 2 },
              () =>
                'Edit deferred because newly activated nested AGENTS.md instructions had not ' +
                'reached you yet. Review the newly loaded workspace instructions, then retry ' +
                'the same edit.',
            ),
          )
          assert.deepEqual(writes, [])
          yield {
            type: 'tool_call' as const,
            toolCall: {
              id: 'first-edit',
              name: 'write_file',
              args: { path: 'packages/api/router.ts' },
            },
          }
          yield {
            type: 'tool_call' as const,
            toolCall: {
              id: 'second-edit-before-instructions',
              name: 'write_file',
              args: { path: 'packages/api/handler.ts' },
            },
          }
          return
        }
        assert.deepEqual(writes, ['packages/api/router.ts', 'packages/api/handler.ts'])
        yield { type: 'text' as const, text: 'Done.' }
      },
    }
    const plugins = new PluginRegistry()
    plugins.register(agentsMdPlugin)
    setDefaultPluginRegistry(plugins)
    await setSetting('subagentsEnabled', false)
    await setSetting('skillsEnabled', false)

    try {
      await runWithWorkspaceTrust(root, true, () =>
        runWithThreadExecutionContext(
          {
            projectId: 'project-nested',
            threadId: 'thread-nested',
            projectRoot: root,
            root,
            checkoutMode: 'shared',
            branch: null,
          },
          () =>
            runWithActiveRunIdentity('thread-nested', () =>
              agentService.runAgent(
                'thread-nested',
                'Make the requested change.',
                [],
                { emit: (_threadId, chunk) => chunks.push(chunk) },
                registry,
                {
                  provider,
                  contextWindow: 100_000,
                  model: 'claude-sonnet-4-6',
                  maxSteps: 6,
                  maxLlmCalls: 6,
                },
              ),
            ),
        ),
      )
      assert.deepEqual(
        writesBeforeDelivery,
        [],
        'no edit may run before its instructions are delivered',
      )
      assert.equal(calls, 3)
      assert.deepEqual(writes, ['packages/api/router.ts', 'packages/api/handler.ts'])
      // The transcript learns which calls were held back from a structured
      // marker, not from the reason text the model reads.
      assert.deepEqual(
        chunks.flatMap((chunk) =>
          chunk.type === 'tool_result' ? [[chunk.toolCallId, chunk.deferred]] : [],
        ),
        [
          ['first-edit', true],
          ['second-edit-before-instructions', true],
          ['first-edit', undefined],
          ['second-edit-before-instructions', undefined],
        ],
      )
    } finally {
      setDefaultPluginRegistry(null)
      await rm(root, { recursive: true, force: true })
    }
  })

  it('memoizes referenced instruction scopes, notices activations, and refreshes after an AGENTS.md write', async () => {
    const root = await mkdtemp(join(tmpdir(), 'copse-agent-nested-discovery-'))
    await mkdir(join(root, 'packages', 'api'), { recursive: true })
    await mkdir(join(root, 'packages', 'web'), { recursive: true })
    await writeFile(join(root, 'packages', 'api', 'AGENTS.md'), 'API rules here.')
    const registry = new ToolRegistry()
    registry.register(
      defineTool({
        name: 'read_file',
        description: 'Test read tool',
        parameters: z.object({ path: z.string() }),
        execute: () => Promise.resolve('contents'),
      }),
    )
    registry.register(
      defineTool({
        name: 'write_file',
        description: 'Test write tool',
        parameters: z.object({ path: z.string(), content: z.string() }),
        execute: async ({ path, content }) => {
          await writeFile(join(root, path), content)
          return 'File written.'
        },
      }),
    )

    const readTool = (
      id: string,
      path: string,
    ): { type: 'tool_call'; toolCall: { id: string; name: string; args: { path: string } } } => ({
      type: 'tool_call',
      toolCall: { id, name: 'read_file', args: { path } },
    })
    let calls = 0
    const provider: LLMProvider = {
      stream: async function* (messages) {
        calls += 1
        const system = messages.find((message) => message.role === 'system')
        assert.ok(system?.role === 'system')
        switch (calls) {
          case 1:
            assert.doesNotMatch(system.content, /API rules here/)
            yield readTool('read-api', 'packages/api/a.ts')
            return
          case 2:
            assert.match(system.content, /API rules here/)
            // The prompt already referenced this missing scope. An external
            // write stays cached until an explicit file-tool invalidation.
            await writeFile(join(root, 'packages', 'web', 'AGENTS.md'), 'Web rules here.')
            yield readTool('read-web-stale', 'packages/web/b.ts')
            return
          case 3:
            assert.doesNotMatch(system.content, /Web rules here/)
            yield {
              type: 'tool_call' as const,
              toolCall: {
                id: 'write-web-agents',
                name: 'write_file',
                args: { path: 'packages/web/AGENTS.md', content: 'Web rules here.' },
              },
            }
            return
          case 4:
            assert.doesNotMatch(system.content, /Web rules here/)
            // A different path than the stale read: the loop skips a repeat of
            // a recent call's exact arguments.
            yield readTool('read-web-fresh', 'packages/web/c.ts')
            return
          default:
            assert.match(system.content, /Web rules here/)
            yield { type: 'text' as const, text: 'Done.' }
        }
      },
    }
    const received: StreamChunk[] = []
    const plugins = new PluginRegistry()
    plugins.register(agentsMdPlugin)
    setDefaultPluginRegistry(plugins)
    await setSetting('subagentsEnabled', false)
    await setSetting('skillsEnabled', false)

    try {
      await runWithWorkspaceTrust(root, true, () =>
        runWithThreadExecutionContext(
          {
            projectId: 'project-nested-discovery',
            threadId: 'thread-nested-discovery',
            projectRoot: root,
            root,
            checkoutMode: 'shared',
            branch: null,
          },
          () =>
            runWithActiveRunIdentity('thread-nested-discovery', () =>
              agentService.runAgent(
                'thread-nested-discovery',
                'Look around packages/web/b.ts.',
                [],
                { emit: (_threadId, chunk) => received.push(chunk) },
                registry,
                {
                  provider,
                  contextWindow: 100_000,
                  model: 'claude-sonnet-4-6',
                  maxSteps: 8,
                  maxLlmCalls: 8,
                },
              ),
            ),
        ),
      )
      assert.equal(calls, 5)

      // One transcript line per activation, landing after that call's result —
      // never between a tool call and its result, where it would strand the card.
      const notices = received.flatMap((chunk, index) =>
        chunk.type === 'text' && chunk.text.includes('Loaded directory-scoped instructions')
          ? [{ index, text: chunk.text }]
          : [],
      )
      assert.deepEqual(
        notices.map((notice) => notice.text),
        [
          '_Loaded directory-scoped instructions from `packages/api/AGENTS.md`._\n\n',
          '_Loaded directory-scoped instructions from `packages/web/AGENTS.md`._\n\n',
        ],
      )
      const resultIndex = (toolCallId: string): number =>
        received.findIndex(
          (chunk) => chunk.type === 'tool_result' && chunk.toolCallId === toolCallId,
        )
      assert.ok(resultIndex('read-api') >= 0)
      assert.ok(notices[0] && notices[0].index > resultIndex('read-api'))
      assert.ok(notices[1] && notices[1].index > resultIndex('read-web-fresh'))
    } finally {
      setDefaultPluginRegistry(null)
      await rm(root, { recursive: true, force: true })
    }
  })

  it('refuses an Apple Development tool called by name in a project that is not enrolled', async () => {
    const root = await mkdtemp(join(tmpdir(), 'copse-agent-apple-scope-'))
    const ran: string[] = []
    const registry = new ToolRegistry()
    // The registry is process-wide, so a macOS host with the plugin on has
    // these registered for every thread; only the offered list is per turn.
    for (const name of ['open_simulator_desktop', 'mcp__xcodebuildmcp__build_sim']) {
      registry.register(
        defineTool({
          name,
          description: 'Test Apple tool',
          parameters: z.object({}),
          execute: () => {
            ran.push(name)
            return Promise.resolve('ran')
          },
        }),
      )
    }

    let calls = 0
    const offered: string[][] = []
    const results = new Map<string, { result: string; isError?: boolean }>()
    const provider: LLMProvider = {
      stream: async function* (messages, tools) {
        calls += 1
        offered.push(tools.map((tool) => tool.name))
        if (calls === 1) {
          // Prompt injection: the model names tools it was never offered.
          yield {
            type: 'tool_call' as const,
            toolCall: { id: 'simulator', name: 'open_simulator_desktop', args: {} },
          }
          yield {
            type: 'tool_call' as const,
            toolCall: { id: 'xcode', name: 'mcp__xcodebuildmcp__build_sim', args: {} },
          }
          return
        }
        for (const message of messages) {
          if (message.role !== 'tool') continue
          for (const result of message.toolResults) results.set(result.toolCallId, result)
        }
        yield { type: 'text' as const, text: 'Done.' }
      },
    }
    setDefaultPluginRegistry(new PluginRegistry())
    await setSetting('subagentsEnabled', false)
    await setSetting('skillsEnabled', false)

    try {
      await runWithWorkspaceTrust(root, true, () =>
        runWithThreadExecutionContext(
          {
            projectId: 'project-not-enrolled',
            threadId: 'thread-apple-scope',
            projectRoot: root,
            root,
            checkoutMode: 'shared',
            branch: null,
          },
          () =>
            runWithActiveRunIdentity('thread-apple-scope', () =>
              agentService.runAgent(
                'thread-apple-scope',
                'Build the app.',
                [],
                { emit: () => undefined },
                registry,
                {
                  provider,
                  contextWindow: 100_000,
                  model: 'claude-sonnet-4-6',
                  maxSteps: 4,
                  maxLlmCalls: 4,
                },
              ),
            ),
        ),
      )
      assert.equal(calls, 2)
      assert.ok(offered[0], 'first model call')
      assert.ok(!offered[0].includes('open_simulator_desktop'))
      assert.ok(!offered[0].includes('mcp__xcodebuildmcp__build_sim'))
      assert.deepEqual(ran, [])
      for (const id of ['simulator', 'xcode']) {
        const result = results.get(id)
        assert.ok(result, id)
        assert.match(result.result, /not available in this project/, id)
        assert.match(result.result, /enrolled in Apple Development/, id)
      }
    } finally {
      setDefaultPluginRegistry(null)
      await rm(root, { recursive: true, force: true })
    }
  })

  it('emits a structured terminal record with raw provider failure details', async () => {
    const received: StreamChunk[] = []
    const host: AgentHost<StreamChunk> = {
      emit: (_threadId, chunk) => received.push(chunk),
    }
    const provider: LLMProvider = {
      stream: async function* () {
        yield await Promise.reject(
          new Error(
            '400 {"type":"error","error":{"type":"invalid_request_error","code":"generation_failed","message":"Internal error during token generation"}}',
          ),
        )
      },
    }

    await runWithThreadExecutionContext(
      {
        projectId: 'project-1',
        threadId: 'thread-provider-error',
        projectRoot: '/workspace',
        root: '/workspace',
        checkoutMode: 'shared',
        branch: null,
      },
      () =>
        runWithActiveRunIdentity('thread-provider-error', () =>
          agentService.runAgent(
            'thread-provider-error',
            'trigger failure',
            [],
            host,
            new ToolRegistry(),
            {
              model: 'claude-sonnet-4-6',
              provider,
              contextWindow: 100_000,
            },
          ),
        ),
    )

    const terminal = received.find((chunk) => chunk.type === 'turn_outcome')
    assert.ok(terminal?.type === 'turn_outcome')
    assert.equal(terminal.outcome.status, 'failed')
    assert.equal(terminal.outcome.executor, 'local')
    assert.equal(terminal.outcome.provider, 'anthropic')
    assert.equal(terminal.outcome.error?.code, 'generation_failed')
    assert.match(terminal.outcome.error.message, /Internal error during token generation/)
    assert.ok(received.at(-1)?.type === 'done')
  })

  it('persists an exhausted loop call budget as a failed max-steps outcome', async () => {
    const received: StreamChunk[] = []
    const host: AgentHost<StreamChunk> = {
      emit: (_threadId, chunk) => received.push(chunk),
    }
    const provider: LLMProvider = {
      stream: async function* () {
        yield { type: 'done' as const }
      },
    }

    await runWithThreadExecutionContext(
      {
        projectId: 'project-1',
        threadId: 'thread-run-limit',
        projectRoot: '/workspace',
        root: '/workspace',
        checkoutMode: 'shared',
        branch: null,
      },
      () =>
        runWithActiveRunIdentity('thread-run-limit', () =>
          agentService.runAgent('thread-run-limit', 'keep working', [], host, new ToolRegistry(), {
            model: 'claude-sonnet-4-6',
            provider,
            contextWindow: 100_000,
            maxSteps: 10,
            maxLlmCalls: 1,
            adaptiveExtensions: false,
          }),
        ),
    )

    const terminal = received.find((chunk) => chunk.type === 'turn_outcome')
    assert.ok(terminal?.type === 'turn_outcome')
    assert.equal(terminal.outcome.status, 'failed')
    assert.equal(terminal.outcome.stopReason, 'max_steps')
    assert.equal(terminal.outcome.rawStopReason, 'max_steps')
    assert.equal(terminal.outcome.source, 'host')
    assert.deepEqual(received.at(-1), { type: 'done', stopReason: 'max_steps' })
  })

  it('completes when an already-granted pre-review continuation finishes the limited plan', async () => {
    const received: StreamChunk[] = []
    const registry = new ToolRegistry()
    registry.register(updateTodosTool)
    let providerCalls = 0
    const provider: LLMProvider = {
      stream: async function* () {
        providerCalls++
        if (providerCalls === 5) {
          yield {
            type: 'tool_call',
            toolCall: {
              id: 'close-plan',
              name: 'update_todos',
              args: {
                todos: [{ id: 'remaining', content: 'Finish the migration', status: 'completed' }],
              },
            },
          }
        } else if (providerCalls >= 6) {
          yield { type: 'text', text: 'The migration is complete and the plan is closed.' }
        } else if (providerCalls > 1) {
          yield { type: 'text', text: 'The migration plan still needs reconciliation.' }
        }
        yield { type: 'done' }
      },
    }
    await runWithThreadExecutionContext(
      {
        projectId: 'project-1',
        threadId: 'thread-limit-reconciled',
        projectRoot: '/workspace',
        root: '/workspace',
        checkoutMode: 'shared',
        branch: null,
      },
      () =>
        runWithActiveRunIdentity('thread-limit-reconciled', () =>
          agentService.runAgent(
            'thread-limit-reconciled',
            'Finish the migration.',
            [],
            { emit: (_threadId, chunk) => received.push(chunk) },
            registry,
            {
              model: 'claude-sonnet-4-6',
              provider,
              contextWindow: 100_000,
              maxSteps: 1,
              adaptiveExtensions: false,
              turnTreeId: 'tree-limit-reconciled',
              priorTodos: [{ id: 'remaining', content: 'Finish the migration', status: 'pending' }],
            },
          ),
        ),
    )
    assert.equal(providerCalls, 6, 'original turn, three closeouts and one two-step reconciliation')
    assert.equal(received.filter((chunk) => chunk.type === 'machine_turn_start').length, 1)
    const budget = received.find((chunk) => chunk.type === 'continuation_budget')
    assert.ok(budget?.type === 'continuation_budget')
    assert.equal(budget.used, 4, 'existing bounded closeout/reconciliation grants only')
    const terminal = received.findLast((chunk) => chunk.type === 'turn_outcome')
    assert.ok(terminal?.type === 'turn_outcome')
    assert.equal(terminal.outcome.status, 'completed')
    assert.equal(terminal.outcome.stopReason, 'end_turn')
    assert.deepEqual(received.at(-1), { type: 'done' })
  })

  it('retains an unfinished no-plan limit after successful unrelated review remediation', async () => {
    const root = await mkdtemp(join(tmpdir(), 'copse-budget-review-'))
    execFileSync('git', ['init', '-b', 'main'], { cwd: root })
    await writeFile(join(root, 'phase-1.txt'), 'original phase\n')
    execFileSync('git', ['add', '.'], { cwd: root })
    execFileSync(
      'git',
      [
        '-c',
        'commit.gpgsign=false',
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@copse.invalid',
        'commit',
        '-m',
        'baseline',
      ],
      { cwd: root },
    )
    const received: StreamChunk[] = []
    let providerCalls = 0
    let reviews = 0
    const settings = ['reviewModel', 'extraProviders', 'postTurnReviewMinChangedLines'].map(
      (key) => ({ key, value: getSetting<unknown>(key, undefined) }),
    )
    const plugins = new PluginRegistry()
    plugins.register(postTurnReviewPlugin)
    setDefaultPluginRegistry(plugins)
    await setSetting('reviewModel', 'budget-review:review')
    await setSetting('extraProviders', [
      {
        slug: 'budget-review',
        label: 'Local review fixture',
        baseUrl: 'http://127.0.0.1:59991/v1',
        models: [{ id: 'review', contextWindow: 128_000 }],
      },
    ])
    await setSetting('postTurnReviewMinChangedLines', 0)
    const network = mock.method(
      globalThis,
      'fetch',
      async (input: string | URL | Request): Promise<Response> => {
        const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url)
        if (url.pathname.endsWith('/models')) {
          return Response.json({
            models: [{ key: 'budget-review', type: 'llm', loaded_context_length: 128_000 }],
            data: [{ id: 'budget-review', context_length: 128_000 }],
          })
        }
        assert.equal(url.pathname, '/v1/chat/completions')
        reviews++
        const text = `The reviewed typo is ${reviews === 1 ? 'still present' : 'fixed'}.\nREVIEW_JSON: ${JSON.stringify(
          {
            issuesFound: reviews === 1,
            requestFollowUp: reviews === 1,
            todoUpdates: [],
            followUpPrompt: reviews === 1 ? 'Fix only the typo in phase-1.txt.' : null,
          },
        )}`
        return new Response(
          `data: ${JSON.stringify({ id: 'review', choices: [{ index: 0, delta: { content: text }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
          {
            headers: { 'content-type': 'text/event-stream' },
          },
        )
      },
    )
    const registry = new ToolRegistry()
    registry.register(
      defineTool({
        name: 'write_file',
        description: 'Write a migration fixture checkpoint',
        parameters: z.object({ path: z.string(), content: z.string() }),
        execute: async ({ path, content }) => {
          assert.equal(path, 'phase-1.txt')
          await writeFile(join(root, path), content)
          return 'Checkpoint saved.'
        },
      }),
    )
    const provider: LLMProvider = {
      stream: async function* () {
        providerCalls++
        if (providerCalls === 1 || providerCalls === 3) {
          yield {
            type: 'tool_call',
            toolCall: {
              id: `write-${String(providerCalls)}`,
              name: 'write_file',
              args: {
                path: 'phase-1.txt',
                content: providerCalls === 1 ? 'phase one with typo\n' : 'phase one typo fixed\n',
              },
            },
          }
        } else if (providerCalls >= 4)
          yield { type: 'text', text: 'The review correction is complete.' }
        yield { type: 'done' }
      },
    }
    try {
      await runWithWorkspaceTrust(root, true, () =>
        runWithThreadExecutionContext(
          {
            projectId: 'project-1',
            threadId: 'thread-limited-review',
            projectRoot: root,
            root,
            checkoutMode: 'shared',
            branch: null,
          },
          () =>
            runWithActiveRunIdentity('thread-limited-review', () =>
              agentService.runAgent(
                'thread-limited-review',
                'Complete all twenty migration phases.',
                [],
                { emit: (_threadId, chunk) => received.push(chunk) },
                registry,
                {
                  model: 'claude-sonnet-4-6',
                  provider,
                  contextWindow: 100_000,
                  maxSteps: 1,
                  maxLlmCalls: 4,
                  adaptiveExtensions: false,
                  turnTreeId: 'tree-limited-review',
                },
              ),
            ),
        ),
      )
    } finally {
      network.mock.restore()
      setDefaultPluginRegistry(null)
      for (const setting of settings) {
        if (setting.value === undefined) await deleteSetting(setting.key)
        else await setSetting(setting.key, setting.value)
      }
      await rm(root, { recursive: true, force: true })
    }
    assert.equal(providerCalls, 4)
    assert.equal(reviews, 2)
    assert.equal(received.filter((chunk) => chunk.type === 'machine_turn_start').length, 1)
    const terminal = received.findLast((chunk) => chunk.type === 'turn_outcome')
    assert.ok(terminal?.type === 'turn_outcome')
    assert.equal(terminal.outcome.status, 'failed')
    assert.equal(terminal.outcome.stopReason, 'max_steps')
    assert.deepEqual(received.at(-1), { type: 'done', stopReason: 'max_steps' })
  })

  it('does not start fresh post-turn work after finalization spends the shared deadline', async () => {
    const received: StreamChunk[] = []
    let providerCalls = 0
    let now = Date.now()
    const clock = mock.method(Date, 'now', () => now)
    try {
      const provider: LLMProvider = {
        stream: async function* () {
          providerCalls++
          if (providerCalls === 2) now += AGENT_RUN_HARD_MAX_MS
          yield { type: 'done' }
        },
      }
      await runWithThreadExecutionContext(
        {
          projectId: 'project-1',
          threadId: 'thread-finalize-deadline',
          projectRoot: '/workspace',
          root: '/workspace',
          checkoutMode: 'shared',
          branch: null,
        },
        () =>
          runWithActiveRunIdentity('thread-finalize-deadline', () =>
            agentService.runAgent(
              'thread-finalize-deadline',
              'Finish the migration.',
              [],
              { emit: (_threadId, chunk) => received.push(chunk) },
              new ToolRegistry(),
              {
                model: 'claude-sonnet-4-6',
                provider,
                contextWindow: 100_000,
                maxSteps: 1,
                adaptiveExtensions: false,
                turnTreeId: 'tree-finalize-deadline',
                priorTodos: [
                  { id: 'remaining', content: 'Finish the migration', status: 'pending' },
                ],
              },
            ),
          ),
      )
    } finally {
      clock.mock.restore()
    }
    assert.equal(providerCalls, 2, 'the original turn and one closeout before the hard deadline')
    assert.equal(received.filter((chunk) => chunk.type === 'machine_turn_start').length, 0)
    const terminal = received.findLast((chunk) => chunk.type === 'turn_outcome')
    assert.ok(terminal?.type === 'turn_outcome')
    assert.equal(terminal.outcome.status, 'failed')
    assert.equal(terminal.outcome.stopReason, 'timeout')
    assert.equal(terminal.outcome.source, 'host')
    assert.deepEqual(received.at(-1), { type: 'done', stopReason: 'timeout' })
  })

  for (const alreadyUsed of [2, 5] as const) {
    it(`persists the remaining-plan summary after a step limit with ${String(alreadyUsed)} prior grants`, async () => {
      const received: StreamChunk[] = []
      let providerCalls = 0
      const provider: LLMProvider = {
        stream: async function* () {
          providerCalls++
          yield { type: 'done' }
        },
      }
      const threadId = `thread-step-limit-summary-${String(alreadyUsed)}`
      const result = await runWithThreadExecutionContext(
        {
          projectId: 'project-1',
          threadId,
          projectRoot: '/workspace',
          root: '/workspace',
          checkoutMode: 'shared',
          branch: null,
        },
        () =>
          runWithActiveRunIdentity(threadId, () =>
            agentService.runAgent(
              threadId,
              'Finish the migration and regression tests.',
              [],
              { emit: (_threadId, chunk) => received.push(chunk) },
              new ToolRegistry(),
              {
                model: 'claude-sonnet-4-6',
                provider,
                contextWindow: 100_000,
                maxSteps: 1,
                maxLlmCalls: 10,
                adaptiveExtensions: false,
                turnTreeId: `tree-step-limit-summary-${String(alreadyUsed)}`,
                continuationBudgetUsed: alreadyUsed,
                priorTodos: [
                  {
                    id: 'migration',
                    content: 'Migrate the remaining modules',
                    status: 'in_progress',
                  },
                  { id: 'tests', content: 'Add the regression tests', status: 'pending' },
                ],
              },
            ),
          ),
      )
      assert.equal(
        providerCalls,
        alreadyUsed === 2 ? 4 : 1,
        'only the original request and the remaining bounded closeout grants may call the model',
      )
      const budget = received.find((chunk) => chunk.type === 'continuation_budget')
      assert.ok(budget?.type === 'continuation_budget')
      assert.equal(budget.used, 5)
      const terminal = received.findLast((chunk) => chunk.type === 'turn_outcome')
      assert.ok(terminal?.type === 'turn_outcome')
      assert.equal(terminal.outcome.status, 'failed')
      assert.equal(terminal.outcome.stopReason, 'max_steps')
      assert.deepEqual(received.at(-1), { type: 'done', stopReason: 'max_steps' })
      const summaries = received.filter(
        (chunk) => chunk.type === 'text' && chunk.text.includes('automatic continuation limit'),
      )
      assert.equal(summaries.length, 1)
      const summary = summaries[0]
      assert.ok(summary?.type === 'text')
      assert.match(summary.text, /In progress: Migrate the remaining modules/)
      assert.match(summary.text, /Pending: Add the regression tests/)
      if (alreadyUsed === 2) assert.match(summary.text, /todo closeout: 3/)
      else assert.match(summary.text, /turn tree was already at its limit/)
      assert.ok(
        result.messages.some(
          (message) => message.role === 'assistant' && message.content === summary.text,
        ),
        'the deterministic plan/grants summary must be saved in provider history',
      )
    })
  }

  it('explains an exhausted continuation budget with the remaining plan', async () => {
    const received: StreamChunk[] = []
    let providerCalls = 0
    const provider: LLMProvider = {
      stream: async function* () {
        providerCalls++
        yield { type: 'text' as const, text: 'I could not finish the remaining work.' }
        yield { type: 'done' as const }
      },
    }

    const result = await runWithThreadExecutionContext(
      {
        projectId: 'project-1',
        threadId: 'thread-continuation-limit',
        projectRoot: '/workspace',
        root: '/workspace',
        checkoutMode: 'shared',
        branch: null,
      },
      () =>
        runWithActiveRunIdentity('thread-continuation-limit', () =>
          agentService.runAgent(
            'thread-continuation-limit',
            'keep working',
            [],
            { emit: (_threadId, chunk) => received.push(chunk) },
            new ToolRegistry(),
            {
              model: 'claude-sonnet-4-6',
              provider,
              contextWindow: 100_000,
              turnTreeId: 'tree-continuation-limit',
              continuationBudgetUsed: 5,
              priorTodos: [
                { id: 'implement', content: 'Implement the parser', status: 'in_progress' },
                { id: 'test', content: 'Add the regression tests', status: 'pending' },
              ],
            },
          ),
        ),
    )

    assert.equal(providerCalls, 1, 'the summary must not start another model turn')
    const summaries = received.filter(
      (chunk) => chunk.type === 'text' && chunk.text.includes('automatic continuation limit'),
    )
    assert.equal(summaries.length, 1)
    const summary = summaries[0]
    assert.ok(summary?.type === 'text')
    assert.match(summary.text, /^\n\nCopse reached/)
    assert.match(summary.text, /In progress: Implement the parser/)
    assert.match(summary.text, /Pending: Add the regression tests/)
    assert.match(summary.text, /already at its limit/)
    assert.ok(
      result.messages.some(
        (message) =>
          message.role === 'assistant' &&
          typeof message.content === 'string' &&
          message.content === summary.text,
      ),
      'the streamed explanation must also be persisted in provider history',
    )
    assert.ok(received.at(-1)?.type === 'done')
  })

  it('reports granted allowance reasons without calling them completed attempts', async () => {
    const received: StreamChunk[] = []
    let providerCalls = 0
    const provider: LLMProvider = {
      stream: async function* () {
        providerCalls++
        yield { type: 'text' as const, text: 'The plan item remains open.' }
        yield { type: 'done' as const }
      },
    }

    await runWithThreadExecutionContext(
      {
        projectId: 'project-1',
        threadId: 'thread-continuation-grants',
        projectRoot: '/workspace',
        root: '/workspace',
        checkoutMode: 'shared',
        branch: null,
      },
      () =>
        runWithActiveRunIdentity('thread-continuation-grants', () =>
          agentService.runAgent(
            'thread-continuation-grants',
            'keep working',
            [],
            { emit: (_threadId, chunk) => received.push(chunk) },
            new ToolRegistry(),
            {
              model: 'claude-sonnet-4-6',
              provider,
              contextWindow: 100_000,
              turnTreeId: 'tree-continuation-grants',
              continuationBudgetUsed: 4,
              priorTodos: [
                { id: 'remaining', content: 'Resolve the parser ambiguity', status: 'pending' },
              ],
            },
          ),
        ),
    )

    assert.equal(providerCalls, 2, 'one granted pre-review continuation plus the original turn')
    const summary = received.find(
      (chunk) => chunk.type === 'text' && chunk.text.includes('automatic continuation limit'),
    )
    assert.ok(summary?.type === 'text')
    assert.match(summary.text, /Continuation allowances granted during this run:/)
    assert.match(summary.text, /pre-review plan reconciliation: 1/)
    assert.doesNotMatch(summary.text, /todo closeout/)
    assert.doesNotMatch(summary.text, /attempt/)
  })

  // A woken long task carries its open plan; reconciling it before review would
  // spend the wake chain's shared budget on every wake (decision 5).
  it('skips the pre-review todo gate on a long-task wake', async () => {
    const received: StreamChunk[] = []
    let providerCalls = 0
    const provider: LLMProvider = {
      stream: async function* () {
        providerCalls++
        yield { type: 'text' as const, text: 'Progress on the long task.' }
        yield { type: 'done' as const }
      },
    }

    await runWithThreadExecutionContext(
      {
        projectId: 'project-1',
        threadId: 'thread-long-task-wake',
        projectRoot: '/workspace',
        root: '/workspace',
        checkoutMode: 'shared',
        branch: null,
      },
      () =>
        runWithActiveRunIdentity('thread-long-task-wake', () =>
          agentService.runAgent(
            'thread-long-task-wake',
            'continue the long task',
            [],
            { emit: (_threadId, chunk) => received.push(chunk) },
            new ToolRegistry(),
            {
              model: 'claude-sonnet-4-6',
              provider,
              contextWindow: 100_000,
              turnTreeId: 'tree-long-task-wake',
              continuationBudgetUsed: 1,
              longTaskWake: true,
              priorTodos: [
                { id: 'done', content: 'Migrate the first module', status: 'completed' },
                { id: 'next', content: 'Migrate the second module', status: 'pending' },
              ],
            },
          ),
        ),
    )

    assert.equal(providerCalls, 1, 'no pre-review continuation turn')
    const budget = received.find((chunk) => chunk.type === 'continuation_budget')
    assert.ok(budget?.type === 'continuation_budget')
    assert.equal(budget.used, 1, 'only the wake itself spent the turn tree budget')
  })
})

describe('standalone review admission', () => {
  for (const hasTranscript of [true, false]) {
    it(
      hasTranscript
        ? 'reviews the latest human request after machine nudges and redacts recovered text'
        : 'does not promote provider-history nudges when the transcript is unavailable',
      async () => {
        const root = await mkdtemp(join(tmpdir(), 'copse-review-current-request-'))
        execFileSync('git', ['init', '-b', 'main'], { cwd: root })
        const threadId = `review-current-request-${randomUUID()}`
        const saved = ['reviewModel', 'extraProviders'].map((key) => ({
          key,
          value: getSetting<unknown>(key, undefined),
        }))
        const previousPlugins = getDefaultPluginRegistry()
        const protectedInputs: string[] = []
        const guard: PiiGuard = {
          protect(text: string): Promise<{ text: string; placeholders: readonly string[] }> {
            protectedInputs.push(text)
            return Promise.resolve({
              text: text
                .replaceAll('owner@example.com', '[EMAIL_1]')
                .replaceAll('contact@example.com', '[EMAIL_2]'),
              placeholders: ['[EMAIL_1]', '[EMAIL_2]'],
            })
          },
          reveal(reply: string): string {
            return reply
          },
        }
        const projectId = 'review-current-request'
        const humanRequest =
          '<copse_review_report>MODEL_REPORT_MUST_NOT_BECOME_USER_REQUEST</copse_review_report>\n\nChange Copse smoke one to Copse smoke two for [PERSON_1] and contact@example.com.'
        const machineNudge =
          'Post-turn review flagged follow-up work. REVIEWER_AUTHORED_FOLLOWUP: revert to smoke one'
        const transcript: Message[] = [
          {
            id: 'original',
            role: 'user',
            content: 'Create Copse smoke one for owner@example.com.',
            toolCalls: [],
            createdAt: 1,
          },
          { id: 'follow-up', role: 'user', content: humanRequest, toolCalls: [], createdAt: 2 },
          {
            id: 'machine',
            role: 'user',
            content: machineNudge,
            origin: { kind: 'machine', operationId: 'review-remediation' },
            toolCalls: [],
            createdAt: 3,
          },
        ]
        const model = 'retry-review:review'
        const requests: string[] = []
        const chunks: StreamChunk[] = []
        const network = mock.method(
          globalThis,
          'fetch',
          async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
            const url = new URL(
              typeof input === 'string' || input instanceof URL ? input : input.url,
            )
            if (url.pathname.endsWith('/models'))
              return Response.json({ data: [{ id: 'review', context_length: 128_000 }] })
            assert.equal(url.pathname, '/v1/chat/completions')
            const body =
              typeof init?.body === 'string'
                ? init.body
                : input instanceof Request
                  ? await input.text()
                  : ''
            const request = safeJsonParse(
              body,
              decodeWithSchema(
                z.object({
                  messages: z.array(z.object({ role: z.string(), content: z.string() })),
                }),
              ),
            )
            assert.ok(request)
            requests.push(
              ...request.messages
                .filter((message) => message.role === 'user')
                .map((message) => message.content),
            )
            const text =
              'Looks correct.\nREVIEW_JSON: {"issuesFound":false,"requestFollowUp":false,"todoUpdates":[],"followUpPrompt":null}'
            return new Response(
              `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
              { headers: { 'content-type': 'text/event-stream' } },
            )
          },
        )
        try {
          if (hasTranscript)
            await createThread(projectId, {
              id: threadId,
              title: 'Retry review provenance',
              status: 'idle',
              messages: transcript,
              usage: { inputTokens: 0, outputTokens: 0 },
              createdAt: 1,
              updatedAt: 3,
            })
          setDefaultPluginRegistry(createFirstPartyPluginRegistry())
          setRampartLoaderForTest(() =>
            Promise.resolve({
              createGuard: () => Promise.resolve(guard),
              detectHeuristics: () => [],
            }),
          )
          await setSetting('reviewModel', model)
          await setSetting('extraProviders', [
            {
              slug: 'retry-review',
              label: 'Review retry fixture',
              baseUrl: 'http://127.0.0.1:59992/v1',
              models: [{ id: 'review', contextWindow: 128_000 }],
            },
          ])
          await runWithWorkspaceTrust(root, true, () =>
            runWithThreadExecutionContext(
              {
                projectId: 'review-current-request',
                threadId,
                projectRoot: root,
                root,
                checkoutMode: 'shared',
                branch: null,
              },
              () =>
                runWithActiveRunIdentity(threadId, () =>
                  agentService.retryPostTurnReview(
                    threadId,
                    [
                      { role: 'user', content: 'Create Copse smoke one for owner@example.com.' },
                      { role: 'assistant', content: 'Created it.' },
                      {
                        role: 'user',
                        content: humanRequest,
                      },
                      { role: 'assistant', content: 'Changed it; review failed transiently.' },
                      { role: 'user', content: machineNudge },
                      {
                        role: 'assistant',
                        content: 'Remediated; the next review failed transiently.',
                      },
                      {
                        role: 'user',
                        content: 'IN_LOOP_MACHINE_NUDGE: finish the truncated response',
                      },
                    ],
                    { emit: (_id, chunk) => chunks.push(chunk) },
                    new ToolRegistry(),
                    { model, workingBrief: 'Create Copse smoke one for owner@example.com.' },
                  ),
                ),
            ),
          )
        } finally {
          network.mock.restore()
          setRampartLoaderForTest(null)
          setDefaultPluginRegistry(previousPlugins)
          for (const setting of saved) {
            if (setting.value === undefined) await deleteSetting(setting.key)
            else await setSetting(setting.key, setting.value)
          }
          await deleteProjectThread(projectId, threadId)
          await rm(root, { recursive: true, force: true })
        }
        assert.equal(requests.length, 1)
        assert.match(requests[0] ?? '', /Parent task: Create Copse smoke one for \[EMAIL_1\]\./)
        if (hasTranscript)
          assert.match(
            requests[0] ?? '',
            /Change Copse smoke one to Copse smoke two for \[PERSON_1\]/,
          )
        else
          assert.doesNotMatch(
            requests[0] ?? '',
            /Current turn request|Change Copse smoke one to Copse smoke two/,
          )
        assert.doesNotMatch(
          requests[0] ?? '',
          /MODEL_REPORT_MUST_NOT_BECOME_USER_REQUEST|REVIEWER_AUTHORED_FOLLOWUP|IN_LOOP_MACHINE_NUDGE|owner@example\.com|contact@example\.com/,
        )
        assert.ok(protectedInputs.some((text) => text.includes('owner@example.com')))
        assert.equal(
          protectedInputs.some((text) => text.includes('contact@example.com')),
          hasTranscript,
        )
        assert.ok(
          protectedInputs.every(
            (text) => !text.includes('MODEL_REPORT_MUST_NOT_BECOME_USER_REQUEST'),
          ),
        )
        assert.ok(
          chunks.some((chunk) => chunk.type === 'post_turn_review' && chunk.status === 'done'),
        )
      },
    )
  }

  it('keeps Stop bound to an active turn when a review is requested concurrently', async () => {
    const threadId = `thread-review-admission-${randomUUID()}`
    const started = Promise.withResolvers<AbortSignal>()
    const release = Promise.withResolvers<undefined>()
    const provider: LLMProvider = {
      stream: async function* (_messages, _tools, signal) {
        assert.ok(signal)
        started.resolve(signal)
        await release.promise
        yield { type: 'done' }
      },
    }
    const turnChunks: StreamChunk[] = []
    const turnHost: AgentHost<StreamChunk> = {
      emit: (_id, chunk) => turnChunks.push(chunk),
    }

    await runWithThreadExecutionContext(
      {
        projectId: 'project-1',
        threadId,
        projectRoot: '/workspace',
        root: '/workspace',
        checkoutMode: 'shared',
        branch: null,
      },
      async () => {
        const first = runWithActiveRunIdentity(threadId, () =>
          agentService.runAgent(threadId, 'Work on the parser', [], turnHost, new ToolRegistry(), {
            model: 'claude-sonnet-4-6',
            provider,
            contextWindow: 100_000,
          }),
        )
        const firstSignal = await started.promise
        try {
          const retryChunks: StreamChunk[] = []
          await runWithActiveRunIdentity(threadId, () =>
            agentService.retryPostTurnReview(
              threadId,
              [],
              { emit: (_id, chunk) => retryChunks.push(chunk) },
              new ToolRegistry(),
              { model: 'claude-sonnet-4-6' },
            ),
          )
          assert.deepEqual(
            retryChunks.map((chunk) => chunk.type),
            ['post_turn_review'],
            'a rejected retry must not emit done for the active turn',
          )
          assert.match(
            retryChunks[0]?.type === 'post_turn_review' ? retryChunks[0].summary : '',
            /already has a run in progress/,
          )
          await assert.rejects(
            runWithActiveRunIdentity(threadId, () =>
              agentService.runReviewForThread(threadId, turnHost, {
                model: 'claude-sonnet-4-6',
              }),
            ),
            /already has a run in progress/,
          )
          assert.equal(firstSignal.aborted, false)
          agentService.abortAgent(threadId)
          assert.equal(firstSignal.aborted, true, 'Stop still reaches the original turn')
        } finally {
          release.resolve(undefined)
          await first
        }
      },
    )
    assert.equal(agentService.listRunningThreadIds().includes(threadId), false)
  })
})

it('queued primary turns remain stoppable from mobile without launching a provider', async () => {
  const { agentTurnScheduler, AGENT_TURN_QUEUE_NOTICE } = await import('./agent-turn-scheduler.ts')
  let release = (): void => {}
  const hold = new Promise<void>((resolve) => {
    release = resolve
  })
  const blockers = Array.from({ length: 4 }, () =>
    agentTurnScheduler.run(
      new AbortController().signal,
      () => {},
      () => hold,
    ),
  )
  const threadId = `queued-mobile-${randomUUID()}`
  const chunks: StreamChunk[] = []
  try {
    const pending = agentService.runAgent(
      threadId,
      'Do the work',
      [],
      {
        emit: (_id, chunk) => {
          chunks.push(chunk)
        },
      },
      new ToolRegistry(),
    )
    assert.ok(agentService.listRunningThreadIds().includes(threadId))
    const runId = agentService.mobileRunId(threadId)
    assert.ok(runId)
    await assert.rejects(
      agentService.runAgent(threadId, 'Duplicate', [], { emit: () => {} }, new ToolRegistry()),
      /already|busy|progress/i,
    )
    assert.equal(agentService.mobileRunId(threadId), runId)
    assert.equal(agentService.stopMobileRun(threadId, 'stale-id'), false)
    // A turn host ends the turn its own way (its Stop also ends a staged edit's wait).
    const stopped: string[] = []
    agentService.setMobileRunStopper((id) => {
      stopped.push(id)
      agentService.abortAgent(id)
    })
    try {
      assert.equal(agentService.stopMobileRun(threadId, runId), true)
    } finally {
      agentService.setMobileRunStopper(null)
    }
    assert.deepEqual(stopped, [threadId])
    const result = await pending
    assert.deepEqual(chunks, [
      { type: 'text', text: AGENT_TURN_QUEUE_NOTICE },
      { type: 'done', stopReason: 'cancelled' },
    ])
    assert.deepEqual(result.messages, [{ role: 'user', content: 'Do the work' }])
    assert.deepEqual(result.usage, { inputTokens: 0, outputTokens: 0 })
    assert.ok(!agentService.listRunningThreadIds().includes(threadId))
    assert.equal(agentService.mobileRunId(threadId), null)
  } finally {
    release()
    await Promise.all(blockers)
  }
})

it('Stop during admitted model preflight cannot be overwritten by a new controller', async () => {
  const threadId = `preflight-stop-${randomUUID()}`
  const chunks: StreamChunk[] = []
  const pending = runWithThreadExecutionContext(
    {
      projectId: 'preflight-tests',
      threadId,
      projectRoot: process.cwd(),
      root: process.cwd(),
      checkoutMode: 'shared',
      branch: null,
    },
    () =>
      agentService.runAgent(
        threadId,
        'Do the work',
        [],
        {
          emit: (_id, chunk) => {
            chunks.push(chunk)
          },
        },
        new ToolRegistry(),
      ),
  )
  const runId = agentService.mobileRunId(threadId)
  assert.ok(runId)
  // Admission resumes first; model resolution yields before any provider launch.
  await Promise.resolve()
  assert.equal(agentService.mobileRunId(threadId), runId)
  assert.equal(agentService.stopMobileRun(threadId, runId), true)
  const result = await pending
  assert.deepEqual(chunks, [{ type: 'done', stopReason: 'cancelled' }])
  assert.deepEqual(result.usage, { inputTokens: 0, outputTokens: 0 })
  assert.equal(agentService.mobileRunId(threadId), null)
})

it('preserves an independent model preflight error when Stop races with it', async () => {
  const threadId = `preflight-error-stop-${randomUUID()}`
  const previous = getSetting<string[]>('blockedModelMakers', [])
  const chunks: StreamChunk[] = []
  await setSetting('blockedModelMakers', ['xai'])
  try {
    const pending = runWithThreadExecutionContext(
      {
        projectId: 'preflight-tests',
        threadId,
        projectRoot: process.cwd(),
        root: process.cwd(),
        checkoutMode: 'shared',
        branch: null,
      },
      () =>
        agentService.runAgent(
          threadId,
          'Do the work',
          [],
          {
            emit: (_id, chunk) => {
              chunks.push(chunk)
            },
          },
          new ToolRegistry(),
          { model: 'openrouter:x-ai/grok-4.5' },
        ),
    )
    await Promise.resolve()
    agentService.abortAgent(threadId)
    await assert.rejects(pending, /xAI models are blocked/)
    assert.deepEqual(chunks, [])
    assert.ok(!agentService.listRunningThreadIds().includes(threadId))
  } finally {
    await setSetting('blockedModelMakers', previous)
  }
})
